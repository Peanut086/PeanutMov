/**
 * 全局常量（SCF 冻结，PKG-B 只读）
 *
 * 只放"跨模块共享且不允许运行期变化"的值。
 * 与具体页面/组件相关的视觉常量见 `src/styles/tokens.css`，不要混放。
 */
import type { GestureSettings, PlaybackRate } from '@/types';

/* ---------- 应用信息 ---------- */
export const APP_NAME = 'PeanutMov';
export const APP_ID = 'com.qoder.cinema';

/** 由 vite define 注入；未注入时兜底为 '未知版本' 的场景由 UI 判定 */
export const APP_VERSION: string = (typeof __APP_VERSION__ === 'string' && __APP_VERSION__.length > 0)
  ? __APP_VERSION__
  : '未知版本';

/** 构建时间戳（毫秒）；未注入时为 null，UI 不展示构建日期（REV-19） */
export const BUILD_TIME: number | null = (typeof __BUILD_TIME__ === 'string' && __BUILD_TIME__.length > 0)
  ? Date.parse(__BUILD_TIME__)
  : null;

/* ---------- IndexedDB ---------- */
export const DB_NAME = 'cinema-db';
/**
 * v2（CHG-13）：新增 lives store（直播播放列表）；v3（CHG-22/23）：danmakuCache / epgCache；
 * v4（EXT-06）：epgSources / channelPrefs / reminders + epgCache 键空间改版（`epgv2:`）；
 * v5：history.by-media 索引（自愈按 mediaId 查历史，此前只能全表读 500 条含快照的记录）；
 * v6（OPT-10）：danmakuCache / epgCache 各加 by-fetched 索引（缓存 LRU 淘汰与过期清扫按时间扫，
 *    此前只能 getAll 全表读进内存再排序——单条弹幕缓存可达数 MB）
 * v7（P1-2）：subscriptions store（订阅实体）；
 * v8（B-06 改版）：skipMarks store——片头/片尾标记从「按 mediaId 存 kv 的绝对秒」改成
 *    「按作品身份 + 季集号存记录，并带采集时的时长做投影分母」；
 * v9（IM-01）：localRoots store（本地目录根 + 权限状态）；
 * v10（IM-02）：scanRuns / localFiles 两张 store（扫描任务台账 + 本地文件索引）；
 * v11（HM-02B）：localWorks store（本地作品投影，可整根重建的派生数据，不进备份）；
 * v12（MD-01）：localParseOverrides store（用户对单文件识别结果的确认，按 fileId 存，不进备份）；
 * v13（MD-03）：localPosterOverrides store（用户为某部作品指定的封面图，按 fileId 存，不进备份）；
 * v14（MD-02）：workMetadata store（目录级 NFO 采出来的作品元数据 + 字段级来源，不进备份）；
 * v15（PL-02）：playbackProgress store（逐集逐文件版本进度，一行 = 一个版本；备份只收在线域，
 *    见下面 BACKUP_SCHEMA_VERSION 的 v6 那条）；
 * v16（HI-01）：workHistory store（作品级观看记录投影，一行 = 一部作品的一张卡；
 *    整表可由 `history` + `playbackProgress` 重算，不进备份）；
 * v17（BK-02）：relinkItems store（备份恢复出来的本地域**暂存行**，一行 = 一个待重关联的对象；
 *    本机没有对应文件时它不该污染 `localFiles` / `playbackProgress`，所以另立一张表暂存）；
 * v18（IM-04 批次 B）：localScanIssues store（扫描逐条证据：扩展名跳过的文件、读失败的目录；
 *    整表可由重扫重建，不进备份，条数受 `LOCAL_SCAN_ISSUE_CAP` 约束）；
 * v19（HI-02）：collections / collectionItems 两张 store（片单本体 + 片单条目）。
 *    条目绑的是「作品身份引用」而不是 `localWorks.workId`——后者是派生投影键，
 *    换语义即凭空丢数据；两张都是用户手工数据，随备份 v8 进出。
 * v20（E6/C3）：posterCache store（网络封面的字节缓存，一行 = 一张图，主键是归一化 URL）。
 *    整表可重建的可再生缓存，和 v16/v17/v18 同一立场**不进备份**：换设备重下一遍图即可，
 *    把几百张位图塞进备份包只会让导出变慢。回滚方式：`git revert` 后旧客户端忽略多出的 store。
 * v21（F04）：offlinePlans store（智能离线片单台账，一行 = 一张「出发前排好的下载计划」）。
 *    纯新增 store，迁移内不回填：片单只能由用户点「生成片单」建出来，老库里没有等着被转正的东西。
 *    只建 `by-created`（台账页唯一的批量读法是「最近生成的排前面」），不给 mediaId / workKey 建索引
 *    ——反查一张只有几十字节的表，全表扫比多一个删不掉的索引便宜（升级规则 1）。
 *    **不进备份**：行里全是本机 id（mediaId / episodeIds / batchIds），换机搬过去会指向别的东西，
 *    重新生成一遍比搬台账更正确。回滚方式：`git revert` 后旧客户端忽略多出的 store，片单入口整块消失；
 *    装过 v21 的设备装回 v20 包走 E_VERSION_UNSUPPORTED（db/index.ts 刻意不删库），需清应用数据才能降级。
 * v22（F01）：updateRadar store（更新雷达台账，一行 = 一部在追的剧，主键就是作品键）。
 *    纯新增 store，迁移内不回填：追更只能由用户点「追这部剧」建出来，收藏与历史都不算追更。
 *    只建 `by-next-check`（检查轮次唯一的批量读法是「到点的先查」），不给 title / mediaId 建索引
 *    ——整表 ≤RADAR_MAX_WORKS 行，反查现扫比多一个删不掉的索引便宜（升级规则 1）。
 *    **不进备份**：行里是 mediaId / sourceIds / 事件上的 batchId 这些本机 id，换机搬过去会指向
 *    别的东西；「追这部剧」靠片名 + 年份在另一台机器上点一次就重建了。回滚方式：`git revert` 后
 *    旧客户端忽略多出的 store，雷达页与追更入口整块消失，已入队的自动下载不动；装过 v22 的设备
 *    装回 v21 包走 E_VERSION_UNSUPPORTED（db/index.ts 刻意不删库），需清应用数据才能降级。
 */
export const DB_VERSION = 22;

/** kv 表中存放应用设置的 key */
export const KV_KEY_SETTINGS = 'app-settings';
/** kv 表中存放演示种子完成标记的 key */
export const KV_KEY_DEMO_SEEDED = 'demo-seeded';
/** kv 表中存放订阅导入记录的 key */
export const KV_KEY_IMPORT_RECORDS = 'import-records';
/** kv 表中 v7 及以前存放片头/片尾标记的键前缀（`skipmark:<mediaId>`，v8 起由 skipMarks store 接管） */
export const KV_KEY_SKIPMARK_PREFIX = 'skipmark:';
/**
 * kv 表中「线路系统性偏置」的键前缀（P2）：`skipbias:<作品键>|<线路键>`。
 * 存的是用户反复在同一批线路上手动修正的样本，中位数才会被用起来。
 */
export const KV_KEY_SKIPBIAS_PREFIX = 'skipbias:';
/**
 * kv 表中「按产物指纹校准出的边界」的键前缀（P2）：`skipcal:<digest>`。
 *
 * 为什么单独一行而不写进 `skipMarks` 表：那张表一条记录 = 一个季集（跨版本共享的人工事实），
 * 而校准量是"这一份素材上边界在第几秒"，天生按版本走。放进 kv 既不动 v8 的主键不变量，
 * 也让机器算出来的东西随时可删可重算。
 */
export const KV_KEY_SKIPCAL_PREFIX = 'skipcal:';
/** kv 表中存放「上次所在页面」会话快照的 key（G3 冷启动恢复，短 TTL、一次性消费） */
export const KV_KEY_LAST_SESSION = 'last-session';
/** kv 表中存放播放黑匣子快照的 key（BB-01：线路/集号/进度/倍速，退出播放页即清） */
export const KV_KEY_PLAYBACK_BLACKBOX = 'playback-blackbox';
/** kv 表中存放本地学习出的片名别名表（SO-ALIAS：搜索词 → 点击片名 的形态映射） */
export const KV_KEY_SEARCH_ALIASES = 'search-aliases';

/* ---------- 合规 ---------- */
/** 合规声明文本版本；文本变更时 +1，触发已同意用户重新确认（AC-101） */
export const COMPLIANCE_VERSION = 1;

/* ---------- 分页与列表 ---------- */
/** 媒体库每页条数（AC-25） */
export const PAGE_SIZE = 30;
/** 剧集列表超过该数量时启用虚拟滚动/分页（AC-32） */
export const EPISODE_PAGE_SIZE = 50;
/** 历史记录条数上限，超出按 updatedAt 淘汰（AC-62） */
export const HISTORY_MAX = 500;
/** 继续观看最多展示条数（AC-63） */
export const CONTINUE_WATCHING_LIMIT = 10;
/** 搜索结果条数上限 */
export const SEARCH_LOCAL_LIMIT = 50;
/**
 * 单源元数据缓存条数上限（B2② / O3）。
 * 定 2000 与 `libraryService.listAreas`「读 2000 行推地区」的口径对齐：再低会让筛选面板
 * 少一批地区选项，再高等于没有上限（每页浏览和每次搜索都 upsert，行数只增不减）。
 */
export const METADATA_CACHE_MAX_PER_SOURCE = 2000;
/** 越过上限后一次回落到的水位：留出余量，不必每条写入都开一轮删除事务 */
export const METADATA_CACHE_TRIM_TO = 1800;
/** 单次淘汰最多删除的媒体条数，控制单个事务时长（级联的 lines/episodes 不计入） */
export const METADATA_CACHE_TRIM_BATCH = 500;
/**
 * 聚合分组重算的合并窗口（P1-5）：渐进回调每到一个源就追加一次结果，
 * 旧口径下每一次追加都重跑「去重 + 分组 + 三级排序」，96 源扇出时是主线程长任务的集中来源。
 * 追加只按本窗口合并（窗口内后续追加并入同一次重算，不会因源源不断而饿死）。
 */
export const SEARCH_AGGREGATE_MERGE_MS = 100;
/** 搜索历史保留条数 */
export const SEARCH_HISTORY_MAX = 10;
/** 滚动距底部多少 px 触发加载下一页（FR-11） */
export const INFINITE_SCROLL_THRESHOLD_PX = 300;

/* ---------- 超时（毫秒） ---------- */
/** 源连通性探测（AC-15/AC-16） */
export const TIMEOUT_TEST_CONNECTION_MS = 3000;
/**
 * 爬虫源探活窗口（P0-3）：jar 冷启动要走「下载 1MB+ → dex 加载 → 防护初始化 → homeContent」，
 * 原生侧连接超时 20s、读取超时 30s，3s 必然误判。
 * 命中缓存（热句柄）后只走一次 homeContent + 一次列表，按热窗口收紧，
 * 避免每次体检都等满冷窗口。
 */
