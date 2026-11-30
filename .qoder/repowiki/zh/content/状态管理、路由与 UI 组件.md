# 状态管理、路由与 UI 组件

<cite>
**本文引用的文件列表**   
- [src/main.ts](file://src/main.ts)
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
</cite>

## 目录
1. [引言](#引言)
2. [项目结构](#项目结构)
3. [启动装配层 bootstrap](#启动装配层-bootstrap)
4. [核心 Store 职责边界](#核心-store-职责边界)
5. [路由与会话恢复](#路由与会话恢复)
6. [App.vue 全局主题、Toast、TabBar 与导航元信息](#appvue-全局主题toasttabbar-与导航元信息)
7. [事件总线模式](#事件总线模式)
8. [依赖关系分析](#依赖关系分析)
9. [最佳实践：新增路由、Store 与通用组件](#最佳实践新增路由store-与通用组件)
10. [性能与可观测性](#性能与可观测性)
11. [故障排查](#故障排查)
12. [结论](#结论)

## 引言
本文聚焦前端应用的状态管理、路由与 UI 组织方式，说明：

- `bootstrap.ts` 如何在 `main.ts` 中集中装配 store、后台服务与生命周期。
- 六大业务 store（`libraryStore`、`sourceStore`、`downloadStore`、`playerStore`、`historyStore`、`favoriteStore`）以及配置存储 `settingsStore` 的职责边界。
- `vue-router` 的合规守卫、`meta` 语义、全屏/沉浸式页面控制、方向感知过渡动画。
- `App.vue` 的全局 theme、Toast、TabBar、左边缘手势返回和错误边界。
- 全局事件总线 `services/events.ts` 的使用约束。
- 如何安全地添加新 route、新 store、新通用组件，并规避循环依赖。

## 项目结构
从与本文目标相关的角度划分，主要目录如下：

```mermaid
graph TB
    A["src/main.ts<br/>应用入口与启动顺序"] --> B["src/stores/bootstrap.ts<br/>装配与初始化门面"]
    B --> C["src/services/*<br/>下载、设置、库、源、健康等服务"]
    B --> D["src/db/*<br/>缓存、数据表仓库"]
    A --> E["src/router/index.ts<br/>路由表、合规门禁、守卫"]
    E --> F["src/views/*<br/>页面视图"]
    F --> G["src/components/*<br/>UI 组件"]
    G --> H["src/layout/<br/>AppTabBar 等布局组件"]
    G --> I["src/common/<br/>ToastHost、ConfirmDialog 等通用组件"]
    G --> J["src/player/<br/>播放器相关组件"]
```

- **`src/main.ts`**：创建 Vue App、Pinia、注册 router，并按严格顺序调用 `bootstrap.ts` 暴露的初始化函数；不直接 import 业务 service。
- **`src/stores/bootstrap.ts`**：集中暴露“只读入口”——合规门禁、设置预热、演示数据种子、下载队列、会话恢复、订阅自动刷新、爬虫预热、缓存清扫、豆瓣运行时、Toast 桥接。
- **`src/router/index.ts`**：定义所有 `RouteRecordRaw`，并通过 `ComplianceGateLike` 接口隔离对 settings 实现的直接引用。
- **`src/App.vue`**：根组件挂载全局交互能力，如主题、网络状态、左边缘返回、错误边界、分享封面共享元素、提醒通知。
- **`src/services/events.ts`**：类型化的轻量事件总线，由服务和 store 在写操作后发出，页面或 store 订阅变化。

**图表来源**
- [src/main.ts:1-96](file://src/main.ts#L1-L96)
- [src/stores/bootstrap.ts:1-200](file://src/stores/bootstrap.ts#L1-L200)
- [src/router/index.ts:1-200](file://src/router/index.ts#L1-L200)
- [src/App.vue:1-200](file://src/App.vue#L1-L200)

**章节来源**
- [src/main.ts:1-96](file://src/main.ts#L1-L96)
- [src/stores/bootstrap.ts:1-200](file://src/stores/bootstrap.ts#L1-L200)
- [src/router/index.ts:1-200](file://src/router/index.ts#L1-L200)
- [src/App.vue:1-200](file://src/App.vue#L1-L200)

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
    Start(["应用启动"]) --> CreateApp["创建 Vue App 与 Pinia"]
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

**图表来源**
- [src/main.ts:24-96](file://src/main.ts#L24-L96)
- [src/stores/bootstrap.ts:17-197](file://src/stores/bootstrap.ts#L17-L197)

### 关键设计原则
1. **SCF 入口不直连 Service**：`main.ts` 只 import `bootstrap.ts` 中的纯函数，避免突破 UI 包导入白名单。
2. **所有失败都“轻量降级”**：除了会话恢复和 router 安装本身，其他初始化均 catch 后只记日志，不允许出现冷启动白屏。
3. **会话恢复必须在 `app.use(router)` 之前完成**：否则首次替换路由会先挂载 Home，再跳转到播放页，用户可见闪烁跳转。
4. **下载链路的“清洗顺序不可变”**：本地坏任务修复、僵尸任务检测、HLS 完整性检查、bootstrap、离线转封装迁移，每一步的顺序都被注释明确约束。
5. **事件桥接必须复用 `uiStore.toast`**：服务层不需要知道 Toast，只需通过 `appEvents` 派发 `{ text, type }`。

**章节来源**
- [src/main.ts:24-96](file://src/main.ts#L24-L96)
- [src/stores/bootstrap.ts:1-200](file://src/stores/bootstrap.ts#L1-L200)

## 核心 Store 职责边界

### libraryStore：媒体库与聚合搜索
| 维度 | 说明 |
|---|---|
| 状态主体 | 分类、筛选条件、当前列表、分页、加载中状态、错误、详情页、搜索结果组、搜索范围、可播性缓存 |
| 数据来源 | `libraryService.list`、`loadDetail`、`playabilityService.statusOf`、`lineHealthService`、`searchAggregate` |
| 事件参与 | 通过 `useSourceStore` 获取源健康与延迟；结果聚合完成后由可播性服务批量预检 |
| 复杂计算 | 渐进式结果窗口合并、可播性过滤代表条目、健康优先排序、最近添加、分类与聚合分组 |
| 边界 | 不直接写库；请求与写逻辑在 service；这里维护“展示态 + 分页 + 搜索结果聚合视图” |

典型职责拆分参考路径：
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
| 辅助方法 | `progressOf`、`resolveProgress`、`resolveLatestProgress`、`$dispose` |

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
- 浏览器全屏与原生播放器能力由 `player/FullscreenController.ts` 等原生扩展承担。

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
- **`components/common`**：跨页面复用的基础控件，如 `ToastHost`、`ConfirmDialog`、`SafeModeBanner`。
- **其他 feature 目录**：`download`、`player`、`media`、`source`、`live`、`settings` 等，存放功能域专属 UI 片段。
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

## 依赖关系分析

### 依赖方向
```mermaid
graph TB
    Views["views/*<br/>页面"] --> Stores["stores/*<br/>业务 store"]
    Stores --> Services["services/*<br/>领域服务"]
    Stores --> Events["services/events.ts"]
    Stores --> Shared["shared/*<br/>日志/错误/ID/常量"]
    Stores --> Types["types/*<br/>类型定义"]
    Bootstrap["stores/bootstrap.ts"] --> Main["main.ts"]
    Bootstrap --> Services
    Bootstrap --> Router["router/index.ts"]
    AppVue["App.vue"] --> Stores
    AppVue --> Layout["components/layout/*"]
    AppVue --> Common["components/common/*"]
```

- **单向依赖**：UI → store → service → shared/types/native。
- **循环依赖风险区**：store 之间互相引用要谨慎；当前主要协作方式是 events，而不是互相 import store。
- **bootstrap.ts 的特殊地位**：它是唯一允许同时面向 store 和 service 的装配层，但不是运行时高频代码，不应被当成通用业务模块引入。

### 循环依赖规避建议
1. 不要把另一个 store 当作 state 的来源来 import；改发事件或抽取共用 service。
2. 不要把 page 当作 store；页面只能消费 store，不能修改其它 store 的内部 ref。
3. 不在 service 内部 import UI 组件；如需弹窗，返回 error shape，由 UI 呈现。
4. 不把 store 实例作为全局变量导出；Pinia use function 是唯一合法入口。
5. `bootstrap.ts` 只装配和暴露门面，不负责业务读写细节。

**章节来源**
- [src/main.ts:1-96](file://src/main.ts#L1-L96)
- [src/stores/bootstrap.ts:1-200](file://src/stores/bootstrap.ts#L1-L200)
- [src/services/events.ts:1-83](file://src/services/events.ts#L1-L83)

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
3. 若强关联某业务模块：放入对应 feature 目录，例如 `components/player`、`components/download`。
4. 组件应避免直接操作第三方 service；输入输出尽量以 props 和 emit 为主。
5. 需要全局提示时使用 `useToast()`，需要弹窗时使用 store 提供的 confirm；不要 new 新的全局宿主。
6. 若需访问用户设置，通过对应的 store getters，如 `useSettingsStore().settings.theme`，不要直接读 localStorage。

**章节来源**
- [src/App.vue:1-60](file://src/App.vue#L1-L60)

## 性能与可观测性

### Store 性能特征
- `playerStore`：高频字段集中在单一 state 对象内，并提供 `patch` 以减少整个 store 对象替换带来的抖动。
- `historyStore`：用 `running` + `rerunRequested` 合并风暴事件，避免每次 `history:changed` 都串行等待上一次。
- `sourceStore`：批量治理使用并发上限 4，单项失败不中断，最终统一刷新。
- `libraryStore`：搜索结果通过窗口定时器聚合再发布，降低重复分组计算；性能超过阈值才记录 `searchPerf`。
- `downloadStore`：事件驱动增量更新，避免轮询。

### 启动阶段性能
- `Promise.all(initLineHealth(), ensureDemoData())` 并发减少冷启动 IDB 往返。
- `initDownloads()` fire-and-forget，把最重的全表扫描、本地文件 stat 移到后台；下载页有自己的 `load()`。
- 爬虫预热 `libraryService.warmupSources()` 并发 ≤4，已有搜索在途时让路。

**章节来源**
- [src/stores/playerStore.ts:1-178](file://src/stores/playerStore.ts#L1-L178)
- [src/stores/historyStore.ts:40-120](file://src/stores/historyStore.ts#L40-L120)
- [src/stores/sourceStore.ts:1-100](file://src/stores/sourceStore.ts#L1-L100)
- [src/stores/libraryStore.ts:120-220](file://src/stores/libraryStore.ts#L120-L220)
- [src/main.ts:52-80](file://src/main.ts#L52-L80)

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

**章节来源**
- [src/stores/bootstrap.ts:65-95](file://src/stores/bootstrap.ts#L65-L95)
- [src/stores/downloadStore.ts:40-120](file://src/stores/downloadStore.ts#L40-L120)
- [src/stores/favoriteStore.ts:30-88](file://src/stores/favoriteStore.ts#L30-L88)
- [src/stores/historyStore.ts:60-140](file://src/stores/historyStore.ts#L60-L140)
- [src/router/index.ts:25-80](file://src/router/index.ts#L25-L80)
- [src/App.vue:70-160](file://src/App.vue#L70-L160)

## 结论
这个前端子系统遵循清晰的分层：

- **UI 层**：`views`、`components`、`App.vue` 负责渲染、交互与页面组装。
- **状态层**：Pinia store 持有最小必要状态，所有持久化与远程 IO 委托给 service。
- **数据层**：service 编排仓库、网络、缓存、原生插件；写完后通过 `appEvents` 广播事实。
- **装配层**：`bootstrap.ts` 与 `main.ts` 组合启动流程，保证健壮性和可测试性。

维护这条边界的核心价值是：store 是“可读、可观察、可测试”的数据契约；service 是“编排外部系统”的可控单元；UI 只消费前者，不直接耦合后者；事件总线在不增加紧耦合的前提下，支撑起跨模块状态同步。按照本文的新增路由、新 store、新组件规范与循环依赖规避建议，可以在现有架构下安全扩展下载、搜索、播放器、设置、健康和源管理等能力。