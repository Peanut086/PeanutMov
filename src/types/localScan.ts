/* ---------- 本地扫描（IM-02） ---------- */

/**
 * 一次扫描的生命周期状态。
 *
 * `interrupted` 只由冷启动补标：进程被系统杀掉时没人有机会写这个值，
 * 所以它的判据是「上一轮进程留下的非终态 run」，不是进程内的某个标志。
 */
export type LocalScanState =
  | 'queued'
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'canceled'
  | 'interrupted';

/** 扫描的来路：只影响日志与界面措辞，不影响扫描行为 */
export type LocalScanTrigger = 'manual' | 'resume';

/** 条目分类，由扩展名判定（决策 V3 的白名单）。不认识的扩展名根本不入库 */
export type LocalEntryKind = 'video' | 'subtitle' | 'nfo' | 'image';

/** 本地文件指纹的档位（IM-03 / 决策 W2） */
export type LocalFileHashTier = 'none' | 'sample' | 'full';

/** 本地文件可用性（IM-03 / 决策 W3、W4）：缺省按 `available` 读，见 `LocalFileEntry.availability` */
export type LocalFileAvailability = 'available' | 'missing' | 'permission_required';

/**
 * Provider 枚举回来的单个目录条目（尚未落库的原始形态）。
 *
 * `size` / `mtimeMs` 允许为 null：SAF provider 不保证给（部分云盘实现返回 null），
 * Web 端要 `getFile()` 才有。缺就如实缺——IM-03 的指纹分级会把「拿不到」当成
 * 一个独立档位，而不是把 null 折算成 0 冒充「一个 0 字节的文件」。
 */
export interface LocalEntry {
  /**
   * 原生 = SAF documentId；Web = 相对根目录的路径（没有独立的文档 id 概念）。
   * 可为 null：个别 provider 不返回 DOCUMENT_ID 列，这种目录只能靠路径续扫，不能编一个假 id。
   */
  documentId: string | null;
  name: string;
  isDirectory: boolean;
  mimeType: string | null;
  size: number | null;
  mtimeMs: number | null;
}

/**
 * 一批枚举的结果（决策 V1：游标以目录为粒度）。
 *
 * `nextOffset` 非 null = 这个目录太大没取完，下次从该偏移续取；
 * 目录取完即为 null，调用方据此把游标推进到下一个目录。
 */
export interface LocalListResult {
  entries: LocalEntry[];
  nextOffset: number | null;
}

/** 播放定位：由 provider 交出，不含任何可播字节（Web 的 blob URL 除外） */
export interface LocalPlayableUri {
  scheme: 'content' | 'file' | 'blob';
  uri: string;
  mimeType: string | null;
  /** Web blob URL 的撤销句柄；原生侧为 undefined */
  revoke?: () => void;
}

/**
 * 采样取字节的入参（IM-03 / 批次 B）。
 *
 * 两个定位字段都要给得起：`documentId` 是原生主路径（SAF 的 id 是 `image:12345` 这种不透明
 * 值，从路径拼不出来），`relativePath` 是没有 id 时的兜底（Web 端本来就只有路径，个别
 * provider 也不返回 DOCUMENT_ID）。`size` 只是让原生少查一次 provider，**不能当断言**——
 * 枚举到取样的这段时间文件可能已经变了，桥以自己读到的实际大小为准回写。
 */
export interface LocalSampleFile {
  documentId: string | null;
  relativePath: string;
  size?: number | null;
}

/**
 * 读封面图的目标（MD-03 批次 B）。
 *
 * 与 {@link LocalSampleFile} 同构，所以直接是别名而不是第二个接口：两端定位一个文件的
 * 方式本来就该只有一套（`documentId` 主路径 + `relativePath` 兜底），复制一份字段表
 * 迟早会漂移成「采样能读的路径封面读不到」。
 */
export type LocalImageFile = LocalSampleFile;

/**
 * 一个文件的首尾采样（IM-03 / 决策 W2 的取数形态）。
 *
 * 为什么是「头 + 尾」而不是只读前 256KB：换内容最常见的是整段重编码，只按头算会把
 * 「头部一致、正片不同」的两部片子看成一份；全量读又是小时级代价（见 W2 的不预哈希）。
 * 桥把 base64 解成字节再交出来，上层永远只见 `Uint8Array`；某一段拿不到就是 null，
 * 不许拿空数组冒充「这段是空的」（空文件与读失败是两回事）。
 */
