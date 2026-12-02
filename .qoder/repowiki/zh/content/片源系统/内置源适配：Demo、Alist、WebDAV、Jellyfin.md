# 内置源适配：Demo、Alist、WebDAV、Jellyfin

<cite>
**本文引用的文件清单**   
- [WebDavAdapter.ts](file://src/sources/webdav/WebDavAdapter.ts)
- [xmlParser.ts](file://src/sources/webdav/xmlParser.ts)
- [AlistAdapter.ts](file://src/sources/alist/AlistAdapter.ts)
- [Alist 类型定义](file://src/sources/alist/types.ts)
- [localMetadata.ts](file://src/sources/mapping/localMetadata.ts)
- [localMetadata 测试](file://tests/sources/localMetadata.spec.ts)
- [DemoAdapter.ts](file://src/sources/demo/DemoAdapter.ts)
- [JellyfinAdapter.ts](file://src/sources/jellyfin/JellyfinAdapter.ts)
- [webdavService.ts](file://src/services/webdavService.ts)
- [sourceService.ts](file://src/services/sourceService.ts)
- [SourceFormView.vue](file://src/views/SourceFormView.vue)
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
9. [v8 本地 NFO 元数据修正（B4）](#v8-本地-nfo-元数据修正b4)
10. [设置页添加与连接测试流程](#设置页添加与连接测试流程)
11. [HTTP 错误码与跨域问题](#http-错误码与跨域问题)
12. [适用场景与性能影响](#适用场景与性能影响)
13. [调试指南](#调试指南)
14. [结论](#结论)

## 引言
本文面向已经了解基础“媒体库来源”概念的用户和开发者，聚焦 Demo、Alist、WebDAV、Jellyfin 四个内置源的实现细节。每个源均从协议特点、配置键、认证方式、分类/列表/详情/播放解析逻辑出发，说明它们如何映射到 `BaseAdapter` 和 `SourceAdapter` 契约，并给出添加配置、常见问题排查、CORS 解决方案以及适用场景建议。

自 v8 起，Alist 与 WebDAV 在列表阶段已支持读取本地 `tvshow.nfo` / `movie.nfo`，在命中候选名时补充片名、简介、年份、季集号和剧集标题，并对同名海报路径做绝对化修复。本节之后统一以 B4 作为该能力的章节标识。

## 项目结构定位
本仓库的媒体来源能力位于 `src/sources`，四个目标源分别位于：
- `src/sources/demo/DemoAdapter.ts`：离线示例数据源；
- `src/sources/alist/AlistAdapter.ts`：基于 AList HTTP API；
- `src/sources/webdav/WebDavAdapter.ts`：基于 WebDAV PROPFIND；
- `src/sources/jellyfin/JellyfinAdapter.ts`：基于 Jellyfin Items / PlaybackInfo API。

这些适配器都继承自 `BaseAdapter`（`src/sources/base/BaseAdapter.ts`），并通过统一的数据结构与 `SourceAdapter` 契约向外暴露分类、浏览、搜索、详情、播放地址解析等能力。WebDAV 的 XML 解析由独立模块处理：`src/sources/webdav/xmlParser.ts`。用户操作入口集中在 `src/views/SourceFormView.vue`，源服务负责校验、CRUD 与探测超时策略：`src/services/sourceService.ts`。

```mermaid
graph TB
    UI["设置页表单<br/>SourceFormView.vue"] --> Service["源服务<br/>sourceService.ts"]
    Service --> Registry["源注册表<br/>sources/registry.ts"]
    Registry --> Adapter["适配器实例<br/>Demo / Alist / WebDAV / Jellyfin"]
    Adapter --> HttpClient["底层 HTTP 客户端<br/>base/httpClient.ts"]
    Adapter --> Normalize["标题/类型格式化<br/>base/normalize.ts"]
    AlistNfo["AList NFO/B4"] --> LocalMeta["本地 NFO 解析<br/>mapping/localMetadata.ts"]
    WebDavNfo["WebDAV NFO/B4"] --> LocalMeta
    WebDAV["WebDAV 适配器"] --> Xml["PROPFIND XML 解析<br/>webdav/xmlParser.ts"]
```

**图示来源**
- [SourceFormView.vue:1-260](file://src/views/SourceFormView.vue#L1-L260)
- [sourceService.ts:1-200](file://src/services/sourceService.ts#L1-L200)
- [WebDavAdapter.ts:1-120](file://src/sources/webdav/WebDavAdapter.ts#L1-L120)
- [AlistAdapter.ts:1-80](file://src/sources/alist/AlistAdapter.ts#L1-L80)
- [localMetadata.ts:1-30](file://src/sources/mapping/localMetadata.ts#L1-L30)
- [xmlParser.ts:1-80](file://src/sources/webdav/xmlParser.ts#L1-L80)

**章节来源**
- [SourceFormView.vue:1-260](file://src/views/SourceFormView.vue#L1-L260)
- [sourceService.ts:1-200](file://src/services/sourceService.ts#L1-L200)
- [WebDavAdapter.ts:1-120](file://src/sources/webdav/WebDavAdapter.ts#L1-L120)
- [AlistAdapter.ts:1-80](file://src/sources/alist/AlistAdapter.ts#L1-L80)
- [xmlParser.ts:1-152](file://src/sources/webdav/xmlParser.ts#L1-L152)

## 通用契约与 SourceAdapter
所有内置适配器都遵循以下行为模式：
- 通过 `type` 声明源类型；
- 提供 `probe`，用于健康检查和连接探测；
- 提供 `listCategories`，将远程分类映射为 `Category`；
- 提供 `browse`，分页返回 `MediaItem[]`；
- 可选提供 `search`，按关键字筛选结果；
- 提供 `getDetail`，生成 `MediaDetail`，包含剧集列表和线路信息；
- 提供 `resolvePlayUrl`，将抽象 `lineId` + `episodeId` 解析为播放器可消费的 `PlaybackSource`。

核心契约职责是：**让上层媒体库只认识统一的条目、剧集、线路和播放源对象**，而不关心具体是本地视频、AList 直链还是 Jellyfin 流。

| 接口 | 职责 | 输入关键点 | 输出关键点 |
|---|---|---|---|
| `probe` | 测试源是否可用 | `source`、可选信号 | `itemCount`，反映根路径可访问的资源规模 |
| `listCategories` | 返回顶层分类 | `source`、可选信号 | 固定分类 `全部` 或远端分类数组 |
| `browse` | 分页浏览资源 | `categoryId`、过滤条件、页码、页大小 | `PageResult<MediaItem>` |
| `search` | 关键词匹配 | 关键词、最大条数 | `MediaItem[]` |
| `getDetail` | 获取媒体详情 | 媒体标识 | `MediaDetail{ item, lines, episodes }` |
| `resolvePlayUrl` | 解析实际播放地址 | 媒体标识、线路号、剧集号 | `PlaybackSource` |

**章节来源**
- [DemoAdapter.ts:1-60](file://src/sources/demo/DemoAdapter.ts#L1-L60)
- [AlistAdapter.ts:1-60](file://src/sources/alist/AlistAdapter.ts#L1-L60)
- [JellyfinAdapter.ts:1-50](file://src/sources/jellyfin/JellyfinAdapter.ts#L1-L50)
- [WebDavAdapter.ts:1-60](file://src/sources/webdav/WebDavAdapter.ts#L1-L60)

## 协议特性与配置字段总览

| 源 | 协议特点 | 必填字段 | 认证字段 | `baseUrl` 含义 | `auth`/`ext` 关键键 |
|---|---|---|---|---|---|
| Demo | 不依赖网络，使用内置种子数据和静态地址 | 无 | 无 | 可为空 | 无需额外扩展 |
| Alist | 登录取 token，再 `/api/fs/list`、`/api/fs/get` | `baseUrl` | token 优先；回退用户名密码 | AList 服务器 API 基地址 | `token`、`root`、`username`、`password` |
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

**图示来源**
- [sourceService.ts:90-180](file://src/services/sourceService.ts#L90-L180)
- [AlistAdapter.ts:1-80](file://src/sources/alist/AlistAdapter.ts#L1-L80)
- [WebDavAdapter.ts:60-120](file://src/sources/webdav/WebDavAdapter.ts#L60-L120)
- [JellyfinAdapter.ts:80-150](file://src/sources/jellyfin/JellyfinAdapter.ts#L80-L150)

**章节来源**
- [sourceService.ts:90-180](file://src/services/sourceService.ts#L90-L180)
- [AlistAdapter.ts:1-80](file://src/sources/alist/AlistAdapter.ts#L1-L80)
- [JellyfinAdapter.ts:80-150](file://src/sources/jellyfin/JellyfinAdapter.ts#L80-L150)
- [WebDavAdapter.ts:60-120](file://src/sources/webdav/WebDavAdapter.ts#L60-L120)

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

**图示来源**
- [DemoAdapter.ts:1-80](file://src/sources/demo/DemoAdapter.ts#L1-L80)
- [DemoAdapter.ts:81-192](file://src/sources/demo/DemoAdapter.ts#L81-L192)

### 调试要点
- 失败断言：找不到媒体时抛出“不存在”错误；播放地址缺失时抛出“无可播放地址”；
- 日志：Demo 层本身没有网络请求日志，问题通常出现在上层渲染或播放器；
- 恢复步骤：检查 `sourceItemId` 是否与演示数据一致，检查线路索引与剧集编号是否正确对应。

**章节来源**
- [DemoAdapter.ts:1-192](file://src/sources/demo/DemoAdapter.ts#L1-L192)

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

**图示来源**
- [AlistAdapter.ts:1-120](file://src/sources/alist/AlistAdapter.ts#L1-L120)
- [alist 类型定义:1-62](file://src/sources/alist/types.ts#L1-L62)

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

**图示来源**
- [AlistAdapter.ts:1-120](file://src/sources/alist/AlistAdapter.ts#L1-L120)
- [AlistAdapter.ts:120-200](file://src/sources/alist/AlistAdapter.ts#L120-L200)
- [alist 类型定义:1-62](file://src/sources/alist/types.ts#L1-L62)

### 性能特征
- token 缓存减少重复登录开销；
- 根目录较大时 `flatten` 会多次请求；搜索深度限制为 3；
- 列表分页由前端控制，服务端总记录数用于判断是否还有下一页；
- 视频直链由 AList `/api/fs/get` 返回，不经过中转代理；
- B4 仅在列表存在候选 nfo 且小于 MAX_NFO_BYTES 时才发起一次 GET 读取，其他情况零额外网络请求；nfo 失败直接降级为无本地元数据。

**章节来源**
- [AlistAdapter.ts:1-503](file://src/sources/alist/AlistAdapter.ts#L1-L503)
- [AlistAdapter.ts:200-452](file://src/sources/alist/AlistAdapter.ts#L200-L452)
- [AlistAdapter.ts:400-503](file://src/sources/alist/AlistAdapter.ts#L400-L503)
- [alist 类型定义:1-62](file://src/sources/alist/types.ts#L1-L62)
- [localMetadata.ts:20-30](file://src/sources/mapping/localMetadata.ts#L20-L30)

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

**图示来源**
- [WebDavAdapter.ts:201-280](file://src/sources/webdav/WebDavAdapter.ts#L201-L280)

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

**图示来源**
- [WebDavAdapter.ts:80-200](file://src/sources/webdav/WebDavAdapter.ts#L80-L200)
- [WebDavAdapter.ts:281-357](file://src/sources/webdav/WebDavAdapter.ts#L281-L357)
- [xmlParser.ts:1-152](file://src/sources/webdav/xmlParser.ts#L1-L152)
- [localMetadata.ts:20-88](file://src/sources/mapping/localMetadata.ts#L20-L88)

### XML 解析健壮性
`parseWebDavXml` 专门处理：
- 空响应或非 XML 返回空数组；
- 支持 `D:response` 和无前缀 `response`；
- 支持 `propstat` 中状态为 200 的片段；
- 支持 `resourcetype/collection` 及末尾 `/` 判定目录；
- 解码 `href` 并排除请求根自身条目。

此外，备份功能的 WebDAV 客户端服务也实现了独立的正则解析逻辑，并针对命名空间前缀变化做了容错——这一点说明该项目对 WebDAV 实现的碎片化保持谨慎态度。

**章节来源**
- [WebDavAdapter.ts:1-405](file://src/sources/webdav/WebDavAdapter.ts#L1-L405)
- [xmlParser.ts:1-152](file://src/sources/webdav/xmlParser.ts#L1-L152)
- [webdavService.ts:1-200](file://src/services/webdavService.ts#L1-L200)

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

**图示来源**
- [JellyfinAdapter.ts:1-120](file://src/sources/jellyfin/JellyfinAdapter.ts#L1-L120)
- [JellyfinAdapter.ts:200-428](file://src/sources/jellyfin/JellyfinAdapter.ts#L200-L428)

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

**图示来源**
- [JellyfinAdapter.ts:1-50](file://src/sources/jellyfin/JellyfinAdapter.ts#L1-L50)
- [JellyfinAdapter.ts:200-428](file://src/sources/jellyfin/JellyfinAdapter.ts#L200-L428)

### 性能特征
- 详情打开电影仅一次 Items 查询；
- 打开电视剧时需要额外一次 `/Shows/{id}/Episodes`；
- 播放解析可能涉及 PlaybackInfo 和进一步媒体源选择；
- 重试次数设为 0，因为更上层的探测和健康检查已承担超时与重试；
- 大型媒体库的分页加载比一次性扫描更快。

**章节来源**
- [JellyfinAdapter.ts:1-428](file://src/sources/jellyfin/JellyfinAdapter.ts#L1-L428)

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

**图示来源**
- [WebDavAdapter.ts:320-357](file://src/sources/webdav/WebDavAdapter.ts#L320-L357)
- [AlistAdapter.ts:280-360](file://src/sources/alist/AlistAdapter.ts#L280-L360)
- [localMetadata.ts:20-88](file://src/sources/mapping/localMetadata.ts#L20-L88)
- [localMetadata 测试:201-220](file://tests/sources/localMetadata.spec.ts#L201-L220)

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

**图示来源**
- [WebDavAdapter.ts:210-280](file://src/sources/webdav/WebDavAdapter.ts#L210-L280)
- [WebDavAdapter.ts:320-357](file://src/sources/webdav/WebDavAdapter.ts#L320-L357)

### Alist 的实现要点
- `resolvePathEntries` 是详情与取址共同调用的内部方法，先解析是否为视频路径或目录；目录视频集通过 `orderVideoEntries` 重排；
- B4 的 `readNfoMeta` 只在列表里已有候选 nfo 且 `size ≤ MAX_NFO_BYTES` 时调用 `/api/fs/raw`；
- 海报选择先把 `thumb` 非空的图片过滤出来，再用 `pickPosterEntry(images.filter(...), [meta.title|null, segment])`，把有效候选图排在前面，避免空缩略图挡住真实图；
- AList 原 `thumb` 是站内相对路径（例如 `/p/TV/TV.jpg`），适配器用 `toAbsoluteUrl(base, thumb)` 或 `thumbnailOf` 转换为基础域名下的绝对地址，防止 App 中裂图；
- 字幕获取不在详情阶段完成，而是在 `resolvePlayUrl` 中逐个调用 `/api/fs/get` 解析直链；字幕失败不阻断播放，符合 FR-19；
- 测试用例确认了 `0.预告.mp4` 混入剧集时不会顶替真实 S01E01，以及 AList 目录海报在 `thumb` 为相对路径时被正确绝对化。

**章节来源**
- [AlistAdapter.ts:210-360](file://src/sources/alist/AlistAdapter.ts#L210-L360)
- [AlistAdapter.ts:360-503](file://src/sources/alist/AlistAdapter.ts#L360-L503)
- [localMetadata.ts:10-88](file://src/sources/mapping/localMetadata.ts#L10-L88)
- [localMetadata 测试:201-479](file://tests/sources/localMetadata.spec.ts#L201-L479)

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

**图示来源**
- [SourceFormView.vue:1-200](file://src/views/SourceFormView.vue#L1-L200)

### 各源必填字段的简明要求

| 源 | 设置页最低必填 |
|---|---|
| Demo | 名称、类型 demo |
| Alist | 名称、类型 alist、`baseUrl`，然后至少一个有效 token 或正确 root |
| WebDAV | 名称、类型 webdav、`baseUrl`，Basic Auth 或 token |
| Jellyfin | 名称、类型 jellyfin、`baseUrl`，`apiKey` 和 `userId` |

**章节来源**
- [SourceFormView.vue:1-365](file://src/views/SourceFormView.vue#L1-L365)
- [sourceService.ts:120-200](file://src/services/sourceService.ts#L120-L200)

## HTTP 错误码与跨域问题

### 常见 HTTP 状态与表现
| 状态码 | 典型原因 | 建议排查 |
|---|---|---|
| 400 | 请求参数非法、API 参数缺失 | 检查 AList login/body、Jellyfin Query；确认 baseUrl 与 pathPrefix |
| 401 | 认证失败 | AList token 过期；WebDAV Basic Auth 用户名密码错误；Jellyfin api_key 无效 |
| 403 | 权限不足或禁止 IP | 检查 AList 目录权限、WebDAV 用户组、Jellyfin 用户角色 |
| 404 | 地址错误、根路径不存在、媒体项不存在 | 核对 `ext.root`、Jellyfin `userId`、WebDAV path |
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

[此图为概念性图示，不对应特定源码文件]

## 适用场景与性能影响

### 四者适用场景对照

| 源 | 适用场景 | 优势 | 局限性 |
|---|---|---|---|
| Demo | 离线演示、自动化测试、首次启动快速跑通完整体验 | 零依赖、稳定、秒级返回 | 无真实媒体内容 |
| Alist | 挂载的网盘或 NAS 文件直链，配合 AList 统一管理 | 天然分目录即分类；支持多种后端驱动；B4 可补 nfo 元数据和海报 | 依赖 AList 部署；大目录扫描较慢；thumb 需绝对化后才能显示 |
| WebDAV | 支持标准 WebDAV 的自建服务器、NAS 或云盘 | 标准协议、通用性强；可直接播放直链；B4 支持 nfo 集序修正 | XML 兼容性差的服务端容易出问题；无媒体元数据语义；NFO 不能大于 256 KB 且必须可 GET |
| Jellyfin | 自建媒体库，需要剧集结构、封面、评分、转码能力 | 结构化媒体元数据、播放策略丰富 | 依赖 Jellyfin 服务；转码消耗 CPU；需配置 api_key 与 userId |

### 媒体库显示方式
- Demo：每条种子可有多线路和多集，适合展示多种画质和播放引擎组合；
- Alist：目录视为合集，目录内视频按名称排序组成剧集；单视频视为单集；B4 下可通过 nfo 修正标题、年份、简介和集标题，并把花絮移到最后；
- WebDAV：目录内的视频形成剧集；自动寻找同名字幕；B4 下通过 nfo 和同级图片修正海报优先级；
- Jellyfin：电影/视频为一集，电视剧按 `IndexNumber` 拆集；媒体信息更丰富。

### 性能影响
- Demo：内存+本地数组，最轻量；
- Alist：根目录越大，探测和搜索代价越高；token 缓存降低登录开销；B4 在详情阶段最多一次 `/api/fs/raw` 读 nfo，播放阶段不再重复读取；
- WebDAV：每次目录遍历都需要一次 PROPFIND；递归搜索可能多个目录依次请求；B4 在详情阶段最多一次 GET 读 nfo，且对失败 404 或无权限进行静默降级；
- Jellyfin：详情可能需要两次网络请求；播放解析还可能触发流式回退逻辑。

**章节来源**
- [DemoAdapter.ts:1-192](file://src/sources/demo/DemoAdapter.ts#L1-L192)
- [AlistAdapter.ts:1-503](file://src/sources/alist/AlistAdapter.ts#L1-L503)
- [WebDavAdapter.ts:1-405](file://src/sources/webdav/WebDavAdapter.ts#L1-L405)
- [JellyfinAdapter.ts:1-428](file://src/sources/jellyfin/JellyfinAdapter.ts#L1-L428)
- [localMetadata.ts:10-30](file://src/sources/mapping/localMetadata.ts#L10-L30)
- [localMetadata 测试:1-80](file://tests/sources/localMetadata.spec.ts#L1-L80)

## 调试指南

### 日志输出
- 源连接与健康检测由 `sourceService` 管理，并在不同源类型上使用差异化探测窗口；
- Alist/WebDAV/Jellyfin 属于自建媒体服务类，探测窗口更长，以避免误判内网缓慢设备为不可用；
- Demo 源不经过网络探测窗口，因为它不发送真实网络请求；
- WebDAV 备份客户端和服务侧探测都会记录警告日志；
- 失败时多数适配器抛出结构化应用错误，如“不存在”“无可播放地址”“缺少配置项”；
- B4 的 nfo 读取失败是有意设计为降级而非中断流程：读不到 nfo 或 nfo 大于 256 KB 时，详情仍返回，只是标题、年份、描述和分集名回退到默认规则。

关键参考：
- 源服务探测窗口和并发限制；
- WebDAV XML 解析失败的兜底行为；
- Jellyfin 播放地址回退链；
- AList/B4 nfo 通过 `MAX_NFO_BYTES` 和 `timeoutMs: 4000` 保护详情加载。

```mermaid
flowchart TD
    Failure["适配层抛出错误"] --> Type{"失败位置"}
    Type -->|网络| HttpLayer["HTTP 客户端/超时/CORS"]
    Type -->|认证| AuthLayer["token/basicAuth/apiKey"]
    Type -->|协议| ProtoLayer["JSON/XML/API 结构不符"]
    Type -->|业务| BizLayer["不存在/无播放地址/缺少配置"]
    Type -->|B4| NfoLayer["nfo 未命中/超限/404/解析失败"]
    HttpLayer --> FixHttp["检查 CORS、DNS、代理、端口"]
    AuthLayer --> FixAuth["刷新 token/检查 BasicAuth 字段"]
    ProtoLayer --> FixProto["抓包查看真实响应体"]
    BizLayer --> FixBiz["核对 itemId/url/剧集编号"]
    NfoLayer --> FixNfo["检查是否存在候选 nfo、size ≤ 256 KB、可读"]
```

**图示来源**
- [sourceService.ts:150-200](file://src/services/sourceService.ts#L150-L200)
- [xmlParser.ts:1-80](file://src/sources/webdav/xmlParser.ts#L1-L80)
- [webdavService.ts:120-200](file://src/services/webdavService.ts#L120-L200)
- [localMetadata.ts:20-30](file://src/sources/mapping/localMetadata.ts#L20-L30)

### 抓包要点
1. **连接测试阶段**：关注首次 `login`、`/fs/list`、`PROPFIND`、`/Users/{id}/Views` 等请求；
2. **分类阶段**：确认根路径是否返回期望的子目录或媒体库；
3. **详情页阶段**：
   - AList：`raw_url`/`url`、`/api/fs/raw` 的 nfo 读取；
   - WebDAV：PROPFIND 结果、`tvshow.nfo` / `movie.nfo` 的 GET；
   - Jellyfin：`MediaSources`；
4. **播放阶段**：确认最终 URL 是否可达，Headers 是否携带鉴权；
5. **错误响应体**：AList 返回 JSON，WebDAV 可能返回 HTML/CSS/JS 页面，Jellyfin 返回结构化 JSON；

抓包时尤其要注意：
- 是否为 `OPTIONS` 预检请求，以及响应是否允许后续 GET/HEAD 或 PROPFIND；
- 响应体是 HTML 而非 JSON/XML，通常表示反向代理未正确路由；
- WebDAV 返回的不是 `207 Multi-Status`，可能是 200 HTML 或 405/500；
- Jellyfin 返回 `401 Unauthorized`，可能是 token 无效、userId 错误或不支持该用户；
- 若 AList 海报裂图，重点检查 `thumb` 是否是 `/p/...` 形式的相对路径，应用层是否将其绝对化为 `{baseUrl}/p/...`；
- 若 WebDAV 详情页标题、年份、简介为空，但目录仍可浏览，很可能 B4 的 nfo 未被命中，或被 256 KB 上限、404 或权限拒绝降级。

### 失败断言位置和恢复步骤

| 环节 | 断言位置 | 常见原因 | 恢复步骤 |
|---|---|---|---|
| 连接测试 | `BaseAdapter.assertEnabled` / `sourceService.probeWithinTimeout` | 禁用源、网络不可用、超时 | 开启源、切换网络、等待 NAS 或媒体服务唤醒 |
| Alist 分类 | `AlistAdapter.listCategories` | token 失效、root 不存在 | 重新登录或更正 `ext.root` |
| Alist 播放 | `AlistAdapter.resolvePlayUrl` | 获取不到直链字段 | 检查 AList 后端直链配置 |
| Alist 海报裂图 | `thumbnailOf` | `thumb` 为相对路径 | 确认 `toAbsoluteUrl` 已应用；检查 baseUrl |
| WebDAV 列表 | `WebDavAdapter.propfind` / `xmlParser.parseWebDavXml` | 不支持 WebDAV、XML 命名空间异常 | 确认服务支持 PROPFIND |
| WebDAV 播放 | `WebDavAdapter.resolvePlayUrl` | 找不到对应剧集文件或字幕 | 检查文件名、排序和字幕名称 |
| WebDAV nfo 未生效 | `WebDavAdapter.readNfoMeta` | 无候选 nfo、size > 256 KB、404、权限拒绝 | 上传正确的 `tvshow.nfo`，大小小于 256 KB，并允许 GET |
| Jellyfin 详情 | `JellyfinAdapter.getDetail` | `userId` 或 `apiKey` 错误 | 重新获取 api_key 与 userId |
| Jellyfin 播放 | `JellyfinAdapter.resolvePlayUrl` | 无 `MediaSources` | 检查转码/直连配置和用户权限 |
| B4 集序混乱 | `orderVideoEntries` / `episodeTitleFromMeta` | 文件名未携带 SxxExy，或未提供 nfo | 规范文件名或使用 nfo 指定季集号 |

**章节来源**
- [AlistAdapter.ts:120-200](file://src/sources/alist/AlistAdapter.ts#L120-L200)
- [AlistAdapter.ts:360-503](file://src/sources/alist/AlistAdapter.ts#L360-L503)
- [WebDavAdapter.ts:180-357](file://src/sources/webdav/WebDavAdapter.ts#L180-L357)
- [JellyfinAdapter.ts:200-428](file://src/sources/jellyfin/JellyfinAdapter.ts#L200-L428)
- [sourceService.ts:150-200](file://src/services/sourceService.ts#L150-L200)
- [localMetadata.ts:20-88](file://src/sources/mapping/localMetadata.ts#L20-L88)

## 结论
Demo、Alist、WebDAV、Jellyfin 四个内置源共同构建了从离线演示到真实媒体库的连续能力面：
- Demo 用于验证 UI 和播放管线；
- Alist 适用于已部署 AList 的网盘或 NAS 文件直链管理；
- WebDAV 适用于标准协议的文件目录浏览与直链播放；
- Jellyfin 适用于已有元数据和剧集结构的自建媒体库。

它们的共性是统一适配器契约与错误表达，差异体现在认证方式、远端协议和对媒体结构的假设上。自 v8 起，Alist 与 WebDAV 通过 B4 把常见的本地 NFO 元数据纳入详情阶段：在列表里发现候选 `tvshow.nfo` / `movie.nfo` 时最多读取一次（≤ 256 KB、4 秒超时、失败降级），从而修正自然序、补全年份/简介、改善同名海报选择，并让 `0.预告` 之类的花絮不再挤占真实第 1 集的位置；Alist 的 `thumb` 也被统一绝对化，避免海报裂图。

实践中应优先从“设置页测试连接”入手，观察分类是否能正确展开；若失败，再区分网络层、跨域层、认证层、协议层、业务层和 B4 nfo 层逐一排查。对于大型媒体库，合理理解分页、递归搜索、NFO 降级、播放解析回退和海报优先级，可以避免把慢服务器或可恢复失败误判为源不可用。