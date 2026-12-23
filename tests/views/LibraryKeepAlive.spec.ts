/**
 * HM-03A：库页在 KeepAlive 下的请求收口（视图接线）
 *
 * `LibraryView` 在 `App.vue` 的 `KeepAlive :include` 名单里——进详情/播放页只是失活，
 * 组件不卸载。所以「离场不再要这批结果」不能挂在 `onBeforeUnmount` 上（它根本不触发），
 * 必须由 `onDeactivated` 显式掐掉在飞分页并暂停无限滚动的 400ms 补触发。
 *
 * 本文件锁的就是这条装配链（store 侧行为在 `libraryBrowseCancellation.spec.ts`、
 * 组合式函数侧在 `useInfiniteScroll.spec.ts`）：
 * - 失活瞬间的在飞首页请求被作废，迟到响应不再上屏（骨架屏保持）；
 * - 回到库页（`onActivated`）把首屏补发回来，海报墙这才出现；
 * - 应用根部卸载时调用 `library.$dispose()`，在飞请求与定时器统一收口。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPinia, setActivePinia } from 'pinia';
import { KeepAlive, defineComponent, h, nextTick } from 'vue';
import { mount, type VueWrapper } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const library = vi.hoisted(() => {
  const listCategories = vi.fn(async () => []);
  return {
    browse: vi.fn(),
    listCategories,
    listCategoriesWithMeta: vi.fn(async () => ({
      categories: await listCategories(),
      fromCache: false,
      error: null,
    })),
    listAreas: vi.fn(async () => []),
    listRecent: vi.fn(async () => []),
    pickFallbackSource: vi.fn(async () => null),
  };
});

vi.mock('@/services/libraryService', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@/services/libraryService')>();
  return { ...mod, libraryService: { ...mod.libraryService, ...library } };
});

vi.mock('vue-router', () => ({
  useRoute: () => ({ query: { sourceId: 'src-1' }, path: '/library', name: 'library' }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  onBeforeRouteLeave: () => undefined,
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ info: vi.fn(), success: vi.fn(), error: vi.fn(), warning: vi.fn() }),
}));

vi.mock('@/services/sourceService', () => ({
  sourceService: {
    list: vi.fn(async () => [
      {
        id: 'src-1',
        key: 'src-1',
        name: '测试源',
        type: 'site',
        enabled: true,
        builtin: false,
        sort: 0,
        baseUrl: 'https://example.test',
        pathPrefix: null,
        auth: { mode: 'none', username: null, password: null, token: null },
        headers: {},
        ext: null,
        subscriptionId: null,
        warning: null,
        health: 'unknown',
        healthCheckedAt: null,
        lastErrorCode: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ]),
    getDefault: vi.fn(async () => null),
    get: vi.fn(async () => null),
    save: vi.fn(),
    remove: vi.fn(),
  },
}));

import LibraryView from '@/views/LibraryView.vue';
import type { MediaItem } from '@/types';

const settle = async (times = 6): Promise<void> => {
  for (let i = 0; i < times; i += 1) {
    await nextTick();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

function makeItem(): MediaItem {
  return {
    id: 'src-1:1',
    sourceId: 'src-1',
    sourceItemId: '1',
    title: '测试条目',
    originalTitle: null,
    type: 'movie',
    year: 2026,
    area: null,
    genres: [],
    tags: [],
    rating: null,
    posterUrl: 'https://cover.test/1.jpg',
    backdropUrl: null,
    description: null,
    durationSec: null,
    episodeCount: null,
    titleLower: '测试条目',
    isDemo: false,
    cachedAt: 1,
    updatedAt: 1,
  };
}

const Stub = defineComponent({ name: 'DetailStub', render: () => h('div', '详情页') });

const Host = defineComponent({
  render() {
    return h(KeepAlive, { include: ['LibraryView'] }, () =>
      this.current === 'library' ? h(LibraryView) : h(Stub),
    );
  },
  data: () => ({ current: 'library' }),
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

let wrapper: VueWrapper<InstanceType<typeof Host>>;
let container: HTMLDivElement;

beforeEach(() => {
  setActivePinia(createPinia());
  library.browse.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
});

describe('媒体库 KeepAlive 失活收口（HM-03A）', () => {
  it('失活作废在飞首页，迟到响应不上屏；返回后补发一次才渲染', async () => {
    const gate = deferred<unknown>();
    library.browse.mockImplementationOnce(() => gate.promise);
    wrapper = mount(Host, { attachTo: container, global: { plugins: [createPinia()] } });
    await settle();

    expect(library.browse).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.poster-grid'), '首屏在飞时应是骨架屏').toBeTruthy();
    expect(container.textContent).not.toContain('测试条目');

    // 进详情：库页失活（不卸载）
    wrapper.vm.current = 'detail';
    await settle();
    expect(container.querySelector('[data-route="library"]')).toBeNull();

    // 迟到的首页响应落地——没人看的这一批不能上屏
    gate.resolve({ items: [makeItem()], total: 1, page: 1, pageSize: 20, hasMore: false });
    await settle();
    expect(container.textContent).not.toContain('测试条目');

    // 返回库页：补发首屏，这次的结果才渲染
    library.browse.mockResolvedValueOnce({
      items: [makeItem()],
      total: 1,
      page: 1,
      pageSize: 20,
      hasMore: false,
    });
    wrapper.vm.current = 'library';
    await settle();
    await vi.waitFor(() => expect(library.browse).toHaveBeenCalledTimes(2), { timeout: 3000 });
    await settle();

    expect(container.textContent).toContain('测试条目');
    expect(container.querySelector('.poster-grid')).toBeTruthy();
  });

  it('应用根部卸载时收口库 store（源码级守卫）', () => {
    // App.vue 挂真实路由太重，这里只钉「接线点存在且挂在卸载上」：
    // 各 store 的 `$dispose` 以前只是定义在 store 里、没人调用，等于生命周期契约是空的。
    const app = readFileSync(join(process.cwd(), 'src/App.vue'), 'utf8');
    expect(app).toContain('library.$dispose()');
    const block = app.split('onUnmounted(')[1] ?? '';
    expect(block.split('\n').slice(0, 10).join('\n')).toContain('library.$dispose()');
  });
});
