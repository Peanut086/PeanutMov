import type { MediaType } from './media';
import type { PlaybackProgressAvailability, PlaybackProgressRecord } from './history';
import type { CollectionItemRecord } from './collection';
import type { LocalRootPlatform, LocalRootState } from './localRoot';
import type { LocalEntryKind, LocalFileAvailability, LocalFileHashTier } from './localScan';
import type { LocalParseOverride, LocalParseOverridePatch, LocalPosterOverride, LocalWorkMetadata, MetadataField, MetadataFieldProvenance } from './scanIssue';

/* ---------- 本地片库的可移植快照与重关联（BK-02） ---------- */

/**
 * 备份文档里的一个目录根。
 *
 * **不带 `uri` / `documentId` / `handle` / 本机 `rootId`**（决策 U1）：Web 端重挑同一个目录
 * 会生成新的 nonce（`local-fs:<名>#<随机串>`），根 id 跟着变；Android 的 tree uri 换机后
 * 也指不到同一个卷。所以根在文档里只靠**序号** `rootIndex` 被引用，恢复时由用户显式选目录，
 * 再看文件重合度判断「这真是那个根吗」。
 */
export interface BackupLocalRootNode {
  /** 文档内唯一的便携序号，用户数据行靠它关联到根；不是本机 `LocalRootRecord.id` */
  rootIndex: number;
  displayName: string;
  platform: LocalRootPlatform;
  /**
   * 原 uri 的单向摘要（`djb2`），只给界面念「这台机器上它曾经在这儿」的线索。
   * 不参与匹配判定——摘要不可逆，两端算法/nonce 一有差别就对不上，拿它当依据等于猜。
   */
  pathDigest: string | null;
  /** 该根在导出时的条目数，用于「重合度明显不对」的合理性提示 */
  fileCount: number;
  state: LocalRootState;
}

/**
 * 备份里的一条本地文件索引。
 *
 * 便携身份是 `fileKey = stableId('bk-file', rootIndex, relativePath)`（决策 U2 的可重算键）：
 * 同一份文档、同一个根序号、同一条相对路径，在任何设备上都算得出同一个值。用户数据
 * （确认 / 封面 / 进度 / kv）在文档里一律指向 `fileKey`，不指向本机随机 `fileId`。
 */
export interface BackupLocalFileNode {
  fileKey: string;
  rootIndex: number;
  relativePath: string;
  name: string;
  kind: LocalEntryKind;
  size: number | null;
  mtimeMs: number | null;
  /** 导出时若有可信采样指纹就带上（IM-03 的 `contentHash`），没有则 null —— 不为此预哈希 */
  contentHash: string | null;
  hashTier: LocalFileHashTier;
  availability: LocalFileAvailability;
}

/** 备份里的一个作品目录（只有折叠需要的路径与名字，投影本身不在目标机重建） */
export interface BackupLocalWorkNode {
  /** `stableId('bk-work', rootIndex, dirPath)` */
  workKey: string;
  rootIndex: number;
  dirPath: string;
  title: string;
}

/** 备份里的一条用户识别确认（键从 `fileId` 换成 `fileKey`，其余同 `LocalParseOverride`） */
export interface BackupLocalParseOverrideNode {
  fileKey: string;
  rootIndex: number;
  relativePath: string;
  name: string;
  revision: number;
  patch: LocalParseOverridePatch;
  confirmedAt: number;
}

/** 备份里的一条人工封面指定（同样按 `fileKey` 钉） */
export interface BackupLocalPosterOverrideNode {
  fileKey: string;
  rootIndex: number;
  dirPath: string;
  name: string;
  revision: number;
  pickedAt: number;
}

/** 备份里的一条 NFO 元数据（按 `workKey` 关联，`nfoFileId` 换成 `fileKey`） */
export interface BackupLocalWorkMetadataNode {
  workKey: string;
  rootIndex: number;
  dirPath: string;
  year?: number;
  mediaKind?: MediaType;
  episodeCount?: number;
  provenance: Partial<Record<MetadataField, MetadataFieldProvenance>>;
  nfoPath: string;
  nfoFileKey: string | null;
  nfoRevision: number;
  builtAt: number;
}

