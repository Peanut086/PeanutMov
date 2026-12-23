/**
 * IndexedDB 版本升级（技术方案 5.3）
 *
 * 规则：
 * 1. 只做加法升级（新增 store / 索引）；禁止改名或删除既有索引。
 * 2. 字段变更走代码层兼容读取（`?? null`），不删数据。
 * 3. 版本高于当前客户端时不调用 `deleteDatabase`，由 db/index.ts 抛 E_VERSION_UNSUPPORTED。
 *
 * 变更登记：
 * - v1（2026-10-20）：创建 sources/media/lines/episodes/categories/history/favorites/
 *   downloads/blobs/kv 共 10 个 store 及技术方案 5.1 列出的全部索引。回滚方式：无（首版）。
 * - v2（2026-10-24，CHG-13）：新增 lives store（直播播放列表，直播源 ≠ 影片源，独立管理）。
 *   回滚方式：删除该 store 即回到 v1 数据形态（v1 客户端忽略多出的 store）。
 * - v4（2026-11-06，EXT-06）：新增 epgSources / channelPrefs / reminders 三个 store；
 *   `epgCache` 键空间由 `{channel}:{date}` 升级为 `epgv2:{sourceId}:{channelKey}:{date}`，
 *   因纯缓存且旧键无 sourceId 语义，升级时直接 clear()；同时写入内置默认 EPG 源。
 *   回滚方式：客户端降级时 v3 及以下忽略多出的 store；旧键缓存已清空但可重建。
 * - v5（2026-11-12）：`history` 新增 `by-media` 索引。详情自愈（`recoverItem`）此前只能
 *   `listAllRaw()` 读出最多 500 条（每条还带 `mediaSnapshot`）再在 JS 里 find；
 *   回滚方式：索引是派生数据，降级后旧客户端不读它即可，无需清表。
 * - v6（2026-11-16，OPT-10）：`danmakuCache` / `epgCache` 新增 `by-fetched` 索引，
 *   供缓存 TTL 清扫与 LRU 上限淘汰按时间遍历（此前只有全表 `getAll`）。
 *   回滚方式：同 v5，纯派生索引，降级后不读即可。
 * - v7（2026-11-22，P1-2）：新增 `subscriptions` store（订阅实体：来源标识 + 订阅自带名称）。
 *   既有链路一律不改口径：`Source.subscriptionId` 照旧写，台账 kv 照旧以 URL 为 key，
 *   新表只用于「找回名称」，读不到时界面回退 `subscriptionLabel()` 的主机名。
 *   回滚方式：`git revert` 后旧客户端忽略多出的 store；该表是可重建的派生数据，
 *   不必清空也不影响任何链路（无外键约束、无唯一约束）。
 * - v8（B-06 改版）：新增 `skipMarks` store（片头/片尾标记按「作品身份 + 季集号」存，
 *   并带采集时的时长 `refDurationSec` 作投影分母）。既有数据一律不动：v7 的
 *   `skipmark:<mediaId>` kv 行**原样保留**，由 `skipMarkService.migrateLegacyKvMarks()`
 *   在启动时幂等搬进新表（只补不覆盖）。
 *   回滚方式：`git revert` 后 v7 客户端忽略多出的 store，继续读它自己的 kv 行——
 *   标记行为退回旧口径（整季一份绝对秒数），不会读到脏数据也不会报错。
 * - v9（2026-12-07，IM-01）：新增 `localRoots` store（本地目录根 + 权限状态）。
 *   一条记录 = 这台设备上的一次目录授权：`uri`（原生 SAF content uri / Web 侧自造标识）、
 *   展示名、最近一次核验结论，以及 Web 端随记录结构化克隆的目录句柄。
 *   不进备份（决策 U2）：授权是设备本地的状态，换设备/换端拿到句柄也无意义。
 *   回滚方式：`git revert` 后 v8 及以下客户端忽略多出的 store；本地导入功能整体退回
 *   「未接入」，既不读也不写这张表，不会读到脏数据。
 * - v10（2026-12-07，IM-02）：新增 `scanRuns`（扫描台账：游标 + 统计 + 状态）与
 *   `localFiles`（本地文件索引：路径 → 稳定 fileId）两张 store，`localRoots` 只加两个可选
 *   字段（`activeScanId` / `scanGeneration`，代码层 `?? null` 兼容读取，不额外迁移）。
 *   不进备份（决策 V4）：索引是设备本地的可重建派生数据。
 *   回滚方式：`git revert` 后 v9 及以下客户端忽略多出的 store；**注意降级不是无缝的**——
 *   跑过 v10 的设备数据库版本已是 10，`getDb` 遇到更高版本会抛 `E_VERSION_UNSUPPORTED`
 *   且刻意不删库，要装回 v9 包必须手动清除应用数据。
 * - v10 之后（2026-12-07，IM-03）**刻意不再升版本**：这批给 `localFiles` 的记录加四个可选
 *   字段（`contentHash` / `hashTier` / `revision` / `availability`），IndexedDB 的属性新增
 *   本身没有结构可迁；也不给 `availability` 建索引——v10 已落库的几十万条都没有这一格，
 *   新索引会整批漏掉它们（IndexedDB 不索引缺键记录），「缺失计数」反而静默偏小，
 *   比不建索引更糟。口径沿用 v10 那句：可选字段由代码层 `?? 默认值` 兼容读取。
 * - v11（2026-12-07，HM-02B）：新增 `localWorks` store（本地作品投影，一个目录一行）。
 *   迁移内**不回填**：投影只能由「一轮干净走完的扫描」产出，升级当场既没有轮次也没有代次，
 *   回填等于凭空造一批不可信的「作品」；首装/升级后由 `localWorkProjectionService`
 *   的冷启动 pending 自动补建（HM-02B 批次 B）。
 *   不进备份（沿用 v9/v10 口径）：整根可重建的派生数据，装到别的设备只会搬出一份过期的片库假象，
 *   重新扫一轮就是真相。`workId` 的「一个目录 = 一行」语义在 MD-01 落地后**保持不变**（决策 X1），
 *   跨目录聚合留给 PL-01 / MD-02；用户确认另有其表（v12），不按 `workId` 存。
 *   回滚方式：`git revert` 后 v10 及以下客户端忽略多出的 store；装过 v11 的设备装回 v10 包
 *   同样走 `E_VERSION_UNSUPPORTED`（db/index.ts 刻意不删库），需清应用数据才能降级。
 * - v12（2026-12-08，MD-01）：新增 `localParseOverrides` store（用户对单个文件识别结果的确认，
 *   主键 `fileId`）。纯新增 store，不碰既有数据，迁移内**不回填**：确认只能由用户在界面上点出来，
 *   versionchange 窗口里既读不到业务数据也没有可确认的对象（同 v7/v8/v9 的口径）。
 *   不进备份（决策 X4）：`fileId` 由 `newId()` 随机生成（`localScanService` 首见时赋），换机重扫
 *   必然换值，搬过去的确认指不到任何文件；本域不升 `BACKUP_SCHEMA_VERSION`。要跨机迁移得另立一项
 *   （按「根 + 相对路径」重放，并处理同名多版本的歧义）。
 *   回滚方式：`git revert` 后 v11 及以下客户端忽略多出的 store，用户的确认随之不再被读到
 *   （识别结果退回纯推断口径，不会读到脏数据）；装过 v12 的设备装回 v11 包走
 *   `E_VERSION_UNSUPPORTED`（db/index.ts 刻意不删库），需清应用数据才能降级。
 * - v13（2026-12-08，MD-03）：新增 `localPosterOverrides` store（用户为某部作品指定的封面图，
 *   主键 = 挑中那张图的 `fileId`）。纯新增 store，迁移内不回填（同 v12：这类记录只能由用户在界面上
 *   点出来，versionchange 窗口里没有可点的对象）。「一个目录只留一条」是服务层的写事务保证的
 *   （写新同时清同目录旧条），库里不加约束：`dirPath` 不是可索引的唯一键。
 *   不进备份（决策 X4 同一口径）：`fileId` 随机生成，换机重扫必然换值；本域不升 `BACKUP_SCHEMA_VERSION`。
 *   回滚方式：`git revert` 后 v12 及以下客户端忽略多出的 store，封面退回纯推断口径；装过 v13 的设备
 *   装回 v12 包走 `E_VERSION_UNSUPPORTED`（db/index.ts 刻意不删库），需清应用数据才能降级。
 * - v14（2026-12-08，MD-02）：新增 `workMetadata` store（目录级 NFO 采出来的年份/类型/集数
 *   与逐格出处）。与 `localWorks` 分表而不是加字段：投影行的定义是「全部是事实、不含推断」
 *   且只有「整根替换」一个写入口，把 NFO 声明混进去会让一次无关的投影重建顺手清掉元数据
 *   （详见 `LocalWorkMetadata` 的注释）。
 *   迁移内**不回填**：versionchange 窗口里既没有桥可用也没有合格轮次可比（同 v11 那句），
 *   升级后由 `localMetadataService` 的冷启动补采在下一次干净扫描后填上。
 *   不进备份（沿用 v9/v10/v11/v12/v13 口径）：全部可由设备上的 `.nfo` 重算，搬过去只会搬出一份过期声明。
 *   回滚方式：`git revert` 后 v13 及以下客户端忽略多出的 store；装过 v14 的设备装回 v13 包
 *   同样走 `E_VERSION_UNSUPPORTED`，需清应用数据才能降级。
 * - v15（2026-12-08，PL-02）：新增 `playbackProgress` store（逐集逐文件版本进度，主键 = 版本键，
 *   索引 `by-show-episode` / `by-updated` / `by-root`）。纯新增 store，迁移内不回填——`history` 里
 *   那些「一片一条」的老记录由 `playbackProgressService.projectFromHistory()` 在启动后幂等补进
 *   新表（只补不覆盖，理由同 v8 的 `migrateLegacyKvMarks`：versionchange 窗口里不该做业务读）。
 *   备份只收 `origin = 'web'` 的行（决策 V4）：`fileId` 与 `taskId` 换机后指不到任何东西，
 *   搬过去就是一批永远 join 不上的死行；在线三元组（sourceId/mediaId/episodeId）才可重放。
 *   回滚方式：`git revert` 后 v14 及以下客户端忽略多出的 store，续播退回 `history` 那一条
 *   （不会读到脏数据）；装过 v15 的设备装回 v14 包同样走 `E_VERSION_UNSUPPORTED`
 *   （db/index.ts 刻意不删库），需清应用数据才能降级。
 * - v16（2026-12-09，HI-01）：新增 `workHistory` store（作品级观看记录投影，主键 = 作品键，
 *   只建 `by-updated`）。纯新增 store，迁移内**不回填**：投影要从 `history` 与 `playbackProgress`
 *   两张表现算再折叠手动合并边，全是业务读，versionchange 窗口里做不了（同 v8/v11/v14/v15 那句）；
 *   升级后由 `workHistoryService.rebuild()` 在启动链路里建一次（批次 C）。
 *   不进备份（沿用 v9~v14 口径）：它是纯派生数据，换机后由那台机器自己的事实表算出来才可信。
 *   回滚方式：`git revert` 后 v15 及以下客户端忽略多出的 store，历史页退回「一条 = 一个源条目」
 *   的老口径（读的直接是 `history`，不会读到脏数据）；装过 v16 的设备装回 v15 包同样走
 *   `E_VERSION_UNSUPPORTED`（db/index.ts 刻意不删库），需清应用数据才能降级。
 * - v17（2026-12-10，BK-02）：新增 `relinkItems` store（备份恢复出的本地域暂存行，主键 =
 *   `stableId('ri', sessionId, kind, portableKey)`，索引 `by-session` / `by-root`）。纯新增 store，
 *   迁移内不回填：这表的内容只在「导入一份带 `localLibrary` 节点的备份」时产生（同版本
 *   `BACKUP_SCHEMA_VERSION` 6→7）。本地域正式表（`localRoots` ~ `playbackProgress`）依旧
 *   不进备份——恢复时先落这张暂存表（只存便携根序号 / fileKey / workKey），等用户在新机器上
 *   授权目录、扫完索引，由 `backupRelinkService` 按「相对路径 → 指纹 → size+mtime → 手动」
 *   四级匹配出本机 id，才写进正式表。
 *   回滚方式：`git revert` 后 v16 及以下客户端忽略多出的 store，导入退回「本地域不进备份」的
 *   老口径；装过 v17 的设备装回 v16 包同样走 `E_VERSION_UNSUPPORTED`（db/index.ts 刻意不删库），
 *   需清应用数据才能降级。
 * - v18（2026-12-10，IM-04 批次 B）：新增 `localScanIssues` store（扫描逐条证据：扩展名跳过
 *   的文件、读失败的目录），主键 = `stableId('lsi', rootId, kind, relativePath)`，只建
 *   `by-root`。纯新增 store，迁移内不回填也不新建扫描：证据只有「真扫一遍」才产得出，
 *   升级当场既没有轮次也没有失败样本，老库升完仍是「本轮没记下逐条证据」，报告退回计数口径。
 *   不进备份（沿用 v9~v14/v16 口径）：整表可由重扫重建，且 `relativePath` 换机后本就对不上。
 *   回滚方式：`git revert` 后 v17 及以下客户端忽略多出的 store，修复队列退回批次 A 的
 *   「知道有几条、不知道是哪条」；装过 v18 的设备装回 v17 包走 `E_VERSION_UNSUPPORTED`
 *   （db/index.ts 刻意不删库），需清应用数据才能降级。
 * - v19（2026-12-11，HI-02）：新增 `collections` / `collectionItems` 两张 store（片单本体 +
 *   条目，主键分别 = `stableId('col', ...)` / `stableId('colitem', collectionId, 作品键)`，
 *   索引 `by-updated` 与 `[collectionId, sortOrder]`）。纯新增 store，迁移内**不回填**：
 *   片单是用户在界面上建出来的，versionchange 窗口里既没有片单也没有可归拢的对象——
 *   「把收藏自动变成一张片单」看着贴心，实际是拿一批按源条目散着的行去猜用户的意图，
 *   猜错了那张单就再也删不干净（同 v7/v8/v12/v13 的口径）。
 *   **进备份**（`BACKUP_SCHEMA_VERSION` 7→8）：这是本仓第一张随备份进出的用户手工本地域表。
 *   条目绑的是根标题（可移植），只有 `nav` 里的本机 id 不可移植，那部分走 BK-02 的暂存重关联，
 *   匹配不上就整条留着标 `pendingRelink`，不当丢弃（决策 D5）。
 *   回滚方式：`git revert` 后 v18 及以下客户端忽略多出的 store，片单入口整块消失，收藏/历史
 *   照旧（读的直接是既有表，不会读到脏数据）。备份那一头**不兼容**：`normalizeBackupFile`
 *   对 `schemaVersion > BACKUP_SCHEMA_VERSION` 直接抛 `E_VERSION_UNSUPPORTED`（不是忽略节点），
 *   所以回滚后老客户端连这份 v8 备份整体都导不进来——要回滚得连备份一起回，别指望
 *   「老 App 导新备份只是少了片单」；装过 v19 的设备装回 v18 包同样走 `E_VERSION_UNSUPPORTED`
 *   （db/index.ts 刻意不删库），需清应用数据才能降级。
 * - v20（2026-12-21，E6/C3）：新增 `posterCache` store（网络封面的字节缓存，主键 = 归一化后的
 *   封面 URL，索引 `by-seen` = 最近一次被界面命中的时刻）。纯新增 store，迁移内**不回填**：
 *   缓存行只能由真实取到字节那一刻产生，versionchange 窗口里既没有网络也没有图。
 *   主键用 URL 原文而不是哈希（对计划「归一化哈希为键」的偏离，在案）：WebCrypto 在非安全
 *   上下文不可用，而哈希撞车在这张表上的表现是「A 片显示 B 片的封面」且永久错档；键里留着
 *   host+path 还能在日志里直接看出哪张图没进缓存。归一化本身照计划做（洗掉签名/时效参数）。
 *   **不进备份**，不升 `BACKUP_SCHEMA_VERSION`（沿用 v11/v16/v18 口径）：整表是可再生缓存，
 *   换设备重看一遍就回来了，把几百张位图塞进备份包只会让导出变慢、且备份里全是指向别的
 *   站点死链的键。
 *   回滚方式：`git revert` 后 v19 及以下客户端忽略多出的 store，封面退回「只有内存 blob」的
 *   既有行为，既不读也不写这张表；装过 v20 的设备装回 v19 包走 `E_VERSION_UNSUPPORTED`
 *   （db/index.ts 刻意不删库），需清应用数据才能降级。
 * - v21（2026-12-22，F04）：新增 `offlinePlans` store（智能离线片单台账，主键 = 片单 id，
 *   索引 `by-created` = 生成时刻）。一行只装「用户填的预算 + 选中的集 + 关联批次 id」，
 *   进度与体积不落库——读的时候按 `batchIds` 现查 `downloads` 推导（同 HI-02 片单对条目
 *   「不存第二份真相」的口径）。纯新增 store，迁移内**不回填**：片单是「用户点过生成」的
 *   产物，回填等于凭空替用户建一批他没确认过的下载意图。**不进备份**（不升
 *   `BACKUP_SCHEMA_VERSION`）：行里全是本机 id，换机搬过去会指向别的东西，重生成一遍比搬
 *   台账更正确。回滚方式：`git revert` 后 v20 及以下客户端忽略多出的 store，片单入口整块
 *   消失、已建任务不受影响；装过 v21 的设备装回 v20 包走 `E_VERSION_UNSUPPORTED`
 *   （db/index.ts 刻意不删库），需清应用数据才能降级。
 * - v22（2026-12-22，F01）：新增 `updateRadar` store（更新雷达台账，主键 = 作品键，
 *   索引 `by-next-check` = 下一次该查的时刻）。一行只装「这部追到第几集 + 上次检查的结论 +
 *   三个开关」，集数读数由聚合现查写入，不镜像任何下载或播放状态。纯新增 store，迁移内
 *   **不回填**：追更只能由用户点「追这部剧」建出来，收藏与历史都不算追更（那是「我会回来看
 *   有没有新集」这个明确动作，不能从「看过」推断）。**不进备份**（不升
 *   `BACKUP_SCHEMA_VERSION`）：行里是 mediaId / sourceIds / 事件上的 batchId 这些本机 id，
 *   换机搬过去会指向别的东西，而「追这部剧」靠片名 + 年份在另一台机器上点一次就重建了。
 *   回滚方式：`git revert` 后 v21 及以下客户端忽略多出的 store，雷达页与详情页入口整块消失，
 *   已入队的自动下载任务不受影响；装过 v22 的设备装回 v21 包走 `E_VERSION_UNSUPPORTED`
 *   （db/index.ts 刻意不删库），需清应用数据才能降级。
 */
