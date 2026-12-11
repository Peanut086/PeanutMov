/**
 * 本地目录根状态机（IM-01）
 *
 * 一句话职责：**记住用户授权过哪些目录，并如实告诉他每一个现在还能不能读**。
 * 它不枚举文件、不建条目（IM-02 的活），也不碰播放（IM-03 的活）。
 *
 * 三条设计约束，都是踩过或会踩的坑：
 *
 * 1. **`roots` 用 `shallowRef` 且整表替换**。Web 端记录里装着 `FileSystemDirectoryHandle`，
 *    深层响应式会把它包成 Proxy，`localRootRepo` 落库时结构化克隆直接抛
 *    `DataCloneError`；`JSON.parse(JSON.stringify())` 又会把它静默削成 `{}`。
 *    所以：只换整表、只放纯对象、绝不 `reactive()`。
 * 2. **探针只读不写缓存之外的东西**。进入 `checking` 只更新内存（用户看得见"正在核验"），
 *    落库只在核验出结果时发生；唯一例外是 `add()` 先落一条 `checking`——
 *    用户刚点的授权不该因为进程被杀而消失。
 * 3. **事件只在状态真的翻转时发**。一次 `refreshAll` 最多 10 次探针，每次都广播会把
 *    首页卡片和设置面板刷成幻灯片；`checking` 不广播，界面自己按缓存显示。
 *
 * `rootId = null` 的语义沿用仓内其它 `*:changed`（见 `historyService`）：结构变了，订阅方重取整表。
 *
 * MX-02 在这台状态机上补两条，都不新增状态格：
 * - **`revoked` 在 Web 端不再是死路**：追问没用就在同一手势里重新指认同一目录、只换句柄，
 *   `id` / `uri` / 扫描进度不动（换 id 等于清空用户片库，见 `tryRebindHandle`）；
 * - **系统台账对账**：`listOrphanGrants()` / `dropOrphanGrants()` 把「库里删了、系统里还留着」
 *   这条残留显形并给一键清理。原生端的 `needs_action` 仍然不可达——SAF 撤销后必须重新指认目录，
 *   那按定义就是 `revoked`。
 */
import { shallowRef } from 'vue';

import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { getLocalFsProvider, type LocalFsProvider, type LocalRebindResult } from '@/native/localFs';
import { appEvents } from '@/services/events';
import { LOCAL_ROOT_MAX_COUNT, LOCAL_ROOT_STALE_CHECK_MS } from '@/shared/constants';
import { AppError } from '@/shared/errors';
import { stableId } from '@/shared/id';
import { logger } from '@/shared/logger';
import { isNative } from '@/shared/platform';
import type {
  LocalDirectoryHandle,
  LocalFsCapability,
  LocalRootPersistedEntry,
  LocalRootPlatform,
  LocalRootProbeResult,
  LocalRootRecord,
  LocalRootState,
} from '@/types';

/** 根主键：由 uri 派生，同一目录重复授权必定落回同一条 */
export function localRootIdOf(uri: string): string {
  return stableId('lr', uri);
}

/** 当前端的记录归属。目标端只有 Android 与 Web，`isNative()` 为真即 Android */
function currentPlatform(): LocalRootPlatform {
  return isNative() ? 'android' : 'web';
}

/**
 * 探针结论 → 状态。
 *
 * `needs_action` 与 `revoked` 的差别是界面能不能一键救回来：前者点了就弹系统授权，
 * 后者只能重新选目录。所以必须按探针带回来的 `decision` 分岔，不能都塞进 `revoked`。
 */
function settledOf(res: LocalRootProbeResult): { state: LocalRootState; reason: string | null } {
  if (res.ok) return { state: 'granted', reason: null };
  if (res.code === 'E_ROOT_UNAVAILABLE') return { state: 'missing', reason: res.reason ?? null };
  return res.decision === 'prompt'
    ? { state: 'needs_action', reason: res.reason ?? null }
    : { state: 'revoked', reason: res.reason ?? null };
}

/** 核验信息是否已经"过时"——只影响文案（「核验于 X 前」→「核验信息可能过期」），不触发后台轮询（决策 U3） */
export function isCheckStale(record: LocalRootRecord, now: number = Date.now()): boolean {
  return now - record.stateCheckedAt > LOCAL_ROOT_STALE_CHECK_MS;
}