export const TIMEOUT_PROBE_SPIDER_MS = 35000;
export const TIMEOUT_PROBE_SPIDER_WARM_MS = 15000;
/**
 * 自建媒体服务探活窗口（P1-7）：alist / webdav / jellyfin 的探活要「认证 + 列首层目录」，
 * 内网磁盘慢、首目录条目多、NAS 休眠唤醒时 3s 必然判 timeout，再叠加连续 3 次坏即自动禁用，
 * 结果是「最慢但最稳」的那一类被静默禁掉。放宽到 8s（远小于爬虫冷窗口，体检总耗时仍可控）。
 * `site` / `douban` 一次 HTTP 即业务，保持 AC-15 的 3s 口径不变。
 */
export const TIMEOUT_PROBE_NETSTORE_MS = 8000;
/**
 * 健康检查并发上限（AC-16；CHG-05 由 3 提升为 6）
 *
 * OPT-03 耗时口径：最坏耗时 ≈ 启用源数 × 单源探测超时 ÷ 本并发数
 * （183 个冷启 spider ≈ 183 × 35s ÷ 6 ≈ 17.8 分钟），不存在“全量 2 分钟”的保证；
 * 因此 UI 必须展示 `检测中 n/total`、支持取消与“仅检测失败源”，不得给出固定时长承诺。
 */
export const HEALTH_CHECK_CONCURRENCY = 6;
/** 订阅拉取 */
export const TIMEOUT_SUBSCRIPTION_FETCH_MS = 10000;
/** 远程搜索单源超时（AC-24）；CHG-15 起按源类型区分，此为缺省值 */
export const TIMEOUT_SEARCH_MS = 5000;
/** 站点源（CMS JSON）搜索超时（CHG-15）：模板请求较轻，略放宽 */
export const TIMEOUT_SEARCH_SITE_MS = 8000;
/** 爬虫源搜索超时（CHG-15）：冷启动需 jar 下载+dex+init，5s 必超时；
 * 预热（warmup）命中热句柄后多数 <1s 返回，20s 只兜冷路径 */
export const TIMEOUT_SEARCH_SPIDER_MS = 20000;
/**
 * F10：冷爬虫源的加载余量。
 *
 * jar 下载 → dex → 防护初始化在适配器内部与搜索请求串在同一条 await 链上，
 * 真机实测「启动后 30 秒即搜」有 12 个源被记成「搜索超时（20 秒）」，实际全部卡在加载阶段。
 * 冷源据此把预算拆成「加载 + 搜索」两段；命中热句柄时不追加，与既有行为完全一致。
 */
export const TIMEOUT_SEARCH_LOAD_ALLOWANCE_MS = 45000;
/**
 * 一轮聚合搜索的全局截止（毫秒，P0-4）：到期只是不再启动新源，在途源继续按各自的
 * 「单源预算 + 冷源加载余量」跑完——真机实测慢源的结果多半落在 30~50s，中途掐掉
 * 等于把召回换成空列表。OPT-03 起随搜索预算档位缩放，此前写死在 libraryService 里。
 */
export const SEARCH_GLOBAL_DEADLINE_MS = 28000;
/**
 * 空结果查询扩展的单次扇出上限（SO-ALIAS）。
 *
 * 扩展搜索只在原词 0 结果时触发，属于"救回来是赚、救不回也不该把用户锁在转圈里"的
 * 补偿路径，因此比常规 28s 截止更紧；真机实测预热后的扩展扇出多在个位数秒返回。
 */
export const SEARCH_EXPANSION_DEADLINE_MS = 15000;
/**
 * OPT-21：本地子串兜底这一趟的时间预算（毫秒）。
 *
 * 真机标定（华为 DCO-AL00 / Android 12 / WebView Chrome 132；独立临时库灌入与真实记录同形的
 * 每行约 530 字节语料，测完即删）：子串扫描 60~64 µs/行，拟合 `ms ≈ 12.9 + 0.0573 × 行数`，
 * 整表扫 2 千行 127 ms / 1 万行 622 ms / 2 万行 1.19 s，10 万行外推约 5.9 s——而这一趟串在
 * 远程扇出之前，大库用户每次搜索都要先付它。
 * 250 ms 在这台真机上约等于扫到 4 千行：2 千行的库完全不触发截断，2 万行从 1.19 s 收到 250 ms。
 * 口径用时间而不是行数：慢设备自动少扫、快设备扫满，同一次搜索的等待上限不随设备漂移。
 */
export const SEARCH_SUBSTRING_BUDGET_MS = 250;
/**
 * OPT-21：子串扫描每多少行看一次单调钟。
 *
 * 256 行在真机约 15 ms，它就是预算到点后的超调上限；实测「每 256 行取钟」与「完全不取钟」的
 * 整表耗时差在 ±5% 噪声内（2 千行 +4.1%、2 万行 −1.7%），64 行粒度同样看不出差别，故与标定同口径。
 */
export const SEARCH_SUBSTRING_CHECK_ROWS = 256;
/** 播放器 loadedmetadata 等待（9.7） */
export const TIMEOUT_LOAD_METADATA_MS = 15000;
/** 播放网络错误自动重试间隔（FR-25） */
export const PLAYER_RETRY_DELAY_MS = 1000;

/* ---------- GitHub raw 镜像（CHG-11） ---------- */
/** 直连 raw.githubusercontent.com 在部分网络不可达，按序尝试的镜像前缀（清单实测在用） */
export const GITHUB_MIRROR_HOSTS = ['gh-proxy.org', 'ghfast.top', 'gh-proxy.com'] as const;
/** 批量订阅评测：并发与单订阅预算 */
export const SUBSCRIPTION_EVAL_CONCURRENCY = 4;
export const TIMEOUT_SUBSCRIPTION_EVAL_MS = 15000;

/* ---------- 播放 ---------- */
export const PLAYBACK_RATES: readonly PlaybackRate[] = [0.5, 0.75, 1, 1.25, 1.5, 2];
export const DEFAULT_PLAYBACK_RATE: PlaybackRate = 1;
/** 进度写回间隔（FR-21） */
export const PROGRESS_WRITE_INTERVAL_MS = 5000;
/** ProgressReporter 最小写库间隔（9.4） */
export const PROGRESS_MIN_WRITE_GAP_MS = 4000;
/** 视为"从头播放"的进度下限 */
export const PROGRESS_START_THRESHOLD = 0.05;
/** 视为"已看完"的进度上限 */
export const PROGRESS_FINISHED_THRESHOLD = 0.95;
/**
 * 版本级进度（PL-02）的条数上限，超出按 `updatedAt` 淘汰最久没看的。
 *
 * 比 `HISTORY_MAX` 宽一个数量级是有意的：这里一行是「一个集 × 一个版本」，一部多季剧
 * 光自己就能占几十上百行，套 500 的闸门会把用户真实看过的位置清掉——那是丢进度不是清缓存。
 */
export const PLAYBACK_PROGRESS_MAX = 5000;
/** 同集版本候选一次取回的上限（同集版本数是个位数，取到这么多说明键算错了，宁少不多） */
export const PROGRESS_SIBLING_LIMIT = 50;
/**
 * 作品级观看记录投影（HI-01）的卡片数上限，超出按 `updatedAt` 淘汰最久没看的。
 *
 * 取 `HISTORY_MAX` 的两倍：一行投影至少要有一条事实行，但事实行比 history 更宽
 * （`playbackProgress` 可到 `PLAYBACK_PROGRESS_MAX`），一部剧每集每版本一行却只出一张卡。
 * 裁掉一张卡不丢进度——两张事实表都还在，下一次重建会长回来，所以这里的闸门只需要
 * 「不太频繁地裁掉用户还在看的作品」，不需要精确等于作品数上界。
 */
export const WORK_HISTORY_MAX = 1_000;
/** 播放器控制条自动隐藏延时（FR-18） */
export const CONTROLS_AUTO_HIDE_MS = 3000;

/* ---------- 手势（9.3） ---------- */
export const GESTURE_TAP_MAX_MOVE_PX = 8;
export const GESTURE_TAP_MAX_DURATION_MS = 300;
export const GESTURE_DOUBLE_TAP_INTERVAL_MS = 250;
export const GESTURE_LONG_PRESS_MS = 500;
/** 呼出手势帮助的按住时长：必须明显长于倍速长按，两者才不互相抢手势 */
export const GESTURE_HELP_LONG_PRESS_MS = 3000;
export const GESTURE_DIRECTION_RATIO = 1.5;
export const GESTURE_SEEK_MAX_SEC = 90;
/**
 * 手势设置的缺省档（P-H）：设置页缺省表、播放页与设置页的兜底表共用这一份。
 *
 * 此前同一个「满屏拖动映射 90 秒」在四个文件里各写一遍字面量，改一处就漏三处；
 * 消费方拿到的是这份表，取值仍各自浅拷贝，别把共享对象交出去让人改。
 */
export const DEFAULT_GESTURE_SETTINGS: GestureSettings = {
  sensitivity: 'medium',
  seekMaxSec: GESTURE_SEEK_MAX_SEC,
};
export const GESTURE_SENSITIVITY_FACTOR = {
  low: 0.6,
  medium: 1.0,
  high: 1.5,
} as const;
/** 亮度手势映射：遮罩最多 80%，底层保留 20%（AC-48 / API-12） */
export const DIM_MAX_PERCENT = 80;

/* ---------- 下载（Q-03） ---------- */
export const DOWNLOAD_DEFAULT_CONCURRENCY = 2;
export const DOWNLOAD_MAX_RETRIES = 2;
export const DOWNLOAD_RETRY_BACKOFF_MS = [1000, 3000] as const;
/** Web 端单文件超过该体积时前置提示改用 App（AC-76） */
export const DOWNLOAD_WEB_SIZE_WARN_BYTES = 1024 * 1024 * 1024;
/** 移动网络下下载超过该体积前提示（Q-03） */
export const DOWNLOAD_CELLULAR_WARN_BYTES = 500 * 1024 * 1024;
/**
 * 入队前必须保留的可用空间（B2③ / O3）。
 * 预检链的「估算 ×1.1」是相对判定，且详情页/播放页的「下载全部」根本不走预检；
 * 这条是绝对水位，低于它直接拒入队，避免把设备写到 0 之后连系统都卡死。
 */
export const DOWNLOAD_MIN_FREE_BYTES = 500 * 1024 * 1024;
/** 可用空间探测复用窗口：批量入队 50 集只查一次原生磁盘 */
export const STORAGE_HEADROOM_PROBE_TTL_MS = 5000;
/** 下载进度落库间隔 */
export const DOWNLOAD_PROGRESS_PERSIST_MS = 2000;
/** 下载限速档位对应的字节/秒 */
export const DOWNLOAD_SPEED_LIMITS = {
  low: 512 * 1024,      // 512 KB/s
  medium: 2 * 1024 * 1024,  // 2 MB/s
  high: 5 * 1024 * 1024,    // 5 MB/s
  unlimited: Infinity,
} as const;

