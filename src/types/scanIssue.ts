import type { Timestamp } from './primitives';
import type { MediaType } from './media';
import type { DownloadSubtitlePolicy, HlsQuality } from './download';
import type { PlaybackRate, ResizeMode, Sensitivity, SubtitleSettings, ThemeMode } from './settings';
import type { LocalScanState } from './localScan';
import type { BackupSettings } from './backup';
import type { DanmakuSettings } from './danmaku';
import type { AiSettings } from './aiAssistant';
import type { SubtitleProviderSettings } from './subtitleWorkbench';
import type { MetadataScrapeSettings } from './metadataScrape';
import type { EpgSourceLimits } from './liveEpg';

/** 键位槽位名单定义在识别层（同为 type-only），避免「有哪些可改的档」在本仓有两份清单 */
import type { ShortcutMap } from '@/player/keyboardActions';

/* ---------- 扫描报告与修复队列（IM-04） ---------- */

/**
 * 修复队列的七类问题，逐类对应方案 IM-04 的失败聚合口径。
 *
 * 刻意与批次 B 的新表 `localScanIssues` 不同名：那一行是**扫描时留下的证据**，
 * 这一组是**界面要说出口的类别**。证据可以缺（今天没记），类别不能说没有——
 * 缺证据由 `LocalReportCategory.evidence` 说话，而不是把一类从枚举里删掉。
 */
export type LocalReportIssueKind =
  /** 条目可用性为 `permission_required`：授权掉了或 provider 不给读 */
  | 'permission'
  /** 条目可用性为 `missing`：上一轮见过、这一轮整根读完没见到 */
  | 'missing'
  /** 文件名认不出季集 / 把握度低 / 年份各执一词（`needsReviewCount` 那一格） */
  | 'unparsed'
  /** 白名单外被跳过的条目（`stats.skippedByExt`）：不是故障，是「不收」 */
  | 'ext_skipped'
  /** 枚举失败的目录（`stats.failedDirs`），其中权限类的路径在 `permissionDirs` 里 */
  | 'dir_failed'
  /** 侧车字幕编码读不通（MD-04 的失败码）：只有真去读一次才知道，见批次 E */
  | 'subtitle_codec'
  /** 改名/移动后没接上旧条目的新文件（`stats.unmatched`）：BUG-04 批次 C */
  | 'rematch_unmatched';

/**
 * 一类问题今天能说到什么程度。三档互斥，界面每档都有一句可说的话：
 *
 * - `items`：有数、且有可逐条操作的明细（批次 A 的明细是**目录粒度**，非条目粒度）；
 * - `count_only`：只有台账给得出的总数，明细没被记下来——说得出「有几条」，说不出「是哪条」；
 * - `unavailable`：这一类今天没有证据来源。`count` 必为 `null`，界面写「未知」，
 *   **绝不折算成 0**（把不知道说成没有，正是这条队列最不该犯的错）。
 */
export type LocalReportEvidence = 'items' | 'count_only' | 'unavailable';

/** 报告里一行明细（批次 A 全部来自 `localWorks` / 台账，因此是目录粒度） */
export interface LocalReportItem {
  kind: LocalReportIssueKind;
  /** `dir` = 这一行代表一个目录（`path` 是目录相对路径）；`file` 留给批次 B 的条目级证据 */
  level: 'dir' | 'file';
  /** 相对根的目录路径，`/` 分隔；根目录本身为 `''`（与 `LocalWorkRecord.dirPath` 同口径） */
  path: string;
  /** 展示名：目录最后一段；根目录念根名由界面负责，这里不猜 */
  name: string;
  /**
   * 这一行的量级，语义随 `kind` 变，由 `LOCAL_REPORT_ISSUE_META.countLabel` 说明：
   * 不可用两类 = 该目录内**非 available 的视频数**（`fileCount - availableCount`，
   * missing 与 permission_required 在这两格里分不开，所以两类的这个数字可以相等）；
   * 待确认 = 该目录的 `needsReviewCount`；台账类为 `null`。
   */
  count: number | null;
  /** 该目录内视频总条数（无投影行为 `null`，不是 0） */
  total: number | null;
  /** 该目录内条目最近一次被见到的时刻（`LocalWorkRecord.lastScannedAt`）；无证据为 `null` */
  at: number | null;
  /** 这一行的补充说明（例如「其中若干条是权限问题」），只给界面念，不参与判定 */
  note: string | null;
}