/** SAF uri 末段兜底成可读名字（原生侧正常会自己带 displayName） */
function displayNameFromUri(uri: string): string {
  const tail = uri.replace(/^local-fs:/, '').split('/').filter(Boolean).pop() ?? '';
  const decoded = (() => {
    try {
      return decodeURIComponent(tail);
    } catch {
      return tail;
    }
  })();
  // `primary:Movies` / `raw:/storage/emulated/0/Download` 这类文档 id 只取冒号后的名字
  const named = decoded.includes(':') ? decoded.slice(decoded.lastIndexOf(':') + 1) : decoded;
  return named || decoded || '本地目录';
}

const roots = shallowRef<LocalRootRecord[]>([]);
let loaded = false;
let loadPromise: Promise<void> | null = null;
/** 同一个根的并发核验合并成一次：面板打开与应用回前台可能同一帧都来 probe */
const inflight = new Map<string, Promise<LocalRootRecord | null>>();

function replaceInCache(record: LocalRootRecord): void {
  const next = roots.value.slice();
  const index = next.findIndex((r) => r.id === record.id);
  if (index >= 0) next[index] = record;
  else next.push(record);
  next.sort((a, b) => a.addedAt - b.addedAt);
  roots.value = next;
}

function dropFromCache(id: string): void {
  roots.value = roots.value.filter((r) => r.id !== id);
}

function cached(id: string): LocalRootRecord | null {
  return roots.value.find((r) => r.id === id) ?? null;
}

async function ensureLoaded(): Promise<void> {
  if (loaded) return;
  if (!loadPromise) {
    loadPromise = (async () => {
      roots.value = await localRootRepo.list();
      loaded = true;
    })()
      .catch((e: unknown) => {
        // 读表失败不能把整个功能锁死：记日志、留空表，下一次调用重试
        logger.warn('读取本地目录根失败', e);
        loaded = false;
        throw e;
      })
      .finally(() => {
        loadPromise = null;
      });
  }
  await loadPromise;
}

/* ---------- MX-02：换绑一条根的句柄，与系统台账对账 ---------- */

/** 换绑抽检的样本条数（与 BK-02 的重合度抽检同量级，见 `backupRelinkService.estimateRootOverlap`） */
const REBIND_OVERLAP_SAMPLE = 60;
/**
 * 命中率低于这条就不接回。
 *
 * 0.5 不是算出来的，是「宁可让用户再点一次」的位置：接错根等于把 A 目录的索引、进度、作品投影
 * 挂到 B 目录上，用户看到的是一整片「文件丢失」，且几乎不可能自己联想到刚才那一下挑错了；
 * 拒接的代价只是再点一次按钮。抽检按已入库的 `relativePath` 逐条下钻，所以「重选时挑到了上层
 * 目录」同样落在这条线以下——那也不该接：路径口径一变，整根索引就对不上号。
 */
const REBIND_MIN_RATIO = 0.5;

/**
 * 沿相对路径下钻到文件句柄，只问句柄、不读内容（一次 `getDirectoryHandle` 一段）。
 * 任一段拿不到就算「到不了」，不在这里区分「没有这个文件」与「这句柄不会下钻」——
 * 两者的处置是同一件事：这枚新句柄不像原来那个目录。
 */
async function pathReachable(handle: LocalDirectoryHandle, relativePath: string): Promise<boolean> {
  const segments = relativePath.split('/').filter(Boolean);
  if (segments.length === 0) return false;
  let current = handle;
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (typeof current.getDirectoryHandle !== 'function') return false;
    try {
      current = await current.getDirectoryHandle(segments[i], { mode: 'read' });
    } catch {
      return false;
    }
  }
  if (typeof current.getFileHandle !== 'function') return false;
  try {
    return (await current.getFileHandle(segments[segments.length - 1], { mode: 'read' })) != null;
  } catch {
    return false;
  }
}

/** 新句柄能摸到多少条已入库的路径。`sampled=0` 表示这根还没扫过，没东西可对 */
async function sampleHandleOverlap(
  rootId: string,
  handle: LocalDirectoryHandle,
): Promise<{ sampled: number; hit: number }> {
  const entries = await localFileRepo.listByRoot(rootId, REBIND_OVERLAP_SAMPLE);
  let hit = 0;
  for (const entry of entries) {
    if (await pathReachable(handle, entry.relativePath)) hit += 1;
  }
  return { sampled: entries.length, hit };
}

