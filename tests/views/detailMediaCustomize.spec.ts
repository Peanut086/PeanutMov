import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent } from 'vue';

import type { MediaDetail, MediaItem, PlayLine } from '@/types';

/**
 * 详情页 B9 入口接线（视图 → 服务）
 *
 * 组件层的契约在 `mediaCustomizeSheets.spec.ts`，服务层在 `mediaMerge/mediaOverlay.spec.ts`，
 * 这里只锁**详情页这一层能做错的事**：
 * 1. 合并边的两端用的是**源侧原名**洗出来的根，不是 overlay 投影后的显示名——写错一端表现为
 *    「点了合并，两张卡还是两张卡」，而且不报错，所以必须有这条；
 * 2. 候选只在弹层打开时算（渐进搜索下关着算它是白算）；
 * 3. 保存/还原走的是当前 mediaId，改完标题立刻反映到页面；
 * 4. 「取消合并（拆回独立）」只在真有边的时候出现。
 */

const film = vi.hoisted(() => ({
  supported: { value: false },
  request: vi.fn(),
  frames: new Map<string, string[]>(),
  waiting: new Set<string>(),
}));

vi.mock('@/services/episodeFilmService', () => ({
  episodeFilmSupported: () => film.supported.value,
  requestEpisodeFilms: film.request,
  episodeFilmOf: () => [],
  episodeFilmWaiting: () => false,
}));

vi.mock('vue-router', () => ({
  useRoute: () => ({ params: { mediaId: 'dav-1:m1' }, query: {} }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  onBeforeRouteLeave: () => undefined,
}));

vi.mock('@/services/castService', () => ({
  castService: { isSupported: vi.fn().mockResolvedValue(false) },
}));

import DetailView from '@/views/DetailView.vue';
import { kvRepo } from '@/db/repositories/kvRepo';
import { useLibraryStore } from '@/stores/libraryStore';
import { mediaMergeService } from '@/services/mediaMerge';
import { mediaOverlayService } from '@/services/mediaOverlay';
import { SEARCH_AGGREGATE_MERGE_MS } from '@/shared/constants';
import { readKv, resetAll } from '../unit/helpers';

/** 抓住详情页喂给弹层的 props，并允许测试主动抛事件 */
const MergeStub = defineComponent({
  name: 'MergeSourcesSheet',
  props: {
    modelValue: { type: Boolean, default: false },
    currentTitle: { type: String, default: '' },
    candidates: { type: Array, default: () => [] },
    members: { type: Array, default: () => [] },
    foldedInto: { type: String, default: null },
    busy: { type: Boolean, default: false },
  },
  emits: ['update:modelValue', 'merge', 'split', 'unsplit', 'split-class'],
  template: '<div class="merge-stub" />',
});

const MetaStub = defineComponent({
  name: 'MetaOverrideSheet',
  props: {
    modelValue: { type: Boolean, default: false },
    originalTitle: { type: String, default: '' },
    overlay: { type: Object, default: null },
    episodes: { type: Array, default: () => [] },
  },
  emits: ['update:modelValue', 'save', 'reset'],
  template: '<div class="meta-stub" />',
});

const LINE: PlayLine = {
  id: 'dav-1:m1:0',
  mediaId: 'dav-1:m1',
  sourceId: 'dav-1',
  name: '线路 1',
  quality: null,
  format: 'mp4',
  index: 0,
};

function makeItem(sourceId: string, id: string, title: string, year: number | null): MediaItem {
  return {
    id,
    sourceId,
    sourceItemId: title,
    title,
    originalTitle: null,
    type: 'series',
    year,
    area: null,
    genres: [],
    tags: [],
    rating: null,
    posterUrl: null,
    backdropUrl: null,
    description: null,
    durationSec: null,
    episodeCount: 1,
    titleLower: title.toLowerCase(),
    isDemo: false,
    cachedAt: 0,
    updatedAt: 0,
  } as MediaItem;
}

/** 搜索结果两条写法 + 详情条目本身；分组吃节流快照，所以用真实等待跨过窗口 */
async function seedSearch(): Promise<void> {
  const library = useLibraryStore();
  library.searchKeyword = '琅琊榜';
  library.searchResultsAll = [
    makeItem('dav-1', 'dav-1:m1', '琅琊榜 2015', 2015),
    makeItem('dav-2', 'dav-2:m9', '风起长林 2017', 2017),
  ];
  await new Promise((resolve) => setTimeout(resolve, SEARCH_AGGREGATE_MERGE_MS + 50));
}

/**
 * 等一次真实轮转：详情页的处理器是「写 kv → refresh() 重读 → 响应式更新」，
 * `flushPromises()` 只排空微任务，IDB 那几跳还没跑完，断言会拿到中间态。
 */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 30));
  await flushPromises();
}

