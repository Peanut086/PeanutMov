/**
 * 媒体库页的 route.query 编解码（B11 / HM-02A）
 *
 * 库页的「看的是哪个源 / 哪个分类 / 哪几项筛选」以及本地片库查询条件此前只活在内存里，于是：
 * - Web 端刷新、或把地址发给别人，条件全丢；
 * - 详情页带 `?sourceId=` 进来时，库页会把它当成自己的条件去切源（见 `LibraryView` 的守卫）。
 * 这个模块只负责「状态 ↔ query 的纯映射」，谁读写路由留给视图，便于单测且不引依赖。
 *
 * HM-02A 增加 `mode=local` 与本地查询字段，但保持既有源地址兼容：
 * - 无 `mode` 一律按源模式；
 * - 模式外的字段会被忽略，避免源筛选与本地筛选互相污染；
 * - cursor/pageSize 属于会话分页状态，不写入地址。
 *
 * 编码口径两条硬规矩：
 * - **只用对象 query，不拼串**：`URLSearchParams` 把空格编成 `+`，而 Vue Router 解析 query
 *   只做百分号解码、不把 `+` 还原成空格，含空格的地区名（如 `中国 大陆`）往返后匹配不上；
 * - **值一律转字符串再落 query**：路由的 query 天然是字符串集合，写数字进去会让读端出现
 *   `string | string[]` 之外还要判 `number` 的第三种形态。
 */
import type { LibraryFilters, MediaType } from '@/types';
import {
  createDefaultLibraryQuery,
  normalizeLibraryQuery,
  type LibraryAvailabilityFilter,
  type LibraryMode,
  type LibraryQuery,
  type LibrarySortKey,
  type LibraryVersionFilter,
} from '@/types/libraryQuery';

export const LIBRARY_QUERY_KEYS = {
  mode: 'mode',
  sourceId: 'sourceId',
  category: 'cat',
  type: 'type',
  yearFrom: 'yearFrom',
  yearTo: 'yearTo',
  area: 'area',
  /** 服务端筛选维度前缀：`ext.<维度 key>=<选项 value>` */
  extPrefix: 'ext.',
  localRoot: 'root',
  localKeyword: 'q',
  localKind: 'kind',
  localSubtitle: 'subtitle',
  localAvailability: 'availability',
  localVersions: 'versions',
  localSort: 'sort',
  localOrder: 'order',
  localWork: 'work',
  /**
   * 四维筛选（SE-02 批次 G）。键名用可读写法而不是再缩一格：这一串会出现在分享出去的地址里，
   * `?actor=xxx` 一眼看得出是谁，`?ac=` 只有翻代码的人知道。地区用 `country` 而非源侧那个
   * `area`：两种模式各自一个键，本地这一格的真值来自目录 nfo，跟源给的地区不是同一份数据。
   */
  localGenre: 'genre',
  localCountry: 'country',
  localActor: 'actor',
  localDirector: 'director',
} as const;

/** 键集即合法值域：`MediaType` 加了成员而这里没加，TS 直接报错，不会出现「地址写得进去、页面认不出来」 */
const VALID_TYPES: Record<MediaType, true> = {
  movie: true,
  series: true,
  anime: true,
  variety: true,
  other: true,
};

const VALID_AVAILABILITY: Record<LibraryAvailabilityFilter, true> = {
  available: true,
  missing: true,
  permission_required: true,
};

const VALID_VERSION_FILTERS: Record<LibraryVersionFilter, true> = {
  single: true,
  multi: true,
};

const SORT_FROM_ROUTE: Record<string, LibrarySortKey> = {
  recent_scan: 'lastScannedAt',
  title: 'title',
  year: 'year',
  file_count: 'fileCount',
  version_count: 'versionCount',
  // SE-02 批次 B 的两个新排序键。地址里用短码而不是列名：它是给用户看的可读串，
  // `?sort=size` 比 `?sort=total_size` 更像人写的，且与弹层档位一一对应
  size: 'totalSize',
  added: 'addedAt',
  watched: 'lastWatchedAt',
};

