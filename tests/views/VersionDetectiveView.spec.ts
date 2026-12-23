/**
 * 版本侦探页装配单测（F10）
 *
 * 服务层整体替身，这一层只钉界面自己该守的规矩：
 * 1. **进页不探测**：`report()` 只被调一次，且不带 `force` / `expand`——聚合是用户点出来的；
 * 2. **降级要念出来**：无本机文件、没抽帧能力、判据过期这些话常驻在服务端 `disclosures` 里，
 *    界面必须显示，不能只灰一个按钮让人猜；
 * 3. **「播这个版本」只交回身份**：三类载体各走播放器既有的那条入口，页面自己不碰地址；
 * 4. **没目标就说清缺哪一格**，报错与空态各有一套说法，不混成一句「操作失败」。
 */
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  report: vi.fn(),
  peek: vi.fn(),
  invalidate: vi.fn(),
  push: vi.fn(),
}));

let routeQuery: Record<string, string> = { mediaId: 'demo:m1', workId: 'work-1', title: '沙丘', year: '2021', ep: '1' };

vi.mock('vue-router', () => ({
  useRoute: () => ({ params: {}, query: routeQuery }),
  useRouter: () => ({ push: h.push, replace: vi.fn(), back: vi.fn() }),
}));
vi.mock('@/services/versionDetectiveService', () => ({
  versionDetectiveService: { report: h.report, peek: h.peek, invalidate: h.invalidate },
}));

import { AppError } from '@/shared/errors';
import VersionDetectiveView from '@/views/VersionDetectiveView.vue';
import type { DetectiveReport, DetectiveRow } from '@/types';

function rowOf(over: Partial<DetectiveRow['profile']>, total = 70): DetectiveRow {
  return {
    profile: {
      versionId: 'library:file-1',
      kind: 'library',
      label: '沙丘.2021.1080p.mkv',
      origin: '电影库',
      preferred: false,
      play: { fileId: 'file-1', episodeId: null, lineId: null },
      availability: 'available',
      capability: null,
      healthStatus: 'unknown',
      failCount: 0,
      successCount: 0,
      recentFailRate: null,
      latencyMs: null,
      sourceTier: null,
      preflightVerdict: null,
      resolution: '1080P',
      measuredHeight: null,
      codec: null,
      hdr: null,
      format: null,
      qualityLabel: null,
      durationSec: null,
      sizeBytes: null,
      bitrateMbps: null,
      audio: { count: null, languages: [], tier: 'missing' },
      subtitleLangs: [],
      sidecarSubtitle: false,
      integrity: 'unverified',
      hashTier: null,
      revision: null,
      film: 'skipped',
      facts: [],
      evidence: 'inferred',
      headline: '本机文件',
      ...over,
    } as DetectiveRow['profile'],
    score: { total, dimensions: [] },
  };
}

function reportOf(over: Partial<DetectiveReport> = {}): DetectiveReport {
  return {
    entryKey: 'work-1#1|1',
    workId: 'work-1',
    mediaId: 'demo:m1',
    episodeKey: '1|1',
    episodeNumber: 1,
    title: '沙丘',
    episodeLabel: '第 1 集',
    rows: [rowOf({})],
    best: 'library:file-1',
    stamp: 'v1|x',
    probedAt: Date.now(),
    fromCache: true,
    hasLibrary: true,
    hasDownload: false,
    hasOnline: true,
    onlineFallback: false,
    disclosures: [],
    ...over,
  } as DetectiveReport;
}

async function mountView(): Promise<VueWrapper> {
  const wrapper = mount(VersionDetectiveView, {
    global: {
      stubs: {
        AppHeader: { template: '<div class="header"><slot name="actions" /><slot /></div>' },
      },
    },
  });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  vi.clearAllMocks();
  routeQuery = { mediaId: 'demo:m1', workId: 'work-1', title: '沙丘', year: '2021', ep: '1' };
  h.report.mockResolvedValue(reportOf());
});