/* ---------- 功能扩展-4：下载增强（EXT-04） ---------- */
/** 单次批量上限（FR-61 / AC-144） */
export const DOWNLOAD_BATCH_MAX = 50;
/** 队列非终态任务默认上限（FR-61）；实际值取 `settings.download.maxQueueTasks` */
export const DOWNLOAD_QUEUE_MAX = 200;
/** 队列上限可选档位（Q-12 A：可配置） */
export const DOWNLOAD_QUEUE_MAX_OPTIONS = [50, 100, 200, 500] as const;
/** 单任务预检超时（FR-65） */
export const DOWNLOAD_PREFLIGHT_TIMEOUT_MS = 4000;
/** 预检并发上限（FR-65；硬上限 4） */
export const DOWNLOAD_PREFLIGHT_MAX_PARALLEL = 4;
/** 清单预检缓存 TTL（FR-65：同 master 60s 复用，减少请求） */
export const DOWNLOAD_PREFLIGHT_CACHE_TTL_MS = 60_000;
/** 预检单分片探测读取字节数（`Range: bytes=0-65535`） */
export const DOWNLOAD_PREFLIGHT_PROBE_BYTES = 64 * 1024;
/** 清单预检缓存条目上限（与 LocalProxy MAX_TARGETS=100 兼容） */
export const DOWNLOAD_PREFLIGHT_CACHE_MAX = 50;
/** 转封装超时（FR-60；由后端原生侧执行，前端只做状态展示预留） */
export const DOWNLOAD_REMUX_TIMEOUT_MS = 120_000;
/** 速率统计滑窗（FR-63 / AC-148） */
export const DOWNLOAD_RATE_WINDOW_MS = 3000;
/** 令牌桶补充节拍（FR-63） */
export const DOWNLOAD_RATE_TICK_MS = 50;

/* ---------- 导入 / 备份 ---------- */
/** 订阅文件与响应体大小上限 2MB（FR-05 / API-05） */
export const MAX_SUBSCRIPTION_BYTES = 2 * 1024 * 1024;
/** 单份订阅最多源数量（7.7） */
export const MAX_SUBSCRIPTION_SOURCES = 500;
/**
 * 备份文件 schemaVersion（v2 起纳入直播源/EPG 源/频道偏好/节目提醒；v3 起纳入散装用户数据 kv；
 * v4 起纳入片头片尾标记；v5 起纳入订阅实体并自带内容摘要；
 * v6 起纳入逐版本播放进度 `playbackProgress`，且只带 `origin === 'web'` 那些行——决策 V4：
 * 本地/下载的版本键是本机随机 id，搬到另一台设备指不到任何东西，带过去只会互相冒充）；
 * v7 起纳入本地片库的可移植快照 `localLibrary`（BK-02 决策 U2/U3）：只带根清单、便携文件键
 * 与被用户数据引用的文件，恢复后先进 `relinkItems` 暂存表，匹配上本机文件才落成正式行；
 * v8 起纳入片单 `collections`（HI-02）：条目里的本地作品引用是本机派生 id，同样走暂存重关联，
 * 匹配不上的条目保留但标「未关联」，不当丢弃；
 * v9 起 `localLibrary` 多带一格 `excludedRoots`（BK-03 批次 B，决策 D5）——「这个目录是我自己
 * 排掉的」必须和「导出漏了」在文件里就能分开念。旧版本读不了 v9 是预期行为（`E_VERSION_UNSUPPORTED`），
 * 而不是把留痕当成没数据
 */
export const BACKUP_SCHEMA_VERSION = 9;
/**
 * 全量本地索引导出时的条目上限（BK-02 决策 U2 的闸门）。
 *
 * `localFiles` 可达 `LOCAL_SCAN_MAX_ENTRIES`（20 万条），而备份是 `JSON.stringify` 一次性
 * 成串、导入侧 `JSON.parse` 一次性展开——没有上限就等于让用户把一次内存事故导出成文件。
 * 超限截断并如实记 `truncated=true`，恢复端据此把「没导全」与「文件都丢了」分开念。
 */
export const BACKUP_LOCAL_INDEX_MAX_FILES = 20_000;
/**
 * 单次导入写进暂存表的重关联行上限（BK-02）。
 *
 * 报告页与匹配都要把一个会话的行握在内存里，无界会把「恢复一份备份」变成一次卡顿现场。
 * 超上限只多带前若干条并在报告里念「另有 N 条未带入」，不静默丢弃。
 */
export const RELINK_MAX_ITEMS = 30_000;

/* ---------- 本地目录根（IM-01） ---------- */
/**
 * 可添加的本地目录根上限（决策 U6）。
 *
 * 自用场景 10 个足够，同时给住冷启动：`refreshAll()` 是逐个根向系统核实，
 * 根数不设限就等于让用户自己把启动耗时线性拉长。
 */
export const LOCAL_ROOT_MAX_COUNT = 10;
/**
 * 权限探针最多列举多少个条目（IM-01）。
 *
 * 探针的语义是「这次授权真的能用吗」，不是扫描：列举到上限即停手并回条数。
 * 不设闸门的话，一次「回到前台」就能把十万文件的目录树走一遍——那是 IM-02 的活，
 * 而且它必须带游标和可取消才敢做大目录。
 */
export const LOCAL_ROOT_PROBE_LIMIT = 200;
/** 「上次核验」超过多少毫秒后界面标注为「核验信息可能过期」（仅影响文案，不影响放行判定） */
export const LOCAL_ROOT_STALE_CHECK_MS = 24 * 60 * 60 * 1000;

/* ---------- 本地扫描（IM-02） ---------- */
/**
 * 一批落库多少个条目（决策 V1 配套的批大小）。
 *
 * 与 `mediaRepo` 的 200 条/事务对齐：再大让单次事务变长（期间 UI 的其它读写要排队），
 * 再小则桥调用与事务开销占比升高。取消/暂停只在批边界生效，所以这个值也等于
 * 「用户最多还要等多久才停下来」。
 */
export const LOCAL_SCAN_BATCH_SIZE = 200;
/**
 * 单次向系统要多少个目录条目（决策 V1：游标取目录粒度）。
 *
 * 一个目录内一次取完就不依赖 provider 的排序稳定性（SAF 的 `sortOrder` 不保证被遵守，
 * 按 offset 分页遇到顺序不稳会漏扫或重扫）；超过这个上限的极端目录才退回 offset 续取。
 */
export const LOCAL_SCAN_CHILD_LIMIT = 2000;
/** 单次扫描最多入库多少个条目（决策 V6）：超限落 `failed` 并给出可读原因，不无界跑下去 */
export const LOCAL_SCAN_MAX_ENTRIES = 200_000;
/** 目录递归深度上限（决策 V6）：挡住异常目录结构，同时避免路径拼接把内存吃光 */
export const LOCAL_SCAN_MAX_DEPTH = 32;
/** 每个根保留最近多少条扫描记录，更旧的连带其 `localFiles` 归属信息一并裁掉 */
export const LOCAL_SCAN_KEEP_RUNS = 20;
/**
 * 采样指纹的头/尾字节数（IM-03 / 决策 W2）：头 256KB + 尾 256KB + size。
 *
 * 头尾都取是因为本地片库最常见的两种「换内容」分别落在这两端——容器头（moov/EBML）
 * 承载编码与时长，追加式损坏与尾字幕改动落在尾部；中间几百 MB 的媒体数据换掉
 * 而头尾与 size 全同的情况，已经不是"索引要负责区分"的尺度。
 */
export const LOCAL_SCAN_SAMPLE_HEAD_BYTES = 256 * 1024;
export const LOCAL_SCAN_SAMPLE_TAIL_BYTES = 256 * 1024;
/**
 * 单轮最多算多少次采样哈希（决策 W2 的硬闸门）。
 *
 * SAF 逐文件 `openInputStream` 在部分 ROM 上是几十毫秒级，5 万条根全量哈希会把扫描
 * 从分钟级拖成小时级；超出预算就退化为只按 `size + mtimeMs` 判定，并计 `stats.hashSkipped`。
 */
export const LOCAL_SCAN_HASH_BUDGET_PER_RUN = 200;
/** 改名/移动配对每轮最多处理多少对（决策 W6）：超出只记未配对，不让一次收尾吃掉无界时间 */
export const LOCAL_SCAN_REMATCH_LIMIT = 500;
/**
 * 收尾对账时同时握在内存里的候选条目上限。整根可达 `LOCAL_SCAN_MAX_ENTRIES`，
 * 全读进内存不值当；超过这个数就停止配对（宁可不配，也不能把一次扫描变成一次内存事故）。
 */
export const LOCAL_SCAN_RECONCILE_PENDING_CAP = 5000;
/** 收尾对账每批写库多少条（决策 W3）：只标可用性，不动内容字段 */
export const LOCAL_SCAN_RECONCILE_BATCH = 500;
/**
 * 一轮收尾最多归并多少组同路径重复行（BUG-03 批次 B）。
 *
 * 归并要在一个事务里逐组点查进度与两张覆盖表，无界的一轮（MX-02 之前 `trim()` 攒下的批量重复
 * 可能上千组）会把一个事务撑成分钟级；触顶后剩下的留给下一轮，台账只记「本轮真归并了几组」，
 * 报告因此不会念出一个没发生的数。口径同 `LOCAL_SCAN_ISSUE_CAP`：上限只管工作量，不管真相。
 */
export const LOCAL_SCAN_MERGE_CAP = 2000;
export const LOCAL_SCAN_VIDEO_EXTENSIONS: readonly string[] = [
  'mp4', 'm4v', 'mkv', 'webm', 'ts', 'm2ts', 'mov', 'avi', 'flv', 'wmv', 'rmvb', 'mpg', 'mpeg', 'iso',
];
/** 字幕：IM-02 只负责认出来并落索引，挂载与解析归播放侧 */
export const LOCAL_SCAN_SUBTITLE_EXTENSIONS: readonly string[] = ['srt', 'ass', 'ssa', 'vtt', 'sub'];
/**
 * 侧车字幕一次读入的字节上限（MD-04 批次 B，原生 `LocalRootsPlugin.readBytes` 同值）。
 *
 * 为什么必须有这个闸门：SAF 的字节只能走 JSON 桥的 base64，一次调用的峰值内存约是文件大小的
 * 4 倍（原始字节 + base64 串 + 解码缓冲）。一集重度.typeset 的 ASS 能到 1–3MB，而 `.sub`
 * （VobSub 位图）动辄几十 MB——没有上限就等于「挂个字幕」把 WebView 顶到 OOM。
 * 超限**拒绝挂载**并说明原因，绝不截断：截断会把最后几条字幕变成半截 cue，比不挂更误导。
 */
export const LOCAL_SUBTITLE_MAX_BYTES = 4 * 1024 * 1024;
/**
 * 报告页单次「校验字幕编码」最多读多少条（IM-04 批次 E）。
 *
 * 校验是手动动作（批次 B 决策：扫描期不读字幕字节），但一次点下去读几千条 SAF 文件
 * 会把按钮变成十几分钟的假死。所以按批推进：单次上限，没读完的报「还有 N 条没校验」，
 * 再点一次接着读——已判过的走会话缓存不重复读，总量靠多次点击收敛，单次等待有界。
 */
export const LOCAL_SUBTITLE_PROBE_LIMIT = 200;
/**
 * F03：一次 AI 翻译取多少条 cue 进一个请求块（方案定的 40–80 档，取中位）。
 *
 * 太小会让一集字幕打成上百次请求（限流按次计），太大会让模型整块漏译且难以定位是哪块坏了。
 * 60 条 ≈ 一屏半对白，是"单块失败只重跑这一块"能成立的粒度。
 */
