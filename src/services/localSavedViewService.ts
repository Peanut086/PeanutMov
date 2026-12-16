/**
 * 本地片库命名视图（SE-02 批次 E）
 *
 * 视图 = 一份「筛选 + 排序」的可复用条件快照。它解决的是重复劳动：同一个人每周都看
 * 「没看完的 4K 剧集」，却要每次重开弹层点五下。
 *
 * 三条口径值得写明：
 * - **只存筛选与排序**（决策 V4）。`cursor` / `pageSize` / `workIds` 一律不落：前两个是会话态，
 *   存下来等于把「第 7 页」当成条件；`workIds` 是从地址里深链进来的那批作品 id，重新扫描就失效，
 *   存进视图会得到一个看起来筛过、实际永远为空的死条件。
 * - **读出来再过一遍 `normalizeLibraryQuery`**：kv 里躺着的是历史数据，可能是别的版本写的，
 *   也可能是手改的。不防御的话一个非法 `sort.by` 就能让整行视图点不动，而用户看不出为什么。
 * - **不进备份白名单**（决策 U5/V3 属安全评审）：换机后视图需重建，界面上不假装会同步。
 */
import { newId } from '@/shared/id';
import { logger } from '@/shared/logger';
import { AppError } from '@/shared/errors';
import { LOCAL_SAVED_VIEW_NAME_MAX_LEN, LOCAL_SAVED_VIEWS_MAX } from '@/shared/constants';
import { kvRepo } from '@/db/repositories/kvRepo';
import { KV_KEY_LOCAL_SAVED_VIEWS } from '@/db/kvKeys';
import type { LibraryQuery, LibraryQueryInput } from '@/types/libraryQuery';
import { normalizeLibraryQuery } from '@/types/libraryQuery';

/**
 * 视图存的查询：`LibraryQuery` 去掉三个会话字段。
 *
 * 用 `Omit` 而不是另造一个「视图条件」接口，是为了让 `applyLocalLibraryState(view.query)`
 * 直接可赋值——存储形状与应用入口之间不需要一次转换，也就没有转换漏字段的空间。
 */
export type LocalSavedViewQuery = Omit<
  LibraryQuery,
  'cursor' | 'pageSize' | 'workIds'
>;

export interface LocalSavedView {
  /** 稳定 id：应用与改名都按它定位（`name` 在保存时允许撞名覆盖，重命名时不允许） */
  id: string;
  name: string;
  query: LocalSavedViewQuery;
  createdAt: number;
  updatedAt: number;
}

/**
 * 名称归一化：去首尾空白 + 截到 `LOCAL_SAVED_VIEW_NAME_MAX_LEN`。
 *
 * 超长选择截断而不是拒绝：用户已经打完了字，让他「自己删几个字再存」是把校验成本推回去；
 * 24 个汉字也不会有谁真需要那么多。空名才拒绝——那是没起名，不是名字长。
 */
export function normalizeViewName(raw: unknown): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return trimmed.slice(0, LOCAL_SAVED_VIEW_NAME_MAX_LEN);
}

/**
 * 从一份完整查询里挑出「可复用的条件」。
 *
 * 先 `normalizeLibraryQuery` 再剥字段：入参可能来自地址栏（外部输入），归一化把非法值降级成
 * 「不设限」；剥掉的三个字段在这里显式列出，读代码的人不必去 `LibraryQuery` 里反推哪些是会话态。
 */
export function toSavedViewQuery(query: LibraryQueryInput): LocalSavedViewQuery {
  const normalized = normalizeLibraryQuery(query);
  return {
    rootId: normalized.rootId,
    keyword: normalized.keyword,
    mediaKind: normalized.mediaKind,
    yearRange: { ...normalized.yearRange },
    hasSubtitle: normalized.hasSubtitle,
    availability: normalized.availability,
    versionCount: normalized.versionCount,
    // SE-02 批次 G：四维跟年代/类型一样是「可复用的条件」，漏一个字段就等于存了个假视图——
    // 用户看着名字以为筛过演员，应用后片库却全回来了。
    genre: normalized.genre,
    country: normalized.country,
    actor: normalized.actor,
    director: normalized.director,
    sort: { ...normalized.sort },
  };
}

