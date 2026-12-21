import type { Timestamp } from './primitives';
import type { LiveCatchupSettings } from './liveEpg';

/* ---------- 直播（CHG-13） ---------- */
export type LiveListFormat = 'm3u' | 'txt' | 'auto';

/** 直播播放列表记录（频道本身不落库：直播源更新频繁，按需拉取解析） */
export interface LiveRecord {
  id: string;
  name: string;
  /** 播放列表地址（m3u / txt / 单频道 m3u8） */
  url: string;
  format: LiveListFormat;
  /** 最近一次成功拉取的频道数；从未成功为 null */
  channelCount: number | null;
  subscriptionId: string | null;
  /** EXT-06/FR-68：回看配置（纯可选，老记录缺省视为不支持回看） */
  catchup?: LiveCatchupSettings;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/** 频道分组（解析层聚合结果，不落库） */
export interface LiveGroup {
  name: string;
  channels: Array<{ name: string; url: string; logo: string | null }>;
}
