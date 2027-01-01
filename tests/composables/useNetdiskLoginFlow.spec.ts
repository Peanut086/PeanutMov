import { computed, ref } from 'vue';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({
  hasAccess: vi.fn(),
  readCookieFile: vi.fn(),
  getSource: vi.fn(),
}));

vi.mock('@/native/netdiskPlugin', () => ({
  hasAllFilesAccess: native.hasAccess,
  Netdisk: { readCookieFile: native.readCookieFile },
}));

vi.mock('@/services/sourceService', () => ({
  sourceService: { get: native.getSource },
}));

import { useNetdiskLoginFlow, type NetdiskLoginFlowDeps } from '@/composables/useNetdiskLoginFlow';
import {
  beginNetdiskLoginRetry,
  clearNetdiskLoginRetry,
  markNetdiskLoginSaved,
  peekNetdiskLoginRetry,
} from '@/services/netdiskLoginRetry';
import type { Episode, MediaItem, PlayLine, Source } from '@/types';

const LINES = [
  { id: 'L1', name: '线路一' },
  { id: 'L2', name: '线路二' },
] as unknown as PlayLine[];

const EPISODES = [
  { id: 'L1-e2', number: 2, lineId: 'L1' },
  { id: 'L1-e3', number: 3, lineId: 'L1' },
  { id: 'L2-e3', number: 3, lineId: 'L2' },
] as unknown as Episode[];

const ITEM = { id: 'M1', sourceId: 'S1', title: '测试剧' } as MediaItem;

function setup(opts: {
  sources?: Source[];
  item?: MediaItem | null;
  currentLine?: PlayLine | null;
  lines?: PlayLine[];
  episodes?: Episode[];
} = {}) {
  const item = ref<MediaItem | null>(opts.item === undefined ? ITEM : opts.item);
  const currentLine = computed(() => opts.currentLine ?? LINES[0]!);
  const lines = computed(() => opts.lines ?? LINES);
  const episodes = computed(() => opts.episodes ?? EPISODES);
  const lineId = ref<string | null>('L1');
  const manualLineId = ref<string | null>(null);
  const router = { push: vi.fn(async () => undefined) };
  const ui = { confirm: vi.fn(async () => true) };
  const toast = { info: vi.fn() };
  const playEpisode = vi.fn(async () => undefined);
  const sources = { sources: opts.sources ?? [] };
  const deps = {
    router,
    ui,
    toast,
    sources,
    item,
    currentLine,
    lines,
    episodes,
    lineId,
    manualLineId,
    playEpisode,
  } as unknown as NetdiskLoginFlowDeps;
  const flow = useNetdiskLoginFlow(deps);
  return { flow, router, ui, toast, playEpisode, lineId, manualLineId };
}

const quarkSource = {
  id: 'S1',
  name: '夸克网盘源',
  type: 'spider',
  baseUrl: 'https://spider.example.com',
  ext: { initExt: 'spider://quark' },
} as unknown as Source;

beforeEach(() => {
  clearNetdiskLoginRetry();
  native.hasAccess.mockReset().mockResolvedValue(true);
  native.readCookieFile.mockReset().mockResolvedValue({ success: true, exists: false });
  native.getSource.mockReset().mockResolvedValue(null);
});

