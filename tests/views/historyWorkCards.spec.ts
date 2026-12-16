import { DOMWrapper, flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const routerPush = vi.fn();

vi.mock('vue-router', () => ({
  useRoute: () => ({ params: {}, query: {} }),
  useRouter: () => ({ push: routerPush, replace: vi.fn(), back: vi.fn() }),
}));

import HistoryListItem from '@/components/media/HistoryListItem.vue';
import ToastHost from '@/components/common/ToastHost.vue';
import WorkHistoryItem from '@/components/media/WorkHistoryItem.vue';
import HistoryView from '@/views/HistoryView.vue';
import { historyRepo } from '@/db/repositories/historyRepo';
import { kvRepo } from '@/db/repositories/kvRepo';
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { playbackProgressRepo } from '@/db/repositories/playbackProgressRepo';
import { sourceRepo } from '@/db/repositories/sourceRepo';
import { workHistoryRepo } from '@/db/repositories/workHistoryRepo';
import { KV_KEY_HI_WORK_HISTORY_REBUILT } from '@/db/kvKeys';
import { historyService } from '@/services/historyService';
import { localWorkIdOf } from '@/services/localWorkProjectionService';
import { mediaMergeService } from '@/services/mediaMerge';
import { dirOfPath } from '@/shared/localPaths';
import { useHistoryStore } from '@/stores/historyStore';
import { useSourceStore } from '@/stores/sourceStore';
import { useUiStore } from '@/stores/uiStore';
import type { HistoryRecord, LocalFileEntry, PlaybackProgressRecord, Source } from '@/types';

import { resetAll, tick, FIXED_NOW } from '../unit/helpers';

/**
 * 历史页的作品卡（HI-01 批次 D）
 *
 * 服务层的结论在 `tests/services/workHistoryService.spec.ts` 里已经钉死了，这里只验**界面确实按
 * 投影那一面在走**的四件事：跨源折成一张卡、展开层是实时读的事实行、整组删除与撤销真的三面同动、
 * 三类重播线索各自走对路由。这四条都是「服务对了、页面照样错」的典型落点。
 */

const T0 = FIXED_NOW;

function historyRow(over: Partial<HistoryRecord> = {}): HistoryRecord {
  const sourceId = over.sourceId ?? 'src-a';
  const mediaId = over.mediaId ?? 'media-a';
  return {
    id: `${sourceId}:${mediaId}`,
    sourceId,
    mediaId,
    episodeId: `${mediaId}:l1:3`,
    episodeNumber: 3,
    title: '士兵突击',
    posterUrl: 'https://example.com/a.jpg',
    positionSec: 120,
    durationSec: 600,
    progress: 0.2,
    finished: false,
    totalEpisodes: 30,
    createdAt: T0 - 900_000,
    updatedAt: T0 - 60_000,
    ...over,
  };
}

function versionRow(over: Partial<PlaybackProgressRecord> = {}): PlaybackProgressRecord {
  return {
    id: 'dl:task-1',
    origin: 'download',
    showKey: 's:士兵突击#1',
    season: 1,
    episodeNumber: 8,
    episodeId: 'ep-8',
    sourceId: 'src-a',
    mediaId: 'media-a',
    lineId: 'line-1',
    taskId: 'task-1',
    fileId: null,
    fileRevision: null,
    rootId: '',
    positionSec: 300,
    durationSec: 600,
    finished: false,
    rev: 0,
    sessionId: 'sess-a',
    title: '士兵突击',
    createdAt: T0 - 800_000,
    updatedAt: T0 - 30_000,
    ...over,
  };
}

function localFile(over: Partial<LocalFileEntry> = {}): LocalFileEntry {
  const relativePath = over.relativePath ?? '士兵突击/士兵突击.EP05.mkv';
  return {
    id: 'file-9',
    rootId: 'root-1',
    relativePath,
    name: relativePath.split('/').pop() ?? relativePath,
    ext: 'mkv',
    kind: 'video',
    documentId: null,
    mimeType: null,
    size: 1000,
    mtimeMs: T0,
    firstSeenAt: T0,
    lastSeenAt: T0,
    lastScanId: 'run-1',
    ...over,
  };
}

function makeSource(id: string): Source {
  return {
    id,
    key: id,
    name: `源 ${id}`,
    type: 'alist',
    enabled: true,
    builtin: false,
    sort: 0,
    baseUrl: 'https://alist.example.com',
    pathPrefix: null,
    auth: { mode: 'none', username: null, password: null, token: null },
    headers: {},
    ext: null,
    subscriptionId: null,
    warning: null,
    health: 'unknown',
    healthCheckedAt: null,
    lastErrorCode: null,
    createdAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
  };
}

const wrappers: Array<{ unmount: () => void }> = [];

function settleMount(): VueWrapper {
  const host = mount(ToastHost, { attachTo: document.body, global: { stubs: { Teleport: true } } });
  wrappers.push(host);
  const view = mount(HistoryView, { global: { stubs: { Teleport: true } } });
  wrappers.push(view);
  return view;
}

/** 投影补建是七八段串行事务，靠轮数碰运气只会让用例按时序抖动 */
async function mountHistory(): Promise<VueWrapper> {
  const history = useHistoryStore();
  await Promise.all([history.load(), history.loadWorks()]);
  const view = settleMount();
  await settle();
  return view;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await flushPromises();
    await tick(1);
  }
}