/** 一类问题的汇总视图 */
export interface LocalReportCategory {
  kind: LocalReportIssueKind;
  evidence: LocalReportEvidence;
  /** 总数；`unavailable` 时为 `null`。`count_only` 与 `items` 时来自各自的唯一来源 */
  count: number | null;
  /**
   * 其中已被用户标「不再提醒」的数量（IM-04 批次 C）。只有台账两类（`ext_skipped` /
   * `dir_failed`）可能有非零值——忽略按路径记，只有这两类有逐路径证据可对；
   * 投影类的计数是条目级投影，没有可指认的路径身份。`count` 不减它：总数仍是台账真值，
   * 「还剩几条要动手」由 `pendingKinds` 按 `count - ignored` 另算。
   */
  ignored: number;
  /** 有界明细（`LOCAL_REPORT_ITEM_LIMIT` 条），`count_only` / `unavailable` 时为空数组 */
  items: LocalReportItem[];
  /** 明细或整根读数被上限截断：界面必须写「可能还有未列出的」，不能把列出的当全部 */
  truncated: boolean;
  /** 为什么只有计数 / 为什么读不到，一句人话；`items` 且无保留意见时为 `null` */
  note: string | null;
}

/** 报告能不能说数字。四态与 `LocalOverviewStatus`（HM-01 批次 B 的概览读模型）逐字一致，
 *  刻意在类型层重述而不是让 `types` 反向 import 服务层；服务里两处共用同一份判定逻辑。 */
export type LocalReportStatus = 'ready' | 'no_run' | 'running' | 'failed';

/** 单个根的扫描报告（IM-04 批次 A 的读模型，`localScanReportService` 的唯一产出） */
export interface LocalRootReport {
  rootId: string;
  /** 与概览读模型同一套四态：`ready` 才可以说数字，`running` 刻意不读 */
  status: LocalReportStatus;
  /** 读数来自哪一轮；`no_run` 时为 `null` */
  runId: string | null;
  runState: LocalScanState | null;
  /** 那一轮的落定时刻；未落定为 `null` */
  finishedAt: number | null;
  /** 各类齐全：缺证据的类也在，只是 `evidence: 'unavailable'` */
  categories: Record<LocalReportIssueKind, LocalReportCategory>;
  /**
   * 已知且非零的类别，按 `LOCAL_REPORT_ISSUE_META` 的固定顺序。
   *
   * 刻意不做「待处理总数」：`permission` / `missing` / `unparsed` 的单位是**条目**，
   * `dir_failed` 的单位是**目录**，`ext_skipped` 干脆不是故障（白名单外，本来就不收）。
   * 把三种单位加成一个数是假精确，界面按类别念各自的那句才说得通。
   */
  pendingKinds: LocalReportIssueKind[];
  /** 至少一类没有证据：界面因此不能说「没有问题」，只能说「已核对的部分没有问题」 */
  anyUnknown: boolean;
  /** 本轮台账记得的枚举失败目录数（`stats.failedDirs`），`ready` 之外为 `null` */
  failedDirs: number | null;
  /**
   * 同路径重复行的归并读数（BUG-03 批次 B），一句话或 `null`。
   *
   * 只有本轮真合并过才有话可说；`null` 涵盖两种情形——老台账没这两格、以及这一轮一条重复都没有。
   * 界面按 `null` 整句不出现，不写「合并 0 条」（那是把没发生的事念出来）。
   */
  mergeNote: string | null;
  /** 本次核对耗时（毫秒），供真机读数写进文档 */
  durationMs: number;
}

/**
 * 多根合并后的首页视图（`localScanReportService.summarize` 的产出）。
 *
 * 某一类跨根合并后仍可能没有证据（那个根读不到），所以 `counts` 的值域含 `null`：
 * 「有根没核对成功」不能把整类折成 0，也不能折成「其它根加起来那么多就是全部」。
 */
export interface LocalReportSummary {
  /** 至少一根 `ready`：各类的数字才可以说出口 */
  ready: boolean;
  anyFailed: boolean;
  anyRunning: boolean;
  anyNoRun: boolean;
  counts: Record<LocalReportIssueKind, number | null>;
  /**
   * 各类已被忽略的数量（IM-04 批次 C），只累计 `ready` 的根。非 ready 根连报告都没读出来，
   * 它的忽略数不知道——把别的根的数字填进来冒充整类，与 `counts` 遇 null 时的口径同罪。
   */
  ignored: Record<LocalReportIssueKind, number>;
  pendingKinds: LocalReportIssueKind[];
  anyUnknown: boolean;
}

/**
 * 本地条目识别结果的把握度（MD-01 / 决策 X1）。
 *
 * 前三档是解析器给的：`high` = 文件名里写了明确季集标记，`medium` = 只命中模板层线索
 * （纯数字集号、年份、画质标记），`low` = 只剩目录名或什么都没命中。`'user'` 由用户确认那一层写：
 * 那是用户确认而不是推断结果，混进同一枚举，界面就没法回答「这条是我看的还是它猜的」。
 */
