/**
 * IndexedDB 结构定义（技术方案 5.1）
 *
 * - keyPath 与索引名是**契约**：升级只允许新增 store / 索引，禁止改名。
 * - `by-enabled` / `by-demo` 建在 boolean 字段上：IndexedDB 的合法键不含 boolean，
 *   因此这两个索引实际不产生条目（创建它们只为保持表结构与文档一致），
 *   启用状态与演示条目的过滤在内存中完成（数据量小，不影响性能）。
 */
import type { DBSchema, IDBPTransaction } from 'idb';

import type {
  Category,
  ChannelGroupDef,
  CollectionItemRecord,
  CollectionRecord,
  DanmakuMatch,
  DownloadTask,
  Episode,
  EpgMatchMode,
  EpgProtocol,
  FavoriteRecord,
  HistoryRecord,
  LiveRecord,
  LocalFileEntry,
  LocalParseOverride,
  LocalPosterOverride,
  LocalRootRecord,
  LocalScanIssue,
  LocalScanRun,
  LocalWorkMetadata,
  LocalWorkRecord,
  MediaItem,
  OfflinePlanRecord,
  PlayLine,
  PlaybackProgressRecord,
  RelinkItem,
  ReminderDeliveryTier,
  ReminderState,
  SkipMarkRecord,
  Source,
  SourceType,
  Subscription,
  UpdateRadarRecord,
  WorkHistoryRecord,
} from '@/types';

/* ---------- store 名常量 ---------- */
export const STORE_NAMES = {
  sources: 'sources',
  media: 'media',
  lines: 'lines',
  episodes: 'episodes',
  categories: 'categories',
  history: 'history',
  favorites: 'favorites',
  downloads: 'downloads',
  blobs: 'blobs',
  kv: 'kv',
  lives: 'lives',
  danmakuCache: 'danmakuCache',
  epgCache: 'epgCache',
  /** v4（EXT-06/FR-66）：多 EPG 源 */
  epgSources: 'epgSources',
  /** v4（EXT-06/FR-69）：按直播源隔离的分组/排序 */
  channelPrefs: 'channelPrefs',
  /** v4（EXT-06/FR-71）：节目提醒 */
  reminders: 'reminders',
  /** v7（P1-2）：订阅实体（导入的那份订阅本身，区别于由它派生出的源） */
  subscriptions: 'subscriptions',
  /** v8（B-06 改版）：片头/片尾标记（按作品身份 + 季集号存，不再按 mediaId） */
  skipMarks: 'skipMarks',
  /** v9（IM-01）：本地目录根（一次持久授权 + 权限状态） */
  localRoots: 'localRoots',
  /** v10（IM-02）：本地扫描任务台账（可恢复游标 + 统计） */
  scanRuns: 'scanRuns',
  /** v10（IM-02）：本地文件索引（路径 → 稳定 fileId） */
  localFiles: 'localFiles',
  /** v11（HM-02B）：本地作品投影（一个目录 = 一行，可整根重建的派生数据） */
  localWorks: 'localWorks',
  /** v12（MD-01）：用户对单个文件识别结果的确认（按 fileId 钉，重建覆盖不掉它） */
  localParseOverrides: 'localParseOverrides',
  /** v13（MD-03）：用户为某部作品指定的封面图（同样按 fileId 钉） */
  localPosterOverrides: 'localPosterOverrides',
  /** v14（MD-02）：目录级 NFO 采出来的作品元数据（可重采的派生数据，不被用户数据引用） */
  workMetadata: 'workMetadata',
  /** v15（PL-02）：逐集逐文件版本的播放进度（一行 = 一个版本） */
  playbackProgress: 'playbackProgress',
  /** v16（HI-01）：作品级观看记录投影（一行 = 一部作品的一张卡，可整表重建） */
  workHistory: 'workHistory',
  /** v17（BK-02）：备份恢复出的本地域暂存行（便携键 + 匹配结论，未匹配前不进正式表） */
  relinkItems: 'relinkItems',
  /** v18（IM-04）：扫描逐条证据（扩展名跳过 / 目录读失败），可整根重建的派生数据 */
  localScanIssues: 'localScanIssues',
  /** v19（HI-02）：片单本体（用户手工数据，随备份 v8 进出） */
  collections: 'collections',
  /** v19（HI-02）：片单条目（一行 = 一个作品在这一张片单里，按根标题绑） */
  collectionItems: 'collectionItems',
  /** v20（E6/C3）：网络封面的字节缓存（归一化 URL → Blob），整表可重建，不进备份 */
  posterCache: 'posterCache',
  /** v21（F04）：智能离线片单台账（一行 = 一张下载计划），只存本机身份，不进备份 */
  offlinePlans: 'offlinePlans',
  /** v22（F01）：更新雷达台账（一行 = 一部在追的剧），只存本机身份，不进备份 */
  updateRadar: 'updateRadar',
} as const;

