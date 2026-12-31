/**
 * SHARE-CODE-IMPORT：搜索页消费「带订阅地址」的观影口令
 *
 * 接收侧这一页是唯一入口，锁四条：
 * - 搜不到 + 口令带了订阅：只把人送到**现有的**导入页（地址原样进 query），本页一行库都不写；
 * - 从导入页返回（KeepAlive 的 onActivated）自动再消费一次，且这次不再弹走——否则两页来回打转；
 * - 老口令没有那一格：留在本页走原有提示，不发生跳转；
 * - 搜得到时绝不提导入：带地址只是为了兜底，不是每次都插一道导入。
 */
import { createPinia, setActivePinia } from 'pinia';
import { mount, type VueWrapper } from '@vue/test-utils';
import { KeepAlive, defineComponent, h, nextTick } from 'vue';
import { routeLocationKey, routerKey } from 'vue-router';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const toastH = vi.hoisted(() => ({ info: vi.fn(), success: vi.fn(), error: vi.fn(), warning: vi.fn() }));
const routerPush = vi.hoisted(() => vi.fn());

vi.mock('@/composables/useToast', () => ({ useToast: () => toastH }));

import SearchView from '@/views/SearchView.vue';
import SearchBar from '@/components/common/SearchBar.vue';
import { encodeShareCode } from '@/services/shareCodeService';
import { discardShareImportSession, markShareImportContinue } from '@/services/shareImportSession';
import { libraryService } from '@/services/libraryService';
import { settingsService } from '@/services/settingsService';
import { sourceRepo } from '@/db/repositories/sourceRepo';
import { useSourceStore } from '@/stores/sourceStore';
import type { MediaItem, SearchResult, Source } from '@/types';
import { resetAll } from '../unit/helpers';

const SUB_URL = 'https://sub.example.com/8f2a/repo.json?token=abc123';
const COORDS = { title: '三体', year: 2019, episodeNumber: null, positionSec: 0 };

function code(withUrl: boolean): string {
  return encodeShareCode(withUrl ? { ...COORDS, sourceUrl: SUB_URL } : COORDS);
}

function makeItem(title: string, year = 2019, id = `demo:${title}`): MediaItem {
  const now = Date.now();
  return {
    id,
    sourceId: 'demo',
    sourceItemId: id,
    title,
    originalTitle: null,
    type: 'movie',
    year,
    area: null,
    genres: [],
    tags: [],
    rating: null,
    posterUrl: null,
    backdropUrl: null,
    description: null,
    durationSec: null,
    episodeCount: null,
    titleLower: title.toLowerCase(),
    isDemo: false,
    cachedAt: now,
    updatedAt: now,
  } as MediaItem;
}

function remote(over: Partial<SearchResult> = {}): SearchResult {
  return {
    items: [],
    sourceIds: [],
    failed: [],
    candidates: 0,
    filteredOut: 0,
    skippedSourceIds: [],
    localTruncated: false,
    ...over,
  };
}

