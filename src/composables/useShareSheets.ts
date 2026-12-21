/**
 * B1 第六批：两张「把这一次观看讲给别人听」的弹层（G-C04 明信片 / G-C10 观影口令）。
 *
 * 从 `PlayerView.vue` 搬出来的动机：两者共用同一份坐标读数（片名元信息、集号、播放头），
 * 一个印成图、一个印成文本，放在一起才看得出「同源于同一份 payload」这件事；拆在视图
 * 两头时，改一处文案很容易忘了另一处。
 *
 * 原样保留的三条口径：
 * - 口令是纯元数据（片名/年份/集号/时间点），不含任何播放地址、源或订阅——分享的是「坐标」，
 *   不是「资源」；复制与卡上印的那串文本同源于 `buildShareText`。
 * - 抽帧只认本机成品文件，与 A-03 进度条胶片同一判断（blob sink 没有可随机读的容器）。
 * - 打开弹层那一刻拍下坐标：播放还在走，口令不该跟着漂。
 */
import { computed, ref, type ComputedRef, type Ref } from 'vue';

import type { Episode, MediaItem, PlaybackSource } from '@/types';
import { useToast } from '@/composables/useToast';
import { buildShareText, type ShareCodePayload } from '@/services/shareCodeService';

export interface ShareSheetsOptions {
  item: () => MediaItem | null;
  episodes: () => Episode[];
  playingIdentity: () => { episodeNumber: number | null } | null;
  /** 最近一次解析出的播放源（避免再次解析触发网络请求） */
  playback: () => PlaybackSource | null;
  player: { currentTime: number };
  /** 口令是抽屉里的动作，拍下坐标后要先收抽屉 */
  drawerOpen: Ref<boolean>;
}

export interface ShareSheets {
  postcardOpen: Ref<boolean>;
  postcardMeta: ComputedRef<string | null>;
  postcardEpisodeLabel: ComputedRef<string | null>;
  postcardLocalPath: ComputedRef<string | null>;
  shareCodeOpen: Ref<boolean>;
  shareCodePayload: Ref<ShareCodePayload | null>;
  shareCodeText: ComputedRef<string>;
  openShareCode: () => void;
  copyShareCode: () => Promise<void>;
}

export function useShareSheets(options: ShareSheetsOptions): ShareSheets {
  const toast = useToast();

  const postcardOpen = ref(false);

  /** 元信息一行：年份 · 地区 · 首个类型；缺项跳过，不留「· · 」这种空档 */
  const postcardMeta = computed(() => {
    const it = options.item();
    if (!it) return null;
    const parts = [it.year ? String(it.year) : null, it.area || null, it.genres?.[0] || null];
    return parts.filter(Boolean).join(' · ') || null;
  });

  /** 只有一集（电影/正片）不写集号，票根上留空更干净 */
  const postcardEpisodeLabel = computed(() => {
    if (options.episodes().length <= 1) return null;
    const n = options.playingIdentity()?.episodeNumber ?? null;
    return n === null ? null : `第 ${n} 集`;
  });

  const postcardLocalPath = computed(() => {
    const source = options.playback();
    return source?.isLocal && source.localPath ? source.localPath : null;
  });

  const shareCodeOpen = ref(false);
  const shareCodePayload = ref<ShareCodePayload | null>(null);
  const shareCodeText = computed(() =>
    shareCodePayload.value ? buildShareText(shareCodePayload.value) : '',
  );

  function openShareCode(): void {
    const it = options.item();
    if (!it) return;
    shareCodePayload.value = {
      title: it.title,
      year: it.year ?? null,
      // 单集内容（电影/正片）不带集号；多线路长剧才需要定位到集
      episodeNumber:
        options.episodes().length <= 1 ? null : (options.playingIdentity()?.episodeNumber ?? null),
      positionSec: Math.floor(options.player.currentTime || 0),
    };
    options.drawerOpen.value = false;
    shareCodeOpen.value = true;
  }

  async function copyShareCode(): Promise<void> {
    const text = shareCodeText.value;
    shareCodeOpen.value = false;
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      toast.success('观影口令已复制，粘到对方的搜索框即可续上');
    } catch {
      // 剪贴板被系统拒了（无焦点/无权限）：把文本原样摊出来，用户还能手选
      toast.info(text, 8000);
    }
  }

  return {
    postcardOpen,
    postcardMeta,
    postcardEpisodeLabel,
    postcardLocalPath,
    shareCodeOpen,
    shareCodePayload,
    shareCodeText,
    openShareCode,
    copyShareCode,
  };
}
