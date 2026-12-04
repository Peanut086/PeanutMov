/**
 * 媒体库页的 route.query 编解码（B11）
 *
 * 库页的「看的是哪个源 / 哪个分类 / 哪几项筛选」此前只活在 `libraryStore` 的内存里，于是：
 * - Web 端刷新、或把地址发给别人，条件全丢；
 * - 详情页带 `?sourceId=` 进来时，库页会把它当成自己的条件去切源（见 `LibraryView` 的守卫）。
 * 这个模块只负责「状态 ↔ query 的纯映射」，谁读写路由留给视图，便于单测且不引依赖。
 *
 * 编码口径两条硬规矩：
 * - **只用对象 query，不拼串**：`URLSearchParams` 把空格编成 `+`，而 Vue Router 解析 query
 *   只做百分号解码、不把 `+` 还原成空格，含空格的地区名（如 `中国 大陆`）往返后匹配不上；
 * - **值一律转字符串再落 query**：路由的 query 天然是字符串集合，写数字进去会让读端出现
 *   `string | string[]` 之外还要判 `number` 的第三种形态。
 */
import type { LibraryFilters, MediaType } from '@/types';

export const LIBRARY_QUERY_KEYS = {
  sourceId: 'sourceId',
  category: 'cat',
  type: 'type',
  yearFrom: 'yearFrom',
  yearTo: 'yearTo',
  area: 'area',
  /** 服务端筛选维度前缀：`ext.<维度 key>=<选项 value>` */
  extPrefix: 'ext.',
} as const;

/** 键集即合法值域：`MediaType` 加了成员而这里没加，TS 直接报错，不会出现「地址写得进去、页面认不出来」 */
const VALID_TYPES: Record<MediaType, true> = {
  movie: true,
  series: true,
  anime: true,
  variety: true,
  other: true,
};

/** 路由 query 的最小形状（不引 vue-router 类型，避免服务层反向依赖路由） */
export type RouteQueryLike = Record<string, string | string[] | null | undefined>;

/** 库页在 query 里落下的状态快照 */
export interface LibraryQueryState {
  sourceId: string | null;
  categoryId: string | null;
  filters: LibraryFilters;
}

function firstValue(value: string | string[] | null | undefined): string | null {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return typeof value[0] === 'string' ? value[0] : null;
  return null;
}

function parseYear(value: string | null): number | null {
  if (value === null || value.trim() === '') return null;
  const n = Number(value);
  // 年份接受 4 位数，其余（0、负数、小数、`abc` → NaN）一律当作「没有这一维」
  return Number.isInteger(n) && n >= 1000 && n <= 9999 ? n : null;
}

function parseType(value: string | null): MediaType | null {
  if (value === null) return null;
  // 用自有键判定而不是 `in`：`?type=constructor` 之类原型链上的名字不该被当成合法类型
  return Object.prototype.hasOwnProperty.call(VALID_TYPES, value) ? (value as MediaType) : null;
}

/**
 * query → 状态。缺键即「该维度不设限」，脏值按缺键处理而不是报错：
 * 地址是用户可手改的外部输入，一条坏值不该让整页进不去。
 */
export function parseLibraryQuery(query: RouteQueryLike): LibraryQueryState {
  const K = LIBRARY_QUERY_KEYS;
  const ext: Record<string, string> = {};
  for (const [key, raw] of Object.entries(query)) {
    if (!key.startsWith(K.extPrefix)) continue;
    const value = firstValue(raw);
    const dim = key.slice(K.extPrefix.length);
    if (value !== null && dim) ext[dim] = value;
  }
  const yearFrom = parseYear(firstValue(query[K.yearFrom]));
  const yearTo = parseYear(firstValue(query[K.yearTo]));
  return {
    sourceId: firstValue(query[K.sourceId]),
    categoryId: firstValue(query[K.category]),
    filters: {
      type: parseType(firstValue(query[K.type])),
      yearFrom,
      yearTo,
      area: firstValue(query[K.area]),
      ext: Object.keys(ext).length > 0 ? ext : null,
    },
  };
}

/**
 * 状态 → query。只写非默认值，所以「无筛选」的地址不会拖一串 `type=&area=`；
 * 空地区串（源侧偶见 `area: ''`）也当默认值省掉——省掉与留着 `area=''` 在筛选语义上等价。
 */
export function buildLibraryQuery(state: LibraryQueryState): Record<string, string> {
  const K = LIBRARY_QUERY_KEYS;
  const out: Record<string, string> = {};
  if (state.sourceId) out[K.sourceId] = state.sourceId;
  if (state.categoryId) out[K.category] = state.categoryId;
  const f = state.filters;
  if (f.type) out[K.type] = f.type;
  if (f.yearFrom !== null) out[K.yearFrom] = String(f.yearFrom);
  if (f.yearTo !== null) out[K.yearTo] = String(f.yearTo);
  if (f.area) out[K.area] = f.area;
  for (const [dim, value] of Object.entries(f.ext ?? {})) {
    if (value) out[`${K.extPrefix}${dim}`] = value;
  }
  return out;
}

/** query 里是否带了库页自己的条件（决定「按地址恢复」还是「保留现场并回写」） */
export function hasLibraryQuery(query: RouteQueryLike): boolean {
  const K = LIBRARY_QUERY_KEYS;
  const keys = Object.keys(query);
  return (
    keys.includes(K.sourceId) ||
    keys.includes(K.category) ||
    keys.includes(K.type) ||
    keys.includes(K.yearFrom) ||
    keys.includes(K.yearTo) ||
    keys.includes(K.area) ||
    keys.some((k) => k.startsWith(K.extPrefix))
  );
}

/** 两侧是否等价：用来挡住「自己 replace 出去的 query 又被当成外部指令应用一次」 */
export function sameLibraryQuery(a: RouteQueryLike, b: RouteQueryLike): boolean {
  const left = buildLibraryQuery(parseLibraryQuery(a));
  const right = buildLibraryQuery(parseLibraryQuery(b));
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) if (left[key] !== right[key]) return false;
  return true;
}
