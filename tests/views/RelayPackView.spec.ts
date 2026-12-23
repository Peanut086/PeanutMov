/**
 * 接力包页装配单测（F06）
 *
 * 服务层整体 mock，这一层要钉的是三条「用户会被伤到」的界面规矩：
 * 1. 没预览不给导出，且预览本身既不落盘也不写库；
 * 2. 设了密码却加密失败时，不给「复制接力码」那条等于复制明文的退路；
 * 3. 导入必须走完 解析 → 匹配 → 逐条勾选 → 确认，默认新建片单、默认不写位置。
 *
 * 文档形状用真实 `buildRelayPack` 造，避免拿假结构自证。
 */
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const svc = vi.hoisted(() => ({
  collectRelayDraft: vi.fn(),
  exportRelayPack: vi.fn(),
  buildRelayCandidatePool: vi.fn(),
  planRelayPack: vi.fn(),
  applyRelayImport: vi.fn(),
  resolveRelayText: vi.fn(),
  readRelayFile: vi.fn(),
  copyTextToClipboard: vi.fn(),
}));
const collectionMocks = vi.hoisted(() => ({ list: vi.fn(), allItems: vi.fn() }));

vi.mock('@/services/relayPackService', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/services/relayPackService');
  return { ...svc, relayApplyText: actual.relayApplyText };
});
vi.mock('@/services/collectionService', () => ({ collectionService: { list: collectionMocks.list } }));

import RelayImportPreview from '@/components/relay/RelayImportPreview.vue';
import { useUiStore } from '@/stores/uiStore';
import RelayPackView from '@/views/RelayPackView.vue';

import type { RelayApplyResult, RelayCandidate } from '@/services/relayPackService';
import { buildRelayPack, type RelayDropStat, type RelayItem, type RelayPack } from '@/shared/relayPack';

const NOW = 1_700_000_000_000;
const ZERO_DROPPED: RelayDropStat = { items: 0, collections: 0, sourceHints: 0 };

function itemOf(title: string): Partial<RelayItem> {
  return {
    title,
    year: 2024,
    season: 2,
    type: 'series',
    episodeNumber: 5,
    positionSec: 600,
    durationSec: 2400,
    finished: false,
    note: null,
  };
}

function packOf(titles: string[], extra: { collections?: RelayPack['collections'] } = {}): RelayPack {
  return buildRelayPack({ createdAt: NOW, items: titles.map(itemOf), collections: extra.collections }).pack;
}

function candidateOf(over: Partial<RelayCandidate> = {}): RelayCandidate {
  return {
    kind: 'history',
    title: '庆余年 第二季',
    year: 2024,
    season: 2,
    root: '庆余年',
    crossSeason: false,
    sourceId: 'src-a',
    mediaId: 'A:m1',
    episodeId: 'A:m1:e5',
    episodeNumber: 5,
    posterUrl: null,
    type: 'series',
    localPositionSec: 312,
    ...over,
  };
}

function applyResult(over: Partial<RelayApplyResult> = {}): RelayApplyResult {
  return {
    favoritesAdded: 0,
    favoritesExisting: 0,
    favoritesSkipped: 0,
    collectionId: 'col-1',
    collectionItemsAdded: 0,
    createdCollections: 0,
    progressWritten: 0,
    progressSkipped: 0,
    privacyPaused: false,
    unmatched: [],
    errors: [],
    ...over,
  };
}

async function mountView(): Promise<VueWrapper> {
  const wrapper = mount(RelayPackView, { global: { plugins: [createPinia()], stubs: { AppHeader: true } } });
  await flushPromises();
  return wrapper;
}

function btn(wrapper: VueWrapper, label: string) {
  const found = wrapper.findAll('button').find((node) => node.text().trim() === label);
  if (!found) throw new Error(`找不到按钮：${label}`);
  return found;
}

function btnStartingWith(wrapper: VueWrapper, prefix: string) {
  const found = wrapper.findAll('button').find((node) => node.text().trim().startsWith(prefix));
  if (!found) throw new Error(`找不到按钮：${prefix}`);
  return found;
}

async function toImportTab(wrapper: VueWrapper): Promise<void> {
  await btn(wrapper, '导入接力').trigger('click');
  await flushPromises();
}

