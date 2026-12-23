/**
 * F10 版本侦探的画像与评分类型（2026-12-22）
 *
 * 这一层回答的不是「哪条线路最好」，而是「同一集的这几个版本，凭什么选这个」——所以每个读数
 * 都必须带**证据强度**：`measured` = 本机真读到过（文件 stat、下载产物复检、线路探活），
 * `inferred` = 只从文件名 / 源声明的档位里认出来的，`missing` = 这一项压根没探到。
 * 界面按这三档分别出角标，不许把「1080P」这个字符串和一次真实读头混成同一句话。
 *
 * 全部类型都是扁平、可 `JSON.stringify` 的结构：整份报告会进 KV 缓存
 * （`KV_KEY_VERSION_DETECTIVE`，不入备份白名单）。因此这里**刻意没有**任何地址型字段——
 * 播放 URL、`Episode.rawUrl`、`SubtitleTrack.url`、headers、cookie、绝对路径都不在本层，
 * 清洗口径见 `versionDetectiveService.scrubText`。
 */
import type { MediaFormat, PlaybackCapabilityAssessment } from './media';

/** 一条读数的证据强度。`missing` 与「读出来是 0」必须分开，否则界面会把没探到念成不合格 */
export type DetectiveEvidenceTier = 'measured' | 'inferred' | 'missing';

/** 被比较的版本来自哪一类载体：本机片库文件 / 本机下载产物 / 在线源候选 */
export type DetectiveVersionKind = 'library' | 'download' | 'online';

/** 本文件的完整程度。`unverified` = 没有指纹基线，不等于「坏了」 */
export type DetectiveIntegrity = 'intact' | 'unverified' | 'suspect' | 'missing' | 'permission_required';

/**
 * 抽帧结论。`skipped` = 这一条压根没时长或不在应用私有目录里（原生抽帧只认成品文件路径）；
 * `unavailable` = 这台设备没有 MediaTool 能力（Web / 旧 APK），不是失败。
 */
export type DetectiveFilmVerdict = 'pass' | 'fail' | 'pending' | 'skipped' | 'unavailable';

/** 界面上一行「读数 | 值 | 强度」，卡片直接铺这张表，不再自己拼句子 */
export interface DetectiveFact {
  key: string;
  value: string;
  tier: DetectiveEvidenceTier;
}

export interface DetectiveAudioProfile {
  /** 音轨条数：本机没有离线轨道探针，只有下载复检产物给得出（P2-2+），其余为 null */
  count: number | null;
  /** 已知的音轨语言；不知道就是空数组，界面念「要播起来才知道」 */
  languages: string[];
  tier: DetectiveEvidenceTier;
}

/** 同目录侧车字幕（片库文件独有的一档：语言未知，但确实带得进去） */
export interface DetectivePlayTarget {
  /** 片库文件的本机 id（播放器 `?file=`）；非片库档为 null */
  fileId: string | null;
  /** 分集 id（播放器 `params.episodeId`）：下载任务当初解析到的那条，或在线那条 */
  episodeId: string | null;
  /** 线路 id（播放器 `?lineId=`）：下载任务解析到的线路 / 在线候选自身 */
  lineId: string | null;
}

/** 一个版本的完整画像。字段全部可空，空 = 没探到，由 `tier` 与 `facts` 说明为什么空 */
export interface DetectiveVersionProfile {
  /** `library:<fileId>` / `download:<taskId>` / `online:<sourceId>|<sourceItemId>|<lineName>` */
  versionId: string;
  kind: DetectiveVersionKind;
  /** 文件名 / 任务标题 / 「源名 · 线路名」 */
  label: string;
  /** 这一条从哪来：目录根名 / 「已下载」/ 源名 */
  origin: string;
  /** 是否用户上次手动选过（`localVersionPreference` 命中） */
  preferred: boolean;
  /**
   * 起播导航要用的本机身份。这些是 id 不是地址——比较结果里没有播放 URL、没有 headers，
   * 用户点「播这个版本」时界面只能把身份交回既有的播放入口，由那条链自己去解析地址。
   */
  play: DetectivePlayTarget;