const SORT_TO_ROUTE: Record<LibrarySortKey, string> = {
  lastScannedAt: 'recent_scan',
  title: 'title',
  year: 'year',
  fileCount: 'file_count',
  versionCount: 'version_count',
  totalSize: 'size',
  addedAt: 'added',
  lastWatchedAt: 'watched',
};

/** 路由 query 的最小形状（不引 vue-router 类型，避免服务层反向依赖路由） */
export type RouteQueryLike = Record<string, string | string[] | null | undefined>;

/** 库页在 query 里落下的状态快照 */
export interface LibraryQueryState {
  mode: LibraryMode;
  sourceId: string | null;
  categoryId: string | null;
  filters: LibraryFilters;
  localQuery: LibraryQuery;
}

function emptyFilters(): LibraryFilters {
  return { type: null, yearFrom: null, yearTo: null, area: null, ext: null };
}

function firstValue(value: string | string[] | null | undefined): string | null {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return typeof value[0] === 'string' ? value[0] : null;
  return null;
}

function allValues(value: string | string[] | null | undefined): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
  return [];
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

function parseAvailability(value: string | null): LibraryAvailabilityFilter | null {
  if (value === null) return null;
  return Object.prototype.hasOwnProperty.call(VALID_AVAILABILITY, value)
    ? (value as LibraryAvailabilityFilter)
    : null;
}

function parseVersionFilter(value: string | null): LibraryVersionFilter | null {
  if (value === null) return null;
  return Object.prototype.hasOwnProperty.call(VALID_VERSION_FILTERS, value)
    ? (value as LibraryVersionFilter)
    : null;
}

function parseBooleanFilter(value: string | null): boolean | null {
  if (value === '1' || value === 'true') return true;
  if (value === '0' || value === 'false') return false;
  return null;
}

function parseSortKey(value: string | null): LibrarySortKey | null {
  if (value === null) return null;
  return Object.prototype.hasOwnProperty.call(SORT_FROM_ROUTE, value) ? SORT_FROM_ROUTE[value]! : null;
}

function parseMode(value: string | null): LibraryMode {
  return value === 'local' ? 'local' : 'source';
}

/**
 * query → 状态。缺键即「该维度不设限」，脏值按缺键处理而不是报错：
 * 地址是用户可手改的外部输入，一条坏值不该让整页进不去。
 *
 * 同时带源模式与本地模式条件时，以 `mode` 为准并丢弃另一侧字段。地址可以保留用户原始输入，
 * 页面状态必须唯一，否则源筛选会顺着 `filters` 被误应用到本地结果。
 */
export function parseLibraryQuery(query: RouteQueryLike): LibraryQueryState {
  const K = LIBRARY_QUERY_KEYS;
  const mode = parseMode(firstValue(query[K.mode]));
  const ext: Record<string, string> = {};
  for (const [key, raw] of Object.entries(query)) {
    if (!key.startsWith(K.extPrefix)) continue;
    const value = firstValue(raw);
    const dim = key.slice(K.extPrefix.length);
    if (value !== null && dim) ext[dim] = value;
  }
  const yearFrom = parseYear(firstValue(query[K.yearFrom]));
  const yearTo = parseYear(firstValue(query[K.yearTo]));

  if (mode === 'local') {
    const sortKey = parseSortKey(firstValue(query[K.localSort]));
    return {
      mode,
      sourceId: null,
      categoryId: null,
      filters: emptyFilters(),
      localQuery: normalizeLibraryQuery({
        workIds: allValues(query[K.localWork]),
        rootId: firstValue(query[K.localRoot]),
        keyword: firstValue(query[K.localKeyword]),
        mediaKind: parseType(firstValue(query[K.localKind])),
        yearRange: { from: yearFrom, to: yearTo },
        hasSubtitle: parseBooleanFilter(firstValue(query[K.localSubtitle])),
        availability: parseAvailability(firstValue(query[K.localAvailability])),
        versionCount: parseVersionFilter(firstValue(query[K.localVersions])),
        // 四维直接交原始串：去空白与超长判定都在 `normalizeLibraryQuery` 里，地址是外部输入，
        // 这里再写一套校验会出现「两处口径不同、某一处悄悄吃掉用户的条件」
        genre: firstValue(query[K.localGenre]),
        country: firstValue(query[K.localCountry]),
        actor: firstValue(query[K.localActor]),
        director: firstValue(query[K.localDirector]),
        sort: {
          by: sortKey ?? 'lastScannedAt',
          direction: firstValue(query[K.localOrder]) === 'asc' ? 'asc' : 'desc',
        },
      }),
    };
  }

  return {
    mode,
    sourceId: firstValue(query[K.sourceId]),
    categoryId: firstValue(query[K.category]),
    filters: {
      type: parseType(firstValue(query[K.type])),
      yearFrom,
      yearTo,
      area: firstValue(query[K.area]),
      ext: Object.keys(ext).length > 0 ? ext : null,
    },
    localQuery: createDefaultLibraryQuery(),
  };
}