import type { IDBPDatabase, IDBPTransaction } from 'idb';

import type { CinemaDB, EpgSourceRecord, StoreName } from '@/db/schema';
import { BUILTIN_EPG_SOURCE_ID, EPG_DEFAULT_ENDPOINT } from '@/shared/constants';

export function upgrade(
  db: IDBPDatabase<CinemaDB>,
  oldVersion: number,
  _newVersion: number,
  tx: IDBPTransaction<CinemaDB, StoreName[], 'versionchange'>,
): void {
  if (oldVersion < 1) {
    /* ---------- sources ---------- */
    const sources = db.createObjectStore('sources', { keyPath: 'id' });
    sources.createIndex('by-sort', 'sort');
    sources.createIndex('by-type', 'type');
    sources.createIndex('by-enabled', 'enabled');
    sources.createIndex('by-key', 'key', { unique: true });

    /* ---------- media ---------- */
    const media = db.createObjectStore('media', { keyPath: 'id' });
    media.createIndex('by-source', 'sourceId');
    media.createIndex('by-source-updated', ['sourceId', 'updatedAt']);
    media.createIndex('by-title', 'titleLower');
    media.createIndex('by-type', 'type');
    media.createIndex('by-demo', 'isDemo');
    media.createIndex('by-cached', 'cachedAt');

    /* ---------- lines ---------- */
    const lines = db.createObjectStore('lines', { keyPath: 'id' });
    lines.createIndex('by-media', 'mediaId');
    lines.createIndex('by-source', 'sourceId');

    /* ---------- episodes ---------- */
    const episodes = db.createObjectStore('episodes', { keyPath: 'id' });
    episodes.createIndex('by-media', 'mediaId');
    episodes.createIndex('by-media-number', ['mediaId', 'number']);
    episodes.createIndex('by-line', 'lineId');
    episodes.createIndex('by-source', 'sourceId');

    /* ---------- categories ---------- */
    const categories = db.createObjectStore('categories', { keyPath: 'id' });
    categories.createIndex('by-source', 'sourceId');
    categories.createIndex('by-source-order', ['sourceId', 'order']);

    /* ---------- history ---------- */
    const history = db.createObjectStore('history', { keyPath: 'id' });
    history.createIndex('by-updated', 'updatedAt');
    history.createIndex('by-source', 'sourceId');

    /* ---------- favorites ---------- */
    const favorites = db.createObjectStore('favorites', { keyPath: 'id' });
    favorites.createIndex('by-created', 'createdAt');
    favorites.createIndex('by-source', 'sourceId');

    /* ---------- downloads ---------- */
    const downloads = db.createObjectStore('downloads', { keyPath: 'id' });
    downloads.createIndex('by-status', 'status');
    downloads.createIndex('by-media', ['mediaId', 'episodeId']);
    downloads.createIndex('by-created', 'createdAt');
    downloads.createIndex('by-priority', 'priority');

    /* ---------- blobs / kv ---------- */
    db.createObjectStore('blobs', { keyPath: 'key' });
    db.createObjectStore('kv', { keyPath: 'key' });
  }
  if (oldVersion < 2) {
    const lives = db.createObjectStore('lives', { keyPath: 'id' });
    lives.createIndex('by-created', 'createdAt');
  }
  // v3（2026-10-25，CHG-22/23）：danmakuCache / epgCache。纯缓存 store（TTL 自清理），
  // 无既有数据迁移；回滚 = 客户端降级到 v2 时忽略多出的 store。
  if (oldVersion < 3) {
    db.createObjectStore('danmakuCache', { keyPath: 'key' });
    db.createObjectStore('epgCache', { keyPath: 'key' });
  }
  // v4（2026-11-06，EXT-06）：多 EPG 源 / 频道偏好 / 节目提醒。
  if (oldVersion < 4) {
    const epgSources = db.createObjectStore('epgSources', { keyPath: 'id' });
    epgSources.createIndex('by-priority', 'priority');
    // boolean 不是合法 IDB 键：占位索引，过滤在内存完成（同 v1 by-enabled）
    epgSources.createIndex('by-enabled', 'enabled');

    const prefs = db.createObjectStore('channelPrefs', { keyPath: 'liveSourceId' });
    prefs.createIndex('by-updated', 'updatedAt');

    const reminders = db.createObjectStore('reminders', { keyPath: 'id' });
    reminders.createIndex('by-notifyAt', 'notifyAt');
    reminders.createIndex('by-channel', 'channelKey');
    reminders.createIndex('by-state', 'state');

    // epgCache 键空间 v1(`ch:date`) → v2(`epgv2:src:chKey:date`)：纯缓存，直接清空
    if (oldVersion >= 3) {
      tx.objectStore('epgCache').clear();
    }

    // 内置默认源（不可删除）
    const now = Date.now();
    const builtin: EpgSourceRecord = {
      id: BUILTIN_EPG_SOURCE_ID,
      name: '内置默认源',
      endpoint: EPG_DEFAULT_ENDPOINT,
      protocol: 'auto',
      matchMode: 'auto',
      priority: 1,
      enabled: true,
      builtin: true,
      lastProbeAt: null,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    };
    tx.objectStore('epgSources').put(builtin);
  }
  // v5：history.by-media（详情自愈按 mediaId 查历史，避免全表读）
  if (oldVersion < 5) {
    tx.objectStore('history').createIndex('by-media', 'mediaId');
  }
  // v6（OPT-10）：缓存表按 fetchedAt 建索引，LRU 淘汰/过期清扫不再需要把整表读进内存
  if (oldVersion < 6) {
    tx.objectStore('danmakuCache').createIndex('by-fetched', 'fetchedAt');
    tx.objectStore('epgCache').createIndex('by-fetched', 'fetchedAt');
  }
  // v7（P1-2）：subscriptions（订阅实体）。纯新增 store，不动任何既有数据；
  // 老库里的订阅不在这里补建——升级窗口里读不到业务数据（没有源可读），
  // 由 `subscriptionLifecycleService.summarize()` 首次聚合时按 `Source.subscriptionId` 懒式补。
  if (oldVersion < 7) {
    db.createObjectStore('subscriptions', { keyPath: 'id' });
  }
  // v8（B-06 改版）：skipMarks。纯新增 store，不碰任何既有数据；
  // 老的 `skipmark:<mediaId>` kv 行留在原处（降级仍读得到），搬表由启动迁移负责——
  // versionchange 窗口里读不到业务数据（同 v7 的说明），也没有 media 标题可解析作品身份。
  if (oldVersion < 8) {
    const skipMarks = db.createObjectStore('skipMarks', { keyPath: 'id' });
    skipMarks.createIndex('by-show', ['showKey', 'episodeNumber']);
    skipMarks.createIndex('by-updated', 'updatedAt');
  }
  // v9（IM-01）：localRoots（本地目录根 + 权限状态）。纯新增 store，不碰任何既有数据；
  // 根记录是「这台设备上的一次授权」，升级窗口里既没有目录可枚举，也不该凭 `downloads`
  // 表反推出一个根（下载片库仍以 downloads 为唯一真相，见 IM-01 决策 U5）。
  // 不建索引：根数量上限 LOCAL_ROOT_MAX_COUNT=10（同 v7 subscriptions 的口径），
  // 启动复核与面板列表都是全表读 + 内存排序，索引只会多一份要迁移的东西。
  if (oldVersion < 9) {
    db.createObjectStore('localRoots', { keyPath: 'id' });
  }
  // v10（IM-02）：scanRuns（扫描台账）+ localFiles（本地文件索引）。纯新增 store，不碰既有数据。
  // `by-root-path` 不建 unique：SAF 同名/大小写差异下路径不保证唯一，唯一索引会让一批枚举
  // 写入直接 ConstraintError 中断（见 schema.ts 的说明）。`localFiles` 是可整体重建的派生数据，
  // 删表重扫即可，因此不进备份（决策 V4，沿用 U2 的口径）。
  // 回滚方式：`git revert` 后 v9 及以下客户端忽略多出的 store；但**装过 v10 的设备再装 v9 包**
  // 会走 `E_VERSION_UNSUPPORTED`（db/index.ts 刻意不 deleteDatabase），需要清应用数据才能降级。
  if (oldVersion < 10) {
    const scanRuns = db.createObjectStore('scanRuns', { keyPath: 'id' });
    scanRuns.createIndex('by-root', 'rootId');
    const localFiles = db.createObjectStore('localFiles', { keyPath: 'id' });
    localFiles.createIndex('by-root', 'rootId');
    localFiles.createIndex('by-root-path', ['rootId', 'relativePath']);
  }
  // v11（HM-02B）：localWorks（本地作品投影）。纯新增 store，**迁移内不回填任何数据**——
  // versionchange 窗口里读不到业务数据（同 v7/v9 的说明），且投影的资格闸门是「一轮干净扫描」，
  // 升级当场既没有轮次也没有代次可比，回填等于凭空造一批不可信的「作品」。
  // 首装/升级后由 `localWorkProjectionService` 的冷启动 pending 自动补建（批次 B）。
  // 不进备份（沿用 v9/v10 决策口径）：派生数据，重建即可；`workId` 的目录语义按决策 X1 保持不变，
  // 用户数据一律不按它存（确认另在 v12 `localParseOverrides`，按 `fileId`）。
  // 回滚方式：`git revert` 后 v10 及以下客户端忽略多出的 store；装过 v11 的设备装回 v10 包
  // 会走 `E_VERSION_UNSUPPORTED`（db/index.ts 刻意不 deleteDatabase），需清应用数据才能降级。
  if (oldVersion < 11) {
    const localWorks = db.createObjectStore('localWorks', { keyPath: 'workId' });
    localWorks.createIndex('by-root', 'rootId');
  }
  // v12（MD-01）：localParseOverrides（用户确认）。纯新增 store，不碰既有数据，迁移内不回填——
  // 确认这个动作只能由人在界面上做出，versionchange 窗口里没有可确认的对象（同 v7/v9 的说明）。
  // 按 `fileId` 而不是 `workId` 存（决策 X4）：`localWorks` 是整根可重建的派生投影，把用户的话
  // 绑在一个随时会被删表重写的键上，下一轮扫描就会把它冲掉——那正是「已确认结果不被下一次扫描覆盖」
  // 这条验收标准要防的事。`by-root` 供重建前预载与移除根时清账。
  // 不进备份：`fileId` 随机生成，换机重扫必然换值，搬过去指不到任何文件（本域不升 `BACKUP_SCHEMA_VERSION`）。
  if (oldVersion < 12) {
    const overrides = db.createObjectStore('localParseOverrides', { keyPath: 'fileId' });
    overrides.createIndex('by-root', 'rootId');
  }
  // v13（MD-03）：localPosterOverrides（用户为某部作品指定的封面图）。纯新增 store，不碰既有数据，
  // 迁移内不回填——「换封面」是用户在面板里点出来的动作，versionchange 窗口里没有可点的界面（同 v12）。
  // 主键同样是 `fileId`（挑中的那张图）而不是 `workId`：`localWorks` 是整根删表重写的派生投影，
  // 把用户的话绑在派生键上，下一轮扫描就把它冲掉了（决策 X4 的同一条理由，沿用 v12 的口径）。
  // 「一个目录只留一条」由服务层负责（`localPosterService.set` 写新清旧，同一事务），
  // 不在库里加唯一索引：`dirPath` 不是合法键路径，而 IndexedDB 也没有「按属性唯一」这种约束。
  // 不进备份（同 v12）：`fileId` 由 `newId()` 随机生成，换机重扫必然换值，搬过去指不到任何文件；
  // 本域不升 `BACKUP_SCHEMA_VERSION`。
  // 回滚方式：`git revert` 后 v12 及以下客户端忽略多出的 store，封面退回纯推断口径（不会读到脏数据）；
  // 装过 v13 的设备装回 v12 包走 `E_VERSION_UNSUPPORTED`（db/index.ts 刻意不删库），需清应用数据才能降级。
  if (oldVersion < 13) {
    const posters = db.createObjectStore('localPosterOverrides', { keyPath: 'fileId' });
    posters.createIndex('by-root', 'rootId');
  }
  // v14（MD-02）：workMetadata（目录级 NFO 元数据 + 字段级出处）。纯新增 store，不碰既有数据，
  // 迁移内也不回填——元数据要「一轮干净走完的扫描」＋一次桥读取才产得出，升级当场两者都没有
  // （同 v11 那句）。不建 by-year/by-kind 索引：升级规则 1 禁止删既有索引，而这两个维度当前
  // 只在 ≤ LOCAL_METADATA_SCAN_CAP 行内存 join + 排序，索引收益为零、迁移债是永久的。
  // 不进备份：全部可由设备上的 .nfo 重算（沿用 v9/v10/v11/v12/v13 口径）。
  // 回滚方式：git revert 后 v13 及以下客户端忽略多出的 store；装过 v14 的设备装回 v13 包
  // 会走 E_VERSION_UNSUPPORTED（db/index.ts 刻意不 deleteDatabase），需清应用数据才能降级。
  if (oldVersion < 14) {
    const workMetadata = db.createObjectStore('workMetadata', { keyPath: 'workId' });
    workMetadata.createIndex('by-root', 'rootId');
  }
  // v15（PL-02）：playbackProgress（逐集逐文件版本进度）。纯新增 store，不碰既有数据，迁移内
  // 也不回填——旧 `history` 的投影是业务读，versionchange 窗口里做不了（同 v8/v11/v14 那句），
  // 由 `playbackProgressService.projectFromHistory()` 在启动后幂等补建（只补不覆盖）。
  // 主键是版本键而不是文档里的 workId 四元组（决策 U1/U2）：`localWorks.workId` 是整根可重建的
  // 派生投影，schema 明令不许被用户数据引用；下载与在线链路也没有 fileId。
  // `by-root` 供 `purgeRoot` 清账（决策 V1），非本地行的 `rootId` 写 `''` 而不是 null：
  // null 不是合法索引键，那样整批非本地行会静默漏出索引（决策 U4）。
  // 备份只收 `origin = 'web'` 的行（决策 V4）：fileId / taskId 换机不可重放；
  // `BACKUP_SCHEMA_VERSION` 因本域 5→6（v12/v13 那两处「未因本域升版」说的就是这种区别）。
  // 回滚方式：git revert 后 v14 及以下客户端忽略多出的 store，续播退回 history 那一条；
  // 装过 v15 的设备装回 v14 包走 E_VERSION_UNSUPPORTED（db/index.ts 刻意不删库），需清应用数据才能降级。
  if (oldVersion < 15) {
    const progress = db.createObjectStore('playbackProgress', { keyPath: 'id' });
    progress.createIndex('by-show-episode', ['showKey', 'episodeNumber']);
    progress.createIndex('by-updated', 'updatedAt');
    progress.createIndex('by-root', 'rootId');
  }
  // v16（HI-01）：workHistory（作品级观看记录投影）。纯新增 store，只建 `by-updated`
  // （历史页分组 + 超限淘汰同一个口子），迁移内不回填——投影是业务读的产物，
  // versionchange 窗口里做不了（同 v8/v11/v14/v15 那句），由 `workHistoryService.rebuild()`
  // 在启动链路里建。不进备份：整表可算，搬过去只会把另一台机器的看过记录当成这里的实况。
  // 回滚方式：git revert 后 v15 及以下客户端忽略多出的 store，历史页退回读 `history` 的老口径；
  // 装过 v16 的设备装回 v15 包走 E_VERSION_UNSUPPORTED（db/index.ts 刻意不删库），需清应用数据才能降级。
  if (oldVersion < 16) {
    const workHistory = db.createObjectStore('workHistory', { keyPath: 'id' });
    workHistory.createIndex('by-updated', 'updatedAt');
  }
  // v17（BK-02）：relinkItems（备份恢复出的本地域暂存行）。纯新增 store，迁移内**不回填**——
  // 老设备没有待重关联的东西，这表天生从「导入一份带 localLibrary 的备份」那一刻开始有内容。
  // 为什么需要这张表：`localFiles` / `playbackProgress` 的主键全是本机身份（fileId 随机、
  // rootId 由 uri 派生），恢复当场用户还没授权目录，正式表里的行无处可落；直接插就是
  // 一批永远 join 不上的死行，还会被投影、备份统计和「仅看可用」筛选当成真的。
  // 两个索引各有消费面（报告页按会话取、purgeRoot 按本机根清账），`match` 不建索引：
  // 低基数标记配不上「建了删不掉」的永久债（规则 1），报告要的分组是在会话那批行里现数。
  // 回滚方式：git revert 后 v16 及以下客户端忽略多出的 store，导入退回「本地域不进备份」的
  // 老口径（v6 备份本来就没有 `localLibrary` 节点）；装过 v17 的设备装回 v16 包走
  // E_VERSION_UNSUPPORTED（db/index.ts 刻意不删库），需清应用数据才能降级。
  if (oldVersion < 17) {
    const relink = db.createObjectStore('relinkItems', { keyPath: 'id' });
    relink.createIndex('by-session', 'sessionId');
    relink.createIndex('by-root', 'rootId');
  }
  // v18（IM-04 批次 B）：localScanIssues（扫描逐条证据）。纯新增 store，只建 `by-root`。
  // 迁移内既不回填也不触发扫描：证据是「扫的时候真撞到一个问题」才有的东西，升级当场两样都没有。
  // 主键不含 runId 是刻意的：续扫会换一轮 id，把 runId 钉进键里，续扫前攒下的那批证据就成了
  // 没人查的孤儿行，而它记录的失败还是真的（同一路径再撞一次只是覆盖写）。
  // 不进备份：整表可由重扫重算，`relativePath` 换机后指向别的内容，宁缺毋滥。
  // 回滚方式：git revert 后 v17 及以下客户端忽略多出的 store，报告退回计数口径；
  // 装过 v18 的设备装回 v17 包走 E_VERSION_UNSUPPORTED（db/index.ts 刻意不删库），需清应用数据才能降级。
  if (oldVersion < 18) {
    const issues = db.createObjectStore('localScanIssues', { keyPath: 'id' });
    issues.createIndex('by-root', 'rootId');
  }
  // v19（HI-02）：collections / collectionItems（片单本体 + 条目）。纯新增 store，迁移内**不回填**：
  // 片单只能由用户在界面上建出来，老库没有「待归拢的片单」这种东西。把收藏自动转成一张片单
  // 看着省事，实际是按源条目散行猜用户意图——收藏一条 `sourceId:mediaId`，同一部作品在三个源
  // 上就是三条，照搬进片单会把「跨源同作品只出现一个主条目」这条要求当场实现反。
  // `collections` 只建 `by-updated`（列表按最近使用排序 + 条目写入刷新父行同一个口子）；
  // `collectionItems` 只建 `[collectionId, sortOrder]` 复合（唯一的列表读法，删单级联清行也走它）：
  // 「这个作品进了哪些片单」在 ≤COLLECTION_ITEMS_MAX 行里现数，不建 by-root——根标题会被手动
  // 合并边改写，按它建索引等于把一批迟早对不上的键焊进库里（升级规则 1：索引建了删不掉）。
  // 进备份（BACKUP_SCHEMA_VERSION 7→8）：条目本体绑根标题可移植，只有 nav 里的本机 id 不可移植，
  // 那部分进 BK-02 的暂存重关联，匹配不上留 pendingRelink 标记，不丢条目。
  // 回滚方式：git revert 后 v18 及以下客户端忽略多出的 store，片单入口整块消失；老客户端导
  // v8 备份会整体被 E_VERSION_UNSUPPORTED 挡下（normalizeBackupFile 是拒绝不是忽略节点），
  // 要回滚得连备份一起回；装过 v19 的设备装回 v18 包走 E_VERSION_UNSUPPORTED
  // （db/index.ts 刻意不删库），需清应用数据才能降级。
  if (oldVersion < 19) {
    const collections = db.createObjectStore('collections', { keyPath: 'id' });
    collections.createIndex('by-updated', 'updatedAt');
    const collectionItems = db.createObjectStore('collectionItems', { keyPath: 'id' });
    collectionItems.createIndex('by-collection', ['collectionId', 'sortOrder']);
  }

  // v20（E6/C3）：posterCache（网络封面的字节缓存）。纯新增 store，只建 `by-seen`。
  // 主键是归一化 URL 而不是自造 id：同一张图在卡片/详情/历史里是不同尺寸的 URL，归一化后
  // 必须撞到同一行才算缓存命中，而「撞到同一行」这件事只有键本身能保证（加唯一索引做不到——
  // 索引不阻止写入，只报错）。`by-seen` 是这张表唯一的批量读法（LRU 淘汰按最久未见走），
  // 新建 store 才敢带索引：存量行全都由新代码写入，必然含 `lastSeenAt`，不存在
  // 「给既有 store 补索引把老行漏在索引外」那个坑（v5/v6 之所以只敢给已有字段建）。
  // 不回填：缓存行只能来自真实取到的字节。
  // 回滚方式：git revert 后 v19 及以下客户端忽略多出的 store，封面退回只走内存 blob；
  // 装过 v20 的设备装回 v19 包走 E_VERSION_UNSUPPORTED（db/index.ts 刻意不删库）。
  if (oldVersion < 20) {
    const posterCache = db.createObjectStore('posterCache', { keyPath: 'url' });
    posterCache.createIndex('by-seen', 'lastSeenAt');
  }

  // v21（F04）：offlinePlans（智能离线片单台账）。纯新增 store，只建 `by-created`。
  // 一张片单是「出发前排好的下载计划」，不是下载任务：进度、体积、成败一律由 `batchIds`
  // 反查 `downloads` 现算，表里只留本机身份（mediaId / episodeIds / batchIds）与用户填的预算。
  // 只建 `by-created`：台账页唯一的批量读法是「最近生成的排前面」，而「这一部有没有片单」
  // 在 ≤OFFLINE_PLAN_MAX_PLANS 行里现扫比多一个删不掉的索引便宜（升级规则 1：索引建了删不掉）。
  // 不回填：片单只能由用户点「生成片单」建出来，老库里没有「等着被转正的离线计划」——
  // 回填等于凭空替用户创建了一批他没确认过的下载意图。
  // 不进备份：行里全是本机 id，换机搬过去会指向别的东西，重生成一遍比搬台账更正确。
  // 回滚方式：git revert 后 v20 及以下客户端忽略多出的 store，片单入口整块消失，已建任务不受影响；
  // 装过 v21 的设备装回 v20 包走 E_VERSION_UNSUPPORTED（db/index.ts 刻意不删库），需清应用数据才能降级。
  if (oldVersion < 21) {
    const offlinePlans = db.createObjectStore('offlinePlans', { keyPath: 'id' });
    offlinePlans.createIndex('by-created', 'createdAt');
  }

  // v22（F01）：updateRadar（更新雷达台账）。纯新增 store，只建 `by-next-check`。
  // 一部剧一行，主键就是作品键（`workKeyOf` 与片单/观看投影同一套身份口径）——同键覆盖
  // 天然就是「就地推进读数」，不需要再造一个 synthetic id 然后靠索引去重。
  // 只建 `by-next-check`：检查轮次唯一的批量读法是「到点的先查」（upperBound 游标），
  // 而 title / mediaId 的反查在 ≤RADAR_MAX_WORKS 行里现扫比多一个删不掉的索引便宜
  // （升级规则 1：索引建了删不掉）。
  // 不回填：追更是用户点出来的动作，收藏与历史都不是它——从「看过」推「会回来看新集」
  // 等于凭空替用户挂上一批他从未同意的后台请求。
  // 不进备份：行里全是本机 id（mediaId / sourceIds / events[].batchId），换机搬过去会指向
  // 别的东西；重追一遍比搬台账更正确。
  // 回滚方式：git revert 后 v21 及以下客户端忽略多出的 store，雷达页与追更入口整块消失；
  // 装过 v22 的设备装回 v21 包走 E_VERSION_UNSUPPORTED（db/index.ts 刻意不删库），需清应用数据才能降级。
  if (oldVersion < 22) {
    const updateRadar = db.createObjectStore('updateRadar', { keyPath: 'workKey' });
    updateRadar.createIndex('by-next-check', 'nextCheckAt');
  }
}
