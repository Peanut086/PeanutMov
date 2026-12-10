/**
 * 本地作品列表的封面三态（MD-03 批次 B）
 *
 * 这一批刻意只把「身份」写进投影，地址是渲染时现取的，所以界面上必须分得清三件事，
 * 而它们**共用同一个占位方块**——错的写法是把「还在读」画成骨架屏或片名兜底海报，
 * 用户会以为那是一张真的海报，或者以为这一格永远没图：
 *
 * 1. 没有封面身份 → 占位，且一次 IO 都不发；
 * 2. 有身份但没读回来 → 还是那块占位（不闪骨架、不闪兜底图）；
 * 3. 读回来了 → 成功给地址就出图，失败给 `null` 就继续占位，且同一身份不再重取。
 *
 * 取字节那层的规矩（键、闸门、负账、淘汰）在 `tests/services/localPosterCache.spec.ts`，
 * 这里把缓存换成桩，只钉接线：谁在什么时候被问、问几次、界面拿到什么。
 */
import { flushPromises, mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import LocalWorkList from '@/components/library/LocalWorkList.vue';
import { localPosterCache } from '@/services/localPosterCache';
import type { LocalPosterRef } from '@/types';
import type { LocalWorkListItem } from '@/types/libraryQuery';

vi.mock('@/services/localPosterCache', () => ({
  localPosterCache: {
    urlOf: vi.fn(),
    clearMemory: vi.fn(),
    cachedCount: vi.fn(() => 0),
    stats: vi.fn(() => ({ loads: 0, bytes: 0, failures: 0, missingFile: 0 })),
  },
}));

const urlOf = vi.mocked(localPosterCache.urlOf);

function posterRef(fileId: string, revision = 1): LocalPosterRef {
  return { fileId, revision, source: 'dir-image' };
}

function row(title: string, poster: LocalPosterRef | null): LocalWorkListItem {
  return {
    workId: `lw:${title}`,
    title,
    poster,
    mediaKind: 'series',
    year: 2006,
    rootIds: ['lr:a'],
    dirPath: title,
    episodeCount: 30,
    fileCount: 30,
    versionCount: null,
    parseConfidence: 'high',
    needsReviewCount: 0,
    hasSubtitle: false,
    hasMissing: false,
    hasPermissionIssue: false,
    lastScannedAt: Date.now(),
    totalSize: null,
    addedAt: null,
    lastWatchedAt: null,
  };
}

/** 手动可控的取图结果：谁 resolves 由用例决定，用来把「在途」这一态留住 */
function deferred(): { promise: Promise<string | null>; settle: (v: string | null) => void } {
  let settle: (v: string | null) => void = () => undefined;
  const promise = new Promise<string | null>((resolve) => {
    settle = resolve;
  });
  return { promise, settle };
}

beforeEach(() => {
  urlOf.mockReset();
});

const mountList = (items: LocalWorkListItem[]) =>
  mount(LocalWorkList, { props: { items, rootNames: { 'lr:a': 'Movies' } } });

describe('LocalWorkList 封面位', () => {
  it('没有封面身份：占位方块，且一次都不问缓存', () => {
    const wrapper = mountList([row('士兵突击', null)]);
    expect(wrapper.find('img').exists()).toBe(false);
    expect(wrapper.find('.work-row__poster-mark').exists()).toBe(true);
    expect(urlOf).not.toHaveBeenCalled();
  });

  it('在途：同一块占位，不闪骨架屏也不闪片名兜底海报', async () => {
    const gate = deferred();
    urlOf.mockReturnValue(gate.promise);
    const wrapper = mountList([row('士兵突击', posterRef('lf-1'))]);
    await flushPromises();
    expect(wrapper.find('.poster-image__skeleton').exists()).toBe(false);
    expect(wrapper.find('img').exists()).toBe(false);
    expect(wrapper.find('.work-row__poster-mark').exists()).toBe(true);
  });

  it('读回来了：出图，alt 是片名，地址原样给 `<img>`', async () => {
    urlOf.mockResolvedValue('blob:test/1');
    const wrapper = mountList([row('士兵突击', posterRef('lf-1'))]);
    await flushPromises();
    const img = wrapper.find('.work-row__poster img');
    expect(img.exists()).toBe(true);
    expect(img.attributes('src')).toBe('blob:test/1');
    expect(img.attributes('alt')).toBe('士兵突击');
    expect(wrapper.find('.work-row__poster-mark').exists()).toBe(false);
  });

  it('读回来是 null（这一张用不了）：退回占位，不是破图也不是兜底海报', async () => {
    urlOf.mockResolvedValue(null);
    const wrapper = mountList([row('士兵突击', posterRef('lf-1'))]);
    await flushPromises();
    expect(wrapper.find('img').exists()).toBe(false);
    expect(wrapper.find('.work-row__poster-mark').exists()).toBe(true);
  });

  it('同一身份只问一次：翻页回来、换筛选重排都不重新派活', async () => {
    urlOf.mockResolvedValue('blob:test/1');
    const a = row('士兵突击', posterRef('lf-1'));
    const wrapper = mountList([a]);
    await flushPromises();
    // 整表替换（筛选/翻页的生产写法）——同一行的同一身份不该再问第二遍
    await wrapper.setProps({ items: [a, row('我的团长我的团', posterRef('lf-2'))] });
    await flushPromises();
    expect(urlOf.mock.calls.map((c) => (c[0] as LocalPosterRef).fileId)).toEqual(['lf-1', 'lf-2']);
  });

  it('代次翻了就当新的一张重取（内容变了不该沿用旧地址）', async () => {
    urlOf.mockResolvedValue('blob:test/1');
    const wrapper = mountList([row('士兵突击', posterRef('lf-1', 1))]);
    await flushPromises();
    await wrapper.setProps({ items: [row('士兵突击', posterRef('lf-1', 2))] });
    await flushPromises();
    expect(urlOf).toHaveBeenCalledTimes(2);
    expect((urlOf.mock.calls[1]?.[0] as LocalPosterRef).revision).toBe(2);
  });

  it('一行一图：多行各自取自己的封面，互不串', async () => {
    const first = deferred();
    const second = deferred();
    urlOf
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockResolvedValue('blob:test/x');
    const wrapper = mountList([row('A', posterRef('lf-1')), row('B', posterRef('lf-2'))]);
    first.settle('blob:test/1');
    second.settle(null);
    await flushPromises();
    const marks = wrapper.findAll('.work-row__poster-mark');
    const imgs = wrapper.findAll('.work-row__poster img');
    expect(imgs).toHaveLength(1);
    expect(imgs[0]?.attributes('src')).toBe('blob:test/1');
    expect(marks).toHaveLength(1);
  });
});