export type LocalParseConfidence = 'high' | 'medium' | 'low' | 'user';

/**
 * 一行的封面是怎么来的（MD-03 批次 A）。
 *
 * 只有两档是有证据的：`'dir-image'` = 这个目录里确实有一张图，按 `fileId` 指得到它；
 * `'user'` = 用户在这个目录的候选里挑过一张（批次 C）。**没有**「在线元数据海报」这一档：
 * 本地作品没有 `mediaId`、也没有跨源匹配链路（属 MD-02），把它写进枚举就是给一个
 * 今天填不出来的值留位置。NFO `<thumb>` 同样属 MD-02（本地链路今天不解析 NFO 文本）。
 */
export type LocalPosterSource = 'dir-image' | 'user';

/**
 * 封面的身份（不是地址）。
 *
 * 刻意不带 URL：`blob:` 地址是会话级的、且要等原生读图回来才有，落库等于把一次
 * 异步产物当成事实存下来（下次启动它必然是废的）。渲染侧按 `fileId + revision`
 * 现算缓存键（`localFileCacheKey`），文件换内容 → 代次 +1 → 键变 → 旧封面自动失效。
 */
export interface LocalPosterRef {
  fileId: string;
  /** 取封面那一刻的 `LocalFileEntry.revision`（缺省按 1 读，口径同 `revisionOf`） */
  revision: number;
  source: LocalPosterSource;
}

/**
 * 本地作品投影的一行（DB v11 / `localWorks` store，HM-02B / 决策 U1）。
 *
 * **本批的「作品」= 一个目录**：`workId = rootId + 目录相对路径`，`title` 取目录名。
 * 这不是产品意义上的最终作品身份——跨源合并与多来源标题归属仍属 MD-02。正因为它是
 * 派生数据、随时可以整根重建，才允许落库；**任何用户数据都不许按 `workId` 存**
 * （进度、收藏、标记一旦绑上去，将来换键就等于凭空丢数据；用户确认按 `fileId` 存，见 MD-01 批次 C）。
 *
 * MD-01 之后本行多了六个识别字段（`year / mediaKind / episodeCount / parsedTitle /
 * parseConfidence / needsReviewCount`）：它们全部**可选**，因为 v11 的存量行没有这几格，
 * 读出来按「未知」处理即可，不必为此升版本。**空 = 还不知道**这条口径不变——
 * 认不出年份就留 `null`，不许回落 `0`；认不出类型也不许填 `'other'`。
 * PL-01 起补上版本数三格（`multiVersionEpisodes / maxVersionsPerEpisode / versionCount`，同样可选）：
 * 判不出集号时仍留 `null`，不拿「单文件」冒充「单版本」。
 *
 * 本行那三格 `year / mediaKind / episodeCount` 是**文件名推断**的结果；同名的三格另有两处来源——
 * 用户的显式确认（`localParseOverrides`，DB v12，按 `fileId` 钉）和目录级 NFO 的声明
 * （`workMetadata`，DB v14，按 `workId` 关联）。三者同时存在时按方案 §5.3 的优先级取：
 * **用户确认 > NFO（文件里写着的）> 文件名推断**，上一级没写的格子才由下一级补上——
 * 推断值冒充声明值是把猜的当真的，反过来丢弃声明则是把已知的当没有。
 */
