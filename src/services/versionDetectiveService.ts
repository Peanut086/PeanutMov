/**
 * F10 版本侦探（2026-12-22）
 *
 * 回答的是「同一集的这几个版本，为什么选这个」：把本机片库文件、本机下载产物、在线源候选
 * 三类载体摆到一张表上，按**可播放性 40 / 画质 25 / 完整性 15 / 字幕 10 / 源健康 10** 打分，
 * 每一维都带一句依据。分数不是给用户看的黑箱——卡片把五个维度逐条摊开，`best` 只是排序结果，
 * 本服务**不删、不覆盖、不改写任何版本**（推荐 ≠ 处置）。
 *
 * 三条硬口径：
 * 1. **零主动外发**：默认只读本机已有的落库事实（详情缓存的线路与分集、下载任务、线路健康记忆、
 *    F05 体检缓存），一个探测请求都不发。「把所有源都摆出来」是用户点出来的，走
 *    `UnifiedEpisodeService` 自己的 5 分钟聚合缓存，且限到 `DETECTIVE_MAX_SOURCES` 个源——
 *    与 P0-1 同一教训：探测与点播抢的是同一个爬虫串行闸门，不该在页面打开时就把它占满。
 * 2. **地址与凭据绝不出画像**：`Episode.rawUrl`、`PlaybackSource.url`、`SubtitleTrack.url`、
 *    headers、cookie、绝对路径都不进类型，也在唯一落笔处 `scrubText` 抹一遍——这份报告要整表
 *    落 KV、要渲染到界面，日志里也只会念 `versionId` 与成因。
 * 3. **没探到 ≠ 零分**：每个读数带 `measured` / `inferred` / `missing`，缺失项给中性分并如实
 *    写进 `disclosures`。样本不足时 `recentFailRate` 是 null，不拿 0/0 装成「零失败」。
 *
 * 缓存：`KV_KEY_VERSION_DETECTIVE` 单键存整表（口径同 F05 体检），TTL 24 小时，写入串行。
 * 失效不等 TTL——判据戳由「本机文件身份 + 线路健康读数 + 下载任务状态 + 用户设置签名」拼成，
 * 回读时先只查这几样廉价的本地事实重算一遍，不一致就重建，一致才把旧结论递出去。
 */
import { KV_KEY_VERSION_DETECTIVE } from '@/db/kvKeys';
import { kvRepo } from '@/db/repositories/kvRepo';
import { downloadRepo } from '@/db/repositories/downloadRepo';
import { episodeRepo } from '@/db/repositories/episodeRepo';
import { lineRepo } from '@/db/repositories/lineRepo';
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { mediaRepo } from '@/db/repositories/mediaRepo';
import { sourceRepo } from '@/db/repositories/sourceRepo';
import { episodeFilmOf, episodeFilmSupported, episodeFilmWaiting, requestEpisodeFilms } from '@/services/episodeFilmService';
import { availabilityOf, hashTierOf, revisionOf } from '@/services/localFingerprint';
import { lineHealthService, lineKey, type LineHealthEntry } from '@/services/lineHealthService';
import { playbackLocatorService, RESOLUTION_RANK } from '@/services/playbackLocatorService';
import { settingsService } from '@/services/settingsService';
import { sourcePreflightService } from '@/services/sourcePreflightService';
import { codecHintsFromMarks } from '@/player/playbackCapability';
import { readReleaseMarks } from '@/sources/mapping/localFileNameParser';
import {
  DETECTIVE_FILM_MAX_TICKS,
  DETECTIVE_FILM_WAIT_MS,
  DETECTIVE_MAX_ENTRIES,
  DETECTIVE_MAX_SOURCES,
  DETECTIVE_MAX_VERSIONS,
  DETECTIVE_SCORE_WEIGHTS,
  DETECTIVE_TTL_MS,
} from '@/shared/constants';
import { logger } from '@/shared/logger';
import type { LocalFileEntry } from '@/types/localScan';
import type { DownloadTask } from '@/types/download';
import type { PlaybackVersion } from '@/types/playbackLocator';
import type {
  AppSettings,
  DetectiveEvidenceTier,
  DetectiveFact,
  DetectiveReport,
  DetectiveRow,
  DetectiveScore,
  DetectiveScoreKey,
  DetectiveVersionProfile,
  Episode,
  LocalWorkRecord,
  MediaItem,
  PlayLine,
} from '@/types';

/** 比较目标。`workId` 与 `mediaId` 至少给一个；都给就三类载体一起摆 */
export interface DetectiveTarget {
  workId?: string | null;
  mediaId?: string | null;
  title?: string | null;
  year?: number | null;
  /** 集号（1 起）；电影传 1 */
  episodeNumber?: number | null;
  /** 本地集键（`<季>|<集>` 或 `movie`），从版本面板进来时直接给 */
  episodeKey?: string | null;
}

export interface DetectiveCallOptions {
  /** 忽略缓存重新采集 */
  force?: boolean;
  /** 用户点了「把所有源都摆出来」：并入跨源聚合候选（会走聚合自己的网络路径，限源数） */
  expand?: boolean;
  signal?: AbortSignal;
}

/** 可替身的数据来源面。单测只替身这一层，评分与失效逻辑全走真码 */
export interface VersionDetectiveDeps {
  getWork(workId: string): Promise<LocalWorkRecord | null>;
  getRootName(rootId: string): Promise<string | null>;
  listDirEntries(rootId: string, dirPath: string): Promise<{ entries: LocalFileEntry[]; truncated: boolean }>;
  listWorkVersions(workId: string): Promise<Awaited<ReturnType<typeof playbackLocatorService.listWorkVersions>>>;
  getMedia(mediaId: string): Promise<MediaItem | null>;
  listLines(mediaId: string): Promise<PlayLine[]>;
  listEpisodes(mediaId: string): Promise<Episode[]>;
  listDownloads(mediaId: string): Promise<DownloadTask[]>;
  getSettings(): Promise<AppSettings>;
  healthOf(key: string): LineHealthEntry | undefined;
  /** 健康档位要走 TTL（`statusOf` 的口径），所以单独注入而不是从 `healthOf` 反推 */
  healthStatus(key: string): 'ok' | 'fail' | 'unknown';
  preflightVerdicts(): Promise<Record<string, string>>;
  /** 在线候选要念「哪个源」而不是聚合条目名——`MediaItem` 上没有源名，只能从源表取一次 */
  sourceNames(): Promise<Record<string, string>>;
  /** 跨源展开（默认实现延迟装配，页面不点就不加载这条链） */
  aggregateSources(input: {
    mediaId: string;
    title: string;
    year: number | null;
  }): Promise<{ line: PlayLine; episode: Episode; item: MediaItem; sourceTier: string; latencyMs: number | null }[]>;
  film: {
    supported(): boolean;
    request(targets: { episodeId: string; path: string; durationSec: number }[]): void;
    framesOf(path: string): string[];
    waitingOn(path: string): boolean;
  };
  now(): number;
  sleep(ms: number): Promise<void>;
}

type ProfileBag = { profiles: DetectiveVersionProfile[]; disclosures: string[] };

/* ---------- 文本与身份 ---------- */

