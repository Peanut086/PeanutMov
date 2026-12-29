/**
 * B1 第六批：两张「把这一次观看讲给别人听」的弹层（G-C04 明信片 / G-C10 观影口令）。
 *
 * 从 `PlayerView.vue` 搬出来的动机：两者共用同一份坐标读数（片名元信息、集号、播放头），
 * 一个印成图、一个印成文本，放在一起才看得出「同源于同一份 payload」这件事；拆在视图
 * 两头时，改一处文案很容易忘了另一处。
 *
 * 原样保留的三条口径：
 * - 口令默认是纯元数据（片名/年份/集号/时间点），不含任何播放地址与源 id——分享的是「坐标」，
 *   不是「资源」；复制与卡上印的那串文本同源于 `buildShareText`。
 * - 唯一能让对方补上订阅的一格是「订阅地址」，由弹层里的开关显式打开，**默认关**，
 *   每次重开都回到关（它是凭据外泄面，不该是个会记住的偏好）。
 * - 抽帧只认本机成品文件，与 A-03 进度条胶片同一判断（blob sink 没有可随机读的容器）。
 * - 打开弹层那一刻拍下坐标：播放还在走，口令不该跟着漂。
 */
import { computed, ref, type ComputedRef, type Ref } from 'vue';

import type { Episode, MediaItem, PlaybackSource } from '@/types';
import { useToast } from '@/composables/useToast';
import { isValidHttpUrl } from '@/shared/url';
import { useSourceStore } from '@/stores/sourceStore';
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
  /** 交给面板与剪贴板的那一份载荷：坐标快照 + 按开关附带的订阅地址 */
  shareCodePayload: ComputedRef<ShareCodePayload | null>;
  /** 这一刻可分享的订阅地址（null = 这部片没有可附带的订阅，开关不给开） */
  shareCodeSourceUrl: Ref<string | null>;
  /** 是否附带订阅地址：默认关，面板 v-model 在它上面 */
  shareCodeIncludeSource: Ref<boolean>;
  shareCodeText: ComputedRef<string>;
  openShareCode: () => void;
  copyShareCode: () => Promise<void>;
}

export function useShareSheets(options: ShareSheetsOptions): ShareSheets {
  const toast = useToast();
  const sources = useSourceStore();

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
  /** 打开那一刻拍下的坐标；订阅地址那一格不进快照，它由开关现推 */
  const shareCodeCoords = ref<ShareCodePayload | null>(null);
  const shareCodeSourceUrl = ref<string | null>(null);
  const shareCodeIncludeSource = ref(false);

  /** 口令可附带的那份订阅地址：只有从订阅链接导入的源有（本地播放、手工新增源没有） */
  function resolveSubscriptionUrl(it: MediaItem | null): string | null {
    const sid = it?.sourceId;
    const sub = sid ? sources.sources.find((s) => s.id === sid)?.subscriptionId : null;
    return typeof sub === 'string' && isValidHttpUrl(sub) ? sub : null;
  }

  const shareCodePayload = computed<ShareCodePayload | null>(() => {
    const shot = shareCodeCoords.value;
    if (shot === null) return null;
    const url = shareCodeIncludeSource.value ? shareCodeSourceUrl.value : null;
    return url === null ? shot : { ...shot, sourceUrl: url };
  });
  const shareCodeText = computed(() =>
    shareCodePayload.value ? buildShareText(shareCodePayload.value) : '',
  );

  function openShareCode(): void {
    const it = options.item();
    if (!it) return;
    shareCodeCoords.value = {
      title: it.title,
      year: it.year ?? null,
      // 单集内容（电影/正片）不带集号；多线路长剧才需要定位到集
      episodeNumber:
        options.episodes().length <= 1 ? null : (options.playingIdentity()?.episodeNumber ?? null),
      positionSec: Math.floor(options.player.currentTime || 0),
    };
    shareCodeSourceUrl.value = resolveSubscriptionUrl(it);
    // 每次重开都从「不附带」起步：记住上次的勾选等于替用户又分享一次凭据
    shareCodeIncludeSource.value = false;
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
    shareCodeSourceUrl,
    shareCodeIncludeSource,
    shareCodeText,
    openShareCode,
    copyShareCode,
  };
}