export const SUBTITLE_AI_CHUNK_CUES = 60;
/**
 * F03：翻译并发上限。
 *
 * 与 F02 助手的"一次一问"同源约束：OpenAI 兼容端点的免费档普遍按并发/每分钟双限，
 * 并发 3 以上在真机上会以 429 连成一片，反而更慢。要快让用户去提高块大小，别加并发。
 */
export const SUBTITLE_AI_MAX_CONCURRENCY = 2;
/**
 * F03：一份字幕最多送多少条去翻译。
 *
 * 电影约 1500–2500 条，动画能到 4000+；不设闸门时"翻译一集"会变成几十分钟的黑盒等待。
 * 超限**拒绝并说明**，让用户先按当前进度导出已译部分（口径同"不静默截断"）。
 */
export const SUBTITLE_AI_MAX_CUES = 4000;
/** F03：工作台台账的保留条数（单键存整表，无界台账会让首屏读取随使用时长线性变慢） */
export const SUBTITLE_WORKBENCH_LEDGER_LIMIT = 100;
/** F03：在线 provider 一次最多回多少条命中（超出只报"还有 N 条没列出"，不谎报总数封顶） */
export const SUBTITLE_PROVIDER_MAX_HITS = 40;
/** F03：拉取 provider 字幕文件的字节上限（沿用侧车读入门闸的峰值内存理由） */
export const SUBTITLE_PROVIDER_MAX_BYTES = 2 * 1024 * 1024;
/** F03：工作台产物在应用私有目录下的子目录名（与 `downloads/`、`postcards/` 平级） */
export const SUBTITLE_WORKBENCH_DIR = 'subtitle-workbench';

/* ---------- 创新功能 F09：媒体库自动刮削 ---------- */
/**
 * TMDB 接口基址。写死而不是做成设置项：它是公开 API 端点，不是凭据，做成可填的
 * 地址只会多一条"填错了报什么错"的路径。自建镜像需求出现时再说。
 */
export const TMDB_API_BASE = 'https://api.themoviedb.org/3';
/**
 * F09：一轮批量刮削最多处理多少部。
 *
 * 库可能有几千部，一次全刮 = 几千个外部请求 + 十几分钟黑盒；界面上按"这一轮 N 部"
 * 分批推进，触顶就明说还剩多少（口径同 F05 体检的入口批处理上限）。
 */
export const SCRAPE_MAX_TARGETS_PER_RUN = 120;
/** F09：对 TMDB 的并发上限。TMDB 公开限流约 50 次/秒，这里取远小于它的值 */
export const SCRAPE_MAX_CONCURRENCY = 3;
/** F09：单次 TMDB 请求超时（超时算"这部没刮成"，不算失败账里的硬错误） */
export const SCRAPE_TIMEOUT_MS = 8000;
/** F09：一次搜索最多保留几个候选给用户挑 */
export const SCRAPE_MAX_CANDIDATES = 8;
/** F09：一部作品最多写进 NFO 的演员数（Kodi 侧全量渲染会很慢，且本仓库 `LocalShowMeta` 也是限幅的） */
export const SCRAPE_MAX_ACTORS = 20;
/** F09：导演条数上限（剧集常有多位，取前 5 位足够） */
export const SCRAPE_MAX_DIRECTORS = 5;
/** F09：简介写进 NFO 的字数上限 */
export const SCRAPE_OVERVIEW_MAX = 1000;
/** F09：已入账的匹配行保留上限（超出按 `scrapedAt` 淘汰最旧；单行一键，靠 scanPrefix 回收） */
export const SCRAPE_LEDGER_KEEP = 5000;
/** F09：读已有 nfo 做差异预览时的字节上限（沿用 MD-02 `MAX_NFO_BYTES` 的量级，避免整份大文件进内存） */
export const SCRAPE_NFO_READ_MAX_BYTES = 256 * 1024;
/** F09：NFO 草稿在应用私有目录下的子目录名（与 `subtitle-workbench/`、`relay/` 平级） */
export const METADATA_NFO_DIR = 'metadata-nfo';

/* ---------- 创新功能 F10：版本侦探 ---------- */
/**
 * F10：比较结论的缓存有效期（24 小时）。
 *
 * 判据戳（文件 revision / 源健康读数 / 用户设置）变了会提前失效，TTL 只是兜底上限——
 * 一个从没播过的版本没必要天天重算，但刚换过的线路绝不能拿着昨天的结论继续推荐。
 */
export const DETECTIVE_TTL_MS = 24 * 60 * 60 * 1000;
/** F10：缓存条目上限（按 `probedAt` 淘汰最旧）。单键存整表，无上限等于让 kv 随集数无界增长 */
export const DETECTIVE_MAX_ENTRIES = 40;
/** F10：一轮比较最多列几个版本。再多界面读不动，也越过了「给用户挑」变成「给用户堆」的量级 */
export const DETECTIVE_MAX_VERSIONS = 12;
/**
 * F10：等抽帧结论的上限。
 *
 * 抽帧走原生解码串行闸门，与选集胶片墙共用同一条队列（低端机自动减半档），所以这里只是
 * 「顺便等一下」：到点没回来就按「还没抽出来」呈现，不让整页干等一个后台画质预览。
 */
export const DETECTIVE_FILM_WAIT_MS = 2500;
/** F10：等抽帧的轮询次数上限。注入式时钟在单测里不会自己走，靠这一层保证一定出得来 */
export const DETECTIVE_FILM_MAX_TICKS = 15;
/** F10：跨源展开时并入几个源的候选（与 F05 入口批处理上限同档，不做全源扇出） */
export const DETECTIVE_MAX_SOURCES = 6;
/**
 * F10：五个维度的满分权重，合计 100。
 *
 * 常量放这里而不是写进组件：界面上的分项进度条、卡片副标题、单测断言必须引用同一份数字，
 * 否则「分数透明」会变成「界面自己解释了一套算法」。
 */
export const DETECTIVE_SCORE_WEIGHTS = {
  playability: 40,
  quality: 25,
  integrity: 15,
  subtitle: 10,
  source_health: 10,
} as const;
/** 侧车元数据与海报（MD-01/02/03 消费），本批只负责认出来 */
export const LOCAL_SCAN_NFO_EXTENSIONS: readonly string[] = ['nfo'];
export const LOCAL_SCAN_IMAGE_EXTENSIONS: readonly string[] = ['jpg', 'jpeg', 'png', 'webp'];
/**
 * 允许进索引的条目扩展名（决策 V3）。
 *
 * 十万个 `.txt` 落库只会拖慢后续查询，所以白名单外的条目连条目数上限都不占——
 * 它们只进 `stats.skippedByExt`，界面用这个数告诉用户"没漏扫，是不收"。
 */
export const LOCAL_SCAN_INDEXED_EXTENSIONS: readonly string[] = [
  ...LOCAL_SCAN_VIDEO_EXTENSIONS,
  ...LOCAL_SCAN_SUBTITLE_EXTENSIONS,
  ...LOCAL_SCAN_NFO_EXTENSIONS,
  ...LOCAL_SCAN_IMAGE_EXTENSIONS,
];

/**
 * 一个目录结算时最多留几张候选图（MD-03 批次 A）。
 *
 * 选图口径要复用远端目录那一份 `pickPosterEntry`，它需要把候选一次给全；但片库目录里
 * 混进一个相册（几千张）并不罕见，全留着就让「一张封面」吃掉了整目录名字的内存预算
 * （同 `localIdentityService` 不存文件名的理由）。扫描按 `[rootId, relativePath]` 字典序
 * 产出，所以留下的是字典序最小的那几张——同一目录两次重建必然选到同一张，不会漂。
 */
export const LOCAL_POSTER_MAX_CANDIDATES = 64;

/**
 * 本地封面读图的长边上限（MD-03 批次 B）。
 *
 * 列表位只有 72 CSS px，海报墙按 3 列算也就 300 出头；取 512 是给 2× / 3× 屏和将来
 * 详情页留余量，不是给「原图」。原生侧靠 `BitmapFactory.Options.inSampleSize` 在**解码时**
 * 就降采样（2/4/8 倍），所以一张 4000×6000 的手机相册图不会先按 96MB 铺进内存再缩小；
 * Web 侧用 `createImageBitmap` + 等比缩放，两端规则一致（长边封顶、绝不放大）。
 */
export const LOCAL_POSTER_MAX_EDGE = 512;

/**
 * 允许尝试解码的原图体积上限（MD-03 批次 B）。
 *
 * 与上一格是两道不同的闸：`maxEdge` 管解出来多大，这一格管**要不要开始解**。片库里混进
 * 一张几十 MB 的 TIFF / 带巨量元数据的 PNG 时，即便降采样也得先把流读完才知尺寸，
 * 那笔代价不该由「列表里一个小方块」来付。超限直接不读，界面退占位图。
 */
export const LOCAL_POSTER_MAX_SOURCE_BYTES = 8 * 1024 * 1024;

/**
 * 内存里同时保留多少个本地封面的 `blob:` 地址（MD-03 批次 B）。
 *
 * 一页最多 100 条，但一屏只看得到十几条；降到 80 是为了让「翻过的那屏」先出去——
 * 淘汰即 `revokeObjectURL`，留着就是整屏位图挂在内存里（同 `authedPosterService` 的口径）。
 * 跨会话不复用是批次 D 的磁盘缓存要解决的事。
 */
export const LOCAL_POSTER_BLOB_MAX_ENTRIES = 80;

/**
 * 本地封面在内存里的字节上限（MD-03 批次 B，与条数上限取先到者）。
 *
 * 条数封顶挡不住「一张 512×512 但不肯被压小的图」：80 张 × 数百 KB 就是几十 MB，而这份
 * 内存 Android 上是从播放器的解码预算里扣的。两条一起才算得住。
 */
export const LOCAL_POSTER_BLOB_MAX_BYTES = 12 * 1024 * 1024;

/**
 * 同时最多读几张本地封面（MD-03 批次 B）。
 *
 * 一页 100 行会一次派 100 个读图请求，而每一次都是一趟「跨进程开流 + 解码 + base64 过桥」。
 * 本地磁盘上几十毫秒无所谓，但 SAF 背后可能是 MTP 或挂载的网盘——那时候 100 并发不是快，
 * 是把整机的 IO 队列占满，代价最后落在正在播放的视频上。取 4：一屏看得见十几张，够快。
 */
export const LOCAL_POSTER_MAX_CONCURRENCY = 4;

/**
 * 本地封面重编码成 JPEG 时的质量（MD-03 批次 B，两端同值）。
 *
 * 0.82 是「列表小方块看不出压缩痕迹」与「一张图的字节数」之间的折中：低于 0.7 在深色海报上
 * 会出现明显的块状，高于 0.9 字节直接翻倍而屏幕尺寸下没有可见收益。原生侧
 * `Bitmap.compress(JPEG, 82)` 用同一个数，改这里要一起改，否则两端同一张图给出两种画质。
 */
export const LOCAL_POSTER_JPEG_QUALITY = 0.82;