export interface LocalFileSample {
  head: Uint8Array | null;
  tail: Uint8Array | null;
  /** 读取时的真实大小；provider 不告诉就回 null，调用方只能按 stat 判 */
  size: number | null;
}

/** 扫描进度统计（随每批一起落库，重启后界面念的还是同一份） */
export interface LocalScanStats {
  /** 向系统看到过的**文件类**条目总数（含白名单外；目录另记在 `dirs`） */
  seen: number;
  /** 实际入库的条目数——决策 V6 的条目上限以此判定，否则十万个 `.txt` 会把扫描自己闸死 */
  written: number;
  /** 因不在扩展名白名单而跳过的条目数 */
  skippedByExt: number;
  /** 已走完（或被判定失败）的目录数，恒 ≥ `failedDirs` */
  dirs: number;
  /** 枚举失败的目录数（不中断整轮，逐目录记账） */
  failedDirs: number;
  /** 因超过深度上限（决策 V6）而没有进去的目录数——既不算走完也不算失败 */
  skippedByDepth: number;
  /**
   * IM-03 的四类账（决策 W3/W6）：本轮**新增**、**变化**（同路径 stat 变）、
   * **标为缺失**、**改名/移动配对成功**。全部可选：v10 存量台账没有这四格，
   * 读到缺省按 0（口径同 `activeScanId` 的 `?? null`），不做迁移回填。
   */
  added?: number;
  changed?: number;
  missing?: number;
  rematched?: number;
  /** 该算指纹却没算成的条目数：超出 `LOCAL_SCAN_HASH_BUDGET_PER_RUN`，或文件读不到 / 没有 Web Crypto（决策 W2 的闸门留痕） */
  hashSkipped?: number;
  /** 本轮因**目录级**授权失效被标成 `permission_required` 的条目数（决策 W4，界面「需权限 M」） */
  permissionMarked?: number;
  /** 配对工作量触顶（`LOCAL_SCAN_REMATCH_LIMIT`）而没处理的候选对数（决策 W6 的「未配对」） */
  unmatched?: number;
  /**
   * IM-04 批次 B：本轮已写进 `localScanIssues` 的逐条证据行数，按族分两格。
   *
   * 这两格只是**写入闸门**（触顶 `LOCAL_SCAN_ISSUE_CAP` 后不再落证据），不是展示口径：
   * 界面上的「N 条」永远取自 `skippedByExt` / `failedDirs`，那才是全量账。
   * 之所以放在台账里而不是 `count()` 现算：本 store 只有 `by-root` 一个索引，
   * 按族计数得再加一个复合键，而那个索引除了数数没有消费面（升级规则 1：建了删不掉）。
   * 续扫换 runId 后同一路径可能被再枚举一次，覆盖写会把计数多加 1——上限是保护值，
   * 差一条不影响判定，故不做去重（去重要多开索引，代价更大）。
   */
  issueExtKept?: number;
  issueDirKept?: number;
  /**
   * BUG-04 批次 C：本轮写进 `localScanIssues` 的「改名/移动没接上」证据行数。
   * 同上面两格一样只是写入闸门读数（触顶后不再落证据），展示总数取 `unmatched`。
   */
  issueRematchKept?: number;
  /**
   * BUG-03 批次 B：本轮归并掉的同路径重复**行数**（不是组数）与被搬到保留行上的用户数据项数。
   *
   * `duplicateDataMoved` 只数「搬过去的」，不数「丢掉本就过期/较旧的那一份」——后者没有
   * 任何用户事实换了主人，报进同一个数里等于虚报工作量。老台账读到缺省按「没做过归并」处理。
   */
  duplicatesMerged?: number;
  duplicateDataMoved?: number;
}

/**
 * IM-04 批次 B：逐条证据的族。批次 B 那两族是「一条一条能列出来」的既有事实——
 * 权限受限与文件不存在本来就是条目级状态（在 `localFiles.availability` 里，属整根现算），
 * 识别待确认在投影里，字幕编码则压根没探测。
 *
 * BUG-04 批次 C 加第三族 `rematch_unmatched`：配对失败以前只有一个数字，界面对
 * 「哪个新文件没接到旧条目上」一无所知。这一族是**本轮结论**而非历史账，
 * 每轮扫描先按族清账再写（见 `localScanIssueRepo.deleteByKind`），
 * 否则改名完成后旧答案还会挂在修复队列里。
 */
