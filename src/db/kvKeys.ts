/**
 * kv 键登记表（B10① / O7 前半）
 *
 * 为什么要有这一页——三条都是实测出来的存量状态，不是预防性的：
 * - `source-empty-streak` 有两个主人：`libraryService` 声明成局部常量，
 *   `playabilityService:90/96` 直接写裸字面量。同一份「源空结果连击」状态被两处
 *   各自读写，改一侧的键名只会静默分裂成两份；
 * - `live-channel-favorites` 的键声明在 `LiveView.vue:80`，视图直接持有 `kvRepo`
 *   （数据层被表现层穿了一次）；
 * - 备份白名单原先在 `backupService:1026/1031` 各写一份字面量，与新加的用户数据键
 *   彼此不知情：「忘了进白名单 = 换机即丢」和「顺手进白名单 = 把缓存或派生密钥搬进
 *   备份」两个方向都没有拦网。
 *
 * 口径：
 * - **键的字面量只在本页出现一次**。已在 `@/shared/constants`（SCF 冻结层）的 10 个
 *   历史键由本页 re-export 收口——不改冻结层，但「一个键有没有主人」只需查这一页；
 * - `BACKUP_KV_EXACT_KEYS` / `BACKUP_KV_PREFIXES` 从本页派生，且必须与迁移前的白名单
 *   **逐键等集**（`tests/arch/layerBoundaries.spec.ts` 用字面快照锁住）。要动这个集合
 *   属于安全评审：kv 里既有用户数据，也有 `backup-encryption-key` 这种 PBKDF2 派生密钥；
 * - `KvSchema` 写的是「落库形状」。它是查表用的契约，不是编译器闸门——防御式读取
 *   （老数据可能是任意形状）仍应 `kvRepo.get<unknown>(key)` 再 normalize，本表不拦这种读法。
 *   真正的闸门在守卫测试里：`kvRepo.*` 的键位不许出现裸字面量，视图/组件不许 import 数据层，
 *   `KvSchema` 与登记表必须两侧等集（C5）；
 * - 本页对服务层只有 `import type` 依赖（构建期擦除，不产生 db → services 的运行时反向边）。
 */
import {
  KV_KEY_CATCHUP_PROBES,
  KV_KEY_DEMO_SEEDED,
  KV_KEY_IMPORT_RECORDS,
  KV_KEY_LAST_SESSION,
  KV_KEY_PLAYBACK_BLACKBOX,
  KV_KEY_SEARCH_ALIASES,
  KV_KEY_SETTINGS,
  KV_KEY_SKIPBIAS_PREFIX,
  KV_KEY_SKIPCAL_PREFIX,
  KV_KEY_SKIPMARK_PREFIX,
} from '@/shared/constants';
import type { AliasTable } from '@/services/aliasService';
import type { ImportRecord } from '@/services/importService';
import type { PreImportSnapshot } from '@/services/backupService';
import type { CachedSeed } from '@/services/paletteService';
import type { AchievementBadge } from '@/stores/achievementStore';
import type { LineHealthEntry } from '@/services/lineHealthService';
import type { LineQualityStore } from '@/services/lineQualityService';
import type { LikeBook } from '@/services/danmakuLikeService';
import type { HealthTrendSnapshot } from '@/services/healthCenterService';
import type { LegacySkipMarks } from '@/services/skipMarkService';
import type { ProbeCache } from '@/services/replayService';
import type { SearchFailMark } from '@/services/libraryService';
import type { PlaybackCrashStreak, SessionSnapshot } from '@/services/sessionRestoreService';
import type { SkipBiasRow } from '@/services/skipBias';
import type { BlackboxSnapshot } from '@/services/blackboxService';
import type { SpiderLoadFailure } from '@/services/spiderLoadLedger';
import type { SubscriptionRefreshOutcome } from '@/services/subscriptionLifecycleService';
import type { UrlLifetimeEntry } from '@/services/playUrlLifetimeService';
import type { AppSettings, AssistantTurn, BackupRecord, CleanupUndoEntry, LocalScanIgnoreRecord, MediaOverlay, RelinkApplyJournal, SavedSubtitleTrack, ScrapeMatch, SkipCalibration, SubtitleTranslateCache } from '@/types';
import type { MediaMergeRelation } from '@/services/mediaMerge';
import type { LocalProgressRecord } from '@/types/playbackLocator';
import type { LocalSavedView } from '@/services/localSavedViewService';
import type { SourcePreflightReport } from '@/services/sourcePreflightService';
import type { DetectiveReport } from '@/types/versionDetective';
import type { RelinkMatchStats } from '@/services/backupRelinkService';
import type { ConsistencyUndoEntry } from '@/services/dataConsistencyService';