/**
 * 码位比较，不用 `localeCompare`。
 *
 * 不带 locale 的 `localeCompare` 跟运行时语言走：`甲`/`乙` 在 zh 按拼音是 甲在前，在 en/root
 * 按码位是 乙在前。同毫秒保存的两条视图若用它兜底，chip 顺序会随设备语言变，单测也跟着漂
 * （CI 与本机分叉过）。
 */
function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 防御式读整表。
 *
 * 顺序按 `createdAt` 升序（保存的先后）而不是 `updatedAt`：保存会顶新 `updatedAt`，若按它排，
 * 工具栏那一行的 chip 会在用户点完之后跳位——跳位比顺序不显眼更容易误点。
 */
export async function listLocalSavedViews(): Promise<LocalSavedView[]> {
  const raw = await kvRepo.get<unknown>(KV_KEY_LOCAL_SAVED_VIEWS);
  if (!Array.isArray(raw)) return [];
  const out: LocalSavedView[] = [];
  const seenIds = new Set<string>();
  const seenNames = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Partial<LocalSavedView>;
    if (typeof row.id !== 'string' || !row.id || seenIds.has(row.id)) continue;
    const name = normalizeViewName(row.name);
    if (!name || seenNames.has(name)) continue;
    if (!row.query || typeof row.query !== 'object') {
      logger.warn('命名视图缺少条件，已跳过该条', { id: row.id });
      continue;
    }
    seenIds.add(row.id);
    seenNames.add(name);
    out.push({
      id: row.id,
      name,
      // 归一化在这里再走一遍：写入时干净不代表读的时候还兼容（版本降级、别的入口写过同键）
      query: toSavedViewQuery(row.query),
      createdAt: typeof row.createdAt === 'number' ? row.createdAt : 0,
      updatedAt: typeof row.updatedAt === 'number' ? row.updatedAt : 0,
    });
  }
  out.sort((a, b) => a.createdAt - b.createdAt || compareNames(a.name, b.name));
  return out;
}

async function writeViews(views: readonly LocalSavedView[]): Promise<void> {
  await kvRepo.set(
    KV_KEY_LOCAL_SAVED_VIEWS,
    views.map((view) => ({ ...view, query: { ...view.query, yearRange: { ...view.query.yearRange }, sort: { ...view.query.sort } } })),
  );
}

/**
 * 保存当前条件为一个视图；**同名即覆盖**（决策 U4③）。
 *
 * 覆盖而不是追加：用户点了「保存当前」，多出一个同名视图只会让他困惑；
 * 「把这个位置更新成现在的条件」才是他表达的语义。覆盖保留原 `id` 与 `createdAt`，
 * 只顶 `updatedAt`——chip 不会因此跳位。
 */
export async function saveLocalSavedView(
  rawName: string,
  query: LibraryQueryInput,
): Promise<LocalSavedView> {
  const name = normalizeViewName(rawName);
  if (!name) throw new AppError('E_INVALID_INPUT', '请先给视图起个名字');
  const views = await listLocalSavedViews();
  const savedQuery = toSavedViewQuery(query);
  const now = Date.now();
  const existing = views.find((view) => view.name === name);
  if (existing) {
    existing.query = savedQuery;
    existing.updatedAt = now;
    await writeViews(views);
    return existing;
  }
  if (views.length >= LOCAL_SAVED_VIEWS_MAX) {
    // 触顶明说并拒绝，而不是淘汰最早的：视图是用户有意留下的，替他删等于丢东西
    throw new AppError('E_INVALID_INPUT', `视图最多保存 ${LOCAL_SAVED_VIEWS_MAX} 个，请先删除一个`);
  }
  const view: LocalSavedView = { id: newId(), name, query: savedQuery, createdAt: now, updatedAt: now };
  await writeViews([...views, view]);
  return view;
}

