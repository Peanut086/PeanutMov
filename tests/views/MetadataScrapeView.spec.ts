/**
 * 元数据刮削页装配单测（F09）
 *
 * 服务层整体替身，这一层只钉界面自己该守的规矩：
 * 1. **拦在哪一格就说在哪一格**：没开开关与没填令牌是两句话，且此时"开始刮削""刮这部"都不可点；
 * 2. **进页零上行**：boot 只读本机（台账 + 投影 + 状态），不发 TMDB 请求；
 * 3. **只有高置信自动入账**，中/低置信走候选弹层，用户点一条才算数；
 * 4. **草稿页要能看出"会改什么"**：三态各有各的说法，导出与复制走两条不同的通道；
 * 5. **移除只动台账**，界面上也必须这么说；
 * 6. **中途停止**只 abort，不假装清空了已入账的部分。
 */
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  listTargets: vi.fn(),
  listMatches: vi.fn(),
  runBatch: vi.fn(),
  scrapeOne: vi.fn(),
  searchCandidates: vi.fn(),
  applyCandidate: vi.fn(),
  draftForMatch: vi.fn(),
  exportNfo: vi.fn(),
  clearMatch: vi.fn(),
  readStatus: vi.fn(),
  setToken: vi.fn(),
  copyTextToClipboard: vi.fn(),
  load: vi.fn(),
  updateMetadataScrape: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  toastInfo: vi.fn(),
}));

vi.mock('@/services/metadataScrapeService', () => ({
  metadataScrapeService: {
    listTargets: h.listTargets,
    listMatches: h.listMatches,
    runBatch: h.runBatch,
    scrapeOne: h.scrapeOne,
    searchCandidates: h.searchCandidates,
    applyCandidate: h.applyCandidate,
    draftForMatch: h.draftForMatch,
    exportNfo: h.exportNfo,
    clearMatch: h.clearMatch,
  },
}));
vi.mock('@/services/tmdbClientService', () => ({ readStatus: h.readStatus, setToken: h.setToken }));
vi.mock('@/services/relayPackService', () => ({ copyTextToClipboard: h.copyTextToClipboard }));
vi.mock('@/stores/settingsStore', () => ({
  useSettingsStore: () => ({
    load: h.load,
    updateMetadataScrape: h.updateMetadataScrape,
    metadataScrape: { enabled: true, language: 'zh-CN' },
  }),
}));
vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ success: h.toastSuccess, error: h.toastError, info: h.toastInfo, action: vi.fn() }),
}));

import MetadataScrapeView from '@/views/MetadataScrapeView.vue';
import ToggleSwitch from '@/components/common/ToggleSwitch.vue';
import { SCRAPE_MAX_TARGETS_PER_RUN } from '@/shared/constants';
import { AppError } from '@/shared/errors';
import type { NfoDraft, ScrapeCandidate, ScrapeMatch, ScrapeProgress, ScrapeRunSummary, ScrapeTarget } from '@/types';

function targetOf(over: Partial<ScrapeTarget> = {}): ScrapeTarget {
  return {
    workId: 'root1|沙丘 (2021)',
    rootId: 'root1',
    dirPath: '电影/沙丘 (2021)',
    dirTitle: '沙丘 (2021)',
    parsedTitle: '沙丘',
    year: 2021,
    mediaKind: 'movie',
    episodeCount: 1,
    fileCount: 1,
    hasNfo: false,
    ...over,
  };
}

function matchOf(over: Partial<ScrapeMatch> = {}): ScrapeMatch {
  return {
    workId: 'root1|沙丘 (2021)',
    tmdbId: 335984,
    mediaKind: 'movie',
    title: '沙丘',
    originalTitle: 'Dune',
    year: 2021,
    firstDate: '2021-09-15',
    overview: '保罗·厄崔迪的故事。',
    runtimeMin: 155,
    posterPath: '/dune.jpg',
    genres: ['科幻'],
    countries: ['US'],
    studios: ['Legendary'],
    tagline: '',
    actors: ['提莫西·查拉梅'],
    directors: ['丹尼斯·维伦纽瓦'],
    seasonCount: null,
    episodeCount: 1,
    confidence: 'high',
    source: 'auto',
    titleKey: '沙丘',
    score: 0.96,
    scrapedAt: 1_700_000_000_000,
    ...over,
  };
}

const candidate: ScrapeCandidate = {
  tmdbId: 27205,
  mediaKind: 'movie',
  title: '盗梦空间',
  originalTitle: 'Inception',
  year: 2010,
  posterPath: '/inc.jpg',
  score: 0.88,
};

