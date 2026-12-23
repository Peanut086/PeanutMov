/**
 * 数据层测试公共工具（非 spec 文件，不被 vitest 作为用例收集）
 */
import { closeDb, deleteDatabase, resetDbConnection } from '@/db/index';
import { closeSearchIndexDb, deleteSearchIndexDb } from '@/db/searchIndexDb';
import { STORE_NAMES } from '@/db/schema';
import { kvRepo } from '@/db/repositories/kvRepo';
import { workMetadataRepo } from '@/db/repositories/workMetadataRepo';
import { settingsService } from '@/services/settingsService';
import { downloadService } from '@/services/downloadService';
import { appEvents } from '@/services/events';
import { healthService } from '@/services/healthService';
import { localSearchIndexService } from '@/services/localSearchIndexService';
import { sourceRegistry, resetRegistryToDefaults } from '@/sources/registry';

/** 清空数据库并重置所有模块级缓存（每个用例前调用） */
export async function resetAll(): Promise<void> {
  downloadService.__resetQueue();
  // `dispose()` 只是 abort，进行中的 `downloadRepo.get/save` 仍可能在 closeDb 之后
  // 重新打开连接，导致 deleteDatabase 被 blocked（并行跑全量用例时偶发 hook 超时）。
  // 这里给中止链路一个宏任务窗口落地，纯测试基建，不改断言语义。
  await new Promise((resolve) => setTimeout(resolve, 20));
  settingsService.__resetCache();
  healthService.__reset();
  // SE-03：索引可用性带缓存（`available()` 不再每轮数一遍倒排库），删库必须一并作废，
  // 否则上一个用例的「可用」会漏到下一个用例，把退回全表扫描那条路测不出来。
  localSearchIndexService.__reset();
  // B4：`workMetadataRepo.loadMap()` 起了一层带 TTL 的整表游标备忘。删库不改行数的用例
  // （前后都是 0 行）拿 `count()` 复核挡不住，必须在这里敲门，否则上一个用例的元数据会漏进下一个。
  workMetadataRepo.__resetCache();
  appEvents.clear();
  resetRegistryToDefaults();
  // 后台补偿链路（如空结果搜索的别名读）可能恰好在 closeDb 之后、deleteDB 期间
  // 重开连接，让 deleteDB 永久 blocked（表现为 beforeEach hook 60s 超时）。
  // 「等一拍 → 关连接 → 限时删」重试几拍：超时那拍说明有漏网连接，下一拍的
  // closeDb 会把它关掉，先前挂着的 deleteDB 随即落地。
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 30));
    // `closeDb()` 会 await 那个仍在 pending 的 open promise（`src/db/index.ts:151`）：有漏网
    // 连接把 versionchange 挡住时它永不落地，本钩子就顶到 60s/240s 超时——仪器化全量偶发红
    // 只红在这一行，同一文件单跑全绿。限时一拍即可：`closeDb` 已同步把 dbPromise 置空，
    // 后续 `getDb()` 会重开，本拍 `deleteDatabase` 照常推进（与下面 500ms 同档）。
    await Promise.race([
      closeDb(),
      new Promise((resolve) => setTimeout(resolve, 500)),
    ]);
    try {
      await Promise.race([
        deleteDatabase(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('deleteDatabase-timeout')), 500)),
      ]);
      break;
    } catch {
      // 被漏网连接挡住：继续下一拍
    }
  }
  resetDbConnection();
  await resetSearchIndex();
}

/** 清 SE-01 的独立派生库（主库 resetAll 会一并调用） */
export async function resetSearchIndex(): Promise<void> {
  await closeSearchIndexDb();
  await deleteSearchIndexDb();
}

/** 读取 kv 值（断言语义用） */
export async function readKv<T>(key: string): Promise<T | null> {
  return kvRepo.get<T>(key);
}

/**
 * 当前仍存活的 Blob URL（MD-04 批次 C 的泄漏断言用）。
 *
 * 台账由 `tests/setup.ts` 挂在 globalThis：`revokeObjectURL` 若是空函数，「销毁后不泄漏」
 * 就只能测桩本身，所以这里要能真的数出来还剩几个。
 */
export function liveBlobUrls(): string[] {
  const ledger = (globalThis as Record<string, unknown>).__blobUrlLedger;
  return ledger instanceof Set ? [...(ledger as Set<string>)] : [];
}

export { sourceRegistry };

/** 构造一个最小可用的 alist 源（避免各 spec 重复） */
export const FIXED_NOW = 1_700_000_000_000;