/**
 * 投影的重算是一串串行事务（点查事实行 → 读卡 → 按账本读回全组 → 覆盖写 → 发事件 → 页面重读），
 * 固定轮数的 `settle()` 在满载套件里会赌输（同款用例曾单独跑绿、整批跑红）。
 * 轮询到成立为止：真不成立时照样红，但报的是断言差异而不是时序。
 */
async function settleUntil(predicate: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 30; i += 1) {
    await flushPromises();
    await tick(1);
    if (await predicate()) break;
  }
  // 成立之后再多排两轮：`StateView` 的 keyed 替换与 store 订阅里的后续读要等 Vue 的调度器
  // 跑完才在 DOM 上看得见；一成立就返回会看见「数据有了、卡片还没有」，还会把在飞的事务漏给下个用例。
  for (let i = 0; i < 2; i += 1) {
    await flushPromises();
    await tick(1);
  }
}

function actionButton(): DOMWrapper<Element> {
  const el = document.querySelector('.toast__action');
  if (!el) throw new Error('撤销按钮没渲染出来');
  return new DOMWrapper(el);
}

beforeEach(async () => {
  routerPush.mockClear();
  setActivePinia(createPinia());
  await resetAll();
  await sourceRepo.save(makeSource('src-a'));
  await sourceRepo.save(makeSource('src-b'));
  // `mergeTable()` 读的是模块级响应式表，`resetAll` 只清库不清它
  await mediaMergeService.refresh();
});

afterEach(() => {
  for (const wrapper of wrappers.reverse()) wrapper.unmount();
  wrappers.length = 0;
});

describe('卡面按作品折叠', () => {
  it('跨源两条记录只出一张卡，脚上报出源数', async () => {
    await historyRepo.saveMany([
      historyRow({ sourceId: 'src-a', mediaId: 'm1', updatedAt: T0 - 500_000 }),
      historyRow({ sourceId: 'src-b', mediaId: 'm2', title: '士兵突击 2007', updatedAt: T0 - 300_000 }),
    ]);

    const view = await mountHistory();
    const history = useHistoryStore();
    expect(history.works.map((card) => card.id)).toEqual(['士兵突击']);
    expect(view.findAllComponents(WorkHistoryItem)).toHaveLength(1);

    const card = view.findComponent(WorkHistoryItem);
    expect(card.text()).toContain('士兵突击 2007');
    expect(card.text()).toContain('第 3 集');
    expect(card.text()).toContain('2 个源');
    // 起播线索取最近那一行：源、条目、线路同源，不会「进度是 A、点播打到 B」
    expect(card.text()).toContain('看到');
  });

  it('版本行与历史行同刻平局时以版本行说话（下载记录更近）', async () => {
    await historyRepo.saveMany([historyRow({ id: 'src-a:media-a', sourceId: 'src-a', mediaId: 'media-a', updatedAt: T0 - 60_000, positionSec: 60 })]);
    await playbackProgressRepo.saveMany([versionRow({ updatedAt: T0 - 60_000, positionSec: 300 })]);

    const view = await mountHistory();
    const card = useHistoryStore().works[0];
    expect(card.episodeNumber).toBe(8);
    expect(view.findComponent(WorkHistoryItem).text()).toContain('第 8 集');
  });

  it('源被删掉后卡上标「源已移除」，点了不起播', async () => {
    await historyRepo.saveMany([historyRow({ sourceId: 'src-a', mediaId: 'm1' })]);
    const view = await mountHistory();

    await sourceRepo.remove('src-a');
    await useSourceStore().load();
    await settle();

    const card = view.findComponent(WorkHistoryItem);
    expect(card.text()).toContain('源已移除');
    card.vm.$emit('select', useHistoryStore().works[0]);
    await settle();

    expect(routerPush).not.toHaveBeenCalled();
    expect(useUiStore().toasts.some((toast) => toast.text.includes('源已移除'))).toBe(true);
  });
});

