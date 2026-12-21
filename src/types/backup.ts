import type { Timestamp } from './primitives';
import type { Source } from './source';
import type { MediaType } from './media';
import type { FavoriteRecord, HistoryRecord, PlaybackProgressRecord, WorkHistoryNav } from './history';
import type { DownloadTask } from './download';
import type { SkipMarkRecord } from './settings';
import type { AppSettings } from './scanIssue';
import type { Subscription } from './subscription';
import type { LiveRecord } from './live';
import type { BackupLocalLibrary } from './relink';
import type { ChannelPrefs, EpgSource, Reminder } from './liveEpg';

/* ---------- EXT-05 phase1：定时备份 / 版本保留 / 加密 ---------- */

/** 定时模式：关闭 / 每天 / 每周 */
export type BackupScheduleMode = 'off' | 'daily' | 'weekly';

/** 备份来源：手动 / 定时 */
export type BackupSource = 'manual' | 'scheduled';

/** 备份存放位置：本机 / WebDAV */
export type BackupLocation = 'local' | 'webdav';

/**
 * 备份增强设置（落在 `AppSettings.backup`）。
 *
 * 安全约束：**不存密码明文**。只落 PBKDF2 的 salt 与"校验块"（verifier），
 * 派生密钥单独缓存在 kv（见 kv 键 `backup-encryption-key`（`src/db/kvKeys.ts`））。
 */
export interface BackupSettings {
  /** 定时模式 */
  scheduleMode: BackupScheduleMode;
  /** 触发小时（0-23，本地时区） */
  scheduleHour: number;
  /** 触发星期（1=周一 … 7=周日，仅 weekly 生效） */
  scheduleWeekday: number;
  /** 版本保留数量（1-20） */
  retentionCount: number;
  /** 是否加密备份 */
  encryptionEnabled: boolean;
  /** PBKDF2 salt（base64），未加密时为 null */
  encryptionSalt: string | null;
  /** 密码校验块（base64，固定明文 "peanutmov-backup-key-check" 的 AES-GCM 密文），用于校验用户输入 */
  encryptionVerifier: string | null;
  /** 上次定时备份成功时间（用于「补执行」判定与 UI 展示） */
  lastScheduledAt: Timestamp | null;
  /** 上次任意备份成功时间 */
  lastBackupAt: Timestamp | null;
  /** 最近一次定时备份失败原因（成功即清空） */
  lastError: string | null;
  /**
   * BK-02 决策 U2：备份是否带**全量**本地文件索引。
   *
   * 关掉（默认）时只带「被用户数据引用到的文件」+ 根清单——`localFiles` 可达 20 万条，
   * 而备份是一次性 `JSON.stringify`，全量默认开就是把内存事故设成出厂值。
   * 开启后受 `BACKUP_LOCAL_INDEX_MAX_FILES` 截断，截断会如实写进文档的 `truncated`。
   */
  localFullIndexEnabled: boolean;
  /**
   * BK-03 批次 B（决策 D3）：导出时整根排除的本地目录，口径「先只做整根」。
   *
   * 这是**本机偏好，不随备份走**：格子里装的是 `localRootIdOf(uri)`——根 uri 的哈希，
   * 正是 BK-02 决策 U1 定死「一律不出门」的本机身份那一类。所以导出侧把它清成空数组、
   * 导入侧连键一起跳过（`redactSettings` / `BACKUP_DEVICE_LOCAL_KEYS`），换机后重新勾选。
   * 备份文件里的留痕用 `localLibrary.excludedRoots` 的名称 + 条数，不带 id。
   */
  excludedRootIds: string[];
}

/**
 * 备份索引条目（kv `backup-index`）。
 *
 * 只存元数据，正文在原生文件系统（`backups/`）或 kv（Web 无文件系统时）。
 */
export interface BackupRecord {
  /** 稳定 id（`{timestamp}-{source}` 派生，便于同日多次区分） */
  id: string;
  /** 备份生成时间 */
  timestamp: Timestamp;
  /** 字节数 */
  size: number;
  /** 手动 / 定时 */
  source: BackupSource;
  /** 是否加密（.enc） */
  encrypted: boolean;
  /** 本机相对路径或 WebDAV 远程路径 */
  path: string;
  /** 存放位置 */
  location: BackupLocation;
  /** 文件名（列表展示用） */
  fileName: string;
}