/* ---------- 历史键（字面量仍在 `@/shared/constants`，此处收口为登记表条目） ---------- */
export {
  KV_KEY_CATCHUP_PROBES,
  KV_KEY_DEMO_SEEDED,
  KV_KEY_IMPORT_RECORDS,
  KV_KEY_LAST_SESSION,
  KV_KEY_PLAYBACK_BLACKBOX,
  KV_KEY_SEARCH_ALIASES,
  KV_KEY_SETTINGS,
  KV_KEY_SKIPBIAS_PREFIX,
  KV_KEY_SKIPCAL_PREFIX,
  KV_KEY_SKIPMARK_PREFIX,
};

/* ---------- 此前声明在各服务内部的键，收拢到本页 ---------- */

/** 线路可靠性记忆（原 `lineHealthService.KV_KEY`） */
export const KV_KEY_LINE_HEALTH = 'line-health-v1';
/**
 * 线路画质记忆（`line-quality-v1` → `{ lines, media }` 两张表）。
 *
 * 单键存表而不是前缀族：一次排序要对上千个条目取档，按键逐条 `get()` 就是把一次读变成
 * 上千次事务。`lines` 是线路级证据（供 `lineRanking`），`media` 是条目级汇总（供搜索/换源
 * 排序），两者必须同进同退，所以放在同一个值里整份覆盖。
 *
 * **不进备份白名单**：这是可重算的探测缓存——换机后网络环境、源线路命名都不同，旧档位
 * 只会误导排序；且白名单集合受 `tests/arch/layerBoundaries.spec.ts` 的字面快照锁定。
 */
export const KV_KEY_LINE_QUALITY = 'line-quality-v1';
/** 直链时效（原 `playUrlLifetimeService.KV_KEY`） */
export const KV_KEY_PLAY_URL_LIFETIME = 'play-url-lifetime-v1';
/** 成就徽章（原 `achievementStore.KV_KEY`） */
export const KV_KEY_ACHIEVEMENT_BADGES = 'achievement-badges';
/** 健康中心 7 日趋势（原 `healthCenterService.HEALTH_TREND_KV_KEY`） */
export const KV_KEY_HEALTH_TREND = 'health-center-trend';
/** 搜索确定性失败连击（原 `libraryService.KV_SEARCH_FAIL_STREAK`） */
export const KV_KEY_SEARCH_FAIL_STREAK = 'source-search-fail-streak';
/**
 * 源空结果连击。`libraryService` 与 `playabilityService` 共用同一份——原先两侧各写各的
 * （后者是裸字面量），这是本次登记表抓到的唯一一处真重复。
 */
export const KV_KEY_SOURCE_EMPTY_STREAK = 'source-empty-streak';
/** 订阅后台刷新时间戳（原 `subscriptionLifecycleService.KV_REFRESH_STATE`） */
export const KV_KEY_SUBSCRIPTION_REFRESH_STATE = 'subscription-refresh-state';
/** 订阅刷新台账（原 `KV_REFRESH_OUTCOMES`） */
export const KV_KEY_SUBSCRIPTION_REFRESH_OUTCOMES = 'subscription-refresh-outcomes';
/** 源体检连续 bad 次数（原 `KV_HEALTH_STREAK`） */
export const KV_KEY_SOURCE_HEALTH_STREAK = 'source-health-streak';
/** 直播频道收藏（原先声明在 `LiveView.vue`，随 B10③ 归位到 `channelPrefsService`） */
export const KV_KEY_LIVE_CHANNEL_FAVORITES = 'live-channel-favorites';
/** 爬虫源加载失败台账（原 `spiderLoadLedger.KV_KEY_SPIDER_LOAD_FAILURES`） */
export const KV_KEY_SPIDER_LOAD_FAILURES = 'spider_load_failures';
/** 云备份索引（原 `backupService.BACKUP_INDEX_KV_KEY`） */
export const KV_KEY_BACKUP_INDEX = 'backup-index';
/**
 * WebDAV 加密的本机派生密钥缓存（原 `BACKUP_KEY_KV_KEY`）。
 * **只存 PBKDF2 派生密钥，不存密码明文**；它是凭据，永远不得进备份白名单。
 */
export const KV_KEY_BACKUP_ENCRYPTION_KEY = 'backup-encryption-key';
/** 导入前的库快照（原 `BACKUP_PRE_IMPORT_KV_KEY`；`collectBackup(false)` 产出，不含明文凭据） */
export const KV_KEY_BACKUP_PRE_IMPORT = 'backup-pre-import';
/**
 * BK-03 批次 D（决策 D7）：快照双槽滚动的第二槽——写新快照时把上一份挤到这里。
 * 只留最新一份等于「连手滑两次」没有回头路；这一格与主槽同样不得进备份白名单。
 */
