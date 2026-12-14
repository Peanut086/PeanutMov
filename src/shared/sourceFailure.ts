/**
 * 源侧失败分类与文案收敛（P0-1 / P1-5）
 *
 * 背景（真机实测 2026-10-28）：
 * - resolve 失败一律「该源暂不可用」，用户不知道该换源、等一等、还是换外部播放器；
 * - 规则脚本的原始异常（`expecting ';'`、`'data' is not defined`、
 *   `cannot read property '1' of null`）直接进 UI 明细，既看不懂也泄露实现。
 *
 * 本模块是**唯一**分类口径：
 * 1. `classifySourceFailure` 把 `AppErrorShape` 归成 4 类可行动原因；
 * 2. `guidanceOf` 给出对应文案与动作集合，UI 只按动作渲染按钮；
 * 3. `sanitizeSourceMessage` 把脚本内部异常收敛成一句人话（原文只进日志）。
 */
import type {
  AppErrorShape,
  ErrorCode,
  PlaybackCapabilityAssessment,
  PlaybackContainer,
  PlaybackPlatform,
  UnsupportedFormatReason,
} from '@/types';

/** 源失败原因（面向用户的可行动分类） */
export type SourceFailureKind =
  | 'source_dead'
  | 'source_busy'
  /**
   * P1-3：本机爬虫并发已满（原生线程池 8 线程 + 排队预算用尽）。
   *
   * 这是这套分类里第一条**不是源站问题**的失败：12-07 日志里 99 次「线程池满」+ 135 次
   * 「排队超时」+ 103 次「调用超时」集中发生在 12–13 点的批量预热与搜索扇出重叠处，
   * 而它们此前一律以 `E_SOURCE_UNAVAILABLE` 出门 → `healthOfError` 记 unreachable，
   * 于是本机把自己的排队压力算成了几十个健康站点的死刑。
   */
  | 'native_saturated'
  | 'timeout'
  /** OPT-26（P0-②-1）：`E_UNSUPPORTED_FORMAT` 一族按 `reason` 分成四档，见 `classifyUnsupportedFormat` */
  | 'magnet_link'
  | 'dash_manifest'
  | 'player_capability'
  /**
   * PL-03 批次 B/C：容器这一层没有解封装器（起播前预检判死，见 `containerUnsupportedMessage`）。
   *
   * 单独一档而不是并进 `player_capability`，是因为「换个内核再试」这一句对它是错的：
   * AVI/WMV 两个内核都没有解封装器，裸 TS 换到原生反而解得开——同一个动作在两档里含义相反。
   */
  | 'container_unsupported'
  /**
   * PL-03 批次 C：原生点名的解码器创建失败（容器解开了，里面那路编码本机没有解码器）。
   *
   * 只有原生给得出这个结论：内置那句 `MEDIA_ERR_SRC_NOT_SUPPORTED` 分不清封装、编码还是假内容。
   */
  | 'codec_unsupported'
  /**
   * MuMu 验收 D3：目标根本不是视频内容（HTML 错误页、纯文本），能力探测在预检阶段点名。
   *
   * 与 `container_unsupported` 分档的动机：后者的处置文案含「转封装成 MP4」，对一个
   * 网页文件说转封装是答非所问——这一档唯一正确的动作是找回真实的视频文件/版本。
   */
  | 'not_video_content'
  | 'protocol_unsupported'
  | 'rule_script'
  | 'source_internal'
  | 'safe_mode'
  | 'quarantined'
  | 'cooldown'
  | 'spider_mismatch'
  | 'jar_conflict'
  | 'auth'
  | 'netdisk_login'
  | 'rate_limited'
  | 'quota_exhausted'
  | 'no_play_url'
  /**
   * A8②（2026-12-02 真机）：线路给了 HTTP 200，正文却不是播放清单（HTML 页 / 只有 `#EXTM3U`）。
   *
   * 与 `no_play_url` 的区别是"内容到了但不对"，与 `player_capability` 的区别是**两个内核都播不了
   * 它**——所以既不能说"本机解不动"，也不能说"源站下线"。处置只有换线路 / 换源。
   */
  | 'fake_content'
  /**
   * PL-03 批次 C 真机补档：本机自己的文件读不到了（被移动、改名，或那次目录授权失效）。
   *
   * 与 `player_capability` / `container_unsupported` 的区别是**这台设备本来解得开它**——坏在
   * 「文件还在不在」这一层，不是「格式认不认」。之前它借原生明细里的 Java 异常原文被
   * `isSourceInternalMessage` 接走，于是本地片库的一句报错变成了「爬虫在源站侧执行出错，
   * 建议换源」——让用户去换源，而源站毫发无损，真正要做的是重扫目录或重新授权。
   */
  | 'local_unavailable'
  | 'keyword_ignored'
  | 'unknown';

/** UI 可渲染的动作 */
export type SourceFailureAction =
  | 'retry'
  /**
   * OPT-26（P1-②-3）：这一轮没走过原生引擎时，面板给「用原生引擎重试」。
   *
   * `player_capability`（内置 `<video>` 的 code 4 / 离线裸 .ts）最常见：ExoPlayer 的解码能力
   * 高于 WebView，同一条地址换一个内核往往就能播。两个引擎都已经试过的失败不再给这个动作。
   */
  | 'retry-native'
  | 'switch-source'
  | 'switch-line'
  | 'external'
  | 'health-check'
  | 'edit-source';

export interface SourceFailureGuidance {
  kind: SourceFailureKind;
  /** 一句原因（替代 ERROR_MESSAGES 的通用文案） */
  title: string;
  /** 可能原因 + 下一步 */
  hint: string;
  /** 建议动作，按优先级排序 */
  actions: SourceFailureAction[];
}

