# 状态管理、路由与 UI 组件

<cite>
**本文引用的文件列表**   
- [src/stores/bootstrap.ts](file://src/stores/bootstrap.ts)
- [src/router/index.ts](file://src/router/index.ts)
- [src/App.vue](file://src/App.vue)
- [src/services/events.ts](file://src/services/events.ts)
- [src/stores/libraryStore.ts](file://src/stores/libraryStore.ts)
- [src/stores/sourceStore.ts](file://src/stores/sourceStore.ts)
- [src/stores/downloadStore.ts](file://src/stores/downloadStore.ts)
- [src/stores/playerStore.ts](file://src/stores/playerStore.ts)
- [src/stores/historyStore.ts](file://src/stores/historyStore.ts)
- [src/stores/favoriteStore.ts](file://src/stores/favoriteStore.ts)
- [src/stores/settingsStore.ts](file://src/stores/settingsStore.ts)
- [src/views/SearchView.vue](file://src/views/SearchView.vue)
- [src/components/search/SearchSkippedDisclosure.vue](file://src/components/search/SearchSkippedDisclosure.vue)
- [src/services/searchAggregate.ts](file://src/services/searchAggregate.ts)
- [src/components/media/useVirtualGrid.ts](file://src/components/media/useVirtualGrid.ts)
- [tests/components/virtualGridColumns.spec.ts](file://tests/components/virtualGridColumns.spec.ts)
- [src/shared/logBus.ts](file://src/shared/logBus.ts)
- [tests/unit/logBus.spec.ts](file://tests/unit/logBus.spec.ts)
- [src/components/common/PosterImage.vue](file://src/components/common/PosterImage.vue)
- [src/stores/cacheStore.ts](file://src/stores/cacheStore.ts)
- [tests/unit/searchAutoSkippedRound.spec.ts](file://tests/unit/searchAutoSkippedRound.spec.ts)
</cite>

## 目录
1. [引言](#引言)
2. [项目结构](#项目结构)
3. [启动装配层 bootstrap](#启动装配层-bootstrap)
4. [核心 Store 职责边界](#核心-store-职责边界)
5. [搜索扩展状态与自动补搜](#搜索扩展状态与自动补搜)
6. [路由与会话恢复](#路由与会话恢复)
7. [App.vue 全局主题、Toast、TabBar 与导航元信息](#appvue-全局主题toasttabbar-与导航元信息)
8. [事件总线模式](#事件总线模式)
9. [虚拟网格列数单一来源](#虚拟网格列数单一来源)
10. [JS 日志总线 logBus](#js-日志总线-logbus)
11. [依赖关系分析](#依赖关系分析)
12. [最佳实践：新增路由、Store 与通用组件](#最佳实践新增路由store-与通用组件)
13. [性能与可观测性](#性能与可观测性)
14. [故障排查](#故障排查)
15. [结论](#结论)

## 引言
本文聚焦前端应用的状态管理、路由与 UI 组织方式，说明：

- `bootstrap.ts` 如何在 `main.ts` 中集中装配 store、后台服务与生命周期。
- 六大业务 store（`libraryStore`、`sourceStore`、`downloadStore`、`playerStore`、`historyStore`、`favoriteStore`）以及配置存储 `settingsStore` 的职责边界。
- **搜索扩展状态**：B1 变更后，`libraryStore` 新增 `searchAutoSkipped`、`searchSkippedIds`、`searchLocalTruncated`、`searchTailSuggestions`、`searchExpandedNote` 等状态；`SearchView.vue` 通过 `SearchSkippedDisclosure` 的 `autoRunning` 分支区分用户手动补搜与系统自动补搜。
- `vue-router` 的合规守卫、`meta` 语义、全屏/沉浸式/横竖屏控制和页面过渡。
- `App.vue` 的全局 theme、Toast、TabBar、左边缘手势返回和错误边界。
- 全局事件总线 `services/events.ts` 的使用约束。
- `useVirtualGrid` 的列数单一来源设计：不再以 CSS 变量作为切分依据，统一由渲染后的网格轨道数决定列数。
- `shared/logBus.ts` 提供的 JS 日志总线能力：统一包装 `console.*`、全局错误/CSP 事件采集、环形缓冲、批量写入原生 SpiderLogStore 以及 URL/token/password 脱敏。
- 带鉴权源的头像加载通路，以及清理元数据缓存时释放进程内 poster blob 的理由。
- 如何安全地添加新 route、新 store、新通用组件，并规避循环依赖。

## 项目结构
从与本文目标相关的角度划分，主要目录如下：

```mermaid
graph TB
    A["src/main.ts<br/>应用入口与日志采集"] --> B["src/stores/bootstrap.ts<br/>装配与初始化门面"]
    A --> J["src/shared/logBus.ts<br/>JS 日志总线"]
    B --> C["src/services/*<br/>下载、设置、库、源、健康等服务"]
    B --> D["src/db/*<br/>缓存、数据表仓库"]
    A --> E["src/router/index.ts<br/>路由表、合规门禁、守卫"]
    E --> F["src/views/*<br/>页面视图"]
    F --> G["src/components/*<br/>UI 组件"]
    G --> H["components/layout/<br/>AppTabBar 等布局组件"]
    G --> I["components/common/<br/>ToastHost、ConfirmDialog、PosterImage"]
    G --> K["components/media/<br/>useVirtualGrid 等媒体交互"]
    G --> L["components/search/<br/>SearchSkippedDisclosure"]
    G --> M["player/<br/>播放器相关组件"]
    F --> N["views/LogsView.vue<br/>Web 环境查看缓冲日志"]
```

- **`src/stores/bootstrap.ts`**：集中暴露“只读入口”——合规门禁、设置预热、演示数据种子、下载队列、会话恢复、订阅自动刷新、爬虫预热、缓存清扫、豆瓣运行时、Toast 桥接。
- **`src/router/index.ts`**：定义所有 `RouteRecordRaw`，并通过 `ComplianceGateLike` 接口隔离对 settings 实现的直接引用。
- **`src/App.vue`**：根组件挂载全局交互能力，如主题、网络状态、左边缘返回、错误边界、分享封面共享元素、提醒通知。
- **`src/services/events.ts`**：类型化的轻量事件总线，由服务和 store 在写操作后发出，页面或 store 订阅变化。
- **`src/services/searchAggregate.ts`**：纯函数跨源聚合检索；分组视图数据源在 libraryStore 内，按窗口合并再发布，避免每次渐进结果都全量重算归组、去重与三级排序。
- **`src/views/SearchView.vue`**：展示搜索结果与跳过源披露；把 `library.searchSkippedIds`、`library.searchAutoSkipped`、`library.searchTailSuggestions`、`library.searchExpandedNote` 等传给 UI 子组件。
- **`src/components/search/SearchSkippedDisclosure.vue`**：跳过源披露卡片，根据 `autoRunning` 在「正在自动补搜」与「请用户继续搜索剩余」两条文案之间切换。
- **`src/components/media/useVirtualGrid.ts`**：虚拟网格 composable，负责海报墙与直播列表中的虚拟化滚动、可视条目切片、占位高度与按索引跳转。
- **`src/components/common/PosterImage.vue`**：懒加载海报图组件，支持骨架态、失败占位、title 兜底图，以及在传入 `sourceId` 时对可鉴权源走「带头取字节 → blob」通路。
- **`src/stores/cacheStore.ts`**：本地缓存清理能力，删除磁盘上的媒体/线路/剧集/分类缓存；同时调用 `authedPosterService.clear()` 释放进程内 poster blob。

**章节来源**
- [src/stores/bootstrap.ts:1-200](file://src/stores/bootstrap.ts#L1-L200)
- [src/router/index.ts:1-200](file://src/router/index.ts#L1-L200)
- [src/App.vue:1-200](file://src/App.vue#L1-L200)
- [src/services/searchAggregate.ts:1-200](file://src/services/searchAggregate.ts#L1-L200)
- [src/views/SearchView.vue:120-160](file://src/views/SearchView.vue#L120-L160)
- [src/components/search/SearchSkippedDisclosure.vue:1-76](file://src/components/search/SearchSkippedDisclosure.vue#L1-L76)
- [src/shared/logBus.ts:1-252](file://src/shared/logBus.ts#L1-L252)
- [src/components/media/useVirtualGrid.ts:1-60](file://src/components/media/useVirtualGrid.ts#L1-L60)
- [src/components/common/PosterImage.vue:1-197](file://src/components/common/PosterImage.vue#L1-L197)
- [src/stores/cacheStore.ts:1-120](file://src/stores/cacheStore.ts#L1-L120)

## 启动装配层 bootstrap
### 角色定位
`bootstrap.ts` 是 UI 层的启动门面，负责把以下对象按正确时序挂到应用中：

| 初始化项 | 作用 | 是否阻塞启动 | 失败处理 |
|---|---|---:|---|
| `complianceGate` | 向 router 提供合规版本读取接口 | 否 | 未注册时视为未同意 |
| `initSettings()` | 预取设置到内存缓存 | 否 | 记录日志 |
| `initLineHealth()` | 加载线路健康记忆 | 否 | 记录日志 |
| `ensureDemoData()` | 幂等写入演示媒体与源 | 否 | 记录日志 |
| `initSessionRestore(router)` | 在挂载 router 前绑定会话恢复守卫 | 是，必须等待 | 回退首屏首页行为 |
| `initDownloads()` | 坏任务修复、僵尸检测、HLS 检查、生命周期监听 | fire-and-forget | 记录日志 |
| `initDoubanRuntime()` | 为豆瓣源接入真实播放地址解析 | 否 | 记录日志 |
| `initSubscriptionAutoRefresh()` | 24 小时 TTL 去重的订阅自动刷新 | fire-and-forget | 服务层吞错 |
| `initSpiderWarmup()` | 后台预热爬虫 jar | fire-and-forget | 不抛出 |
| `initCacheSweep()` | LRU + TTL 清理弹幕与 EPG 缓存 | fire-and-forget | 记录警告 |
| `bindAppToasts()` | 服务层事件 → 全局 Toast | 同步注册 | 仅能调 Pinia，需在 Pinia 之后 |

```mermaid
flowchart TD
    Start(["应用启动"]) --> InstallLog["installConsoleCapture<br/>捕获 console.* / error / rejection / CSP"]
    InstallLog --> CreateApp["创建 Vue App 与 Pinia"]
    CreateApp --> Gate["注入合规门禁"]
    Gate --> ToastBridge["绑定 Toast 桥接"]
    ToastBridge --> Settings["预热设置"]
    Settings --> Seeds["并行：线路健康 + 演示数据"]
    Seeds --> DownloadInit["后台初始化下载队列"]
    DownloadInit --> Douban["初始化豆瓣播放运行时"]
    Douban --> SubRefresh["启动订阅自动刷新"]
    SubRefresh --> SpiderWarm["启动爬虫预热"]
    SpiderWarm --> CacheSweep["触发缓存清扫"]
    CacheSweep --> SessionRestore["等待会话恢复接线"]
    SessionRestore --> MountRouter["挂载 router 并完成就绪"]
    MountRouter --> MountApp["挂载 #app"]
```

### 关键设计原则
1. **SCF 入口不直连 Service**：`main.ts` 只 import `bootstrap.ts` 中的纯函数，避免突破 UI 包导入白名单。
2. **所有失败都“轻量降级”**：除了会话恢复和 router 安装本身，其他初始化均 catch 后只记日志，不允许出现冷启动白屏。
3. **会话恢复必须在 `app.use(router)` 之前完成**：否则首次替换路由会先挂载 Home，再跳转到播放页，用户可见闪烁跳转。
4. **下载链路的“清洗顺序不可变”**：本地坏任务修复、僵尸任务检测、HLS 完整性检查、bootstrap、离线转封装迁移，每一步的顺序都被注释明确约束。
5. **事件桥接必须复用 `uiStore.toast`**：服务层不需要知道 Toast，只需通过 `appEvents` 派发 `{ text, type }`。
6. **日志采集在最外层尽早执行**：`main.ts` 在创建 Vue App 之前就调用 `installConsoleCapture()`，使启动早期的 logger 与裸 `console` 都不会因 logBus 内部异常而中断正常流程。

**章节来源**
- [src/stores/bootstrap.ts:1-200](file://src/stores/bootstrap.ts#L1-L200)

## 核心 Store 职责边界

### libraryStore：媒体库与聚合搜索
| 维度 | 说明 |
|---|---|
| 状态主体 | 分类、筛选条件、当前列表、分页、加载中状态、错误、详情页、搜索结果组、搜索范围、可播性缓存、搜索扩展诊断状态 |
| 数据来源 | `libraryService.list`、`loadDetail`、`playabilityService.statusOf`、`lineHealthService`、`searchAggregate` |
| 事件参与 | 通过 `useSourceStore` 获取源健康与延迟；结果聚合完成后由可播性服务批量预检 |
| 复杂计算 | 渐进式结果窗口合并、可播性过滤代表条目、健康优先排序、最近添加、分类与聚合分组 |
| 边界 | 不直接写库；请求与写逻辑在 service；这里维护“展示态 + 分页 + 搜索结果聚合视图 + 搜索扩展状态” |

典型参考路径：
- [libraryStore:1-60](file://src/stores/libraryStore.ts#L1-L60)
- [libraryStore:120-220](file://src/stores/libraryStore.ts#L120-L220)
- [libraryStore:220-360](file://src/stores/libraryStore.ts#L220-L360)

**章节来源**
- [src/stores/libraryStore.ts:1-200](file://src/stores/libraryStore.ts#L1-L200)

### sourceStore：视频源与健康治理
| 维度 | 说明 |
|---|---|
| 状态主体 | 全部源、启用源、当前源、加载/校验状态、健康进度、订阅摘要、健康中心批量动作与趋势 |
| 数据来源 | `sourceService.list`、`sourceService.getDefault`、`healthCenterService`、`liveService` |
| 事件参与 | 订阅 `sources:changed` 做增量 reload；订阅 `sources:healthProgress` 显示批量测速 |
| 并发保护 | 批量治理使用最多 4 个 runner；批内单项失败不中断，结束后统一刷新 |
| 边界 | 提供 UI 需要的契约，例如测试连接反馈、健康摘要、失败分布、趋势点；持久化交给 `sourceService` |

```mermaid
sequenceDiagram
    participant UI as "源管理 UI"
    participant Store as "sourceStore"
    participant Event as "appEvents"
    participant Service as "sourceService / healthCenterService"

    UI->>Store: load()
    Store->>Service: list()
    Service-->>Store: 源列表
    Store->>Event: 订阅 sources:changed
    UI->>Store: 执行健康治理
    Store->>Service: 发送健康事件
    Event-->>Store: sources:healthProgress
    Store->>UI: 更新 progress
```

**图表来源**
- [src/stores/sourceStore.ts:1-140](file://src/stores/sourceStore.ts#L1-L140)
- [src/stores/sourceStore.ts:140-260](file://src/stores/sourceStore.ts#L140-L260)

**章节来源**
- [src/stores/sourceStore.ts:1-200](file://src/stores/sourceStore.ts#L1-L200)

### downloadStore：下载任务与汇总
| 维度 | 说明 |
|---|---|
| 状态主体 | 任务列表、汇总、LoadState、错误、后处理阶段、滑窗速率统计 |
| 数据来源 | `downloadService.list`、`getSummary`、`create`、`pause`、`resume`、`cancel`、`remove`、`preflightSize` |
| 事件参与 | 首次 `load` 后订阅 `downloadService.on('download')`，实时更新单个任务、队列汇总和后处理状态 |
| 边界 | UI 只看到任务、速率和汇总；引擎实现、排队、限速、断点续传、重命名、字幕后处理都在 service 层 |
| 典型模式 | 批量写操作完成后主动 `refresh()`，与事件增量更新互补 |

典型参考路径：
- [downloadStore:1-40](file://src/stores/downloadStore.ts#L1-L40)
- [downloadStore:40-140](file://src/stores/downloadStore.ts#L40-L140)
- [downloadStore:140-240](file://src/stores/downloadStore.ts#L140-L240)

**章节来源**
- [src/stores/downloadStore.ts:1-200](file://src/stores/downloadStore.ts#L1-L200)

### playerStore：播放器瞬时状态
| 维度 | 说明 |
|---|---|
| 状态主体 | 媒体、剧集、线路、播放状态、时间、缓冲、音量、亮度、全屏、字幕、码率、画质、错误、引擎类型 |
| 数据来源 | 由播放器控制器、引擎回调、全屏与横竖屏控制器写入 |
| 重要约定 | 高频字段不直接落库；进度落库走 `ProgressReporter` 与播放器链 |
| API 设计 | 提供 `reset()` 与 `patch(partial)`，减少高帧率更新时的响应式抖动 |

```mermaid
classDiagram
    class PlayerStore {
        +string|nil mediaId
        +string|nil episodeId
        +boolean playing
        +number currentTime
        +number duration
        +number volume
        +number brightness
        +boolean fullscreen
        +SubtitleTrack[] subtitles
        +string engineKind
        +number progress
        +reset() void
        +patch(partial) void
    }
```

**图表来源**
- [src/stores/playerStore.ts:1-178](file://src/stores/playerStore.ts#L1-L178)

**章节来源**
- [src/stores/playerStore.ts:1-178](file://src/stores/playerStore.ts#L1-L178)

### historyStore：观看历史与续播推荐
| 维度 | 说明 |
|---|---|
| 状态主体 | 历史记录、正在看列表、LoadState、错误 |
| 数据来源 | `historyService.listWithContinueWatching`、`saveProgress`、`remove`、`clear` |
| 事件参与 | 订阅 `history:changed`；通过 `running` + `rerunRequested` 折叠风暴事件 |
| 防抖设计 | 如果写操作期间已有轮次在跑，直接等那一次读取；若写后又收到事件，则补读一轮，宁可多查也不漏掉事务快照后的写入 |
| 辅助方法 | `progressOf`、`resolveProgress`、`resolveLatestProgress`、$dispose |

```mermaid
flowchart TD
    Event["收到 history:changed"] --> Running{"已有 refresh 在运行？"}
    Running -->|是| MarkRerun["标记 rerunRequested = true"]
    Running -->|否| NewRun["创建 running 协程"]
    NewRun --> DoRead["read() 全量加载"]
    DoRead --> CheckFlag{"rerunRequested ?"}
    MarkRerun --> Exit["退出本次刷新"]
    CheckFlag -->|是| ReadAgain["再次 read()"]
    CheckFlag -->|否| Done["清除 running"]
```

**图表来源**
- [src/stores/historyStore.ts:40-120](file://src/stores/historyStore.ts#L40-L120)

**章节来源**
- [src/stores/historyStore.ts:1-140](file://src/stores/historyStore.ts#L1-L140)

### favoriteStore：收藏
| 维度 | 说明 |
|---|---|
| 状态主体 | 收藏列表、排序、LoadState、错误 |
| 数据来源 | `favoriteService.list`、`toggle`、`remove` |
| 竞态保护 | 使用 `refreshSeq` 自增序列，晚到的旧快照丢弃，防止收藏按钮回跳 |
| 便利方法 | `isFavorite(sourceId, mediaId)` |

典型参考路径：
- [favoriteStore:1-30](file://src/stores/favoriteStore.ts#L1-L30)
- [favoriteStore:30-88](file://src/stores/favoriteStore.ts#L30-L88)

**章节来源**
- [src/stores/favoriteStore.ts:1-88](file://src/stores/favoriteStore.ts#L1-L88)

### settingsStore：应用设置与主题
| 维度 | 说明 |
|---|---|
| 状态主体 | 完整 `AppSettings`、ready、错误、各子段 computed |
| 数据来源 | `settingsService.get`、`update`、`acceptCompliance`、`resetAllData` |
| 副作用 | `load` 成功后动态启动备份调度器，且捕获异常不影响设置加载 |
| 非阻塞写入 | `updateNonBlocking` 用于滑块/开关场景，失败通过 `appEvents.emit('toast', ...)` 提示 |
| 事件参与 | 订阅 `settings:changed` 自动重载 |

典型参考路径：
- [settingsStore:1-60](file://src/stores/settingsStore.ts#L1-L60)
- [settingsStore:100-159](file://src/stores/settingsStore.ts#L100-L159)

**章节来源**
- [src/stores/settingsStore.ts:1-159](file://src/stores/settingsStore.ts#L1-L159)

## 搜索扩展状态与自动补搜

### B1 引入的五项搜索扩展状态
`libraryStore` 在搜索流程之外新增了一组“搜索结果未能覆盖全部候选源”的诊断与补救状态，使空态和结果态都能解释“为什么结果可能不完整”，并把后续动作交还给用户。

| 状态 | 类型 | 含义 | 写入点 |
|---|---|---|---|
| `searchSkippedIds` | `string[]` | 全局截止（约 28s）后因超时仍未启动远程搜索的源 ID | `searchScrape` 结果回填、局部重试追加、自动补搜追加 |
| `searchAutoSkipped` | `boolean` | 当前是否在“首轮收口后自动补搜”那一批没启动的源 | 自动补搜入口置真，收尾置假 |
| `searchLocalTruncated` | `boolean` | 本地库的子串扫描被时间预算截断，靠后的整片源没扫到 | `searchScrape` 结果回填、补搜结果回填 |
| `searchTailSuggestions` | `string[]` | 原词 0 结果时按后缀拆出的尾词建议芯片 | 空态时调用 `buildTailSuggestions(trimmed)` |
| `searchExpandedNote` | `string \| null` | 原词 0 结果时用某扩展词救回结果，显示“已按『××』扩展查找” | 选中某个扩展变体后填入对应 variant |

这些状态的职责是互相解耦的：`searchSkippedIds` 表示“远程还有源没试”，`searchLocalTruncated` 表示“本地只扫了前面一段记录”。两者下一步动作不同，合并在一起只会让两条信息互相干扰，因此各自维护独立布尔与数组。

重置入口 `searchReset()` 会清空 `searchSkippedIds`、`searchLocalTruncated`、`searchTailSuggestions`、`searchExpandedNote`，保证换词或进入新一轮搜索时不残留上一轮的提示。

**章节来源**
- [src/stores/libraryStore.ts:70-95](file://src/stores/libraryStore.ts#L70-L95)
- [src/stores/libraryStore.ts:550-580](file://src/stores/libraryStore.ts#L550-L580)
- [src/stores/libraryStore.ts:590-630](file://src/stores/libraryStore.ts#L590-L630)
- [src/stores/libraryStore.ts:700-720](file://src/stores/libraryStore.ts#L700-L720)
- [src/stores/libraryStore.ts:850-870](file://src/stores/libraryStore.ts#L850-L870)

### searchAutoSkipped：自动补搜的生命周期
`searchAutoSkipped` 与 `searchRetrying` 分开表达两种意图：

| 标记 | 谁触发 | 界面语义 |
|---|---|---|
| `searchRetrying` | 用户点击“重试/补搜” | 禁用“继续搜索剩余”按钮 |
| `searchAutoSkipped` | 系统在首轮收口后发现 `skippedSourceIds` 非空 | 把披露卡改为“正在自动补搜剩余 N 个”，并发起只有这批源的追加搜索 |

自动补搜的完整流程：

1. 首轮 `searchScrape` 返回后，如果 `result.skippedSourceIds.length > 0`，立即进入自动补搜分支。
2. 在补搜函数内部把 `searchAutoSkipped.value = true`，并在 finally 中确保最终置 `false`；即使中途 abort 也不会悬停。
3. 补搜参数为 `{ sourceIds: searchSkippedIds, forceAll: true, keyword, signal }`，即只带上轮没有启动的源，但用全部搜索策略重新执行。
4. 补搜结果汇入 `searchResultsAll`，从而触发窗口合并与 groupSearchResults 重算；同时累积新的 `skippedSourceIds` 与可能的 `localTruncated`。
5. 如果补搜结束仍留下缺口，`searchSkippedIds` 保持非空，披露卡片仍然显示“剩余 N 个”，用户可以继续手工触发下一轮。

测试 `tests/unit/searchAutoSkippedRound.spec.ts` 覆盖了以下关键行为：

| 场景 | 期望 |
|---|---|
| 首轮留下 skipped：自动追加一轮 | 第二调用只带未启动源，`forceAll=true` |
| 补搜结果并入当前列表 | 缺口清零后不再报 skipped |
| 多轮依次收窄 | 每轮都只附加上轮留下的缺口 |
| 用户手动触发 vs 自动触发 | 补搜函数仍能被外部显式调用 |
| abort 信号可用 | 页面切换或新搜索时自动补搜能被取消 |
| 同一关键字重复补搜 | 每次都能拿到新的 aborted signal |

**章节来源**
- [src/stores/libraryStore.ts:850-870](file://src/stores/libraryStore.ts#L850-L870)
- [tests/unit/searchAutoSkippedRound.spec.ts:100-365](file://tests/unit/searchAutoSkippedRound.spec.ts#L100-L365)

### SearchView.vue 如何使用这些状态
SearchView 把这些状态分别用于空态描述、顶部诊断区、尾部提示、扩展词救回提示以及两个位置的 Skip 披露卡片：

| 位置 | 消费的状态 | 表现 |
|---|---|---|
| `emptyDescription` | `hasSkipped`（由 `searchSkippedIds.length > 0` 推导） | 空态下输出“仅搜索了 X / N 个源，剩余 Y 个因超时未搜索” |
| 本地诊断条 | `searchLocalTruncated` | 输出“本地缓存只扫描了前面一部分记录…” |
| 跳过源披露 | `searchSkippedIds.length` + `searchAutoSkipped` | 通过 `autoRunning` prop 区分两段文案 |
| 扩展词救回提示 | `searchExpandedNote` | “原词没搜到，已按『××』扩展查找” |
| 尾词建议芯片 | `searchTailSuggestions` | 一组可点击 chip 重新搜索 |

Skip 披露卡片会在默认分组视图和按源平铺视图中各出现一次，因此测试断言模板中出现 `:skipped-count` 与 `:auto-running="library.searchAutoSkipped"` 的次数都是 3（含一处只在特定条件下渲染的片段）。

**章节来源**
- [src/views/SearchView.vue:120-160](file://src/views/SearchView.vue#L120-L160)
- [src/views/SearchView.vue:470-485](file://src/views/SearchView.vue#L470-L485)
- [src/views/SearchView.vue:640-750](file://src/views/SearchView.vue#L640-L750)
- [tests/unit/searchAutoSkippedRound.spec.ts:355-365](file://tests/unit/searchAutoSkippedRound.spec.ts#L355-L365)

### SearchSkippedDisclosure：autoRunning 分支
`SearchSkippedDisclosure` 是一个无状态提示卡，只接受四个 props，其中 `autoRunning` 是 B1 新增的关键分歧点：

| prop | 类型 | 语义 |
|---|---|---|
| `candidates` | `number` | 实际参与搜索的源数量 |
| `skippedCount` | `number` | 未启动的源数量 |
| `busy` | `boolean` | 是否正处于任何搜索进行中 |
| `retrying` | `boolean` | 用户是否正在手动触发补搜 |
| `autoRunning` | `boolean`（B1 新增） | 系统是否在自动补搜这批未启动的源 |

文案分支：

- **`autoRunning === true`**：`剩余 N 个源正在自动补搜（超时窗口 X / N 个已出结果）`。按钮保持可点，因为用户仍可强制触发下一次“补剩余”；不过此时主要目的是告知，而不是催促操作。
- **`autoRunning === false`**：`仅搜索了 X / N 个源，剩余 N 个因超时未搜索`，按钮文案是 `继续搜索剩余 N 个源`。

这个分支的存在是为了弥补一个体验缺陷：全局截止时间只阻止“新源启动”，所以真正发起的爬虫搜索远小于候选源数，此前这条信息只在空态出现，结果态永远看不到；现在空态与结果态都渲染，而“已经在跑了”与“需要用户动手”必须能用同一条卡片表达清楚，否则会让用户以为结果是最终的。

注意：当前文案仍通过字符串拼接 `skippedCount`、`candidates`、`(candidates - skippedCount)` 得出数字，因此 `skippedCount <= candidates` 的不变式来自调用方；`searchAutoSkipped` 并不改变这两个值的计算，只改变“这段结果是否已被系统接管”的声明。

**章节来源**
- [src/components/search/SearchSkippedDisclosure.vue:1-76](file://src/components/search/SearchSkippedDisclosure.vue#L1-L76)

### 关于 group 与 hasSkippedSearchResults
需要澄清的是：本仓库当前的 `SearchResultGroup` 定义位于 `src/types/index.ts`，只包含 `key`、`root`、`title`、`year`、`items` 五个字段，**没有 `hasSkippedSearchResults` 字段**。跳过源信息在搜索流程中属于 `libraryStore` 的顶层展示状态（`searchSkippedIds`、`searchAutoSkipped`、`searchLocalTruncated`），而不是每个组的属性。`groupSearchResults` 在 `src/services/searchAggregate.ts` 中只关心分组、去重、组内排序与相关度计算；`hasSkippedSearchResults` 并非当前实体的字段，也不应在该层承担“本次搜索结果是否有缺失”的诊断职责。

如果需要把“分组级是否需要补充说明”的信息带到 UI，应先在类型与聚合函数中加入明确的新字段，并以 `types/index.ts` 与 `searchAggregate.ts` 为唯一证据落地，而不是沿用已有的展示状态反向塞入组内。

**章节来源**
- [src/types/index.ts:447-458](file://src/types/index.ts#L447-L458)
- [src/services/searchAggregate.ts:390-440](file://src/services/searchAggregate.ts#L390-L440)

## 路由与会话恢复

### 路由结构与 meta 语义
路由以 `RouteRecordRaw` 定义，常用 meta 字段包括：

| meta 字段 | 含义 | 影响 |
|---|---|---|
| `requiresLayout` | 是否需要 TabBar 布局 | `App.vue` 用该值决定是否渲染 `AppTabBar` |
| `tab` | TabBar 上对应哪个标签 | 用于选中态匹配 |
| `depth` | 页面层级深度 | 决定前进、后退或淡入过渡 |
| `title` | 页面标题 | 便于分享页或调试 |
| `immersive` | 沉浸式页面 | 关闭左边缘右滑返回，适合播放器 |
| `name` | 路由名 | 编程导航、条件判断 |

例如：

- `/` 首页：`requiresLayout=true`，`tab=home`，`depth=0`。
- `/player/:mediaId/:episodeId?`：`immersive=true`，`depth=2`。
- 二级设置页通常 `requiresLayout=false`，`depth=1`。

**章节来源**
- [src/router/index.ts:1-200](file://src/router/index.ts#L1-L200)

### 合规守卫
router 不直接引用 `settingsService`，而是通过 `ComplianceGateLike` 注入：

```mermaid
sequenceDiagram
    participant Router as "router 守卫"
    participant Gate as "ComplianceGateLike"
    participant Bootstrap as "bootstrap.complianceGate"
    participant Service as "settingsService"

    Router->>Gate: get()
    Gate->>Bootstrap: get()
    Bootstrap->>Service: get()
    Service-->>Bootstrap: 设置
    Bootstrap-->>Gate: complianceVersion + acceptedAt
    Router->>Gate: isComplianceAccepted(version)
    Gate-->>Router: 允许或拒绝
```

判定规则：
- 门禁未注册：视为未同意。
- `complianceAcceptedAt` 为空：未同意。
- `complianceVersion` 低于常量：未同意。
- 读取 DB 报错：放行导航，避免数据库异常导致首页不可用。

白名单路由 `welcome`、`compliance` 不会陷入反复重定向。

**图表来源**
- [src/router/index.ts:1-80](file://src/router/index.ts#L1-L80)
- [src/stores/bootstrap.ts:23-41](file://src/stores/bootstrap.ts#L23-L41)

**章节来源**
- [src/router/index.ts:1-80](file://src/router/index.ts#L1-L80)

### 全屏、沉浸式与横竖屏
- **全屏与沉浸**：`playerStore.fullscreen`、`playerStore.levelSource`、播放器引擎共同管理画面；`App.vue` 根据 `route.meta.immersive` 禁用边缘右滑。
- **横竖屏**：由播放器模块内的横竖屏控制器与原生播放链协调，store 只持有当前状态供 UI 渲染。
- **切换策略**：普通页面使用 `depth` 控制滑动方向；`player` 等页面因为需要保持控制器状态，`App.vue` 对 `player` 路由改用稳定的 key，仅换参数而不重建宿主。

本节涉及的主要文件：
- `playerStore` 保留播放键位。
- `App.vue` 处理沉浸式页面的边缘手势屏蔽。
- 浏览器全屏与原生播放器能力由播放器控制模块承担。

**章节来源**
- [src/stores/playerStore.ts:1-60](file://src/stores/playerStore.ts#L1-L60)
- [src/App.vue:40-120](file://src/App.vue#L40-L120)

### 页面过渡
`App.vue` 使用 `<Transition>` 包裹 `RouterView`，并根据前一页和目标页的 `depth` 选择过渡名称：

| 条件 | 过渡 |
|---|---|
| 共享封面播放中 | 淡入 |
| `toDepth > fromDepth` | 向左推进 |
| `toDepth < fromDepth` | 向右滑回 |
| `toDepth == fromDepth` | 淡入（适合 Tab 切换） |

为避免连续导航造成离开区卡住，代码不使用 `mode="out-in"`，而是依靠深度快照 `prevDepth`。

```mermaid
flowchart TD
    Nav["路由导航 to(from)"] --> Snapshot["保存 from.meta.depth 到 prevDepth"]
    Snapshot --> Compare{"toDepth vs prevDepth"}
    Compare -->|更大| SlideLeft["slide-left"]
    Compare -->|更小| SlideRight["slide-right"]
    Compare -->|相等| Fade["fade"]
    Fade --> EnterFinish["入场完成后可释放分享封面"]
```

**图表来源**
- [src/App.vue:27-120](file://src/App.vue#L27-L120)

**章节来源**
- [src/App.vue:1-180](file://src/App.vue#L1-L180)

## App.vue 全局主题、Toast、TabBar 与导航元信息

### 全局能力总览
`App.vue` 承担“跨页面容器”职责，而非单纯放一个 `RouterView`：

| 能力 | 机制 | 注意事项 |
|---|---|---|
| 主题 | `useTheme()` 结合 `settingsStore`，设置 ready 后设定初始主题 | 读取失败不阻断启动 |
| 网络状态 | `useOnlineStatus()` 驱动 `uiStore.isOffline` | 由 UI 侧消费 |
| Toast | `useToast()` 作为确认框和轻提示宿主 | 同时承接 `bindAppToasts` 的服务层事件 |
| TabBar | 仅在 `route.meta.requiresLayout === true` 时渲染 | 首页、媒体库、直播、下载、我的等一级页 |
| 左边缘右滑返回 | `useEdgeBackSwipe` + `canGoBack` | `meta.immersive` 时禁用 |
| 底部返回兜底 | `setBackFallback` | 有来路就返回；无历史但停在二级页时回首页 |
| 错误边界 | `onErrorCaptured` | 捕获未处理异常到可恢复错误状态 |
| 分享封面共享元素 | `useSharedElement` | 封面共享时强制 fade |
| 播放期结束会话 | `router.afterEach` 中离开 `player` 复位连看计数 | 逐集切换不触发 |
| 提醒通知 | `reminderService.startAutoReconcile` | 卸载时必须停止 |

### layout 与 common 的组织原则
- **`components/layout`**：承载全局框架级组件，如 `AppTabBar`。
- **`components/common`**：跨页面复用的基础控件，如 `ToastHost`、`ConfirmDialog`、`SafeModeBanner`、`PosterImage`。
- **其他 feature 目录**：`download`、`player`、`media`、`source`、`live`、`settings`、`search` 等，存放功能域专属 UI 片段。
- **组合方式**：页面组合布局与通用组件；store 不负责渲染逻辑；service 不负责 UI。

**章节来源**
- [src/App.vue:1-180](file://src/App.vue#L1-L180)

## 事件总线模式

### 设计目标
`events.ts` 是一个轻量、类型安全的事件总线，用于解耦“数据层”和“UI/store”。它的设计要点：

| 属性 | 行为 |
|---|---|
| 类型映射 | `AppEventMap` 严格约束事件名与载荷 |
| 订阅返回取消函数 | store 可在 `$dispose` 或作用域结束时取消 |
| 同步派发 | 所有处理器在当前 tick 依次调用 |
| 单点容错 | 任一处理器抛错被 catch 并记录，不影响其它订阅者 |
| 不含 DOM 引用 | 服务层可直接使用 |
| 测试辅助 | 提供 `clear()` |

### 已定义事件分类
- **源类**：`sources:changed`、`sources:health`、`sources:healthProgress`
- **媒体类**：`library:changed`
- **直播类**：`live:changed`
- **历史类**：`history:changed`
- **收藏类**：`favorites:changed`
- **下载类**：`downloads:changed`、`local:missing`
- **设置类**：`settings:changed`
- **用户提示**：`toast`
- **播放链路**：`play:stage`
- **离线优化**：`offline:optimize`

```mermaid
graph LR
    Writer["任意 service / store<br/>写出数据"] --> Bus["appEvents"]
    Bus --> ListenerA["sourceStore 订阅 sources:changed"]
    Bus --> ListenerB["downloadStore 订阅 download"]
    Bus --> ListenerC["historyStore 订阅 history:changed"]
    Bus --> ListenerD["favoriteStore 订阅 favorites:changed"]
    Bus --> ListenerE["bootstrap 订阅 toast/local:missing"]
```

**图表来源**
- [src/services/events.ts:1-83](file://src/services/events.ts#L1-L83)
- [src/stores/sourceStore.ts:120-190](file://src/stores/sourceStore.ts#L120-L190)
- [src/stores/downloadStore.ts:40-120](file://src/stores/downloadStore.ts#L40-L120)
- [src/stores/historyStore.ts:80-130](file://src/stores/historyStore.ts#L80-L130)
- [src/stores/favoriteStore.ts:30-70](file://src/stores/favoriteStore.ts#L30-L70)
- [src/stores/bootstrap.ts:170-197](file://src/stores/bootstrap.ts#L170-L197)

### 使用约束
1. 服务层 emit 的是“已落库的事实”，不是待办事项。
2. UI 层一般通过 store 或 `useToast()` 消费，而不是直接从 `appEvents` 渲染。
3. 所有订阅必须在适当时机取消，store 的 `$dispose` 或组件 `onUnmounted` 应成对释放。
4. 不要在 event handler 里发起长 IO；IO 应该包装为异步 action，handler 只做状态指派。

**章节来源**
- [src/services/events.ts:1-83](file://src/services/events.ts#L1-L83)

## 虚拟网格列数单一来源

`useVirtualGrid` 是一个面向大量卡片列表的虚拟化 composable，主要被海报墙和直播列表使用：

| 输入 | 含义 |
|---|---|
| `items` | 条目数据，返回数组 |
| `columns` | 兜底列数，只在量不到渲染网格轨道时使用 |
| `paddingX` | 网格左右合计水平内边距 |
| `showMeta` | 控制行高公式中的标题区高度 |
| `enabled` | 用于测试或降级，关闭虚拟化 |
| `rowStride` | 可选行步长；没有时按“列宽×3/2+标题区”推导 |

输出包含 `visibleItems`、`active`、`padTop`、`padBottom`、`startIndex`、`refresh`、`scrollToIndex`，其中 `visibleItems` 与 `startIndex` 是虚拟化坐标的关键。

### 列数来源变更
此前实现中，行数、切片和 `startIndex` 分别参考 `options.columns()` 和 CSS 变量 `--layout-grid-columns`：

- 调用方 PosterGrid/LiveView 传给 columns 的值写死成 2。
- 网页在 ≥600px 时 `--layout-grid-columns` 为 3，≥900px 时为 4。
- 结果是行数按 2 列算，切片却按 3 或 4 列切，平板、横屏和 TV 上后半段直接错位。

当前实现改为：

1. **列数唯一来源是 `ref(columns)`**。
2. 初始值来自 `Math.round(options.columns())`。
3. 挂载或尺寸变化后调用 `measureColumns()` 读取网格元素 `grid-template-columns` 的计算值。
4. 如果解析出大于 0 的轨道数，就用这个值覆盖 `columns.value`。
5. 若非网格容器、布局环境缺失、计算值为空或 `none`，保留上一次测量得到的列数。
6. 如果仍量不到有效轨道，再退回调用方的 `options.columns()` 兜底。
7. 行数、`rowCount`、`visibleItems`、`startIndex`、`scrollToIndex` 全部只读同一个 `columns` ref。

```mermaid
flowchart TD
    Options["接收 options.columns()<br/>作为兜底"] --> Init["设置 columns.ref 初始值"]
    Init --> Measure["measureColumns(): 读取 gridTemplateColumns"]
    Measure --> Valid{"能解析出轨道数？"}
    Valid -->|是| UseTracks["用实际轨道数覆盖 columns"]
    Valid -->|否| Fallback{"还能读到有效值吗？"}
    Fallback -->|否| KeepLast["保持上次列数"]
    KeepLast --> MaybeCallFallback["必要时退回调用方 columns()"]
    UseTracks --> ComputeRows["计算 rowCount"]
    MaybeCallFallback --> ComputeRows
    ComputeRows --> Slice["计算 visibleItems / startIndex"]
    Slice --> Scroll["scrollToIndex 用同一 rowStride 换算下标"]
```

**图表来源**
- [src/components/media/useVirtualGrid.ts:25-60](file://src/components/media/useVirtualGrid.ts#L25-L60)
- [src/components/media/useVirtualGrid.ts:61-120](file://src/components/media/useVirtualGrid.ts#L61-L120)

### 为什么不再读 --layout-grid-columns
`grid-template-columns` 的浏览器计算值是已经按当前 CSS、媒体查询和布局环境解析好的具体轨道列表，例如三列时可能形如：

```
"229.328px 229.328px 229.328px"
```

因此实现只需分割空白项并计数轨道，不需要知道 token 叫 `--layout-grid-columns`，也不必重新解释断点规则。这对两种调用场景都有利：

| 调用方 | DOM 特点 | 列数行为 |
|---|---|---|
| 海报墙 PosterGrid | 用 `--layout-grid-columns` token 控制响应式列 | 通过测量最终 `grid-template-columns` 得到真正 3 列或更多 |
| 直播列表 LiveView | 模板写死 `repeat(2, 1fr)` | 测量出 2 列轨道 |

### 行高与 rowStride
如果调用方提供了 `rowStride`，说明这不是标准海报比例卡片（例如直播频道是单行文本），直接使用该固定行高。否则使用海报公式：

- 列宽从容器宽度减去 `--layout-grid-gap` 后除以列数。
- 图片按 2:3 → 行图区高度等于列宽的 1.5 倍。
- 加上标题或副标题区高度。
- 再加上 `rowGap`。

`padTop` 和 `padBottom` 以行步长为粒度累加，避免只算每行内容高度而漏掉行间距造成的逐行漂移。

### scrollToIndex 的安全性
虚拟化后目标行不在 DOM 中时，直接按 `getElementById` 滚动会失败。`scrollToIndex` 通过以下方式保证稳定：

1. 将 item 下标转为当前最后一次记录的 `lastStride` 对应的行号。
2. 滚动视口使该行进入可见区域。
3. 等下一帧 DOM 落地后再确认。
4. 同时更新 `startIndex`，避免后续渲染继续用偏移过老的窗口基准。

### 回归测试覆盖点
`tests/components/virtualGridColumns.spec.ts` 是针对该行为的正式测试，重点验证：

| 场景 | 期望 |
|---|---|
| 海报墙真实 3 列 | 滚动到底仍有可视条目，末尾不留下虚假可滚区域 |
| 占位总高度 | 占位 + 已渲染行 ≈ 真实内容高度，误差仅限末尾 gap |
| 直播形状：DOM 写死 2 列 + rowStride | 起始行、可视第一个条目、startIndex 都与 2 列自洽 |
| 直播滚到底 | 最后一个条目是 m199 |
| 量不到轨道 | 退回调用方 `columns()`，行为仍一致 |
| 断点从 2 列切换到 3 列 | startIndex、第一张卡片与行数都能跟着变化 |

**章节来源**
- [src/components/media/useVirtualGrid.ts:1-200](file://src/components/media/useVirtualGrid.ts#L1-L200)
- [tests/components/virtualGridColumns.spec.ts:1-217](file://tests/components/virtualGridColumns.spec.ts#L1-L217)

## JS 日志总线 logBus

`logBus.ts` 是 P1 级前端日志总线，属于 shared 能力，与某个业务 module 无紧耦合关系。它的目标是让整个应用的所有 JavaScript 日志、控制台输出、全局异常、未处理 Promise 拒绝以及未来可能的 CSP 违规集中在一个可观察、可脱敏、可批量持久化的通道中，既供 Web 环境的 Logs 页面查看，也供原生 SpiderLogStore 归档。

### 职责边界

| 责任 | 行为 |
|---|---|
| 包装 `console.*` | 接管 `debug`、`info`、`warn`、`error`，先把消息写进缓冲区，再调用原始 console 输出 |
| 捕获全局异常 | 监听 `window.onerror`、`window.unhandledrejection`，写入 E 级日志 |
| 采集 CSP 事件 | 监听 `securitypolicyviolation`，把指令、被拦地址、文档地址纳入指纹并指数去重 |
| 环形缓冲 | 固定容量 2000 条，超出尾部直接截断；支持 `clearBuffer()` 清空 |
| 批量转存 | 达到 32 条或 500ms 批次阈值时写入原生日志；Web 环境不做网络写入，仅维护缓冲 |
| 脱敏 | URL/token/password/pwd/authorization/cookie/api_key 等字段与值都隐藏为 `***` |
| 防递归 | 内部捕获过程中如果再次产生日志，不再调用 logger，避免 logBus 自身的崩溃引发死循环 |
| 桥回执降级 | 单个裸普通对象的 `console.error` 被视为 Capacitor native-bridge 的失败镜像，压到 W 级并以 `bridge` 为 tag，避免重复污染错误计数 |

```mermaid
flowchart TD
    Console["console.* / logger.*"] --> Capture["capture()"]
    Error["window.onerror"] --> Capture
    Rejection["window.unhandledrejection"] --> Capture
    Csp["window.securitypolicyviolation"] --> CspFingerprint["effectiveDirective + blockedURI + documentURI"]
    CspFingerprint --> Exponent{"命中次数为 1、2、4、8…？"}
    Exponent -->|是| Capture
    Capture --> Serialize["serialize() 脱敏"]
    Serialize --> Buffer["buffer[] 环形缓冲 ≤2000"]
    Buffer --> BatchQueue["batchQueue[] 待批量持久化"]
    BatchQueue --> Flush{"满 32 条 或 500ms？"}
    Flush -->|是| LogApi["isNative(): logApi.appendLogs()"]
    Flush -->|否| Wait["window.setTimeout(flushBatch)"]
```

**图表来源**
- [src/shared/logBus.ts:13-42](file://src/shared/logBus.ts#L13-L42)
- [src/shared/logBus.ts:44-94](file://src/shared/logBus.ts#L44-L94)
- [src/shared/logBus.ts:96-126](file://src/shared/logBus.ts#L96-L126)
- [src/shared/logBus.ts:128-252](file://src/shared/logBus.ts#L128-L252)

### installConsoleCapture：B7① 扩展与全局错误采集
`installConsoleCapture()` 在应用早期调用一次即可生效。当前主入口在 `src/main.ts` 第 5 行直接调用；测试中则通过 `beforeEach` 重复调用并配合 `clearBuffer()` 重置状态。

它完成以下工作：

1. **重写 `console.debug/info/warn/error`**：先调用内部 `capture()` 收集日志，再交由 `originalConsole.*` 原样输出，不改变原有开发控制台体验。
2. **桥回执镜像识别**：若 `console.error` 只有一个参数，且该参数是裸 `Object.prototype` 或 null prototype 普通对象（非 Error、非 Array、非标实例），则判定为原生端失败回执的镜像，降为 `W` 级并设置 `tag='bridge'`。
3. **全局 `error` 事件**：取 `event.error.stack || event.message || 'Unknown error'`，以 `['JS:error', message]` 形式记录。
4. **全局 `unhandledrejection` 事件**：取 `event.reason.stack || String(event.reason)`，以 `['JS:rejection', message]` 形式记录。
5. **CSP 采集**：调用 `installCspCapture()`。该监听器只装一次，即使测试多次调用 `installConsoleCapture()` 也不会重复挂载。

测试用例 `tests/unit/logBus.spec.ts` 对这些路径进行了覆盖：

- `console.debug` 结果为 D 级。
- `console.info` 结果为 I 级。
- `console.warn` 结果为 W 级。
- 普通字符串 `console.error` 结果为 E 级。
- `[scope]` 前缀解析为 tag，且仍按 `console.error` 的 level 记为 E。
- Error 对象序列化时输出堆栈与消息。
- 单个裸普通对象 `console.error({ message })` 降级为 bridge/W，并保留原始消息内容。

```mermaid
sequenceDiagram
    participant Dev as "开发者控制台"
    participant Bridge as "native-bridge"
    participant LogBus as "logBus.capture"
    participant Buffer as "buffer[]"
    participant Native as "SpiderLogStore"

    Dev->>LogBus: console.debug/info/warn
    LogBus->>Buffer: push LogBusEntry
    Note right of LogBus: 仍然调用 originalConsole 保持控制台输出

    Bridge->>LogBus: console.error({ JSON 失败回执 })
    LogBus->>LogBus: isBridgeMirror()
    alt 是桥镜像
        LogBus->>Buffer: tag=bridge, level=W
    else 普通异常
        LogBus->>Buffer: tag=error, level=E
    end

    LogBus->>Native: scheduleBatch()
    Native-->>Dev: Web 环境不写；Native 环境 appendLogs
```

**图表来源**
- [src/shared/logBus.ts:44-94](file://src/shared/logBus.ts#L44-L94)
- [tests/unit/logBus.spec.ts:14-88](file://tests/unit/logBus.spec.ts#L14-L88)

### CSP 事件指数去重（B7①）
B7① 要求 `installConsoleCapture()` 同时监听 `securitypolicyviolation`。当前实现按 `effectiveDirective`、`blockedURI`、`documentURI` 三者拼接为指纹，并用 `cspHits` Map 累计同指纹命中次数。

CSP 日志采用**指数去重**：

| 命中次序 | 行为 |
|---|---|
| 第 1 次 | 记一条，tag=`csp`，level=`W` |
| 第 2 次 | 记一条 |
| 第 3 次 | 静默，不写日志 |
| 第 4 次 | 记一条 |
| 第 5–7 次 | 静默 |
| 第 8 次 | 记一条 |
| … | 每次 `hits & (hits - 1) === 0` 时才记录 |

这样可以避免同一条 CSP 违规在一次页面加载中被 2000 条缓冲打满，同时也保留了随次数增长的频率线索；每条消息都带上“第 N 次命中”字样，方便区分不同指纹。

指纹组成：

| 字段 | 取值 | 脱敏 |
|---|---|---|
| directive | `event.effectiveDirective || 'unknown'` | 直接使用 |
| blocked | `event.blockedURI || '(unknown)'` | 经 `redactUrl` |
| page | `event.documentURI || '(unknown)'` | 经 `redactUrl` |

当前仓库没有 CSP `<meta http-equiv="Content-Security-Policy">` 也没有相关响应头，因此在目前部署下 CSP 监听器暂时不会产生数据。B7① 的实现重点是**采集管线与去重模型就绪**，真正下发 CSP 策略后，才能进入 2 周观察窗进行有效性评估。

测试覆盖重点：

1. 触发 `securitypolicyviolation` 后，缓冲中出现 level=W、tag=csp、包含指令与被拦地址的消息。
2. 被拦地址通过 `redactUrl` 完成 token 脱敏。
3. 相同指纹的第 1、2、4 次命中会产生 3 条日志，第 3 次不被计入。
4. effectiveDirective、blockedURI、documentURI 任一不同都会形成新指纹。
5. `clearBuffer()` 不仅清空缓冲，还会清空 `cspHits`，使下一次命中重新算第 1 次。
6. `installConsoleCapture()` 多次调用不会挂载多个监听器。

**章节来源**
- [src/shared/logBus.ts:96-126](file://src/shared/logBus.ts#L96-L126)
- [tests/unit/logBus.spec.ts:122-193](file://tests/unit/logBus.spec.ts#L122-L193)

### 缓冲、批处理与脱敏
#### 环形缓冲
`buffer` 类型为 `LogBusEntry[]`，新增 ID 递增，最大长度 `MAX_BUFFER=2000`。超过时截取最后 2000 条。测试通过循环写 2500 条确认不会无限增长。

`getBuffer()` 返回副本，供 LogsView 等在 Web 环境直接读取当前缓冲。

#### 批量持久化
新增条目还追加到 `batchQueue[]`，由 `scheduleBatch()` 调度：

- 如果已有定时器，不重复创建。
- 如果 `batchQueue.length >= 32`，立即 `flushBatch()`。
- 否则用 `window.setTimeout(flushBatch, 500ms)` 合并写入。
- `flushBatch()` 每次取前 32 条，如果是 Native 环境调用 `logApi.appendLogs(batch, 'JS')`。
- 仍有剩余时继续调度下一次 flush。
- 写入失败的 promise 用 `originalConsole.warn` 记录，不抛到上层。

```mermaid
flowchart TD
    Append["capture() push buffer 与 batchQueue"] --> CheckSize{"batchQueue ≥ 32？"}
    CheckSize -->|是| Flush["flushBatch() 取前 32 条"]
    CheckSize -->|否| Timer["setTimeout(flushBatch, 500ms)"]
    Flush --> Native{"isNative()？"}
    Native -->|是| CallApi["logApi.appendLogs(batch, 'JS')"]
    Native -->|否| DropWeb["Web 环境：不调原生，只清批队"]
    CallApi --> Remain{"还有剩余？"}
    DropWeb --> Remain
    Remain -->|是| Schedule["再调度"]
    Remain -->|否| End["完成"]
```

**图表来源**
- [src/shared/logBus.ts:201-240](file://src/shared/logBus.ts#L201-L240)

#### 参数解析与 tag
`parseArgs()` 把一组 console 参数转换为 `{ tag, message }`：

- 首个参数匹配 `[xxx]` 形式的字符串时，提取中间部分作为 tag。
- 由全局 `error` 或 `unhandledrejection` 产生的日志 tag 为 `error`。
- 其它普通日志 tag 为 `app`。
- tagOverride 可用于特殊场景，如桥镜像强制为 `bridge`、CSP 强制为 `csp`。
- message 是所有参数的序列化结果，上限 4096 字符。

#### 脱敏规则
`serialize()` 按深度最多递归 4 层；对 string、number、boolean、null、undefined、Array、Error 与普通 Object 分别处理：

| 类型 | 行为 |
|---|---|
| string | 经 `redactUrl` 隐藏 URL token |
| Error | 输出 stack 或 `Name: message` |
| Array | 逐项序列化 |
| Object | 遍历 key/value，若 key 匹配 `token|password|pwd|authorization|cookie|api_?key`，value 写为 `***` |
| 其他 | toString |

这覆盖了 URL 查询串中的 token 与对象字面量中的密码/凭据，同时不会误删错误对象本身的 name/message 结构。

### 使用位置
- `src/main.ts` 在应用启动之初调用 `installConsoleCapture()`，使其捕获后续所有 JS 日志。
- `src/views/LogsView.vue` 通过 `getBuffer()` 在 Web 环境展示累积日志，并自行按 id 去重。
- `src/services/playTraceService.ts` 使用缓冲中的已脱敏日志作为播放决策链的可观测证据之一。
- `src/shared/logBus.ts` 对外仅导出必要的 API：`installConsoleCapture()`、`getBuffer()`、`clearBuffer()` 与 `LogBusEntry` 类型。

### 测试依据要点
`tests/unit/logBus.spec.ts` 是当前实现状态的契约证据，主要断言包括：

| 场景 | 断言结论 |
|---|---|
| 四类 console 级别 | debug→D，info→I，warn→W，error→E |
| `[scope]` 解析 | tag 取 scope，message 保留第二参 |
| URL token 脱敏 | 原文不出现，出现 `token=***` |
| 对象 password 脱敏 | 不出现明文，保留字段名与星号 |
| 环形缓冲上限 | 写 2500 次不超过 2000 |
| clearBuffer | 调用后长度归零 |
| Error 序列化 | 消息与堆栈都保留 |
| 桥镜像 | 单个裸对象降到 bridge/W，其余仍是 E |
| CSP 事件 | tag=csp，level=W，message 含指令与被拦地址 |
| CSP 脱敏 | blockedURI 中的 token 同样隐藏 |
| CSP 指数去重 | 1、2、4 次命中，不记录第 3 次 |
| CSP 指纹区分 | directive、blocked、document 任一不同即独立计数 |
| clearBuffer 归零 | 清空缓冲后下一次命中重新从“第 1 次”开始 |
| 重复安装不重复监听 | 多次安装也只有一条 CSP 日志 |

**章节来源**
- [src/shared/logBus.ts:1-252](file://src/shared/logBus.ts#L1-L252)
- [tests/unit/logBus.spec.ts:1-194](file://tests/unit/logBus.spec.ts#L1-L194)

## 海报加载与带鉴权源通路
### `PosterImage.vue` 的角色
`PosterImage.vue` 是通用的懒加载海报组件，主要负责：

- 懒加载 + 异步解码，首屏外不阻塞首帧。
- 加载前显示骨架。
- 图像加载失败时切换到「无封面」占位图标。
- 支持以 `fallbackTitle` 生成 title 兜底图。
- 通过 `widthPx` 向源站协商合适的图片尺寸。
- 通过 `coverKey` 给共享元素转场提供方一个稳定的 DOM 标识，避免虚拟列表回收 DOM 导致的矩形引用失效。

此外，当传入 `sourceId` 时，组件会把带有源身份的封面加载拆成两条通路：

| 情况 | 行为 |
|---|---|
| 未传入 `sourceId` | 直接使用适配器输出的 `posterUrl`，行为与既有完全一致；豆瓣聚合、下载分组等没有源身份的场景走这条路径。 |
| 传入 `sourceId` 且是需鉴权的源 | 先调用 `authedPosterService.needsHeaders(sourceId)` 判断；若是，则调用 `authedPosterService.objectUrlOf(sourceId, url)` 获取可访问字节流并转为 `blob:` URL，再由 `<img src>` 渲染。 |

这一区分很关键：原生 `<img>` 不支持向远端请求头部注入 Authorization，WebDAV/AList 这类直接封面链接会恒 401。组件通过带源身份的代理通路绕过这个问题，但默认不会把所有入口都当成鉴权场景。

```mermaid
flowchart TD
    Props["props.src<br/>props.sourceId<br/>props.fallbackTitle"] --> Watch["watch networkSrc/sourceId/fallbackTitle"]
    Watch --> NeedHeaders{"needsHeaders(sourceId)？"}
    NeedHeaders -->|否| SyncPath["直接使用 networkSrc.titlePoster/空"]
    NeedHeaders -->|是| FetchBlob["objectUrlOf(sourceId, url)"]
    FetchBlob --> Pending["authPending=true / authedSrc=null / authSeq++"]
    Pending --> Ok{"返回 objectUrl？"}
    Ok -->|是| Authed["authedSrc=blob:url<br/>authPending=false"]
    Ok -->|否| Failed["保留 failed/fallbackFailed 占位"]
    SyncPath --> Shown["shownSrc 选 network/fallback"]
    Authed --> Shown
```

**图表来源**
- [src/components/common/PosterImage.vue:1-60](file://src/components/common/PosterImage.vue#L1-L60)
- [src/components/common/PosterImage.vue:61-120](file://src/components/common/PosterImage.vue#L61-L120)

### `authPending` / `authedSrc` / `authSeq` 的作用
这三个字段合在一起解决一个常见的闪烁问题：当封面 URL 或源变化时，组件必须同时满足以下条件才会跳过骨架态、直接展示「带鉴权源下载的 blob URL」。

| 字段 | 类型 | 语义 |
|---|---|---|
| `authPending` | `boolean` | “当前 URL 的带头取字节还在进行中”，期间不显示兜底图，避免先闪一帧 title 兜底图再跳到 `blob:` URL。 |
| `authedSrc` | `string \| null` | 已经成功取到的 `blob:` URL；仅在鉴权源通路完成时赋值。 |
| `authSeq` | `number` | 自增序列号，用来比较最后一次请求；更早的 async 请求返回结果会被丢弃，避免 URL 快速变化时出现过期 blob 覆盖最新地址。 |

它们的工作顺序如下：

1. watch 触发时先重置 `failed`、`loaded`、`fallbackFailed`、`authedSrc`。
2. 如果不传 `url` 或 `needsHeaders(sourceId)` 为假，直接取消 pending，走常规同步路径。
3. 如果确需鉴权头，设 `authPending=true`、`authedSrc=null`，并开始 `objectUrlOf` 调用。
4. 拿到结果后检查 `seq !== authSeq`；若不同，说明已经有更新的 URL，直接丢弃这次结果。
5. 只有最晚那次请求才能把 `authedSrc` 写入并将 `authPending` 置 false。

`shownSrc` 的计算优先级是：

1. 如果仍在请求中，返回 `null`（显示骨架）。
2. 如果已有 `authedSrc`，使用 blob URL。
3. 如果 `networkSrc` 存在且尚未失败，直接用作网络 URL。
4. 否则退回 `fallbackSrc`，即 `titlePoster(title)` 或直接为 null。

```mermaid
sequenceDiagram
    participant P as "props/src/sourceId 变化"
    participant W as "watch"
    participant Svc as "authedPosterService"
    participant IMG as "<img>"

    P->>W: 变更 URL 与 sourceId
    W->>W: 重置 failed/loaded/fallbackFailed/authedSrc
    W->>Svc: needsHeaders(sourceId)
    alt 无需鉴权
        W->>W: authPending=false
        W->>IMG: shownSrc = network/fallback
    else 需要鉴权
        W->>W: authPending=true, authSeq++
        W->>Svc: objectUrlOf(sourceId, url)
        Svc-->>W: then(objectUrl)
        W->>W: 检查 seq === authSeq
        W->>W: 若成立则 authedSrc=blob, authPending=false
        W->>IMG: shownSrc 优先选 authedSrc
    end
```

**图表来源**
- [src/components/common/PosterImage.vue:61-120](file://src/components/common/PosterImage.vue#L61-L120)

### `onImgError` 对 `authedSrc` 的短路处理
`onImgError` 有三种分支：

| 条件 | 动作 | 原因 |
|---|---|---|
| `shownSrc === fallbackSrc` | 设为 `fallbackFailed=true` | 连 title 兜底图也渲染不出来才允许退回「无封面」占位。 |
| 当前 `shownSrc === authedSrc` | 清空 `authedSrc` 并设为 `failed=true` | 说明 blob URL 虽然拿到了，但在 `img` 上解不开；既然同源地址在原生 img 上也失败，就不再尝试第二次兜底。 |
| 其他网络图片失败 | `failed=true` | 让 `shownSrc` 回退到兜底或占位图。 |

这意味着：**一旦带鉴权源拿到的 blob URL 渲染失败，组件会把它当作不可用链接处理，而不是再用 title 兜底图反复覆盖。**

### 为什么清理缓存要调用 `authedPosterService.clear()`
`cacheStore.ts` 提供的 `clearMetadataCache()` 主要负责删除持久化的媒体/线路/剧集/分类缓存，并在 `navigator.storage.estimate()` 可度量时报告释放字节。但它删除的是磁盘缓存中的结构化元数据。

`posterUrl` 是这些元数据在显示层的核心字段：当详情或列表重建时，`PosterImage` 会用 `posterUrl` 再次请求封面。对于可鉴权源，封面最终可能以 blob URL 的形式挂在进程中；如果不释放，浏览器不会释放对应 Blob 位图，从而造成清理完磁盘后内存和浏览器资源仍占用。

因此当前清理逻辑在事务提交后调用 `authedPosterService.clear()`，让进程内 poster 缓存随之释放，与磁盘缓存删除保持一致。

**章节来源**
- [src/components/common/PosterImage.vue:1-197](file://src/components/common/PosterImage.vue#L1-L197)
- [src/stores/cacheStore.ts:1-120](file://src/stores/cacheStore.ts#L1-L120)
- [src/stores/cacheStore.ts:150-170](file://src/stores/cacheStore.ts#L150-L170)

## 依赖关系分析

### 依赖方向
```mermaid
graph TB
    Views["views/*<br/>页面"] --> Stores["stores/*<br/>业务 store"]
    Views --> LogBus["shared/logBus"]
    Views --> SearchComp["components/search/*"]
    Stores --> Services["services/*<br/>领域服务"]
    Stores --> Events["services/events.ts"]
    Stores --> Shared["shared/*<br/>日志/错误/ID/常量"]
    Stores --> Types["types/*<br/>类型定义"]
    Components["components/*<br/>UI 组件"] --> Stores
    Components --> Events
    PosterImg["common/PosterImage"] --> AuthSvc["services/authedPosterService"]
    CacheStore["stores/cacheStore"] --> AuthSvc
    Bootstrap["stores/bootstrap.ts"] --> Main["main.ts"]
    Bootstrap --> Router["router/index.ts"]
    AppVue["App.vue"] --> Stores
    AppVue --> Layout["components/layout/*"]
    AppVue --> Common["components/common/*"]
    VirtualGrid["components/media/useVirtualGrid.ts"] --> AppVue
    Main --> LogBus
    LogsView["views/LogsView.vue"] --> LogBus
    PlayTrace["services/playTraceService.ts"] --> LogBus
```

- **单向依赖**：UI → store → service → shared/types/native。
- **日志总线属于 shared 基础设施**：main、Views 与 services 可按需访问其公开能力，不应反过来把业务 store 塞进日志格式化逻辑中。
- **循环依赖风险区**：store 之间互相引用要谨慎；当前主要协作方式是 events，而不是互相 import store。
- **bootstrap.ts 的特殊地位**：它是唯一允许同时面向 store 和 service 的装配层，但不是运行时高频代码，不应被当成通用业务模块引入。
- **PosterImage 的新依赖**：只有在 `authedPosterService.needsHeaders(sourceId)` 为真时才会发起对象字节请求；不传 `sourceId` 时行为与旧版完全一致，不会增加额外依赖开销。
- **useVirtualGrid** 属于 UI 交互层 composable；它与 store/service 解耦，由页面传入 `items`、`columns` 等描述符后自行管理可视化滚动坐标。
- **SearchSkippedDisclosure** 是一个纯 UI 呈现组件，不直接引用 store；`SearchView.vue` 负责把 `searchSkippedIds`、`searchAutoSkipped` 等状态投影成 props，符合“store 只读、UI 只消费”的原则。

### 循环依赖规避建议
1. 不要把另一个 store 当作 state 的来源来 import；改发事件或抽取共用 service。
2. 不要把 page 当作 store；页面只能消费 store，不能修改其它 store 的内部 ref。
3. 不在 service 内部 import UI 组件；如需弹窗，返回 error shape，由 UI 呈现。
4. 不把 store 实例作为全局变量导出；Pinia use function 是唯一合法入口。
5. `bootstrap.ts` 只装配和暴露门面，不负责业务读写细节。
6. 不要通过 DOM token 隐式耦合列数和切片逻辑；对网格类渲染，优先测量最终渲染结果或在 composable 内部确定列数/步长，并在测试里覆盖多列断点和 fallback 情况。
7. 不要把业务错误格式化成日志字符串后反向依赖 store；logBus 只关心可序列化的 tag、message、level，以及 URL/密钥等敏感字段脱敏。
8. 不要让 UI 组件成为缓存清理的唯一入口：`PosterImage.vue` 只负责渲染和临时 blob URL，真正清理持久化与进程内缓存的责任应放在 `cacheStore` 等运维型 store 中，避免组件间双向依赖。
9. 把搜索结果扩展诊断（skipped、truncated、tail suggestions、expanded note、auto running）留在 store 层，UI 只通过 props 向下传递，避免跨层级直接 import 同一个 store。

**章节来源**
- [src/stores/bootstrap.ts:1-200](file://src/stores/bootstrap.ts#L1-L200)
- [src/services/events.ts:1-83](file://src/services/events.ts#L1-L83)
- [src/shared/logBus.ts:1-252](file://src/shared/logBus.ts#L1-L252)
- [src/components/media/useVirtualGrid.ts:1-60](file://src/components/media/useVirtualGrid.ts#L1-L60)
- [src/components/common/PosterImage.vue:1-60](file://src/components/common/PosterImage.vue#L1-L60)
- [src/stores/cacheStore.ts:1-120](file://src/stores/cacheStore.ts#L1-L120)
- [src/views/SearchView.vue:640-750](file://src/views/SearchView.vue#L640-L750)
- [src/components/search/SearchSkippedDisclosure.vue:1-40](file://src/components/search/SearchSkippedDisclosure.vue#L1-L40)

## 最佳实践：新增路由、Store 与通用组件

### 添加新 Route
步骤：
1. 在 `src/router/index.ts` 的 `routes` 数组末尾追加一条 `RouteRecordRaw`。
2. 指定 `path`、`name`、懒加载 `component`、`meta.requiresLayout`、`meta.tab`、`meta.depth`、`meta.title`。
3. 如果是播放类或弹窗类页面，考虑设置 `meta.immersive`。
4. 如果是独立二级页，通常不设 `tab`。
5. 如果需要登录、合规或权限控制，放在前置守卫或页面自身守卫内，但不要直接耦合具体 service 实现；必要时复用 bootstrap 暴露的门禁。

示例模式参考：
- [router:60-200](file://src/router/index.ts#L60-L200)

**章节来源**
- [src/router/index.ts:60-200](file://src/router/index.ts#L60-L200)

### 添加新 Store
推荐做法：
1. 新建 `src/stores/xxxStore.ts`，使用 Pinia 的 setup store。
2. 对外仅导出 `useXxxStore`，不导出内部 `ref`。
3. 所有写操作委托给 `@/services/xxxService`，不直接访问 DB。
4. 写完后通过 `appEvents.emit` 广播变化。
5. 读操作通过 `load()/refresh()` 启动，并在失败时设置 `state` 和 `error`。
6. 订阅事件处保存取消函数，在 `$dispose` 或组件卸载时释放。
7. 如属于全局后台行为，在 `bootstrap.ts` 中加对应初始化函数，并在 `main.ts` 调用。

参考模板：
- [libraryStore:1-60](file://src/stores/libraryStore.ts#L1-L60)
- [settingsStore:100-159](file://src/stores/settingsStore.ts#L100-L159)

**章节来源**
- [src/stores/libraryStore.ts:1-60](file://src/stores/libraryStore.ts#L1-L60)
- [src/stores/settingsStore.ts:100-159](file://src/stores/settingsStore.ts#L100-L159)

### 添加通用组件
推荐做法：
1. 若属全局布局框架：放入 `components/layout`。
2. 若为可跨页面复用的基础控件：放入 `components/common`。
3. 若强关联某业务模块：放入对应 feature 目录，例如 `components/player`、`components/download`、`components/media`、`components/search`。
4. 组件应避免直接操作第三方 service；输入输出尽量以 props 和 emit 为主。
5. 需要全局提示时使用 `useToast()`，需要弹窗时使用 store 提供的 confirm；不要 new 新的全局宿主。
6. 若需访问用户设置，通过对应的 store getters，如 `useSettingsStore().settings.theme`，不要直接读 localStorage。
7. 对受网格布局或 CSS token 影响的渲染，优先测量最终渲染结果或在 composable 内部确定列数/步长，不要让页面和 composable 各自解释同一份样式。
8. 对需要「有源身份才走特定通路」的 UI，默认行为应与不传源身份时完全一致；显式传入 `sourceId` 才激活鉴权/源特判逻辑，这样豆瓣聚合、下载分组等无源场景不会被误判。

**章节来源**
- [src/App.vue:1-60](file://src/App.vue#L1-L60)
- [src/components/common/PosterImage.vue:12-19](file://src/components/common/PosterImage.vue#L12-L19)
- [src/components/common/PosterImage.vue:36-48](file://src/components/common/PosterImage.vue#L36-L48)

### 添加搜索结果诊断状态的最佳实践
B1 变更展示了在 store 中新增“诊断 + 补救”状态的标准模式，后续类似需求可参照：

1. **诊断与补救分离**：`searchSkippedIds`（还有什么没搜）、`searchLocalTruncated`（本地没扫完）与 `searchAutoSkipped`（系统是否已经接手）三条状态互不覆盖，避免合成一句后两头都说不清。
2. **生命周期变量放在副作用附近**：`searchAutoSkipped` 的置真、补搜函数调用、finally 归零集中在补搜入口周围，阅读时不必跨越整个文件。
3. **UI 只消费状态，不直接调用补齐逻辑**：`SearchView.vue` 把 `searchAutoSkipped` 投影成 `autoRunning` prop，`SearchSkippedDisclosure` 只根据该布尔打印不同文案，不感知 store。
4. **对容易遗漏的用户反馈用独立 flag**：`searchTailSuggestions`、`searchExpandedNote` 分别对应“换词补命中的候选”和“换词真的命中等候”，重置时在 `searchReset()` 一起清空。
5. **测试结果以“调用参数”和“状态变化”为断言主体**：`tests/unit/searchAutoSkippedRound.spec.ts` 用 `calls[1].sourceIds`、`signal` 确认自动补搜没有扩大范围，而不是只断言界面文字。

**章节来源**
- [src/stores/libraryStore.ts:70-95](file://src/stores/libraryStore.ts#L70-L95)
- [src/stores/libraryStore.ts:850-870](file://src/stores/libraryStore.ts#L850-L870)
- [src/views/SearchView.vue:120-160](file://src/views/SearchView.vue#L120-L160)
- [src/components/search/SearchSkippedDisclosure.vue:1-76](file://src/components/search/SearchSkippedDisclosure.vue#L1-L76)
- [tests/unit/searchAutoSkippedRound.spec.ts:100-365](file://tests/unit/searchAutoSkippedRound.spec.ts#L100-L365)

### 添加日志相关能力
如果使用 logBus 的新特性：

1. 新增日志时优先使用项目 logger，让它经 `console.*` → `logBus` 路径自然沉淀；不要再自行写一份全局异常记录。
2. 如果需要在测试中模拟日志，优先使用 `clearBuffer()` + `installConsoleCapture()`，确保每个 test 从干净缓冲开始。
3. 不要依赖 `buffer` 顺序表示严格启动时序；id 递增只在同一个进程上下文有效，不适合当作外部审计主键。
4. 新增 CSP 监控时，不要假设当前仓库一定存在 CSP；应先以 tests/unit/logBus.spec.ts 的 CSP 用例作为契约，确认指令、地址与页面三个维度都能独立计数。
5. 不要直接调用内部 `capture`、`scheduleBatch` 或 `flushBatch`；只使用对外导出的 `installConsoleCapture`、`getBuffer`、`clearBuffer`。
6. 如果新增敏感字段，请同步更新 `serialize()` 的字段匹配规则，不要只在特定分支硬编码星号。

**章节来源**
- [src/shared/logBus.ts:44-126](file://src/shared/logBus.ts#L44-L126)
- [tests/unit/logBus.spec.ts:1-194](file://tests/unit/logBus.spec.ts#L1-L194)

## 性能与可观测性

### Store 性能特征
- `playerStore`：高频字段集中在单一 state 对象内，并提供 `patch` 以减少整个 store 对象替换带来的抖动。
- `historyStore`：用 `running` + `rerunRequested` 合并风暴事件，避免每次 `history:changed` 都串行等待上一次。
- `sourceStore`：批量治理使用并发上限 4，单项失败不中断，最终统一刷新。
- `libraryStore`：搜索结果通过窗口定时器聚合再发布，降低重复分组计算；性能超过阈值才记录 `searchPerf`。
- `downloadStore`：事件驱动增量更新，避免轮询。
- **搜索扩展现状的成本很低**：`searchSkippedIds`、`searchLocalTruncated`、`searchTailSuggestions`、`searchExpandedNote` 均为浅层 array/ref，重置时整体覆写；分组计算的唯一重算点是 `searchGroups` computed，由 `searchResultsBatch` 的窗口快照驱动，不受这几个诊断字段影响。

### 启动阶段性能
- `Promise.all(initLineHealth(), ensureDemoData())` 并发减少冷启动 IDB 往返。
- `initDownloads()` fire-and-forget，把最重的全表扫描、本地文件 stat 移到后台；下载页有自己的 `load()`。
- 爬虫预热 `libraryService.warmupSources()` 并发 ≤4，已有搜索在途时让路。

### 虚拟网格渲染性能
- 小列表少于 `VIRTUALIZE_MIN_ROWS` 行时直接使用全量渲染，避免少量条目的虚拟化抖动。
- 只有在容器可读、轨道数可解析、启用了虚拟化时才激活窗口化。
- 行高计算复用 `clientWidth`、CSS gap 和行间距，不依赖未知真实 DOM 的高开销测量；只有直播模式接受外部精确 `rowStride`。
- 滚动来源候选最近的可滚动祖先与 `documentElement`，两者取实际滚动量更大的事实来源，避免因中间容器滚动状态不稳定导致切片偏差。

### logBus 可观测性性能
- **缓冲不阻塞**：`capture()` 只做数组 push、可能截尾和一次 `scheduleBatch()`。
- **缓冲上限固定**：超过 2000 条直接 `slice(-2000)`，不扩容。
- **批量收敛**：达到 32 条立即刷盘；未满时用单次 setTimeout 500ms 合并写入，避免每个日志都发一次 I/O。
- **防递归保护**：`inCapture` 在捕获块开始时置真，结束后 finally 清零，内部错误仅用原始 `console.error` 写出。
- **CSP 去重避免刷屏**：指数采样避免同一条 CSP 策略在短时间内填满 2000 条缓冲。
- **Web 环境零网络开销**：Native 以外不调 `logApi`，仅维护内存缓冲。

### 海报加载性能
`PosterImage.vue` 的性能要点包括：

| 优化点 | 行为 |
|---|---|
| 懒加载 | 非 `eager` 时不主动加载远端图片。 |
| 骨架优先 | `authPending` 期间返回 `shownSrc=null`，避免先显示低质量兜底图。 |
| 不额外创建 promise | 仅在 `authedPosterService.needsHeaders(sourceId)` 为真时发起异步 blob 请求。 |
| 丢弃过期结果 | `authSeq` 只认最后一次调用，防止 URL 快速变化后旧 blob URL 覆盖新图。 |
| 失败短路 | blob URL 在 `<img>` 上解不开时直接标记 `failed`，不走二次兜底，避免频繁失败重试。 |

### 自动补搜性能边界
自动补搜是“首轮收口”的配套动作，不是无限回溯：

| 方面 | 行为 |
|---|---|
| 触发条件 | 首轮 `searchScrape` 结果中 `skippedSourceIds.length > 0` |
| 补搜范围 | 只带上轮未启动的源，不扩大为全部源 |
| 策略参数 | `forceAll=true`，即沿用当前关键字和检索范围的完整策略 |
| 中止 | 传入 `AbortSignal`，页面切换或新搜索时可取消 |
| UI 成本 | 只在 `SearchSkippedDisclosure` 中按布尔分支切换文案，不增加计算 |
| 失败收敛 | `finally` 保证 `searchAutoSkipped` 归零，避免状态悬挂 |

**章节来源**
- [src/stores/playerStore.ts:1-178](file://src/stores/playerStore.ts#L1-L178)
- [src/stores/historyStore.ts:40-120](file://src/stores/historyStore.ts#L40-L120)
- [src/stores/sourceStore.ts:1-100](file://src/stores/sourceStore.ts#L1-L100)
- [src/stores/libraryStore.ts:120-220](file://src/stores/libraryStore.ts#L120-L220)
- [src/stores/libraryStore.ts:850-870](file://src/stores/libraryStore.ts#L850-L870)
- [src/components/media/useVirtualGrid.ts:1-120](file://src/components/media/useVirtualGrid.ts#L1-L120)
- [src/shared/logBus.ts:128-252](file://src/shared/logBus.ts#L128-L252)
- [src/components/common/PosterImage.vue:61-120](file://src/components/common/PosterImage.vue#L61-L120)
- [src/components/search/SearchSkippedDisclosure.vue:20-45](file://src/components/search/SearchSkippedDisclosure.vue#L20-L45)

## 故障排查

| 现象 | 可能原因 | 检查点 | 建议处理方式 |
|---|---|---|---|
| 首次启动闪一下然后跳到播放页 | 会话恢复没有挂载在 `app.use(router)` 前 | 查看 `initSessionRestore` 调用位置 | 确保在 `app.use(router)` 之前 await 完成 |
| 页面无法加载设置 | `settingsService.get` 抛出异常 | `settingsStore.error` | 允许降级到默认主题；页面各自展示错误态 |
| 下载列表不刷新 | 未执行 `downloadStore.load()` 或事件取消过早 | 是否保留了 `unsubscribe` | 在组件进入时调用 `load`，卸载前取消 |
| 收藏按钮来回跳动 | 两次 list 返回顺序不确定 | `favoriteStore.refreshSeq` | 坚持只接受最新 seq 的结果 |
| 删除历史后列表不更新 | `awaitPostWriteRefresh` 没拿到订阅刷新 | 是否已经 `load()` | 如果没有订阅，会退回自己再读一次 |
| 全局 Toast 不出现 | `bindAppToasts` 在 Pinia 之前 | main 初始化顺序 | 必须先创建 Pinia，再调用桥接 |
| 合规页死循环重定向 | 合规自由访问路由未包含在白名单 | `COMPLIANCE_FREE_ROUTES` | 将欢迎页与合规页设为自由访问 |
| 左边缘返回无效 | 当前路由 `meta.immersive=true` 或无历史 | `route.meta.immersive`、`canGoBack` | 播放器页禁止边缘返回是预期行为 |
| 海报墙底部出现空白区域 | 列数来源不一致或网格轨道量不到 | `useVirtualGrid.columns`、`grid-template-columns` | 检查测量结果；若无布局回退到调用方 columns |
| 直播列表滚动错位 | 模板列数与实际切片列数不一致 | `repeat(...)`、rowStride、`startIndex` | 用 2 列测试覆盖，并确保 startIndex 和 visibleItems 同列数 |
| 断点切换后可视化切片错乱 | rows 和 slice 没有读同一 columns | `measureColumns()` 与窗口计算 | 确认 measureColumns 在 recompute 中被调用 |
| 日志过多且看不出 CSP 趋势 | CSP 事件指数去重导致很多命中被静默 | `cspHits` Map 与指纹规则 | 以 1、2、4、8… 次日志为准；不要期望每条违规都记录 |
| 原生日志看不到 JS 日志 | 处于 Web 环境，logBus 不写 `logApi` | `isNative()` | 通过 Web LogsView 查看缓冲；检查 Android 原生日志渠道 |
| bridge 错误被记为 W 级 | 是 Capacitor native-bridge 的 JSON 失败镜像 | `isBridgeMirror` | 这是预期；真实 Error 或多个参数仍记为 E |
| 测试中 CSP 命中全部被当作第 1 次 | `clearBuffer()` 清空了 `cspHits` | test beforeEach/afterEach | 这是设计；如需连续计数，应在测试中显式绕过 `clearBuffer` |
| 日志脱敏后仍看到密码 | serialize 匹配字段不包含该 key | key 正则 `token|password|pwd|authorization|cookie|api_?key` | 在 `serialize()` 中补充字段名，并增加单元测试 |
| 日志页面不更新 | 缓冲只追加不覆盖；Web View 没有刷新逻辑 | `LogsView` 读取 `getBuffer()` 的方式 | 按 id 去重后增量追加，或对缓冲整体刷新 |
| 海报没有走带鉴权通路 | 未传入 `sourceId`，或使用豆瓣/下载分组等非源身份入口 | `props.sourceId`、`needsHeaders(sourceId)` | 只有确实知道所属源身份时才传；不传时应保持旧行为 |
| 海报闪了一下兜底图再加载 blob | `authPending` 未生效或 `authSeq` 被覆盖 | `authPending.value`、`authSeq`、`shownSrc` | 检查 watch 中是否设置了 `authPending=true`，以及异步返回时是否被后续变更覆盖 |
| 鉴权封面加载失败后一直卡 skeleton | `onImgError` 没有走到 `authedSrc` 分支 | 最终 `shownSrc` 是否为 `authedSrc` | 确认 `authedPosterService.objectUrlOf` 已成功返回但不匹配 `authSeq`，或最终由失败分支标记 `failed` |
| 清理缓存后磁盘空间没下降 | 浏览器不支持 `navigator.storage.estimate` 或差值为负 | `freedBytes=null` | 清理条数仍可靠；释放字节只在支持估计时展示 |
| 清理缓存后内存仍有 poster 大图残留 | 只清了磁盘缓存，未释放进程内 blob | `authedPosterService.clear()` | 确认 `cacheStore.clearMetadataCache()` 已调用 `authedPosterService.clear()` |
| 搜索结果始终说“剩余 N 个源未搜索” | `searchAutoSkipped` 未归零或首轮从未留下 skipped | `library.searchAutoSkipped`、`library.searchSkippedIds` | 检查补搜 finally 是否执行；首轮 `skippedSourceIds` 是否为空 |
| 自动补搜后披露卡不更新文案 | SearchSkippedDisclosure 没有收到 `autoRunning` | `SearchView` 模板里的 `:auto-running` | 确认两处 skip 披露都传入 `library.searchAutoSkipped` |
| 补搜没有缩小范围 | 补搜参数不是只带未启动源 | `auto.sourceIds` | 断言 `calls[1].sourceIds`，应是 `searchSkippedIds` 的当前快照 |
| 换词后还残留“已按『××』扩展查找” | `searchReset()` 没有清空 `searchExpandedNote` | `library.searchExpandedNote` | 确保重置入口对这四个诊断状态都做 reset |
| `groups?.length === 0` 却仍显示 skipped 卡片 | 结果态的空态判定只读 `searchResults.length` | `SearchView.emptyDescription` | 这是预期：跳过源提示独立于结果是否命中 |
| 本地 truncation 提示反复出现 | 每次 `searchScrape` 都可能回填 `localTruncated` | `library.searchLocalTruncated` | 属于诊断信息，应由重置入口统一消除，而非在每个结果分支单独判断 |

**章节来源**
- [src/stores/bootstrap.ts:65-95](file://src/stores/bootstrap.ts#L65-L95)
- [src/stores/downloadStore.ts:40-120](file://src/stores/downloadStore.ts#L40-L120)
- [src/stores/favoriteStore.ts:30-88](file://src/stores/favoriteStore.ts#L30-L88)
- [src/stores/historyStore.ts:60-140](file://src/stores/historyStore.ts#L60-L140)
- [src/stores/libraryStore.ts:70-95](file://src/stores/libraryStore.ts#L70-L95)
- [src/stores/libraryStore.ts:550-580](file://src/stores/libraryStore.ts#L550-L580)
- [src/stores/libraryStore.ts:850-870](file://src/stores/libraryStore.ts#L850-L870)
- [src/router/index.ts:25-80](file://src/router/index.ts#L25-L80)
- [src/App.vue:70-160](file://src/App.vue#L70-L160)
- [src/views/SearchView.vue:120-160](file://src/views/SearchView.vue#L120-L160)
- [src/views/SearchView.vue:640-750](file://src/views/SearchView.vue#L640-L750)
- [src/components/media/useVirtualGrid.ts:61-200](file://src/components/media/useVirtualGrid.ts#L61-L200)
- [src/components/search/SearchSkippedDisclosure.vue:20-45](file://src/components/search/SearchSkippedDisclosure.vue#L20-L45)
- [tests/components/virtualGridColumns.spec.ts:120-217](file://tests/components/virtualGridColumns.spec.ts#L120-L217)
- [tests/unit/logBus.spec.ts:1-194](file://tests/unit/logBus.spec.ts#L1-L194)
- [tests/unit/searchAutoSkippedRound.spec.ts:100-365](file://tests/unit/searchAutoSkippedRound.spec.ts#L100-L365)
- [src/components/common/PosterImage.vue:61-120](file://src/components/common/PosterImage.vue#L61-L120)
- [src/components/common/PosterImage.vue:121-155](file://src/components/common/PosterImage.vue#L121-L155)
- [src/stores/cacheStore.ts:140-170](file://src/stores/cacheStore.ts#L140-L170)

## 结论
这个前端子系统遵循清晰的分层：

- **UI 层**：`views`、`components`、`App.vue` 负责渲染、交互与页面组装。
- **状态层**：Pinia store 持有最小必要状态，所有持久化与远程 IO 委托给 service。
- **数据层**：service 编排仓库、网络、缓存、原生插件；写完后通过 `appEvents` 广播事实。
- **装配层**：`bootstrap.ts` 与 `main.ts` 组合启动流程，保证健壮性和可测试性。
- **可视化层**：`useVirtualGrid` 用网格轨道作为列数的唯一来源，把行数、切片与滚动偏移统一到同一个计算路径上，避免旧实现中 CSS token 与调用方兜底列数之间的坐标错位。
- **可观测层**：`logBus.ts` 把 console、全局异常、未处理 Promise 拒绝和未来 CSP 策略违规收拢到同一条缓冲与脱敏管道中；桥镜像降为 W 级，CSP 采用指令+被拦地址+页面地址指纹的指数去重，避免诊断数据自我放大。
- **图片加载层**：`PosterImage.vue` 默认沿用既有行为，只在显式传入 `sourceId` 时才走「带头取字节 → blob」通路；`authPending`、`authedSrc`、`authSeq` 协同避免骨架态闪烁和过时 blob 覆盖。
- **缓存运维层**：`cacheStore.clearMetadataCache()` 不仅删除磁盘上的媒体/线路/剧集/分类缓存，还调用 `authedPosterService.clear()` 释放进程内 poster blob，保证显示层资源与持久化缓存一致。
- **搜索扩展诊断层**：B1 变更把“还有哪些源没搜到、本地有没有扫完、系统是否在自动补搜、是否曾用扩展词救回结果、有没有尾词建议”分解为 `searchSkippedIds`、`searchLocalTruncated`、`searchAutoSkipped`、`searchExpandedNote`、`searchTailSuggestions` 五个独立状态；`SearchView.vue` 负责把这些状态投影成 props，`SearchSkippedDisclosure` 仅基于 `autoRunning` 在两条文案之间切换；自动补搜只带上轮未启动的源、支持 abort、并在 finally 中归零。

维护这条边界的核心价值是：store 是“可读、可观察、可测试”的数据契约；service 是“编排外部系统”的可控单元；UI 只消费前者，不直接耦合后者；事件总线在不增加紧耦合的前提下，支撑起跨模块状态同步；logBus 在保证日志可用性的同时克制地写入原生后端、限制缓冲规模并进行脱敏；虚拟化网格则通过单一可信来源减少跨端断点下的滚动错位问题；海报加载与缓存清理在显式声明源身份与释放进程内资源之后，让带鉴权源图片和元数据清理具备可预测的行为；搜索结果扩展诊断则用一组正交状态取代模糊的“可能不全”提示，让用户明确知道缺在哪一步、系统做了什么、接下来还能做什么。按照本文的新增路由、新 store、新组件规范以及日志采集契约，可以在现有架构下安全扩展下载、搜索、播放器、设置、健康和源管理等能力。