import type { Timestamp } from './primitives';
import type { MediaType } from './media';

/* ---------- 历史 / 收藏 ---------- */
/** REV-24：历史快照，用于缓存清理后自愈（可选字段，兼容旧记录） */
export interface MediaSnapshot {
  /** 源内条目 ID（自愈必需，adapter 用它重新拉详情） */
  sourceItemId: string;
  type: MediaType;
  year: number | null;
  episodeCount: number | null;
  originalTitle: string | null;
}

export interface HistoryRecord {
  /** `${sourceId}:${mediaId}`，同一影片同源只保留一条 */
  id: string;
  sourceId: string;
  mediaId: string;
  episodeId: string | null;
  episodeNumber: number | null;
  episodeTitle?: string | null;
  /** 实际播放线路；旧记录可能没有，读取时按 null 处理 */
  lineId?: string | null;
  title: string;
  posterUrl: string | null;
  positionSec: number;
  durationSec: number;
  /** 0~1 */
  progress: number;
  finished: boolean;
  totalEpisodes: number | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  /** REV-24：媒体快照，缓存清理后用于自愈（旧记录无此字段） */
  mediaSnapshot?: MediaSnapshot;
  /**
   * B6：逐集完播时刻（集号 → 毫秒），`historyService.saveProgress` 判 `finished` 时写入。
   *
   * 为什么必须另存一份：本表每剧只有一条记录（`id = sourceId:mediaId`），`progress` /
   * `finished` 描述的是**最后看的那集**，看第 8 集会盖掉第 7 集的进度——所以「这一集看
   * 完了」在旧数据里根本推不出来，而「看完自动清理」要的正是逐集判定。用集号而非
   * `episodeId` 作键：`episodeId` 含线路（`episodeIdOf(mediaId, lineId, number)`），换线路
   * 即变，跟下载记录对不上；集号是两边唯一稳定可对齐的标识。
   *
   * 老记录没有该字段：`autoCleanupService` 对这类行按「`finished` 为真 ⇒ 当前那一集看完过，
   * 时刻取 `updatedAt`」兜底，所以每条旧记录只补得出最后看完结的那一集，更早的无从得知。
   */
  finishedEpisodes?: Record<number, number>;
}

export interface SaveProgressInput {
  sourceId: string;
  mediaId: string;
  episodeId: string | null;
  episodeNumber: number | null;
  episodeTitle?: string | null;
  /** 实际播放线路；缺省时保留旧记录里的值 */
  lineId?: string | null;
  title: string;
  posterUrl: string | null;
  positionSec: number;
  durationSec: number;
  /**
   * 播放器已判定的完播标记。
   *
   * `ProgressReporter` 在 ≥95% 时把 `positionSec` 归零（AC-51「下次从头播」），归零后的进度
   * 反推不出完播，所以必须由播放器把结论带下来；缺省（未传）时才回退到按进度判定。
   */
  finished?: boolean;
  totalEpisodes: number | null;
  /** REV-24：媒体快照 */
  mediaSnapshot?: MediaSnapshot;
  /**
   * 采样时刻（HI-03 决策 U1）。传了它，本次写才参与「陈旧拒写」判定：库内行的
   * `updatedAt` 比它新 → 整笔拒掉，旧采样覆盖不掉新进度。
   *
   * **缺省即不判**（落库时刻 = 采样时刻）：`PlayerView` 那批「完播/退页/拖动」直写点手里
   * 没有采样令牌，强行给个 `Date.now()` 等于没闸门，保持原行为不动它们。
   */
  takenAt?: number;
}

/** 进度落在哪条链路上（PL-02 决策 U1）：决定版本键怎么算，也决定能不能跨机重放 */
export type PlaybackProgressOrigin = 'local' | 'download' | 'web';

/**
 * 这一版进度对应的本机文件还在不在（HI-03 批次 C，决策 V1）。
 *
 * 只有两档，且**缺档即「可用」**：整根移除时只把「确认找不到」的行标成 `missing`，
 * 从未有过可用性结论的行一律读作可用。反向用 `unavailable` 标记就得给每个存量行回填，
 * 而那需要一次迁移——本格不进索引、不占 DB 版位，正为了不必升版本。
 */
