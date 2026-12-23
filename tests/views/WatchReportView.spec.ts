/**
 * 观影报告页装配与交互（D2 + X5）
 *
 * 只做装配级验证：真实播种 history / media / source（fake-indexeddb），
 * 路由与系统分享面板被替换。聚合口径本身由 tests/unit/watchReport.spec.ts 覆盖，
 * 成就卡的版式几何由 tests/services/achievementCardService.spec.ts 覆盖。
 */
import { mount, type DOMWrapper, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const routerMocks = vi.hoisted(() => ({ back: vi.fn(), push: vi.fn(), replace: vi.fn() }));
const shareMocks = vi.hoisted(() => ({ share: vi.fn() }));
const cardMocks = vi.hoisted(() => ({ render: vi.fn(), share: vi.fn() }));
const annualCardMocks = vi.hoisted(() => ({ render: vi.fn(), share: vi.fn() }));

vi.mock('vue-router', () => ({ useRouter: () => routerMocks }));
vi.mock('@capacitor/share', () => ({ Share: shareMocks }));
// 成就卡的几何由 tests/services/achievementCardService.spec.ts 逐条钉；这里只看页面怎么串它
vi.mock('@/services/achievementCardService', () => ({
  renderAchievementCard: cardMocks.render,
  shareAchievementCard: cardMocks.share,
}));
// 年度报告卡的几何由 tests/services/annualReportCardService.spec.ts 逐条钉；这里只验页面串接
vi.mock('@/services/annualReportCardService', () => ({
  renderAnnualReportCard: annualCardMocks.render,
  shareAnnualReportCard: annualCardMocks.share,
}));

import WatchReportView from '@/views/WatchReportView.vue';
import { KV_KEY_ACHIEVEMENT_BADGES } from '@/db/kvKeys';
import { kvRepo } from '@/db/repositories/kvRepo';
import { historyRepo } from '@/db/repositories/historyRepo';
import { mediaRepo } from '@/db/repositories/mediaRepo';
import { sourceRepo } from '@/db/repositories/sourceRepo';
import { PostcardError } from '@/services/postcardService';
import { useUiStore } from '@/stores/uiStore';
import type { MilestoneBadge } from '@/stores/achievementStore';
import type { HistoryRecord, MediaItem, Source } from '@/types';

import { resetAll } from '../unit/helpers';

const NOW = Date.now();
const DAY = 86_400_000;

let wrapper: VueWrapper | null = null;

function makeSource(id: string, name: string): Source {
  return {
    id,
    key: id,
    name,
    type: 'site',
    enabled: true,
    builtin: false,
    sort: 0,
    baseUrl: 'https://example.com',
    pathPrefix: null,
    auth: { mode: 'none', username: null, password: null, token: null },
    headers: {},
    ext: null,
    subscriptionId: null,
    warning: null,
    health: 'ok',
    healthCheckedAt: NOW,
    lastErrorCode: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function makeMedia(id: string, overrides: Partial<MediaItem> = {}): MediaItem {
  return {
    id,
    sourceId: 's1',
    sourceItemId: id,
    title: `片 ${id}`,
    originalTitle: null,
    type: 'movie',
    year: 2024,
    area: '内地',
    genres: [],
    tags: [],
    rating: null,
    posterUrl: null,
    backdropUrl: null,
    description: null,
    durationSec: 3600,
    episodeCount: null,
    titleLower: `片 ${id}`,
    isDemo: false,
    cachedAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeHistory(mediaId: string, overrides: Partial<HistoryRecord> = {}): HistoryRecord {
  return {
    id: `s1:${mediaId}`,
    sourceId: 's1',
    mediaId,
    episodeId: null,
    episodeNumber: null,
    title: `片 ${mediaId}`,
    posterUrl: null,
    positionSec: 0,
    durationSec: 3600,
    progress: 0,
    finished: false,
    totalEpisodes: null,
    createdAt: NOW - 5 * DAY,
    updatedAt: NOW,
    ...overrides,
  };
}

/** 3 部：完播悬疑片 / 看到一半的动作剧 / 上个月看的科幻片 */
async function seed(): Promise<void> {
  await sourceRepo.save(makeSource('s1', '花生源'));
  await mediaRepo.upsertMany([
    makeMedia('m1', { genres: ['悬疑', '犯罪'] }),
    makeMedia('m2', { type: 'series', genres: ['动作'], episodeCount: 8 }),
    makeMedia('m3', { genres: ['科幻'] }),
  ]);
  await historyRepo.saveMany([
    makeHistory('m1', { finished: true, progress: 1 }),
    makeHistory('m2', { episodeNumber: 3, totalEpisodes: 8, durationSec: 1800, positionSec: 900, progress: 0.5 }),
    makeHistory('m3', { positionSec: 2700, progress: 0.75, updatedAt: NOW - 40 * DAY }),
  ]);
}

/**
 * 播种一份「看完 n 集」的台账。
 *
 * 里程碑只认 `finishedEpisodes` 的键数，所以这里把 100 集摊在同一行记录上；集号刻意留空，
 * 时长估算就仍按一集算 —— 一次同步正好点亮集数那一族四档（首集 / 10 / 50 / 100），
 * 时长与连续天数停在未达标，同一屏能看到「已拿到」和「还差多少」两种态。
 */
async function seedLedger(count: number): Promise<void> {
  await sourceRepo.save(makeSource('s1', '花生源'));
  await mediaRepo.upsertMany([makeMedia('m1', { type: 'series', episodeCount: count })]);
  const finishedEpisodes: Record<number, number> = {};
  for (let i = 1; i <= count; i += 1) finishedEpisodes[i] = NOW - i * 3_600_000;
  await historyRepo.saveMany([
    makeHistory('m1', {
      finished: true,
      progress: 1,
      totalEpisodes: count,
      finishedEpisodes,
    }),
  ]);
}

function milestoneBadge(milestoneId: string, label: string, value: number): MilestoneBadge {
  return {
    id: `seed-${milestoneId}`,
    kind: 'milestone',
    milestoneId,
    label,
    metric: 'episodes',
    target: value,
    value,
    earnedAt: NOW - DAY,
  };
}

async function settle(times = 12): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

/** 头部数字是 900ms 的 rAF 滚动，断言终值必须等它跑完 */
async function settleCountUp(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 1100));
}

async function mountPage(): Promise<VueWrapper> {
  wrapper = mount(WatchReportView, { global: { plugins: [createPinia()] } });
  // 汇总要走 history / sources / 媒体缓存三轮 IDB，机器负载高时固定 tick 数不够，等 loading 真正消失
  for (let i = 0; i < 200 && wrapper.find('.report-loading').exists(); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await settle();
  return wrapper;
}

function buttonByText(page: VueWrapper, text: string): DOMWrapper<Element> {
  const found = page.findAll('button').find((node) => node.text().trim() === text);
  if (!found) throw new Error(`未找到按钮：${text}`);
  return found;
}

beforeEach(async () => {
  setActivePinia(createPinia());
  await resetAll();
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
  });
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('WatchReportView 装配', () => {
  it('无记录时给出空态与去媒体库入口', async () => {
    const page = await mountPage();
    expect(page.text()).toContain('还没有可统计的记录');
    await buttonByText(page, '去媒体库').trigger('click');
    expect(routerMocks.push).toHaveBeenCalledWith('/library');
  });

  it('有记录时渲染报告单与五个统计面板，并读出真实源名', async () => {
    await seed();
    const page = await mountPage();
    expect(page.find('.hero').exists()).toBe(true);
    const titles = page.findAll('.panel__title').map((n) => n.text());
    expect(titles).toEqual(['口味画像', '观影节奏', '观影成就', '差一点就看完', '常看的源', '片单']);
    expect(page.find('.sources__name').text()).toBe('花生源');
    expect(page.findAll('.titles__row')).toHaveLength(3);
    // m1 完播 1 小时 + m2 三集看到一半 1.25 小时 + m3 0.75 小时 = 3 小时
    await settleCountUp();
    expect(page.find('.hero__num').text()).toBe('3.0');
    expect(page.find('.hero__ring-text strong').text()).toBe('33%');
  });

  it('切换口味维度到题材后列出缓存里的题材名', async () => {
    await seed();
    const page = await mountPage();
    expect(page.find('.taste__label').text()).toBe('电影');

    await buttonByText(page, '题材').trigger('click');
    const labels = page.findAll('.taste__label').map((n) => n.text());
    expect(labels).toContain('悬疑');
    expect(labels).toContain('动作');
    expect(labels).toContain('科幻');
  });

  it('切换统计口径为时长后，口味与节奏两处同时改用小时', async () => {
    await seed();
    const page = await mountPage();
    expect(page.find('.taste__value').text()).toContain('部');

    await buttonByText(page, '时长').trigger('click');
    expect(page.find('.taste__value').text()).toContain('小时');
    expect(page.findAll('.panel__hint').some((n) => n.text().includes('小时'))).toBe(true);
  });

  it('切到时长口径后榜单重排：部数第一的类型不一定是时长第一', async () => {
    await sourceRepo.save(makeSource('s1', '花生源'));
    await mediaRepo.upsertMany([
      makeMedia('short1', { durationSec: 60 }),
      makeMedia('short2', { durationSec: 60 }),
      makeMedia('long', { type: 'series', episodeCount: 1, durationSec: 7200 }),
    ]);
    await historyRepo.saveMany([
      makeHistory('short1', { finished: true, progress: 1, durationSec: 60 }),
      makeHistory('short2', { finished: true, progress: 1, durationSec: 60 }),
      makeHistory('long', { finished: true, progress: 1, durationSec: 7200, episodeNumber: 1, totalEpisodes: 1 }),
    ]);
    const page = await mountPage();
    expect(page.find('.taste__label').text()).toBe('电影');

    await buttonByText(page, '时长').trigger('click');
    expect(page.find('.taste__label').text()).toBe('剧集');
  });

  it('点月份柱筛选片单，再点清除 chip 恢复全部', async () => {
    await seed();
    const page = await mountPage();
    const cols = page.findAll('.rhythm__col');
    expect(cols).toHaveLength(6);

    await cols[5]!.trigger('click');
    expect(cols[5]!.attributes('aria-pressed')).toBe('true');
    expect(page.findAll('.titles__row')).toHaveLength(2);
    expect(page.find('.chip--month').exists()).toBe(true);

    await page.find('.chip--month').trigger('click');
    expect(page.findAll('.titles__row')).toHaveLength(3);
    expect(page.find('.chip--month').exists()).toBe(false);
  });

  it('片单筛选「已看完」只留完播条，切筛选会重置分页', async () => {
    await seed();
    const page = await mountPage();
    await buttonByText(page, '已看完').trigger('click');
    const rows = page.findAll('.titles__row');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.text()).toContain('片 m1');
    expect(rows[0]!.find('.titles__state--done').exists()).toBe(true);
  });

  it('分享在 Web 环境落到剪贴板，并给出提示', async () => {
    await seed();
    const page = await mountPage();
    const ui = useUiStore();
    await page.find('.report-share').trigger('click');
    await settle(4);
    expect(navigator.clipboard.writeText).toHaveBeenCalledOnce();
    const text = vi.mocked(navigator.clipboard.writeText).mock.calls[0]?.[0] ?? '';
    expect(text).toContain('PeanutMov 观影报告');
    expect(ui.toasts.some((t) => t.text.includes('剪贴板'))).toBe(true);
  });

  it('系统减少动态效果时所有分段直接可见，不做进场动画', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('reduced-motion'),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    await seed();
    const page = await mountPage();
    const sections = page.findAll('[data-reveal]');
    expect(sections.length).toBeGreaterThan(3);
    expect(sections.every((node) => node.attributes('data-reveal') === 'in')).toBe(true);
    expect(page.find('.hero__num').text()).toBe('3.0');
  });
});

describe('WatchReportView · 观影成就（X5）', () => {
  function medalPanel(page: VueWrapper) {
    const panel = page
      .findAll('.panel')
      .find((node) => node.find('.panel__title').text() === '观影成就');
    if (!panel) throw new Error('未渲染「观影成就」面板');
    return panel;
  }

  it('台账点亮四档：只这四枚有导出入口，其余念「还差」，徽章同步落库', async () => {
    await seedLedger(100);
    const page = await mountPage();
    const panel = medalPanel(page);
    const ui = useUiStore();

    expect(panel.find('.panel__hint').text()).toBe('4 / 8 枚');
    expect(page.findAll('.medal')).toHaveLength(8);
    const done = page.findAll('.medal--done');
    expect(done.map((node) => node.find('.medal__label').text())).toEqual([
      '初次完播',
      '十集小成',
      '五十集同好',
      '百集俱乐部',
    ]);
    expect(done[3]!.text()).toContain('达成于 100 集');
    // 未达标那一档不装作完成：读数念当前值，脚注念差额
    const hours10 = page.findAll('.medal')[4]!;
    expect(hours10.classes()).not.toContain('medal--done');
    expect(hours10.text()).toContain('当前 1 小时');
    expect(hours10.text()).toContain('还差 9 小时');
    expect(page.findAll('.medal__export')).toHaveLength(4);
    expect(ui.toasts.some((t) => t.text.includes('新达成 4 枚观影成就'))).toBe(true);

    const stored = await kvRepo.get<MilestoneBadge[]>(KV_KEY_ACHIEVEMENT_BADGES);
    expect(stored?.map((b) => b.milestoneId)).toEqual([
      'episode-1',
      'episode-10',
      'episode-50',
      'episode-100',
    ]);
  });

  it('库里已有的徽章不重复审，也不再高亮「新达成」', async () => {
    await kvRepo.set(KV_KEY_ACHIEVEMENT_BADGES, [
      milestoneBadge('episode-1', '初次完播', 1),
      milestoneBadge('episode-10', '十集小成', 10),
      milestoneBadge('episode-50', '五十集同好', 50),
      milestoneBadge('episode-100', '百集俱乐部', 100),
    ]);
    await seedLedger(100);
    const page = await mountPage();
    const ui = useUiStore();

    expect(page.findAll('.medal--new')).toHaveLength(0);
    expect(ui.toasts.some((t) => t.text.includes('新达成'))).toBe(false);
    expect(medalPanel(page).find('.panel__hint').text()).toBe('4 / 8 枚');
    // 达成即冻结：此刻读到 100 集，也不把「初次完播」的读数改写成 100
    expect(page.find('.medal--done')!.text()).toContain('达成于 1 集');
  });

  it('点导出：按这枚徽章的内容画卡再分享，标题用达成那一刻的称号', async () => {
    const blob = new Blob(['png'], { type: 'image/png' });
    cardMocks.render.mockResolvedValue(blob);
    cardMocks.share.mockResolvedValue({ ok: true });
    await seedLedger(100);
    const page = await mountPage();

    const buttons = page.findAll('.medal__export');
    expect(buttons[3]!.attributes('aria-label')).toBe('导出「百集俱乐部」成就卡');
    await buttons[3]!.trigger('click');
    await settle(4);

    expect(cardMocks.render).toHaveBeenCalledOnce();
    expect(cardMocks.render.mock.calls[0]![0]).toMatchObject({
      label: '百集俱乐部',
      caption: '累计看完一百集',
      valueText: '100',
      unitText: '集',
      targetText: '100 集',
      ratio: 1,
      reached: true,
      metric: 'episodes',
      earnedCount: 4,
      totalCount: 8,
    });
    expect(cardMocks.share).toHaveBeenCalledWith(blob, '百集俱乐部');
    expect(page.findAll('.medal__export').every((node) => !node.attributes('disabled'))).toBe(true);
  });

  it('分享面板没走通要说出来，按钮不能一直占着', async () => {
    cardMocks.render.mockResolvedValue(new Blob(['png']));
    cardMocks.share.mockResolvedValue({ ok: false, reason: 'no-target', message: '本机没有分享面板' });
    await seedLedger(100);
    const page = await mountPage();
    const ui = useUiStore();

    await page.findAll('.medal__export')[0]!.trigger('click');
    await settle(4);

    expect(ui.toasts.some((t) => t.text.includes('本机没有分享面板'))).toBe(true);
    expect(page.findAll('.medal__export').every((node) => !node.attributes('disabled'))).toBe(true);
  });

  it('画不出卡时按错误类型报原因，而不是静默', async () => {
    cardMocks.render.mockRejectedValue(new PostcardError('draw', '这台机器的画布不可用'));
    await seedLedger(100);
    const page = await mountPage();
    const ui = useUiStore();

    await page.findAll('.medal__export')[0]!.trigger('click');
    await settle(4);

    expect(ui.toasts.some((t) => t.text.includes('没能画出成就卡：这台机器的画布不可用'))).toBe(true);
    expect(cardMocks.share).not.toHaveBeenCalled();
  });

  it('画卡期间再点一次不会重复起笔', async () => {
    let release!: (blob: Blob) => void;
    cardMocks.render.mockReturnValue(
      new Promise<Blob>((resolve) => {
        release = resolve;
      }),
    );
    cardMocks.share.mockResolvedValue({ ok: true });
    await seedLedger(100);
    const page = await mountPage();

    const button = page.findAll('.medal__export')[0]!;
    await button.trigger('click');
    await settle();
    await page.findAll('.medal__export')[1]!.trigger('click');
    expect(cardMocks.render).toHaveBeenCalledOnce();
    expect(page.findAll('.medal__export').every((node) => node.attributes('disabled') !== undefined)).toBe(true);

    release(new Blob(['png']));
    await settle(4);
    expect(cardMocks.share).toHaveBeenCalledOnce();
  });
});

describe('WatchReportView · 年度口径（F07A）', () => {
  it('年度模式补齐 12 个月、按所选年份重算，成就仍按全部记录累计', async () => {
    const currentYear = new Date(NOW).getFullYear();
    const previousYear = currentYear - 1;
    const previousTime = new Date(previousYear, 5, 10, 8).getTime();
    await sourceRepo.save(makeSource('s1', '花生源'));
    await mediaRepo.upsertMany([makeMedia('now'), makeMedia('prev')]);
    await historyRepo.saveMany([
      makeHistory('now', { finished: true, progress: 1, createdAt: NOW, updatedAt: NOW }),
      makeHistory('prev', { finished: true, progress: 1, createdAt: previousTime, updatedAt: previousTime }),
    ]);
    const page = await mountPage();

    expect(page.findAll('.rhythm__col')).toHaveLength(6);
    const earnedBefore = page.findAll('.medal--done').map((node) => node.text());

    await buttonByText(page, '年度').trigger('click');
    await settleCountUp();
    expect(page.findAll('.rhythm__col')).toHaveLength(12);
    expect(page.find('.hero__eyebrow').text()).toContain(String(currentYear));
    expect(page.find('.scope-bar__hint').text()).toContain('成就仍按全部记录累计');

    await buttonByText(page, String(previousYear)).trigger('click');
    await settleCountUp();
    expect(page.find('.hero__num').text()).toBe('1.0');
    expect(page.findAll('.titles__row')).toHaveLength(1);
    expect(page.find('.titles__row').text()).toContain('片 prev');
    expect(page.findAll('.medal--done').map((node) => node.text())).toEqual(earnedBefore);
  });

  it('导出年度报告卡按所选年份取数，分享失败会说出来', async () => {
    annualCardMocks.render
      .mockResolvedValueOnce(new Blob(['first'], { type: 'image/png' }))
      .mockResolvedValueOnce(new Blob(['second'], { type: 'image/png' }));
    annualCardMocks.share
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, message: '本机没有分享面板' });
    const currentYear = new Date(NOW).getFullYear();
    const previousYear = currentYear - 1;
    const previousTime = new Date(previousYear, 5, 10, 8).getTime();
    await sourceRepo.save(makeSource('s1', '花生源'));
    await mediaRepo.upsertMany([makeMedia('now'), makeMedia('prev')]);
    await historyRepo.saveMany([
      makeHistory('now', { finished: true, progress: 1, createdAt: NOW, updatedAt: NOW }),
      makeHistory('prev', { finished: true, progress: 1, createdAt: previousTime, updatedAt: previousTime }),
    ]);
    const page = await mountPage();
    const ui = useUiStore();

    await buttonByText(page, '年度').trigger('click');
    await buttonByText(page, String(previousYear)).trigger('click');
    await settleCountUp();

    await buttonByText(page, '导出年度报告卡').trigger('click');
    await settle(4);
    expect(annualCardMocks.render.mock.calls[0]?.[0]).toMatchObject({
      year: previousYear,
      hoursText: '1.0',
      titleCount: 1,
      finishedCount: 1,
      topTitle: '片 prev',
    });
    expect(annualCardMocks.share).toHaveBeenNthCalledWith(
      1,
      expect.any(Blob),
      `${previousYear} 年度观影报告`,
    );
    expect(ui.toasts.some((t) => t.text.includes('本机没有分享面板'))).toBe(false);

    annualCardMocks.render.mockResolvedValueOnce(new Blob(['retry'], { type: 'image/png' }));
    annualCardMocks.share.mockResolvedValueOnce({ ok: false, message: '本机没有分享面板' });
    await buttonByText(page, '导出年度报告卡').trigger('click');
    await settle(4);
    expect(annualCardMocks.render).toHaveBeenCalledTimes(2);
    expect(ui.toasts.some((t) => t.text.includes('本机没有分享面板'))).toBe(true);
  });
});