describe('RelayPackView 导出侧', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setActivePinia(createPinia());
    collectionMocks.list.mockResolvedValue([]);
    collectionMocks.allItems.mockResolvedValue([]);
  });

  it('没预览不给导出；预览只念范围与丢弃，不落盘也不写库', async () => {
    svc.collectRelayDraft.mockResolvedValue({ pack: packOf(['庆余年 第二季']), dropped: { ...ZERO_DROPPED, items: 3 } });
    const wrapper = await mountView();

    expect(btn(wrapper, '导出并分享').attributes('disabled')).toBeDefined();

    await btn(wrapper, '预览接力包').trigger('click');
    await flushPromises();

    expect(svc.collectRelayDraft).toHaveBeenCalledWith({
      includeFavorites: true,
      includeHistory: true,
      historyLimit: 30,
      collectionIds: [],
      sourceHints: [],
    });
    expect(wrapper.text()).toContain('1 条作品');
    expect(wrapper.text()).toContain('已跳过不合规的 3 条作品');
    expect(wrapper.text()).toContain('庆余年 第二季');
    expect(btn(wrapper, '导出并分享').attributes('disabled')).toBeUndefined();
    expect(svc.exportRelayPack).not.toHaveBeenCalled();
  });

  it('手写的片源说明原样交给服务层，界面不自行改写', async () => {
    svc.collectRelayDraft.mockResolvedValue({ pack: packOf(['庆余年 第二季']), dropped: ZERO_DROPPED });
    const wrapper = await mountView();

    await btn(wrapper, '加一条').trigger('click');
    await wrapper.find('.relay__hint-row input').setValue('老友记常用的采集站');
    await btn(wrapper, '预览接力包').trigger('click');
    await flushPromises();

    expect(svc.collectRelayDraft.mock.calls[0]?.[0].sourceHints).toEqual([
      { name: '老友记常用的采集站', type: 'collect', note: null },
    ]);
  });

  it('设了密码却加密失败：只报错，不给等于复制明文的退路', async () => {
    svc.collectRelayDraft.mockResolvedValue({ pack: packOf(['庆余年 第二季']), dropped: ZERO_DROPPED });
    svc.exportRelayPack.mockResolvedValue({ ok: false, fileName: '', path: null, text: '', message: '没能加密：密码至少 8 位' });
    const wrapper = await mountView();

    await wrapper.find('#relay-password').setValue('123');
    await btn(wrapper, '预览接力包').trigger('click');
    await flushPromises();
    await btn(wrapper, '导出并分享').trigger('click');
    await flushPromises();

    expect(svc.exportRelayPack).toHaveBeenCalledWith(expect.anything(), { password: '123', share: true });
    const toasts = useUiStore().toasts;
    expect(toasts.at(-1)?.type).toBe('error');
    expect(toasts.every((row) => !row.action)).toBe(true);
  });

  it('没设密码时导出失败，仍给复制接力码的退路并且能真复制', async () => {
    svc.collectRelayDraft.mockResolvedValue({ pack: packOf(['庆余年 第二季']), dropped: ZERO_DROPPED });
    svc.exportRelayPack.mockResolvedValue({ ok: false, fileName: 'a.json', path: null, text: '', message: '分享面板没起来' });
    svc.copyTextToClipboard.mockResolvedValue({ ok: true, message: '接力码已复制' });
    const wrapper = await mountView();

    await btn(wrapper, '预览接力包').trigger('click');
    await flushPromises();
    await btn(wrapper, '导出并分享').trigger('click');
    await flushPromises();

    const action = useUiStore().toasts.at(-1)?.action;
    expect(action?.label).toBe('复制接力码');
    action?.onClick?.();
    await flushPromises();
    expect(svc.copyTextToClipboard).toHaveBeenCalledWith(expect.stringContaining('#PeanutRelay1.'));
  });
});