/**
 * 上游报错与线路名都可能整段带地址（爬虫的 `message` 里塞 jar 地址、签名串是常态），
 * 而这份画像要落 KV、要上界面——按「不写地址」的口径，落笔前统一抹掉（同 F05 体检）。
 */
function scrubText(text: string): string {
  return text
    .replace(/\b(?:https?|ftp|ws|wss|file):\/\/\S+/gi, '（地址已隐去）')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

function numOr(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function episodeNumberOf(target: DetectiveTarget): number {
  const key = (target.episodeKey ?? '').trim();
  if (key === 'movie') return 1;
  if (key.includes('|')) {
    const fromKey = Number.parseInt(key.split('|')[1] ?? '', 10);
    if (Number.isFinite(fromKey)) return Math.max(1, fromKey);
  }
  const raw = Math.trunc(numOr(target.episodeNumber) ?? 1);
  return raw > 0 ? raw : 1;
}

/** 本地集键 → 是否这一集（`movie` 只在找第 1 集时算命中，电影目录不分集） */
function matchesEpisode(episodeKey: string, number: number): boolean {
  if (episodeKey === 'movie') return number <= 1;
  const parsed = Number.parseInt(episodeKey.split('|')[1] ?? '', 10);
  return Number.isFinite(parsed) ? parsed === number : false;
}

export function entryKeyOf(target: DetectiveTarget): string {
  const owner = (target.workId ?? '').trim() || (target.mediaId ?? '').trim() || 'unknown';
  const ep = (target.episodeKey ?? '').trim() || `ep${episodeNumberOf(target)}`;
  return `${owner}#${ep}`;
}

function dedupe(values: string[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    const clean = scrubText(value);
    if (clean && !out.includes(clean)) out.push(clean);
  }
  return out;
}

/* ---------- 画像的三个来源 ---------- */

function markProfile(codecMark: string | null, fileName: string): { hdr: boolean | null } {
  const hints = codecHintsFromMarks(codecMark, fileName);
  return { hdr: hints.hdr ?? null };
}

function estimatedBitrate(sizeBytes: number | null, durationSec: number | null): number | null {
  if (sizeBytes === null || durationSec === null || sizeBytes <= 0 || durationSec <= 0) return null;
  const mbps = (sizeBytes * 8) / 1_000_000 / durationSec;
  return mbps > 0 && Number.isFinite(mbps) ? Math.round(mbps * 100) / 100 : null;
}

function baseProfile(part: Partial<DetectiveVersionProfile> & Pick<DetectiveVersionProfile, 'versionId' | 'kind' | 'label' | 'origin'>): DetectiveVersionProfile {
  return {
    preferred: false,
    play: { fileId: null, episodeId: null, lineId: null },
    availability: 'unknown',
    capability: null,
    healthStatus: 'unknown',
    failCount: 0,
    successCount: 0,
    recentFailRate: null,
    latencyMs: null,
    sourceTier: null,
    preflightVerdict: null,
    resolution: null,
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
    headline: '',
    ...part,
  };
}

/** 片库文件：分辨率/编码只认文件名里明写的标记，完整性认 `localFiles` 那三格 */
function libraryProfile(input: {
  version: PlaybackVersion;
  entry: LocalFileEntry | null;
  origin: string;
  preferredLang: string | null;
}): DetectiveVersionProfile {
  const { version, entry, origin, preferredLang } = input;
  const marks = readReleaseMarks(version.label);
  const sidecar = version.hasSidecar;
  const langs = sidecar ? (preferredLang ? [preferredLang] : []) : [];
  const availability = version.availability === 'available' ? (entry ? availabilityOf(entry) : 'available') : (entry ? availabilityOf(entry) : 'unknown');
  const hashTier = entry ? hashTierOf(entry) : null;
  const integrity: DetectiveVersionProfile['integrity'] =
    availability === 'missing'
      ? 'missing'
      : availability === 'permission_required'
        ? 'permission_required'
        : hashTier === 'sample' || hashTier === 'full'
          ? 'intact'
          : 'unverified';
  const facts: DetectiveFact[] = [
    { key: '分辨率', value: version.resolution ?? '文件名里没写', tier: version.resolution ? 'inferred' : 'missing' },
    { key: '编码', value: version.codec ?? '文件名里没写', tier: version.codec ? 'inferred' : 'missing' },
    { key: '体积', value: version.size === null ? '没量到' : `${Math.round(version.size / 1_048_576)} MB`, tier: version.size === null ? 'missing' : 'measured' },
    { key: '改动时间', value: version.mtimeMs === null ? '未知' : new Date(version.mtimeMs).toLocaleDateString(), tier: version.mtimeMs === null ? 'missing' : 'measured' },
    { key: '字幕', value: sidecar ? '同目录有字幕文件' : '没有侧车字幕', tier: sidecar ? 'measured' : 'inferred' },
    {
      key: '指纹',
      value: hashTier === 'none' || hashTier === null ? '没算过内容指纹' : hashTier === 'full' ? '全量指纹与当前 stat 同步' : '头尾采样指纹与当前 stat 同步',
      tier: hashTier === 'sample' || hashTier === 'full' ? 'measured' : 'missing',
    },
  ];
  return {
    ...baseProfile({
      versionId: `library:${version.fileId}`,
      kind: 'library',
      label: scrubText(version.label),
      origin,
      preferred: version.preferred,
    }),
    play: { fileId: version.fileId, episodeId: null, lineId: null },
    availability,
    capability: version.capability ?? null,
    integrity,
    hashTier,
    revision: entry ? revisionOf(entry) : null,
    sizeBytes: version.size,
    resolution: marks.resolution,
    codec: marks.codec,
    hdr: markProfile(marks.codec, version.label).hdr,
    subtitleLangs: langs,
    sidecarSubtitle: sidecar,
    // 片库文件没有离线探针：时长、码率、音轨都要真播起来才知道，这里留白而不是猜
    film: 'skipped',
    evidence: version.resolution || version.size !== null ? 'inferred' : 'missing',
    facts,
    headline: scrubText(
      version.resolution
        ? `本机文件，文件名声明 ${version.resolution}${version.codec ? ` · ${version.codec}` : ''}`
        : '本机文件，画质档位没写在名字里',
    ),
  };
}

/** 下载产物：清单里量到的时长、变体高度、分段探测、随片字幕、字节自检——这一类才有实测证据 */
function downloadProfile(task: DownloadTask): DetectiveVersionProfile {
  const marks = readReleaseMarks(task.title || task.episodeTitle || '');
  const qualityMarks = readReleaseMarks(task.quality ?? '');
  const segments = task.hlsIndex?.segments ?? null;
  const durationSec = segments && segments.length > 0
    ? Math.round(segments.reduce((sum, seg) => sum + (Number.isFinite(seg.duration) ? seg.duration : 0), 0))
    : null;
  const sizeBytes = task.totalBytes !== null && task.totalBytes > 0 ? task.totalBytes : null;
  const langs = dedupe((task.subtitlePaths ?? []).map((sub) => sub.lang));
  const integrityState = task.integrity?.state;
  const integrity: DetectiveVersionProfile['integrity'] =
    task.status !== 'completed' ? 'unverified' : integrityState === 'ok' ? 'intact' : integrityState === 'suspect' ? 'suspect' : 'unverified';
  const bitrate = estimatedBitrate(sizeBytes, durationSec);
  const facts: DetectiveFact[] = [
    { key: '容器', value: task.container ?? task.format, tier: task.container ? 'measured' : 'inferred' },
    { key: '时长', value: durationSec === null ? '清单里没留下时长' : `${Math.round(durationSec / 60)} 分钟`, tier: durationSec === null ? 'missing' : 'measured' },
    { key: '体积', value: sizeBytes === null ? '记账没量到' : `${Math.round(sizeBytes / 1_048_576)} MB`, tier: sizeBytes === null ? 'missing' : 'measured' },
    { key: '码率', value: bitrate === null ? '算不出（缺时长或体积）' : `${bitrate} Mbps`, tier: bitrate === null ? 'missing' : 'inferred' },
    { key: '变体高度', value: task.selectedHeight === undefined || task.selectedHeight === null ? '源没声明高度' : `${task.selectedHeight}p`, tier: task.selectedHeight ? 'measured' : 'missing' },
    { key: '字幕', value: langs.length > 0 ? langs.join(' / ') : '没有随片字幕', tier: langs.length > 0 ? 'measured' : 'inferred' },
    {
      key: '字节自检',
      value:
        integrityState === 'ok'
          ? '产物字节对得上'
          : integrityState === 'suspect'
            ? `疑似不完整：${scrubText(task.integrity?.reason ?? '')}`
            : '还没扫过这一条',
      tier: integrityState ? 'measured' : 'missing',
    },
  ];
  return {
    ...baseProfile({
      versionId: `download:${task.id}`,
      kind: 'download',
      label: scrubText(task.episodeTitle || task.title),
      origin: '已下载',
    }),
    play: { fileId: null, episodeId: task.episodeId, lineId: task.lineId ?? null },
    availability: task.status === 'completed' ? 'available' : 'unknown',
    integrity,
    revision: null,
    sizeBytes,
    durationSec,
    bitrateMbps: bitrate,
    resolution: marks.resolution ?? qualityMarks.resolution,
    qualityLabel: task.quality ? scrubText(task.quality) : null,
    codec: marks.codec ?? qualityMarks.codec,
    hdr: markProfile(marks.codec ?? qualityMarks.codec, task.title).hdr,
    format: task.format,
    subtitleLangs: langs,
    sidecarSubtitle: langs.length > 0,
    audio: { count: null, languages: [], tier: 'missing' },
    film: 'skipped',
    evidence: durationSec !== null || sizeBytes !== null ? 'measured' : 'inferred',
    facts,
    headline: scrubText(
      task.status === 'completed'
        ? `本机已下载${task.quality ? ` · ${task.quality}` : ''}${sizeBytes === null ? '' : ` · ${Math.round(sizeBytes / 1_048_576)} MB`}`
        : `下载${task.status === 'paused' ? '已暂停' : '还没完成'}，现在点它播不了`,
    ),
  };
}

/** 在线候选：只认落库的线路声明与分集元数据，地址一个字段都不取 */
function onlineProfile(input: {
  /** `PlayLine.id`（`${mediaId}:${index}`）：稳定、可回查，且本身不含线路名 */
  lineId: string;
  sourceName: string | null;
  line: PlayLine;
  episode: Episode;
  health: LineHealthEntry | undefined;
  healthStatus: 'ok' | 'fail' | 'unknown';
  preflightVerdict: string | null;
  sourceTier: string | null;
  latencyMs: number | null;
}): DetectiveVersionProfile {
  const { lineId, sourceName, line, episode, health, healthStatus, preflightVerdict, sourceTier, latencyMs } = input;
  const marks = readReleaseMarks(`${line.name} ${line.quality ?? ''}`);
  const langs = dedupe(episode.subtitles.map((track) => track.lang));
  const failCount = health?.failCount ?? health?.failStreak ?? 0;
  const successCount = health?.successCount ?? 0;
  const samples = failCount + successCount;
  const healthState: DetectiveVersionProfile['healthStatus'] = health ? healthStatus : 'unknown';
  const facts: DetectiveFact[] = [
    {
      key: '源',
      value: sourceName ? `${scrubText(sourceName)}${sourceTier ? ` · 档位 ${sourceTier}` : ''}` : '这条线路查不到源名',
      tier: sourceName ? 'measured' : 'missing',
    },
    { key: '质量档位', value: sourceTier ? scrubText(sourceTier) : '本机没给这个源定档', tier: sourceTier ? 'measured' : 'missing' },
    { key: '声明档位', value: line.quality ? scrubText(line.quality) : '线路名里没写', tier: line.quality ? 'inferred' : 'missing' },
    { key: '时长', value: episode.durationSec === null ? '源没给时长' : `${Math.round(episode.durationSec / 60)} 分钟`, tier: episode.durationSec === null ? 'missing' : 'measured' },
    { key: '字幕轨', value: langs.length > 0 ? langs.join(' / ') : '源没给字幕轨', tier: langs.length > 0 ? 'measured' : 'inferred' },
    {
      key: '最近成败',
      value:
        samples === 0
          ? '这台机器还没在这条线路上播过'
          : `${successCount} 成 / ${failCount} 败${health?.lastErrorCode ? ` · 末次 ${health.lastErrorCode}` : ''}`,
      tier: samples === 0 ? 'missing' : 'measured',
    },
    { key: '源体检', value: preflightVerdict ? scrubText(preflightVerdict) : '没有体检结论', tier: preflightVerdict ? 'measured' : 'missing' },
  ];
  return {
    ...baseProfile({
      versionId: `online:${lineId}`,
      kind: 'online',
      label: scrubText(line.name || '未命名线路'),
      origin: sourceName ? scrubText(sourceName) : '在线源',
    }),
    play: { fileId: null, episodeId: episode.id, lineId: line.id },
    availability: 'available',
    healthStatus: healthState,
    failCount,
    successCount,
    recentFailRate: samples >= 2 ? Math.round((failCount / samples) * 100) / 100 : null,
    latencyMs,
    sourceTier,
    preflightVerdict,
    durationSec: episode.durationSec,
    resolution: marks.resolution,
    codec: marks.codec,
    hdr: markProfile(marks.codec, line.name).hdr,
    format: line.format,
    qualityLabel: line.quality ? scrubText(line.quality) : null,
    subtitleLangs: langs,
    film: 'skipped',
    evidence: 'inferred',
    facts,
    headline: scrubText(
      line.quality ? `在线源声明 ${line.quality}，本机没实测过码率` : '在线源没写档位，只有线路名',
    ),
  };
}

/* ---------- 评分 ---------- */

export const DETECTIVE_DIMENSION_LABELS: Record<DetectiveScoreKey, string> = {
  playability: '能不能播',
  quality: '画质',
  integrity: '完整性',
  subtitle: '字幕',
  source_health: '源健康',
};

interface DimensionResult {
  points: number;
  reason: string;
  tier: DetectiveEvidenceTier;
}

/** 可播放性（40）：本机文件看容器判定与可用性，下载看是否已完成，在线看线路健康记忆 */
function scorePlayability(profile: DetectiveVersionProfile): DimensionResult {
  const weight = DETECTIVE_SCORE_WEIGHTS.playability;
  if (profile.kind === 'online') {
    if (profile.healthStatus === 'ok') {
      return { points: weight, reason: `这台机器在这条线路上真取到过地址（${profile.successCount} 次成功）`, tier: 'measured' };
    }
    if (profile.healthStatus === 'fail') {
      return {
        points: 8,
        reason: `累计失败 ${profile.failCount} 次${profile.recentFailRate !== null ? `，失败率 ${Math.round(profile.recentFailRate * 100)}%` : ''}，大概率点不开`,
        tier: 'measured',
      };
    }
    return { points: 24, reason: '没探过：这台机器还没有这条线路的成败记录', tier: 'missing' };
  }
  if (profile.availability === 'missing') {
    return { points: 0, reason: '文件已经不在索引里，点了只会报错', tier: 'measured' };
  }
  if (profile.availability === 'permission_required') {
    return { points: 0, reason: '目录授权失效了，要重新授权才播得出', tier: 'measured' };
  }
  if (profile.kind === 'download') {
    if (profile.availability !== 'available') {
      return { points: 10, reason: profile.headline || '下载还没完成，现在选它播不了', tier: 'measured' };
    }
    return { points: weight, reason: '产物已落盘，离线也能播', tier: 'measured' };
  }
  const verdict = profile.capability?.verdict;
  if (verdict === 'unplayable') {
    return { points: 8, reason: `这台设备解不开这一层封装（${profile.capability?.reason ?? '容器判死'}）`, tier: 'measured' };
  }
  if (verdict === 'playable') {
    return { points: weight, reason: '读过文件头，这个容器本机认', tier: 'measured' };
  }
  return { points: 28, reason: '容器没被判死，但也没实测过（嗅探预算有限）', tier: 'missing' };
}

/** 画质（25）：分辨率档位 0~19 + HDR 3 + 实测码率 3；只有文件名声明时算 `inferred` */
function scoreQuality(profile: DetectiveVersionProfile): DimensionResult {
  const weight = DETECTIVE_SCORE_WEIGHTS.quality;
  const rank = profile.resolution ? (RESOLUTION_RANK[profile.resolution.toUpperCase()] ?? 0) : 0;
  const heightRank = profile.measuredHeight !== null ? (profile.measuredHeight >= 2000 ? 4 : profile.measuredHeight >= 1000 ? 3 : profile.measuredHeight >= 700 ? 2 : 1) : 0;
  const best = Math.max(rank, heightRank);
  let points = best === 4 ? 19 : best === 3 ? 15 : best === 2 ? 11 : best === 1 ? 7 : 5;
  const tiers: DetectiveEvidenceTier[] = [best > 0 ? (profile.measuredHeight !== null ? 'measured' : 'inferred') : 'missing'];
  const parts: string[] = [];
  if (profile.resolution) parts.push(`档位 ${profile.resolution}`);
  else if (profile.measuredHeight) parts.push(`实测 ${profile.measuredHeight}p`);
  else parts.push('看不出档位');
  if (profile.hdr) {
    points += 3;
    parts.push('带 HDR 标记');
  }
  if (profile.bitrateMbps !== null) {
    const bonus = profile.bitrateMbps >= 8 ? 3 : profile.bitrateMbps >= 4 ? 2 : 0;
    points += bonus;
    parts.push(bonus > 0 ? `估算码率 ${profile.bitrateMbps} Mbps` : `估算码率仅 ${profile.bitrateMbps} Mbps`);
    tiers.push(profile.kind === 'download' ? 'measured' : 'inferred');
  } else {
    parts.push('没实测码率');
  }
  return {
    points: Math.min(weight, points),
    reason: scrubText(`${parts.join('，')}；${profile.kind === 'online' ? '在线版本的档位是源自己声明的' : '分辨率取自文件名/清单，不是解码实测'}`),
    tier: tiers.includes('measured') ? 'measured' : tiers.includes('inferred') ? 'inferred' : 'missing',
  };
}

/** 完整性（15）：本机文件看指纹档与可用性，下载看字节自检，在线没有本机产物可言 */
function scoreIntegrity(profile: DetectiveVersionProfile): DimensionResult {
  const weight = DETECTIVE_SCORE_WEIGHTS.integrity;
  if (profile.kind === 'online') {
    return { points: 7, reason: '在线流没有本机文件可验，这一维中性给分（不代表它坏）', tier: 'missing' };
  }
  if (profile.kind === 'download') {
    if (profile.integrity === 'intact') return { points: weight, reason: '字节自检过，产物体积对得上', tier: 'measured' };
    if (profile.integrity === 'suspect') return { points: 4, reason: profile.headline ? '字节自检可疑，建议重下' : '字节自检可疑', tier: 'measured' };
    return { points: 9, reason: '这条记录没被字节自检扫过（扫过才知道，不猜）', tier: 'missing' };
  }
  if (profile.integrity === 'missing') return { points: 0, reason: '文件已缺失', tier: 'measured' };
  if (profile.integrity === 'permission_required') return { points: 0, reason: '目录授权失效，量不到文件', tier: 'measured' };
  if (profile.integrity === 'intact') return { points: weight, reason: '内容指纹与当前文件状态同步', tier: 'measured' };
  return { points: 9, reason: '没有内容指纹基线，只能按文件状态认（不是坏了，是没算过）', tier: 'missing' };
}

/** 字幕（10）：有候选 8 分，命中偏好语言 +2；一个都没有只留 2 分（可能内封，但本机看不出来） */
function scoreSubtitle(profile: DetectiveVersionProfile, preferredLang: string | null): DimensionResult {
  const weight = DETECTIVE_SCORE_WEIGHTS.subtitle;
  const hits = profile.subtitleLangs.length > 0 || profile.sidecarSubtitle;
  const matched = !!preferredLang && profile.subtitleLangs.some((lang) => lang.toLowerCase() === preferredLang.toLowerCase());
  if (!hits) return { points: 2, reason: '没有可用的外挂字幕候选，只能指望内封', tier: 'inferred' };
  const what = profile.kind === 'library' ? '同目录侧车字幕' : profile.subtitleLangs.join(' / ') || '字幕轨';
  return {
    points: matched ? weight : weight - 2,
    reason: scrubText(matched ? `有字幕候选（${what}），且命中你设的偏好语言` : `有字幕候选（${what}），但没命中偏好语言${preferredLang ? ` ${preferredLang}` : '（未设置）'}`),
    tier: profile.kind === 'library' ? 'measured' : 'measured',
  };
}

/** 源健康（10）：本机版本天然不看源脸色（这一维对它占优，界面上单独说明） */
function scoreSourceHealth(profile: DetectiveVersionProfile): DimensionResult {
  const weight = DETECTIVE_SCORE_WEIGHTS.source_health;
  if (profile.kind !== 'online') {
    return { points: weight - 1, reason: '本机文件，不受源站脸色影响（这一维本机版本天然占优）', tier: 'measured' };
  }
  const verdict = profile.preflightVerdict;
  let points = 4;
  const why: string[] = [];
  if (verdict === 'usable') points = 9;
  else if (verdict === 'degraded') points = 6;
  else if (verdict === 'unusable') points = 1;
  if (verdict) why.push(`体检结论 ${verdict}`);
  else why.push('没有该源的体检结论');
  if (profile.sourceTier === 'fast' || profile.sourceTier === 'good') points += 1;
  if (profile.sourceTier === 'bad') points -= 2;
  if (profile.sourceTier) why.push(`源档位 ${profile.sourceTier}`);
  if (profile.recentFailRate !== null) why.push(`最近失败率 ${Math.round(profile.recentFailRate * 100)}%`);
  if (profile.latencyMs !== null) why.push(`上次探测 ${profile.latencyMs}ms`);
  return {
    points: Math.max(0, Math.min(weight, points)),
    reason: scrubText(why.join('，')),
    tier: verdict || profile.sourceTier ? 'measured' : 'missing',
  };
}

export function scoreVersion(profile: DetectiveVersionProfile, preferredLang: string | null = null): DetectiveScore {
  const results: Record<DetectiveScoreKey, DimensionResult> = {
    playability: scorePlayability(profile),
    quality: scoreQuality(profile),
    integrity: scoreIntegrity(profile),
    subtitle: scoreSubtitle(profile, preferredLang),
    source_health: scoreSourceHealth(profile),
  };
  const dimensions = (Object.keys(DETECTIVE_DIMENSION_LABELS) as DetectiveScoreKey[]).map((key) => ({
    key,
    label: DETECTIVE_DIMENSION_LABELS[key],
    weight: DETECTIVE_SCORE_WEIGHTS[key],
    points: results[key].points,
    reason: results[key].reason,
    tier: results[key].tier,
  }));
  return { total: dimensions.reduce((sum, item) => sum + item.points, 0), dimensions };
}

/** 排序：总分降序，同分按「本机优先 → 名称」，保证同一份输入排出的顺序是稳定的 */
export function rankProfiles(profiles: DetectiveVersionProfile[], preferredLang: string | null = null): DetectiveRow[] {
  const kindRank = { download: 0, library: 1, online: 2 } as const;
  return profiles
    .map((profile) => ({ profile, score: scoreVersion(profile, preferredLang) }))
    .sort(
      (a, b) =>
        b.score.total - a.score.total ||
        kindRank[a.profile.kind] - kindRank[b.profile.kind] ||
        a.profile.label.localeCompare(b.profile.label),
    );
}

/* ---------- 判据戳 ---------- */

function settingsSignature(settings: AppSettings): string {
  const preferred = settings.player?.subtitle?.preferredLang ?? '';
  return [preferred, settings.download?.hlsQuality ?? '', settings.download?.attachSubtitles ?? '', settings.experimentalNativePlayer ? '1' : '0'].join('~');
}

function fileSignature(entries: LocalFileEntry[]): string {
  return entries
    .map((entry) => `${entry.id}:${revisionOf(entry)}:${availabilityOf(entry)}:${entry.size ?? ''}:${entry.mtimeMs ?? ''}`)
    .sort()
    .join(',');
}

function downloadSignature(tasks: DownloadTask[]): string {
  return tasks
    .map((task) => `${task.id}:${task.status}:${task.updatedAt}:${task.integrity?.state ?? ''}:${task.totalBytes ?? ''}`)
    .sort()
    .join(',');
}

/** 线路健康读数走注入的那一面（`deps.healthOf`），不在这里再摸一次单例——否则替身换不掉它 */
/** 短摘要（djb2 → base36）：够稳定区分两条线路，又不会把原文带进缓存 */
function keyDigest(text: string): string {
  let hash = 5381;
  for (let i = 0; i < text.length; i += 1) hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
  return (hash >>> 0).toString(36);
}

function healthSignature(
  keys: string[],
  healthOf: (key: string) => LineHealthEntry | undefined,
): string {
  return keys
    .map((key) => {
      const entry = healthOf(key);
      // 键原文 = `源|条目|线路名`，线路名可能整段是地址；判据戳要落 KV，所以只留摘要
      return entry
        ? `${keyDigest(key)}:${entry.checkedAt}:${entry.status}:${entry.failCount ?? entry.failStreak}:${entry.successCount}`
        : `${keyDigest(key)}:-`;
    })
    .sort()
    .join(',');
}

function computeStamp(input: {
  entries: LocalFileEntry[];
  tasks: DownloadTask[];
  onlineKeys: string[];
  settings: AppSettings;
  healthOf: (key: string) => LineHealthEntry | undefined;
}): string {
  return [
    'v1',
    fileSignature(input.entries),
    downloadSignature(input.tasks),
    healthSignature(input.onlineKeys, input.healthOf),
    settingsSignature(input.settings),
  ].join('|');
}

/* ---------- KV 缓存（单键存表 + 串行写，口径同 F05 体检） ---------- */

type DetectiveCache = Record<string, DetectiveReport>;

/** 防御式读一条：老数据、半截写入、被别的版本写脏的结构，一律当没有，不能让页面炸掉 */
function normalizeRow(raw: unknown): DetectiveRow | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const row = raw as Record<string, unknown>;
  const profile = row.profile as Record<string, unknown> | null;
  const score = row.score as Record<string, unknown> | null;
  if (!profile || typeof profile.versionId !== 'string' || !profile.versionId.includes(':')) return null;
  const kind = profile.kind === 'library' || profile.kind === 'download' || profile.kind === 'online' ? profile.kind : null;
  if (!kind) return null;
  const dimensions = Array.isArray(score?.dimensions)
    ? (score.dimensions as unknown[]).filter(
        (item): item is DetectiveRow['score']['dimensions'][number] =>
          typeof item === 'object' && item !== null && typeof (item as Record<string, unknown>).key === 'string',
      )
    : [];
  const facts = Array.isArray(profile.facts)
    ? (profile.facts as unknown[]).filter(
        (item): item is DetectiveFact => typeof item === 'object' && item !== null && typeof (item as Record<string, unknown>).key === 'string',
      )
    : [];
  return {
    profile: {
      ...(profile as unknown as DetectiveVersionProfile),
      kind,
      versionId: profile.versionId,
      facts,
      // 缓存里缺 `play` 的旧条目按「没有起播身份」处理：界面照样能比，只是点不动「播这个版本」
      play: normalizePlay(profile.play),
    },
    score: { total: numOr(score?.total) ?? 0, dimensions },
  };
}

/** 起播身份只能认字符串，其余一律归 null——缓存被改坏时不能把 undefined 递给路由 */
function normalizePlay(raw: unknown): DetectiveVersionProfile['play'] {
  const play = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);
  return { fileId: text(play.fileId), episodeId: text(play.episodeId), lineId: text(play.lineId) };
}