export const KV_KEY_BACKUP_PRE_IMPORT_PREV = 'backup-pre-import:prev';
/**
 * B6：「看完自动清理」的撤销记录数组（保留 7 天）。
 * 刻意不进备份白名单：它记的是本机产物被删的时间点，搬到另一台机器既无对应文件也无意义。
 */
export const KV_KEY_AUTO_CLEANUP_UNDO = 'auto-cleanup-undo';
/**
 * C2：数据一致性巡检的撤销记录数组（保留 7 天，最多 5 批）。
 *
 * 记的是「本机库里刚被删掉的行原样」——巡检修的是账目一致性，把结论搬到另一台机器
 * 只会撤销一批那里根本不存在的行，所以与 `auto-cleanup-undo` 同口径：不进备份白名单。
 */
export const KV_KEY_CONSISTENCY_UNDO = 'consistency-undo';
/**
 * P0-1④：同一播放现场（同片同集同线路线索）的连续崩溃计数。
 * 刻意不进备份白名单：它是本机一次性的避让状态，搬过去等于把另一台机器的崩溃史带过来。
 */
export const KV_KEY_PLAYBACK_CRASH_STREAK = 'playback-crash-streak';
/**
 * SE-01：本地搜索索引的分词口径版本。值 ≠ `LOCAL_SEARCH_INDEX_VER` 时整库重建，
 * 不做迁移。派生状态，不进备份白名单。
 */
export const KV_KEY_LOCAL_SEARCH_INDEX_VERSION = 'local-search-index-version';
/**
 * PL-02 批次 E：`history` → `playbackProgress` 的一次性补建标记（决策 V3）。
 *
 * 值记的是「补建时看到的那批 history 行的最大 updatedAt」，不是布尔：下次开机若有更新的
 * 老行（备份导入、别的入口写进去的）还能再补一轮，而补建本身只填不覆盖，重跑无副作用。
 * 派生状态，不进备份白名单——换机的版本表由导入的 web 行自己带。
 */
export const KV_KEY_PL_PROGRESS_PROJECTED = 'pl02-progress-projected-at';
/**
 * HI-01：`workHistory` 作品级投影的重建标记。
 *
 * 与上面那把同构——值记「本轮重建看到的事实行最大 `updatedAt`」而不是布尔：投影是派生数据，
 * 事实面只要有更新的行就该重算一轮，而重建本身是「整表重算」，重跑无副作用。
 * 派生状态，不进备份白名单——换机后那张表由导入的 `history` / `playbackProgress` 重算出来。
 */
export const KV_KEY_HI_WORK_HISTORY_REBUILT = 'hi01-work-history-rebuilt-at';
/**
 * BK-02：当前待重关联的备份会话 id（导入写入，重关联应用完或用户放弃时删除）。
 *
 * 有了它界面才能在「导入之后、授权之前」这段时间答出「有 N 条备份数据在等你关联目录」，
 * 而不必每次开机都全表数 `relinkItems`。本机一次性状态，不进备份白名单。
 */
export const KV_KEY_RELINK_SESSION = 'relink-session';
/**
 * SE-02 批次 E：本地片库的命名视图（saved filters）。
 *
 * 刻意用**单键存数组**而不是前缀族 `local-view:<id>`（决策 U4①）：视图数量有硬上限 20，
 * 一次读全表比按 id 逐条 `get()` 少 N 倍事务，也不需要新增前缀族登记与扫描上限。
 *
 * **不进备份白名单**——这不是判定结论而是流程：`BACKUP_KV_EXACT_KEYS` 由
 * `tests/arch/layerBoundaries.spec.ts` 的字面快照锁住，加键属于安全评审（同一张 kv 表里躺着
 * `backup-encryption-key`）。评审落地前视图只在本机生效，换机需重建，界面上不假装会同步。
 */
export const KV_KEY_LOCAL_SAVED_VIEWS = 'local-saved-views';

/**
 * F05 源体检：每个源最近一次分层结论（`source-preflight-v1` → `{ [sourceId]: 报告 }`）。
 *
 * 与 `local-saved-views` 一样用单键存表而不是前缀族：源数量有量级上限，一次读全表少 N 倍事务。
 * TTL 10 分钟（与 `healthService` 同口径），写入时顺带清过期项并按 `checkedAt` 截断，
 * 所以这张表不会随时间无界增长。
 *
 * **不进备份白名单**：这是可重算的探测缓存，而且换机之后网络环境完全不同，旧结论只会误导。
 * 报告本身不含地址与凭据，但缓存类键一律不进白名单这条流程口径不因字段干净而放宽。
 */
export const KV_KEY_SOURCE_PREFLIGHT = 'source-preflight-v1';