export type PlaybackProgressAvailability = 'available' | 'missing';

/**
 * 逐集、逐文件版本的播放进度（PL-02，`playbackProgress` store，DB v15）。
 *
 * 与 `HistoryRecord` 的分工：本表是「这一份文件看到哪」的事实源，一行 = 一个版本；
 * `history` 仍是「这个作品同源最后看到哪」的那一行，语义一律不动（历史页、继续观看、
 * 观看报告照旧读它）。两张表并行写，读取时本表优先、`history` 兜底。
 *
 * 主键是**版本键**而不是文档里的 `workId + seasonNumber + episodeKey + fileId` 四元组
 * （决策 U1）：`workId` 是本地片库的目录投影键，schema 明令它「只能派生、不许被引用」
 * （见 `LocalWorkRecord` 的警告），而下载与在线链路根本没有 fileId。三源各自的稳定身份：
 *
 * - `local:<fileId>`——本地片库文件（PL-01 落地前没有写入源）
 * - `dl:<taskId>`——一个下载任务就是一份固定内容的文件（与 MD-04 下载轨绑定同口径）
 * - `web:<sourceId>:<mediaId>:<episodeId>`——`episodeId` 已含线路（`episodeIdOf`），
 *   所以「同一集换一条线路」天然是两个版本，各记各的
 *
 * **两格不许写 null**（决策 U4）：IndexedDB 里 null 不是合法索引键，缺键的行会整批静默
 * 漏出索引——那比不建索引更难发现。于是 `episodeNumber` 未知或电影写 `-1`
 * （沿用 `skipProjection` 的 `EPISODE_ANY`），`rootId` 在非本地行写 `''`。
 */
