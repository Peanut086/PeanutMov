/* ---------- 设置 ---------- */
export type PlaybackRate = 0.5 | 0.75 | 1 | 1.25 | 1.5 | 2 | 2.5 | 3;
export type ThemeMode = 'dark' | 'light' | 'system';
export type Sensitivity = 'low' | 'medium' | 'high';

export interface SubtitleSettings {
  size: 'small' | 'medium' | 'large';
  color: 'white' | 'yellow';
  background: 'black' | 'none';
  /** 秒，-5 ~ +5 */
  offsetSec: number;
  preferredLang: string | null;
}

/**
 * 画面比例模式（P1 画面比例配置）
 * - contain：适应画面，完整显示，留黑边（默认）
 * - cover：裁剪铺满，不变形，裁掉部分边缘
 * - fill：拉伸铺满，填满屏幕但会变形
 */
export type ResizeMode = 'contain' | 'cover' | 'fill';

/**
 * 一条边界的来历（P1）。
 *
 * 「这条片头是用户在这的版本上标的」和「是从隔壁集按尾部锚点投过来的」在跳错时的代价完全不同，
 * 所以消费方（胶囊文案、进度条线型、自动跳闸门）必须能看到来源与置信，而不是只看到两个秒数。
 */
export interface SkipBoundary {
  sec: number;
  /** 锚点所属集号（-1 = 整季通用） */
  episodeNumber: number;
  source: SkipMarkSource;
  /** 0~1，见 `confidenceOf`：跨时长投影按差值扣分，继承与未确认再扣一档 */
  confidence: number;
  /** 锚点是否人工确认过（抬到人工档置信；自动值只在"量的是这一份素材"且更可信时才修正它） */
  verified: boolean;
  /** true = 本集没有自己的记录，这条是从别的集/整季投来的 */
  inherited: boolean;
  /** P2：这一侧被线路偏置平移过的秒数（省略或 0 = 没动） */
  biasSec?: number;
}

/**
 * 播放页运行时用的「已解析」区间：把某条 `SkipMarkRecord` 投影到当前这一集之后得到的秒数。
 * 边界是秒而不是比例——同一部剧各集时长可能不同，比例会把片尾算歪。
 */
export interface SkipMarks {
  /** 片头结束时刻（秒）；null 表示未标 */
  introEndSec: number | null;
  /** 片尾开始时刻（秒）；null 表示未标 */
  creditsStartSec: number | null;
  updatedAt: number;
  /** 两侧各自的来历；缺省或 null = 该侧没有可用数据（老 kv 数据读出来就是这个形状） */
  intro?: SkipBoundary | null;
  credits?: SkipBoundary | null;
}

/**
 * 标记来源。P1 先有手动与老 kv 两种；P2 的自动通道（跨版本画面模板匹配）追加在这里，
 * 好让「机器算出来的」永远不与「用户标的」混成一类——覆写纪律与置信度都按来源分级。
 *
 * P3 的 `imported` = 从 Jellyfin / Plex / 别的 PeanutMov 设备读进来的边界。它和 `frame_match`
 * 同属「不是本机这一版上亲手量的」：默认 `verified: false`（不自动跳、可被人工覆盖），
 * 但用户在播放页微调它时，那一次差值照样值得学进线路偏置。
 *
 * 同指纹直传（L1）不是一种来源而是读时判据（`SkipMarkRecord.originDigest`）：
 * 指纹相同说明标记本来就标在这一份素材上，不需要再造一条重复记录。
 */
export type SkipMarkSource = 'manual' | 'kv_legacy' | 'frame_match' | 'imported';

/**
 * 按产物指纹校准出来的边界（P2，存 kv `skipcal:<digest>`，不进 `skipMarks` 表）。
 *
 * `skipMarks` 一条记录 = 一个季集（跨版本共享的人工事实），而校准量说的是
 * "这一份素材上片头在第几秒"——按版本走，天然不同键。分开存才有这三条好处：
 * 永远盖不掉用户标的记录、随时可整批删除重算、换一版文件不必动人工数据。
 */
export interface SkipCalibration {
  /** 主键：整集产物的内容指纹（`DownloadTask.contentDigest`） */
  digest: string;
  showKey: string;
  episodeNumber: number;
  introEndSec: number | null;
  creditsStartSec: number | null;
  /** 校准这一版时的时长（秒），与 `refDurationSec` 同一口径 */
  refDurationSec: number;
  /** 帧匹配平均相似度（0~1）：管理与取证时看得见的原始证据 */
  score: number;
  /** 支撑结论的帧对数 */
  pairs: number;
  /** 折算置信度（0~1）：读时与投影结果比高者胜出 */
  confidence: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * 可信度分档（P1）：决定界面怎么说、宿主会不会自动跳。
 * 阈值见 `CONFIDENCE_CONFIRMED` / `CONFIDENCE_AUTO`。
 */
export type SkipTier = 'confirmed' | 'inherited' | 'suspect';
/**
 * 片头/片尾标记记录（B-06 / v8）
 *
 * 主键是「作品身份 + 季集号」而不是 mediaId：`mediaIdOf(sourceId, sourceItemId)` 把源编进了
 * 哈希，换源/换线路必定得到新 mediaId，旧口径下标记会跟着一起丢。
 *
 * `refDurationSec` 是这套数据的关键约束——它是**采集这条标记时那一版的时长**。没有分母，
 * 片尾就没法按尾部锚点投影到时长不同的版本上（v7 迁移来的老数据正是这种情况，记 0 表示
 * 「无分母，只能按绝对秒直取」）。
 */
export interface SkipMarkRecord {
  /** `stableId('skip', showKey, episodeNumber)` */
  id: string;
  /** 作品身份键（根标题 + 季号），见 `showIdentityOf` */
  showKey: string;
  /** 季号；标题里没有季号写法时为 null */
  season: number | null;
  /** 集号；-1 = 整季通用（旧数据或解析不出集号时） */
  episodeNumber: number;
  introEndSec: number | null;
  creditsStartSec: number | null;
  /** 采集这条标记时的时长（秒）；0 = 无分母，投影退化为绝对秒 */
  refDurationSec: number;
  /** 锚点来自哪个 mediaId（排查「这条标记是哪一版标的」用） */
  originMediaId: string;
  /**
   * P2 / L1：锚点采集自哪一份产物（`DownloadTask.contentDigest`）。
   * 指纹相同 = 逐字节同一份素材，秒数可以原样直传，不必投影也不必看帧校准；
   * 老记录与在线播放（没有本地产物）为 null，天然不参与这条短路。
   */
  originDigest?: string | null;
  /**
   * P2：这条秒数是在哪条线路上量出来的（与 `biasKey` 同一口径，`sourceId|sourceItemId|线路名`）。
   * 用途只有一条：投影时若锚点本来就出自当前线路，**不再叠加线路偏置**——否则用户在 A 线
   * 逐集改准的值会被当成"跨线锚点"再平移一次，越学越偏。老记录为 null，按跨线处理。
   */
  originLine?: string | null;
  source: SkipMarkSource;
  /** 人工确认过：置信按人工档给（同素材的自动值压不过它，跨时长投影由画面校准修正，见 `confidenceOf`） */
  verified: boolean;
  createdAt: number;
  updatedAt: number;
}
