/**
 * F09：媒体库自动刮削的类型契约。
 *
 * 三条边界决定了这些形状长这样，而不是把 TMDB 的响应对象透传进来：
 *
 * 1. **只留本机用得上的字段**。TMDB 一条详情有 40+ 键，本功能只认写 NFO 需要的这些；
 *    透传原对象会让"顺手多存一个"变成常态，而这份行要落 KV、要整份渲染到界面。
 * 2. **`TmdbWork` 里没有地址类字段**。`poster_path` 是 TMDB 的图片相对路径（拼进 NFO 给
 *    Kodi 用），不是本机路径也不是播放地址；界面不加载它，因此这条链路零外部图片请求。
 * 3. **置信度与来源是两个独立维度**。`confidence` 说"我有多确定这是同一部"，
 *    `source` 说"这行是自动刮出来的还是用户点的"——低置信永远不自动落账（见 `metadataScrapeService`）。
 */
import type { MediaType } from './media';

/** 匹配把握度：`high` 可直接入账，`medium` / `low` 只能用户逐条确认 */
export type ScrapeConfidence = 'high' | 'medium' | 'low';

/** 一行匹配是谁写的：自动刮削只写 `auto` 的高置信行，其余都来自用户点选 */
export type ScrapeMatchSource = 'auto' | 'user';

/** 归一后的 TMDB 条目（搜索与详情合并成同一个形状，两侧字段一致才好对账） */
export interface TmdbWork {
  tmdbId: number;
  /** TMDB 只有电影/剧集两类，与本仓库的 `MediaType` 取交集 */
  mediaKind: 'movie' | 'series';
  /** 目标语言下的片名（`language` 参数决定它是不是中文） */
  title: string;
  originalTitle: string;
  year: number | null;
  /** `first_air_date` / `release_date` 原样（`yyyy-mm-dd`），拿不到为 null */
  firstDate: string | null;
  overview: string;
  runtimeMin: number | null;
  /** TMDB 图片相对路径（形如 `/abc.jpg`），仅用于写进 NFO，界面不加载 */
  posterPath: string | null;
  genres: string[];
  countries: string[];
  studios: string[];
  tagline: string;
  actors: string[];
  directors: string[];
  /** 季数（电影为 null） */
  seasonCount: number | null;
  /** 集数合计：电影恒 1，剧集取各季 `episode_count` 之和；TMDB 没给则 null */
  episodeCount: number | null;
}

/** 落 KV 的一行刮削结果（键 = `metadata-scrape:<workId>`） */
export interface ScrapeMatch extends TmdbWork {
  workId: string;
  confidence: ScrapeConfidence;
  source: ScrapeMatchSource;
  /** 命中时用的本机片名写法（归一键），换写法重刮时对得上号 */
  titleKey: string;
  /** 标题相似度 0~1，与 `confidence` 同源，界面上念成「像 92%」 */
  score: number;
  scrapedAt: number;
}

/** 一次刮削的输入：一部本机作品的最小必要投影 */
export interface ScrapeTarget {
  workId: string;
  rootId: string;
  /** 相对根的目录路径，界面用它说"哪一部" */
  dirPath: string;
  /** 目录名（`LocalWorkRecord.title`） */
  dirTitle: string;
  /** 文件名里认出来的片名，优先于目录名去搜 */
  parsedTitle: string | null;
  year: number | null;
  mediaKind: MediaType | null;
  /** 已识别集数（判不齐为 null，不当 0 用） */
  episodeCount: number | null;
  fileCount: number;
  /** 该目录已有 nfo（`workMetadata` 行存在即算），决定界面要不要给"差异预览" */
  hasNfo: boolean;
}

/** 搜索候选（用户手选那一路列出来的条目，未展开详情所以字段少） */
export interface ScrapeCandidate {
  tmdbId: number;
  mediaKind: 'movie' | 'series';
  title: string;
  originalTitle: string;
  year: number | null;
  posterPath: string | null;
  /** 与本机片名的相似度，列表按它排 */
  score: number;
}

/** 批量刮削的进度（回调保持同步，口径同 `scanWorks` 的 `onBatch`） */
export interface ScrapeProgress {
  total: number;
  done: number;
  /** 入账行数（高置信自动写 + 本轮之前已存在） */
  matched: number;
  unmatched: number;
  failed: number;
  /** 当前处理中的目录名，仅界面可见 */
  current: string;
}

/** 一轮批量刮削的结果小结 */
export interface ScrapeRunSummary {
  scanned: number;
  matched: number;
  unmatched: number;
  failed: number;
  /** 其中高置信（可直接信）的条数 */
  highConfidence: number;
  /** 因触顶或取消提前收工 */
  stoppedEarly: boolean;
  /** 面向用户的一句话；全绿为 null */
  message: string | null;
}

/** NFO 里一个标签的前后对照（差异预览的一行） */
export interface NfoFieldDiff {
  tag: string;
  /** 界面上的中文名，避免把 `originaltitle` 直接甩给用户 */
  label: string;
  before: string[];
  after: string[];
  changed: boolean;
}

/** 一份待写回的 NFO 草稿 */
export interface NfoDraft {
  /** `movie.nfo` 或 `tvshow.nfo` */
  fileName: string;
  xml: string;
  diffs: NfoFieldDiff[];
  /** 本机是否已有同名 nfo（有的话 `diffs` 才带"改了什么"） */
  hasExisting: boolean;
  /** 已有 nfo 里读不到的原因：`absent` 没有文件、`unreadable` 读不动、`ok` 正常 */
  existingState: 'ok' | 'absent' | 'unreadable';
}

/** 刮削设置（凭据不在这里，见 `KV_KEY_METADATA_SCRAPE_TOKEN`） */
export interface MetadataScrapeSettings {
  /** 默认关：这个功能一开就会往外发请求，必须由用户主动开启 */
  enabled: boolean;
  /** TMDB 的 `language` 参数，默认 `zh-CN` */
  language: string;
}
