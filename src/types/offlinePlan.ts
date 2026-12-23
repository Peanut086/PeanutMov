/**
 * F04 智能离线片单的数据契约。
 *
 * 一张片单回答的是「出发前给我装满 N 小时/集数的离线内容」这一件事，它本身不是下载任务：
 * 真正在飞的状态永远只在 `downloads` 表里，片单靠 `batchIds` 反向关联现算（同 HI-02 片单
 * 对条目「不存派生状态」的口径）。所以这里刻意**不存任何播放地址、请求头、线路 id**——
 * 取到的地址几小时后就失效，存下来只会造出一批点不动的死任务，而且违反「播放 URL 不进
 * 备份/日志」这条硬约束。片单落库的只有本机身份（`mediaId` / `episodeIds` / `batchIds`），
 * 因此它也**不进备份白名单**：换机后这些 id 全部指向别的东西，重下一遍比搬过去更正确。
 */
import type { PreflightStorageView } from '@/services/downloadPreflight';
import type { HlsQuality } from './download';

/**
 * 生成方式：
 * - `next-episodes`：从续播点之后接着排，直到满足集数；
 * - `hours`：按累计时长预算收口（「准备 6 小时」）；
 * - `custom`：用户在选集面板里手工圈定，本服务只做体积与未知项核算。
 */
export type OfflinePlanMode = 'next-episodes' | 'hours' | 'custom';

/**
 * `draft` 已生成未入队 → `queued` 已确认入队 → `completed` / `partial` 由关联批次现算回填，
 * `failed` 是一集都没排进去（取址全失败或队列全拒）。
 *
 * 方案里的 `ready` 被砍掉：从「算完」到「用户点了确认」之间没有第三个可感知状态，留一个
 * 没人写入的档位只会让界面多一个分支。
 */
export type OfflinePlanStatus = 'draft' | 'queued' | 'completed' | 'partial' | 'failed';

/** 计划里的单集。只在内存草稿里存在，落库时收敛成 `OfflinePlanRecord.episodeIds` */
export interface OfflinePlanItem {
  episodeId: string;
  episodeNumber: number | null;
  title: string;
  /** 源给的时长；`null` 且 `durationGuessed` 为真时是兜底值，确认页必须标出来 */
  durationSec: number | null;
  durationGuessed: boolean;
  /** `downloadPreflight` 的估算；`null` = 估不出（非 HLS 清单缺时长/码率等） */
  estimatedBytes: number | null;
  /** 预检跑过但没给出体积：单列「未知体积 N 集」，不混进总和不假装知道 */
  bytesUnknown: boolean;
}

/** 未纳入计划的集及原因（取址失败、格式不支持），确认页如实列出而不是静默少几集 */
export interface OfflinePlanMiss {
  episodeId: string;
  episodeNumber: number | null;
  message: string;
}

/** 生成结果（内存态，含未落库的核算明细）。确认入队后只保留 `OfflinePlanRecord` */
export interface OfflinePlanDraft {
  id: string;
  mediaId: string;
  sourceId: string;
  workKey: string;
  title: string;
  mode: OfflinePlanMode;
  targetHours: number | null;
  requestedCount: number | null;
  quality: HlsQuality;
  /** 用户给的体积上限；超预算即停止加集，`null` = 不设上限 */
  maxBytes: number | null;
  items: OfflinePlanItem[];
  misses: OfflinePlanMiss[];
  /** 已选集的时长合计（含兜底估算的那几集） */
  totalDurationSec: number;
  /** 已估出的体积合计；一条都没估出来时为 `null`（不是 0，0 会被读成「不占空间」） */
  estimatedBytes: number | null;
  unknownBytesCount: number;
  guessedDurationCount: number;
  storage: PreflightStorageView | null;
  /** 仅 Wi-Fi 下载已开启且当前是蜂窝：只提示，不阻断（沿用预检口径） */
  wifiOnlyBlocked: boolean;
  /** 因队列剩余容量不足而被截断的集数（>0 时确认页要说明「还能排 N 集」） */
  truncatedByQueue: number;
  elapsedMs: number;
}

/** `offlinePlans` 表的行（DB v21） */
export interface OfflinePlanRecord {
  id: string;
  workKey: string;
  mediaId: string;
  sourceId: string;
  title: string;
  mode: OfflinePlanMode;
  targetHours: number | null;
  requestedCount: number | null;
  quality: HlsQuality;
  maxBytes: number | null;
  episodeIds: string[];
  estimatedBytes: number | null;
  unknownBytesCount: number;
  /** 关联的下载批次；下载进度一律从这里反查 `downloads`，片单不存第二份真相 */
  batchIds: string[];
  status: OfflinePlanStatus;
  /** 上一次入队的结论性原因（已抹去地址，只留成因） */
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

/** 确认入队的结果摘要（给界面回执，不是一条新数据域） */
export interface OfflinePlanConfirmResult {
  planId: string;
  batchId: string | null;
  created: number;
  skipped: number;
  rejected: number;
  /** 结构化拒绝原因（队列已满等），界面原样列出 */
  rejectedMessage: string | null;
  status: OfflinePlanStatus;
}