/**
 * 备份里的一行本地链路播放进度。
 *
 * 与 `BackupFile.playbackProgress` 的分工：那张表在 v6 起就只带 `origin === 'web'` 的行
 * （PL-02 决策 V4——本地/下载的版本键是本机随机 id）。本节点专门带 `origin === 'local'`
 * 那些行，并把 `fileId` 换成便携 `fileKey`：恢复时先匹配文件，匹配上了才落成正式进度行，
 * 匹配不上就留在暂存表里等重关联——绝不让一批指不到文件的行直接进 `playbackProgress`。
 */
export interface BackupLocalProgressNode {
  fileKey: string | null;
  rootIndex: number;
  showKey: string;
  season: number | null;
  episodeNumber: number;
  episodeId: string | null;
  positionSec: number;
  durationSec: number;
  finished: boolean;
  availability: PlaybackProgressAvailability;
  title: string | null;
  rev: number;
  updatedAt: number;
}

/** 备份里一条本地域 kv 用户数据的族名（键位见 `kvKeys.ts`，值原样存取） */
export type BackupLocalKvFamily =
  | 'local-progress'
  | 'local-version-pref'
  | 'subtitle-charset'
  | 'subtitle-offset';

/**
 * 备份里的一条本地域 kv 用户数据（决策 U5）。
 *
 * 这四族原本都被「fileId 跨机不稳定」这条理由挡在备份之外。BK-02 给它们一条通路：
 * 键里的 `workId` / `fileId` 换成便携 `workKey` / `fileKey`，恢复匹配成功后按目标机的
 * 真实 id 重新拼键写入，因此**不进 kv 备份白名单**（白名单那套是按 key 字面原样搬的，
 * 搬不动需要换键的数据）。
 */
export interface BackupLocalKvNode {
  family: BackupLocalKvFamily;
  /** 便携作品键：`local-progress` / `local-version-pref` 有值，其余 null */
  workKey: string | null;
  /** 集号键：同上 */
  episodeKey: string | null;
  /** 便携文件键：字幕两族的侧车 `bindingKey` 指向它；`local-version-pref` 时它装的是「首选版本」那个文件 */
  fileKey: string | null;
  /** 归属根序号，匹配与清理都按根收口 */
  rootIndex: number;
  value: unknown;
}

/**
 * 备份带出来的本地片库快照（`BackupFile.localLibrary`，BK-02 决策 U2）。
 *
 * 默认只带「被用户数据引用到的文件」+ 根清单——十万条全量索引进 JSON 会把导出变成
 * 内存事故。全量索引在显式开关后才带，且受 `BACKUP_LOCAL_INDEX_MAX_FILES` 截断，
 * 截断必须写在文档里（`truncated`），否则恢复端会把「没导全」报成「文件都丢了」。
 */
export interface BackupLocalLibrary {
  scope: 'referenced' | 'full';
  truncated: boolean;
  exportedAt: number;
  roots: BackupLocalRootNode[];
  files: BackupLocalFileNode[];
  works: BackupLocalWorkNode[];
  parseOverrides: BackupLocalParseOverrideNode[];
  posterOverrides: BackupLocalPosterOverrideNode[];
  workMetadata: BackupLocalWorkMetadataNode[];
  progress: BackupLocalProgressNode[];
  kv: BackupLocalKvNode[];
  /** BK-03 批次 B（决策 D5）：被整根排除的目录留痕，只有名称与条数，不带任何本机身份 */
  excludedRoots: BackupLocalExcludedRoot[];
}

/**
 * 排除留痕（BK-03 批次 B，决策 D5）。
 *
 * 备份里没有这个根的数据，用户必须能分清「我主动排的」和「导出漏了」——只有后者才是缺陷。
 * 刻意不含 `rootId`：那是 uri 的哈希，属于 BK-02 决策 U1 禁止出门的本机身份面。
 */
export interface BackupLocalExcludedRoot {
  displayName: string;
  fileCount: number;
}