function normalizeReport(raw: unknown): DetectiveReport | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const entryKey = typeof row.entryKey === 'string' ? row.entryKey : null;
  const probedAt = numOr(row.probedAt);
  const stamp = typeof row.stamp === 'string' ? row.stamp : null;
  if (!entryKey || probedAt === null || stamp === null) return null;
  const rows = Array.isArray(row.rows) ? row.rows.map(normalizeRow).filter((item): item is DetectiveRow => item !== null) : [];
  return {
    entryKey,
    workId: typeof row.workId === 'string' ? row.workId : null,
    mediaId: typeof row.mediaId === 'string' ? row.mediaId : null,
    episodeKey: typeof row.episodeKey === 'string' ? row.episodeKey : null,
    episodeNumber: numOr(row.episodeNumber),
    title: typeof row.title === 'string' ? row.title : '',
    episodeLabel: typeof row.episodeLabel === 'string' ? row.episodeLabel : '',
    rows,
    best: typeof row.best === 'string' ? row.best : null,
    stamp,
    probedAt,
    fromCache: true,
    hasLibrary: row.hasLibrary === true,
    hasDownload: row.hasDownload === true,
    hasOnline: row.hasOnline === true,
    onlineFallback: row.onlineFallback === true,
    disclosures: Array.isArray(row.disclosures) ? row.disclosures.filter((item): item is string => typeof item === 'string') : [],
  };
}