  /** 能不能播 */
  availability: 'available' | 'missing' | 'permission_required' | 'unknown';
  capability: PlaybackCapabilityAssessment | null;
  healthStatus: 'ok' | 'fail' | 'unknown';
  failCount: number;
  successCount: number;
  /** 失败占比 0~1；样本 <2 次为 null——0/0 念成「零失败」是假清白 */
  recentFailRate: number | null;
  latencyMs: number | null;
  /** 源质量档位（`HealthTier` 字面量），本机版本为 null */
  sourceTier: string | null;
  /** F05 源体检结论（只读缓存，不触发探测） */
  preflightVerdict: string | null;

  /** 画质画像 */
  resolution: string | null;
  /** 实测高度（下载变体里有），有它才算 measured 档 */
  measuredHeight: number | null;
  codec: string | null;
  hdr: boolean | null;
  format: MediaFormat | null;
  /** 源/文件名里声明的档位原文，如「蓝光」「HD2」 */
  qualityLabel: string | null;
  durationSec: number | null;
  sizeBytes: number | null;
  /** 只在体积与时长都有实测时才估算，且强度记 `inferred` */
  bitrateMbps: number | null;
  audio: DetectiveAudioProfile;
  /** 字幕候选：侧车 / 随片字幕轨 / 源内轨，只留语言标签 */
  subtitleLangs: string[];
  /** 同目录侧车字幕（片库文件独有的一档：语言未知，但确实带得进去） */
  sidecarSubtitle: boolean;

  /** 完整性与抽帧 */
  integrity: DetectiveIntegrity;
  hashTier: 'none' | 'sample' | 'full' | null;
  revision: number | null;
  film: DetectiveFilmVerdict;

  /** 判「这一条能不能进比较」的依据本身要能读出来 */
  facts: DetectiveFact[];
  /** 整条画像的综合强度：任一关键项实测即 measured */
  evidence: DetectiveEvidenceTier;
  /** 界面直接念的一句话结论，URL 已抹 */
  headline: string;
}

export type DetectiveScoreKey = 'playability' | 'quality' | 'integrity' | 'subtitle' | 'source_health';

export interface DetectiveScoreDimension {
  key: DetectiveScoreKey;
  label: string;
  /** 满分（40/25/15/10/10），界面上写成「21 / 25」 */
  weight: number;
  points: number;
  /** 这一维的给分依据，必须是人话且不含地址 */
  reason: string;
  tier: DetectiveEvidenceTier;
}

export interface DetectiveScore {
  total: number;
  dimensions: DetectiveScoreDimension[];
}

export interface DetectiveRow {
  profile: DetectiveVersionProfile;
  score: DetectiveScore;
}

/** 一份可缓存的比较结果 */
export interface DetectiveReport {
  /** 缓存主键：`<作品标识>#<集标识>` */
  entryKey: string;
  /** 回读时要重算判据戳，所以目标身份本身必须留在缓存里 */
  workId: string | null;
  mediaId: string | null;
  episodeKey: string | null;
  episodeNumber: number | null;
  title: string;
  episodeLabel: string;
  rows: DetectiveRow[];
  /** 推荐项的 `versionId`；没有可比候选时 null */
  best: string | null;
  /** 判据戳：文件 revision / 源健康读数 / 用户设置任一变化即失效 */
  stamp: string;
  probedAt: number;
  /** 本次是直接回读缓存，还是真重新采集了一遍 */
  fromCache: boolean;
  hasLibrary: boolean;
  hasDownload: boolean;
  hasOnline: boolean;
  /** 在线候选本轮没聚合出来、沿用了上一份缓存结论 */
  onlineFallback: boolean;
  /** 界面上方常驻的免责与降级说明（无本地文件、能力缺席、样本不足都写在这里） */
  disclosures: string[];
}