export interface LocalWorkRecord {
  /** `rootId` + 目录相对路径（根目录本身为空串），见文件头注释的语义边界 */
  workId: string;
  rootId: string;
  /** 相对根的目录路径，`/` 分隔、无前导斜杠；根目录本身为 `''` */
  dirPath: string;
  /** 目录最后一段；根目录取 `LocalRootRecord.displayName` */
  title: string;
  /** 该目录内 `kind === 'video'` 的条数 */
  fileCount: number;
  /** 该目录内 `kind === 'subtitle'` 的条数 */
  subtitleCount: number;
  /** 目录内存在与某视频同主干（或主干 + `.` 前缀）的字幕，口径同 HM-01 */
  hasSubtitle: boolean;
  /** 目录内任一**视频**被判为 `missing`（只由干净轮的收尾对账写入）；海报/nfo 缺失不算 */
  hasMissing: boolean;
  /** 目录内任一**视频**被判为 `permission_required` */
  hasPermissionIssue: boolean;
  /** 目录内可用性为 `available` 的**视频**条数（「仅看可用」筛选的依据） */
  availableCount: number;
  /** 该目录文件 `lastSeenAt` 的最大值，界面按它排「最近扫描」 */
  lastScannedAt: number;
  /**
   * SE-02 批次 B：该目录内**视频**字节数之和。任一行读不到体积（服务端没给 / stat 失败）
   * 整格就是 `null`（决策 U7①）——一个偏小的和会被当成「这部片就这么大」，比空着更难发现。
   * 缺格 = 投影还没按新口径重建过，与 `null` 在界面上同义（都念「大小未知」）。
   */
  totalSize?: number | null;
  /**
   * SE-02 批次 B：该目录内最早的 `LocalFileEntry.firstSeenAt`（决策 U8①）——
   * 与首页「最近入库」用的是同一个字段，两处不会给出矛盾的「哪部更新」。
   * 它是「本库第一次见到这个文件」，不是文件系统的创建时间，界面上叫「入库时间」。
   */
  addedAt?: number | null;
  /** 产出这一行的扫描轮次 */
  sourceRunId: string;
  /** 产出这一行时该根的扫描代次，写事务里与根记录比对 */
  scanGeneration: number;
  /** 投影构建时刻；重建按根整体替换，所以同根内此值一致 */
  builtAt: number;
  /* ---- MD-01 起的识别结果（可选，v11 存量行读出来就是「还没算过」） ---- */
  /** 目录内**一致**的年份证据；没有证据或互相矛盾时为 `null`，不回落 0 */
  year?: number | null;
  /** 类型：≥2 个不同集号或任一文件写了明确季集标记算剧集；单文件且它自己读得出片名/年份算电影；其余 `null`（不冒充 `'other'`） */
  mediaKind?: MediaType | null;
  /** 已识别集数：只在目录内**每个**视频都拿到集号时给数，否则 `null` */
  episodeCount?: number | null;
  /** PL-01：有 ≥2 个文件的集数；集号判不齐时为 `null`（不写 0） */
  multiVersionEpisodes?: number | null;
  /** PL-01：单集最多版本数；集号判不齐时为 `null` */
  maxVersionsPerEpisode?: number | null;
  /** PL-01：作品级版本数（单版本 = 1），供片库筛选；判不出为 `null` */
  versionCount?: number | null;
  /** 文件名里一致的那段片名（≥2 个文件同写法才成立）；`title` 仍是目录名，界面上谁用哪一格见 MD-01 批次 D */
  parsedTitle?: string | null;
  /** 上面几格合起来的把握度；`'user'` 留给用户确认覆盖（批次 C） */
  parseConfidence?: LocalParseConfidence | null;
  /** 该目录内需要用户过目的文件条数（把握度 low 的 + 年份矛盾里各执一词的 + 确认过但内容已换的），片库卡片念成「N 个待确认」 */
  needsReviewCount?: number;
  /**
   * MD-03 批次 A 起有封面就是「目录里那张图」，`null` / 缺格 = 这个目录没有可用图片。
   * 缺格与 `null` 在这里同义（v11/v12 存量行没这一格，重建即补），不另设「还没算过」态：
   * 投影整根本就来者不拒，界面上「没图」与「没算」都只能显示占位，分开说反而是假精确。
   */
  poster?: LocalPosterRef | null;
}

/** SE-01：倒排行的字段来源。权重只用于同一 token 多字段撞车时取最大，不参与界面展示 */
export type LocalSearchField = 'title' | 'parsedTitle' | 'dir' | 'fileName';

/**
 * SE-01：本地搜索索引的一行。主键 `[token, workId]`，所以一个作品的一个 token 只占一行，
 * 同一 token 出现在多个字段时由 tokenizer 取最高权重。`rootId` 只用于整根替换与移除根清账。
 */
export interface LocalSearchIndexRow {
  token: string;
  workId: string;
  rootId: string;
  field: LocalSearchField;
  weight: number;
}

/**
 * 用户对**一个视频文件**识别结果的确认（DB v12 / `localParseOverrides`，MD-01 决策 X4）。
 *
 * 三条口径决定了这张表长成什么样：
 *
 * 1. **主键是 `fileId` 不是 `workId`**。作品行是目录投影、随时整根重建，把确认绑在它上面，
 *    将来改「作品」的定义就等于凭空丢掉用户的确认（`LocalWorkRecord` 文件头那条纪律）。
 *    `fileId` 反过来不稳定——它由 `newId()` 随机生成，所以这张表**不进备份**：换机重扫必然
 *    换值，搬过去的确认指不到任何文件（本域不升 `BACKUP_SCHEMA_VERSION`）。
 * 2. **只存 `patch`，不存整份解析结果**。没写的格子由解析器说话——一次确认不必把六格全钉死，
 *    也让「改了集号」与「连片名一起改了」在数据上区别得开。
 * 3. **`revision` 是这条确认还成不成立的唯一依据**。改名 / 移动不换 `fileId`、也不加代次，
 *    确认照旧生效；同路径换内容会让 IM-03 把 `revision` +1，那条确认描述的就不是现在这个文件了，
 *    于是判过期、重新进待确认队列，但**行留着**——用户的话不该被一次内容变化悄悄抹掉。
 */