/* ---------- 备份 ---------- */
export type BackupMode = 'merge' | 'overwrite';

export interface BackupFile {
  schemaVersion: number;
  appVersion: string;
  exportedAt: Timestamp;
  sources: Source[];
  favorites: FavoriteRecord[];
  history: HistoryRecord[];
  settings: AppSettings | null;
  downloads: Array<Omit<DownloadTask, 'sink' | 'filePath' | 'blobKey'>>;
  /** v2：直播域四表。schemaVersion 1 的备份不含这些字段，归一化后为空数组 */
  lives: LiveRecord[];
  epgSources: EpgSource[];
  channelPrefs: ChannelPrefs[];
  reminders: Reminder[];
  /**
   * v3：设置之外的散装用户数据 kv 条目（订阅导入记录、弹幕点赞分桶）。
   * 只收白名单键，见 `backupService` 的 `BACKUP_KV_ALLOWLIST`；v2 及更早的备份缺省为空数组。
   */
  kvEntries: KvBackupEntry[];
  /**
   * v4：片头/片尾标记（`skipMarks` store）。v3 及更早的备份没有这个字段，归一化后为空数组。
   * 旧设备的 `skipmark:*` kv 行同样随白名单走，两份都带是为了降级/换到未升 v8 的设备仍可用。
   */
  skipMarks: SkipMarkRecord[];
  /**
   * v5：订阅实体（`subscriptions` store）。此前只搬源，`Source.subscriptionId` 有了但订阅名
   * 与拉取地址没了——恢复后订阅页整片变「未命名」，CHG-19 存的名称白丢。v4 及更早缺省为空数组。
   */
  subscriptions: Subscription[];
  /**
   * v6：逐集逐文件版本的播放进度（`playbackProgress` store，PL-02 决策 V4）。
   * **只带 `origin === 'web'` 的行**：本地与下载那两族的版本键是本机随机 id（fileId / taskId），
   * 搬到另一台设备指不到任何文件，带过去只会让别的机器把陌生位置续到陌生片子上。
   * v5 及更早的备份没有这个字段，归一化后为空数组。
   */
  playbackProgress: PlaybackProgressRecord[];
  /**
   * v7：本地片库的可移植快照（BK-02）。**可选**——v6 及更早的备份没有这一节，读出 null 即
   * 「这份备份没带本地数据」，走老链路，不当错误。
   *
   * 里面只有便携键（根序号 / `fileKey` / `workKey`）与相对路径，没有任何本机 id、绝对 uri、
   * SAF documentId 或目录句柄：那些东西换机后必然失效，带过去只会造成假命中（决策 U1）。
   */
  localLibrary?: BackupLocalLibrary | null;
  /**
   * v5：正文内容摘要（SHA-256，算在剔除本字段后的规范化 JSON 上）。
   * 导入时不符即拒绝——截断/手改/传输损坏在落库前就被挡下。缺字段（旧备份或摘要生成时
   * Web Crypto 不可用）只告警不拒。
   */
  /**
   * v8：片单域（HI-02 批次 C）。**可选**——v7 及更早的备份没有这一节，读出 `undefined`
   * 即「这份备份没带片单」，走老链路，不当错误，也不清空本机片单。
   */
  collections?: BackupCollections | null;
  digest?: string;
}

/**
 * 备份里的片单域（HI-02 批次 C，备份 v8）。
 *
 * 与片库快照同一套纪律：文档里不许出现任何本机身份。片单本体与条目的**作品键**（根标题）
 * 本来就跨机成立，唯一会失效的是条目 `nav` 里指向本机文件/下载任务那几格。
 */
export interface BackupCollections {
  exportedAt: number;
  collections: BackupCollectionNode[];
  items: BackupCollectionItemNode[];
}

/** 片单本体一行（`collections` store） */
export interface BackupCollectionNode {
  /** `stableId('col', 片单名, 建立时刻)`：用户数据主键，只被同文档的条目引用，不是本机身份 */
  id: string;
  name: string;
  note: string | null;
  createdAt: number;
  updatedAt: number;
}

/**
 * 片单条目一行（`collectionItems` store）。
 *
 * 与库内记录的差集只有一格：`nav` 里**只保留在线族**的线索。本地族那几格是
 * `localWorks.workId` / `localFiles.id`，下载族那格是 `taskId`，三者都由本机生成，
 * 搬到另一台设备必然指到别的内容上——宁可剥掉，等重关联再拼回来。
 */
