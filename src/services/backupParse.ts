/**
 * 备份正文的解析与归一化（BK-03 批次 E，决策 D8 档 1）
 *
 * 从 `backupService` 里搬出来的**纯函数**：不发 IO、不碰 IndexedDB、不依赖 Capacitor 插件，
 * 因此同一份实现既能给主线程用，也能被 Worker 直接 import —— 万级文件的备份解析
 * （`JSON.parse` + 摘要 + 逐行校验）不再需要在主线程上跑。
 *
 * 搬动是机械的：这里的校验函数体与 `backupService` 里的原实现逐字一致，
 * 摘要算法（`canonicalizeJson`）一旦改动，旧备份的校验块就对不上，改前务必想清楚。
 *
 * 一条必须知道的约束：这里从 service 侧只 import **纯函数**（键位派生、标题归组、片单段归一化），
 * Worker 产物靠 tree-shaking 把这些模块的其余部分收敛掉。
 * 一旦这里改用带 IO 的入口，Worker 就会把整个数据层拖进它的上下文——写库该只发生在主线程。
 *
 * 「收敛到什么程度」不写死在注释里，因为那会变；每次改完看这两格（`dist/assets/backupParse.worker-*.js`）：
 * 体积与「有没有真正打开数据库的语句」。2026-12-11 收口树的实测：36,143 字节（批次 E 交付时 29,199），
 * `indexedDB` / `openDB` / `onupgradeneeded` / `Capacitor` / `window.` / `document.` 各 0 次命中；
 * 但 `IDBDatabase` 这类**标识符**仍有 2 处命中——它们来自 `idb` 包自带的运行时类型守卫（惰性求值、
 * 无打开路径），所以「产物里没有 IndexedDB 字样」从来不是判据，「没有打开数据库的语句」才是。
 */
import { isBackupKvKey } from '@/db/kvKeys';
import { normalizeCollections } from '@/services/backupCollections';
import { normalizeLocalLibrary } from '@/services/backupLocalLibrary';
import { sha256Hex } from '@/services/backupEncryption';
import { showRefOfIdentity, webProgressKeyOf } from '@/services/playbackProgressService';
import { EPISODE_ANY, skipMarkIdOf } from '@/services/skipProjection';
import {
  BACKUP_STREAM_CHUNK_BYTES,
  BACKUP_STREAM_MIN_BYTES,
  BackupStreamFallback,
  byteSourceOf,
  canStreamFile,
  readJsonStream,
} from '@/services/backupStream';
import { BACKUP_SCHEMA_VERSION } from '@/shared/constants';
import { AppError } from '@/shared/errors';
import { logger } from '@/shared/logger';
import type {
  BackupFile,
  ChannelPrefs,
  EpgSource,
  FavoriteRecord,
  HistoryRecord,
  KvBackupEntry,
  LiveRecord,
  PlaybackProgressRecord,
  Reminder,
  DownloadTask,
  SkipMarkRecord,
  Source,
  Subscription,
} from '@/types';


/** 下载任务元数据（备份不含 video 文件与 Blob，仅保留任务记录） */
export type BackupDownloadMeta = Omit<DownloadTask, 'sink' | 'filePath' | 'blobKey'>;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

/**
 * 校验备份里的下载任务元数据。
 *
 * 只保留可识别的条目；并**强制**剔除 `sink`/`filePath`/`blobKey`——即使备份文件被
 * 人为塞入这些字段也不会被采纳（它们指向导出机器的本地存储，恢复后必然失效）。
 */
function validateDownloadMeta(value: unknown): BackupDownloadMeta | null {
  if (!isRecord(value)) return null;
  if (typeof value['id'] !== 'string' || typeof value['episodeId'] !== 'string') return null;
  if (typeof value['mediaId'] !== 'string' || typeof value['url'] !== 'string') return null;
  const { sink, filePath, blobKey, ...rest } = value;
  void sink;
  void filePath;
  void blobKey;
  return {
    ...(rest as unknown as BackupDownloadMeta),
    sourceId: typeof rest['sourceId'] === 'string' ? rest['sourceId'] : '',
    title: typeof rest['title'] === 'string' ? rest['title'] : '未命名',
    headers: isRecord(rest['headers']) ? (rest['headers'] as Record<string, string>) : {},
    downloadedBytes: typeof rest['downloadedBytes'] === 'number' ? rest['downloadedBytes'] : 0,
    speedBps: 0,
    totalBytes: typeof rest['totalBytes'] === 'number' ? rest['totalBytes'] : null,
    createdAt: typeof rest['createdAt'] === 'number' ? rest['createdAt'] : Date.now(),
    updatedAt: typeof rest['updatedAt'] === 'number' ? rest['updatedAt'] : Date.now(),
    completedAt: typeof rest['completedAt'] === 'number' ? rest['completedAt'] : null,
  };
}

