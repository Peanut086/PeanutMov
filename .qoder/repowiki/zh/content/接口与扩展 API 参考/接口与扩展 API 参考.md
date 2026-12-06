# 接口与扩展 API 参考

<cite>
**本文引用的文件**
- [types/index.ts](file://src/types/index.ts)
- [BaseAdapter.ts](file://src/sources/base/BaseAdapter.ts)
- [SiteAdapter.ts](file://src/sources/site/SiteAdapter.ts)
- [SpiderAdapter.ts](file://src/sources/spider/SpiderAdapter.ts)
- [WebDavAdapter.ts](file://src/sources/webdav/WebDavAdapter.ts)
- [demoCatalog.ts](file://src/data/demo/demoCatalog.ts)
- [demoSeed.ts](file://src/data/demo/demoSeed.ts)
- [downloadPlugin.ts](file://src/native/downloadPlugin.ts)
- [drpyPlugin.ts](file://src/native/drpyPlugin.ts)
- [snifferPlugin.ts](file://src/native/snifferPlugin.ts)
- [mediaToolPlugin.ts](file://src/native/mediaToolPlugin.ts)
- [netdiskPlugin.ts](file://src/native/netdiskPlugin.ts)
- [exoPlayerPlugin.ts](file://src/native/exoPlayerPlugin.ts)
- [useAuthedPoster.ts](file://src/composables/useAuthedPoster.ts)
- [authedPosterService.ts](file://src/services/authedPosterService.ts)
- [build.gradle](file://android/app/build.gradle)
- [SpiderCrashAttribution.java](file://android/app/src/main/java/com/qoder/cinema/SpiderCrashAttribution.java)
- [开发计划-2026-12-01-近期迭代与中期路线图.md](file://docs/02-方案/开发计划-2026-12-01-近期迭代与中期路线图.md)
- [契约变更-v1.7.md](file://docs/02-方案/契约变更-v1.7.md)
- [契约变更-v1.8.md](file://docs/02-方案/契约变更-v1.8.md)
- [契约变更-v1.8.1.md](file://docs/02-方案/契约变更-v1.8.1.md)
</cite>

## 目录
1. [引言](#引言)
2. [项目结构与职责边界](#项目结构与职责边界)
3. [全局契约类型（`types/index.ts`）](#全局契约类型typesindexts)
4. [SourceAdapter 接口与生命周期](#sourceadapter-接口与生命周期)
5. [SiteAdapter 与 SpiderAdapter 约定](#siteadapter-与-spideradapter-约定)
6. [WebDAV 搜索、详情与探活的预算差异（#87 / #88）](#webdav-搜索详情与探活的预算差异87--88)
7. [最小演示源：`demoSource`](#最小演示源demosource)
8. [网页解析器注册与 `parserRegistry` 行为说明](#网页解析器注册与-parserregistry-行为说明)
9. [带鉴权源的封面地址门（#86）](#带鉴权源的封面地址门86)
10. [原生 Capacitor 插件方法参考](#原生-capacitor-插件方法参考)
11. [原生层构件失败归因入口（#89）](#原生层构件失败归因入口89)
12. [依赖关系图](#依赖关系图)
13. [性能与超时特性](#性能与超时特性)
14. [常见集成错误与排查](#常见集成错误与排查)
15. [安全注意事项](#安全注意事项)
16. [版本化合约原则](#版本化合约原则)
17. [结论](#结论)

## 引言

PeanutMov 是一个无服务端前端应用。它不提供 REST API；其“公开扩展能力”主要围绕三条边界：

1. **源适配器接口**：业务层如何通过统一 `SourceAdapter` 对接站点、爬虫和演示数据。
2. **网页解析器与播放取址链路**：`SiteAdapter` / `SpiderAdapter` 如何处理 JSON API、TVBox 字段、解析页嗅探以及回放地址来源。
3. **原生 Capacitor 插件桥**：下载、规则引擎、嗅探、媒体工具、网盘登录和 ExoPlayer 等能力的参数与返回值。

本文面向三类读者：需要新增源或爬虫的开发者、需要把第三方仓库的规则纳入应用的人，以及需要基于本地文件系统或播放能力进行二次封装的前端/原生协作方。

除通用接口外，本参考也记录随实现演进而增强的四条约束面：**`authedUrl` 在字节尚未就绪时不得绑定裸地址（#86）**、**WebDAV 的搜索与详情预算抬到 30 s（#87 / #88）**，以及**主线程 Java FATAL 由构件级证据驱动隔离（#89）**；其中 #87/#88 的预算变化直接体现在 `WebDavAdapter.searchTimeoutMs`，#86 的行为由 `useAuthedPoster` 的 `pending` 布尔门承担，#89 由 `SpiderCrashAttribution` 暴露三档证据结论。

## 项目结构与职责边界

项目的扩展点集中在三个层次：

| 层次 | 关键路径 | 职责 |
|---|---|---|
| 全局类型契约 | `src/types/index.ts` | `Source`、`MediaItem`、`PlaybackSource`、`AppErrorShape`、错误码、列表/详情/播放参数。 |
| 源适配层 | `src/sources/base/*`、`src/sources/site/*`、`src/sources/spider/*`、`src/sources/webdav/*` | 抽象适配器、TVBox JSON 站点、Jar/JS 爬虫、WebDAV 目录/视频源。 |
| 原生插件封装 | `src/native/*.ts` | 把 Capacitor 插件暴露为结构化 JS API，并提供 Web/缺失时的降级。 |
| 鉴权旁路 | `src/composables/useAuthedPoster.ts`、`src/services/authedPosterService.ts` | 需要额外请求头的源的封面与取色资源，仅异步产出 `blob:` URL。 |

```mermaid
graph TB
    Types["类型契约<br/>src/types/index.ts"] --> Base["抽象适配器<br/>BaseAdapter.ts"]
    Base --> Site["站点适配器<br/>SiteAdapter.ts"]
    Base --> Spider["爬虫适配器<br/>SpiderAdapter.ts"]
    Base --> WebDAV["WebDAV 适配器<br/>WebDavAdapter.ts"]
    Demo["演示种子与片单<br/>demoSeed.ts<br/>demoCatalog.ts"] --> Types
    Native["原生插件封装<br/>src/native/*.ts"] --> Spider
    Authed["鉴权封面门面<br/>useAuthedPoster.ts"] --> AuthedSvc["authedPosterService.ts"]
    AuthedSvc --> SourceReg["源注册表/适配器 resourceHeaders"]
    Spider --> Native
    Site --> PlayUrl["解析与播放取址<br/>Sniffer / ResolverService"]
```

**图表来源**
- [BaseAdapter.ts:1-230](file://src/sources/base/BaseAdapter.ts#L1-L230)
- [SiteAdapter.ts:1-180](file://src/sources/site/SiteAdapter.ts#L1-L180)
- [SpiderAdapter.ts:1-200](file://src/sources/spider/SpiderAdapter.ts#L1-L200)
- [WebDavAdapter.ts:1-200](file://src/sources/webdav/WebDavAdapter.ts#L1-L200)
- [snifferPlugin.ts:1-51](file://src/native/snifferPlugin.ts#L1-L51)
- [useAuthedPoster.ts:1-52](file://src/composables/useAuthedPoster.ts#L1-L52)
- [authedPosterService.ts:120-170](file://src/services/authedPosterService.ts#L120-L170)

**本节来源**
- [BaseAdapter.ts:1-230](file://src/sources/base/BaseAdapter.ts#L1-L230)
- [SiteAdapter.ts:1-180](file://src/sources/site/SiteAdapter.ts#L1-L180)
- [SpiderAdapter.ts:1-200](file://src/sources/spider/SpiderAdapter.ts#L1-L200)
- [WebDavAdapter.ts:1-200](file://src/sources/webdav/WebDavAdapter.ts#L1-L200)
- [useAuthedPoster.ts:1-52](file://src/composables/useAuthedPoster.ts#L1-L52)

## 全局契约类型（`types/index.ts`）

### `ErrorCode`：统一错误分类

`types/index.ts` 定义了所有模块共用的失败原因，而不是每个子系统随意抛字符串错误。重要分组包括：

- 网络/超时/中止：`E_NETWORK`、`E_TIMEOUT`、`E_ABORTED`。
- HTTP 状态族：`E_HTTP_400`、`E_HTTP_401`、`E_HTTP_403`、`E_HTTP_404`、`E_HTTP_429`、`E_HTTP_5XX`。
- 认证：`E_AUTH`。
- 解析/格式/解码：`E_PARSE`、`E_UNSUPPORTED_FORMAT`、`E_DECODE`。
- 源健康相关：`E_SOURCE_DISABLED`、`E_SOURCE_UNAVAILABLE`、`E_SOURCE_BUSY`。
- 播放可用性与资源：`E_NO_PLAY_URL`、`E_NETDISK_LOGIN_REQUIRED`、`E_LOCAL_STALL`、` E_LOCAL_CORRUPT`、`E_FILE_MISSING`。
- 其他业务码：`E_INVALID_INPUT`、`E_NOT_FOUND`、`E_DB`、`E_VERSION_UNSUPPORTED`、`E_CANCELED`、`E_KEYWORD_IGNORED`。

这些错误会被转换为统一结构体 `AppErrorShape`，供 UI 判断是否可重试、跳转体检页面或给出“外部打开”动作。

**本节来源**
- [types/index.ts:1-140](file://src/types/index.ts#L1-L140)

### `Source`：源的持久化与显示模型

`Source` 是元数据入口，不是运行时请求对象；其中关键字段包括：

| 字段 | 类型 | 含义 |
|---|---|---|
| `id` | `string` | 内部唯一 ID；演示源固定为 `'demo'`。 |
| `key` | `string` | 导入去重稳定键。 |
| `type` | `SourceType` | `'demo'`、`'alist'`、`'webdav'`、`'jellyfin'`、`'site'`、`'spider'`、`'douban'`。 |
| `enabled` | `boolean` | 是否启用。 |
| `builtin` | `boolean` | 内置演示源不可删除，只能禁用。 |
| `baseUrl` | `string` | 归一化根地址（演示源为空串）。 |
| `auth` | `SourceAuth` | 基本认证或 token。 |
| `headers` | `Record<string, string>` | 附加请求头。 |
| `ext` | `Record<string, unknown> \| null` | 订阅原始扩展配置。 |
| `health` | `SourceHealth` | 体检结果。 |
| `autoDisabledAt` | `Timestamp \| null \| undefined` | 因连续失败被自动禁用的时间戳。 |

### `MediaItem`、`PlayLine`、`Episode`、`MediaDetail`

这些是源返回内容的标准化表示：

- `MediaItem`：条目级信息，`id = sourceId:sourceItemId`。
- `PlayLine`：按序号组织的线路，支持质量、格式等元数据。
- `Episode`：集合中的剧集，包含标题、时长、字幕和可选的原始 URL。
- `MediaDetail`：把条目、线路、剧集聚合在一起，作为详情页主数据。

```mermaid
classDiagram
    class MediaDetail {
        +MediaItem item
        +PlayLine[] lines
        +Episode[] episodes
    }

    class MediaItem {
        +string id
        +string sourceId
        +string sourceItemId
        +string title
        +MediaType type
    }

    class PlayLine {
        +string id
        +string mediaId
        +string name
        +string quality
        +MediaFormat format
        +number index
    }

    class Episode {
        +string id
        +string mediaId
        +string lineId
        +number number
        +string title
        +SubtitleTrack[] subtitles
    }

    MediaDetail --> MediaItem : "包含"
    MediaDetail --> PlayLine : "包含"
    MediaDetail --> Episode : "包含"
```

**图表来源**
- [types/index.ts:240-400](file://src/types/index.ts#L240-L400)

**本节来源**
- [types/index.ts:140-400](file://src/types/index.ts#L140-L400)

## SourceAdapter 接口与生命周期

### 接口定义

真正的扩展入口是 `types/index.ts` 中导出的 `SourceAdapter`，以及 `BaseAdapter` 提供的统一生命周期封装。基类要求实现以下能力：

| 方法 | 调用方 | 目的 | 关键输入 | 返回或异常 |
|---|---|---|---|---|
| `testConnection(source, signal?)` | 源体检与预览流程 | 不抛错探测源可用性，放入 `error`。 | 源记录、可选中止信号。 | `ConnectionResult`。 |
| `listCategories(source, signal?)` | 频道/分类浏览 | 获取 TVBox 风格的分类。 | 源、可选中止信号。 | `Category[]`。 |
| `browse(params)` | 列表页与搜索筛选结果 | 分页拉取媒体列表。 | `BrowseParams`。 | `PageResult<MediaItem>`。 |
| `search(params)` | 搜索框 | 模糊搜索并截断到 `pageSize`。 | `SearchParams`。 | `MediaItem[]`。 |
| `getDetail(params)` | 详情页 | 拿到线路、剧集和原始播放链接。 | `GetDetailParams`。 | `MediaDetail`，或抛出 `AppError`。 |
| `resolvePlayUrl(params)` | 播放器链路 | 输出最终可播放 `PlaybackSource`。 | `ResolvePlayParams`。 | `PlaybackSource`。 |
| `warmup(source)` | 预热逻辑（如 jar/drpy） | 首次使用前预加载。 | `Source`。 | `Promise<void>`。 |
| `isSourceCold(source)` | 调度器 | 判断是否需要更长预算。 | `Source`。 | `boolean`。 |

### 生命周期顺序

```mermaid
sequenceDiagram
    participant UI as "界面与服务层"
    participant Adapter as "BaseAdapter / SourceAdapter"
    participant SubAdapter as "SiteAdapter / SpiderAdapter / WebDavAdapter"

    UI->>Adapter: "testConnection(source)"
    Adapter->>SubAdapter: "probe(source)"
    SubAdapter-->>Adapter: "ProbeResult"
    Adapter-->>UI: "ConnectionResult"

    UI->>Adapter: "listCategories / browse / search"
    Adapter-->>UI: "Category[] / PageResult / MediaItem[]"

    UI->>Adapter: "getDetail"
    Adapter-->>UI: "MediaDetail"

    UI->>Adapter: "resolvePlayUrl"
    Adapter-->>UI: "PlaybackSource"
```

**图表来源**
- [BaseAdapter.ts:28-210](file://src/sources/base/BaseAdapter.ts#L28-L210)
- [SiteAdapter.ts:80-180](file://src/sources/site/SiteAdapter.ts#L80-L180)
- [SpiderAdapter.ts:60-200](file://src/sources/spider/SpiderAdapter.ts#L60-L200)
- [WebDavAdapter.ts:150-200](file://src/sources/webdav/WebDavAdapter.ts#L150-L200)

### 重要约束

- `testConnection` 不会向上抛错；失败会转为 `AppErrorShape` 并落入 `result.error`。
- `assertEnabled` 对非演示且已禁用的源抛出 `E_SOURCE_DISABLED`。
- 子类必须实现 `probe`，成功时通过 `ProbeResult.itemCount` 报告条目数。
- 未正确实现 `probe` 或未响应 `AbortSignal` 可能被视为超时。
- 基类在 `testConnection` 外层兜住所有异常，确保连接检测始终是幂等的观察性调用。

**本节来源**
- [BaseAdapter.ts:1-230](file://src/sources/base/BaseAdapter.ts#L1-L230)
- [types/index.ts:240-400](file://src/types/index.ts#L240-L400)

## SiteAdapter 与 SpiderAdapter 约定

### SiteAdapter：TVBox JSON 站点

`SiteAdapter` 是“自己发 HTTP 请求拿 TVBox JSON”的实现，对应 `SourceType.site`。

| 方面 | 约定 |
|---|---|
| 协议风格 | `api?ac=list|detail|search`。 |
| 数据模型 | 复用 TVBox `TvboxListResponse` 和 `TvboxVod`，经 `tvboxNormalize` 转换成 `MediaDetail`。 |
| 播放链 | 优先尝试直接解析，若命中解析页 URL 则交给 `resolvePlayPage`；无法静态解析时回退 WebView 嗅探。 |
| 列表/详情 | 支持分页、分类过滤、单条详情匹配。 |
| 异常行为 | 如果返回条目与请求不一致，抛出 `E_SOURCE_UNAVAILABLE`；不支持格式时使用管道层的“格式不支持”消息。 |
| 集数查找 | `findEpisodeByTitle` 用于跨源统一剧集映射：先搜索片名，排序后逐个取详情定位集号，找不到返回 `null`，不使用第一集兜底。 |

#### 关键方法签名表

| 方法 | 目的 | 关键参数 | 返回类型 | 异常行为 |
|---|---|---|---|---|
| `probe` | 探活 | `source` | `Promise<ProbeResult>` | 由基类捕获。 |
| `listCategories` | 列出分类 | `source`、可选 `signal` | `Promise<Category[]>` | 透传 `AppError`。 |
| `browse` | 分页浏览 | `source`、分类、分页、过滤器、信号 | `Promise<PageResult<MediaItem>>` | 透传解析和网络异常。 |
| `search` | 搜索 | `keyword`、分页、预算 | `Promise<MediaItem[]>` | 空关键词返回空数组。 |
| `getDetail` | 获取详情 | `sourceItemId`、信号 | `Promise<MediaDetail>` | 找不到一致条目抛 `E_SOURCE_UNAVAILABLE`。 |
| `findEpisodeByTitle` | 按名称查集 | 片名、集号、上下文 | `Promise<SiteEpisodeMatch \| null>` | 找不到返回 `null`。 |

**本节来源**
- [SiteAdapter.ts:1-180](file://src/sources/site/SiteAdapter.ts#L1-L180)
- [types/index.ts:240-400](file://src/types/index.ts#L240-L400)

### SpiderAdapter：JAR / JS 爬虫源

`SpiderAdapter` 对应 `SourceType.spider`，HTTP 请求发生在原生 Jar 或 QuickJS 规则里，前端只负责调度、超时控制、结果解析和错误分类。

#### 数据流

```mermaid
flowchart TD
    Start["用户触发源操作"] --> Route{"源 ext.kind 是 jar 还是 js"}
    Route -->|jar| Java["SpiderNative 调用 jar 反射"]
    Route -->|js| Drpy["DrpyNative 调用 QuickJS 规则"]
    Java --> Json["返回 TVBox JSON 字符串"]
    Drpy --> Json
    Json --> Parse["SpiderAdapter.parseSpiderJson"]
    Parse --> Normalize["tvboxNormalize 转换"]
    Normalize --> Model["MediaDetail / MediaItem"]
    Json --> Player["playerContent → 直链或解析页"]
```

**图表来源**
- [SpiderAdapter.ts:1-200](file://src/sources/spider/SpiderAdapter.ts#L1-L200)
- [drpyPlugin.ts:1-58](file://src/native/drpyPlugin.ts#L1-L58)

#### 关键约定

- **`SpiderSourceExt.kind`**：`'jar'` 或 `'js'`。
- **JAR 模式**：通过 `SpiderNative` 调用 `SpiderMethod`（`home`、`category`、`detail`、`search`、`play`）。
- **JS 模式**：通过 `DrpyNative`，规则以 `ruleUrl`、`ruleText` 和 `initExt` 形式下发。
- **JSON 解析失败**：`parseSpiderJson` 明确抛出 `E_PARSE`。
- **网盘登录提示**：检测到平台登录失败信号时抛出 `E_NETDISK_LOGIN_REQUIRED`。
- **播放取址**：爬虫返回可能是磁力链接、直链或解析器 URL；不同类型由上层决定提示“用外部应用打开”“走解析器”或“WebView 嗅探”。

#### 关键方法签名表

| 方法 | 目的 | 关键参数 | 返回类型 | 异常行为 |
|---|---|---|---|---|
| `probe` | 探活 jar/js 环境 | `source` | `ProbeResult` | 失败由基类包装为 `ConnectionResult`。 |
| `search` | 爬虫搜索 | `source`、关键词、分页、预算 | `MediaItem[]` | 非 JSON 返回抛 `E_PARSE`。 |
| `getDetail` | 爬虫详情 | `sourceItemId` | `MediaDetail` | 返回空或非法结构时抛 `E_PARSE`。 |
| `warmup` | 预热规则/缓存 | `source` | `Promise<void>` | jar/js 就绪前视为冷源。 |
| `resolvePlayUrl` | 解析播放地址 | episode、line、媒体上下文 | `PlaybackSource` | 仅 URL 不可用通常返回 `E_NO_PLAY_URL` 或上层推断的错误码。 |

**本节来源**
- [SpiderAdapter.ts:1-200](file://src/sources/spider/SpiderAdapter.ts#L1-L200)

## WebDAV 搜索、详情与探活的预算差异（#87 / #88）

### 问题背景

WebDAV 的“搜索”语义就是“列目录”，因此它对 `LIST_TIMEOUT_MS` 有同样的硬性需求；而此前搜索路径通过 `libraryService.searchOneSource` 取得的是 `TIMEOUT_SEARCH_MS = 5_000`，再经过 `resolveSearchTimeoutMs` 上限钳制到 5 s。真机夹具把每次 PROPFIND 延迟 15 s 的 `/SlowBulk/` 目录接入后，这条链路会在 **4,982 / 4,999 ms** 内 `abort`，从而把 207 + 371,400 B 的分页响应丢弃——服务端其实仍然活着，只是那一页列得慢。

### 行为变更事实

`WebDavAdapter` 现在显式声明自己的搜索超时：

| 成员 | 值 | 影响面 |
|---|---|---|
| `LIST_TIMEOUT_MS` | `30_000` | `propfind`、`listCategories`、`browse` 都显式传入这个值。 |
| `searchTimeoutMs` | 覆写为 `LIST_TIMEOUT_MS` | 搜索与详情共用同一份 `withDetailBudget` 读到的预算，从 5 s 统一抬到 30 s。 |
| 默认搜索预算 | 仍为 `TIMEOUT_SEARCH_MS` | 非 `webdav` 的适配器的默认值不受影响。 |
| `walk` 递归深度 | `3` | `search` 内部调 `walk(rootPathOf(source), signal, 3)`，避免把整棵目录树拖入搜索。 |
| `searchTimeoutMs` 的上限 | `SEARCH_BUDGET_MAX_MS = 30_000` | “耐心”档不会超过该阈值。 |
| `source.ext.timeout` | 仍优先于常量 | SO-05 仍保留，用户可以显式收紧。 |

关键点在于：**`probe` 没有使用 30 s**。`probe(source, rootPathOf(source), 1, signal)` 透传的 `signal` 来自探针窗口，而 `PROPFIND` 调用时不覆盖默认的 10 s `httpClient` 超时。这样既能在页面关闭后取消长任务，又不会吃掉 AC-15 探测窗口内的全部预算（`sourceService` 会把默认超时收到约 8 s）。

#### WebDAV 各入口的超时来源

| 入口 | 是否显式传入 `LIST_TIMEOUT_MS` | 实际受控信号 |
|---|---:|---|
| `probe` | 否 | 探针 `AbortSignal` + 默认 `httpClient` 超时。 |
| `listCategories` | 是 | `params.signal` + `LIST_TIMEOUT_MS`。 |
| `browse` | 是 | `params.signal` + `LIST_TIMEOUT_MS`。 |
| `search` | 否（走 `walk`) | `params.signal`，但总预算已由 `searchTimeoutMs = LIST_TIMEOUT_MS` 决定。 |
| `getDetail` | 视调用方 `signal` | 走同一 `propfind` 分支。 |

对于想沿用这一模式的自定义适配器而言，只需覆写 `searchTimeoutMs` 并让 `search` / `browse` / `listCategories` 显式传入 `LIST_TIMEOUT_MS`，同时**不要把 30 s 传给 `probe`**。

**本节来源**
- [WebDavAdapter.ts:1-200](file://src/sources/webdav/WebDavAdapter.ts#L1-L200)

## 最小演示源：`demoSource`

该项目中没有名为 `demoSource.ts` 的文件；演示源由两个模块组合而成：

| 文件 | 用途 | 关键导出 |
|---|---|---|
| `demoCatalog.ts` | 公开示例视频与分类、片单数据结构。 | `DEMO_CATEGORIES`、`DEMO_ITEMS`、`DEMO_HLS_URL`。 |
| `demoSeed.ts` | 生成 `Source`、`Category`、`MediaItem`、线路和剧集，写入 IndexedDB。 | `seedDemoData`、`buildDemoSource`、`buildDemoMedia`、`buildDemoLinesAndEpisodes`。 |

演示源的关键行为：

- `id` 固定为 `'demo'`。
- `sort` 固定为 `9999`，保证排在最后。
- `builtin` 为真，只能通过设置禁用或删除整个数据库内容来移除。
- 数据写入是幂等的，重复调用不会复制条目。
- 至少覆盖电影、剧集、动漫、综艺，并包含 MP4 与 HLS 测试流。
- 海报使用内联 SVG data URL，便于离线渲染。

#### 演示源初始化流程

```mermaid
flowchart TD
    Call["调用 seedDemoData"] --> Load["读取已有源"]
    Load --> Build["构造 Source / Category / MediaItem"]
    Build --> LinesEpisodes["构建 PlayLine 与 Episode"]
    LinesEpisodes --> Tx["事务写入 sources/categories/media/lines/episodes"]
    Tx --> Return["返回 Source"]
```

**图表来源**
- [demoSeed.ts:1-174](file://src/data/demo/demoSeed.ts#L1-L174)

#### 集成示例说明

对于“如何添加演示源”的实际代码，请查看：

- [demoSeed.ts:85-174](file://src/data/demo/demoSeed.ts#L85-L174)
- [demoCatalog.ts:1-120](file://src/data/demo/demoCatalog.ts#L1-L120)

**本节来源**
- [demoSeed.ts:1-174](file://src/data/demo/demoSeed.ts#L1-L174)
- [demoCatalog.ts:1-120](file://src/data/demo/demoCatalog.ts#L1-L120)

## 网页解析器注册与 `parserRegistry` 行为说明

仓库中没有名为 `parserRegistry` 的顶层对象；当前代码库中与“解析器”相关的概念主要有两处：

1. **TVBox 解析接口识别**：`SiteAdapter` 使用 `looksLikeResolverUrl` 判断是否为解析器地址。
2. **实际取址服务**：`resolveViaMultiple`（来自 `services/resolverService`）负责多策略解析、回退到 WebView 嗅探。

因此，本项目的扩展方式不是往一个注册表中挂接函数，而是通过：

- 在订阅配置中选择 TVBox 风格站点。
- 让 `SpiderAdapter` 或 `SiteAdapter` 调用底层解析能力。
- 当静态解析失败时，交给原生嗅探器抓取播放直链。

如果需要新增一种“URL 判定规则”，应检查 TVBox 相关类型与解析器 URL 判定逻辑；如果要新增后端解析通道，应在 `resolverService` 中扩展，而不是假定存在 `parserRegistry`。

**本节来源**
- [SiteAdapter.ts:1-180](file://src/sources/site/SiteAdapter.ts#L1-L180)
- [snifferPlugin.ts:1-51](file://src/native/snifferPlugin.ts#L1-L51)

## 带鉴权源的封面地址门（#86）

### 现象

`PosterImage` 早在 `a7d2eaf` 就已经走过“带头取字节再转 `blob:`”的旁路径；但装饰位 `<img>` 仍由手写代码把 `sizedImage(...)` 直接赋给 `src`。由于 WebDAV / AList 的封面在这一通路上没有注头入口，详情页顶部背景与播放页音频底色恒 401，真机 12-03 的读数表现为 `naturalWidth 0`。

`authedPosterService.objectUrlOf` 解决了「需要鉴权的源 → 产出可直接塞进 `<img src>` 的 `blob:` URL」，但它本身只承诺“异步一次解析”，并不阻止调用者在字节还在飞的时候先把裸地址绑上去。

### `useAuthedPoster` 的对外契约

`useAuthedPoster(sourceId, url)` 返回一对 reactive 字段：

| 属性 | 类型 | 含义 |
|---|---|---|
| `authedUrl` | `Ref<string \| null>` | 最终有效的 `blob:` URL；未登记为鉴权源、URL 无效、对象 URL 不可用或缺块均为 `null`。 |
| `pending` | `Ref<boolean>` | 正在执行“带头取字节”；**此时调用方不得把裸地址绑定到 `<img>`**。 |

`watch([url, sourceId])` 在每次变化时先置 `authedUrl = null` 并把 `pending = true`，再把 Promise 挂到 `authedPosterService.objectUrlOf`。如果 `needsHeaders(sourceId)` 返回假，或者 URL 为空，则直接释放 `pending` 并返回，保证非鉴权源的渲染时机与改动前逐帧一致。

### “只认最后一次”与同张图多次触发的防抖

因为同一个 `url` 可能被源更新、地址变化、尺寸重建连续触发，组件侧用一个递增的 `seq` 计数器完成淘汰：只有 resolve 时刻 `current === seq` 的 Promise 才会写回 `authedUrl` 和 `pending`，其余结果静默丢弃。这意味着旧请求结束后不会污染新结果。

### 典型调用方写法

```ts
const { authedUrl, pending } = useAuthedPoster(sourceId, imageSrc);

// 正在路上：不要回退到裸地址
if (pending.value) {
  // 占位图、骨架屏或保持上一次渲染
} else if (authedUrl.value !== null) {
  // 用 blob URL
} else {
  // pending === false && authedUrl === null
  // = 鉴权源确实没有可用资源，可以安全回到裸地址
  showFallback(imageSrc.value ?? originalImageUrl);
}
```

关键判据是：**`pending` 为真 ≠ 失败**，不能把它和“鉴权失败”合并成同一个降级分支；只有两者都为假，才意味着“路上没有东西”，允许退回裸地址。

### 内部可见范围

- `needsHeaders(sourceId)` 同步判定，`objectUrlOf` 还会叠加 `isValidHttpUrl(url)` 与 `canCreateObjectUrl()` 守卫。
- `trackSources(sources)` 在 `sourceService.list()` 之后全量登记，并且撤销已被删/停用/换类型的源名下残留 `blob:`，避免整屏海报位图长期驻留。
- `headersFor` 供取值侧旁路（例如取色）使用，同样遵循“未登记即返回 `null`，不报错”的不打断既有行为原则。

**本节来源**
- [useAuthedPoster.ts:1-52](file://src/composables/useAuthedPoster.ts#L1-L52)
- [authedPosterService.ts:120-170](file://src/services/authedPosterService.ts#L120-L170)

## 原生 Capacitor 插件方法参考

以下所有方法都假设你已经构建了包含对应原生 Capator 插件的 APK/Android 应用。Web 环境下插件未注册时，相应封装通常会返回默认值或降级行为。

### 1. `downloadPlugin.ts`：下载任务桥

该文件没有导出单一命名空间，而是直接导出函数和类型；它并不等同于 Capacitor 上注册的 `Download` 插件。Capacitor 插件名是 `'Download'`。

| 名称 | 目的 | 入参 | 返回 | 异常行为 |
|---|---|---|---|---|
| `isNativeDownloadAvailable()` | 探测原生下载器。 | 无 | `Promise<boolean>` | 失败时返回 `false`，记录日志。 |
| `nativeDownloadStart(task)` | 启动任务。 | `NativeDownloadTask` | `Promise<void>` | 插件不可用时抛 `Error('Native download plugin not available')`。 |
| `nativeDownloadPause(taskId)` | 暂停任务。 | 任务 ID | `Promise<void>` | 静默忽略不可用。 |
| `nativeDownloadTruncatePart(filePath, length)` | 截断分片文件。 | 路径、长度 | `Promise<void>` | 插件不可用抛指定错误。 |

#### `NativeDownloadTask`

| 字段 | 类型 | 必填 | 说明 |
|---|---|---:|---|
| `taskId` | `string` | 是 | 任务标识。 |
| `url` | `string` | 是 | 下载目标。 |
| `filePath` | `string` | 是 | 目标文件路径。 |
| `headers` | `Record<string, string>` | 否 | 请求头，缺省为空对象。 |
| `startBytes` | `number` | 否 | 断点续传起点，缺省 `0`。 |
| `totalBytes` | `number` | 否 | 总大小，缺省 `-1`。 |

#### `NativeDownloadStatus`

| 字段 | 类型 | 说明 |
|---|---|---|
| `taskId` | `string` | 任务标识。 |
| `state` | `'queued' \| 'downloading' \| 'paused' \| 'completed' \| 'failed' \| 'canceled'` | 当前状态。 |
| `downloadedBytes` | `number` | 已下载字节数。 |
| `totalBytes` | `number` | 总量。 |
| `speedBps` | `number` | 下载速度。 |
| `errorCode` | `string \| undefined` | 错误码。 |
| `errorMessage` | `string \| undefined` | 错误信息。 |

**本节来源**
- [downloadPlugin.ts:1-200](file://src/native/downloadPlugin.ts#L1-L200)

### 2. `drpyPlugin.ts`：QuickJS 规则执行

| 名称 | 目的 | 入参 | 返回 | 异常行为 |
|---|---|---|---|---|
| `Drpy.load(options)` | 加载规则文件或源码。 | `DrpyLoadOptions` | `{ handle: string }` | 加载失败抛插件错误。 |
| `Drpy.invoke(options)` | 执行 home/category/detail/search/play。 | `DrpyInvokeOptions` | `DrpyInvokeResult` | JSON 字段可为 `null`。 |
| `Drpy.unload(options)` | 释放句柄。 | `{ handle }` | `{ released: boolean }` | 释放失败抛插件错误。 |
| `Drpy.isSupported()` | 能力探测。 | 无 | `{ supported: boolean }` | 失败视为不可用。 |
| `isDrpyAvailable()` | 便捷可用探测。 | 无 | `Promise<boolean>` | 始终返回布尔值。 |

#### `DrpyInvokeOptions`

| 字段 | 类型 | 说明 |
|---|---|---|
| `handle` | `string` | `load` 返回的实例句柄。 |
| `method` | `DrpyMethod` | 编排方法：`home`、`category`、`detail`、`search`、`play`。 |
| `arg` | `string \| undefined` | TVBox 要求的单个 JSON 字符串参数。 |

#### `DrpyInvokeResult`

| 字段 | 类型 | 说明 |
|---|---|---|
| `json` | `string \| null` | TVBox JSON 字符串；解析失败可返回 `null`。 |
| `logs` | `string[] \| undefined` | 规则运行期日志。 |

**本节来源**
- [drpyPlugin.ts:1-58](file://src/native/drpyPlugin.ts#L1-L58)

### 3. `snifferPlugin.ts`：WebView 嗅探

| 名称 | 目的 | 入参 | 返回 | 异常行为 |
|---|---|---|---|---|
| `Sniffer.sniff(options)` | 离屏 WebView 抓取真实媒体请求。 | `{ url, headers?, timeoutMs? }` | `{ url: string \| null }` | 超时返回空 URL；插件崩溃抛异常，由调用方处理。 |
| `Sniffer.isSupported()` | 能力探测。 | 无 | `{ supported: boolean }` | 不可用返回 `supported: false`。 |
| `sniffPlayUrl(url, headers, timeoutMs)` | 高层封装，非原生直接返回 `null`。 | 同上 | `Promise<string \| null>` | 非原生环境、插件缺失、不可用均返回 `null`。 |

默认嗅探超时为 15 秒。调用方不应把 `null` 解读为“一定没有直链”，因为也可能只是原生环境不可用。

**本节来源**
- [snifferPlugin.ts:1-51](file://src/native/snifferPlugin.ts#L1-L51)

### 4. `mediaToolPlugin.ts`：媒体文件工具

该插件是本地 TS/fMP4 转封装、空间查询、TS 自检、进度预览帧等能力的桥。

#### 核心方法

| 方法 | 目的 | 关键参数 | 返回 |
|---|---|---|---|
| `getStorageInfo({ path? })` | 查询可用剩余空间。 | 可选相对路径，默认 `downloads`。 | `{ freeBytes, totalBytes, appBytes }`。 |
| `setSpeedLimit({ bytesPerSec })` | 设置原生进程限速。 | 每秒字节数。 | `{ bytesPerSec, appliedAt }`。 |
| `remuxMp4(options)` | TS/fMP4 转封装 MP4。 | 输入路径、输出路径、容器类型、可选删除输入等。 | 含 `ok`、`skipped`、`outputPath`、`probeVerdict`、`tracks` 等的详细结果。 |
| `cancelRemux({ taskId?, inputPath? })` | 取消转封装。 | 任务或输入路径。 | `{ canceled: boolean }`。 |
| `verifyMedia({ path, expectedDurationUs? })` | 复检盘上产物。 | 本地相对路径、可选期望时长。 | `MediaVerifyRaw`。 |
| `extractFrames({ path, timesMs, maxEdge?, quality? })` | 抽取进度条预览帧。 | 时间轴与截图参数。 | `{ frames: Array<{ index, timeMs, dataUrl }> }`。 |
| `scanTs({ path })` | TS 文件自检。 | 本地路径。 | `TsScanResult`。 |
| `scanTsTimeline({ path })` | TS PTS/DTS/PCR 时间线扫描。 | 本地路径。 | `TsTimelineScanResult`。 |
| `addListener('remuxProgress', listener)` | 订阅转封装进度。 | 回调接收处理位点与时长。 | `PluginListenerHandle`。 |

#### 本地路径契约

多个方法的 `path` 是相对应用数据目录的路径，不是绝对系统路径。调用方不得推断落盘位置，也不得记录除文件名以外的敏感信息。

**本节来源**
- [mediaToolPlugin.ts:1-200](file://src/native/mediaToolPlugin.ts#L1-L200)
- [mediaToolPlugin.ts:200-400](file://src/native/mediaToolPlugin.ts#L200-L400)

### 5. `netdiskPlugin.ts`：网盘账号与 Cookie

| 方法 | 目的 | 入参 | 返回 | 异常行为 |
|---|---|---|---|---|
| `hasAllFilesAccess()` | 检查全部文件访问权限。 | 无 | `Promise<boolean>` | 失败返回 `false`。 |
| `requestAllFilesAccess()` | 请求全部文件访问权限。 | 无 | `Promise<void>` | 异常透传。 |
| `writeCookieFile(platform, content)` | 写入 cookie 文件。 | 平台名、cookie 内容。 | `Promise<string>` 目标路径。 | 写失败抛错。 |
| `readCookieFile(platform)` | 读取 cookie 文件。 | 平台名。 | `{ exists, content? }` | 读失败返回不存在。 |
| `loginWebView(platform, loginUrl)` | 启动原生登录页。 | 平台、登录 URL。 | `LoginWebViewResult`。 | 启动失败抛错。 |
| `backupCookieFile(platform)` | 备份 cookie。 | 平台名。 | `boolean` | 失败返回 `false`。 |
| `restoreCookieFile(platform)` | 恢复 cookie。 | 平台名。 | `boolean` | 失败返回 `false`。 |

#### `LoginWebViewResult`

| 字段 | 类型 | 含义 |
|---|---|---|
| `success` | `boolean` | 用户完成登录且登录态保存成功。 |
| `verified` | `boolean` | 平台是否支持账号校验。 |
| `nickname` | `string \| null` | 用户名。 |
| `memberType` | `string \| null` | 会员类型。 |
| `note` | `string \| null` | 补充文案，如“已保存但未验证”。 |

`success=false` 时不能认为已经写入新登录态；`success=true && verified=false` 时也不能简单显示“登录成功”，必须展示校验缺失的状态。

**本节来源**
- [netdiskPlugin.ts:1-168](file://src/native/netdiskPlugin.ts#L1-L168)

### 6. `exoPlayerPlugin.ts`：ExoPlayer 原生播放引擎

这是 v1.7 PoC 的播放桥，默认关闭。只有设置 `experimentalNativePlayer` 打开后，播放器路由才会尝试使用它。

| 方法 | 目的 | 入参 | 返回 |
|---|---|---|---|
| `isSupported()` | 探测原生引擎支持情况。 | 无 | `{ supported, safeMode? }`。 |
| `prepare(options)` | 准备播放。 | `ExoPrepareOptions` | `Promise<void>`。 |
| `setRect(options)` | 对齐 WebView 占位元素矩形。 | `ExoRect` | `Promise<void>`。 |
| `play()/pause()` | 播放控制。 | 无 | `Promise<void》`。 |
| `seek({ positionMs })` | 跳转到指定毫秒。 | 毫秒位置 | `Promise<void>`。 |
| `setRate({ rate })` | 设置倍速。 | 倍率 | `Promise<void》`。 |
| `setVolume({ volume })` | 设置音量 0~100。 | 整数音量 | `Promise<void>`。 |
| `progress()` | 获取当前位置和丢帧累计。 | 无 | `{ positionMs, durationMs, droppedFrames? }`。 |
| `release(options?)` | 释放实例。 | 可选 sessionId、requestGeneration。 | `Promise<void>`。 |
| `getQualities()/setQuality(...)` | 清晰度枚举与切换。 | 清晰度 ID。 | 质量列表/无返回。 |
| `getTextTracks()/setTextTrack(...)` | 字幕枚举与切换。 | -1 表示关闭字幕。 | 文本轨列表/无返回。 |
| `getAudioTracks()/setAudioTrack(...)` | 音轨枚举与切换。 | 音频轨 ID。 | 音轨列表/无返回。 |
| `isPipSupported()/isPipActive()` | 画中画能力探测。 | 无 | `{ supported/active }`。 |
| `enterPip()/exitPip()` | 进入/退出画中画。 | 无 | `Promise<void>`。 |
| `setResizeMode({ mode })` | 画面比例 contain/cover/fill。 | 模式字符串。 | `Promise<void>`。 |
| `setBackgroundPlayback({ enabled })` | 后台继续播放开关。 | 布尔。 | `Promise<void>`。 |
| `setAudioOnly({ enabled })` | 纯音频模式。 | 布尔。 | `Promise<void>`。 |
| `sampleFrameLuma({ cols, rows })` | 采集视频帧亮度网格。 | 行列数。 | `ExoFrameLuma`。 |
| `getPlaybackStats()` | 缓冲、丢帧、码率等指标。 | 无。 | 播放统计数据。 |
| `addListener('exostate', cb)` | 订阅状态事件。 | 回调接收 state、errorCode、qualities、surface 信息等。 | `PluginListenerHandle`。 |

#### `ExoPrepareOptions`

| 字段 | 类型 | 说明 |
|---|---|---|
| `url` | `string` | 播放 URL。 |
| `headers` | `Array<{ key, value }>` | Java 侧数组形态的请求头。 |
| `mime` | `string \| undefined` | 显式 MIME 类型，常用于中间代理地址。 |
| `rect` | `ExoRect \| undefined` | Surface 对齐矩形。 |
| `autoPlay` | `boolean \| undefined` | 是否自动播放。 |
| `startPositionMs` | `number \| undefined` | 续播起始位置。 |
| `sessionId` | `string \| undefined` | 会话标识，用于丢弃旧实例事件。 |
| `requestGeneration` | `number \| undefined` | 请求代次，辅助清理迟到事件。 |
| `title/subtitle/artworkUrl` | `string \| undefined` | 锁屏/通知栏元数据。 |

#### 能力探测

`getExoPlayerStatus()` 返回更友好的诊断：

| 条件 | `available` | `reason` |
|---|---|---|
| 插件未注册。 | `false` | `'plugin_missing'`。 |
| 支持但处于安全模式。 | `false` | `'safe_mode'`。 |
| 完全不受支持。 | `false` | `'unsupported'`。 |
| 正常可用。 | `true` | `null`。 |

**本节来源**
- [exoPlayerPlugin.ts:1-235](file://src/native/exoPlayerPlugin.ts#L1-L235)

## 原生层构件失败归因入口（#89）

### 问题背景

真机 2026-12-04 17:03:39 出现主线程 FATAL：

```
FATAL EXCEPTION: main
java.lang.NoClassDefFoundError: Failed resolution of: Lcom/google/zxing/EncodeHintType;
    at com.github.catvod.parser.merge.g0.z.c(SourceFile:2)
    at com.github.catvod.spider.Bili.D(Unknown Source:35)
    at com.github.catvod.parser.merge.B.n.run(SourceFile:740)   ← jar 自己 post 到 main looper
Caused by: java.lang.ClassNotFoundException: Didn't find class "com.google.zxing.EncodeHintType"
    on path: DexPathList[[zip file ".../spider-jars/a7fff367784bbee104d79e5adf6ff813.jar"], ...]
```

根因是 catvod 系 jar 使用了 `com.google.zxing.EncodeHintType` 生成登录二维码，而宿主 dex 里没有这个类；由于 `DexClassLoader` 的 parent 是宿主的 `SpiderPlugin.loadSpider` ClassLoader，缺少类不会立即失败，直到 jar 在 main looper 上 post 的回调才打死进程。

### `build.gradle` 补齐依赖

`android/app/build.gradle` 新增编译期依赖：

```gradle
implementation "com.google.zxing:core:3.5.3"
```

注释中明确记录编号 **#89** 与症状：`NoClassDefFoundError: Lcom/google/zxing/EncodeHintType;`。由于该依赖是 spider jar 的运行期依赖，打成 APK 后即可被 jar 解析到。

### `SpiderCrashAttribution.java` 的三档证据结论

该类是纯计算逻辑，JVM 可测，专门承担“Java FATAL 是哪个构件导致的”这一事实收集工作；它不直接做隔离，只产出 `Outcome` 供 `CrashSentinel` / `MainApplication.writeFatalStamp` 消费。

| 证据档位 | 判定依据 | `penalize` | `jarQuarantine` | `jarMd5` | 语义 |
|---|---|---:|---:|---|---|
| `legacy` | 未找到 `spider.fatal` 章，退回旧逻辑。 | 真 | 假 | `""` | 按最新在途哨兵处理，与改动前等价。 |
| `fatal-dex-path` | 章内 `jarMd5` 非空。 | 真 | 真 | 内容 md5 | ART 的 `DexPathList` 直接写明是哪一个 jar 类的加载器找不到类，属于确定性故障，跳过 sameApi/otherApi 递进，直接 jar 级隔离。 |
| `fatal-thread` | 同一进程同一线程上还有其他在途爬虫哨兵（`spider.*` action）。 | 真 | 假 | `""` | 比“全场最新哨兵”强得多；若命中多于一条，记作 `fatal-thread(newest-of-N)`。 |
| `fatal-unattributed` | 有章且有构件代码栈，但没有指纹、也没有同线程哨兵。 | 假 | 假 | `""` | **只留证据，不处置**；宁可漏罚，不再拿时间戳最近的好源顶罪。 |

该类还提供四个静态抽取方法：

| 方法 | 输入 | 输出 | 作用 |
|---|---|---|---|
| `resolve(unclearedDesc)` | `CrashSentinel.readUnclearedAll()` 的倒序描述 | `Outcome \| null` | 选归因目标并决定处置档。 |
| `messageJarFileHash(error)` | 顶层 `Throwable` | `String` | 沿 cause 链（最多 6 层）找第一个形如 `spider-jars/<32hex>.jar` 的 hash。 |
| `jarFileHashInText(text)` | 任意文本 | `String` | 正则提取第一个合法 32 位十六进制后缀 `.jar`。 |
| `missingClass(error)` | 顶层 `Throwable` | `String` | 从 `Failed resolution of: L...;` 或 `Didn't find class "...` 中提取缺类名。 |
| `stackNamesJarCode(error)` | 顶层 `Throwable` | `boolean` | 看栈帧是否有 `com.github.catvod.` 前缀，决定这次 FATAL 是否值得计入爬虫归因与安全模式计数。 |

### 关于哈希命名空间的提醒

注释特别指出两类哈希不同：

| 名称空间 | 来源 | 数值含义 |
|---|---|---|
| `applyJarLevelQuarantine` / `CrashSentinel#quarantineJar` | `jarMd5` | `md5(文件内容)`，用于隔离签名。 |
| `spider-jars/<hash>.jar` | `SpiderPlugin.ensureJarFile` | `md5(下载 URL)`。 |

二者通常不相等，所以异常栈里的 URL 级 hash 必须先换算成内容 md5 才能进入 `CrashSentinel#quarantineJar`，否则日志“好看”却仍然放行。换算发生在 `MainApplication.writeFatalStamp`，本类只消费已经换算好的 `jarMd5` 字段。

### 归因决策流程图

```mermaid
flowchart TD
    Read["读取未清除哨兵"] --> HasStamp{"是否存在 action == spider.fatal"}
    HasStamp -->|否| Legacy["返回 legacy：按最新在途哨兵处罚"]
    HasStamp -->|是| HasJarMd5{"jarMd5 是否非空"}
    HasJarMd5 -->|是| JarQuarantine["返回 fatal-dex-path：jar 级隔离"]
    HasJarMd5 -->|否| ScanThreads["按 pid/threadId 匹配同线程爬虫哨兵"]
    ScanThreads --> HasMatch{"是否匹配到 1..N 个"}
    HasMatch -->|是| ThreadCat["返回 fatal-thread[newest-of-N]"]
    HasMatch -->|否| Unattributed["返回 fatal-unattributed：只留证不处置"]
```

**图表来源**
- [SpiderCrashAttribution.java:90-160](file://android/app/src/main/java/com/qoder/cinema/SpiderCrashAttribution.java#L90-L160)

### 本节来源

- [SpiderCrashAttribution.java:1-216](file://android/app/src/main/java/com/qoder/cinema/SpiderCrashAttribution.java#L1-L216)
- [build.gradle:1-199](file://android/app/build.gradle#L1-L199)

## 依赖关系图

```mermaid
graph LR
    Types["全局类型<br/>types/index.ts"] --> Service["源服务与生命周期"]
    Base["BaseAdapter"] --> Site["SiteAdapter"]
    Base --> Spider["SpiderAdapter"]
    Base --> WebDAV["WebDavAdapter<br/>searchTimeoutMs = LIST_TIMEOUT_MS"]
    Demo["演示源"] --> Store["IndexedDB 存储层"]
    Site --> Sniffer["Sniffer 嗅探"]
    Spider --> Download["Download 下载"]
    Spider --> Drpy["Drpy 规则引擎"]
    Spider --> Netdisk["Netdisk 网盘能力"]
    Spider --> CrashAttr["SpiderCrashAttribution<br/>#89 证据归因"]
    Player["播放控制器"] --> Exo["ExoPlayer 插件"]
    MediaTool["MediaTool 插件"] --> Download
    Authed["useAuthedPoster<br/>#86"] --> AuthedSvc["authedPosterService"]
    AuthedSvc --> SourceReg["源注册表/适配器 resourceHeaders"]
    ZXing["zxing:core:3.5.3<br/>build.gradle"] -.-> Spider
```

**图表来源**
- [BaseAdapter.ts:1-230](file://src/sources/base/BaseAdapter.ts#L1-L230)
- [SpiderAdapter.ts:1-200](file://src/sources/spider/SpiderAdapter.ts#L1-L200)
- [WebDavAdapter.ts:150-200](file://src/sources/webdav/WebDavAdapter.ts#L150-L200)
- [useAuthedPoster.ts:1-52](file://src/composables/useAuthedPoster.ts#L1-L52)
- [authedPosterService.ts:120-170](file://src/services/authedPosterService.ts#L120-L170)
- [SpiderCrashAttribution.java:90-160](file://android/app/src/main/java/com/qoder/cinema/SpiderCrashAttribution.java#L90-L160)
- [build.gradle:160-199](file://android/app/build.gradle#L160-L199)
- [snifferPlugin.ts:1-51](file://src/native/snifferPlugin.ts#L1-L51)
- [downloadPlugin.ts:1-200](file://src/native/downloadPlugin.ts#L1-L200)
- [drpyPlugin.ts:1-58](file://src/native/drpyPlugin.ts#L1-L58)
- [netdiskPlugin.ts:1-168](file://src/native/netdiskPlugin.ts#L1-L168)
- [exoPlayerPlugin.ts:1-235](file://src/native/exoPlayerPlugin.ts#L1-L235)

## 性能与超时特性

| 场景 | 实现特征 | 影响 |
|---|---|---|
| 探活 | `BaseAdapter.testConnection` 按源类型计算窗口，超出后抛 `E_TIMEOUT`。 | 慢源不会一直卡住界面。 |
| 源正忙 | `E_SOURCE_RETRY_AFTER` 与 `retryAfterMs` 用于节流重试。 | 避免反复挤入同一爬虫实例。 |
| spider/jar 冷启动 | `isSourceCold` 和特定超时常量区分热/冷路径。 | 第一次爬虫加载有更长预算。 |
| 搜索预算 | `SearchParams.budgetMs` 向调度器和原生调用链传递。 | 不同源可差异化限制延迟。 |
| WebDAV 搜索/详情预算 | `searchTimeoutMs = LIST_TIMEOUT_MS = 30_000`，与 `browse`/`listCategories` 一致。 | #87/#88 修复后将原来 5 s 的死等待统一改为 30 s。 |
| WebDAV 探活 | 不走 `LIST_TIMEOUT_MS`，使用探针 window + 默认 `httpClient` 10 s。 | 不把 30 s 吃掉 AC-15 探测窗口。 |
| ExoPlayer | 默认不启用；开关打开后才调用原生播放引擎。 | 新功能对现有 WebView 链路零侵入。 |
| MediaTool 降级 | 插件未注册或失败时返回 `null` 或跳过，不做强制报错。 | Web/旧 APK 仍可继续运行，只丢失原生能力。 |

**本节来源**
- [BaseAdapter.ts:28-120](file://src/sources/base/BaseAdapter.ts#L28-L120)
- [SpiderAdapter.ts:1-100](file://src/sources/spider/SpiderAdapter.ts#L1-L100)
- [WebDavAdapter.ts:60-200](file://src/sources/webdav/WebDavAdapter.ts#L60-L200)
- [exoPlayerPlugin.ts:1-120](file://src/native/exoPlayerPlugin.ts#L1-L120)

## 常见集成错误与排查

### 1. 认为 `SourceAdapter.testConnection` 会抛出错误

**现象**：连接失败时 UI 直接中断。  
**实际行为**：`testConnection` 捕获探针异常，返回 `ConnectionResult.error`。  
**排查建议**：检查 `result.error.code` 和 `health`，不要只靠 try/catch。

**本节来源**
- [BaseAdapter.ts:78-L150](file://src/sources/base/BaseAdapter.ts#L78-L150)

### 2. 直接调用已禁用的 SourceAdapter

**现象**：业务层认为已经禁止了源，但某些方法仍抛出 `E_SOURCE_DISABLED`。  
**实际行为**：`assertEnabled` 是适配器自保逻辑，即使 Service 层未校验也会拒绝非演示源。  
**排查建议**：不要在 `enabled=false` 时绕过 Service 直接调适配器。

**本节来源**
- [BaseAdapter.ts:150-L180](file://src/sources/base/BaseAdapter.ts#L150-L180)

### 3. 把 `sniffPlayUrl` 的 `null` 当成“确实没有直链”

**现象**：认为嗅探失败就是源无播放地址。  
**实际行为**：Web、插件缺失、插件不可用都会返回 `null`。  
**排查建议**：先用 `Sniffer.isSupported()` 和能力探测区分“环境不可用”与“嗅探超时”。

**本节来源**
- [snifferPlugin.ts:1-51](file://src/native/snifferPlugin.ts#L1-L51)

### 4. 把 MediaTool 的返回误判为“总是成功”

**现象**：直接把 `verifyRemuxedMedia` 结果当成布尔。  
**实际行为**：插件不可用返回 `null`；可用时返回 `MediaVerifyResult`，其 `ok` 才决定是否采纳产物。  
**排查建议**：严格区分 `null`、“能力缺失”和 `ok=false`。

**本节来源**
- [mediaToolPlugin.ts:200-320](file://src/native/mediaToolPlugin.ts#L200-L320)

### 5. 认为 `loginWebView` 的 `success=true` 等于“账号已验证”

**现象**：把登录成功与账号校验混为一谈。  
**实际行为**：某些平台只保存 cookie 但不支持在线校验，此时 `verified=false`。  
**排查建议**：必须同时检查 `success` 和 `verified`。

**本节来源**
- [netdiskPlugin.ts:1-168](file://src/native/netdiskPlugin.ts#L1-L168)

### 6. ExoPlayer 默认没反应

**现象**：开启原生引擎开关后仍走 WebView。  
**实际行为**：默认关闭；需要 `experimentalNativePlayer` 为真，并且插件可用。  
**排查建议**：先看 `getExoPlayerStatus().available`，再检查设置开关。

**本节来源**
- [exoPlayerPlugin.ts:1-100](file://src/native/exoPlayerPlugin.ts#L1-L100)

### 7. 用 `useAuthedPoster` 时在 `pending` 阶段绑定裸地址（#86）

**现象**：带鉴权的 WebDAV/AList 封面先闪一下空白或 401，随后虽然补出了图片但首帧已经产生无效请求。  
**实际行为**：`authedUrl` 在 `objectUrlOf` 返回之前一直是 `null`；调用方那行 `authedUrl ?? 原地址` 会在鉴权源上先把裸地址绑进 `<img>`，导致裸地址请求发出并消耗 401。  
**排查建议**：只在 `pending === false && authedUrl === null` 时才退回裸地址；`pending === true` 一律保持占位或上一帧。

**本节来源**
- [useAuthedPoster.ts:1-52](file://src/composables/useAuthedPoster.ts#L1-L52)

### 8. WebDAV 搜索在 5 s 内被中止（#87）

**现象**：目录很多或远端响应慢时，搜索返回空集；日志出现 `abort`。  
**实际行为**：`searchTimeoutMs` 已覆写为 `LIST_TIMEOUT_MS = 30_000`；`browse` 与 `listCategories` 也显式传入 30 s。  
**排查建议**：如果自定义 WebDAV 派生源未覆写 `searchTimeoutMs`，会重新落到默认 5 s 行为。

**本节来源**
- [WebDavAdapter.ts:150-200](file://src/sources/webdav/WebDavAdapter.ts#L150-L200)

### 9. 把某个 jar 的 FATAL 误当作当前正在运行的爬虫所致（#89）

**现象**：日志上一个 jar 被冷却 30 分钟，但真正触发崩溃的是另一个从没执行过任何调用的 jar——它在 main looper 上 post 的回调才炸。  
**实际行为**：`SpiderCrashAttribution.resolve` 在有 `spider.fatal` 章时会优先使用章；若章内 `jarMd5` 非空，直接按 jar 级隔离，跳过 `sameApi`/`otherApi` 递进。没有可归因指纹时返回 `fatal-unattributed`，`penalize=false`，只留证据不处罚。  
**排查建议**：阅读 crash 文件的 `evidence` 档位（`legacy` / `fatal-dex-path` / `fatal-thread` / `fatal-thread(newest-of-N)` / `fatal-unattributed`），不要只看时间戳最近的哨兵。

**本节来源**
- [SpiderCrashAttribution.java:1-216](file://android/app/src/main/java/com/qoder/cinema/SpiderCrashAttribution.java#L1-L216)

## 安全注意事项

| 风险 | 说明 |
|---|---|
| 爬虫规则可能执行任意脚本 | SpiderAdapter 的 drpy/catvod 模式会执行远端 JS 或打包后的 Java 反射逻辑；不应把它等同于受信任代码来源。 |
| Cookie 敏感 | 网盘 cookie 文件涉及账号凭证；读写、备份、恢复都必须避免泄露日志，只保留必要路径和布尔结果。 |
| 本地路径不被信任 | `mediaToolPlugin.ts` 明确要求路径相对应用数据目录，不得推断绝对路径；调用方应做白名单校验。 |
| 解析器可能指向任意 URL | 嗅探和解析器 URL 可能返回任意域的真实媒体地址，应结合播放策略和来源可信度决定“外部打开”或站内播放。 |
| 原生插件缺失 | 不应把 `registerPlugin` 不可用当作致命错误；多数封装做了 Web/旧 APK 降级。 |
| 下载路径和文件名可控 | `NativeDownloadTask.filePath`、MediaTool 路径都是磁盘写入位置，必须由上层做合法性和长度校验。 |
| 解密内容可能很大 | Catvod 规则依赖链可能下载大模块；已有限制最大模块、总量和超时，集成方应尊重加载失败标志。 |
| 失败构件可能连带误罚其他源 | 缺少 `zxing:core:3.5.3` 之类的类会导致 jar 内 native 代码崩溃；归因仅在找到确定性指纹时按 jar 级隔离，否则保持保守的不处罚策略。 |

**本节来源**
- [mediaToolPlugin.ts:1-L20](file://src/native/mediaToolPlugin.ts#L1-L20)
- [netdiskPlugin.ts:1-L60](file://src/native/netdiskPlugin.ts#L1-L60)
- [drpyPlugin.ts:1-L58](file://src/native/drpyPlugin.ts#L1-L58)
- [SpiderCrashAttribution.java:1-L50](file://android/app/src/main/java/com/qoder/cinema/SpiderCrashAttribution.java#L1-L50)

## 版本化合约原则

### 类型编号体系

根据仓库文档和代码注释，本次变更引入两类编号原则：

| 前缀 | 含义 | 例子 |
|---|---|---|
| `CHG-*` | 契约变更或架构改动。 | CHG-15 搜索超时调整；CHG-18 CMS 直连；CHG-21 ExoPlayer PoC；CHG-28 缺陷修复批次。 |
| `OPT-*` | 优化项，常附带 P0/P1 子任务。 | OPT-26 将 `E_UNSUPPORTED_FORMAT` 拆解成因并增加 `UnsupportedFormatReason`。 |
| `FIX-*` | 行为修复。 | FIX-05 集数映射契约；FIX-PLAY-C1/C2/C3 播放与 TS 自检修复。 |
| `AC-*` | 验收案例（Acceptance Criteria），多出现在方案文档而非类型定义中。 | AC-123、AC-125、AC-131 ~ AC-137。 |
| `EXT-*` | 功能扩展需求。 | EXT-03 跨源统一剧集映射；EXT-06 解析接口与嗅探能力。 |
| `#NNN` | 本批计划的落地编号，用于追踪单条变更的事实、证据文件和验收口径。 | #86 useAuthedPoster pending 门、#87/#88 WebDAV 搜索/详情预算、#89 zxing 与构件归因。 |

### 向后兼容原则

契约设计明确遵循“增量扩展”原则：

1. **优先增加可选字段**：例如 `Source.autoDisabledAt`、`ImportPreview.suggestions`、`SearchResult.groups` 都是可选字段，不影响既有消费者。
2. **已有签名尽量不变**：v1.7 的方案明确指出 `libraryService.getDetail`、`PlayerController.attachEngine`、`playerStore` 通过可选参数接入新功能。
3. **错误形状向前兼容**：`AppErrorShape.reason`、`retryAfterMs` 等是可选字段；旧客户端可以安全忽略未知字段。
4. **能力探测先行**：原生插件调用前普遍通过 `isSupported`、`isMediaToolAvailable`、`isExoPlayerAvailable` 等函数确认环境，避免直接强依赖。
5. **超时与预算按适配器覆盖**：新增预算差异应像 WebDAV 那样覆写 `searchTimeoutMs`，而不是修改 `timeouts.ts` 这类全局常量，以保持对其他源的可迁移性。

### 契约变更文档索引

| 变更版本 | 重点 |
|---|---|
| 契约变更 v1.7（CHG-18 ~ CHG-24） | CMS 直连、订阅生命周期、聚合检索、播放兜底、弹幕、ExoPlayer PoC、推荐订阅。 |
| 契约变更 v1.8（CHG-25 ~ CHG-27） | ExoPlayer 路由接线、错误面板操作化、catvod JS 模块规则支持。 |
| 契约变更 v1.8.1（CHG-28） | 渐进搜索结果详情、搜索页状态保持、边距、GBK 解码、平铺去重。 |

**本节来源**
- [契约变更-v1.7.md:1-L217](file://docs/02-方案/契约变更-v1.7.md#L1-L217)
- [契约变更-v1.8.md:1-L99](file://docs/02-方案/契约变更-v1.8.md#L1-L99)
- [契约变更-v1.8.1.md:1-L66](file://docs/02-方案/契约变更-v1.8.1.md#L1-L66)
- [types/index.ts:1-L60](file://src/types/index.ts#L1-L60)
- [开发计划-2026-12-01-近期迭代与中期路线图.md:1-L100](file://docs/02-方案/开发计划-2026-12-01-近期迭代与中期路线图.md#L1-L100)

## 结论

PeanutMov 的公开扩展边界不是 REST API，而是三个契约：

- 通过 `SourceAdapter` 暴露统一的源探测、列表、搜索、详情和播放取址生命周期。
- 通过 `SiteAdapter` / `SpiderAdapter` / `WebDavAdapter` 分别承载 TVBox JSON 站点、Jar/JS 爬虫规则和 WebDAV 目录/视频源，并保持 TVBox 字段口径一致，由统一归一化层输出 `MediaDetail`。
- 通过 `src/native` 中的 Capacitor 插件封装暴露下载、规则执行、嗅探、媒体工具、网盘登录和 ExoPlayer 能力；所有这些封装都提供 Web/缺失降级。

本轮追加的几条事实约束表明，扩展点的文档不能只停留在方法签名：**预算差异、并发时序门和原生层归属关系**都属于使用者必须遵守的行为边界——`WebDavAdapter.searchTimeoutMs` 决定搜索和详情不会被 5 s 窗口误杀；`useAuthedPoster` 的 `pending` 决定是否可以在字节到达前回退裸地址；`SpiderCrashAttribution` 决定 jar 级故障能否被可靠地隔离而不牵连相邻的健在源。

最安全的扩展方式是：**先改 `src/types/index.ts` 的可选字段，再在适配器或原生插件中添加可选分支，并通过能力探测避免破坏旧 APK、Web 环境和未开启功能的版本**。对爬虫和规则执行要持谨慎态度，对本地文件和 Cookie 要最小化传播敏感路径和内容；凡是改变超时、预算或隔离策略的改动，都应同时记录编号和实测证据，方便后续组按编号追踪。