/**
 * F02 AI 观影助手：OpenAI 兼容端点的 API Key。
 *
 * **刻意不放进 `AppSettings.ai`**——`redactSettings` 是按字段名逐条剔除的显式清单，不是
 * 「凡是 key 字样就抹掉」的自动脱敏；设置整份随备份出门，把 Key 写进 `AppSettings` 等于
 * 把密钥交给备份文件。放在这里同样只在本机：`BACKUP_KV_EXACT_KEYS` 由
 * `tests/arch/layerBoundaries.spec.ts` 的字面快照锁住，本键不加入该集合（也不新建前缀族），
 * 换机后需要重新填一次，界面上如实说明。
 */
export const KV_KEY_AI_ASSISTANT_API_KEY = 'ai-assistant-api-key';

/**
 * F02：助手的多轮会话摘要数组（`AssistantTurn[]`，最多 `AI_MAX_TURNS` 条）。
 *
 * 只存「用户原话 + 一句话结论」，不存模型返回的候选元数据与原文，因此这份历史即使被读到
 * 也不含地址、路径、凭据。**不进备份白名单**：它是本机对话上下文，搬到另一台机器
 * 只会让助手拿不相干的观看史做推荐。
 */
export const KV_KEY_AI_ASSISTANT_TURNS = 'ai-assistant-turns';

/**
 * F03：字幕工作台的产物台账（`SavedSubtitleTrack[]`，有界）。
 *
 * 只登记元数据与**私有目录内的相对文件名**：绝对路径、provider 地址、模型端点都不在这里，
 * 这张表会整份渲染到界面、条数会进日志。**不进备份白名单**——台账指向的文件在应用私有目录，
 * 换机拿不到，一条指不到内容的记录比没有记录更误导。
 */
export const KV_KEY_SUBTITLE_WORKBENCH_INDEX = 'subtitle-workbench-index-v1';

/**
 * F09：TMDB 访问令牌（值 = `string`，只收三段式 v4 Read Access Token；v3 的 32 位 Key 在
 * `tmdbClientService.normalizeToken` 就被判「不接受」，因为它只能拼进 URL，会被写进本机日志）。
 *
 * 与 `ai-assistant-api-key` 同一条理由、同一个位置：**刻意不进 `AppSettings.ai` 那样的设置组**。
 * `redactSettings` 是按字段名逐条剔除的显式清单，`settingsForBackup` 会把整份设置写进备份文件，
 * 令牌躺在设置里等于把凭据交给备份。本键也不加入 `BACKUP_KV_EXACT_KEYS`（该集合受
 * `tests/arch/layerBoundaries.spec.ts` 字面快照锁定），换机后需要重新填一次，界面上如实说明。
 */
export const KV_KEY_METADATA_SCRAPE_TOKEN = 'metadata-scrape-tmdb-token';

/**
 * F10：版本侦探的比较结论（`version-detective-v1` → `{ [`${作品}#${集}`]: 报告 }`）。
 *
 * 与 `source-preflight-v1` 同一条理由用单键存表：一次比较要跨三类载体（片库文件 / 下载产物 /
 * 在线候选），拆成 N 个键就是把一次读变成 N 次事务；写入侧照样串行（见
 * `versionDetectiveService.queueWrite`），并发进入同一集不会丢更新。
 *
 * **不进备份白名单**：这是可重算的探测缓存，且报告里的 `fileId` / `taskId` / 源内条目 id
 * 全是本机身份，换机之后只会指向不存在的东西。表内本身不含任何地址、凭据、绝对路径
 * （`versionDetectiveService.scrubText` 在唯一落笔处抹掉），但缓存类键不入白名单这条流程
 * 口径不因字段干净而放宽——与 F05 体检、F03 翻译缓存同一处理。
 */
export const KV_KEY_VERSION_DETECTIVE = 'version-detective-v1';

/* ---------- 前缀族（一个键名对应多条记录） ---------- */

/**
 * F03：AI 翻译缓存（值 = `SubtitleTranslateCache`，一份字幕一个键）。
 *
 * 键后缀是 `<源内容指纹>:<目标语言>`（指纹见 `cueFingerprint`）——同一片字幕换语言、
 * 字幕本身改版，都不会命中旧译文。**刻意不按块开键**：一条字幕的进度是一个整体，
 * 整表读写比"N 个键各自为政"好回收也好对账。**不进备份白名单**：它是可重算的翻译缓存，
 * 口径同 `source-preflight-v1`（换机后模型与端点都换了，旧结论只会误导）。
 */
export const KV_PREFIX_SUBTITLE_AI_CACHE = 'subtitle-ai-cache:';

