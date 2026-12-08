# SourceAdapter 协议与生命周期

<cite>
**本文引用的文件**
- [src/types/index.ts](file://src/types/index.ts)
- [src/sources/base/BaseAdapter.ts](file://src/sources/base/BaseAdapter.ts)
- [src/sources/demo/DemoSource.ts](file://src/sources/demo/DemoSource.ts)
- [src/sources/site/SiteAdapter.ts](file://src/sources/site/SiteAdapter.ts)
- [src/sources/spider/SpiderAdapter.ts](file://src/sources/spider/SpiderAdapter.ts)
- [src/sources/webdav/WebDavAdapter.ts](file://src/sources/webdav/WebDavAdapter.ts)
- [src/sources/site/tvboxNormalize.ts](file://src/sources/site/tvboxNormalize.ts)
- [src/sources/registry.ts](file://src/sources/registry.ts)
- [tests/unit/tvboxNormalize.spec.ts](file://tests/unit/tvboxNormalize.spec.ts)
- [tests/unit/spiderAdapter.spec.ts](file://tests/unit/spiderAdapter.spec.ts)
</cite>

## 目录
1. [引言](#引言)
2. [项目结构与适配层定位](#项目结构与适配层定位)
3. [SourceAdapter 协议总览](#sourceadapter-协议总览)
4. [抽象方法：调用方、参数、返回值与异常](#抽象方法调用方参数返回值与异常)
5. [职责边界对比：DemoSource、SiteAdapter、SpiderAdapter 及内置源](#职责边界对比-demosource-siteadapter-spideradapter-及内置源)
6. [源注册机制与动态加载流程](#源注册机制与动态加载流程)
7. [生命周期：禁用、健康检测、冷却与重试](#生命周期禁用健康检测冷却与重试)
8. [字段映射参考：MediaItem、PlayLine、Episode](#字段映射参考-mediaitem-playline-episode)
9. [最小可运行实现示例说明](#最小可运行实现示例说明)
10. [安全约束：drpy、Web 环境与 CORS](#安全约束drpyweb-环境与-cors)
11. [适配器契约测试结论](#适配器契约测试结论)
12. [常见问题与修复建议](#常见问题与修复建议)
13. [架构总图](#架构总图)

## 引言

本文围绕 `SourceAdapter` 协议的统一接口与其在应用中的生命周期展开，目标是帮助适配器开发者和集成者回答一个问题：**一个源应该如何被注册、如何探测是否可用、如何提供媒体列表和详情页、如何解析播放地址，以及失败时如何正确分类。**

具体范围包括：

- 三个核心抽象角色：`DemoSource`（演示源）、`SiteAdapter`（TVBox JSON 站点）、`SpiderAdapter`（爬虫/jar/drpy），并覆盖 `WebDavAdapter` 及 `BaseAdapter` 的共享契约。
- 每个抽象方法的调用关系、输入参数、返回结构、何时抛错、哪些服务会调用它。
- 可选的 `resourceHeaders(source, signal?)` 扩展点，用于为海报、缩略图等静态资源提供鉴权头。
- 源注册表 `sourceRegistry` 与 `sourceService` 的健康检查流程。
- `mediaItem`、`playLine`、`episode` 字段的来源与必填语义。
- 对 drpy spider 规则的安全限制、前端降级路径和网络限制。
- URL 标准化、poster 不可访问、`playUrl` 非法资源、分页与搜索等常见集成问题。

本轮更新针对 **Spider/drupy 爬虫源的详情匹配与日志字段**，涉及三处变更：

1. `SpiderAdapter.getDetail/getPlayUrl` 不再直接做 `vod_id` 字面相等 + 单条无 id 兜底，改为调用 `tvboxNormalize.pickDetailVod(list, sourceItemId)`，走“字面精确 → 单条且无 vod_id → 单条 $$$ 尾段相等”三级放行；
2. `E_SOURCE_UNAVAILABLE` 的错误 detail 字段新增 `matchedBy` / `requestedTail` / `returnedTails` 三个诊断字段，用于区分标题段被源改花、回的是另一条、回 0 条三类问题；
3. 原位于本文件的 `vodIdHasValue` / `vodIdTail` 内部实现已搬迁到 `tvboxNormalize.ts`，说明 tail 比对只作用于单个条目场景，多条回显不放宽选择权。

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
      DS["DemoSource<br/>本地演示数据"]
      SA["SiteAdapter<br/>TVBox JSON 站点"]
      SPA["SpiderAdapter<br/>jar / drpy 爬虫"]
      WD["WebDavAdapter<br/>WebDAV 目录"]
    end

    subgraph "基础设施"
      REG["sourceRegistry<br/>按 type 注册与查找"]
      PW["probeWindowMsFor<br/>探活窗口分级"]
      NORM["tvboxNormalize<br/>vodIdTail / pickDetailVod"]
      T["类型契约<br/>Source / MediaItem / PlayLine / Episode"]
      P["crawl / sniffer / resolver"]
    end

    LS --> BA
    LS --> SA
    LS --> SPA
    LS --> WD

    SS --> REG
    SS --> BA
    BA --> PW
    BA --> T
    DS --> T
    SA --> T
    SPA --> T
    WD --> T

    SA --> P
    SPA --> P
    NORM --> SA
    NORM --> SPA
```

图中可以看到：

| 角色 | 主要职责 | 不做什么 |
|---|---|---|
| `sourceRegistry` | 按 `SourceType` 获取适配器；对已禁用源做快速拒绝 | 不负责网络请求、数据库、UI |
| `BaseAdapter` | 统一探活超时、禁用校验、错误分类、`MediaItem` 基础字段生成 | 不直接决定业务级 URL 来源 |
| `DemoSource` | 用内置演示数据模拟完整媒体链路 | 不做 HTTP、不进数据库 |
| `SiteAdapter` | 通过 TVBox JSON API 拉取列表、详情、搜索；必要时解析播放页 | 不执行 drpy jar |
| `SpiderAdapter` | 调用原生爬虫或 drpy JS；把结果转成 TVBox JSON 并复用相同归一化逻辑 | 不把前端规则直接作为浏览器脚本执行 |
| `WebDavAdapter` | 按 PROPFIND 目录模型列出内容，共用 BaseAdapter 探活/错误分类 | 不复用同一份远端协议 |
| `tvboxNormalize` | 为 site 与 spider 共用的 TVBox 归一化逻辑，包含 `vodIdTail`、`pickDetailVod`、`toItemFromVod`、`buildLinesWithRaw` | 不参与调度与健康统计 |

**节来源**
- [registry.ts:1-75](file://src/sources/registry.ts#L1-L75)
- [BaseAdapter.ts:1-200](file://src/sources/base/BaseAdapter.ts#L1-L200)
- [tvboxNormalize.ts:1-200](file://src/sources/site/tvboxNormalize.ts#L1-L200)
- [index.ts:200-560](file://src/types/index.ts#L200-L560)

## SourceAdapter 协议总览

统一协议的核心是一个面向具体源的适配器对象，其公共能力包括：

1. **探针**：`testConnection(source, signal)` —— 不抛上层异常，错误放入 `ConnectionResult.error`。
2. **元信息探测**：内部抽象 `probe(source, signal)` —— 成功抛 `ProbeResult`，失败抛 AppError。
3. **目录与列表**：`listCategories`、`browse`。
4. **搜索**：`search(params)`。
5. **详情**：`getDetail(params)`。
6. **播放线路解析**：`resolvePlayUrl(params)`。
7. **静态资源鉴权头扩展**：可选的 `resourceHeaders(source, signal?)` —— 为空对象代表直连，未实现等同于空对象。
8. **预热**：可选的 `warmup(source)` —— 用于 SpiderAdapter 这类有 jar/drp 加载开销的实现。
9. **冷状态判定**：可选的 `isSourceCold(source)` —— 默认对所有非 spider 源返回 false。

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

    class DemoSource {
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

    class WebDavAdapter {
        +probe() ProbeResult
        +resourceHeaders(source) Promise~Record~
    }

    BaseAdapter <|-- DemoSource
    BaseAdapter <|-- SiteAdapter
    BaseAdapter <|-- SpiderAdapter
    BaseAdapter <|-- WebDavAdapter
```

**图表来源**
- [BaseAdapter.ts:1-200](file://src/sources/base/BaseAdapter.ts#L1-L200)
- [DemoSource.ts:30-60](file://src/sources/demo/DemoSource.ts#L30-L60)
- [index.ts:1550-1575](file://src/types/index.ts#L1550-L1575)
- [WebDavAdapter.ts:300-310](file://src/sources/webdav/WebDavAdapter.ts#L300-L310)

**节来源**
- [BaseAdapter.ts:1-200](file://src/sources/base/BaseAdapter.ts#L1-L200)
- [index.ts:200-560](file://src/types/index.ts#L200-L560)
- [index.ts:1550-1575](file://src/types/index.ts#L1550-L1575)

## 抽象方法：调用方、参数、返回值与异常

### `testConnection(source, signal)`

| 项目 | 说明 |
|---|---|
| **实现位置** | `BaseAdapter.testConnection` |
| **调用方** | `sourceService.testConnection`（手工新增或验证源时使用），`sourceService.checkHealth`（批量体检时使用） |
| **输入** | `Source`，可能带 `signal` 取消信号 |
| **返回值** | `ConnectionResult`，始终不抛上层异常，只填充 `ok`、`health`、`error`、`latencyMs`、`itemCount` |
| **关键行为** | - 再次拒绝已禁用源（演示源除外）<br/>- 若传入 signal 已在调用前 abort，立即返回 `E_ABORTED`，不发任何请求，也不给源写故障结论<br/>- 按 `probeWindowMsFor(source)` 设置探测窗<br/>- 将内部 `probe` 抛出的错误分类为 `timeout`、`unreachable`、`auth_failed` 等 |

本次改动后最重要的契约是：**`testConnection` 永不 reject；`health === 'unknown'` 且 `code === 'E_ABORTED'` 表示这次探测应完全忽略，不参与后续健康统计；只有 `health !== 'unknown'` 才进入 `sourceService` 的 decay/disabled 逻辑。**

**注意**：`sourceService.testConnection` 不是直接用用户传入的 `Source`，而是构造临时探针源、规范化 `baseUrl`，再交给底层 adapter 的 `testConnection`。因此，即使 `input.baseUrl` 格式不规范，也会先走 `E_INVALID_INPUT` 分支。

**节来源**
- [BaseAdapter.ts:1-200](file://src/sources/base/BaseAdapter.ts#L1-L200)
- [BaseAdapter.ts:200-262](file://src/sources/base/BaseAdapter.ts#L200-L262)

### `probe(source, signal)`

| 项目 | 说明 |
|---|---|
| **可见性** | `protected abstract` |
| **目的** | 执行一次真正的远端连通性测试，例如站点列出分类、爬虫拉取 homeContent 分类或内容 |
| **成功返回** | `ProbeResult{ itemCount?, headers? }` |
| **失败行为** | 必须抛出 `AppError`，由 `BaseAdapter.testConnection` 捕获并转换为 `ConnectionResult.health` |
| **子类覆盖情况** | `DemoSource` 直接返回本地条目数；`SiteAdapter` 调用 list；`SpiderAdapter` 使用 jar/drp 探活；`WebDavAdapter` 对根目录发起 `PROPFIND Depth 1` |

设计要点：

- `BaseAdapter.probeWindowMs` 默认与 `probeWindowMsFor(source)` 对齐，避免“service 层认为快、adapter 层却慢”的两套超时口径。
- `BaseAdapter.testConnection` 会用自己的 `AbortController.signal` 包装传给 `probe`；`probe` 需要把这个 signal 继续下推到真正发起网络的调用上，否则在真实超时之前，窗口已经关闭但底层的 `httpClient`/`fetch` 仍在跑。
- 错误通过 `healthOfError` 映射为 `ok/auth_failed/timeout/unreachable/bad_config/unknown`。其中 `E_AUTH`/`E_HTTP_401`/`E_HTTP_403` → `auth_failed`；`E_NETWORK`/`E_HTTP_5XX`/`E_SOURCE_UNAVAILABLE`/`E_HTTP_404` → `unreachable`；`E_PARSE`/`E_UNSUPPORTED_FORMAT`/`E_INVALID_INPUT` → `bad_config`。jar 冲突 (`jar_conflict`) 和 spide 名称不匹配 (`spider_mismatch`) 也被显式提升为 `bad_config`，使订阅失效源能真正被 `searchCandidate` 过滤。

**节来源**
- [BaseAdapter.ts:200-262](file://src/sources/base/BaseAdapter.ts#L200-L262)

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

当前唯一实现了它的内置适配者是 `WebDavAdapter`：它复用 `playbackHeaders`，把 Basic Auth、token 和用户自定义 header 一起返回，使海报直链和播放直链持有相同的鉴权上下文。未实现的适配器则靠调用方的“缺省即空对象”语义保持向后兼容。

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

**图表来源**
- [index.ts:1550-1575](file://src/types/index.ts#L1550-L1575)
- [WebDavAdapter.ts:300-310](file://src/sources/webdav/WebDavAdapter.ts#L300-L310)

**节来源**
- [index.ts:1550-1575](file://src/types/index.ts#L1550-L1575)
- [WebDavAdapter.ts:300-310](file://src/sources/webdav/WebDavAdapter.ts#L300-L310)

### `listCategories(source, signal)`

| 项目 | 说明 |
|---|---|
| **调用方** | `libraryService.listCategories` |
| **输入** | `Source`、可选 `signal` |
| **输出** | `Category[]`，每项含 `id`、`sourceId`、`name`、`value`、`order`、可选 `filters` |
| **关键点** | `value` 是回传给 source 的内部值（如 TVBox 的 `type_id`），`id` 必须包含 `sourceId` |
| **异常** | 未启用源应抛 `E_SOURCE_DISABLED`；网络/格式失败通常转为上游错误，再由外层聚合 |

`WebDavAdapter.listCategories` 的行为略有不同：`basePathDepth=1` 的 `PROPFIND` 只能列出根目录下的一层，因此如果第一个层级全是目录而非视频，就会退回 `[root]` 单个分类名 `'全部'`，由上层再按需遍历。这与 Site/Spider 的分类维度完全不同，是 WebDAV 目录树形态决定的约束，不应被错误地改造成任意多级列表。

**节来源**
- [index.ts:200-240](file://src/types/index.ts#L200-L240)
- [WebDavAdapter.ts:120-160](file://src/sources/webdav/WebDavAdapter.ts#L120-L160)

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
- [SiteAdapter.ts](file://src/sources/site/SiteAdapter.ts)
- [SiteAdapter.ts](file://src/sources/site/SiteAdapter.ts)

**节来源**
- [SiteAdapter.ts](file://src/sources/site/SiteAdapter.ts)

### `search(params)`

| 项目 | 说明 |
|---|---|
| **调用方** | `libraryService.search`（并发多源搜索，单源上限约 5 秒） |
| **输入** | `SearchParams`：`source`、`keyword`、`page`、`pageSize`、`budgetMs` |
| **输出** | `MediaItem[]`，长度不超过 `pageSize` |
| **关键点** | 空关键词应返回空数组；需要服务端搜索预算时应透传 `budgetMs` |
| `SiteAdapter` | CMS 搜索超时放宽到 `TIMEOUT_SEARCH_SITE_MS`，因为模板单次请求偏紧 |
| `SpiderAdapter` | drpy/searchContent 会把页码注入 JSON 参数，缺页码会导致 412/502 |
| `WebDavAdapter` | 通过递归 `walk(depthLeft)` 扫描整个根目录树，最多三层，按文件名子串匹配 |

**节来源**
- [SiteAdapter.ts](file://src/sources/site/SiteAdapter.ts)
- [SpiderAdapter.ts](file://src/sources/spider/SpiderAdapter.ts)
- [WebDavAdapter.ts:162-200](file://src/sources/webdav/WebDavAdapter.ts#L162-L200)

### `getDetail(params)`

| 项目 | 说明 |
|---|---|
| **调用方** | `libraryService.getDetail`、`peekDetail` |
| **输入** | `GetDetailParams`：`source`、`sourceItemId`、可选 `signal`、`origin` |
| **输出** | `MediaDetail`：`item`、`lines`、`episodes` |
| **必需字段** | `item.id` 必须稳定，且来自请求时的 `sourceItemId`；不能依赖 API 返回的空或变动 `vod_id` |
| **剧集选择** | 跨源映射时，通过“片名 + 集号”匹配，找不到时返回 null，不应自动兜底第 1 集 |
| **异常** | 没有对应条目抛 `E_NOT_FOUND`；API 返回内容与请求不一致抛 `E_SOURCE_UNAVAILABLE` |

`GetDetailParams.origin` 新增了 `probe` 档位：当后台探活发现某条线路在当前设备上可播放时，会以 `origin='probe'` 触发 `resolvePlayUrl`。这一点决定了 `SpiderAdapter.busyKindOf` 如何记录“前台让路”——`probe_abort` 会被视为“一定会自行落定的未完成调用”，不会被当作普通 zombie 长时间锁住该源，从而避免用户反复点击“播放”时被自锁半分钟。

**SpiderAdapter 的详情匹配规则已升级为三级放行（见后文）**：不再简单比较 `vod_id` 字面量，而是调用 `tvboxNormalize.pickDetailVod(list, sourceItemId)`，依次执行「字面精确 → 单条且无 vod_id → 单条 $$$ 尾段相等」三条放行条件。当放行命中 `tail` 分支时，会额外打印 `info` 级别日志并带上 `matchedBy` 字段。匹配失败时，告警日志新增 `matchedBy`、`requestedTail`（请求端的 vod id 尾段）与 `returnedTails`（返回列表前 3 条的 vod id 尾段），错误 detail 也带上 `matchedBy`，从而可以区分“标题段被源改花”、“源回的是另一条”、“源回了 0 条”三类问题。

```mermaid
sequenceDiagram
    participant L as "libraryService.getDetail"
    participant A as "SourceAdapter.getDetail"
    participant C as "源站/crawl"
    participant N as "tvboxNormalize.pickDetailVod"
    participant M as "buildLinesWithRaw"

    L->>A: getDetail({ source, sourceItemId })
    A->>C: 请求详情或 TVBox detailContent
    C-->>A: TvboxVod[] 或 JSON 字符串
    A->>N: pickDetailVod(list, sourceItemId)
    N-->>A: { vod, by: exact|no_id|tail|mismatch }
    A->>M: buildLinesWithRaw(source, vod, stableMediaId)
    M-->>A: lines, episodes
    A-->>L: MediaDetail { item, lines, episodes }
```

**图表来源**
- [SpiderAdapter.ts:1640-1710](file://src/sources/spider/SpiderAdapter.ts#L1640-L1710)
- [tvboxNormalize.ts:98-130](file://src/sources/site/tvboxNormalize.ts#L98-L130)

**节来源**
- [SpiderAdapter.ts:1640-1710](file://src/sources/spider/SpiderAdapter.ts#L1640-L1710)
- [tvboxNormalize.ts:98-130](file://src/sources/site/tvboxNormalize.ts#L98-L130)

### `resolvePlayUrl(params)`

这是整个协议中最危险的环节：它要把一个高层 `lineId` 和 `episodeId` 转换为播放器能消费的 `PlaybackSource`。

| 项目 | 说明 |
|---|---|
| **调用方** | `libraryService.resolvePlay` |
| **输入** | `ResolvePlayParams`：`source`、`mediaId`、`sourceItemId`、`lineId`、`episodeId`、可选 `episodeNumber`、`signal`、`origin` |
| **输出** | `PlaybackSource`：稳定直链、真实 `format`、必要 header、`lineId`、质量、过期时间和 `isLocal` |
| **失败场景** | 无线路、无剧集、URL 为空、播放页无法解析、协议不受支持 → 分别抛出 `E_NO_PLAY_URL`、`E_UNSUPPORTED_FORMAT` 等 |
| **安全处理** | 非 `http(s)` 或非 magnet 直接视为协议不支持；视频播放页需进一步解出 m3u8/mp4 |
| `episodeNumber` 兜底 | 当 `episodeId` 因旧记录格式不匹配而查不到时，按序号在 `videos` 内再找一遍 |
| `localPath` | 仅 filesystem sink 有值；blob 兜底与在线源为 undefined，进度条预览据此降级 |

三类实现的差异如下：

| 实现 | URL 来源 | 特殊行为 |
|---|---|---|
| `DemoSource` | 内嵌 demo catalog | 不走网络；`normalizeFormat` 根据 url 和本地 format 推导格式 |
| `SiteAdapter` | 从 TVBox `vod_play_url` 解析；可选 jx 解析接口或 WebView 嗅探 | 若只有解析器 URL 且无 jx 配置，报错需要解析接口 |
| `SpiderAdapter` | jar/drp 返回 `playerContent`/`play`；可含 proxy、jx、header、flag、msg | 原生的 `header` 可能是一串 JSON，需要二次解析为键值对 |
| `WebDavAdapter` | WebDAV 直链 `baseUrl + path`，Basic Auth/token 经 `playbackHeaders` 附带 | 字幕按文件名 baseName 匹配，最多取 2 条；`isLocal=false`，因为实际传输仍经远端 |

**SpiderAdapter 的 `resolvePlayUrl` 同样改用 `tvboxNormalize.pickDetailVod`**，以保持与 `getDetail` 一致的放行规则；这意味着“详情页能进，点播放也能动”，不会因为播放阶段换了匹配策略而出现详情页有效、播放阶段失败的不对称。

**节来源**
- [DemoSource.ts](file://src/sources/demo/DemoSource.ts)
- [SiteAdapter.ts](file://src/sources/site/SiteAdapter.ts)
- [SpiderAdapter.ts](file://src/sources/spider/SpiderAdapter.ts)
- [WebDavAdapter.ts:202-300](file://src/sources/webdav/WebDavAdapter.ts#L202-L300)
- [index.ts:320-420](file://src/types/index.ts#L320-L420)

## 职责边界对比：DemoSource、SiteAdapter、SpiderAdapter 及内置源

| 能力 | `DemoSource` | `SiteAdapter` | `SpiderAdapter` | `WebDavAdapter` |
|---|---|---|---|---|
| 数据源 | 内存中的 demo catalog | 站点 TVBox JSON | jar 反射或 drpy JS | WebDAV PROPFIND 目录 |
| 是否需要 baseUrl | 否 | 是（CMS/api） | 通常是 jar/url/cookie | 是（DAV 根） |
| 是否需要网络 | 否 | 是 | 是 | 是 |
| 探活方式 | 直接返回 DEMO_ITEMS.length | 拉取 list/class | 调用 jar/drp 的 homeContent/categoryContent | rootPath 下 `PROPFIND Depth 1` |
| 详情数据结构 | 固定 seed.lines.episodes | TVBox Vod→buildLinesWithRaw | jar 返回 tvbox json→tvboxNormalize | 单文件或一级子目录+NFO |
| 播放 URL 来源 | 种子 url | vod_play_url / jx / sniff / resolvePlayPage | playerContent.playUrl / parse / proxy | WebDAV 直链 |
| 静态资源鉴权头 | 通常不需要 | 视站点而定 | 视 jar/drpy 返回或网盘登录态而定 | `resourceHeaders` 复用 playbackHeaders |
| 典型错误 | E_NOT_FOUND / E_NO_PLAY_URL | 格式错误、播放页无法解析 | 正则错误、jar 未加载、netdisk 登录缺失 | E_NOT_FOUND、E_INVALID_INPUT |
| 适用场景 | 首次启动、离线样例、端到端自测 | 自建 CMS、已知 JSON API | 第三方 TVBox 源、共享订阅源 | NAS/私有云 |

**本节重点变化**：`SpiderAdapter` 的 `getDetail`/`resolvePlayUrl` 不再各自维护 `vod_id` 字面相等判断与 `vodIdHasValue` 内联逻辑，而是统一委托给 `tvboxNormalize.pickDetailVod`；`SiteAdapter` 仍然保留自身实现的 `vodIdHasValue` 辅助函数，因为它目前尚未迁移到 `pickDetailVod`。

**节来源**
- [DemoSource.ts](file://src/sources/demo/DemoSource.ts)
- [SiteAdapter.ts:120-245](file://src/sources/site/SiteAdapter.ts#L120-L245)
- [SpiderAdapter.ts:1640-1710](file://src/sources/spider/SpiderAdapter.ts#L1640-L1710)
- [WebDavAdapter.ts:30-120](file://src/sources/webdav/WebDavAdapter.ts#L30-L120)

## 源注册机制与动态加载流程

### 注册表

`sourceRegistry` 是模块级单例，内部用 `Map<SourceType, SourceAdapter>` 保存适配器；`forSource` 会在返回前先检查 `source.enabled && type !== 'demo'`，失败抛出 `E_SOURCE_DISABLED`；`get(type)` 在未注册时抛 `E_UNSUPPORTED_FORMAT`。

```mermaid
sequenceDiagram
    participant Code as "模块加载代码"
    participant Reg as "sourceRegistry"
    participant D as "DemoSource"
    participant W as "WebDavAdapter"
    participant S as "SiteAdapter"
    participant SP as "SpiderAdapter"

    Code->>Reg: register(new DemoSource())
    Code->>Reg: register(new WebDavAdapter())
    Code->>Reg: register(new SiteAdapter())
    Code->>Reg: register(new SpiderAdapter())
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
- [registry.ts:30-60](file://src/sources/registry.ts#L30-L60)

### 动态加载说明

当前仓库中的内置适配器都是模块加载时完成注册；没有在代码中发现通用的“动态下载并实例化任意适配器类”的流程。真正具有“动态加载”属性的是 `SpiderAdapter`：

- 它可以下载 jar；
- 可以加载 drpy js；
- 会在运行时通过原生插件执行 `homeContent`、`categoryContent`、`detailContent`、`searchContent`、`playerContent`；
- 冷加载与热加载有不同超时；
- 已存在问题的原生调用会进入僵尸冷却与忙状态闸门。

**节来源**
- [registry.ts:1-75](file://src/sources/registry.ts#L1-L75)
- [SpiderAdapter.ts](file://src/sources/spider/SpiderAdapter.ts)

## 生命周期：禁用、健康检测、冷却与重试

### 禁用源

禁用影响发生在两层：

1. `sourceRegistry.forSource`：直接拒绝未启用的源（demo 例外）；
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
- [registry.ts:35-60](file://src/sources/registry.ts#L35-L60)
- [BaseAdapter.ts:1-200](file://src/sources/base/BaseAdapter.ts#L1-L200)

### 健康检测

`sourceService.checkHealth` 的行为是：

- 查询所有已启用源；
- 优先检测当前源和默认源；
- 控制并发（默认健康检查并发上限由常量决定）；
- 对每个源调用 `adapter.testConnection`；
- 将结果持久化到 `sourceRepo`，并通过事件通知 UI；
- 支持 `AbortSignal` 取消，取消后跳过剩余队列；
- 对“未注册 type”的源标记 `bad_config`；
- 对 `health === 'unknown'` 且 `code === 'E_ABORTED'` 的结果不再写入健康结论，因为这一次探测不算有效样本。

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
- [sourceService.ts](file://src/services/sourceService.ts)
- [registry.ts:1-60](file://src/sources/registry.ts#L1-L60)

### 探活窗口分级

探活窗口的唯一口径来自 `src/sources/probeWindow.ts` 的 `probeWindowMsFor`：

| 源类型 | 超时窗口 | 依据 |
|---|---|---|
| `spider` | `TIMEOUT_PROBE_SPIDER_MS` | 原生加载+invoke，比 HTTP 更不稳定 |
| `alist`、`webdav`、`jellyfin` | `TIMEOUT_PROBE_NETSTORE_MS` | 属于“网络存储”类后端，首扫或鉴权可能更慢 |
| 其它（demo、site、douban 等） | `TIMEOUT_TEST_CONNECTION_MS` | 默认端口 |

这一函数的注释明确指出：`sourceService.probeTimeoutOf`（收窄 `httpClient` 默认超时）与 `BaseAdapter.probeWindowMs`（适配器自身的探测闸门）都必须取自此处，否则两层窗口各自分级，短的那一层会先误判。

**小节来源**
- [probeWindow.ts:1-23](file://src/sources/probeWindow.ts#L1-L23)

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

B8 还修正了一个重要细节：过去“调用方取消”和“窗口超时”在 catch 分支里都被归成 `E_TIMEOUT`，导致 `health === 'timeout'`，从而命中 AC-15 的健康衰减阈值；现在取消了前置 `timedOut` 合并，真正按 `signal.aborted ? E_ABORTED : timedOut ? E_TIMEOUT : original` 分流。同时，对 OPT-26 的前台 zombie（`kind === 'zombie'`），JS 放弃后会报告 `E_SOURCE_BUSY` 而非 `E_TIMEOUT`，因此 `healthOfError` 落 `unknown`，不再吃自动禁用计数。

冷却和忙状态对调用方的影响是：

- 用户点击播放时要快速失败或排队，而不是无限重复撞原生线程；
- 详情页后台探测要主动让路前台播放；
- UI 显示倒计时和“到点自动重试”时，应读取 `retryAfterMs`，而不是盲目猜测；
- 同一源被反复重试只会让 jar 更忙，所以 `E_SOURCE_BUSY` 要区分冷却原因。

**小节来源**
- [SpiderAdapter.ts](file://src/sources/spider/SpiderAdapter.ts)
- [BaseAdapter.ts:200-262](file://src/sources/base/BaseAdapter.ts#L200-L262)

## 字段映射参考：MediaItem、PlayLine、Episode

### MediaItem

`MediaItem` 的稳定标识是 `${sourceId}:${sourceItemId}`。

| 字段 | 必填/空语义 | 常见来源 | 注意事项 |
|---|---|---|---|
| `id` | 必填 | `mediaIdOf(source.id, sourceItemId)` | 不能每次随机；必须稳定 |
| `sourceId` | 必填 | `source.id` | 决定该条目属于哪个源 |
| `sourceItemId` | 必填 | TVBox `vod_id`、demo catalog `itemId` | 详情和播放地址解析依赖它；详情匹配阶段不会改写此字段 |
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
|---|---|---|---|
| `id` | 必填 | `lineIdOf(mediaId, index)` | 必须稳定，随 line 出现顺序编号 |
| `mediaId` | 必填 | `mediaIdOf(source.id, sourceItemId)` | 详情中要与 item.id 一致 |
| `sourceId` | 必填 | `source.id` | 便于跨源诊断 |
| `name` | 必填 | “线路名 $ 集数”、“蓝光线”、“极速线” | UI 显示名称 |
| `quality` | 可为 null | 4K/HD/FHD/720p 等 | 若无则保留 null |
| `format` | 可选 | `.m3u8` → hls、`.mp4` → mp4、未知 → other | 尽量准确，否则播放器引擎判断受限 |
| `index` | 数字 | line 在 Vod 中的顺序 | 用于回放旧记录匹配 |

### Episode

| 字段 | 必填/空语义 | 常见来源 | 注意 |
|---|---|---|---|
| `id` | 必填 | `episodeIdOf(mediaId, lineId, number)` | 每集唯一 |
| `mediaId` | 必填 | 与 `PlayLine.mediaId` 一致 | |
| `sourceId` | 必填 | `source.id` | 与 MediaItem 同源 |
| `lineId` | 必填 | 所属线路 id | |
| `number` | 必填 | 从 1 开始的整数 | 排序依赖 |
| `title` | 必填 | 标题、或“第 N 集” | 可为空标题时保留序号语义 |
| `durationSec` | 可为 null | 单集时长 | |
| `subtitles` | 数组（空数组） | 字幕 URL | |
| `rawUrl` | 可选 | 原始播放地址 | 用于避免重复 detailContent/playerContent |
| `updatedAt` | 时间戳 | `Date.now()` | |

**小节来源**
- [index.ts:200-420](file://src/types/index.ts#L200-L420)

## 最小可运行实现示例说明

以下给出一个“最小可运行的 `DemoSource` 风格适配器”实现说明，不粘贴源代码，仅描述结构和字段映射。你可在 `src/sources/myadapter/MyAdapter.ts` 中实现类似逻辑，并在 `registry.ts` 中注册。

### 实现步骤

1. **扩展 `BaseAdapter`**  
   - 提供 `readonly type = 'mytype'`；
   - 覆盖 `probe`，返回 `{ itemCount: 1 }`；
   - 实现 `listCategories`、`browse`、`search`、`getDetail`、`resolvePlayUrl`；
   - 若某些静态资源需要额外鉴权头，可选择覆盖 `resourceHeaders`；否则保持未实现即可，调用方会按空对象处理；
   - 如有原生依赖或 jar 加载开销，再覆盖 `warmup`、`isSourceCold` 和 `probeWindowMs`。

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
    participant Reg as "sourceRegistry.register"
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
- [sourceService.ts](file://src/services/sourceService.ts)

**小节来源**
- [DemoSource.ts](file://src/sources/demo/DemoSource.ts)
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

**小节来源**
- [SpiderAdapter.ts](file://src/sources/spider/SpiderAdapter.ts)
- [index.ts:200-420](file://src/types/index.ts#L200-L420)

## 适配器契约测试结论

B8 引入了一组统一契约测试，分为两个文件：HTTP 通路七个内置适配器的 `tests/sources/adapterContract.spec.ts`，以及原生桥通路的 `tests/sources/spiderContract.spec.ts`。二者合起来覆盖“全部适配器都遵循同一结论口径”这条底线。

### 设计意图

契约用例不重复各适配器自己的解析细节，只钉三件事：

1. `testConnection` 永不 reject，失败一定带 `error.code` 与可消费的 `health`；
2. 探测窗口真的生效 —— 到点就出结论，并且把在飞的底层请求一起掐断；
3. 调用方取消不得塌成“源超时”，否则一次离开页面就进了一次源健康衰减。

选择注入点为**全局 `globalThis.fetch`**，是因为七个适配器里五个 HTTP 通路最终落到全局 `fetch`：

- `AlistAdapter` 经 `httpClient`；
- `WebDavAdapter` 经 `httpClient` 发送 `PROPFIND`；
- `JellyfinAdapter` 经 `httpClient`；
- `SiteAdapter` 经管道 `transport`；
- `DoubanAdapter` 经 `doubanClient`。

打桩 `fetch` 才能同时检验“有没有把 signal 透下去”和“有没有显式 `timeoutMs` 把窗口顶穿”。打桩 `httpClient` 只能看到适配器自己的 catch，验不到底层 cancel。

### 七个内置适配器的固定结论

合同文件中为每个适配器定义了 `okBody` 和 `empty` 两种响应体，并要求空响应时统一落在“`ok=true, itemCount=0`”这一既有口径上，而不是悄悄变成坏源：

| 适配器 | 正常响应 | 空响应 | 结论 |
|---|---|---|---|
| `AlistAdapter` | `data.content` 非空 | `data.content: []` | ok、itemCount=0 |
| `WebDavAdapter` | 含视频的 multistatus XML | 空 `<multistatus>` | ok、itemCount=0 |
| `JellyfinAdapter` | `Items` 非空 | `Items: []` | ok、itemCount=0 |
| `SiteAdapter` | TVBox code=1，`class`/`list` 至少有一项 | `class` 与 `list` 都为空 | ok、itemCount=0（未对齐 Spider 的“空即坏”） |
| `DoubanAdapter` | 豆瓣标题命中 | 无命中 | ok、itemCount=0 |
| `DemoSource` | demo catalog | 演示数据不变 | ok、itemCount=demo 条目数 |
| `SpiderAdapter` | 由另一份合同定义 | 见下节 | ok 或 `E_SOURCE_UNAVAILABLE` |

其中 `SiteAdapter` 的“200 + 空 class/list 仍然判 ok/0 条”是**有意保留的差异**：Spider 的探活 C 段专门把“能加载但 0 条”判成 `E_SOURCE_UNAVAILABLE`，因为真机实测有大量 61 个标记可用的爬虫源点到最后一页。是否要让 Site 也对齐到“空即坏”，需要产品侧确认，否则会让更多源进入 bad 档并被搜索排除。因此契约测试在这里用显式断言锁住现状，禁止未来无意统一。

### 信号透传的三条断言

#### 1. 窗口到期时必须打断在飞请求

用例构造一个永不停止的请求：`hangForever(init)` 只在 `init.signal` 存在时才监听 abort，否则直接挂住；因此这个 case 同时校验了 `signal` 确实被传递给了底层 `fetch`。推进到窗口点后，结果必须是 `ok=false, error.code==='E_TIMEOUT'`，且 `state.aborted > 0`，即“窗口到了之后，真正在跑的请求也被中止”。

这个用例特别针对“适配器自己设了更大的显式 timeoutMs”的情况：如果 `httpClient.request` 之类的调用用 60s 代替了 8s/10s，窗口只是 JS 侧提前 return，那在飞请求并不会被切断，页面滚动/健康检查就可能留下幽灵请求。B8 要求所有适配器要么沿用 `BaseAdapter` 的 `signal`，要么显式地把窗口值传到超时通道，确保两者同时落地。

#### 2. 取消进行中探测：落 `E_ABORTED`，`health = 'unknown'`

用例先发起 `testConnection`，再用 `sleep(80, signal)` 让请求进入“正在请求但未 settle”的状态，然后 `controller.abort()`。结果断言：

- `result.ok === false`；
- `result.error.code === 'E_ABORTED'`；
- `result.health === 'unknown'`；
- `result.latencyMs < 100`；
- `state.aborted > 0`。

这正好覆盖 `BaseAdapter.testConnection` 中“try 结束后才看到 `signal?.aborted`”的路径，并证明这次探测不能计入 health decay。

#### 3. 取消已就绪：一次请求都不发

`new AbortController(); controller.abort(); await testConnection(...)` 的分支断言 `result.error.code === 'E_ABORTED'`，且不产生任何网络调用。这一步覆盖了 B8 的早期返回，保证早取消不仅“不被记成超时”，还不会产生多余的 I/O。

### Spider 专属断言

由于 Spider 的原生调用没有取消通道，`spiderContract.spec.ts` 用 `vi.resetModules()` + `vi.doMock('@/native/spiderPlugin')` 伪造原生桥：`load` 返回 handle，`invoke` 延迟返回 JSON，`mockHttpHead` 只挂起 HEAD 请求，`mockNative({ invokeMs })` 则把 invoke 拖长。合同明确写出：

> 爬虫源的 `testConnection` 契约不是“掐断在飞请求”，而是“JS 侧在窗口点拿到确定结论 + 取消不被记成源故障”，以及“signal 真的透到了竞速层”。

断言包括：

- A 段 HEAD 收到的 options 里确实存在 `signal`，类型为 `AbortSignal`；
- 调用前已 abort → `load` 计数为 0，`invoke` 调用列表为空；
- 进行中取消 → `E_ABORTED` + `unknown`，耗时小于 100ms，HEAD 只发了 1 次；
- 原生 invoke 挂死 → 走到 `TIMEOUT_PROBE_SPIDER_MS` 后报告 `E_SOURCE_BUSY`（因为 OPT-26 把前台僵尸从 `E_TIMEOUT` 改成 busy），`health` 不再是 `timeout`，因此不吃自动禁用计数。

### 关于详情匹配的专项测试

`tvsboxNormalize.spec.ts` 把 P2-7 的细节锁定为可回归锚点：它以真机样本“源把复合 id 的标题段改花（`大明王朝1566json搜索` → `大明王朝1566`）”为基准，断言 `pickDetailVod` 必须在 `by === 'tail'` 的情况下放行，并显式反证三条“不放宽”的情形——多条回包即便有尾段相同的也不放行、单条但尾段不同仍拒绝、纯数字 id 对不上也不放宽。同时覆盖了“单条且完全没有 id 时按既有兜底放行”和“空列表判不一致（不是拿到 undefined）”两个边界。

`spiderAdapter.spec.ts` 则在端到端层面断言 `getDetail` 在复合 id 标题段被改花时仍能返回正确的 `item.id`、`sourceItemId` 与 1 集剧集；并在“源回多条且没有请求 id”的情况下断言抛 `E_SOURCE_UNAVAILABLE`，且 detail 消息中包含 `matchedBy=mismatch`。此外还有一个用例验证“`resolvePlayUrl` 与 `getDetail` 同一条放行规则（详情页能进，点播放也能动）”。

### 关于 WebDAV 的关系

`WebDavAdapter` 在本轮契约中被纳入同一批测试，原因有两个：

1. 它通过 `httpClient.PROPFIND` 打到全局 `fetch`，因此 `abort` 能被 `stubFetch` 观察到；
2. 它有一个独立的 `LIST_TIMEOUT_MS = 30_000`，用来列大目录，但这个超时**只用于列表/分类/详情**，`probe` 不使用它，从而不吞掉 AC-15 的探测窗口。

契约测试里的 WebDAV empty 分支断言 `ok=true, itemCount=0`，即“存活但没有视频”的 WebDAV 源被视为可用而非坏源，这一点和 Site 的一致。

### 关于“按目录大小分档超时”的实际状态

现有源码中并没有按 `resources.length` 或其他指标对 `probeWindowMsFor` 做运行时调整的代码：

| 文件 | 相关内容 |
|---|---|
| [probeWindow.ts](file://src/sources/probeWindow.ts) | 只按 `source.type` 返回 `spider`/`alist+webdav+jellyfin`/其余 三档 |
| [WebDavAdapter.propfind](file://src/sources/webdav/WebDavAdapter.ts) | 接收可选 `timeoutMs`，列表/分类/详情传 `LIST_TIMEOUT_MS = 30_000`；`probe` 不传 |
| [WebDavAdapter.listCategories](file://src/sources/webdav/WebDavAdapter.ts) | 收到 `list` 后立即返回，不存在按长度换阈值的分支 |
| [WebDavAdapter.browse](file://src/sources/webdav/WebDavAdapter.ts) | `slice(start, start + pageSize)` 后再计 total |

因此，本节需要如实记录：**`probeWindowMsFor` 目前是按源类型分档，而不是按目录大小分档。** 如果把“按目录大小分档”写进用户手册或产品说明，会造成预期与实现不符的风险。`WebDavAdapter` 当前的做法是通过“`LIST_TIMEOUT_MS` 独立于 `probeWindowMs`”来缓解千集剧集首扫超时的问题，而不是在 `probeWindowMsFor` 里引入运行时分支。

**小节来源**
- [adapterContract.spec.ts:1-200](file://tests/sources/adapterContract.spec.ts#L1-L200)
- [adapterContract.spec.ts:230-340](file://tests/sources/adapterContract.spec.ts#L230-L340)
- [spiderContract.spec.ts:1-200](file://tests/sources/spiderContract.spec.ts#L1-L200)
- [tvboxNormalize.spec.ts:1-74](file://tests/unit/tvboxNormalize.spec.ts#L1-L74)
- [spiderAdapter.spec.ts:337-420](file://tests/unit/spiderAdapter.spec.ts#L337-L420)
- [probeWindow.ts:1-23](file://src/sources/probeWindow.ts#L1-L23)
- [WebDavAdapter.ts:60-200](file://src/sources/webdav/WebDavAdapter.ts#L60-L200)

## 常见问题与修复建议

### URL 未标准化

**现象**：baseUrl 尾斜杠不一致，拼接后的 API 有时 404；pathPrefix 拼成 `//movies` 或 `movies/` 不一致。

**定位**：

- 确认是否在 `sourceService.validateInput` 中经过 `normalizeBaseUrl`；
- 确认 pathPrefix 是否被处理为 `/xxx` 且去除了多个前导/尾部斜杠；
- 检查 `SiteAdapter.request` 中 `joinUrl` 和 `withQuery` 的参数；
- 检查 `WebDavAdapter.collectionPathOf` 是否对双重斜杠做 collapsed。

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
- 检查 `resourceHeaders` 是否被调用；
- `WebDavAdapter` 的海报来自目录内 jpg/png/webp/avif/bmp 文件，若该目录无图片，会退回 `fallbackPoster(title)`。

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
- 下游 UI 应根据 `reason` 显示不同文案；
- WebDAV 的 `format` 用 `normalizeFormat(picked.name, 'mp4')` 推导，后缀为空时回退 mp4，需在源层面给出合法扩展名。

### 分页或搜索未映射到 MediaItem.items

**现象**：后端有 100 条，前端只显示一页；或者“下一页”永远有数据。

**定位**：

- 检查 `PageResult.total` 是否来自 `response.total`、`pagecount * pageSize` 或实际行数；
- 检查 `hasMore` 是否基于 `start + pageSize < rows.length` 或总页数；
- 检查 `slice(start, start + pageSize)` 是否越界；
- 搜索应切片 `slice(0, params.pageSize)`；
- `WebDavAdapter.search` 会先递归收集最多三层目录结果，再做 `slice(0, params.pageSize)`。

**修复建议**：

- 分页优先级：服务器真实总数 > 页码*大小 > 实际行数；
- `hasMore` 必须在切分之后计算；
- 若服务端不提供 total，则用空 total 配合 hasMore；
- 对 search 列表明确限制长度，防止大结果溢出。

### 详情页返回条目与请求不一致

**现象**：点详情页时报 `E_SOURCE_UNAVAILABLE`。

**SpiderAdapter 的匹配逻辑已变更**：不再用 `vod_id === sourceItemId` 字面相等加“单条且无 id 兜底”的内联判断，而是调用 `tvboxNormalize.pickDetailVod(list, sourceItemId)`。其放行顺序为：

1. **字面精确**：`vodIdOf(entry) === sourceItemId`，直接放行并记录 `by='exact'`；
2. **单条且无 vod_id**：列表长度为 1 且该项的 `vod_id` 为 null/undefined 时放行，记录 `by='no_id'`；
3. **单条的 $$$ 尾段相等**：仅当列表长度为 1 时才抽取尾段比对。`vodIdTail` 取 `$$$` 之后的部分（即详情地址段），纯数字/id 不带 `$$$` 时退化回整串，从而“没有第二套判据”；
4. **其它一律拒绝**：空列表、多条回包、尾段不同、纯数字对不上，均返回 `by='mismatch'` 并抛 `E_SOURCE_UNAVAILABLE`。

这个设计的核心约束是：**尾段放宽只作用于单个条目场景**。多条回包时即使存在尾段相同的条目也不放行，因为挑选哪一条等于把“用户要的是谁”交给猜测，P0-3 的拒绝理由仍然成立。

诊断方面，匹配失败时会写入三项结构化字段：

- `matchedBy`：放行结果枚举值 `exact/no_id/tail/mismatch`，同时出现在 `logger.warn` 的附件和 AppError 的 `detail` 字符串中；
- `requestedTail`：`vodIdTail(sourceItemId)`，即调用方期望那条的目的地址尾段，用于判断“源返回的是别的条目”还是“源回了 0 条”；
- `returnedTails`：`list.slice(0, 3).map(vodIdTail(vodIdOf))`，即返回头 3 条的 tail 快照，原始日志滚动后会丢失，故在此补一份轻量摘要。

`SiteAdapter` 目前仍保留自身 `vodIdHasValue` 的等价语义（`vod_id` 为非空字符串才算有效），因此在 `getDetail` 与 `resolvePlayUrl` 两处都是“先 find 字面相等，再单条无 id 兜底”。它在 detail 失败时输出的 `detail` 字段不含 `matchedBy/requestedTail/returnedTails`，排查时只能看到 `sourceItemId` 与 `listCount`，定位力弱于 `SpiderAdapter`。

**修复建议**：

- 优先修正 TVBox 源返回的 `vod_id`；
- 或确保 `sourceItemId` 与 API 返回的 vod_id 一致；
- 不要通过模糊搜索回填不稳定 id；
- 结合告警日志中的 `matchedBy` 区分三类根因；
- `WebDavAdapter` 的 getDetail 在无视频文件时抛 `E_NOT_FOUND`，而非静默返回空 `lines`。

### 爬虫源频繁报“正忙”

**现象**：同时刷新多个详情页后，按钮变灰或一直等待。

**原因**：jar 原生线程锁限制并发，SpiderAdapter 会登记冷/热负载和冷却状态。

**修复建议**：

- 不要立即重试；
- 读取 `E_SOURCE_BUSY.retryAfterMs`；
- 避免多个详情页同时后台探测；
- 预热 jar 后减少冷启动忙状态；
- 使用 `GetDetailParams.origin = 'probe'` 的后台探测会因 OPT-26 让路，不会加重前台闸门。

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
- 若返回了 null 或抛出异常，确认调用方是否按“静默降级”处理；
- `WebDavAdapter.resourceHeaders` 直接返回 `playbackHeaders`，若 `auth.mode='none'` 且 `ext.username/password` 为空，则只会带上 `source.headers`，不含 `Authorization`。

**修复建议**：

- 对于不需要鉴权的源，可不实现该方法；
- 对于 AList 等需要先换 token 的场景，实现该方法并返回必要的 `Authorization` 或 Cookie；
- 确保该方法不会在浏览器中尝试执行 drpy；
- 对外部图片服务，谨慎转发敏感头，避免泄漏。

### 探活结果被“假阴性”污染

**现象**：页面刚打开又切走，健康报表就把一个活源记成 `timeout`；或者一次取消后下次健康检查仍然被历史拖累。

**原因**：B8 之前 `signal.aborted` 和窗口超时都归到 `E_TIMEOUT`，`health === 'timeout'` 后进入衰减计数；同时在 `testConnection` 里过早 `clearTimeout` 会导致 window 未到点就提前结束，窗口本身形同虚设。

**修复建议**：

- 只看 `health !== 'unknown'` 的健康结论参与 decay/disabled 决策；
- 不要把 `latencyMs` 很小的 aborted 结果当成成功样本；
- 健康检测循环在取消后应跳出，不再继续发下一批；
- 若需要区分“源真的慢”和“用户走了”，应以 `error.code` 为准。

**小节来源**
- [BaseAdapter.ts:1-200](file://src/sources/base/BaseAdapter.ts#L1-L200)
- [BaseAdapter.ts:200-262](file://src/sources/base/BaseAdapter.ts#L200-L262)
- [SpiderAdapter.ts:1640-1710](file://src/sources/spider/SpiderAdapter.ts#L1640-L1710)
- [SpiderAdapter.ts:1830-1870](file://src/sources/spider/SpiderAdapter.ts#L1830-L1870)
- [SiteAdapter.ts:140-245](file://src/sources/site/SiteAdapter.ts#L140-L245)
- [SiteAdapter.ts:445-456](file://src/sources/site/SiteAdapter.ts#L445-L456)
- [tvboxNormalize.ts:90-130](file://src/sources/site/tvboxNormalize.ts#L90-L130)
- [WebDavAdapter.ts:200-435](file://src/sources/webdav/WebDavAdapter.ts#L200-L435)
- [index.ts:200-420](file://src/types/index.ts#L200-L420)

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
      DS["DemoSource"]
      SA["SiteAdapter"]
      SPA["SpiderAdapter"]
      WD["WebDavAdapter"]
    end

    subgraph "基础设施"
      REG["sourceRegistry"]
      PW["probeWindowMsFor"]
      NORM["tvboxNormalize"]
      HC["httpClient"]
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
    SS --> REG
    REG --> BA
    LS --> BA
    BA --> PW
    BA --> HC
    BA --> DS
    BA --> SA
    BA --> SPA
    BA --> WD

    SA --> NORM
    SPA --> NORM
    SA --> CMS
    SPA --> JAR
    WD --> CMS
    LS --> PLAYER
```

**图表来源**
- [sourceService.ts](file://src/services/sourceService.ts)
- [libraryService.ts](file://src/services/libraryService.ts)
- [BaseAdapter.ts:1-200](file://src/sources/base/BaseAdapter.ts#L1-L200)
- [registry.ts:1-75](file://src/sources/registry.ts#L1-L75)
- [tvboxNormalize.ts:1-200](file://src/sources/site/tvboxNormalize.ts#L1-L200)
- [probeWindow.ts:1-23](file://src/sources/probeWindow.ts#L1-L23)

## 结论

`SourceAdapter` 协议在本项目中的核心价值是把多种源接入方式收敛为一组明确的函数签名：**连接探测、分类、列表、搜索、详情、播放地址解析**，并对静态资源鉴权扩展保持向后兼容。其责任边界清晰：

- `BaseAdapter` 管共性：超时窗口、禁用检查、错误分类、ID 与基础字段；
- `DemoSource` 证明端到端链路可离线自测；
- `SiteAdapter` 处理 TVBox JSON 站点，详情与播放阶段仍使用内联的 `vodIdHasValue` 兜底逻辑；
- `SpiderAdapter` 封装原生爬虫和 drpy 的冷热加载、忙状态与冷却，并把详情匹配统一收束到 `tvboxNormalize.pickDetailVod` 三级放行策略；
- `WebDavAdapter` 提供基于 PROPFIND 的目录映射，并用 `LIST_TIMEOUT_MS` 独立于探测窗口的 30s 缓解大目录首扫；
- `sourceService` 负责注册表访问、参数校验和健康统计；
- `libraryService` 负责媒体库缓存、搜索聚合与播放取址；
- `types/index.ts` 提供稳定契约，禁止各层随意扩展媒体字段；
- `resourceHeaders` 是可选扩展：不实现等于空对象，避免破坏既有接入；
- `probeWindowMsFor` 是唯一探活超时口径，`spider`、`alist/webdav/jellyfin`、其余三类；
- `testConnection` 在 B8 之后对“调用方取消”和“探测窗口到点”给出两条结论：前者 `unknown/E_ABORTED`，后者 `timeout`。

本轮的关键变化集中在 **SpiderAdapter 的详情匹配**：

1. `getDetail` 与 `resolvePlayUrl` 不再各自判断 `vod_id === sourceItemId` 与“单条且无 id 兜底”，统一委托 `tvboxNormalize.pickDetailVod(list, sourceItemId)`；
2. 放行采用三级粒度：字面精确 → 单条且无 vod_id → 单条 $$$ 尾段相等，**多条回显绝不放宽**；
3. 匹配失败时，告警日志与错误 detail 补齐 `matchedBy`、`requestedTail`、`returnedTails`（头 3 条）三个诊断字段，使“标题段被源改花”“源回的是另一条”“源回了 0 条”三类问题能够区分；
4. `vodIdTail` 原位于本文件的内部函数已搬迁至 `tvboxNormalize.ts`，成为 site 与 spider 共有的工具；而 `SiteAdapter` 的 `vodIdHasValue` 仍保留在原处，暂时不构成跨适配引用。

编写新 adapter 时，请优先回答四个问题：

1. 它的 `sourceItemId` 是否稳定？
2. 它的 `MediaItem.items` 是否完整满足卡片和搜索需求？
3. 它是否正确处理了分页和 `hasMore`？
4. 它是否正确复用了统一的详情放行策略（或清楚知道为什么不用），并会如何处理非 http 的 `playUrl` 结果？

只要这四个问题有明确答案，再加上对 `resourceHeaders` 的“空对象即直连、失败静默降级”和对 `probeWindowMsFor` 分档约定的理解，就能可靠接入 `sourceService` 与 `libraryService` 的生命周期。