describe('RelayPackView 导入侧', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setActivePinia(createPinia());
    collectionMocks.list.mockResolvedValue([]);
    collectionMocks.allItems.mockResolvedValue([]);
  });

  it('加密包缺密码：出密码框、不出预览、也不建候选池', async () => {
    svc.resolveRelayText.mockResolvedValue({ ok: false, reason: 'encrypted', message: '这是加密接力包，请输入密码' });
    const wrapper = await mountView();
    await toImportTab(wrapper);

    await wrapper.find('.relay__textarea').setValue('{"format":"peanutmov-backup"}');
    await btn(wrapper, '解析').trigger('click');
    await flushPromises();

    expect(wrapper.find('#relay-import-password').exists()).toBe(true);
    expect(wrapper.findComponent(RelayImportPreview).exists()).toBe(false);
    expect(svc.buildRelayCandidatePool).not.toHaveBeenCalled();
    expect(svc.applyRelayImport).not.toHaveBeenCalled();
    expect(useUiStore().toasts.at(-1)?.text).toContain('请输入密码');
  });

  it('解析后默认只新建片单、不写位置，并如实念出候选池触顶与同名备选', async () => {
    const pack = packOf(['庆余年 第二季'], {
      collections: [{ name: '在看', note: null, items: [{ title: 'A 片', year: null, note: null }] }],
    });
    svc.resolveRelayText.mockResolvedValue({ ok: true, pack, dropped: ZERO_DROPPED, form: 'file', legacy: false });
    svc.buildRelayCandidatePool.mockResolvedValue({ candidates: [candidateOf()], localScanTruncated: true });
    svc.planRelayPack.mockResolvedValue({
      entries: [{ item: pack.items[0], candidate: candidateOf(), alternates: 2 }],
      unmatched: [],
    });
    const wrapper = await mountView();
    await toImportTab(wrapper);

    await wrapper.find('.relay__textarea').setValue('{ 整份接力包 }');
    await btn(wrapper, '解析').trigger('click');
    await flushPromises();

    expect(wrapper.findComponent(RelayImportPreview).exists()).toBe(true);
    expect(wrapper.findComponent(RelayImportPreview).props('options')).toEqual({
      addFavorites: false,
      itemCollection: { mode: 'new', name: '' },
      recreateCollections: true,
      writeProgress: false,
      overwriteProgress: false,
    });
    expect(wrapper.text()).toContain('本机看过');
    expect(wrapper.text()).toContain('另有 2 处同名');
    expect(wrapper.text()).toContain('本地片库只扫了前一段');
    expect(wrapper.text()).toContain('对方还带了 1 张片单');
    expect(svc.applyRelayImport).not.toHaveBeenCalled();
  });

  it('取消勾选的那条不进写入，旧版口令单独说明来历', async () => {
    const pack = packOf(['庆余年 第二季', '陌生片']);
    svc.resolveRelayText.mockResolvedValue({ ok: true, pack, dropped: ZERO_DROPPED, form: 'code', legacy: true });
    svc.buildRelayCandidatePool.mockResolvedValue({ candidates: [candidateOf()], localScanTruncated: false });
    svc.planRelayPack.mockResolvedValue({
      entries: [
        { item: pack.items[0], candidate: candidateOf(), alternates: 0 },
        { item: pack.items[1], candidate: null, alternates: 0 },
      ],
      unmatched: [pack.items[1]],
    });
    svc.applyRelayImport.mockResolvedValue(applyResult({ collectionItemsAdded: 1 }));
    const wrapper = await mountView();
    await toImportTab(wrapper);

    await wrapper.find('.relay__textarea').setValue('#PeanutRelay1.xxx');
    await btn(wrapper, '解析').trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain('这是一条旧版观影口令');
    expect(wrapper.text()).toContain('没在本机认出来的 1 条');

    await wrapper.findAll('.relay-preview__check')[1]?.trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain('已勾 1');

    await btnStartingWith(wrapper, '确认导入').trigger('click');
    await flushPromises();

    const passedPlan = svc.applyRelayImport.mock.calls[0]?.[1];
    expect(passedPlan.entries.map((entry: { item: RelayPack['items'][number] }) => entry.item.title)).toEqual(['庆余年 第二季']);
    expect(passedPlan.unmatched).toEqual([]);
    expect(wrapper.find('.relay__result-text').text()).toBe('已导入：1 条进了片单');
  });

  it('部分写入失败时明细逐条列出，并刷新片单列表', async () => {
    const pack = packOf(['庆余年 第二季']);
    svc.resolveRelayText.mockResolvedValue({ ok: true, pack, dropped: ZERO_DROPPED, form: 'file', legacy: false });
    svc.buildRelayCandidatePool.mockResolvedValue({ candidates: [candidateOf()], localScanTruncated: false });
    svc.planRelayPack.mockResolvedValue({ entries: [{ item: pack.items[0], candidate: candidateOf(), alternates: 0 }], unmatched: [] });
    svc.applyRelayImport.mockResolvedValue(
      applyResult({ collectionItemsAdded: 1, errors: ['《庆余年 第二季》进片单失败：单张片单最多 300 条'] }),
    );
    const wrapper = await mountView();
    await toImportTab(wrapper);

    await wrapper.find('.relay__textarea').setValue('{ 接力包 }');
    await btn(wrapper, '解析').trigger('click');
    await flushPromises();
    await btnStartingWith(wrapper, '确认导入').trigger('click');
    await flushPromises();

    expect(wrapper.find('.relay__list--errors').text()).toContain('单张片单最多 300 条');
    expect(useUiStore().toasts.at(-1)?.type).toBe('info');
    expect(collectionMocks.list).toHaveBeenCalledTimes(2);
  });
});