/** 脚本内部异常收敛后的统一文案（原文仅入日志/调试面板） */
export const RULE_SCRIPT_MESSAGE = '规则脚本异常（源站问题）';
/** 爬虫/插件内部异常（Java 侧 NPE、JSON 结构不符等）的统一文案 */
export const SOURCE_INTERNAL_MESSAGE = '源侧执行异常（源站问题）';
/**
 * 本机文件读不到时技术线的统一文案（PL-03 批次 C 真机补档）。
 *
 * 不能沿用上面那句：本地片库的一条失败里带着 `java.io.FileNotFoundException`，被收敛成
 * 「源侧执行异常（源站问题）」就等于指着没有参与的那一方。原文照旧只进日志，不进 UI。
 */
export const LOCAL_FILE_LOSS_MESSAGE = '本机文件读取失败：文件不存在或目录授权已失效';
/** 磁力链接的统一文案（App 无种子下载链路，只能外部打开） */
export const MAGNET_MESSAGE = '磁力链接需用外部下载器/播放器打开';
/**
 * DASH 清单的拒绝文案（AC-40）。
 *
 * 放在 shared 而不是播放器侧：分类文案（`GUIDANCE.dash_manifest`）和抛错处
 * （`player/sourceGuard.ts`）必须念同一句，而 shared 不能反向依赖 player。
 */
export const DASH_UNSUPPORTED_MESSAGE = '暂不支持 DASH(.mpd) 格式';
/**
 * PL-03：容器层判死的起播前文案（决策 U5 的口径：说「这一层封装本机解不开」，不说「格式不支持」）。
 *
 * 与 DASH 那条同一规矩：抛错处（`player/PlayerController`）与分类文案（`GUIDANCE`）必须念同一句，
 * 而 `shared` 不能反向依赖 `player`，所以常量留在本文件。
 */
const CONTAINER_LABELS: Record<PlaybackContainer, string> = {
  mp4: 'MP4',
  mkv: 'Matroska(.mkv)',
  webm: 'WebM',
  ts: '裸 TS 流',
  flv: 'FLV',
  avi: 'AVI',
  wmv: 'WMV/ASF',
  hls: 'HLS 清单',
  html: '一段网页',
  other: '未知封装',
};

/** 网页端确实没有解封装器的流式/老封装（Android 原生侧能解，所以措辞必须给出去路） */
const STREAM_CONTAINERS: PlaybackContainer[] = ['ts', 'flv'];
const LEGACY_CONTAINERS: PlaybackContainer[] = ['avi', 'wmv'];

/**
 * 按位置分档措辞：同一句「解不开」在网页端要给「换 Android 端或转封装」，在原生端要给
 * 「换版本或用外部播放器」——把网页端的处置写成「换个播放器」等于给用户一条走不通的路。
 */
export function containerUnsupportedMessage(container: PlaybackContainer, platform: PlaybackPlatform): string {
  if (container === 'html') return '这个文件不是视频内容（读到的是一段网页），请换一个版本或重新下载';
  const label = CONTAINER_LABELS[container] ?? container;
  if (platform === 'web') {
    return STREAM_CONTAINERS.includes(container)
      ? `${label}在网页端无法播放，可在 Android 端播放，或转封装为 MP4`
      : `${label}在网页端无法播放，需先用工具转封装为 MP4`;
  }
  if (platform === 'android_webview') {
    return LEGACY_CONTAINERS.includes(container)
      ? `这个文件是 ${label}，本机播放器解不开这一层封装`
      : `这个文件是 ${label}，网页内核解不开它，需用原生播放器`;
  }
  return `这个文件是 ${label}，本机播放器解不开这一层封装`;
}

/**
 * 版本面板的判死角标（PL-03 批次 D / 决策 V1）：**只有 `unplayable` 才有角标**。
 *
 * `unknown` 与「没判定」一律留空——把「不知道」渲染成一枚红色徽章，等于在用户还没点之前
 * 就把猜测说成结论，正是这批要消掉的那类误报。措辞只说结论不说出路（出路归 `guidanceOf`），
 * 且这里不承诺应用内转封装（决策 U3：没有 remux 入口，只在报错里提工具）。
 */
export function capabilityBadgeOf(
  capability: PlaybackCapabilityAssessment | null | undefined,
): string | null {
  if (capability?.verdict !== 'unplayable') return null;
  switch (capability.reason) {
    case 'not_video_content':
      return '不是视频';
    case 'drm_protected':
      return 'DRM 保护';
    case 'video_codec_unsupported':
    case 'audio_codec_unsupported':
      return '缺解码器';
    case 'container_unsupported':
      return capability.platform === 'web' ? '网页端播不了' : '本机解不开';
    default:
      return null;
  }
}
/** 安全模式保护：爬虫源与原生播放器被暂停（近期连续崩溃触发） */
export const SAFE_MODE_MESSAGE = '安全模式保护中：爬虫源已暂停';
/** 爬虫隔离：同签名 24h 内崩溃 2 次，隔离 7 天 */
export const QUARANTINE_MESSAGE = '该爬虫因连续崩溃被隔离';
/**
 * P0-1：短时冷却——崩过一次但当场没有 tombstone 实锤，只拦半小时，不进隔离名单。
 * P1-4 加了第二种成因：同一构件（jar+api）在窗口内连续抛同类执行异常（源站结构改了，
 * 每次都在同一行倒下去），同样只冷却半小时。
 * 原生抛的原文是 `spider cooling down (…)`（见 SpiderPlugin.spiderBlockMessage），
 * 分类认 `cooling down` 关键字，两边措辞要一起改；文案不再声称是"崩过"，凭据在退出台账里。
 */
export const COOLDOWN_MESSAGE = '该爬虫近期反复失败，短时冷却中';
/** 订阅 api 类名与 jar 内容不匹配 */
export const SPIDER_MISMATCH_MESSAGE = '爬虫类缺失，源配置与 jar 不匹配';
/**
 * P1-3：「源正忙」——同一个爬虫实例上一次调用还在原生线程里跑，串行闸门拒绝第二次并发。
 *
 * 它既不是源死了（内容没问题，只是排不过去），也不是限流（上游没说过频繁），处置只有
 * 「等它落定」或「换别的源」。之前它借 `E_SOURCE_UNAVAILABLE` 出门，于是下游三件事全做错：
 * 即时重试第二次（更挤原生池）、自动换线路（同源另一条线仍是同一个实例）、线路健康计一次失败。
 */