/**
 * 网络封面缓存行（E6/C3）。
 *
 * 主键就是**归一化后的 URL 本身**，不是它的哈希——见 `posterCacheService` 顶部：同一张图
 * 的两个尺寸变体必须先被归一化洗成同一个键，键里保留可见的 host+path 才能让「哪张图没进缓存」
 * 在设备日志里查得出来；哈希只把这个能力换走，换不来任何收益。
 */
export interface PosterCacheRecord {
  /** 归一化后的封面地址（`normalizePosterUrl` 的产物，同时是主键） */
  url: string;
  blob: Blob;
  /** `blob.size`，落库时顺手记下：字节上限要按已用量淘汰，不该每次淘汰都全表读 blob */
  bytes: number;
  mime: string;
  /** 首次写入的时刻 */
  savedAt: number;
  /** 最近一次被界面命中的时刻（LRU 判据；索引 `by-seen` 走的就是它） */
  lastSeenAt: number;
}

/** Web 端下载内容（技术方案 5.1） */
export interface BlobRecord {
  key: string;
  blob: Blob;
  size: number;
  mime: string;
  createdAt: number;
}

/** 通用键值记录（设置、演示种子标记、导入记录） */
export interface KvRecord {
  key: string;
  value: unknown;
  updatedAt: number;
}