export type LocalScanIssueKind = 'ext_skipped' | 'dir_failed' | 'rematch_unmatched';

/**
 * 一条扫描逐条证据（DB v17 / `localScanIssues` store，IM-04 批次 B）
 *
 * 主键是 `stableId('lsi', rootId, kind, relativePath)`：同一路径在同一根里被反复枚举
 * 就是覆盖写，天然幂等；把 `runId` 放字段而不是键里，是为了让**续扫换轮**不至于把上一轮
 * 已经攒下的证据变成孤儿（决策见 migrations.ts 的 v17 登记）。
 */
export interface LocalScanIssue {
  id: string;
  rootId: string;
  /** 最后一次见到这条证据的扫描轮次（只做溯源与日志，不作为查询键） */
  runId: string;
  kind: LocalScanIssueKind;
  /**
   * `ext_skipped` / `rematch_unmatched` = 文件相对路径；`dir_failed` = 目录相对路径。
   * 分隔符统一 `/`，根目录为空串
   */
  relativePath: string;
  /**
   * `dir_failed` 存分类后的错误码（`E_PERMISSION_REQUIRED` 等）；
   * `rematch_unmatched` 存成因短码（`cap` / `ambiguous` / `sample_failed` / `hash_mismatch`，
   * 出处是 `localScanService.REMATCH_UNMATCHED_CAUSES`）；`ext_skipped` 留 null
   */
  code: string | null;
  /** 一句话说清是什么：`ext_skipped` 放扩展名，`dir_failed` 放报错摘要，`rematch_unmatched` 放成因文案 */
  detail: string;
  /** 最后一次写入时间 */
  at: number;
}

/**
 * IM-04 批次 C：一条「不再提醒」的忽略记录（kv 前缀族 `local-scan-ignored:`）。
 *
 * 键位是 `rootId|relativePath` 而不是 fileId：可忽略的两类里，`ext_skipped` 压根没有
 * fileId（没进 `localFiles`），`dir_failed` 是目录也没有——只有相对路径是两类共享的稳定
 * 身份。代价如实写进界面文案：文件改名或挪位置后忽略自然失效，下一轮会重新提示。
 */
export interface LocalScanIgnoreRecord {
  /** 忽略时给的一句话（界面原样念回）；允许空串 */
  reason: string;
  /** 忽略动作发生的时刻 */
  ignoredAt: number;
}

/** 恢复扫描需要的游标：待处理目录栈 + 当前目录内续取偏移（决策 V1） */
/**
 * 游标里的一个待扫目录（决策 V1 的「目录粒度」落点）。
 *
 * 定位信息两端都要存全，不能只存路径：原生 SAF 的 `buildChildDocumentsUriUsingTree`
 * 只认 provider 返回的 `document_id`，而它在 MediaProvider / MTP / 网盘类 provider 下是
 * `image:12345` 这种不透明值，**拼不出**「根 id + 相对路径」。只存路径的话，恢复扫描时
 * 就得从根逐级重枚举才能换回 documentId，深目录的代价直接压在续扫那一次上。
 */
export interface LocalScanCursorDir {
  /** provider 给的目录文档标识；`null` = 根目录，由 provider 自己从 tree uri 解析 */
  documentId: string | null;
  /** 相对根目录的路径，`/` 分隔，根目录为空串；Web 端下钻与索引导出都靠它 */
  path: string;
}

export interface LocalScanCursor {
  /** 栈顶优先（深度优先）；容量受 `LOCAL_SCAN_MAX_ENTRIES` 间接约束 */
  pendingDirs: LocalScanCursorDir[];
  /** 当前目录已取到哪个偏移；null = 从头开始 */
  offset: number | null;
}