/**
 * 用用户刚指认的句柄换掉失效的那一枚，**`id` / `uri` / 扫描进度与代次闸门一律不动**。
 *
 * 为什么不干脆新增一条根：`localRootIdOf(uri)` 决定了根身份，而 Web 端每次挑目录都会
 * 生成带 nonce 的新 uri（见 `uriOfHandle`）——重新添加等于换一个根，旧根的索引、台账、
 * 作品投影、用户手里的深链全成孤儿，还要白占 10 个名额之一（MX-02 缺口 G2）。
 */
async function tryRebindHandle(
  provider: LocalFsProvider,
  record: LocalRootRecord,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!provider.rebindHandle) return { ok: false, reason: 'rebind_unsupported' };
  const picked: LocalRebindResult = await provider.rebindHandle({
    uri: record.uri,
    handle: record.handle ?? null,
  });
  const handle = picked?.handle ?? null;
  if (picked?.decision !== 'granted' || !handle || typeof handle.name !== 'string') {
    // 用户取消选择器不是故障（口径同 `add()`）：什么都不改，照原样核验一次就回来
    return { ok: false, reason: 'rebind_canceled' };
  }
  const overlap = await sampleHandleOverlap(record.id, handle);
  if (overlap.sampled > 0 && overlap.hit / overlap.sampled < REBIND_MIN_RATIO) {
    return { ok: false, reason: `rebind_mismatch:${overlap.hit}/${overlap.sampled}` };
  }
  // 与 `probeAndSettle` 同一条规矩：落库前按主键重读，只覆盖要改的那格，
  // 免得换绑这一等就把正在跑的那轮扫描的代次闸门挤掉（扫描会停在「扫描中」不动）。
  const fresh = (await localRootRepo.get(record.id)) ?? record;
  const next: LocalRootRecord = { ...fresh, handle, updatedAt: Date.now() };
  await localRootRepo.save(next);
  replaceInCache(next);
  logger.info('本地目录根已换绑新句柄', {
    rootId: record.id,
    sampled: overlap.sampled,
    hit: overlap.hit,
  });
  return { ok: true };
}

/** 系统台账 − 库内记录 = 残留授权。台账读不到时桥自己兜成空表，这里不再叠一层猜测 */
async function orphanGrants(provider: LocalFsProvider): Promise<LocalRootPersistedEntry[]> {
  const persisted = await provider.listPersisted();
  const known = new Set(roots.value.map((r) => r.uri));
  return persisted.filter((item) => typeof item?.uri === 'string' && !!item.uri && !known.has(item.uri));
}

/** 核验一个根并把结论落库（不经过 `inflight`，只给内部调用） */
async function probeAndSettle(record: LocalRootRecord): Promise<LocalRootRecord> {
  const now = Date.now();
  // 先让界面转起来：内存态，不落库也不广播
  replaceInCache({ ...record, state: 'checking', stateCheckedAt: now });
  const provider = await getLocalFsProvider();
  const cap = await provider.capability();
  let state: LocalRootState;
  let reason: string | null;
  if (!cap.supported) {
    // 这一端根本没有选目录的能力（Web 无 FS Access / 原生桥未编入 APK）。
    // 如实标成 unsupported，比让探针谎报"授权掉了"诚实得多——界面要给的是一句解释。
    state = 'unsupported';
    reason = cap.reason ?? 'capability_missing';
  } else {
    const res = await provider.probe({ uri: record.uri, handle: record.handle ?? null });
    ({ state, reason } = settledOf(res));
  }
  // 探针只改状态三件套：缓存里这一行可能在等待期间被扫描推进过（`activeScanId` /
  // `scanGeneration` / 游标快照），整行回写会把正在跑的那一轮的代次闸门挤掉，扫描就此停在
  // 「扫描中」不动。所以落库前按主键重读一次，只覆盖探针字段。
  const fresh = (await localRootRepo.get(record.id)) ?? record;
  const settled: LocalRootRecord = {
    ...fresh,
    state,
    stateReason: reason,
    stateCheckedAt: Date.now(),
    updatedAt: Date.now(),
  };
  await localRootRepo.save(settled);
  replaceInCache(settled);
  if (record.state !== state) {
    appEvents.emit('localRoots:changed', { rootId: settled.id, state, reason });
  }
  return settled;
}