export interface CinemaDB extends DBSchema {
  sources: {
    key: string;
    value: Source;
    indexes: {
      'by-sort': number;
      'by-type': SourceType;
      /** boolean 不是合法 IDB 键，仅占位保持结构一致 */
      'by-enabled': number;
      'by-key': string;
    };
  };
  media: {
    key: string;
    value: MediaItem;
    indexes: {
      'by-source': string;
      'by-source-updated': [string, number];
      'by-title': string;
      'by-type': string;
      /** 同 by-enabled，boolean 键不产生条目 */
      'by-demo': number;
      'by-cached': number;
    };
  };
  lines: {
    key: string;
    value: PlayLine;
    indexes: { 'by-media': string; 'by-source': string };
  };
  episodes: {
    key: string;
    value: Episode;
    indexes: {
      'by-media': string;
      'by-media-number': [string, number];
      'by-line': string;
      'by-source': string;
    };
  };
  categories: {
    key: string;
    value: Category;
    indexes: { 'by-source': string; 'by-source-order': [string, number] };
  };
  history: {
    key: string;
    value: HistoryRecord;
    indexes: { 'by-updated': number; 'by-source': string; 'by-media': string };
  };
  favorites: {
    key: string;
    value: FavoriteRecord;
    indexes: { 'by-created': number; 'by-source': string };
  };
  downloads: {
    key: string;
    value: DownloadTask;
    indexes: {
      'by-status': string;
      'by-media': [string, string];
      'by-created': number;
      'by-priority': number;
    };
  };
  blobs: {
    key: string;
    value: BlobRecord;
  };
  /** v20（E6/C3）：网络封面字节缓存，`by-seen` 供字节/条数双上限按最久未见淘汰 */
  posterCache: {
    key: string;
    value: PosterCacheRecord;
    indexes: {
      'by-seen': number;
    };
  };
  /**
   * v21（F04）：智能离线片单台账。`by-created` 是这张表唯一的批量读法（台账页按最近生成倒序），
   * 故只建这一个索引；进度与体积不落库，读的时候现查 `downloads` 推导。
   */
  offlinePlans: {
    key: string;
    value: OfflinePlanRecord;
    indexes: {
      'by-created': number;
    };
  };
  /**
   * v22（F01）：更新雷达台账。主键就是作品键（一部剧一行，同键覆盖即「就地推进读数」），
   * `by-next-check` 是这张表唯一的批量读法（检查轮次只取到点的、按到点先后）；
   * 整表 ≤`RADAR_MAX_WORKS` 行，雷达页那条倒序读在内存里排比多养一个删不掉的索引便宜。
   */
  updateRadar: {
    key: string;
    value: UpdateRadarRecord;
    indexes: {
      'by-next-check': number;
    };
  };
  kv: {
    key: string;
    value: KvRecord;
  };
  lives: {
    key: string;
    value: LiveRecord;
    indexes: { 'by-created': number };
  };
  /** v3（CHG-22）：弹幕匹配缓存，key = `${mediaId}:${episodeNumber}`；v6（OPT-10）加 by-fetched */
  danmakuCache: {
    key: string;
    value: DanmakuCacheRecord;
    indexes: { 'by-fetched': number };
  };
  /** v3（CHG-23）：EPG 节目单缓存，key = `epgv2:{sourceId}:{channelKey}:{yyyy-MM-dd}` */
  epgCache: {
    key: string;
    value: EpgCacheRecord;
    indexes: { 'by-fetched': number };
  };
  /** v4（EXT-06）：EPG 源（内置 1 条 + 用户源 ≤10） */
  epgSources: {
    key: string;
    value: EpgSourceRecord;
    indexes: {
      'by-priority': number;
      /** boolean 不是合法 IDB 键，仅占位（过滤在内存完成，同 v1 `by-enabled`） */
      'by-enabled': number;
    };
  };
  /** v4（EXT-06）：每直播源 1 条分组/排序记录 */
  channelPrefs: {
    key: string;
    value: ChannelPrefsRecord;
    indexes: { 'by-updated': number };
  };
  /** v4（EXT-06）：节目提醒（非终态 ≤50） */
  reminders: {
    key: string;
    value: ReminderRecord;
    indexes: { 'by-notifyAt': number; 'by-channel': string; 'by-state': string };
  };
  /**
   * v7（P1-2）：订阅实体。主键由来源标识派生（`stableId('sub', key)`，见 subscriptionRepo），
   * 同一地址重复导入自然落到同一条记录——不需要 `by-key` 索引，也不需要唯一约束
   * （唯一索引会让并发导入同一地址时整批导入失败）。
   * 条数量级是「导入过几份订阅」（几十条以内），列表排序在内存完成，不建索引。
   */
  subscriptions: {
    key: string;
    value: Subscription;
  };
  /**
   * v8（B-06 改版）：片头/片尾标记。主键 `skipMarkIdOf(showKey, episodeNumber)`；
   * `by-show` 供「先取本集记录、取不到再退整季通用（集号 -1）」的按侧解析，
   * `by-updated` 供管理页倒序。条数量级是「标过的季集」，几十到几百条。
   */
  skipMarks: {
    key: string;
    value: SkipMarkRecord;
    indexes: {
      'by-show': [string, number];
      'by-updated': number;
    };
  };
  /**
   * v9（IM-01）：本地目录根。无索引——根数量上限 `LOCAL_ROOT_MAX_COUNT`，
   * 全表读 + 内存排序比走索引更简单（同 v7 subscriptions 的取舍）。
   */
  localRoots: {
    key: string;
    value: LocalRootRecord;
  };
  /**
   * v10（IM-02）：扫描台账。主键 = run id；`by-root` 供「取某根最近一次 run」与裁剪旧账。
   * 条数受 `LOCAL_SCAN_KEEP_RUNS` 限制，量级几十条。
   */
  scanRuns: {
    key: string;
    value: LocalScanRun;
    indexes: {
      'by-root': string;
    };
  };
  /**
   * v10（IM-02）：本地文件索引。主键 = 不透明 `fileId`（决策 V2：不用路径派生，
   * 这样 IM-03 的「改名保留 fileId」才有落点）。
   *
   * `by-root-path` **故意非唯一**：SAF 的 documentId 与路径都不保证跨大小写/重名唯一，
   * 唯一索引会让一次枚举直接 ConstraintError 中断整批写入。
   * 查询走「先按 [rootId, path] 取候选、再在内存里比 documentId」。
   */
  localFiles: {
    key: string;
    value: LocalFileEntry;
    indexes: {
      'by-root': string;
      'by-root-path': [string, string];
    };
  };
  /**
   * v11（HM-02B）：本地作品投影。主键 = `workId`（`rootId` + 目录相对路径，见 `LocalWorkRecord`
   * 的文件头注释）。MD-01 落地后这个语义**不变**（决策 X1）：跨目录聚合与多来源标题归属留给
   * PL-01 / MD-02，本表仍是「一个目录一行」的派生投影，所以这条纪律照旧成立——
   * 它**只能派生、不许被引用**，用户数据一律按 `fileId` 存（见 `localParseOverrides`）。
   *
   * 只建 `by-root`：查询的根过滤与「按根整批重建」都要用它。刻意**不建** `by-title` /
   * `by-built`——排序与分页在调用方的内存里做（作品条数 ≪ 文件条数，见 HM-02B 批次 C），
   * 而索引一旦建出就再也删不掉（升级规则 1：禁止改名或删除既有索引），
   * 没人用的索引等于把一次浪费焊死在库里（同 v9 `localRoots` 不建索引的取舍）。
   */
  localWorks: {
    key: string;
    value: LocalWorkRecord;
    indexes: {
      'by-root': string;
    };
  };
  /**
   * v12（MD-01）：用户对识别结果的确认。主键 = `fileId`（决策 X4）。
   *
   * 只建 `by-root`：重建前按根预载（几十~几百条）与移除根时清账都要它。
   * **不建** `by-revision` 之类的索引——过期判定是「取到条目后比一格」，
   * 没有独立查询场景，而每条索引都是升级后删不掉的成本（同 v11 `localWorks` 的取舍）。
   */
  localParseOverrides: {
    key: string;
    value: LocalParseOverride;
    indexes: {
      'by-root': string;
    };
  };
  /**
   * v13（MD-03）：用户指定的封面。主键同样是 `fileId`（挑中的那张图）。
   *
   * 索引口径照抄 v12：`by-root` 供重建前预载与移除根时清账，别的都不建——
   * 「这个目录有没有被人工指定过封面」是在折叠里对着本目录候选比主键，不需要按目录查。
   */
  localPosterOverrides: {
    key: string;
    value: LocalPosterOverride;
    indexes: {
      'by-root': string;
    };
  };
  /**
   * v14（MD-02）：作品元数据。主键 = `workId`（与 `localWorks` 同一把键，一一对应但不共表，
   * 理由见 `LocalWorkMetadata` 的注释）。
   *
   * 只建 `by-root`：采集要按根清行，查询要按根 join，两者都用它。不建 `by-year` /
   * `by-kind`——片库查询本来就是「流式收集 + 内存排序」（`queryLocalLibrary` 同款口径），
   * 有 NFO 的目录只是片库的一个子集，为它建索引等于把一次浪费焊死在库里（升级规则 1）。
   */
  workMetadata: {
    key: string;
    value: LocalWorkMetadata;
    indexes: {
      'by-root': string;
    };
  };
  /**
   * v15（PL-02）：逐集逐文件版本进度。主键 = 版本键（`local:<fileId>` / `dl:<taskId>` /
   * `web:<sourceId>:<mediaId>:<episodeId>`），理由与两格哨兵值都写在 `PlaybackProgressRecord` 上。
   *
   * 三个索引各有唯一消费面，多一个都不建（升级规则 1：索引建了删不掉）：
   *
   * - `by-show-episode`：「同集其他版本 → 跨源同季集」这两级回退都靠它，按 updatedAt 倒序取最新。
   *   决策 U3 是**不建 episode 级汇总行**，汇总从这里现算——双写一份汇总迟早对不上。
   * - `by-updated`：条数上限淘汰（同 `history` 的 `saveVia` 口径）。
   * - `by-root`：`purgeRoot` 清账（决策 V1）。「本地文件没了，它的进度还留着」不是保守而是留死行，
   *   重扫后 fileId 换值，旧行永远 join 不上，只会在备份与统计里冒出来。
   */
  playbackProgress: {
    key: string;
    value: PlaybackProgressRecord;
    indexes: {
      'by-show-episode': [string, number];
      'by-updated': number;
      'by-root': string;
    };
  };
  /**
   * v16（HI-01）：作品级观看记录投影。一行 = 一部作品的一张卡，主键 = 作品键
   * （折叠手动合并后的根标题，见 `WorkHistoryRecord`）。
   *
   * 只建 `by-updated`：历史页按「最近看过」分组排序，超限淘汰也从这一头裁，两者同一个索引。
   * **不建** `by-show` / `by-source` 之类——本表的行本来就按作品聚合（一部作品一行），
   * 而「展开各源进度」是拿账本里的 `showKeys` / `historyIds` 回事实表点查（决策 W6），
   * 在这张派生表上再开索引只是把一次浪费焊进库里（升级规则 1：索引建了删不掉）。
   */
  workHistory: {
    key: string;
    value: WorkHistoryRecord;
    indexes: {
      'by-updated': number;
    };
  };
  /**
   * v17（BK-02）：备份恢复出的本地域暂存行。主键 = `stableId('ri', sessionId, kind, portableKey)`。
   *
   * 两个索引就是这张表的全部查询面：报告页按会话取（`by-session`），`purgeRoot` 按本机根清账
   * （`by-root`）。**不建** `by-match`——低基数标记建索引配不上「建了删不掉」的永久债（升级规则 1），
   * 报告要的按结论分组是在会话那几十~几千行里现数。
   *
   * 这里存的**只能**是便携键与匹配结论：本机 id 一律放在 `rootId` / `fileId` / `workId` 三个
   * 可空格里，且只在匹配成功那一刻写。行本身永不进备份（口径同 v9~v14 的本地域表）。
   */
  relinkItems: {
    key: string;
    value: RelinkItem;
    indexes: {
      'by-session': string;
      'by-root': string;
    };
  };
  /**
   * v18（IM-04 批次 B）：扫描逐条证据。一行 = 「这一轮在某条路径上撞到的一个具体问题」，
   * 主键 = `stableId('lsi', rootId, kind, relativePath)`（见 `LocalScanIssue`）。
   *
   * 只建 `by-root`：报告与修复队列都是「一个根一次取一页」，按族过滤在内存做（行本来就少，
   * 且触顶后不再写）。不建 `by-run`——一轮的行只作溯源，没有任何查询按 runId 走；
   * 也不建 `[rootId, kind]` 复合键，它唯一的用处是数数，而数数用的是台账里的闸门计数
   * （升级规则 1：索引建了删不掉）。
   */
  localScanIssues: {
    key: string;
    value: LocalScanIssue;
    indexes: {
      'by-root': string;
    };
  };
  /**
   * v19（HI-02）：片单本体。一行 = 一张片单，主键 = `stableId('col', name, createdAt)`。
   *
   * 只建 `by-updated`：片单列表就一个读法——「最近在用的排前面」，条目写入会刷新父行的
   * `updatedAt`，所以这一个索引同时服务排序和「哪张单刚动过」。
   * **不建** `by-name`：片单数量受 `COLLECTIONS_MAX`（100）封顶，重名校验是内存里比一遍，
   * 排序也不按名走；索引建了删不掉（升级规则 1），没人查的键不占这个位置。
   */
  collections: {
    key: string;
    value: CollectionRecord;
    indexes: {
      'by-updated': number;
    };
  };
  /**
   * v19（HI-02）：片单条目。一行 = 一个作品在一张片单里，主键见 `CollectionItemRecord`——
   * 「同单同作品唯一」由主键本身保证，加重复条目是点查命中后并线索，不靠索引去重。
   *
   * 只建 `by-collection`（`[collectionId, sortOrder]` 复合）：它是本表唯一的列表读法
   * （按单取全条目且天然有序，省掉一次内存排序），删片单级联清行也走它。
   * **不建** `by-root` / `by-ref`——「这个作品进了哪些片单」由 fold 在 ≤`COLLECTION_ITEMS_MAX`
   * （2000）行里现数，而根标题会被手动合并边改写：按它建索引，边一变索引就成一堆指向旧根的死行，
   * 那张表还得跟着维护（升级规则 1：索引建了删不掉，所以宁可现数）。
   */
  collectionItems: {
    key: string;
    value: CollectionItemRecord;
    indexes: {
      'by-collection': [string, number];
    };
  };
}