export interface PlaybackProgressRecord {
  /** 版本键，见 `PlaybackProgressOrigin` */
  id: string;
  origin: PlaybackProgressOrigin;
  /** 作品身份（`showRefOf` 产出的 showKey），跨版本与跨源回退查询用它（决策 U2） */
  showKey: string;
  /** 随 `showKey` 一起算出的季号；无季/解析不出时为 null（不参与索引） */
  season: number | null;
  /** 集号；未知与电影写 `-1`，绝不写 null */
  episodeNumber: number;
  episodeId: string | null;
  sourceId: string | null;
  mediaId: string | null;
  lineId: string | null;
  /** `origin = 'download'` 时的那条下载任务 */
  taskId: string | null;
  /** `origin = 'local'` 时的那个本地文件 */
  fileId: string | null;
  /**
   * 写入时该本地文件的内容代次（`revision`）。
   *
   * 只作线索、不进主键也不作闸门（决策 U5，与 MD-04 的 `sidecarBindingKey` 同一口径）：
   * 「看到哪」是对这个文件的判断，内容变了不该把人看到的 position 清空重来。
   */
  fileRevision: number | null;
  /** 本地行所属的根，供 `markAvailabilityByRoot` 定位；非本地行写 `''` */
  rootId: string;
  positionSec: number;
  durationSec: number;
  /** 完播：与 `history` 同口径，为真时 `positionSec` 归零（下次从头播） */
  finished: boolean;
  /**
   * 本机文件可用性（HI-03 批次 C，决策 V1）：缺省即「可用」，整根移除时只标 `missing` 不删行。
   *
   * 不进索引——低基数标记建索引的收益配不上「建了删不掉」的永久债（同 `deleteByOrigin` 的口径）。
   * 读取侧一律用 `row.availability === 'missing'` 判定，绝不写 `!row.availability` 当「不可用」。
   */
  availability?: PlaybackProgressAvailability;
  /** 写入代次，每次 +1；`putGuarded` 与陈旧判定一起构成「旧值覆盖新值」的闸门 */
  rev: number;
  /** 播放会话 id：区分「同一版本被两个播放器实例交替写」与「同一会话的正常续写」 */
  sessionId: string;
  title: string | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/**
 * 作品级观看记录投影的「起播线索」一行（HI-01）。
 *
 * 它不是身份，只是「这张卡点下去该往哪儿跳」的那组路由参数——字段与
 * `router.push({ name: 'player' })` 的 params/query 一一对应：本地链路是
 * `{ mediaId: workId, query: { local:'1', ep: episodeKey, file: fileId } }`（`LibraryView` 的
 * 版本选择就是这么推的），下载链路是 `{ mediaId, episodeId, query: { local:'1', lineId } }`，
 * 在线链路是 `{ mediaId, episodeId, query: { lineId } }`。
 *
 * 因此 `mediaId` 与 `episodeId` 两格在本地链路里装的是 `workId` / `episodeKey`：名字跟着路由参数走，
 * 不另起一套「这个不是真 mediaId」的说法——那等于把一次映射摊成八个调用方各自的注释。
 */
export interface WorkHistoryNav {
  /** 起播走哪条链路，取值同 `PlaybackProgressOrigin` */
  origin: PlaybackProgressOrigin;
  sourceId: string | null;
  /** 本地链路这一格是 `workId`，其余是源侧 `mediaId` */
  mediaId: string | null;
  /** 本地链路这一格是 `episodeKey`，其余是 `episodeId` */
  episodeId: string | null;
  lineId: string | null;
  /** `origin = 'download'` 时的那条下载任务 */
  taskId: string | null;
  /** `origin = 'local'` 时选中的那个版本（路由 query.file） */
  fileId: string | null;
}

/**
 * 作品级观看记录投影（HI-01，`workHistory` store，DB v16）。
 *
 * 一行 = 一部作品的一张卡，回答的是用户心里的「这部我看到哪了」，而不是「这一份文件看到哪了」。
 * 事实源仍是 `history`（同源同作品最后看到哪）与 `playbackProgress`（逐版本）两张表，本表是它们的
 * **派生投影**——可整表重建，不作为任何链路的唯一事实源，也不进备份。
 *
 * 主键是**作品键**（`workKeyOf` 的产物：归一化根标题 + 折叠手动合并边），不是 `workId` 也不是 mediaId：
 * `localWorks.workId` 是目录投影键（schema 明令「只能派生、不许被引用」），而在线与下载链路没有它；
 * 根标题口径与 `downloadRecordGroupKey` / `skipRefOf` / `media.merge.` 共用同一把身份，
 * 所以「并一次」在这几处同时生效。
 *
 * `historyIds` / `showKeys` 两个账本是给「整组删除」与「展开各源进度」用的：有它们，删一组
 * 是点查点删；没有它们，就得扫全表反查谁属于这部作品。它们是**线索不是外键**——
 * 重建时整组重算，指向不存在的行按缺失处理。
 */
export interface WorkHistoryRecord {
  /** 作品键（折叠手动合并后的根标题） */
  id: string;
  title: string | null;
  posterUrl: string | null;
  /** 最近看的那一季；无季/解析不出为 null（不进索引） */
  season: number | null;
  /** 最近看的那一集；未知与电影写 `-1`（`EPISODE_ANY`），绝不写 null */
  episodeNumber: number;
  /** 起播线索；两条事实表都指不出可播目标时为 null（卡片照旧显示，点击退到详情页） */
  nav: WorkHistoryNav | null;
  positionSec: number;
  durationSec: number;
  /** 0~1，与 `HistoryRecord.progress` 同一算法（完播为 1） */
  progress: number;
  finished: boolean;
  /** 属于这一组的 `history` 行主键（整组删除与展开各源进度用） */
  historyIds: string[];
  /** 属于这一组的 `showKey`（`showRefOf` 口径，展开各源进度用） */
  showKeys: string[];
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface FavoriteRecord {
  /** `${sourceId}:${mediaId}` */
  id: string;
  sourceId: string;
  mediaId: string;
  title: string;
  posterUrl: string | null;
  type: MediaType;
  year: number | null;
  /** 源已被删除时为 true */
  sourceRemoved: boolean;
  createdAt: Timestamp;
}

export interface FavoriteInput {
  sourceId: string;
  mediaId: string;
  title: string;
  posterUrl: string | null;
  type: MediaType;
  year: number | null;
}
