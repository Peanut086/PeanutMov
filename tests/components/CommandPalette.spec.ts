/**
 * B6 · CommandPalette 宿主
 *
 * 只验宿主的「聚合 + 分派 + 快捷键」逻辑：把 UiCommand 原语换成可编排的桩（reka 的
 * 指针/键盘交给 UiCommand.spec 单验），库查询走 mock，路由用一个内存 router 注入。
 *
 * 钉住的契约：
 * 1. 非 hover（触屏/安卓）→ 一个节点都不渲染（触屏零开销）；
 * 2. 空词 → 出「页面」直达（吃路由表 meta.title），有最近 → 出「最近」；
 * 3. 输入词 → 按标题/路径过滤导航，命中「观看历史」；
 * 4. 本地片库结果经 ≥200ms 防抖后并入「本地片库」组，超长（>64）不查；
 * 5. 选路由命令 → router.push({name}) 且关面板；选片库命令 → 跳片库定位该作品；
 * 6. window 捕获阶段 Ctrl/Cmd+K 开合面板并 preventDefault（不被播放页当锁屏）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';

import CommandPalette from '@/components/common/CommandPalette.vue';
import { libraryService } from '@/services/libraryService';
import { clearCommandRecents, pushCommandRecent } from '@/services/commandRecents';
import { useUiStore } from '@/stores/uiStore';

vi.mock('@/components/ui/UiCommand.vue', () => ({
  default: {
    name: 'UiCommand',
    props: {
      open: { type: Boolean, default: false },
      groups: { type: Array, default: () => [] },
      query: { type: String, default: '' },
    },
    emits: ['update:open', 'update:query', 'select'],
    template: `
      <div class="cmd-stub" :data-open="String(open)">
        <input class="cmd-input" :value="query" @input="$emit('update:query', $event.target.value)" />
        <div v-for="g in groups" :key="g.label" class="cmd-group">
          <div class="cmd-group-label">{{ g.label }}</div>
          <button
            v-for="it in g.items"
            :key="it.id"
            class="cmd-item"
            :data-id="it.id"
            @click="$emit('select', it.id)"
          >{{ it.label }}</button>
        </div>
      </div>
    `,
  },
}));

vi.mock('@/services/libraryService', () => ({
  libraryService: { queryLocalLibrary: vi.fn(async () => ({ items: [] })) },
}));

const queryLocalLibrary = vi.mocked(libraryService.queryLocalLibrary);

const mounted: ReturnType<typeof mount>[] = [];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let pushSpy: any;

function stubHover(matches: boolean): void {
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query: string) =>
      ({
        matches,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }) as unknown as MediaQueryList,
  );
}

function mountPalette() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'root', component: { template: '<div/>' } },
      { path: '/:all(.*)', name: 'catch', component: { template: '<div/>' } },
    ],
  });
  pushSpy = vi.spyOn(router, 'push').mockResolvedValue(undefined);
  const wrapper = mount(CommandPalette, { global: { plugins: [router] } });
  mounted.push(wrapper);
  return wrapper;
}

function stub() {
  return mounted[mounted.length - 1]!.findComponent({ name: 'UiCommand' });
}

beforeEach(() => {
  setActivePinia(createPinia());
  vi.useFakeTimers();
  stubHover(true);
  clearCommandRecents();
  queryLocalLibrary.mockReset();
  queryLocalLibrary.mockResolvedValue({ items: [] } as never);
});

afterEach(() => {
  while (mounted.length) mounted.pop()?.unmount();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('CommandPalette · 平台门控', () => {
  it('非 hover（触屏/安卓）→ 一个节点都不渲染', () => {
    stubHover(false);
    const wrapper = mountPalette();
    expect(wrapper.find('.cmd-stub').exists()).toBe(false);
    // v-if 关掉后只剩 Vue 的占位注释，没有任何真实元素节点
    expect(wrapper.html()).toBe('<!--v-if-->');
  });
});

describe('CommandPalette · 聚合', () => {
  it('空词给「页面」直达（吃路由表标题）', () => {
    useUiStore().openPalette();
    mountPalette();
    const labels = mounted[0]!.findAll('.cmd-group-label').map((n) => n.text());
    expect(labels).toContain('页面');
    const items = mounted[0]!.findAll('.cmd-item').map((n) => n.text());
    expect(items).toEqual(expect.arrayContaining(['首页', '媒体库', '下载']));
  });

  it('有最近使用 → 出「最近」组', () => {
    pushCommandRecent({ kind: 'route', name: 'history', label: '观看历史' });
    useUiStore().openPalette();
    mountPalette();
    const labels = mounted[0]!.findAll('.cmd-group-label').map((n) => n.text());
    expect(labels).toContain('最近');
    expect(mounted[0]!.findAll('.cmd-item').map((n) => n.text())).toContain('观看历史');
  });

  it('输入词按标题过滤导航，命中「观看历史」', async () => {
    useUiStore().openPalette();
    mountPalette();
    stub().vm.$emit('update:query', '历史');
    await vi.advanceTimersByTimeAsync(0);
    await flushPromises();
    const items = mounted[0]!.findAll('.cmd-item').map((n) => n.text());
    expect(items).toContain('观看历史');
  });

  it('本地片库结果经防抖后并入「本地片库」组', async () => {
    queryLocalLibrary.mockResolvedValue({
      items: [{ workId: 'w1', title: '士兵突击', year: 2006 }],
    } as never);
    useUiStore().openPalette();
    mountPalette();
    stub().vm.$emit('update:query', '士兵');
    await vi.advanceTimersByTimeAsync(200);
    await flushPromises();
    const labels = mounted[0]!.findAll('.cmd-group-label').map((n) => n.text());
    expect(labels).toContain('本地片库');
    expect(mounted[0]!.findAll('.cmd-item').map((n) => n.text())).toContain('士兵突击');
    expect(queryLocalLibrary).toHaveBeenCalledWith(
      expect.objectContaining({ keyword: '士兵', pageSize: 8 }),
    );
  });

  it('超长关键词（>64）不查片库', async () => {
    useUiStore().openPalette();
    mountPalette();
    stub().vm.$emit('update:query', '字'.repeat(65));
    await vi.advanceTimersByTimeAsync(400);
    await flushPromises();
    expect(queryLocalLibrary).not.toHaveBeenCalled();
  });
});

describe('CommandPalette · 执行命令', () => {
  it('选路由命令 → push({name}) 且关面板', async () => {
    useUiStore().openPalette();
    mountPalette();
    stub().vm.$emit('select', 'route:history');
    await flushPromises();
    expect(pushSpy).toHaveBeenCalledWith({ name: 'history' });
    expect(useUiStore().paletteOpen).toBe(false);
  });

  it('选片库命令 → 跳片库定位该作品并关面板', async () => {
    queryLocalLibrary.mockResolvedValue({ items: [{ workId: 'w9', title: '战狼' }] } as never);
    useUiStore().openPalette();
    mountPalette();
    stub().vm.$emit('update:query', '战狼');
    await vi.advanceTimersByTimeAsync(200);
    await flushPromises();
    stub().vm.$emit('select', 'work:w9');
    await flushPromises();
    const call = pushSpy.mock.calls.find(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (c: any[]) => (c[0] as { name?: string })?.name === 'library',
    );
    expect(call, '应导航到 library 定位该作品').toBeTruthy();
    expect(useUiStore().paletteOpen).toBe(false);
  });

  it('执行后写入最近使用', async () => {
    useUiStore().openPalette();
    mountPalette();
    stub().vm.$emit('select', 'route:history');
    await flushPromises();
    expect(globalThis.localStorage?.getItem('peanutmov.commandPalette.recents')).toContain('history');
  });
});

describe('CommandPalette · Ctrl/Cmd+K', () => {
  it('捕获阶段开合面板并 preventDefault', () => {
    mountPalette();
    const ui = useUiStore();
    const down = (key: string, mod: 'ctrlKey' | 'metaKey') => {
      const ev = new KeyboardEvent('keydown', { key, cancelable: true, bubbles: true });
      Object.defineProperty(ev, mod, { value: true });
      window.dispatchEvent(ev);
      return ev;
    };
    expect(ui.paletteOpen).toBe(false);
    expect(down('k', 'ctrlKey').defaultPrevented).toBe(true);
    expect(ui.paletteOpen).toBe(true);
    down('k', 'metaKey');
    expect(ui.paletteOpen).toBe(false);
  });

  it('普通 k（无修饰）不触发面板', () => {
    mountPalette();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', cancelable: true, bubbles: true }));
    expect(useUiStore().paletteOpen).toBe(false);
  });
});
