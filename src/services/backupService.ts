/**
 * 备份服务（API-13）
 *
 * - 导出：`schemaVersion = 8`（v7 起含本地片库快照，v8 起含片单域），默认脱敏 `auth.password` / `auth.token`；
 * - 导入：校验 `schemaVersion`（缺失/过高 → `E_VERSION_UNSUPPORTED`），
 *   单事务写 sources/favorites/history + 直播域四表 + skipMarks + subscriptions + playbackProgress + collections/collectionItems + 设置 + 用户数据 kv，失败全回滚。
 *
 * 直播域（v2）：`lives` / `epgSources` / `channelPrefs` / `reminders` 一并备份——
 * 这四张表是换机后最难手工重建的数据（订阅地址、分组排序、节目提醒）。
 * v1 备份不含这些字段，归一化为空数组后按"只导入携带的表"处理。
 * `epgSources` 的内置源在 overwrite 下**不清空**：它由 DB 迁移一次性种入，
 * 清掉后迁移不会重跑，EPG 会永久失去默认源。
 *
 * 设置（v3 起全量）：此前导出整个 `AppSettings` 却只恢复 8 个键，
 * 云备份配置、网盘画质、弹幕、定时备份、搜索预算等一律"备份里有、恢复后没了"。
 * 现按 `SETTINGS_RESTORE_KEYS` 全量回落，只把 `schemaVersion`/`updatedAt` 让给设置服务自己维护。
 *
 * 用户数据 kv（v3）：`import-records` 与 `danmakuLikes:*`、`skipmark:*` 这类散装键走 `kvEntries`，
 * 白名单在导出与导入两侧都生效——否则一份手改的备份就能覆盖 `app-settings`
 * 或 `backup-encryption-key`，把恢复变成写入通道。
 *
 * 片头/片尾标记（v4）：`skipMarks` 表整表随备份走（换机后不必重标，也不需要联网）。
 * 同时保留 `skipmark:*` 这些 kv 原行：恢复到未升 v8 的版本时只有它们读得到。
 *
 * `downloads`（FR-40 / CHG-04）：备份**包含下载任务元数据**，但不含视频文件与
 * blob 内容，且剔除 `sink`/`filePath`/`blobKey` 三个"指向本机存储"的字段
 * （`BackupFile.downloads` 的 `Omit<...>` 即此意）。导入时**不恢复**下载任务：
 * 元数据脱离了视频文件与源缓存后无法续传，恢复只会造出死任务；`BackupImportReport.downloads`
 * 仅表示"备份文件中携带的下载任务条数"，UI 不展示为"已恢复"。
 *
 * 订阅实体（v5）：`subscriptions` 表整表随备份走。此前只搬源，源上的 `subscriptionId` 有了
 * 但订阅名称与拉取地址没了——恢复后订阅页整片回退成主机名，CHG-19 存的名称白丢。
 *
 * 逐版本播放进度（v6，PL-02 决策 V4）：`playbackProgress` 里**只有 `origin === 'web'` 那族**
 * 随备份走。版本键是 `local:<fileId>` / `dl:<taskId>` / `web:<source>:<media>:<episode>` 三族，
 * 前两族的主键是本机随机 id（fileId 由扫描生成、taskId 由下载生成），换台设备指不到任何文件，
 * 带过去只会让陌生位置冒充本机进度。覆盖模式因此**也不整表清空**：本机那两族没参与导入。
 *
 * 本地片库用户数据（v7，BK-02）：`localLibrary` 节点带的是「便携键 + 用户数据」，
 * 里面**没有任何本机身份**（`uri` / SAF `documentId` / `rootId` / `fileId` / `workId` 一律不出门）。
 * 导入只落 `relinkItems` 暂存表，正式表一条不动——恢复那一刻用户还没授权目录，
 * 写进去的行没有能指向的本机事实。授权并重关联之后由 `backupRelinkService` 重放（决策 U6/U8）。
 *
 * 片单域（v8，HI-02 决策 D2/D5）：`collections` 节点带片单本体与条目。条目绑的是作品根标题，
 * 跨设备天然成立，所以单名、条目、备注、手动序、加入时间**照搬即恢复**；会失效的只有条目里那格
 * 起播线索——在线族（`sourceId`/`mediaId`）随订阅与源一起走，有效；本地族与下载族的 id 是本机派生的，
 * 导出时剥掉，本地族另留一个便携锚点（`localRef`），导入侧标 `pendingRelink` 并摊一条重关联暂存行，
 * 用户授权目录后线索由文件行现算回来。下载任务不随备份恢复（见 `BackupFile.downloads`），
 * 所以那族线索直接放弃：宁可少一个起播按钮，不能给一个会播错片的按钮。
 *
 * 正文摘要（v5）：`digest` 是剔除本字段后规范化 JSON 的 SHA-256，读原文的两条入口
 * （`parseBackup` 文件导入、`restoreBackup` 恢复记录）都在解析后、落库前校验，不符即拒——
 * 截断、改动、传输损坏不该静默变成"恢复成功但数据少了"。缺字段只告警（v4 及更早的备份、
 * 以及摘要生成时 Web Crypto 不可用的设备）。加密备份的摘要算在内层明文上，解出来照样校验。
 *
 * 导入前快照（v5）：每次导入自动把当前库（**不含明文凭据**）写进 kv `backup-pre-import`，
 * 覆盖导入失手时可以一键退回导入前。只留最新一份，超过 7 天视为过期直接丢弃。
 */
import { toRaw } from 'vue';

import { withTx } from '@/db/index';
import { STORE_NAMES } from '@/db/schema';
import { channelPrefsRepo } from '@/db/repositories/channelPrefsRepo';
import { collectionItemRepo } from '@/db/repositories/collectionItemRepo';
import { collectionRepo } from '@/db/repositories/collectionRepo';
import { downloadRepo } from '@/db/repositories/downloadRepo';
import { epgSourceRepo } from '@/db/repositories/epgSourceRepo';
import { favoriteRepo } from '@/db/repositories/favoriteRepo';
import { historyRepo } from '@/db/repositories/historyRepo';
import {
  isBackupKvKey,
  KV_KEY_BACKUP_ENCRYPTION_KEY,
  KV_KEY_BACKUP_INDEX,
  KV_KEY_BACKUP_PRE_IMPORT,
  KV_KEY_RELINK_SESSION,
  KV_PREFIX_BACKUP_FILE,
  relinkJournalKeyOf,
  relinkStatsKeyOf,
} from '@/db/kvKeys';
import { relinkItemRepo } from '@/db/repositories/relinkItemRepo';
import {
  buildRelinkItems,
  collectLocalLibrary,
  collectionItemRelinkable,
  normalizeLocalLibrary,
  summarizeLocalLibrary,
} from '@/services/backupLocalLibrary';
import {
  collectCollections,
  normalizeCollections,
} from '@/services/backupCollections';
import { collectionItemIdOf, collectionItemKeyOf } from '@/services/collectionService';
import { kvRepo } from '@/db/repositories/kvRepo';
import { liveRepo } from '@/db/repositories/liveRepo';
import { playbackProgressRepo } from '@/db/repositories/playbackProgressRepo';
import { reminderRepo } from '@/db/repositories/reminderRepo';
import { skipMarkRepo } from '@/db/repositories/skipMarkRepo';
import { sourceRepo } from '@/db/repositories/sourceRepo';
import { subscriptionRepo } from '@/db/repositories/subscriptionRepo';
import { skipMarkService } from '@/services/skipMarkService';
import { EPISODE_ANY, skipMarkIdOf } from '@/services/skipProjection';
import {
  listExportableProgress,
  showRefOfIdentity,
  webProgressKeyOf,
} from '@/services/playbackProgressService';
import { reminderService } from '@/services/reminderService';
import { settingsService, settingsForBackup } from '@/services/settingsService';
import { resetDanmakuLikeCache } from '@/services/danmakuLikeService';
import { rebuild as rebuildWorkHistory } from '@/services/workHistoryService';
import {
  base64ToBytes,
  bytesToBase64,
  createVerifier,
  decryptBackupText,
  deriveKey,
  exportKeyToBase64,
  generateSalt,
  importKeyFromBase64,
  encryptBackupText,
  sha256Hex,
  validatePassword,
  verifyPassword,
} from '@/services/backupEncryption';
import { WebDAVClient } from '@/services/webdavService';
import { appEvents } from '@/services/events';
import {
  APP_VERSION,
  BACKUP_SCHEMA_VERSION,
  HISTORY_MAX,
  KV_KEY_SKIPMARK_PREFIX,
  RELINK_MAX_ITEMS,
} from '@/shared/constants';
import { AppError, toAppError } from '@/shared/errors';
import { logger } from '@/shared/logger';
import { countRedactedSpans, redactExt, redactHeaders, stripSensitiveQuery } from '@/shared/redact';
import { formatDateStamp } from '@/shared/time';
import { Share } from '@capacitor/share';
import { isNative } from '@/shared/platform';
import { deleteFile, readTextFile, toShareUrl, writeTextFile } from '@/native/fs';
import type {
  AppSettings,
  BackupCollectionItemNode,
  BackupDiff,
  BackupDiffRow,
  BackupFile,
  BackupImportReport,
  BackupMode,
  BackupRecord,
  BackupSettings,
  BackupSnapshotInfo,
  BackupSource,
  ChannelPrefs,
  CollectionItemRecord,
  DeepPartial,
  DownloadTask,
  EpgSource,
  FavoriteRecord,
  HistoryRecord,
  KvBackupEntry,
  LiveRecord,
  PlaybackProgressRecord,
  Reminder,
  SkipMarkRecord,
  Source,
  Subscription,
} from '@/types';