let writeChain: Promise<void> = Promise.resolve();

/** 单键存整表 = 读-改-写必须排队，否则两处同时结束比较会互相覆盖掉对方的结论 */
function queueWrite(task: () => Promise<void>): Promise<void> {
  const next = writeChain.then(task, task);
  writeChain = next.catch(() => undefined);
  return next;
}

/** 读整表但不做过期过滤：写入与清理要看见全部条目，否则合并时会把别的结论当过期丢掉 */
async function readCacheRaw(): Promise<DetectiveCache> {
  try {
    const raw = await kvRepo.get<unknown>(KV_KEY_VERSION_DETECTIVE);
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
    const out: DetectiveCache = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      const report = normalizeReport(value);
      if (report) out[key] = report;
    }
    return out;
  } catch (error) {
    logger.debug('读取版本侦探缓存失败', error);
    return {};
  }
}

async function readCache(now: number): Promise<DetectiveCache> {
  const all = await readCacheRaw();
  const out: DetectiveCache = {};
  for (const [key, report] of Object.entries(all)) {
    if (now - report.probedAt <= DETECTIVE_TTL_MS) out[key] = report;
  }
  return out;
}

function persist(report: DetectiveReport): Promise<void> {
  return queueWrite(async () => {
    try {
      const cache = await readCacheRaw();
      cache[report.entryKey] = { ...report, fromCache: false };
      const ordered = Object.values(cache).sort((a, b) => b.probedAt - a.probedAt);
      const next: DetectiveCache = {};
      for (const row of ordered.slice(0, DETECTIVE_MAX_ENTRIES)) next[row.entryKey] = row;
      await kvRepo.set(KV_KEY_VERSION_DETECTIVE, next);
    } catch (error) {
      // 缓存写飞（配额 / 隐私模式）不该让一次已经跑完的比较白跑
      logger.debug('写入版本侦探缓存失败', error);
    }
  });
}