/**
 * F09：已入账的刮削匹配行（值 = `ScrapeMatch`，一部作品一个键）。
 *
 * **为什么不进 `workMetadata` 表**（MD-02 那张）：nfo 采集器按整根 `replaceRoot` 写它，
 * 语义是「nfo 真声明了这些字段才有这一行」，把联网刮来的字段混进去，下一轮扫描会把它们
 * 当成"本地没这回事"抹掉。放在 KV 里是"外挂的一层"，与用户覆盖层 `media.overlay.` 同一位置。
 * 一行一键而不是整表一个键：批量刮削天然并发，整表写会丢更新（F05 体检缓存那条教训）。
 * **不进备份白名单**：`workId` 由根+目录路径拼出，换机重扫未必同名，且这行随时可重算。
 */
export const KV_PREFIX_METADATA_SCRAPE_MATCH = 'metadata-scrape:';

/** 弹幕点赞分桶（原 `danmakuLikeService.PREFIX`） */
export const KV_PREFIX_DANMAKU_LIKES = 'danmakuLikes:';
/** 海报取色缓存（原 `paletteService.KV_PREFIX`） */
export const KV_PREFIX_PALETTE = 'palette:v1:';
/** Web 端备份正文（原 `backupService.BACKUP_FILE_KV_PREFIX`） */
export const KV_PREFIX_BACKUP_FILE = 'backup-file:';
/**
 * B9①：手动合并关系（`media.merge.<被并入的根标题>` → 并入哪个根标题）。
 * 键位用归一化根标题而不是 mediaId：合并要表达的是「这两种片名写法是同一部作品」，
 * 与 `showIdentityOf().root` 同一口径，下载分组（`downloadRecordGroupKey`）与片头投影才跟着走。
 */
export const KV_PREFIX_MEDIA_MERGE = 'media.merge.';
/** B9②：用户自定义元数据（片名 / 海报 / 分集名），按 mediaId 存 */
export const KV_PREFIX_MEDIA_OVERLAY = 'media.overlay.';
/**
 * MD-04 批次 D：用户为某一条字幕指定的字符集（值 = `SubtitleCharset`）。
 * 键后缀是 `SubtitleTrack.bindingKey`（侧车轨 = 本地 `fileId`，下载轨 = `<taskId>:<lang>`），
 * **不是** `track.id`：手动选择那一路的 id 每次重进都变，落进去就是再也对不上的记录。
 * 与 MD-01 的 `localParseOverrides` 同口径：不可跨机重放（fileId 随机），故不进备份白名单。
 */
export const KV_PREFIX_SUBTITLE_CHARSET = 'subtitle-charset:';
/** MD-04 批次 D：某一条字幕的时间偏移（秒，-60~60），按同一 `bindingKey` 存 */
export const KV_PREFIX_SUBTITLE_OFFSET = 'subtitle-offset:';
/** SE-01：每根搜索索引所基于的作品投影代次（`localWorks.builtAt`），按 rootId 分桶 */
export const KV_PREFIX_LOCAL_SEARCH_INDEX_STAMP = 'local-search-index-stamp:';
/**
 * PL-01：用户为某个本地作品的某一集指定的版本（`fileId`）。
 * 按 `workId + episodeKey` 定位；fileId 跨机不稳定，故不进备份白名单。
 */
export const KV_PREFIX_LOCAL_VERSION_PREFERENCE = 'local-preferred-version:';
/** PL-01：本地作品轻量续播（绑 fileId，换机对不上；不进 history、不进备份） */
export const KV_PREFIX_LOCAL_PROGRESS = 'local-progress:';
/**
 * BK-02 决策 U8：一次重关联应用的落盘留痕（`relink-journal:<sessionId>`）。
 *
 * 撤销不能只靠导入前快照：那份快照只含备份白名单里的那些域（sources / 收藏 / 历史 / 进度…），
 * 本地域压根不在里面，用它回退等于把用户原有的片库一起抹掉。journal 记的是「本次 apply
 * 写了哪些正式行」，撤销按这批 id 精确删，只动本次写入的部分。派生台账，不进备份白名单。
 */
export const KV_PREFIX_RELINK_JOURNAL = 'relink-journal:';

/**
 * BK-02 一次匹配跑掉的采样记账（`relink-stats:<sessionId>`，按根序号分格）。
 *
 * 「未核算 / 用掉几次采样 / 候选触顶」这些数只活在 `matchRoot` 的返回值里，落不进
 * `relinkItems`（那一行只有一个结论，没有「为什么没算」）。不落盘的话，用户离开向导再回来，
 * 报告就会把「有 N 条没核对过内容」念成 0——方案里明写不许用 0 代替未核算。派生台账，不进备份白名单。
 */
export const KV_PREFIX_RELINK_STATS = 'relink-stats:';

