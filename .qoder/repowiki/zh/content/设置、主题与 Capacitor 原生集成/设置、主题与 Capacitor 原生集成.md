# 设置、主题与 Capacitor 原生集成

<cite>
**本文引用的文件**
- [settingsStore.ts](file://src/stores/settingsStore.ts)
- [settingsService.ts](file://src/services/settingsService.ts)
- [uiStore.ts](file://src/stores/uiStore.ts)
- [useTheme.ts](file://src/composables/useTheme.ts)
- [useBackButton.ts](file://src/composables/useBackButton.ts)
- [useEdgeBackSwipe.ts](file://src/composables/useEdgeBackSwipe.ts)
- [useToast.ts](file://src/composables/useToast.ts)
- [useOnlineStatus.ts](file://src/composables/useOnlineStatus.ts)
- [appLifecycle.ts](file://src/native/appLifecycle.ts)
- [castPlugin.ts](file://src/native/castPlugin.ts)
- [exoPlayerPlugin.ts](file://src/native/exoPlayerPlugin.ts)
- [network.ts](file://src/native/network.ts)
- [notificationScheduler.ts](file://src/native/notificationScheduler.ts)
- [updatePlugin.ts](file://src/native/updatePlugin.ts)
- [localFs.ts](file://src/native/localFs.ts)
- [netdiskPlugin.ts](file://src/native/netdiskPlugin.ts)
- [netdiskConfig.ts](file://src/services/netdiskConfig.ts)
- [NetdiskSettingsView.vue](file://src/views/NetdiskSettingsView.vue)
- [MainActivity.java](file://android/app/src/main/java/com/qoder/cinema/MainActivity.java)
- [LocalRootsPlugin.java](file://android/app/src/main/java/com/qoder/cinema/LocalRootsPlugin.java)
- [sourceService.ts](file://src/services/sourceService.ts)
- [backupService.ts](file://src/services/backupService.ts)
- [downloadService.ts](file://src/services/downloadService.ts)
- [CrashPane.vue](file://src/components/log/CrashPane.vue)
- [LogsView.vue](file://src/views/LogsView.vue)
- [redact.ts](file://src/shared/redact.ts)
- [kvKeys.ts](file://src/db/kvKeys.ts)
- [aliasService.ts](file://src/services/aliasService.ts)
- [channelPrefsService.ts](file://src/services/channelPrefsService.ts)
- [layerBoundaries.spec.ts](file://tests/arch/layerBoundaries.spec.ts)
- [capacitor.config.ts](file://capacitor.config.ts)
</cite>

## 目录

1. [引言](#引言)
2. [项目结构定位](#项目结构定位)
3. [KV 键登记集中化：B10 分层守卫](#kv-键登记集中化b10-分层守卫)
4. [设置持久化层：settingsStore 与 settingsService](#设置持久化层settingsstore-与-settingservice)
5. [主题系统：useTheme](#主题系统usetheme)
6. [移动端交互 Composable](#移动端交互-composable)
7. [网盘 Cookie 边界管理](#网盘-cookie-边界管理)
8. [本地目录根桥：IM-01 LocalRootsPlugin](#本地目录根桥im-01-localrootsplugin)
9. [日志与崩溃记录](#日志与崩溃记录)
10. [Capacitor 原生封装与桥接](#capacitor-原生封装与桥接)
11. [WebView、Android 能力与安全边界](#webviewandroid-能力与安全边界)
12. [配置示例与排障清单](#配置示例与排障清单)
13. [性能与健壮性说明](#性能与健壮性说明)
14. [总结](#总结)

## 引言

本文件聚焦 PeanutMov 的 Android 原生集成面，围绕以下职责展开：

| 维度 | 责任 |
| --- | --- |
| KV 键集中化管理 | `src/db/kvKeys.ts` 作为本地 KV 字面量的唯一来源，并通过 `BACKUP_KV_EXACT_KEYS` / `BACKUP_KV_PREFIXES` 派生备份白名单；`tests/arch/layerBoundaries.spec.ts` 用扫描规则把读写限制在登记表和 `@/shared/constants`。 |
| 设置持久化 | 播放、下载、弹幕、网盘、备份、通用偏好通过 `settingsStore` + `settingsService` 写回 `app-settings`，并由登记表把 schema 契约和迁移快照做集合级校验。 |
| 主题与可访问性 | `useTheme` 支持深色、浅色、跟随系统主题，并处理切换闪烁与系统主题监听。 |
| 移动端交互 | `useBackButton`、`useEdgeBackSwipe`、`useToast`、`useOnlineStatus` 统一返回键、侧滑、提示和在线状态体验。 |
| 网盘 Cookie 边界 | `src/native/netdiskPlugin.ts` 暴露 write / read / backup / restore / delete 五类操作，将明文登录态写入 `jar` 约定路径 `/sdcard/TVBox/`，并在应用私有目录维护备份；退出登录由统一入口删除两侧副本并复位相关爬虫源健康标记。 |
| 本地目录根桥 | IM-01 批次 B 新增 `LocalRootsPlugin`（SAF tree）提供 `capability/pickRoot/listPersisted/probe/requestAccess/release` 六个方法；前端契约见 `src/native/localFs.ts`。 |
| 日志与崩溃 | `LogsView` 提供运行日志查看与导出；`CrashPane` 以脱敏日志分享崩溃证据。 |
| 原生桥接 | 应用生命周期、网络状态、投屏、ExoPlayer、通知排期、自动更新等由 Web 逻辑通过 Capacitor 插件调用原生实现。 |

## 项目结构定位

需要关注的代码分布在六层，其中数据层通过 `src/db/kvKeys.ts` 被表现层和服务层统一依赖，而网盘凭据、本地目录根、以及 WebView 之外的其他原生能力则由不同 Capacitor 插件分别抽象：

```mermaid
graph TB
    UI["界面组件<br/>SettingsView / PlayerView / LogsView / NetdiskSettingsView / CrashPane"] --> Stores["Pinia Store<br/>settingsStore / uiStore"]
    Stores --> Services["业务服务层<br/>settingsService / aliasService / channelPrefsService / backupService / netdiskConfig / sourceService"]
    Services --> KVReg["KV 键登记集中层<br/>db/kvKeys.ts"]
    Services --> Netdisk["网盘凭据工具<br/>services/netdiskConfig.ts"]
    Netdisk --> NetdiskPlugin["原生桥接<br/>native/netdiskPlugin.ts"]
    NetdiskPlugin --> AndroidNetdisk["Android 原生 Netdisk 插件"]
    Services --> LocalRootsBridge["本地目录根桥<br/>native/localFs.ts"]
    LocalRootsBridge --> AndroidLocalRoots["Android SAF LocalRootsPlugin"]
    Services --> Composables["组合式函数<br/>useTheme / useBackButton / useEdgeBackSwipe / useToast"]
    Composables --> NativeBridge["其他原生桥接<br/>appLifecycle / castPlugin / exoPlayerPlugin / network / notificationScheduler / updatePlugin"]
    NativeBridge --> Capacitor["@capacitor/* 插件"]
    TestGuard["分层边界守卫<br/>layerBoundaries.spec.ts"] --> KVReg
    TestGuard --> KVCall["kvRepo 键位与视图 import"]
```

**图表来源**
- [settingsStore.ts:18-159](file://src/stores/settingsStore.ts#L18-L159)
- [localFs.ts:13-67](file://src/native/localFs.ts#L13-L67)
- [netdiskPlugin.ts:22-100](file://src/native/netdiskPlugin.ts#L22-L100)
- [netdiskConfig.ts:1-92](file://src/services/netdiskConfig.ts#L1-L92)
- [NetdiskSettingsView.vue:184-195](file://src/views/NetdiskSettingsView.vue#L184-L195)
- [MainActivity.java:54-80](file://android/app/src/main/java/com/qoder/cinema/MainActivity.java#L54-L80)
- [LocalRootsPlugin.java:47-119](file://android/app/src/main/java/com/qoder/cinema/LocalRootsPlugin.java#L47-L119)
- [kvKeys.ts:1-60](file://src/db/kvKeys.ts#L1-L60)
- [layerBoundaries.spec.ts:1-45](file://tests/arch/layerBoundaries.spec.ts#L1-L45)

## KV 键登记集中化：B10 分层守卫

### 设计目标与现状

`src/db/kvKeys.ts` 是 B10 的主要产物，定位为“KV 键登记表”：所有本地键的字面量只在此页出现一次，已迁移到登记表，或由 `@/shared/constants` 中的 10 个历史键经 re-export 收口。

它同时承担三类角色：

| 角色 | 符号 | 用途 |
| --- | --- | --- |
| 常量登记 | `KV_KEY_*`、`KV_PREFIX_*` | 替换原先散落在各服务和视图里的裸字符串键名。 |
| 类型契约 | `KvSchema` | key → 落库形状；用于类型化查阅，而不是编译期闸门。 |
| 备份边界 | `BACKUP_KV_EXACT_KEYS`、`BACKUP_KV_PREFIXES`、`isBackupKvKey()` | 随用户导出的精确键与前缀族；凭据和备份自身元数据一律拒收。 |

登记表注释明确声明：

- 键字面量只在本页和冻结层出现；
- 备份白名单从登记表派生，且必须与迁移前的字面快照逐键等集；
- `KvSchema` 不是编译器闸门，防御式读取仍应 `kvRepo.get<unknown>(key)` 再 normalize；
- 本页对服务层只有 `import type` 依赖，构建期擦除。

### 键分类结构

当前登记表包含 **21 个精确键**和 **6 个前缀族**。

**21 个精确键**

| 类别 | 键名 | 数据来源 |
| --- | --- | --- |
| 通用与会话 | `app-settings`、`last-session`、`demo-seeded` | `settingsService`、`prewarmState` |
| 搜索与别名 | `search-aliases`、`live-catchup-probes` | `aliasService`、library catchup 探测 |
| 直播与频道 | `live-channel-favorites` | `channelPrefsService.listFavorites` / `setFavorites` |
| 健康指标 | `line-health-v1`、`source-search-fail-streak`、`source-empty-streak`、`source-health-streak`、`health-center-trend` | 线路健康、搜索失败统计、频道体检 |
| 直链时长 | `play-url-lifetime-v1` | 直链时效服务 |
| 成就与扩展 | `achievement-badges`、`spider_load_failures` | 成就徽章、爬虫加载失败台账 |
| 订阅生命周期 | `subscription-refresh-state`、`subscription-refresh-outcomes` | 订阅后台刷新状态与结果台账 |
| 导入与备份索引 | `import-records`、`backup-index`、`backup-pre-import` | 导入记录、云备份索引、导入前快照 |
| 凭据与密钥 | `backup-encryption-key` | 云备份加密 PBKDF2 派生密钥 |

**6 个前缀族**

| 前缀族 | 示例键 | 含义 |
| --- | --- | --- |
| `danmakuLikes:` | `danmakuLikes:{mediaId}#{episodeNumber}` | 弹幕点赞分桶；由 `danmakuLikeKeyOf(mediaId, episodeNumber)` 构造。 |
| `palette:v1:` | `palette:v1:{posterKey}` | 海报取色缓存种子。 |
| `backup-file:` | `backup-file:{recordId}` | Web 端备份正文片段。 |
| `skipmark:` | `skipmark:{itemId}` | v7 及更早版本的片头/片尾标记原行。 |
| `skipbias:` | `skipbias:{mediaId}` | 片头/片尾偏置行。 |
| `skipcal:` | `skipcal:{mediaId}:{timestamp}` | 片头/片尾校准矩阵条目。 |

`KvSchema` 还声明了以上三组历史前缀的类型映射（`skipmark` / `skipbias` / `skipcal`），以及三个动态前缀类型项（`danmakuLikes:*`、`palette:v1:*`、`backup-file:*`）。因此完整前缀空间共 6 个登记项，但实际参与用户备份的前缀族只有 2 个。

### 对 kvRepo 的直接使用方式

登记表本身不持有实例：它只导出常量、构造函数和 `KvSchema` 类型。服务层和数据层的直接调用关系如下：

```mermaid
flowchart TD
    AliasLayer["aliasService.ts"] --> KVSet["kvRepo.set(KV_KEY_SEARCH_ALIASES, table)"]
    AliasLayer --> KVGet["kvRepo.get<unknown>(KV_KEY_SEARCH_ALIASES)"]
    ChannelPrefs["channelPrefsService.ts"] --> KVDel["kvRepo.delete(KV_KEY_LIVE_CHANNEL_FAVORITES)"]
    BackupLayer["backupService.ts"] --> Check["isBackupKvKey(key)"]
    BackupLayer --> Index["backup-index"]
    BackupLayer --> PreImport["backup-pre-import"]
    GuardTest["layerBoundaries.spec.ts"] --> Scan["扫描所有 src 源码"]
    Scan --> NoLiteral["拒绝 kvRepo.get/set/delete/has 后的裸字面量"]
    Scan --> NoDbImport["拒绝 views/components import '@/db/**'"]
    Scan --> WhiteListSnapshot["要求 BACKUP_KV_EXACT_KEYS 与字面快照等集"]
```

**图表来源**
- [aliasService.ts:20-24](file://src/services/aliasService.ts#L20-L24)
- [aliasService.ts:108-112](file://src/services/aliasService.ts#L108-L112)
- [aliasService.ts:141-147](file://src/services/aliasService.ts#L141-L147)
- [channelPrefsService.ts:17-18](file://src/services/channelPrefsService.ts#L17-L18)
- [backupService.ts:31-41](file://src/services/backupService.ts#L31-L41)
- [layerBoundaries.spec.ts:108-156](file://tests/arch/layerBoundaries.spec.ts#L108-L156)

### KV_SCHEMA_KEYS / PREFIX_FAMILIES 与备份白名单的等集校验

目前仓库暴露给外部的稳定名称是：

| 名称 | 定义位置 | 语义 |
| --- | --- | --- |
| `KV_EXACT_KEYS` | `src/db/kvKeys.ts` | 登记表里的全部 21 个精确键。 |
| `KV_PREFIX_KEYS` | `src/db/kvKeys.ts` | 登记表里的全部 6 个前缀族。 |
| `BACKUP_KV_EXACT_KEYS` | `src/db/kvKeys.ts` | `['import-records']`，仅收录导入记录这一个用户数据精确键。 |
| `BACKUP_KV_PREFIXES` | `src/db/kvKeys.ts` | `['danmakuLikes:', 'skipmark:']`，仅收录弹幕点赞与旧版 skip mark 两个前缀。 |
| `isBackupKvKey(key)` | `src/db/kvKeys.ts` | 判断键是否允许进入用户备份。 |

现有测试断言的是以下不变量：

1. `KV_EXACT_KEYS` 与 `KV_PREFIX_KEYS` 拼接后无重复值。
2. 除了登记表自身和 `@/shared/constants`，任意源码文件都不再出现这些字面量。
3. `BACKUP_KV_EXACT_KEYS` 排序后等于迁移快照 `['import-records']`；`BACKUP_KV_PREFIXES` 排序后等于 `['danmakuLikes:', 'skipmark:']`。
4. `isBackupKvKey('import-records')`、`isBackupKvKey('danmakuLikes:m1#1')`、`isBackupKvKey('skipmark:m1')` 为真；而 `backup-encryption-key`、`backup-index`、`backup-file:z`、`app-settings` 必须为假。

因此，新增一个必须跨设备保留的用户键时，正确流程是：

1. 先在 `KV_KEY_*` / `KV_PREFIX_*` 登记；
2. 如果该键只能重算，只加进 `KvSchema` 和 `KV_EXACT_KEYS` / `KV_PREFIX_KEYS`；
3. 如果确实要进入备份，才修改 `BACKUP_KV_EXACT_KEYS` 或 `BACKUP_KV_PREFIXES`，并由守卫测试锁定；
4. 若白名单发生变化，应视为安全评审变更，因为它会把“恢复数据”变成新的写入通道。

### backupService 中 BACKUP_KV_EXACT_KEYS 的来源

`backupService.ts` 不再维护自己的白名单副本，而是从 `@/db/kvKeys` 直接导入：

| 导入项 | 用途 |
| --- | --- |
| `isBackupKvKey` | 校验每个待备份 kv 条目。 |
| `KV_KEY_BACKUP_ENCRYPTION_KEY` | 识别 PBKDF2 派生密钥，即使它是精确键也必须拒绝。 |
| `KV_KEY_BACKUP_INDEX` | 识别云备份索引。 |
| `KV_KEY_BACKUP_PRE_IMPORT` | 识别导入前快照，避免循环套入上一份备份。 |
| `KV_PREFIX_BACKUP_FILE` | 识别备份正文片段前缀，防止备份文件里递归挂载自身。 |

对应的导入限制可以归纳为四条：

| KV 键 / 键族 | 是否进入备份 | 原因 |
| --- | --- | --- |
| `import-records` | 允许 | 手工录入记录，换机后无法可靠重算。 |
| `danmakuLikes:*` | 允许 | 站侧没有点赞状态，换机后重丢即影响用户反馈。 |
| `skipmark:*` | 允许 | v4 起真正主体进入 `skipMarks` 表；保留它是为了导入未升到 v8 的旧版本时仍能读片头/片尾标记。 |
| `backup-encryption-key` | 一律拒收 | PBKDF2 派生密钥属于凭据，永远不得进入备份。 |
| `backup-index` | 一律拒收 | 云备份元数据，不应随单次导出发出。 |
| `backup-file:*` | 一律拒收 | 本地备份正文内容，照单全收会导致一份备份内再次装载自身的文件体。 |
| `app-settings` | 一律拒收 | 全局设置不在 kv 白名单内；设置恢复走数据库表和 `SETTINGS_RESTORE_KEYS`，而非这一条 KV 入口。 |

这种“白名单 + 凭据绝对拒绝”的组合，比黑名单更安全：未来新增任何 `backup-*` 前缀键，只要没显式放进 `BACKUP_KV_EXACT_KEYS` 或 `BACKUP_KV_PREFIXES`，就默认不会随用户备份流动。

### channelPrefsService 对 live-channel-favorites 的使用

B10 之后，直播频道收藏不再由 `LiveView.vue` 直接操作 `kvRepo`，而是由 `channelPrefsService.ts` 统一管理：

- 键名从 `@/db/kvKeys` 导入 `KV_KEY_LIVE_CHANNEL_FAVORITES`；
- 视图改为通过 `listFavorites()` 与 `setFavorites()` 访问；
- 分组归属、排序、归属分配等其他领域数据改存进 `channelPrefsRepo`。

这消除了 B10 登记表抓到的第二类问题：之前频道收藏既在视图中引用键，又把数据层对象传入表现层，形成数据层到表现层的反向穿透。

### aliasService 的已有契约

`aliasService.ts` 已经在使用登记表提供的精确键 `KV_KEY_SEARCH_ALIASES`：

- 学习一对搜索结果点击后写入整个别名表；
- 查询、清理、清空均以同一键为中心；
- 隐私开关 `pauseHistoryRecording` 打开时既不学也不读；
- 写入失败仅降级为 debug 日志，不影响搜索主链路。

它同时遵循 `readTable()` 的防御式读取：`kvRepo.get<unknown>` 拿到的旧数据必须校验类型后才能转换成 `AliasTable`，这与登记表“`KvSchema` 不是编译器闸门”的定位一致。

```mermaid
sequenceDiagram
    participant User as "搜索结果页"
    participant Alias as "aliasService"
    participant Settings as "settingsService"
    participant KV as "kvRepo"

    User->>Alias: learnPair(query, clickedTitle)
    Alias->>Settings: get()
    alt 关闭历史记录
        Settings-->>Alias: pauseHistoryRecording = true
        Alias-->>User: false（静默跳过）
    else 开启记录
        Settings-->>Alias: 检查通过
        Alias->>KV: get(SEARCH_ALIASES)
        KV-->>Alias: undefined 或历史表
        Alias->>Alias: normalize / 去重 / 剪枝
        Alias->>KV: set(SEARCH_ALIASES, table)
        Alias-->>User: true
    end
```

**图表来源**
- [aliasService.ts:68-112](file://src/services/aliasService.ts#L68-L112)

**节来源**
- [kvKeys.ts:1-60](file://src/db/kvKeys.ts#L1-L60)
- [kvKeys.ts:61-120](file://src/db/kvKeys.ts#L61-L120)
- [kvKeys.ts:201-218](file://src/db/kvKeys.ts#L201-L218)
- [layerBoundaries.spec.ts:1-45](file://tests/arch/layerBoundaries.spec.ts#L1-L45)
- [layerBoundaries.spec.ts:156-239](file://tests/arch/layerBoundaries.spec.ts#L156-L239)
- [aliasService.ts:1-148](file://src/services/aliasService.ts#L1-L148)
- [channelPrefsService.ts:1-50](file://src/services/channelPrefsService.ts#L1-L50)
- [backupService.ts:1-80](file://src/services/backupService.ts#L1-L80)

## 设置持久化层：settingsStore 与 settingsService

### 整体关系

`settingsStore` 是 Vue 界面的唯一入口，负责：

- 暴露 `theme`、`player`、`gesture`、`download`、`netdisk`、`backup`、`easterEggsEnabled` 等只读计算属性；
- 提供 `load` / `update` / `updateBackup` / `updateNonBlocking` / `resetAllData` 等方法；
- 在设置读取成功后启动备份调度器；
- 订阅 `settings:changed` 事件同步本地状态。

`settingsService` 是真正的数据层，负责：

- 定义默认设置和 Schema 版本；
- 将配置写入名为 `app-settings` 的 KV 表；
- 对部分子对象做深合并；
- 归一化备份设置，防止脏数据导致页面或调度器崩溃。

```mermaid
sequenceDiagram
    participant View as "界面"
    participant Store as "settingsStore"
    participant Service as "settingsService"
    participant DB as "kvRepo / blobRepo"
    participant Events as "appEvents"

    View->>Store: load()
    Store->>Service: get()
    Service->>DB: 查询 app-settings
    DB-->>Service: 已存在配置或默认配置
    Service-->>Store: AppSettings
    Store-->>View: ready = true
    Store->>Store: bootstrapBackupScheduler()
    Store->>Events: on("settings:changed")
    Events-->>Store: reload()
```

**图表来源**
- [settingsStore.ts:18-107](file://src/stores/settingsStore.ts#L18-L107)
- [settingsService.ts:1-96](file://src/services/settingsService.ts#L1-L96)

### 播放、下载、网络和通用偏好

默认设置集中定义于 `settingsService.defaultSettings`，关键分组如下：

| 偏好组 | 关键字段 | 行为说明 |
| --- | --- | --- |
| `theme` | `system` / `dark` / `light` | 默认跟随系统；由 `useTheme` 单独管理 localStorage 中的用户选择。 |
| `player` | `defaultRate`、`autoPlayNext`、`subtitle`、`resizeMode`、`seekDetent`、`pinchResizeEnabled`、`backgroundPlayback` 等 | 控制播放器速率、字幕、画质模式、捏合缩放、后台播放。 |
| `gesture` | `sensitivity`、`seekMaxSec` | 手势灵敏度和滑动跳转上限。 |
| `download` | `concurrency`、`wifiOnly`、`autoResume`、`segmentConcurrency`、`remuxToMp4`、`attachSubtitles`、`hlsQuality`、`maxQueueTasks` | 并发、仅 Wi-Fi、断点续传、分段并发、转封装、字幕策略和队列上限。 |
| `danmaku` | `enabled`、`fontSize`、`opacity`、`merge`、`autoContrast`、`interactive` 等 | 弹幕基础参数和增强功能开关。 |
| `netdisk` | `quality`、`threadCount` | 网盘下载的质量与线程数，缺省为自动质量、4 线程。 |
| 通用偏好 | `searchBudget`、`hapticEnabled`、`pipAutoEnter`、`smartPreloadEnabled`、`preloadStorageLimitMb`、`backgroundLineProbeEnabled`、`easterEggsEnabled` | 搜索预算、触觉反馈、画中画、智能预加载、存储限制等。 |

### 备份偏好

备份设置在 EXT-05 引入，并通过 `sanitizeBackup` 做输入清洗：

| 字段 | 类型 / 范围 | 默认值 | 约束 |
| --- | --- | --- | --- |
| `scheduleMode` | `'off' \| 'daily' \| 'weekly'` | `'off'` | 非合法值降级为关闭。 |
| `scheduleHour` | 0–23 | `3` | 整数截断后取 `[0,23]`。 |
| `scheduleWeekday` | 1–7 | `1` | 整数截断后取 `[1,7]`。 |
| `retentionCount` | 1–20 | `5` | 超出最小/最大值会被夹紧。 |
| `encryptionEnabled` | 布尔值 | `false` | 缺少 salt 或 verifier 时强制关闭。 |
| `lastScheduledAt` | 时间戳 | `null` | 非正数重置为空。 |
| `lastBackupAt` | 时间戳 | `null` | 非正数重置为空。 |
| `lastError` | 字符串 | `null` | 空字符串会清空错误信息。 |

### 写入策略与非阻塞更新

- `update(patch)`：先合并再落盘，成功后刷新 store。
- `updateBackup(patch)`：局部更新 backup，不依赖 `DeepPartial<AppSettings>` 的泛型推断，避免误删其他偏好。
- `updateNonBlocking(patch)`：用于滑块/开关等快速交互；如果底层写库失败，会将错误形状写入 `error` 并通过全局 Toast 通道提示用户。
- `$dispose()`：释放事件监听，避免 Pinia store 销毁后残留回调。

```mermaid
flowchart TD
    Start(["用户修改设置"]) --> IsUI{"是否为快速交互？"}
    IsUI -->|是| UpdateBlocking["update(patch)"]
    IsUI -->|否| UpdateAsync["updateNonBlocking(patch)"]
    UpdateBlocking --> WriteOK{"落盘成功？"}
    WriteOK -->|是| Reload["reload() 刷新状态"]
    WriteOK -->|否| ShowError["写入 error 并触发 toast"]
    UpdateAsync --> TryCatch["Promise.catch 捕获错误"]
    TryCatch --> ShowError
    Reload --> Ready["ready = true<br/>error = null"]
    ShowError --> End(["完成"])
    Ready --> End
```

**图表来源**
- [settingsStore.ts:87-134](file://src/stores/settingsStore.ts#L87-L134)

**节来源**
- [settingsStore.ts:1-159](file://src/stores/settingsStore.ts#L1-L159)
- [settingsService.ts:27-173](file://src/services/settingsService.ts#L27-L173)
- [settingsService.ts:173-200](file://src/services/settingsService.ts#L173-L200)

## 主题系统：useTheme

`useTheme` 不负责把主题存到 `AppSettings`，而是独立管理浏览器/设备侧的主题偏好：

- 从 `localStorage['peanutmov:theme']` 读取用户上次选择的 `light`、`dark` 或 `system`。
- 使用 `window.matchMedia('(prefers-color-scheme: dark)')` 监听系统主题变化。
- 计算 `resolved`：跟随系统时按系统深浅返回 `dark` 或 `light`。
- 向 `<html data-theme="dark|light">` 写入属性，并临时加上 `theme-switching` 类以抑制过渡闪烁。
- Web 环境不支持时使用兼容方法（`addListener` 或 `addEventListener`）监听媒体查询。

```mermaid
stateDiagram-v2
    [*] --> System
    System : mode = 'system'<br/>resolved = 系统主题
    Light : mode = 'light'<br/>resolved = 'light'
    Dark : mode = 'dark'<br/>resolved = 'dark'

    System --> Light : setMode('light')
    System --> Dark : setMode('dark')
    Light --> System : setMode('system')
    Dark --> System : setMode('system')

    System --> Light : prefers-color-scheme = light
    System --> Dark : prefers-color-scheme = dark
```

**图表来源**
- [useTheme.ts:11-97](file://src/composables/useTheme.ts#L11-L97)

**节来源**
- [useTheme.ts:1-97](file://src/composables/useTheme.ts#L1-L97)

## 移动端交互 Composable

### useBackButton：返回键统一入口

`useBackButton` 把页面返回语义收敛到一条链路：

1. 优先执行页面注册的 handler；返回 `true` 表示已消费。
2. 未消费且存在可回退历史时，调用 `router.back()`。
3. 否则用首页替代当前路由，避免直接退出 App。

它同时定义了 `canGoBack`，排除两类“不能视为返回”的路由状态：

- 没有来路（`history.state.back` 为空）；
- 两个 `requiresLayout` 均为真的一级 Tab 页之间，Tab 切换不是前进/后退。

```mermaid
sequenceDiagram
    participant Page as "页面"
    participant Hook as "useBackButton"
    participant Lifecycle as "appLifecycle"
    participant Router as "vue-router"

    Hook->>Hook: runHandler()
    alt 页面已消费
        Hook-->>Page: 不触发路由
    else 无页面处理
        Hook->>Hook: canGoBack()
        alt 可以回退
            Hook->>Router: back()
        else 不可回退
            Hook->>Router: replace(fallback)
        end
    end

    Note over Lifecycle: Android 上 onBackButton 同样进入同一链
```

**图表来源**
- [useBackButton.ts:40-83](file://src/composables/useBackButton.ts#L40-L83)
- [appLifecycle.ts:74-152](file://src/native/appLifecycle.ts#L74-L152)

**节来源**
- [useBackButton.ts:1-83](file://src/composables/useBackButton.ts#L1-L83)

### useEdgeBackSwipe：边到边滑动返回

该 Composable 的目标是让侧滑动作看起来像拖拽整页，但实际提交逻辑复用系统返回键流程：

- 拖动阶段只修改容器 `translate3d`，不阻止列表滚动或其他手势。
- 起点若在水平滚动的容器中，则放弃侧滑，避免与列表交互冲突。
- 松手时根据 `EdgeSwipeRecognizer` 判定：丢弃、回弹或直接提交。
- 提交调用 `pressBackButton()`，而不是直接调 `router.back()`，保证与物理返回键的弹层消费顺序一致。
- 回弹阶段结合 `animateSpring`，并在降低动画偏好模式下跳过弹簧动画。

```mermaid
flowchart TD
    Down["PointerDown"] --> Check["判断是否启用<br/>是否鼠标右击<br/>是否在横向滚动区"]
    Check --> Pending{"Recognizer.begin<br/>处于 pending？"}
    Pending -->|否| Ignore["忽略本次触控"]
    Pending -->|是| Move["PointerMove"]
    Move --> Verdict{"recognizer.move<br/>判定结果"}
    Verdict --> Abandon["abandon/none"]
    Abandon --> Clear["清除拖拽样式"]
    Verdict --> Drag["drag"]
    Drag --> Apply["applyOffset(translate3d)"]
    Apply --> Up["PointerUp"]
    Verdict --> Up
    Clear --> End["结束"]
    Up --> Commit{"commit？"}
    Commit -->|是| Cancel["清除位移"]
    Cancel --> Press["pressBackButton()"]
    Press --> End
    Commit -->|否| Spring{"减少动画？"}
    Spring -->|是| Reset["清除样式结束"]
    Spring -->|否| Animate["animateSpring 回弹"]
    Animate --> Settle["settle -> clearSurface"]
    Settle --> End
    Reset --> End
```

**图表来源**
- [useEdgeBackSwipe.ts:18-159](file://src/composables/useEdgeBackSwipe.ts#L18-L159)
- [appLifecycle.ts:139-152](file://src/native/appLifecycle.ts#L139-L152)

**节来源**
- [useEdgeBackSwipe.ts:1-159](file://src/composables/useEdgeBackSwipe.ts#L1-L159)

### useToast：统一提示入口

`useToast` 是对全局 UI Store 的轻量包装，提供：

| 方法 | 用途 |
| --- | --- |
| `info(text, durationMs?)` | 普通信息提示。 |
| `success(text, durationMs?)` | 成功提示。 |
| `error(text, durationMs?)` | 错误提示。 |
| `action(text, action, type?, durationMs?)` | 带操作的提示；若未指定超时，默认 8 秒后自动关闭，避免按钮永远悬挂。 |

设置层也借由 `appEvents` 的 `toast` 事件统一显示写库失败的错误消息。

**节来源**
- [useToast.ts:1-40](file://src/composables/useToast.ts#L1-L40)
- [settingsStore.ts:109-134](file://src/stores/settingsStore.ts#L109-L134)

### useOnlineStatus：在线/离线状态

`useOnlineStatus` 主要提供 UI 层面的在线状态展示和恢复提示：

- 初始值基于 `navigator.onLine`。
- 监听 `online` / `offline` 事件后更新 UI Store 的离线标志。
- 网络恢复时主动弹出成功 Toast。
- 在纯 Web 或 `navigator` 不存在的环境中退回安全假设。

它与 `@capacitor/network` 的原始 `getNetworkStatus` 不同：后者提供更精确的原生网络连接类型，前者偏向前端状态和用户体验。

**节来源**
- [useOnlineStatus.ts:1-48](file://src/composables/useOnlineStatus.ts#L1-L48)

## 网盘 Cookie 边界管理

### 设计目标与边界

PeanutMov 的网盘账号能力面向 TVBox 系爬虫源，而不是内部自解析播放链路。核心边界是：

- 应用不代解网盘直链；夸克 full-api 能力仅用于账号与会员校验。
- 登录态以明文写入 jar 约定路径 `/sdcard/TVBox/`，由第三方爬虫自行读取。
- 同一台设备上，同一平台名的文件被多个使用该平台的爬虫源共享。
- 应用侧另有应用私有目录备份，但不能绕过 jar 文件被外部应用读取的问题。
- 权限缺失时，App 仍可检测本地文件是否存在，但爬虫源无法读；需要区分“有本地文件”和“爬虫源可读取”。

这套边界由三层组成：

| 层级 | 文件 | 责任 |
| --- | --- | --- |
| 原生代理层 | `src/native/netdiskPlugin.ts` | 暴露 hasFilesAccess / write / read / loginWebView / backup / restore / delete，统一 try-catch 并抛出结构化错误。 |
| 配置工具层 | `src/services/netdiskConfig.ts` | 下发画质与线程数；区分“已启用需 Cookie 的爬虫源”这一无需外存权限的检测。 |
| 设置界面层 | `src/views/NetdiskSettingsView.vue` | 登录、粘贴 Cookie、备份、恢复、退出登录，以及与 `sourceService.noteNetdiskRelogin()` 的健康标记联动。 |

```mermaid
flowchart TD
    User["用户在 NetdiskSettingsView.vue 操作"] --> Plugin["Netdisk JS 代理<br/>native/netdiskPlugin.ts"]
    Plugin --> Android["Android Netdisk 插件"]
    Android --> Shared["/sdcard/TVBox/<platform> 明文文件"]
    Android --> Private["应用私有目录备份"]

    User --> Config["netdiskConfig.writeNetdiskConfig()<br/>写入画质/线程配置"]
    User --> SourceNote["sourceService.noteNetdiskRelogin()<br>复位 auth_failed 的爬虫源"]

    Shared -.-> Spider["第三方爬虫源"]
    Private -.-> Spider
```

**图表来源**
- [NetdiskSettingsView.vue:184-195](file://src/views/NetdiskSettingsView.vue#L184-L195)
- [NetdiskSettingsView.vue:459-546](file://src/views/NetdiskSettingsView.vue#L459-L546)
- [netdiskPlugin.ts:22-100](file://src/native/netdiskPlugin.ts#L22-L100)
- [netdiskConfig.ts:1-92](file://src/services/netdiskConfig.ts#L1-L92)
- [sourceService.ts:585-592](file://src/services/sourceService.ts#L585-L592)

### Netdisk 插件接口与降级行为

`NetdiskPluginInterface` 定义九类能力：

| API | 输入 | 返回 | 语义 |
| --- | --- | --- | --- |
| `hasAllFilesAccess()` | 无 | `{ granted }` | 是否拥有所有文件访问权限。 |
| `requestAllFilesAccess()` | 无 | void | 请求授权，失败透传异常。 |
| `writeCookieFile({platform, content})` | 平台名 + 明文内容 | `{ success, path }` | 写入 jar 约定路径下的 cookie 文件。 |
| `readCookieFile({platform})` | 平台名 | `{ exists, content, path }` | 读取对应 cookie 文件。 |
| `loginWebView({platform, loginUrl})` | 平台名 + 登录 URL | `{ success, verified, nickname, memberType, note }` | 启动网页登录页，等待并返回验证结果。 |
| `backupCookieFile({platform})` | 平台名 | `{ success, exists, path }` | 备份到应用私有目录。 |
| `restoreCookieFile({platform})` | 平台名 | `{ success, exists, path }` | 从应用私有目录恢复。 |
| `deleteCookieFile({platform})` | 平台名 | `{ removedShared, removedBackup }` | A4：同时删除共享目录文件与应用私有备份。 |

JS 代理把所有原生调用都包进 try-catch；对于 `deleteCookieFile`，原生返回 `success=false` 时会抛错，因为该方法是“退出登录”这类用户显式操作，静默失败会让用户以为凭据已清掉。

### 明文存放位置与安全风险

A4 变更记录明确强调：cookie 以明文存放于 jar 约定路径 `/sdcard/TVBox/`。这意味着：

- 同设备上的其它应用可能读取该目录；
- App 无法在共享目录中对 cookie 加密；
- “应用私有目录另有备份”是为了方便应用自身的备份和恢复机制，并不提高 cookie 对设备的保密强度；
- “退出登录”提示语和用户帮助文案需要清楚表达“其他使用同一平台的爬虫源会一并失去登录态”，因为这是全设备共享的 jar 文件。

`NetdiskSettingsView.vue` 的帮助区域已经把上述风险写成可阅读的用户说明；安全评审时不应把它描述成“应用私有备份保护了 cookie”，也不能只说“退出登录会删掉该平台的文件”，而必须同时指出共享目录可读性和跨爬虫共享这两个特性。

### 删除登录态的统一入口：A4 `deleteCookieFile`

A4 引入了 `deleteCookieFile(platform)`，其返回体为：

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `removedShared` | boolean | 是否成功删除共享目录登录态文件。 |
| `removedBackup` | boolean | 是否成功删除应用私有目录备份。 |

`NetdiskSettingsView.logout` 是当前唯一的调用方，流程是：

1. 二次确认，并明确告知删除 `/sdcard/TVBox` 下的登录态文件和私有备份；
2. 调用 `deleteCookieFile(platform.key)`；
3. 刷新本地登录态检测；
4. 若两项都没有删除，提示“没有已保存的登录态”；
5. 若共享文件未删但私有备份删了，提示共享文件删除失败并引导检查存储权限；
6. 若共享文件删除成功，显示“已退出登录”。

```mermaid
sequenceDiagram
    participant User as "用户"
    participant View as "NetdiskSettingsView.logout"
    participant Plugin as "netdiskPlugin.deleteCookieFile"
    participant Status as "checkLoginStatus()"

    User->>View: 点击退出登录
    View->>View: 二次确认
    View->>Plugin: deleteCookieFile(platform.key)
    alt 未找到登录态
        Plugin-->>View: removedShared=false, removedBackup=false
        View-->>User: 提示“没有已保存的登录态”
    else 共享文件未删除
        Plugin-->>View: removedShared=false, removedBackup=?
        View-->>User: 提示共享文件未能删除，检查所有文件访问权限
    else 共享文件删除成功
        Plugin-->>View: removedShared=true
        View->>Status: 刷新登录态检测
        View-->>User: 提示“已退出登录”
    end
```

**图表来源**
- [NetdiskSettingsView.vue:614-650](file://src/views/NetdiskSettingsView.vue#L614-L650)
- [netdiskPlugin.ts:138-173](file://src/native/netdiskPlugin.ts#L138-L173)

**节来源**
- [netdiskPlugin.ts:1-200](file://src/native/netdiskPlugin.ts#L1-L200)
- [NetdiskSettingsView.vue:610-650](file://src/views/NetdiskSettingsView.vue#L610-L650)

### 登录成功与手动粘贴 Cookie 的健康复位

登录成功后与手动粘贴 Cookie 成功后，`NetdiskSettingsView.vue` 都会调用 `sourceService.noteNetdiskRelogin()`：

- 登录 WebView 成功分支（约第 459–463 行）；
- 手动粘贴凭证成功后（第 541–545 行）。

它的职责是从数据层列出全部爬虫源，筛选 `type === 'spider'`、`health === 'auth_failed'` 且 `requiresNetdiskCookie(source)` 的源，并把健康标记复位为 `unknown`。这样用户重新登录或粘贴 Cookie 后，不会被旧的 `auth_failed` 状态排除在搜索结果之外；但最终可用性仍需交给下一次真实调用或健康探测。

```mermaid
sequenceDiagram
    participant View as "NetdiskSettingsView"
    participant Source as "sourceService.noteNetdiskRelogin"
    participant Repo as "sourceRepo"
    participant Filter as "requiresNetdiskCookie()"

    View->>Source: noteNetdiskRelogin()
    Source->>Repo: list()
    Repo-->>Source: 爬虫源列表
    Source->>Filter: 过滤 spider + auth_failed + requiresNetdiskCookie
    Filter-->>Source: 目标源集合
    Source->>Repo: 逐个复位 health → unknown
    Source-->>View: 复位数量
```

**图表来源**
- [NetdiskSettingsView.vue:459-545](file://src/views/NetdiskSettingsView.vue#L459-L545)
- [sourceService.ts:585-592](file://src/services/sourceService.ts#L585-L592)

**节来源**
- [NetdiskSettingsView.vue:459-546](file://src/views/NetdiskSettingsView.vue#L459-L546)
- [sourceService.ts:585-592](file://src/services/sourceService.ts#L585-L592)

### 网盘配置下发与 F8 检测

`netdiskConfig.ts` 的两条下发通道：

| 通道 | 路径 | 消费方 |
| --- | --- | --- |
| `netdisk_config.json` | `/sdcard/TVBox/`，沿用 TVBox 共享目录约定 | 主动读该文件的第三方爬虫源。 |
| ext JSON | 合并进爬虫源 `ext` 的 quality / thread | 爬虫自行决定是否采纳。 |

两者都是“尽力而为的配置提示”，App 不解析网盘直链，也不会覆盖爬虫自身的画质策略。F8 的 `hasEnabledNetdiskSource()` 则用来检测系统中是否存在“需要网盘 Cookie”的启用爬虫源：它通过 `sourceRepo.listEnabled()` 查库，不需要 MANAGE_EXTERNAL_STORAGE 权限，因此在权限缺失时仍能给出提醒，而不是沉默。

**节来源**
- [netdiskConfig.ts:1-92](file://src/services/netdiskConfig.ts#L1-L92)

## 本地目录根桥：IM-01 LocalRootsPlugin

### 设计目标与接入点

IM-01 批次 B 为“用户自选本地目录根”能力新增 `LocalRootsPlugin.java`，并在 `MainActivity.onCreate()` 中注册。这个插件属于 Android 侧本地自定义插件，**不是 npm 插件**，因此 Capacitor CLI 不会把它扫描进 `assets/capacitor.plugins.json`；必须由 Activity 在 `super.onCreate()` 之前手动调用 `registerPlugin(LocalRootsPlugin.class)`，否则前端 `registerPlugin('LocalRoots')` 找不到实现，桥返回 404。

注册顺序位于 ExoPlayer、MediaTool、Netdisk、Reminder、AppUpdate 等本地插件之后，紧接着开屏主题安装与 `super.onCreate(savedInstanceState)`；注释明确指出“同属本地插件，必须在 `super.onCreate()` 之前注册，否则桥 404（REV-21）”。

前端通过 `@capacitor/core` 的 `registerPlugin('LocalRoots')` 拿到 `LocalRootsBridge`，由 `bridgeAvailable()` 再调用 `Capacitor.isPluginAvailable('LocalRoots')` 判断是否已编入 APK。

```mermaid
flowchart LR
    MainActivity["MainActivity.onCreate()"] --> Register["registerPlugin(LocalRootsPlugin.class)"]
    Register --> Bridge["Capacitor bridge 可用"]
    Frontend["src/native/localFs.ts"] --> RegisterPlugin["registerPlugin('LocalRoots')"]
    RegisterPlugin --> Available{"Capacitor.isPluginAvailable"}
    Available -->|true| RealBridge["调用 native capability/pickRoot/..."]
    Available -->|false| Missing["NATIVE_BRIDGE_MISSING<br/>supported=false, mode=none"]
```

**图表来源**
- [MainActivity.java:54-80](file://android/app/src/main/java/com/qoder/cinema/MainActivity.java#L54-L80)
- [localFs.ts:76-96](file://src/native/localFs.ts#L76-L96)
- [LocalRootsPlugin.java:47-60](file://android/app/src/main/java/com/qoder/cinema/LocalRootsPlugin.java#L47-L60)

**节来源**
- [MainActivity.java:54-80](file://android/app/src/main/java/com/qoder/cinema/MainActivity.java#L54-L80)
- [localFs.ts:76-132](file://src/native/localFs.ts#L76-L132)
- [LocalRootsPlugin.java:47-119](file://android/app/src/main/java/com/qoder/cinema/LocalRootsPlugin.java#L47-L119)

### 为什么不能直接复用 @capacitor/filesystem

`src/native/localFs.ts` 顶部注释解释了自建 SAF 桥的原因：

- `Filesystem.readdir()` 在 Android 上走 `IONFILEController.listDirectory`，该方法只有 `Resolved$Local → java.io.File` 一条通路，传 content URI 直接抛 `IONFILEExceptions$NotSupportedForContentScheme`；官方 README 只承诺“reading `content://` files”。
- 单文件读写和 `stat` 尺寸/时间戳可以用，但“枚举用户选的目录树”不行，只能通过 `DocumentsContract` 做。
- 目录选择和 `takePersistableUriPermission` 同样不在 `@capacitor/filesystem` 的能力面内。

因此 Java 侧实现了完整的 SAF tree 选型、持久授权与列举能力，而 JS 侧只做桥转发与错误归一。

**节来源**
- [localFs.ts:1-26](file://src/native/localFs.ts#L1-L26)

### 权限模型与安全边界

Java 侧注释明确了三条边界：

1. SAF 不需要任何 `uses-permission`，本类也不碰 `MANAGE_EXTERNAL_STORAGE`；那条权限继续只服务网盘 cookie 写文件，二者互不相干。
2. 本类也不碰 `READ_MEDIA_VIDEO`：用户选哪个目录，只拿到那个目录及其子树的读取授权，且只申请 `Intent.FLAG_GRANT_READ_URI_PERMISSION`，不申请写。
3. 目录显示名从 `DocumentsProvider` 取，取不到时退回文档 id 尾段；绝不构造“真实路径”，因为 SAF uri 没有路径概念。

这意味着 IM-01 和本地目录读取权限完全脱离网盘 cookie 的全域文件访问权限体系，不会增加额外运行时权限，也不会扩大既有 `MANAGE_EXTERNAL_STORAGE` 的影响面。

**节来源**
- [LocalRootsPlugin.java:32-44](file://android/app/src/main/java/com/qoder/cinema/LocalRootsPlugin.java#L32-L44)
- [LocalRootsPlugin.java:350-379](file://android/app/src/main/java/com/qoder/cinema/LocalRootsPlugin.java#L350-L379)

### six-capability 前端契约

`LocalFsProvider` 是前端契约，后端 Java 侧通过 `LOCAL_ROOTS_PLUGIN = 'LocalRoots'` 暴露同名插件：

| 方法 | 前端调用 | Java `@PluginMethod` | 语义 |
| --- | --- | --- | --- |
| `capability()` | 判断能力 | `capability` | 原生端始终返回 `supported=true, mode='saf-tree'`；Web 端返回 `native_bridge_missing`。 |
| `pickRoot(options)` | 拉起系统目录选择器 | `pickRoot` | 用户取消返回 `null`；授权拿不住 reject。 |
| `listPersisted()` | 对齐系统授权台账 | `listPersisted` | 只保留可读、类型为 tree 的持久授权。 |
| `probe(target)` | 验证授权还能用 | `probe` | 最多枚举 200 个子项，返回 `sampleCount`。 |
| `requestAccess(target)` | 点击触发的“重新授权” | `requestAccess` | 授权还在则直接返回 `granted`，否则带用户回到同一个目录重新指认。 |
| `release(target)` | 删除根时尽量撤销 | `release` | 失败只记日志，不把删除卡住。 |

前端还导出 `LOCAL_FS_CAPABILITY_HINT`，把 `fs_access_api_missing`、`native_bridge_missing`、`native_bridge_error` 三种 `reason` 翻译成人话；由于这些 reason 由桥自己产生，界面和首页就绪卡都从这里取，避免因复制导致解释漂移。

```mermaid
sequenceDiagram
    participant UI as "目录面板 / 就绪卡"
    participant Provider as "localFs.ts LocalFsProvider"
    participant Bridge as "LocalRootsBridge"
    participant SAF as "Android DocumentsContract / Permission"

    UI->>Provider: pickRoot({initialUri})
    Provider->>Bridge: registerPlugin('LocalRoots')
    alt 桥不可用
        Bridge-->>UI: return null（not supported）
    else 可用
        Bridge->>SAF: ACTION_OPEN_DOCUMENT_TREE
        SAF-->>Bridge: picked tree or cancelled
        Bridge->>SAF: takePersistableUriPermission(read)
        alt 授权保留成功
            Bridge-->>UI: {uri, displayName}
        else 授权被拒
            Bridge-->>UI: reject（提示更换目录重试）
        end
    end
```

**图表来源**
- [localFs.ts:48-67](file://src/native/localFs.ts#L48-L67)
- [localFs.ts:98-132](file://src/native/localFs.ts#L98-L132)
- [localFs.ts:134-177](file://src/native/localFs.ts#L134-L177)
- [LocalRootsPlugin.java:61-119](file://android/app/src/main/java/com/qoder/cinema/LocalRootsPlugin.java#L61-L119)

**节来源**
- [localFs.ts:48-132](file://src/native/localFs.ts#L48-L132)
- [LocalRootsPlugin.java:61-119](file://android/app/src/main/java/com/qoder/cinema/LocalRootsPlugin.java#L61-L119)

### probe：为什么先查持久授权再列举

Java 侧的核心诊断逻辑是 `probe(call)`：

1. 把 raw string 解析成 `tree Uri`，非法或不是 tree 直接按 `E_ROOT_UNAVAILABLE` 拒绝；
2. 用 `hasPersistedRead(tree)` 检查系统台账；
3. 若没有持久授权，按 `E_PERMISSION_REQUIRED` 拒绝，前端据此呈现“重新授权”；
4. 再用 `DocumentsContract.buildChildDocumentsUriUsingTree(...)` 列举前 200 个条目；
5. 空目录算成功，只返回 `count=0`——“没有文件”不等于“进不去”；
6. `SecurityException` 按 `E_PERMISSION_REQUIRED` 处理，其余异常按 `E_ROOT_UNAVAILABLE` 处理。

前端 probe 会把所有未识别的错误归一到 `E_PERMISSION_REQUIRED`，理由是宁可多问用户授权一次，也不能把权限问题谎报成“目录不存在”；同时保留了 `E_ROOT_UNAVAILABLE` 分支，让上层能区分“系统不再保留授权”和“目录本身不成立”两种情况。

**节来源**
- [LocalRootsPlugin.java:121-187](file://android/app/src/main/java/com/qoder/cinema/LocalRootsPlugin.java#L121-L187)
- [localFs.ts:160-177](file://src/native/localFs.ts#L160-L177)

### requestAccess：同一目录重新授权的语义

“重新授权”按钮不能替用户改目录，只能让用户重新指认**同一个**目录：

- `pickRoot(initialUri)` 只把选择器开到原目录旁边，不代表“必须选这里”；
- `requestAccess` 在持久授权仍在时立即返回 `granted`，把真假交给后续的 `probe`；
- 授权缺失时用 `openDocumentTree` 拉起系统目录选择器，回调到 `onReaccessPicked`；
- 用户选了另一个 tree 不算成功，记录警告并返回 `denied`；
- 只有 `picked.equals(target) && takePersistable(picked)` 时才返回 `granted`。

同时，Java 侧用 `pendingAuthTarget` 保证同一时刻只有一个授权流程在跑，回调前先清空旧值，避免并发重复拉起。

```mermaid
flowchart TD
    Request["requestAccess(uri)"] --> Parse["parseTree(uri)"]
    Parse --> Valid{"是 tree uri？"}
    Valid -->|否| Denied["resolveDecision('denied')"]
    Valid -->|是| HasPerm{"hasPersistedRead ?"}
    HasPerm -->|是| Granted["resolveDecision('granted')"]
    HasPerm -->|否| Pick["openDocumentTree(initialUri, onReaccessPicked)"]
    Pick --> Blocker{"ActivityNotFound？"}
    Blocker -->|是| Denied
    Blocker -->|否| Wait["等待用户选择"]
    Wait --> Compare{"picked.equals(target)？"}
    Compare -->|否| Warn["记录警告<br/>resolveDecision('denied')"]
    Compare -->|是| Take["takePersistable(picked)"]
    Take --> Final{"保留成功？"}
    Final -->|是| Granted
    Final -->|否| Denied
```

**图表来源**
- [LocalRootsPlugin.java:188-242](file://android/app/src/main/java/com/qoder/cinema/LocalRootsPlugin.java#L188-L242)

**节来源**
- [LocalRootsPlugin.java:188-242](file://android/app/src/main/java/com/qoder/cinema/LocalRootsPlugin.java#L188-L242)

### listPersisted、release 与错误口径

- `listPersisted()`：遍历 `getPersistedUriPermissions()`，只保留 `isReadPermission()` 且是 tree 的条目；读取台账异常时 `AppLog.w` 并当成空列表返回，因为这条链路的真相最终由 `probe` 决定，不能在列表环节就把整个面板打死。
- `release()`：调用 `releasePersistableUriPermission(tree, READ)`，失败也只记日志——记录本来就要删，不能因撤销失败把删除操作卡死。

`displayNameOf(Uri)` 优先从 `DocumentsProvider` 拉取文档显示名，取不到时退回 `getTreeDocumentId` 的最后一段，并对 URI decode；失败场景降级为空字符串，而不是抛给用户。

**节来源**
- [LocalRootsPlugin.java:121-161](file://android/app/src/main/java/com/qoder/cinema/LocalRootsPlugin.java#L121-L161)
- [LocalRootsPlugin.java:244-260](file://android/app/src/main/java/com/qoder/cinema/LocalRootsPlugin.java#L244-L260)
- [LocalRootsPlugin.java:350-379](file://android/app/src/main/java/com/qoder/cinema/LocalRootsPlugin.java#L350-L379)

### Web 环境与降级路径

`src/native/localFs.ts` 中的 `getLocalFsProvider()` 只在 `isNative()` 时使用 `nativeProvider`；Web 环境下按需动态 import `@/native/localFs.web`，所以桌面浏览器与安装包里都不会为这段能力付体积。

桥层必须如实返回“不支持”：若 `registerPlugin('LocalRoots')` 找不到实现，`bridgeAvailable()` 回 `false`，后续所有方法返回 `null`、空数组、`{ok:false, code:'E_PERMISSION_REQUIRED'}`, `'denied'` 或 no-op，界面只看到一句“当前安装包还没有接入本地目录能力，升级到新版本后即可使用”，而不是红吐司崩溃面。

**节来源**
- [localFs.ts:96-132](file://src/native/localFs.ts#L96-L132)
- [localFs.ts:200-214](file://src/native/localFs.ts#L200-L214)

## 日志与崩溃记录

### 设计目标

PeanutMov 将“崩溃事件”和“运行日志”拆成两个关联但独立的视图：

- `LogsView`：运行日志查看页，双 Tab，包含崩溃入口；负责日志轮询、过滤、上下文、复制和全量导出。
- `CrashPane`：崩溃事件卡片和详情面板，负责崩溃取证文件的生成和分享。
- `redact`：JS 侧统一脱敏口径，对齐原生 `LogRedactor.java`，用于剪贴板等不经原生导出的路径。

```mermaid
flowchart TD
    WebView["WebView 日志接口<br/>logApi"] --> LogsView["LogsView<br/>日志 + 崩溃 tab"]
    WebView --> CrashPane["CrashPane<br/>崩溃事件详情"]
    LogsView --> ExportScope["导出范围：<br/>全部 / 仅崩溃证据 / 今天 / 最近 1 小时"]
    CrashPane --> ShareFile["分享崩溃取证文件<br/>Share.share(file://)"]
    LogsView --> ShareFile
    CopyPath["剪贴板/复制"] --> RedactText["redactLogText<br/>脱敏凭据文本"]
    RedactText --> CopyPath
```

**图表来源**
- [LogsView.vue:1-200](file://src/views/LogsView.vue#L1-L200)
- [LogsView.vue:550-620](file://src/views/LogsView.vue#L550-L620)
- [CrashPane.vue:1-110](file://src/components/log/CrashPane.vue#L1-L110)
- [redact.ts:1-80](file://src/shared/redact.ts#L1-L80)

### 运行日志查看：LogsView

`LogsView` 承担以下职责：

| 功能 | 实现要点 |
| --- | --- |
| 双 Tab | “崩溃”与“日志”；当有崩溃记录时默认激活崩溃 Tab。 |
| 文件加载 | 原生环境下用 `readRange` 分段读取明文或 `.gz` 文件，再以固定行高进行虚拟滚动。 |
| 实时轮询 | 仅在“日志 Tab + 最新明文文件 + 页面可见”时启动 1 秒间隔轮询；Web 环境直接从 `logBus` 缓冲读取。 |
| 级别与标签过滤 | 全部、警告+、仅错误；动态提取标签集合，支持关键字匹配和命中跳转。 |
| 上下文抽屉 | 任意日志项展示 ±50 行上下文，可复制单条或上下文。 |
| 跟随交互 | 上滑自动解除跟随，浮出“N 条新日志”，点击回底恢复。 |
| 导出 | 调用 `logApi.export(scope)`，得到文件系统路径后用 `Share.share({ url: 'file://' + result.path })` 打开系统分享。 |
| 清空 | 调用 `logApi.clearAll()` 清理日志文件并刷新状态。 |

导出范围包括：

| 范围 | 含义 |
| --- | --- |
| `all` | 全部日志文件 + 崩溃证据。 |
| `crash` | 仅崩溃证据，如 tombstone 和 Java 崩溃栈。 |
| `today` | 今日日志文件 + 崩溃证据。 |
| `recent1h` | 最近 1 小时的日志行 + 崩溃证据。 |

`doExport` 会先禁用二次操作，然后调用 `logApi.export(exportScope.value)`；成功时用 `Share.share` 分享 `file://` 地址，取消或关闭分享面板不算报错。

```mermaid
sequenceDiagram
    participant User as "用户"
    participant LogsView as "LogsView"
    participant LogApi as "native/logs.logApi"
    participant Share as "@capacitor/share"

    User->>LogsView: 点击导出
    LogsView->>LogApi: export(scope)
    LogApi-->>LogsView: { path }
    LogsView->>Share: share({ url: 'file://' + path })
    alt 用户取消
        Share-->>LogsView: 抛出 cancel/dismiss
        LogsView->>LogsView: 不显示错误
    else 分享成功
        Share-->>LogsView: 返回成功
        LogsView->>LogsView: 显示已导出 Toast
    end
```

**图表来源**
- [LogsView.vue:550-620](file://src/views/LogsView.vue#L550-L620)

**节来源**
- [LogsView.vue:1-702](file://src/views/LogsView.vue#L1-L702)

### 崩溃事件中心：CrashPane

`CrashPane.vue` 作为日志页“崩溃”Tab，数据源来自 `Spider.getCrashEvents`——xCrash tombstones、Java 崩溃环形栈、ApplicationExitInfo 三路合并去重。

核心流程：

1. 初始化时调用 `logApi.getCrashEvents()` 加载事件列表；
2. 点击事件时调用 `logApi.getCrashDetail(e.id)` 获取完整文本详情；
3. 复制全文时使用 `redactLogText(detail.value.text)` 后再交给 `navigator.clipboard`；
4. 分享事件时调用 `logApi.exportCrashEvent(id, 5)`，获得打包后的路径，再用 `Share.share({ url: 'file://' + result.path })` 发起系统分享。

特别要注意：**崩溃导出文件已由原生 `RedactingWriter` 写出脱敏内容，但剪贴板走 JS 端直接复制原文，因此必须经 `redactLogText` 再次脱敏**；否则旧版未脱敏崩溃日志可能原样泄漏到反馈群中。

分享崩溃记录时的注意事项：

- 标题固定为“PeanutMov 崩溃取证”。
- URL 必须是 `file://` 前缀拼接原生导出路径；`content://` 会被 Share 插件拒绝。
- 取消和关闭分享面板属于正常交互，不应报告错误。
- 正在分享时会禁用“分享此崩溃”按钮，并显示“打包中…”。

```mermaid
sequenceDiagram
    participant User as "用户"
    participant Pane as "CrashPane"
    participant LogApi as "native/logs.logApi"
    participant Redact as "redactLogText"
    participant Clipboard as "Clipboard"
    participant Share as "Share"

    User->>Pane: 复制全文
    Pane->>Redact: redactLogText(detail.text)
    Redact-->>Pane: 脱敏文本
    Pane->>Clipboard: writeText(...)
    Clipboard-->>Pane: success/error

    User->>Pane: 分享此崩溃
    Pane->>LogApi: exportCrashEvent(id, 5)
    LogApi-->>Pane: { path }
    Pane->>Share: share({ url: 'file://' + path })
    Share-->>Pane: 成功 / 取消 / 失败
```

**图表来源**
- [CrashPane.vue:61-110](file://src/components/log/CrashPane.vue#L61-L110)

**节来源**
- [CrashPane.vue:1-200](file://src/components/log/CrashPane.vue#L1-L200)

### 统一脱敏口径：redact

`redact.ts` 是 JS 侧统一脱敏口径，注释明确说明其目标：让分享出去的日志与截图不再携带账号凭据，同时保留诊断能力。

它对齐原生 `LogRedactor.java` 的四条判定：

- 只替换值、不动键名与结构；
- cookie 值区逐对处理且属性名保留；
- 签名形状门控；
- 诊断字段白名单豁免。

能力分为两类：

| 类别 | 能力 | 使用场景 |
| --- | --- | --- |
| 结构级 | `redactHeaders`、`redactExt`、`stripSensitiveQuery` | 备份导出、请求头、扩展位、URL 查询串。 |
| 文本级 | `redactLogText`（及内部正则规则） | 日志复制、剪贴板输出、上游提示等。 |

其中 `CREDENTIAL_KEY` 特意补齐了原生名单里 JS 侧缺失的一些锚点（例如 `__pus` 系列、夸克的 `X-Ku-*`、`pwd_id` 等），因为日志页复制到剪贴板的这条链路不经过原生日志文件写入路径；缺失一个键名就等于那个键的值原样进剪贴板。

被刻意未移植到 JS 的 `mac`、`contact`、`_up_\w+` 等项是因为它们在 UA 与人话文案里易误伤，或由原生 `LogRedactor` 兜住导出文件。

**节来源**
- [redact.ts:1-160](file://src/shared/redact.ts#L1-L160)

## Capacitor 原生封装与桥接

### appLifecycle：应用生命周期与返回键总线

`appLifecycle.ts` 是 WebView 和 Android 之间的抽象层：

| 能力 | 原生实现 | Web 降级路径 |
| --- | --- | --- |
| 前后台状态 | `@capacitor/app` 的 `appStateChange` | `visibilitychange`、`pagehide`、`pageshow`。 |
| 返回键 | `App.addListener('backButton')` | 不注册；Web 由浏览器后退或外部逻辑处理。 |
| 退出 App | `App.exitApp()` | no-op。 |
| 返回分发 | 反向遍历 `backListeners` | 通过全局 fallback 或不调用。 |

```mermaid
flowchart TD
    AndroidBack["Android 返回键"] --> Emit["emitBack()<br/>反向遍历监听器"]
    Emit --> Handled{"有监听器返回 true？"}
    Handled -->|是| Stop["停止退出"]
    Handled -->|否| Fallback["调用 backFallback()"]
    Fallback --> StillHandled{"兜底返回 true？"}
    StillHandled -->|是| Stop
    StillHandled -->|否| Exit["App.exitApp()"]

    NoteLeftOf AndroidBack: 只在 isNative() 时 attachNative
```

**图表来源**
- [appLifecycle.ts:20-126](file://src/native/appLifecycle.ts#L20-L126)
- [appLifecycle.ts:128-175](file://src/native/appLifecycle.ts#L128-L175)

**节来源**
- [appLifecycle.ts:1-175](file://src/native/appLifecycle.ts#L1-L175)

### castPlugin：投屏与 Intent 分享

`castPlugin.ts` 代理一个名为 `CastShare` 的自定义插件：

| API | 行为 |
| --- | --- |
| `isSupported()` | 探测原生实现是否可用。 |
| `shareFile({path, mime, title, text?})` | 分享应用私有目录中的下载内容。 |
| `shareUrl({url, title, mime?})` | 分享远程链接。 |
| `openExternal({url})` | 使用系统 `ACTION_VIEW` 打开任意 scheme，例如磁力链接交给外部下载器。 |

当 Capacitor 没有找到对应 JS 插件时，`registerPlugin` 会返回一个调用即抛错的代理，因此应通过 `isCastShareAvailable` 或直接 catch 异常来检测可用性。

**节来源**
- [castPlugin.ts:1-67](file://src/native/castPlugin.ts#L1-L67)

### exoPlayerPlugin：ExoPlayer 原生引擎

`exoPlayerPlugin.ts` 是 Media3/ExoPlayer 的原生能力代理。注释明确说明：

- 这是 v1.7 的 PoC，默认**不启用**；
- 只有当用户开启 `experimentalNativePlayer` 时才路由到该引擎；
- 未启用时 WebView 视频链路不受影响。

主要能力包括：

| 能力类别 | 接口摘要 |
| --- | --- |
| 播放控制 | `prepare`、`play`、`pause`、`seek`、`setRate`、`setVolume`。 |
| 对齐与尺寸 | `setRect`，让 WebView 上的占位元素与原生 `PlayerView` 对齐。 |
| 清晰度/字幕/音轨 | `getQualities`、`setQuality`、`getTextTracks`、`setTextTrack`、`getAudioTracks`、`setAudioTrack`。 |
| 进度统计 | `progress`、`getPlaybackStats`。 |
| 画中画 | `isPipSupported`、`enterPip`、`exitPip`、`isPipActive`。 |
| 画面采样 | `sampleFrameLuma`，用于弹幕智能配色。 |
| 后台/音频模式 | `setBackgroundPlayback`、`setAudioOnly`。 |
| 画面比例 | `setResizeMode`。 |
| 事件监听 | `addListener('exostate', ...)`，包含播放状态、远端指令、surface 代次变化、清晰度和轨道信息。 |

注意：ExoPlayer 的状态监听带 sessionId 与 requestGeneration，避免新旧播放器实例交错事件互相污染。

**节来源**
- [exoPlayerPlugin.ts:1-200](file://src/native/exoPlayerPlugin.ts#L1-L200)

### network：网络状态封装

`network.ts` 将 `@capacitor/network` 的能力统一为模块内的状态广播：

| 接口 | 用途 |
| --- | --- |
| `getNetworkStatus()` | 异步查询连接状态和网络类型。 |
| `onNetworkChange(cb)` | 订阅网络变化，返回取消函数。 |
| `isOnline()` | 同步读取当前在线状态。 |
| `currentNetworkType()` | 同步读取最后一次网络类型。 |
| `primeNetworkStatus()` | 启动播种：先查询一次真实网络类型，避免首次变化前的初始值为 `unknown`。 |

原生侧监听网络变化；若插件不可用，则回退到浏览器的 `online` / `offline` 事件。类型映射中蜂窝网和 Wi-Fi 被保留为精确类型，其他有效连接记为 `unknown`，断线记为 `none`。

```mermaid
sequenceDiagram
    participant NetworkLayer as "network.ts"
    participant CapacitorNet as "@capacitor/network"
    participant Window as "window online/offline"

    NetworkLayer->>NetworkLayer: attachWebListeners()
    alt 原生环境可用
        NetworkLayer->>CapacitorNet: addListener('networkStatusChange')
        CapacitorNet-->>NetworkLayer: 推送 connected/type
    else 原生不可用
        Window->>NetworkLayer: online/offline 事件
    end
```

**图表来源**
- [network.ts:1-136](file://src/native/network.ts#L1-L136)

**节来源**
- [network.ts:1-136](file://src/native/network.ts#L1-L136)

### notificationScheduler：通知排期与权限诊断

通知功能由两条桥组成：

| 组件 | 作用 |
| --- | --- |
| `@capacitor/local-notifications` | 实际创建、调度、取消本地通知。 |
| `Reminder` 自定义 Bridge 插件 | 读取权限、渠道、精确闹钟、电池优化等 Capacitor 官方插件读不到的状态。 |

关键点：

- 排期必须显式携带 `channelId: REMINDER_CHANNEL_ID`，否则会走到自建默认渠道，而不是已建立的“节目提醒”高重要性渠道。
- `ensurePermission()` 会请求用户授权；`peekPermission()` 仅读取，不会弹窗。
- Web 环境下通知权限恒为 `unsupported`，排期直接报错，上层需降级为页内提示。
- 过期时间表项会修正为“当前时间 + 5 秒”，避免选择太早导致立即失败。
- 提供 `openSettings({target})` 打开通知、精确闹钟或电池优化设置，ROM 裁剪可能失败，调用方应报告原因。

```mermaid
sequenceDiagram
    participant UI as "提醒页面"
    participant Scheduler as "notificationScheduler"
    participant LocalNotif as "@capacitor/local-notifications"
    participant Reminder as "Reminder Bridge"

    UI->>Scheduler: ensurePermission()
    Scheduler->>LocalNotif: checkPermissions()
    alt 已授予
        LocalNotif-->>Scheduler: granted
        Scheduler-->>UI: 'granted'
    else 未检查/拒绝
        Scheduler->>LocalNotif: requestPermissions()
        LocalNotif-->>Scheduler: 授权结果
        Scheduler-->>UI: 'granted' | 'denied' | 'unsupported'
    end

    UI->>Scheduler: schedule(item)
    Scheduler->>LocalNotif: schedule({ channelId, schedule })
    Scheduler-->>UI: { scheduled: true }
```

**图表来源**
- [notificationScheduler.ts:1-200](file://src/native/notificationScheduler.ts#L1-L200)

**节来源**
- [notificationScheduler.ts:1-200](file://src/native/notificationScheduler.ts#L1-L200)

### updatePlugin：自动更新插件

`updatePlugin.ts` 注册一个名为 `AppUpdate` 的自定义插件，期望 Android 端实现以下能力：

| 方法 | 含义 |
| --- | --- |
| `getCurrentVersion()` | 获取当前应用版本名称和版本码。 |
| `canInstallPackages()` | 探测是否允许安装未知来源安装包。 |
| `openUnknownSourcesSettings()` | 跳转到系统设置打开安装未知来源权限。 |
| `installApk({path, sha256, versionCode})` | 安装已下载的 APK。 |

Web 环境下若无此插件，调用会抛出错误，应由上层检测可用性并提供降级路径。

**节来源**
- [updatePlugin.ts:1-21](file://src/native/updatePlugin.ts#L1-L21)

## WebView、Android 能力与安全边界

### Edge-to-edge 与 Safe Area

Capacitor 配置文件中有两处关键设置：

| 配置项 | 含义 |
| --- | --- |
| `android.adjustMarginsForEdgeToEdge: 'auto'` | 让 Capacitor 按系统栏 insets 调整 WebView 边距，覆盖状态栏和底部手势条区域。 |
| `plugins.StatusBar.overlaysWebView: false` | 使 WebView 回到状态栏下方，避免顶部控件被状态栏遮挡。 |

注释也解释了 Android 15+ 的 edge-to-edge 行为：WebView 的 CSS `env(safe-area-inset-top)` 恒为 0，因此仅靠 CSS 变量不足，必须由 Capacitor 调整边距。

### WebView 与 Android 原生能力

本项目采用典型的 Capacitor Hybrid 架构；`MainActivity` 中注册了自建插件、Spider、Drpy、Sniffer、LocalProxy、ExoPlayer、Download、MediaTool、Netdisk、KeepAwake、PlayerUi、Reminder、AppUpdate、LocalRoots 等能力：

```mermaid
graph GB
    WebView["WebView / Vue 界面"] --> CapacitorJS["Capacitor JS 运行时"]
    CapacitorJS --> Core["@capacitor/core registerPlugin"]
    Core --> CustomPlugins["自定义 Android 插件<br/>CastShare / Netdisk / Reminder / AppUpdate / LocalRoots"]
    Core --> OfficialPlugins["官方插件<br/>@capacitor/app / @capacitor/network"]
    CustomPlugins --> AndroidFramework["Android Framework<br/>System Dialog / NotificationManager / PackageManager / DocumentsContract"]
```

**图表来源**
- [castPlugin.ts:13-67](file://src/native/castPlugin.ts#L13-L67)
- [netdiskPlugin.ts:101-200](file://src/native/netdiskPlugin.ts#L101-L200)
- [notificationScheduler.ts:22-67](file://src/native/notificationScheduler.ts#L22-L67)
- [updatePlugin.ts:1-21](file://src/native/updatePlugin.ts#L1-L21)
- [localFs.ts:76-96](file://src/native/localFs.ts#L76-L96)
- [appLifecycle.ts:13-22](file://src/native/appLifecycle.ts#L13-L22)
- [MainActivity.java:54-80](file://android/app/src/main/java/com/qoder/cinema/MainActivity.java#L54-L80)

### Web 环境降级路径

| 功能 | Web 表现 |
| --- | --- |
| 返回键 | 不注册原生监听器，由浏览器后退机制处理。 |
| 网络变化 | 使用 `navigator.onLine` 和 `online/offline` 事件。 |
| 通知排期 | 权限检查返回 `unsupported`；排期抛错，由调用方降级为页面内提醒。 |
| 应用退出 | `exitApp` 为 no-op。 |
| 主题跟随 | 使用 `matchMedia` 模拟系统主题，不在 web server 外读写本机设置。 |
| ExoPlayer | 插件未启用时不走原生播放链路。 |
| 本地目录根桥 | `bridgeAvailable()` 返回 false；`capability` 返回 `mode=none`，前端按 `native_bridge_missing` 解释。 |
| 日志查看 | 非原生环境直接从 `logBus` 读取缓存条目，不进行文件系统轮询。 |
| 网盘 cookie 文件 | Web 环境的 `NetdiskWeb` 代理不参与 jar 约定路径写入；依赖 Capacitor 自定义插件和 Android 原生实现。 |

**节来源**
- [appLifecycle.ts:62-126](file://src/native/appLifecycle.ts#L62-L126)
- [network.ts:26-97](file://src/native/network.ts#L26-L97)
- [notificationScheduler.ts:90-148](file://src/native/notificationScheduler.ts#L90-L148)
- [LogsView.vue:230-300](file://src/views/LogsView.vue#L230-L300)
- [localFs.ts:96-132](file://src/native/localFs.ts#L96-L132)
- [netdiskPlugin.ts:18-23](file://src/native/netdiskPlugin.ts#L18-L23)

### 权限与安全事项

| 风险领域 | 建议 |
| --- | --- |
| 自定义方案 | 打开磁力链接等 URL 前先校验 scheme 白名单，避免注入任意 `javascript:` 或恶意 URL。 |
| 通知权限 | 先使用 `peekPermission()` 显示诊断信息，仅在排期前调用 `ensurePermission()`。 |
| 电池优化与精确闹钟 | Android 12+ 的精确闹钟需要显式授权；电池优化关闭也不是所有 ROM 都能跳转。 |
| APK 安装 | 确认 `sha256` 已在服务端和下载流程中验证，避免签名篡改；安装前再次校验路径合法性。 |
| 文件分享 | `shareFile` 使用应用私有目录相对路径；不应信任用户上传任意路径，需限制到受控根目录。 |
| 混合内容与明文 | `allowMixedContent: true` 和 `cleartext: true` 适合开发/内部调试，生产应根据后端证书配置收紧。 |
| 日志分享 | 使用 `Share.share(url: 'file://' + path)` 绕过 `content://` 不被 Share 插件接受的限制；不要拼接任意用户路径。 |
| 崩溃复制 | 复制崩溃全文时必须经过 `redactLogText`；崩溃导出文件虽经原生脱敏，但剪贴板走 JS 路径，必须补强。 |
| 脱敏口径一致性 | 新的凭据键名应首先更新 `redact.ts`，再对齐原生 `LogRedactor`，避免两边行为分裂。 |
| KV 导入通道 | 不要把手改过的 `backup-*` 或 `app-settings` 当作备份导入；白名单之外的键一律由守卫测试拒绝。 |
| 网盘 cookie | 明确告知用户 cookie 明文位于 `/sdcard/TVBox/`，无法在 App 侧加密；“退出登录”会同时删除共享文件和私有备份，并导致其他同源爬虫失效。 |
| 删除凭据行为 | 仅对 `deleteCookieFile` 这样的用户显式操作用于抛错策略；“禁用某个源”不能直接调用它，因为凭据是全设备共享的。 |
| Share 输入形式 | 分享 URL 不能使用 `convertFileSrc` 或 `toPlayableUrl` 的虚拟主机产物；必须先用 `toShareUrl(path)` 或显式 `file://` 拼接。 |
| LocalRoots 桥 | 没有在 `MainActivity` 中注册时，前端只应提示“尚未接入本地目录”，不允许抛 UNIMPLEMENTED_METHOD。 |
| SAF 授权 | 不要对用户选择的 tree uri 拼装“真实路径”；只保存 uri 并使用 `DocumentsContract` 访问。 |
| 重新授权 | `requestAccess` 不能替用户换目录；选了别的 tree 必须返回 `denied`，由用户决定是否新建根。 |

**节来源**
- [notificationScheduler.ts:1-90](file://src/native/notificationScheduler.ts#L1-L90)
- [updatePlugin.ts:1-21](file://src/native/updatePlugin.ts#L1-L21)
- [localFs.ts:13-26](file://src/native/localFs.ts#L13-L26)
- [localFs.ts:96-132](file://src/native/localFs.ts#L96-L132)
- [LocalRootsPlugin.java:32-44](file://android/app/src/main/java/com/qoder/cinema/LocalRootsPlugin.java#L32-L44)
- [LocalRootsPlugin.java:188-242](file://android/app/src/main/java/com/qoder/cinema/LocalRootsPlugin.java#L188-L242)
- [MainActivity.java:54-80](file://android/app/src/main/java/com/qoder/cinema/MainActivity.java#L54-L80)
- [capacitor.config.ts:1-39](file://capacitor.config.ts#L1-L39)
- [CrashPane.vue:90-110](file://src/components/log/CrashPane.vue#L90-L110)
- [LogsView.vue:570-620](file://src/views/LogsView.vue#L570-L620)
- [redact.ts:1-60](file://src/shared/redact.ts#L1-L60)
- [NetdiskSettingsView.vue:610-650](file://src/views/NetdiskSettingsView.vue#L610-L650)

## 配置示例与排障清单

### 启用 ExoPlayer 原生播放

1. 在设置中将 `experimentalNativePlayer` 置为 `true`。
2. 确保 Android 构建包中包含 `ExoPlayerPlugin.java` 对应的原生实现。
3. 初始化播放器前调用 `isSupported()`，并在结果为假时回退到 WebView 渲染。
4. 准备阶段传入必要的 `rect`、`title`、`subtitle`、`artworkUrl`，以确保 MediaSession 元数据正确。
5. 若出现事件错乱，确认会话标识 `sessionId` 和请求代次 `requestGeneration` 是否递增。

**节来源**
- [exoPlayerPlugin.ts:1-120](file://src/native/exoPlayerPlugin.ts#L1-L120)

### 配置边到边布局与 Safe Area

- 保持 `capacitor.config.ts` 中 `adjustMarginsForEdgeToEdge: 'auto'`。
- 如需控制状态栏外观，可保留 `StatusBar.background` 与 `overlaysWebView: false`。
- UI 层应避免硬编码顶间距；优先依赖 Capacitor 计算的 inset 或使用安全的顶部 padding。
- 测试时在 Android 15+ 机型上验证状态栏和底部手势条下是否仍有元素被遮挡。

**节来源**
- [capacitor.config.ts:1-39](file://capacitor.config.ts#L1-L39)

### 配置悬浮通知

- 优先调用 `notificationScheduler.ensurePermission()` 取得用户授权。
- 使用 `REMINDER_CHANNEL_ID` 排期，不要留空 `channelId`。
- 如需区分能力缺失和用户拒绝，分别使用 `peekPermission()` 与 `ensurePermission()`。
- 无法确定系统设置能否跳转时，使用 `openSettings(target).opened` 并结合 reason 向用户解释。

**节来源**
- [notificationScheduler.ts:68-200](file://src/native/notificationScheduler.ts#L68-L200)

### 配置投屏与外部 Intent

- 使用 `isCastShareAvailable()` 或 try-catch 包裹 share/open 调用。
- 分享文件时限定到应用私有目录，例如下载路径；不要直接使用未经校验的用户输入路径。
- 使用 `openExternal(url)` 打开磁力链接时，由调用层保证 URL 格式和 scheme 安全。

**节来源**
- [castPlugin.ts:13-67](file://src/native/castPlugin.ts#L13-L67)

### 配置自动更新

1. 调用 `getCurrentVersion()` 与服务器版本对比。
2. 下载并验证 APK 的 SHA256。
3. 检查 `canInstallPackages()`。
4. 如果不允许，调用 `openUnknownSourcesSettings()`。
5. 安装前再次校验 `versionCode` 与本地已安装版本，避免重复安装旧版本。

**节来源**
- [updatePlugin.ts:1-21](file://src/native/updatePlugin.ts#L1-L21)

### 排查与配置网盘 Cookie

| 现象 | 可能原因 | 排查步骤 |
| --- | --- | --- |
| 网盘页面提示缺少所有文件访问权限 | 尚未调用 `requestAllFilesAccess()` 或系统拒绝授权。 | 先调用 `hasAllFilesAccess()` 检测；引导用户到系统权限页授权。 |
| 显示某平台“已保存 Cookie”，但爬虫搜不到内容 | 爬虫需要 MANAGE_EXTERNAL_STORAGE，而当前进程不具备读取 `/sdcard/TVBox/` 的权限。 | 检查界面是否显示权限缺失横条；确认 `platform.saved` 只是本地存在，不代表爬虫可读。 |
| 网页登录打不开 | 登录 URL 不工作、WebView 权限被限制、或网络不通。 | 改用“手动粘贴登录态”兜底；检查 `loginWebView` 抛出的错误。 |
| 手动粘贴 Cookie 成功但未生效 | 平台名与 jar 文件命名不一致，或爬虫没有读取该约定路径。 | 核对平台 key 和实际 cookie 文件名；检查 `netdiskPlatforms.requiresNetdiskCookie`。 |
| 登录成功却仍显示 `auth_failed` | 没有调用 `sourceService.noteNetdiskRelogin()`。 | 检查 WebView 登录成功分支与手动粘贴成功分支是否都复位健康标记。 |
| 退出登录后仍然能登录 | 共享文件或私有备份至少还有一个没删干净。 | 查看 `deleteCookieFile` 返回值中 `removedShared` 与 `removedBackup`。 |
| 退出登录提示共享文件未能删除 | 没有所有文件访问权限或 jar 约定路径不可写。 | 检查系统存储权限；不要把权限失败伪装为“已退出登录”。 |
| 禁用或删除某个爬虫后其他源也被踢下线 | 误用了 `deleteCookieFile`；cookie 是平台级共享资源，不是单个源的私有数据。 | 只让用户显式的“退出登录”按钮删除；不要绑定到“禁用源”流程。 |
| 爬虫没有读取画质/线程配置 | 爬虫没有实现读取 `/sdcard/TVBox/netdisk_config.json` 或 Ext，或 App 写入失败。 | 检查 `writeNetdiskConfig()` 日志；这是尽力而为，不强求爬虫采纳。 |
| Web 环境提示网盘操作不可用 | 自定义 Netdisk 插件只在 Android 上实现；Web 侧代理不提供 jar 路径写入。 | Web 测试应只做 UI 状态演示，不做实际凭据写入。 |

### 排查本地目录根桥：IM-01 LocalRootsPlugin

| 现象 | 可能原因 | 排查步骤 |
| --- | --- | --- |
| 添加目录按钮不出现，或面板显示“尚未接入本地目录” | `MainActivity` 漏注册 `LocalRootsPlugin`，或客户端未安装包含该类的 APK。 | 确认 `registerPlugin(LocalRootsPlugin.class)` 位于 `super.onCreate()` 之前；再用 `capability()` 观察返回的 `mode`。 |
| `capability` 返回 `supported=false, mode=none` | 前端 `registerPlugin('LocalRoots')` 没有找到原生实现，走了 `NATIVE_BRIDGE_MISSING`。 | 检查 `bridgeAvailable()` 是否真的拿到插件；不要让它回 UNIMPLEMENTED_METHOD 红吐司。 |
| 选择目录后崩溃 | 系统选择了普通 file 而不是 tree URI。 | `pickedTree(result)` 会用 `isTree(uri)` 筛掉非 tree 结果，返回 null；确认日志没有 `ActivityNotFoundException`。 |
| 选择目录后重启丢失根 | `takePersistableUriPermission` 被系统拒绝。 | 日志出现 `takePersistableUriPermission refused`；提示用户换一个目录重新授权。 |
| “重新授权”一直失败 | 点了“重新授权”但用户在系统选择器里选了别的目录。 | `onReaccessPicked` 会记录警告并返回 `denied`，不会替用户改 uri。 |
| 已有目录却报“需要重新授权” | 授权台账读取失败或 OEM ROM 上 `query()` 抛 `SecurityException`。 | Java 侧按 `E_PERMISSION_REQUIRED` 处理；前端只会再多问一次用户，不会谎称目录不存在。 |
| 已有目录却报“根不可用” | `uri` 不是合法 tree，或 `getTreeDocumentId` 枚举失败。 | 检查记录里存的 uri 是否仍是 Documents tree；此时应引导“换目录”。 |
| 目录已清空却提示还有文件 | `probe` 只枚举前 200 个条目；空目录也会成功返回 `count=0`。 | 这是预期行为；用 `listPersisted` 对齐系统台账，而不是靠 probe 的数量断定目录是否有内容。 |
| 显示目录名是一串数字或乱码 | `DocumentsProvider` 返回空，退回到 `getTreeDocumentId` 尾段。 | 用 `displayNameOf` 的回退逻辑对照 log；必要时让用户重选以获得更友好的显示名。 |
| 删除目录后 still appears in persisted list | `listPersisted` 只读系统台账，`release` 失败也不抛错。 | 以 `probe` 的实际枚举结果为准；`release` 失败仅记录警告。 |
| 打包后桥报 404 | 本地插件没有进 `capacitor.plugins.json`，也没有在 `MainActivity` 注册。 | 参考 ExoPlayer、MediaTool、Netdisk、Reminder、AppUpdate 的写法，显式 `registerPlugin(...)`。 |

**节来源**
- [MainActivity.java:54-80](file://android/app/src/main/java/com/qoder/cinema/MainActivity.java#L54-L80)
- [LocalRootsPlugin.java:61-187](file://android/app/src/main/java/com/qoder/cinema/LocalRootsPlugin.java#L61-L187)
- [LocalRootsPlugin.java:188-260](file://android/app/src/main/java/com/qoder/cinema/LocalRootsPlugin.java#L188-L260)
- [localFs.ts:76-177](file://src/native/localFs.ts#L76-L177)

### 修复备份与下载导出分享问题：A6 变更说明

A6 把备份文件分享从 `await convertFileSrc(path)` 改为 `await toShareUrl(path)`，原因相同：**Share API 不接受虚拟主机 URL 或需要转换的内部路径形态**，必须使用原生的 `file://` 形式；这个改动同时也覆盖下载导出分享，并以 `tests/arch/layerBoundaries.spec.ts` 增加源码级守卫。

受影响的位置：

| 文件 | 行号范围 | 变更要点 |
| --- | --- | --- |
| `backupService.ts` | 1185 附近 | 导出备份文件时调用 `Share.share({ ..., url: await toShareUrl(path) })`，不再用 `convertFileSrc`。 |
| `downloadService.ts` | 1607 附近 | 导出已下载文件时调用 `toShareUrl(path)`，不再拼虚拟 URL 或走 `convertFileSrc`。 |
| `tests/arch/layerBoundaries.spec.ts` | Share 调用扫描规则 | 拒绝 Share 实参中出现 `convertFileSrc` 或 `toPlayableUrl` 的虚拟主机 URL；正确形式的 `file://` 不误报。 |

```mermaid
flowchart TD
    File["待分享文件<br/>backup/...json 或下载产物"] --> Path["原生路径 string<br/>例如 app-private path 或外部存储路径"]
    Path --> Convert["toShareUrl(path)<br/>构造 file:// URL"]
    Convert --> Share["Share.share({ title, url })"]
    Share --> OS["系统分享面板"]

    Bad["convertFileSrc(...) / toPlayableUrl(...)"] -.->|禁止| Guard["layerBoundaries.spec.ts<br/>捕获虚拟 URL 输入"]
```

**图表来源**
- [backupService.ts:1180-1195](file://src/services/backupService.ts#L1180-L1195)
- [downloadService.ts:1598-1620](file://src/services/downloadService.ts#L1598-L1620)
- [layerBoundaries.spec.ts:268-298](file://tests/arch/layerBoundaries.spec.ts#L268-L298)

**节来源**
- [backupService.ts:1160-1215](file://src/services/backupService.ts#L1160-L1215)
- [downloadService.ts:1570-1635](file://src/services/downloadService.ts#L1570-L1635)
- [layerBoundaries.spec.ts:268-298](file://tests/arch/layerBoundaries.spec.ts#L268-L298)

### 排查日志与崩溃分享问题

| 现象 | 可能原因 | 排查步骤 |
| --- | --- | --- |
| 有崩溃但没有崩溃 Tab | 崩溃计数器加载失败；默认 Tab 仍留在日志。 | 查看 `loadCrashCount` 捕获的错误，确认 `logApi.getCrashEvents` 可用。 |
| 日志导出后系统分享打不开 | Share 插件收到 `content://`；或者导出路径非法。 | 确认 URL 前缀是 `file://`；检查导出路径是否是应用可读路径。 |
| 分享崩溃记录报 Unsupported url | Share 插件不接受非 file:// 协议。 | 不要直接把 `result.path` 传给 Share；必须先拼接 `file://`。 |
| 用户取消分享却提示错误 | 分享面板关闭触发的 cancel/dismiss 被当成异常。 | 检查消息是否包含 `cancel` 或 `dismiss`，若是则静默返回。 |
| 崩溃复制粘贴出来包含密钥 | 复制分支绕过了原生脱敏输出；或未使用 `redactLogText`。 | 确认 `copyDetail` 中对 `detail.value.text` 调用了脱敏函数。 |
| 日志复制出来有 Cookie / token | JS 侧脱敏口径不一致，或日志模板未经过 redact。 | 更新 `redact.ts` 的 `CREDENTIAL_KEY` / `COOKIE_ATTRS` / `HINTS`，并与原生对齐。 |
| Web 环境看不到日志滚动 | 没有 `logApi.readTail`，也不具备文件系统轮询。 | Web 环境应改用 `getBuffer()` 增量追加，并按 id 去重。 |
| 日志页面一直轮询消耗电量 | 未在日志 Tab、最新明文文件或页面隐藏时停掉轮询。 | 检查 `activeTab === 'logs' && !isStaticFile && visibilityState === 'visible'`。 |
| 日志文件跨天后不增长 | 文件滚动到另一个名字，而当前 `selectedFile` 还是旧文件。 | 提示用户点击“跟随最新”，或自动切换到最新文件名。 |
| 设置改动立刻生效但未持久化 | 使用了 `void settings.update(...)` 并且底层写库失败。 | 查看 `settingsStore.error` 和 Toast；必要时改用同步更新逻辑观察返回值。 |
| 侧滑返回无效 | 组件未绑定 surface 或 `enabled` 为 false；或触摸点在水平滚动容器中。 | 检查传入的 `surface` ref 和 `enabled` ref，排除表格、横向卡片。 |
| 侧滑与列表手势冲突 | 边缘识别器没检测到拖拽，或手势被父容器抢占。 | 确认页面顶层容器未被拦截指针事件；降低手势灵敏度或缩小边缘宽度。 |
| 主题切换闪屏 | 未正确设置 `data-theme`，或 CSS 过度响应了切换过程。 | 保留 `theme-switching` 类的短时清除逻辑，并确保根节点读取 `data-theme`。 |
| 网络类型一直为 `unknown` | 未在原生环境执行 `primeNetworkStatus()`。 | 在应用冷启动时调用一次 `getNetworkStatus()` 或 `primeNetworkStatus()`。 |
| 蜂窝下载不提示二次确认 | 初始网络类型为 `unknown`，未落入 `cellular` 分支。 | 在启动时播种网络状态。 |
| 通知没响 | 未使用 `REMINDER_CHANNEL_ID`；权限被拒绝；精确闹钟被关闭；电池优化阻断。 | 通过 `getDeliveryState()` 查看渠道是否存在、渠道重要性和精确闹钟状态。 |
| 打开系统设置失败 | ROM 裁剪或缺少对应 intent。 | 捕获返回的 `reason`，并向用户给出手动引导文案。 |
| 投屏失败 | 自定义插件未打包；URI 非法；系统没有可分享内容的应用。 | 先用 `isCastShareAvailable()` 探测，再打印原始错误原因供日志采集。 |
| ExoPlayer 无法起播 | 原生插件不可用；播放列表为空；URL 或 headers 不符合 Media3 要求。 | 先查 `isSupported()`，再看 `exostate` 事件的 `errorCodeName` 和 `causeChain`。 |

### 排查 KV 键与备份白名单问题

| 现象 | 可能原因 | 排查步骤 |
| --- | --- | --- |
| 新增偏好丢失，换机后找不到 | 键未进入 `KvSchema` / `KV_EXACT_KEYS`，或未加入备份白名单。 | 先在 `kvKeys.ts` 登记；若要跨设备保留，再考虑进 `BACKUP_KV_EXACT_KEYS` 或 `BACKUP_KV_PREFIXES`。 |
| `test/arch/layerBoundaries.spec.ts` 规则 1 红 | 某个 `kvRepo.get/set/delete/has` 的键仍是裸字符串。 | 改用 `@/db/kvKeys` 导出的常量，或由 `danmakuLikeKeyOf()` 等构造函数生成键。 |
| 规则 2 红 | 视图/组件直接 `import '@/db/**'`。 | 改用 `channelPrefsService`、`aliasService`、`backupService` 等服务方法。 |
| 规则 4 红 | `BACKUP_KV_EXACT_KEYS` 或 `BACKUP_KV_PREFIXES` 与字面快照不一致。 | 核对迁移前后的用户数据快照；放宽白名单需走安全评审。 |
| 规则 5 红 | 登记表里的键字面量在视图或服务里再次出现。 | 删除重复字面量，统一指向 `kvKeys.ts`。 |
| 导入备份后 `backup-encryption-key` 被覆盖 | 手动改动了备份，或导入逻辑未按拒绝规则拦截。 | 确认 `backup-encryption-key`、`backup-index`、`backup-file:*`、`app-settings` 全部返回 `isBackupKvKey() === false`。 |
| 本地 `backup-*` 正文递归进入备份 | Web 端 `backup-file:*` 被纳入导出。 | 使用 `BACKUP_KV_PREFIXES` 中的白名单，不把 `backup-file:` 放进来。 |
| `aliasService` 的学习/查询失败 | `pauseHistoryRecording` 被开启，或 `search-aliases` 结构损坏。 | 检查全局设置和历史记录开关；`readTable()` 应能容错旧结构。 |
| 直播频道收藏未生效 | 视图仍直接调用 `kvRepo`，而不是 `channelPrefsService.listFavorites()`。 | 改由服务层写 `live-channel-favorites`。 |

**节来源**
- [kvKeys.ts:201-218](file://src/db/kvKeys.ts#L201-L218)
- [layerBoundaries.spec.ts:156-239](file://tests/arch/layerBoundaries.spec.ts#L156-L239)

## 性能与健壮性说明

- 设置加载采用单例模式，重复调用 `load()` 会直接返回已有状态；事件订阅也只建立一次，并在 `$dispose` 中清理。
- 备份调度器使用动态导入启动，失败只会记录警告，不影响主设置流程和手动备份。
- 网络监听使用 Set 维护回调，并对每个监听器单独 try-catch，防止某个监听器抛错影响其余回调。
- 通知调度使用惰性动态 import，避免 Web 首屏加载无用原生桥接代码。
- 主题切换短暂添加 `theme-switching` 类，减少全屏过渡闪烁，并延迟移除该类以兼容较长动画。
- 日志分页使用 readRange 分段拉取，最长循环 64 次，避免一次性加载巨大文件卡死。
- Web 环境日志增量基于 `logBus.getBuffer()` 并按 entry id 去重，避免重复追加。
- 分享崩溃和导出日志都会保护 busy 状态，防止重复提交多次 `Share.share`。
- `redact.ts` 只在检测到敏感关键词提示后才跑完整规则集，避免每行都扫描长令牌。
- 登记表只做常量和类型导出，对服务层仅 `import type`，避免在运行时建立 db → services 的反向依赖。
- `KV_EXACT_KEYS` / `KV_PREFIX_KEYS` / `BACKUP_KV_*` 是守卫测试的稳定探针；修改它们会改变静态分析断言，不应当成普通常量批量替换。
- Netdisk 插件所有原生调用都在 JS 层 try-catch；`deleteCookieFile` 在原生返回 `success=false` 时额外抛错，避免“退出登录”被静吞。
- A6 的 Share 路径统一通过 `toShareUrl`，避免 `convertFileSrc` 与 `toPlayableUrl` 产出不可分享的虚拟 URL。
- LocalRoots 桥对 `pickRoot`、`listPersisted`、`probe`、`requestAccess`、`release` 都做 bridge-available 短路与 try-catch，任何一层失败都要退化成可解释的 `NullishResult` 或 `'denied'`。
- `ListPersisted` 异常视为空列表，避免台账读取故障把目录面板判成不可用；最终真伪以 `probe` 为准。
- `release` 抛错不阻塞删除流程；`takePersistable` 失败后选择器仍 resolve，由前端统一返回 `null` 而不写记录。
- `openDocumentTree` 刻意不带 `CATEGORY_OPENABLE`，避免在华为 NTH_AN00 / API 31 上因 `PickActivity` 不响应 OPENABLE 而触发 `ActivityNotFoundException`。
- 故意不使用 `queryIntentActivities()` 判断 DocumentsUI 是否可用，因为 Android 11 起包可见性过滤会制造永久性的“没有活动”假阴性。

**节来源**
- [settingsStore.ts:39-66](file://src/stores/settingsStore.ts#L39-L66)
- [network.ts:21-43](file://src/native/network.ts#L21-L43)
- [notificationScheduler.ts:72-89](file://src/native/notificationScheduler.ts#L72-L89)
- [useTheme.ts:33-58](file://src/composables/useTheme.ts#L33-L58)
- [LogsView.vue:200-300](file://src/views/LogsView.vue#L200-L300)
- [redact.ts:120-180](file://src/shared/redact.ts#L120-L180)
- [kvKeys.ts:1-30](file://src/db/kvKeys.ts#L1-L30)
- [netdiskPlugin.ts:71-173](file://src/native/netdiskPlugin.ts#L71-L173)
- [backupService.ts:1180-1195](file://src/services/backupService.ts#L1180-L1195)
- [downloadService.ts:1598-1620](file://src/services/downloadService.ts#L1598-L1620)
- [localFs.ts:96-177](file://src/native/localFs.ts#L96-L177)
- [LocalRootsPlugin.java:121-260](file://android/app/src/main/java/com/qoder/cinema/LocalRootsPlugin.java#L121-L260)
- [LocalRootsPlugin.java:281-350](file://android/app/src/main/java/com/qoder/cinema/LocalRootsPlugin.java#L281-L350)

## 总结

PeanutMov 的设置、本地 KV、网盘 Cookie、本地目录根桥与原生集成遵循以下边界原则：

1. 界面通过 `settingsStore` 和 Composable 表达状态；`settingsService` 负责数据契约与持久化；`src/db/kvKeys.ts` 负责本地键的唯一来源、schema 契约和备份白名单。
2. 所有 `kvRepo` 调用点都已被守卫测试约束为登记常量或构造函数；视图/组件不允许直接 import 数据层或绕过服务层访问源适配层。
3. 备份导出不收密码、密钥、应用设置、索引和本地备份正文；只有导入记录和弹幕点赞、旧版 skip mark 前缀可进入用户数据备份；放宽白名单属于安全评审，不能让“恢复数据”变成任意 KV 写入通道。
4. 网盘 Cookie 不应用私有目录的备份宣称安全性：它以明文存放在 jar 约定路径 `/sdcard/TVBox/`，由第三方爬虫共享读取；`deleteCookieFile` 是唯一应删除共享文件与私有备份的统一入口，且只应放在用户显式的“退出登录”操作中。
5. 登录成功和手动粘贴 Cookie 后必须调用 `sourceService.noteNetdiskRelogin()`，否则受 `auth_failed` 影响的爬虫源不会重新出现在搜索候选里。
6. IM-01 本地目录根能力使用 SAF tree，不需要 `MANAGE_EXTERNAL_STORAGE` 和 `READ_MEDIA_VIDEO`；`MainActivity` 中 `registerPlugin(LocalRootsPlugin.class)` 必须位于 `super.onCreate()` 之前，否则桥返回 404；前端统一走 `src/native/localFs.ts` 的 `LocalFsProvider` 契约。
7. 主题、导航、手势、网络、通知、直播频道收藏、搜索别名的本地状态和行为，在 Web 和原生两端都要有明确降级路径。
8. 日志导出和文件分享必须使用 Share 的 `file://` URL；崩溃复制必须经 `redactLogText` 脱敏；A6 后备份和下载导出的分享路径统一由 `toShareUrl` 构造，不再使用 `convertFileSrc` 或 `toPlayableUrl`。
9. 自定义桥层不得向外抛出未解释的 `UNIMPLEMENTED_METHOD`；缺少原生实现时应返回 `NATIVE_BRIDGE_MISSING`，由 `LOCAL_FS_CAPABILITY_HINT` 告诉用户“升级到新版本后即可使用”。

开发与排障时，可以把问题归类到五个位置：

- 界面交互异常：先看 `useBackButton`、`useEdgeBackSwipe`、`useToast`、`useOnlineStatus` 和 `LogsView`。
- 数据持久化异常：先看 `settingsStore`、`settingsService` 和 `kvKeys.ts` 中对应键的登记与备份白名单。
- 网盘凭据异常：先看 `netdiskPlugin.ts` 的五类接口返回值、`NetdiskSettingsView` 的退出登录与健康复位逻辑、以及 jar 约定路径是否可写可读。
- 本地目录根异常：先看 `MainActivity` 的 `registerPlugin(LocalRootsPlugin.class)` 位置、`bridgeAvailable()` 的结果、`capability()` 的 `mode`，再用 `probe` 和 `listPersisted` 区分“需要重新授权”和“目录已消失”。
- 原生能力异常：先看插件 `isSupported()` / `isCastShareAvailable()` 等可用性与 `capacitor.config.ts` 的 WebView 配置。