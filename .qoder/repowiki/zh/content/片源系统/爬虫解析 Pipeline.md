# 爬虫解析 Pipeline

<cite>
**本文引用的文件**   
- [types.ts](file://src/sources/pipeline/types.ts)
- [decode.ts](file://src/sources/pipeline/decode.ts)
- [fingerprint.ts](file://src/sources/pipeline/fingerprint.ts)
- [matcher.ts](file://src/sources/pipeline/matcher.ts)
- [transport.ts](file://src/sources/pipeline/transport.ts)
- [scheduler.ts](file://src/sources/pipeline/scheduler.ts)
- [parserRegistry.ts](file://src/sources/pipeline/parserRegistry.ts)
- [parsers/index.ts](file://src/sources/pipeline/parsers/index.ts)
- [rules/defaults.ts](file://src/sources/pipeline/rules/defaults.ts)
- [SiteAdapter.ts](file://src/sources/site/SiteAdapter.ts)
- [importService.ts](file://src/services/importService.ts)
- [pipelineContract.spec.ts](file://tests/unit/pipelineContract.spec.ts)
- [pipelineMatcher.spec.ts](file://tests/unit/pipelineMatcher.spec.ts)
- [pipelineFingerprint.spec.ts](file://tests/unit/pipelineFingerprint.spec.ts)
- [pipelineScheduler.spec.ts](file://tests/unit/pipelineScheduler.spec.ts)
</cite>

## 目录
1. [引言](#引言)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能优化建议](#性能优化建议)
8. [排查指南](#排查指南)
9. [结论](#结论)

## 引言
爬虫解析 Pipeline 的作用是把来源多样的响应统一转换为结构化结果，并通过“指纹 → 规则匹配 → 解析器”的契约实现格式无关的抓取流水线。其职责分为四层：

- **解码与指纹层**：把 HTTP 响应字节按 BOM / 声明字符集 / UTF-8 / GBK / UTF-16 正确解码，提取轻量结构指纹。
- **规则匹配层**：根据 URL、域名、状态码、MIME、正文前缀、正则和 JSON Key 等信息选择解析器。
- **调度与重试层**：处理握手参数、UA 变体、限退避、降级链与预算控制，而不是由底层网络库随意重试。
- **解析器层**：每个解析器只负责从已解码文本中抽取业务对象；管道不强制所有解析器输出同一结构，而是返回 `CrawlResult<T>`，上层再做语义归一。

新增 CrawlParser 的标准流程是：实现解析函数 → 注册到解析器注册表 → 在默认规则或规则包中加入匹配条件 → 补充单元测试 → 通过 site/spider 适配器调用 `crawl()`。

## 项目结构
`src/sources/pipeline` 按照职责分层组织：

```mermaid
graph TB
    T["类型定义<br/>types.ts"]
    D["响应解码<br/>decode.ts"]
    F["结构指纹<br/>fingerprint.ts"]
    M["规则匹配器<br/>matcher.ts"]
    TR["传输层<br/>transport.ts"]
    S["调度器<br/>scheduler.ts"]
    R["解析器注册表<br/>parserRegistry.ts"]
    P["内置解析器<br/>parsers/index.ts"]
    RD["默认规则<br/>rules/defaults.ts"]
    SA["站点适配器<br/>site/SiteAdapter.ts"]
    IS["导入服务<br/>services/importService.ts"]

    SA --> S
    IS --> S
    S --> TR
    S --> F
    S --> M
    S --> R
    R --> P
    RD -. "可用规则" .-> M
    TR --> D
    F --> T
    M --> T
    P --> T
    R --> T
```

**图表来源**
- [scheduler.ts:200-382](file://src/sources/pipeline/scheduler.ts#L200-L382)
- [transport.ts:1-162](file://src/sources/pipeline/transport.ts#L1-L162)
- [fingerprint.ts:1-233](file://src/sources/pipeline/fingerprint.ts#L1-L233)
- [matcher.ts:1-240](file://src/sources/pipeline/matcher.ts#L1-L240)
- [parserRegistry.ts:1-69](file://src/sources/pipeline/parserRegistry.ts#L1-L69)
- [parsers/index.ts:1-200](file://src/sources/pipeline/parsers/index.ts#L1-L200)
- [rules/defaults.ts:1-260](file://src/sources/pipeline/rules/defaults.ts#L1-L260)
- [types.ts:1-278](file://src/sources/pipeline/types.ts#L1-L278)
- [SiteAdapter.ts:1-260](file://src/sources/site/SiteAdapter.ts#L1-L260)
- [importService.ts:1-280](file://src/services/importService.ts#L1-L280)

**章节来源**
- [scheduler.ts:1-200](file://src/sources/pipeline/scheduler.ts#L1-L200)
- [types.ts:1-80](file://src/sources/pipeline/types.ts#L1-L80)

## 核心组件
Pipeline 由以下组件组成，它们都遵循“少副作用、强输入约束、错误带代码”的设计原则。

| 组件 | 文件 | 职责 | 复杂度与约束 |
|---|---|---|---|
| 类型 | `types.ts` | 定义 `CrawlIntent`、`CrawlRule`、`ParserContext`、`CrawlParser`、`CrawlResult`、`CrawlRequest`、`AttemptRecord` 等公共契约。 | 纯类型定义；`detail` 放诊断信息，避免破坏冻结契约。 |
| 解码 | `decode.ts` | 从字节数组解析为字符串，并确定实际字符集。 | 对完整响应体执行 UTF-8 / GBK 严格解码探测；失败回退到非严格 UTF-8，不抛裸异常。 |
| 指纹 | `fingerprint.ts` | 从响应头、状态码、前 8KB 文本和前 N 字节生成不可变的 `Fingerprint`。 | 只扫描前 8192 字节；顶层 JSON 键词法扫描，上限 64 个键；图片走魔数判断。 |
| 匹配 | `matcher.ts` | 把 `Fingerprint` + URL + 响应头代入规则的 `when` 表达式。 | 正则长度限制 200，禁止嵌套量词；4xx/5xx 只允许显式声明 `status` 条件的规则命中。 |
| 传输 | `transport.ts` | 合并 UA/Accept/额外请求头，调底层的 `httpClient`，强制 `retries: 0`，并把状态码交给上层。 | 探测窗口内使用硬超时；超限响应直接报 `E_INVALID_INPUT`。 |
| 调度 | `scheduler.ts` | 握手 → 传输 → 指纹 → 匹配 → 解析 → UA 变体 → 重试 → 降级。 | 预算硬上限、最多三次降级；探测窗口不重试；记录全部尝试轨迹。 |
| 注册表 | `parserRegistry.ts` | 保存 `ParserId → CrawlParser`；未注册抛 `E_UNSUPPORTED_FORMAT`。 | 模块加载时自动注册内置解析器；提供测试重置辅助。 |
| 内置解析器 | `parsers/index.ts` | TVBox JSON、订阅原文、HTML 播放页、XML/RSS、拒绝类解析器。 | 仅做解析，不发请求、不改 DOM、不写本地存储。 |
| 默认规则 | `rules/defaults.ts` | 内置优先级策略：拒绝图片/空响应/普通 HTML、支持 HTML MIME 中的 JSON、通用 CMS JSON、直播列表透传等。 | 规则仅声明匹配条件、解析器 ID、重试策略和握手参数。 |

**章节来源**
- [types.ts:80-278](file://src/sources/pipeline/types.ts#L80-L278)
- [decode.ts:1-134](file://src/sources/pipeline/decode.ts#L1-L134)
- [fingerprint.ts:1-120](file://src/sources/pipeline/fingerprint.ts#L1-L120)
- [matcher.ts:1-60](file://src/sources/pipeline/matcher.ts#L1-L60)
- [parserRegistry.ts:1-69](file://src/sources/pipeline/parserRegistry.ts#L1-L69)
- [parsers/index.ts:1-120](file://src/sources/pipeline/parsers/index.ts#L1-L120)
- [rules/defaults.ts:1-120](file://src/sources/pipeline/rules/defaults.ts#L1-L120)

## 架构总览
一次 `crawl()` 的完整流程如下。它同时支撑 site 源的 CMS API、订阅源的 HTML/JSON/逐行 URL、RSS/XML，以及 playpage 的 HTML 视频直链嗅探。

```mermaid
sequenceDiagram
    participant Caller as "调用方<br/>SiteAdapter / ImportService"
    participant Scheduler as "调度器<br/>scheduler.crawl"
    participant Transport as "传输层<br/>transport"
    participant Decode as "解码器<br/>decodeBody"
    participant Finger as "指纹<br/>fingerprintOf"
    participant Match as "规则匹配<br/>matchRule"
    participant Registry as "解析器注册表<br/>parserRegistry"
    participant Parser as "具体解析器"
    
    Caller->>Scheduler: crawl({intent, url, budgetMs})
    Scheduler->>Transport: 发起握手+HTTP 请求
    Transport->>Decode: 读取字节并解码正文
    Decode-->>Transport: text + charset
    Transport-->>Scheduler: 保留 status/headers/text/bytes
    Scheduler->>Finger: fingerprintOf(status, headers, prefix, bytes)
    Finger-->>Scheduler: Fingerprint
    Scheduler->>Match: matchRule(fingerprint, url, headers)
    Match-->>Scheduler: 选中 CrawlRule
    Scheduler->>Registry: require(rule.parser)
    Registry-->>Scheduler: CrawlParser
    Scheduler->>Parser: parse(ParserContext)
    Parser-->>Scheduler: 结构化值
    Scheduler-->>Caller: CrawlResult{value, ruleId, attempts}
```

**图表来源**
- [scheduler.ts:200-382](file://src/sources/pipeline/scheduler.ts#L200-L382)
- [transport.ts:80-162](file://src/sources/pipeline/transport.ts#L80-L162)
- [decode.ts:80-134](file://src/sources/pipeline/decode.ts#L80-L134)
- [fingerprint.ts:120-233](file://src/sources/pipeline/fingerprint.ts#L120-L233)
- [matcher.ts:201-240](file://src/sources/pipeline/matcher.ts#L201-L240)
- [parserRegistry.ts:20-69](file://src/sources/pipeline/parserRegistry.ts#L20-L69)
- [parsers/index.ts:1-120](file://src/sources/pipeline/parsers/index.ts#L1-L120)

**章节来源**
- [scheduler.ts:200-382](file://src/sources/pipeline/scheduler.ts#L200-L382)
- [SiteAdapter.ts:392-407](file://src/sources/site/SiteAdapter.ts#L392-L407)

## 详细组件分析

### 类型与结果契约
Pipeline 的核心输入是 `CrawlRequest` 与 `CrawlOptions`，核心输出是 `CrawlResult<T>`。`CrawlResult` 保留了成功值、命中的规则、解析器、完整指纹以及每次尝试的诊断轨迹。这些字段使调试可以从“哪个规则、哪个解析器、哪次尝试、花费多少毫秒、错误码是什么”五个维度还原过程。

关键类型说明：

| 概念 | 含义 |
|---|---|
| `CrawlIntent` | 意图枚举，包括订阅、目录、详情、搜索、播放页和探测。 |
| `CrawlRule` | 一条策略：优先级、意图范围、`when` 条件、解析器 ID、解析器选项、降级链、终止标记、重试策略、握手配置和成本等级。 |
| `CrawlParser` | 一个命名解析器，必须声明 `id`、`version`、支持的 `intents`，并提供 `parse(ctx)`。 |
| `ParserContext` | 向解析器暴露的输入，包括 intent、URL、状态码、响应头、已解码 text、原始 bytes、charset、fingerprint、options、信号、日志和受限工具集。 |
| `CrawlResult` | 包含结构化值、ruleId、parserId、指纹、attempts 与 totalMs。 |
| `AttemptRecord` | 每次尝试的状态：步骤、规则、解析器、UA、HTTP 状态、是否成功、错误码、详情、耗时。 |
| `CrawlRequest` | 一次 crawl 的输入，含预算、可选 header、取消信号、优先规则、源配置指纹和响应体字节上限。 |

**章节来源**
- [types.ts:180-278](file://src/sources/pipeline/types.ts#L180-L278)

### 解码层：BOM、声明字符集与全量探测
解码器的目标是“永远产出可读字符串”，即使站点声明了错误字符集。它的决策顺序是：

1. 检查 UTF-8 BOM。
2. 检查 UTF-16LE / UTF-16BE BOM。
3. 如果 `Content-Type` 声明可识别字符集，使用严格解码。
4. 否则用完整响应体依次尝试 UTF-8 严格解码、GBK 严格解码。
5. 最后兜底用非严格 UTF-8 解码，交由后续规则继续判定。

此外，`normalizeCharset` 把 `GB2312/GBK/GB18030/x-gbk` 归一为 `gbk`，避免同类编码被当成不同名称。

```mermaid
flowchart TD
    Start(["响应字节"]) --> Bom8b["检测 UTF-8 BOM"]
    Bom8b -->|命中| Utf8Bom["按 UTF-8 解码"]
    Bom8b -->|未命中| Bom16le["检测 UTF-16LE"]
    Bom16le -->|命中| Utf16Le["按 UTF-16LE 解码"]
    Bom16le -->|未命中| Bom16be["检测 UTF-16BE"]
    Bom16be -->|命中| Utf16Be["按 UTF-16BE 解码"]
    Bom16be -->|未命中| HeaderCheck["从 Content-Type 取 charset"]
    HeaderCheck -->|可解析| StrictHeader["按声明字符集严格解码"]
    StrictHeader --> DecodeDone["输出 decoded"]
    HeaderCheck -->|不可解析| Utf8Strict["UTF-8 严格解码全文"]
    Utf8Strict -->|成功| Utf8Ok["输出 UTF-8"]
    Utf8Strict -->|失败| GbkStrict["GBK 严格解码全文"]
    GbkStrict -->|成功| GbkOk["输出 GBK"]
    GbkStrict -->|失败| Fallback["非严格 UTF-8 解码"]
    Fallback --> DecodeDone
    Utf8Bom --> DecodeDone
    Utf16Le --> DecodeDone
    Utf16Be --> DecodeDone
    Utf8Ok --> DecodeDone
    GbkOk --> DecodeDone
```

**图表来源**
- [decode.ts:20-134](file://src/sources/pipeline/decode.ts#L20-L134)

**章节来源**
- [decode.ts:1-134](file://src/sources/pipeline/decode.ts#L1-L134)

### 指纹层：结构特征与哈希
指纹不存条目内容和时间戳，只存可用于区分格式的“静态形状”。它包括：

- HTTP 状态码和 `Content-Type`。
- 归一化 MIME。
- 已解码正文的前 8KB。
- 首非空白字符。
- JSON 词法判定的顶层键集合（上限 64）。
- 是否像 JSON、XML、HTML。
- 基于魔数的图片判定。
- 是否为空的 URL 行列表。
- Cloudflare `cf-ray`、`server`、`retry-after` 头部线索。
- 是否跨 host 跳转及最终主机名。
- 由状态、MIME、首字符、形状和排序后的 JSON Key 组成的哈希。

这个设计有两个意义：一是规则能稳定命中格式特征；二是同站列表变化不会导致指纹缓存失效。

```mermaid
flowchart TD
    Input["FingerprintInput<br/>status, headers, text, bytes, url"] --> Slice["切片前 8KB 文本"]
    Slice --> FirstChar["找首非空白字符"]
    Slice --> JsonKeys["词法扫描顶层 JSON 键"]
    Bytes --> Magic["检查 PNG/JPEG/GIF/BMP 魔数"]
    Slice --> LooksJson{"以 '{' 或 '[' 开头？"}
    Slice --> LooksXml{"<?xml 或 <rss>/<feed>？"}
    Slice --> LooksHtml{"<!doctype|<html|<meta...？"}
    Slice --> UrlList{"逐行 http/https URL？"}
    FirstChar --> Shape["构建形状 j/x/h/i/u/e"]
    JsonKeys --> Keys["去重并排序"]
    Shape --> Hash["djb2(状态|MIME|首字符|形状|Keys)"]
    Magic --> IsImage["looksLike.image"]
    Slice --> Empty["去空白后为空？"]
    Hash --> Result["输出 Fingerprint"]
```

**图表来源**
- [fingerprint.ts:1-233](file://src/sources/pipeline/fingerprint.ts#L1-L233)
- [types.ts:40-120](file://src/sources/pipeline/types.ts#L40-L120)

**章节来源**
- [fingerprint.ts:1-233](file://src/sources/pipeline/fingerprint.ts#L1-L233)

### 匹配层：URL、域名、状态码与正则
匹配器的输入是 `Fingerprint`、`url`、`Headers`，以及一组候选规则。匹配语义如下：

- 首先过滤出包含当前 `intent` 的规则。
- 对 4xx/5xx 响应，再额外过滤为“显式声明 `status` 条件的规则”，避免 `reject.empty` 之类的拒绝规则把错误响应误判成“格式不支持”。
- 按 `priority` 升序排序，同优先级保持声明顺序。
- 如果传入 `preferRules`，其命中规则优先级 `-1000`，使其排在最前。
- `when.all` 全部满足，`when.any` 至少一条满足，`when.not` 全都不满足。
- 字段支持：状态码、`contentType`、`mime`、字符集、正文前缀、正则、魔数、JSON Key、JSON 数组/对象特征、HTML/XML/Image/Empty、HTTP 头、域名、最终主机名和原始 URL。
- 正则在编译期进行安全检查：长度不超过 200，并且不允许嵌套量词 `(\\w+)+` 这类可能灾难回溯的模式。

```mermaid
flowchart TD
    Rules["候选规则"] --> FilterIntent["按 intent 过滤"]
    FilterIntent --> ErrorResponse{"status ≥ 400？"}
    ErrorResponse -->|是| OnlyStatusRules["只允许有 status 条件的规则"]
    ErrorResponse -->|否| KeepAll["保留全部"]
    OnlyStatusRules --> PreferSort["注入 preferRules 优先级并排序"]
    KeepAll --> PreferSort
    PreferSort --> Evaluate["逐个执行 when.all/any/not"]
    Evaluate --> Hit{"命中？"}
    Hit -->|是| ReturnRule["返回第一条规则"]
    Hit -->|否| NoMatch["返回 null"]
```

**图表来源**
- [matcher.ts:60-240](file://src/sources/pipeline/matcher.ts#L60-L240)
- [rules/defaults.ts:1-260](file://src/sources/pipeline/rules/defaults.ts#L1-L260)

**章节来源**
- [matcher.ts:1-240](file://src/sources/pipeline/matcher.ts#L1-L240)

### 解析器与注册表
解析器是一个无副作用的函数对象。它不能发请求、不能读写 DOM 或 IndexedDB，也不能写全局状态；同一个输入必须产生确定性输出。这使它可以被固定 fixture 回放和单测验证。

内置解析器包括：

| 解析器 ID | 意图 | 作用 |
|---|---|---|
| `json.tvbox` | catalog/detail/search/probe | 严格 JSON，并按 TVBox 形状校验 `list`/`class`。 |
| `sub.raw` | subscription | 非空校验后原样返回，交给上层的 `subscriptionParser`。 |
| `sub.html-sniff` | subscription | HTML 落地页中提取同域 JSON/TXT 候选链接。 |
| `html.media` | playpage | 从网页或清单中提取 m3u8/mp4/webm 直链。 |
| `xml.vod` | catalog/detail/search | XML/RSS 文本解析，可按路径与字段映射取出 vod 节点。 |
| `text.charset` | subscription | 针对特定 charset 的特殊处理。 |
| `reject.fixed` | 多意图 | 主动拒绝类解析器，把已知错误转为标准 AppError。 |

注册表维护 Map 并提供 `register`、`require`、`has`、`list` 和能力校验 `supports`。模块启动时会把内置解析器全部注册到全局实例上。

```mermaid
classDiagram
    class ParserRegistry {
        -parsers : Map~string, CrawlParser~
        +register(parser) void
        +require(id) CrawlParser
        +has(id) boolean
        +list() CrawlParser[]
        +supports(id, intent) boolean
    }

    class CrawlParser {
        <<interface>>
        +id : string
        +version : number
        +intents : CrawlIntent[]
        +parse(context) unknown
    }

    class JsonTvboxParser {
        +id : "json.tvbox"
        +intents : ["catalog","detail","search","probe"]
        +parse(ctx)
    }

    class SubRawParser {
        +id : "sub.raw"
        +intents : ["subscription"]
        +parse(ctx)
    }

    class HtmlMediaParser {
        +id : "html.media"
        +intents : ["playpage"]
        +parse(ctx)
    }

    ParserRegistry --> CrawlParser : "管理"
    JsonTvboxParser ..|> CrawlParser
    SubRawParser ..|> CrawlParser
    HtmlMediaParser ..|> CrawlParser
```

**图表来源**
- [parserRegistry.ts:1-69](file://src/sources/pipeline/parserRegistry.ts#L1-L69)
- [parsers/index.ts:1-120](file://src/sources/pipeline/parsers/index.ts#L1-L120)
- [types.ts:200-237](file://src/sources/pipeline/types.ts#L200-L237)

**章节来源**
- [parserRegistry.ts:1-69](file://src/sources/pipeline/parserRegistry.ts#L1-L69)
- [parsers/index.ts:1-200](file://src/sources/pipeline/parsers/index.ts#L1-L200)

### 调度层：并发、退避、降级的统一入口
调度器并不承担“多源并发拉取”这一职责本身——它负责的是“单次 `crawl()` 的内部并发控制”：包括握手变体、规则重试和降级链。跨站点的多源并发通常由上层调用处（如订阅刷新或搜索聚合）组合多个 `crawl()`。

调度核心机制：

| 机制 | 行为 |
|---|---|
| 预算 | 每种意图有默认毫秒预算，探测场景最小，CMS 列表/详情/搜索为 8s，订阅 12s。 |
| 超时下限/上限 | 单次尝试不低于 1000ms，不高于 15000ms，且受剩余预算收缩。 |
| UA 变体 | 仅在 403/429 且规则定义了 `handshakeVariants` 时切换下一个 UA。 |
| 重试 | 仅对规则 `retry.retryOn` 中包含的错误且未满 `maxAttempts` 时退避重试。 |
| 降级链 | 解析失败时按 `fallback` 顺序查找未尝试过的规则，最多 3 跳。 |
| 探测窗口 | 某些地址启用探测模式时不进行二次尝试，保证硬 3 秒上限不被突破。 |
| 错误装饰 | 最终错误会在 detail 中追加尝试轨迹，例如 `cms.json/E_HTTP_403 → cms.ua-adaptive/E_SUCCESS`。 |
| 取消 | 退避 sleep 监听 `AbortSignal`，被取消后立即抛出 `E_ABORTED`。 |

```mermaid
flowchart TD
    Entry(["crawl 开始"]) --> Budget["计算 deadline = now + budgetMs"]
    Budget --> Attempt["attemptOnce：握手 → transport → fingerprint → match → parse"]
    Attempt --> Ok{"解析成功？"}
    Ok -->|是| Result["返回 CrawlResult"]
    Ok -->|否| Abort{"错误是 E_ABORTED？"}
    Abort -->|是| Cancel["抛出 E_ABORTED"]
    Abort -->|否| ProbeWindow{"是否探测窗口？"}
    ProbeWindow -->|是| StopProbe["停止当前尝试"]
    ProbeWindow -->|否| Variant{"403/429 且有 UA 变体？"}
    Variant -->|是| TryVariant["切换到下一个 handshakeVariants"]
    Variant -->|否| Retry{"符合 retryOn 且 maxAttempts 未耗尽？"}
    Retry -->|是| Backoff["sleep(backoffMs)"]
    Retry -->|否| FallbackSearch["查找 fallback 规则"]
    Backoff --> Attempt
    Variant --> Attempt
    FallbackSearch -->|找到| NewStep["以 forcedRule 重新尝试"]
    FallbackSearch -->|未找到| Finalize["构造最终错误"]
    NewStep --> Attempt
    Finalize --> Decorate["附加 attempts 轨迹"]
    Decorate --> ThrowError["抛出带轨迹的 AppError"]
```

**图表来源**
- [scheduler.ts:200-382](file://src/sources/pipeline/scheduler.ts#L200-L382)
- [transport.ts:80-162](file://src/sources/pipeline/transport.ts#L80-L162)

**章节来源**
- [scheduler.ts:200-382](file://src/sources/pipeline/scheduler.ts#L200-L382)

### site/spider 源如何挂载 Pipeline
site 源的 `SiteAdapter` 已把 CMS 的请求交给 pipeline：它不再自己做“判断是不是 JSON、是不是 HTML、要不要换 UA”，而是拼接 URL 和业务参数后调用 `crawl()`，再把结构化的 TVBox 结果继续用于分类、分页、详情和播放页解析。

对于 spider 源，现有仓库中 `spiderPlugin.ts` 属于原生桥接插件，真正的 spider 运行逻辑由原生侧提供；前端侧若需要接入新 spider 的解析链路，应复用 `crawl()` 的相同思路：让 spider 返回可序列化的内容，再用 fingerprint + matcher + parser 把 HTML、JSON、RSS 和自定义 Spider 协议统一成下游消费的结构。

**章节来源**
- [SiteAdapter.ts:392-407](file://src/sources/site/SiteAdapter.ts#L392-L407)
- [scheduler.ts:320-382](file://src/sources/pipeline/scheduler.ts#L320-L382)

## 依赖关系分析

```mermaid
graph LR
    A["SiteAdapter.ts"] --> S["scheduler.ts"]
    B["importService.ts"] --> S
    S --> T["transport.ts"]
    S --> FP["fingerprint.ts"]
    S --> MT["matcher.ts"]
    S --> PR["parserRegistry.ts"]
    PR --> PI["parsers/index.ts"]
    S --> RD["rules/defaults.ts"]
    T --> DC["decode.ts"]
    S --> TY["types.ts"]
    FP --> TY
    MT --> TY
    PI --> TY
    RD --> TY
```

**图表来源**
- [SiteAdapter.ts:392-407](file://src/sources/site/SiteAdapter.ts#L392-L407)
- [importService.ts:1-120](file://src/services/importService.ts#L1-L120)
- [scheduler.ts:200-382](file://src/sources/pipeline/scheduler.ts#L200-L382)
- [transport.ts:1-162](file://src/sources/pipeline/transport.ts#L1-L162)
- [fingerprint.ts:1-233](file://src/sources/pipeline/fingerprint.ts#L1-L233)
- [matcher.ts:1-240](file://src/sources/pipeline/matcher.ts#L1-L240)
- [parserRegistry.ts:1-69](file://src/sources/pipeline/parserRegistry.ts#L1-L69)
- [parsers/index.ts:1-200](file://src/sources/pipeline/parsers/index.ts#L1-L200)
- [rules/defaults.ts:1-260](file://src/sources/pipeline/rules/defaults.ts#L1-L260)
- [types.ts:1-278](file://src/sources/pipeline/types.ts#L1-L278)

**章节来源**
- [scheduler.ts:1-200](file://src/sources/pipeline/scheduler.ts#L1-L200)
- [transport.ts:1-80](file://src/sources/pipeline/transport.ts#L1-L80)

## 性能优化建议

### 并发上限
Pipeline 内部不是“多站点无限并行器”。`crawl()` 内部按顺序执行一次握手、可能的 UA 变体、规则重试和降级链。真正的多源并发应交给上层：

- **订阅刷新**：对订阅条目做有限并行，共享 `AbortSignal`，避免应用关闭或导航后悬停。
- **搜索聚合**：对搜索结果也加并发上限，防止一次搜索触发数百条外部接口。
- **推荐源/首页**：采用渐进渲染，先展示最快命中的结果，再增量更新。

### 请求间隔与退避
默认规则已经配置网络类错误的退避，但新增站点时应避免所有源共用同一退避曲线：

- 对高延迟站点单独放宽 `budgetMs`，不要让慢源拖垮快源。
- 对高频短接口使用较小 `backoffMs`。
- 利用 `jitterRatio` 打散重试尖峰。
- 对 403/429 使用 UA 变体，不要用频繁重试淹没站点。

### HTML 处理成本
HTML 解析比 JSON 昂贵得多。建议：

- 只在 playpage 和 `sub.html-sniff` 等明确场景消耗 HTML 字符串。
- RSS/XML 解析尽量限定列表路径，避免遍历整篇大型文档。
- 避免在解析器里做大量 DOM 操作或 JSON.parse 大文本；如需 JSON 可复用 `ctx.parsedJson`。
- 利用指纹的前 8KB 短路匹配：无法匹配时尽早拒绝，不把完整 HTML 传给重型解析器。

### 结果缓存策略
当前指纹设计更适合“匹配稳定形态”，而非完整响应缓存。可在上层引入基于以下键的缓存：

| 缓存键 | 适用场景 | 失效条件 |
|---|---|---|
| `intent` + `canonicalUrl` | CMS 目录页、搜索页 | 配置变更、分页变化、源禁用。 |
| `configHash` + `url` | 带鉴权头的源 | 用户凭证变更。 |
| `fingerprint.hash` | 小体积固定配置索引 | 响应结构改变。 |
| 播放器直链 | 短视频片段、HLS 列表 | 过期时间较短，因为直链易失效。 |

缓存必须保守：不要缓存用户认证凭据和可变页面数据；只能缓存公开响应，并在 UI 中显示缓存新鲜度。

### 调试方法
常见定位步骤：

1. 打开 `CrawlResult.attempts`，查看 `step`、`ruleId`、`httpStatus`、`errorCode` 与 `ms`。
2. 确认 `matchers` 是否符合预期：优先检查 `when.status` 是否在错误响应下被排除。
3. 确认 `fingerprint.mime`、`firstChar`、`looksLike.json/html/xml` 是否与站点实际格式一致。
4. 确认解析器 id 已在 `parserRegistry` 注册，且 `intents` 包含当前意图。
5. 确认规则没有互相覆盖；同名规则中优先级更高者会拦截。
6. 若任务被中断，检查外层 `AbortSignal` 是否在解析过程中取消。

**章节来源**
- [scheduler.ts:200-382](file://src/sources/pipeline/scheduler.ts#L200-L382)
- [matcher.ts:201-240](file://src/sources/pipeline/matcher.ts#L201-L240)
- [types.ts:214-278](file://src/sources/pipeline/types.ts#L214-L278)

## 排查指南

### match 失败：规则未命中
表现：返回 `暂不支持该格式` 或直接抛出网络错误。

排查路径：

1. 打印指纹的 `mime`、`contentType`、`status`、`firstChar`、`prefix` 前 80 字。
2. 检查 `rules/defaults.ts` 中对应意图的优先级，特别是 `cms.json` 和 `cms.json-on-html-mime`。
3. 如果目标站点是 Cloudflare 代理，确认规则是否正确处理 `text/html` 中带 JSON 前缀的情况。
4. 如果是 403/429，确认规则是否声明了 `field: 'status'`，否则会被安全过滤过滤掉。
5. 如需临时生效，可通过测试入口替换活跃规则集合，但生产应保持声明式规则。

**章节来源**
- [matcher.ts:60-240](file://src/sources/pipeline/matcher.ts#L60-L240)
- [rules/defaults.ts:120-260](file://src/sources/pipeline/rules/defaults.ts#L120-L260)
- [scheduler.ts:200-340](file://src/sources/pipeline/scheduler.ts#L200-L340)

### parse 结果为空：解析器未拒绝或返回空值
表现：命中规则，但没有产出预期值。

排查路径：

1. 确认解析器抛出了明确的 AppError，而不是返回 `null` 或空数组。
2. TVBox JSON 解析器要求顶层 `list` 为数组，或 `class` 存在；不符合则拒绝。
3. HTML 播放页解析器只有在找到 m3u8/mp4/webm 时才返回值，否则会抛 `E_NO_PLAY_URL`。
4. XML 解析器的列表路径和字段映射要与实际 RSS/XML 根路径一致。
5. 如果是订阅链路，注意订阅解析器只做“格式校验 + 原样返回”，真正订阅展开在更上层。

**章节来源**
- [parsers/index.ts:60-160](file://src/sources/pipeline/parsers/index.ts#L60-L160)
- [parsers/index.ts:200-325](file://src/sources/pipeline/parsers/index.ts#L200-L325)

### 重复条目：同一 URL 出现多次
Pipeline 本身不负责“业务级去重”，它负责的是“一次 crawl 的去重轨迹”。真正重复应由上层处理：

- 订阅导入阶段对 `source.key`、`name + baseUrl` 去重。
- 搜索结果按媒体唯一键分组。
- 缓存键需排除 page/pagecount/limit 等分页变量。
- 如果指纹包含条目列表，会导致缓存不稳定；应按当前设计只缓存结构特征。

**章节来源**
- [importService.ts:120-280](file://src/services/importService.ts#L120-L280)
- [fingerprint.ts:1-80](file://src/sources/pipeline/fingerprint.ts#L1-L80)

### 任务被中断：E_ABORTED 或 timeout
表现：日志中出现取消或预算耗尽。

排查路径：

1. 查看 `totalMs` 是否接近预算，以及最后一次尝试耗时。
2. 如果是订阅预览，检查是否启用了 jar 预检造成阻塞。
3. 如果是探测场景，确认 `probeTimeoutFor` 触发了探测窗口，此时不再重试。
4. 如果上层传入 `signal`，检查页面离开、批量取消是否意外中止。
5. 对慢站点增加 `budgetMs`，但对敏感接口保留硬上限，防止界面长时间 loading。

**章节来源**
- [scheduler.ts:320-382](file://src/sources/pipeline/scheduler.ts#L320-L382)
- [transport.ts:80-140](file://src/sources/pipeline/transport.ts#L80-L140)

## 结论
爬虫解析 Pipeline 用“指纹、规则、解析器、调度”四个层次解耦了来源差异。解码器保证字符集，指纹提供稳定的结构描述，匹配器把业务站点特征表达为声明式规则，解析器专注纯数据抽取，调度器集中处理超时、重试、降级和取消。

新增站点时，应优先通过声明式规则适配，而不是修改调度器和解析器核心。只有当某个站点的响应形状确实超出既有解析器能力时，才新增解析器，并确保它只读上下文、不发起网络、不写入持久状态，再通过注册表和规则包挂载到 site 或 import 链路中。