/**
 * 本地片库命名视图单测（SE-02 批次 E 存储层）
 *
 * 钉的是四类事：
 * - 存的形状（只留筛选与排序，`cursor / pageSize / workIds` 不落库）；
 * - 上限与命名的边界（20 个、名称截断与拒绝）；
 * - 同名覆盖 vs 重命名撞名相反的两套语义；
 * - 脏数据读回不炸（kv 里躺着的是历史数据，不是本模块刚写的）。
 *
 * 界面接线（工具栏那一行的应用 / 保存 / 删除）在 `tests/views/LibraryLocalMode.spec.ts`。
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { kvRepo } from '@/db/repositories/kvRepo';
import { KV_KEY_LOCAL_SAVED_VIEWS } from '@/db/kvKeys';
import {
  listLocalSavedViews,
  removeLocalSavedView,
  renameLocalSavedView,
  sameSavedViewQuery,
  saveLocalSavedView,
  toSavedViewQuery,
  normalizeViewName,
  type LocalSavedViewQuery,
} from '@/services/localSavedViewService';
import { createDefaultLibraryQuery, normalizeLibraryQuery } from '@/types/libraryQuery';
import { LOCAL_SAVED_VIEW_NAME_MAX_LEN, LOCAL_SAVED_VIEWS_MAX } from '@/shared/constants';

import { readKv, resetAll } from './helpers';

/** 一份「有内容」的条件：每一维都非默认，剥字段与比较才测得出来 */
function fullQuery(): LocalSavedViewQuery {
  return {
    ...toSavedViewQuery({
      rootId: 'lr:a',
      keyword: '突击',
      mediaKind: 'series',
      yearRange: { from: 2010, to: 2020 },
      hasSubtitle: true,
      availability: 'available',
      versionCount: 'multi',
      sort: { by: 'totalSize', direction: 'asc' },
    }),
  };
}

async function seedViews(count: number): Promise<void> {
  const rows = Array.from({ length: count }, (_, i) => ({
    id: `v${i + 1}`,
    name: `视图${i + 1}`,
    query: toSavedViewQuery({}),
    createdAt: 1_000 + i,
    updatedAt: 1_000 + i,
  }));
  await kvRepo.set(KV_KEY_LOCAL_SAVED_VIEWS, rows);
}

beforeEach(async () => {
  await resetAll();
});

describe('localSavedViewService 存储形状', () => {
  it('只存筛选与排序：会话三格不落库（决策 V4）', async () => {
    await saveLocalSavedView(
      '我的追更',
      normalizeLibraryQuery({
        ...fullQuery(),
        cursor: 'lastScannedAt|w-9',
        pageSize: 100,
        workIds: ['w-1', 'w-2'],
      }),
    );

    const stored = (await readKv<Array<{ query: Record<string, unknown> }>>(KV_KEY_LOCAL_SAVED_VIEWS))![0];
    // 四维（SE-02 批次 G）跟年代/类型一样是「可复用的条件」：漏一格就是存了个假视图——
    // 名字说筛过演员，应用后片库却全回来。会话三格仍然不许出现在这里（下面三条断言盯着）。
    expect(Object.keys(stored.query).sort()).toEqual(
      [
        'actor',
        'availability',
        'country',
        'director',
        'genre',
        'hasSubtitle',
        'keyword',
        'mediaKind',
        'rootId',
        'sort',
        'versionCount',
        'yearRange',
      ].sort(),
    );
    expect(stored.query).not.toHaveProperty('cursor');
    expect(stored.query).not.toHaveProperty('pageSize');
    expect(stored.query).not.toHaveProperty('workIds');
    // 年份区间存的是拷贝：改动源对象不该连着改掉已存的视图（`yearRange` 是界面里的同一个引用）
    expect(stored.query.yearRange).toEqual({ from: 2010, to: 2020 });
  });

  it('外部输入的非法值降级成「不设限」而不是拒绝保存', async () => {
    // 故意造越界形状：等价于 kv 里躺着旧版本或手改过的记录，读出时必须归零而不是抛错
    const dirty = {
      mediaKind: 'cartoon',
      yearRange: { from: 2050, to: 1990 },
      sort: { by: 'runtime', direction: 'sideways' },
      hasSubtitle: 'maybe',
    } as unknown as Parameters<typeof saveLocalSavedView>[1];
    const saved = await saveLocalSavedView('脏条件', dirty);
    expect(saved.query.mediaKind).toBeNull();
    expect(saved.query.yearRange).toEqual({ from: null, to: null });
    expect(saved.query.sort).toEqual({ by: 'lastScannedAt', direction: 'desc' });
    expect(saved.query.hasSubtitle).toBeNull();
  });

  it('yearRange 与 sort 是深拷贝：改原对象不动已存视图', async () => {
    const input = {
      ...fullQuery(),
      yearRange: { from: 2010, to: 2020 },
      sort: { by: 'totalSize', direction: 'asc' } as LocalSavedViewQuery['sort'],
    };
    const saved = await saveLocalSavedView('拷贝检查', input);
    input.yearRange.from = 1999;
    input.sort.direction = 'desc';
    const [listed] = await listLocalSavedViews();
    expect(listed?.query.yearRange.from).toBe(2010);
    expect(listed?.query.sort.direction).toBe('asc');
    expect(saved.query.yearRange.from).toBe(2010);
  });
});