/**
 * 一次封面读取的兜底超时（MD-03 批次 B）。
 *
 * 本地 IO 没有 HTTP 那种现成的超时：SAF 背后是 MTP 或挂载网盘时，`openInputStream` 可以
 * 一直挂着不返回也不报错。并发闸门只有 4 个位子，一个永不归还的挂读会把整页封面锁死，
 * 所以这里必须有一道死线——超时按「这一张读不到」处理，界面退占位，位子还回队列。
 */
export const LOCAL_POSTER_READ_TIMEOUT_MS = 15_000;

/**
 * 落盘封面缓存的目录名（相对应用私有目录 `Directory.Data`，MD-03 批次 D）。
 *
 * 与 `downloads/` 分开放：下载产物是**用户资产**（删了就没了），这一格是可再生的缓存
 * （删了下次重读一遍 SAF）。混在一个目录里，「清理缓存」就没法只动后者。
 */
export const LOCAL_POSTER_DISK_DIR = 'posters';

/**
 * 落盘最多留几张封面（MD-03 批次 D，决策 U4）。
 *
 * 一屏十几张、一页 100 张；300 张够装下「最近翻过的那几页」再多几屏，而 512 长边的 JPEG
 * 单张百 KB 级，300 张也就几十 MB（字节上限见下）。
 */
export const LOCAL_POSTER_DISK_MAX_ENTRIES = 300;

/**
 * 落盘最多占多少字节（MD-03 批次 D，决策 U4，与条数上限取先到者）。
 *
 * 条数挡不住「一张就是 400KB 的暗色大海报」：64MB 是这台设备上本地片库能占的视觉层预算，
 * 再高就要从下载与弹幕缓存那边抢地方了。
 */
export const LOCAL_POSTER_DISK_MAX_BYTES = 64 * 1024 * 1024;

/* ---------- 网络封面离线缓存（E6/C3，DB v20） ---------- */
/**
 * 封面字节缓存最多占多少字节（与条数上限取先到者）。
 *
 * 48MB 而不是本地封面那格 64MB：这一格存的是**站点原尺寸海报**（常见 400×600 到 800×1200 的
 * JPG，单张 60~250KB），一张比本地降采样后的 512 长边封面大好几倍；而它随时能重下，
 * 代价只是飞行模式下看不到图。和 O3 的立场一致——可再生数据不该把下载挤出去。
 */
export const POSTER_CACHE_MAX_BYTES = 48 * 1024 * 1024;
/** 触顶后淘汰到多少字节（留余量，避免「每写一张都扫一遍」的抖动，同 `METADATA_CACHE_TRIM_TO`） */
export const POSTER_CACHE_TRIM_TO_BYTES = 40 * 1024 * 1024;
/** 一次最多淘汰多少行（单事务别拉太长，同 `METADATA_CACHE_TRIM_BATCH`） */
export const POSTER_CACHE_TRIM_BATCH = 200;
/** 最多留多少张（条数上限：几百张墙图 + 最近看过的详情，够几屏用） */
export const POSTER_CACHE_MAX_ENTRIES = 600;
/** 触顶后淘汰到多少张 */
export const POSTER_CACHE_TRIM_TO_ENTRIES = 500;
/**
 * 一次最多预热几张（E6/C3）。
 *
 * 命中失败才回补缓存，一屏可能同时判出十几张。`<img>` 自己已经在请求了，回补是第二次取字节，
 * 并发放开会把这些后台请求排到播放/取线路前面——闸门取 3，比本地封面的 4 再低一档
 * （那一级读的是本机磁盘，这一级走的是网络）。
 */
export const POSTER_CACHE_MAX_CONCURRENCY = 3;
/** 一张封面回补的超时：装饰级资源，拿不到就退占位（同 `POSTER_TIMEOUT_MS` 的立场） */
export const POSTER_CACHE_FETCH_TIMEOUT_MS = 6_000;
/**
 * 内存里同时保留多少个已流转出的 `blob:` 地址（淘汰即 `revokeObjectURL`，同
 * `LOCAL_POSTER_BLOB_MAX_ENTRIES` 的口径：留着就是整屏位图挂在进程里）。
 */
export const POSTER_CACHE_MEM_MAX_ENTRIES = 120;

/* ---------- 本地片库概览（HM-01 批次 B） ---------- */
/**
 * 一次整根核对保留多少条「最近入库」。
 *
 * 这是**读模型**的上限，不是首页显示条数（首页只列前几条）：同一份投影将来给
 * HM-02B 的片库列表页复用，不必为多看几条再把整根游标跑第二遍。
 */
export const LOCAL_OVERVIEW_RECENT_LIMIT = 20;
/**
 * 同一次游标里顺手建的「字幕侧车索引」最多记多少条字幕（HM-01 批次 C 的「含字幕」小标）。
 *
 * 触顶后整批都不给标记（`hasSubtitle = null`），而不是拿一份截了顶的索引去判
 * 「这个文件没有字幕」——把不知道说成知道，是这条线一直在防的口径。
 */
export const LOCAL_OVERVIEW_SUBTITLE_CAP = 4000;

/* ---------- 本地作品投影（HM-02B） ---------- */
/**
 * 一次作品查询最多走过多少行投影（`localWorks`）。
 *
 * 作品是目录粒度，量级远小于文件，但它仍然随目录结构无界增长（相册式深树、临时目录、
 * `.git` 之类都会造行）。触顶时把 `scanTruncated` 置真让界面写「结果可能不完整」，
 * 而不是安静地少给——口径同 `LOCAL_OVERVIEW_SUBTITLE_CAP`：宁可说不知道，不能说没有。
 */
export const LOCAL_WORKS_QUERY_SCAN_CAP = 20_000;
/** 重建投影时每批写库多少行（与 `LOCAL_SCAN_BATCH_SIZE` 同量级，让单事务不至于太长） */
export const LOCAL_WORKS_REBUILD_BATCH = 200;
/**
 * 待确认面板一次最多列多少个文件（MD-01 批次 C）。
 *
 * 面板是按需重算的（解析结果不落库，决策 X3），所以这里必须设上限而不是无界读：
 * 一个平铺几千个文件的目录会把整目录读进内存并逐条解析。触顶时界面写「可能还有未列出的文件」，
 * 口径同 `LOCAL_WORKS_QUERY_SCAN_CAP`——宁可说没列全，不能说没有。
 */
export const LOCAL_PARSE_REVIEW_MAX_FILES = 300;

/* ---------- 本地片库「最近观看」排序（SE-02 批次 C） ---------- */
/**
 * 一次查询最多走过多少条本地续播键（`kv` 里的 `local-progress:*`）。
 *
 * 与 `LOCAL_METADATA_SCAN_CAP` 同量级、同立场：触顶就**本轮不参与排序**并回报 `watchPartial`，
 * 而不是拿半截观看时间排出一个看起来全局可信的「最近看过」。量级依据是「看过的集数」，
 * 一个重度用户几百到几千，两万留出一个数量级的余量。
 */
export const LOCAL_LAST_WATCHED_SCAN_CAP = 20_000;

/* ---------- 本地 NFO 元数据（MD-02） ---------- */
/**
 * 一轮最多读多少份目录级 NFO（MD-02 / 决策 V2）。
 *
 * **刻意不与 `LOCAL_SCAN_HASH_BUDGET_PER_RUN` 共用**：两者都走 `readSample`，合用一份预算
 * 会让读 NFO 挤掉内容指纹，表现为 MD-02 上线后 `stats.hashSkipped` 上升、IM-03 的
 * 「touch 还是真换内容」判定退化——那是比「年代没填上」严重得多的倒退。
 * NFO 虽然是小文件，但仍是逐文件一次 `openInputStream` + 一次 base64 过桥，成本量级与
 * 指纹采样同级，所以闸门也必须同规格存在。触顶即本轮不读，下轮补（宁缺勿假）。
 */
export const LOCAL_NFO_BUDGET_PER_RUN = 200;
/**
 * `parseLocalNfo` 的输出口径代次（SE-02 批次 G）：解析层每加/改一维读法就 +1。
 *
 * 存在的原因是幂等快路只认「文件没变」：`nfoFileId + nfoRevision` 相同就整行照抄，
 * 于是解析层学到的新维度对存量库永远补不上。把它写进行里当第三个判据，代价是升级后
 * 头一轮全量重采（每根 ≤ `LOCAL_NFO_BUDGET_PER_RUN` 次桥读，下轮继续），换来的是
 * 「手里这批行确实出自当前解析口径」这句话可以说出口。
 */
export const LOCAL_NFO_PARSE_VER = 1;
/** 一次读回多少行 NFO 元数据用于 join（行 = 一个有可用 NFO 的目录，量级小于 `localWorks`） */
export const LOCAL_METADATA_SCAN_CAP = 20_000;
/**
 * B4｜`workMetadataRepo.loadMap()` 整表游标结果的内存备忘存活时长（毫秒）。
 *
 * 取 15 秒的理由：这一份游标只在「年代排序 / 四维筛选 / 筛选项清单」时被要，一次开屏往往连着
 * 要好几遍（敲一个字查一遍），而 `workMetadata` 只在扫完一轮 nfo 之后才变。命中的同时还会用
 * `count()` 复核一次行数，所以绕过仓储的整表写（备份恢复、根清账）不必等满 TTL 就能失效；
 * TTL 只兜「行数不变的原地改写」这一种，把它压到用户感知不到的一次交互之内。
 */
export const LOCAL_METADATA_MAP_CACHE_TTL_MS = 15_000;

/* ---------- 本地搜索索引（SE-01） ---------- */
/**
 * 分词口径版本。改了分词规则就 +1，旧索引整库重建，不做迁移。
 *
 * 2（X10）：中文片名多落一条**拼音首字母** token（`士兵突击` → `sbtj`）。这格必须升而不是
 * 兼容读：倒排行是写进去的产物，存量库里没有这批行，光改查询侧等于让老用户搜首字母恒空，
 * 而「查不到」在界面上与「片库里没有」长得一模一样。重建走 `localSearchIndexService` 已有的
 * 版本闸门（戳不匹配即整库重建），代价是升级后头一轮重新分词，不占 DB 版位。
 */
export const LOCAL_SEARCH_INDEX_VER = 2;
/** 一部作品最多留下多少 token（按权重降序取），防止长目录名把索引撑爆 */
export const LOCAL_SEARCH_TOKENS_PER_WORK = 64;
/** 建索引时每个作品最多看几个文件名（文件名是低权字段，多了只会稀释片名） */
export const LOCAL_SEARCH_FILE_NAMES_PER_WORK = 16;
/** 整库倒排行的硬上限；触顶的那一轮保留旧索引，只回报 partial */
export const LOCAL_SEARCH_INDEX_MAX_ROWS = 400_000;
/** 一次查询最多返回多少个候选作品 */
export const LOCAL_SEARCH_QUERY_TOP_K = 200;
/** 单次索引查询预算；触顶回 partial，不静默截断。刻意不与在线搜索预算共用 */
export const LOCAL_SEARCH_QUERY_BUDGET_MS = 250;
/** 查询词最多展开多少个 token */
export const LOCAL_SEARCH_QUERY_MAX_TOKENS = 32;
/** 库页关键词长度上限（外部输入，超长直接拒绝而不是拿去跑索引） */
export const LOCAL_SEARCH_KEYWORD_MAX_LEN = 64;
/**
 * 四维筛选值（类型 / 地区 / 演员 / 导演）的允许长度上限（SE-02 批次 G）。
 *
 * 与关键词同一立场：超长串不可能是 nfo 里那一项，截断或放宽都会让「筛不到」被读成
 * 「片库里没有」。归一化时直接判 `null`（这一维不设限），界面念「地址里那一项太长，本轮没按它筛」。
 */
