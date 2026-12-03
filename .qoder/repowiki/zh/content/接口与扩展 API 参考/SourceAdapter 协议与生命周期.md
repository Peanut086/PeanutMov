# SourceAdapter 协议与生命周期

<cite>
**本文引用的文件**
- [index.ts（类型契约）](file://src/types/index.ts)
- [BaseAdapter.ts](file://src/sources/base/BaseAdapter.ts)
- [SiteAdapter.ts](file://src/sources/site/SiteAdapter.ts)
- [SpiderAdapter.ts](file://src/sources/spider/SpiderAdapter.ts)
- [DemoAdapter.ts](file://src/sources/demo/DemoAdapter.ts)
- [registry.ts](file://src/sources/registry.ts)
</cite>

## 目录
1. [引言](#引言)
2. [项目结构与适配层定位](#项目结构与适配层定位)
3. [SourceAdapter 协议总览](#sourceadapter-协议总览)
4. [抽象方法：调用方、参数、返回值与异常](#抽象方法调用方参数返回值与异常)
5. [职责边界对比：DemoSource、SiteAdapter、SpiderAdapter](#职责边界对比-demosource-siteadapter-spideradapter)
6. [源注册机制与动态加载流程](#源注册机制与动态加载流程)
7. [生命周期：禁用、健康检测、冷却与重试](#生命周期禁用健康检测冷却与重试)
8. [字段映射参考：MediaItem、PlayLine、Episode](#字段映射参考-mediaitem-playline-episode)
9. [最小可运行实现示例说明](#最小可运行实现示例说明)
10. [安全约束：drpy、Web 环境与 CORS](#安全约束drpyweb-环境与-cors)
11. [常见问题与修复建议](#常见问题与修复建议)
12. [架构总图](#架构总图)

## 引言

本文围绕 `SourceAdapter` 协议的统一接口与其在应用中的生命周期展开，目标是帮助适配器开发者和集成者回答一个问题：**一个源应该如何被注册、如何探测是否可用、如何提供媒体列表和详情页、如何解析播放地址，以及失败时如何正确分类。**

具体范围包括：

- 三个核心实现：`DemoAdapter`（演示源）、`SiteAdapter`（TVBox JSON 站点）、`SpiderAdapter`（爬虫/jar/drpy）。
- 每个抽象方法的调用关系、输入参数、返回结构、何时抛错、哪些服务会调用它。
- 可选的 `resourceHeaders` 扩展点，用于为海报、缩略图等静态资源提供鉴权头。
- 源注册表 `SourceRegistry` 与 `sourceService` 的健康检查流程。
- `mediaItem`、`playLine`、`episode` 字段的来源与必填语义。
- 对 drpy spider 规则的安全限制、前端降级路径和网络限制。
- URL 标准化、poster 不可访问、`playUrl` 非法资源、分页与搜索等常见集成问题。

## 项目结构与适配层定位

从数据流向看，本项目的“源数据接入层”位于 `src/sources`，由统一基类、具体适配器和外部服务组成：

```mermaid
graph TB
    subgraph "服务层"
        SS["sourceService<br/>源配置 / 连接测试 / 健康检查"]
        LS["libraryService<br/>媒体库浏览 / 详情 / 播放取址"]
    end

    subgraph "适配层"
        BA["BaseAdapter<br/>通用 testConnection / 错误分类 / ID 生成"]
        DA["DemoAdapter<br/>本地演示数据"]
        SA["SiteAdapter<br/>TVBox JSON 站点"]
        SPA["SpiderAdapter<br/>jar / drpy 爬虫"]
    end

    subgraph "基础设施"
        REG["sourceRegistry<br/>按 type 注册与查找"]
        T["类型契约<br/>Source / MediaItem / PlayLine / Episode"]
        P["crawl / sniffer / resolver"]
    end

    LS --> BA
    LS --> SA
    LS --> SPA

    SS --> REG
    SS --> BA
    SS --> SA
    SS --> SPA

    BA --> T
    SA --> T
    SPA --> T

    SA --> P
    SPA --> P
```

图中可以看到：

| 角色 | 主要职责 | 不做什么 |
|---|---|---|
| `SourceRegistry` | 按 `SourceType` 获取适配器；对已禁用源做快速拒绝 | 不负责网络请求、数据库、UI |
| `BaseAdapter` | 统一探活超时、禁用校验、错误分类、`MediaItem` 基础字段生成 | 不直接决定业务级 URL 来源 |
| `DemoAdapter` | 用内置演示数据模拟完整媒体链路 | 不做 HTTP、不进数据库 |
| `SiteAdapter` | 通过 TVBox JSON API 拉取列表、详情、搜索；必要时解析播放页 | 不执行 drpy jar |
| `SpiderAdapter` | 调用原生爬虫或 drpy JS；把结果转成 TVBox JSON 并复用相同归一化逻辑 | 不把前端规则直接作为浏览器脚本执行 |
| `sourceService` | 注册表的对外入口之一，负责参数校验、探活窗口、批量健康检查与健康上报 | 不替代 adapter 的业务解析 |

**节来源**
- [registry.ts:1-75](file://src/sources/registry.ts#L1-L75)
- [BaseAdapter.ts:1-239](file://src/sources/base/BaseAdapter.ts#L1-L239)
- [SiteAdapter.ts:1-455](file://src/sources/site/SiteAdapter.ts#L1-L455)
- [SpiderAdapter.ts:1-200](file://src/sources/spider/SpiderAdapter.ts#L1-L200)
- [index.ts:1506-1560](file://src/types/index.ts#L1506-L1560)

## SourceAdapter 协议总览

统一协议的核心是一个面向具体源的适配器对象，其公共能力包括：

1. **探针**：`testConnection(source, signal)` —— 不抛上层异常，错误放入 `ConnectionResult.error`。
2. **元信息探测**：内部抽象 `probe(source, signal)` —— 成功抛 `ProbeResult`，失败抛 AppError。
3. **目录与列表**：`listCategories`、`browse`。
4. **搜索**：`search(params)`。
5. **详情**：`getDetail(params)`。
6. **播放线路解析**：`resolvePlayUrl(params)`。
7. **静态资源鉴权头扩展**：可选的 `resourceHeaders(source, signal?)` —— 为空对象代表直连，未实现等同于空对象。

统一类型的来源是 `src/types/index.ts`，其中定义了：

| 接口 | 用途 | 关键字段 |
|---|---|---|
| `Source` | 一个启用的媒体源配置 | `id`、`type`、`baseUrl`、`headers`、`ext`、`enabled` |
| `ConnectionResult` | 连接测试结果 | `ok`、`latencyMs`、`health`、`error`、`itemCount` |
| `PageResult<T>` | 分页列表 | `items`、`page`、`pageSize`、`total`、`hasMore` |
| `MediaItem` | 封面卡/搜索结果条目 | `id`、`title`、`type`、`year`、`posterUrl`、`isDemo` |
| `PlayLine` | 同一条媒体下的不同线路 | `name`、`quality`、`format` |
| `Episode` | 某一线路中的单集 | `number`、`title`、`rawUrl` |
| `PlaybackSource` | 播放器最终拿到的媒体源 | `url`、`format`、`headers`、`isLocal`、`lineId` |
| `MediaDetail` | 详情页面数据 | `item`、`lines`、`episodes` |

```mermaid
classDiagram
    class BaseAdapter {
        +SourceType type
        +Number searchTimeoutMs
        +testConnection(source, signal) ConnectionResult
        +listCategories(source, signal) Category[]
        +browse(params) PageResult~MediaItem~
        +search(params) MediaItem[]
        +getDetail(params) MediaDetail
        +resolvePlayUrl(params) PlaybackSource
        #probe(source, signal) ProbeResult
        #assertEnabled(source) void
        #makeItem(source, input) MediaItem
    }

    class DemoAdapter {
        +type = "demo"
        +probe() ProbeResult
        +listCategories() Category[]
        +browse() PageResult~MediaItem~
        +search() MediaItem[]
        +getDetail() MediaDetail
        +resolvePlayUrl() PlaybackSource
    }

    class SiteAdapter {
        +type = "site"
        +probe() ProbeResult
        +listCategories() Category[]
        +browse() PageResult~MediaItem~
        +search() MediaItem[]
        +getDetail() MediaDetail
        +resolvePlayUrl() PlaybackSource
    }

    class SpiderAdapter {
        +type = "spider"
        +warmup(source) void
        +isSourceCold(source) boolean
        +probe() ProbeResult
        +listCategories() Category[]
        +browse() PageResult~MediaItem~
        +search() MediaItem[]
        +getDetail() MediaDetail
        +resolvePlayUrl() PlaybackSource
    }

    BaseAdapter <|-- DemoAdapter
    BaseAdapter <|-- SiteAdapter
    BaseAdapter <|-- SpiderAdapter
```

**图表来源**
- [BaseAdapter.ts:1-239](file://src/sources/base/BaseAdapter.ts#L1-L239)
- [DemoAdapter.ts:1-192](file://src/sources/demo/DemoAdapter.ts#L1-L192)
- [SiteAdapter.ts:1-455](file://src/sources/site/SiteAdapter.ts#L1-L455)
- [SpiderAdapter.ts:1-200](file://src/sources/spider/SpiderAdapter.ts#L1-L200)
- [index.ts:1506-1560](file://src/types/index.ts#L1506-L1560)

**节来源**
- [BaseAdapter.ts:1-239](file://src/sources/base/BaseAdapter.ts#L1-L239)
- [index.ts:1506-1560](file://src/types/index.ts#L1506-L1560)

## 抽象方法：调用方、参数、返回值与异常

### `testConnection(source, signal)`

| 项目 | 说明 |
|---|---|
| **实现位置** | `BaseAdapter.testConnection` |
| **调用方** | `sourceService.testConnection`（手工新增或验证源时使用），`sourceService.checkHealth`（批量体检时使用） |
| **输入** | `Source`，可能带 `signal` 取消信号 |
| **返回值** | `ConnectionResult`，始终不抛上层异常，只填充 `ok`、`health`、`error`、`latencyMs`、`itemCount` |
| **关键行为** | - 再次拒绝已禁用源（演示源除外）<br/>- 按 `probeWindowMsFor(source)` 设置探测窗<br/>- 将内部 `probe` 抛出的错误分类为 `timeout`、`unreachable`、`auth_failed` 等 |

**注意**：`sourceService.testConnection` 不是直接用用户传入的 `Source`，而是构造临时探针源、规范化 `baseUrl`，再交给底层 adapter 的 `testConnection`。因此，即使 `input.baseUrl` 格式不规范，也会先走 `E_INVALID_INPUT` 分支。

**节来源**
- [BaseAdapter.ts:1-239](file://src/sources/base/BaseAdapter.ts#L1-L239)

### `probe(source, signal)`

| 项目 | 说明 |
|---|---|
| **可见性** | `protected abstract` |
| **目的** | 执行一次真正的远端连通性测试，例如站点列出分类、爬虫拉取 homeContent 分类或内容 |
| **成功返回** | `ProbeResult{ itemCount?, headers? }` |
| **失败行为** | 必须抛出 `AppError`，由 `BaseAdapter.testConnection` 捕获并转换为 `ConnectionResult.health` |
| **子类覆盖情况** | `DemoAdapter` 直接返回本地条目数；`SiteAdapter` 调用 list；`SpiderAdapter` 使用 jar/drp 探活 |

**设计要点**：

- `BaseAdapter.probeWindowMs` 默认与 `probeWindowMsFor` 对齐，避免“service 层认为快、adapter 层却慢”的两套超时口径。
- 如果子类内部的 HTTP 调用不响应 `AbortController.signal`，超时后仍可能返回成功，此时 `BaseAdapter.testConnection` 会根据 `timedOut` 强制判定为超时。
- 错误通过 `healthOfError` 映射为 `ok/auth_failed/timeout/unreachable/bad_config/empty/unknown`。

**节来源**
- [BaseAdapter.ts:1-239](file://src/sources/base/BaseAdapter.ts#L1-L239)

### `resourceHeaders(source, signal?)`

这是 D2 新增的可选扩展点，用于补充海报、缩略图等静态资源的鉴权头。

| 项目 | 说明 |
|---|---|
| **契约来源** | `SourceAdapter` 接口中声明为 `resourceHeaders?(source: Source, signal?: AbortSignal): Promise<Record<string, string>>` |
| **可选语义** | 若适配器未实现该方法，调用方应把它视作“始终返回空对象”，不应据此把该 adapter 判为不支持 |
| **返回约定** | - 空对象 `{}`：代表资源可直接访问，无需修改原 URL<br/>- 非空对象：调用方可在请求图片时附加这些请求头，但通常不需要改写 URL 本身<br/>- 返回 `null`：调用方应退化为空对象，不中断后续逻辑 |
| **异步原因** | 可能是 I/O 操作；以 AList token 为例，可能需要先向托管服务申请短期令牌后再返回 |
| **调用时机** | 应在需要读取该源的静态资源（如 posterUrl、backdropUrl）前尝试调用 |
| **失败处理** | 调用方必须捕获并静默降级为 `{}`，不能因为某个源的头像鉴权失败而阻断正常浏览或播放 |

```mermaid
flowchart TD
    NeedImg["需要某 MediaItem.posterUrl/backdropUrl"] --> CheckMethod{"适配器是否实现 resourceHeaders?"}
    CheckMethod -->|"否"| UseEmpty["返回空对象 → 直接直连 URL"]
    CheckMethod -->|"是"| CallAsync["await resourceHeaders(source, signal)"]
    CallAsync --> Success["返回 Record<string,string>"]
    CallAsync --> Failure["抛出错误或返回 null → 降级为空对象"]
    Success --> HasHeaders{"headers 是否为空对象?"}
    HasHeaders -->|"是"| Direct["直接请求图片 URL"]
    HasHeaders -->|"否"| AttachHeaders["携带 header 请求图片 URL"]
    Failure --> Direct
```

**节来源**
- [index.ts:1506-1560](file://src/types/index.ts#L1506-L1560)

### `listCategories(source, signal)`

| 项目 | 说明 |
|---|---|
| **调用方** | `libraryService.listCategories` |
| **输入** | `Source`、可选 `signal` |
| **输出** | `Category[]`，每项含 `id`、`sourceId`、`name`、`value`、`order`、可选 `filters` |
| **关键点** | `value` 是回传给 source 的内部值（如 TVBox 的 `type_id`），`id` 必须包含 `sourceId` |
| **异常** | 未启用源应抛 `E_SOURCE_DISABLED`；网络/格式失败通常转为上游错误，再由外层聚合 |

**节来源**
- [index.ts:1506-1560](file://src/types/index.ts#L1506-L1560)
- [SiteAdapter.ts:1-120](file://src/sources/site/SiteAdapter.ts#L1-L120)

### `browse(params)`

| 项目 | 说明 |
|---|---|
| **调用方** | `libraryService.browse` |
| **输入** | `BrowseParams`：`source`、`categoryId`、`filters`、`page`、`pageSize`、`signal` |
| **输出** | `PageResult<MediaItem>` |
| **字段要求** | `items` 中的每条都必须有稳定的 `sourceItemId`、`title`、`type`、`posterUrl`（可为 null）、时间戳 |
| **分页语义** | `total` 为空时应基于 `allRows.length` 与 `hasMore`；服务器总数与页数不一致时以实际行数优先，`deriveHasMore` 辅助计算 |
| **筛选** | `filters.ext` 用于服务端维度筛选；其他筛选在 `site`/`spider` 中由适配器结合 `inferMediaType` 过滤 |

```mermaid
flowchart TD
    Start(["浏览器调用 libraryService.browse"]) --> QueryPage["根据 page / pageSize 切分 rows"]
    QueryPage --> FilterExt{"是否需要服务端筛选"}
    FilterExt -->|"是"| SendList["发送 list/ac=videolist/detail"]
    FilterExt -->|"否"| ParseList["解析 TVBox 列表"]
    ParseList --> MapItems["toItemFromVod → makeItem"]
    MapItems --> ComputeTotal["计算 total、hasMore"]
    ComputeTotal --> ReturnPage["返回 PageResult<MediaItem>"]
    SendList --> ParseList
```

**图表来源**
- [SiteAdapter.ts:120-210](file://src/sources/site/SiteAdapter.ts#L120-L210)
- [SiteAdapter.ts:360-455](file://src/sources/site/SiteAdapter.ts#L360-L455)

**节来源**
- [SiteAdapter.ts:120-210](file://src/sources/site/SiteAdapter.ts#L120-L210)

### `search(params)`

| 项目 | 说明 |
|---|---|
| **调用方** | `libraryService.search`（并发多源搜索，单源上限约 5 秒） |
| **输入** | `SearchParams`：`source`、`keyword`、`page`、`pageSize`、`budgetMs` |
| **输出** | `MediaItem[]`，长度不超过 `pageSize` |
| **关键点** | 空关键词应返回空数组；需要服务端搜索预算时应透传 `budgetMs` |
| `SiteAdapter` | CMS 搜索超时放宽到 `TIMEOUT_SEARCH_SITE_MS`，因为模板单次请求偏紧 |
| `SpiderAdapter` | drpy/searchContent 会把页码注入 JSON 参数，缺页码会导致 412/502 |

**节来源**
- [SiteAdapter.ts:210-280](file://src/sources/site/SiteAdapter.ts#L210-L280)
- [SpiderAdapter.ts:330-450](file://src/sources/spider/SpiderAdapter.ts#L330-L450)

### `getDetail(params)`

| 项目 | 说明 |
|---|---|
| **调用方** | `libraryService.getDetail`、`peekDetail` |
| **输入** | `GetDetailParams`：`source`、`sourceItemId`、可选 `signal`、`origin` |
| **输出** | `MediaDetail`：`item`、`lines`、`episodes` |
| **必需字段** | `item.id` 必须稳定，且来自请求时的 `sourceItemId`；不能依赖 API 返回的空或变动 `vod_id` |
| **剧集选择** | 跨源映射时，通过“片名 + 集号”匹配，找不到时返回 null，不应自动兜底第 1 集 |
| **异常** | 没有对应条目抛 `E_NOT_FOUND`；API 返回内容与请求不一致抛 `E_SOURCE_UNAVAILABLE` |

```mermaid
sequenceDiagram
    participant L as "libraryService.getDetail"
    participant A as "SourceAdapter.getDetail"
    participant C as "源站/crawl"
    participant M as "tvboxNormalize/buildLinesWithRaw"

    L->>A: getDetail({ source, sourceItemId })
    A->>C: 请求详情或 TVBox detailContent
    C-->>A: TvboxVod 或 JSON 字符串
    A->>M: 构建 PlayLine 和 Episode
    M-->>A: lines, episodes
    A-->>L: MediaDetail { item, lines, episodes }
```

**图表来源**
- [SiteAdapter.ts:240-350](file://src/sources/site/SiteAdapter.ts#L240-L350)
- [SiteAdapter.ts:420-455](file://src/sources/site/SiteAdapter.ts#L420-L455)

**节来源**
- [SiteAdapter.ts:240-350](file://src/sources/site/SiteAdapter.ts#L240-L350)

### `resolvePlayUrl(params)`

这是整个协议中最危险的环节：它要把一个高层 `lineId` 和 `episodeId` 转换为播放器能消费的 `PlaybackSource`。

| 项目 | 说明 |
|---|---|
| **调用方** | `libraryService.resolvePlay` |
| **输入** | `ResolvePlayParams`：`source`、`mediaId`、`sourceItemId`、`lineId`、`episodeId`、可选 `episodeNumber`、`signal`、`origin` |
| **输出** | `PlaybackSource`：稳定直链、真实 `format`、必要 header、`lineId`、质量、过期时间和 `isLocal` |
| **失败场景** | 无线路、无剧集、URL 为空、播放页无法解析、协议不受支持 → 分别抛出 `E_NO_PLAY_URL`、`E_UNSUPPORTED_FORMAT` 等 |
| **安全处理** | 非 `http(s)` 或非 magnet 直接视为协议不支持；视频播放页需进一步解出 m3u8/mp4 |

三类实现的差异如下：

| 实现 | URL 来源 | 特殊行为 |
|---|---|---|
| `DemoAdapter` | 内嵌 demo catalog | 不走网络；`normalizeFormat` 根据 url 和本地 format 推导格式 |
| `SiteAdapter` | 从 TVBox `vod_play_url` 解析；可选 jx 解析接口或 WebView 嗅探 | 若只有解析器 URL 且无 jx 配置，报错需要解析接口 |
| `SpiderAdapter` | jar/drp 返回 `playerContent`/`play`；可含 proxy、jx、header、flag、msg | 原生的 `header` 可能是一串 JSON，需要二次解析为键值对 |

**节来源**
- [DemoAdapter.ts:130-192](file://src/sources/demo/DemoAdapter.ts#L130-L192)
- [SiteAdapter.ts:280-420](file://src/sources/site/SiteAdapter.ts#L280-L420)
- [SpiderAdapter.ts:197-450](file://src/sources/spider/SpiderAdapter.ts#L197-L450)
- [index.ts:380-520](file://src/types/index.ts#L380-L520)

## 职责边界对比：DemoSource、SiteAdapter、SpiderAdapter

| 能力 | `DemoAdapter` | `SiteAdapter` | `SpiderAdapter` |
|---|---|---|---|
| 数据源 | 内存中的 `demoCatalog` | 站点 TVBox JSON | jar 反射或 drpy JS |
| 是否需要 baseUrl | 否 | 是（CMS/api） | 通常是 jar/url/cookie |
| 是否需要网络 | 否 | 是（列表/详情/搜索/播放页） | 是（原生侧下载 jar、执行规则） |
| 探活方式 | 直接返回 DEMO_ITEMS.length | 拉取 list/class | 调用 jar/drp 的 homeContent/categoryContent |
| 详情数据结构 | 固定 seed.lines.episodes | TVBox Vod→buildLinesWithRaw | jar 返回 tvbox json→tvboxNormalize |
| 播放 URL 来源 | 种子 url | vod_play_url / jx / sniff / resolvePlayPage | playerContent.playUrl / parse / proxy |
| 静态资源鉴权头 | 通常不需要 | 视站点而定 | 视 jar/drpy 返回或网盘登录态而定 |
| 典型错误 | E_NOT_FOUND / E_NO_PLAY_URL | 格式错误、播放页无法解析 | 正则错误、jar 未加载、netdisk 登录缺失 |
| 适用场景 | 首次启动、离线样例、端到端自测 | 自建 CMS、已知 JSON API | 第三方 TVBox 源、共享订阅源 |

**节来源**
- [DemoAdapter.ts:1-192](file://src/sources/demo/DemoAdapter.ts#L1-L192)
- [SiteAdapter.ts:1-455](file://src/sources/site/SiteAdapter.ts#L1-L455)
- [SpiderAdapter.ts:1-200](file://src/sources/spider/SpiderAdapter.ts#L1-L200)

## 源注册机制与动态加载流程

### 注册表

`SourceRegistry` 的实现非常简单：用一个 `Map<SourceType, SourceAdapter>` 保存注册过的适配器，并按 `forSource` 对已禁用源进行保护。

```mermaid
sequenceDiagram
    participant Code as "模块加载代码"
    participant Reg as "SourceRegistry"
    participant D as "DemoAdapter"
    participant S as "SiteAdapter"
    participant SP as "SpiderAdapter"

    Code->>Reg: register(new DemoAdapter())
    Code->>Reg: register(new AlistAdapter())
    Code->>Reg: register(new WebDavAdapter())
    Code->>Reg: register(new JellyfinAdapter())
    Code->>Reg: register(new SiteAdapter())
    Code->>Reg: register(new SpiderAdapter())
    Code->>Reg: register(new DoubanAdapter())
```

**图表来源**
- [registry.ts:1-75](file://src/sources/registry.ts#L1-L75)

### 运行时获取适配器

调用链通常是：

1. 用户操作或系统任务需要某个源；
2. `sourceService` 或业务层通过 `sourceRegistry.forSource(source)` 获得适配器；
3. 若 `source.enabled === false` 且不是 `demo`，直接抛 `E_SOURCE_DISABLED`；
4. 若 `type` 未注册，抛 `E_UNSUPPORTED_FORMAT`。

```mermaid
flowchart TD
    Call["调用方调用 forSource(source)"] --> CheckEnabled{"source.enabled 且不为 demo?"}
    CheckEnabled -->|否| ErrorDisabled["抛出 E_SOURCE_DISABLED"]
    CheckEnabled -->|是| Lookup["registry.get(type)"]
    Lookup --> Found{"是否已注册该 type?"}
    Found -->|否| Unsupported["抛出 E_UNSUPPORTED_FORMAT"]
    Found -->|是| Return["返回 SourceAdapter"]
```

**图表来源**
- [registry.ts:1-55](file://src/sources/registry.ts#L1-L55)

### 动态加载说明

当前仓库中的内置适配器都是模块加载时完成注册；没有在代码中发现通用的“动态下载并实例化任意适配器类”的流程。真正具有“动态加载”属性的是 `SpiderAdapter`：

- 它可以下载 jar；
- 可以加载 drpy js；
- 会在运行时通过原生插件执行 `homeContent`、`categoryContent`、`detailContent`、`searchContent`、`playerContent`；
- 冷加载与热加载有不同超时；
- 已存在问题的原生调用会进入僵尸冷却与忙状态闸门。

**节来源**
- [registry.ts:1-75](file://src/sources/registry.ts#L1-L75)
- [SpiderAdapter.ts:197-450](file://src/sources/spider/SpiderAdapter.ts#L197-L450)

## 生命周期：禁用、健康检测、冷却与重试

### 禁用源

禁用影响发生在两层：

1. `SourceRegistry.forSource`：直接拒绝未启用的源（demo 例外）；
2. `BaseAdapter.assertEnabled`：适配器自身方法也做安全检查。

这意味着：即使某个业务代码绕过 service 层直接调 adapter，adapter 内部也会阻止对已禁用源的真实调用。

```mermaid
flowchart TD
    Entry["调用 source/adapter 层某方法"] --> IsDemo{"type 是否为 demo?"}
    IsDemo -->|是| Allow["允许调用"]
    IsDemo -->|否| Enabled{"source.enabled 是否为 true?"}
    Enabled -->|否| Disabled["抛出 E_SOURCE_DISABLED"]
    Enabled -->|是| Next["继续执行 probe/browse/getDetail/resolve"]
```

**图表来源**
- [registry.ts:35-55](file://src/sources/registry.ts#L35-L55)
- [BaseAdapter.ts:150-239](file://src/sources/base/BaseAdapter.ts#L150-L239)

### 健康检测

`sourceService.checkHealth` 的行为是：

- 查询所有已启用源；
- 优先检测当前源和默认源；
- 控制并发（默认健康检查并发上限由常量决定）；
- 对每个源调用 `adapter.testConnection`；
- 将结果持久化到 `sourceRepo`，并通过事件通知 UI；
- 支持 `AbortSignal` 取消，取消后跳过剩余队列；
- 对“未注册 type”的源标记 `bad_config`。

```mermaid
sequenceDiagram
    participant UI as "界面"
    participant SS as "sourceService"
    participant REG as "sourceRegistry"
    participant AD as "具体 adapter"
    participant DB as "sourceRepo"

    UI->>SS: checkHealth(ids?, signal?)
    SS->>SS: 排序优先源/默认源
    loop 并发批次
        SS->>REG: has/get(source.type)
        REG-->>SS: adapter 或未找到
        SS->>AD: testConnection(source)
        AD-->>SS: ConnectionResult
        SS->>DB: markHealth(sourceId, health)
    end
```

**图表来源**
- [sourceService.ts:456-619](file://src/services/sourceService.ts#L456-L619)
- [registry.ts:1-55](file://src/sources/registry.ts#L1-L55)

### 冷却与重试（SpiderAdapter 重点）

SpiderAdapter 是系统中唯一复杂地管理“冷却与重试”的适配器，因为它对接的是原生爬虫线程池：

| 机制 | 含义 |
|---|---|
| `ZOMBIE_COOLDOWN_MS` | 原生超时的“僵尸”调用仍在跑时，后续调用进入冷却区 |
| `BUSY_WAIT_MAX_MS` | 对于原生反馈“正忙”，JS 侧最多等待几秒让已有任务完成 |
| `BUSY_IDLE_POLL_MS` | 轮询间隔，等原生 F1 锁释放 |
| `BUSY_ZOMBIE_RETRY_WINDOW_MS` | 前台点播遇到 zombie 闸门时，给短预算等待一次 |
| `NATIVE_LOAD_TIMEOUT_MS` | 原生单次调用看门狗上限 |
| `NATIVE_INVOKE_TIMEOUT_MS/HOT_MS` | 冷/热路径的 JS 侧竞速超时 |
| `E_SOURCE_BUSY` | 单独错误码，不再和真正死源混在一起 |

冷却和忙状态对调用方的影响是：

- 用户点击播放时要快速失败或排队，而不是无限重复撞原生线程；
- 详情页后台探测要主动让路前台播放；
- UI 显示倒计时和“到点自动重试”时，应读取 `retryAfterMs`，而不是盲目猜测；
- 同一源被反复重试只会让 jar 更忙，所以 `E_SOURCE_BUSY` 要区分冷却原因。

**节来源**
- [SpiderAdapter.ts:197-450](file://src/sources/spider/SpiderAdapter.ts#L197-L450)
- [index.ts:300-420](file://src/types/index.ts#L300-L420)

## 字段映射参考：MediaItem、PlayLine、Episode

### MediaItem

`MediaItem` 的稳定标识是 `${sourceId}:${sourceItemId}`。

| 字段 | 必填/空语义 | 常见来源 | 注意事项 |
|---|---|:---:|---|
| `id` | 必填 | `mediaIdOf(source.id, sourceItemId)` | 不能每次随机；必须稳定 |
| `sourceId` | 必填 | `source.id` | 决定该条目属于哪个源 |
| `sourceItemId` | 必填 | TVBox `vod_id`、demo catalog `itemId` | 详情和播放地址解析依赖它 |
| `title` | 必填 | TVBox `vod_name` / demo `seed.title` | 必须是小写化的标题来源 |
| `originalTitle` | 可为 null | 外文原名、别名 | 搜索命中时可补全 |
| `type` | 必填 | demo `seed.type`、TVBox `type_name` | 由 `inferMediaType` 推断 series/movie/anime/variety/other |
| `year` | 可为 null | `vod_year`、demo year | 跨年剧集必须正确 |
| `area` | 可为 null | `vod_area` | 地区筛选依赖 |
| `genres` | 数组（空数组） | `vod_class`、demo genres | 不要留 undefined，否则序列化与前端判断易出问题 |
| `posterUrl` | 可为 null | `vod_pic`、demo poster | 不可访问时由播放器/卡片层 fallback，但最好保证可达；如需鉴权头则由 `resourceHeaders` 返回 |
| `backdropUrl` | 可为 null | 背景图 | 与 posterUrl 一样可附带鉴权头 |
| `description` | 可为 null | `vod_blurb`、`vod_content` | 过长或富文本需要截断 |
| `durationSec` | 可为 null | 电影时长、demo seed.durationSec | 直播可为 null |
| `episodeCount` | 可为 null | 第一行 episode 数量、电影场景为 null | Series 一般应有值 |
| `titleLower` | 自动生成 | `title.toLowerCase()` | 不要在业务中自行比较大小写 |
| `isDemo` | 布尔 | demo 源设为 true | 用于隐藏/灰态展示 |
| `cachedAt/updatedAt` | 时间戳 | `Date.now()` | 供缓存清理和排序使用 |

### PlayLine

| 字段 | 必填/空语义 | 常见来源 | 注意 |
|---|---:|---|---|
| `id` | 必填 | `lineIdOf(mediaId, index)` | 必须稳定，随 line 出现顺序编号 |
| `mediaId` | 必填 | `mediaIdOf(source.id, sourceItemId)` | 详情中要与 item.id 一致 |
| `sourceId` | 必填 | `source.id` | 便于跨源诊断 |
| `name` | 必填 | “线路名 $ 集数”、“蓝光线”、“极速线” | UI 显示名称 |
| `quality` | 可为 null | 4K/HD/FHD/720p 等 | 若无则保留 null |
| `format` | 可选 | `.m3u8` → hls、`.mp4` → mp4、未知 → other | 尽量准确，否则播放器引擎判断受限 |
| `index` | 数字 | line 在 Vod 中的顺序 | 用于回放旧记录匹配 |

### Episode

| 字段 | 必填/空语义 | 常见来源 | 注意 |
|---|---:|---|---|
| `id` | 必填 | `episodeIdOf(mediaId, lineId, number)` | 每集唯一 |
| `mediaId` | 必填 | 与 `PlayLine.mediaId` 一致 | |
| `lineId` | 必填 | 所属线路 id | |
| `number` | 必填 | 从 1 开始的整数 | 排序依赖 |
| `title` | 必填 | 标题、或“第 N 集” | 可为空标题时保留序号语义 |
| `durationSec` | 可为 null | 单集时长 | |
| `subtitles` | 数组（空数组） | 字幕 URL | |
| `rawUrl` | 可选 | 原始播放地址 | 用于避免重复 detailContent/playerContent |
| `updatedAt` | 时间戳 | `Date.now()` | |

**节来源**
- [index.ts:200-520](file://src/types/index.ts#L200-L520)
- [DemoAdapter.ts:60-192](file://src/sources/demo/DemoAdapter.ts#L60-L192)
- [SiteAdapter.ts:420-455](file://src/sources/site/SiteAdapter.ts#L420-L455)

## 最小可运行实现示例说明

以下给出一个“最小可运行的 `DemoAdapter` 风格适配器”实现说明，不粘贴源代码，仅描述结构和字段映射。你可在 `src/sources/myadapter/MyAdapter.ts` 中实现类似逻辑，并在 `registry.ts` 中注册。

### 实现步骤

1. **扩展 `BaseAdapter`**  
   - 提供 `readonly type = 'mytype'`；
   - 覆盖 `probe`，返回 `{ itemCount: 1 }`；
   - 实现 `listCategories`、`browse`、`search`、`getDetail`、`resolvePlayUrl`。
   - 若某些静态资源需要额外鉴权头，可选择覆盖 `resourceHeaders`；否则保持未实现即可，调用方会按空对象处理。

2. **构造 `MediaItem`**  
   - 不要直接赋值 id；
   - 使用 `this.makeItem(source, { ... })`；
   - 至少提供 `sourceItemId`、`title`、`type`、`posterUrl`；
   - 系列剧需提供合理的 `episodeCount`。

3. **构造详情**  
   - `getDetail` 返回 `{ item, lines, episodes }`；
   - `lines[0].id` 应为 `lineIdOf(mediaId, 0)`；
   - `episodes[0].id` 应为 `episodeIdOf(mediaId, lines[0].id, 1)`；
   - 剧集顺序按 `number` 升序。

4. **解析播放地址**  
   - 从 demo 数据或线上接口得到真实视频 URL；
   - 使用 `normalizeFormat(url, expectedFormat)` 确定 `format`；
   - 返回 `PlaybackSource`，`headers` 至少为空对象；
   - 如果是本地文件或 Blob，`isLocal = true`。

5. **注册适配器**  
   - 在 `src/sources/registry.ts` 的内置注册块中追加一行；
   - 或在测试中使用 `resetRegistryToDefaults` 后重新注册。

```mermaid
sequenceDiagram
    participant Dev as "开发者 MyAdapter"
    participant Reg as "registry.register"
    participant Service as "sourceService"
    participant Adapter as "MyAdapter"

    Dev->>Reg: register(new MyAdapter())
    Dev->>Service: testConnection({ type:'mytype', baseUrl,...})
    Service->>Reg: get('mytype')
    Reg-->>Service: MyAdapter
    Service->>Adapter: testConnection(source)
    Adapter-->>Service: ConnectionResult
```

**图表来源**
- [registry.ts:1-75](file://src/sources/registry.ts#L1-L75)
- [sourceService.ts:386-445](file://src/services/sourceService.ts#L386-L445)

**节来源**
- [DemoAdapter.ts:1-192](file://src/sources/demo/DemoAdapter.ts#L1-L192)
- [registry.ts:1-75](file://src/sources/registry.ts#L1-L75)

## 安全约束：drpy、Web 环境与 CORS

本项目明确区分“适配器协议”和“前端执行环境”。重要约束如下：

| 场景 | 约束 | 原因 |
|---|---|---|
| drpy spider 规则 | 不在前端浏览器直接执行 | 规则可能包含任意网络访问、原生调用，甚至恶意逻辑 |
| jar/csp 爬虫 | 在 Android/native 进程中执行，JS 侧只发方法调用 | 原生层承担加载、初始化、防护和看门狗 |
| Web 环境下的 spider 调用 | 若无原生承载能力，应表现为不可用或走降级策略 | 浏览器无权访问 JNI、进程间通信和 jar |
| CORS | `httpClient`、crawler、sniffer 遵循浏览器同源策略 | 源站未配置跨域时，浏览器会拒绝跨域请求 |
| 解析器 URL | `site` 适配器可解析 jx 或直接嗅探，但不代表所有 jx 都安全 | jx 本身是第三方解码，不应信任其返回的隐私信息 |
| 用户规则输入 | `source.ext.initExt`、`jarUrl` 等都要被清洗、镜像和日志脱敏 | 这些内容会被发送到原生或远端 |
| `resourceHeaders` 返回的 header | 只应用于该源可控的资源（如 posterUrl/backdropUrl），不应无条件转发到任意 URL | 防止鉴权头泄露给第三方播放器 |

`SpiderAdapter` 中有明确的错误分类和安全模式文案，例如 `SAFE_MODE_MESSAGE`、`QUARANTINE_MESSAGE`、`COOLDOWN_MESSAGE`，这些都是把原生侧的“隔离/冷却/保护态”转换成前端可读错误，而不是直接在浏览器里执行 drpy 规则。

另外，site/spider 适配器的播放地址最终会交给播放器组件处理；而 `libraryService.resolvePlay` 还会区分本地下载文件与网络直链，避免把 `capacitor_file` 或 blob url 误当作下载输入。

**节来源**
- [SpiderAdapter.ts:197-450](file://src/sources/spider/SpiderAdapter.ts#L197-L450)
- [index.ts:200-420](file://src/types/index.ts#L200-L420)

## 常见问题与修复建议

### URL 未标准化

**现象**：baseUrl 尾斜杠不一致，拼接后的 API 有时 404；pathPrefix 拼成 `//movies` 或 `movies/` 不一致。

**定位**：

- 确认是否在 `sourceService.validateInput` 中经过 `normalizeBaseUrl`；
- 确认 pathPrefix 是否被处理为 `/xxx` 且去除了多个前导/尾部斜杠；
- 检查 `SiteAdapter.request` 中 `joinUrl` 和 `withQuery` 的参数。

**修复建议**：

- 所有新增源适配器都应复用现有 base normalize；
- 不允许前端表单直接拼接 URL，应提交 `baseUrl` + `pathPrefix`；
- 调试时在日志中打印规范化后的最终 URL。

### poster 地址不可访问

**现象**：封面卡加载中，最后 fallback 到占位图。

**定位**：

- 检查 TVBox/Vod `vod_pic` 是否绝对路径；
- 如果是相对路径，应由站点适配器或 pipeline 转为绝对 URL；
- 检查源站是否对 UA/CORS 做限制；
- 检查 `posterFallback` 是否触发；
- 若该源需要登录或临时 token，检查是否实现了 `resourceHeaders`。

**修复建议**：

- 对远端海报增加可达性检查；
- 优先返回可缓存的 CDN 图片；
- 失败后允许重试，但限制次数，避免封面刷新导致雪崩；
- 对于需要鉴权的站点，由 `resourceHeaders` 返回 `Authorization`、`Cookie`、自定义 header 等，由调用方附加到图片请求，而不改变原地址。

### playUrl 返回非法资源

**现象**：播放器报“暂不支持该格式”、“源响应超时”或错误类型为 `E_UNSUPPORTED_FORMAT`。

**原因分类**：

| 成因 | 错误分类 | 建议动作 |
|---|---|---|
| 磁力链接 | `E_UNSUPPORTED_FORMAT.magnet_link` | 提示外部下载工具 |
| DASH 清单 `.mpd` | `E_UNSUPPORTED_FORMAT.dash_manifest` | 提示格式受限 |
| 非 http(s)/magnet 协议 | `E_UNSUPPORTED_FORMAT.protocol_unsupported` | 提示不支持该协议 |
| 播放器能力不足 | `E_UNSUPPORTED_FORMAT.player_capability` | 推荐外部播放器 |
| 网页 HTML 被当媒体 | `E_PARSE` 或媒体失败 | site 适配器应先解析播放页 |

**修复建议**：

- site 适配器在 `resolvePlayUrl` 中对非 http(magnet) 地址提前判退；
- 对播放页 URL 调用 `resolvePlayPage`；
- 对解析器 URL 先走 jx 列表，再回退嗅探；
- 下游 UI 应根据 `reason` 显示不同文案。

### 分页或搜索未映射到 MediaItem.items

**现象**：后端有 100 条，前端只显示一页；或者“下一页”永远有数据。

**定位**：

- 检查 `PageResult.total` 是否来自 `response.total`、`pagecount * pageSize` 或实际行数；
- 检查 `hasMore` 是否基于 `start + pageSize < rows.length` 或总页数；
- 检查 `slice(start, start + pageSize)` 是否越界；
- 搜索应切片 `slice(0, params.pageSize)`。

**修复建议**：

- 分页优先级：服务器真实总数 > 页码*大小 > 实际行数；
- `hasMore` 必须在切分之后计算；
- 若服务端不提供 total，则用空 total 配合 hasMore；
- 对 search 列表明确限制长度，防止大结果溢出。

### 详情页返回条目与请求不一致

**现象**：点详情页时报 `E_SOURCE_UNAVAILABLE`。

**原因**：`SiteAdapter` 明确拒绝把列表首项作为兜底，除非是“单条且无有效 vod_id”的场景。

**修复建议**：

- 修正 TVBox 源返回的 `vod_id`；
- 或确保 `sourceItemId` 与 API 返回的 vod_id 一致；
- 不要通过模糊搜索回填不稳定 id。

### 爬虫源频繁报“正忙”

**现象**：同时刷新多个详情页后，按钮变灰或一直等待。

**原因**：jar 原生线程锁限制并发，SpiderAdapter 会登记冷/热负载和冷却状态。

**修复建议**：

- 不要立即重试；
- 读取 `E_SOURCE_BUSY.retryAfterMs`；
- 避免多个详情页同时后台探测；
- 预热 jar 后减少冷启动忙状态。

### Web 环境下 spider 不可用

**现象**：控制台显示原生调用失败、平台不支持或 CORS 被拦截。

**原因**：spider/drpy 需要在 native 环境中运行；Web 浏览器不能直接调用 JNI。

**修复建议**：

- 在 Web 环境降级为 site/adapters 或空结果；
- 不要试图在浏览器里执行 drpy；
- 只在 native 平台启用 spider 相关入口。

### `resourceHeaders` 未实现导致图片直连失败

**现象**：实现了鉴权但图片仍然 403，或者未实现时被调用方错误阻断。

**定位**：

- 检查适配器是否实现了 `resourceHeaders`；
- 若未实现，调用方应按空对象处理；
- 若实现后返回了非空对象，检查 header key 是否正确；
- 若返回了 null 或抛出异常，确认调用方是否按“静默降级”处理。

**修复建议**：

- 对于不需要鉴权的源，可不实现该方法；
- 对于 AList 等需要先换 token 的场景，实现该方法并返回必要的 `Authorization` 或 Cookie；
- 确保该方法不会在浏览器中尝试执行 drpy；
- 对外部图片服务，谨慎转发敏感头，避免泄漏。

**节来源**
- [SiteAdapter.ts:280-420](file://src/sources/site/SiteAdapter.ts#L280-L455)
- [SpiderAdapter.ts:197-450](file://src/sources/spider/SpiderAdapter.ts#L197-L450)
- [BaseAdapter.ts:150-239](file://src/sources/base/BaseAdapter.ts#L150-L239)
- [index.ts:1506-1560](file://src/types/index.ts#L1506-L1560)

## 架构总图

综合前面所有部分，完整的适配器调用生命周期图如下：

```mermaid
graph TB
    subgraph "用户层"
      V["视图/Store"]
    end

    subgraph "服务层"
      SS["sourceService"]
      LS["libraryService"]
      DB["db repositories"]
    end

    subgraph "适配层"
      BA["BaseAdapter"]
      DA["DemoAdapter"]
      SA["SiteAdapter"]
      SPA["SpiderAdapter"]
    end

    subgraph "外部世界"
      CMS["站点/CMS"]
      JAR["jar/drp 原生"]
      PLAYER["播放器"]
    end

    V --> LS
    V --> SS
    SS --> DB
    LS --> DB
    SS --> BA
    LS --> BA
    BA --> DA
    BA --> SA
    BA --> SPA

    SA --> CMS
    SPA --> JAR
    LS --> PLAYER
```

**图表来源**
- [sourceService.ts:380-619](file://src/services/sourceService.ts#L380-L619)
- [libraryService.ts:1-200](file://src/services/libraryService.ts#L1-L200)
- [BaseAdapter.ts:1-239](file://src/sources/base/BaseAdapter.ts#L1-L239)
- [registry.ts:1-75](file://src/sources/registry.ts#L1-L75)

## 结论

`SourceAdapter` 协议在本项目中的核心价值是把多种源接入方式收敛为一组明确的函数签名：**连接探测、分类、列表、搜索、详情、播放地址解析**，并对静态资源鉴权扩展保持向后兼容。其责任边界清晰：

- `BaseAdapter` 管共性：超时窗口、禁用检查、错误分类、ID 与基础字段；
- `DemoAdapter` 证明端到端链路可离线自测；
- `SiteAdapter` 处理 TVBox JSON 站点；
- `SpiderAdapter` 封装原生爬虫和 drpy 的冷热加载、忙状态与冷却；
- `sourceService` 负责注册表访问、参数校验和健康统计；
- `libraryService` 负责媒体库缓存、搜索聚合与播放取址；
- `types/index.ts` 提供稳定契约，禁止各层随意扩展媒体字段；
- `resourceHeaders` 是可选扩展：不实现等于空对象，避免破坏既有接入。

编写新 adapter 时，请优先回答四个问题：

1. 它的 `sourceItemId` 是否稳定？
2. 它的 `MediaItem.items` 是否完整满足卡片和搜索需求？
3. 它是否正确处理了分页和 `hasMore`？
4. 它的 `resolvePlayUrl` 是否会返回非 http 的非法资源，以及如何处理解析器和播放页？

只要这四个问题有明确答案，再加上对 `resourceHeaders` 的“空对象即直连、失败静默降级”理解，就能可靠接入 `sourceService` 与 `libraryService` 的生命周期。