function draftOf(over: Partial<NfoDraft> = {}): NfoDraft {
  return {
    fileName: 'movie.nfo',
    xml: '<movie><title>沙丘</title></movie>',
    diffs: [
      { tag: 'title', label: '片名', before: ['旧的'], after: ['沙丘'], changed: true },
      { tag: 'year', label: '年份', before: ['2021'], after: ['2021'], changed: false },
    ],
    hasExisting: true,
    existingState: 'ok',
    ...over,
  };
}

function summaryOf(over: Partial<ScrapeRunSummary> = {}) {
  return { scanned: 2, matched: 1, unmatched: 1, failed: 0, highConfidence: 1, stoppedEarly: false, message: null, ...over };
}

async function mountView(): Promise<VueWrapper> {
  const wrapper = mount(MetadataScrapeView, {
    global: {
      stubs: {
        AppHeader: { template: '<div class="header"><slot name="actions" /></div>' },
        BottomSheet: {
          props: ['modelValue', 'title'],
          template: '<div v-if="modelValue" class="sheet" :data-title="title"><slot /></div>',
        },
      },
    },
  });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.readStatus.mockResolvedValue({ enabled: true, hasToken: true, language: 'zh-CN' });
  h.listMatches.mockResolvedValue([]);
  h.listTargets.mockResolvedValue([targetOf(), targetOf({ workId: 'root1|沙丘 2', dirPath: '电影/沙丘 2', dirTitle: '沙丘 2', parsedTitle: null, year: null, mediaKind: null })]);
  h.runBatch.mockResolvedValue(summaryOf());
  h.scrapeOne.mockResolvedValue({ target: targetOf(), match: matchOf(), candidates: [], message: null, failure: null });
  h.searchCandidates.mockResolvedValue([candidate]);
  h.applyCandidate.mockResolvedValue(matchOf({ source: 'user' }));
  h.draftForMatch.mockResolvedValue(draftOf());
  h.exportNfo.mockResolvedValue({ ok: true, path: 'metadata-nfo/沙丘-movie.nfo', message: '已写到应用私有目录，并交给分享面板' });
  h.copyTextToClipboard.mockResolvedValue({ ok: true, message: '已复制' });
  h.setToken.mockResolvedValue({ hasToken: true, rejected: false });
  h.clearMatch.mockResolvedValue(undefined);
  h.updateMetadataScrape.mockResolvedValue(undefined);
});

describe('闸门：拦在哪一格就说什么', () => {
  it('开关没开时说明是开关，且一个按钮都不能用', async () => {
    h.readStatus.mockResolvedValue({ enabled: false, hasToken: true, language: 'zh-CN' });
    const wrapper = await mountView();
    expect(wrapper.find('[data-test="gate-line"]').text()).toContain('关闭状态');
    expect(wrapper.find('[data-test="scrape-run"]').attributes('disabled')).toBeDefined();
    expect(wrapper.find('[data-test="row-scrape"]').attributes('disabled')).toBeDefined();
    expect(wrapper.find('[data-test="row-pick"]').attributes('disabled')).toBeDefined();
    expect(h.runBatch).not.toHaveBeenCalled();
    await wrapper.find('[data-test="scrape-run"]').trigger('click');
    expect(h.runBatch).not.toHaveBeenCalled();
  });

  it('开着但没令牌时说明是令牌，不是"开关没开"', async () => {
    h.readStatus.mockResolvedValue({ enabled: true, hasToken: false, language: 'zh-CN' });
    const wrapper = await mountView();
    expect(wrapper.find('[data-test="gate-line"]').text()).toContain('TMDB 令牌');
    expect(wrapper.find('[data-test="token-state"]').text()).toBe('本机还没有令牌');
  });

  it('配齐了就没有拦截提示，闸门文案也不出现"失败"字样', async () => {
    const wrapper = await mountView();
    expect(wrapper.find('[data-test="gate-line"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="token-state"]').text()).toBe('本机已存有令牌');
    expect(wrapper.find('[data-test="scrape-run"]').attributes('disabled')).toBeUndefined();
  });

  it('进页只读本机：不发任何 TMDB 调用，只问状态与投影', async () => {
    const wrapper = await mountView();
    expect(wrapper.findAll('[data-test="target-row"]')).toHaveLength(2);
    expect(h.listTargets).toHaveBeenCalledWith(null, SCRAPE_MAX_TARGETS_PER_RUN);
    expect(h.scrapeOne).not.toHaveBeenCalled();
    expect(h.runBatch).not.toHaveBeenCalled();
  });

  it('片库空的时候给下一步动作，而不是留一片空白', async () => {
    h.listTargets.mockResolvedValue([]);
    const wrapper = await mountView();
    expect(wrapper.find('[data-test="empty-line"]').text()).toContain('先扫一次本地媒体库');
  });

  it('投影里念的是识别出的片名，门类与年份都如实（判不出就说判不出）', async () => {
    const wrapper = await mountView();
    const rows = wrapper.findAll('[data-test="target-row"]');
    expect(rows[0].find('.scrape-item__title').text()).toBe('沙丘');
    expect(rows[0].find('.scrape-item__sub').text()).toContain('电影/沙丘 (2021) · 电影 · 2021 · 1 个文件');
    expect(rows[1].find('.scrape-item__title').text()).toBe('沙丘 2');
    expect(rows[1].find('.scrape-item__sub').text()).toContain('类型未定 · 年份未知');
  });
});