export const SOURCE_BUSY_MESSAGE = '该源正忙，上一次请求还没跑完';
/**
 * P1-3：本机爬虫并发已满——原生 spider 线程池（8 线程 / 排队预算）被搜索扇出与后台预热
 * 一起压满，本次调用根本没轮到执行。
 *
 * 与「该源正忙」必须分开说：前者是**这一个源**上一次调用还没落定（同源重投只会更挤），
 * 后者是**本机**这一轮排不出人（源站毫发无损，健康度不该动它一笔）。混成一句会让用户
 * 去换一个其实完全正常的源，也会让源健康把一次设备侧拥塞记成源失效。
 */
export const NATIVE_SATURATED_MESSAGE = '本机爬虫并发已满，稍后自动恢复';
/** 爬虫 jar 之间的依赖冲突（同一 dex 里同类名不同签名） */
export const JAR_CONFLICT_MESSAGE = '爬虫 jar 依赖冲突，无法加载';
/** 源返回了结果但全部与关键词无关（典型：采集站关闭搜索，返回最新目录） */
export const KEYWORD_IGNORED_MESSAGE = '源忽略了关键词';

const MAGNET_PREFIX = 'magnet:';

/** 是否为磁力链接 */
export function isMagnetUrl(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.trim().toLowerCase().startsWith(MAGNET_PREFIX);
}

/**
 * 判定一段错误文本是否来自 JS/规则脚本内部。
 *
 * 覆盖真机实际出现过的形态：语法错误（`expecting ';'`）、未定义变量
 * （`'data' is not defined`）、空值取属性（`cannot read property '1' of null`）、
 * 以及 V8/QuickJS 的 `TypeError: ...` 形态。
 */
export function isRuleScriptMessage(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string' || raw.length === 0) return false;
  return (
    /expecting\s+['"]|unexpected\s+(token|identifier|end of)|is not defined|cannot read propert|undefined is not|is not a function|Cannot convert undefined|of null|of undefined/i.test(
      raw,
    ) ||
    /\b(SyntaxError|ReferenceError|TypeError|RangeError)\b/.test(raw) ||
    /\bat\s+\S+\.(js|mjs):\d+/.test(raw)
  );
}

/**
 * 判定是否来自爬虫/插件的 Java 侧内部异常。
 *
 * 真机明细里这类文案同样不可读，且暴露实现：
 * `爬虫调用失败: NullPointerException: Attempt to invoke virtual method ...`、
 * `JsonSyntaxException: Expected BEGIN_OBJECT but was STRING`、
 * `SQLiteCantOpenDatabaseException: Cannot open database '.../databases/tv' ... doesn't exist`
 * （jar 按 TVBox 宿主约定去开宿主的 `databases/tv`，本 App 不建这个库；真机里每次 jar 加载后
 * 成对出现、D 级、jar 自己接住——属源侧环境缺失噪音，不能据此判源死）。
 */
export function isSourceInternalMessage(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string' || raw.length === 0) return false;
  return (
    /\b(NullPointerException|ArrayIndexOutOfBoundsException|IndexOutOfBoundsException|ClassCastException|IllegalStateException|IllegalArgumentException|JsonSyntaxException|NumberFormatException|NoSuchMethodError|NoSuchFieldError|ClassNotFoundException|InvocationTargetException|SQLiteCantOpenDatabaseException|SQLiteException)\b/.test(
      raw,
    ) ||
    /Attempt to invoke (virtual|interface) method|Expected BEGIN_(OBJECT|ARRAY)/.test(raw) ||
    /\bat\s+(com|java|android|kotlin)\./.test(raw)
  );
}

/**
 * 从错误文本里读出「本机自己的文件/目录读不到了」，并给出对应错误码（PL-03 批次 C 真机补档）。
 *
 * HONOR NTH-AN00 真机实测（2026-12-08，把一个已索引的 SAF 文档改名后点播放）原生加载明细原文：
 * `Source error code=ERROR_CODE_IO_UNSPECIFIED | cause=UnexpectedLoaderException: Unexpected
 * IllegalArgumentException: Failed to determine if primary:Movies/PeanutIM/PL03/….mp4 is child
 * of … java.io.FileNotFoundException: Missing file for …`
 * ——`IllegalArgumentException` 让 `isSourceInternalMessage` 先命中，本地文件于是被说成
 * 「爬虫在源站侧执行出错，建议换源」。这段话真正说的是文件不在了，所以按证据分三档给码：
 * 授权被撤（`E_PERMISSION_REQUIRED`）> 文件没了（`E_FILE_MOVED`）> 整个根不可达
 * （`E_ROOT_UNAVAILABLE`）。`localFs` 自己抛的前缀也认，保证两条链路口径一致。
 *
 * 泛化词只收到 `ENOENT` / `No such file or directory`，其余文件系统报错不认。
 * `Failed to determine if` 单独成条而不要求句尾的 `is child of`：`NativeEngine` 把明细截到
 * 200 字符，长文件名会把后半句连同 `FileNotFoundException` 一起削掉（真机那条 E08 实测如此），
 * 非要整句就会在最常见的情形下失效。
 */
export function localFileLossCodeOf(raw: string | null | undefined): ErrorCode | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  if (/\bE_PERMISSION_REQUIRED\b|SecurityException|EACCES/.test(raw)) return 'E_PERMISSION_REQUIRED';
  if (
    /FileNotFoundException|Missing file for|Failed to determine if|\bENOENT\b|No such file or directory/i.test(
      raw,
    )
  ) {
    return 'E_FILE_MOVED';
  }
  if (/\bE_ROOT_UNAVAILABLE\b/.test(raw)) return 'E_ROOT_UNAVAILABLE';
  return null;
}