export interface LocalParseOverride {
  /** `LocalFileEntry.id`：一条确认钉在一个文件身份上，不钉在路径上 */
  fileId: string;
  rootId: string;
  /** 确认那一刻的相对路径，仅供面板念「你确认过的是这条」，不参与任何判定 */
  relativePath: string;
  /** 确认那一刻的文件名叶子，同上（改名后仍能看出改了什么） */
  name: string;
  /** 确认那一刻的 `LocalFileEntry.revision`（缺省按 1 读）；与当前不等即判过期 */
  revision: number;
  patch: LocalParseOverridePatch;
  confirmedAt: number;
}

/** 用户确认的字段子集：只覆盖写了的那几格 */
export interface LocalParseOverridePatch {
  title?: string | null;
  year?: number | null;
  season?: number | null;
  episode?: number | null;
  episodeTitle?: string | null;
}

/** 用户为某部作品指定的封面（DB v13 `localPosterOverrides`，MD-03 批次 C） */
export interface LocalPosterOverride {
  /**
   * 用户挑中的那张图的 `LocalFileEntry.id`。**主键是它，不是 `workId`**：
   * `localWorks` 是整根可删表重写的派生投影（决策 X4 的同一条理由），而「用这张图」这句话
   * 说的是一个真实文件，钉在文件身份上才不会随下一轮扫描蒸发。
   */
  fileId: string;
  rootId: string;
  /**
   * 认领那一刻的目录相对路径（`''` = 根目录下的散图）。
   *
   * 它只用来做两件事：面板念「你在哪个目录里挑的」，以及「换一张就把上一张的账撤掉」
   * （一个目录只留一条）。**不参与生效判定**——图被移走目录时，这条跟着文件走，
   * 老目录自动退回推断口径，比留一条指不到东西的挂账诚实。
   */
  dirPath: string;
  /** 那一刻的图片文件名，只给面板念 */
  name: string;
  /** 那一刻的 `revision`（缺省按 1 读）；只作线索，不做闸门——用户认的是「这张图」，内容换了还是这张图 */
  revision: number;
  pickedAt: number;
}

/** 本地作品投影在单根上的重建结果（服务层与界面之间的一句话契约） */
export type LocalWorkProjectionOutcome =
  | 'rebuilt'
  | 'skipped_dirty_run'
  | 'skipped_not_clean_terminal'
  | 'fenced'
  | 'failed';

export interface LocalWorkProjectionReport {
  rootId: string;
  outcome: LocalWorkProjectionOutcome;
  works: number;
  files: number;
  durationMs: number;
  /** `failed` 时的原文原因，只进日志与详情，不当用户文案 */
  reason: string | null;
}

/**
 * 一格里数据的出处（MD-02 / 决策 U4）。
 *
 * 沿用 `SkipBoundary` 那条纪律：机器读出来的与用户手填的永远不混成一类，消费方必须能
 * 看到「这一格是谁说的、什么时候说的」。本批只会写入 `'nfo'`；`'user'` 与 `'accepted'`
 * 是决策 U1 推迟到作品身份键稳定之后的档位——留联合位而不留实现，是为了让读侧的优先级
 * 今天就能按最终形状写，不必等覆盖机制上线时再重写一遍判定。
 */
export type MetadataFieldSource = 'user' | 'accepted' | 'nfo';

export interface MetadataFieldProvenance {
  source: MetadataFieldSource;
  /** 0~1。NFO 是文件的显式声明，本批恒为 1；不引入打分模型（打分属 MD-01 的文件名层） */
  confidence: number;
  /** 采集时刻（本服务写入的时间），不是 NFO 的 mtime——mtime 可被 touch 改，说不得「我们何时知道」 */
  updatedAt: number;
}

/** `LocalWorkMetadata` 里可被独立标注出处的字段（四维自 SE-02 批次 G 起） */
export type MetadataField =
  | 'year'
  | 'mediaKind'
  | 'episodeCount'
  | 'actors'
  | 'directors'
  | 'genres'
  | 'countries';