/**
 * 状态 → query。只写当前模式下的非默认值，所以「无筛选」的地址不会拖一串空参数；
 * 空地区串（源侧偶见 `area: ''`）也当默认值省掉——省掉与留着 `area=''` 在筛选语义上等价。
 */
export function buildLibraryQuery(state: LibraryQueryState): Record<string, string | string[]> {
  const K = LIBRARY_QUERY_KEYS;
  const out: Record<string, string | string[]> = {};

  if (state.mode === 'local') {
    out[K.mode] = 'local';
    const q = state.localQuery;
    if (q.rootId) out[K.localRoot] = q.rootId;
    if (q.keyword) out[K.localKeyword] = q.keyword;
    if (q.mediaKind) out[K.localKind] = q.mediaKind;
    if (q.yearRange.from !== null) out[K.yearFrom] = String(q.yearRange.from);
    if (q.yearRange.to !== null) out[K.yearTo] = String(q.yearRange.to);
    if (q.hasSubtitle !== null) out[K.localSubtitle] = q.hasSubtitle ? '1' : '0';
    if (q.availability) out[K.localAvailability] = q.availability;
    if (q.versionCount) out[K.localVersions] = q.versionCount;
    if (q.genre) out[K.localGenre] = q.genre;
    if (q.country) out[K.localCountry] = q.country;
    if (q.actor) out[K.localActor] = q.actor;
    if (q.director) out[K.localDirector] = q.director;
    if (q.sort.by !== 'lastScannedAt') out[K.localSort] = SORT_TO_ROUTE[q.sort.by];
    if (q.sort.direction !== 'desc') out[K.localOrder] = q.sort.direction;
    if (q.workIds.length > 0) out[K.localWork] = [...q.workIds];
    return out;
  }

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
    keys.includes(K.mode) ||
    keys.includes(K.sourceId) ||
    keys.includes(K.category) ||
    keys.includes(K.type) ||
    keys.includes(K.yearFrom) ||
    keys.includes(K.yearTo) ||
    keys.includes(K.area) ||
    keys.includes(K.localRoot) ||
    keys.includes(K.localKeyword) ||
    keys.includes(K.localKind) ||
    keys.includes(K.localSubtitle) ||
    keys.includes(K.localAvailability) ||
    keys.includes(K.localVersions) ||
    keys.includes(K.localSort) ||
    keys.includes(K.localOrder) ||
    keys.includes(K.localWork) ||
    keys.includes(K.localGenre) ||
    keys.includes(K.localCountry) ||
    keys.includes(K.localActor) ||
    keys.includes(K.localDirector) ||
    keys.some((k) => k.startsWith(K.extPrefix))
  );
}

function sameQueryValue(a: string | string[] | undefined, b: string | string[] | undefined): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, index) => value === b[index]);
  }
  return a === b;
}

/** 两侧是否等价：用来挡住「自己 replace 出去的 query 又被当成外部指令应用一次」 */
export function sameLibraryQuery(a: RouteQueryLike, b: RouteQueryLike): boolean {
  const left = buildLibraryQuery(parseLibraryQuery(a));
  const right = buildLibraryQuery(parseLibraryQuery(b));
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (!sameQueryValue(left[key], right[key])) return false;
  }
  return true;
}