describe('详情页网盘登录提示（N1/N2）', () => {
  it('未保存登录态：提示对应平台；确认后登记重试目标并跳去网盘设置', async () => {
    const c = setup({ sources: [quarkSource] });
    await c.flow.handleNetdiskLoginRequired(EPISODES[1]!);

    expect(c.ui.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ title: '夸克网盘未登录', confirmText: '去登录', cancelText: '取消' }),
    );
    expect(peekNetdiskLoginRetry()).toEqual({
      mediaId: 'M1',
      sourceId: 'S1',
      lineName: '线路一',
      episodeId: 'L1-e3',
      episodeNumber: 3,
      platformKey: 'quark',
      phase: 'awaiting-login',
    });
    expect(c.router.push).toHaveBeenCalledWith('/settings/netdisk');
  });

  it('用户取消提示：不登记重试会话，也不跳转', async () => {
    const c = setup({ sources: [quarkSource] });
    c.ui.confirm.mockResolvedValueOnce(false);
    await c.flow.handleNetdiskLoginRequired(EPISODES[1]!);

    expect(peekNetdiskLoginRetry()).toBeNull();
    expect(c.router.push).not.toHaveBeenCalled();
  });

  it('本地源列表没加载到该源时回源查询数据库', async () => {
    native.getSource.mockResolvedValueOnce(quarkSource);
    const c = setup({ sources: [] });
    await c.flow.handleNetdiskLoginRequired(EPISODES[1]!);

    expect(native.getSource).toHaveBeenCalledWith('S1');
    expect(peekNetdiskLoginRetry()?.platformKey).toBe('quark');
  });

  it('聚合源无法确认平台：提示「无法确认该线路使用的网盘」，确认后不登记重试', async () => {
    const aggregate = {
      id: 'S1',
      name: '夸克阿里云盘聚合',
      type: 'spider',
      baseUrl: 'https://spider.example.com',
      ext: { initExt: 'spider://multi' },
    } as unknown as Source;
    const c = setup({ sources: [aggregate] });
    await c.flow.handleNetdiskLoginRequired(EPISODES[1]!);

    expect(c.ui.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ title: '无法确认该线路使用的网盘', confirmText: '去网盘设置' }),
    );
    // 平台未知时确认仍会去设置页，但不应登记带平台结论的重试
    expect(peekNetdiskLoginRetry()).not.toBeNull();
    expect(peekNetdiskLoginRetry()?.platformKey).toBeNull();
    expect(c.router.push).toHaveBeenCalledWith('/settings/netdisk');
  });

  it('缺少存储权限：提示去授权，确认后跳设置但不登记重试（授权后需重启）', async () => {
    native.hasAccess.mockResolvedValueOnce(false);
    const c = setup({ sources: [quarkSource] });
    await c.flow.handleNetdiskLoginRequired(EPISODES[1]!);

    expect(c.ui.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ title: '存储权限缺失', confirmText: '去授权' }),
    );
    expect(peekNetdiskLoginRetry()).toBeNull();
    expect(c.router.push).toHaveBeenCalledWith('/settings/netdisk');
  });

  it('本地已有凭据但仍取址失败：提示登录态可能已失效', async () => {
    native.readCookieFile.mockResolvedValueOnce({ success: true, exists: true, content: 'cookie=1' });
    const c = setup({ sources: [quarkSource] });
    await c.flow.handleNetdiskLoginRequired(EPISODES[1]!);

    expect(c.ui.confirm).toHaveBeenCalledWith(
      expect.objectContaining({ title: '夸克网盘登录态可能已失效', confirmText: '去登录' }),
    );
  });
});