describe('开关与令牌', () => {
  it('打开开关只让按钮可用，不当场发请求', async () => {
    h.readStatus.mockResolvedValueOnce({ enabled: false, hasToken: true, language: 'zh-CN' }).mockResolvedValue({ enabled: true, hasToken: true, language: 'zh-CN' });
    const wrapper = await mountView();
    expect(wrapper.find('[data-test="gate-line"]').exists()).toBe(true);
    wrapper.findComponent(ToggleSwitch).vm.$emit('update:model-value', true);
    await flushPromises();
    expect(h.updateMetadataScrape).toHaveBeenCalledWith({ enabled: true });
    expect(h.toastInfo).toHaveBeenCalledWith(expect.stringContaining('请求仍在点「开始刮削」时才发'));
    expect(wrapper.find('[data-test="gate-line"]').exists()).toBe(false);
    expect(h.runBatch).not.toHaveBeenCalled();
  });

  it('令牌存下后清空输入框，且不回显内容', async () => {
    const wrapper = await mountView();
    await wrapper.find('[data-test="token-input"]').setValue('a.b.c');
    await wrapper.find('[data-test="token-save"]').trigger('click');
    await flushPromises();
    expect(h.setToken).toHaveBeenCalledWith('a.b.c');
    expect((wrapper.find('[data-test="token-input"]').element as HTMLInputElement).value).toBe('');
    expect(wrapper.find('[data-test="token-state"]').text()).toBe('本机已存有令牌');
    expect(h.toastSuccess).toHaveBeenCalledWith(expect.stringContaining('不进备份、不进日志'));
  });

  it('填了 v3 Key 时说明为什么不接受，而不是报"保存失败"', async () => {
    h.setToken.mockResolvedValue({ hasToken: false, rejected: true });
    const wrapper = await mountView();
    await wrapper.find('[data-test="token-input"]').setValue('a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6');
    await wrapper.find('[data-test="token-save"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="token-reject"]').text()).toContain('v3 的 API Key');
    expect(h.toastSuccess).not.toHaveBeenCalled();
  });

  it('输入框是 password，令牌不会在别人盯着屏幕时露出来', async () => {
    const wrapper = await mountView();
    expect(wrapper.find('[data-test="token-input"]').attributes('type')).toBe('password');
  });
});