export interface BackupCollectionItemNode {
  /** 归属片单（对应 `BackupCollectionNode.id`） */
  collectionId: string;
  /** 未折叠的作品根标题；洗不出根时为 `~...` 孤儿键 */
  root: string;
  fallbackKey: string | null;
  title: string;
  posterUrl: string | null;
  type: MediaType;
  year: number | null;
  note: string | null;
  sourceIds: string[];
  sortOrder: number;
  addedAt: number;
  updatedAt: number;
  /** 剥掉本机身份之后的起播线索：在线族原样，本地/下载族为 null */
  nav: WorkHistoryNav | null;
  /** 本地族线索的便携形态；没有本地线索时为 null */
  localRef: BackupCollectionLocalRef | null;
}

/**
 * 本地线索的便携形态（决策 U1 同一把键）：备份根序号 + 条目相对路径。
 *
 * `fileKey` 是 `backupFileKeyOf(rootIndex, relativePath)` 的重算值——暂存行靠它镜像文件行的
 * 匹配结论（`propagateDependents` 认的就是 `fileKey` 这一格），于是四级匹配不必重写一遍。
 */
export interface BackupCollectionLocalRef {
  rootIndex: number;
  fileKey: string;
  relativePath: string;
}

/** 备份里的一条 kv 用户数据（值原样存取，由归属模块自己解释） */
export interface KvBackupEntry {
  key: string;
  value: unknown;
}

/**
 * 恢复报告的一步（BK-03 批次 C，需求 ③）。
 *
 * 导入不只是一句「已导入 源12/收藏30」：设置回落、快照、投影重建、旧格式标记搬表、提醒排期、
 * 重关联暂存这六件都在导入之后发生，而且**失败是静默的**（今天全走 `.catch(logger.warn)`），
 * 用户看到「恢复成功」时可能设置压根没回来。这一格把每步的结果如实念出来。
 *
 * `detail` 只在有话说时非空：不说「全部成功」这种无法验证的话，也不编造条数。
 */
export interface BackupReportStep {
  key: 'snapshot' | 'settings' | 'workHistory' | 'skipMarks' | 'reminders' | 'relink';
  label: string;
  /** 本段落到本机的条数；快照与设置这两段没有「条」可数（1=做了 / 0=没做），无数可说时为 null */
  count: number | null;
  ok: boolean;
  detail: string | null;
}

export interface BackupImportReport {
  sources: number;
  favorites: number;
  history: number;
  downloads: number;
  lives: number;
  epgSources: number;
  channelPrefs: number;
  reminders: number;
  /** v3：随备份恢复的散装用户数据 kv 条数（订阅导入记录、弹幕点赞分桶） */
  kvEntries: number;
  /** v4：随备份恢复的片头/片尾标记条数 */
  skipMarks: number;
  /** v5：随备份恢复的订阅实体条数 */
  subscriptions: number;
  /** v6：随备份恢复的逐版本播放进度条数（只含在线那族，PL-02 决策 V4） */
  playbackProgress: number;
  /**
   * v7：本次导入写进重关联暂存表的条数（BK-02 决策 U6）。
   *
   * 它**不是**「恢复了多少条本地进度」——那些行还在暂存表里等用户授权目录并重关联。
   * 界面必须这么念，否则用户以为本地续播已经好了，实际一条都没生效。
   */
  relinkItems: number;
  /** v8：随备份恢复的片单张数（HI-02 批次 C） */
  collections: number;
  /** v8：随备份恢复的片单条目行数 */
  collectionItems: number;
  /**
   * v8：本次导入挂着「待重关联」的条目行数——条目的起播线索指向导出那台机器的本地文件，
   * 本机还没接上。它们同时进了重关联暂存表，接上之前**卡片照旧在片单里**，只是标「未关联」。
   */
  collectionItemsPendingRelink: number;
  /**
   * 合并模式里「本机比备份新，因而没被覆盖」的进度行数（HI-03 批次 B，决策 V2）。
   *
   * 合计观看历史与逐版本续播两张表；覆盖模式恒 0——那条链路的语义就是「备份即事实」，
   * 不做新旧判定。界面上必须显示它，否则「合并导入只写进来 3 条」与「本机 200 条进度被盖掉」
   * 看起来一模一样。
   */
  keptNewerRows: number;
  /**
   * v5：本次导入前是否已自动留快照（`backup-pre-import` kv）。
   * 快照不含明文凭据，只是"误覆盖能回退到导入前的数据"，不是完整备份。
   */
  snapshotTaken: boolean;
  settingsRestored: boolean;
  /**
   * BK-03 批次 C（需求 ③）：归一化时被丢弃的行数——结构不合校验、kv 键不在白名单、
   * 本地片库节点缺便携键都算。此前这些行**静默消失**，「已导入」与实际写进去的条数对不上。
   */
  droppedRows: number;
  /** 导入之后的六步结果（快照 / 设置 / 观看历史与进度 / 标记 / 提醒排期 / 重关联暂存） */
  steps: BackupReportStep[];
  /**
   * 本机专属引用未随备份恢复的条数（BK-03 需求 ③）：下载记录、待重关联的本地进度、
   * 提醒的原生排期、本地片库的文件与作品行。它和上面四格是同一份文档的两种问法——
   * 「恢复了什么」与「恢复了但在这台机器上还不生效」。
   */
  signpost: BackupSignpost;
}

