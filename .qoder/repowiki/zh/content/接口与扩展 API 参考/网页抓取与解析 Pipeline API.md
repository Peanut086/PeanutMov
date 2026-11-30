# 网页抓取与解析 Pipeline API

<cite>
**本文引用文件 **
- [types.ts](file://src/sources/pipeline/types.ts)
- [parserRegistry.ts](file://src/sources/pipeline/parserRegistry.ts)
- [matcher.ts](file://src/sources/pipeline/matcher.ts)
- [fingerprint.ts](file://src/sources/pipeline/fingerprint.ts)
- [scheduler.ts](file://src/sources/pipeline/scheduler.ts)
- [transport.ts](file://src/sources/pipeline/transport.ts)
- [mediaExtract.ts](file://src/sources/pipeline/mediaExtract.ts)
- [jsonTolerant.ts](file://src/sources/pipeline/jsonTolerant.ts)
- [rules/defaults.ts](file://src/sources/pipeline/rules/defaults.ts)
- [parsers/index.ts](file://src/sources/pipeline/parsers/index.ts)
- [SiteAdapter.ts](file://src/sources/site/SiteAdapter.ts)
- [SpiderAdapter.ts](file://src/sources/spider/SpiderAdapter.ts)
- [sourceService.ts](file://src/services/sourceService.ts)
</cite>

## 目录
1. [引言](#引言)
2. [项目结构与职责划分](#项目结构与职责划分)
3. [核心类型与数据契约](#核心类型与数据契约)
4. [架构总览](#架构总览)
5. [解析器注册与规则匹配](#解析器注册与规则匹配)
6. [调度器：幂等、重试、降级与预算](#调度器幂等重试降级与预算)
7. [指纹生成与格式探测](#指纹生成与格式探测)
8. [解析器实现与扩展点](#解析器实现与扩展点)
9. [与 SiteAdapter、SpiderAdapter 和 sourceService 的关系](#与-siteadapterspideradapter-和-sourceservice-的关系)
10. [浏览器与 Android WebView 差异](#浏览器与-android-webview-差异)
11. [并发控制与限流策略](#并发控制与限流策略)
12. [实际扩展示例：接入第三方 TVBox Spider](#实际扩展示例接入第三方-tvbox-spider)
13. [常见问题与排障](#常见问题与排障)
14. [结论](#结论)

## 引言
本子系统是“网页抓取与解析管道”，用于统一处理三类输入：TVBox/站点的 JSON API、网站 HTML 播放页、以及 spider（jar 或 drpy）返回的 TVBox 风格 JSON。其目标是把来源不同的响应转成统一的媒体条目和播放线路，同时通过规则、指纹、调度器和适配器形成可观测、可测试、可扩展的扩展点。

管道的调用路径抽象为：

```mermaid
flowchart TD
    Caller["上层调用方<br/>适配层或服务层"] --> Scheduler["调度器 crawl()"]
    Scheduler --> Transport["传输层<br/>按握手参数请求"]
    Transport --> Response["保留状态码、字节、头"]
    Response --> Fingerprint["结构指纹<br/>前 8KB + 魔数"]
    Fingerprint --> Matcher["规则匹配器<br/>优先级命中"]
    Matcher --> Parser["解析器<br/>HTML / JSON / spider 输出"]
    Parser --> Result["统一结果<br/>ruleId / fingerprint / attempts"]
```

**图表来源 **
- [scheduler.ts:1-120](file://src/sources/pipeline/scheduler.ts#L1-L120)
- [transport.ts:1-80](file://src/sources/pipeline/transport.ts#L1-L80)
- [fingerprint.ts:1-60](file://src/sources/pipeline/fingerprint.ts#L1-L60)
- [matcher.ts:1-40](file://src/sources/pipeline/matcher.ts#L1-L40)
- [parsers/index.ts:1-30](file://src/sources/pipeline/parsers/index.ts#L1-L30)

**本节无源码直析，不附加节级来源。**

## 项目结构与职责划分
pipeline 模块按职责拆分为类型、传输、指纹、匹配、规则、解析器和调度器：

| 层次 | 关键文件 | 职责 |
|---|---|---|
| 类型契约 | `types.ts` | 意图、指纹、规则、解析器、上下文、结果与尝试记录 |
| 传输 | `transport.ts` | 合并握手 header、保持 HTTP 状态码、读取原始字节并解码 |
| 指纹 | `fingerprint.ts` | 从响应中计算稳定结构指纹，避免易变字段破坏缓存键 |
| 匹配 | `matcher.ts` | `all` / `any` / `not` 条件求值，优先级排序，正则安全限制 |
| 规则 | `rules/defaults.ts` | 内置拒绝、TVBox JSON、XML、播放页、订阅文本默认规则 |
| 解析器 | `parsers/index.ts` | TVBox JSON、HTML 媒体提取、XML 列表、纯文本透传、失败拒绝 |
| 调度器 | `scheduler.ts` | 握手 → 传输 → 指纹 → 匹配 → 解析 → 降级 → 重试 → 报告 |
| JSON 容错 | `jsonTolerant.ts` | 容错处理 TVBox 订阅注释和硬折行字符串 |

```mermaid
graph TB
    Types["types.ts"]
    Registry["parserRegistry.ts"]
    Rules["rules/defaults.ts"]
    Transport["transport.ts"]
    Fingerprint["fingerprint.ts"]
    Matcher["matcher.ts"]
    Parsers["parsers/index.ts"]
    Scheduler["scheduler.ts"]

    Registry --> Types
    Rules --> Types
    Parsers --> Types
    Transport --> Types
    Matcher --> Types
    Fingerprint --> Types
    Scheduler --> Transport
    Scheduler --> Fingerprint
    Scheduler --> Matcher
    Scheduler --> Registry
    Scheduler --> Rules
    Scheduler --> Parsers
```

**图表来源 **
- [scheduler.ts:1-60](file://src/sources/pipeline/scheduler.ts#L1-L60)
- [transport.ts:1-40](file://src/sources/pipeline/transport.ts#L1-L40)
- [fingerprint.ts:1-30](file://src/sources/pipeline/fingerprint.ts#L1-L30)
- [matcher.ts:1-30](file://src/sources/pipeline/matcher.ts#L1-L30)
- [parserRegistry.ts:1-25](file://src/sources/pipeline/parserRegistry.ts#L1-L25)
- [parsers/index.ts:1-25](file://src/sources/pipeline/parsers/index.ts#L1-L25)
- [rules/defaults.ts:1-30](file://src/sources/pipeline/rules/defaults.ts#L1-L30)

**本节无源码直析，不附加节级来源。**

## 核心类型与数据契约
### 爬虫意图
`CrawlIntent` 决定默认握手行为和默认规则分支：

| 意图 | 用途 | 默认 Accept | 默认预算毫秒 |
|---|---|---|---|
| `subscription` | 订阅 URL 解析 | `application/json, text/plain, */*` | 12000 |
| `catalog` | 分类/列表 | `application/json, text/plain, */*` | 8000 |
| `detail` | 详情 | `application/json, text/plain, */*` | 8000 |
| `search` | 搜索 | `application/json, text/plain, */*` | 8000 |
| `playpage` | 播放页 | `text/html,application/xhtml+xml` | 10000 |
| `probe` | 连通性探测 | `application/json, text/plain, */*` | 3000 |

### 指纹类型
`Fingerprint` 只包含结构特征，不包含随时间变化的具体内容：状态码、MIME、字符集、8KB 前缀、首字符、JSON/XML/HTML/图片可能性、顶层 JSON key、魔数、空正文、部分响应头信号、是否跨主机重定向、最终主机、归一化哈希。哈希使用状态码、MIME、首字符、内容形状和排序后的 JSON key 组合；这是“可缓存的结构签名”。

### 规则类型
每条 `CrawlRule` 包含 id、优先级、支持意图、条件、解析器 id、解析选项、降级链、是否终止匹配、重试策略、握手配置、UA 变体和成本标签。优先级升序优先；同优先级按数组声明顺序稳定；单源覆盖规则可通过 `preferRules` 再提升 1000 优先级。

### 解析器接口
解析器必须暴露：

| 属性或方法 | 约束 |
|---|---|
| `id` | 开放字符串 id |
| `version` | 可选版本标记 |
| `intents` | 支持的 intent 白名单，加载期校验越界使用 |
| `parse(ctx)` | 接收已解码正文，同步或异步返回结构化结果 |

解析器不能发网络、不能写 DOM、不能改全局状态、不能读 IndexedDB；同一输入须确定性输出。

### 上下文与工具
解析上下文提供意图、URL、HTTP 状态码、响应头、文本、原始字节、字符集、可选已解析 JSON、指纹、解析选项、取消信号和 logger。受限工具包括 tolerantParse、extractMediaFromPage、toAbsoluteUrl、stripHtml、decodeBase64。这些是扩展自定义解析器时应优先复用的能力。

### 结果与尝试记录
`crawl()` 返回 `CrawlResult`，包含成功值、命中规则 id、解析器 id、指纹、每次尝试记录和总耗时。`AttemptRecord` 记录步骤来源（首次命中、降级、UA 变体）、规则 id、解析器 id、UA、HTTP 状态码、是否成功、错误码、细节和耗时。

**节级来源**
- [types.ts:1-278](file://src/sources/pipeline/types.ts#L1-L278)
- [scheduler.ts:45-100](file://src/sources/pipeline/scheduler.ts#L45-L100)

## 架构总览
```mermaid
sequenceDiagram
    participant Adapter as "SiteAdapter / SpiderAdapter"
    participant SourceService as "sourceService"
    participant Scheduler as "pipeline.schedulercrawl()"
    participant Transport as "transport"
    participant Http as "httpClient"
    participant Finger as "fingerprintOf"
    participant Match as "matchRule"
    participant Reg as "parserRegistry"
    participant Parser as "具体解析器"

    Adapter->>Scheduler: crawl({intent, url, budgetMs, signal})
    Scheduler->>Transport: 取握手配置并请求
    Transport->>Http: requestWithMeta(throwOnHttpError=false, retries=0)
    Http-->>Transport: status/body/headers
    Transport-->>Scheduler: 保留状态码+解码文本+字节
    Scheduler->>Finger: 构造指纹
    Finger-->>Scheduler: Fingerprint
    Scheduler->>Match: 按优先级匹配
    Match-->>Scheduler: CrawlRule
    Scheduler->>Reg: require(parser.id)
    Reg-->>Scheduler: CrawlParser
    Scheduler->>Parser: parse(ParserContext)
    Parser-->>Scheduler: 统一数据结构
    Scheduler-->>Adapter: CrawlResult
```

**图表来源 **
- [scheduler.ts:160-382](file://src/sources/pipeline/scheduler.ts#L160-L382)
- [transport.ts:90-162](file://src/sources/pipeline/transport.ts#L90-L162)
- [fingerprint.ts:120-233](file://src/sources/pipeline/fingerprint.ts#L120-L233)
- [matcher.ts:200-240](file://src/sources/pipeline/matcher.ts#L200-L240)
- [parserRegistry.ts:9-48](file://src/sources/pipeline/parserRegistry.ts#L9-L48)

**节级来源**
- [scheduler.ts:100-382](file://src/sources/pipeline/scheduler.ts#L100-L382)
- [transport.ts:1-162](file://src/sources/pipeline/transport.ts#L1-L162)

## 解析器注册与规则匹配
### 解析器注册方式
`parserRegistry` 是管道私有的解析器注册表，行为类似源注册表：

- `register(parser)`：按 id 写入内部 Map。
- `require(id)`：未找到时抛出 `E_UNSUPPORTED_FORMAT`，提示解析器未注册。
- `has(id)`：检查是否存在。
- `list()`：返回所有已注册解析器。
- `supports(id, intent)`：运行时判断某解析器是否声明支持该意图。

模块加载时会自动注册内置解析器：TVBox JSON、订阅原文、HTML 落地页嗅探、纯文本编解码、HTML 媒体、XML 点播、固定拒绝。测试可用重置函数恢复默认解析器。

```mermaid
classDiagram
    class Registry {
        -parsers : Map~string,CrawlParser~
        +register(parser) void
        +require(id) CrawlParser
        +has(id) boolean
        +list() CrawlParser[]
        +supports(id,intent) boolean
    }
    class ParserRegistry
    class CrawlParser {
        +id : string
        +version : number
        +intents : CrawlIntent[]
        +parse(ctx) T
    }
    Registry ..> CrawlParser : "以 id 保存"
    ParserRegistry <|-- Registry
```

**图表来源 **
- [parserRegistry.ts:1-69](file://src/sources/pipeline/parserRegistry.ts#L1-L69)
- [types.ts:220-248](file://src/sources/pipeline/types.ts#L220-L248)

**节级来源**
- [parserRegistry.ts:1-69](file://src/sources/pipeline/parserRegistry.ts#L1-L69)

### 匹配条件与优先级
规则条件由 `ConditionField` 和 `ConditionOp` 组成。常见字段包括状态码、Content-Type、MIME、字符集、正文前缀、正文正则、魔数、JSON key 存在性、JSON/HTML/XML/图片/空正文可能性、响应头、host、finalHost 和 url。比较操作包括等于、不等于、枚举命中、包含、不包含、正则、存在、数值大于等于。

匹配流程如下：

```mermaid
flowchart TD
    Start(["进入 matchRule"]) --> Filter["按意图过滤候选规则"]
    Filter --> Prefer{"有 preferRules 吗"}
    Prefer -->|是| Sort["按 priority+index 排序，命中项再减 1000"]
    Prefer -->|否| Sort2["按 priority+index 排序"]
    Sort --> Evaluate["依次评估 when.all/any/not"]
    Sort2 --> Evaluate
    Evaluate --> Hit{"命中？"}
    Hit -->|是| ReturnRule["返回第一条命中规则"]
    Hit -->|否| ReturnNull["返回 null"]
```

**图表来源 **
- [matcher.ts:200-240](file://src/sources/pipeline/matcher.ts#L200-L240)

正则匹配有安全边界：长度超过上限或带有嵌套量词的正则会被拒绝编译。正则只在指纹前 8KB 上运行，防止灾难性回溯拖慢页面和订阅解析。

**节级来源**
- [matcher.ts:1-240](file://src/sources/pipeline/matcher.ts#L1-L240)
- [rules/defaults.ts:1-90](file://src/sources/pipeline/rules/defaults.ts#L1-L90)

## 调度器：幂等、重试、降级与预算
`crawl()` 是管道唯一入口，它负责：

1. 根据 intent 设置默认总预算。
2. 建立 deadline。
3. 构建当前活跃规则索引。
4. 选择基准握手规则（订阅默认为 `sub.raw`，播放页为 `playpage.html-media`，其他为 `cms.json`）。
5. 执行一轮主循环：握手 → 传输 → 指纹 → 匹配 → 解析。
6. 失败后按 UA 变体、规则内重试、降级链推进。
7. 最终汇总 `attempts` 和 `totalMs`。

### 幂等性与去重
本层的幂等性主要来自两点：

- 指纹 hash 不依赖动态响应内容，而是基于 status、mime、firstChar、结构形状、排序后的 jsonKeys 等稳定信号。只要服务器拓扑和内容格式不变，相同结构更容易被规则一致识别。
- 外层适配器和服务通常会在更高层面维护媒体标识与缓存键（例如 `mediaIdOf(source.id, sourceItemId)`），而 pipeline 本身只保证“给定相同规则和上下文时解析行为可重复”。

幂等的关键不是强制 pipeline 忽略 ID 变化，而是让规则匹配和解析不依赖随机噪声。

### 重试策略
重试分三层：

| 层级 | 触发条件 | 行为 |
|---|---|---|
| UA 变体 | 403 或 429 | 使用 `handshakeVariants` 依次换 UA 重试，最多两个变体 |
| 规则内重试 | 错误码属于 `retry.retryOn` 且未到 `maxAttempts` | 按 `backoffMs` 间隔退避，加抖动 |
| 降级链 | 当前规则失败 | 按 fallback 链尝试下一条规则，深度最多三跳 |

探测窗口内的请求不会重试，也不会试探新 UA，以避免 3 秒探测预算被二次尝试突破。

```mermaid
flowchart TD
    Enter(["attemptOnce"]) --> TransportCall["发起一次 transport"]
    TransportCall --> Ok{"成功？"}
    Ok -->|是| ParseOK["解析成功并返回"]
    Ok -->|否| Classify["转为 AppError"]
    Classify --> Aborted{"E_ABORTED？"}
    Aborted -->|是| ThrowAbort["抛出 E_ABORTED"]
    Aborted -->|否| Variant{"403/429 且有变体？"}
    Variant -->|是| NextVariant["variant 步进"]
    Variant -->|否| Retry{"规则允许重试且次数不足？"}
    Retry -->|是| SleepBackoff["等待退避"]
    Retry -->|否| FallbackCheck["查 fallback 链"]
    FallbackCheck --> HasFallback{"有未尝试规则？"}
    HasFallback -->|是| NextFallback["forcedRule=下一规则"]
    HasFallback -->|否| FailOut["循环结束，带装饰错误返回"]
```

**图表来源 **
- [scheduler.ts:160-382](file://src/sources/pipeline/scheduler.ts#L160-L382)

### 预算与超时
每个 intent 有默认预算，playpage 最高 10 秒，subscription 12 秒，其余多为 8 秒。单次尝试超时按剩余预算收敛，最低不低于 MIN_TIMEOUT_MS，最高不超过 MAX_TIMEOUT_MS，并预留 RESERVE_MS 给可能存在的降级或重试。

**节级来源**
- [scheduler.ts:1-200](file://src/sources/pipeline/scheduler.ts#L1-L200)
- [scheduler.ts:200-382](file://src/sources/pipeline/scheduler.ts#L200-L382)

## 指纹生成与格式探测
`fingerprintOf` 从一次响应抽取结构指纹，重点约束是“可读但不误判”：

- 正文切片到 8KB，用于匹配和正则。
- Content-Type 被剥离参数得到 mime。
- 对 top-level JSON key 做轻量词法扫描，限制扫描长度和键数量，避免大对象导致反复解析问题。
- HTML、XML、JSON 用首字符和前缀启发式判定。
- 图片通过文件魔数判定，而不是信任 content-type。
- 文本 URL 列表用于多仓 dc.txt 场景。
- finalHost 与请求 host 比较，判断是否跨主机重定向。
- 收集 cf-ray、server、retry-after 作为反爬与限速线索。

```mermaid
flowchart TD
    Input(["FingerprintInput"]) --> Slice["截取前 8KB 正文"]
    Slice --> Mime["解析 content-type 主类型"]
    Mime --> First["归一化首字符"]
    First --> JsonKeys["轻量扫描顶级 JSON key"]
    JsonKeys --> Shape["判定 JSON/XML/HTML/图片/空/URL 列表"]
    Host["请求 URL / finalUrl"] --> Redirect["判断是否跨主机重定向"]
    Headers["响应头"] --> Hints["收集 CF Ray / Server / Retry-After"]
    Bytes["原始字节"] --> Magic["魔数检测"]
    Shape --> Hash["组合状态、mime、首字符、形状、key 计算 hash"]
    Hints --> Output(["Fingerprint"])
    Redirect --> Output
    Magic --> Output
```

**图表来源 **
- [fingerprint.ts:120-233](file://src/sources/pipeline/fingerprint.ts#L120-L233)

**节级来源**
- [fingerprint.ts:1-233](file://src/sources/pipeline/fingerprint.ts#L1-L233)

## 解析器实现与扩展点
### 内置解析器
| 解析器 id | 目标意图 | 输入 | 输出或行为 |
|---|---|---|---|
| `json.tvbox` | catalog/detail/search/probe | JSON | 按 TVBox 结构校验，可能是 list/class/array/object |
| `sub.raw` | subscription | 非空文本 | 原样包装文本，交给上层 subscriptionParser |
| `sub.html-sniff` | subscription | HTML | 尝试嗅探配置链接供导入链路二次处理 |
| `text.charset` | 通用文本 | 文本 | 辅助解析字符集相关逻辑（主要用于兼容旧链路） |
| `html.media` | playpage | HTML 或视频清单文本 | 首选 m3u8，否则回退 mp4/mov/webm/ts 等 |
| `xml.vod` | catalog/detail/search | XML/RSS | 按 listPath 和 map 抽取 vod_* 字段 |
| `reject.fixed` | 广泛 | — | 抛出固定错误，用于明确“不支持格式” |

### 数据抽取函数签名
- `tollerantParse(text)`：返回 `{value, relaxed}` 或 null。relaxed 表示严格、仅剥注释、仅拼接折行字符串或两者都做。
- `extractMediaFromPage(html, pageUrl)`：返回候选媒体列表，按 m3u8 > mp4/m4v/mov > 其他排序，并做绝对地址转换和去重。
- `toAbsoluteUrl(base, value)`：相对地址归一到绝对地址，非法值返回 null。
- `stripHtml(value)`：移除 HTML 标签。
- `decodeBase64(s)`：浏览器 atob 或 Buffer base64 解码，失败返回 null。

### 解析器返回值契约
- 成功返回结构化数据：TVBox 列表对象、订阅原文对象、首选播放地址、XML 映射对象等。
- 失败应抛 `AppError`，错误码复用系统既有错误码，如 `E_UNSUPPORTED_FORMAT`、`E_NO_PLAY_URL` 等，并把诊断信息放入 detail。
- 禁止在解析器里直接发请求；网络请求失败由调度器和传输层处理。

```mermaid
classDiagram
    class ParserContext {
        +intent : CrawlIntent
        +url : string
        +status : number
        +headers : Headers
        +text : string
        +bytes : Uint8Array
        +charset : string
        +parsedJson? : unknown
        +fingerprint : Fingerprint
        +options : Record
        +signal? : AbortSignal
        +logger : Logger
        +utils : ParserUtils
    }
    class ParserUtils {
        +tolerantParse(text) T?
        +extractMediaFromPage(html, pageUrl) MediaCandidate[]
        +toAbsoluteUrl(base, value) string?
        +stripHtml(value) string
        +decodeBase64(s) string?
    }
    class CrawlParser {
        +id : string
        +version : number
        +intents : CrawlIntent[]
        +parse(ctx) T
    }
    CrawlParser --> ParserContext : "接收"
    ParserContext --> ParserUtils : "受限工具"
```

**图表来源 **
- [types.ts:201-278](file://src/sources/pipeline/types.ts#L201-L278)

**节级来源**
- [parsers/index.ts:1-325](file://src/sources/pipeline/parsers/index.ts#L1-L325)
- [mediaExtract.ts:1-82](file://src/sources/pipeline/mediaExtract.ts#L1-L82)
- [jsonTolerant.ts:1-130](file://src/sources/pipeline/jsonTolerant.ts#L1-L130)
- [types.ts:201-278](file://src/sources/pipeline/types.ts#L201-L278)

## 与 SiteAdapter、SpiderAdapter 和 sourceService 的关系
### SiteAdapter
SiteAdapter 代表“站点源”，直接发 HTTP 请求获取 TVBox 风格 JSON。它会：

- 调用适配器基类封装的请求能力。
- 把 TVBox 列表、分类、详情、搜索和详情里的线路集合转为统一的 `MediaItem` 和 `PlayLine`。
- 将 `vod_id`、`vod_name`、`vod_pic`、`vod_play_url` 等内容经 tvboxNormalize 归一化。
- 播放地址可能继续走 `playPageResolver` 或直接传给播放器；必要时结合原生嗅探。
- 搜索和详情中的条目匹配会用到剧集映射服务。

Pipeline 在此处主要承担“识别 JSON 是 TVBox 风格还是其他 CMS JSON”的能力；若站点返回 html 但内容是 JSON（比如 Cloudflare 伪装 MIME），规则 `cms.json-on-html-mime` 会转发到 TVBox JSON 解析器。

**节级来源**
- [SiteAdapter.ts:1-200](file://src/sources/site/SiteAdapter.ts#L1-L200)

### SpiderAdapter
SpiderAdapter 代表“爬虫源”，即 TVBox jar 或 drpy 爬虫。它与 SiteAdapter 的关键区别是：

- HTTP 请求发生在 jar 或 drpy 内部，而不是 Node/httpClient 侧直接调用站点。
- SpiderAdapter 的职责是加载原生插件、调用 spider/drpy 方法、校验返回 JSON 是否为 TVBox 结构，并复用相同的 tvboxNormalize。
- spider 返回 JSON 空或非对象时会抛 `E_PARSE`，错误消息保留是哪个方法、哪个爬虫名出问题，便于上层健康中心和日志诊断。
- spider 的超时策略集中在共享常量与加载账本中，区分冷启动、热启动、播放、探测和搜索。

因此，spider 的 JSON 并不总是经过 `scheduler.crawl()`；只有当上层想走统一管道语义时才引入 pipeline。大多数 spider 调用仍遵循 SpiderAdapter 自己的 JSON 解析与健康模型。

**节级来源**
- [SpiderAdapter.ts:1-180](file://src/sources/spider/SpiderAdapter.ts#L1-L180)

### sourceService
sourceService 负责源的增删改查、内置保护、默认回退、连接测试、健康检查和批量探测。它并不直接实现媒体解析，但通过以下方式间接影响 pipeline：

- 源列表和启用状态会影响适配器是否能被调用。
- 健康检查、连通性测试和探测窗口会影响整体资源占用和后端压力。
- 并发探测受 `HEALTH_CHECK_CONCURRENCY` 限制，默认并发上限为 3。
- 探测超时采用按源类型的分级窗口，避免爬虫源被慢网络误判下线。
- 源变更后广播 `sources:changed`。

**节级来源**
- [sourceService.ts:1-250](file://src/services/sourceService.ts#L1-L250)

## 浏览器与 Android WebView 差异
| 维度 | Web 浏览器 | Android WebView/Capacitor |
|---|---|---|
| 文本解码 | 标准 `response.text()` 默认 UTF-8，GBK 站点容易乱码 | CapacitorHttp 补丁可能先按字符串再建 Response，传输层改用 ArrayBuffer 避免二次误解码 |
| HTTP 错误 | httpClient 统一映射 AppError，transport 关闭 throwOnHttpError 以保留 4xx/5xx | 同样通过 httpClient 统一处理，但 native 补丁下的 statusText 可能为空，需统一兜底 |
| CORS 头读取 | 跨域时部分头不可读，fingerprint 只能使用有限 headerHints | 原生桥接下行为可能不同，但仍应假设关键鉴权头在 baseHeaders 中显式传入 |
| Base64 解码 | 优先使用 `atob`，失败回退 Buffer | Android 环境可能缺少 atob，buffer 或 polyfill 可用性取决于平台 |
| 资源限制 | 订阅响应体积由 `maxBytes` 控制，默认 2MB | WebView/Capacitor 内存更大但不意味着可以无限增长；maxBytes 同样适用 |

传输层刻意取 arrayBuffer 的原因就是绕过 `response.text()` 的单字符集假设，并在 Capacitor 环境下也能拿到正确字节后再解码。

**节级来源**
- [transport.ts:1-60](file://src/sources/pipeline/transport.ts#L1-L60)
- [transport.ts:120-162](file://src/sources/pipeline/transport.ts#L120-L162)
- [scheduler.ts:60-90](file://src/sources/pipeline/scheduler.ts#L60-L90)

## 并发控制与限流策略
### 管道内
- 单次 `crawl()` 串行走握手、指纹、匹配、解析、降级；没有并行扇出多条 URL。
- 重试通过 sleep 退避，并加入 jitterRatio 抖动，避免多个源同时重试形成尖峰。
- 预算硬上限确保用户不会被长时间卡在 loading。

### 适配层与服务层
- SiteAdapter 和 SpiderAdapter 各自组织分页和请求节奏，但它们通常返回 Promise，由上层 UI、stores 或服务层协调并行。
- sourceService 的批量健康探测使用 runWithConcurrency，默认并发上限较小；取消信号会尽快停止队列。
- 爬虫源涉及 jar/dex/jar 下载、初始化、反射和原生调用，风险远大于普通 HTTP；因此 SpiderAdapter 对超时、冷却、加载账本和网络状态做了更复杂的隔离，不应简单用 pipeline 的重试放大。

### 外部限流建议
- 不要绕过 httpClient 的取消信号。
- 不要对反爬 URL 高频重试；403/429 应优先切换 UA 变体、降低频率或交由上层健康策略冷却。
- 播放页解析和详情解析应避免重复请求相同 sourceItemId。
- spider 冷启动和热启动超时不同，不要让前端反复重复触发热启动。

**节级来源**
- [scheduler.ts:40-120](file://src/sources/pipeline/scheduler.ts#L40-L120)
- [scheduler.ts:240-382](file://src/sources/pipeline/scheduler.ts#L240-L382)
- [sourceService.ts:90-180](file://src/services/sourceService.ts#L90-L180)

## 实际扩展示例：接入第三方 TVBox Spider
假设要接入一个 TVBox spider 或某个 Web CMS，其 JSON 结构接近 TVBox，但顶层可能有不同字段，比如把 `list` 改成 `data.items`，或者额外携带 `code` 和 `msg`。推荐做法：

1. 明确 spider 返回的形状是 TVBox 兼容结构还是完全自创结构。
2. 如果结构兼容 TVBox，直接依赖现有 `json.tvbox` 解析器；仅在匹配阶段添加一条精确规则。
3. 如果字段映射需要变更，新增一个 parser（例如 `mycms.vod`），让它继承现有 TVBox 分类逻辑，但覆盖 list/path/map。
4. 在规则包中添加 CrawlRule，使该 spider 的 domain 或 api 模式命中此 parser。
5. 为 4xx/5xx 的反爬响应编写 `reject` 或 `handshakeVariants` UA 变体，不要把反爬响应当作普通失败无脑重试。

#### 注册步骤（概念描述）
- 定义新的解析器对象：指定 id、version、intents、parse。
- 在解析器中复用 `classifyTvbox`、`toItemFromVod`、`buildLinesWithRaw` 等已有归一化能力，避免重复实现 tvboxNormalize。
- 调用 `parserRegistry.register(newParser)`。
- 新增规则：优先匹配该 CMS 的域名或路由，命中后使用该解析器。
- 在规则里设置合适的 handshake：桌面 UA、移动 UA、Accept、timeout、redirect。
- 在 retry 中只容忍网络超时和 5xx，格式解析错误不应自动重试。

#### 示例说明（非代码）
假设一个第三方 TVBox spider 返回：

- 列表：`{ code: 0, data: { list: [...] }, msg: "ok" }`
- 详情：`{ code: 0, data: { vod: {...} } }`

我们可以：

- 用 matcher 增加 `when.url` 或 `when.host` 的精确匹配。
- 用 `json.hasKey: 'data'` 辅助判断非标准 TVBox 根节点。
- 用自定义 parser 把 `data.list` 映射到 TVBox 规范，或让 `classifyTvbox` 兼容 new shape。
- 对 403/429 配置 handshakeVariants，避免误判为永久失败。
- 对 JSON 解析失败使用 `diagnoseJsonFailure` 思路定位注释、折行、截断、结构缺失等问题。

注意：真正的代码实现应以单元测试和 fixture 验证，避免只靠线上随机响应调试。

**节级来源**
- [parserRegistry.ts:49-69](file://src/sources/pipeline/parserRegistry.ts#L49-L69)
- [parsers/index.ts:60-120](file://src/sources/pipeline/parsers/index.ts#L60-L120)
- [rules/defaults.ts:70-140](file://src/sources/pipeline/rules/defaults.ts#L70-L140)
- [matcher.ts:160-240](file://src/sources/pipeline/matcher.ts#L160-L240)

## 常见问题与排障
### 正则匹配过宽
症状：同一域名下多个 CMS 都被误判成 JSON，或播放页被提前当作 TVBox 列表解析。

原因：`bodyRegex` 太短或使用 `.matchAll` 级别的全局匹配，但没有限定起始锚点、host 或关键字段。

处置：
- 先用 `host` / `finalHost` / `contentType` / `status` 缩小范围。
- 在 bodyRegex 中使用起始锚点 `^` 和必要关键词。
- 避免 `(\\w+)+` 类嵌套量词，会被 `isSafePattern` 拒绝。
- 确认规则意图是否只适用于 subscription/catalog/detail/search/playpage 中的特定 subset。
- 必要时用更高优先级规则拦截错误的 CMS 子路径。

**节级来源**
- [matcher.ts:10-40](file://src/sources/pipeline/matcher.ts#L10-L40)
- [matcher.ts:160-240](file://src/sources/pipeline/matcher.ts#L160-L240)

### 反爬导致 JSON 解析失败
症状：返回 HTML 登录页、验证码页、Cloudflare challenge 页，或被伪装成图片的响应阻断。

机制：
- 规则 `reject.image-masquerade` 优先拒绝图片。
- 订阅 HTML 落地页由 `sub.html-sniff` 单独处理。
- 非播放意图下的一般 HTML 由 `reject.html-landing` 拒绝。
- 403/429 可使用 `handshakeVariants` 切换 UA，但不会无限重试。

处置：
- 使用 `reject.fixed` 给出清晰的“这不是订阅 JSON，可能是落地页或已被拦截”。
- 只对必要的 CMS 添加 UA 变体，不要对所有规则都启用。
- 检查服务端是否返回了反爬 response 头（例如 cf-ray、server），并用条件规则表达。
- 不要在解析器里反复重试；重试必须由调度器驱动。

**节级来源**
- [rules/defaults.ts:30-90](file://src/sources/pipeline/rules/defaults.ts#L30-L90)
- [scheduler.ts:300-382](file://src/sources/pipeline/scheduler.ts#L300-L382)

### 重复条目
症状：同一源、同一剧集出现多次媒体或线路。

可能原因：
- 上游 spider/API 重复返回条目。
- TVBox 播放地址含不同 quality 或 line 后缀时被视作不同线路。
- 源配置变化导致条目 id 或映射变化。
- pipeline 只负责解析，不负责去重；去重应在更上层使用 `mediaIdOf`、sourceItemId 和统一剧集服务处理。

处置：
- 检查 `tvboxNormalize.buildLinesWithRaw` 生成的线路是否重复。
- 确保源配置指纹 `configHash` 变化时缓存失效。
- 对模糊匹配的搜索结果再做标题归一化与去重。

**节级来源**
- [SiteAdapter.ts:130-200](file://src/sources/site/SiteAdapter.ts#L130-L200)
- [SpiderAdapter.ts:140-220](file://src/sources/spider/SpiderAdapter.ts#L140-L220)

### 响应结构版本变化
症状：原本可用的源突然报 `E_PARSE`、`NOT_TVBOX_MESSAGE` 或 `UNSUPPORTED_FORMAT_MESSAGE`。

可能原因：
- 服务端改变 list 字段名、包裹层、分页字段、错误码或 JSON 根对象结构。
- spider 的 homeContent/categoryContent/detailContent 契约变了。
- 订阅内容手工编辑损坏。

处置：
- 检查 JSON 解析结果和 fingerprint 的 jsonKeys。
- 如果是顶层容器变了，考虑新增 parser 或在 classifyTvbox 周边新增适配。
- 如果是订阅 JSON 含注释或折行，用 tolerantParse 的诊断辅助定位。
- 在规则层记录 version 或 configHash，便于回滚。

**节级来源**
- [parsers/index.ts:60-120](file://src/sources/pipeline/parsers/index.ts#L60-L120)
- [SpiderAdapter.ts:160-220](file://src/sources/spider/SpiderAdapter.ts#L160-L220)
- [jsonTolerant.ts:1-130](file://src/sources/pipeline/jsonTolerant.ts#L1-L130)

### spider 超时和资源耗尽
症状：jar 下载慢、dex 初始化久、反射调用卡住、后续源全部被阻塞。

机制：
- spider 有多个超时常量区分 probe、warm、play cold/hot、search。
- 异常返回会被分类为 deterministic failure 或 transient failure，影响冷却和健康状态。
- sourceService 的健康探测和 bulk 执行都限制并发；spider 不应绕过这一边界自行并行过多请求。

处置：
- 不要把 spider 播放调用当成短 HTTP 重试。
- 区分“jar 尚未加载”和“jar 已加载但方法超时”。
- 对确定性失败快速排除，对瞬时超时允许有限重试。
- 监控 `attempts` 中每条 ruleId/errorCode/ms 轨迹，确认是哪一层超时：download、init、invoke 还是解析。

**节级来源**
- [SpiderAdapter.ts:1-120](file://src/sources/spider/SpiderAdapter.ts#L1-L120)
- [sourceService.ts:90-180](file://src/services/sourceService.ts#L90-L180)
- [scheduler.ts:200-382](file://src/sources/pipeline/scheduler.ts#L200-L382)

## 结论
这个 pipeline 的核心价值不是替代所有现有适配器，而是提供一个规则驱动的解析分层：传输保留 HTTP 语义，指纹提供稳定结构语义，匹配把响应分流到合适解析器，解析器把 HTML/JSON/xml/spider 输出统一到媒体条目和线路。对外暴露的扩展点是解析器注册表和规则元数据，而不是在规则里嵌入业务逻辑。

正确使用方式是：

- 用 rule 表达“什么响应”；
- 用 parser 表达“如何抽取”；
- 用 scheduler 表达“失败怎么退、重试和降级”；
- 用 adapter 表达“怎样把 API 结果映射到 MediaItem 和 PlayLine”；
- 用 sourceService 控制健康、并发和资源边界。

这样，第三方 CMS 或 TVBox spider 的新增不再是“复制粘贴解析逻辑”，而是新增一条可测试的规则和一个可回放的结果契约。