export const LOCAL_FACET_VALUE_MAX_LEN = 40;
/**
 * 每维最多列几个候选值给筛选弹层（SE-02 批次 G）。
 *
 * 取 80 是界面上的可用性问题，不是数据问题：一部大库的演员表能上千，全铺进 chip 会把「类型」
 * 那一屏挤没。触到上限时结果带 `listTruncated`，界面念「只列了最常见的 80 项，可直接输入」——
 * 输入框那条路永远通着，所以这不是把冷门演员关在筛选之外。
 */
export const LOCAL_FACET_OPTIONS_MAX = 80;

/* ---------- 本地搜索性能预算与降级（SE-03） ---------- */
/**
 * 降级阶梯。**第 0 档就是 SE-01 的现有口径**（同一批常量），阶梯只在上一档触顶时才降档重跑，
 * 所以「不卡」这条路径与改动前逐字节一致，付代价的只有真触顶的那几次。
 *
 * 三档对应方案第 3 条：限制候选 + 丢弃低权命中（L1，`topK` 收到 80）→ 仅标题前缀
 * （L2，只查整串 token，等价「按片名前缀找」）→ 三档全触顶则置 `tooMany`，界面明说
 * 「结果过多，请补充条件」。
 *
 * 方案原文把「减少字段」单列为第一档，实测后**已删**（2026-12-10）：19k 档 8 个基准词的探针显示
 * 字段白名单既不省扫行也不减候选（2000/2000、200/200 逐项相同），只把最高分从 15 压到 12——
 * 按构造就应如此，`fields` 是游标把整行读出来之后才过滤的。单列一档等于把上一档那条 2000 行
 * 的慢查询原样重跑一遍，正是本批要修的形状（见下）。删档后同档实测：一轮触顶查询 `visited`
 * 5100 → 3100、中位 229.7 → 144.6ms。字段白名单本身留着，合并进真正收窄工作量的两档，
 * 它在这些档上仍然有排序价值（文件名撞出来的低权命中不该灌满 30 个候选）。
 *
 * L1 / L2 的 `topK` 同时收窄单 token 的扫行上限（`queryTokens` 里按 `topK × 10` 封顶）：
 * 19k 档实测按固定上限跑时各档都扫满 2000 行才各自收手，候选缩了扫行量没缩，等于把同一条
 * 慢查询重跑四遍。第 0 档的 `topK` 就是 `LOCAL_SEARCH_QUERY_TOP_K`，上限仍是 2000 行，口径不变。
 */
export const LOCAL_SEARCH_DEGRADE_LADDER = [
  { level: 0, maxTokens: LOCAL_SEARCH_QUERY_MAX_TOKENS, topK: LOCAL_SEARCH_QUERY_TOP_K, budgetMs: LOCAL_SEARCH_QUERY_BUDGET_MS, fields: null },
  { level: 1, maxTokens: 12, topK: 80, budgetMs: 120, fields: ['title', 'parsedTitle'] },
  { level: 2, maxTokens: 1, topK: 30, budgetMs: 60, fields: ['title', 'parsedTitle'] },
] as const;
/**
 * 一轮关键词查询（含降档重跑）的硬截止。
 *
 * 单档预算管不住的是「各档跑满再叠加」这种形状：250+120+60 已经 430ms，
 * 加上全表侧的扫描就会滑进用户能感知的卡顿区。到点不再降档，直接用已拿到的候选并如实播报。
 */
export const LOCAL_SEARCH_QUERY_HARD_DEADLINE_MS = 800;
/**
 * 索引不可用时（没建 / 没读完 / 派生库被回收），全表兜底扫多少行投影。
 *
 * 它比 `LOCAL_WORKS_QUERY_SCAN_CAP` 小一个量级，因为这条路径**没有阶梯**：倒排不给候选，
 * 每一行都要现场算相关度，20000 行实测 771–964ms（50k 档 p95 964.4ms），正贴在 800ms 硬截止上——
 * 用户每敲一个字都要付满额。收到 6000 行后同档实测 **380.2 / 463.4ms（点查开/关臂）**、
 * p95 521.3 / 544.2ms，落回截止以内且不再贴闸。注意每行代价不线性：两万行折算 ≈38µs/行，
 * 六千行实测 ≈63µs/行（固定开销占比抬起来了），所以这条上限只能按实测取，不能按单价乘出来。
 *
 * 代价要说清：大库的兜底结果从此只看片库的前 6000 部（游标顺序，不是「最相关的前 6000 部」），
 * 所以 `scanTruncated` 必须一路带到界面，文案不许再讲「结果仍是整个片库」。
 * 索引能用时这条上限用不上（候选点查只读 ≤200 行）。
 */
export const LOCAL_SEARCH_FALLBACK_SCAN_CAP = 6_000;
/** 搜索诊断的内存环形缓冲样本数（决策 D3：只留内存 + 日志，不进 kv、不进备份、不占 DB 版位） */
export const LOCAL_SEARCH_DIAG_RING_SIZE = 200;
/**
 * 候选点查一次最多取多少投影行（批次 C）。
 *
 * 上限取 `LOCAL_SEARCH_QUERY_TOP_K`：倒排每档给出的候选本来就不会超过它，超过就说明这批 id
 * 不是索引给的，调用方应退回游标而不是把点查当成半张表用。
 */
export const LOCAL_WORKS_PICK_MAX = LOCAL_SEARCH_QUERY_TOP_K;

/* ---------- 扫描报告与修复队列（IM-04 批次 A） ---------- */
/**
 * 一类问题在报告里最多留几条明细。
 *
 * 首页那张卡只显示两三行、报告页一页也看不到几十条，但整根的「不可用」目录可达数千：
 * 明细无界留着就等于把游标读过的东西全压在内存里给界面。所以这里是有界 TopK，
 * 触顶时 `truncated` 为真，界面必须写「可能还有未列出的」（口径同 `LOCAL_OVERVIEW_SUBTITLE_CAP`）。
 * 总数不受这个上限影响——它来自整根核对与台账，是「有多少」，不是「列出多少」。
 */
export const LOCAL_REPORT_ITEM_LIMIT = 20;

/**
 * 一个根一轮最多留多少条逐条证据（`localScanIssues`，IM-04 批次 B）。
 *
 * 与 `LOCAL_REPORT_ITEM_LIMIT` 是两件事：后者是「界面上列几条」，这里是「库里存几条」。
 * 上限存在的理由是十万个 `.txt` 的目录——`skippedByExt` 那种计数本来就是无界的，
 * 逐条落库必须有个界，否则一次扫描能把整根的文件名抄进 IndexedDB。
 * 触顶后只停写入，不改计数：报告里的「N 条」仍取台账的 `skippedByExt` / `failedDirs`，
 * 明细少列的那部分由 `truncated` 说清（宁可说「没列全」，也不把真实量级改小）。
 */
export const LOCAL_SCAN_ISSUE_CAP = 2000;

/* ---------- 本地片库命名视图（SE-02 批次 E） ---------- */
/**
 * 最多保存几个视图（决策 U4②）。
 *
 * 取 20 而不是更多：这一份是单键存整个数组（见 `KV_KEY_LOCAL_SAVED_VIEWS`），每次增删改都要
 * 整表重写；更要紧的是工具栏那一行要能一眼看完——视图是「常用条件的快捷入口」，
 * 多到要滚动挑选时它已经变成另一个需要管理的对象了。触顶时界面明说「已达上限，先删一个」，
 * 不静默丢弃也不自动淘汰最早的（用户存视图是有意留的，替用户删等于丢他的东西）。
 */
export const LOCAL_SAVED_VIEWS_MAX = 20;
/**
 * 视图名长度上限。中文两三个字就够用（「在看」「4K 剧集」），24 已留出余量；
 * 上限存在的理由是让工具栏那一行不必为超长名字做省略——超长的直接截断而不是拒绝保存。
 */
export const LOCAL_SAVED_VIEW_NAME_MAX_LEN = 24;

/* ---------- 片单（HI-02） ---------- */
/**
 * 片单数量上限（决策 D1）。
 *
 * 片单是「一个想法一张清单」，百来张已经是重度整理型用户的量级；再往上界面也排不下。
 * 设界的直接理由是冷启动：`collectionStore` 开机要整表读一遍做计数与角标，
 * 无界等于让用户自己把启动耗时线性拉长（口径同 `LOCAL_ROOT_MAX_COUNT`）。
 */
export const COLLECTIONS_MAX = 100;
/**
 * 单个片单的条目上限（决策 D1）。
 *
 * 条目顺序是密集整数（见 `collectionService` 的重排口径），一次移动最多重写本单全部行——
 * 这个上限就是那次重写的事务规模上限，500 行在 IndexedDB 里是一个可控的批量 put。
 */
export const COLLECTION_ITEMS_PER_COLLECTION_MAX = 500;
/**
 * 全部片单合计条目上限（决策 D1）。
 *
 * 与上一个上限各自成立：单张 500 条但建 20 张就绕过它了，而备份是把条目整节
 * `JSON.stringify` 成串的，合计量必须有界（口径同 `BACKUP_LOCAL_INDEX_MAX_FILES`）。
 * 触顶时写入明确拒绝并说明是哪个上限，不静默丢弃。
 */
export const COLLECTION_ITEMS_MAX = 2_000;
/** 片单名长度上限（比源名宽一档：片单名是一句话，不是标签） */
export const COLLECTION_NAME_MAX_LENGTH = 40;
/** 片单备注长度上限 */
export const COLLECTION_NOTE_MAX_LENGTH = 200;
/** 片单条目备注长度上限（决策 D2：备注是给用户自己看的短评，不需要长文） */
export const COLLECTION_ITEM_NOTE_MAX_LENGTH = 200;

/* ---------- 稍后再看（X3） ---------- */
/**
 * 内置「稍后再看」片单的固定 id（X3）。
 *
 * 用固定 id 而不是「建一张普通单让用户自己找」：条目主键是 `stableId('colitem', collectionId, 作品键)`，
 * collectionId 一固定，「同一作品在稍后再看里只有一行」就是主键级的事实，不必在界面或读取侧再凑巧去重。
 * 形状沿用普通片单主键的可读前缀（`stableId('col', …)` 出来的也是 `col:…~hash`），但不走 `stableId`
 * 派生——派生要把 `createdAt` 一起喂进去，而内置单的第一次建档时刻是「用户第一次点加入」，不是常量。
 */
export const WATCH_LATER_COLLECTION_ID = 'col:watch-later';
/** 内置片单名：落库那一行与界面文案同源，改这里是改产品口径而不是改样式 */
export const WATCH_LATER_COLLECTION_NAME = '稍后再看';