describe('批量与单部', () => {
  it('开始刮削后写出小结，并刷新台账计数', async () => {
    h.listMatches.mockResolvedValueOnce([]).mockResolvedValue([matchOf()]);
    const wrapper = await mountView();
    await wrapper.find('[data-test="scrape-run"]').trigger('click');
    await flushPromises();
    expect(h.runBatch.mock.calls[0][0]).toHaveLength(2);
    expect(wrapper.find('[data-test="summary-line"]').text()).toContain('看了 2 部：入账 1');
    expect(wrapper.find('[data-test="ledger-count"]').text()).toBe('台账里共 1 部');
    expect(h.toastSuccess).toHaveBeenCalledWith('已入账 1 部');
  });

  it('进度里正在看哪一部会念出来，收工后不再声称"正在看"', async () => {
    const batch: { push?: (p: ScrapeProgress) => void; finish?: (v: ScrapeRunSummary) => void } = {};
    h.runBatch.mockImplementation((_t: unknown, opts: { onProgress: (p: ScrapeProgress) => void }) => {
      batch.push = opts.onProgress;
      return new Promise((resolve) => {
        batch.finish = resolve as (v: ScrapeRunSummary) => void;
      });
    });
    const wrapper = await mountView();
    await wrapper.find('[data-test="scrape-run"]').trigger('click');
    await flushPromises();
    batch.push?.({ total: 2, done: 1, matched: 1, unmatched: 0, failed: 0, current: '沙丘 (2021)' });
    await flushPromises();
    expect(wrapper.find('[data-test="progress-line"]').text()).toContain('1/2 部 · 入账 1');
    expect(wrapper.find('[data-test="progress-line"]').text()).toContain('正在看《沙丘 (2021)》');
    batch.finish?.(summaryOf());
    await flushPromises();
    expect(wrapper.find('[data-test="progress-line"]').text()).not.toContain('正在看');
  });

  it('中途停止只 abort，并说清已入账的部分留着', async () => {
    let release: (v: unknown) => void = () => undefined;
    h.runBatch.mockImplementation((_t: unknown, opts: { signal: AbortSignal }) => {
      opts.signal.addEventListener('abort', () => release(summaryOf({ stoppedEarly: true, matched: 1 })));
      return new Promise((resolve) => {
        release = resolve;
      });
    });
    const wrapper = await mountView();
    await wrapper.find('[data-test="scrape-run"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="scrape-stop"]').exists()).toBe(true);
    await wrapper.find('[data-test="scrape-stop"]').trigger('click');
    await flushPromises();
    expect(h.toastInfo).toHaveBeenCalledWith(expect.stringContaining('已入账的部分留在台账里'));
    expect(wrapper.find('[data-test="summary-line"]').text()).toContain('提前收工');
    expect(wrapper.find('[data-test="scrape-run"]').exists()).toBe(true);
  });

  it('单部高置信直接入账：那一行出现"高把握"，并给出看 NFO 的入口', async () => {
    const wrapper = await mountView();
    await wrapper.find('[data-test="row-scrape"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="row-hit"]').text()).toContain('《沙丘》高把握 96%');
    expect(wrapper.find('[data-test="row-draft"]').exists()).toBe(true);
    expect(h.toastSuccess).toHaveBeenCalledWith('《沙丘》已入账（96%）');
  });

  it('单部只是"像但没把握"时开候选弹层，不写台账', async () => {
    h.scrapeOne.mockResolvedValue({ target: targetOf(), match: null, candidates: [candidate], message: '把握度不够，没有自动入账', failure: null });
    const wrapper = await mountView();
    await wrapper.find('[data-test="row-scrape"]').trigger('click');
    await flushPromises();
    const sheet = wrapper.find('[data-title="挑一条候选"]');
    expect(sheet.exists()).toBe(true);
    expect(sheet.find('[data-test="pick-list"]').text()).toContain('盗梦空间');
    expect(wrapper.find('[data-test="row-hit"]').exists()).toBe(false);
    expect(h.toastInfo).toHaveBeenCalledWith('把握度不够，没有自动入账');
  });

  it('上游失败时只说这一句，不弹空弹层', async () => {
    h.scrapeOne.mockResolvedValue({ target: targetOf(), match: null, candidates: [], message: '还没填令牌', failure: 'no_token' });
    const wrapper = await mountView();
    await wrapper.find('[data-test="row-scrape"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-title="挑一条候选"]').exists()).toBe(false);
    expect(h.toastInfo).toHaveBeenCalledWith('还没填令牌');
  });

  it('挑候选入口报错时说人话，弹层留在原地好重试', async () => {
    h.searchCandidates.mockRejectedValue(new AppError('E_NETWORK'));
    const wrapper = await mountView();
    await wrapper.find('[data-test="row-pick"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-title="挑一条候选"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="pick-list"]').text()).toBe('');
    expect(h.toastError).toHaveBeenCalledWith('网络不可用，请检查网络后重试');
    h.searchCandidates.mockResolvedValue([candidate]);
    await wrapper.find('[data-test="row-pick"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="pick-list"]').text()).toContain('盗梦空间');
  });

  it('用户点一条候选就以"你选的"入账并关掉弹层', async () => {
    h.scrapeOne.mockResolvedValue({ target: targetOf(), match: null, candidates: [candidate], message: null, failure: null });
    const wrapper = await mountView();
    await wrapper.find('[data-test="row-scrape"]').trigger('click');
    await flushPromises();
    await wrapper.find('[data-test="candidate-pick"]').trigger('click');
    await flushPromises();
    expect(h.applyCandidate).toHaveBeenCalledWith(targetOf(), candidate);
    expect(wrapper.find('[data-title="挑一条候选"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="row-hit"]').text()).toContain('《沙丘》你选的');
    expect(h.toastSuccess).toHaveBeenCalledWith('已按你选的《沙丘》入账');
  });
});

