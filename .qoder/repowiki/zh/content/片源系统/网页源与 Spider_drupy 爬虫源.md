# 网页源与 Spider/drupy 爬虫源

<cite>
**本文引用的文件**   
- [drpyPlugin.ts](file://src/native/drpyPlugin.ts)
- [SpiderAdapter.ts](file://src/sources/spider/SpiderAdapter.ts)
- [SiteAdapter.ts](file://src/sources/site/SiteAdapter.ts)
- [jarProbe.ts](file://src/services/jarProbe.ts)
- [sourceFailure.ts](file://src/shared/sourceFailure.ts)
</cite>

## 目录
1. [简介](#简介)
2. [项目结构与来源边界](#项目结构与来源边界)
3. [site 源：普通网页 JSON API](#site-源普通网页-json-api)
4. [Spider 源与 SpiderAdapter](#spider-源与-spideradapter)
5. [drpy 规则执行路径](#drpy-规则执行路径)
6. [jar 健康探测、冷却退避与失败策略](#jar-健康探测冷却退避与失败策略)
7. [Web 环境行为](#web-环境行为)
8. [最小 drpy 规则与 jar 探测示例](#最小-drpy-规则与-jar-探测示例)
9. [依赖关系图](#依赖关系图)
10. [性能特征](#性能特征)
11. [常见问题排查](#常见问题排查)
12. [结论](#结论)

## 简介
本项目支持两类数据源：  
- **site 源**：前端直接以普通网页 HTTP API 方式访问 TVBox 风格站点，返回标准列表、详情和搜索结果。  
- **spider 源**：通过 Capacitor 原生插件在 Android 设备侧加载 `jar` 或 drpy `js` 规则，由原生 QuickJS + Drpy Runtime 执行规则，再回传 TVBox 格式 JSON 给前端适配器解析。

二者最终都归一化为应用内部的媒体列表、剧集和播放入口，但安全边界完全不同：site 源执行受信任的前端代码；spider 源可能执行外部规则脚本，因此必须由原生隔离执行，并在 Web 环境下拒绝。

**本节来源**
- [SiteAdapter.ts:1-40](file://src/sources/site/SiteAdapter.ts#L1-L40)
- [SpiderAdapter.ts:1-40](file://src/sources/spider/SpiderAdapter.ts#L1-L40)

## 项目结构与来源边界
| 组件 | 职责 | 是否执行外部脚本 | 运行环境 |
|---|---|---:|---|
| SiteAdapter | 调用站点 API，解析 TVBox JSON，构建媒体项 | 否 | Web/App WebView |
| SpiderNative / Drpy Native | Capacitor 原生插件桥接 | 是（jar/规则） | Android |
| SpiderAdapter | spider 源统一调用入口，负责下载、加载、并发控制、冷却、失败分类 | 调用原生，不自己解释规则 | Web/App WebView |
| jarProbe | jar URL HEAD 预检，统计延迟和体积信息 | 否 | Web/App |
| sourceFailure | 源失败分类、用户文案收敛、限流/隔离/冷却判断 | 否 | Web/App |

```mermaid
graph TB
    UI["前端页面与适配器"] --> Site["SiteAdapter<br/>HTTP + TVBox JSON"]
    UI --> Spider["SpiderAdapter<br/>下载/加载/调用"]
    Spider --> Drpy["Drpy<br/>capacitor 插件接口"]
    Spider --> Jar["SpiderNative<br/>capacitor 插件接口"]
    Drpy --> QJS["Android QuickJS + Drpy Runtime"]
    Jar --> Dex["Android DEX/JAR 类加载"]
    Site --> Net["站点 API"]
    Spider --> Probe["jarProbe<br/>jar 可达性预检"]
```

**图示来源**
- [SiteAdapter.ts:1-40](file://src/sources/site/SiteAdapter.ts#L1-L40)
- [SpiderAdapter.ts:1-60](file://src/sources/spider/SpiderAdapter.ts#L1-L60)
- [drpyPlugin.ts:1-58](file://src/native/drpyPlugin.ts#L1-L58)
- [jarProbe.ts:1-40](file://src/services/jarProbe.ts#L1-L40)

**本节来源**
- [SiteAdapter.ts:1-60](file://src/sources/site/SiteAdapter.ts#L1-L60)
- [SpiderAdapter.ts:1-120](file://src/sources/spider/SpiderAdapter.ts#L1-L120)
- [drpyPlugin.ts:1-58](file://src/native/drpyPlugin.ts#L1-L58)
- [jarProbe.ts:1-50](file://src/services/jarProbe.ts#L1-L50)

## site 源：普通网页 JSON API
SiteAdapter 是「网页 JSON 源」适配器，仅实现 TVBox 风格的 `list`/`detail`/`search` 请求流程，不在浏览器中执行来源站点的 JS 规则。其典型路径如下：

1. 从源配置取出扩展字段并做类型转换。
2. 使用基础适配器的请求能力构造 API URL。
3. 将返回的 TVBox JSON 映射为内部 `MediaItem`/`MediaDetail`。
4. 对详情页按线路、集数构造播放条目。
5. 必要时使用播放器嗅探或解析接口获取可播放地址。

```mermaid
flowchart TD
    Start(["进入 SiteAdapter"]) --> Assert["检查源是否启用"]
    Assert --> Request["按 api=list/detail/search 构造站点请求"]
    Request --> Parse["解析 TVBox 返回列表与详情"]
    Parse --> Normalize["转换为应用内部媒体模型"]
    Normalize --> Play{"需要播放资源？"}
    Play -->|是| Resolve["解析或嗅探播放链接"]
    Play -->|否| Return["返回列表/详情/搜索结果"]
    Resolve --> Return
```

**图示来源**
- [SiteAdapter.ts:1-120](file://src/sources/site/SiteAdapter.ts#L1-L120)

### 关键实现要点
- 只处理 TVBox JSON，不做 HTML 抓取。
- 搜索超时时间根据 site 场景放宽到平台常量配置的站点搜索超时。
- 详情匹配优先精确 `vod_id`，单条且无稳定 ID 时采用严格兜底。
- 剧集查找按片名相似度排序，不无条件返回第一集。
- 播放链路先解析规则接口，失败才回退到嗅探。
- 若站点返回内容不符合预期，返回明确的不可用错误，而不是把站点错误暴露给用户。

**本节来源**
- [SiteAdapter.ts:1-200](file://src/sources/site/SiteAdapter.ts#L1-L200)

## Spider 源与 SpiderAdapter
SpiderAdapter 承担 spider 类型源的完整生命周期：**加载、缓存句柄、校验、编排方法、结果解析与错误分类**。它本身不调用原始爬虫规则的网络请求；这些网络行为发生在原生侧，适配器只拿到 JSON。

```mermaid
sequenceDiagram
    participant FE as "SpiderAdapter"
    participant DL as "httpClient"
    participant PL as "SpiderNative/Drpy Native"
    participant RUN as "Android QuickJS/Dex 运行期"
    participant UP as "目标站点"

    FE->>FE: probe()
    alt jar 源
        FE->>DL: HEAD jarUrl
        DL-->>FE: 可达 / 不可达
        FE->>PL: load(jarUrl, api, initExt)
        PL->>RUN: 下载、dex、初始化
        RUN->>UP: homeContent
        UP-->>RUN: TVBox JSON
        RUN-->>PL: JSON 字符串
        PL-->>FE: handle
    end
    FE->>PL: invoke(category/play/etc.)
    PL->>RUN: 执行规则逻辑
    RUN->>UP: 站点请求
    UP-->>RUN: 数据
    RUN-->>PL: JSON 字符串
    PL-->>FE: json
    FE->>FE: parseSpiderJson
```

**图示来源**
- [SpiderAdapter.ts:1-220](file://src/sources/spider/SpiderAdapter.ts#L1-L220)
- [SpiderAdapter.ts:545-750](file://src/sources/spider/SpiderAdapter.ts#L545-L750)
- [SpiderAdapter.ts:1200-1360](file://src/sources/spider/SpiderAdapter.ts#L1200-L1360)

### 数据结构与安全边界
| 名称 | 含义 | 安全影响 |
|---|---|---|
| `SpiderSourceExt.kind` | `'jar'` 或 `'js'` | 决定走 jar 反射路径还是 drpy 路径 |
| `api` | jar 类名，如 `csp_XBPQ` | 用于原生反射调用，必须存在 |
| `jarUrl` | jar 下载地址，可能带 md5 后缀 | 版本与完整性校验依据之一 |
| `initExt` | 传给规则的原生扩展文本 | 可能包含鉴权信息，需按规则约定安全下发 |
| `DrpyMethod` | `home`/`category`/`detail`/`search`/`play` | drpy 编排方法，不是任意 JS 函数 |
| `DrpyInvokeOptions.arg` | 单个 JSON 字符串 | 限制参数形状，避免直接注入自由对象 |

**本节来源**
- [SpiderAdapter.ts:1-200](file://src/sources/spider/SpiderAdapter.ts#L1-L200)
- [drpyPlugin.ts:1-58](file://src/native/drpyPlugin.ts#L1-L58)

## drpy 规则执行路径
drpy 规则对应 `ext.kind === 'js'`。其执行并非在浏览器中 `eval` 外部 JS，而是：

1. SpiderAdapter 检测 `kind === 'js'`。
2. 从 `ext.initExt` 或 `baseUrl` 收集规则地址候选，已命中镜像排在前面。
3. 尝试 HEAD 规则地址，记录命中的变体 URL。
4. 调用 `Drpy.load(ruleText/ruleUrl, initExt)`，创建独立 QuickJS 实例并获得 `handle`。
5. 将蜘蛛方法名映射为 drpy 编排方法：
   - `homeContent` → `home`
   - `categoryContent` → `category`
   - `detailContent` → `detail`
   - `searchContent` → `search`
   - `playerContent` → `play`
6. 将位置参数转换为 `drpy_host.js` 约定的 JSON 字符串。
7. 通过 `Drpy.invoke(handle, method, arg)` 获取结构化 JSON 和规则日志。
8. 前端再复用 `tvboxNormalize` 统一解析，不重复理解规则语义。

```mermaid
flowchart TD
    Input["SpiderAdapter 收到 spider 方法调用"] --> Kind{"kind 是否为 js？"}
    Kind -->|否| JarPath["走 jar 加载与反射路径"]
    Kind -->|是| Candidates["收集规则地址候选<br/>initExt、baseUrl、已命中镜像"]
    Candidates --> Head["HEAD 规则地址<br/>容错 405/501/超时"]
    Head --> Load["Drpy.load(ruleText 或 ruleUrl)<br/>返回 handle"]
    Load --> Map["映射 SpiderMethod → DrpyMethod"]
    Map --> Arg["构造 JSON 参数"]
    Arg --> Invoke["Drpy.invoke(handle, method, arg)"]
    Invoke --> Parse["parseSpiderJson + tvboxNormalize"]
```

**图示来源**
- [SpiderAdapter.ts:201-360](file://src/sources/spider/SpiderAdapter.ts#L201-L360)
- [SpiderAdapter.ts:750-877](file://src/sources/spider/SpiderAdapter.ts#L750-L877)
- [drpyPlugin.ts:1-58](file://src/native/drpyPlugin.ts#L1-L58)

### 安全性说明
- 规则地址候选会被规范化过滤，只接受显式 `https?://`。
- 镜像变体不会破坏版本区分，因为驱动判定使用原始 `ruleUrlCandidates` 中的第一个地址。
- drpy 调用的 `arg` 被序列化为单参 JSON，而不是直接把原始参数表透进运行时环境。
- 所有规则异常会经过统一消息清洗，浏览器不应该看到 `expecting ';'` 这类原生/脚本栈细节。
- Web 环境应拒绝 spider 源，不允许任何不受信任规则在 DOM/网络环境下执行。

**本节来源**
- [SpiderAdapter.ts:201-420](file://src/sources/spider/SpiderAdapter.ts#L201-L420)
- [SpiderAdapter.ts:680-877](file://src/sources/spider/SpiderAdapter.ts#L680-L877)
- [sourceFailure.ts:1-80](file://src/shared/sourceFailure.ts#L1-L80)
- [drpyPlugin.ts:1-58](file://src/native/drpyPlugin.ts#L1-L58)

## jar 健康探测、冷却退避与失败策略
### jar 探测
`jarProbe.ts` 提供通用的 jar 可达性探测，供导入、订阅评测和诊断使用。核心策略包括：

- 并发度固定为 6。
- 单次探测使用 HEAD，超时 3 秒。
- 优先尝试 GitHub 直连，失败后按序切换镜像。
- `jarCheckInconclusive` 将超时、原生网络错误、405/501 视为“不确定”，不把慢网络活源判死。
- 成功返回 `ok`；确定性 HTTP 错误返回 `dead`；不确定或取消返回 `unknown`。
- 报告延迟、`content-length`、错误码、HTTP 状态和命中的镜像。

```mermaid
flowchart TD
    Start(["probeJarUrl"]) --> Strip["剥离 jar 地址 ;md5;hash 后缀"]
    Strip --> TryHead["HEAD 直连地址"]
    TryHead --> Ok{"响应可判别？"}
    Ok -->|是| Success["verdict=ok<br/>记录延迟与体积"]
    Ok -->|否| Check["jarCheckInconclusive 判断"]
    Check -->|true| Unknown["verdict=unknown"]
    Check -->|false| Dead["verdict=dead"]
    Success --> End(["返回 JarProbeResult"])
    Unknown --> End
    Dead --> End
```

**图示来源**
- [jarProbe.ts:60-140](file://src/services/jarProbe.ts#L60-L140)

### SpiderAdapter 的探活三阶段
SpiderAdapter 的 `probe` 在 jar 源上分三段：

1. A 段：HEAD jarUrl，快速排除 403/404/405/501 等明确 HTTP 问题。
2. B 段：调用 `load`，完成 jar 下载、dex、反射初始化。
3. C 段：调用 `categoryContent` 至少拉一条真实内容，防止“jar 能加载但站点已死”。

```mermaid
flowchart TD
    PStart(["SpiderAdapter.probe"]) --> Prehead["A 段：HEAD jarUrl<br/>快判 HTTP 故障"]
    Prehead --> Load["B 段：download + dex + init"]
    Load --> Home["调用 homeContent"]
    Home --> Category["C 段：调用 categoryContent 取样"]
    Category --> Items{"是否返回条目？"}
    Items -->|否| Fail["E_SOURCE_UNAVAILABLE<br/>源可加载但没有内容"]
    Items -->|是| Ok["probe 成功"]
```

**图示来源**
- [SpiderAdapter.ts:545-720](file://src/sources/spider/SpiderAdapter.ts#L545-L720)

### 冷却、忙闲与失败降级
SpiderAdapter 维护三类状态：

| 状态 | 触发条件 | 行为 |
|---|---|---|
| `busy` | 原生 F1 同实例锁返回“源正忙” | 等待真实在飞调用结束，允许一次重投 |
| `zombie` | 本次 JS 超时而原生仍运行 | 短暂陪等前台阈值；超过则快速失败 |
| `probe_abort` | 后台探测被用户点击播放打断 | 不登记冷却闸门，后续点播不再自锁 |
| `cooldown` | 原生返回“cooling down” | 短时冷却，不走隔离名单 |
| `quarantine` | 连续崩溃保护态 | 同一签名隔离，通常持续更久 |
| `safe_mode` | 安全模式保护 | spider 与原生播放器暂停 |
| `knownBadArtifact` | 同一 jar/drpy 地址在本进程已确认为坏 | 跳过重复加载，沿用首次失败原因 |
| `mirror fallback` | jar/规则直连失败 | 依次尝试 GitHub 镜像变体 |

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Loading : "第一次调用或预热"
    Loading --> Running : "句柄已就绪"
    Loading --> Blocked : "已知坏构件 / 缺少 jar 或类"
    Running --> Busy : "原生拒绝并发"
    Running --> Zombie : "JS 超时但原生仍运行"
    Busy --> Idle : "在飞调用结束，释放冷却"
    Zombie --> Idle : "冷却窗口过期"
    Blocked --> Idle : "下次换 jar/drpy 地址重试"
    Idle --> Loading : "正常调用"
```

**图示来源**
- [SpiderAdapter.ts:280-420](file://src/sources/spider/SpiderAdapter.ts#L280-L420)
- [SpiderAdapter.ts:980-1200](file://src/sources/spider/SpiderAdapter.ts#L980-L1200)
- [sourceFailure.ts:80-220](file://src/shared/sourceFailure.ts#L80-L220)

**本节来源**
- [jarProbe.ts:1-186](file://src/services/jarProbe.ts#L1-L186)
- [SpiderAdapter.ts:201-420](file://src/sources/spider/SpiderAdapter.ts#L201-L420)
- [SpiderAdapter.ts:545-750](file://src/sources/spider/SpiderAdapter.ts#L545-L750)
- [SpiderAdapter.ts:980-1200](file://src/sources/spider/SpiderAdapter.ts#L980-L1200)
- [sourceFailure.ts:1-220](file://src/shared/source_failure.ts#L1-L220)

## Web 环境行为
SpiderAdapter 多处显式检测非原生环境，并以 `E_NOT_IMPLEMENTED` 返回“爬虫源仅支持在 App 内使用”。这是重要的安全边界：

- `probe` 非原生抛出不支持。
- `warmup` 非原生直接退出。
- `loadInner` 非原生抛出无法实现。
- jar/drpy 的 jarUrl/规则地址都不会在浏览器中被当成脚本入口执行。
- 如果上层希望给出更友好的“当前平台不支持此源类型”提示，应由调用方将其映射为 `UnsupportedFormatReason`，例如“仅 App 可用”“需要原生爬虫引擎”。

drpyPlugin 也对外暴露 `isSupported()`，可用于更高层决定是否显示或禁用 spider 源入口。

**本节来源**
- [SpiderAdapter.ts:545-600](file://src/sources/spider/SpiderAdapter.ts#L545-L600)
- [SpiderAdapter.ts:680-750](file://src/sources/spider/SpiderAdapter.ts#L680-L750)
- [drpyPlugin.ts:45-58](file://src/native/drpyPlugin.ts#L45-L58)

## 最小 drpy 规则与 jar 探测示例
注意：仓库中并不保存可直接复制执行的 drpy 规则正文。以下示例描述最小输入结构和最小探测调用，并标注安全限制，用于指导测试用例和调试。

### 最小 drpy 规则输入结构
- 规则形式：`ext.kind === 'js'`。
- 规则地址来源：优先 `ext.initExt`，其次 `source.baseUrl`。
- 加载参数：`DrpyLoadOptions.ruleUrl` 或 `DrpyLoadOptions.ruleText`，以及可选 `DrpyLoadOptions.initExt`。
- 编排方法：只能是 `home`/`category`/`detail`/`search`/`play`。
- 参数形态：`DrpyInvokeOptions.arg` 为单参 JSON 字符串，不接受任意对象注入。
- 返回结构：`DrpyInvokeResult.json` 应为合法 TVBox JSON 字符串；`logs` 用于排错。

推荐的最小验证流程：
1. 构造一个可被 HEAD 访问的规则地址。
2. 调用 `Drpy.load({ ruleUrl })`，取得 `handle`。
3. 调用 `Drpy.invoke({ handle, method: 'home', arg: '{}' })`，确认返回 JSON 含分类。
4. 若规则有业务逻辑，再用 `search` 或 `category` 传入最小必要字段。
5. 最后调用 `Drpy.unload({ handle })` 释放资源。

安全限制：
- 不要直接把浏览器 `document/window/fetch` 传给规则。
- 不要在 Web 环境加载或执行 jar/drpy。
- 不要把任意 `ext` 作为原生函数的第二个入参传入 drpy 编排；应放在 init 阶段。
- 规则日志仅限调试面板展示，不应成为用户主视图错误。

**本节来源**
- [drpyPlugin.ts:1-58](file://src/native/drpyPlugin.ts#L1-L58)
- [SpiderAdapter.ts:201-360](file://src/sources/spider/SpiderAdapter.ts#L201-L360)

### 最小 jar 探测调用结构
JAR 健康探测不应依赖 jar 是否能被 Dex 加载，而应先做网络可达性：

- 输入：jar URL（可含 `;md5;hash`）。
- 操作：strip 后缀后发送 HEAD。
- 超时：默认 3000 ms。
- 失败分支：超时/405/501 或 Web 网络错误 → `unknown`。
- HTTP 可识别错误 → `dead`。
- 成功 → `ok`，同时记录延迟和体积。

建议输出用于诊断：
| 字段 | 用途 |
|---|---|
| `verdict` | `ok` / `dead` / `unknown` |
| `latencyMs` | 估计网络质量 |
| `contentLength` | 估计 jar 大小 |
| `httpStatus` | 辅助定位 403/404/429 等问题 |
| `errorCode` | 客户端或网络层错误标识 |
| `viaMirror` | 是否走 GitHub 镜像 |

**本节来源**
- [jarProbe.ts:1-140](file://src/services/jarProbe.ts#L1-L140)

## 依赖关系图
```mermaid
graph LR
    Types["types/index.ts<br/>Source / SourceType / PlaybackSource"] --> Site["SiteAdapter.ts"]
    Types --> Spider["SpiderAdapter.ts"]
    Logger["shared/logger.ts"] --> Site
    Logger --> Spider
    Errors["shared/errors.ts"] --> Spider
    Failure["shared/sourceFailure.ts"] --> Spider
    Mirror["shared/githubMirror.ts"] --> Spider
    Http["sources/base/httpClient.ts"] --> Spider
    Net["native/drpyPlugin.ts"] --> Spider
    SpiderN["native/spiderPlugin.ts"] --> Spider
    Normal["sources/site/tvboxNormalize.ts"] --> Site
    Normal --> Spider
    Health["services/jarProbe.ts"] --> Spider
```

**图示来源**
- [SpiderAdapter.ts:1-120](file://src/sources/spider/SpiderAdapter.ts#L1-L120)
- [SiteAdapter.ts:1-120](file://src/sources/site/SiteAdapter.ts#L1-L120)
- [drpyPlugin.ts:1-58](file://src/native/drpyPlugin.ts#L1-L58)
- [jarProbe.ts:1-40](file://src/services/jarProbe.ts#L1-L40)
- [sourceFailure.ts:1-40](file://src/shared/sourceFailure.ts#L1-L40)

**本节来源**
- [SpiderAdapter.ts:1-120](file://src/sources/spider/SpiderAdapter.ts#L1-L120)
- [SiteAdapter.ts:1-120](file://src/sources/site/SiteAdapter.ts#L1-L120)

## 性能特征
| 阶段 | SpiderAdapter 行为 | 性能影响 |
|---|---|---|
| probe | 冷启动 35s；热句柄走更短窗口；jar HEAD + home + category | 避免误报“可用但空列表” |
| warmup | 静默加载句柄，跳过明显坏源和已隔离源 | 减少首屏搜索冷延迟 |
| load | 同源加载 Promise 去重；镜像回退；孤儿句柄回收 | 避免重复 dex 初始化 |
| invoke | raceNative 超时 + AbortSignal；冷热不同超时 | UI 不无限等原生 |
| busy | F1 忙闲排队、ZOMBIE 短窗、BUSY_WAIT_MAX_MS | 不频繁追加压力 |
| cooldown | 30 秒冷却，按成因分流 | 抑制重复崩溃 |
| mirror | jar/drpy 直连失败再试镜像 | 提升弱网可用性 |
| categoryCache | 缓存 homeContent 分类 | 降低热路径开销 |

```mermaid
flowchart TD
    Cold(["冷启动"]) --> Download["下载 jar/规则"]
    Download --> Dex["dex/QuickJS 初始化"]
    Dex --> Handle["获得原生 handle"]
    Handle --> Hot(["热调用"])
    Hot --> FastInvoke["轻量 invoke + TVBox JSON 解析"]
    FastInvoke --> Result(["返回结果"])
```

**图示来源**
- [SpiderAdapter.ts:545-877](file://src/sources/spider/SpiderAdapter.ts#L545-L877)

**本节来源**
- [SpiderAdapter.ts:280-420](file://src/sources/spider/SpiderAdapter.ts#L280-L420)
- [SpiderAdapter.ts:545-877](file://src/sources/spider/SpiderAdapter.ts#L545-L877)
- [SpiderAdapter.ts:980-1200](file://src/sources/spider/SpiderAdapter.ts#L980-L1200)

## 常见问题排查
| 现象 | 可能原因 | 排查手段 |
|---|---|---|
| 规则语法错误，例如 `expecting ';'` | drpy 规则不完整或模板渲染出错 | 查看 drpy 返回 `logs`；检查 `DrpyLoadOptions.ruleText/ruleUrl`；观察 `sanitizeSourceMessage` 是否收敛原文 |
| QJS/QuickJS 初始化失败 | 规则语法、初始化扩展、宿主缺失依赖 | 查看原生错误消息；确认 `initExt` 是否为有效 JSON 字符串；检查 drpy 可用性与原生实现 |
| jar 缺失 | jarUrl 为空、规则类型错误或远端返回 404 | 用 `jarProbe.probeJarUrl` 检测 HEAD；确认订阅是否正确生成 jarUrl；检查镜像变体 |
| jar 校验失败 | 地址内容与 md5 不匹配或被替换 | 检查 jarUrl 是否保留 `;md5;`；观察原生错误是否包含 md5 相关文案 |
| 类名/函数名不匹配 | jar 中不存在 `csp_XBPQ` 等方法 | 查看 `SPIDER_MISMATCH_MESSAGE` 和原生堆栈；确认订阅中 `ext.api` 与 jar 一致 |
| jar 太大 | 超过原生加载上限 | 读取报错；更换体积更小或按架构裁剪的 jar |
| 链接期依赖冲突 | 多个 jar 携带冲突类，如 slf4j 绑定 | 检查 `isJarLinkageMessage`；移除多余 guard jar |
| 网络代理或超时 | 站点延迟、代理配置、DRM/CDN 拦截 | 查看超时错误、原生 HTTP 状态；用 jarProbe 测延迟 |
| 限流/额度耗尽 | 上游返回 429、免费次数用完 | 使用 `isRateLimitedMessage`/`isQuotaExhaustedMessage` 分类，改为等待或换线路 |
| 安全模式/隔离/冷却 | 最近崩溃过多或短时间多次崩溃 | 观察 `SAFE_MODE_MESSAGE`/`QUARANTINE_MESSAGE`/`COOLDOWN_MESSAGE` |
| Web 环境无法使用 | spider 源需要原生 QuickJS/Dex 加载 | 确认当前不是 Web；如需降级，返回明确的 `UnsupportedFormatReason` |

### 日志定位步骤
1. 打开应用日志或原生错误通道。
2. 区分三类文本：
   - 规则脚本消息：由 `isRuleScriptMessage` 识别，转为“规则脚本异常”。
   - 爬虫内部消息：Java 侧 NPE、JSON 解析、SQLite 等，统一为“源侧执行异常”。
   - jar 链接期错误：按 `isJarLinkageMessage` 归类为依赖冲突或类缺失。
3. 如果是 jar 源，先跑 `probeJarUrls` 看 verdict 是否为 `dead`。
4. 如果是 drpy 源，检查规则 HEAD 是否可达，再通过 `Drpy.isSupported()` 确认原生能力。
5. 如果是“该源正忙”，检查 `retryAfterMs` 和 `origin`，不要盲目反复点播。
6. 如果是镜像回退，确认 `viaMirror` 是否从直连切换到备用地址。

**本节来源**
- [sourceFailure.ts:1-220](file://src/shared/sourceFailure.ts#L1-L220)
- [SpiderAdapter.ts:280-420](file://src/sources/spider/SpiderAdapter.ts#L280-L420)
- [SpiderAdapter.ts:545-750](file://src/sources/spider/SpiderAdapter.ts#L545-L750)
- [jarProbe.ts:1-186](file://src/services/jarProbe.ts#L1-L186)
- [drpyPlugin.ts:1-58](file://src/native/drpyPlugin.ts#L1-L58)

## 结论
- **site 源**适合可直接调用 JSON API 的站点，不需要执行外部规则；它的风险主要来自下游站点和网络，前端只需做正常的 HTTP 访问和数据校验。
- **spider 源**属于更高权限边界：规则可能在 Android 的 QuickJS 或 DEX 环境中执行。SpiderAdapter 通过 `Drpy` 与 `SpiderNative` 两个 Capacitor 插件桥接入原生层，而不是在浏览器中执行不受信任脚本。
- drpy 规则的最小调用应以“规则地址 + 有限 JSON 参数 + 固定编排方法”的方式发起，返回 JSON 之后一律通过 `tvboxNormalize` 解析。
- jar 健康探测应该先做 HEAD，再加载并采样真实分类条目；冷却退避和失败策略要把瞬时繁忙、僵尸调用、真实失败和确定坏构件区分开。
- 在 Web 环境下，spider 源应当表现为不支持或不启用，并通过 `UnsupportedFormatReason` 或合适的降级文案告诉用户，而不是尝试在网络上下文中执行规则。

**本节来源**
- [SiteAdapter.ts:1-120](file://src/sources/site/SiteAdapter.ts#L1-L120)
- [SpiderAdapter.ts:1-120](file://src/sources/spider/SpiderAdapter.ts#L1-L120)
- [SpiderAdapter.ts:545-877](file://src/sources/spider/SpiderAdapter.ts#L545-L877)
- [drpyPlugin.ts:1-58](file://src/native/drpyPlugin.ts#L1-L58)
- [jarProbe.ts:1-186](file://src/services/jarProbe.ts#L1-L186)
- [sourceFailure.ts:1-220](file://src/shared/sourceFailure.ts#L1-L220)