/* ---------- 观影片段接力包（F06） ---------- */
/**
 * 接力包的作品条目上限。
 *
 * 接力包是发给朋友的，不是备份：几十部的量级才像一份片单，上千条既没人会在手机上
 * 逐条确认匹配，也会把粘贴板的文本形态撑到不可用。触顶时导出明确拒绝并说明是这一格。
 */
export const RELAY_ITEMS_MAX = 200;
/** 接力包里的片单张数上限（同 `COLLECTIONS_MAX` 的量级理由，但接力包是外发文档，收得更紧） */
export const RELAY_COLLECTIONS_MAX = 20;
/** 单张接力片单的条目上限：与 `COLLECTION_ITEMS_PER_COLLECTION_MAX` 同阶，取外发侧的紧值 */
export const RELAY_COLLECTION_ITEMS_MAX = 200;
/** 接力包片源说明条数上限 */
export const RELAY_SOURCE_HINTS_MAX = 10;
/** 接力包里的片名长度上限（与 `COLLECTION_NAME_MAX_LENGTH * 2` 的条目片名口径一致） */
export const RELAY_TITLE_MAX_LENGTH = 80;
/** 接力包里的备注/说明长度上限（决策同 `COLLECTION_ITEM_NOTE_MAX_LENGTH`：一句话短评，不是长文） */
export const RELAY_NOTE_MAX_LENGTH = 200;

/* ---------- 智能离线片单（F04） ---------- */
/**
 * 「准备 N 小时」的默认档。
 *
 * 取 4 小时的理由是机型而不是口味：中端机 128GB 里能安全让给离线内容的量约 2 部 4K 或
 * 6~8 部 1080p，4 小时 ≈ 2 集 4K，首次生成既不会把空间吃满，也不会短到「一集就收口」看不出效果。
 */
export const OFFLINE_PLAN_DEFAULT_HOURS = 4;
/** 默认集数档（与小时档并列存在：切到集数模式时才读它） */
export const OFFLINE_PLAN_DEFAULT_COUNT = 6;
/**
 * 时长预算上限。
 *
 * 上限不是给界面用的而是给取址用的：一集要付一次 `toDownloadInputs`，24 小时 ≈ 24 集，
 * 已经接近 `DOWNLOAD_BATCH_MAX`，再往上一次生成的墙钟时间会顶到用户耐心（同 SO-03 的收口立场）。
 */
export const OFFLINE_PLAN_MAX_HOURS = 24;
/**
 * 台账保留张数上限。
 *
 * 片单是「出发前用一次」的东西，攒着没有第二读者；而每次 `listPlans()` 都要按 `batchIds`
 * 现查 `downloads` 推导状态，无界台账等于让下载页首屏的推导量随使用时长线性增长。
 * 超限从最旧的开始删（只删台账行，已建任务不动）。
 */
export const OFFLINE_PLAN_MAX_PLANS = 20;
/** 源没给分集时长时，一集按 45 分钟计（国产剧普遍 40~45 分钟，取偏保守的一侧） */
export const OFFLINE_PLAN_UNKNOWN_EPISODE_SEC = 2_700;
/** 电影类条目缺时长时按 90 分钟计（够装下绝大多数正片，且不会虚高到把预算一口气吃光） */
export const OFFLINE_PLAN_MOVIE_FALLBACK_SEC = 5_400;

/* ---------- 更新雷达（F01） ---------- */
/**
 * 两次自动检查的最小间隔。
 *
 * 12 小时是「一天最多打两轮」而不是「随时新鲜」：追更的新集普遍按日更/周更出现， TTL 再短
 * 只是把同一批源多打几遍；而进本页与点「立即检查」都能强制一轮，用户要更新鲜度时有入口。
 */
export const RADAR_CHECK_TTL_MS = 12 * 3600_000;
/**
 * 一轮检查里同时比对的作品数。
 *
 * 取 2 的理由在前台：每部剧都要付一次跨源聚合（最多 `RADAR_MAX_SOURCES` 个源的详情），
 * 与点播共用同一个爬虫池——并发再高就会把前台搜索的源线程吃光（原生池的后台档位只有 8）。
 */
export const RADAR_CONCURRENCY = 2;
/** 每部作品保留的检查事件条数：只留最近这些，全量历史没有读者却会让单行随使用时长线性变大 */
export const RADAR_MAX_EVENTS = 20;
/**
 * 追更部数上限。
 *
 * 上限是给检查轮次用的而不是给用户收着用：一轮最多 `RADAR_CONCURRENCY` 并发 × 每部一次聚合，
 * 无界台账会让「回前台补一轮」变成分钟级的请求墙。超限时报错而不是静默淘汰最旧的——
 * 被淘汰那部剧的用户并不会知道。
 */
export const RADAR_MAX_WORKS = 50;
/**
 * 检查失败后的重试间隔（比 TTL 短）。
 *
 * 6 小时≈「当天晚些时候再试一次」：源抖动多半几小时后自愈，等满 12 小时会让用户以为雷达坏了；
 * 但也不许短到分钟级——失败计数在源健康里已经会加重过滤，雷达不该再叠一层重试风暴。
 */
export const RADAR_ERROR_RETRY_MS = 6 * 3600_000;
/** 被前台让路后的重试间隔：让路不是失败，只需在下一段空闲里补上 */
export const RADAR_BUSY_RETRY_MS = 10 * 60_000;
/**
 * 单部作品一轮检查的墙钟上限。
 *
 * 45 秒比搜索超时（单源 8~30 秒）宽、比整轮耐心紧：后台侧路没有人在等，但一个卡死的源
 * 会把 `RADAR_CONCURRENCY` 两个坑位一起占住，让整轮停在第一部上。
 */
export const RADAR_WORK_TIMEOUT_MS = 45_000;
/**
 * 雷达聚合最多参与几个源（默认档是 6）。
 *
 * 只读「最大集号」这件事不需要覆盖面，2~3 个源足够判断有没有新集；少一个源就少一份
 * 对前台的挤占——这也是本功能不与搜索/下载抢资源的兑现处。
 */
export const RADAR_MAX_SOURCES = 3;
/** 每个源最多比对几条搜索结果（默认 2）：集号单调判定只要头几条命中即可，不必翻完整季 */
export const RADAR_DETAIL_LIMIT = 1;
/**
 * 下载队列达到这个条数就判定「下载在高峰」，雷达整轮让路。
 *
 * 取 4 是因为自动下载新集要往同一个队列里塞任务：队列本来就在排队时再叠一批，
 * 用户看到的是「我什么都没点，下载却排到明天」，且高峰期的取址也会拖慢雷达自己。
 */
export const RADAR_DOWNLOAD_BUSY_AT = 4;
/** 一次更新最多自动排进几集（长篇一次性放二十集会灌满队列，挤掉用户自己排的任务） */
export const RADAR_AUTO_DOWNLOAD_MAX = 4;

/* ---------- AI 观影助手（F02） ---------- */
/**
 * 单次上行超时。比默认 10s 宽：聊天补全的排队与生成本来就慢；比搜索的 28s 全局截止严，
 * 因为它卡在用户正盯着的那条输入框上，等满半分钟不如早点回退到规则搜索。
 */
export const AI_REQUEST_TIMEOUT_MS = 20_000;
/** 随请求上行的本机候选条数上限（只含片名/年份/类型，条数直接决定 prompt 体积） */
export const AI_MAX_CANDIDATES = 20;
/** prompt 字符预算：超了就砍候选，而不是砍指令——指令被截断会让模型吐回自然语言散文 */
export const AI_MAX_PROMPT_CHARS = 4_000;
/** 会话历史保留轮数（KV 单键内嵌数组，与雷达事件流同一套封顶口径） */
export const AI_MAX_TURNS = 20;
/** 一次推荐最多列几部 */
export const AI_RECOMMEND_LIMIT = 5;
/**
 * 推荐里最多验几部「本机片库里有没有」。
 *
 * 每条验证是一次本地片库查询（走 SE-01 的索引，不打网络），但串行做 5 条仍会让「看一眼推荐」
 * 变成等一下；3 条够覆盖一屏，剩下的标「没查」而不是默认能用。
 */
export const AI_VERIFY_TITLES = 3;
/** AI 给的关键词长度上限：超长的「查询」多半是它开始讲道理而不是给检索词 */
export const AI_QUERY_MAX_CHARS = 40;
/** 单条候选片名进 prompt 前的截断长度（源侧脏标题能长到几百字） */
export const AI_TITLE_MAX_CHARS = 60;
/** 助手页一次列多少条：比搜索页少（页面还要放问答与推荐区），也比一屏多（要能往下滚） */
export const AI_ASSISTANT_PAGE_SIZE = 24;

/* ---------- 校验 ---------- */
export const SOURCE_NAME_MAX_LENGTH = 30;
export const SOURCE_NAME_MIN_LENGTH = 1;

/* ---------- 布局（与 tokens.css 对齐的 JS 侧数值） ---------- */
export const TAB_BAR_HEIGHT_PX = 56;
export const HEADER_HEIGHT_PX = 52;
export const MIN_TOUCH_TARGET_PX = 44;

/* ---------- v1.7：订阅导入归一化（CHG-18） ---------- */
/** 会被代理前缀包装的 GitHub raw 域名（gh-proxy/ghfast 等前缀在失效时剥离直连） */
export const URL_PROXY_HOSTS = ['gh-proxy.org', 'ghfast.top', 'gh-proxy.com', 'ghproxy.net', 'mirror.ghproxy.com'] as const;
/** CDN 变体对：网络失败时 jsdelivr ↔ raw.githubusercontent 互换重试 */
export const CDN_VARIANT_MAP: Readonly<Record<string, string>> = {
  'cdn.jsdelivr.net': 'raw.githubusercontent.com',
  'fastly.jsdelivr.net': 'raw.githubusercontent.com',
  'testingcf.jsdelivr.net': 'raw.githubusercontent.com',
};
/** HTML 落地页嗅探：同域候选配置链接上限 */
export const HTML_SNIFF_MAX_CANDIDATES = 3;

/* ---------- v1.7：订阅生命周期（CHG-19） ---------- */
/** 自动刷新 TTL：距上次成功刷新超过该值才在启动/前台时刷新 */
export const SUBSCRIPTION_REFRESH_TTL_MS = 24 * 60 * 60 * 1000;
/** 自动刷新并发上限 */
export const SUBSCRIPTION_REFRESH_CONCURRENCY = 2;
/** 连续体检 bad 达到该次数自动禁用（FR-51） */
export const SUBSCRIPTION_AUTO_DISABLE_STREAK = 3;

/* ---------- v1.7：播放（CHG-21） ---------- */
/** 起播失败自动兜底窗口：窗口内失败自动换线→换源 */
// P1-1：从 10s 扩到 35s——爬虫源冷启动超时 30s，旧 10s 窗口在慢源下形同虚设
export const PLAYER_FAILOVER_WINDOW_MS = 35000;
/** P0-2：一轮换线会话（跨路由重建存活）最多再试的其它线路数 */
export const PLAYER_FAILOVER_MAX_LINES = 3;
/** P0-2：一轮换线会话最多自动换源次数 */
export const PLAYER_FAILOVER_MAX_SOURCES = 1;
/**
 * P0-1：前端保护态镜像的兜底时长，与原生 CrashResponse.SPIDER_COOLDOWN_MS（30min）
 * 与隔离窗口（7 天）对齐；原生提前放行由下一次成功调用清除。
 */