/** 弹幕缓存记录（CHG-22：命中即离线可用，TTL 见 DANMAKU_CACHE_TTL_MS） */
export interface DanmakuCacheRecord {
  key: string;
  match: DanmakuMatch;
  fetchedAt: number;
  /**
   * 写入时的选片规则版本（`DANMAKU_MATCH_RULE_VER`）。
   * 缺省＝更早版本的存量，读到时一律作废：命中结果可能来自已修复的串片判据。
   */
  ruleVer?: number;
}

/** EPG 缓存记录（CHG-23：TTL 见 EPG_CACHE_TTL_MS；结构与 epgService.EpgProgramme 对齐） */
export interface EpgCacheRecord {
  key: string;
  programmes: Array<{
    start: string;
    end: string;
    title: string;
    desc: string | null;
    startSec: number;
    endSec: number;
    /** EXT-06：绝对时间（跨天/回看渲染用）；老缓存缺省 undefined */
    startAt?: number;
    endAt?: number;
    /** EXT-06：`${startAt}:${title}`，提醒唯一键 */
    key?: string;
    /** EXT-06：命中源 id */
    sourceId?: string;
  }>;
  /** EXT-06：该源的匹配级别（1/2/3），缓存命中时用于还原"来源（Lx）"标识 */
  matchLevel?: 1 | 2 | 3;
  fetchedAt: number;
}