/** 「量级 + 一句话说明」的最小格：备份报告里不便拆成多格的读数用这个形态 */
export interface BackupSignpost {
  count: number;
  detail: string | null;
}

/** 导入差异预览的单行（A6③：按集合给「新增 / 覆盖 / 删除」，删除仅在覆盖模式下有值） */
export interface BackupDiffRow {
  /** 集合中文名（源 / 收藏 / 历史 / 订阅 …） */
  label: string;
  added: number;
  overwritten: number;
  removed: number;
  /**
   * 仅合并模式的进度两族有值（HI-03 批次 B，决策 V2）：备份里的行比本机更旧，
   * 因而**不会**被写进来——这些行从 `overwritten` 里挪到这里，预览才不会虚报「会覆盖」。
   */
  kept?: number;
}

/**
 * 本地片库快照的计数概况（BK-02）。
 *
 * 备份摘要与导入预览都用它：界面要念的是「带了 2 个目录、1.2 万条索引、300 条待重关联」，
 * 拆成八个平铺数字混在源/收藏里，谁都看不出那是本地域的事。只有计数，不含任何本机身份与路径。
 */
export interface BackupLocalLibrarySummary {
  roots: number;
  files: number;
  works: number;
  parseOverrides: number;
  posterOverrides: number;
  workMetadata: number;
  progress: number;
  kv: number;
  scope: 'referenced' | 'full';
  truncated: boolean;
  /** BK-03 批次 B（决策 D5）：这份备份主动排掉了几个目录（0 = 没排过，不是「没带」） */
  excluded: number;
}

/** 导入差异预览结果 */
export interface BackupDiff {
  rows: BackupDiffRow[];
  added: number;
  overwritten: number;
  removed: number;
  /** 备份里有没有可对比的数据（全空的备份要说明"不会写入任何内容"） */
  empty: boolean;
  /**
   * BK-02：这份备份带的本地片库概况（没带 = `null`）。
   *
   * 单独一格而不是并入 `added`：这些条数**不是**写进正式表的行数，而是进暂存表的重关联行。
   * 混在一起会让用户以为「导入完本地片库就恢复了」，而真相是要再授权目录并扫一次。
   */
  localLibrary: BackupLocalLibrarySummary | null;
  /**
   * BK-03 需求 ③：这份文档里「导入了也不在这台机器上生效」的量级。
   *
   * 放在预览而不是只放在报告里：用户是在确认导入**之前**才有机会改主意的。
   */
  signpost: BackupSignpost;
}

/** 导入前自动快照的元信息（正文存在同一条 kv 里） */
export interface BackupSnapshotInfo {
  /** BK-03 批次 D（决策 D7）：双槽滚动的下标，0 = 最新一份；回退时按这个号选 */
  slot: number;
  createdAt: Timestamp;
  /** 正文字节数（加密那一份念的是密文容量） */
  size: number;
  /** 来源：手动导入 / 恢复某条备份 */
  reason: string;
  /** 正文是否随备份加密开关一起加密过 */
  encrypted: boolean;
}