/**
 * 逐格比对的标量键清单（`yearRange` / `sort` 是对象，单独拆两格比）。
 *
 * 写成 `Record<键, true>` 而不是一个字符串数组：SE-02 批次 G 给查询加了四维之后，这类「加了
 * 字段却忘登记」的地方每处都会安静地错一次（视图标不亮、等价判断误判）。这个形状让编译器盯住
 * 它——`LocalSavedViewQuery` 多出一格而这里没写，这里就报错。
 */
const SAVED_VIEW_SCALAR_KEYS: Record<keyof Omit<LocalSavedViewQuery, 'yearRange' | 'sort'>, true> = {
  rootId: true,
  keyword: true,
  mediaKind: true,
  hasSubtitle: true,
  availability: true,
  versionCount: true,
  genre: true,
  country: true,
  actor: true,
  director: true,
};

/**
 * 两份条件是否等价——界面用它标出「当前这一屏正是这个视图」。
 *
 * 比较前两边都过一遍 `toSavedViewQuery`：视图应用后条件不变，但用户可能随手又点了个 chip，
 * 那时标记必须跟着掉；反过来翻页改的 `cursor` / `pageSize` 不能让它掉（那两格本来就不算条件）。
 */
export function sameSavedViewQuery(a: LocalSavedViewQuery, b: LibraryQueryInput): boolean {
  const x = toSavedViewQuery(a);
  const y = toSavedViewQuery(b);
  for (const key of Object.keys(SAVED_VIEW_SCALAR_KEYS) as Array<
    keyof typeof SAVED_VIEW_SCALAR_KEYS
  >) {
    if (x[key] !== y[key]) return false;
  }
  return (
    x.yearRange.from === y.yearRange.from &&
    x.yearRange.to === y.yearRange.to &&
    x.sort.by === y.sort.by &&
    x.sort.direction === y.sort.direction
  );
}

/**
 * 重命名。撞名**不覆盖**（与 `save` 相反）：这里的意图是「改个名字」，
 * 顺手删掉另一条视图会让用户丢东西；覆盖只该发生在保存那一步。
 *
 * 界面入口是「再点一次已应用的 chip」（见 `LibraryView` 的视图行）：应用当前已经应用的视图
 * 是一个可观察的无操作，那一下有空位；给每个 chip 再加两个按钮会把这一行挤满。
 */
export async function renameLocalSavedView(id: string, rawName: string): Promise<void> {
  const name = normalizeViewName(rawName);
  if (!name) throw new AppError('E_INVALID_INPUT', '请先给视图起个名字');
  const views = await listLocalSavedViews();
  if (views.some((view) => view.id !== id && view.name === name)) {
    throw new AppError('E_INVALID_INPUT', `视图「${name}」已存在，请换一个名字`);
  }
  const target = views.find((view) => view.id === id);
  if (!target) throw new AppError('E_NOT_FOUND', '该视图已不存在，请刷新后重试');
  target.name = name;
  target.updatedAt = Date.now();
  await writeViews(views);
}

/**
 * 删除视图。返回是否真删掉一条（重复点击或视图已不在时 `false`，界面据此不误报成功）。
 * 删空时连键一起删：`'local-saved-views': []` 与「从没存过」在 kv 里等价，
 * 留着空数组只会让备份与巡检那侧误判这个键有人在用。
 */
export async function removeLocalSavedView(id: string): Promise<boolean> {
  const views = await listLocalSavedViews();
  const next = views.filter((view) => view.id !== id);
  if (next.length === views.length) return false;
  if (next.length === 0) {
    await kvRepo.delete(KV_KEY_LOCAL_SAVED_VIEWS);
    return true;
  }
  await writeViews(next);
  return true;
}