function validateSource(value: unknown): Source | null {
  if (!isRecord(value)) return null;
  if (typeof value['id'] !== 'string' || typeof value['name'] !== 'string') return null;
  if (typeof value['type'] !== 'string') return null;
  const auth = isRecord(value['auth']) ? value['auth'] : {};
  return {
    ...(value as unknown as Source),
    key: typeof value['key'] === 'string' ? value['key'] : value['id'],
    enabled: value['enabled'] !== false,
    builtin: Boolean(value['builtin']),
    sort: typeof value['sort'] === 'number' ? value['sort'] : 0,
    baseUrl: typeof value['baseUrl'] === 'string' ? value['baseUrl'] : '',
    pathPrefix: typeof value['pathPrefix'] === 'string' ? value['pathPrefix'] : null,
    auth: {
      mode: auth['mode'] === 'basic' || auth['mode'] === 'token' ? auth['mode'] : 'none',
      username: typeof auth['username'] === 'string' ? auth['username'] : null,
      password: typeof auth['password'] === 'string' ? auth['password'] : null,
      token: typeof auth['token'] === 'string' ? auth['token'] : null,
    },
    headers: isRecord(value['headers']) ? (value['headers'] as Record<string, string>) : {},
    ext: isRecord(value['ext']) ? (value['ext'] as Record<string, unknown>) : null,
    subscriptionId: typeof value['subscriptionId'] === 'string' ? value['subscriptionId'] : null,
    warning: typeof value['warning'] === 'string' ? value['warning'] : null,
    health: typeof value['health'] === 'string' ? (value['health'] as Source['health']) : 'unknown',
    healthCheckedAt: typeof value['healthCheckedAt'] === 'number' ? value['healthCheckedAt'] : null,
    lastErrorCode: null,
    createdAt: typeof value['createdAt'] === 'number' ? value['createdAt'] : Date.now(),
    updatedAt: typeof value['updatedAt'] === 'number' ? value['updatedAt'] : Date.now(),
  };
}

function validateFavorite(value: unknown): FavoriteRecord | null {
  if (!isRecord(value)) return null;
  if (typeof value['id'] !== 'string' || typeof value['sourceId'] !== 'string') return null;
  if (typeof value['mediaId'] !== 'string' || typeof value['title'] !== 'string') return null;
  return {
    ...(value as unknown as FavoriteRecord),
    posterUrl: typeof value['posterUrl'] === 'string' ? value['posterUrl'] : null,
    type: typeof value['type'] === 'string' ? (value['type'] as FavoriteRecord['type']) : 'other',
    year: typeof value['year'] === 'number' ? value['year'] : null,
    sourceRemoved: Boolean(value['sourceRemoved']),
    createdAt: typeof value['createdAt'] === 'number' ? value['createdAt'] : Date.now(),
  };
}

function validateHistory(value: unknown): HistoryRecord | null {
  if (!isRecord(value)) return null;
  if (typeof value['id'] !== 'string' || typeof value['sourceId'] !== 'string') return null;
  if (typeof value['mediaId'] !== 'string') return null;
  const durationSec = typeof value['durationSec'] === 'number' ? value['durationSec'] : 0;
  if (durationSec <= 0) return null;
  const positionSec = typeof value['positionSec'] === 'number' ? value['positionSec'] : 0;
  return {
    ...(value as unknown as HistoryRecord),
    episodeId: typeof value['episodeId'] === 'string' ? value['episodeId'] : null,
    episodeNumber: typeof value['episodeNumber'] === 'number' ? value['episodeNumber'] : null,
    title: typeof value['title'] === 'string' ? value['title'] : '未命名',
    posterUrl: typeof value['posterUrl'] === 'string' ? value['posterUrl'] : null,
    positionSec,
    durationSec,
    progress: typeof value['progress'] === 'number' ? value['progress'] : positionSec / durationSec,
    finished: Boolean(value['finished']),
    totalEpisodes: typeof value['totalEpisodes'] === 'number' ? value['totalEpisodes'] : null,
    createdAt: typeof value['createdAt'] === 'number' ? value['createdAt'] : Date.now(),
    updatedAt: typeof value['updatedAt'] === 'number' ? value['updatedAt'] : Date.now(),
  };
}