/** 挂过的详情页：`resetAll()` 只清库，不会清模块级缓存，残留实例的读写会把上一个用例的状态带进来 */
const mounted = new Set<{ unmount: () => void }>();

async function mountDetail() {
  const pinia = createPinia();
  setActivePinia(pinia);
  const library = useLibraryStore();
  const detail: MediaDetail = {
    item: makeItem('dav-1', 'dav-1:m1', '琅琊榜 2015', 2015),
    lines: [LINE],
    episodes: [],
  } as MediaDetail;
  library.detail = detail;
  library.detailState = 'success';
  vi.spyOn(library, 'loadDetail').mockResolvedValue(undefined as never);

  const wrapper = mount(DetailView, {
    global: {
      plugins: [pinia],
      stubs: { Teleport: true, MergeSourcesSheet: MergeStub, MetaOverrideSheet: MetaStub },
    },
  });
  mounted.add(wrapper);
  await flushPromises();
  return wrapper;
}

/** 打开「更多操作」并点其中一项 */
async function pickMore(wrapper: Awaited<ReturnType<typeof mountDetail>>, label: string): Promise<void> {
  await wrapper.find('button[aria-label="更多操作"]').trigger('click');
  const item = wrapper.findAll('.sheet-list__item').find((b) => b.text() === label);
  if (!item) throw new Error(`更多操作里没有：${label}`);
  await item.trigger('click');
}

beforeEach(async () => {
  await resetAll();
  setActivePinia(createPinia());
  await mediaMergeService.refresh();
  await mediaOverlayService.refresh();
});

afterEach(() => {
  for (const wrapper of mounted) wrapper.unmount();
  mounted.clear();
});

describe('DetailView · 自定义元数据', () => {
  it('保存后标题换成自定义名，且落在当前 mediaId 的 kv 键上', async () => {
    const wrapper = await mountDetail();
    await pickMore(wrapper, '自定义名称与封面…');
    const meta = wrapper.findComponent(MetaStub);
    expect(meta.props('modelValue')).toBe(true);
    // 弹层拿的是未投影的原名做占位/提示
    expect(meta.props('originalTitle')).toBe('琅琊榜 2015');

    meta.vm.$emit('save', { title: '我自己起的名字', poster: '', episodeNames: {} });
    await settle();

    expect(await readKv('media.overlay.dav-1:m1')).toMatchObject({ title: '我自己起的名字' });
    expect(wrapper.find('.detail__nav-title').text()).toBe('我自己起的名字');
  });

  it('还原后标题回到源侧原名，kv 键被删掉', async () => {
    await mediaOverlayService.save('dav-1:m1', { title: '我自己起的名字' });
    await mediaOverlayService.refresh();
    const wrapper = await mountDetail();
    expect(wrapper.find('.detail__nav-title').text()).toBe('我自己起的名字');

    await pickMore(wrapper, '自定义名称与封面…');
    wrapper.findComponent(MetaStub).vm.$emit('reset');
    await settle();

    expect(await readKv('media.overlay.dav-1:m1')).toBeNull();
    expect(wrapper.find('.detail__nav-title').text()).toBe('琅琊榜 2015');
  });
});

