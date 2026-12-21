import type { ConnectionResult, Source, SourceType } from './source';
import type { Category, MediaDetail, MediaItem, PlaybackSource } from './media';
import type { BrowseParams, GetDetailParams, PageResult, ResolvePlayParams, SearchParams, SourceBusyState } from './listQuery';

/* ---------- 适配器 ---------- */
export interface SourceAdapter {
  readonly type: SourceType;
  /** 单源搜索超时（CHG-15）。缺省 5s；需预热或链路更长的源（jar/drpy）应更长 */
  readonly searchTimeoutMs?: number;
  /**
   * F10：该源此刻是否仍在「加载阶段」（jar/规则句柄尚未就绪）。
   *
   * 只有存在加载阶段的适配器需要实现；调用方据此给冷源追加一段加载预算，
   * 并把超时文案区分成「源加载超时」与「搜索超时」。未实现视为不冷（行为与既有一致）。
   */
  isSourceCold?(source: Source): boolean;
  /**
   * P1-3：该源此刻的真实"忙度"，用于把重试预算对准在飞时长而不是写死秒数。
   *
   * `inFlightMs` = 已投进原生、尚未落定的调用还剩多久（含冷却窗口剩余）；
   * `queueDepth` = JS 侧对该源已发出的在飞调用数。原生线程池的队列长度在 JS 侧不可观测，
   * 所以这里给的是"能实测的那一半"，命名上刻意不叫 poolQueue。未实现按 0 处理。
   *
   * OPT-26（P0-③-2）新增两档：`kind` 说清占用是哪一种成因（排队等得到 / 僵尸等不到 /
   * 探测被打断 / 没有占用），`retryAfterMs` 是界面上倒计时的唯一来源——
   * 「该源正忙」不能是一句没有出口的话。
   */
  busyStateOf?(sourceId: string): SourceBusyState;
  /**
   * D2：取该源的受保护静态资源（海报 / 缩略图）需要附带的请求头。
   *
   * `<img src>` 没有注头通道，WebDAV 的 Basic 与 AList 的 token 都进不去 ⇒ 封面恒 401。
   * 只有「图片也要鉴权」的源需要实现；未实现或返回空对象 = 该源封面可直连，调用方不动原地址。
   * 异步是因为 AList 的 token 要先换（WebDAV 侧是静态凭据，同步就能拼出来）。
   */
  resourceHeaders?(source: Source, signal?: AbortSignal): Promise<Record<string, string>>;
  testConnection(source: Source, signal?: AbortSignal): Promise<ConnectionResult>;
  /** CHG-15：后台预热（加载 jar/规则拿句柄），实现方自行吞错、失败静默 */
  warmup?(source: Source): Promise<void>;
  listCategories(source: Source, signal?: AbortSignal): Promise<Category[]>;
  browse(params: BrowseParams): Promise<PageResult<MediaItem>>;
  search(params: SearchParams): Promise<MediaItem[]>;
  getDetail(params: GetDetailParams): Promise<MediaDetail>;
  resolvePlayUrl(params: ResolvePlayParams): Promise<PlaybackSource>;
}