describe('登录返回后消费一次性重试会话（N1）', () => {
  it('没有会话：不做任何事', async () => {
    const c = setup();
    await c.flow.consumeNetdiskLoginRetry();
    expect(c.ui.confirm).not.toHaveBeenCalled();
    expect(c.playEpisode).not.toHaveBeenCalled();
  });

  it('会话仍处于 awaiting-login（未保存就返回）：直接清掉，不弹重试', async () => {
    beginNetdiskLoginRetry({
      mediaId: 'M1',
      sourceId: 'S1',
      lineName: '线路一',
      episodeId: 'L1-e3',
      episodeNumber: 3,
      platformKey: 'quark',
    });
    const c = setup();
    await c.flow.consumeNetdiskLoginRetry();

    expect(peekNetdiskLoginRetry()).toBeNull();
    expect(c.ui.confirm).not.toHaveBeenCalled();
    expect(c.playEpisode).not.toHaveBeenCalled();
  });

  it('已保存但当前是另一部作品/源：放弃会话，不自动起播', async () => {
    beginNetdiskLoginRetry({
      mediaId: 'M2',
      sourceId: 'S1',
      lineName: '线路一',
      episodeId: 'L1-e3',
      episodeNumber: 3,
      platformKey: 'quark',
    });
    markNetdiskLoginSaved('quark');
    const c = setup();
    await c.flow.consumeNetdiskLoginRetry();

    expect(peekNetdiskLoginRetry()).toBeNull();
    expect(c.ui.confirm).not.toHaveBeenCalled();
    expect(c.playEpisode).not.toHaveBeenCalled();
  });

  it('回到原剧集：恢复原线路并确认重试；确认后播放原集（restart=false）', async () => {
    beginNetdiskLoginRetry({
      mediaId: 'M1',
      sourceId: 'S1',
      lineName: '线路二',
      episodeId: 'L2-e3',
      episodeNumber: 3,
      platformKey: 'quark',
    });
    markNetdiskLoginSaved('quark');
    const c = setup();
    await c.flow.consumeNetdiskLoginRetry();

    expect(c.lineId.value).toBe('L2');
    expect(c.manualLineId.value).toBe('L2');
    expect(c.ui.confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        title: '登录信息已保存',
        message: '是否重试第 3 集？',
        confirmText: '重试播放',
      }),
    );
    expect(c.playEpisode).toHaveBeenCalledWith(EPISODES[2], false);
  });

  it('用户取消重试：不播放', async () => {
    beginNetdiskLoginRetry({
      mediaId: 'M1',
      sourceId: 'S1',
      lineName: '线路一',
      episodeId: 'L1-e3',
      episodeNumber: 3,
      platformKey: 'quark',
    });
    markNetdiskLoginSaved('quark');
    const c = setup();
    c.ui.confirm.mockResolvedValueOnce(false);
    await c.flow.consumeNetdiskLoginRetry();

    expect(c.ui.confirm).toHaveBeenCalled();
    expect(c.playEpisode).not.toHaveBeenCalled();
  });

  it('目标集已不存在时只提示，不回退到首集', async () => {
    beginNetdiskLoginRetry({
      mediaId: 'M1',
      sourceId: 'S1',
      lineName: '线路一',
      episodeId: 'L1-e99',
      episodeNumber: 99,
      platformKey: 'quark',
    });
    markNetdiskLoginSaved('quark');
    const c = setup();
    await c.flow.consumeNetdiskLoginRetry();

    expect(c.toast.info).toHaveBeenCalledWith('未找到第 99 集，请重新选择');
    expect(c.ui.confirm).not.toHaveBeenCalled();
    expect(c.playEpisode).not.toHaveBeenCalled();
  });

  it('原线路已不在线路列表：不改线路，按剧集缺失处理', async () => {
    beginNetdiskLoginRetry({
      mediaId: 'M1',
      sourceId: 'S1',
      lineName: '已下线的线路',
      episodeId: 'L1-e3',
      episodeNumber: 3,
      platformKey: 'quark',
    });
    markNetdiskLoginSaved('quark');
    const c = setup();
    await c.flow.consumeNetdiskLoginRetry();

    expect(c.lineId.value).toBe('L1');
    expect(c.manualLineId.value).toBeNull();
    expect(c.toast.info).toHaveBeenCalledWith('未找到第 3 集，请重新选择');
    expect(c.playEpisode).not.toHaveBeenCalled();
  });

  it('优先按剧集 id 命中，其次按集号命中', async () => {
    beginNetdiskLoginRetry({
      mediaId: 'M1',
      sourceId: 'S1',
      lineName: '线路二',
      episodeId: '缺失的id',
      episodeNumber: 3,
      platformKey: 'quark',
    });
    markNetdiskLoginSaved('quark');
    const c = setup();
    await c.flow.consumeNetdiskLoginRetry();

    expect(c.playEpisode).toHaveBeenCalledWith(EPISODES[2], false);
  });
});