describe('进页与状态', () => {
  it('只问一次比较，且默认不带 force / expand（一次网络都不发）', async () => {
    await mountView();
    expect(h.report).toHaveBeenCalledTimes(1);
    expect(h.report.mock.calls[0]![1]).toEqual({ force: undefined, expand: undefined, signal: expect.any(AbortSignal) });
  });

  it('查询参数按原样交给服务：作品、条目、片名、年份、集号', async () => {
    await mountView();
    expect(h.report.mock.calls[0]![0]).toEqual({
      workId: 'work-1',
      mediaId: 'demo:m1',
      title: '沙丘',
      year: 2021,
      episodeNumber: 1,
      episodeKey: null,
    });
  });

  it('没有作品标识时不空转，直接说明这一页不知道该比谁', async () => {
    routeQuery = {};
    const wrapper = await mountView();
    expect(h.report).not.toHaveBeenCalled();
    expect(wrapper.find('[data-test="detective-error"]').text()).toContain('少了作品标识');
  });

  it('采集未回来之前是「正在翻本机记录」，不是空态', async () => {
    let release: ((value: DetectiveReport) => void) | null = null;
    h.report.mockReturnValue(new Promise((resolve) => { release = resolve; }));
    const wrapper = await mountView();
    expect(wrapper.find('[data-test="detective-loading"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="detective-empty"]').exists()).toBe(false);
    release!(reportOf());
    await flushPromises();
    expect(wrapper.find('[data-test="detective-loading"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('服务报错只念这一句，不假装还有一份旧结论', async () => {
    h.report.mockRejectedValue(new AppError('E_UNKNOWN', '本机数据库被占用'));
    const wrapper = await mountView();
    expect(wrapper.find('[data-test="detective-error"]').text()).toContain('本机数据库被占用');
    expect(wrapper.find('[data-test="detective-title"]').exists()).toBe(false);
  });

  it('离开页面把在飞的那一轮断掉', async () => {
    let captured: AbortSignal | null = null;
    h.report.mockImplementation((_t, opts: { signal: AbortSignal }) => {
      captured = opts.signal;
      return new Promise(() => undefined);
    });
    const wrapper = await mountView();
    wrapper.unmount();
    expect((captured as unknown as AbortSignal).aborted).toBe(true);
  });
});

describe('结论呈现', () => {
  it('三类载体都摆出来，推荐项只多一枚标记', async () => {
    h.report.mockResolvedValue(
      reportOf({
        best: 'download:task-1',
        rows: [
          rowOf({ versionId: 'download:task-1', kind: 'download', label: '正片（已下载）' }, 92),
          rowOf({ versionId: 'library:file-1', kind: 'library' }, 77),
          rowOf({ versionId: 'online:line-1', kind: 'online', label: '蓝光' }, 50),
        ],
      }),
    );
    const wrapper = await mountView();
    const cards = wrapper.findAll('.vcard');
    expect(cards).toHaveLength(3);
    expect(cards[0]!.classes()).toContain('vcard--best');
    expect(cards[1]!.classes()).not.toContain('vcard--best');
    expect(cards[0]!.text()).toContain('本轮推荐');
    expect(cards[2]!.text()).toContain('蓝光');
    expect(wrapper.find('[data-test="detective-title"]').text()).toContain('沙丘');
    expect(wrapper.find('[data-test="detective-title"]').text()).toContain('第 1 集');
  });

  it('缓存说明要分清「刚重看过」与「多久前的结论」', async () => {
    h.report.mockResolvedValue(reportOf({ fromCache: true, probedAt: Date.now() - 3 * 60 * 1000 }));
    const wrapper = await mountView();
    expect(wrapper.find('[data-test="detective-cache"]').text()).toContain('3 分钟前');

    h.report.mockResolvedValue(reportOf({ fromCache: false }));
    const fresh = await mountView();
    expect(fresh.find('[data-test="detective-cache"]').text()).toContain('刚重新看过一遍本机记录');
  });

  it('降级说明常驻：无本机文件、没抽帧能力、目录截断都要念出来', async () => {
    h.report.mockResolvedValue(
      reportOf({
        rows: [rowOf({ versionId: 'online:line-1', kind: 'online' })],
        hasLibrary: false,
        hasDownload: false,
        disclosures: [
          '没有本机文件参与比较：下面的结论只基于源声明的档位与历史成败，没做过实测',
          '这台设备没有离线抽帧能力（Web 或旧版本 APK），「抽帧是否成功」这一项一律留空',
          '这个目录的文件数超过读取上限，未列出的部分不参与比较',
        ],
      }),
    );
    const lines = await mountView();
    const text = lines.find('[data-test="detective-disclosures"]').text();
    expect(text).toContain('没做过实测');
    expect(text).toContain('抽帧');
    expect(text).toContain('读取上限');
  });

  it('一条可比都没有时给出下一步动作，而不是一句「暂无数据」', async () => {
    h.report.mockResolvedValue(reportOf({ rows: [], best: null, hasLibrary: false, hasDownload: false, hasOnline: false }));
    const wrapper = await mountView();
    const hint = wrapper.find('[data-test="detective-empty"]').text();
    expect(hint).toContain('片库里没有文件');
    expect(hint).toContain('在详情页打开一次');
  });

  it('读不到文件时指向授权入口，而不是把它当成「没有版本」', async () => {
    h.report.mockResolvedValue(reportOf({ rows: [rowOf({ availability: 'permission_required' })] }));
    const wrapper = await mountView();
    expect(wrapper.find('[data-test="detective-permission"]').text()).toContain('重新授权');
    expect(wrapper.find('[data-test="detective-empty"]').exists()).toBe(false);
  });

  it('页面自己声明「不删任何版本」，且没有任何删除入口', async () => {
    const wrapper = await mountView();
    expect(wrapper.find('[data-test="detective-notice"]').text()).toContain('不会删除、覆盖或改写任何版本');
    const labels = wrapper.findAll('button').map((b) => b.text());
    expect(labels.some((t) => t.includes('删除'))).toBe(false);
  });
});

describe('两个动作', () => {
  it('「重新比较」带 force 重建，且不打开聚合', async () => {
    const wrapper = await mountView();
    await wrapper.find('[data-test="detective-force"]').trigger('click');
    await flushPromises();
    expect(h.report).toHaveBeenCalledTimes(2);
    expect(h.report.mock.calls[1]![1]).toMatchObject({ force: true, expand: undefined });
  });

  it('「把所有源都摆出来」才走聚合，并把说明写在按钮旁边', async () => {
    h.report.mockResolvedValue(reportOf({ rows: [rowOf({}), rowOf({ versionId: 'online:line-1', kind: 'online' })] }));
    const wrapper = await mountView();
    expect(wrapper.text()).toContain('最多 6 个源');
    await wrapper.find('[data-test="detective-expand"]').trigger('click');
    await flushPromises();
    expect(h.report.mock.calls[1]![1]).toMatchObject({ force: true, expand: true });
  });

  it('重算期间两处按钮都锁住，避免叠加两轮采集', async () => {
    const wrapper = await mountView();
    let release: ((value: DetectiveReport) => void) | null = null;
    h.report.mockReturnValue(new Promise((resolve) => { release = resolve; }));
    await wrapper.find('[data-test="detective-force"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="detective-force"]').attributes('disabled')).toBeDefined();
    expect(wrapper.find('[data-test="detective-expand"]').attributes('disabled')).toBeDefined();
    release!(reportOf());
    await flushPromises();
    expect(wrapper.find('[data-test="detective-force"]').attributes('disabled')).toBeUndefined();
  });
});

describe('播这个版本', () => {
  function emitPlay(wrapper: VueWrapper, index = 0): void {
    const card = wrapper.findAll('.vcard')[index]!;
    void card.find('[data-test="card-play"]').trigger('click');
  }

  it('片库文件交回播放器那条本机入口（work + ep + file）', async () => {
    const wrapper = await mountView();
    emitPlay(wrapper);
    expect(h.push).toHaveBeenCalledWith({
      name: 'player',
      params: { mediaId: 'work-1' },
      query: { local: '1', work: 'work-1', ep: '1|1', file: 'file-1' },
    });
  });

  it('下载产物沿下载列表那条入口，并带上任务当初解析到的线路', async () => {
    h.report.mockResolvedValue(
      reportOf({
        best: 'download:task-1',
        rows: [rowOf({ versionId: 'download:task-1', kind: 'download', play: { fileId: null, episodeId: 'demo:m1:ep9', lineId: 'line-9' } })],
      }),
    );
    const wrapper = await mountView();
    emitPlay(wrapper);
    expect(h.push).toHaveBeenCalledWith({
      name: 'player',
      params: { mediaId: 'demo:m1', episodeId: 'demo:m1:ep9' },
      query: { local: '1', lineId: 'line-9' },
    });
  });

  it('在线候选只交回线路与分集身份，不带 local 标记', async () => {
    h.report.mockResolvedValue(
      reportOf({
        best: 'online:line-1',
        rows: [rowOf({ versionId: 'online:line-1', kind: 'online', play: { fileId: null, episodeId: 'demo:m1:ep1', lineId: 'line-1' } })],
      }),
    );
    const wrapper = await mountView();
    emitPlay(wrapper);
    expect(h.push).toHaveBeenCalledWith({
      name: 'player',
      params: { mediaId: 'demo:m1', episodeId: 'demo:m1:ep1' },
      query: {},
    });
  });

  it('缓存里缺起播身份的老条目不跳转，免得推一个半截路由', async () => {
    h.report.mockResolvedValue(reportOf({ rows: [rowOf({ play: { fileId: null, episodeId: null, lineId: null } })] }));
    const wrapper = await mountView();
    emitPlay(wrapper);
    expect(h.push).not.toHaveBeenCalled();
  });
});