/**
 * 一条作品元数据（DB v12 / `workMetadata` store，MD-02）。
 *
 * 与 `localWorks` 分表放（决策 U4）的原因有两条，都是那两条纪律的延续：
 *
 * 1. `localWorkProjectionService` 的目录结算被定义为「全部是事实，不含推断」，且写入口只有
 *    「整根替换」。NFO 读出来的值是**外部声明**（可能写错、可能是分集级），混进投影行会
 *    让那句「只含事实」不再成立，还会让一次无关的投影重建顺手清掉元数据。
 * 2. 采集节奏不同：投影只在干净整轮后重建，元数据只在「NFO 内容变了」时重读。合成一张表
 *    就要在每轮重建里带上一次桥调用，而投影服务今天恰恰是靠「不碰桥」才敢整根重跑。
 *
 * **刻意没有 `title`**：NFO 的 `<title>` 与用户认得的那个目录名不是一回事，在覆盖编辑与
 * 「为什么这样显示」一起上线（决策 U1 推迟的批次）之前替换列表标题，只会让用户找不到
 * 自己那个目录，而且无从得知名字换了。年份/类型/集数没有这个问题——它们本来就没人知道。
 *
 * 不进备份：内容全部可由 `<root>/…/tvshow.nfo` 重算，搬过去只会搬出一份过期声明
 * （口径同 v9 `localRoots` / v10 `localFiles` / v11 `localWorks`，见 migrations 头）。
 *
 * 键的语义跟着 `workId` 走，因此**同样不许被用户数据引用**（见 `LocalWorkRecord` 的警告）：
 * 这张表是「采集结果」而不是「用户资产」，`workId` 换键的后果是重采一次，而不是丢东西。
 */
export interface LocalWorkMetadata {
  /** 与 `localWorks.workId` 同源（`localWorkIdOf(rootId, dirPath)`） */
  workId: string;
  rootId: string;
  /** 冗余存一份目录路径：`workId` 换语义时这是唯一能重绑定上的信息 */
  dirPath: string;
  /** 以下三格只在 NFO 真的声明了值时出现——缺格就是「没读到」，不是 0 也不是 'other' */
  year?: number;
  mediaKind?: MediaType;
  episodeCount?: number;
  /**
   * 四维（SE-02 批次 G）：同样是「NFO 真写了才有」——缺格 = 这份 nfo 没写 / 这个目录没采到，
   * 空数组不会出现（写的时候按长度 > 0 才落格，读侧因此不必区分「没写」与「写了个空列表」）。
   * 上限 `LOCAL_META_LIST_CAP` 截断后的演员表就是手里这一份，第 41 个筛不到，界面对应那句话。
   */
  actors?: string[];
  directors?: string[];
  genres?: string[];
  countries?: string[];
  /**
   * 写出这行时用的解析口径代次（`LOCAL_NFO_PARSE_VER`）。缺省按 0 读 = 批次 G 之前采的行。
   *
   * 它是幂等快路的第三个判据：只比对 `nfoFileId + nfoRevision` 的话，「文件没变」会永远等于
   * 「这行不用重采」，于是解析层新读的四维对存量库永远补不上——旧行会自己声称它是完整的。
   */
  parseVer?: number;
  /** 逐格出处；某格有值但这里没有对应项 = 老数据，界面按「来源未知」处理 */
  provenance: Partial<Record<MetadataField, MetadataFieldProvenance>>;
  /** 采自哪个文件的相对路径（同目录内按 `tvshow > movie > series` 择一） */
  nfoPath: string;
  /** 该 nfo 的 `localFiles.id`，桥读取与排错都靠它 */
  nfoFileId: string;
  /** 采集时该 nfo 行的内容代次（缺省按 1 读）——重采与幂等的唯一判据 */
  nfoRevision: number;
  builtAt: number;
  sourceRunId: string;
  /** 采集时所持的扫描代次，写事务里与根记录比对 */
  scanGeneration: number;
}

/** 单根一轮 NFO 采集的结果（服务层与界面/日志之间的一句话契约） */
export type LocalMetadataOutcome =
  | 'collected'
  | 'skipped_dirty_run'
  | 'skipped_not_clean_terminal'
  | 'fenced'
  | 'failed';

export interface LocalMetadataReport {
  rootId: string;
  outcome: LocalMetadataOutcome;
  /** 这一轮写入的元数据行数 */
  rows: number;
  /** 因预算没读的 nfo 数（不写任何行，下轮补） */
  skippedBudget: number;
  /** 读了但拿不准（截断 / 解码失败 / 桥报错）而保留旧行的 nfo 数 */
  unreadable: number;
  /** 成功读到但内容不含任何一格，据此删掉了旧行 */
  cleared: number;
  dirs: number;
  durationMs: number;
  reason: string | null;
}