/**
 * 判定是否 jar 依赖冲突（F9）。
 *
 * 真机实测（光影源，进程内每次调用必现）：
 * `IncompatibleClassChangeError: org.slf4j.impl.AndroidLoggerFactory does not implement
 * com.github.catvod.spider.merge.Pu`
 * ——多份 guard jar 各自携带同名 slf4j binding，合入同一 DexClassLoader 后签名互不兼容。
 *
 * 只收 `LinkageError` 家族（`IncompatibleClassChangeError` / `NoClassDefFoundError` /
 * `UnsatisfiedLinkError`）与显式的 `does not implement` / `could not initialize class`，
 * **故意不含** `ExceptionInInitializerError`：它常见于 jar 静态块里的瞬时网络失败，
 * 归到确定性故障会误伤。同一故障在第二次调用后必然以 `NoClassDefFoundError` 现形，届时再归类。
 */
export function isJarLinkageMessage(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string' || raw.length === 0) return false;
  return (
    /\b(IncompatibleClassChangeError|LinkageError|NoClassDefFoundError|UnsatisfiedLinkError)\b/.test(raw) ||
    /does not implement [a-z][\w.$]*|could not initialize class /i.test(raw)
  );
}

/**
 * 判定上游是否在说「你请求太快了」。
 *
 * P1-2 要求把限流从「源站已失效」里分出来：429 的正确反应是等一等或换线路，
 * 而不是判源死、更不是立刻重试——立刻重试只会把限流坐实。
 * 词表收 `Retry-After`（上游给了等待时长，是最硬的信号）与各家中英写法。
 */