function makeSource(): Source {
  const now = Date.now();
  return {
    id: 'demo',
    key: 'demo',
    name: '演示源',
    type: 'site',
    enabled: true,
    builtin: false,
    sort: 0,
    baseUrl: 'https://demo.example.com',
    pathPrefix: null,
    auth: { mode: 'none', username: null, password: null, token: null },
    headers: {},
    ext: null,
    // 这一份就是口令里那条订阅：搜到时用得上，搜不到时对方导的也是它
    subscriptionId: SUB_URL,
    warning: null,
    health: 'unknown',
    healthCheckedAt: null,
    lastErrorCode: null,
    autoDisabledAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

const ImportStub = defineComponent({ name: 'ImportStub', render: () => h('div', '导入页') });

/** SearchView 在 App.vue 的 KeepAlive 名单里，返程走 onActivated——测试用同样的壳才验得到 */
const Host = defineComponent({
  render() {
    return h(KeepAlive, { include: ['SearchView'] }, () => (this.away ? h(ImportStub) : h(SearchView)));
  },
  data: () => ({ away: false }),
});

async function flush(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  await nextTick();
}

let container: HTMLDivElement;

async function mountView(result: SearchResult): Promise<VueWrapper<InstanceType<typeof Host>>> {
  await sourceRepo.save(makeSource());
  await useSourceStore().load();
  vi.spyOn(libraryService, 'search').mockResolvedValue(result);
  const host = mount(Host, {
    attachTo: container,
    global: {
      provide: {
        [routerKey as unknown as symbol]: { push: routerPush, replace: vi.fn(), back: vi.fn(), go: vi.fn() },
        [routeLocationKey as unknown as symbol]: {
          query: {},
          params: {},
          path: '/search',
          fullPath: '/search',
          hash: '',
          matched: [],
        },
      },
    },
  });
  await flush();
  return host;
}

/** 真实路线：把口令粘进搜索框回车（submitSearch 才是不把口令当搜索词的那条路） */
async function pasteAndSubmit(host: VueWrapper<InstanceType<typeof Host>>, text: string): Promise<void> {
  host.findComponent(SearchBar).vm.$emit('search', text);
  await flush();
}

/** 先让在途查询落地再卸载：不然渲染补丁会打在已经拆掉的 DOM 上 */
async function close(host: VueWrapper<InstanceType<typeof Host>>): Promise<void> {
  await flush();
  host.unmount();
}

beforeAll(async () => {
  await resetAll();
});

beforeEach(() => {
  setActivePinia(createPinia());
  settingsService.__resetCache();
  routerPush.mockReset();
  toastH.info.mockReset();
  toastH.success.mockReset();
  toastH.error.mockReset();
  discardShareImportSession();
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(() => {
  container.remove();
  vi.restoreAllMocks();
});

describe('SearchView · 口令附带订阅的接收分支（SHARE-CODE-IMPORT）', () => {
  it('搜不到 + 口令带订阅：送去导入页，地址原样进 query，本页不替用户落库', async () => {
    const host = await mountView(remote());

    await pasteAndSubmit(host, code(true));

    expect(routerPush).toHaveBeenCalledTimes(1);
    const target = routerPush.mock.calls[0]?.[0] as { path: string; query: Record<string, string> };
    expect(target.path).toBe('/settings/sources/import');
    expect(target.query.url).toBe(SUB_URL);
    expect(toastH.info).toHaveBeenCalledWith(expect.stringContaining('带你去导入'));
    expect(toastH.info.mock.calls.at(-1)?.[0]).toContain('sub.example.com');
    // 搜索框里换成片名，口令文本没有变成一次普通搜索
    expect(libraryService.search).toHaveBeenCalledWith(expect.objectContaining({ keyword: '三体' }));
    await close(host);
  });

  it('导入页确认「继续查找」后才返程重搜，且不再弹走', async () => {
    const host = await mountView(remote());
    await pasteAndSubmit(host, code(true));
    expect(routerPush).toHaveBeenCalledTimes(1);
    const target = routerPush.mock.calls[0]?.[0] as { query: Record<string, string> };
    expect(target.query.shareImport).toBeTruthy();
    markShareImportContinue(target.query.shareImport);

    // 去导入页 → 回来：KeepAlive 缓存实例，只跑 onActivated
    host.vm.away = true;
    await flush();
    host.vm.away = false;
    await flush();

    expect(routerPush).toHaveBeenCalledTimes(1);
    expect(libraryService.search).toHaveBeenCalledTimes(2);
    expect(toastH.info.mock.calls.at(-1)?.[0]).toContain('确认那条订阅已导入');
    await close(host);
  });

  it('普通返回或取消导入：不触发返程重搜', async () => {
    const host = await mountView(remote());
    await pasteAndSubmit(host, code(true));
    expect(routerPush).toHaveBeenCalledTimes(1);
    const before = vi.mocked(libraryService.search).mock.calls.length;

    host.vm.away = true;
    await flush();
    host.vm.away = false;
    await flush();

    expect(routerPush).toHaveBeenCalledTimes(1);
    expect(libraryService.search).toHaveBeenCalledTimes(before);
    await close(host);
  });

  it('老口令没有那一格：留在本页，走原来那句「先导入包含这部影片的源」', async () => {
    const host = await mountView(remote());

    await pasteAndSubmit(host, code(false));

    expect(routerPush).not.toHaveBeenCalled();
    expect(toastH.info).toHaveBeenCalledWith(expect.stringContaining('先导入包含这部影片的源再回来试试'));
    await close(host);
  });

  it('搜得到就绝不提导入：带地址只是兜底，并且口令不进搜索历史', async () => {
    const update = vi.spyOn(settingsService, 'update').mockResolvedValue(undefined as never);
    const host = await mountView(remote({ items: [makeItem('三体')], sourceIds: ['demo'] }));
    const text = code(true);

    await pasteAndSubmit(host, text);

    expect(routerPush).toHaveBeenCalledTimes(1);
    const target = routerPush.mock.calls[0]?.[0] as { name: string; params: Record<string, string> };
    expect(target.name).toBe('player');
    expect(target.params.mediaId).toBe('demo:三体');
    expect(toastH.success).toHaveBeenCalledWith(expect.stringContaining('已按口令找到'));
    expect(update).not.toHaveBeenCalledWith(expect.objectContaining({ searchHistory: expect.arrayContaining([text]) }));
    await close(host);
  });
});

describe('SearchView · 口令作品与指定集守卫', () => {
  it('同名不同年份且口令没带年份：先展示候选，不自动播放', async () => {
    const old = makeItem('三体', 2008, 'demo:old');
    const remake = makeItem('三体', 2019, 'demo:remake');
    const host = await mountView(remote({ items: [old, remake], sourceIds: ['demo'] }));

    await pasteAndSubmit(host, encodeShareCode({ title: '三体', year: null, episodeNumber: null, positionSec: 0 }));

    expect(routerPush).not.toHaveBeenCalled();
    expect(host.find('.share-code-choices').exists()).toBe(true);
    const choices = host.findAll('.share-code-choices .history-chip__main');
    expect(choices).toHaveLength(2);
    await choices[0]!.trigger('click');
    await flush();

    expect(routerPush).toHaveBeenCalledWith({
      name: 'player',
      params: { mediaId: 'demo:old' },
      query: {},
    });
    await close(host);
  });

  it('口令指定集不存在：停在详情选集，不把进度套到首集', async () => {
    const item = makeItem('三体');
    const host = await mountView(remote({ items: [item], sourceIds: ['demo'] }));
    vi.spyOn(libraryService, 'getDetail').mockResolvedValue({
      item,
      lines: [],
      episodes: [],
    });

    await pasteAndSubmit(
      host,
      encodeShareCode({ title: '三体', year: 2019, episodeNumber: 5, positionSec: 120 }),
    );

    expect(routerPush).toHaveBeenCalledTimes(1);
    expect(routerPush.mock.calls[0]?.[0]).toMatchObject({
      name: 'detail',
      params: { mediaId: 'demo:三体' },
    });
    expect(toastH.info).toHaveBeenCalledWith(expect.stringContaining('没有第 5 集'));
    await close(host);
  });

  it('口令指定集存在：带集号和时间点进播放器', async () => {
    const item = makeItem('三体');
    const host = await mountView(remote({ items: [item], sourceIds: ['demo'] }));
    vi.spyOn(libraryService, 'getDetail').mockResolvedValue({
      item,
      lines: [],
      episodes: [{ id: 'ep-5', mediaId: item.id, sourceId: 'demo', lineId: 'line-a', number: 5, title: '第5集', durationSec: 600, subtitles: [], updatedAt: Date.now() }],
    });

    await pasteAndSubmit(
      host,
      encodeShareCode({ title: '三体', year: 2019, episodeNumber: 5, positionSec: 120 }),
    );

    expect(routerPush).toHaveBeenCalledWith({
      name: 'player',
      params: { mediaId: 'demo:三体' },
      query: { ep: '5', t: '120' },
    });
    await close(host);
  });

  it('旧口令请求晚返回：用户已开始新搜索时不得再跳播放器', async () => {
    const host = await mountView(remote());
    let resolveFirst!: (result: SearchResult) => void;
    const first = new Promise<SearchResult>((resolve) => {
      resolveFirst = resolve;
    });
    vi.mocked(libraryService.search)
      .mockImplementationOnce(() => first)
      .mockResolvedValueOnce(remote({ items: [makeItem('别的片')], sourceIds: ['demo'] }));

    host.findComponent(SearchBar).vm.$emit('search', code(false));
    await flush();
    host.findComponent(SearchBar).vm.$emit('search', '别的片');
    await flush();
    resolveFirst(remote({ items: [makeItem('三体')], sourceIds: ['demo'] }));
    await flush();

    expect(routerPush).not.toHaveBeenCalled();
    await close(host);
  });
});