/** EPG 源记录（v4 / EXT-06，字段与 `EpgSource` 一致，落库形态） */
export interface EpgSourceRecord {
  id: string;
  name: string;
  endpoint: string;
  protocol: EpgProtocol;
  matchMode: EpgMatchMode;
  priority: number;
  enabled: boolean;
  builtin: boolean;
  lastProbeAt: number | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

/** 频道偏好记录（v4 / EXT-06，keyPath = liveSourceId，字段与 `ChannelPrefs` 一致） */
export interface ChannelPrefsRecord {
  liveSourceId: string;
  groups: ChannelGroupDef[];
  assignments: Record<string, string>;
  orders: Record<string, string[]>;
  updatedAt: number;
}

/** 节目提醒记录（v4 / EXT-06，字段与 `Reminder` 一致，落库形态） */
export interface ReminderRecord {
  id: string;
  liveSourceId: string;
  epgSourceId: string | null;
  channelKey: string;
  channelName: string;
  programmeKey: string;
  programmeTitle: string;
  startAt: number;
  endAt: number;
  leadMinutes: 0 | 5 | 10 | 15 | 30;
  notifyAt: number;
  state: ReminderState;
  nativeId: number;
  lastError: string | null;
  /**
   * P2-2：排期当时的投递档位与原因。两个字段都可选——本字段之前的历史记录没有它们，
   * 界面按「未记录」处理，不猜成"能准时提醒"。
   */
  delivery?: ReminderDeliveryTier;
  deliveryNote?: string | null;
  createdAt: number;
  updatedAt: number;
}

/** store 名字面量联合（注意：`keyof CinemaDB` 含 DBSchema 的字符串索引，会退化为 string） */
export type StoreName = (typeof STORE_NAMES)[keyof typeof STORE_NAMES];

/**
 * 事务对象类型别名：repositories 的可选 `tx` 入参用它，
 * 便于服务层把多个 repo 写入合并到一个跨表事务（如导入、级联删除）。
 */
export type CinemaTx = IDBPTransaction<CinemaDB, StoreName[], 'readwrite'>;

/**
 * 全 store 的只读事务。
 *
 * 并上 `readwrite` 是必须的：读方法允许借用外层可写事务（`localScanService` 的批写要在同一
 * 事务里先按路径查旧记录再落库），而 idb 的泛型把 `mode` 当成属性类型，`readwrite` 实参
 * 赋不进 `readonly` 形参会报 TS2345。并集不影响安全性——这些方法的实现里只调读 API。
 */
export type CinemaReadTx =
  | IDBPTransaction<CinemaDB, StoreName[], 'readonly'>
  | IDBPTransaction<CinemaDB, StoreName[], 'readwrite'>;
