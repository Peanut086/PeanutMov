# 内置源适配：Demo、Alist、WebDAV、Jellyfin

<cite>
**本文引用的文件清单**
- [src/sources/demo/DemoAdapter.ts](file://src/sources/demo/DemoAdapter.ts)
- [src/sources/alist/AlistAdapter.ts](file://src/sources/alist/AlistAdapter.ts)
- [src/sources/webdav/WebDavAdapter.ts](file://src/sources/webdav/WebDavAdapter.ts)
- [src/sources/jellyfin/JellyfinAdapter.ts](file://src/sources/jellyfin/JellyfinAdapter.ts)
- [src/services/sourceService.ts](file://src/services/sourceService.ts)
- [src/services/libraryService.ts](file://src/services/libraryService.ts)
- [src/services/authedPosterService.ts](file://src/services/authedPosterService.ts)
- [src/services/downloadService.ts](file://src/services/downloadService.ts)
- [src/views/SourceFormView.vue](file://src/views/SourceFormView.vue)
- [android/app/src/main/java/com/qoder/cinema/MediaToolPlugin.java](file://android/app/src/main/java/com/qoder/cinema/MediaToolPlugin.java)
- [android/app/src/test/java/com/qoder/cinema/MediaToolPathTest.java](file://android/app/src/test/java/com/qoder/cinema/MediaToolPathTest.java)
- [tests/sources/localMetadata.spec.ts](file://tests/sources/localMetadata.spec.ts)
</cite>

## 目录
1. [引言](#引言)
2. [项目结构定位](#项目结构定位)
3. [通用契约与 SourceAdapter](#通用契约与-sourceadapter)
4. [协议特性与配置字段总览](#协议特性与配置字段总览)
5. [Demo 源](#demo-源)
6. [Alist 源](#alist-源)
7. [WebDAV 源](#webdav-源)
8. [Jellyfin 源](#jellyfin-源)
9. [下载附件：字幕后置处理与 FR-64](#下载附件字幕后置处理与-fr-64)
10. [媒体工具插件路径能力与安全约束](#媒体工具插件路径能力与安全约束)
11. [v8 本地 NFO 元数据修正（B4）](#v8-本地-nfo-元数据修正b4)
12. [设置页添加与连接测试流程](#设置页添加与连接测试流程)
13. [HTTP 错误码与跨域问题](#http-错误码与跨域问题)
14. [适用场景与性能影响](#适用场景与性能影响)
15. [调试指南](#调试指南)
16. [结论](#结论)

## 引言
本文面向已经了解基础“媒体库来源”概念的用户和开发者，聚焦 Demo、Alist、WebDAV、Jellyfin 四个内置源的实现细节。每个源均从协议特点、配置键、认证方式、分类/列表/详情/播放解析逻辑出发，说明它们如何映射到 `BaseAdapter` 和 `SourceAdapter` 契约，并给出添加配置、常见问题排查、CORS 解决方案以及适用场景建议。

自 v8 起，Alist 与 WebDAV 在列表阶段已支持读取本地 `tvshow.nfo` / `movie.nfo`，在命中候选名时补充片名、简介、年份、季集号和剧集标题，并对同名海报路径做绝对化修复；WebDAV 还统一了目录 URL 结尾斜杠、把搜索/详情预算提升到 30s 档、并通过 `resourceHeaders` 让详情页鉴权图片走 blob URL 二次直链下载。与此同时，已完成视频下载后，字幕和封面由 `downloadAttachments` 作为独立的后置阶段写入任务记录，失败隔离不会把已完成视频任务改回失败。

```mermaid
graph TB
    UI["设置页表单<br/>SourceFormView.vue"] --> Service["源服务<br/>sourceService.ts"]
    Service --> Registry["源注册表"]
    Registry --> Adapter["适配器实例<br/>Demo / Alist / WebDAV / Jellyfin"]
    Adapter --> HttpClient["底层 HTTP 客户端"]
    PosterSvc["鉴权海报服务<br/>authedPosterService.ts"] --> Headers["resourceHeaders"]
    Budget["libraryService 预算<br/>searchTimeoutMs"] --> Detail["withDetailBudget / baseMs"]
    Download["下载完成后的附件阶段"] --> Attach["downloadAttachments"]
    Attach --> Subtitles["写 task.subtitlePaths"]
    Attach --> Cover["写 task.coverPath"]
    Subtitles --> Track["localSubtitlesOf → source='downloaded' 轨道"]
```

## 项目结构定位
本仓库的媒体来源能力位于 `src/sources`，四个目标源分别位于：
- `src/sources/demo/DemoAdapter.ts`：离线示例数据源；
- `src/sources/alist/AlistAdapter.ts`：基于 AList HTTP API；
- `src/sources/webdav/WebDavAdapter.ts`：基于 WebDAV PROPFIND；
- `src/sources/jellyfin/JellyfinAdapter.ts`：基于 Jellyfin Items / PlaybackInfo API。

这些适配器都继承自 `BaseAdapter`，并通过统一的数据结构与 `SourceAdapter` 契约向外暴露分类、浏览、搜索、详情、播放地址解析等能力。用户操作入口集中在 `src/views/SourceFormView.vue`，源服务负责校验、CRUD 与探测超时策略；媒体库搜索与详情预算由 `src/services/libraryService.ts` 计算；带鉴权的静态资源封面则由 `src/services/authedPosterService.ts` 拦截，仅在适配器提供 `resourceHeaders` 时通过 blob URL 重取直链。

**章节来源**
- [src/views/SourceFormView.vue](file://src/views/SourceFormView.vue)
- [src/services/sourceService.ts](file://src/services/sourceService.ts)
- [src/services/libraryService.ts](file://src/services/libraryService.ts)
- [src/services/authedPosterService.ts](file://src/services/authedPosterService.ts)
- [src/sources/webdav/WebDavAdapter.ts](file://src/sources/webdav/WebDavAdapter.ts)
- [src/sources/alist/AlistAdapter.ts](file://src/sources/alist/AlistAdapter.ts)

## 通用契约与 SourceAdapter
所有内置适配器都遵循以下行为模式：
- 通过 `type` 声明源类型；
- 提供 `probe`，用于健康检查和连接探测；
- 提供 `listCategories`，将远程分类映射为 `Category`；
- 提供 `browse`，分页返回 `MediaItem[]`；
- 可选提供 `search`，按关键字筛选结果；
- 提供 `getDetail`，生成 `MediaDetail`，包含剧集列表和线路信息；
- 提供 `resolvePlayUrl`，将抽象 `lineId` + `episodeId` 解析为播放器可消费的 `PlaybackSource`；
- 部分适配器提供 `resourceHeaders`，供需要向静态资源附加鉴权头的流程使用；
- 部分适配器提供 `searchTimeoutMs`，让浏览器层知道这次“搜索/列目录/选集”应当使用哪一档预算。

核心契约职责是：**让上层媒体库只认识统一的条目、剧集、线路和播放源对象**，而不关心具体是本地视频、AList 直链还是 Jellyfin 流。是否需要携带图片鉴权头由运行时根据适配器是否实现 `resourceHeaders` 动态判断，而不是按源类型写死；同样地，搜索与详情链路的预算也由 `adapter.searchTimeoutMs ?? TIMEOUT_SEARCH_MS` 决定。

| 接口 | 职责 | 输入关键点 | 输出关键点 |
|---|---|---|---|
| `probe` | 测试源是否可用 | `source`、可选信号 | `itemCount`，反映根路径可访问的资源规模 |
| `listCategories` | 返回顶层分类 | `source`、可选信号 | 固定分类 `全部` 或远端分类数组 |
| `browse` | 分页浏览资源 | `categoryId`、过滤条件、页码、页大小 | `PageResult<MediaItem>` |
| `search` | 关键词匹配 | 关键词、最大条数 | `MediaItem[]` |
| `getDetail` | 获取媒体详情 | 媒体标识 | `MediaDetail{ item, lines, episodes }` |
| `resolvePlayUrl` | 解析实际播放地址 | 媒体标识、线路号、剧集号 | `PlaybackSource` |
| `resourceHeaders` | 静态资源专用鉴权头 | 可选信号 | 播放器可直接使用的 headers，未实现时为不需要 |
| `searchTimeoutMs` | 搜索/列目录/选集的预算档位 | — | 由 `libraryService.baseMs` 和 `withDetailBudget` 消费 |

**章节来源**
- [src/sources/demo/DemoAdapter.ts](file://src/sources/demo/DemoAdapter.ts)
- [src/sources/alist/AlistAdapter.ts](file://src/sources/alist/AlistAdapter.ts)
- [src/sources/jellyfin/JellyfinAdapter.ts](file://src/sources/jellyfin/JellyfinAdapter.ts)
- [src/sources/webdav/WebDavAdapter.ts](file://src/sources/webdav/WebDavAdapter.ts)
- [src/services/authedPosterService.ts](file://src/services/authedPosterService.ts)

## 协议特性与配置字段总览

| 源 | 协议特点 | 必填字段 | 认证字段 | `baseUrl` 含义 | `auth`/`ext` 关键键 |
|---|---|---|---|---|---|
| Demo | 不依赖网络，使用内置种子数据和静态地址 | 无 | 无 | 可为空 | 无需额外扩展 |
| Alist | 登录取 token，再 `/api/fs/list`、`/api/fs/get`、`/api/fs/raw` | `baseUrl` | token 优先；回退用户名密码 | AList 服务器 API 基地址 | `token`、`root`、`username`、`password` |
| WebDAV | 使用 `PROPFIND Depth:1` 列出目录，文件直链即播放地址 | `baseUrl` | Basic Auth 或自定义 token | WebDAV 服务器根地址 | `root`、`username`、`password` |
| Jellyfin | 以 `api_key` / `MediaBrowser Token` 调用 Items 与 PlaybackInfo | `baseUrl` | `ext.apiKey` 或 `auth.token`；`ext.userId` 或 `auth.username` | Jellyfin 服务器 URL | `apiKey`、`userId` |

注意：Demo 源在配置校验中被特殊处理，允许空 `baseUrl`；其余三种源必须为合法 HTTP/HTTPS 地址。`pathPrefix` 可作为通用路径前缀，但各源还会用自己的 `ext.root` 做内部归一化。

```mermaid
flowchart TD
    Config["源配置输入"] --> Type{"源类型"}
    Type -->|demo| DemoSpecial["允许空 baseUrl"]
    Type -->|alist| AlistReq["必需 baseUrl + root/token"]
    Type -->|webdav| WebdavReq["必需 baseUrl + PROPFIND 支持"]
    Type -->|jellyfin| JellyReq["必需 baseUrl + apiKey + userId"]
    DemoSpecial --> OK["进入适配器 probe"]
    AlistReq --> OK
    WebdavReq --> OK
    JellyReq --> OK
```

**章节来源**
- [src/services/sourceService.ts](file://src/services/sourceService.ts)
- [src/sources/alist/AlistAdapter.ts](file://src/sources/alist/AlistAdapter.ts)
- [src/sources/webdav/WebDavAdapter.ts](file://src/sources/webdav/WebDavAdapter.ts)
- [src/sources/jellyfin/JellyfinAdapter.ts](file://src/sources/jellyfin/JellyfinAdapter.ts)

## Demo 源

### 协议特点
Demo 源完全不访问外部网络，也不查询数据库；它直接从演示数据中构造媒体条目、剧集、多线路和固定样例地址。这使它成为离线验证首页海报墙、点播流程和单元测试的最小闭环数据源。

### 配置字段
- `baseUrl`：可以为空；
- `auth`：不需要；
- `ext`：不需要；
- `name`：需要满足最小长度校验；
- `pathPrefix`：对 Demo 没有语义影响。

### 认证流程
无认证。所有鉴权类读取均直接跳过。

### 列表与详情解析
- 分类：返回固定的演示分类；
- 浏览：按分类和过滤条件切片，支持类型、年份区间、地区；
- 搜索：匹配标题、原标题、流派；
- 详情：根据 `itemId` 查找种子，构建 `lines` 与 `episodes`；
- 播放：返回硬编码的 `url`，并带 `quality`、`format`、空 `headers` 及空字幕。

### 与 SourceAdapter 契约映射

```mermaid
classDiagram
    class BaseAdapter {
        <<abstract>>
    }
    class DemoAdapter {
        +type
        +probe(source) ProbeResult
        +listCategories(source) Category[]
        +browse(params) PageResult~MediaItem~
        +search(params) MediaItem[]
        +getDetail(params) MediaDetail
        +resolvePlayUrl(params) PlaybackSource
    }
    BaseAdapter <|-- DemoAdapter
```

**章节来源**
- [src/sources/demo/DemoAdapter.ts](file://src/sources/demo/DemoAdapter.ts)

## Alist 源

### 协议特点
Alist 适配器实现 AList v3 的典型访问路径：
1. 通过 `ext.token` 或 `auth.token` 直接复用 token；
2. 若无 token，则尝试用户名密码登录；
3. 将根目录下子目录作为分类；
4. 视频文件和目录作为条目；同名图片作为海报；
5. 通过 `/api/fs/get` 取 `raw_url` / `url` 直链；
6. 固定一条“AList 直链”线路；
7. B4：如果列表中存在候选 `tvshow.nfo` / `movie.nfo`，则在详情阶段最多发起一次 GET 读取并使用其中的标题、年份、简介和分集名修正剧集展示。

适配器还维护一个进程内 token 缓存，避免频繁重复登录；根路径会规范化去除多余斜杠。

### 配置字段

| 字段 | 位置 | 说明 |
|---|---|---|
| `baseUrl` | 必填 | AList API 服务器地址 |
| `pathPrefix` | 可选 | 通用前缀 |
| `ext.root` | 可选 | AList 根目录，例如 `/Movies` |
| `ext.token` | 可选 | 优先于用户名密码使用的令牌 |
| `auth.token` | 可选 | 也可作为 AList token 传入 |
| `ext.username` | 可选 | 未提供 token 时回退登录的用户名 |
| `ext.password` | 可选 | 未提供 token 时回退登录的密码 |

### 认证流程
优先级顺序如下：
1. 先读 `auth.token`；
2. 再读 `ext.token`；
3. 若仍为空，说明需要用户名密码登录；
4. 登录后按 TTL 缓存 token。

```mermaid
flowchart TD
    Start["开始探测"] --> CheckAuth["读取 auth.token 或 ext.token"]
    CheckAuth --> HasToken{"有 token？"}
    HasToken -->|是| DirectCall["直接使用 token 调用 API"]
    HasToken -->|否| Credentials["读取 username/password 登录"]
    Credentials --> LoginOk{"登录成功？"}
    LoginOk -->|是| CacheToken["缓存 token 与过期时间"]
    LoginOk -->|否| Fail["报告认证失败"]
    DirectCall --> ListRoot["列出 rootPath 内容"]
    CacheToken --> ListRoot
    ListRoot --> Result["返回条目数量"]
    Fail --> End([结束])
    Result --> End
```

**章节来源**
- [src/sources/alist/AlistAdapter.ts](file://src/sources/alist/AlistAdapter.ts)

### 列表与详情解析
- 分类：根目录下所有目录按自然序排序；无目录时使用“全部”分类；
- 浏览：过滤视频和目录，支持按类型过滤，按文件名自然排序，切片分页；
- 搜索：递归扁平化目录（限制深度）后按文件名模糊匹配；
- 详情：目录中的视频视为剧集集合，单文件视为单集；B4 会从同名候选 nfo 补充标题、简介、年份；
- 播放：通过 `/api/fs/get` 获得直链，格式由文件名推断，无多线路；同名 `.srt` / `.vtt` 字幕链接由 getDownloadUrl 单独获取。

```mermaid
sequenceDiagram
    participant UI as "用户界面"
    participant Store as "源存储"
    participant Adapter as "AlistAdapter"
    participant AList as "AList API"

    UI->>Store: "测试连接"
    Store->>Adapter: "probe(baseUrl, ext)"
    Adapter->>AList: "POST /api/auth/login"
    AList-->>Adapter: "token"
    Adapter->>AList: "POST /api/fs/list root"
    AList-->>Adapter: "目录项"
    Adapter-->>Store: "{ itemCount }"
    Store-->>UI: "连接成功"
```

**章节来源**
- [src/sources/alist/AlistAdapter.ts](file://src/sources/alist/AlistAdapter.ts)

### D2 资源头分派：AList 声明了占位的 `resourceHeaders`
AList 适配器同时实现了两个与静态资源相关的点：
- `resolvePlayUrl` 返回空的 `headers`，因为 AList 直链走的是播放器直链通道，不是 `<img>` 直链；
- `resourceHeaders(source, signal?)` 存在，返回值来自 `authHeaders(source, signal)`，也就是 AList 当前登录或异步换 token 后的请求头集合。

这种设计对应真实分派结果：播放器不会用这个头去加载网页图片；但 `authedPosterService` 只看“适配器是否实现了 `resourceHeaders`”。因此，只要 Alist 源被登记为需要鉴权头，海报服务就会调用该占位方法，并把返回的头传给静态资源的字节下载请求。是否真正返回 token 取决于当前 AList 会话状态。

```mermaid
sequenceDiagram
    participant Poster as "authedPosterService"
    participant Registry as "sourceRegistry"
    participant Adapter as "AlistAdapter"
    participant AList as "AList API"

    Poster->>Registry: "forSource(AList)"
    Registry-->>Poster: "适配器"
    Poster->>Adapter: "resourceHeaders(source)"
    Adapter->>AList: "必要时登录/换 token"
    AList-->>Adapter: "鉴权头或空对象"
    Adapter-->>Poster: "Resource headers"
```

**章节来源**
- [src/sources/alist/AlistAdapter.ts](file://src/sources/alist/AlistAdapter.ts)
- [src/services/authedPosterService.ts](file://src/services/authedPosterService.ts)

### 搜索预算现状：Alist 同源成立，但本批未改
Alist 的搜索/列目录/详情/递归扁平化路径与 WebDAV 高度同形：两者都以“目录越大越慢、可能超过 httpClient 默认 10s”为前提，都需要把搜索预算从 `TIMEOUT_SEARCH_MS=5s` 提升到 30s 档，都需要在递归调用时显式传递列目录超时，并且都要受 `SEARCH_BUDGET_MAX_MS=30_000` 的全局天花板约束。

AlistAdapter 在本批未新增 `searchTimeoutMs`，因此：
- `libraryService` 中 `resolveSearchTimeoutMs(baseMs, preset)` 的 `baseMs` 会落到 `TIMEOUT_SEARCH_MS`（5s，经 OPT-04 快/慢档缩放后再钳制）；
- `withDetailBudget` 的 `budgetMs` 同样以 `TIMEOUT_SEARCH_MS` 为下限，详情侧不会自动跟随 WebDAV 的 30s 档；
- 搜索递归走 `flatten(source, rootPathOf(source), signal, 3)`，每次请求都沿用 `httpClient` 的 10s 默认；
- 这并不表示 AList 的 30s 预算设计不正确，只是本次修改范围限定在 WebDAV。未来对齐时应同步增加 `searchTimeoutMs = LIST_TIMEOUT_MS` 并在 `flatten` 递归处显式传超时，从而与 `walk()` 的修复保持对称。

**章节来源**
- [src/sources/alist/AlistAdapter.ts](file://src/sources/alist/AlistAdapter.ts)

### 性能特征
- token 缓存减少重复登录开销；
- 根目录较大时 `flatten` 会多次请求；搜索深度限制为 3；
- 列表分页由前端控制，服务端总记录数用于判断是否还有下一页；
- 视频直链由 AList `/api/fs/get` 返回，不经过中转代理；
- B4 仅在列表存在候选 nfo 且小于 MAX_NFO_BYTES 时才发起一次 GET 读取，其他情况零额外网络请求；nfo 失败直接降级为无本地元数据。

## WebDAV 源

### 协议特点
WebDAV 适配器采用标准 WebDAV：
- 目录遍历通过 `PROPFIND Depth:1`；
- XML 响应被专用解析器处理，兼容有无命名空间前缀的情况；
- 视频文件作为媒体条目，目录作为合集；
- 播放地址即 WebDAV 文件直链；
- 同名的 `.srt`、`.vtt` 会被识别为字幕轨道；
- 认证使用 Basic Auth 或自定义 token；
- B4：目录详情阶段若列表命中候选 `tvshow.nfo` / `movie.nfo`，则最多再发起一次 GET 读取其元数据，并用季集号修正自然序与分集标题。

XML 解析部分特别说明了对中文实体、CDATA、多层嵌套和混合命名空间的容错处理。

### 配置字段

| 字段 | 位置 | 说明 |
|---|---|---|
| `baseUrl` | 必填 | WebDAV 根地址 |
| `pathPrefix` | 可选 | 通用路径前缀 |
| `ext.root` | 可选 | WebDAV 根目录 |
| `ext.username` | 可选 | Basic Auth 用户名 |
| `ext.password` | 可选 | Basic Auth 密码 |
| `auth.mode` | 可选 | 可选改为 `token` |
| `auth.token` | 可选 | 覆盖 Basic Auth，用作自定义认证头 |

### 认证流程
适配器合并 `auth` 与 `ext` 的认证信息：
1. 如果 `auth.mode === 'token'` 且有 `auth.token`，则以 `Authorization: token` 形式发送；
2. 否则若有 `auth.username` 和 `auth.password`，则生成 Basic Auth 头；
3. 其他头部由 `headersWith(source)` 注入；
4. 播放地址解析时同时返回所需 headers，便于播放器或内嵌转发逻辑携带。

```mermaid
flowchart TD
    Start["解析播放地址"] --> ReadAuth["读取 auth.mode/username/password/token"]
    ReadAuth --> Mode{"是否 token 模式"}
    Mode -->|是| TokenHeader["写入 Authorization = token"]
    Mode -->|否| BasicCheck{"是否有用户名和密码"}
    BasicCheck -->|是| BasicHeader["写入 Basic Auth 头"]
    BasicCheck -->|否| EmptyAuth["无额外认证头"]
    TokenHeader --> BuildUrl["拼接 baseUrl 与编码后的文件 path"]
    BasicHeader --> BuildUrl
    EmptyAuth --> BuildUrl
    BuildUrl --> Return["返回 url、headers 与字幕轨道"]
```

**章节来源**
- [src/sources/webdav/WebDavAdapter.ts](file://src/sources/webdav/WebDavAdapter.ts)

### 列表与详情解析
- 分类：根目录下非自身目录按自然序；
- 浏览：过滤视频文件或目录，支持类型过滤；
- 搜索：递归遍历多级目录，单个子目录失败不影响整体；
- 详情：如果是视频文件，剧集只有一个；如果是目录，内部视频按文件名排序，并通过 B4 的 nfo 和 poster 优先级补齐标题、年份、简介和封面；
- 播放：选择对应剧集号文件，自动匹配同名 `.srt`/`.vtt` 字幕；详情与取址共用同一份 `orderVideoEntries`，保证集 ID 推导一致。

```mermaid
flowchart TD
    Browse["浏览目录"] --> Propfind["PROPFIND Depth:1"]
    Propfind --> Parse["解析 XML 资源"]
    Parse --> Filter["过滤目录和 video 文件"]
    Filter --> Sort["自然序排序"]
    Sort --> Slice["分页切片"]
    Slice --> Item["转为 MediaItem"]
    Detail["查看详情"] --> FileOrDir{"是文件还是目录"}
    FileOrDir -->|文件| Single["单文件单集"]
    FileOrDir -->|目录| Scan["扫描子项"]
    Scan --> NfoCheck["B4：命中候选 nfo？"]
    NfoCheck -->|是| ReadNfo["最多 GET 一次 tvshow.nfo / movie.nfo"]
    NfoCheck -->|否| PosterOnly["只选海报"]
    ReadNfo --> PosterSelect["poster/folder/cover/banner/fanart → 第一张"]
    PosterOnly --> PosterSelect
    PosterSelect --> Episodes["生成剧集列表"]
```

**章节来源**
- [src/sources/webdav/WebDavAdapter.ts](file://src/sources/webdav/WebDavAdapter.ts)

### `collectionPathOf` 修复空段路径 404
WebDAV 适配器原有一条注释指出，服务端要求目录路径带且只带一个结尾斜杠，且不含空段。当 `sourceItemId` 来自服务端并自带尾斜杠时，旧的无条件补 `/` 会拼出 `/TV//`，在 nginx 默认 `merge_slashes on` 下可能看不出来，但在严格 WebDAV/Nginx 组合下直接返回 404。该问题会导致详情阶段整个分集/nfo/poster 链路归零。

修复后不再随意拼接尾斜杠，而是交给 `collectionPathOf(path)`：
1. 先把 `//` 等重复斜杠折叠成单个 `/`；
2. 去掉尾部斜杠；
3. 只有在处理后仍有内容时才追加恰好一个 `/`；
4. 空路径回退为 `/`。

```mermaid
flowchart TD
    Input["原始 path"] --> Collapse["折叠 // 为 / 并去掉尾部 /"]
    Collapse --> HasContent{"是否有剩余内容？"}
    HasContent -->|是| OneSlash["追加恰好一个 /"]
    HasContent -->|否| Root["返回 /"]
    OneSlash --> Url["joinUrl(baseUrl, 路径)"]
    Root --> Url
    Url --> PROPFIND["PROPFIND 请求"]
```

**图示来源**
- [src/sources/webdav/WebDavAdapter.ts:98-110](file://src/sources/webdav/WebDavAdapter.ts#L98-L110)

该改动由用例覆盖了实发 URL 形态：当 `sourceItemId` 为 `/TV/` 时，`collectionPathOf` 应生成 `/TV/`，而不会再出现 `/TV//`。测试把旧行为命名为“空段”，新断言确认最终路径不带空段。

```mermaid
flowchart LR
    Old["旧逻辑 /TV/ 补 /"] --> Broken["/TV// → 空段 → 严格服务端 404"]
    New["collectionPathOf(/TV/)"] --> Clean["/TV/ → 正常 PROPFIND"]
```

**章节来源**
- [src/sources/webdav/WebDatavAdapter.ts:98-110](file://src/sources/webdav/WebDavAdapter.ts#L98-L110)
- [tests/sources/localMetadata.spec.ts:351-365](file://tests/sources/localMetadata.spec.ts#L351-L365)

### 搜索/详情/递归的 30s 超时会计（B8/#87）
WebDAV 的 `search` 实际上就是“列出整棵目录树再按文件名过滤”，因此它必须自报与 `LIST_TIMEOUT_MS`（30s）同档的搜索预算。此前若不报，`libraryService` 会取 `TIMEOUT_SEARCH_MS`（5s），经 `resolveSearchTimeoutMs(preset)` 量化后再被 `SEARCH_BUDGET_MAX_MS=30_000` 钳制，最终在慢目录上表现为 **4,982 / 4,999 ms** 就 abort，而服务端仍在写入 371 KB 的 `207 Multi-Status` 响应。

适配器的三层补偿方式如下：

1. **`searchTimeoutMs = LIST_TIMEOUT_MS`（≈30s）**  
   类属性让 `libraryService` 的两处取值都拿到 30s 档：
   - `baseMs = extTimeoutMs ?? adapter.searchTimeoutMs ?? TIMEOUT_SEARCH_MS`；
   - `budgetMs = resolveSearchTimeoutMs(baseMs, preset)`，同时受 `fast/patient` 倍率和全局上限约束；
   - 探活不调用它，否则 30s 会吃掉 AC-15 的探测窗口。

2. **`propfind` 显式传 `timeoutMs`**  
   `propfind(source, path, depth, signal, timeoutMs)` 把 `timeoutMs` 透传到 `httpClient.request`；注释明确指出 `undefined` 时 http 客户端按“未显式传值”处理，探测窗口照样收窄。

3. **`walk()` 递归调用时必须再次传 `LIST_TIMEOUT_MS`**  
   这是本次补丁的关键遗漏修复。`walk` 只做 O(1) 过滤，但其内部立即调用 `this.propfind(source, dir.path, 1, signal, LIST_TIMEOUT_MS)`：只有显式传入时，每一层递归才脱离 httpClient 默认的 10s 限制；外层把搜索预算抬到 30s 并不够，中间层的 10s 才是更先触发的瓶颈。

```mermaid
flowchart TD
    SearchCall["adapter.search(params)"] --> Walk["walk(root, signal, depthLeft=3)"]
    Walk --> Propfind1["propfind(root, ..., LIST_TIMEOUT_MS)"]
    Propfind1 --> Filter["过滤非自身条目"]
    Filter --> DepthCheck{"depthLeft > 0 ?"}
    DepthCheck -->|否| ReturnAll["返回聚合结果"]
    DepthCheck -->|是| LoopDirs["遍历每个目录"]
    LoopDirs --> Recurse["walk(dir.path, depthLeft-1)"]
    Recurse --> Propfind2["propfind(dir.path, ..., LIST_TIMEOUT_MS)"]
    Propfind2 --> Merge["合并子项并忽略失败分支"]
    Merge --> LoopDirs
    SearchCall --> Budget["libraryService.searchOneSource"]
    Budget --> BaseMs["baseMs = searchTimeoutMs ?? TIMEOUT_SEARCH_MS"]
    BaseMs --> BudgetMs["budgetMs = resolveSearchTimeoutMs(baseMs, preset)"]
    WithDetail["withDetailBudget(adapter, source, params)"] --> DetailBudget["budgetMs = resolveSearchTimeoutMs(searchTimeoutMs ?? 5s)"]
    BudgetMs --> GlobalCap["裁剪到 SEARCH_BUDGET_MAX_MS"]
    DetailBudget --> GlobalCap
    GlobalCap --> ExtOverride["source.ext.timeout 仍可优先收紧"]
```

**图示来源**
- [src/sources/webdav/WebDavAdapter.ts:146-152](file://src/sources/webdav/WebDavAdapter.ts#L146-L152)
- [src/sources/webdav/WebDavAdapter.ts:305-327](file://src/sources/webdav/WebDavAdapter.ts#L305-L327)
- [src/sources/webdav/WebDavAdapter.ts:407-431](file://src/sources/webdav/WebDavAdapter.ts#L407-L431)
- [src/services/libraryService.ts:474-480](file://src/services/libraryService.ts#L474-L480)
- [src/services/libraryService.ts:683-694](file://src/services/libraryService.ts#L683-L694)

| 组件 | 责任 |
|---|---|
| `WebDavAdapter.searchTimeoutMs` | 对外声明 30s 档，驱动 `baseMs` 与 `withDetailBudget` 一起提升 |
| `WebDavAdapter.LIST_TIMEOUT_MS` | 列目录/搜索/详情/`walk` 内部统一的基准超时 |
| `WebDavAdapter.propfind` | 透传 `timeoutMs`，使 http 客户端不使用 10s 默认 |
| `WebDavAdapter.walk` | 递归展开目录树，必须在每层 `propfind` 显式传 `LIST_TIMEOUT_MS` |
| `libraryService.baseMs` | 综合 `source.ext.timeout`、`adapter.searchTimeoutMs`、`TIMEOUT_SEARCH_MS` |
| `libraryService.withDetailBudget` | 以同一字段决定详情链路的预算档位 |
| `SEARCH_BUDGET_MAX_MS` | 全局天花板，`fast/patient` 与“耐心”档都不突破 |

### D2 资源头分派：WebDAV 直接复用 `playbackHeaders`
WebDAV 详情页的海报、文件夹图、banner 与 fanart 都是 `GET` 静态资源，而非播放器直接使用的播放地址。浏览器 `<img>` 或某些原生图片加载无法拿到 `PlaybackSource.headers`，从而导致两次 `GET /TV/poster.jpg` 都变成 `auth:"absent"`，服务端返回 401，图片宽度为 0。

D2 为此新增 `resourceHeaders(source)`，直接返回 `this.playbackHeaders(source)`；`authedPosterService` 会在检测到适配器实现该方法后：
1. 调用 `adapter.resourceHeaders(source)` 取出 Basic Auth 或自定义 token；
2. 通过 `httpClient.request({ responseType: 'blob' })` 重新加载图片字节；
3. 调用 `URL.createObjectURL` 生成 `blob:` 地址，塞给 `<img src>`；
4. 按 URL 缓存 blob，直到 LRU 淘汰才撤销，避免每张海报只刷新一次就丢失渲染；
5. 任何失败不抛异常，直接退回普通 URL，由 `<img>` 的错误分支展示兜底名称。

```mermaid
sequenceDiagram
    participant Detail as "详情页海报"
    participant Poster as "authedPosterService"
    participant Adapter as "WebDavAdapter"
    participant WebDAV as "WebDAV server"

    Detail->>Poster: "objectUrlOf(sourceId, posterUrl)"
    Poster->>Poster: "needsHeaders ? 是："
    Poster->>Adapter: "resourceHeaders(source)"
    Adapter-->>Poster: "playbackHeaders()，含 Basic / token"
    Poster->>WebDAV: "GET posterUrl (headers=blob 下载)"
    WebDAV-->>Poster: "图片字节"
    Poster-->>Detail: "blob:http://.../poster"
```

**图示来源**
- [src/sources/webdav/WebDavAdapter.ts:307-313](file://src/sources/webdav/WebDavAdapter.ts#L307-L313)
- [src/services/authedPosterService.ts:1-159](file://src/services/authedPosterService.ts#L1-L159)

| 组件 | 变更事实 |
|---|---|
| `WebDavAdapter.resourceHeaders` | 直接复用 `playbackHeaders`，Basic Auth 或自定义 token 都会返回 |
| `authedPosterService.objectUrlOf` | 对已登记的鉴权源进行字节加载并生成 `blob:` 地址 |
| `authedPosterService.needsHeaders` | 同步判据，仅返回 true 时需要走带头取图的流程 |
| `authedPosterService.trackSources` | 首次读源后检查适配器是否有 `resourceHeaders`，再把启用源登记进 `authedSources` |
| AList | 也声明 `resourceHeaders`，但返回的是 `authHeaders`，语义上是“可能需要 token”占位，不代表所有直链都必须带鉴权头 |

**章节来源**
- [src/sources/webdav/WebDavAdapter.ts](file://src/sources/webdav/WebDavAdapter.ts)
- [src/services/authedPosterService.ts](file://src/services/authedPosterService.ts)

## Jellyfin 源

### 协议特点
Jellyfin 适配器调用 Jellyfin 的 REST API：
- 认证使用 `api_key` 或 `MediaBrowser Token`，以及 `userId`；
- 分类来自 `/Users/{userId}/Views`，每个媒体库是一个分类；
- 浏览 `/Users/{userId}/Items`，支持按 `ParentId` 限库；
- 详情使用 `Ids={id}` 拉取媒体项；
- 剧集聚集调用 `/Shows/{seriesId}/Episodes` 获取剧集；
- 播放解析先走 `MediaSources.Path`/`DirectStreamUrl`，其次转码链接，最后兜底 `/Videos/{id}/stream`；
- 返回播放源时注入 `X-Emby-Token` 等头。

Jellyfin 未实现 `resourceHeaders`，因此 `authedPosterService` 不会把它登记为需要静态资源头像的源，也不会主动走 blob 二次下载直链。

### 配置字段

| 字段 | 位置 | 说明 |
|---|---|---|
| `baseUrl` | 必填 | Jellyfin 服务器地址 |
| `ext.apiKey` | 必填之一 | 替代 `auth.token` 的 API Key |
| `auth.token` | 可选之一 | 同样可传 Jellyfin API Key |
| `ext.userId` | 必填之一 | 替代 `auth.username` 的用户 ID |
| `auth.username` | 可选之一 | 当未配置 `ext.userId` 时回退为用户名 |
| `pathPrefix` | 可选 | 通用路径前缀；Jellyfin 主要用 `ext.userId` 和 `parentId` |

### 认证流程
适配器明确断言 `apiKey` 和 `userId` 不可为空，失败时抛出“缺少 Jellyfin API Key”或“缺少 Jellyfin 用户 ID”。调用时会同时传入两个 Header：
- `Authorization: MediaBrowser Token="..."`
- `X-Emby-Token`

这是 Jellyfin/Emby 生态常用双头约定。

```mermaid
sequenceDiagram
    participant UI as "用户界面"
    participant Adapter as "JellyfinAdapter"
    participant API as "Jellyfin API"

    UI->>Adapter: "列出分类"
    Adapter->>API: "GET /Users/{userId}/Views?api_key=..."
    API-->>Adapter: "Views[]"
    Adapter-->>UI: "分类列表"

    UI->>Adapter: "浏览条目"
    Adapter->>API: "GET /Users/{userId}/Items"
    API-->>Adapter: "Items[]"
    Adapter-->>UI: "媒体列表"

    UI->>Adapter: "播放第 N 集"
    Adapter->>API: "GET /Items/{id}/PlaybackInfo"
    API-->>Adapter: "MediaSources"
    Adapter-->>UI: "URL + Headers"
```

**章节来源**
- [src/sources/jellyfin/JellyfinAdapter.ts](file://src/sources/jellyfin/JellyfinAdapter.ts)

### 列表与详情解析
- 分类：空视图列表时回退“全部”；
- 浏览：支持递归、包含电影/剧集/视频/剧集集，并按名称排序；
- 搜索：使用 `SearchTerm` 检索；
- 详情：电影为单集，电视剧需再查 Episodes；
- 播放：优先级为 `DirectStreamUrl` > `Path` > `TranscodingUrl` > `/Videos/{id}/stream`；
- 封面与背景图：通过 `/Items/{id}/Images/Primary` 和 `/Backdrop` 带 tag 请求。

```mermaid
classDiagram
    class BaseAdapter {
        <<abstract>>
    }
    class JellyfinAdapter {
        +type
        +probe(source) ProbeResult
        +listCategories(source) Category[]
        +browse(params) PageResult~MediaItem~
        +search(params) MediaItem[]
        +getDetail(params) MediaDetail
        +resolvePlayUrl(params) PlaybackSource
        -getItemById(source, id, apiKey, userId, signal) JellyfinItem
        -toItem(source, item) MediaItem
        -toEpisode(source, mediaId, lineId, item) Episode
    }
    BaseAdapter <|-- JellyfinAdapter
```

**章节来源**
- [src/sources/jellyfin/JellyfinAdapter.ts](file://src/sources/jellyfin/JellyfinAdapter.ts)

### 性能特征
- 详情打开电影仅一次 Items 查询；
- 打开电视剧时需要额外一次 `/Shows/{id}/Episodes`；
- 播放解析可能涉及 PlaybackInfo 和进一步媒体源选择；
- 重试次数设为 0，因为更上层的探测和健康检查已承担超时与重试；
- 大型媒体库的分页加载比一次性扫描更快。

## 下载附件：字幕后置处理与 FR-64

这一节的重点不是列表与详情解析，而是“视频已经完成下载之后”的字幕与封面后置处理：它是 Demo、Alist、WebDAV、Jellyfin 四者都能复用的统一行为，也是 FR-64 字幕随片下载能力的执行中心。

### 触发时机
视频任务在 `downloading → completed` 状态迁移后，队列派发层调用 `downloadAttachments(task, input)`，随后才发出下载完成通知和片头/片尾校准。也就是说，**视频本体完成在前，附件在后**。`completedAt` 已由下载引擎落库，附件失败不会被捕获成任务级失败，只会留下日志和“未下载”的后续提示。

附件参数中最重要的两串信息是：
- `pendingSubtitleUrls`：下载前由上游计算出的待下载字幕 URL，每项含 `url`、`lang`、`format`；
- `pendingCoverUrl`：待下载封面 URL。

这两个字段创建任务时写在 `CreateDownloadInput` 上，落库后变为 `task.pendingSubtitleUrls` 和 `task.pendingCoverUrl`；附件完成后，实际写入磁盘的路径被汇总到 `task.subtitlePaths`，封面路径写入 `task.coverPath`。

### `downloadAttachments` 的流程
1. 初始化进程内 `subtitlePaths: Array<{ path, lang, format }>`；
2. 若存在 `input.subtitleUrls`，先发射 `postprocess(stage:'subtitles', state:'start')`；
3. 逐个调用 `downloadSubtitle(url, lang, format, task, headers)`，成功则加入 `subtitlePaths`，失败仅记警告日志；
4. 若存在 `input.coverUrl`，调用 `downloadCover(url, task, headers)`，失败同样忽略；
5. 可选预取弹幕（`danmakuService.prefetch(title, year, episodeNumber)`），失败忽略；
6. 若至少有一个 subtitlePath 或 coverPath，则重新读入库并更新 `subtitlePaths`、`coverPath`、`updatedAt`；
7. 如果期望下载过字幕，则用 `(expectedSubtitles - subtitlePaths.length)` 计算 `failedCount`，上报最终状态：
   - `failedCount === 0` → `state: 'done'`；
   - `failedCount > 0` → `state: 'progress'`，`reason: 'missing-N'`，`progress: 成功数 / 期望数`；
   - 所有期望项都失败时返回 `state: 'failed'`。

这个状态机是“视频保持 completed，字幕阶段失败隔离”的具体体现。字幕失败不会影响任务的 `status`、`integrity` 或回放可用性，只改变 `postprocess` 展示。

```mermaid
flowchart TD
    Completed["任务 status=completed"] --> Start["downloadAttachments(task, input)"]
    Start --> Expected{"期望字幕数 > 0？"}
    Expected -->|是| EmitStart["postprocess subtitles start"]
    Expected -->|否| MaybeCover["进入封面阶段"]
    EmitStart --> ForEach["逐个 downloadSubtitle"]
    ForEach --> EachOk{"单条成功？"}
    EachOk -->|是| Collect["加入 subtitlePaths"]
    EachOk -->|否| Warn["logger.warn，忽略"]
    Collect --> Cover{"有封面？"}
    Warn --> Cover
    Cover -->|是| DownloadCover["downloadCover"]
    Cover -->|否| Save{"有 subtitlePath 或 cover？"}
    DownloadCover --> Save
    Save --> UpdateRepo["更新 task.subtitlePaths / coverPath"]
    UpdateRepo --> Final{"期望字幕 > 0？"}
    Final -->|是| Report["report done / progress / failed，reason=missing-N"]
    Final -->|否| Done(["完成"])
    Report --> Done
```

**图示来源**
- [src/services/downloadService.ts:2323-2389](file://src/services/downloadService.ts#L2323-L2389)

### 任务重建时用 `localSubtitlesOf` 恢复轨
`localSubtitlesOf(task)` 是 FR-64 的核心挂载函数，它的职责是**从持久化的 `task.subtitlePaths` 重建 `SubtitleTrack[]`**，而不是再次联网下载。

关键行为：
- 读取 `task.subtitlePaths ?? []`，无条目直接返回空数组；
- 先处理“上一集遗留 ObjectURL”：若 `lastSubtitleTaskId !== task.id`，先回收上一任务的全部 ObjectURL，再设置新的活跃任务 ID；
- 同一任务重新挂载（重进播放页或重试）也会先 `revokeLocalSubtitleUrls(task.id)`，防止 cache 里保留两组 URL；
- sink 为 `filesystem` 时，使用 `toPlayableUrl(entry.path)`；
- 其他 sink 时通过 `readBlob(entry.path)` 读 Blob；size 为 0 或无法读取则跳过该项；
- 成功读取时调用 `URL.createObjectURL(blob)`，记录到进程内的 `subtitleUrlCache[taskId]`，并在切集或任务销毁后按 ID 释放；
- 生成的轨道 `id` 固定为 `downloaded:${taskId}:${lang}`，`bindingKey` 与之相同；`label` 通过 `LANG_LABELS[lang.toLowerCase()] ?? lang.toUpperCase()` 加 `（已下载）` 后缀；
- 所有失败走 `catch` 并用 `logger.warn` 记录 `taskId/lang/error`，不中断其余轨道；
- 返回的每条轨道都有 `source: 'downloaded'`，因此播放器可按源区分已下载字幕与在线字幕。

| 组件 | 行为 |
|---|---|
| `lastSubtitleTaskId` | 跟踪最近一次成功生成 ObjectURL 的任务，换集即回收 |
| `subtitleUrlCache` | `taskId → string[]`，集中保存该任务的 blob URL，统一 `revokeObjectURL` |
| `revokeLocalSubtitleUrls(taskId?)` | 按指定 taskId 或全部 key 撤销并删除缓存；taskId 为空时清空全部 |
| `localSubtitlesOf` | 以 `source='downloaded'` 返回轨道，失败隔离，ObjectURL 随换集回收 |
| 轨道 ID 设计 | `downloaded:${task.id}:${entry.lang}`，按任务与语言共同稳定 |

```mermaid
sequenceDiagram
    participant Player as "播放器/SubtitleManager"
    participant Loader as "localSubtitlesOf"
    participant Repo as "downloadRepo"
    participant Fs as "文件系统 / readBlob"
    participant Cache as "subtitleUrlCache"

    Player->>Loader: "根据 task.subtitlePaths 构建轨道"
    Loader->>Loader: "若 lastSubtitleTaskId != task.id，revoke 旧地址"
    Loader->>Repo: "task.subtitlePaths"
    loop 每个 entry
        Loader->>Fs: "toPlayableUrl 或 readBlob"
        Fs-->>Loader: "path 或 Blob"
        alt sink 不是 filesystem
            Loader->>Cache: "URL.createObjectURL(blob) 并加入 taskId 缓存"
        end
        Loader-->>Player: "SubtitleTrack { source: 'downloaded' }"
    end
    Player->>Loader: "切换下一集"
    Loader->>Cache: "revokeLocalSubtitleUrls(lastSubtitleTaskId)"
```

**图示来源**
- [src/services/downloadService.ts:695-740](file://src/services/downloadService.ts#L695-L740)

### 删除任务时同步清理字幕封面
下载删除路径会遍历 `task.subtitlePaths ?? []`，逐项清理字幕文件；封面通过 `task.coverPath` 同步删除，失败时计入残留计数。Web 侧 Blob 路径走 `blobRepo`；原生侧走 `deleteFile`。由于 `localSubtitlesOf` 已经为 ObjectURL 建立了 `taskId → urls` 映射，清理时也确保不再悬垂引用。

| 事件 | 清理对象 | 失败行为 |
|---|---|---|
| `remove(id)` | `task.filePath`、`task.blobKey`、`task.subtitlePaths[].path`、`task.coverPath` | 逐项 catch，不阻断删除主体 |
| 换集挂载 | 上一任务的 ObjectURL | 静默 `revokeObjectURL` |
| 任务重建 | 当前任务旧 ObjectURL | 先清再重建，避免一组 cache 挂两组 URL |

**章节来源**
- [src/services/downloadService.ts:677-740](file://src/services/downloadService.ts#L677-L740)
- [src/services/downloadService.ts:1429-1451](file://src/services/downloadService.ts#L1429-L1451)
- [src/types/index.ts:773](file://src/types/index.ts#L773)

### 下载失败隔离与 watchDog 的配合
由于附件阶段属于“视频已经 complete 之后的边车工作”，看门狗在收到 `postprocess` 阶段登记之前，仍可能认为一个长时间没有 byte 增长的 downloader 是停滞任务；因此真正的转封装/字幕阶段通过 `downloadPhaseRegistry` 登记 `postprocess`，让 `isInTrackedPostProcess` 排除普通停滞判定。字幕阶段的 `deadlineMs` 同样受后端超时报障约束，不会让卡死的 postprocess 长期占用队列槽位。

| 环节 | 发生位置 | 失败影响 |
|---|---|---|
| `queue.onStatus` 触发附件 | 任务刚完成 | 附件失败不抛到任务状态 |
| `downloadAttachments` | 逐个下载字幕、封面 | 单条失败仅 warn |
| `subtitlePaths` 写库 | 附件完成后 | 缺失字幕不会清除已完成视频 |
| `localSubtitlesOf` | 播放页重建轨道 | 单轨失败隔离，其余轨仍可用 |
| ObjectURL 生命周期 | 换集/任务销毁 | 统一按 taskId 回收 |
| watchDog | `isInTrackedPostProcess` | 不在 postprocess 登记时间内误判传输停滞 |

**章节来源**
- [src/services/downloadService.ts:520-545](file://src/services/downloadService.ts#L520-L545)
- [src/services/downloadService.ts:2323-2540](file://src/services/downloadService.ts#L2323-L2540)

## 媒体工具插件路径能力与安全约束

`MediaToolPlugin` 是 Android 侧的薄适配层，承担参数校验、路径安全、串行调度、取消注册与事件推送；真正的转封装、抽帧和 TS 自检扫描由 `MediaRemuxer`、抽帧器和检测线程完成。其中 `resolveInData(File root, String relativePath)` 是本页新增需要重点记录的路径解析能力。

### 设计目标
该方法的用途是把 Android `Directory.Data` 内的媒体文件路径统一为 `File`，供以下原生流程使用：
- 转封装 `remuxMp4`；
- 抽帧预览 `seekFrame` / `extractFrames`；
- TS 自检扫描；
- 续播帧、选集胶片墙与存量转封装恢复。

真实运行时，原生下载桥会把属于 `getFilesDir()` 的视频导出为 **绝对路径**，并把值填入 `task.filePath`；随后这些路径可能被前端回传给 `MediaToolPlugin`。旧实现只接受相对路径，于是这类真机直链任务会一律报 `absolute-path`。因此 `resolveInData` 不是纯正则白名单，而是“安全归一化”入口。

### `resolveInData` 处理步骤

1. **去空白**：对输入执行 `trim()`，空串立即拒绝，错误信息为 `empty-path`；
2. **削数据根前缀**：使用常量正则 `^(?:file://)?/data/(?:user/[^/]+|data)/[^/]+/files/` 把常见 Android 数据目录绝对前缀去掉，再去空白；
   - 能匹配的形式包括 `/data/user/0/.../files/...`、`/data/data/.../files/...`，以及带 `file://` 前缀的等价形式；
   - 该步只处理“本机应用私有目录下的绝对路径”，不会放宽任意绝对路径权限；
3. **二次空串拦截**：削完前缀后仍为空（例如输入仅为 `.../files/` 的根目录），拒绝并报错 `empty-path`；
4. **拒绝其他绝对路径**：仍以 `/`、反斜杠或 Windows 盘符开头的字符串都被拒绝，错误信息为 `absolute-path`；
   - 典型被测用例包括 `/sdcard/TVBox/a.mp4`、`\server\share/a.mp4`、`C:/Users/x/a.mp4`；
5. **拒绝路径穿越**：以 `/` 或 `\` 分割段后，任何一段恰好为 `..` 都会拒绝，错误信息为 `path-traversal`；
6. **规范路径后做 canonical 越界检查**：新建 `new File(root, value)` 后，用 `getCanonicalPath()` 比较根目录和目标路径，确保目标是 `root` 的子路径；
   - canonical 越界抛出 `IllegalArgumentException("path-escape")`；
   - 解析异常抛出 `IllegalArgumentException("path-invalid")`；
7. **最终返回 `File`**：如果全部检查通过，返回相对或已在 `Directory.Data` 下归一化的目标文件。

### 安全约束总结

| 输入类别 | 判定方式 | 返回结果 | 失败错误信息 |
|---|---|---|---|
| 空串、仅空白 | 修剪后判空 | 拒绝 | `empty-path` |
| 仅数据根目录前缀 | 削前缀后判空 | 拒绝 | `empty-path` |
| 本机应用的 data/files 下绝对路径 | 匹配常量前缀并削掉 | 落回 `root` 下的相对路径 | 无 |
| `/data/user/.../files/`、`/data/data/.../files/`、`file:///data/.../files/` | 同一正则四种形态 | 指向同一个数据文件 | 无 |
| SD card、UNC、Windows 盘符等外部绝对路径 | 开头 `/`、`\` 或 `[A-Z]:` | 拒绝 | `absolute-path` |
| 含 `..` 段 | 分段检查 | 拒绝 | `path-traversal` |
| canonical 越出 data 目录 | canonical 比较 | 拒绝 | `path-escape` |
| 无法解析 canonical | IO 异常捕获 | 拒绝 | `path-invalid` |
| 普通相对路径，如 `downloads/media-1/ep-1.mp4` | 正常拼接与 canonical 校验 | 返回 `root/downloads/media-1/ep-1.mp4` | 无 |

```mermaid
flowchart TD
    Input["relativePath"] --> Trim["trim() 去空白"]
    Trim --> EmptyCheck{"是否为空？"}
    EmptyCheck -->|是| RejectEmpty["拒绝：empty-path"]
    EmptyCheck -->|否| StripRoot["削掉 (?:file://)?/data/(?:user|data)/.../files/ 前缀"]
    StripRoot --> ReTrim["再次 trim()"]
    ReTrim --> PostEmptyCheck{"是否仍为空？"}
    PostEmptyCheck -->|是| RejectEmpty2["拒绝：empty-path"]
    PostEmptyCheck -->|否| AbsoluteCheck{"以 / 或 \\ 或 X: 开头？"}
    AbsoluteCheck -->|是| RejectAbs["拒绝：absolute-path"]
    AbsoluteCheck -->|否| Segments["按 [/\\] 切段"]
    Segments --> DotDotCheck{"是否存在 .. 段？"}
    DotDotCheck -->|是| RejectTraversal["拒绝：path-traversal"]
    DotDotCheck -->|否| CanonicalCheck["root+value 做 canonical 越界检查"]
    CanonicalCheck --> Escaped{"越界？"}
    Escaped -->|是| RejectEscape["拒绝：path-escape"]
    Escaped -->|否| IoError{"canonical 解析失败？"}
    IoError -->|是| RejectInvalid["拒绝：path-invalid"]
    IoError -->|否| Return["返回 target File"]
```

**图示来源**
- [android/app/src/main/java/com/qoder/cinema/MediaToolPlugin.java:920-971](file://android/app/src/main/java/com/qoder/cinema/MediaToolPlugin.java#L920-L971)

### `resolveProbeDir` 的差异
`resolveProbeDir` 与 `resolveInData` 都用于探测路径，但语义不同：
- `resolveInData` 要求输入本身落在 `Directory.Data` 安全范围内；
- `resolveProbeDir` 先以 `context.getFilesDir()` 为根拼接 `relPath`，再通过 canonical 比对确认不越界；如果目标不存在，则回退为整个 `getFilesDir()`。
这意味着：对于 `getStorageInfo` 等探测接口，传入非法或不存在的相对路径并不会直接让应用崩溃，而是回落到数据目录根，然后再调用 `StatFs(probe.getAbsolutePath())`。这与转封装等强制落库路径的严格拒绝策略不能混为一谈。

```mermaid
flowchart TD
    ProbeInput["relPath"] --> NullCheck{"是否为空或纯空白？"}
    NullCheck -->|是| UseFilesDir["返回 getFilesDir()"]
    NullCheck -->|否| ProbeCandidate["拼接 filesDir + relPath"]
    ProbeCandidate --> Canonical["canonicalPath.startsWith(filesDir)"]
    Canonical -->|否| UseFilesDir
    Canonical -->|是| ExistsCheck{"target 存在？"}
    ExistsCheck -->|是| ProbeTarget["返回 target"]
    ExistsCheck -->|否| UseFilesDir
```

**图示来源**
- [android/app/src/main/java/com/qoder/cinema/MediaToolPlugin.java:203-220](file://android/app/src/main/java/com/qoder/cinema/MediaToolPlugin.java#L203-L220)

### `MediaToolPathTest` 验证范围
测试文件明确标注这是对 §B12 的 `resolveInData` 路径口径验证，覆盖三类事实：
1. **相对路径正常解析**：`downloads/media-1/ep-1.mp4` 应解析为 `root/downloads/media-1/ep-1.mp4`；
2. **真机上出现的四种 data/files 绝对形态等价**：
   - `/data/user/0/com.qoder.cinema/files/...`
   - `/data/user/10/com.qoder.cinema/files/...`
   - `/data/data/com.qoder.cinema/files/...`
   - `file:///data/user/0/com.qoder.cinema/files/...`
   以上都应被削掉前缀后回归到同一个相对目标；
3. **安全边界不被放松**：
   - 外接绝对路径 → `absolute-path`；
   - 空串、仅空白、数据根目录本身 → `empty-path`；
   - `downloads/../../escape.mp4`、`..` → `path-traversal`。

测试断言只关注错误消息字符串，不假设 `IllegalArgumentException` 的详细堆栈；恢复方向应是确认输入确实位于应用私有 data 目录，且不包含 `..`、外部盘符、共享目录或完整根目录路径。

```mermaid
graph LR
    Relative["相对路径\ndownloads/..."] --> OK["通过"]
    DataAbs["data/files 下绝对路径"] --> Strip["削前缀后通过"]
    Foreign["/sdcard 等外部绝对路径"] --> ABS["拒绝：absolute-path"]
    Empty["空串或纯空白"] --> EMPTY["拒绝：empty-path"]
    RootOnly["仅 data/files/ 根"] --> EMPTY2["拒绝：empty-path"]
    Escape["包含 .. 段"] --> TRAVERSE["拒绝：path-traversal"]
```

**图示来源**
- [android/app/src/test/java/com/qoder/cinema/MediaToolPathTest.java:1-87](file://android/app/src/test/java/com/qoder/cinema/MediaToolPathTest.java#L1-L87)
- [android/app/src/main/java/com/qoder/cinema/MediaToolPlugin.java:920-971](file://android/app/src/main/java/com/qoder/cinema/MediaToolPlugin.java#L920-L971)

### 与内置源的关联
Demo、Alist、WebDAV、Jellyfin 这三个前端源并不直接调用 `resolveInData`；该方法属于原生媒体后处理能力，主要服务于已经下载到 `Directory.Data` 下的本地视频产物。文档保留这一小节的原因有三：
1. WebDAV 和 Alist 的直链视频往往最终由下载引擎落入应用私有 storage，后续转封装、抽帧和续播帧都可能回到同一套原生路径校验；
2. B4 的本地 NFO 机制和海报绝对化处理发生在浏览器侧；原生路径校验解决的是“浏览器拿到的是本机绝对路径，而后端又要求只能访问 data 目录”这一安全问题；
3. 用户遇到“选集胶片墙失败、进度条预览抛 `absolute-path`、TS 复检中断”时，不应只修改前端适配逻辑，还需要确认原始 `filePath` 是否落在本机 data 目录下，是否已经被错误地写成了 `/sdcard/...` 或 Windows 路径。

## v8 本地 NFO 元数据修正（B4）

新增的 B4 能力让 Alist 与 WebDAV 这两个“文件系统式媒体源”也能使用类似 Kodi/NasCenter 习惯的 `tvshow.nfo` / `movie.nfo`，在不改变原始文件名顺序的前提下修正剧集自然序、补齐详情字段、并改进同名海报选择。两个适配器共用 `@/sources/mapping/localMetadata.ts` 的纯函数：`parseLocalNfo`、`findNfoFileName`、`shouldReadNfo`、`orderVideoEntries`、`pickPosterEntry`、`episodeTitleFromMeta`。

### 触发条件
B4 不是在每次播放或 browse 时盲目下载 nfo，而是分两层判断：
1. **候选名判断**：`findNfoFileName` 会在目录资源列表中忽略大小写寻找 `*.nfo`，如果不是 `tvshow.nfo` 或 `movie.nfo` 根名，直接跳过；
2. **大小与权限判断**：`shouldReadNfo` 要求文件大小不大于 `MAX_NFO_BYTES`（256 KB），否则视为可能被改写为二进制的大文件；
3. **只有两个条件都命中**，WebDAV 才会用 `httpClient.request` 对文件 url 发起一次 GET，AList 则调用 `/api/fs/raw?path=...`。

这意味着如果当前目录没有候选 nfo，详情页不会额外产生一次 nfo 读取；如果 nfo 超出 256 KB、返回 404、权限不足或解析异常，都会被捕获并降级为“没有本地元数据”，原始文件名、目录名和直链行为保持不变。

```mermaid
flowchart TD
    DirRes["目录资源列表"] --> FindNfo["findNfoFileName 匹配 tvshow.nfo / movie.nfo"]
    FindNfo --> NoNfo{"找到候选？"}
    NoNfo -->|否| Skip["零额外请求，使用目录名/文件名"]
    NoNfo -->|是| SizeCheck{"size ≤ 256 KB？"}
    SizeCheck -->|否| Skip
    SizeCheck -->|是| FetchNfo["B4：最多发起 1 次 GET"]
    FetchNfo --> NfoOk{"解析成功？"}
    NfoOk -->|是| Meta["title/year/plot/episodeMeta 生效"]
    NfoOk -->|否| Fallback["降级为无本地元数据"]
    Meta --> Order["orderVideoEntries 修正自然序"]
    Fallback --> Order
    Order --> Title["episodeTitleFromMeta 匹配分集标题"]
    Title --> Posters["pickPosterEntry：同名图 → poster/folder/cover/banner/fanart → 第一张"]
    Posters --> Detail["填充 MediaDetail.title/description/year"]
```

**章节来源**
- [src/sources/webdav/WebDavAdapter.ts](file://src/sources/webdav/WebDavAdapter.ts)
- [src/sources/alist/AlistAdapter.ts](file://src/sources/alist/AlistAdapter.ts)
- [src/sources/mapping/localMetadata.ts](file://src/sources/mapping/localMetadata.ts)
- [tests/sources/localMetadata.spec.ts](file://tests/sources/localMetadata.spec.ts)

### 字段修正范围
| 来源 | 写入的位置 | 行为 |
|---|---|---|
| `title` | `MediaDetail.item.title` | 如果解析成功，目录使用 nfo 片名；单视频使用归一化文件名 |
| `year` | `MediaDetail.item.year` | 来自 nfo 的 `year`，失败时为 null |
| `description` | `MediaDetail.item.description` | 来自 `tvshow.plot`，不存在则为 null |
| 剧集标题 | `Episode[].title` | `episodeTitleFromMeta` 优先按文件名片段或文件名 key 匹配，其次按 position，否则回退文件名 |
| 自然序 | `orderVideoEntries` 结果 | `SxxEyy`、`[SxExy]`、“第N集”等集中号优先，花絮如 `0.预告` 落到尾部 |
| 海报 | `MediaDetail.item.posterUrl` | `pickPosterEntry` 从图片集合中选择同名图，再回退 `poster`/`folder`/`cover`/`banner`/`fanart`，最后取第一张 |

### WebDAV 的实现要点
- `readNfoMeta` 先从 propfind 返回列表中提取 `tvshow.nfo` / `movie.nfo`，不会重新做一次搜索；
- 使用 `NFO_TIMEOUT_MS = 4000` 毫秒和 `retries: 0` 读取，避免因缓慢或无法 GET 的 NFO 阻塞详情页面；
- 404 或异常 catch 后直接返回 `null`，详情照常返回，只是少一份元数据；
- `getDetail` 与 `resolvePlayUrl` 都调用同一份 `orderVideoEntries`，并把 episodeId 表达为 `(mediaId, lineId, index+1)`，确保详情显示的集序号与播放路径对齐；
- B4 只在 `getDetail` 中读取 nfo，`resolvePlayUrl` 不再重复读取；
- 海报选择使用 `meta?.title ?? folderName ?? title` 作为候选名，再应用统一优先级；如果没有同名图片或备选图片，则使用 fallback。

```mermaid
sequenceDiagram
    participant Client as "客户端"
    participant WD as "WebDavAdapter.getDetail"
    participant DA as "WebDAV server"

    Client->>WD: "sourceItemId 为目录"
    WD->>DA: "PROPFIND Depth:1"
    DA-->>WD: "目录资源"
    WD->>WD: "findNfoFileName + shouldReadNfo"
    alt 有候选 nfo 且大小 ≤ 256 KB
        WD->>DA: "GET 文件 url（4 s、重试 0）"
        DA-->>WD: "NFO XML"
        WD->>WD: "parseLocalNfo"
    else 无候选/nfo 过大/不可读
        WD->>WD: "meta = null"
    end
    WD->>WD: "orderVideoEntries / pickPosterEntry"
    WD-->>Client: "MediaDetail"
```

**章节来源**
- [src/sources/webdav/WebDavAdapter.ts](file://src/sources/webdav/WebDavAdapter.ts)

### Alist 的实现要点
- `resolvePathEntries` 是详情与取址共同调用的内部方法，先解析是否为视频路径或目录；目录视频集通过 `orderVideoEntries` 重排；
- B4 的 `readNfoMeta` 只在列表里已有候选 nfo 且 `size ≤ MAX_NFO_BYTES` 时调用 `/api/fs/raw`；
- 海报选择先把 `thumb` 非空的图片过滤出来，再用 `pickPosterEntry(images.filter(...), [meta.title|null, segment])`，把有效候选图排在前面，避免空缩略图挡住真实图；
- AList 原 `thumb` 是站内相对路径，适配器用 `toAbsoluteUrl(base, thumb)` 或 `thumbnailOf` 转换为基础域名下的绝对地址，防止 App 中裂图；
- 字幕获取不在详情阶段完成，而是在 `resolvePlayUrl` 中逐个调用 `/api/fs/get` 解析直链；字幕失败不阻断播放，符合 FR-19；
- 测试用例确认了 `0.预告.mp4` 混入剧集时不会顶替真实 S01E01，以及 AList 目录海报在 `thumb` 为相对路径时被正确绝对化。

## 设置页添加与连接测试流程

### 新增源步骤
1. 打开设置页的源管理入口；
2. 选择新增源，填写名称、类型、`baseUrl`；
3. 如需认证，填写 `auth.mode`、`username`/`password`、`token`；
4. Alist/WebDAV/Jellyfin 还需填写对应 `ext` 字段；
5. 点击“测试连接”，观察延迟和提示；
6. 保存后返回源列表，可进行健康检查。

该页面逻辑说明：测试连接不会自动落库；未保存的表单值也会被测试连接使用。在线状态下才会执行真实探测；离线会直接拒绝并提示网络不可用。

```mermaid
flowchart TD
    Open["打开 SourceFormView"] --> Fill["填写 baseUrl/type/auth/ext"]
    Fill --> Test["点击测试连接"]
    Test --> Offline{"是否离线"}
    Offline -->|是| Deny["显示网络不可用"]
    Offline -->|否| TryConnect["调用 store.testConnection"]
    TryConnect --> Latency["显示延迟和状态消息"]
    Latency --> Save["点击保存"]
    Save --> Redirect["跳转源列表"]
```

**章节来源**
- [src/views/SourceFormView.vue](file://src/views/SourceFormView.vue)
- [src/services/sourceService.ts](file://src/services/sourceService.ts)

### 各源必填字段的简明要求

| 源 | 设置页最低必填 |
|---|---|
| Demo | 名称、类型 demo |
| Alist | 名称、类型 alist、`baseUrl`，然后至少一个有效 token 或正确 root |
| WebDAV | 名称、类型 webdav、`baseUrl`，Basic Auth 或 token |
| Jellyfin | 名称、类型 jellyfin、`baseUrl`，`apiKey` 和 `userId` |

## HTTP 错误码与跨域问题

### 常见 HTTP 状态与表现
| 状态码 | 典型原因 | 建议排查 |
|---|---|---|
| 400 | 请求参数非法、API 参数缺失 | 检查 AList login/body、Jellyfin Query；确认 baseUrl 与 pathPrefix |
| 401 | 认证失败 | AList token 过期；WebDAV Basic Auth 用户名密码错误；Jellyfin api_key 无效 |
| 403 | 权限不足或禁止 IP | 检查 AList 目录权限、WebDAV 用户组、Jellyfin 用户角色 |
| 404 | 地址错误、根路径不存在、媒体项不存在 | 核对 `ext.root`、Jellyfin `userId`、WebDAV path；WebDAV 目录末尾斜杠由 `collectionPathOf` 统一处理 |
| 405 | 方法不允许，例如不支持 PROPFIND | WebDAV 服务端不支持 WebDAV；Nginx 反向代理未启用 |
| 429 | 请求过于频繁 | 减少并发，清理 token 缓存后再测 |
| 500 | 后端异常 | 查看服务端日志 |
| 503 | 服务暂不可用 | 重启媒体服务，重试连接测试 |
| 超时 | 服务端响应慢或网络阻塞 | Alist/WebDAV/Jellyfin 探测窗口默认较长，但仍可能因内网 NAS 唤醒慢而超时 |

### CORS/跨域问题
CORS 不是普通浏览器 Cookie 会话的问题，而是**浏览器同源策略下的跨站点请求拦截**。其表现通常是控制台出现类似“Access-Control-Allow-Origin”的错误，并且 `fetch` 完全失败，而不是单纯返回 401/404。

解决思路：
1. **在媒体服务器上允许本机或域名跨域访问**；
   - AList：在配置文件启用 CROS 相关选项；
   - WebDAV/Nginx：返回 `Access-Control-Allow-Origin`、`Access-Control-Allow-Methods`、`Access-Control-Allow-Headers`；
   - Jellyfin：在设置中启用 Web API 跨域；
2. **通过本地代理或反向代理绕过跨域**；
   - 应用层可使用本项目提供的本地代理插件，把远端 URL 改写成本地地址；
3. **移动端环境差异**：
   - 原生 Android/iOS 可能绕过浏览器同源策略，但仍可能受服务端防火墙、企业网关或证书信任链限制；
   - WebView 环境更容易触发严格 CORS。

不要误把“服务端返回 401 认证失败”当成“CORS 失败”：前者是鉴权问题，后者是浏览器网络策略问题。

```mermaid
flowchart TD
    App["应用发起请求"] --> Browser["浏览器同源策略"]
    Browser --> SameOrigin{"同源？"}
    SameOrigin -->|是| ProxyNoCORS["正常访问媒体服务器"]
    SameOrigin -->|否| Preflight["预检 OPTIONS 请求"]
    Preflight --> Allowed{"服务器允许跨域？"}
    Allowed -->|是| ActualRequest["发送实际请求"]
    Allowed -->|否| Block["浏览器阻止请求"]
    ActualRequest --> Success["播放或列表成功"]
    Block --> Debug["检查 Access-Control-Allow-Origin"]
```

## 适用场景与性能影响

### 四者适用场景对照

| 源 | 适用场景 | 优势 | 局限性 |
|---|---|---|---|
| Demo | 离线演示、自动化测试、首次启动快速跑通完整体验 | 零依赖、稳定、秒级返回 | 无真实媒体内容 |
| Alist | 挂载的网盘或 NAS 文件直链，配合 AList 统一管理 | 天然分目录即分类；支持多种后端驱动；B4 可补 nfo 元数据和海报 | 依赖 AList 部署；大目录扫描较慢；thumb 需绝对化后才能显示；资源头由占位 `resourceHeaders` 返回，依赖当前登录态 |
| WebDAV | 支持标准 WebDAV 的自建服务器、NAS 或云盘 | 标准协议、通用性强；可直接播放直链；B4 支持 nfo 集序修正；已实现 `resourceHeaders` 供海报等服务复用 | XML 兼容性差的服务端容易出问题；无媒体元数据语义；NFO 不能大于 256 KB 且必须可 GET；严格服务端要求目录 URL 尾部恰有一个斜杠 |
| Jellyfin | 自建媒体库，需要剧集结构、封面、评分、转码能力 | 结构化媒体元数据、播放策略丰富 | 依赖 Jellyfin 服务；转码消耗 CPU；需配置 api_key 与 userId；不提供 `resourceHeaders`，不走 blob 直链海报 |

### 媒体库显示方式
- Demo：每条种子可有多线路和多集，适合展示多种画质和播放引擎组合；
- Alist：目录视为合集，目录内视频按名称排序组成剧集；单视频视为单集；B4 下可通过 nfo 修正标题、年份、简介和集标题，并把花絮移到最后；
- WebDAV：目录内的视频形成剧集；自动寻找同名字幕；B4 下通过 nfo 和同级图片修正海报优先级；
- Jellyfin：电影/视频为一集，电视剧按 `IndexNumber` 拆集；媒体信息更丰富。

### 性能影响
- Demo：内存+本地数组，最轻量；
- Alist：根目录越大，探测和搜索代价越高；token 缓存降低登录开销；B4 在详情阶段最多一次 `/api/fs/raw` 读 nfo，播放阶段不再重复读取；`resourceHeaders` 可能在海报加载时触发登录或换 token，因此服务会缓存 header flight；本批未调整 `searchTimeoutMs`，搜索与详情预算仍受 `TIMEOUT_SEARCH_MS=5s` 与 10s 默认.httpClient 限制，属于待对齐项；
- WebDAV：每次目录遍历都需要一次 PROPFIND；递归搜索可能多个目录依次请求；`collectionPathOf` 已在 O(1) 层面对路径归一化，避免错误 404；B4 在详情阶段最多一次 GET 读 nfo，且对失败 404 或无权限进行静默降级；`searchTimeoutMs=LIST_TIMEOUT_MS≈30s` 已生效，但 `walk()` 递归也必须继续显式传 `LIST_TIMEOUT_MS` 才能真的脱离 httpClient 默认 10s，全局限额仍为 `SEARCH_BUDGET_MAX_MS=30_000`；
- Jellyfin：详情可能需要两次网络请求；播放解析还可能触发流式回退逻辑；
- 下载附件：附件阶段挂在 `completed → prior completed` 分支后执行，单条字幕失败不中断视频任务，`localSubtitlesOf` 在播放重建轨道时按 `source='downloaded'` 恢复 `downloaded:taskId:lang` 轨，ObjectURL 随换集统一回收；
- MediaToolPlugin：路径校验为 O(n) 字符串处理加 canonical 检查；转封装串行 1 个任务，抽帧与 TS 自检独立低优先级线程。

**章节来源**
- [src/sources/demo/DemoAdapter.ts](file://src/sources/demo/DemoAdapter.ts)
- [src/sources/alist/AlistAdapter.ts](file://src/sources/alist/AlistAdapter.ts)
- [src/sources/webdav/WebDavAdapter.ts](file://src/sources/webdav/WebDavAdapter.ts)
- [src/sources/jellyfin/JellyfinAdapter.ts](file://src/sources/jellyfin/JellyfinAdapter.ts)
- [src/services/authedPosterService.ts](file://src/services/authedPosterService.ts)
- [src/services/downloadService.ts](file://src/services/downloadService.ts)
- [src/sources/mapping/localMetadata.ts](file://src/sources/mapping/localMetadata.ts)
- [android/app/src/main/java/com/qoder/cinema/MediaToolPlugin.java](file://android/app/src/main/java/com/qoder/cinema/MediaToolPlugin.java)

## 调试指南

### 日志输出
- 源连接与健康检测由 `sourceService` 管理，并在不同源类型上使用差异化探测窗口；
- Alist/WebDAV/Jellyfin 属于自建媒体服务类，探测窗口更长，以避免误判内网缓慢设备为不可用；
- Demo 源不经过网络探测窗口，因为它不发送真实网络请求；
- WebDAV 备份客户端和服务侧探测都会记录警告日志；
- 失败时多数适配器抛出结构化应用错误，如“不存在”“无可播放地址”“缺少配置项”；
- B4 的 nfo 读取失败是有意设计为降级而非中断流程：读不到 nfo 或 nfo 大于 256 KB 时，详情仍返回，只是标题、年份、描述和分集名回退到默认规则；
- `MediaToolPlugin` 会对转封装拒绝、路径校验失败、任务取消和后处理计数等关键路径写告警日志，并把 JS 侧异常包装成 `{ ok:false, code, reason }`，不直接把 Java 异常栈暴露给前端。

关键参考：
- 源服务探测窗口和并发限制；
- WebDAV XML 解析失败的兜底行为；
- Jellyfin 播放地址回退链；
- AList/B4 nfo 通过 `MAX_NFO_BYTES` 和 4 秒超时保护详情加载；
- `MediaToolPlugin.resolveInData` 的 `empty-path` / `absolute-path` / `path-traversal` / `path-escape` / `path-invalid` 五种错误信息；
- WebDAV 的 `collectionPathOf`、`propfind(timeoutMs)` 和 `playbackHeaders`；
- WebDAV 的 `searchTimeoutMs=LIST_TIMEOUT_MS≈30s` 与 `walk()` 递归中的显式超时传播；
- `libraryService.baseMs` 与 `withDetailBudget(budgetMs)` 的消费点；
- `authedPosterService` 的 `trackSources` / `needsHeaders` / `objectUrlOf` / `cachedCount` / `clear`；
- `downloadAttachments` 的 `subtitles:start/progress/done/failed` 与 `reason=missing-N`；
- `localSubtitlesOf` 的 `downloaded:taskId:lang` 轨道、ObjectURL 缓存与换集回收。

```mermaid
flowchart TD
    Failure["适配层或原生插件抛出错误"] --> Layer{"失败层次"}
    Layer -->|前端源| HttpLayer["HTTP 客户端/超时/CORS"]
    Layer -->|认证| AuthLayer["token/basicAuth/apiKey"]
    Layer -->|协议| ProtoLayer["JSON/XML/API 结构不符"]
    Layer -->|业务| BizLayer["不存在/无播放地址/缺少配置"]
    Layer -->|B4| NfoLayer["nfo 未命中/超限/404/解析失败"]
    Layer -->|下载附件| AttachLayer["downloadAttachments stage=subtitles"]
    Layer -->|轨道重建| LocalLayer["localSubtitlesOf / ObjectURL 回收"]
    Layer -->|原生路径| PathLayer["resolveInData 安全校验"]
    Layer -->|静态资源鉴权| BlobLayer["resourceHeaders / authedPosterService"]
    Layer -->|预算| BudgetLayer["searchTimeoutMs / withDetailBudget / walk 超时传播"]
    HttpLayer --> FixHttp["检查 CORS、DNS、代理、端口"]
    AuthLayer --> FixAuth["刷新 token/检查 BasicAuth 字段"]
    ProtoLayer --> FixProto["抓包查看真实响应体"]
    BizLayer --> FixBiz["核对 itemId/url/剧集编号"]
    NfoLayer --> FixNfo["检查是否存在候选 nfo、size ≤ 256 KB、可读"]
    AttachLayer --> FixAttach["检查 expected 字幕数、reason=missing-N、视频仍 completed"]
    LocalLayer --> FixLocal["检查 taskId/lang 轨道是否重建、换集后 ObjectURL 是否回收"]
    PathLayer --> FixPath["确认 input/output 在 Directory.Data 内且不含 .."]
    BlobLayer --> FixBlob["检查 adapter.resourceHeaders 是否登记、URL 是否 blob 已失效"]
    BudgetLayer --> FixBudget["检查 searchTimeoutMs、withDetailBudget、walk 递归是否传 LIST_TIMEOUT_MS"]
```

**章节来源**
- [src/services/sourceService.ts](file://src/services/sourceService.ts)
- [src/services/libraryService.ts](file://src/services/libraryService.ts)
- [src/services/downloadService.ts](file://src/services/downloadService.ts)
- [src/sources/webdav/WebDavAdapter.ts](file://src/sources/webdav/WebDavAdapter.ts)
- [src/sources/alist/AlistAdapter.ts](file://src/sources/alist/AlistAdapter.ts)
- [android/app/src/main/java/com/qoder/cinema/MediaToolPlugin.java](file://android/app/src/main/java/com/qoder/cinema/MediaToolPlugin.java)
- [src/services/authedPosterService.ts](file://src/services/authedPosterService.ts)

### 抓包要点
1. **连接测试阶段**：关注首次 `login`、`/fs/list`、`PROPFIND`、`/Users/{id}/Views` 等请求；
2. **分类阶段**：确认根路径是否返回期望的子目录或媒体库；
3. **详情页阶段**：
   - AList：`raw_url`/`url`、`/api/fs/raw` 的 nfo 读取；
   - WebDAV：PROPFIND 结果、`tvshow.nfo` / `movie.nfo` 的 GET；
   - Jellyfin：`MediaSources`；
4. **播放阶段**：确认最终 URL 是否可达，Headers 是否携带鉴权；
5. **海报阶段**：
   - WebDAV：若详情页海报由 `authedPosterService` 接管，应看到一次带 Basic/Auth token 的字节请求和一个 `blob:` URL；
   - AList：若海报需要 token，应看到 `/p/...` 或缩略图地址附带必要 head；
   - Jellyfin：通常不需要 blob 直链海报；
6. **搜索/目录阶段**：
   - WebDAV：关注 `Depth:1` 的 PROPFIND 及其 `timeoutMs` 是否达到 30s，递归 `walk` 每一层是否都收到 `LIST_TIMEOUT_MS`；
   - Alist：关注 `flatten` 的 `/api/fs/list` 调用链是否还在 httpClient 默认的 10s 下运行；
7. **错误响应体**：AList 返回 JSON，WebDAV 可能返回 HTML/CSS/JS 页面，Jellyfin 返回结构化 JSON；

抓包时尤其要注意：
- 是否为 `OPTIONS` 预检请求，以及响应是否允许后续 GET/HEAD 或 PROPFIND；
- 响应体是 HTML 而非 JSON/XML，通常表示反向代理未正确路由；
- WebDAV 返回的不是 `207 Multi-Status`，可能是 200 HTML 或 405/500；
- Jellyfin 返回 `401 Unauthorized`，可能是 token 无效、userId 错误或不支持该用户；
- 若 AList 海报裂图，重点检查 `thumb` 是否是 `/p/...` 形式的相对路径，应用层是否将其绝对化为 `{baseUrl}/p/...`；
- 若 WebDAV 详情页标题、年份、简介为空，但目录仍可浏览，很可能 B4 的 nfo 未被命中，或被 256 KB 上限、404 或权限拒绝降级；
- 若 WebDAV 详情页海报 401，重点看 `authedPosterService` 是否登记了该源、是否调用了 `resourceHeaders` 以及返回头是否为空；
- 若 WebDAV 搜索在慢目录上约 5s 提前 abort，先确认 `adapter.searchTimeoutMs` 是否生效、`walk` 是否把 `LIST_TIMEOUT_MS` 传入每一层 `propfind`；
- 若播放本地视频时前端报原生路径错误，重点检查 `filePath` 是否为直链任务产生的 `getFilesDir()` 绝对路径，而不是外部存储路径；
- 若已完成下载的视频看不到“中文（已下载）”字幕，检查 `task.subtitlePaths` 是否为 null、`localSubtitlesOf` 对应的 `downloaded:taskId:lang` 是否重建成功，以及 ObjectURL 是否在被换集回收后仍被引用。

### 失败断言位置和恢复步骤

| 环节 | 断言位置 | 常见原因 | 恢复步骤 |
|---|---|---|---|
| 连接测试 | `BaseAdapter.assertEnabled` / `sourceService.probeWithinTimeout` | 禁用源、网络不可用、超时 | 开启源、切换网络、等待 NAS 或媒体服务唤醒 |
| Alist 分类 | `AlistAdapter.listCategories` | token 失效、root 不存在 | 重新登录或更正 `ext.root` |
| Alist 搜索 | `AlistAdapter.flatten` | 仍未传搜索预算，仍在 10s 内失败 | 待后续对齐 `searchTimeoutMs` 并在 `flatten` 递归显式传超时 |
| Alist 播放 | `AlistAdapter.resolvePlayUrl` | 获取不到直链字段 | 检查 AList 后端直链配置 |
| Alist 海报裂图 | `thumbnailOf` | `thumb` 为相对路径 | 确认 `toAbsoluteUrl` 已应用；检查 baseUrl |
| Alist 资源头不确定 | `AlistAdapter.resourceHeaders` | token 尚未换出或会话失效 | 刷新 token 后重开详情页海报 |
| WebDAV 列表 | `WebDavAdapter.propfind` / XML 解析逻辑 | 不支持 WebDAV、XML 命名空间异常 | 确认服务支持 PROPFIND |
| WebDAV 目录 404 | `WebDavAdapter.collectionPathOf` | 旧路径拼接出空段 `/TV//` | 升级实现，使用 `collectionPathOf` 折叠尾斜杠 |
| WebDAV 搜索超时 | `WebDavAdapter.walk` + `propfind` | 未显式传 `LIST_TIMEOUT_MS`，仍落 10s | 确保递归调用始终传入 `LIST_TIMEOUT_MS` |
| WebDAV 详情超时 | `libraryService.withDetailBudget` | `searchTimeoutMs` 未上报或超 30s 全局上限 | 确认属性生效，必要时通过 `source.ext.timeout` 显式收紧 |
| WebDAV 播放 | `WebDavAdapter.resolvePlayUrl` | 找不到对应剧集文件或字幕 | 检查文件名、排序和字幕名称 |
| WebDAV 海报 401 | `WebDavAdapter.resourceHeaders` | 未登记或未携带 BasicAuth/token | 确认 `authedPosterService.trackSources` 已登记启用的 WebDAV 源 |
| WebDAV nfo 未生效 | `WebDavAdapter.readNfoMeta` | 无候选 nfo、size > 256 KB、404、权限拒绝 | 上传正确的 `tvshow.nfo`，大小小于 256 KB，并允许 GET |
| Jellyfin 详情 | `JellyfinAdapter.getDetail` | `userId` 或 `apiKey` 错误 | 重新获取 api_key 与 userId |
| Jellyfin 播放 | `JellyfinAdapter.resolvePlayUrl` | 无 `MediaSources` | 检查转码/直连配置和用户权限 |
| 字幕未随片下载 | `downloadAttachments(stage:'subtitles')` | URL 为空、源 404、网络 CORS、期望数与实际数不一致 | 检查 `input.subtitleUrls`、`task.subtitlePaths`、日志 warn 与 `reason=missing-N` |
| 下载完成仍报字幕失败 | `postprocess: { stage:'subtitles', reason:'missing-N' }` | 部分或全部字幕下载失败 | 对比 `expectedSubtitles` 与 `subtitlePaths.length`，失败隔离不会重置视频 `completed` |
| 播放见不到已下载字幕 | `localSubtitlesOf` / `subtitleUrlCache` | `subtitlePaths=null`、Blob 为空、ObjectURL 已被换集回收 | 确认任务已落库 `subtitlePaths`，并检查 `downloaded:taskId:lang` 轨道 |
| 切集后字幕串台 | `localSubtitlesOf` 首行换集回收 | 上一集 ObjectURL 未被回收 | 确认 `lastSubtitleTaskId !== task.id` 时调用了 `revokeLocalSubtitleUrls` |
| B4 集序混乱 | `orderVideoEntries` / `episodeTitleFromMeta` | 文件名未携带 SxxExy，或未提供 nfo | 规范文件名或使用 nfo 指定季集号 |
| MediaToolPlugin 路径失败 | `resolveInData` | 空路径、外部绝对路径、`..`、canonical 越界 | 确认 input/output 是 `Directory.Data` 下相对路径，且不越界；真机上 data 绝对路径应被削前缀后解析 |
| MediaToolPlugin 探测路径 | `resolveProbeDir` | 探测参数非法或不存在的相对路径 | 确认 `getStorageInfo` 的 `path` 合理，或回退到 `getFilesDir()` |
| 下载页一直显示“后处理中” | `downloadPhaseRegistry` + watchdog | `beginPhase('postprocess')` 超时仍未注销 | 检查原生超时 + 宽限是否触发、watchdog 是否回落普通停滞判定 |

**章节来源**
- [src/sources/alist/AlistAdapter.ts](file://src/sources/alist/AlistAdapter.ts)
- [src/sources/webdav/WebDavAdapter.ts](file://src/sources/webdav/WebDavAdapter.ts)
- [src/sources/jellyfin/JellyfinAdapter.ts](file://src/sources/jellyfin/JellyfinAdapter.ts)
- [src/services/sourceService.ts](file://src/services/sourceService.ts)
- [src/services/libraryService.ts](file://src/services/libraryService.ts)
- [src/services/downloadService.ts](file://src/services/downloadService.ts)
- [src/services/authedPosterService.ts](file://src/services/authedPosterService.ts)
- [src/sources/mapping/localMetadata.ts](file://src/sources/mapping/localMetadata.ts)
- [android/app/src/main/java/com/qoder/cinema/MediaToolPlugin.java](file://android/app/src/main/java/com/qoder/cinema/MediaToolPlugin.java)
- [android/app/src/test/java/com/qoder/cinema/MediaToolPathTest.java](file://android/app/src/test/java/com/qoder/cinema/MediaToolPathTest.java)

## 结论
Demo、Alist、WebDAV、Jellyfin 四个内置源共同构建了从离线演示到真实媒体库的连续能力面：
- Demo 用于验证 UI 和播放管线；
- Alist 适用于已部署 AList 的网盘或 NAS 文件直链管理；
- WebDAV 适用于标准协议的文件目录浏览与直链播放；
- Jellyfin 适用于已有元数据和剧集结构的自建媒体库。

它们的共性是统一适配器契约与错误表达，差异体现在认证方式、远端协议和对媒体结构的假设上。自 v8 起，Alist 与 WebDAV 通过 B4 把常见的本地 NFO 元数据纳入详情阶段：在列表里发现候选 `tvshow.nfo` / `movie.nfo` 时最多读取一次（≤ 256 KB、4 秒超时、失败降级），从而修正自然序、补全年份/简介、改善同名海报选择，并让 `0.预告` 之类的花絮不再挤占真实第 1 集的位置；Alist 的 `thumb` 也被统一绝对化，避免海报裂图。

本次更新在既有的源适配说明基础上，重点补充了下载完成后的字幕后置处理：`downloadAttachments` 在视频 `completed` 之后单独下载字幕与封面，失败仅记日志；完成或失败时通过 `postprocess(stage:'subtitles', state:'done'|'progress'|'failed', reason:'missing-N')` 上报结果，视频任务状态不受影响；`localSubtitlesOf` 用 `task.subtitlePaths` 重建 `source='downloaded'` 轨道，ObjectURL 按 `downloaded:taskId:lang` 建立并随换集由 `revokeLocalSubtitleUrls(taskId)` 回收；删除任务时同步清理字幕路径与封面路径，Web 侧由 blobRepo 释放。

此外，WebDAV 目录 URL 不再随机补 `/`，而是由 `collectionPathOf` 折叠重复段与尾部斜杠，避免严格服务端返回 404，从而恢复分集、NFO、海报整条链路；`WebDavAdapter.searchTimeoutMs` 已设为 `LIST_TIMEOUT_MS≈30s`，驱动 `libraryService.baseMs` 从 `TIMEOUT_SEARCH_MS=5s` 切换到 30s 档，并使 `withDetailBudget` 读取同一字段，把详情侧链路连带抬到列目录档；同时 `walk()` 递归调用 `propfind` 显式传 `LIST_TIMEOUT_MS`，避免外层预算抬高被 httpClient 默认 10s 截断，全局天花板仍为 `SEARCH_BUDGET_MAX_MS=30_000`，用户可通过 `source.ext.timeout` 优先收紧；WebDAV 新增 `resourceHeaders` 直接复用 `playbackHeaders`，并由 `authedPosterService` 在详情页对需要鉴权的静态图片进行 blob URL 重取；AList 也声明了 `resourceHeaders` 占位，体现异步 token 场景下由适配器决定是否返回鉴权头。

Android 原生侧的 `MediaToolPlugin.resolveInData` 提供了对应的路径安全能力：它既接受真机上由下载桥生成的 `getFilesDir()` 绝对路径，也接受相对路径，但会严格拒绝外部绝对路径、空串、`..` 和 canonical 越界路径。这使得前端媒体库与原生抽取、转封装、TS 自检之间既能共享真实本地文件，又不会因为浏览器或直链产生的不同路径写法而突破应用私有数据目录的安全边界。

实践中应优先从“设置页测试连接”入手，观察分类是否能正确展开；若失败，再区分网络层、跨域层、认证层、协议层、业务层、B4 nfo 层、下载附件层、轨道重建层、静态资源鉴权层、搜索预算分配层与原生路径层逐一排查。对于 WebDAV，务必确认 `searchTimeoutMs` 生效、`walk()` 每层 `propfind` 都传了 `LIST_TIMEOUT_MS`、`collectionPathOf` 不再产生空段，并理解 30s 是全局限额而非无限放行。对于 Alist，由于本批未调整 `searchTimeoutMs`，若遇到搜索或详情在 5s/10s 档提前 abort，应按“同源成立但未改”的思路跟进：对齐 `searchTimeoutMs` 的同时，补齐 `flatten` 递归处的显式超时传播。对于已完成下载任务，应从 `postprocess` 的 `stage='subtitles'`、`reason='missing-N'`、`task.subtitlePaths`、`localSubtitlesOf` 的 `downloaded:taskId:lang` 与 ObjectURL 回收四条线诊断，而不是把字幕失败解释为任务级失败。对于大型媒体库，合理理解分页、递归搜索、NFO 降级、播放解析回退、`collectionPathOf` 路径归一化、`resourceHeaders` 分派、搜索预算档位、下载附件失败隔离与 `MediaToolPlugin` 的安全路径校验，可以避免把慢服务器、可恢复失败或直链路径形态差异误判为源不可用。