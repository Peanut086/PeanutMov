import type { Timestamp } from './primitives';
import type { ErrorCode } from './error';

/** EPG 节目条目定义在 `epgService`（既有契约）；此处仅做类型引用（type-only，无运行时循环依赖） */
import type { EpgProgramme } from '@/services/epgService';

/* =========================================================
 * EXT-06（2026-11-06）：IPTV/EPG 增强（FR-66 ~ FR-71）
 * 全部为追加类型，既有数据类型不改字段语义。
 * =======================================================*/

/* ---------- FR-66/FR-67：EPG 多源 ---------- */
export type EpgProtocol = 'auto' | 'diyp' | 'xmltv';

/**
 * 匹配模式：`auto` = L1(tvg-id) → L2(tvg-name) → L3(归一化名称) 依次尝试；
 * 其余取值只跑指定级别（四级确定性匹配，不做模糊匹配，见 Q-16）。
 */
export type EpgMatchMode = 'auto' | 'channel-name' | 'xmltv-id';

export interface EpgSource {
  id: string;
  name: string;
  endpoint: string;
  protocol: EpgProtocol;
  matchMode: EpgMatchMode;
  /** 合并优先级：1..N 唯一，数值小者优先 */
  priority: number;
  enabled: boolean;
  /** 内置默认源不可删除（EPG_DEFAULT_ENDPOINT） */
  builtin: boolean;
  lastProbeAt: Timestamp | null;
  lastError: string | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface EpgSourceInput {
  name: string;
  endpoint: string;
  protocol?: EpgProtocol;
  matchMode?: EpgMatchMode;
  sampleChannel?: { name: string; tvgId?: string | null };
}

/** 频道侧引用（由 LiveChannel + liveExtras 合成，不落库） */
export interface EpgChannelRef {
  name: string;
  tvgId: string | null;
  tvgName: string | null;
  url?: string;
}

/** 命中级别：1 = tvg-id，2 = tvg-name，3 = 归一化名称 */
export type EpgMatchLevel = 1 | 2 | 3;

export interface ChannelEpgResult {
  channel: { name: string; tvgId: string | null; tvgName: string | null };
  channelKey: string;
  /** yyyy-MM-dd（设备本地时区） */
  date: string;
  programmes: EpgProgramme[];
  matchedSource: { id: string; name: string; matchLevel: EpgMatchLevel } | null;
  /** 源不可达时返回过期缓存 */
  stale: boolean;
  errors: Array<{ sourceId: string; code: ErrorCode; message: string }>;
}

/** AppSettings.epg：EPG 源上限（缺省取 constants 的 EPG_SOURCE_MAX / EPG_SOURCE_ENABLED_MAX） */
export interface EpgSourceLimits {
  maxSources: number;
  maxEnabled: number;
}

/* ---------- FR-69/FR-70：频道分组与排序 ---------- */
export interface ChannelGroupDef {
  id: string;
  name: string;
  order: number;
  createdAt: Timestamp;
}

export interface ChannelPrefs {
  /** keyPath = 直播源 id（作用域隔离：不同直播源的分组互不影响） */
  liveSourceId: string;
  groups: ChannelGroupDef[];
  /** channelKey → groupId（一频道最多一组） */
  assignments: Record<string, string>;
  /** scopeKey('all' | 'g:<id>' | 's:<源分组名>') → channelKey[] */
  orders: Record<string, string[]>;
  updatedAt: Timestamp;
}

/* ---------- FR-68：回看 ---------- */
export interface LiveCatchupSettings {
  enabled: boolean;
  /** 模板，占位符白名单见 shared/catchupTemplate.ts */
  template: string;
  /** 回看天数 1..CATCHUP_MAX_DAYS */
  days: number;
}

export type CatchupProbeState = 'unknown' | 'available' | 'auth_required' | 'not_found' | 'unreachable';

export interface CatchupCapability {
  key: string;
  state: CatchupProbeState;
  checkedAt: Timestamp | null;
  days: number;
  status: number | null;
  reason: string | null;
}

/** m3u 旁路属性（不写入 LiveChannel，避免破坏既有解析契约） */
export interface LiveChannelExtras {
  tvgId: string | null;
  tvgName: string | null;
  /** m3u `catchup-source` */
  catchupTemplate: string | null;
  /** m3u `catchup-days` */
  catchupDays: number | null;
  /** m3u `catchup-correction` */
  catchupCorrectionSec: number | null;
}

export type LiveChannelExtrasMap = Record<string /* channel url */, LiveChannelExtras>;

/* ---------- FR-71：节目提醒 ---------- */
export type ReminderState = 'scheduled' | 'firing' | 'fired' | 'missed' | 'cancelled';

/**
 * 提醒投递档位（P2-2 / AC-169）：排期时按当时的系统状态判定并随记录持久化。
 *
 * - `exact`：系统通知会按时弹出；
 * - `delayed`：通知能出但可能被 Doze / 省电策略推迟，或渠道已被降级（不再横幅）；
 * - `in-app`：只剩 App 内页内提示（通知权限被拒、渠道不可用、Web 环境）。
 */
export type ReminderDeliveryTier = 'exact' | 'delayed' | 'in-app';

/** 提醒提前量（分钟）；0 = 节目开播时刻提醒（REV-20） */
export type ReminderLead = 0 | 5 | 10 | 15 | 30;

export interface Reminder {
  id: string;
  liveSourceId: string;
  epgSourceId: string | null;
  channelKey: string;
  channelName: string;
  programmeKey: string;
  programmeTitle: string;
  startAt: Timestamp;
  endAt: Timestamp;
  leadMinutes: 0 | 5 | 10 | 15 | 30;
  notifyAt: Timestamp;
  state: ReminderState;
  /** 原生通知 id（32 位正整数，稳定哈希） */
  nativeId: number;
  lastError: string | null;
  /**
   * P2-2：排期当时的投递档位（`exact` / `delayed` / `in-app`）。
   * 可选——本字段上线前的历史记录没有它，界面显示「投递状态未记录」，不猜成能准时。
   */
  delivery?: ReminderDeliveryTier;
  /** 档位对应的一句话原因（为什么可能延迟 / 为什么只剩 App 内），随档位一起持久化 */
  deliveryNote?: string | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}