export function isRateLimitedMessage(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string' || raw.length === 0) return false;
  return (
    /retry[-_ ]?after|too many requests|rate ?limit(ed)?|请求过于频繁|访问频率|操作频繁|频率过高|触发.{0,4}限流|被限流/i.test(
      raw,
    ) || /\bHTTP\s*429\b|\bstatus[\"']?\s*[:=]\s*429\b/i.test(raw)
  );
}

/**
 * 判定上游是否在说「接口额度用完了」。
 *
 * 真机现象：解析接口弹出「本接口免费使用…」一类提示，App 却把它当源失效处理。
 * 这类文案既不是鉴权（改凭据没用），也不是瞬时故障（重试没用），只能换解析接口/线路。
 *
 * 词表刻意收窄：用 `免费使用` 而不是 `免费`——导出日志里 72 处「免费」全是订阅名
 * （`…免费资源`），宽一格就会把正常源判成额度耗尽。`上限/次数` 同样只认与额度连用的写法。
 */
export function isQuotaExhaustedMessage(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string' || raw.length === 0) return false;
  return (
    /额度|配额|quota|余额不足|免费使用|请充值|付费.{0,4}(开通|使用|解锁)|升级.{0,4}(会员|套餐|版本)|试用(已|结束|到期)|次数已?(用完|耗尽|超限|达.{0,4}上限)|超出.{0,4}(次数|限额|上限)|接口.{0,6}(收费|付费|额度)|exceed.{0,8}(quota|limit)|no (available )?(quota|credits?)/i.test(
      raw,
    ) ||
    // 业务码形态：只在响应体里说额度问题、没有 HTTP 状态可依据的常见值
    /["']?code["']?\s*[:=]\s*["']?(?:40001|40002|40003|42900|42901)["']?/i.test(raw)
  );
}

/**
 * P1-3：判定上游/闸门是否在说「上一次调用还在跑」。
 *
 * 两侧措辞都要认：JS 侧 `busyMessage` 写「该源正忙（上一次调用约 N 秒后结束）」，
 * 原生 F1 锁抛的是 `IllegalStateException("源正忙（上一次调用仍在原生线程执行）…")`。
 * 后者若不在这里截住，会被 `isSourceInternalMessage` 收进 `source_internal`（那是可重试档），
 * 于是"忙"又变回"立刻再投一次"——正是要修的那件事。
 *
 * 词表只认这两个特征短语：`正忙` 与 `上一次调用`。不认 `busy`——原生线程名里
 * 带 `busy` 的日志片段会在 detail 里顺路出现，宽一格就把正常源判成忙。
 */
export function isSourceBusyMessage(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string' || raw.length === 0) return false;
  return /正忙|上一次调用|上一次请求还没跑完/.test(raw);
}

/**
 * P1-3：判定原生是否在说「本机排不出人」而不是「这个源有问题」。
 *
 * 原生 spider 线程池是 core 8 / 排队 32（`SpiderPlugin.spiderExecutor`），三种拒绝各有原文：
 * `…繁忙（线程池满）`（提交即拒）、`…排队已满（本机并发上限）`（后台任务提交前就拒）、
 * `…排队超时`（投进去但在队列里等过上限）。它们都是本机拥塞，与源站无关。
 *
 * 词表刻意不含裸「超时」：`爬虫加载超时（75 秒）`是真的执行太久，归 `timeout` 并计入源健康
 * 档位，混进来会让慢源躲过记录。
 */
export function isNativeSaturatedMessage(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string' || raw.length === 0) return false;
  return /线程池满|排队已满|排队超时/.test(raw);
}

/**
 * 用户可见文案收敛：
 * - 脚本内部异常 → 「规则脚本异常（源站问题）」
 * - jar 依赖冲突 → 「爬虫 jar 依赖冲突，无法加载」
 * - 爬虫/插件内部异常 → 「源侧执行异常（源站问题）」
 * - 其它原样返回；空串返回空串（调用方自行回退到 `ERROR_MESSAGES`）
 */
export function sanitizeSourceMessage(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (trimmed.length === 0) return '';
  // PL-03 批次 C 真机补档：本地文件读不到的明细是**本机文件系统**的事实（SAF 那句
  // `Failed to determine if … java.io.FileNotFoundException`），下面那条 Java 判定会把它
  // 收敛成「源侧执行异常（源站问题）」——放错地方了，用户据此去查源站而源站根本没参与。
  // 只收文件/目录两档：源侧明细里单独出现 `SecurityException` 时仍按源侧收敛，不冤枉成本机磁盘。
  const loss = localFileLossCodeOf(trimmed);
  if (
    loss === 'E_FILE_MOVED'
    || loss === 'E_ROOT_UNAVAILABLE'
    || trimmed.includes('E_PERMISSION_REQUIRED')
  ) {
    return LOCAL_FILE_LOSS_MESSAGE;
  }
  if (isRuleScriptMessage(trimmed)) return RULE_SCRIPT_MESSAGE;
  if (isJarLinkageMessage(trimmed)) return JAR_CONFLICT_MESSAGE;
  if (isSourceInternalMessage(trimmed)) return SOURCE_INTERNAL_MESSAGE;
  return trimmed;
}

/** 从错误里取出磁力地址（detail 承载原始地址，避免 UI 重新解析） */
export function magnetUrlOf(error: AppErrorShape | null | undefined): string | null {
  if (!error) return null;
  if (isMagnetUrl(error.detail)) return error.detail?.trim() ?? null;
  if (isMagnetUrl(error.message)) return error.message.trim();
  return null;
}

/**
 * OPT-26（P0-②-1）：`E_UNSUPPORTED_FORMAT` 按子原因分档。
 *
 * 这个码此前被四类成因共用（磁力、DASH 清单、本机解不了、地址根本不是 http），
 * 而文案只有一份「本 App 不做种子下载」——于是真机上一条 `<video>` 报的
 * `格式不支持：MEDIA_SRC_NOT_SUPPORTED` 也套上了种子的话，用户被告知了一件
 * 明细里根本没有 magnet: 的事。文案、动作、外部出口三样都按成因分档才对症。
 *
 * 没有 `reason` 时留在中性的 `protocol_unsupported`：源配置缺失（「该爬虫源缺少 jar」）
 * 这类也用它，绝不能继续当成种子。
 */
export function classifyUnsupportedFormat(
  reason: UnsupportedFormatReason | null | undefined,
): SourceFailureKind {
  switch (reason) {
    case 'magnet_link':
      return 'magnet_link';
    case 'dash_manifest':
      return 'dash_manifest';
    case 'player_capability':
      return 'player_capability';
    case 'container_unsupported':
      return 'container_unsupported';
    case 'codec_unsupported':
      return 'codec_unsupported';
    case 'not_video_content':
      return 'not_video_content';
    case 'protocol_unsupported':
    default:
      return 'protocol_unsupported';
  }
}

/** 错误 → 分类（唯一口径） */
export function classifySourceFailure(error: AppErrorShape | null | undefined): SourceFailureKind {
  if (!error) return 'unknown';
  const text = `${error.message ?? ''} ${error.detail ?? ''}`;
  if (isMagnetUrl(error.detail) || isMagnetUrl(error.message)) return 'magnet_link';
  // PL-03 批次 C 真机补档：调用方点名了成因，就先按成因走，不能让 detail 里的 Java 原文
  // 替它说话。原生加载失败必然带一句 Java 异常（`Unexpected IllegalArgumentException: …`），
  // 走到下面的 `isSourceInternalMessage` 就把「本机播放器接不住这个文件」说成了「源站侧执行
  // 出错，建议换源」——显式 `reason` 是抛错方的结论，文案猜测只是兜底，优先级必须反过来。
  if (error.code === 'E_UNSUPPORTED_FORMAT' && error.reason) {
    return classifyUnsupportedFormat(error.reason);
  }
  // 同一批次：本地文件读不到是设备侧事实，比任何源侧猜测都硬，先于保护态/脚本/内部异常判定
  if (
    error.code === 'E_PERMISSION_REQUIRED'
    || error.code === 'E_ROOT_UNAVAILABLE'
    || error.code === 'E_FILE_MOVED'
  ) {
    return 'local_unavailable';
  }
  // 保护态/配置态优先于内部异常判定（detail 里带 IllegalStateException 等原文）
  if (error.message === SAFE_MODE_MESSAGE || text.includes('safe mode active')) return 'safe_mode';
  if (error.message === QUARANTINE_MESSAGE || /quarantined/i.test(text)) return 'quarantined';
  // P0-1：冷却不是隔离——到点自动放行，也不进隔离名单。混在一起说会让用户去解一份没有记录的隔离。
  if (error.message === COOLDOWN_MESSAGE || /cooling down/i.test(text)) return 'cooldown';
  // P1-3：本机并发拥塞先于「该源正忙」判定——两条都借 `E_SOURCE_BUSY` 出门（下游那些
  // 「不记线路失败、不立刻重投」的名单要共用），但给用户的说法完全不同：一句是源站的事，
  // 一句是本机的事。晚一步就会把设备侧拥塞说成"这个源正忙"，把用户支去换一个好源。
  if (error.message === NATIVE_SATURATED_MESSAGE || isNativeSaturatedMessage(text)) {
    return 'native_saturated';
  }
  // P1-3：串行闸门拒绝 ≠ 源失效，必须先于 jar 冲突/脚本/内部异常判定——
  // 原生那句 `IllegalStateException(源正忙…)` 只要晚一步就会被 `source_internal` 接走，
  // 而 `source_internal` 在可重试档里，于是"忙"又被立刻重投一次。
  if (error.code === 'E_SOURCE_BUSY' || error.message === SOURCE_BUSY_MESSAGE || isSourceBusyMessage(text)) {
    return 'source_busy';
  }
  if (error.message === SPIDER_MISMATCH_MESSAGE) return 'spider_mismatch';
  // F9：jar 依赖冲突是进程内确定性的，必须先于「脚本/内部异常」判定，否则会被归成可重试的 source_internal
  if (isJarLinkageMessage(text) || error.message === JAR_CONFLICT_MESSAGE) return 'jar_conflict';
  if (isRuleScriptMessage(text) || error.message === RULE_SCRIPT_MESSAGE) return 'rule_script';
  if (isSourceInternalMessage(text) || error.message === SOURCE_INTERNAL_MESSAGE) return 'source_internal';

  // P1-2：HTTP 状态比错误码和文案都硬，先按状态分档（401/403 改凭据、429 等一等）
  if (error.httpStatus === 429) return 'rate_limited';
  if (error.httpStatus === 401 || error.httpStatus === 403) return 'auth';

  switch (error.code) {
    case 'E_UNSUPPORTED_FORMAT':
      return classifyUnsupportedFormat(error.reason);
    case 'E_TIMEOUT':
      return 'timeout';
    case 'E_KEYWORD_IGNORED':
      return 'keyword_ignored';
    // P1-2：401/403 与 429 是三种不同处置（改凭据 / 等一等 / 换接口），不能都算源失效
    case 'E_HTTP_429':
      return 'rate_limited';
    case 'E_AUTH':
    case 'E_HTTP_401':
    case 'E_HTTP_403':
      return 'auth';
    // P1-2 真机补档：夸克未登录的原文此前一律落 unknown，于是播放页只给一句通用提示，
    // 而 `E_NETDISK_LOGIN_REQUIRED` 明明已经带出来了——登录态问题和改源凭据是两条处置路径。
    case 'E_NETDISK_LOGIN_REQUIRED':
      return 'netdisk_login';
    default:
      break;
  }
  // 到这里只剩「内容/网络类」和未登记码。上游的额度与限流常常只在 msg 里说、
  // 不给独立错误码，所以在读代码之前先读文案；文案也没有才落到下面的档位。
  const business = businessNoticeKind(text);
  if (business) return business;
  switch (error.code) {
    case 'E_NO_PLAY_URL':
      return 'no_play_url';
    // A8②：下载侧的「分片高度重复」与播放侧的「正文不是清单」共用这一码，
    // 都是"线路给的东西不对"，归一档，别再折回 unknown 让面板只说「播放失败」。
    case 'E_FAKE_SOURCE_CONTENT':
      return 'fake_content';
    case 'E_PARSE':
      // 解析失败但不像脚本异常：多为源站改版 / 返回结构变化
      return 'source_dead';
    case 'E_NETWORK':
    case 'E_HTTP_404':
    case 'E_HTTP_5XX':
    case 'E_SOURCE_UNAVAILABLE':
    case 'E_NOT_FOUND':
      return 'source_dead';
    default:
      return 'unknown';
  }
}

/**
 * P1-2：没有独立错误码时，从上游文案里读「限流」或「额度用尽」。
 *
 * 两种都不是重试或改凭据能解决的，所以不进 `isTransientFailure`；
 * 判定顺序先限流后额度：`请求过于频繁` 与 `额度` 同时出现时，等一等比换接口更省事。
 */
function businessNoticeKind(text: string): SourceFailureKind | null {
  if (isRateLimitedMessage(text)) return 'rate_limited';
  if (isQuotaExhaustedMessage(text)) return 'quota_exhausted';
  return null;
}

const GUIDANCE: Record<SourceFailureKind, Omit<SourceFailureGuidance, 'kind'>> = {
  source_dead: {
    title: '源站已失效',
    hint: '该源没有返回可用内容（源站下线、改版或被限制）。换一个源通常最快。',
    actions: ['switch-source', 'retry'],
  },
  source_busy: {
    title: SOURCE_BUSY_MESSAGE,
    hint: '这个源是同一个爬虫进程在服务，上一次请求还压在原生线程里没跑完（不是源站下线，也不是网络问题）。App 已经给它排过一次队；再等几秒或换个源都行，但此刻连着重试只会让后面的请求一起排队。换同一源的另一条线路没有用——线路共用同一个爬虫实例。',
    actions: ['switch-source', 'retry'],
  },
  native_saturated: {
    title: NATIVE_SATURATED_MESSAGE,
    hint: '这台机器同时压着太多爬虫请求（原生爬虫线程池 8 条 + 排队预算已被搜索扇出与后台预热占满），这一次根本没轮到执行——源站没有故障，App 也不会因此给它记一笔坏。稍等几秒重试即可；搜索正在进行时，后台预热与线路探测会自动让路。',
    actions: ['retry', 'switch-source'],
  },
  timeout: {
    title: '解析超时',
    hint: '源站响应过慢，可能是瞬时拥塞。可以稍后重试，或直接换源。',
    actions: ['retry', 'switch-source'],
  },
  magnet_link: {
    title: MAGNET_MESSAGE,
    hint: '这条线路给的是种子（magnet:）地址，本 App 不内置种子下载。用「用外部应用打开」交给下载器/播放器，或换一条给直链的线路/源。',
    actions: ['external', 'switch-line', 'switch-source'],
  },
  dash_manifest: {
    title: DASH_UNSUPPORTED_MESSAGE,
    hint: '线路返回的是 DASH(.mpd) 清单，本 App 的播放链路只接 HLS 与直链（明确不支持，也不做绕过尝试）。这不是文件坏了：换一条 HLS/MP4 线路或换个源就能播。',
    actions: ['switch-line', 'switch-source'],
  },
  player_capability: {
    title: '当前设备播不了这个格式',
    hint: '播放器接不住这个地址：常见是编码/封装超出本机能力（如 HEVC 10bit、AV1 在旧机型），或地址响应回来的并不是媒体流。换线路最直接；原生引擎（ExoPlayer）解码能力比内置内核高，也可以只用它再试一次。',
    actions: ['switch-line', 'retry-native', 'retry', 'switch-source'],
  },
  container_unsupported: {
    title: '这一层封装本机解不开',
    hint: '文件的封装格式（容器）本身就没有解封装器：AVI/WMV 这类老封装两个内核都不认，裸 TS/FLV 只有 Android 原生播放器认。这不是文件损坏也不是网络问题——换线路、重下都不会改变结论，出路是换一个封装或换设备端。',
    actions: ['switch-line', 'switch-source'],
  },
  codec_unsupported: {
    title: '本机没有这个编码的解码器',
    hint: '封装已经解开了，卡在里面那路视频/音频编码上（原生引擎明确报了解码器初始化失败）：常见是 HEVC 10bit、AV1 在旧机型，或 DTS/TrueHD 没有系统解码器。同一部片另一条线路常常是 H.264/AAC，换线路最直接。',
    actions: ['switch-line', 'switch-source', 'retry'],
  },
  not_video_content: {
    title: '拿到的不是视频内容',
    hint: '地址能取到内容，但能力探测确认它根本不是视频（常见是 HTML 错误页或纯文本，本机已采样证实）。这不是解码或封装问题，任何播放侧的手段都改变不了它——找回真实视频的那一版（换线路/换源）才有用。',
    actions: ['switch-line', 'switch-source'],
  },
  protocol_unsupported: {
    title: '播放地址格式不受支持',
    hint: '这条地址不是本机可以直接播的东西（协议不是 http(s)，或该格式本 App 没有实现）。换线路通常立刻有效——同一源的另一条线路常常就是直链。',
    actions: ['switch-line', 'switch-source', 'retry'],
  },
  rule_script: {
    title: RULE_SCRIPT_MESSAGE,
    hint: '源自带的规则脚本执行失败，属于源站侧问题，本 App 无法修复。建议换源。',
    actions: ['switch-source', 'health-check'],
  },
  source_internal: {
    title: SOURCE_INTERNAL_MESSAGE,
    hint: '爬虫在源站侧执行出错（空指针、结构不符等），本 App 无法修复。建议换源或换线路。',
    actions: ['switch-source', 'switch-line'],
  },
  safe_mode: {
    title: SAFE_MODE_MESSAGE,
    hint: '近期连续崩溃触发了保护，爬虫源与原生播放器被暂停。点顶部提示条「恢复」立即解除；下次稳定启动也会自动退出。',
    actions: ['retry', 'switch-source'],
  },
  quarantined: {
    title: QUARANTINE_MESSAGE,
    hint: '同一爬虫 24 小时内崩 2 次，或原生崩溃实锤落在整个 jar 上，会被隔离 7 天（健康中心可手动解除）。建议换源播放。',
    actions: ['switch-source', 'health-check'],
  },
  cooldown: {
    title: COOLDOWN_MESSAGE,
    hint: '这个爬虫的构件签名（同一 jar + 类名）刚被原生压上半小时短时冷却，两种成因之一：崩过一次但当场没有原生崩溃实锤，或同一构件连续抛出同类执行异常（源站结构改了）。到点自动放行，健康中心的「冷却中」可立即放行。先换源看，不必去解一份不存在的隔离。',
    actions: ['switch-source', 'health-check', 'retry'],
  },
  spider_mismatch: {
    title: SPIDER_MISMATCH_MESSAGE,
    hint: '订阅里写的爬虫类名与 jar 内容不符（源配置过期）。单蜘蛛 jar 会自动自愈；仍失败请更新订阅或换源。',
    actions: ['switch-source', 'edit-source'],
  },
  jar_conflict: {
    title: JAR_CONFLICT_MESSAGE,
    hint: '多份爬虫 jar 装了同名的底层库但版本不兼容（源站侧问题），重试无效。建议换源；长期无效可在源管理停用该源。',
    actions: ['switch-source', 'health-check', 'edit-source'],
  },
  auth: {
    title: '源鉴权失败',
    hint: '账号、Token 或访问权限失效。请到源管理更新凭据后重试。',
    actions: ['edit-source', 'switch-source'],
  },
  netdisk_login: {
    title: '网盘未登录，取不到播放地址',
    hint: '这条线路走的是网盘直链，App 里没有读到有效的网盘登录态（爬虫原文里的「配置中心」是 TVBox 的说法，本 App 的入口在「设置 → 网盘登录」）。登录后回来重试即可；在登录之前重试和换源都没用。',
    actions: ['retry'],
  },
  rate_limited: {
    title: '请求过于频繁，被限流了',
    hint: '上游明确说这一阵子请求太多（HTTP 429 / Retry-After）。立刻重试只会续上限，等一会儿再试或先换源；已取消这次请求，不占用爬虫线程。',
    actions: ['retry', 'switch-source'],
  },
  quota_exhausted: {
    title: '接口额度已用完',
    hint: '解析接口/网盘接口返回了额度类提示（如「本接口免费使用…」）。这不是源失效，也不是登录问题：换一条解析接口或换一个源才有效，改凭据没用。',
    actions: ['switch-line', 'switch-source', 'edit-source'],
  },
  no_play_url: {
    title: '该线路没有返回播放地址',
    hint: '源里能看到这一集，但线路没吐出可播地址（常见于线路失效或需要另一条解析）。换条线路通常立刻能播。',
    actions: ['switch-line', 'retry', 'switch-source'],
  },
  fake_content: {
    title: '线路返回的不是可播内容',
    hint: '地址是能取到的（HTTP 200），但回来的正文不是播放清单——常见是给了一个网页，或只有一行清单头。这不是本机解码能力问题，同一条线路重试还是那个结果；换一条线路或换个源。',
    actions: ['switch-line', 'switch-source'],
  },
  keyword_ignored: {
    title: KEYWORD_IGNORED_MESSAGE,
    hint: '该源返回的内容与关键词无关（常见于关闭搜索的采集站，会把最新目录当结果）。已过滤，不影响其它源的结果。',
    actions: ['switch-source'],
  },
  local_unavailable: {
    title: '这个文件现在读不到了',
    hint: '不是格式问题：App 按索引里的路径去找，文件本身已经拿不到——要么被移动或改名，要么那次目录授权失效了。回片库重新扫描这个目录，或在版本列表里换一个文件就能恢复；整个目录都打不开时去「本地目录」重新授权一次。',
    actions: ['retry'],
  },
  unknown: {
    title: '播放失败',
    hint: '解析过程中出现异常。可重试；持续失败请换源或换线路。',
    actions: ['retry', 'switch-source'],
  },
};

/**
 * 本地文件（含下载产物）的覆写文案（PL-03 批次 C）。
 *
 * 只覆写「动作不一样」的那几档：在线失败的第一出路是换线路，而本地文件根本没有线路可换——
 * 把「请切换其他线路或清晰度」念给一个正在放本地片库的用户，等于让他找一个不存在的按钮。
 * 本地这一族的有效出路是：换版本（版本面板）、用外部播放器、转封装成 MP4、重新下载。
 *
 * 刻意不做的事：不给 `retry-native`（本地文件一律先走原生，走到这里说明原生已经试过了），
 * 也不承诺 App 内有转封装入口（决策 U3：本批不提供 remux 入口，话说满了就是骗人）。
 */
const LOCAL_GUIDANCE: Partial<Record<SourceFailureKind, Omit<SourceFailureGuidance, 'kind'>>> = {
  container_unsupported: {
    title: '这一层封装本机解不开',
    hint: '文件的封装格式（容器）本身就没有解封装器：AVI/WMV 这类老封装两个内核都不认，裸 TS/FLV 只有 Android 原生播放器认。这不是文件损坏也不是网络问题——重新下载下来还是同一份字节，换一个版本或用外部播放器最直接，也可以先用工具转封装成 MP4。',
    actions: ['retry'],
  },
  codec_unsupported: {
    title: '本机没有这个编码的解码器',
    hint: '封装已经解开了，卡在里面那路视频/音频编码上（原生引擎报的是解码器初始化失败）：常见是 HEVC 10bit、AV1 在旧机型，或 DTS/TrueHD 没有系统解码器。这一集如果有别的版本（H.264/AAC）换版本最直接；只有这一个文件时，用外部播放器或转封装成 MP4。',
    actions: ['retry'],
  },
  player_capability: {
    title: '本机播放器接不住这个文件',
    hint: '内置内核说「不支持」但说不出具体是哪一层：可能是编码超出本机能力，也可能文件内容并不完整。本地文件一律优先用原生引擎，所以先试换一个版本；这一集是从下载来的话，重新下载能排掉「下坏了」这一种。',
    actions: ['retry'],
  },
  not_video_content: {
    title: '拿到的不是视频内容',
    hint: '能力探测采到的内容根本不是视频（常见是 HTML 网页或纯文本，比如下载中断存下来的错误页）。这不是格式问题，重新下载这一集（版本面板里换一个版本同样行）才是出路。',
    actions: ['retry'],
  },
};

/**
 * 判定一段错误是否属于"瞬态可自动重试"类型。
 *
 * 适用场景：guard jar 惰性初始化失败（首次 NPE，第二次热路径成功）、
 * 解析页偶发空结果（E_NO_PLAY_URL）、源站瞬时 5xx/超时。
 * 不适用：鉴权、磁力、DRM、安全模式、隔离、类名不匹配、jar 依赖冲突——这些重试无意义。
 *
 * P1-3 特意不把 `source_busy` 放进来：忙的时候再投一次，排的还是同一个原生实例，
 * 只会把 core8/max8/queue32 那个池越占越满。真正的"等空位再重投一次"在
 * `SpiderAdapter.waitForNativeIdle` / `invokeJar` 里做（那里看得见在飞调用，也守得住串行闸门）。
 */
export function isTransientFailure(kind: SourceFailureKind): boolean {
  return (
    kind === 'source_internal'
    || kind === 'rule_script'
    || kind === 'timeout'
    || kind === 'source_dead'
    // P1-2：`no_play_url` 是从 `source_dead` 里分出来的（E_NO_PLAY_URL 一直按瞬态重试一次），
    // 只是档位变了，重试语义不变——收紧它会让解析页偶发空结果变成永久失败。
    || kind === 'no_play_url'
  );
}

/**
 * P-E：失败卡的技术行（设计稿 ⑤ 的 `err__code`）——「错误码 · 已收敛的明细」。
 *
 * 放在 shared 而不是各写一份，是因为播放错误面板与页级错误层必须念同一句：两块卡共用
 * 一套版式（稿 note 14），技术线的拼法一旦分叉，同一个 `E_HTTP_403` 在两边会长得不一样。
 * 缺哪段就不写哪段，两段都没有时返回空串——调用方按空串整行不出现（无数据 = 无入口）。
 *
 * 明细走 `sanitizeSourceMessage`：脚本异常与 Java 原文的收敛口径只有一个主人，这里不能
 * 退回原始 `detail`，否则泄露实现的那条路又从卡面上开回来了。
 */
export function technicalLineOf(error: AppErrorShape | null | undefined): string {
  if (!error) return '';
  return [error.code, sanitizeSourceMessage(error.detail)].filter(Boolean).join(' · ');
}

/**
 * 分类 → 文案与动作。
 *
 * `ctx.local` 为真时按本地文件口径覆写（决策 U5：同一句「播不了」对在线说「换线路」、
 * 对本地说「换版本」）。默认按在线走——绝大多数失败来自源侧，而只有播放面板知道自己
 * 正在放本地文件，所以只有它需要显式传这个上下文。
 */
export function guidanceOf(
  error: AppErrorShape | null | undefined,
  ctx: { local?: boolean } = {},
): SourceFailureGuidance {
  const kind = classifySourceFailure(error);
  const base = ctx.local ? LOCAL_GUIDANCE[kind] ?? GUIDANCE[kind] : GUIDANCE[kind];
  // 磁力/格式不支持时保留原始标题以外的场景文案（换行源），其余用分类标题
  return { kind, ...base };
}