describe('NFO 草稿与带走', () => {
  /** 台账里先有这一部（进页就带着已入账的行），点开草稿弹层——草稿页只看台账那一行 */
  async function mountWithDraft(over: Partial<NfoDraft> = {}): Promise<VueWrapper> {
    h.listMatches.mockResolvedValue([matchOf()]);
    h.draftForMatch.mockResolvedValue(draftOf(over));
    const wrapper = await mountView();
    await wrapper.find('[data-test="row-draft"]').trigger('click');
    await flushPromises();
    return wrapper;
  }

  it('差异表把改前改后并排念出来，没声明的写成"（无）"', async () => {
    const wrapper = await mountWithDraft();
    expect(h.draftForMatch).toHaveBeenCalledWith(matchOf());
    const rows = wrapper.findAll('[data-test="draft-diff-row"]');
    expect(rows).toHaveLength(2);
    expect(rows[0].text()).toContain('片名');
    expect(rows[0].text()).toContain('旧的');
    expect(rows[0].text()).toContain('沙丘');
    expect(rows[0].classes()).toContain('is-changed');
    expect(rows[1].classes()).not.toContain('is-changed');
  });

  it('本机有一份但读不动时不说"没有文件"', async () => {
    const wrapper = await mountWithDraft({ diffs: [], hasExisting: false, existingState: 'unreadable' });
    expect(wrapper.find('[data-title="NFO 草稿"]').text()).toContain('本机有一份但读不动');
    expect(wrapper.find('[data-title="NFO 草稿"]').text()).not.toContain('还没有 nfo');
  });

  it('没有 nfo 的行不给"看 NFO"入口，避免点开一个空弹层', async () => {
    const wrapper = await mountView();
    expect(wrapper.find('[data-test="row-draft"]').exists()).toBe(false);
  });

  it('复制全文交给剪贴板，导出走服务并如实转述它的结果', async () => {
    const wrapper = await mountWithDraft();
    expect(wrapper.find('[data-test="draft-xml"]').text()).toBe('<movie><title>沙丘</title></movie>');
    await wrapper.find('[data-test="draft-copy"]').trigger('click');
    await flushPromises();
    expect(h.copyTextToClipboard).toHaveBeenCalledWith('<movie><title>沙丘</title></movie>');
    expect(h.toastSuccess).toHaveBeenCalledWith('整份 NFO 已复制');
    await wrapper.find('[data-test="draft-export"]').trigger('click');
    await flushPromises();
    expect(h.exportNfo).toHaveBeenCalledWith(draftOf(), matchOf());
    expect(h.toastSuccess).toHaveBeenCalledWith('已写到应用私有目录，并交给分享面板');
  });

  it('导出失败要说失败，界面也不留"已写入片库"这种说法', async () => {
    const wrapper = await mountWithDraft();
    h.exportNfo.mockResolvedValue({ ok: false, path: null, message: '没能写到本机：磁盘满' });
    await wrapper.find('[data-test="draft-export"]').trigger('click');
    await flushPromises();
    expect(h.toastError).toHaveBeenCalledWith('没能写到本机：磁盘满');
    expect(h.toastSuccess).not.toHaveBeenCalled();
    expect(wrapper.text()).not.toContain('已写入片库');
  });

  it('页面上明说这一版不会自动改写影片目录里的文件', async () => {
    const wrapper = await mountView();
    expect(wrapper.find('[data-test="notice-line"]').text()).toContain('不会自动改写影片目录里的文件');
  });
});

describe('台账行移除', () => {
  it('移除只动台账，并说清本机文件没碰', async () => {
    h.listMatches.mockResolvedValue([matchOf()]);
    const wrapper = await mountView();
    expect(wrapper.find('[data-test="ledger-count"]').text()).toBe('台账里共 1 部');
    await wrapper.find('[data-test="row-clear"]').trigger('click');
    await flushPromises();
    expect(h.clearMatch).toHaveBeenCalledWith('root1|沙丘 (2021)');
    expect(wrapper.find('[data-test="row-hit"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="row-draft"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="ledger-count"]').text()).toBe('台账里共 0 部');
    expect(h.toastInfo).toHaveBeenCalledWith(expect.stringContaining('本机文件没有任何改动'));
    expect(h.exportNfo).not.toHaveBeenCalled();
  });

  it('单部入账把计数从 0 抬到 1，移除再落回 0', async () => {
    const wrapper = await mountView();
    expect(wrapper.find('[data-test="ledger-count"]').text()).toBe('台账里共 0 部');
    await wrapper.find('[data-test="row-scrape"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="ledger-count"]').text()).toBe('台账里共 1 部');
    await wrapper.find('[data-test="row-clear"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="ledger-count"]').text()).toBe('台账里共 0 部');
  });
});