/** 一条本地文件索引（DB v10 / `localFiles` store，IM-02） */
export interface LocalFileEntry {
  /**
   * 稳定的文件身份（决策 V2）：首次扫到时用 `newId()` 生成，之后**只随内容走不随路径走**。
   *
   * 刻意不由 `rootId + 路径` 派生：SAF 的 documentId 本身就是路径（`primary:Movies/a.mp4`），
   * 改个名就会换值，而 IM-03 要求「改名尽量保留 fileId」——派生键会把那条路堵死。
   */
  id: string;
  /** 归属的目录根（`LocalRootRecord.id`），与 `relativePath` 一起定位唯一一条 */
  rootId: string;
  /** 相对根目录的路径，分隔符统一 `/`；不含根目录名，改名/移动只改这一格 */
  relativePath: string;
  name: string;
  /** 小写扩展名，不含点；无扩展名为空串 */
  ext: string;
  kind: LocalEntryKind;
  /** 原生 = SAF documentId；Web 端没有这个概念，留 null */
  documentId: string | null;
  mimeType: string | null;
  size: number | null;
  mtimeMs: number | null;
  firstSeenAt: number;
  lastSeenAt: number;
  /** 最近一次见到它的扫描 id；IM-03 据此算「本次未出现 = 可能已删除」 */
  lastScanId: string;
  /**
   * 内容指纹（IM-03 / 决策 W2）：**默认不计算**，只在两处需要判「是不是同一份内容」时算——
   * 同路径但 stat 变了、以及消失集合 × 新增集合的改名配对。
   *
   * 语义是「最后一次可信的采样摘要」，不是「与当前内容一致」：stat 变了时这一格**先留着**，
   * 由 `hashTier='none'` 标成待重算——留着它才有东西可比（touch 还是真换内容、改名配对
   * 都靠这个对比），置 null 就等于把判断依据扔了。缺省 = v10 存量行从没算过（等同 `null`），
   * 不迁移、不回填（决策 W1）。
   * 采样口径见 `LOCAL_SCAN_SAMPLE_HEAD_BYTES` / `LOCAL_SCAN_SAMPLE_TAIL_BYTES`。
   */
  contentHash?: string | null;
  /**
   * 指纹的可信档：`none` = 没有可信指纹（没算过，或 `contentHash` 已是过期基线）；
   * `sample` = 头尾采样且与当前 stat 同步；`full` = 全量（接口留着，默认链路不接）。
   */
  hashTier?: LocalFileHashTier;
  /**
   * 内容代次（决策 W5）：只有「同路径且 stat 变（或哈希确认变）」才 +1；
   * 改名 / 移动配对成功只换 `relativePath`，这一格不动。缓存键 `fileId/revision` 靠它表达
   * 「这份内容变过」，缺省按 1 读（老行没这格）。
   */
  revision?: number;
  /**
   * 可用性（决策 W3/W4）：只有**干净走完的整轮**才有权把没见到的条目写成 `missing`；
   * 目录级 `E_PERMISSION_REQUIRED` 才写 `permission_required`。缺省按 `available` 读。
   */
  availability?: LocalFileAvailability;
}

/** 一次扫描任务（DB v10 / `scanRuns` store，IM-02） */
export interface LocalScanRun {
  id: string;
  rootId: string;
  /**
   * 同一根内递增的代次。写库时与 `LocalRootRecord.scanGeneration` 比对，
   * 不匹配的批写整批丢弃——这是「旧扫描覆盖新结果」的唯一防线，且必须在校验同事务内完成。
   */
  generation: number;
  state: LocalScanState;
  trigger: LocalScanTrigger;
  cursor: LocalScanCursor;
  stats: LocalScanStats;
  /** 当前正在枚举的目录（相对路径），只给界面念，不参与判定 */
  currentDir: string | null;
  startedAt: number;
  updatedAt: number;
  finishedAt: number | null;
  /** 终态为 `failed` 时的机器码（复用既有 ErrorCode，不新增） */
  errorCode: string | null;
  errorMessage: string | null;
  /**
   * 本轮**目录级** `E_PERMISSION_REQUIRED` 的目录相对路径（IM-03 / 决策 W4 的证据链）。
   *
   * 为什么记在台账而不是当场改条目：读不到的目录里那些行「现在到不了」，但同一条目可能同时
   * 被别的证据覆盖，且一次目录失败就整批写库会把事务边界搞乱——留给收尾对账一次处理，
   * 那里已经有代次闸门和上限。根级失败不记这里（W4：根都读不动时整轮已判失败，不动条目）。
   * 可选 + 不迁移：v10 存量行没这格，按空数组读。
   */
  permissionDirs?: string[];
}
