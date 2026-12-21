/* ---------- 本地目录根（IM-01） ---------- */

/** 根来自哪个端的哪种选择机制（决定"重新授权"这一步怎么走） */
export type LocalRootPlatform = 'android' | 'web';

/**
 * 权限状态（IM-01 / D5）。
 *
 * 口径：**这是最近一次探针的结果，不是系统的实时事实**。Android 没有「持久授权被撤销」的
 * 广播，Web 的句柄权限也只能问出来，所以状态只在探针命中的那一刻更新（决策 U3：
 * 接受"下一次探针时可见"，不加轮询）。界面必须把「核验于 X 前」一起显示出来，
 * 免得用户把缓存值当成系统现状。
 *
 * 刻意不叫 `PermissionState`：DOM 已经有同名全局类型（Permissions API 的
 * `granted | denied | prompt`），语义完全不同，重名会在读代码时互相污染。
 */
export type LocalRootState =
  /** 正在向系统核实（瞬态，不入库） */
  | 'checking'
  /** 系统侧有持久授权，且列举探针成功 */
  | 'granted'
  /** 授权已经不成立（用户撤销 / 从未持久化成功）→ 下一步：重新授权 */
  | 'revoked'
  /** 授权还在，但目录本身取不到（卷卸载、卡被拔、目录被删）→ 下一步：换位置或移除该根 */
  | 'missing'
  /** 能恢复但必须用户动手（Web 首次进入需要点击；原生重选目录）→ 下一步：授权 */
  | 'needs_action'
  /** 当前端没有这个能力（iOS / 桌面浏览器无 File System Access）→ 界面只说明，不给按钮 */
  | 'unsupported';

/** `queryPermission` / `requestPermission` 的返回值（Web 侧原样，不与 `LocalRootState` 混用） */
export type LocalPermissionDecision = 'granted' | 'denied' | 'prompt';

/**
 * Web 端 `FileSystemFileHandle.getFile()` 结果里本应用只用的几件事。
 *
 * `size` / `lastModified` / `type` 是元数据（IM-02 枚举用）；`slice` / `arrayBuffer`
 * 是 IM-03 批次 B 采样才引入的读内容面。刻意只给这两个方法——任何想「把整个文件读进
 * 内存」的改动都必须回到这里显式扩接口，GB 级误用能被类型检查挡住。
 */
export interface LocalFileMeta {
  readonly size?: number;
  readonly lastModified?: number;
  readonly type?: string;
  /** `File extends Blob`，切片仍是同一种形状，所以返回值继续用本接口 */
  slice?(start?: number, end?: number): LocalFileMeta;
  arrayBuffer?(): Promise<ArrayBuffer>;
}

/** Web 端 `FileSystemFileHandle` 的最小结构声明（IM-02 批次 B 起枚举要用） */
export interface LocalFileHandle {
  readonly name: string;
  getFile?(): Promise<LocalFileMeta>;
}

/**
 * Web 端 `FileSystemDirectoryHandle` 的最小结构声明。
 *
 * 不直接用 DOM 的 `FileSystemDirectoryHandle` 有两个原因：一是该类型在各 TS lib 版本里
 * 出现时间不一致，用它会让类型检查随 lib 版本抖；二是本应用**只用这几件事**（名字、
 * 权限问答、条目迭代、按名下钻），显式收窄后新增用法必须回到这里改，接口边界看得见。
 */
export interface LocalDirectoryHandle {
  readonly name: string;
  queryPermission?(details?: { mode?: 'read' | 'readwrite' }): Promise<LocalPermissionDecision>;
  requestPermission?(details?: { mode?: 'read' | 'readwrite' }): Promise<LocalPermissionDecision>;
  values?(): AsyncIterable<{ readonly kind: 'file' | 'directory'; readonly name: string }>;
  /**
   * IM-02 批次 B：按名字下钻。全部可选——真实浏览器一定有，但桩对象与旧记录里的
   * 句柄可能没有，桥层据此把「这句柄不会下钻」如实报成能力缺失，而不是抛给扫描循环。
   */
  getDirectoryHandle?(
    name: string,
    options?: { create?: false; mode?: 'read' | 'readwrite' },
  ): Promise<LocalDirectoryHandle>;
  getFileHandle?(
    name: string,
    options?: { create?: false; mode?: 'read' | 'readwrite' },
  ): Promise<LocalFileHandle>;
}

/** 一个本地目录根（DB v9 / `localRoots` store，IM-01） */
export interface LocalRootRecord {
  /**
   * 稳定的根身份：`localRootIdOf(uri)` = 根 uri 的哈希。
   * HM-02A 的 `LibraryQuery.rootId` 与路由参数 `root` 用的就是这个值，
   * 所以它必须**只由 uri 决定**：改名、重新授权、探针失败都不能换 id，
   * 否则用户手里的深链和后续扫描记录会跟着漂。
   */
  id: string;
  platform: LocalRootPlatform;
  /** Android：`content://…/tree/…`；Web：`local-fs:<目录名>#<随机串>`（句柄没有跨会话稳定 id，靠 nonce 区分同名不同目录） */
  uri: string;
  /** 用户可见目录名，取自系统返回值，不许从路径推导（中文与 SAF 文档名常带奇怪转义） */
  displayName: string;
  state: LocalRootState;
  /** 探针失败原文，只进日志与详情，不当用户文案用 */
  stateReason: string | null;
  /** 最近一次核验时刻；界面据此显示「核验于 X 分钟前」 */
  stateCheckedAt: number;
  /** IM-02 写入；未扫描过时为 null，界面显示「未扫描」而不是伪造时间 */
  lastScanAt: number | null;
  /**
   * IM-02：当前有权写这张表的扫描任务 id（决策 V1/V2 配套的写闸门）。
   *
   * 可选而非必填：v9 及更早的存量记录没有这一格，按 `?? null` 读（同 `migrations.ts`
   * 头部的字段变更规则），不为两个字段再动一次 store。
   */
  activeScanId?: string | null;
  /** IM-02：同一根的扫描代次，每次开始扫描 +1；批写时与 run 的 `generation` 比对 */
  scanGeneration?: number;
  addedAt: number;
  updatedAt: number;
  /**
   * 仅 Web：可结构化克隆但**不可 JSON 序列化**的目录句柄。
   * 落库靠 IndexedDB 的克隆算法原样保住它（见 `localRootRepo.toStorable` 为何不走 JSON 往返），
   * 也正因为这个字段，本表刻意不进备份白名单——换机后句柄必然无效。
   */
  handle?: LocalDirectoryHandle | null;
}