export const localRootService = {
  /** 响应式缓存：界面 watch 这一个引用即可，整表替换触发更新 */
  roots,

  /** 当前端的目录能力（决定"添加"按钮是可点、禁用还是解释性说明） */
  async capability(): Promise<LocalFsCapability> {
    const provider = await getLocalFsProvider();
    return provider.capability();
  },

  /** 全部根，按添加时间升序。冷启动后第一次调用会读表 */
  async list(): Promise<LocalRootRecord[]> {
    await ensureLoaded();
    return roots.value;
  },

  async get(id: string): Promise<LocalRootRecord | null> {
    await ensureLoaded();
    return cached(id);
  },

  /**
   * 拉起系统选择器并登记一个根。
   * 用户取消 → `null`（不是错误，界面什么都不做）；能力缺失/超过上限 → 抛 `AppError`。
   */
  async add(): Promise<LocalRootRecord | null> {
    const cap = await localRootService.capability();
    if (!cap.supported) {
      throw new AppError('E_INVALID_STATE', '当前端暂不支持选择本地目录');
    }
    await ensureLoaded();
    if (roots.value.length >= LOCAL_ROOT_MAX_COUNT) {
      throw new AppError('E_INVALID_STATE', `最多添加 ${LOCAL_ROOT_MAX_COUNT} 个本地目录`);
    }
    const provider = await getLocalFsProvider();
    const pick = await provider.pickRoot();
    if (!pick) return null;
    const now = Date.now();
    const id = localRootIdOf(pick.uri);
    // 以库里的行为准（缓存可能比它旧），下面要沿用扫描进度与代次闸门
    const existed = (await localRootRepo.get(id)) ?? cached(id);
    const record: LocalRootRecord = {
      id,
      platform: currentPlatform(),
      uri: pick.uri,
      displayName: pick.displayName?.trim() || displayNameFromUri(pick.uri),
      state: 'checking',
      stateReason: null,
      stateCheckedAt: now,
      // 同一目录重新授权：保留首次添加时间与既有扫描进度，别让它"变新"跳到列表末尾
      lastScanAt: existed?.lastScanAt ?? null,
      addedAt: existed?.addedAt ?? now,
      // 代次闸门两格也要带过来：否则重新授权那一刻正好在跑的扫描会因为闸门对不上而停在「扫描中」
      activeScanId: existed?.activeScanId ?? null,
      scanGeneration: existed?.scanGeneration ?? 0,
      updatedAt: now,
      handle: pick.handle ?? null,
    };
    await localRootRepo.save(record);
    replaceInCache(record);
    appEvents.emit('localRoots:changed', {
      rootId: null,
      state: record.state,
      reason: null,
    });
    const settled = await localRootService.refresh(id);
    return settled ?? record;
  },

  /**
   * 核验单个根的授权现在还能不能用。
   * 并发去抖：同一 id 的多次调用共享一次探针（结果即最新记录）。
   */
  async refresh(id: string): Promise<LocalRootRecord | null> {
    await ensureLoaded();
    const record = cached(id);
    if (!record) return null;
    const running = inflight.get(id);
    if (running) return running;
    const task = probeAndSettle(record).finally(() => inflight.delete(id));
    inflight.set(id, task);
    return task;
  },

  /**
   * 逐个核验全部根（冷启动与应用回前台的入口）。
   * 串行而非并发：上限 10 个根，每个只是列举前 200 条，串行足够快，
   * 而并发会在原生侧同时拉起多个 `ContentResolver` 查询。
   */
  async refreshAll(): Promise<LocalRootRecord[]> {
    await ensureLoaded();
    for (const record of [...roots.value]) {
      try {
        await localRootService.refresh(record.id);
      } catch (e) {
        logger.warn('核验本地目录根失败', record.id, e);
      }
    }
    return roots.value;
  },

  /**
   * 「重新授权」按钮：必须在用户手势里调用。
   * 先向系统要到权限，再走一遍探针定状态——不靠 `requestPermission` 的返回值下结论，
   * 因为原生端"拿到"与"能用"是两件事。
   *
   * MX-02 补上第二条路：追问没用时（Web 端站点权限被撤销，旧句柄永久作废），就在同一次手势里
   * 让用户重新指认**同一个目录**并换回新句柄，根的 `id` 不变。抽检不过会抛错说明原因——
   * 静默接错根的后果是整片「文件丢失」，比多一次报错难解释得多。
   */
  async ensureRootAccess(id: string): Promise<LocalRootRecord | null> {
    await ensureLoaded();
    const record = cached(id);
    if (!record) return null;
    const provider = await getLocalFsProvider();
    const decision = await provider.requestAccess({ uri: record.uri, handle: record.handle ?? null });
    if (decision !== 'granted') {
      const rebound = await tryRebindHandle(provider, record);
      if (!rebound.ok && rebound.reason.startsWith('rebind_mismatch')) {
        logger.warn('本地目录根换绑被拒：新句柄与已索引路径对不上', { rootId: id, reason: rebound.reason });
        throw new AppError('E_INVALID_STATE', '新选的目录和原来的对不上，已保持原样未接回');
      }
    }
    return localRootService.refresh(id);
  },

  /**
   * MX-02 决策 V2：系统里还留着、但库里已经没有记录的目录授权（原生端专有，Web 端恒空表）。
   *
   * 移除根时会尽力放开授权，但那一步在部分 ROM 上会失败且只记日志——失败之后这条授权就再没人管：
   * 库里没记录、系统里还挂着，用户看不出任何区别，也没法自己清。这里只做**显形**，不自动动手。
   */
  async listOrphanGrants(): Promise<LocalRootPersistedEntry[]> {
    await ensureLoaded();
    return orphanGrants(await getLocalFsProvider());
  },

  /**
   * 清理系统侧的残留授权。返回真的放开了几条。
   *
   * 只放系统侧，不碰库里的任何记录：库里没记录才叫残留，有记录的那条是用户正在用的根。
   */
  async dropOrphanGrants(): Promise<number> {
    await ensureLoaded();
    const provider = await getLocalFsProvider();
    const orphans = await orphanGrants(provider);
    let dropped = 0;
    for (const item of orphans) {
      try {
        await provider.release({ uri: item.uri, handle: null });
        dropped += 1;
      } catch (e) {
        // 放开失败继续下一条：这一条链的失败面是"授权还留在系统里"，不是数据损坏
        logger.warn('清理残留的目录授权失败', item.uri, e);
      }
    }
    if (dropped > 0) logger.info('已清理残留的目录授权', { count: dropped });
    return dropped;
  },

  /** 移除一个根，同时尽力放开系统侧授权。返回是否真的删掉了 */
  async remove(id: string): Promise<boolean> {
    await ensureLoaded();
    const record = cached(id);
    if (!record) return false;
    const provider = await getLocalFsProvider();
    try {
      await provider.release({ uri: record.uri, handle: record.handle ?? null });
    } catch (e) {
      // 撤销失败只说明"授权还留在系统里"，记录照删——否则用户连反悔都做不到
      logger.warn('释放目录授权失败，记录仍删除', e);
    }
    await localRootRepo.remove(id);
    dropFromCache(id);
    // IM-02：根没了，它的索引和台账就是死数据——留着会让"删掉一个目录"之后
    // 首页仍显示该目录的文件数。动态 import 与 P1-6 同因：不把扫描链压进设置面板 chunk。
    // 清账失败只记日志：根已删除，扫描侧的批写会被代次闸门自己挡下。
    try {
      const { localScanService } = await import('@/services/localScanService');
      await localScanService.purgeRoot(id);
    } catch (e) {
      logger.warn('清理本地扫描账目失败（根记录已删除）', id, e);
    }
    appEvents.emit('localRoots:changed', { rootId: null, state: 'revoked', reason: 'removed' });
    return true;
  },
};

/** 测试用：清空进程内缓存与在途标记（记录本身留在 IndexedDB，由用例自己造） */
export function __resetLocalRootService(): void {
  roots.value = [];
  loaded = false;
  loadPromise = null;
  inflight.clear();
}
