/**
 * 用户自定义元数据（B9②）：片名 / 海报 / 分集名的条目级覆盖
 *
 * 存在 kv `media.overlay.<mediaId>`，**不落 `media` 行**——虽然类型上 `MediaItem.overlay`
 * 就在行模型里。原因是实测的写入通路：搜索缓存与订阅刷新都走 `mediaRepo` 的整行 `put`
 * （`putChunk` 没有任何读-改-写），落在行里就要给每一次缓存加一次回读才不会被冲掉；
 * 而计划的判据恰恰是「刷新订阅后 overlay 仍生效」，把它放在源侧写不到的地方，这条判据
 * 就是构造保证，而不是依赖某次改法记得合并字段。读取时由本服务投影回条目对象。
 *
 * 投影位置只有三处（刻意不做全局 getter，避免每处渲染各改一遍）：
 * - 搜索组卡：`libraryStore.searchGroups` 归组之后（**归组之后**是关键——覆盖过的片名
 *   不该改动 `rootTitleOf` 的字面口径，否则改个名字会把同一作品又拆成两组）；
 * - 详情页 hero：`item` 计算属性；
 * - 详情页分集名：`episodes` 计算属性（播放页在并行会话手里，本批不覆盖，见计划实况）。
 */
import { shallowRef } from 'vue';

import { kvRepo } from '@/db/repositories/kvRepo';
import { KV_PREFIX_MEDIA_OVERLAY, mediaOverlayKeyOf } from '@/db/kvKeys';
import { AppError } from '@/shared/errors';
import { logger } from '@/shared/logger';
import type { Episode, MediaItem, MediaOverlay } from '@/types';

/** 收录上限：这是手输的展示字段，收口是为了不让一次误粘贴把 kv 撑成兆级 */
const TITLE_MAX_CHARS = 120;
const POSTER_MAX_CHARS = 4_096;
const EPISODE_NAME_MAX_CHARS = 120;
const EPISODE_NAME_MAX_ENTRIES = 500;

const overlays = shallowRef<Map<string, MediaOverlay>>(new Map());
let loaded = false;
let loading: Promise<void> | null = null;

function cleanText(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text) return undefined;
  return text.length > maxChars ? text.slice(0, maxChars) : text;
}

/** 落库前归一：空串/空白一律视作「没这一项」，全空则整条记录删除 */
function normalizeOverlay(input: MediaOverlay): MediaOverlay {
  const out: MediaOverlay = {};
  const title = cleanText(input.title, TITLE_MAX_CHARS);
  const poster = cleanText(input.poster, POSTER_MAX_CHARS);
  if (title) out.title = title;
  if (poster) out.poster = poster;
  const names: Record<string, string> = {};
  let count = 0;
  for (const [number, raw] of Object.entries(input.episodeNames ?? {})) {
    const name = cleanText(raw, EPISODE_NAME_MAX_CHARS);
    if (!name || count >= EPISODE_NAME_MAX_ENTRIES) continue;
    names[number] = name;
    count += 1;
  }
  if (count > 0) out.episodeNames = names;
  return out;
}

function isEmpty(overlay: MediaOverlay): boolean {
  return overlay.title === undefined && overlay.poster === undefined && overlay.episodeNames === undefined;
}

async function readAll(): Promise<Map<string, MediaOverlay>> {
  const keys = (await kvRepo.keys()).filter((key) => key.startsWith(KV_PREFIX_MEDIA_OVERLAY));
  const out = new Map<string, MediaOverlay>();
  for (const key of keys) {
    const value = await kvRepo.get<unknown>(key);
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const overlay = normalizeOverlay(value as MediaOverlay);
    if (!isEmpty(overlay)) out.set(key.slice(KV_PREFIX_MEDIA_OVERLAY.length), overlay);
  }
  return out;
}

async function refresh(): Promise<void> {
  overlays.value = await readAll();
  loaded = true;
}

async function ensureLoaded(): Promise<void> {
  if (loaded) return;
  loading ??= refresh().finally(() => {
    loading = null;
  });
  await loading;
}

/** 集号 → overlay 里的键；与 `danmakuLikeKeyOf` 同一口径（数字与字符串都落到同一个键） */
function episodeKey(number: number | string): string {
  return String(number);
}

export const mediaOverlayService = {
  /** mediaId → 覆盖内容（响应式：三处投影的计算属性都依赖它） */
  overlays,

  overlayOf(mediaId: string): MediaOverlay | undefined {
    return overlays.value.get(mediaId);
  },

  async ensureLoaded(): Promise<void> {
    await ensureLoaded();
  },

  refresh,

  /** 单条目投影：没有覆盖时**原样返回同一引用**，避免每次重算都造新对象触发整列重渲染 */
  withOverlay(item: MediaItem): MediaItem {
    const overlay = mediaOverlayService.overlayOf(item.id);
    if (!overlay) return item;
    const title = overlay.title ?? item.title;
    return {
      ...item,
      title,
      titleLower: title.toLowerCase(),
      posterUrl: overlay.poster ?? item.posterUrl,
      overlay,
    };
  },

  withOverlayAll(items: MediaItem[]): MediaItem[] {
    return items.map((item) => mediaOverlayService.withOverlay(item));
  },

  /** 分集名投影：按集号匹配（同一 mediaId 下跨线路共用） */
  withEpisodeOverlay(episodes: Episode[], mediaId: string): Episode[] {
    const names = mediaOverlayService.overlayOf(mediaId)?.episodeNames;
    if (!names) return episodes;
    return episodes.map((ep) => {
      const name = names[episodeKey(ep.number)];
      return name ? { ...ep, title: name } : ep;
    });
  },

  episodeNameOf(mediaId: string, number: number | string): string | undefined {
    return mediaOverlayService.overlayOf(mediaId)?.episodeNames?.[episodeKey(number)];
  },

  /**
   * 合并式写入：只覆盖传进来的项，没传的保持原样。
   * 传空串表示「清除该项」（不是「忽略」），所以面板回填后原样保存不会丢数据。
   */
  async save(mediaId: string, patch: MediaOverlay): Promise<MediaOverlay> {
    if (!mediaId.trim()) throw new AppError('E_INVALID_INPUT', '缺少条目 ID，无法保存自定义信息');
    await ensureLoaded();
    const current = overlays.value.get(mediaId) ?? {};
    const merged: MediaOverlay = {
      title: patch.title !== undefined ? patch.title : current.title,
      poster: patch.poster !== undefined ? patch.poster : current.poster,
      episodeNames: { ...(current.episodeNames ?? {}), ...(patch.episodeNames ?? {}) },
    };
    // 「空串 = 删除该项」不在这里做：normalizeOverlay 里的 cleanText 已经把手输空白洗成「没这一项」，
    // 这里再删一遍只是给同一条规则留第二个出处。
    const next = normalizeOverlay(merged);
    if (isEmpty(next)) {
      await kvRepo.delete(mediaOverlayKeyOf(mediaId));
    } else {
      await kvRepo.set(mediaOverlayKeyOf(mediaId), next);
    }
    await refresh();
    logger.scope('mediaOverlay').info('自定义元数据写入', {
      mediaId,
      fields: Object.keys(next).join(',') || '（已清空）',
    });
    return next;
  },

  async clear(mediaId: string): Promise<void> {
    await ensureLoaded();
    if (overlays.value.has(mediaId)) {
      await kvRepo.delete(mediaOverlayKeyOf(mediaId));
      await refresh();
    }
  },
};

export { episodeKey as overlayEpisodeKey };