export const SPIDER_COOLDOWN_MS = 30 * 60_000;
export const SPIDER_QUARANTINE_MS = 7 * 24 * 60 * 60_000;
/**
 * 爬虫源 playerContent 单次超时（P1-6）：
 * jar 已缓存命中（热句柄）时 10s 足够；只有「下载/镜像降级」链路才允许 30s。
 * 否则真机实测出现过 30s 长等待后统一报错，用户以为卡死。
 */
export const TIMEOUT_SPIDER_PLAY_HOT_MS = 10000;
export const TIMEOUT_SPIDER_PLAY_COLD_MS = 30000;
/** 高码率（≥1080p）前向缓冲目标（秒） */
export const HLS_MAX_BUFFER_HIGH_S = 60;
/** 高码率前向缓冲默认值（秒，hls.js 默认 30） */
export const HLS_MAX_BUFFER_DEFAULT_S = 30;
/** 直播低延迟：落后直播点多少个分片内追平 */
export const LIVE_SYNC_COUNT = 3;
/** 直播频道起播超时（超时自动切同组下一路）；IPTV 跨省回源常需 8~10s，8s 会误判死台 */
export const TIMEOUT_LIVE_CHANNEL_MS = 12000;
/** 直播失效判定：同频道连续起播失败次数 */
export const LIVE_DEAD_STREAK = 2;
/** 直播自动切路上限（达到后停止切路，避免死循环） */
export const LIVE_AUTO_SWITCH_MAX = 5;
/**
 * 自动切路预算的「播稳了」判定窗口（毫秒）：出画面后连续播够这么久，本轮失败计数清零。
 * 不在 canplay 当场清零——「出画面→几秒后断流」的坏流会让预算永远用不完，退化成无限切路。
 */
export const LIVE_SWITCH_STABLE_MS = 8000;
/**
 * 直播/回看请求的默认 UA：部分 IPTV 源站按 UA 放行，okhttp 默认 UA 会被拒。
 * 只作用于原生引擎（OkHttp）——WebView 的 XHR 设不了 User-Agent（浏览器禁止头）。
 */
export const IPTV_USER_AGENT =
  'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';

/* ---------- v1.7：弹幕（CHG-22） ---------- */
/** 同屏弹幕密度上限 */
export const DANMAKU_MAX_ONSCREEN = 150;
/**
 * 单集弹幕保存上限（超出按时间均匀抽稀）。
 * 腾讯每 30s 最多下发 600 条，一集可达 5 万+、缓存 3.4MB；渲染层同屏仅几十条，
 * 整季预取累加会到百 MB 级，因此按时间分布抽稀而不是全量保存。
 */
export const DANMAKU_MAX_PER_EPISODE = 10_000;
/**
 * 命中门槛：某个源整集只给出零星几条时不算命中，继续回退下一个源。
 * 正片一集的正常量级是几百到几万条，只有串到花絮/废弃条目上才会出现个位数。
 * （本地 xml 兜底与手动导入不受此限——那是用户自己给的文件。）
 */
export const DANMAKU_MIN_COMMENTS = 20;
/**
 * 弹幕匹配规则版本：写进缓存记录，读到时版本不符即失效。
 * 命中结果被缓存 30 天，选片判据一改就必须让存量污染条目（如按错年串到别的片上的
 * `士兵突击:2013:*`）自动作废，否则修复只对新剧生效。改动选片/校验规则时递增。
 */
export const DANMAKU_MATCH_RULE_VER = 3;
/** 弹幕缓存 TTL（30 天；命中缓存不发网络请求） */
export const DANMAKU_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * OPT-10：弹幕缓存条目上限（LRU 按 `fetchedAt` 淘汰最旧）。
 * 一集抽稀后最多 `DANMAKU_MAX_PER_EPISODE` 条 ≈ 3.4MB，150 条封顶即最坏 ~500MB、
 * 常态几十 MB；此前只有 30 天 TTL，整季预取 + 长期使用的存量没有上界。
 */
export const DANMAKU_CACHE_MAX = 150;
/** dandanplay 匹配接口基址（appId/secret 就绪前不启用该 Provider） */
export const DANMAKU_DANDANPLAY_BASE = 'https://api.dandanplay.net';

/* ---------- v1.7：EPG（CHG-23） ---------- */
/** EPG 缓存 TTL */
export const EPG_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
/**
 * OPT-10：EPG 缓存条目上限（key = 源 × 频道 × 日，直播源动辄数千频道，24h TTL 内也能堆几万条）。
 * 单条只有当日节目单，3000 条量级在几 MB，够覆盖"回看 + 当天全量浏览"的正常使用。
 */
export const EPG_CACHE_MAX = 3000;
/** 默认 EPG 端点（diyp 风格） */
export const EPG_DEFAULT_ENDPOINT = 'https://epg.112114.eu.org';

/* ---------- v1.7：推荐订阅（CHG-24） ---------- */
/** 内置推荐订阅清单版本（清单内容见 src/data/recommended/recommended.json） */
export const RECOMMENDED_SUBSCRIPTIONS_VERSION = 2;

/* ---------- EXT-06（FR-66 ~ FR-71）：IPTV/EPG 增强 ---------- */
/** 内置默认 EPG 源 id（不可删除，端点为既有 EPG_DEFAULT_ENDPOINT） */
export const BUILTIN_EPG_SOURCE_ID = 'epg-builtin';
/** 用户新增 EPG 源数量上限（不含内置源，对齐 FR-66） */
export const EPG_SOURCE_MAX = 10;
/**
 * 同时启用的 EPG 源上限。默认 5 对齐需求 AC-155「第 6 个启用源被拒绝」与方案 §4.4；
 * 任务书 Q-15 记为 3，二者冲突已上报协调者，可在 `AppSettings.epg.maxEnabled` 覆盖。
 */
export const EPG_SOURCE_ENABLED_MAX = 5;
/** 多源合并/预取并发闸门 */
export const EPG_MERGE_CONCURRENCY = 3;
/** 节目单预取频道数上限 */
export const EPG_PREFETCH_MAX = 30;
/** EPG 拉取超时（沿用既有 6s） */
export const EPG_FETCH_TIMEOUT_MS = 6000;
/** EPG 源探测超时 */
export const EPG_PROBE_TIMEOUT_MS = 8000;
/** EPG 缓存键前缀：`epgv2:{sourceId}:{channelKey}:{yyyy-MM-dd}` */
export const EPG_CACHE_KEY_PREFIX = 'epgv2';

/** 回看天数上限（缺省 1 天，见 LiveCatchupSettings.days） */
export const CATCHUP_MAX_DAYS = 7;
/** 回看能力探测结果 TTL（6h） */
export const CATCHUP_PROBE_TTL_MS = 6 * 60 * 60 * 1000;
/** 单次回看探测超时（HEAD → GET Range） */
export const CATCHUP_PROBE_TIMEOUT_MS = 3000;
/** kv 中存放回看探测结果的 key */
export const KV_KEY_CATCHUP_PROBES = 'live-catchup-probes';
/** 回看起播超时（FR-68：与直播同口径，超时给出错误 + 重试/返回节目单） */
export const TIMEOUT_REPLAY_START_MS = 12000;

/** 单直播源自定义分组数上限 */
export const LIVE_GROUP_MAX = 20;
/** 分组名长度上限 */
export const LIVE_GROUP_NAME_MAX = 10;
/** 单 scope 自定义排序项上限（超出禁止拖拽） */
export const CHANNEL_ORDER_MAX = 300;

/** 非终态节目提醒上限 */
export const REMINDER_MAX = 50;
/** 可选的提前量（分钟） */
export const REMINDER_LEAD_OPTIONS = [0, 5, 10, 15, 30] as const;
/** 提醒错过判定宽限：startAt + 10min 仍未触发 → missed */
export const REMINDER_GRACE_MS = 10 * 60 * 1000;

/* ---------- 媒体库会话缓存上限（HM-03B） ---------- */
/**
 * 聚合分页同时保留多少个「源 | 分类 | 筛选」组合（HM-03 第 1 条）。
 *
 * 一屏只用得上当前那一组：组合键随用户点过的筛选排列组合线性增长，而每个键都挂着
 * 「已消费到第几原始页」与一份溢出缓冲。20 组够装「同源的几个分类 + 常用筛选」来回切，
 * 再多的键本来就是翻回去重取一次的代价（游标丢了就从第 1 页重新凑，不会给错数据）。
 */
export const LIBRARY_AGGREGATE_KEYS_MAX = 20;
/**
 * 聚合溢出缓冲的合计字节估值上限（HM-03 第 1 条，与条数上限取先到者）。
 *
 * 条数挡不住「一次凑页攒下几百条 `MediaItem`」：每个字段都是标题/演员/海报地址，
 * 20 组各攒几页就是几十 MB 级。口径同 `LOCAL_POSTER_BLOB_MAX_*`——两条一起才算得住。
 */
export const LIBRARY_AGGREGATE_BUFFER_MAX_BYTES = 8 * 1024 * 1024;
/**
 * 换源候选缓存同时保留多少个「片名 | 年份 | 排除源」组合（HM-03 第 1 条）。
 *
 * TTL 早已是 5 分钟，但过期只在**同键被再次读到**时才生效：连续比几十部片的换源候选，
 * 每一部都留下一整条 `MediaItem[]` 直到下次再点到它。50 组够覆盖「一段连续操作」，
 * 超出去就是用户已经不看的那几部先出去。
 */
export const LIBRARY_CANDIDATE_CACHE_MAX_ENTRIES = 50;
/**
 * 播放地址内存缓存同时保留多少条「媒体 | 线路 | 集」（HM-03 第 1 条）。
 *
 * 一条地址本就带着 TTL 30 分钟、源侧 `expiresAt`、学到的直链寿命三重过期，但同样只在
 * 命中时生效。200 条覆盖得住「连着追一部剧的几十集 + 几轮重播」；被淘汰的代价只是
 * 重新解析一次地址，而不是重新下载，值这个内存。
 */
export const LIBRARY_RESOLVED_PLAY_MAX_ENTRIES = 200;

/* ---------- 会话缓存上限的可调档位（HM-03 修改方案批次 3） ---------- */
/**
 * 设置页只给档位不给自由输入，且**每档都提供「比默认小」的选择**：用户能往小调省内存，
 * 但调不到 0——上限一旦能被关掉，HM-03 第 1 条就白做了（口径同 `LruMap` 的钳制：
 * 允许退化，不允许关掉上限）。默认档一律是上面 Y1 确认过的取值。
 */
export const LIBRARY_AGGREGATE_KEYS_PRESETS = [10, 20, 50] as const;
export const LIBRARY_AGGREGATE_BYTES_PRESETS = [4 * 1024 * 1024, 8 * 1024 * 1024, 16 * 1024 * 1024] as const;
export const LIBRARY_CANDIDATE_ENTRIES_PRESETS = [20, 50, 100] as const;
export const LIBRARY_RESOLVED_PLAY_ENTRIES_PRESETS = [100, 200, 500] as const;