/** 暂存行的种类：一行 = 一个待重关联的对象（`relinkItems` store，DB v17） */
export type RelinkKind =
  | 'root'
  | 'file'
  | 'work'
  | 'parseOverride'
  | 'posterOverride'
  | 'workMetadata'
  | 'progress'
  | 'localProgress'
  | 'versionPref'
  | 'subtitleBinding'
  /**
   * HI-02 批次 C：片单条目在本机还没接上起播线索。
   *
   * 片单条目绑的是作品根标题，跨机天然成立；会失效的只有 `nav` 里那格本机身份
   * （本地族的 `workId` / `fileId`）。所以这一类暂存行**不是**「条目没恢复」，
   * 是「条目在、线索对不上，等目录授权后把线索拼回来」。载荷带 `fileKey`，
   * 于是匹配结论由文件行镜像过来（`propagateDependents`），不另立一套判定。
   */
  | 'collectionItem';

/**
 * 一行的匹配结论（BK-02 验收清单里的五类 + 两档补充）。
 *
 * `pending` 是「还没跑匹配」而不是「匹配失败」：导入只写暂存，真做匹配在用户授权目录并
 * 扫完之后。把两者混成一档，报告就答不出「为什么现在还是零个命中」。
 */
export type RelinkMatch =
  | 'pending'
  | 'matched'
  | 'relocated'
  | 'changed'
  | 'missing'
  | 'conflict'
  | 'manual';

/** 命中是靠哪一级判出来的（四级匹配的可追溯性，验收要求「错配需用户确认」靠它举证） */
export type RelinkMatchLevel = 'path' | 'fingerprint' | 'stat' | 'manual';

/**
 * 一条重关联暂存行（DB v17 / `relinkItems` store，BK-02）。
 *
 * 为什么另立一张表而不是直接把备份行插进 `localFiles` / `playbackProgress`：那些表的
 * 主键与索引全是**本机身份**（rootId / fileId / workId），恢复当场这些身份还不存在
 * （用户没授权目录，也没扫过）。插进去就是一批永远 join 不上的死行，还会污染投影、
 * 备份统计和「仅看可用」筛选。暂存表存便携键，匹配成功后才落成正式行——写正式表那一刻
 * 手里的 id 一定是目标机真实存在的。
 */
export interface RelinkItem {
  /** `stableId('ri', sessionId, kind, portableKey)` */
  id: string;
  /** 一次导入 = 一个会话；重关联报告按会话聚合，旧会话的行在下一次导入时清掉 */
  sessionId: string;
  kind: RelinkKind;
  /** 备份文档里的便携根序号（不是本机 rootId） */
  rootIndex: number;
  /** 便携键（`fileKey` / `workKey` / kv 定位串），文档内唯一 */
  portableKey: string;
  /** 归属根的可读名，只给报告念 */
  rootName: string;
  /**
   * 匹配到的本机根（未匹配为 `''`）。
   *
   * 单列出来建 `by-root` 索引：`purgeRoot` 要按本机根清掉属于它的暂存行，
   * 漏删等于留下「根都没了还在等重关联」的死行。
   */
  rootId: string;
  /** 匹配到的本机 fileId（`kind` 是文件类的才有） */
  fileId: string | null;
  /** 匹配到的本机 workId */
  workId: string | null;
  match: RelinkMatch;
  matchLevel: RelinkMatchLevel | null;
  /** 便携载荷（对应上面各 `Backup*Node` 的形态，不含任何本机身份与绝对路径） */
  payload: unknown;
  /** 匹配过程中的可读佐证，如「同路径但大小变了」「两条同尺寸候选」；只进报告 */
  note: string | null;
  createdAt: number;
  updatedAt: number;
}

/** 重关联报告：五类计数 + 未核算，口径与扫描台账的「未核算 vs 0」（IM-03 决策 W8）一致 */
export interface RelinkReport {
  sessionId: string;
  /** 参与匹配的暂存行总数 */
  total: number;
  matched: number;
  relocated: number;
  changed: number;
  missing: number;
  conflict: number;
  /** 用户手工指认上的行数（`match: 'manual'`）——算「配上了」但必须单列，它不是自动匹配的成果 */
  manual: number;
  pending: number;
  /** 该算指纹却没算成的行数（预算触顶 / 读不到 / 没有 Web Crypto），界面念「未核算」不念 0 */
  unhashed: number;
  /** 本次匹配用到的采样次数（对齐 `LOCAL_SCAN_HASH_BUDGET_PER_RUN` 的账） */
  hashUsed: number;
  /** 因配对工作量触顶而没处理的候选对数（对齐 `LOCAL_SCAN_REMATCH_LIMIT`） */
  unmatched: number;
  /** 逐类明细（给报告页展开），按 kind 分组 */
  byKind: Array<{ kind: RelinkKind; matched: number; missing: number; conflict: number; pending: number }>;
}