describe('展开层实时读事实行（决策 W6）', () => {
  it('展开才点查各源记录，收起再展开读到别处改过的行', async () => {
    await historyRepo.saveMany([
      historyRow({ sourceId: 'src-a', mediaId: 'm1', positionSec: 111, updatedAt: T0 - 500_000 }),
      historyRow({ sourceId: 'src-b', mediaId: 'm2', positionSec: 222, updatedAt: T0 - 300_000 }),
    ]);
    const view = await mountHistory();

    expect(view.findAllComponents(HistoryListItem)).toHaveLength(0);
    view.find('.work-row__expand').trigger('click');
    await settleUntil(() => view.findAllComponents(HistoryListItem).length === 2);

    const rows = view.findAllComponents(HistoryListItem);
    expect(rows).toHaveLength(2);
    expect(rows[0].text()).toContain('看到 3:42');

    // 绕过页面改事实行：展开层读的是库，不是卡里抄下来的摘要
    await historyRepo.save(historyRow({ sourceId: 'src-b', mediaId: 'm2', positionSec: 444, updatedAt: T0 - 300_000 }));
    view.find('.work-row__expand').trigger('click');
    await settleUntil(() => view.findAllComponents(HistoryListItem).length === 0);
    view.find('.work-row__expand').trigger('click');
    await settleUntil(() => view.findAllComponents(HistoryListItem)[0]?.text().includes('看到 7:24') === true);

    const reread = view.findAllComponents(HistoryListItem);
    expect(reread).toHaveLength(2);
    expect(reread[0].text()).toContain('看到 7:24');
    // 卡片正文仍由投影说了算（写穿/重建才动它），两本账不因展开而漂移
    expect(useHistoryStore().works[0].positionSec).toBe(222);
  });

  it('账本指不到任何历史行时展开层给出说明而不是空白', async () => {
    const record = historyRow();
    await historyRepo.save(record);
    const view = await mountHistory();
    // 直接抹掉事实行但不走服务（模拟外部清账）：账本还在，行已经没了
    await historyRepo.remove(record.id);

    view.find('.work-row__expand').trigger('click');
    await settleUntil(() => view.find('.work-row__sources').exists());

    expect(view.findAllComponents(HistoryListItem)).toHaveLength(0);
    expect(view.find('.work-row__sources').text()).toContain('这些记录已被清理');
  });
});

