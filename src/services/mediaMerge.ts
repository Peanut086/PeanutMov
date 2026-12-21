/**
 * 手动合并/拆分（B9①）
 *
 * 归组本来只认字面口径（`rootTitleOf` 把「士兵突击」与「士兵突击 2007」洗成同一个根，
 * 但洗不了「特种兵之火凤凰」与「特种兵之火凤凰  DVD版」这类源侧自取的别名）。
 * 这里给用户一条确定性的边：`media.merge.<被并入的根>` = `{ into: 目标根, at: 写入时刻 }`，
 * 归组时先折叠这条边再分季，所以「并一次」对该写法的所有别名/年份变体都生效。
 *
 * 三条口径写在前面：
 * - **键是归一化根标题，不是 mediaId**：一次合并要覆盖同一写法下的全部条目（不同源、
 *   不同 id），也只有根口径能与 `downloadRecordGroupKey` / `skipRefOf` 共用同一身份；
 *   `normalizeMediaRoot` 就是归组用的那一个函数（季号写法在洗根时一并剥掉），所以边不认
 *   「第三季 / 1-5季」这类写法差别，但**季层仍然分组**——并的是作品，不是把两季揉成一张卡；
 * - **只存边，不存整组**：拆出某一条就是删一条 kv，不需要维护组的成员清单，也不会出现
 *   「清单与边不一致」；链与环由 `resolveMergeRoot` 在读取侧兜住；
 * - **不进备份白名单**（见 `kvKeys.ts` 里那段说明）：它是用户手工数据、按口径该进，
 *   但白名单集合受字面快照锁定，改它属于安全评审，随 C2 一起过。
 */
import { shallowRef } from 'vue';

import { kvRepo } from '@/db/repositories/kvRepo';
import { KV_PREFIX_MEDIA_MERGE, mediaMergeKeyOf } from '@/db/kvKeys';
import { AppError } from '@/shared/errors';
import { logger } from '@/shared/logger';
import { normalizeMediaRoot, resolveMergeRoot } from '@/services/searchAggregate';

/** kv `media.merge.<root>` 的落库形状 */
export interface MediaMergeRelation {
  /** 并入哪个根标题（写入时已折叠到当时的有效根，所以正常数据深度是 1） */
  into: string;
  /** 写入时刻，供巡检与后续清理策略使用 */
  at: number;
}

const table = shallowRef<Record<string, string>>({});
let loaded = false;
let loading: Promise<void> | null = null;

function rawEdges(rows: Array<[string, MediaMergeRelation]>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [root, relation] of rows) {
    // 防御式读取：kv 是手改得到的通道，形状不对的条目整条跳过而不是抛（B10 口径）
    if (!root || typeof relation?.into !== 'string' || !relation.into) continue;
    out[root] = relation.into;
  }
  return out;
}

async function readAll(): Promise<Record<string, string>> {
  const keys = (await kvRepo.keys()).filter((key) => key.startsWith(KV_PREFIX_MEDIA_MERGE));
  const rows: Array<[string, MediaMergeRelation]> = [];
  for (const key of keys) {
    const value = await kvRepo.get<unknown>(key);
    rows.push([key.slice(KV_PREFIX_MEDIA_MERGE.length), value as MediaMergeRelation]);
  }
  return rawEdges(rows);
}

async function refresh(): Promise<void> {
  table.value = await readAll();
  loaded = true;
}

/** 首次读取去重：并发调用共享同一次扫描 */
async function ensureLoaded(): Promise<void> {
  if (loaded) return;
  loading ??= refresh().finally(() => {
    loading = null;
  });
  await loading;
}

function assertRoot(root: string, label: string): string {
  const trimmed = root.trim();
  if (!trimmed) throw new AppError('E_INVALID_INPUT', `${label}为空，无法建立合并关系`);
  return trimmed;
}

/**
 * 边表一变，作品卡就要整表重算（HI-01 决策 W1 的聚合键吃的正是这张边表）：并一次会把两批卡
 * 折成一张，拆一次要退回两张，靠写穿推不出来——写穿只重算「这一组」，被并过来的那一组不在手里。
 *
 * 用惰性 import：`workHistoryService` 静态依赖本模块读边表，反向再静态引用回来就成环
 * （`downloadService` 对 `libraryService` 同样处理）。不 await，也不让失败冒泡到用户动作上：
 * 关系已经落库，重建最晚在下一次开机补建时对平。
 */
function invalidateWorkProjection(): void {
  void import('@/services/workHistoryService')
    .then(({ rebuild }) => rebuild({ force: true }))
    .catch((e: unknown) => logger.scope('mediaMerge').warn('合并关系变更后作品投影重建失败', e));
}

/**
 * 所有对外方法的入参统一洗名：UI 拿到的是条目标题（`琅琊榜 2015`），存储里是根标题（`琅琊榜`）。
 * 不在写侧做，就会出现「写的时候按标题落键、读的时候按根查表」这种静默不生效的边。
 */
function rootArg(title: string, label: string): string {
  return assertRoot(normalizeMediaRoot(title), label);
}