export interface PlayerSettings {
  defaultRate: PlaybackRate;
  autoPlayNext: boolean;
  seekStepSec: number;
  longPressRate: number;
  subtitle: SubtitleSettings;
  /**
   * 记忆音量（P1-4）：仅退出播放页时写回，且只在退回「播放器倍率」的路径
   * （Web / 原生能力缺失）使用。原生下音量落在系统媒体音量档位上，系统自己就
   * 记住了，回填反而会覆盖用户在其它 App 或实体按键上的调整。
   *
   * 亮度不做记忆：每次进入播放页都以系统当前背光为起点。
   */
  lastVolume: number;
  /** 画面比例模式（P1 新增） */
  resizeMode: ResizeMode;
  /** 片头/片尾胶囊是否倒计时结束自动跳；关掉则只提示，点了才跳 */
  autoSkipIntro: boolean;
  /**
   * G-A03：进度条拖动磁吸强度 0~100（默认 60）。
   * 0 = 关闭：不画刻度、不吸附、无触觉，行为与该功能上线前一致。
   */
  seekDetent?: number;
  /**
   * G-A09：双指捏合切画幅开关（默认开）。
   * 关掉后播放画面上的第二指回到「什么都不做」——与功能上线前一致。
   */
  pinchResizeEnabled?: boolean;
  /**
   * C-09 画面氛围光开关（默认开）。
   * 原生 ExoPlayer 引擎拿不到画面像素时会被播放器自动关掉并写回，不是用户手动关的。
   */
  ambilight?: boolean;
  /** C-09 氛围光强度 0~100（默认 85）；只影响渐变峰值不透明度，不影响取样成本 */
  ambilightIntensity?: number;
  /**
   * B2：切后台继续播放（默认关，保持既有「切后台即暂停」行为）。
   * 仅原生引擎生效——WebView 的 video 在后台会被系统挂起，开了也播不动。
   */
  backgroundPlayback?: boolean;
  /**
   * X4 自定义快捷键：只存「与出厂值不同」的那几格，缺的格按 `DEFAULT_SHORTCUTS` 走。
   * 存稀疏副本而不是整表，是为了让出厂键位以后还能改——抄一份满表等于把出厂值冻在抄写那一刻。
   * 真值与清洗都在识别层（`sanitizeShortcuts`），界面上只有一处入口，且仅 Web/桌面渲染。
   */
  shortcuts?: Partial<ShortcutMap>;
}

export interface GestureSettings {
  sensitivity: Sensitivity;
  /** 水平满屏拖动映射的最长秒数 */
  seekMaxSec: number;
}

export type DownloadSpeedLimit = 'low' | 'medium' | 'high' | 'unlimited';

export interface DownloadSettings {
  concurrency: 1 | 2 | 3;
  wifiOnly: boolean;
  autoResume: boolean;
  /** 下载限速档位（low=512KB/s, medium=2MB/s, high=5MB/s, unlimited=不限速） */
  speedLimit: DownloadSpeedLimit;
  /** P0-6: HLS 分片并发下载数（3/6/8） */
  segmentConcurrency?: 3 | 6 | 8;
  /** EXT-04/FR-60：完成后是否转封装为 MP4（仅 Android 生效，默认开） */
  remuxToMp4?: boolean;
  /** EXT-04/FR-64：字幕随片下载策略（默认 preferred） */
  attachSubtitles?: DownloadSubtitlePolicy;
  /** EXT-04/FR-62：默认下载清晰度（默认 max；直链不受影响） */
  hlsQuality?: HlsQuality;
  /** EXT-04/FR-61：队列非终态任务上限（默认 200） */
  maxQueueTasks?: 50 | 100 | 200 | 500;
  /**
   * B6：看完 N 天后自动删除离线产物。`0`（默认）= 关闭。
   *
   * 只删产物与任务记录，不删观看进度；每次清理写一条可撤销记录（保留 7 天）。
   * 判定是逐集的，依据 `HistoryRecord.finishedEpisodes`，因此本版本之前看完结的集不会被回收。
   */
  autoCleanupAfterDays?: 0 | 3 | 7 | 30;
}