/* ---------- 直播域校验（备份 v2） ---------- */

const LIVE_FORMATS = ['m3u', 'txt', 'auto'] as const;
const EPG_PROTOCOLS = ['auto', 'diyp', 'xmltv'] as const;
const EPG_MATCH_MODES = ['auto', 'channel-name', 'xmltv-id'] as const;
const REMINDER_STATES = ['scheduled', 'firing', 'fired', 'missed', 'cancelled'] as const;
const REMINDER_LEADS = [0, 5, 10, 15, 30] as const;

function pick<T>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

function validateLive(value: unknown): LiveRecord | null {
  if (!isRecord(value)) return null;
  if (typeof value['id'] !== 'string' || typeof value['url'] !== 'string') return null;
  const catchup = isRecord(value['catchup']) ? value['catchup'] : null;
  return {
    id: value['id'],
    name: typeof value['name'] === 'string' ? value['name'] : '未命名直播源',
    url: value['url'],
    format: pick(value['format'], LIVE_FORMATS, 'auto'),
    channelCount: typeof value['channelCount'] === 'number' ? value['channelCount'] : null,
    subscriptionId: typeof value['subscriptionId'] === 'string' ? value['subscriptionId'] : null,
    ...(catchup
      ? {
          catchup: {
            enabled: Boolean(catchup['enabled']),
            template: typeof catchup['template'] === 'string' ? catchup['template'] : '',
            days: typeof catchup['days'] === 'number' ? catchup['days'] : 1,
          },
        }
      : {}),
    createdAt: typeof value['createdAt'] === 'number' ? value['createdAt'] : Date.now(),
    updatedAt: typeof value['updatedAt'] === 'number' ? value['updatedAt'] : Date.now(),
  };
}

function validateEpgSource(value: unknown): EpgSource | null {
  if (!isRecord(value)) return null;
  if (typeof value['id'] !== 'string' || typeof value['endpoint'] !== 'string') return null;
  return {
    id: value['id'],
    name: typeof value['name'] === 'string' ? value['name'] : '未命名 EPG 源',
    endpoint: value['endpoint'],
    protocol: pick(value['protocol'], EPG_PROTOCOLS, 'auto'),
    matchMode: pick(value['matchMode'], EPG_MATCH_MODES, 'auto'),
    priority: typeof value['priority'] === 'number' ? value['priority'] : 1,
    enabled: value['enabled'] !== false,
    builtin: Boolean(value['builtin']),
    lastProbeAt: typeof value['lastProbeAt'] === 'number' ? value['lastProbeAt'] : null,
    lastError: typeof value['lastError'] === 'string' ? value['lastError'] : null,
    createdAt: typeof value['createdAt'] === 'number' ? value['createdAt'] : Date.now(),
    updatedAt: typeof value['updatedAt'] === 'number' ? value['updatedAt'] : Date.now(),
  };
}

function validateChannelPrefs(value: unknown): ChannelPrefs | null {
  if (!isRecord(value)) return null;
  if (typeof value['liveSourceId'] !== 'string') return null;
  const groups = asArray<unknown>(value['groups']).filter(
    (group): group is ChannelPrefs['groups'][number] =>
      isRecord(group) && typeof group['id'] === 'string' && typeof group['name'] === 'string',
  );
  return {
    liveSourceId: value['liveSourceId'],
    groups: groups.map((group) => ({
      id: group.id,
      name: group.name,
      order: typeof group.order === 'number' ? group.order : 0,
      createdAt: typeof group.createdAt === 'number' ? group.createdAt : Date.now(),
    })),
    assignments: isRecord(value['assignments']) ? (value['assignments'] as Record<string, string>) : {},
    orders: isRecord(value['orders']) ? (value['orders'] as Record<string, string[]>) : {},
    updatedAt: typeof value['updatedAt'] === 'number' ? value['updatedAt'] : Date.now(),
  };
}