describe('localSavedViewService 命名', () => {
  it('空名拒绝，超长截断到上限', async () => {
    await expect(saveLocalSavedView('   ', {})).rejects.toMatchObject({ code: 'E_INVALID_INPUT' });
    expect(normalizeViewName('  很长很长  ')).toBe('很长很长');
    const long = '一'.repeat(LOCAL_SAVED_VIEW_NAME_MAX_LEN + 8);
    const saved = await saveLocalSavedView(long, {});
    expect(saved.name).toHaveLength(LOCAL_SAVED_VIEW_NAME_MAX_LEN);
  });

  it('同名覆盖：保留 id 与 createdAt，只顶 updatedAt，条数不变', async () => {
    const first = await saveLocalSavedView('在看', { mediaKind: 'movie' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const again = await saveLocalSavedView('在看', { mediaKind: 'series' });

    const views = await listLocalSavedViews();
    expect(views).toHaveLength(1);
    expect(views[0]?.id).toBe(first.id);
    expect(views[0]?.createdAt).toBe(first.createdAt);
    expect(views[0]?.updatedAt).toBeGreaterThanOrEqual(first.updatedAt);
    expect(views[0]?.query.mediaKind).toBe('series');
    expect(again.id).toBe(first.id);
  });

  it('达到上限时拒绝新增并说清原因，已有视图不受影响', async () => {
    await seedViews(LOCAL_SAVED_VIEWS_MAX);
    await expect(saveLocalSavedView('第 21 个', { mediaKind: 'movie' })).rejects.toMatchObject({
      code: 'E_INVALID_INPUT',
      message: expect.stringContaining(String(LOCAL_SAVED_VIEWS_MAX)),
    });
    const views = await listLocalSavedViews();
    expect(views).toHaveLength(LOCAL_SAVED_VIEWS_MAX);
    expect(views.some((v) => v.name === '第 21 个')).toBe(false);
  });

  it('上限之内覆盖同名不占新位次：满了仍能改', async () => {
    await seedViews(LOCAL_SAVED_VIEWS_MAX);
    const saved = await saveLocalSavedView('视图3', { mediaKind: 'movie' });
    expect(saved.name).toBe('视图3');
    expect(await listLocalSavedViews()).toHaveLength(LOCAL_SAVED_VIEWS_MAX);
  });
});

describe('localSavedViewService 重命名与删除', () => {
  it('重命名撞名拒绝，且不改动任何一条', async () => {
    // 直接播种两条并错开 createdAt：走 saveLocalSavedView 会撞在同一毫秒，顺序落到名字兜底，
    // 这条断言就变成对运行时 locale 的赌局（CI 与本机分叉过）
    await kvRepo.set(KV_KEY_LOCAL_SAVED_VIEWS, [
      {
        id: 'v-jia',
        name: '甲',
        query: toSavedViewQuery({ mediaKind: 'movie' }),
        createdAt: 1_000,
        updatedAt: 1_000,
      },
      {
        id: 'v-yi',
        name: '乙',
        query: toSavedViewQuery({ mediaKind: 'series' }),
        createdAt: 2_000,
        updatedAt: 2_000,
      },
    ]);
    await expect(renameLocalSavedView('v-yi', '甲')).rejects.toMatchObject({
      code: 'E_INVALID_INPUT',
      message: expect.stringContaining('甲'),
    });
    const views = await listLocalSavedViews();
    expect(views.map((v) => v.name)).toEqual(['甲', '乙']);
    expect(views[1]?.query.mediaKind).toBe('series');
  });

  it('同毫秒的两条按码位定序，不随运行时 locale 漂', async () => {
    await kvRepo.set(KV_KEY_LOCAL_SAVED_VIEWS, [
      {
        id: 'v-jia',
        name: '甲',
        query: toSavedViewQuery({}),
        createdAt: 1_000,
        updatedAt: 1_000,
      },
      {
        id: 'v-yi',
        name: '乙',
        query: toSavedViewQuery({}),
        createdAt: 1_000,
        updatedAt: 1_000,
      },
    ]);
    // 乙 U+4E59 < 甲 U+7532；zh 拼音 collation 会给出相反顺序，正是 CI 判红的那条路径
    const views = await listLocalSavedViews();
    expect(views.map((v) => v.name)).toEqual(['乙', '甲']);
  });

  it('重命名只改名字，条件与应用时间不动', async () => {
    const saved = await saveLocalSavedView('旧名', fullQuery());
    await renameLocalSavedView(saved.id, '新名');
    const [view] = await listLocalSavedViews();
    expect(view?.name).toBe('新名');
    expect(view?.query).toEqual(saved.query);
    expect(view?.createdAt).toBe(saved.createdAt);
  });

  it('重命名不存在的视图报 E_NOT_FOUND', async () => {
    await expect(renameLocalSavedView('ghost', '随便')).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
  });

  it('删除返回是否真删掉，删空后连键一起清', async () => {
    const a = await saveLocalSavedView('甲', {});
    const b = await saveLocalSavedView('乙', {});
    expect(await removeLocalSavedView(a.id)).toBe(true);
    expect(await removeLocalSavedView(a.id)).toBe(false);
    expect((await listLocalSavedViews()).map((v) => v.name)).toEqual(['乙']);
    expect(await removeLocalSavedView(b.id)).toBe(true);
    // 空数组不留键：`[]` 与「从没存过」在 kv 里等价，留着会让巡检误判这键有人在用
    expect(await readKv(KV_KEY_LOCAL_SAVED_VIEWS)).toBeNull();
  });
});

describe('localSavedViewService 脏数据读回', () => {
  it('非数组、缺字段、重复 id 与重复名都不炸', async () => {
    await kvRepo.set(KV_KEY_LOCAL_SAVED_VIEWS, { notAnArray: true });
    expect(await listLocalSavedViews()).toEqual([]);

    await kvRepo.set(KV_KEY_LOCAL_SAVED_VIEWS, [
      null,
      42,
      { id: '', name: '没 id' },
      { name: '没 query' },
      { id: 'v1', name: '', query: {} },
      { id: 'v2', name: '有效', query: { mediaKind: 'movie' } },
      { id: 'v2', name: '重复 id', query: {} },
      { id: 'v3', name: '有效', query: {} },
    ]);
    const views = await listLocalSavedViews();
    expect(views.map((v) => v.name)).toEqual(['有效']);
    expect(views[0]?.query.mediaKind).toBe('movie');
  });

  it('旧版本写过的非法条件在读出时被归一化', async () => {
    await kvRepo.set(KV_KEY_LOCAL_SAVED_VIEWS, [
      {
        id: 'v1',
        name: '脏条件',
        query: { mediaKind: 'cartoon', cursor: 'x|1', pageSize: 999, workIds: ['w'], sort: { by: 'runtime' } },
        createdAt: 1,
        updatedAt: 1,
      },
    ]);
    const [view] = await listLocalSavedViews();
    expect(view?.query.mediaKind).toBeNull();
    expect(view?.query.sort.by).toBe('lastScannedAt');
    expect(view?.query).not.toHaveProperty('cursor');
    expect(view?.query).not.toHaveProperty('pageSize');
    expect(view?.query).not.toHaveProperty('workIds');
  });

  it('列表按保存先后排，不按改动时间：应用与覆盖都不会让 chip 跳位', async () => {
    await seedViews(0);
    const a = await saveLocalSavedView('甲', {});
    await new Promise((resolve) => setTimeout(resolve, 5));
    await saveLocalSavedView('乙', {});
    await renameLocalSavedView(a.id, '甲改');
    expect((await listLocalSavedViews()).map((v) => v.name)).toEqual(['甲改', '乙']);
  });
});

describe('localSavedViewService 等价判定', () => {
  it('翻页改的 cursor / pageSize 不算条件差异', () => {
    const query = fullQuery();
    const paged = { ...createDefaultLibraryQuery(), ...query, cursor: 'totalSize|w-3', pageSize: 100 };
    expect(sameSavedViewQuery(query, paged)).toBe(true);
  });

  it('任一维变了就不等价（chip 的「当前视图」标记要跟着掉）', () => {
    const query = fullQuery();
    expect(sameSavedViewQuery(query, { ...query, mediaKind: 'movie' })).toBe(false);
    expect(sameSavedViewQuery(query, { ...query, keyword: null })).toBe(false);
    expect(sameSavedViewQuery(query, { ...query, yearRange: { from: 2010, to: null } })).toBe(false);
    expect(sameSavedViewQuery(query, { ...query, sort: { by: 'totalSize', direction: 'desc' } })).toBe(false);
    expect(sameSavedViewQuery(query, { ...query, workIds: ['w-1'] })).toBe(true);
  });

  it('默认视图与默认查询等价：空条件也存得下来、认得出', () => {
    const blank = toSavedViewQuery({});
    expect(sameSavedViewQuery(blank, createDefaultLibraryQuery())).toBe(true);
  });
});