/** 当前端是否具备"选目录并持久授权"的能力（IM-01 / D5 的 `unsupported` 判定源） */
export interface LocalFsCapability {
  supported: boolean;
  /** 能力形态：SAF 目录树 / File System Access API / 完全没有 */
  mode: 'saf-tree' | 'fs-access' | 'none';
  /** `supported=false` 时的机器可读原因，界面按它挑降级文案 */
  reason: string | null;
}

/**
 * MX-01：注册表登记的能力名。
 *
 * 每一项都必须回答「这件事在当前端能不能做」，且**判定来自某一条具体通道**（原生桥在不在、
 * 浏览器 API 有没有），不来自「是不是原生」。加一项就要同时加一个探针，否则宁可不加。
 */
export type CapabilityName =
  /** 能否拉起系统目录选择器（Android SAF / 浏览器 File System Access） */
  | 'selectDirectory'
  /** 授权能否跨会话保留：SAF `takePersistableUriPermission` / Web 句柄进 IndexedDB */
  | 'persistPermission'
  /** 浏览器 File System Access 这一条具体通道（原生端走 SAF，故为 false 且 mode 说明原因） */
  | 'fileSystemAccess'
  /** 扫描能否在应用退后台后继续跑（当前两端都是 false，见 `capabilityService` 注释） */
  | 'scanInBackground'
  /** 原生播放引擎（ExoPlayer）能否接管本次播放 */
  | 'nativePlayback'
  /** 能否把文件/链接交给系统分享面板（原生分享桥 / `navigator.share`） */
  | 'shareFile'
  /** 有没有系统通知通道。只说通道，**不代表已授权**（授权态在 `notificationScheduler`） */
  | 'notifications'
  /** 能否取到磁盘/配额余量（MediaTool 桥 / `navigator.storage.estimate()`） */
  | 'quota'
  /** 爬虫运行时（jar / drpy）是否在包里——`SourceCard` 的 appOnly 真语义 */
  | 'spiderRuntime';

/**
 * 能力形态：同一件事在不同端走的不同通道。
 *
 * `mode` 在 `supported=true` 时指明用了哪条通道，在 `supported=false` 时也可能有值
 * （如原生端 `fileSystemAccess` 的 mode 是 `saf-tree`：不是缺能力，是换了条路）。
 */
export type CapabilityMode =
  | 'none'
  | 'saf-tree'
  | 'fs-access'
  | 'native-bridge'
  | 'local-notifications'
  | 'web-notification'
  | 'system-share'
  | 'web-share'
  | 'exo-player'
  | 'storage-estimate';

/**
 * 一次能力探测的结论。形状与 {@link LocalFsCapability} 一致，便于两个界面共用转述逻辑。
 *
 * 约定：`supported=true` 时 `reason` 必为 `null`（能做的事不需要借口）；探测本身失败
 * 一律落成 `supported=false` + `reason='probe_failed'`，调用方不得把它读成「该端不支持」。
 */
export interface CapabilityStatus {
  supported: boolean;
  mode: CapabilityMode;
  reason: string | null;
}

/** 选择目录的结果（`null` = 用户取消，不是失败） */
export interface LocalRootPickResult {
  uri: string;
  displayName: string;
  handle?: LocalDirectoryHandle | null;
}

/** 系统侧当前已持久化的授权条目（原生 `persistedUriPermissions` / Web 句柄库） */
export interface LocalRootPersistedEntry {
  uri: string;
  displayName: string;
  persisted: boolean;
}

/**
 * 权限探针结果：列举根目录下的前 `LOCAL_ROOT_PROBE_LIMIT` 个条目，证明授权真能用。
 *
 * 只回条数不回条目内容——扫描是 IM-02 的职责，探针提前把文件列表带回来就等于
 * 悄悄建了一个没有游标、没有取消、没有落库的假扫描。
 */
export type LocalRootProbeResult =
  | { ok: true; sampleCount: number }
  | {
      ok: false;
      code: 'E_PERMISSION_REQUIRED' | 'E_ROOT_UNAVAILABLE';
      reason: string | null;
      /**
       * Web 端 `queryPermission` 的原始回答，用来分「重新授权一下就好」和「授权已经没了」：
       * `prompt` = 还能用一次点击换回来（`needs_action`），`denied` = 需要重新选目录（`revoked`）。
       * 原生端没有这个概念，留 null。
       */
      decision?: LocalPermissionDecision | null;
    };