export interface BackupService {
  exportData(opts: { includeCredentials: boolean }): Promise<Blob>;
  exportToFile(opts: { includeCredentials: boolean; fileName?: string }): Promise<{ path: string | null; fileName: string }>;
  parseBackup(file: File): Promise<BackupFile>;
  /** A6③：导入前差异预览（新增/覆盖/删除按集合给数字，不落库） */
  previewImport(backup: BackupFile, mode: BackupMode): Promise<BackupDiff>;
  importData(
    backup: BackupFile,
    mode: BackupMode,
    opts?: { skipSnapshot?: boolean; snapshotReason?: string },
  ): Promise<BackupImportReport>;
  /** A6④：当前保留的导入前快照（过期/无快照为 null） */
  getPreImportSnapshot(): Promise<BackupSnapshotInfo | null>;
  /** A6④：回退到导入前快照（覆盖式恢复，不含明文凭据） */
  restorePreImportSnapshot(): Promise<BackupImportReport>;
  /** A6④：丢弃导入前快照 */
  discardPreImportSnapshot(): Promise<void>;
  /** EXT-05：备份版本列表（按时间倒序） */
  listBackups(): Promise<BackupRecord[]>;
  /** EXT-05：执行一次受管理备份（含加密、版本保留） */
  runBackup(opts: RunBackupOptions): Promise<RunBackupResult>;
  /** EXT-05：删除某条备份（文件 + 索引） */
  deleteBackup(recordId: string): Promise<void>;
  /** EXT-05：读取备份原文（本地 / WebDAV），加密文件返回外壳 JSON */
  readBackupText(record: BackupRecord): Promise<string>;
  /** EXT-05：恢复某条备份（加密文件必须提供密码） */
  restoreBackup(recordId: string, opts: { password?: string; mode: BackupMode }): Promise<BackupImportReport>;
}

/* ================= EXT-05 phase1：版本保留 / 定时 / 加密 ================= */

/** 受管理备份目录（原生文件系统 Data 目录下） */
export const BACKUP_DIR = 'backups';

export const BACKUP_RETENTION_DEFAULT = 5;
export const BACKUP_RETENTION_MIN = 1;
export const BACKUP_RETENTION_MAX = 20;
/** 受管理备份文件名：`backup_YYYYMMDD_HHmmss.json|.enc` */
export const MANAGED_BACKUP_NAME = /^backup_\d{8}_\d{6}\.(json|enc)$/;

export interface RunBackupOptions {
  /** 手动 / 定时 */
  source: BackupSource;
  /** 是否包含明文凭据（与既有导出语义一致，默认否） */
  includeCredentials?: boolean;
  /** 写本机（默认 true） */
  local?: boolean;
  /** 上传 WebDAV（默认 false；需已配置） */
  webdav?: boolean;
  /** 测试注入的时间戳 */
  now?: number;
}

export interface RunBackupResult {
  records: BackupRecord[];
  /** 被版本保留清掉的记录 */
  pruned: BackupRecord[];
  encrypted: boolean;
}