function validateReminder(value: unknown): Reminder | null {
  if (!isRecord(value)) return null;
  if (typeof value['id'] !== 'string' || typeof value['liveSourceId'] !== 'string') return null;
  if (typeof value['channelKey'] !== 'string') return null;
  const startAt = typeof value['startAt'] === 'number' ? value['startAt'] : null;
  const notifyAt = typeof value['notifyAt'] === 'number' ? value['notifyAt'] : null;
  if (startAt === null || notifyAt === null) return null;
  return {
    id: value['id'],
    liveSourceId: value['liveSourceId'],
    epgSourceId: typeof value['epgSourceId'] === 'string' ? value['epgSourceId'] : null,
    channelKey: value['channelKey'],
    channelName: typeof value['channelName'] === 'string' ? value['channelName'] : '',
    programmeKey: typeof value['programmeKey'] === 'string' ? value['programmeKey'] : '',
    programmeTitle: typeof value['programmeTitle'] === 'string' ? value['programmeTitle'] : '未命名节目',
    startAt,
    endAt: typeof value['endAt'] === 'number' ? value['endAt'] : startAt,
    leadMinutes: pick(value['leadMinutes'], REMINDER_LEADS, 0),
    notifyAt,
    // 已触发/已取消的终态原样保留，避免换机后重复提醒；过期项由 reconcile 判 missed
    state: pick(value['state'], REMINDER_STATES, 'scheduled'),
    nativeId: typeof value['nativeId'] === 'number' ? value['nativeId'] : 0,
    lastError: null,
    createdAt: typeof value['createdAt'] === 'number' ? value['createdAt'] : Date.now(),
    updatedAt: typeof value['updatedAt'] === 'number' ? value['updatedAt'] : Date.now(),
  };
}

/** 边界秒：非有限数一律按「未标」——脏值和没标过在投影侧该是同一种结果 */
function skipSec(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : null;
}

/**
 * 备份里允许出现的记录来源。`frame_match` 不在其中：那是"某个版本的校准结果"，
 * 属于本机可重算的派生数据（kv `skipcal:`），而不是跨设备通用的季集人工事实。
 * `imported` 与它相反——外部媒体服务器给的那条秒数一旦落进 `skipMarks` 就是这台设备的既有
 * 事实（重算不回来），换设备时必须带上出处。
 */
const SKIP_MARK_SOURCES = ['manual', 'kv_legacy', 'imported'] as const;

/**
 * 片头/片尾标记（schemaVersion 4 起）。
 *
 * 主键按 `showKey + 集号` 重算，不认备份里带来的 id：库里有一条硬不变量
 * （`id === skipMarkIdOf(showKey, episodeNumber)`），照抄外部 id 会让同一集出现两行，
 * 后续写入只覆盖派生键那一行，另一行永远阴在表里。
 */