export interface AppSettings {
  schemaVersion: number;
  theme: ThemeMode;
  complianceVersion: number;
  complianceAcceptedAt: Timestamp | null;
  defaultSourceId: string | null;
  hideDemoContent: boolean;
  player: PlayerSettings;
  gesture: GestureSettings;
  download: DownloadSettings;
  searchHistory: string[];
  /** v1.7/CHG-24：内置推荐订阅清单可见性（默认开，见 settingsService 默认值） */
  showRecommendedSubscriptions?: boolean;
  /** v1.7/CHG-21 PoC：实验性原生播放引擎（ExoPlayer），默认关 */
  experimentalNativePlayer?: boolean;
  /** v1.7/CHG-22：弹幕设置（只读展示） */
  danmaku?: DanmakuSettings;
  /** v1.8/P4：网盘画质与线程配置 */
  netdisk?: NetdiskSettings;
  /** F02：AI 观影助手的端点与模型（Key 不在设置里，随备份出门等于把密钥交给备份文件） */
  ai?: AiSettings;
  /** F03：在线字幕 provider（默认未配置 = 零请求；这一组没有凭据字段，见类型注释） */
  subtitleProvider?: SubtitleProviderSettings;
  /**
   * F09：媒体库自动刮削（默认关 = 一个外部请求都不发）。
   * 与 `ai` / `subtitleProvider` 同一条理由：这一组**没有凭据字段**，TMDB 令牌单独存 KV
   * 且不在备份白名单内，见 `KV_KEY_METADATA_SCRAPE_TOKEN`。
   */
  metadataScrape?: MetadataScrapeSettings;
  /** 功能扩展-4：WebDAV 云备份配置 */
  webdav?: WebDAVSettings;
  /** EXT-05 phase1：定时备份 / 版本保留 / 加密配置 */
  backup?: BackupSettings;
  /** 功能扩展-9：暂停历史记录（隐私开关，默认关） */
  pauseHistoryRecording?: boolean;
  /** OPT-03：触觉反馈开关（默认开） */
  hapticEnabled?: boolean;
  /** 彩蛋池：趣味彩蛋总开关（NG 场记板 / 爆米花桶里程碑，默认开） */
  easterEggsEnabled?: boolean;
  /**
   * X8：海报主色驱动**整站**强调色（默认关 = 出厂琥珀金，与开启前逐字节一致）。
   * 打开后详情页 / 播放页那套「只染页面子树」的品牌色会一并挂到 `<html>`，
   * 首页、底栏、设置页跟着走；判定与落点见 `@/composables/useGlobalAccent`。
   */
  accentFromPoster?: boolean;
  /** OPT-06：自动进入画中画（页面不可见且正在播放时，默认关） */
  pipAutoEnter?: boolean;
  /**
   * OPT-04：搜索超时预算档位（缩放单源超时；缺省 = 'standard'，即既有
   * 站点 8s / 爬虫 20s / 其它 5s 的行为不变）。文案与倍率见 `@/shared/searchBudget`。
   */
  searchBudget?: 'fast' | 'standard' | 'patient';
  /** OPT-15：智能预加载开关（WiFi 环境下提示预加载内容，默认关） */
  smartPreloadEnabled?: boolean;
  /** OPT-15：预加载存储上限（MB），0 表示无限制 */
  preloadStorageLimitMb?: number;
  /** 批次2-6：后台探测线路开关（默认开，关闭后只依赖播放反馈记忆） */
  backgroundLineProbeEnabled?: boolean;
  /** EXT-06/FR-66：EPG 源上限（缺省取 constants 默认值） */
  epg?: EpgSourceLimits;
  /**
   * HM-03 批次 3：媒体库会话缓存上限档位（缺省取 constants 默认值，即 Y1 确认的那组数）。
   * 三份缓存的账活在模块作用域，不落库也不进备份之外的地方——这只是 `AppSettings` 的一格。
   */
  sessionCacheCaps?: SessionCacheCaps;
  updatedAt: Timestamp;
}

/** 媒体库会话缓存的四条上限（口径见 `libraryService.sessionCacheStats()`） */
export interface SessionCacheCaps {
  /** 聚合分页保留的「源 | 分类 | 筛选」组合键数 */
  aggregateKeys: number;
  /** 聚合溢出缓冲的合计字节估值上限 */
  aggregateBytes: number;
  /** 换源候选缓存的键数 */
  candidateEntries: number;
  /** 播放地址缓存的条数 */
  resolvedPlayEntries: number;
}

/** P4: 网盘画质与线程配置 */
export interface NetdiskSettings {
  /** 画质：auto/4K/1080P/720P/480P */
  quality: 'auto' | '4K' | '1080P' | '720P' | '480P';
  /** 下载线程数：1-8 */
  threadCount: number;
}

/** 功能扩展-4: WebDAV 云备份配置 */
export interface WebDAVSettings {
  /** WebDAV 服务器地址 */
  serverUrl: string;
  /** 用户名 */
  username: string;
  /** 密码/应用密钥 */
  password: string;
  /** 远程备份目录路径 */
  backupPath: string;
}