/* ---------- 服务 ---------- */

export const defaultVersionDetectiveDeps: VersionDetectiveDeps = {
  getWork: (workId) => localWorksRepo.get(workId),
  getRootName: async (rootId) => (await localRootRepo.get(rootId))?.displayName ?? null,
  listDirEntries: (rootId, dirPath) => localFileRepo.listDirEntries(rootId, dirPath),
  listWorkVersions: (workId) => playbackLocatorService.listWorkVersions(workId),
  getMedia: (mediaId) => mediaRepo.get(mediaId),
  listLines: (mediaId) => lineRepo.listByMedia(mediaId),
  listEpisodes: (mediaId) => episodeRepo.listByMedia(mediaId),
  listDownloads: (mediaId) => downloadRepo.listByMedia(mediaId),
  getSettings: () => settingsService.get(),
  healthOf: (key) => lineHealthService.entryOf(key),
  healthStatus: (key) => lineHealthService.statusOf(key),
  preflightVerdicts: async () => {
    const reports = await sourcePreflightService.listCached();
    const out: Record<string, string> = {};
    for (const report of reports) out[report.sourceId] = report.verdict;
    return out;
  },
  sourceNames: async () => {
    const sources = await sourceRepo.list();
    const out: Record<string, string> = {};
    for (const source of sources) out[source.id] = source.name;
    return out;
  },
  aggregateSources: async ({ mediaId, title, year }) => {
    const { unifiedEpisodeService } = await import('@/services/UnifiedEpisodeService');
    const aggregate = await unifiedEpisodeService.getUnifiedEpisodes(mediaId, title, { year, maxSources: DETECTIVE_MAX_SOURCES });
    const out: { line: PlayLine; episode: Episode; item: MediaItem; sourceTier: string; latencyMs: number | null }[] = [];
    for (const episode of aggregate.episodes) {
      for (const ref of episode.sources) {
        out.push({ line: ref.line, episode: ref.episode, item: ref.item, sourceTier: ref.tier, latencyMs: ref.latencyMs });
      }
    }
    return out;
  },
  film: {
    supported: () => episodeFilmSupported(),
    request: (targets) => requestEpisodeFilms(targets),
    framesOf: (path) => episodeFilmOf(path),
    waitingOn: (path) => episodeFilmWaiting(path),
  },
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export class VersionDetectiveService {
  constructor(private readonly deps: VersionDetectiveDeps = defaultVersionDetectiveDeps) {}

  /**
   * 这一集的版本比较。
   *
   * 快路径只查四样本地事实（目录条目、下载任务、线路健康、设置签名）：判据戳对得上且没过
   * 24 小时，就直接回读缓存，一次嗅探都不做；对不上才重建。
   */
  async report(target: DetectiveTarget, options: DetectiveCallOptions = {}): Promise<DetectiveReport> {
    const entryKey = entryKeyOf(target);
    const cached = (await readCache(this.deps.now()))[entryKey];
    if (cached && options.force !== true) {
      const stamp = await this.stampOf(cached);
      if (stamp === cached.stamp) return cached;
      logger.debug('版本侦探缓存判据已变，重新采集', { entryKey });
    }
    const built = await this.build(target, entryKey, cached ?? null, options);
    await persist(built);
    return built;
  }

  /** 只读缓存，不触发任何采集与网络（首屏回填用） */
  async peek(target: DetectiveTarget): Promise<DetectiveReport | null> {
    const entryKey = entryKeyOf(target);
    return (await readCache(this.deps.now()))[entryKey] ?? null;
  }

  /** 丢弃指定目标的结论（用户点「重新比较」之外的清理入口） */
  async invalidate(entryKeys?: string[]): Promise<void> {
    if (!entryKeys) {
      await queueWrite(() => kvRepo.delete(KV_KEY_VERSION_DETECTIVE));
      return;
    }
    await queueWrite(async () => {
      const cache = await readCacheRaw();
      for (const key of entryKeys) delete cache[key];
      await kvRepo.set(KV_KEY_VERSION_DETECTIVE, cache);
    });
  }

  private async stampOf(report: DetectiveReport): Promise<string> {
    const [entries, tasks, settings] = await Promise.all([
      this.localEntries(report.workId),
      report.mediaId ? this.deps.listDownloads(report.mediaId) : Promise.resolve([] as DownloadTask[]),
      this.deps.getSettings(),
    ]);
    const onlineKeys = await this.healthKeysOf(report);
    return computeStamp({
      entries,
      tasks: tasks.filter((task) => matchesTaskEpisode(task, report.episodeNumber)),
      onlineKeys,
      settings,
      healthOf: (key) => this.deps.healthOf(key),
    });
  }

  /**
   * 缓存里的在线行只留了 `line.id`，健康读数却按 `源|条目|线路名` 记账——所以回查一次本地线路行
   * 把键拼回来。线路行没了（详情缓存被刷新过）就给一个必然不匹配的占位，让判据不符去重建，
   * 而不是把「查不到健康」念成「健康没变」。
   */
  private async healthKeysOf(report: DetectiveReport): Promise<string[]> {
    const rows = report.rows.filter((row) => row.profile.kind === 'online');
    if (rows.length === 0 || !report.mediaId) return [];
    const [media, lines] = await Promise.all([this.deps.getMedia(report.mediaId), this.deps.listLines(report.mediaId)]);
    const byId = new Map(lines.map((line) => [line.id, line]));
    return rows.map((row) => {
      const line = byId.get(row.profile.versionId.slice('online:'.length));
      return line && media ? lineKey(line.sourceId, media.sourceItemId, line.name) : `gone:${row.profile.versionId}`;
    });
  }

  private async localEntries(workId: string | null): Promise<LocalFileEntry[]> {
    if (!workId) return [];
    const work = await this.deps.getWork(workId);
    if (!work) return [];
    const { entries } = await this.deps.listDirEntries(work.rootId, work.dirPath);
    return entries;
  }

  private async build(
    target: DetectiveTarget,
    entryKey: string,
    fallback: DetectiveReport | null,
    options: DetectiveCallOptions,
  ): Promise<DetectiveReport> {
    const settings = await this.deps.getSettings();
    const preferredLang = settings.player?.subtitle?.preferredLang ?? null;
    const episodeNumber = episodeNumberOf(target);
    const bag: ProfileBag = { profiles: [], disclosures: [] };
    let entries: LocalFileEntry[] = [];
    let tasks: DownloadTask[] = [];
    let onlineKeys: string[] = [];
    let episodeLabel = target.episodeKey === 'movie' ? '正片' : `第 ${episodeNumber} 集`;
    let title = (target.title ?? '').trim();

    /* ① 片库文件（有 workId 才有） */
    if (target.workId) {
      const local = await this.libraryProfiles(target, preferredLang);
      entries = local.entries;
      episodeLabel = local.episodeLabel || episodeLabel;
      title = title || local.title;
      bag.profiles.push(...local.profiles);
      if (local.truncated) bag.disclosures.push('这个目录的文件数超过读取上限，未列出的部分不参与比较');
      if (local.profiles.length === 0) bag.disclosures.push('片库目录里没有这一集的文件');
    }

    /* ② 下载产物 + ③ 在线候选（有 mediaId 才有） */
    if (target.mediaId) {
      const media = await this.deps.getMedia(target.mediaId);
      title = title || (media?.title ?? '');
      const [allTasks, lines, episodes, verdicts, sourceNames] = await Promise.all([
        this.deps.listDownloads(target.mediaId),
        this.deps.listLines(target.mediaId),
        this.deps.listEpisodes(target.mediaId),
        this.deps.preflightVerdicts(),
        this.deps.sourceNames(),
      ]);
      tasks = allTasks.filter((task) => matchesTaskEpisode(task, episodeNumber));
      for (const task of tasks) bag.profiles.push(downloadProfile(task));

      const online = await this.onlineProfiles({ media, lines, episodes, verdicts, episodeNumber, sourceNames, sourceTier: null, latencyMs: null });
      bag.profiles.push(...online.profiles);
      onlineKeys = online.keys;

      if (options.expand && media) {
        try {
          const extra = await this.deps.aggregateSources({ mediaId: target.mediaId, title: media.title, year: target.year ?? media.year });
          const expanded = await this.onlineProfiles({
            media,
            lines: extra.map((row) => row.line),
            episodes: extra.map((row) => row.episode),
            verdicts,
            episodeNumber,
            sourceNames,
            sourceTier: null,
            latencyMs: null,
            tierOf: (line: PlayLine) => extra.find((row) => row.line.id === line.id)?.sourceTier ?? null,
            latencyOf: (line: PlayLine) => extra.find((row) => row.line.id === line.id)?.latencyMs ?? null,
            items: Object.fromEntries(extra.map((row) => [`${row.line.sourceId}|${row.line.mediaId}`, row.item])),
          });
          bag.profiles.push(...expanded.profiles);
          onlineKeys = [...new Set([...onlineKeys, ...expanded.keys])];
        } catch (error) {
          // 聚合失败不能把已经摆好的本机版本抹掉：留旧结论 + 一句说明
          bag.disclosures.push(`跨源展开没跑成（${scrubText((error as Error)?.message ?? '')}），下面的在线结论沿用上一次`);
          if (fallback?.hasOnline) return { ...fallback, rows: dedupeRows([...bag.profiles, ...fallback.rows.map((row) => row.profile)]).map((profile) => ({ profile, score: scoreVersion(profile, preferredLang) })), onlineFallback: true, fromCache: false };
        }
      }

      if (tasks.length === 0 && online.profiles.length === 0) {
        bag.disclosures.push('这部片子还没有下载产物，本机也没存下在线线路的详情——先去详情页打开一次');
      }
    }

    /* 去重（同一版本可能从片库与下载两边都进来）+ 截断 + 评分 */
    const profiles = capProfiles(bag.profiles, DETECTIVE_MAX_VERSIONS);
    const rows = rankProfiles(profiles, preferredLang);
    if (profiles.length > DETECTIVE_MAX_VERSIONS) {
      bag.disclosures.push(`候选超过 ${DETECTIVE_MAX_VERSIONS} 个，只列出得分最高的这些`);
    }
    if (!rows.some((row) => row.profile.kind !== 'online')) {
      bag.disclosures.push('没有本机文件参与比较：下面的结论只基于源声明的档位与历史成败，没做过实测');
    }
    if (!episodeFilmSupportedSafe(this.deps)) {
      bag.disclosures.push('这台设备没有离线抽帧能力（Web 或旧版本 APK），「抽帧是否成功」这一项一律留空');
    }
    const filmNotes = await this.applyFilmVerdicts(profiles, tasks);
    if (filmNotes) bag.disclosures.push(filmNotes);

    return {
      entryKey,
      workId: target.workId ?? null,
      mediaId: target.mediaId ?? null,
      episodeKey: target.episodeKey ?? null,
      episodeNumber,
      title: scrubText(title || '未命名作品'),
      episodeLabel,
      rows,
      best: rows[0]?.profile.versionId ?? null,
      stamp: computeStamp({ entries, tasks, onlineKeys, settings, healthOf: (key) => this.deps.healthOf(key) }),
      probedAt: this.deps.now(),
      fromCache: false,
      hasLibrary: profiles.some((profile) => profile.kind === 'library'),
      hasDownload: profiles.some((profile) => profile.kind === 'download'),
      hasOnline: profiles.some((profile) => profile.kind === 'online'),
      onlineFallback: false,
      disclosures: [...new Set(bag.disclosures)].map(scrubText),
    };
  }

  private async libraryProfiles(
    target: DetectiveTarget,
    preferredLang: string | null,
  ): Promise<{ profiles: DetectiveVersionProfile[]; entries: LocalFileEntry[]; episodeLabel: string; title: string; truncated: boolean }> {
    const workId = target.workId!;
    const work = await this.deps.getWork(workId);
    if (!work) return { profiles: [], entries: [], episodeLabel: '', title: '', truncated: false };
    const [{ entries, truncated }, roots, versionRows] = await Promise.all([
      this.deps.listDirEntries(work.rootId, work.dirPath),
      this.deps.getRootName(work.rootId),
      this.deps.listWorkVersions(workId),
    ]);
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    const origin = scrubText(roots || '本机片库');
    const row = versionRows.find((item) => matchesEpisode(item.episodeKey, episodeNumberOf(target))) ?? null;
    const profiles = (row?.versions ?? []).map((version) =>
      libraryProfile({ version, entry: byId.get(version.fileId) ?? null, origin, preferredLang }),
    );
    return { profiles, entries, episodeLabel: row?.label ?? '', title: work.title, truncated };
  }

  private async onlineProfiles(input: {
    media: MediaItem | null;
    lines: PlayLine[];
    episodes: Episode[];
    verdicts: Record<string, string>;
    episodeNumber: number;
    sourceNames: Record<string, string>;
    sourceTier: string | null;
    latencyMs: number | null;
    tierOf?: (line: PlayLine) => string | null;
    latencyOf?: (line: PlayLine) => number | null;
    items?: Record<string, MediaItem>;
  }): Promise<{ profiles: DetectiveVersionProfile[]; keys: string[] }> {
    const item = input.media;
    if (!item) return { profiles: [], keys: [] };
    const byLine = new Map(input.lines.map((line) => [line.id, line]));
    const profiles: DetectiveVersionProfile[] = [];
    const keys: string[] = [];
    for (const episode of input.episodes) {
      if (episode.number !== input.episodeNumber) continue;
      const line = byLine.get(episode.lineId);
      if (!line) continue;
      const owner = input.items?.[`${line.sourceId}|${line.mediaId}`] ?? item;
      const health = this.deps.healthOf(lineKey(owner.sourceId, owner.sourceItemId, line.name));
      const key = lineKey(owner.sourceId, owner.sourceItemId, line.name);
      keys.push(key);
      profiles.push(
        onlineProfile({
          lineId: line.id,
          sourceName: input.sourceNames[owner.sourceId] ?? null,
          line,
          episode,
          health,
          healthStatus: this.deps.healthStatus(key),
          preflightVerdict: input.verdicts[owner.sourceId] ?? null,
          sourceTier: input.tierOf ? input.tierOf(line) : input.sourceTier,
          latencyMs: input.latencyOf ? input.latencyOf(line) : input.latencyMs,
        }),
      );
    }
    return { profiles, keys };
  }

  /**
   * 抽帧结论：只对「有相对路径 + 时长已知」的下载产物排队，等一个有上限的窗口。
   *
   * 复用选集胶片墙那条队列（串行 + 低端机减半档），不在这里另开解码通道；到点没回来记
   * `pending`，能力缺席记 `unavailable`——两者都不是「这个文件有问题」。
   */
  private async applyFilmVerdicts(profiles: DetectiveVersionProfile[], tasks: DownloadTask[]): Promise<string | null> {
    if (!this.deps.film.supported()) {
      for (const profile of profiles) if (profile.kind === 'download') profile.film = 'unavailable';
      return null;
    }
    const byTask = new Map(tasks.map((task) => [`download:${task.id}`, task]));
    const watch: { profile: DetectiveVersionProfile; path: string; durationSec: number }[] = [];
    for (const profile of profiles) {
      const task = byTask.get(profile.versionId);
      const path = task?.filePath ?? null;
      const durationSec = profile.durationSec ?? 0;
      // 没有相对路径（Web 侧 blob sink）或时长未知的，原生那条队列压根接不了单，别硬排
      if (!path || !(durationSec > 0)) continue;
      watch.push({ profile, path, durationSec });
    }
    if (watch.length === 0) return null;
    this.deps.film.request(watch.map((item, index) => ({ episodeId: `detective-${index}`, path: item.path, durationSec: item.durationSec })));
    const startedAt = this.deps.now();
    for (let tick = 0; tick < DETECTIVE_FILM_MAX_TICKS; tick += 1) {
      const pending = watch.filter(({ path }) => this.deps.film.framesOf(path).length === 0 && this.deps.film.waitingOn(path));
      if (pending.length === 0 || this.deps.now() - startedAt >= DETECTIVE_FILM_WAIT_MS) break;
      await this.deps.sleep(200);
    }
    let timedOut = 0;
    for (const { profile, path } of watch) {
      const frames = this.deps.film.framesOf(path);
      if (frames.length > 0) profile.film = 'pass';
      else if (this.deps.film.waitingOn(path)) {
        profile.film = 'pending';
        timedOut += 1;
      } else profile.film = 'fail';
    }
    return timedOut > 0 ? `有 ${timedOut} 个版本还在排队抽帧（原生解码是串行的，正在播的那条优先）` : null;
  }
}

function episodeFilmSupportedSafe(deps: VersionDetectiveDeps): boolean {
  try {
    return deps.film.supported();
  } catch {
    return false;
  }
}

/**
 * 下载任务归属哪一集：优先 `episodeNumber`，老记录没写集号时退到 `episodeId` 尾号。
 * 集号本身缺失（缓存里的畸形报告）时全部算相关——宁可多算一次签名导致重建，也不要把
 * 已经变过的任务状态漏在判据戳外面。
 */
function matchesTaskEpisode(task: DownloadTask, episodeNumber: number | null): boolean {
  if (episodeNumber === null) return true;
  if (task.episodeNumber !== null && task.episodeNumber !== undefined) return task.episodeNumber === episodeNumber;
  const tail = Number.parseInt(task.episodeId.split(':').pop() ?? '', 10);
  return Number.isFinite(tail) ? tail === episodeNumber : episodeNumber <= 1;
}

function capProfiles(profiles: DetectiveVersionProfile[], limit: number): DetectiveVersionProfile[] {
  const seen = new Set<string>();
  const out: DetectiveVersionProfile[] = [];
  for (const profile of profiles) {
    if (seen.has(profile.versionId)) continue;
    seen.add(profile.versionId);
    out.push(profile);
  }
  return out.sort((a, b) => rankFor(b) - rankFor(a)).slice(0, Math.max(1, limit));
}

/** 截断前先按「能不能播 + 是否本机」粗排，避免把唯一那份本机文件挤到候选名单外 */
function rankFor(profile: DetectiveVersionProfile): number {
  const kind = profile.kind === 'download' ? 2 : profile.kind === 'library' ? 1 : 0;
  const usable = profile.availability === 'available' ? 1 : 0;
  return kind * 2 + usable;
}

function dedupeRows(profiles: DetectiveVersionProfile[]): DetectiveVersionProfile[] {
  const seen = new Set<string>();
  const out: DetectiveVersionProfile[] = [];
  for (const profile of profiles) {
    if (seen.has(profile.versionId)) continue;
    seen.add(profile.versionId);
    out.push(profile);
  }
  return out;
}

export const versionDetectiveService = new VersionDetectiveService();