function validateSkipMark(value: unknown): SkipMarkRecord | null {
  if (!isRecord(value)) return null;
  const showKey = value['showKey'];
  const episodeNumber = value['episodeNumber'];
  if (typeof showKey !== 'string' || !showKey) return null;
  if (typeof episodeNumber !== 'number' || !Number.isFinite(episodeNumber)) return null;
  const now = Date.now();
  const createdAt = typeof value['createdAt'] === 'number' ? value['createdAt'] : now;
  const episode = Math.max(EPISODE_ANY, Math.round(episodeNumber));
  return {
    id: skipMarkIdOf(showKey, episode),
    showKey,
    season: typeof value['season'] === 'number' && Number.isFinite(value['season'])
      ? Math.round(value['season'])
      : null,
    episodeNumber: episode,
    introEndSec: skipSec(value['introEndSec']),
    creditsStartSec: skipSec(value['creditsStartSec']),
    // 0 = 无分母（v7 迁移来的老数据）：投影退化为绝对秒。负数/脏值同样归 0，不猜
    refDurationSec:
      typeof value['refDurationSec'] === 'number' && Number.isFinite(value['refDurationSec'])
        ? Math.max(0, Math.round(value['refDurationSec']))
        : 0,
    originMediaId: typeof value['originMediaId'] === 'string' ? value['originMediaId'] : '',
    // L1 直传用的产物指纹：只有本地下过下来的版本才有，脏值按「没有」处理，宁可退回投影
    originDigest:
      typeof value['originDigest'] === 'string' && value['originDigest']
        ? value['originDigest']
        : null,
    // 学偏置用的线路键：丢了它，导入后这条锚点会被当成「别条线量来的」再平移一次
    originLine:
      typeof value['originLine'] === 'string' && value['originLine'] ? value['originLine'] : null,
    source: pick(value['source'], SKIP_MARK_SOURCES, 'manual'),
    verified: value['verified'] !== false,
    createdAt,
    updatedAt: typeof value['updatedAt'] === 'number' ? value['updatedAt'] : createdAt,
  };
}

/**
 * 逐集逐版本播放进度（schemaVersion 6 起，PL-02 决策 V4）。
 *
 * 两道闸门都为了「导入不会把进度变成噪声」：
 * 1. **只收在线那族**：`local:<fileId>` 与 `dl:<taskId>` 的键是本机随机 id，换到别的设备
 *    指不到任何文件，收下就是让陌生位置冒充本机进度；
 * 2. **主键按字段重算**（同 `validateSkipMark` 的口径）：照抄外部 id 会让同一集出现两行——
 *    一行按派生键被后续写入覆盖，另一行永远阴在表里，而且 `showKey` 也必须跟着重算，
 *    否则手改的备份能把一行进度塞进别的作品的同集候选池。
 *
 * 位置/时长任一不可用即整行丢弃：脏行盖掉本机真实看过的位置，比这一行没进来糟糕得多。
 */
function validatePlaybackProgress(value: unknown): PlaybackProgressRecord | null {
  if (!isRecord(value)) return null;
  if (value['origin'] !== 'web') return null;
  const sourceId = value['sourceId'];
  const mediaId = value['mediaId'];
  const episodeId = value['episodeId'];
  if (typeof sourceId !== 'string' || !sourceId) return null;
  if (typeof mediaId !== 'string' || !mediaId) return null;
  if (typeof episodeId !== 'string' || !episodeId) return null;
  const positionSec = value['positionSec'];
  const durationSec = value['durationSec'];
  if (typeof positionSec !== 'number' || !Number.isFinite(positionSec) || positionSec < 0) return null;
  if (typeof durationSec !== 'number' || !Number.isFinite(durationSec) || durationSec <= 0) return null;
  const title = typeof value['title'] === 'string' && value['title'] ? value['title'] : null;
  // 集号缺失落哨兵而不是丢掉：这一版看到哪仍然有用，只是不再参与同集互借
  const episodeNumber = typeof value['episodeNumber'] === 'number' && Number.isFinite(value['episodeNumber'])
    ? Math.max(EPISODE_ANY, Math.round(value['episodeNumber']))
    : EPISODE_ANY;
  const showRef = showRefOfIdentity({ origin: 'web', sourceId, mediaId, episodeId, episodeNumber, title });
  const createdAt = typeof value['createdAt'] === 'number' && Number.isFinite(value['createdAt']) ? value['createdAt'] : 0;
  const updatedAt = typeof value['updatedAt'] === 'number' && Number.isFinite(value['updatedAt']) ? value['updatedAt'] : createdAt;
  return {
    id: webProgressKeyOf(sourceId, mediaId, episodeId),
    origin: 'web',
    showKey: showRef.showKey,
    season: showRef.season,
    episodeNumber,
    episodeId,
    sourceId,
    mediaId,
    lineId: typeof value['lineId'] === 'string' && value['lineId'] ? value['lineId'] : null,
    // 另两族的键位在 web 行上恒为空：留着读也是空转，且手改进来会让整根移除按别人的根标本机行
    taskId: null,
    fileId: null,
    fileRevision: null,
    rootId: '',
    positionSec,
    durationSec,
    finished: value['finished'] === true,
    rev: typeof value['rev'] === 'number' && Number.isFinite(value['rev']) ? Math.max(0, Math.round(value['rev'])) : 0,
    // 沿用来源会话 id：本机自己的会话 id 是随机值，撞不上，于是导入行对本机而言就是「别处写的」
    sessionId: typeof value['sessionId'] === 'string' ? value['sessionId'] : '',
    title,
    createdAt,
    updatedAt,
  };
}

