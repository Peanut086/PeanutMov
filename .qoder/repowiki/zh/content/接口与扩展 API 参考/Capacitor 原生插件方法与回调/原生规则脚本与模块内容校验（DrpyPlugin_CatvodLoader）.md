# 原生规则脚本与模块内容校验（DrpyPlugin / CatvodLoader）

<cite>
**本文引用的文件**
- [CatvodLoader.java](file://android/app/src/main/java/com/qoder/cinema/drpy/CatvodLoader.java)
- [DrpyPlugin.java](file://android/app/src/main/java/com/qoder/cinema/DrpyPlugin.java)
- [RuleContent.java](file://android/app/src/main/java/com/qoder/cinema/drpy/RuleContent.java)
- [UpstreamBreaker.java](file://android/app/src/main/java/com/qoder/cinema/UpstreamBreaker.java)
- [RuleContentTest.java](file://android/app/src/test/java/com/qoder/cinema/drpy/RuleContentTest.java)
- [UpstreamBreakerTest.java](file://android/app/src/test/java/com/qoder/cinema/UpstreamBreakerTest.java)
</cite>

## 目录

1. [文档目标与结论总览](#文档目标与结论总览)
2. [关键组件与职责边界](#关键组件与职责边界)
3. [校验策略：RuleContent 的单一判定口径](#校验策略rulecontent-的单一判定口径)
4. [DrpyPlugin 的规则加载与缓存校验流程](#drpyplugin-的规则加载与缓存校验流程)
5. [CatvodLoader 的依赖模块下载与别名说明符处理](#catvodloader-的依赖模块下载与别名说明符处理)
6. [失败现象、根因区分与排障建议](#失败现象根因区分与排障建议)
7. [行为契约与测试约束](#行为契约与测试约束)
8. [相关外部机制：上游主机熔断](#相关外部机制上游主机熔断)
9. [性能与内存特征](#性能与内存特征)
10. [结论与使用建议](#结论与使用建议)

### 文档目标与结论总览

本主题聚焦 Android 端两类原生资源的内容合法性校验：

| 场景 | 拥有者 | 主要校验点 |
|---|---|---|
| Drpy JS 规则源码落盘 | `DrpyPlugin` | 临时文件内容是否为 JS；HTML 镜像页直接删除临时文件并抛出可被上层识别为镜像门户返回的异常 |
| Catvod JS 依赖模块下载 | `CatvodLoader` | 临时文件头是否像 JS；命中磁盘缓存后仍按旧文件头重判，命中错误页则删除并重下 |
| 统一判定入口 | `RuleContent.problem(String)` | 空内容、HTML 开头、疑似文本状态行返回可读描述；其余返回 null 表示通过 |

需要首先澄清一项**不成立**的预期：原始需求把「内联判断搬移到 `RuleContent.problem(String)`」写成 P2-8 动作，但当前仓库中 `RuleContent` 本身就是 `P2-8` 的实现类，其头部注释明确写明了这条迁移意图。真正由本次验收确认的行为是：

- `DrpyPlugin` 与 `CatvodLoader` 均通过 `headOf(...)` + `RuleContent.problem(...)` 对**文件首块数据**做判定；
- `downloadRuleTo` 在落盘前检测出 HTML 时只删除临时文件，并把包含大小和 URL 的信息传播给上层；
- `resolveSpecifier` 对 `#` 别名说明符仅记录警告日志，不调用别名表（引擎没有对应映射），也不会因此拒绝整份规则；
- `fetchModule` 命中磁盘缓存时使用 `inspectCached(headOf(file))` 重新判定，命中错误页即删除旧缓存并重下；
- `headOf` 最多读取 4096 字节，代价恒定为一次小规模 I/O。

**本节未引用具体实现片段。**

### 关键组件与职责边界

```mermaid
flowchart TD
    A["调用方<br/>load 或构建 catvod bundle"] --> B{"规则还是模块"}
    B -->|"Drpy JS 规则"| C["DrpyPlugin.loadRuleCode"]
    B -->|"Catvod 相对 import"| D["CatvodLoader.fetchModule"]
    C --> E["DrpyPlugin.downloadRuleTo"]
    D --> F["CatvodLoader.downloadTo"]
    E --> G["DrpyPlugin.inspectRuleContent"]
    F --> H["CatvodLoader.RuleContent.problem"]
    G --> I["RuleContent.problem"]
    H --> I
    I --> J{"看起来像 JS？"}
    J -->|"是"| K["落盘或进入拼接产物"]
    J -->|"否"| L["删除临时文件或旧缓存<br/>抛出带大小、URL 的问题信息"]
```

**图表来源**
- [DrpyPlugin.java:268-394](file://android/app/src/main/java/com/qoder/cinema/DrpyPlugin.java#L268-L394)
- [CatvodLoader.java:479-643](file://android/app/src/main/java/com/qoder/cinema/drpy/CatvodLoader.java#L479-L643)
- [RuleContent.java:34-60](file://android/app/src/main/java/com/qoder/cinema/drpy/RuleContent.java#L34-L60)

职责划分如下：

| 组件 | 是否持有网络请求 | 是否写入持久缓存 | 是否参与 QuickJS 产物构造 | 内容校验位置 |
|---|---|---|---|---|
| `DrpyPlugin` | 是 | 规则文件 + 地址到临时文件的访问映射 | 否 | 下载单个规则后、`renameTo` 前 |
| `CatvodLoader` | 是 | 单模块 8MB、总量 16MB、最多 40 个模块 | 是 | 依赖模块下载后、`renameTo` 前；缓存读取前 |
| `RuleContent` | 否 | 否 | 否 | 提供统一判定方法 |
| `UpstreamBreaker` | 无 | 仅进程内 LRU 表 | 否 | 不参与内容判定 |

**本节来源**
- [DrpyPlugin.java:38-61](file://android/app/src/main/java/com/qoder/cinema/DrpyPlugin.java#L38-L61)
- [DrpyPlugin.java:268-394](file://android/app/src/main/java/com/qoder/cinema/DrpyPlugin.java#L268-L394)
- [CatvodLoader.java:18-47](file://android/app/src/main/java/com/qoder/cinema/drpy/CatvodLoader.java#L18-L47)
- [CatvodLoader.java:479-643](file://android/app/src/main/java/com/qoder/cinema/drpy/CatvodLoader.java#L479-L643)
- [RuleContent.java:8-60](file://android/app/src/main/java/com/qoder/cinema/drpy/RuleContent.java#L8-L60)

### 校验策略：RuleContent 的单一判定口径

`RuleContent` 是“拉回的字节是否像 JS”的唯一权威判定类。它接收的是**文件头部**而非全文，这是有意设计：规则或模块可达上限为 8MB，但误返回的镜像错误页通常很短；只看开头可以避免每次加载都扫描大文件。

```mermaid
flowchart TD
    Start(["传入 head"]) --> Empty{"head 为空？"}
    Empty -->|"是"| NullCheck["返回内容为空"]
    Empty -->|"否"| Bom{"首字符是 U+FEFF？"}
    Bom -->|"是"| StripBom["去掉首个 BOM"]
    Bom -->|"否"| Trim
    StripBom --> Trim["trim()"]
    Trim --> TrimEmpty{"trimmed 为空？"}
    TrimEmpty -->|"是"| NullCheck
    TrimEmpty -->|"否"| HtmlHead
    HtmlHead{"以 < 开头<br/>或 <!doctype、<html？"} -->|"是"| HtmlProblem["返回返回的是 HTML 页面而非 JS 源码"]
    HtmlHead -->|"否"| FirstLine
    FirstLine["取首行"] --> StatusBody{"匹配三位数状态行？"}
    StatusBody -->|"是"| StatusProblem["返回返回的是错误提示而非 JS 源码"]
    StatusBody -->|"否"| Pass(["返回 null，视为通过"])
```

**图表来源**
- [RuleContent.java:34-60](file://android/app/src/main/java/com/qoder/cinema/drpy/RuleContent.java#L34-L60)

判定有三个确定结果：

| 输入形态 | 返回值 | 下游影响 |
|---|---|---|
| `null`、空串、全空白 | 内容为空 | 属于内容问题 |
| HTML 文档标记 | 返回的是 HTML 页面而非 JS 源码 | `DrpyPlugin` 会转为 `HtmlResponseException`；TS 账本据此把镜像故障排除在坏规则之外 |
| 纯文本状态行 | 返回的是错误提示而非 JS 源码（首行被截断展示） | 落入通用 `IllegalStateException` |
| 其他内容 | `null` | 允许通过 |

测试同时覆盖了两组敏感分支：

- BOM 前缀下的真实 JS 必须放行；
- 正文中出现的 `<html>`、错误提示字符串以及数字键对象不能误判。

需要注意语义细节：状态行判定要求首行形如“三位数 + 冒号或空格 + 不超过 80 字节的短文本”，长首行不被当作错误体，因为真实脚本的首行可能很长。HTML 文案是跨层契约的一部分，`DrpyPlugin` 用 `startsWith("返回的是 HTML")` 分流，而 TS 侧用正则匹配“HTML 页面”，因此不应随意改写该段消息。

**本节来源**
- [RuleContent.java:8-60](file://android/app/src/main/java/com/qoder/cinema/drpy/RuleContent.java#L8-L60)
- [RuleContentTest.java:16-96](file://android/app/src/test/java/com/qoder/cinema/drpy/RuleContentTest.java#L16-L96)

### DrpyPlugin 的规则加载与缓存校验流程

`DrpyPlugin` 负责 Drpy JS 规则的下载、本地缓存与运行时生命周期管理。规则下载地址归一化后会生成多条候选，包括原始地址、剥离镜像前缀的直连地址以及 jsdelivr CDN 变体；同一域名下不同候选的失败不会导致 HTML 门户页继续传播。

```mermaid
sequenceDiagram
    participant UI as "前端"
    participant Plugin as "DrpyPlugin"
    participant Cache as "规则缓存目录"
    participant Rule as "RuleContent"
    participant Runtime as "DrpyRuntime"

    UI->>Plugin: load(ruleUrl, ruleText)
    Plugin->>Plugin: loadRuleCode(ruleUrl)
    Plugin->>Cache: 读已缓存规则文件
    alt 缓存命中
        Plugin->>Rule: inspectRuleContent(缓存文件)
        Rule-->>Plugin: 为空或 HTML
        alt 缓存中的内容不是 JS
            Plugin->>Cache: 删除无效缓存文件
            Plugin->>Plugin: 抛 HtmlResponseException 或一般失败
        end
    else 缓存未命中
        Plugin->>Cache: downloadRuleTo(fetchUrl, target)
        Cache->>Cache: 写入 .tmp
        Cache->>Rule: RuleContent.problem(temp 头部)
        alt 内容是 HTML
            Cache->>Cache: delete(temp)
            Cache-->>Plugin: HtmlResponseException 或 IllegalStateException
        else 内容是 JS
            Cache->>Cache: rename(tmp → target)
            Cache->>Plugin: 返回规则文本
        end
    end
    Plugin->>Runtime: new DrpyRuntime(...)
    Plugin-->>UI: {handle}
```

**图表来源**
- [DrpyPlugin.java:268-394](file://android/app/src/main/java/com/qoder/cinema/DrpyPlugin.java#L268-L394)
- [DrpyPlugin.java:396-439](file://android/app/src/main/java/com/qoder/cinema/DrpyPlugin.java#L396-L439)
- [RuleContent.java:34-60](file://android/app/src/main/java/com/qoder/cinema/drpy/RuleContent.java#L34-L60)

关于原始需求中的一个要点，应如实修正：**`DrpyPlugin` 并不定义静态方法 `inspectRuleContent(File)` 作为对外 API**。实现中它是 `loadRuleCode` 的私有帮助方法，负责读取文件头部、对比 `RuleContent.problem`，并在 HTML 命中时删除临时文件、抛出异常。

`loadRuleCode` 的逻辑顺序如下：

1. 归一化 URL；若为空则立即报错。
2. 用归一化后的原地址作为缓存 key；若已存在且健康则直接返回。
3. 缓存命中时调用内容检查：只要不是 JS，就删除缓存并从缓存映射移除；HTML 直接转成 `HtmlResponseException` 以便上层回退。
4. 创建 `filesDir/drpy-rules`。
5. 逐一尝试候选 URL。成功时更新 `ruleCache` 并返回。
6. `HtmlResponseException` 不进入下一个候选，而是向上抛出；其它候选失败才会记录到 `lastError`。
7. 全部失败后抛出最后一个错误或整体失败异常。

`downloadRuleTo` 的关键特征是：

- 连接超时、读取超时均为固定值；
- HTTP 状态码不在 2xx 范围内即抛出包含状态的 `IllegalStateException`；
- 完整下载到 `.tmp`，过程中累计字节超过 8MB 报 `rule too large`；
- 下载完成后再用 `inspectRuleContent(temp)` 做内容检查；
- HTML 命中的临时文件必须删除，然后抛出包含字节数和 URL 的 `HtmlResponseException`；非 HTML 的非 JS 内容抛出含大小与 URL 的 `IllegalStateException`；
- 仅在通过后才 `renameTo` 为目标路径，因此不会先把错误页写进正式缓存。

`DrpyPlugin.load` 捕获 `HtmlResponseException`，当 `initExt` 是以 `http`/`https` 开头的地址时再尝试从 ext 规则文件加载；否则会抛出表明脚本地址失效、服务器返回门户页的 `IllegalStateException`。这意味着“返回 HTML 页面”不再静默降级为 QuickJS 解析失败，而是有机会走 `ext` 回退。

**本节来源**
- [DrpyPlugin.java:234-261](file://android/app/src/main/java/com/qoder/cinema/DrpyPlugin.java#L234-L261)
- [DrpyPlugin.java:268-394](file://android/app/src/main/java/com/qoder/cinema/DrpyPlugin.java#L268-L394)
- [DrpyPlugin.java:396-439](file://android/app/src/main/java/com/qoder/cinema/DrpyPlugin.java#L396-L439)

### CatvodLoader 的依赖模块下载与别名说明符处理

`CatvodLoader` 负责解析 catvod 规则中的 `import`，递归收集依赖模块，将其转换为可直接交给 QuickJS 的非模块形式脚本，最后拼成一个 bundle。它与 `DrpyPlugin` 的分界在于：后者处理用户直接提供的规则源码，前者处理相对导入产生的第三方或框架类 JS 模块。

```mermaid
flowchart TD
    Build["build(ctx, ruleUrl, ruleCode)"] --> Collect["collect(...) 深度优先收集"]
    Collect --> DetectSpec["specifierOf(import 行)"]
    DetectSpec --> CheckHash{"spec 以 # 开头？"}
    CheckHash -->|"是"| Warn["记警告日志：无法解析 # 别名说明符"]
    CheckHash -->|"否"| Resolve
    Warn --> Resolve["resolveSpecifier(base, spec)"]
    Resolve --> Forbidden{"assets:// 或 file://？"}
    Forbidden -->|"是"| ThrowUrl["抛出非法说明符异常"]
    Forbidden -->|"否"| Fetch
    Fetch{"已收集？"} -->|"是"| Scan
    Fetch -->|"否"| Download["fetchModule(ctx, url)"]
    Download --> Cached{"磁盘缓存存在且未过期？"}
    Cached -->|"是"| InspectOld["inspectCached(file)"]
    InspectOld --> OldGood{"旧缓存合法？"}
    OldGood -->|"否"| DeleteOld["删除旧缓存并重下"]
    OldGood -->|"是"| ReadCache
    Cached -->|"否"| DownloadNew["downloadTo(url, target)"]
    DownloadNew --> HeadCheck["RuleContent.problem(headOf(temp))"]
    HeadCheck --> Bad{"内容不是 JS？"}
    Bad -->|"是"| DeleteTemp["delete(temp) 并抛出带大小与 url 的异常"]
    Bad -->|"否"| Rename["rename(tmp → target)"]
    Rename --> ReadCache["读取模块代码并放入内存缓存"]
    Download --> Scan["scanExports(module)"]
    Scan --> Order["依赖先于入口入序"]
    Order --> Transform["transform(...) 去 import/export 并绑定"]
    Transform --> Bundle["返回可直接 evaluate 的拼接脚本"]
```

**图表来源**
- [CatvodLoader.java:111-197](file://android/app/src/main/java/com/qoder/cinema/drpy/CatvodLoader.java#L111-L197)
- [CatvodLoader.java:198-235](file://android/app/src/main/java/com/qoder/cinema/drpy/CatvodLoader.java#L198-L235)
- [CatvodLoader.java:237-420](file://android/app/src/main/java/com/qoder/cinema/drpy/CatvodLoader.java#L237-L420)
- [CatvodLoader.java:479-643](file://android/app/src/main/java/com/qoder/cinema/drpy/CatvodLoader.java#L479-L643)

#### resolveSpecifier 对 # 别名说明符的处理

`collect` 通过 `SPEC_AT_END` 提取 import 行尾说明符。若说明符以 `#` 开头，当前实现**不会抛出错误，也不会查找别名表**，只是记录一条 `Log.w`，随后仍会继续解析。

这一点必须准确理解：`resolveSpecifier(url, spec)` 会把 `#xxx` 当成普通相对说明符传给 `URI.create(baseUrl).resolve(spec)`。根据相对地址解析行为，`#` 会成为 URI 的片段；之后再次使用该 URL 获取模块时，服务器往往忽略片段，于是可能出现同一个物理文件被当作两个模块的情形，或者重复顶层声明导致编译期失败。

源码注释把这一行为的取舍理由说得很清楚：

- 引擎中没有 npm/package 别名表，也没有 TVBox 别名映射；
- 不知道原本要取哪个文件，就无法做精确判定；
- 如果直接报错，那些“靠这份重复注入侥幸能跑”的规则也会一起失败；
- 因此改为只记警告日志，让后续相对解析照常发生。

换言之，“遇到 `#` 说明符只记警告、不改行为”的描述基本正确，但其结果是**继续按照相对地址解析**，而不是“跳过这个 import”。这是值得开发者注意的实现细节。

对于其它说明符：

- `assets://` 与 `file://` 立即抛出 `IllegalStateException`；
- 解析失败抛出带有 spec 与基地址信息的 `IllegalStateException`；
- 解析结果如果不是 `http://` 或 `https://`，也抛出 `IllegalStateException`。

#### fetchModule 与磁盘缓存校验

`fetchModule` 的顺序是：

1. 先在内存缓存命中；
2. 计算缓存文件名 `md5Of(url) + ".js"`；
3. 若文件存在，调用 `inspectCached(target)`；
4. 命中错误页时删除旧文件并把 `needsDownload` 置回 `true`；
5. 否则比较 `lastModified`，超过 24 小时 TTL 后也触发重下；
6. 下载失败时若已有旧文件，会改用旧缓存并给出 `download failed, using stale cache` 警告；没有旧文件则正常抛出异常；
7. 成功后把全部内容以 UTF-8 读入内存缓存。

`downloadTo` 的流程与 `DrpyPlugin.downloadRuleTo` 一致：先写 `.tmp`，再用 `headOf(temp)` 取最多 4096 字节交给 `RuleContent.problem`。内容不合法时删除临时文件，抛出 `IllegalStateException`，消息中包含“catvod 依赖模块”、问题描述、字节数与 URL。

#### headOf 的恒定成本

`headOf` 对文件大小做了一次 `Math.min(size, 4096)` 分配，然后用 `FileInputStream.read(byte[])` 一次读取。即使文件更大，也只会读出 4096 字节。这使 HTML 探测的 I/O 成本与文件体积无关，符合“代价恒定”的要求。

`inspectCached` 本身不向外暴露，它的唯一目的是把异常转换为“缓存不可读”的失败描述。读取失败时宁可重写一遍，也不把异常内容塞进拼接产物。

**本节来源**
- [CatvodLoader.java:111-197](file://android/app/src/main/java/com/qoder/cinema/drpy/CatvodLoader.java#L111-L197)
- [CatvodLoader.java:198-235](file://android/app/src/main/java/com/qoder/cinema/drpy/CatvodLoader.java#L198-L235)
- [CatvodLoader.java:479-539](file://android/app/src/main/java/com/qoder/cinema/drpy/CatvodLoader.java#L479-L539)
- [CatvodLoader.java:541-643](file://android/app/src/main/java/com/qoder/cinema/drpy/CatvodLoader.java#L541-L643)
- [CatvodLoader.java:645-657](file://android/app/src/main/java/com/qoder/cinema/drpy/CatvodLoader.java#L645-L657)

### 失败现象、根因区分与排障建议

两类失败的表面症状经常非常接近：QuickJS 在拼接产物早期报告语法错，例如在很靠前的行报期望括号或意外字符。但根本原因可以分为两条线。

```mermaid
flowchart TD
    Symptom["规则加载或模块加载失败"] --> Q{"浏览器控制台、Android 日志或健康账本显示什么？"}
    Q -->|"返回的是 HTML 页面而非 JS 源码<br/>或 HTTP 非 2xx"| Cause1["镜像限流、签名过期、API 路径失效"]
    Q -->|"catvod 依赖模块 返回的是 HTML 页面等<br/>或 模块过大、缓存不可读"| Cause2["依赖 URL 不可达、CDN 返回错误页"]
    Q -->|"规则内容为空"| Cause3["响应体 0 字节，或临时文件未完整写出"]
    Cause1 --> Action1["查镜像/CDN 可用性<br/>确认签名与订阅中的脚本路径"]
    Cause1 --> ExtHint["若 DrpyPlugin.load 收到 initExt，上层可能回退 ext 规则文件"]
    Cause2 --> Action2["确认 URL 直连可达<br/>清理残留的错误页缓存"]
    Cause3 --> Action3["重试下载，检查存储权限与磁盘空间"]
```

**图表来源**
- [DrpyPlugin.java:268-394](file://android/app/src/main/java/com/qoder/cinema/DrpyPlugin.java#L268-L394)
- [DrpyPlugin.java:396-439](file://android/app/src/main/java/com/qoder/cinema/DrpyPlugin.java#L396-L439)
- [CatvodLoader.java:479-643](file://android/app/src/main/java/com/qoder/cinema/drpy/CatvodLoader.java#L479-L643)
- [RuleContent.java:34-60](file://android/app/src/main/java/com/qoder/cinema/drpy/RuleContent.java#L34-L60)

#### “返回的是 HTML 页面而非 JS 源码”

典型成因包括：

- GitHub blob/gist/gitlab 网页地址没有被正确还原为 raw 直链；
- GitHub 镜像站对同一文件限流，HTTP 200 返回错误 HTML；
- 站点 API 路径失效后返回门户页；
- `initExt` 指向的地址同样被网关拦截。

诊断要点：

1. 观察 `DrpyPlugin` 打出的日志中是否出现 HTML 消息、字节数和 URL；
2. 如果是 `DrpyPlugin` 规则加载失败，查看是否走了 `initExt` 回退；
3. 如果是 Catvod 模块失败，注意消息里“catvod 依赖模块”字段和 URL；
4. 检查规则或模块地址是否来自 gh-proxy、jsdelivr 或 `raw.githubusercontent.com`；
5. 对于 Catvod 场景，确认旧缓存是否已被丢弃：命中错误页时应出现“cached module is not JS ... dropping”日志。

#### “catvod 依赖模块不是 JS”或“模块过大/不可读”

常见原因：

- 相对说明符 `#` 别名实际指向了错误地址；
- 依赖地址经过镜像前缀后得到 HTML；
- 模块超过 8MB 限制；
- 文件长度超限或缓存文件损坏；
- 缓存文件仍存在上一轮失败留下的错误页，本次仍从磁盘读取。

诊断要点：

1. `downloadTo` 在 `RuleContent.problem` 返回非 null 时会删除临时文件，因此错误页不会被写进新缓存；
2. 若 `fetchModule` 报“cached module is not JS”，说明磁盘上残留旧错误页，已被丢弃并重下；
3. 若缓存完全不可读，`inspectCached` 返回“缓存不可读”并由外层逻辑决定重新下载；
4. 检查 `catvod-modules` 目录下对应的 md5 文件名是否仍然存在：TTL 为 24 小时，未过期时不重下，但内容仍会被重新校验；
5. `MAX_MODULE_BYTES`、`MAX_TOTAL_BYTES`、`MAX_MODULES` 三个硬上限分别保护单次模块、整个 bundle 与依赖总数。

#### 其它失败定位方向

| 日志关键字 | 最可能的位置 | 建议动作 |
|---|---|---|
| `empty rule url` | `DrpyPlugin.loadRuleCode` | 检查 `ruleUrl` 与 `ruleText` 参数至少传一个 |
| `all rule url candidates failed` | `DrpyPlugin.loadRuleCode` 最终分支 | 逐一验证候选列表中的直连与 CDN 地址 |
| `module too large`、`模块过大` | `CatvodLoader.downloadTo`、`readAll` | 确认上游是否返回压缩包而非单个 JS |
| `catvod 模块数量超出上限` | `collect` | 规则引入了过多互不共享的相对模块 |
| `catvod 模块循环依赖` | `collect` | 修改规则避免循环 import |
| `暂不支持内置资源说明符` | `resolveSpecifier` | Catvod 仅支持 http(s) 模块 |
| `catvod 规则使用了无法解析的 # 别名说明符` | `collect` | 确认该别名在源工程实际对应哪个文件 |

**本节来源**
- [DrpyPlugin.java:268-394](file://android/app/src/main/java/com/qoder/cinema/DrpyPlugin.java#L268-L394)
- [DrpyPlugin.java:396-439](file://android/app/src/main/java/com/qoder/cinema/DrpyPlugin.java#L396-L439)
- [CatvodLoader.java:111-197](file://android/app/src/main/java/com/qoder/cinema/drpy/CatvodLoader.java#L111-L197)
- [CatvodLoader.java:479-643](file://android/app/src/main/java/com/qoder/cinema/drpy/CatvodLoader.java#L479-L643)

### 行为契约与测试约束

以下内容不应只在口头约定，它们已经由测试或注释显式约束。

| 契约 | 约束位置 | 违反后果 |
|---|---|---|
| HTML 消息必须能被上层按 `startsWith("返回的是 HTML")` 分流 | `RuleContent.problem` 与 `DrpyPlugin.loadRuleCode`、`DrpyPlugin.downloadRuleTo` | 镜像门户页回退逻辑失效 |
| HTML 文案中需包含“HTML 页面” | `RuleContentTest.htmlWordingIsTheContractDownstreamMatchesOn` | TS 侧账本不能把这次故障归类为镜像故障 |
| 空内容、HTML、状态行都必须返回非 null | `RuleContentTest.htmlPagesAreRejected`、`RuleContentTest.plainTextStatusBodiesAreRejected`、`RuleContentTest.emptyContentIsRejected` | 错误文件继续进入产物或缓存 |
| 真实 JS 不能被误判 | `RuleContentTest.jsModuleHeadsPass`、`RuleContentTest.jsBodiesMentioningHtmlOrNumbersPass` | 可用规则被当作坏规则 |
| BOM 前缀的真实 JS 必须放行 | `RuleContentTest.bomPrefixedJsStillPasses` | 带 BOM 的规则被拒绝 |
| 长首行不能作为状态行 | `RuleContentTest.longFirstLineIsNotTreatedAsStatusBody` | 真实长首行被误认为错误提示 |

这些约束决定了 `RuleContent.problem` 的设计取向：**宁可漏判 HTML 也不误判真实规则**。因为误判会把一条正常规则上报为坏规则，比漏判更难排查，而且会影响前端健康统计与用户体验。

此外，`CatvodLoader` 中的若干硬上限构成明确的兼容性契约：

| 常量 | 取值 | 保护对象 |
|---|---|---|
| `MAX_RULE_BYTES` | 8MB | Drpy 规则文件 |
| `MAX_MODULE_BYTES` | 8MB | 单个 catvod 模块 |
| `MAX_TOTAL_BYTES` | 16MB | catvod 拼接产物 |
| `MAX_MODULES` | 40 | 依赖拓扑规模 |
| `CONNECT_TIMEOUT_MS` | 20s | 建立连接 |
| `READ_TIMEOUT_MS` | 30s | 读取内容 |
| `DISK_CACHE_TTL_MS` | 24h | 依赖模块缓存有效期 |
| `DRYRUN 队列等待上限` | 30s | `DrpyPlugin.MAX_QUEUE_WAIT_MS` |

**本节来源**
- [RuleContentTest.java:16-96](file://android/app/src/test/java/com/qoder/cinema/drpy/RuleContentTest.java#L16-L96)
- [CatvodLoader.java:47-47](file://android/app/src/main/java/com/qoder/cinema/drpy/CatvodLoader.java#L47-L47)
- [CatvodLoader.java:111-148](file://android/app/src/main/java/com/qoder/cinema/drpy/CatvodLoader.java#L111-L148)
- [DrpyPlugin.java:38-61](file://android/app/src/main/java/com/qoder/cinema/DrpyPlugin.java#L38-L61)

### 相关外部机制：上游主机熔断

`UpstreamBreaker` 虽然不负责 JS 内容校验，但它解释了“为什么同一台镜像反复失败会拖累正常源”，也是排查连续失败的重要上下文。

它的核心机制是：

1. 按主机名维护失败计数、最近失败时间与熔断截止时间；
2. 时间窗口超过阈值时把计数清零，避免孤立抖动被永久记住；
3. 达到阈值时把 `breakUntil` 设为现在加熔断时长，并在该窗口内直接返回 503，不占用后端线程；
4. 正常响应时清除该主机记录；
5. 用 LRU map 保护主机条目数量。

`UpstreamBreakerTest` 覆盖了以下行为：

- 不足阈值的失败不熔断；
- 第 n 次失败恰好触发熔断；
- 到期后重置为干净状态，不再延续前一轮失败；
- 失败间隔跨越窗口则不计入同一轮；
- 一次成功会清除失败节奏；
- 每个主机独立计数；
- 空主机名始终不追踪；
- 触发后同一轮内的失败不会延长熔断结束时间；
- 主机条目数被上限裁剪。

这意味着：**同一镜像在短时间内大量返回错误内容时，熔断会在短时间内阻止更多回源请求，但它不负责判定内容是不是 JS。** 内容合法性仍然是 `RuleContent` 的职责。两者的分工应当清晰：熔断保护系统吞吐，`RuleContent` 保证进引擎的代码确实是 JS。

**本节来源**
- [UpstreamBreaker.java:1-108](file://android/app/src/main/java/com/qoder/cinema/UpstreamBreaker.java#L1-L108)
- [UpstreamBreakerTest.java:1-152](file://android/app/src/test/java/com/qoder/cinema/UpstreamBreakerTest.java#L1-L152)

### 性能与内存特征

| 操作 | 复杂度 | 实际影响 |
|---|---|---|
| `headOf(file)` | O(min(文件大小, 4096)) I/O | 单次读取，对 8MB 文件没有线性额外开销 |
| `RuleContent.problem(head)` | O(首行扫描) | 正则次数常数级，代价很低 |
| `CatvodLoader.build` | 近似 O(规则总量 + 所有模块总量) | 正则变换、绑定表和 StringBuilder 扩容占主要内存 |
| `bundle` 输出大小 | 受 `MAX_TOTAL_BYTES = 16MB` 限制 | 超出则提前抛出，不产生超长字符串 |
| 模块数量 | ≤ 40 | 超出抛出 `catvod 模块数量超出上限` |
| 内存缓存 | ConcurrentMap，键为 URL | 同一 URL 重复求值不会再次解析 |
| 磁盘缓存 | md5 + ".js"，TTL 24h | 24h 内有效，内容仍会重新校验 |
| Drpy 运行时回收 | 最多 8 个，空闲 10min | 超过上限关闭最久未使用的实例 |
| Drpy 任务队列 | core 8、max 8、queue 32 | 满时拒绝并提交快速失败 |

需要注意的是，`CatvodLoader.fetchModule` 在重下成功后会执行 `readAll`，把整个模块内容载入 `memoryCache`。这部分内存成本与模块大小成正比，不受 `headOf` 的恒定成本约束。打包后的规则脚本再由 `build` 拼接，其大小受 16MB 上限保护；单个模块单独受 8MB 上限保护。

**本节来源**
- [CatvodLoader.java:111-148](file://android/app/src/main/java/com/qoder/cinema/drpy/CatvodLoader.java#L111-L148)
- [CatvodLoader.java:479-539](file://android/app/src/main/java/com/qoder/cinema/drpy/CatvodLoader.java#L479-L539)
- [CatvodLoader.java:541-657](file://android/app/src/main/java/com/qoder/cinema/drpy/CatvodLoader.java#L541-L657)
- [DrpyPlugin.java:63-106](file://android/app/src/main/java/com/qoder/cinema/DrpyPlugin.java#L63-L106)
- [DrpyPlugin.java:203-233](file://android/app/src/main/java/com/qoder/cinema/DrpyPlugin.java#L203-L233)

### 结论与使用建议

综合现有实现，可以确认如下事实：

1. `RuleContent.problem(String)` 确实承担了规则与模块内容合法性判定的统一入口角色；它接受任意长度的文件头部，HTML 与明显非 JS 的状态行返回可读描述，正常 JS 返回 null。
2. `DrpyPlugin.downloadRuleTo` 在 `renameTo` 之前执行内容检查；HTML 命中时删除临时文件，抛出带大小与 URL 的 `HtmlResponseException`，从而可以让上层走 `initExt` 回退。
3. `CatvodLoader.resolveSpecifier` 遇到 `#` 别名说明符时记录警告日志，但没有“禁用该说明符”的行为——它会继续按相对地址解析。引擎确实没有 npm/package 别名表。
4. `CatvodLoader.fetchModule` 在磁盘缓存命中时调用 `inspectCached`，后者基于 `headOf` 的结果调用 `RuleContent.problem`；命中错误页会删除旧缓存并重新下载。
5. `headOf` 固定最多读取 4096 字节，判定成本不因大文件而增长。
6. 原始需求中把“从 DrpyPlugin.inspectRuleRuleContent 内联判断搬移”表述为变更历史更接近现状事实：`RuleContent` 自身就是 P2-8 的实现，而 `DrpyPlugin` 的 `inspectRuleContent` 现在是私有辅助方法，用于复用以相同方式检查已落地文件。
7. 上游熔断由 `UpstreamBreaker` 单独负责，与内容校验相互补充：熔断减少失败主机的回源压力，`RuleContent` 保证内容不会被放进运行环境。

面向使用者的建议：

- 如果日志中出现“返回的是 HTML 页面而非 JS 源码”，优先检查订阅中的 GitHub/GitLab 地址是否真的指向 raw 直链，再检查镜像站是否限流，最后才怀疑规则脚本语法。
- 如果 Catvod 模块反复报“catvod 依赖模块”或“缓存不可读”，先确认远端 URL 可直连下载，再考虑是否存在上一轮失败遗留的错误页缓存；TTL 外的文件会被主动重下。
- 如果出现 `catvod 规则使用了无法解析的 # 别名说明符`，说明该规则依赖未在原生侧注册的别名；不要假设引擎会自动解析 npm package 名称。
- 如果频繁看到某一主机被熔断，应该关注上游稳定性或替换镜像主机，而不是只反复重试同一地址；熔断会在一分钟内自动释放。
- 修改 `RuleContent` 的 HTML 消息前，需要先评估前端对“HTML 页面”的匹配逻辑，避免破坏镜像故障分类。

**本节来源**
- [RuleContent.java:8-60](file://android/app/src/main/java/com/qoder/cinema/drpy/RuleContent.java#L8-L60)
- [DrpyPlugin.java:268-439](file://android/app/src/main/java/com/qoder/cinema/DrpyPlugin.java#L268-L439)
- [CatvodLoader.java:111-235](file://android/app/src/main/java/com/qoder/cinema/drpy/CatvodLoader.java#L111-L235)
- [CatvodLoader.java:479-657](file://android/app/src/main/java/com/qoder/cinema/drpy/CatvodLoader.java#L479-L657)
- [UpstreamBreaker.java:1-108](file://android/app/src/main/java/com/qoder/cinema/UpstreamBreaker.java#L1-L108)