describe('整组删除与撤销（决策 W4）', () => {
  it('删一张卡带走历史行与版本行，撤销把三面原样放回', async () => {
    await historyRepo.saveMany([
      historyRow({ sourceId: 'src-a', mediaId: 'm1', updatedAt: T0 - 500_000 }),
      historyRow({ sourceId: 'src-b', mediaId: 'm2', updatedAt: T0 - 300_000 }),
      historyRow({ sourceId: 'src-a', mediaId: 'other', title: '我的团长我的团', updatedAt: T0 - 400_000 }),
    ]);
    await playbackProgressRepo.saveMany([versionRow()]);
    const view = await mountHistory();
    expect(useHistoryStore().works.map((card) => card.id)).toEqual(['士兵突击', '我的团长我的团']);

    const target = useHistoryStore().works[0];
    view.findComponent(WorkHistoryItem).vm.$emit('menu', target);
    await view.vm.$nextTick();
    const danger = view.findAll('.sheet-list__item--danger').find((btn) => btn.text().includes('删除整部作品'));
    expect(danger).toBeTruthy();
    await danger?.trigger('click');
    await settleUntil(() => useHistoryStore().works.map((card) => card.id).join('|') === '我的团长我的团');

    const history = useHistoryStore();
    expect(history.works.map((card) => card.id)).toEqual(['我的团长我的团']);
    expect(history.items.map((row) => row.id)).toEqual(['src-a:other']);
    expect(await playbackProgressRepo.get('dl:task-1')).toBeNull();
    expect(await workHistoryRepo.get('士兵突击')).toBeNull();
    // 删完重建也不该长出幽灵卡：事实行已经一起清掉了
    expect(await historyRepo.get('src-a:m1')).toBeNull();
    expect(useUiStore().toasts[0]?.action?.label).toBe('撤销');

    await actionButton().trigger('click');
    await settleUntil(() => useHistoryStore().works.length === 2);

    expect(history.works.map((card) => card.id)).toEqual(['士兵突击', '我的团长我的团']);
    expect(history.items).toHaveLength(3);
    expect((await playbackProgressRepo.get('dl:task-1'))?.positionSec).toBe(300);
    expect(await workHistoryRepo.get('士兵突击')).not.toBeNull();
  });

  it('桌面右键走的是同一批动作：删整部带撤销，删单条只走一行', async () => {
    await historyRepo.saveMany([
      historyRow({ sourceId: 'src-a', mediaId: 'm1', updatedAt: T0 - 500_000 }),
      historyRow({ sourceId: 'src-b', mediaId: 'm1', updatedAt: T0 - 300_000 }),
    ]);
    const view = await mountHistory();
    const target = useHistoryStore().works[0];
    expect(target.historyIds).toEqual(['src-a:m1', 'src-b:m1']);

    // 右键「删除整部作品」调的就是 ⋯ 弹层里那个函数：三面同动 + 撤销 toast，没有第二套删除逻辑
    view.findComponent(WorkHistoryItem).vm.$emit('context', 'delete', target);
    await settleUntil(() => useHistoryStore().works.length === 0);
    expect(await historyRepo.get('src-a:m1')).toBeNull();
    expect(await historyRepo.get('src-b:m1')).toBeNull();
    expect(useUiStore().toasts[0]?.action?.label).toBe('撤销');
    await actionButton().trigger('click');
    await settleUntil(() => useHistoryStore().works.length === 1);

    // 展开层里单条源行的右键「删除这条记录」只带走那一行，卡照旧在
    view.find('.work-row__expand').trigger('click');
    await settleUntil(() => view.findAllComponents(HistoryListItem).length === 2);
    view
      .findAllComponents(HistoryListItem)[1]!
      .vm.$emit('context', 'delete', historyRow({ sourceId: 'src-b', mediaId: 'm1', updatedAt: T0 - 300_000 }));
    await settleUntil(() => useHistoryStore().items.map((r) => r.id).join('|') === 'src-a:m1');
    expect(view.findAllComponents(WorkHistoryItem)).toHaveLength(1);

    // 右键「展开各源进度」复用同一入口：先收干净，再经 context 走 toggleWork（与展开臂同一个函数）
    view.find('.work-row__expand').trigger('click');
    await settleUntil(() => view.findAllComponents(HistoryListItem).length === 0);
    view.findComponent(WorkHistoryItem).vm.$emit('context', 'toggle', useHistoryStore().works[0]!);
    await settleUntil(() => view.findAllComponents(HistoryListItem).length === 1);
  });

  it('清空历史连投影与重建标记一起清掉，页面回到空态', async () => {
    await historyRepo.saveMany([historyRow()]);
    const view = await mountHistory();
    expect(view.findAllComponents(WorkHistoryItem)).toHaveLength(1);

    const ui = useUiStore();
    const spy = vi.spyOn(ui, 'confirm').mockResolvedValue(true);
    await view.find('.history-clear').trigger('click');
    await settle();
    spy.mockRestore();

    expect(view.find('.state-view').attributes('data-state')).toBe('empty');
    expect(await workHistoryRepo.count()).toBe(0);
    expect(await kvRepo.get(KV_KEY_HI_WORK_HISTORY_REBUILT)).toBeNull();
    expect(await historyRepo.listAllRaw()).toHaveLength(0);
  });
});

