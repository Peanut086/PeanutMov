/* ---------- F03 AI 字幕工作台 ---------- */

/** 产物从哪一条通道来。与 `SubtitleTrack.source` 的对应关系见 `subtitleWorkbenchService` */
export type WorkbenchProvider = 'local' | 'online' | 'ai';

/**
 * 一条字幕的稳定身份（方案 F03 §字幕轨道身份）。
 *
 * **它不是新的落盘主键**，而是 `SubtitleTrack.id` / `bindingKey` 两个既有格子的来源：
 * 仓库里已经有一套跨会话身份口径（MD-04 批次 D），id 带 revision、bindingKey 刻意不带，
 * 编码与偏移的记忆键是后者。工作台沿用同一形状，而不是再造第三个键：
 *
 * - `id = ai:<contentHash>:r<revision>` —— 内容一变 id 就变，`SubtitleManager` 的已加载态自然失效；
 * - `bindingKey = ai:<contentHash>` —— 用户说"这份按 GB18030 / 晚 2 秒"是对这份内容的判断，
 *   重新生成一版不该把他的选择清空重来。
 *
 * `workKey` / `episodeNumber` 只进台账（`SavedSubtitleTrack`），用来回答"这部这部集有没有现成的 AI 字幕"，
 * 不参与键的构成——否则一部剧换源之后哈希对不上，台账就成了第二次"随机 ID"的坑。
 */
export interface SubtitleTrackIdentity {
  workKey: string;
  episodeNumber: number | null;
  language: string;
  provider: WorkbenchProvider;
  /** 源 cue 列表的内容指纹（见 `cueFingerprint`），不是文件名哈希 */
  contentHash: string;
  revision: number;
}

/** 在线 provider 的一条命中。刻意没有本地路径与设备信息，跨机可解释 */
export interface OnlineSubtitleHit {
  /** provider 返回的条目稳定标识；缺失时由服务层按序号补一个会话内键 */
  refId: string;
  title: string;
  season: number | null;
  episode: number | null;
  language: string;
  format: 'srt' | 'ass' | 'vtt' | 'sub';
  /** provider 自己报的下载/预览地址；只在本次请求周期内使用，不进日志与台账 */
  url: string;
  /** 命中来自哪一路（同一 provider 可能有多语言多版本），仅用于界面分组说明 */
  note: string | null;
}

/** 一次 provider 搜索的结果：命中 + 没做到的部分都要报出来 */
export interface OnlineSearchOutcome {
  hits: OnlineSubtitleHit[];
  /** provider 侧被丢弃的条目数（字段缺失、条数超限）；不谎报成"没有这些字幕" */
  dropped: number;
  message: string | null;
}

/**
 * 翻译缓存（一份字幕一个键，见 `KV_PREFIX_SUBTITLE_AI_CACHE`）。
 *
 * `texts` 与源 cue **逐位对位**：`null` = 这一条还没译出来，也就是续传时要补的那些。
 * 用整表而不是分块键，是因为改了源字幕就换指纹、换指纹就是换一份表——按位对位天然回答了
 * "哪些条有译文"，不必再维护一个块号集合。
 */
export interface SubtitleTranslateCache {
  updatedAt: number;
  texts: (string | null)[];
}

/**
 * 翻译进度（断点续传的可观测面）。
 *
 * `failedChunks` 不是失败计数那么轻：续传只补这些块，所以"中断后从断点继续"这条验收
 * 靠它成立；全零完成才是真完成。
 */
export interface TranslateProgress {
  totalChunks: number;
  doneChunks: number;
  failedChunks: number;
  cachedChunks: number;
  cueCount: number;
}

/** 翻译结果：逐块文本与原始 cue 一一对位，时间码始终来自源字幕 */
export interface TranslateOutcome {
  ok: boolean;
  /** 与输入 cue 等长；未译出的那几条回原句（并计入 `passthrough`），不留空行 */
  cues: SubtitleCueLike[];
  sourceLang: string | null;
  targetLang: string;
  /** 直接沿用原文的条数（模型没回、回缺、被判越界都算这一档） */
  passthrough: number;
  progress: TranslateProgress;
  message: string | null;
}

/**
 * 工作台的有界台账（KV 单键存整表，见 `KV_KEY_SUBTITLE_WORKBENCH_INDEX`）。
 *
 * 只存元数据与本机相对路径：绝对路径、播放 URL、provider 地址都不落这里
 * （台账会随界面整份渲染，也会进日志的条数统计）。
 */
export interface SavedSubtitleTrack {
  contentHash: string;
  revision: number;
  provider: WorkbenchProvider;
  language: string;
  /** 目标语言（AI 产物才有；源字幕本身为 null） */
  targetLang: string | null;
  workKey: string;
  episodeNumber: number | null;
  label: string;
  cueCount: number;
  /** 相对应用私有目录的字幕文件名（原生端可回挂；Web 端不写文件，见 `canSaveSidecarLocally`） */
  fileName: string | null;
  createdAt: number;
  updatedAt: number;
}

/** 工作台双向合并后的双语 cue（副轨只多一格译文，时间码仍取源） */
export interface SubtitleCueLike {
  startSec: number;
  endSec: number;
  text: string;
}

/**
 * 在线字幕 provider 配置（可选、有默认值，默认未配置 = 零请求）。
 *
 * 形状与口径都照 F02 的 `AiSettings`：`enabled` 默认开但默认没有端点，
 * 空 `baseUrl` 时 `subtitleProviderService` 一个请求都不发。
 * **没有 token / cookie 字段**：`settingsForBackup` 会把整份设置写进备份文件，
 * 需要鉴权的 provider 请走本机文件导出，不把凭据交给备份（口令 §5）。
 */
export interface SubtitleProviderSettings {
  enabled: boolean;
  baseUrl: string;
  /** provider 侧期望的语言码，缺省用 `subtitle.preferredLang` */
  language: string | null;
}