describe('DetailView · 手动合并', () => {
  it('弹层没打开时不算候选，打开后才拿到其它作品组', async () => {
    const wrapper = await mountDetail();
    await seedSearch();
    expect(wrapper.findComponent(MergeStub).props('candidates')).toEqual([]);

    await pickMore(wrapper, '与其它作品合并…');
    const candidates = wrapper.findComponent(MergeStub).props('candidates') as Array<Record<string, unknown>>;
    // 自己那组被排除，只剩另一部
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({ root: '风起长林', label: '风起长林 2017' });
  });

  it('候选的 root 来自组键、label 才是显示名：另一组改过名也不会把边写歪', async () => {
    await mediaOverlayService.save('dav-2:m9', { title: '我给它起的名字' });
    await mediaOverlayService.refresh();
    const wrapper = await mountDetail();
    await seedSearch();
    await pickMore(wrapper, '与其它作品合并…');

    const candidates = wrapper.findComponent(MergeStub).props('candidates') as Array<Record<string, unknown>>;
    expect(candidates[0]).toMatchObject({ root: '风起长林', label: '我给它起的名字' });
  });

  it('候选的 root 走归组口径（年份与后缀噪声都洗掉），label 保留源侧写法', async () => {
    const wrapper = await mountDetail();
    const library = useLibraryStore();
    library.searchKeyword = '风起长林';
    library.searchResultsAll = [
      makeItem('dav-1', 'dav-1:m1', '琅琊榜 2015', 2015),
      makeItem('dav-2', 'dav-2:m9', '风起长林 HD版 2017', 2017),
    ];
    await new Promise((resolve) => setTimeout(resolve, SEARCH_AGGREGATE_MERGE_MS + 50));
    await pickMore(wrapper, '与其它作品合并…');

    const candidates = wrapper.findComponent(MergeStub).props('candidates') as Array<Record<string, unknown>>;
    // 写成 group.title 的话，边落进「风起长林 hd版 2017」这个根，归组时没有任何条目匹配得上
    expect(candidates[0]?.root).toBe('风起长林hd版');
    expect(candidates[0]?.label).toBe('风起长林 HD版 2017');
    expect(candidates[0]?.root).toBe(mediaMergeService.rootOf('风起长林 HD版 2017'));
  });

  it('并入写的是「原名洗出的根 → 目标根」，即使本片已经自定义过片名', async () => {
    await mediaOverlayService.save('dav-1:m1', { title: '我自己起的名字' });
    await mediaOverlayService.refresh();
    const wrapper = await mountDetail();
    await seedSearch();
    await pickMore(wrapper, '与其它作品合并…');

    wrapper.findComponent(MergeStub).vm.$emit('merge', {
      root: '风起长林',
      label: '风起长林 2017',
      year: 2017,
      itemCount: 1,
    });
    await settle();

    // 写成 media.merge.我自己起的名字 的话，归组时没有任何条目匹配得上，合并静默不生效
    expect(await readKv('media.merge.琅琊榜')).toMatchObject({ into: '风起长林' });
    expect(await kvRepo.keys()).not.toContain('media.merge.我自己起的名字');
    expect(mediaMergeService.effectiveRootOf('琅琊榜 2015')).toBe('风起长林');
  });

  it('已有边时「取消合并（拆回独立）」出现在更多操作里，点后边被删', async () => {
    await mediaMergeService.merge('琅琊榜', '风起长林');
    await mediaMergeService.refresh();
    const wrapper = await mountDetail();

    await pickMore(wrapper, '取消合并（拆回独立）');
    await settle();

    expect(await readKv('media.merge.琅琊榜')).toBeNull();
    expect(wrapper.findAll('.sheet-list__item').some((b) => b.text() === '取消合并（拆回独立）')).toBe(false);
  });

  it('没有边的时候不给「取消合并」入口（避免点了什么也没发生的死按钮）', async () => {
    const wrapper = await mountDetail();
    await wrapper.find('button[aria-label="更多操作"]').trigger('click');
    expect(wrapper.findAll('.sheet-list__item').some((b) => b.text() === '取消合并（拆回独立）')).toBe(false);
  });
});