describe('三类重播线索的起播路由', () => {
  it('在线记录只带线路', async () => {
    await historyRepo.saveMany([historyRow({ lineId: 'line-9' })]);
    const view = await mountHistory();

    view.findComponent(WorkHistoryItem).vm.$emit('select', useHistoryStore().works[0]);
    expect(routerPush).toHaveBeenCalledWith({
      name: 'player',
      params: { mediaId: 'media-a', episodeId: 'media-a:l1:3' },
      query: { lineId: 'line-9' },
    });
  });

  it('下载记录带 local=1 与线路，集号走参数', async () => {
    await playbackProgressRepo.saveMany([versionRow({ showKey: 'x:士兵突击', season: null })]);
    const view = await mountHistory();
    expect(useHistoryStore().works[0].nav?.origin).toBe('download');

    view.findComponent(WorkHistoryItem).vm.$emit('select', useHistoryStore().works[0]);
    expect(routerPush).toHaveBeenCalledWith({
      name: 'player',
      params: { mediaId: 'media-a', episodeId: 'ep-8' },
      query: { local: '1', lineId: 'line-1' },
    });
  });

  it('本地片库记录走 work/ep/file 三格', async () => {
    await localFileRepo.putBatch([localFile({ id: 'file-9' })]);
    await playbackProgressRepo.saveMany([
      versionRow({
        id: 'local:file-9',
        origin: 'local',
        sourceId: null,
        mediaId: null,
        episodeId: null,
        lineId: null,
        taskId: null,
        fileId: 'file-9',
      }),
    ]);
    const view = await mountHistory();
    const card = useHistoryStore().works[0];
    const workId = localWorkIdOf('root-1', dirOfPath('士兵突击/士兵突击.EP05.mkv'));
    expect(card.nav).toMatchObject({ origin: 'local', mediaId: workId, fileId: 'file-9' });

    view.findComponent(WorkHistoryItem).vm.$emit('select', card);
    // 与片库 `onVersionSelected` 逐字段同形：集号只走 `?ep=`，不占路由参数
    expect(routerPush).toHaveBeenCalledWith({
      name: 'player',
      params: { mediaId: workId },
      query: { local: '1', work: workId, ep: card.nav?.episodeId, file: 'file-9' },
    });
  });

  it('本地文件已不在索引里就没有线索：卡片照旧显示，点了给引导', async () => {
    await playbackProgressRepo.saveMany([versionRow({ id: 'local:gone', origin: 'local', fileId: 'gone', sourceId: null, mediaId: null, episodeId: null })]);
    const view = await mountHistory();
    const card = useHistoryStore().works[0];
    expect(card.nav).toBeNull();
    expect(view.findComponent(WorkHistoryItem).text()).toContain('无法直接起播');

    view.findComponent(WorkHistoryItem).vm.$emit('select', card);
    await settle();
    expect(routerPush).not.toHaveBeenCalled();
    expect(useUiStore().toasts.some((toast) => toast.text.includes('指不出播放目标'))).toBe(true);
  });
});

describe('投影变更驱动页面刷新', () => {
  it('播放落库后不重挂载就能看到新卡', async () => {
    const view = await mountHistory();
    expect(view.findAllComponents(WorkHistoryItem)).toHaveLength(0);

    await historyService.saveProgress({
      sourceId: 'src-a',
      mediaId: 'media-new',
      episodeId: 'ep-new',
      episodeNumber: 12,
      title: '我的团长我的团',
      posterUrl: null,
      positionSec: 240,
      durationSec: 600,
      totalEpisodes: 43,
    });
    await settleUntil(() => useHistoryStore().works.length === 1);

    const history = useHistoryStore();
    expect(history.works.map((card) => card.title)).toEqual(['我的团长我的团']);
    expect(view.findAllComponents(WorkHistoryItem)).toHaveLength(1);
    expect(view.findAllComponents(HistoryListItem)).toHaveLength(0);
  });

  it('同作品再写一条，卡数不变但账本与源数跟上', async () => {
    await historyRepo.saveMany([historyRow({ sourceId: 'src-a', mediaId: 'm1', updatedAt: T0 - 500_000 })]);
    const view = await mountHistory();
    // 只有一个源时不报源数（那格是给「同一部片子好几个源」准备的）
    expect(view.findComponent(WorkHistoryItem).text()).not.toContain('个源');

    await historyService.saveProgress({
      sourceId: 'src-b',
      mediaId: 'm2',
      episodeId: 'm2:l1:5',
      episodeNumber: 5,
      title: '士兵突击',
      posterUrl: null,
      positionSec: 90,
      durationSec: 600,
      totalEpisodes: 30,
    });
    await settleUntil(() => useHistoryStore().works[0]?.historyIds.length === 2);

    const history = useHistoryStore();
    expect(history.works).toHaveLength(1);
    expect(history.works[0].episodeNumber).toBe(5);
    expect(view.findComponent(WorkHistoryItem).text()).toContain('2 个源');
  });
});