export function defaultBackupSettings(): BackupSettings {
  return {
    scheduleMode: 'off',
    scheduleHour: 3,
    scheduleWeekday: 1,
    retentionCount: BACKUP_RETENTION_DEFAULT,
    encryptionEnabled: false,
    encryptionSalt: null,
    encryptionVerifier: null,
    lastScheduledAt: null,
    lastBackupAt: null,
    lastError: null,
    // BK-02 决策 U2：默认「只带被引用的文件」，全量索引是显式选项
    localFullIndexEnabled: false,
  };
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 生成受管理备份文件名（本地时区） */
export function backupFileNameOf(timestamp: number, encrypted: boolean): string {
  const d = new Date(timestamp);
  const date = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
  const time = `${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
  return `backup_${date}_${time}.${encrypted ? 'enc' : 'json'}`;
}

/** 从文件名反解时间戳；非受管理文件名返回 null */
export function timestampFromBackupName(name: string): number | null {
  const match = /^backup_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})\.(json|enc)$/.exec(name);
  if (!match) return null;
  const [, y, mo, d, h, mi, s] = match;
  const ts = new Date(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(h),
    Number(mi),
    Number(s),
  ).getTime();
  return Number.isFinite(ts) ? ts : null;
}

/** 是否受管理命名（版本保留只清理这类文件，绝不碰旧的手动导出文件） */
export function isManagedBackupName(name: string): boolean {
  return MANAGED_BACKUP_NAME.test(name);
}

/**
 * 版本保留计算（纯函数）：同位置按时间倒序保留最近 `keep` 条，其余进入 `removed`。
 * `keep` 越界时收敛到 [1, 20]。
 */
export function pruneBackupRecords(
  records: BackupRecord[],
  keep: number,
  location?: BackupRecord['location'],
): { kept: BackupRecord[]; removed: BackupRecord[] } {
  const limit = Math.min(
    BACKUP_RETENTION_MAX,
    Math.max(BACKUP_RETENTION_MIN, Math.floor(Number(keep) || BACKUP_RETENTION_DEFAULT)),
  );
  const scoped = location ? records.filter((r) => r.location === location) : records;
  const sorted = [...scoped].sort((a, b) => b.timestamp - a.timestamp);
  const keptIds = new Set(sorted.slice(0, limit).map((r) => r.id));
  const kept: BackupRecord[] = [];
  const removed: BackupRecord[] = [];
  for (const record of records) {
    if (location && record.location !== location) {
      kept.push(record);
      continue;
    }
    if (keptIds.has(record.id)) kept.push(record);
    else removed.push(record);
  }
  return { kept, removed };
}

function normalizeRecord(value: unknown): BackupRecord | null {
  if (!isRecord(value)) return null;
  if (typeof value['id'] !== 'string' || typeof value['path'] !== 'string') return null;
  if (typeof value['timestamp'] !== 'number' || !Number.isFinite(value['timestamp'])) return null;
  const source: BackupSource = value['source'] === 'scheduled' ? 'scheduled' : 'manual';
  const location: BackupRecord['location'] = value['location'] === 'webdav' ? 'webdav' : 'local';
  return {
    id: value['id'],
    timestamp: value['timestamp'],
    size: typeof value['size'] === 'number' && Number.isFinite(value['size']) ? value['size'] : 0,
    source,
    encrypted: Boolean(value['encrypted']),
    path: value['path'],
    location,
    fileName:
      typeof value['fileName'] === 'string'
        ? value['fileName']
        : value['path'].split('/').pop() ?? value['path'],
  };
}

let indexQueue: Promise<unknown> = Promise.resolve();

/** 串行化备份索引读改写，避免手动与定时备份同时落库互相覆盖 */
function withIndexLock<T>(task: () => Promise<T>): Promise<T> {
  const run = indexQueue.then(task, task);
  indexQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function readIndex(): Promise<BackupRecord[]> {
  const raw = await kvRepo.get<unknown>(KV_KEY_BACKUP_INDEX);
  if (!Array.isArray(raw)) return [];
  return raw
    .map(normalizeRecord)
    .filter((value): value is BackupRecord => value !== null)
    .sort((a, b) => b.timestamp - a.timestamp);
}

async function writeIndex(records: BackupRecord[]): Promise<void> {
  const sorted = [...records].sort((a, b) => b.timestamp - a.timestamp);
  await kvRepo.set(KV_KEY_BACKUP_INDEX, sorted);
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function localKvKeyOf(record: BackupRecord): string {
  return `${KV_PREFIX_BACKUP_FILE}${record.id}`;
}

/* ---------- 加密密钥缓存（不落密码明文） ---------- */

let cachedKey: CryptoKey | null = null;

/** 取本机缓存的加密密钥（没有则返回 null） */
export async function ensureBackupEncryptionKey(): Promise<CryptoKey | null> {
  if (cachedKey) return cachedKey;
  const stored = await kvRepo.get<string>(KV_KEY_BACKUP_ENCRYPTION_KEY);
  if (typeof stored !== 'string' || stored.length === 0) return null;
  try {
    cachedKey = await importKeyFromBase64(stored);
    return cachedKey;
  } catch (e) {
    logger.warn('备份加密密钥缓存读取失败', e);
    return null;
  }
}

/**
 * 局部更新备份设置。
 *
 * `AppSettings.backup` 在 `DeepPartial` 下不展开（字段含 `null` 联合），故这里显式
 * "读当前 → 合并 → 整体写回"，避免把 `Partial<BackupSettings>` 直接塞进 update。
 */
async function updateBackupSettings(patch: Partial<BackupSettings>): Promise<BackupSettings> {
  const current = (await settingsService.get()).backup ?? defaultBackupSettings();
  const next: BackupSettings = { ...current, ...patch };
  await settingsService.update({ backup: next });
  return next;
}

/** 设置/变更加密密码：派生密钥 → 缓存 → 落 salt + 校验块（密码本身不落盘） */
export async function setupBackupEncryption(password: string): Promise<void> {
  validatePassword(password);
  const salt = generateSalt();
  const key = await deriveKey(password, salt, undefined, true);
  const [verifier, keyB64] = await Promise.all([createVerifier(key), exportKeyToBase64(key)]);
  await kvRepo.set(KV_KEY_BACKUP_ENCRYPTION_KEY, keyB64);
  cachedKey = key;
  await updateBackupSettings({
    encryptionEnabled: true,
    encryptionSalt: bytesToBase64(salt),
    encryptionVerifier: verifier,
  });
}

/** 关闭加密：清缓存与 salt/校验块（已生成的 .enc 文件仍可用原密码恢复） */
export async function disableBackupEncryption(): Promise<void> {
  cachedKey = null;
  await kvRepo.delete(KV_KEY_BACKUP_ENCRYPTION_KEY);
  await updateBackupSettings({ encryptionEnabled: false, encryptionSalt: null, encryptionVerifier: null });
}

/** 校验输入的密码是否与已保存的加密设置一致 */
export async function verifyBackupEncryptionPassword(password: string): Promise<boolean> {
  const settings = await settingsService.get();
  const backup = settings.backup ?? defaultBackupSettings();
  if (!backup.encryptionSalt || !backup.encryptionVerifier) return false;
  return verifyPassword(password, backup.encryptionSalt, backup.encryptionVerifier);
}

/** 测试辅助：清空内存中的密钥缓存 */
export function __resetBackupKeyCache(): void {
  cachedKey = null;
}

/* ---------- 存储读写（本地 / WebDAV） ---------- */

function requireWebdavClient(settings: Awaited<ReturnType<typeof settingsService.get>>): WebDAVClient {
  const webdav = settings.webdav;
  if (!webdav || !webdav.serverUrl || !webdav.username || !webdav.password) {
    throw new AppError('E_INVALID_STATE', '尚未配置 WebDAV，无法使用云端备份');
  }
  return new WebDAVClient({
    serverUrl: webdav.serverUrl,
    username: webdav.username,
    password: webdav.password,
    backupPath: webdav.backupPath || '/PeanutMov/backups',
  });
}

async function persistLocal(record: BackupRecord, text: string): Promise<void> {
  if (isNative()) {
    await writeTextFile(record.path, text);
    return;
  }
  // Web：无原生文件系统，正文留在 kv（仍在 IndexedDB 内，语义与"本机备份"一致）
  await kvRepo.set(localKvKeyOf(record), text);
}

async function removeLocal(record: BackupRecord): Promise<void> {
  if (isNative()) {
    await deleteFile(record.path);
    return;
  }
  await kvRepo.delete(localKvKeyOf(record));
}

/**
 * 执行一次受管理备份（EXT-05）。
 *
 * 顺序：收集载荷 →（可选）加密 → 写本机 / 上传 WebDAV → 更新索引 →
 * 按 `retentionCount` 清理旧版本（按位置分别保留）。任一步失败都抛错，
 * 不写半条索引记录（失败信息由调用方决定是否落到 `lastError`）。
 */
/**
 * OPT-19：以远端目录的**实际内容**再做一次保留收敛。
 *
 * `pruneBackupRecords` 只看本机 KV 索引：换设备、重装或索引被清之后，服务器上那批
 * `backup_*.json` 就成了没人认领的孤儿——「保留 N 份」形同虚设，目录只增不减。
 * 这里按文件名反解时间戳，保留最新 N 份；只认 `isManagedBackupName` 命中的命名，
 * 用户手动放的文件一律不碰。列目录失败（离线 / 无权限 / 目录不存在）整轮跳过：
 * 宁可不删，也不能凭一份不完整的清单做删除决定。
 */
async function pruneRemoteBackups(
  settings: Awaited<ReturnType<typeof settingsService.get>>,
  keep: number,
): Promise<number> {
  const remoteDir = (settings.webdav?.backupPath || '/PeanutMov/backups').replace(/\/+$/, '');
  const limit = Math.min(
    BACKUP_RETENTION_MAX,
    Math.max(BACKUP_RETENTION_MIN, Math.floor(Number(keep) || BACKUP_RETENTION_DEFAULT)),
  );
  try {
    const client = requireWebdavClient(settings);
    const managed: Array<{ name: string; timestamp: number }> = [];
    for (const entry of await client.listDirectory(remoteDir)) {
      if (entry.isDirectory || !isManagedBackupName(entry.name)) continue;
      const timestamp = timestampFromBackupName(entry.name);
      if (timestamp !== null) managed.push({ name: entry.name, timestamp });
    }
    const stale = managed.sort((a, b) => b.timestamp - a.timestamp).slice(limit);
    for (const record of stale) {
      await client.deleteFile(`${remoteDir}/${record.name}`);
    }
    return stale.length;
  } catch (e) {
    logger.warn('远端备份保留收敛跳过', { error: String(e) });
    return 0;
  }
}

async function runBackupImpl(opts: RunBackupOptions): Promise<RunBackupResult> {
  const settings = await settingsService.get();
  const backupSettings = settings.backup ?? defaultBackupSettings();
  const timestamp = opts.now ?? Date.now();
  const encrypted = Boolean(backupSettings.encryptionEnabled);

  let text = await serializeBackup(await collectBackup(Boolean(opts.includeCredentials)));
  if (encrypted) {
    const key = await ensureBackupEncryptionKey();
    if (!key) throw new AppError('E_INVALID_STATE', '加密密钥不可用，请重新设置备份密码');
    text = await encryptBackupText(text, {
      key,
      salt: backupSettings.encryptionSalt ? saltOf(backupSettings.encryptionSalt) : undefined,
    });
  }

  const fileName = backupFileNameOf(timestamp, encrypted);
  const size = byteLength(text);
  const recordBase = {
    id: `${timestamp}-${opts.source}-${encrypted ? 'enc' : 'json'}`,
    timestamp,
    size,
    source: opts.source,
    encrypted,
  } as const;

  const created: BackupRecord[] = [];
  const wantLocal = opts.local !== false;
  const wantWebdav = opts.webdav === true;

  if (wantLocal) {
    const record: BackupRecord = {
      ...recordBase,
      path: `${BACKUP_DIR}/${fileName}`,
      location: 'local',
      fileName,
    };
    await persistLocal(record, text);
    created.push(record);
  }

  if (wantWebdav) {
    const client = requireWebdavClient(settings);
    const remoteDir = settings.webdav?.backupPath || '/PeanutMov/backups';
    const remotePath = `${remoteDir.replace(/\/+$/, '')}/${fileName}`;
    await client.ensureDirectory(remoteDir);
    await client.uploadFile(remotePath, text, 'application/json');
    created.push({
      ...recordBase,
      path: remotePath,
      location: 'webdav',
      fileName,
    });
  }

  const pruned = await withIndexLock(async () => {
    let index = await readIndex();
    index = [...created, ...index.filter((r) => !created.some((c) => c.id === r.id))];
    const removed: BackupRecord[] = [];
    for (const location of ['local', 'webdav'] as const) {
      const result = pruneBackupRecords(index, backupSettings.retentionCount, location);
      index = result.kept;
      removed.push(...result.removed);
    }
    await writeIndex(index);
    return removed;
  });

  // 清理动作是"尽力而为"：单个文件删除失败不阻断本次备份成功
  for (const record of pruned) {
    try {
      if (record.location === 'local') await removeLocal(record);
      else await requireWebdavClient(settings).deleteFile(record.path);
    } catch (e) {
      logger.warn('旧版本备份清理失败', { path: record.path, error: String(e) });
    }
  }

  // OPT-19：索引之外的远端残包同样按份数收口
  if (wantWebdav) await pruneRemoteBackups(settings, backupSettings.retentionCount);

  const patch: Partial<BackupSettings> = { lastBackupAt: timestamp, lastError: null };
  if (opts.source === 'scheduled') patch.lastScheduledAt = timestamp;
  await updateBackupSettings(patch);

  return { records: created, pruned, encrypted };
}

/** settings 里存的 salt 是 base64；坏数据不应让备份整体失败（回落到新随机 salt） */
function saltOf(value: string): Uint8Array {
  try {
    return base64ToBytes(value);
  } catch {
    return generateSalt();
  }
}


/**
 * 不含凭据导出时的源脱敏。
 *
 * A4（2026-12-01）前只清 `auth.password/token`，于是两类凭据照旧进明文备份：
 * `headers`（用户给 WebDAV/Jellyfin 配的 Authorization、Cookie）与 `ext` 顶层
 * 同名键（网盘源常带 `cookie`/`token`）。口径与下载元数据一致，按**键名**命中剔除，
 * 名单与实现都在 `@/shared/redact`（A7③ 外提，日志侧共用同一份）。
 *
 * 已知边界：订阅若把 cookie 塞进 `ext.initExt` 的 JSON 字符串内部，这里不动——
 * 该串是原样下发给爬虫的载荷，重写它的键序/格式会影响爬虫初始化，风险大于收益。
 */
function redactSource(source: Source): Source {
  return {
    ...source,
    auth: {
      ...source.auth,
      password: null,
      token: null,
    },
    headers: redactHeaders(source.headers ?? {}),
    ext: redactExt(source.ext),
  };
}

/**
 * A4 已知边界的可见化：算出这份备份里「按键名剔不掉」的凭据形态有几处。
 *
 * 上面那条 `redactSource` 按**键名**工作，够不到 `ext.initExt` 这类 JSON 字符串**内部**的
 * `"cookie":"…"`——真机 12-02 一份「不含凭据」的备份里命中 8 处。这些串不能清洗：爬虫侧
 * `JSON.parse(ext)` 原样解释它，重写键序或格式会把能用的源改坏。既然清不掉，就在导出页
 * 与导入预览里把处数摆出来，让用户分享前看得见，而不是在注释里知道。
 *
 * 判定复用 `@/shared/redact` 的文本级口径（`countRedactedSpans`）：日志里会被打码的这里才算数，
 * 两处不会各自漂移。
 */
export interface EmbeddedCredentialReport {
  /** 命中的处数（跨条目累计），0 = 没有内嵌凭据 */
  spans: number;
  /** 命中的条目标题（最多 3 条，界面用来举例） */
  names: string[];
}

/** 界面/预览可传入的最小形状（整份 `BackupFile` 与现读的源表都结构兼容） */
export interface CredentialScanInput {
  sources: Array<Pick<Source, 'name' | 'id' | 'ext' | 'baseUrl'>>;
  subscriptions: Array<{ name?: string | null; key?: string | null; url?: string | null }>;
}

/** 递归收字符串载荷；深度上限防住手改过的畸形 ext，非字符串叶子直接忽略 */
function collectStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 8) return;
  if (typeof value === 'string') {
    if (value) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, depth + 1);
    return;
  }
  if (isRecord(value)) {
    for (const nested of Object.values(value)) collectStrings(nested, out, depth + 1);
  }
}

/**
 * 源里会原样导出的载荷串：`ext` 的每个字符串（含 `initExt`）加上 `baseUrl`。
 *
 * `baseUrl` 也算在内是因为源地址没走 `stripSensitiveQuery`（那条只作用于下载直链、直播地址与
 * EPG 端点），订阅若把 `?token=` 留在根地址里，它就是第二处够不着的地方。
 */
function sourcePayloads(source: Pick<Source, 'ext' | 'baseUrl'>): string[] {
  const out: string[] = [];
  collectStrings(source.ext, out);
  if (source.baseUrl) out.push(source.baseUrl);
  return out;
}

/** 对一份已归一化的备份扫描（导入预览用，不碰当前库） */
export function scanBackupCredentials(input: CredentialScanInput): EmbeddedCredentialReport {
  const entries: Array<{ label: string; payloads: string[] }> = [
    ...input.sources.map((source) => ({
      label: source.name || source.id,
      payloads: sourcePayloads(source),
    })),
    ...input.subscriptions.map((sub) => ({
      label: sub.name || sub.key || '未命名订阅',
      payloads: sub.url ? [sub.url] : [],
    })),
  ];
  let spans = 0;
  const names: string[] = [];
  for (const entry of entries) {
    let hit = 0;
    for (const text of entry.payloads) hit += countRedactedSpans(text);
    if (hit === 0) continue;
    spans += hit;
    if (names.length < 3) names.push(entry.label);
  }
  return { spans, names };
}

/**
 * 按「不含凭据」的导出口径现算一次（导出页提示用）。
 *
 * 只读源表与订阅表并套上 `redactSource`，不建整份备份：界面要的是「现在这样导出会带出几处」，
 * 这条既准又不用把历史/收藏全读一遍。
 */
export async function scanExportCredentials(): Promise<EmbeddedCredentialReport> {
  const [sourceList, subscriptionList] = await Promise.all([sourceRepo.list(), subscriptionRepo.list()]);
  return scanBackupCredentials({
    sources: sourceList.map(redactSource),
    subscriptions: subscriptionList.map((sub) => ({ name: sub.name, key: sub.key, url: sub.url })),
  });
}

/**
 * 把扫描结果说成界面上一句可核对的话；没有命中回 `null`（界面不出这句话，而不是出一句「0 处」）。
 *
 * 文案与判定放在服务侧而不是模板里：这条数字的唯一用途就是让用户分享前能核对，
 * 写在模板字符串里就没人能测它到底说没说清。
 */
export function describeEmbeddedCredentials(scan: EmbeddedCredentialReport | null): string | null {
  if (!scan || scan.spans === 0) return null;
  const who = scan.names.length ? `（${scan.names.join('、')}）` : '';
  return `源配置里有 ${scan.spans} 处内嵌在字符串里的凭据${who}：脱敏只按键名剔除，够不到这类内嵌 cookie，`
    + '未勾选也会明文写入备份。分享前请先在源编辑里清掉，或改用加密备份。';
}

/**
 * 设置里的机密：WebDAV 密码 + 加密盐/校验串。
 *
 * 此前导出无条件带上整个 `AppSettings`，"不含凭据"只作用于源与直播地址，
 * WebDAV 密码其实一直躺在备份明文里；v3 开始恢复设置后这层泄露会真正生效，
 * 所以按 `includeCredentials` 一并脱敏。校验串是口令的 PBKDF2 派生物，
 * 拿到备份即可离线爆破，同样只在"包含凭据"时导出。
 */
function redactSettings(settings: AppSettings): AppSettings {
  const next: AppSettings = { ...settings };
  if (next.webdav) next.webdav = { ...next.webdav, password: '' };
  if (next.backup) {
    next.backup = { ...next.backup, encryptionSalt: null, encryptionVerifier: null };
  }
  return next;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

/**
 * 下载任务 → 备份元数据。
 *
 * - 剔除 `sink`/`filePath`/`blobKey`（指向本机存储，换机无意义且可能泄漏路径）；
 * - `includeCredentials=false` 时额外剔除凭据类 header 与 URL query（播放直链常带 token）。
 */
function toDownloadMeta(task: DownloadTask, includeCredentials: boolean): BackupDownloadMeta {
  // 解构 + rest 即"按黑名单剔除"：三个本机存储字段被丢掉，其余全属元数据
  const { sink, filePath, blobKey, ...meta } = task;
  void sink;
  void filePath;
  void blobKey;
  return {
    ...meta,
    // 瞬时速度对备份无意义（导入不恢复任务），统一落 0，避免把运行时噪声写进文件
    speedBps: 0,
    url: includeCredentials ? meta.url : stripSensitiveQuery(meta.url),
    headers: includeCredentials ? meta.headers : redactHeaders(meta.headers ?? {}),
  };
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
function digestInputOf(raw: Record<string, unknown>): string {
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

/** 备份正文序列化：先算摘要再落到顶层字段（失败不阻断导出，退化成"无摘要"备份） */
async function serializeBackup(payload: BackupFile): Promise<string> {
  let digest: string | null = null;
  try {
    digest = await sha256Hex(digestInputOf({ ...payload }));
  } catch (e) {
    logger.warn('备份摘要生成失败，本次导出不带摘要', e);
  }
  return JSON.stringify(digest ? { ...payload, digest } : payload, null, 2);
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

  return {
    schemaVersion,
    appVersion: typeof raw['appVersion'] === 'string' ? raw['appVersion'] : '未知版本',
    exportedAt: typeof raw['exportedAt'] === 'number' ? raw['exportedAt'] : Date.now(),
    sources: asArray<unknown>(raw['sources'])
      .map(validateSource)
      .filter((value): value is Source => value !== null),
    favorites: asArray<unknown>(raw['favorites'])
      .map(validateFavorite)
      .filter((value): value is FavoriteRecord => value !== null),
    history: asArray<unknown>(raw['history'])
      .map(validateHistory)
      .filter((value): value is HistoryRecord => value !== null),
    settings: isRecord(raw['settings']) ? (raw['settings'] as unknown as BackupFile['settings']) : null,
    downloads: asArray<unknown>(raw['downloads'])
      .map(validateDownloadMeta)
      .filter((value): value is BackupDownloadMeta => value !== null),
    lives: asArray<unknown>(raw['lives'])
      .map(validateLive)
      .filter((value): value is LiveRecord => value !== null),
    epgSources: asArray<unknown>(raw['epgSources'])
      .map(validateEpgSource)
      .filter((value): value is EpgSource => value !== null),
    channelPrefs: asArray<unknown>(raw['channelPrefs'])
      .map(validateChannelPrefs)
      .filter((value): value is ChannelPrefs => value !== null),
    reminders: asArray<unknown>(raw['reminders'])
      .map(validateReminder)
      .filter((value): value is Reminder => value !== null),
    // 导入侧同样过白名单：备份 JSON 是外部输入，照单全收的话
    // 手改的 kvEntries 就能写 app-settings / backup-encryption-key 这类敏感键
    kvEntries: asArray<unknown>(raw['kvEntries'])
      .map((entry): KvBackupEntry | null => {
        if (!isRecord(entry) || typeof entry['key'] !== 'string') return null;
        const key = entry['key'];
        if (!isBackupKvKey(key) || entry['value'] === undefined) return null;
        return { key, value: entry['value'] };
      })
      .filter((value): value is KvBackupEntry => value !== null),
    skipMarks: asArray<unknown>(raw['skipMarks'])
      .map(validateSkipMark)
      .filter((value): value is SkipMarkRecord => value !== null),
    subscriptions: asArray<unknown>(raw['subscriptions'])
      .map(validateSubscription)
      .filter((value): value is Subscription => value !== null),
    playbackProgress: asArray<unknown>(raw['playbackProgress'])
      .map(validatePlaybackProgress)
      .filter((value): value is PlaybackProgressRecord => value !== null),
    // 摘要原样带过去（`verifyBackupDigest` 已在读原文的入口算过，这里不重复校验）
    ...(typeof raw['digest'] === 'string' ? { digest: raw['digest'] } : {}),
    // BK-02：v6 及更早没有这一节 → 归一化后是 `undefined`，下游一律按「没带本地数据」处理。
    // 归一化本身就把 `uri` / `fileId` / `workId` 那类本机字段挡在外面（见 backupLocalLibrary）。
    ...(localLibrary ? { localLibrary } : {}),
    // HI-02：v7 及更早同理没有片单节。归一化会把条目里那些指不到本机的线索清成 `null`
    ...(collections ? { collections } : {}),
  };
}

/**
 * 备份里的设置 → `settingsService.update` 的补丁。
 *
 * 全量回落：此前这里是手写的 8 个键，云备份地址、网盘画质、弹幕、定时备份与加密
 * 配置、搜索预算等一律"备份里有、恢复后没了"。只有两个字段让给设置服务自己维护：
 * `schemaVersion`（update 显式拒绝外部修改）与 `updatedAt`（写入时重新打时间戳）。
 */
const SETTINGS_SERVICE_OWNED_KEYS = ['schemaVersion', 'updatedAt'] as const;

function settingsRestorePatch(settings: AppSettings): DeepPartial<AppSettings> {
  const patch: Record<string, unknown> = { ...settings };
  for (const key of SETTINGS_SERVICE_OWNED_KEYS) delete patch[key];
  return patch as DeepPartial<AppSettings>;
}

/** 一次事务读全量 kv，按白名单挑出要备份的条目 */
async function collectKvEntries(): Promise<KvBackupEntry[]> {
  const records = await withTx(['kv'], 'readonly', async (tx) =>
    tx.objectStore(STORE_NAMES.kv).getAll(),
  );
  const picked: KvBackupEntry[] = [];
  for (const record of records as Array<{ key?: unknown; value?: unknown } | undefined>) {
    if (!record || typeof record.key !== 'string' || !isBackupKvKey(record.key)) continue;
    if (record.value === undefined || record.value === null) continue;
    picked.push({ key: record.key, value: record.value });
  }
  return picked;
}

/**
 * 生成备份载荷。
 *
 * 下载任务只导出**元数据**（FR-40："下载任务元数据…不含视频文件与 Blob"）：
 * 从 `downloads` 表读全量任务，剥离 `sink`/`filePath`/`blobKey` 后写入；
 * 不读 `blobs` 表，故备份体积与已下载视频大小无关。
 */
async function collectBackup(includeCredentials: boolean): Promise<BackupFile> {
  const [
    sources,
    favorites,
    history,
    settings,
    downloads,
    lives,
    epgSources,
    channelPrefs,
    reminders,
    kvEntries,
    skipMarks,
    subscriptions,
    playbackProgress,
    collections,
  ] = await Promise.all([
    sourceRepo.list(),
    favoriteRepo.listByCreated(),
    historyRepo.listAll(HISTORY_MAX),
    settingsService.get(),
    downloadRepo.listAll(),
    liveRepo.list(),
    epgSourceRepo.list(),
    channelPrefsRepo.list(),
    reminderRepo.list(),
    collectKvEntries(),
    skipMarkRepo.list(),
    subscriptionRepo.list(),
    // PL-02 决策 V4：过滤（只留 `origin === 'web'`）在服务层做，本层不再判族
    listExportableProgress(),
    // HI-02：片单域快照。与本地片库共用同一份根列表口径（`addedAt` 升序）算根序号，
    // 所以必须在同一次导出里读，不能拿上一轮的缓存
    collectCollections(),
  ]);

  // BK-02：本地片库的可移植快照。单独一趟读，因为它要复用上面已经拿到的设置项，
  // 且内部是一串按根的点查/流扫——塞进上面那个 Promise.all 只会让两条链的开销混在一起看不见
  const localLibrary = await collectLocalLibrary({
    fullIndex: settings.backup?.localFullIndexEnabled === true,
  });

  return {
    schemaVersion: BACKUP_SCHEMA_VERSION,
    appVersion: APP_VERSION,
    exportedAt: Date.now(),
    sources: includeCredentials ? sources : sources.map(redactSource),
    favorites,
    history,
    // sanitize 顺带剔掉废弃字段，旧备份不会把已删设置带回新库
    settings: includeCredentials ? settingsForBackup(settings) : redactSettings(settingsForBackup(settings)),
    downloads: downloads.map((task) => toDownloadMeta(task, includeCredentials)),
    // 直播源地址常带 token，与下载直链同一套脱敏口径
    lives: includeCredentials ? lives : lives.map((live) => ({ ...live, url: stripSensitiveQuery(live.url) })),
    epgSources: includeCredentials
      ? epgSources
      : epgSources.map((source) => ({ ...source, endpoint: stripSensitiveQuery(source.endpoint) })),
    channelPrefs,
    reminders,
    kvEntries,
    skipMarks,
    subscriptions,
    playbackProgress,
    // 没有本地根 = 这台机器没用过本地片库，节点整个不写，而不是写一个空壳让预览念「0 条待重关联」
    ...(localLibrary ? { localLibrary } : {}),
    // 片单同理：没用过片单就不写这一节，「没带」与「带了一张都没有」是两回事（覆盖模式下后者会清空）
    ...(collections ? { collections } : {}),
  };
}

/* ---------- HI-02：片单域入库 ---------- */

/**
 * 备份条目 → 库内主键。与写侧共用 `collectionService` 那两个算子，
 * 预览数出来的键、导入写下去的行、重关联回查的那一条才是同一行（主键即去重）。
 */
function backupItemIdOf(node: BackupCollectionItemNode): string {
  return collectionItemIdOf(node.collectionId, collectionItemKeyOf(node));
}

/**
 * 备份条目 → 库内行。`nav` 只有在线族留得下来（归一化时已把本地/下载族的 id 清空），
 * `pendingRelink` 由调用方按「这份快照能不能把它接回来」判定，不是一律标上等用户处理。
 */
function toCollectionItemRecord(node: BackupCollectionItemNode, pendingRelink: boolean): CollectionItemRecord {
  return {
    id: backupItemIdOf(node),
    collectionId: node.collectionId,
    root: node.root,
    fallbackKey: node.fallbackKey,
    title: node.title,
    posterUrl: node.posterUrl,
    type: node.type,
    year: node.year,
    note: node.note,
    nav: node.nav,
    sourceIds: [...node.sourceIds],
    pendingRelink,
    sortOrder: node.sortOrder,
    addedAt: node.addedAt,
    updatedAt: node.updatedAt,
  };
}

/* ---------- A6④：导入前自动快照 ---------- */

/** 快照有效期：超过 7 天不再算"可回退"，读到时即丢弃 */
export const BACKUP_PRE_IMPORT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface PreImportSnapshot {
  createdAt: number;
  reason: string;
  text: string;
}

/** 导入前留一份当前库（**不含明文凭据**）；失败只记日志，不能挡住导入本身 */
async function capturePreImportSnapshot(reason: string): Promise<boolean> {
  try {
    const text = await serializeBackup(await collectBackup(false));
    await kvRepo.set(KV_KEY_BACKUP_PRE_IMPORT, {
      createdAt: Date.now(),
      reason,
      text,
    });
    return true;
  } catch (e) {
    logger.warn('导入前快照失败，导入照常执行', e);
    return false;
  }
}

async function readPreImportSnapshot(): Promise<PreImportSnapshot | null> {
  const stored = await kvRepo.get<PreImportSnapshot>(KV_KEY_BACKUP_PRE_IMPORT);
  if (!stored || typeof stored.text !== 'string' || stored.text.length === 0) return null;
  if (typeof stored.createdAt !== 'number' || Date.now() - stored.createdAt > BACKUP_PRE_IMPORT_TTL_MS) {
    // 超期即删：界面上写着"可回退"却回退到半年前，比没有更糟
    await kvRepo.delete(KV_KEY_BACKUP_PRE_IMPORT).catch(() => undefined);
    return null;
  }
  return stored;
}

/* ---------- A6③：导入差异预览 ---------- */

/** 单集合的差异：按主键比，`removed` 只在覆盖模式下有意义 */
function diffRow(label: string, incomingKeys: string[], existingKeys: string[]): BackupDiffRow {
  const incoming = new Set(incomingKeys);
  const existing = new Set(existingKeys);
  let added = 0;
  let overwritten = 0;
  for (const key of incoming) {
    if (existing.has(key)) overwritten += 1;
    else added += 1;
  }
  let removed = 0;
  for (const key of existing) {
    if (!incoming.has(key)) removed += 1;
  }
  return { label, added, overwritten, removed };
}

/** 进度两族（观看历史 / 逐版本续播）专用的差异行 — HI-03 批次 B */
function diffProgressRow(
  label: string,
  incoming: Array<{ id: string; updatedAt: number }>,
  existing: Array<{ id: string; updatedAt: number }>,
  merge: boolean,
): BackupDiffRow {
  const localStamp = new Map(existing.map((row) => [row.id, row.updatedAt]));
  const incomingIds = new Set(incoming.map((row) => row.id));
  let added = 0;
  let overwritten = 0;
  let kept = 0;
  for (const row of incoming) {
    const local = localStamp.get(row.id);
    if (local === undefined) {
      added += 1;
      continue;
    }
    // 合并模式是新者胜：备份那行更旧就整行丢弃，预览必须说「保留」而不是「覆盖」
    if (merge && local > row.updatedAt) kept += 1;
    else overwritten += 1;
  }
  let removed = 0;
  if (!merge) {
    for (const row of existing) if (!incomingIds.has(row.id)) removed += 1;
  }
  const diff: BackupDiffRow = { label, added, overwritten, removed };
  if (kept > 0) diff.kept = kept;
  return diff;
}

export const backupService: BackupService = {
  async exportData(opts: { includeCredentials: boolean }): Promise<Blob> {    const payload = await collectBackup(opts.includeCredentials);
    return new Blob([await serializeBackup(payload)], { type: 'application/json' });
  },

  async exportToFile(opts: {
    includeCredentials: boolean;
    fileName?: string;
  }): Promise<{ path: string | null; fileName: string }> {
    const fileName = opts.fileName ?? `peanutmov-backup-${formatDateStamp()}.json`;
    const blob = await this.exportData({ includeCredentials: opts.includeCredentials });
    const text = await blob.text();

    if (!isNative()) {
      return { path: null, fileName };
    }

    const path = `backup/${fileName}`;
    try {
      await writeTextFile(path, text);
    } catch (e) {
      logger.warn('备份导出到文件失败', e);
      throw toAppError(e, 'E_FILE_MISSING');
    }
    try {
      await Share.share({ title: 'PeanutMov 备份', url: await toShareUrl(path) });
    } catch (e) {
      /**
       * 分享失败不能改写「文件已导出」这个事实：用户在系统面板按返回是常态（真机一轮
       * logcat 里命中 3 次取消），而 `backup/peanutmov-backup-*.json` 早已写成功。
       */
      logger.debug('备份分享未完成（被取消或插件不可用）', { fileName, error: String(e) });
    }
    return { path, fileName };
  },

  async parseBackup(file: File): Promise<BackupFile> {
    if (file.size === 0) throw new AppError('E_INVALID_INPUT', '备份文件为空');
    let text: string;
    try {
      text = await file.text();
    } catch (e) {
      throw new AppError('E_PARSE', undefined, { detail: '无法读取备份文件', cause: e });
    }
    if (text.trim().length === 0) throw new AppError('E_INVALID_INPUT', '备份文件为空');
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (e) {
      throw new AppError('E_PARSE', '备份文件格式不支持', { cause: e });
    }
    // A6②：摘要先判，损坏的文件不能走到落库那步才发现少了一半
    await verifyBackupDigest(raw, 'file');
    return normalizeBackupFile(raw);
  },

  async previewImport(backup: BackupFile, mode: BackupMode): Promise<BackupDiff> {
    const normalized = normalizeBackupFile(backup);
    const [
      sources,
      favorites,
      history,
      lives,
      epgSources,
      channelPrefs,
      reminders,
      skipMarks,
      subscriptions,
      localProgress,
      localCollections,
      localCollectionItems,
    ] = await Promise.all([
      sourceRepo.list(),
      favoriteRepo.listAll(),
      historyRepo.listAllRaw(),
      liveRepo.list(),
      epgSourceRepo.list(),
      channelPrefsRepo.list(),
      reminderRepo.list(),
      skipMarkRepo.list(),
      subscriptionRepo.list(),
      // 只比在线那族：本机另两族的行根本不会进备份，算进「删除」就是虚报
      playbackProgressRepo.listExportable().then((rows) => rows.filter((r) => r.origin === 'web')),
      // 备份没带片单时下面两行也不参与比较——不带 = 不动本机片单，虚报一片「删除」比少一列更糟
      collectionRepo.list(),
      collectionItemRepo.listAll(),
    ]);
    const rows: BackupDiffRow[] = [
      diffRow('媒体源', normalized.sources.map((s) => s.id), sources.map((s) => s.id)),
      diffRow('收藏', normalized.favorites.map((f) => f.id), favorites.map((f) => f.id)),
      diffProgressRow('观看历史', normalized.history, history, mode === 'merge'),
      diffRow('订阅', normalized.subscriptions.map((s) => s.id), subscriptions.map((s) => s.id)),
      diffRow('直播源', normalized.lives.map((l) => l.id), lives.map((l) => l.id)),
      // 内置 EPG 源每台设备都有、覆盖模式下也不会被清掉：算进「删除」是虚报，
      // 算进「新增」同样是虚报（备份正文里带着它），所以两侧一起摘掉。
      diffRow(
        'EPG 源',
        normalized.epgSources.filter((e) => !e.builtin).map((e) => e.id),
        epgSources.filter((e) => !e.builtin).map((e) => e.id),
      ),
      diffRow(
        '频道分组',
        normalized.channelPrefs.map((p) => p.liveSourceId),
        channelPrefs.map((p) => p.liveSourceId),
      ),
      diffRow('节目提醒', normalized.reminders.map((r) => r.id), reminders.map((r) => r.id)),
      diffRow('片头/片尾标记', normalized.skipMarks.map((m) => m.id), skipMarks.map((m) => m.id)),
      diffProgressRow('逐版本续播', normalized.playbackProgress, localProgress, mode === 'merge'),
      // HI-02：只在备份**带了**片单时参与比较。没带 = 这一轮不动本机片单，
      // 按空数组比较会把满库念成「全部删除」，那是预览里最恶劣的一种虚报
      ...(normalized.collections
        ? [
          diffRow(
            '片单',
            normalized.collections.collections.map((row) => row.id),
            localCollections.map((row) => row.id),
          ),
          diffRow(
            '片单条目',
            normalized.collections.items.map(backupItemIdOf),
            localCollectionItems.map((row) => row.id),
          ),
        ]
        : []),
    ];
    // BK-02：本地片库不进上面任何一行——它写的不是正式表，是暂存表。
    // 与 `importData` 用同一套判定（`buildRelinkItems` 的截断口径），预览才不会虚报条数。
    const localLibrarySummary = normalized.localLibrary
      ? summarizeLocalLibrary(normalized.localLibrary)
      : null;
    if (localLibrarySummary) {
      const total =
        localLibrarySummary.roots +
        localLibrarySummary.files +
        localLibrarySummary.works +
        localLibrarySummary.parseOverrides +
        localLibrarySummary.posterOverrides +
        localLibrarySummary.workMetadata +
        localLibrarySummary.progress +
        localLibrarySummary.kv;
      rows.push({
        label: '本地片库（待重关联）',
        added: Math.min(RELINK_MAX_ITEMS, total),
        overwritten: 0,
        removed: 0,
      });
    }
    // HI-02：片单条目的起播线索走同一条重关联链路（暂存行同批写入）。单列一行才念得出
    // 「片单里有几条要接回本机文件」——混进上面那行会让用户以为少掉的那些是本地片库的事。
    // 判据与 `importData` 完全一致（锚点依赖的根必须在快照里），否则预览与报告对不上账
    const pendingCollectionItems = (normalized.collections?.items ?? []).filter(
      (node) => collectionItemRelinkable(node, normalized.localLibrary),
    ).length;
    if (pendingCollectionItems > 0) {
      rows.push({
        label: '片单条目（待重关联）',
        added: pendingCollectionItems,
        overwritten: 0,
        removed: 0,
      });
    }
    // 合并模式一条都不删——覆盖是两种模式在预览里的主要区别；进度两族另有一格 `kept`
    // （新者胜，见 `diffProgressRow`），所以这里只补其余集合。
    if (mode === 'merge') {
      for (const row of rows) row.removed = 0;
    }
    const added = rows.reduce((sum, row) => sum + row.added, 0);
    const overwritten = rows.reduce((sum, row) => sum + row.overwritten, 0);
    const removed = rows.reduce((sum, row) => sum + row.removed, 0);
    return {
      // `kept` 不参与「有没有变化」：那些行根本不会被写，但它们是本机更新的进度，
      // 藏起来会让用户以为「这次导入把历史全盖了」——只在有值时让该行留在表里。
      rows: rows.filter((row) => row.added + row.overwritten + row.removed + (row.kept ?? 0) > 0),
      added,
      overwritten,
      removed,
      // 三份差都为 0 才算"没变化"：空备份覆盖满库是 added=0 但 removed>0，说"完全一致"是骗人
      empty: added + overwritten + removed === 0,
      localLibrary: localLibrarySummary,
    };
  },

  async importData(
    backup: BackupFile,
    mode: BackupMode,
    opts?: { skipSnapshot?: boolean; snapshotReason?: string },
  ): Promise<BackupImportReport> {
    // 克隆边界：调用方把备份塞进 Vue 的 `ref` 时拿到的是 reactive 代理，`put` 会抛
    // `DataCloneError`（真机上「本地文件导入」整条就是这么死的）。`normalizeBackupFile`
    // 只做一层浅拷贝，嵌套的 `headers` / `mediaSnapshot` 仍是代理，所以在入口处一次性脱壳。
    const normalized = normalizeBackupFile(toRaw(backup));
    const now = Date.now();

    const sources = normalized.sources.map((source) => ({
      ...source,
      updatedAt: now,
    }));
    const favorites = normalized.favorites.map((record) => ({ ...record }));
    const history = normalized.history.slice(0, HISTORY_MAX).map((record) => ({ ...record }));

    // A6④：先把当前库留一份快照再动手——覆盖导入是唯一不可逆的操作。
    //        回退快照本身不能再留（`skipSnapshot`），否则一次失手就把唯一的救命副本换成坏状态
    const snapshotTaken = opts?.skipSnapshot
      ? false
      : await capturePreImportSnapshot(
          opts?.snapshotReason ?? (mode === 'overwrite' ? '覆盖导入' : '合并导入'),
        );

    // HI-03 批次 B：合并模式下「本机更新、备份更旧」的行数，两张进度表各自累加。
    //        声明必须在事务外——`withTx` 的回调只负责写，报告在下面组装，回调里的局部量传不出去。
    let keptHistory = 0;
    let keptProgress = 0;

    // HI-02：片单域三个写入计数（同样是「真落库多少」而不是「备份带了多少」——
    //        合并模式的新者胜会让这两个数不同，念成备份条数就是虚报恢复量）。
    //        声明在事务外：`withTx` 回调里的局部量传不出去。
    let collectionsRestored = 0;
    let collectionItemsRestored = 0;
    let collectionItemsPending = 0;

    // BK-02（决策 U6）：一次导入 = 一个重关联会话。会话 id 在事务外生成，
    // 因为它只是这一批暂存行的批次号，不参与任何库内判定；写进 kv 让重关联页刷新后还认得它。
    const relinkSessionId = `rs-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const relinkItems = normalized.localLibrary
      ? buildRelinkItems(normalized.localLibrary, relinkSessionId, now, normalized.collections)
      : { items: [], dropped: 0 };
    // 上一次导入的暂存会话（若有）。在事务外读：事务里再开一个自读事务就是 REV-01 那条禁令。
    // 清它是因为「重关联」天然是最近一批事——留着上批只会让报告页把两次导入混着数。
    const prevRelinkSession = relinkItems.items.length > 0
      ? await kvRepo.get<string>(KV_KEY_RELINK_SESSION)
      : null;

    try {
      await withTx(
        [
          'sources',
          'favorites',
          'history',
          'lives',
          'epgSources',
          'channelPrefs',
          'reminders',
          'skipMarks',
          'subscriptions',
          'playbackProgress',
          'collections',
          'collectionItems',
          'relinkItems',
          'kv',
        ],
        'readwrite',
        async (tx) => {
          if (mode === 'overwrite') {
            await tx.objectStore('sources').clear();
            await favoriteRepo.clear(tx);
            await historyRepo.clear(tx);
            await tx.objectStore(STORE_NAMES.lives).clear();
            await tx.objectStore(STORE_NAMES.channelPrefs).clear();
            await tx.objectStore(STORE_NAMES.reminders).clear();
            // 标记整表清空：`skipMarks` 是本应用私有数据，没有内置项要保留（EPG 那种例外不适用）
            await skipMarkRepo.clear(tx);
            // 订阅同理：备份里的订阅就是全部订阅，留着旧的会让订阅页多出没了源的空条目
            await tx.objectStore(STORE_NAMES.subscriptions).clear();
            // HI-02：片单**只在备份带了这一节时**才清空。没带 = 这份备份不负责片单（v7 及更早全是这种），
            // 清掉等于拿一份旧备份抹掉用户手工攒的单——与本地域「不带就不动」同一条口径
            if (normalized.collections) {
              // 先清条目再清单体：同一事务内两步，中途抛错整体回滚，不会留下没了本体只剩条目的孤儿
              await collectionItemRepo.clear(tx);
              await collectionRepo.clear(tx);
            }
            // 播放进度**不能整表清空**（决策 V4）：本机本地/下载那两族的版本键根本不在备份里，
            // 清掉等于让「覆盖导入」顺手删掉没参与导入的数据。只清在线那族。
            await playbackProgressRepo.deleteByOrigin('web', tx);
            // 内置 EPG 源由 DB 迁移一次性种入，清空后不会重建 → 只清用户源
            const epgStore = tx.objectStore(STORE_NAMES.epgSources);
            const existingEpg = await epgStore.getAll();
            for (const record of existingEpg) {
              if (!record.builtin) await epgStore.delete(record.id);
            }
            // kv 只清"备份负责的那几个键"：整表清空会连 app-settings、
            // backup-index、backup-encryption-key 一起抹掉，属于自我损坏
            const kvStore = tx.objectStore(STORE_NAMES.kv);
            const existingKvKeys = (await kvStore.getAllKeys()) as string[];
            for (const key of existingKvKeys) {
              if (isBackupKvKey(key)) await kvStore.delete(key);
            }
          }
          const sourceStore = tx.objectStore('sources');
          for (const source of sources) await sourceStore.put(source);
          await favoriteRepo.saveMany(favorites, tx);
          // 必须传 tx：historyRepo 自开事务会让外层事务在 await 期间自动提交（REV-01）
          // HI-03 批次 B（决策 V2）：合并模式逐行「新者胜」，备份里更旧的那行丢进去不覆盖；
          // 覆盖模式仍走 `saveMany`——那条链路的语义就是「备份即事实」（决策 U2），
          // 导入前快照与回退（A6④）都依赖它「写进去的一定是备份那份」。
          if (mode === 'merge') keptHistory = await historyRepo.saveManyNewestWins(history, tx);
          else await historyRepo.saveMany(history, tx);

          // 直播域四表同样只走外层 tx，禁止调用会自开事务的 repo 方法
          const liveStore = tx.objectStore(STORE_NAMES.lives);
          for (const record of normalized.lives) await liveStore.put(record);
          const epgStore = tx.objectStore(STORE_NAMES.epgSources);
          for (const record of normalized.epgSources) await epgStore.put(record);
          const prefsStore = tx.objectStore(STORE_NAMES.channelPrefs);
          for (const record of normalized.channelPrefs) await prefsStore.put(record);
          const reminderStore = tx.objectStore(STORE_NAMES.reminders);
          for (const record of normalized.reminders) await reminderStore.put(record);
          // 片头/片尾标记：id 已在归一化时按 `showKey + 集号` 重算，不会与库内既有键打架
          await skipMarkRepo.saveMany(normalized.skipMarks, tx);
          // 订阅实体（v5）：主键就是 `stableId('sub', key)`，备份原样带上即可
          const subStore = tx.objectStore(STORE_NAMES.subscriptions);
          for (const record of normalized.subscriptions) await subStore.put(record);
          // 逐版本进度（v6）：键已在归一化时按 `sourceId + mediaId + episodeId` 重算，
          // 不会与库内既有键打架；两条分支都含超限淘汰（同 skipMarks 的口径）
          if (mode === 'merge') keptProgress = await playbackProgressRepo.saveManyGuarded(normalized.playbackProgress, tx);
          else await playbackProgressRepo.saveMany(normalized.playbackProgress, tx);
          // 散装用户数据（订阅导入记录、弹幕点赞分桶）——键已在归一化时过白名单
          const kvStore = tx.objectStore(STORE_NAMES.kv);
          for (const entry of normalized.kvEntries) {
            await kvStore.put({ key: entry.key, value: entry.value, updatedAt: now });
          }
          /* ---- 片单域（HI-02 批次 C，备份 v8） ---- */
          if (normalized.collections) {
            // 覆盖模式下上一段已清空，本机现况必然是空集，不必再整表读一遍
            const prevCollections = mode === 'overwrite'
              ? new Map<string, number>()
              : new Map((await collectionRepo.list(tx)).map((row) => [row.id, row.updatedAt]));
            const prevItems = mode === 'overwrite'
              ? new Map<string, number>()
              : new Map((await collectionItemRepo.listAll(tx)).map((row) => [row.id, row.updatedAt]));
            for (const node of normalized.collections.collections) {
              const prev = prevCollections.get(node.id);
              // 合并模式新者胜（决策 U2 的同一把尺）：本机改名/写备注更晚就留着本机的，
              // 备份不该把这次导入之前用户刚改的那句话盖回旧版
              if (prev !== undefined && prev > node.updatedAt) continue;
              await collectionRepo.save({ ...node }, tx);
              collectionsRestored += 1;
            }
            for (const node of normalized.collections.items) {
              const id = backupItemIdOf(node);
              const prev = prevItems.get(id);
              if (prev !== undefined && prev > node.updatedAt) continue;
              // 待重关联的判据是「锚点依赖的那个根在这份快照里」，不是「有没有锚点」：
              // 根不在就永远配不上，标 pending 等于挂一条消不掉的告警
              const pending = collectionItemRelinkable(node, normalized.localLibrary);
              await collectionItemRepo.save(toCollectionItemRecord(node, pending), tx);
              collectionItemsRestored += 1;
              if (pending) collectionItemsPending += 1;
            }
          }
          // BK-02（决策 U6）：本地片库只落**暂存表**，一条都不进 `localFiles` / `playbackProgress`。
          // 恢复这一刻用户还没授权目录，正式表那些行没有能指向的本机身份，插进去就是死行。
          // 覆盖模式同样不清本地域——清的是整张暂存表（上一批待重关联的事已经被这份备份取代）。
          if (prevRelinkSession) {
            await relinkItemRepo.deleteBySession(prevRelinkSession, tx);
            // 上一批的匹配台账与写回留痕一起删：会话号是随机的，换批之后没人再能按这个号读回它们，
            // 留着就是 kv 里只增不减的死行（12-10 模拟器上连着导入三次就攒下三份）。
            await kvStore.delete(relinkStatsKeyOf(prevRelinkSession));
            await kvStore.delete(relinkJournalKeyOf(prevRelinkSession));
          }
          if (mode === 'overwrite') await relinkItemRepo.clearPending(tx);
          if (relinkItems.items.length > 0) {
            await relinkItemRepo.saveMany(relinkItems.items, tx);
            // 必须走同一个 kvStore：`kvRepo.set` 会自开事务，外层事务在 await 期间就提交了（REV-01）
            await kvStore.put({ key: KV_KEY_RELINK_SESSION, value: relinkSessionId, updatedAt: now });
          }
        },
      );
    } catch (e) {
      throw toAppError(e, 'E_DB');
    }

    if (normalized.kvEntries.length > 0) {
      // 点赞分桶有模块级内存缓存，不清掉的话本次会话看过的集读不到刚落库的数据
      resetDanmakuLikeCache();
    }

    const legacySkipKeys = normalized.kvEntries.filter((entry) =>
      entry.key.startsWith(KV_KEY_SKIPMARK_PREFIX),
    ).length;
    if (normalized.skipMarks.length > 0 || legacySkipKeys > 0) {
      // 标记槽位（作品键 + 已解析区间）是模块级缓存，不重置的话本轮会话仍是导入前的区间
      skipMarkService.resetCache();
      // v3 及更早的备份只有 `skipmark:*` kv 行、没有 skipMarks 表：就地补一次幂等搬表，
      // 否则刚恢复的标记要等下次启动才生效
      await skipMarkService
        .migrateLegacyKvMarks()
        .catch((e: unknown) => logger.warn('导入后片头/片尾标记搬表失败', e));
    }

    let settingsRestored = false;
    if (normalized.settings) {
      try {
        await settingsService.update(settingsRestorePatch(normalized.settings));
        settingsRestored = true;
      } catch (e) {
        logger.warn('备份设置恢复失败（不影响数据导入）', e);
      }
    }

    // HI-01：`workHistory` 是派生表，不进备份导出，所以导入完必须按刚恢复的事实行整表重算一次
    // （强制：kv 标记记的是导入前那批事实的最大时刻，闸门会把该扫的这一轮判成不用扫）。
    // 失败不影响数据导入——下一次开机补建或任意一次写穿都会对平；宁可卡片短暂陈旧也不能报错回滚。
    await rebuildWorkHistory({ force: true }).catch((e: unknown) => {
      logger.warn('导入后作品级投影重建失败', e);
    });

    appEvents.emit('sources:changed', { reason: 'import' });
    appEvents.emit('favorites:changed', { id: null });
    appEvents.emit('history:changed', { id: null });
    if (normalized.collections) {
      // `id: null` = 整域重取：一次导入可能动了很多张单，逐张派发没有意义（服务层的口径）
      appEvents.emit('collections:changed', { id: null });
    }
    if (relinkItems.items.length > 0) {
      // 重关联引导页订这个：导入只写了暂存行，用户得先授权目录才会真正常恢复
      appEvents.emit('relink:pending', {
        sessionId: relinkSessionId,
        items: relinkItems.items.length,
        dropped: relinkItems.dropped,
      });
    }
    if (relinkItems.dropped > 0) {
      logger.warn(
        `备份的本地片库超出重关联暂存上限，${relinkItems.dropped} 条未写入（上限 ${RELINK_MAX_ITEMS}）`,
      );
    }

    const liveTouched =
      normalized.lives.length +
        normalized.epgSources.length +
        normalized.channelPrefs.length +
        normalized.reminders.length >
      0;
    if (liveTouched) {
      appEvents.emit('live:changed', { reason: 'import' });
      // 提醒的原生排期属于导出设备，导入后必须重新对账才会真正生效。
      // 失败不影响数据导入（Web 端恒 unsupported）。
      void reminderService.reconcile().catch((e) => {
        logger.warn('导入后节目提醒对账失败', e);
      });
    }

    return {
      sources: sources.length,
      favorites: favorites.length,
      history: history.length,
      downloads: normalized.downloads.length,
      lives: normalized.lives.length,
      epgSources: normalized.epgSources.length,
      channelPrefs: normalized.channelPrefs.length,
      reminders: normalized.reminders.length,
      kvEntries: normalized.kvEntries.length,
      skipMarks: normalized.skipMarks.length,
      subscriptions: normalized.subscriptions.length,
      playbackProgress: normalized.playbackProgress.length,
      // BK-02：写进暂存表的重关联行数（0 = 这份备份没带本地片库，或本机没有本地根）
      relinkItems: relinkItems.items.length,
      // HI-02：本次真落库的片单条数。合并模式里「本机更新故没盖」的那些不算恢复
      collections: collectionsRestored,
      collectionItems: collectionItemsRestored,
      collectionItemsPendingRelink: collectionItemsPending,
      // 合并模式的「本机更新未覆盖」计数；覆盖模式两个累加量恒为 0
      keptNewerRows: keptHistory + keptProgress,
      snapshotTaken,
      settingsRestored,
    };
  },

  async getPreImportSnapshot(): Promise<BackupSnapshotInfo | null> {
    const stored = await readPreImportSnapshot();
    if (!stored) return null;
    return {
      createdAt: stored.createdAt,
      size: byteLength(stored.text),
      reason: stored.reason,
    };
  },

  async restorePreImportSnapshot(): Promise<BackupImportReport> {
    const stored = await readPreImportSnapshot();
    if (!stored) {
      throw new AppError('E_FILE_MISSING', '没有可回退的导入前快照（超过 7 天即失效）');
    }
    let raw: unknown;
    try {
      raw = JSON.parse(stored.text);
    } catch (e) {
      throw new AppError('E_PARSE', '导入前快照已损坏，无法回退', { cause: e });
    }
    await verifyBackupDigest(raw, 'snapshot');
    // 回退本身不再留快照：否则一次失手就把唯一的救命副本换成坏状态
    return this.importData(normalizeBackupFile(raw), 'overwrite', { skipSnapshot: true });
  },

  async discardPreImportSnapshot(): Promise<void> {
    await kvRepo.delete(KV_KEY_BACKUP_PRE_IMPORT).catch(() => undefined);
  },

  /* ---------- EXT-05 phase1 ---------- */

  async listBackups(): Promise<BackupRecord[]> {
    return readIndex();
  },

  async runBackup(opts: RunBackupOptions): Promise<RunBackupResult> {
    try {
      return await runBackupImpl(opts);
    } catch (e) {
      // 定时备份失败必须留痕（UI 展示"上次失败"），但不阻断用户操作
      if (opts.source === 'scheduled') {
        const message = toAppError(e).message;
        try {
          await updateBackupSettings({ lastError: message });
        } catch (persistError) {
          logger.warn('记录定时备份失败信息失败', persistError);
        }
      }
      throw toAppError(e);
    }
  },

  async deleteBackup(recordId: string): Promise<void> {
    const settings = await settingsService.get();
    const removed = await withIndexLock(async () => {
      const index = await readIndex();
      const target = index.find((r) => r.id === recordId) ?? null;
      if (!target) return null;
      await writeIndex(index.filter((r) => r.id !== recordId));
      return target;
    });
    if (!removed) return;
    if (removed.location === 'local') {
      await removeLocal(removed);
      return;
    }
    await requireWebdavClient(settings).deleteFile(removed.path);
  },

  async readBackupText(record: BackupRecord): Promise<string> {
    if (record.location === 'webdav') {
      const settings = await settingsService.get();
      const blob = await requireWebdavClient(settings).downloadFile(record.path);
      return blob.text();
    }
    if (isNative()) return readTextFile(record.path);
    const text = await kvRepo.get<string>(localKvKeyOf(record));
    if (typeof text !== 'string' || text.length === 0) {
      throw new AppError('E_FILE_MISSING', '本机备份内容已丢失，请重新备份');
    }
    return text;
  },

  async restoreBackup(
    recordId: string,
    opts: { password?: string; mode: BackupMode },
  ): Promise<BackupImportReport> {
    const index = await readIndex();
    const record = index.find((r) => r.id === recordId);
    if (!record) throw new AppError('E_NOT_FOUND', '备份记录不存在，请刷新列表');
    let text = await this.readBackupText(record);
    if (record.encrypted) {
      if (!opts.password) throw new AppError('E_INVALID_INPUT', '请输入备份密码');
      text = await decryptBackupText(text, opts.password);
    }
    if (text.trim().length === 0) throw new AppError('E_INVALID_INPUT', '备份文件为空');
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (e) {
      throw new AppError('E_PARSE', '备份文件格式不支持', { cause: e });
    }
    // A6②：加密文件解出来同样要过摘要——口令对但正文被截断，GCM 是测不出"少了一行"的
    await verifyBackupDigest(raw, 'restore');
    return this.importData(normalizeBackupFile(raw), opts.mode);
  },
};