/**
 * 应用重关联计划的落盘留痕（决策 U8：一次 apply 必须可撤销，光靠导入前快照退不掉本地域写入）
 *
 * 每面存的都是 **apply 之前本机那一份**，不是「本次写了哪些主键」。区别在覆盖那支：
 * 本机已经看过这一集时，apply 是把旧行换掉而不是新增，撤销若按主键删就等于把用户自己的
 * 进度一起删了（12-10 模拟器实测踩过：进度行从 86 变 85，本机那条没了）。`prev === null`
 * 才代表这批真的新建，撤销才允许删。
 */
export interface RelinkApplyJournal {
  sessionId: string;
  appliedAt: number;
  /** 逐版本进度：`prev` 是 apply 前本机那一行，没有则 null */
  progress: Array<{ id: string; prev: PlaybackProgressRecord | null }>;
  /** 识别确认：按 fileId 留 apply 前那一行 */
  parseOverrides: Array<{ fileId: string; prev: LocalParseOverride | null }>;
  /**
   * 人工封面按**目录**留整份 before-image，而不是逐条留 fileId。
   * 同目录两条指定连着写回时，逐条撤销会把「上一张」和「这一张」都恢复回去，
   * 破坏「一个目录只留一条」的不变量（MD-03 口径）；整目录恢复则永远是 apply 前那个状态。
   */
  posterDirs: Array<{ rootId: string; dirPath: string; before: LocalPosterOverride[] }>;
  /** NFO 元数据：按 workId 留 apply 前那一行（撤销走整根替换，所以带上 rootId） */
  workMetadata: Array<{ rootId: string; workId: string; prev: LocalWorkMetadata | null }>;
  /**
   * 片单条目（HI-02 批次 C）：按条目主键留 apply 前那一行。
   *
   * 写回只改 `nav` 与 `pendingRelink` 两格，但留整行而不是留那两格：撤销那一刻
   * 用户可能已经改过备注或顺序，整行放回才是「apply 之前的样子」的原口径。
   */
  collectionItems: Array<{ itemId: string; prev: CollectionItemRecord | null }>;
  /** kv 三族：按本机键留整行（含 `updatedAt`，恢复后与 apply 前逐字节一致） */
  kv: Array<{ key: string; prev: { key: string; value: unknown; updatedAt: number } | null }>;
  /**
   * apply 消费掉的暂存行原样留着：撤销要能把它们放回去，否则这批在报告页凭空消失，
   * 用户既看不到「还没写回的数据」，也无法重新匹配再写。
   */
  staged: RelinkItem[];
  /** 各界面的「会撤掉 N 条」计数（撤销范围 = 本会话累计写回的每一个根） */
  counts: {
    progress: number;
    parseOverride: number;
    posterOverride: number;
    workMetadata: number;
    kv: number;
    collectionItem: number;
  };
}

/** 用户手工指认的一条绑定（决策 V3：只允许在 `missing` / `conflict` 上做，且要二次确认） */
export interface RelinkManualAssignment {
  portableKey: string;
  kind: RelinkKind;
  fileId: string;
}

/** 重关联计划：匹配算完、应用之前的可审阅形态 */
export interface RelinkPlan {
  sessionId: string;
  report: RelinkReport;
  /** 逐条落库动作的便携快照，apply 只做重放（决策 V2：匹配与写库分离，审阅的数即写入的数） */
  items: Array<{
    portableKey: string;
    kind: RelinkKind;
    match: RelinkMatch;
    matchLevel: RelinkMatchLevel | null;
    rootId: string;
    fileId: string | null;
    workId: string | null;
  }>;
}
