/**
 * B1 第六批：`useShareSheets` 从 `PlayerView.vue` 搬出来的三条口径（明信片 + 观影口令）
 *
 * 1. **口令是纯元数据**：payload 只有片名/年份/集号/时间点，播放地址、源 id、订阅一律不进
 *    文本——分享的是「坐标」不是「资源」。这里用一条带真实播放 URL 的场景把红线钉住。
 * 2. **打开弹层那一刻拍下坐标**：payload 是快照而非读数，播放头继续走，口令不能跟着漂
 *    （否则复制到的和看到的那句话不是同一句）。
 * 3. **集号/元信息的空档不硬凑**：单集内容（电影、正片）不写集号；元信息缺项跳过而不是留下
 *    「· · 」；抽帧路径只认本机成品文件，在线源给 null。
 *
 * 复制的两种结局都在这层：剪贴板给了回执，被系统拒了就把文本原样摊出来（用户还能手选）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { defineComponent, h, reactive, ref } from 'vue';

const stub = vi.hoisted(() => ({
  toastSuccess: vi.fn(),
  toastInfo: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({
    success: stub.toastSuccess,
    info: stub.toastInfo,
    error: stub.toastError,
  }),
}));

import { useShareSheets, type ShareSheets } from '@/composables/useShareSheets';
import type { Episode, MediaItem, PlaybackSource } from '@/types';

/** 一条完整的在线播放源：口令里出现它的任何一部分都算越界 */
const PLAYBACK = {
  isLocal: false,
  url: 'https://cdn.example.com/preview.m3u8?sign=SECRET',
  vid: 'vid-8899',
} as unknown as PlaybackSource;

const MULTI = [
  { id: 'e6', number: 6 },
  { id: 'e7', number: 7 },
] as unknown as Episode[];

interface Harness {
  sheets: ShareSheets;
  item: { value: MediaItem | null };
  episodes: { value: Episode[] };
  playingIdentity: { value: { episodeNumber: number | null } | null };
  playback: { value: PlaybackSource | null };
  player: { currentTime: number };
  drawerOpen: { value: boolean };
  writeText: ReturnType<typeof vi.fn>;
}