export type { BackupService as BackupServiceContract };

/** 备份预览用（UI 展示"源 N / 收藏 N / 历史 N"） */
export function summarizeBackup(backup: BackupFile): {
  sources: number;
  favorites: number;
  history: number;
  downloads: number;
  lives: number;
  epgSources: number;
  channelPrefs: number;
  reminders: number;
  skipMarks: number;
  subscriptions: number;
  /** v6：随备份走的逐版本播放进度（只含在线那族，见 `BackupFile.playbackProgress`） */
  playbackProgress: number;
  /**
   * v7：本地片库快照的概况（BK-02）。`null` = 这份备份没带本地数据。
   *
   * 单独一节而不是摊成几个平铺计数：界面要念的是「带了 2 个目录、1.2 万条索引、
   * 300 条待重关联」，拆平后八个数字混在源/收藏里，谁都看不出那是本地域的事。
   */
  localLibrary: ReturnType<typeof summarizeLocalLibrary> | null;
  /** 备份是否自带内容摘要（v5 起才有；没有就提示"这份文件无法自检完整性"） */
  digested: boolean;
  exportedAt: number;
} {
  return {
    sources: backup.sources.length,
    favorites: backup.favorites.length,
    history: backup.history.length,
    downloads: backup.downloads.length,
    lives: backup.lives.length,
    epgSources: backup.epgSources.length,
    channelPrefs: backup.channelPrefs.length,
    reminders: backup.reminders.length,
    skipMarks: backup.skipMarks.length,
    subscriptions: backup.subscriptions.length,
    playbackProgress: backup.playbackProgress.length,
    localLibrary: backup.localLibrary ? summarizeLocalLibrary(backup.localLibrary) : null,
    digested: typeof backup.digest === 'string' && backup.digest.length > 0,
    exportedAt: backup.exportedAt,
  };
}

/** 下载任务元数据（备份不含 video 文件与 Blob，仅保留任务记录） */
export type BackupDownloadMeta = Omit<DownloadTask, 'sink' | 'filePath' | 'blobKey'>;