export const mediaMergeService = {
  /** 有效根 ← 原始根 的边表（响应式：写入后归组 computed 会自动重算） */
  table,

  rootOf(title: string): string {
    return normalizeMediaRoot(title);
  },

  /** 折叠手动关系后的有效根（渲染层判断「这一组是不是被手动并出来的」用这个） */
  effectiveRootOf(title: string): string {
    return resolveMergeRoot(normalizeMediaRoot(title), table.value);
  },

  async ensureLoaded(): Promise<void> {
    await ensureLoaded();
  },

  refresh,

  /**
   * 把 `fromTitle` 这部作品并入 `intoTitle`。
   *
   * 返回 `false` 表示「本来就在同一组」——不写 kv，也不报错，UI 据此给「已在同一组」的提示。
   * 两边都先折叠到各自的有效根，所以合并的是**等价类**而不是单个条目。
   */
  async merge(fromTitle: string, intoTitle: string): Promise<boolean> {
    await ensureLoaded();
    const from = rootArg(fromTitle, '待合并的作品');
    const into = rootArg(intoTitle, '目标作品');
    const fromCanonical = resolveMergeRoot(from, table.value);
    const intoCanonical = resolveMergeRoot(into, table.value);
    if (fromCanonical === intoCanonical) return false;
    await kvRepo.set(mediaMergeKeyOf(fromCanonical), { into: intoCanonical, at: Date.now() } satisfies MediaMergeRelation);
    await refresh();
    logger.scope('mediaMerge').info('合并关系写入', { from: fromCanonical, into: intoCanonical });
    invalidateWorkProjection();
    return true;
  },

  /** 只拆 `title` 自己这一条边：它回到独立成组，同组其它写法不受影响 */
  async splitOut(title: string): Promise<boolean> {
    await ensureLoaded();
    const root = rootArg(title, '作品');
    if (!table.value[root]) return false;
    await kvRepo.delete(mediaMergeKeyOf(root));
    await refresh();
    invalidateWorkProjection();
    return true;
  },

  /**
   * 拆开整个等价类：凡是折叠后落到 `title` 有效根的边全部删除。
   *
   * 详情页的「取消合并」走这个——用户看到的是「这一组」，不是某一条边；
   * 只删当前条目自己的边会出现「点了取消，其它写法还在并过来」的错觉。
   */
  async splitClass(title: string): Promise<number> {
    await ensureLoaded();
    const canonical = resolveMergeRoot(rootArg(title, '作品'), table.value);
    const members = Object.keys(table.value).filter((key) => resolveMergeRoot(key, table.value) === canonical);
    for (const key of members) await kvRepo.delete(mediaMergeKeyOf(key));
    if (members.length > 0) {
      await refresh();
      invalidateWorkProjection();
    }
    return members.length;
  },

  /**
   * C2 巡检用：按 **kv 全键** 精确删边（不再过 `normalizeMediaRoot`——巡检读到的键本身就是根），
   * 返回真被删掉的条数。
   *
   * 为什么不走 `splitOut`：它入参是「条目标题」，要再洗一次名；巡检手里是已经落库的键，
   * 多洗一次若不稳定就会静默漏删。删完仍然要 `refresh` + 重建投影，否则界面上那组卡片不会散开。
   */
  async dropEdges(keys: string[]): Promise<number> {
    await ensureLoaded();
    let dropped = 0;
    for (const key of keys) {
      if (!table.value[key.slice(KV_PREFIX_MEDIA_MERGE.length)]) continue;
      await kvRepo.delete(key);
      dropped += 1;
    }
    if (dropped > 0) {
      await refresh();
      invalidateWorkProjection();
    }
    return dropped;
  },

  /** `dropEdges` 的反向：把快照里的边原样放回（撤销巡检修复用），写回时刻不改 */
  async restoreEdges(entries: Array<[string, MediaMergeRelation]>): Promise<number> {
    await ensureLoaded();
    let restored = 0;
    for (const [key, relation] of entries) {
      if (typeof relation?.into !== 'string' || !relation.into) continue;
      await kvRepo.set(key, relation);
      restored += 1;
    }
    if (restored > 0) {
      await refresh();
      invalidateWorkProjection();
    }
    return restored;
  },

  /** 与 `title` 并在一起（同一有效根）的其它写法；空数组表示没有手动合并 */
  membersOf(title: string): string[] {
    const root = normalizeMediaRoot(title);
    const canonical = resolveMergeRoot(root, table.value);
    return Object.keys(table.value)
      .filter((key) => key !== root && resolveMergeRoot(key, table.value) === canonical)
      .sort();
  },

  /** `title` 自己是否被并进了别处（决定「拆出」按钮要不要出现） */
  isFoldedIn(title: string): boolean {
    return Boolean(table.value[normalizeMediaRoot(title)]);
  },

  /** `title` 直接并入的那个根（UI 显示「已并入 → 某某」用；链上的更深目标由 `effectiveRootOf` 给） */
  foldedIntoOf(title: string): string | null {
    return table.value[normalizeMediaRoot(title)] ?? null;
  },
};