/**
 * 规范化 JSON（键按字典序、无缩进、丢掉 undefined）——摘要的输入必须是
 * 「同一份内容无论怎么排版都得到同一个串」，否则用户用别的编辑器格式化一下备份就校验不过。
 */
function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item === undefined ? null : item)).join(',')}]`;
  }
  const parts: string[] = [];
  for (const [key, item] of Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    // 与 JSON.stringify 对齐：undefined / 函数不出现在正文里，也就不能进摘要
    if (item === undefined || typeof item === 'function') continue;
    parts.push(`${JSON.stringify(key)}:${canonicalizeJson(item)}`);
  }
  return `{${parts.join(',')}}`;
}

/** 摘要输入：剔除顶层 `digest` 之后的规范化正文 */
export function digestInputOf(raw: Record<string, unknown>): string {
  const rest = { ...raw };
  delete rest.digest;
  return canonicalizeJson(rest);
}

/**
 * 校验备份正文摘要（A6②）。读原文的入口在落库前调用：
 * `parseBackup`（选文件）、`restoreBackup`（版本列表/云端恢复）、云端直接下载导入。
 *
 * 缺字段只告警不拒：v4 及更早的备份根本没有摘要，Web Crypto 不可用的设备导出时也不会硬失败。
 */
export async function verifyBackupDigest(raw: unknown, where: string): Promise<void> {
  if (!isRecord(raw)) return;
  const declared = raw['digest'];
  if (typeof declared !== 'string' || declared.length === 0) {
    logger.warn('备份缺少内容摘要，跳过完整性校验', { where });
    return;
  }
  const actual = await sha256Hex(digestInputOf(raw));
  if (actual !== declared) {
    throw new AppError('E_PARSE', '备份内容摘要不符，文件可能已损坏或被改动，已拒绝导入', {
      detail: `期望 ${declared.slice(0, 12)}…，实得 ${actual.slice(0, 12)}…`,
    });
  }
}

/**
 * 备份正文文本 → 归一化文档（BK-03 批次 E）。
 *
 * 主线程与 Worker 走的是这一条链，不是两份实现：解析顺序（空文件 → JSON.parse →
 * 摘要 → 归一化）一旦分叉，同一份备份就会因"从哪个线程读进来"而得到不同结论。
 * A6②：摘要先判，损坏的文件不能走到落库那步才发现少了一半。
 */
export async function parseBackupText(text: string): Promise<BackupFile> {
  if (text.trim().length === 0) {
    throw new AppError('E_INVALID_INPUT', '备份文件为空');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new AppError('E_PARSE', '备份文件格式不支持', { cause: e });
  }
  await verifyBackupDigest(raw, 'file');
  return normalizeBackupFile(raw);
}

/** 取备份文件正文：读盘失败要说清是「读不到」，不是「格式不支持」 */
async function readBackupFileText(file: File): Promise<string> {
  try {
    return await file.text();
  } catch (e) {
    throw new AppError('E_PARSE', undefined, { detail: '无法读取备份文件', cause: e });
  }
}

export interface ParseBackupFileOptions {
  /**
   * 走流式路径的体积门槛（字节）。基准与用例用它强制某一臂：传 0 必走分块，
   * 传 `Infinity` 必走一次性读取。生产调用不给，用 {@link BACKUP_STREAM_MIN_BYTES}——
   * 那个数现在是不可达值，即**默认走一次性读正文**（分块臂的实测代价见该文件头）。
   */
  minStreamBytes?: number;
  /** 一次补块的字节数，默认 {@link BACKUP_STREAM_CHUNK_BYTES} */
  chunkBytes?: number;
}

/**
 * 备份文件 → 归一化文档。BK-03 第 5 条的分块臂挂在这里，但门槛默认不可达（一次性读正文），
 * 因为 2026-12-11 的三臂基准量到分块既慢又更吃内存——细节见 `backupStream.ts` 文件头。
 *
 * 选路只看两件事：体积够不够（小文件分块是净亏损）与这个 `File` 能不能分块读。
 * 两条臂共用 `parseBackupText` 的尾部（摘要 → 归一化），所以「从哪个线程、按哪条路读进来」
 * 不会改变对同一份备份的结论。
 *
 * 交回一次性读取的两种情形，代价不同：
 * - 扫描器看不懂（{@link BackupStreamFallback}）：本来就该由 `JSON.parse` 定性，重读一遍是正解；
 * - 摘要不符：**流式臂里要重读**。宁可多付一遍成本，也不能把「我的解析与 V8 有一格不同」
 *   报成「文件被改动过」——这句报错会让用户丢掉一份好备份。真被改动的文件两条臂都不放行。
 *
 * 其余错误（版本过新、结构不合规）照抛，回落只会把同一个错再算一遍。
 */
export async function parseBackupFile(file: File, opts: ParseBackupFileOptions = {}): Promise<BackupFile> {
  const min = opts.minStreamBytes ?? BACKUP_STREAM_MIN_BYTES;
  if (Number.isFinite(min) && file.size >= min && canStreamFile(file)) {
    try {
      const raw = await readJsonStream(byteSourceOf(file), opts.chunkBytes ?? BACKUP_STREAM_CHUNK_BYTES);
      await verifyBackupDigest(raw, 'file');
      return normalizeBackupFile(raw);
    } catch (e) {
      const retryable =
        e instanceof BackupStreamFallback || (e instanceof AppError && e.code === 'E_PARSE');
      if (!retryable) throw e;
      logger.debug('备份流式解析交回一次性读取', e);
    }
  }
  return parseBackupText(await readBackupFileText(file));
}

function validateSubscription(value: unknown): Subscription | null {
  if (!isRecord(value)) return null;
  if (typeof value['id'] !== 'string' || typeof value['key'] !== 'string') return null;
  return {
    id: value['id'],
    key: value['key'],
    url: typeof value['url'] === 'string' ? value['url'] : null,
    fileName: typeof value['fileName'] === 'string' ? value['fileName'] : null,
    name: typeof value['name'] === 'string' && value['name'].trim() ? value['name'] : null,
    createdAt: typeof value['createdAt'] === 'number' ? value['createdAt'] : Date.now(),
    updatedAt: typeof value['updatedAt'] === 'number' ? value['updatedAt'] : Date.now(),
  };
}

/** 校验并规范化备份文件结构（不发 IO） */
export function normalizeBackupFile(raw: unknown): BackupFile {
  return normalizeBackupFileWithStats(raw).file;
}

/** 归一化的产物：规范化文档 + 被丢弃的行数（BK-03 批次 C，需求 ③） */
export interface BackupNormalizeResult {
  file: BackupFile;
  /**
   * 各段里「带在备份中但没被收下」的行数：结构不合校验、kv 键不在白名单都算。
   *
   * 这些行此前是**静默消失**的——用户看到「已导入」与实际写进去的条数对不上，
   * 而无从知道少了哪一段。恢复报告把它念成一个数，明细在 `steps` 里。
   */
  droppedRows: number;
}

export function normalizeBackupFileWithStats(raw: unknown): BackupNormalizeResult {
  if (!isRecord(raw)) {
    throw new AppError('E_PARSE', '备份文件格式不支持');
  }
  const schemaVersion = raw['schemaVersion'];
  if (typeof schemaVersion !== 'number' || !Number.isFinite(schemaVersion)) {
    throw new AppError('E_VERSION_UNSUPPORTED', '备份文件缺少版本信息');
  }
  if (schemaVersion > BACKUP_SCHEMA_VERSION) {
    throw new AppError('E_VERSION_UNSUPPORTED', '备份版本不支持，请升级 App');
  }
  // BK-02 决策 U7：只带本地片库的备份（用户把「片库用户数据」单独搬一台机器）也是合法文档，
  // 原来「三样全缺就判格式不支持」会把这种文件挡在门口。仍要求至少有一样是数组/对象形状，
  // 免得一个 `{}` 或纯文本被当成备份导进来。
  const hasLocalLibrary = isRecord(raw['localLibrary']);
  // HI-02：只带片单的文档同理合法——片单是纯结构数据，不需要任何别的域陪它
  const hasCollections = isRecord(raw['collections']);
  if (
    !Array.isArray(raw['sources']) &&
    !Array.isArray(raw['favorites']) &&
    !Array.isArray(raw['history']) &&
    !hasLocalLibrary &&
    !hasCollections
  ) {
    throw new AppError('E_PARSE', '备份文件格式不支持');
  }
  // 只归一化一次：这一节在全量口径下是万级行，跑两遍就是把校验开销翻倍付在预览+导入两条链上
  const localLibrary = normalizeLocalLibrary(raw['localLibrary']);
  const collections = normalizeCollections(raw['collections']);

  let droppedRows = 0;
  /** 收下一段并计数：少掉的那几行不是异常，但必须报得出数 */
  const pick = <T>(input: unknown, validate: (value: unknown) => T | null): T[] => {
    const list = asArray<unknown>(input);
    const out = list.map(validate).filter((value): value is T => value !== null);
    droppedRows += list.length - out.length;
    return out;
  };
  const kvEntry = (entry: unknown): KvBackupEntry | null => {
    // 导入侧同样过白名单：备份 JSON 是外部输入，照单全收的话
    // 手改的 kvEntries 就能写 app-settings / backup-encryption-key 这类敏感键
    if (!isRecord(entry) || typeof entry['key'] !== 'string') return null;
    const key = entry['key'];
    if (!isBackupKvKey(key) || entry['value'] === undefined) return null;
    return { key, value: entry['value'] };
  };

  const file: BackupFile = {
    schemaVersion,
    appVersion: typeof raw['appVersion'] === 'string' ? raw['appVersion'] : '未知版本',
    exportedAt: typeof raw['exportedAt'] === 'number' ? raw['exportedAt'] : Date.now(),
    sources: pick(raw['sources'], validateSource),
    favorites: pick(raw['favorites'], validateFavorite),
    history: pick(raw['history'], validateHistory),
    settings: isRecord(raw['settings']) ? (raw['settings'] as unknown as BackupFile['settings']) : null,
    downloads: pick(raw['downloads'], validateDownloadMeta),
    lives: pick(raw['lives'], validateLive),
    epgSources: pick(raw['epgSources'], validateEpgSource),
    channelPrefs: pick(raw['channelPrefs'], validateChannelPrefs),
    reminders: pick(raw['reminders'], validateReminder),
    kvEntries: pick(raw['kvEntries'], kvEntry),
    skipMarks: pick(raw['skipMarks'], validateSkipMark),
    subscriptions: pick(raw['subscriptions'], validateSubscription),
    playbackProgress: pick(raw['playbackProgress'], validatePlaybackProgress),
    // 摘要原样带过去（`verifyBackupDigest` 已在读原文的入口算过，这里不重复校验）
    ...(typeof raw['digest'] === 'string' ? { digest: raw['digest'] } : {}),
    // BK-02：v6 及更早没有这一节 → 归一化后是 `undefined`，下游一律按「没带本地数据」处理。
    // 归一化本身就把 `uri` / `fileId` / `workId` 那类本机字段挡在外面（见 backupLocalLibrary）。
    ...(localLibrary ? { localLibrary } : {}),
    // HI-02：v7 及更早同理没有片单节。归一化会把条目里那些指不到本机的线索清成 `null`
    ...(collections ? { collections } : {}),
  };
  // 计数必须在 `file` 之后读：`pick` 是在上面那段字面量求值时才累加的
  if (collections && isRecord(raw['collections'])) {
    // HI-02 把「上限截断不静默丢」的账留给调用方，这里就是那个调用方
    const inCollections = asArray<unknown>(raw['collections']['collections']);
    const inItems = asArray<unknown>(raw['collections']['items']);
    droppedRows +=
      Math.max(0, inCollections.length - collections.collections.length) +
      Math.max(0, inItems.length - collections.items.length);
  }
  return { file, droppedRows };
}
