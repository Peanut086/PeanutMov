/**
 * F01：剧集更新雷达（追更记录 + 事件流）
 *
 * 一行 = 一部「用户主动追的剧」，主键就是作品键：同一部剧在雷达里只该有一条记录，
 * 换源、换条目、重复点「追更」都落回同一行（就地推进读数），不会长出第二份真相。
 *
 * 刻意不进备份（同 F04 片单口径）：`mediaId` / `sourceIds` / `batchIds` 都是本机条目 id，
 * 换机搬过去会指向别的东西；而「追更」这件事本身靠片名 + 年份就能在另一台机器上重建，
 * 重建一遍比搬台账更正确。
 */

/**
 * 事件类型：只在真的判定成立时写入。检查失败与例行「没新集」都不进这一列
 * （前者记在 `lastError`，后者什么都不记），否则 20 条窗口会被噪音刷满。
 */
export type RadarEventKind = 'new-episodes' | 'no-change';

export interface RadarEvent {
  /** 事件发生时刻 */
  at: number;
  kind: RadarEventKind;
  /**
   * 本次读到的最大集号（两类都有值：`no-change` 只有「首轮基线」这一条）。
   * `new-episodes` 的原生通知 id 由它推导，同一集号重复检查只会替换不会新增。
   */
  episode: number | null;
  /** 人话成因/结论，固定文案，不含地址与源响应原文 */
  text: string;
  /** `new-episodes` 时随事件落账的自动下载批次（未开启自动下载为 null） */
  batchId: string | null;
}

export interface UpdateRadarRecord {
  /** 作品键（主键）：`workKeyOf(showRefOf(...).showKey, 合并边表)`，跨源稳定 */
  workKey: string;
  title: string;
  year: number | null;
  /** 季号：从作品键解析，认不出季即 null（单季剧与电影都是 null） */
  season: number | null;
  /** 最近一次命中的条目 id（本机 id，仅作为「点进去看」的捷径，判重不依赖它） */
  mediaId: string | null;
  /** 最近一次参与聚合且真有产出的源 id（已排序，仅作展示与排查） */
  sourceIds: string[];
  /** 总开关：关掉即保留记录与事件，但不再发起任何检查 */
  enabled: boolean;
  /** 发现新集时是否发系统通知（权限被拒时仍写事件，界面红点不受影响） */
  notify: boolean;
  /** 发现新集时是否自动入队（网络闸门交给下载引擎的 `download.wifiOnly`，不在这里重复实现） */
  autoDownload: boolean;
  /**
   * 已确认存在的最大集号。只增不减：某源临时挂掉会让本轮读数变小，
   * 若允许回退，用户就会看到「更新」变成「删集」的假象。
   */
  lastKnownEpisode: number | null;
  /** 上次判定用的指纹（季号 + 最大集号 + 源集合），只作排查与「源顺序无关」的证据 */
  lastFingerprint: string | null;
  /** 下一次允许检查的时刻（TTL 到点 / 让路与失败时推后） */
  nextCheckAt: number;
  lastCheckedAt: number | null;
  /** 固定成因文案（网络超时 / 源无响应 / 数据库等），绝不写原始报错文本 */
  lastError: string | null;
  /** 用户最后一次进「更新雷达」页的时刻：晚于它的新集事件算已读（页内红点口径） */
  seenAt: number | null;
  /** 内嵌事件流，最多 `RADAR_MAX_EVENTS` 条，新在旧前 */
  events: RadarEvent[];
  createdAt: number;
  updatedAt: number;
}

/** `track` 的入参：来源只可能是详情页/历史/片单里已经拿到手的条目身份 */
export interface RadarTrackInput {
  title: string;
  year?: number | null;
  mediaId?: string | null;
  season?: number | null;
  /** 追更时的初始读数（详情页已知集数就免等第一轮检查） */
  knownEpisode?: number | null;
  notify?: boolean;
  autoDownload?: boolean;
}

/** `checkOne` 的结果档位：界面要能区分「没更新」和「这轮没查」 */
export type RadarCheckOutcome =
  | 'updated'
  | 'no-change'
  | 'baseline'
  | 'skipped-ttl'
  | 'skipped-offline'
  | 'skipped-busy'
  | 'skipped-disabled'
  | 'failed';

export interface RadarCheckResult {
  workKey: string;
  outcome: RadarCheckOutcome;
  /** 本轮读到的最大集号（失败/跳过为 null） */
  episode: number | null;
  /** 相对上次新增的集数（`updated` 才 >0） */
  added: number;
  /** 通知是否真的交出去（未授权 / 非原生 / 关闭通知为 false） */
  notified: boolean;
  /** 自动下载批次 id */
  batchId: string | null;
  /** 跳过或失败的固定原因 */
  detail: string | null;
}

export interface RadarRoundResult {
  checked: number;
  updated: number;
  failed: number;
  /** 因 TTL / 离线 / 让路未发起的作品数 */
  deferred: number;
  /** 本轮被闸门挡下的原因（整轮口径，逐作品的在 `results` 里） */
  skipped: 'ttl' | 'offline' | 'busy' | 'empty' | 'inflight' | null;
  results: RadarCheckResult[];
}
