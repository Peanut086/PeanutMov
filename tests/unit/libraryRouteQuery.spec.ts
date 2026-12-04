/**
 * 媒体库 route.query 编解码（B11）
 *
 * 地址是外部输入（刷新 / 粘贴 / 浏览器前进后退），所以读端要能把脏值降级成「该维度不设限」
 * 而不是抛错或把脏值当条件用；写端要保证「无筛选」的地址是干净的（不留一串空值参数）。
 *
 * 编码口径单列一组用例：本项目用对象 query 手工拼值，不用 `URLSearchParams`——后者按
 * form-urlencoded 把空格编成 `+`，而 Vue Router 只做百分号解码，含空格的地区名会往返失真。
 * 这条在不含空格的样例里完全隐形，所以必须带一条含空格值的往返断言。
 */
import { describe, expect, it } from 'vitest';

import {
  LIBRARY_QUERY_KEYS,
  buildLibraryQuery,
  hasLibraryQuery,
  parseLibraryQuery,
  sameLibraryQuery,
  type LibraryQueryState,
  type RouteQueryLike,
} from '@/services/libraryRouteQuery';
import type { LibraryFilters } from '@/types';

function state(patch: Partial<LibraryQueryState> = {}): LibraryQueryState {
  return {
    sourceId: null,
    categoryId: null,
    filters: { type: null, yearFrom: null, yearTo: null, area: null, ext: null },
    ...patch,
  };
}

function filters(patch: Partial<LibraryFilters> = {}): LibraryFilters {
  return { type: null, yearFrom: null, yearTo: null, area: null, ext: null, ...patch };
}

describe('buildLibraryQuery 只写非默认值', () => {
  it('全空状态不产生任何参数', () => {
    expect(buildLibraryQuery(state())).toEqual({});
  });

  it('空地区串按默认值省掉（留着 area= 与省掉在筛选语义上等价）', () => {
    expect(buildLibraryQuery(state({ filters: filters({ area: '' }) }))).toEqual({});
  });

  it('数字年份落成字符串，服务端维度带 ext. 前缀', () => {
    expect(
      buildLibraryQuery(
        state({
          sourceId: 'src-1',
          categoryId: 'cat-2',
          filters: filters({ yearFrom: 2020, yearTo: 2024, ext: { region: 'hk' } }),
        }),
      ),
    ).toEqual({
      sourceId: 'src-1',
      cat: 'cat-2',
      yearFrom: '2020',
      yearTo: '2024',
      'ext.region': 'hk',
    });
  });

  it('ext 里的空值写不进地址（否则会造出一个匹配不到任何选项的维度）', () => {
    expect(buildLibraryQuery(state({ filters: filters({ ext: { region: '' } }) }))).toEqual({});
  });
});

describe('parseLibraryQuery 把脏值降级成不设限', () => {
  it('空 query 得到全空状态', () => {
    expect(parseLibraryQuery({})).toEqual(state());
  });

  it('非四位整数年份、非法类型、非 ext 前缀的键一律忽略', () => {
    const parsed = parseLibraryQuery({
      yearFrom: '20',
      yearTo: 'abc',
      type: 'cartoon',
      area: '美国',
      region: 'us',
      'ext.region': 'us',
    });
    expect(parsed.filters).toEqual(filters({ yearFrom: null, yearTo: null, area: '美国', ext: { region: 'us' } }));
  });

  it('原型链上的名字不当成合法类型（?type=constructor）', () => {
    expect(parseLibraryQuery({ type: 'constructor' }).filters.type).toBeNull();
    expect(parseLibraryQuery({ type: '__proto__' }).filters.type).toBeNull();
    expect(parseLibraryQuery({ type: 'anime' }).filters.type).toBe('anime');
  });

  it('同名键出现多次（?area=A&area=B）取第一个而不是数组', () => {
    expect(parseLibraryQuery({ area: ['美国', '日本'] }).filters.area).toBe('美国');
  });

  it('ext 键名去掉前缀后为空（?ext.=x）时不落入维度表', () => {
    expect(parseLibraryQuery({ 'ext.': 'x' }).filters.ext).toBeNull();
  });
});

describe('状态 ↔ query 往返', () => {
  it('含空格的地区名往返无损，且串里不会出现加号', () => {
    const original = state({ filters: filters({ area: '中国 大陆' }) });
    const query = buildLibraryQuery(original);
    expect(query[LIBRARY_QUERY_KEYS.area]).toBe('中国 大陆');
    expect(JSON.stringify(query), '不应出现 form-urlencoded 的加号').not.toContain('+');
    expect(parseLibraryQuery(query)).toEqual(original);
  });

  it('五维 + 服务端维度同时存在仍逐字段相等', () => {
    const original = state({
      sourceId: 'src-9',
      categoryId: 'cat-3',
      filters: filters({ type: 'series', yearFrom: 2010, yearTo: 2019, area: '日本', ext: { '排序': '最新', region: 'jp' } }),
    });
    expect(parseLibraryQuery(buildLibraryQuery(original))).toEqual(original);
  });

  it('反例留痕：URLSearchParams 会把空格编成加号，百分号解码还原不出空格', () => {
    const viaForm = new URLSearchParams({ area: '中国 大陆' }).toString();
    expect(viaForm).toContain('+');
    expect(decodeURIComponent(viaForm.split('=')[1])).not.toBe('中国 大陆');
  });
});

describe('hasLibraryQuery / sameLibraryQuery', () => {
  it('任一已知键即算带条件；无关键（?from=share）不算', () => {
    expect(hasLibraryQuery({ [LIBRARY_QUERY_KEYS.category]: 'c1' })).toBe(true);
    expect(hasLibraryQuery({ 'ext.region': 'us' })).toBe(true);
    expect(hasLibraryQuery({ from: 'share', page: '2' })).toBe(false);
  });

  it('键序与「空值 vs 缺键」差异视为等价（挡住自己 replace 出去又被当成外部指令）', () => {
    const a: RouteQueryLike = { area: '', type: 'movie', sourceId: 's1' };
    const b: RouteQueryLike = { sourceId: 's1', type: 'movie' };
    expect(sameLibraryQuery(a, b)).toBe(true);
  });

  it('脏值与缺键等价，值不同才不等价', () => {
    expect(sameLibraryQuery({ type: 'movie' }, { type: 'series' })).toBe(false);
    expect(sameLibraryQuery({ type: 'movie' }, { type: 'movie', area: '美国' })).toBe(false);
    expect(sameLibraryQuery({ yearFrom: '20' }, {})).toBe(true);
    expect(sameLibraryQuery({ yearFrom: '2020' }, {})).toBe(false);
  });
});