/**
 * IM-04 批次 C：用户对某个扫描问题标「不再提醒」的忽略记录（值 = `LocalScanIgnoreRecord`）。
 * 键后缀是 `rootId|relativePath`——可忽略的两类（扩展名跳过的文件、读失败的目录）都没有
 * fileId，只有相对路径是共享身份。不进备份白名单：它记的是本机扫描台账上的提醒，
 * 换机后重扫一遍会重新得出同样的提示，搬过去反而可能与另一台机器的路径对不上。
 */
export const KV_PREFIX_LOCAL_SCAN_IGNORED = 'local-scan-ignored:';

/** `danmakuLikes:${mediaId}#${episodeNumber}` */
export function danmakuLikeKeyOf(mediaId: string, episodeNumber: number | string): string {
  return `${KV_PREFIX_DANMAKU_LIKES}${mediaId}#${episodeNumber}`;
}

/** `media.merge.<root>` —— 归一化后的根标题（`rootTitleOf` 口径） */
export function mediaMergeKeyOf(root: string): string {
  return `${KV_PREFIX_MEDIA_MERGE}${root}`;
}

/** `media.overlay.<mediaId>` */
export function mediaOverlayKeyOf(mediaId: string): string {
  return `${KV_PREFIX_MEDIA_OVERLAY}${mediaId}`;
}

/** `subtitle-charset:<bindingKey>` —— 见 `KV_PREFIX_SUBTITLE_CHARSET` 的键位口径 */
export function subtitleCharsetKeyOf(bindingKey: string): string {
  return `${KV_PREFIX_SUBTITLE_CHARSET}${bindingKey}`;
}

/** `subtitle-offset:<bindingKey>` */
export function subtitleOffsetKeyOf(bindingKey: string): string {
  return `${KV_PREFIX_SUBTITLE_OFFSET}${bindingKey}`;
}

/**
 * `subtitle-ai-cache:<内容指纹>:<目标语言>` —— F03 翻译缓存的续传定位键。
 *
 * 两段缺一不可：只按指纹会让英文译文冒充中文译文；而字幕本身改版会改指纹，
 * 所以"改了源字幕还拿旧译文凑数"这条路是关着的。
 */
export function subtitleAiCacheKeyOf(contentHash: string, targetLang: string): string {
  return `${KV_PREFIX_SUBTITLE_AI_CACHE}${contentHash}:${targetLang}`;
}

/**
 * `metadata-scrape:<workId>` —— F09 一部作品的刮削结果行。
 *
 * 用 `workId`（根+目录相对路径）而不是随机 id：投影整根重建后同一部作品还是同一个键，
 * 重扫不会把已确认的匹配丢掉。
 */
export function metadataScrapeKeyOf(workId: string): string {
  return `${KV_PREFIX_METADATA_SCRAPE_MATCH}${workId}`;
}

/** `local-search-index-stamp:<rootId>` */
export function localSearchIndexStampKeyOf(rootId: string): string {
  return `${KV_PREFIX_LOCAL_SEARCH_INDEX_STAMP}${rootId}`;
}

/** `local-preferred-version:<workId>|<episodeKey>` */
export function localVersionPreferenceKeyOf(workId: string, episodeKey: string): string {
  return `${KV_PREFIX_LOCAL_VERSION_PREFERENCE}${workId}|${episodeKey}`;
}

/** `local-progress:<workId>|<episodeKey>` */
export function localProgressKeyOf(workId: string, episodeKey: string): string {
  return `${KV_PREFIX_LOCAL_PROGRESS}${workId}|${episodeKey}`;
}

/** `relink-journal:<sessionId>` —— 见 `KV_PREFIX_RELINK_JOURNAL` 的撤销口径 */
export function relinkJournalKeyOf(sessionId: string): string {
  return `${KV_PREFIX_RELINK_JOURNAL}${sessionId}`;
}

/** `relink-stats:<sessionId>` —— 见 `KV_PREFIX_RELINK_STATS` 的未核算口径 */
export function relinkStatsKeyOf(sessionId: string): string {
  return `${KV_PREFIX_RELINK_STATS}${sessionId}`;
}

/**
 * `local-scan-ignored:<rootId>|<relativePath>`。
 * rootId 由 `newId()` 生成、不含 `|`；解析时按**第一个** `|` 切分，路径里即便含 `|` 也可还原
 */
export function localScanIgnoredKeyOf(rootId: string, relativePath: string): string {
  return `${KV_PREFIX_LOCAL_SCAN_IGNORED}${rootId}|${relativePath}`;
}

/* ---------- key → 落库形状 ---------- */