export function tick(ms = 1): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* ---------- HLS 分片夹具（FIX-PLAY-A2） ----------
 * 下载器落盘前会对分片做 TS/fMP4 结构校验（screenSegmentBytes），
 * 测试数据必须长成真实分片的样子：TS 每 188 字节一个 0x47 同步头。 */

/** 构造 TS 形态分片：packets 个 188 字节包，同步字节 0x47 按位对齐 */
export function tsSegment(packets = 1, fill = 0): Uint8Array {
  const data = new Uint8Array(188 * packets).fill(fill);
  for (let i = 0; i < packets; i++) data[i * 188] = 0x47;
  return data;
}

/** 构造 fMP4 形态分片：合法 box 头（size + type）+ 指定长度的正文 */
export function fmp4Segment(type = 'moof', payloadBytes = 96): Uint8Array {
  const data = new Uint8Array(8 + payloadBytes);
  new DataView(data.buffer).setUint32(0, data.length);
  for (let i = 0; i < 4; i++) data[4 + i] = type.charCodeAt(i);
  return data;
}

/* ---------- 老库夹具（迁移链路测试共用） ---------- */

/**
 * 各版本新增的 store。造「老库」时比目标版本新的一律抹掉。
 *
 * 迁移用例的套路是「跑一遍当前 `upgrade()`，再删掉这次版本才加的东西」：索引逐个
 * `deleteIndex`，store 同理。留着它，第二次真正升到 `DB_VERSION` 时
 * `createObjectStore` 撞 ConstraintError，upgrade 回调抛错 = 整次打开 AbortError
 * （现象是 v5/v6 迁移用例莫名全红，且和并行无关）。升版在这里加一行即可，各 spec 不动。
 */
const STORE_ADDED_AT_VERSION: Record<string, number> = {
  [STORE_NAMES.subscriptions]: 7,
  [STORE_NAMES.skipMarks]: 8,
  // v9（IM-01）：`localRoots` 是纯新增 store，不建索引（根上限 10，全表读 + 内存排序）
  [STORE_NAMES.localRoots]: 9,
  // v10（IM-02）：扫描台账 + 本地文件索引，两张都是纯新增
  [STORE_NAMES.scanRuns]: 10,
  [STORE_NAMES.localFiles]: 10,
  // v11（HM-02B）：本地作品投影，纯新增
  [STORE_NAMES.localWorks]: 11,
  // v12（MD-01）：用户对识别结果的确认，纯新增
  [STORE_NAMES.localParseOverrides]: 12,
  // v13（MD-03）：用户指定的封面图，纯新增
  [STORE_NAMES.localPosterOverrides]: 13,
  // v14（MD-02）：目录级 NFO 元数据，纯新增
  [STORE_NAMES.workMetadata]: 14,
  // v15（PL-02）：逐集逐文件版本进度，纯新增
  [STORE_NAMES.playbackProgress]: 15,
  // v16（HI-01）：作品级观看记录投影，纯新增
  [STORE_NAMES.workHistory]: 16,
  // v17（BK-02）：备份恢复出的本地域暂存行，纯新增
  [STORE_NAMES.relinkItems]: 17,
  // v18（IM-04 批次 B）：扫描逐条证据，纯新增
  [STORE_NAMES.localScanIssues]: 18,
  // v19（HI-02）：片单本体 + 条目，两张都是纯新增
  [STORE_NAMES.collections]: 19,
  [STORE_NAMES.collectionItems]: 19,
  // v20（E6/C3）：网络封面字节缓存，纯新增（可整表重建，不进备份）
  [STORE_NAMES.posterCache]: 20,
  // v21（F04）：离线片单台账，纯新增（只存本机身份，不进备份）
  [STORE_NAMES.offlinePlans]: 21,
  // v22（F01）：更新雷达台账，纯新增（只存本机身份，不进备份）
  [STORE_NAMES.updateRadar]: 22,
};

/** 只用到「查/删 store」两件事：`IDBDatabase` 与 idb 的 `IDBPDatabase` 都能传进来 */
type StoreDroppable = {
  objectStoreNames: { contains(name: string): boolean };
  deleteObjectStore(name: string): void;
};

/** 删掉比 `targetVersion` 更新的 store，还原成真实老库形态 */
export function dropNewerStores(db: StoreDroppable, targetVersion: number): void {
  for (const [name, addedAt] of Object.entries(STORE_ADDED_AT_VERSION)) {
    if (addedAt > targetVersion && db.objectStoreNames.contains(name)) db.deleteObjectStore(name);
  }
}