function setup(
  overrides: {
    item?: MediaItem | null;
    episodes?: Episode[];
    episodeNumber?: number | null;
    playback?: PlaybackSource | null;
    currentTime?: number;
  } = {},
): Harness {
  const item = ref<MediaItem | null>(
    overrides.item === undefined
      ? ({
          id: 'm1',
          sourceId: 'src-a',
          sourceItemId: 'si-1',
          title: '士兵突击',
          year: 2006,
          area: '中国大陆',
          genres: ['战争', '剧情'],
        } as unknown as MediaItem)
      : overrides.item,
  );
  const episodes = ref<Episode[]>(overrides.episodes ?? MULTI);
  const playingIdentity = ref<{ episodeNumber: number | null } | null>({
    episodeNumber: overrides.episodeNumber ?? 7,
  });
  const playback = ref<PlaybackSource | null>(overrides.playback === undefined ? PLAYBACK : overrides.playback);
  const player = reactive({ currentTime: overrides.currentTime ?? 4532.9 });
  const drawerOpen = ref(true);
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

  let sheets!: ShareSheets;
  mount(
    defineComponent({
      setup() {
        sheets = useShareSheets({
          item: () => item.value,
          episodes: () => episodes.value,
          playingIdentity: () => playingIdentity.value,
          playback: () => playback.value,
          player,
          drawerOpen,
        });
        return () => h('div');
      },
    }),
  );

  return { sheets, item, episodes, playingIdentity, playback, player, drawerOpen, writeText };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('useShareSheets · 明信片元信息', () => {
  it('年份 · 地区 · 首个类型，缺项跳过不留空档', () => {
    const s = setup();
    expect(s.sheets.postcardMeta.value).toBe('2006 · 中国大陆 · 战争');

    s.item.value = { id: 'm2', title: '缺项片', year: null, area: '', genres: [] } as unknown as MediaItem;
    expect(s.sheets.postcardMeta.value).toBeNull();
  });

  it('单集内容不写集号；多集念播放身份那一份', () => {
    const s = setup();
    expect(s.sheets.postcardEpisodeLabel.value).toBe('第 7 集');

    s.episodes.value = [{ id: 'e1', number: 1 }] as unknown as Episode[];
    expect(s.sheets.postcardEpisodeLabel.value).toBeNull();

    s.episodes.value = MULTI;
    s.playingIdentity.value = null;
    expect(s.sheets.postcardEpisodeLabel.value).toBeNull();
  });

  it('抽帧只认本机成品：在线源给 null，本机但没路径也给 null', () => {
    const s = setup();
    expect(s.sheets.postcardLocalPath.value).toBeNull();

    s.playback.value = { isLocal: true, localPath: '/storage/emulated/0/mov/e7.mp4' } as unknown as PlaybackSource;
    expect(s.sheets.postcardLocalPath.value).toBe('/storage/emulated/0/mov/e7.mp4');

    s.playback.value = { isLocal: true } as unknown as PlaybackSource;
    expect(s.sheets.postcardLocalPath.value).toBeNull();
  });
});

describe('useShareSheets · 口令快照', () => {
  it('打开那一刻拍下坐标：收抽屉、开弹层、播放头取整', () => {
    const s = setup();
    s.sheets.openShareCode();
    expect(s.sheets.shareCodePayload.value).toEqual({
      title: '士兵突击',
      year: 2006,
      episodeNumber: 7,
      positionSec: 4532,
    });
    expect(s.drawerOpen.value).toBe(false);
    expect(s.sheets.shareCodeOpen.value).toBe(true);
  });

  it('反证：口令还在走，但已拍的坐标不跟着漂', () => {
    const s = setup();
    s.sheets.openShareCode();
    const text = s.sheets.shareCodeText.value;
    s.player.currentTime = 5000;
    expect(s.sheets.shareCodeText.value).toBe(text);
    expect(s.sheets.shareCodePayload.value?.positionSec).toBe(4532);
  });

  it('电影不带集号，长剧才定位到集', () => {
    const s = setup({ episodes: [{ id: 'e1', number: 1 }] as unknown as Episode[] });
    s.sheets.openShareCode();
    expect(s.sheets.shareCodePayload.value?.episodeNumber).toBeNull();
    expect(s.sheets.shareCodeText.value).toContain('《士兵突击》');
    expect(s.sheets.shareCodeText.value).not.toContain('第7集');
  });

  it('条目还没到位：整件事不发生，不开层也不留半成品 payload', () => {
    const s = setup({ item: null });
    s.sheets.openShareCode();
    expect(s.sheets.shareCodeOpen.value).toBe(false);
    expect(s.sheets.shareCodePayload.value).toBeNull();
    expect(s.sheets.shareCodeText.value).toBe('');
  });

  it('红线：口令文本纯元数据，播放地址与源标识都不许进去', () => {
    const s = setup();
    s.sheets.openShareCode();
    const text = s.sheets.shareCodeText.value;
    expect(text).toContain('PeanutMov1.');
    expect(text).not.toContain('http');
    expect(text).not.toContain('SECRET');
    expect(text).not.toContain('vid-8899');
    expect(text).not.toContain('src-a');
  });
});

describe('useShareSheets · 复制', () => {
  it('复制成功给一次可续上的回执，并关掉弹层', async () => {
    const s = setup();
    s.sheets.openShareCode();
    const text = s.sheets.shareCodeText.value;
    await s.sheets.copyShareCode();
    expect(s.writeText).toHaveBeenCalledWith(text);
    expect(stub.toastSuccess).toHaveBeenCalledWith('观影口令已复制，粘到对方的搜索框即可续上');
    expect(s.sheets.shareCodeOpen.value).toBe(false);
  });

  it('剪贴板被系统拒了：把文本原样摊出来（8 秒），不报错也不吞掉', async () => {
    const s = setup();
    s.sheets.openShareCode();
    const text = s.sheets.shareCodeText.value;
    s.writeText.mockRejectedValueOnce(new Error('document is not focused'));
    await s.sheets.copyShareCode();
    expect(stub.toastInfo).toHaveBeenCalledWith(text, 8000);
    expect(stub.toastError).not.toHaveBeenCalled();
  });

  it('没有口令时只关层，不碰剪贴板', async () => {
    const s = setup();
    s.sheets.shareCodeOpen.value = true;
    await s.sheets.copyShareCode();
    expect(s.sheets.shareCodeOpen.value).toBe(false);
    expect(s.writeText).not.toHaveBeenCalled();
    expect(stub.toastSuccess).not.toHaveBeenCalled();
  });
});