export interface KvSchema {
  'app-settings': AppSettings;
  'demo-seeded': boolean;
  'import-records': ImportRecord[];
  'last-session': SessionSnapshot;
  'playback-blackbox': BlackboxSnapshot;
  'search-aliases': AliasTable;
  'live-catchup-probes': ProbeCache;
  'line-health-v1': Record<string, LineHealthEntry>;
  'line-quality-v1': LineQualityStore;
  'play-url-lifetime-v1': Record<string, UrlLifetimeEntry>;
  'achievement-badges': AchievementBadge[];
  'health-center-trend': HealthTrendSnapshot[];
  'source-search-fail-streak': Record<string, SearchFailMark>;
  'source-empty-streak': Record<string, number>;
  'subscription-refresh-state': Record<string, number>;
  'subscription-refresh-outcomes': Record<string, SubscriptionRefreshOutcome>;
  'source-health-streak': Record<string, number>;
  'live-channel-favorites': string[];
  spider_load_failures: SpiderLoadFailure[];
  'backup-index': BackupRecord[];
  'backup-encryption-key': string;
  'backup-pre-import': PreImportSnapshot;
  'backup-pre-import:prev': PreImportSnapshot;
  'auto-cleanup-undo': CleanupUndoEntry[];
  'consistency-undo': ConsistencyUndoEntry[];
  'relink-session': string;
  'playback-crash-streak': PlaybackCrashStreak;
  'local-search-index-version': number;
  'hi01-work-history-rebuilt-at': number;
  'local-saved-views': LocalSavedView[];
  'source-preflight-v1': Record<string, SourcePreflightReport>;
  'ai-assistant-api-key': string;
  'ai-assistant-turns': AssistantTurn[];
  'subtitle-workbench-index-v1': SavedSubtitleTrack[];
  'metadata-scrape-tmdb-token': string;
  'version-detective-v1': Record<string, DetectiveReport>;
  [key: `danmakuLikes:${string}`]: LikeBook;
  [key: `palette:v1:${string}`]: CachedSeed;
  [key: `skipmark:${string}`]: LegacySkipMarks;
  [key: `skipbias:${string}`]: SkipBiasRow;
  [key: `skipcal:${string}`]: SkipCalibration;
  [key: `backup-file:${string}`]: string;
  [key: `media.merge.${string}`]: MediaMergeRelation;
  [key: `media.overlay.${string}`]: MediaOverlay;
  [key: `subtitle-charset:${string}`]: string;
  [key: `subtitle-offset:${string}`]: number;
  [key: `subtitle-ai-cache:${string}`]: SubtitleTranslateCache;
  [key: `metadata-scrape:${string}`]: ScrapeMatch;
  [key: `local-search-index-stamp:${string}`]: number;
  [key: `local-preferred-version:${string}`]: string;
  [key: `local-progress:${string}`]: LocalProgressRecord;
  [key: `relink-journal:${string}`]: RelinkApplyJournal;
  [key: `relink-stats:${string}`]: Record<string, RelinkMatchStats>;
  [key: `local-scan-ignored:${string}`]: LocalScanIgnoreRecord;
}

/* ---------- 备份白名单（从本页派生，集合内容受守卫测试锁定） ---------- */

/**
 * 登记表里的全部精确键，供守卫测试反查两件事：「同一个字面量不在别处再出现」
 * （`tests/arch/layerBoundaries.spec.ts`）与「和 `KvSchema` 的键位两侧等集」
 * （`tests/arch/kvSchemaParity.spec.ts`，C5）。后者用编译器 API 直接解析本页的接口成员，
 * 所以「`KvSchema` 加了一条、登记表漏登记」不再是人工口径——首跑就是它抓出
 * `relink-stats:` 有键有读写点却没进 schema。
 */
export const KV_EXACT_KEYS: readonly string[] = [
  KV_KEY_SETTINGS,
  KV_KEY_DEMO_SEEDED,
  KV_KEY_IMPORT_RECORDS,
  KV_KEY_LAST_SESSION,
  KV_KEY_PLAYBACK_BLACKBOX,
  KV_KEY_SEARCH_ALIASES,
  KV_KEY_CATCHUP_PROBES,
  KV_KEY_LINE_HEALTH,
  KV_KEY_LINE_QUALITY,
  KV_KEY_PLAY_URL_LIFETIME,
  KV_KEY_ACHIEVEMENT_BADGES,
  KV_KEY_HEALTH_TREND,
  KV_KEY_SEARCH_FAIL_STREAK,
  KV_KEY_SOURCE_EMPTY_STREAK,
  KV_KEY_SUBSCRIPTION_REFRESH_STATE,
  KV_KEY_SUBSCRIPTION_REFRESH_OUTCOMES,
  KV_KEY_SOURCE_HEALTH_STREAK,
  KV_KEY_HI_WORK_HISTORY_REBUILT,
  KV_KEY_LIVE_CHANNEL_FAVORITES,
  KV_KEY_SPIDER_LOAD_FAILURES,
  KV_KEY_BACKUP_INDEX,
  KV_KEY_BACKUP_ENCRYPTION_KEY,
  KV_KEY_BACKUP_PRE_IMPORT,
  KV_KEY_BACKUP_PRE_IMPORT_PREV,
  KV_KEY_AUTO_CLEANUP_UNDO,
  KV_KEY_CONSISTENCY_UNDO,
  KV_KEY_PLAYBACK_CRASH_STREAK,
  KV_KEY_LOCAL_SEARCH_INDEX_VERSION,
  KV_KEY_RELINK_SESSION,
  KV_KEY_LOCAL_SAVED_VIEWS,
  KV_KEY_SOURCE_PREFLIGHT,
  KV_KEY_AI_ASSISTANT_API_KEY,
  KV_KEY_AI_ASSISTANT_TURNS,
  KV_KEY_SUBTITLE_WORKBENCH_INDEX,
  KV_KEY_METADATA_SCRAPE_TOKEN,
  KV_KEY_VERSION_DETECTIVE,
];

/** 登记表里的全部前缀族（含 `skipmark:` / `skipbias:` / `skipcal:` 三个历史前缀键）；
 *  每条都必须在 `KvSchema` 里有同前缀的模板串键位，反向亦然（`kvSchemaParity`） */
export const KV_PREFIX_KEYS: readonly string[] = [
  KV_PREFIX_DANMAKU_LIKES,
  KV_PREFIX_PALETTE,
  KV_PREFIX_BACKUP_FILE,
  KV_PREFIX_MEDIA_MERGE,
  KV_PREFIX_MEDIA_OVERLAY,
  KV_PREFIX_SUBTITLE_CHARSET,
  KV_PREFIX_SUBTITLE_OFFSET,
  KV_PREFIX_SUBTITLE_AI_CACHE,
  KV_PREFIX_METADATA_SCRAPE_MATCH,
  KV_PREFIX_LOCAL_VERSION_PREFERENCE,
  KV_PREFIX_LOCAL_PROGRESS,
  KV_PREFIX_LOCAL_SCAN_IGNORED,
  KV_KEY_SKIPMARK_PREFIX,
  KV_KEY_SKIPBIAS_PREFIX,
  KV_KEY_SKIPCAL_PREFIX,
  KV_PREFIX_LOCAL_SEARCH_INDEX_STAMP,
  KV_PREFIX_RELINK_JOURNAL,
  KV_PREFIX_RELINK_STATS,
];

/**
 * 随用户备份导出的精确键。
 * 只有导入记录：它是用户自己录入的数据，换机后无法重算。
 *
 * 白名单而非黑名单——`kv` 里同时躺着 `app-settings`、`backup-index`、
 * `backup-encryption-key` 与 `backup-file:*`（备份自身的元数据与密钥）。按前缀全收会让
 * 一份备份文件递归套住自己，更要命的是导入侧照单全收等于把「恢复数据」变成
 * 「任意键写入通道」：手改的备份能直接盖掉加密密钥。
 */
export const BACKUP_KV_EXACT_KEYS: readonly string[] = [KV_KEY_IMPORT_RECORDS];

/**
 * 随用户备份导出的键前缀。
 * - `danmakuLikes:`：用户点过赞的弹幕，站侧无从恢复；
 * - `skipmark:`：v7 及以前的片头/片尾标记原行。v4 起真身在 `skipMarks` 表里，
 *   这里仍带上它——导入到还没升 v8 的旧版本时读不到新表，只有这些原行能让标记活下来
 *   （两份都带，各取能读的）。
 * 缓存类（线路健康、回看探测、EPG/弹幕缓存、取色、各类 streak）刻意不收：
 * 换机后重算比搬过去更正确；`backup-encryption-key` 是凭据，任何时候不得加入。
 *
 * B9 的 `media.merge.` 与 `media.overlay.` **暂不在列**，这不是判定结论而是流程：
 * 两者是用户手工录入、换机不可重算的，按口径应当进白名单，但白名单集合受
 * `tests/arch/layerBoundaries.spec.ts` 的字面快照锁定，改它属于安全评审（导入侧照单全收
 * 就是「任意键写入通道」）。B9 落地时不入列，随 C2 的一致性巡检一起过评审。
 */
export const BACKUP_KV_PREFIXES: readonly string[] = [KV_PREFIX_DANMAKU_LIKES, KV_KEY_SKIPMARK_PREFIX];

export function isBackupKvKey(key: string): boolean {
  return BACKUP_KV_EXACT_KEYS.includes(key) || BACKUP_KV_PREFIXES.some((prefix) => key.startsWith(prefix));
}
