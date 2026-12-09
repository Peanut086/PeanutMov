# Capacitor 原生插件方法与回调

<cite>
**本文引用的文件**   
- [src/native/downloadPlugin.ts](file://src/native/downloadPlugin.ts)
- [src/services/downloadEngine.ts](file://src/services/downloadEngine.ts)
- [src/native/drpyPlugin.ts](file://src/native/drpyPlugin.ts)
- [src/sources/spider/SpiderAdapter.ts](file://src/sources/spider/SpiderAdapter.ts)
- [src/native/snifferPlugin.ts](file://src/native/snifferPlugin.ts)
- [src/native/mediaToolPlugin.ts](file://src/native/mediaToolPlugin.ts)
- [src/native/netdiskPlugin.ts](file://src/native/netdiskPlugin.ts)
- [src/native/netdiskPlugin.web.ts](file://src/native/netdiskPlugin.web.ts)
- [android/app/src/main/java/com/qoder/cinema/NetdiskPlatform.java](file://android/app/src/main/java/com/qoder/cinema/NetdiskPlatform.java)
- [android/app/src/main/java/com/qoder/cinema/NetdiskAuthService.java](file://android/app/src/main/java/com/qoder/cinema/NetdiskAuthService.java)
- [android/app/src/main/java/com/qoder/cinema/NetdiskCredentials.java](file://android/app/src/main/java/com/qoder/cinema/NetdiskCredentials.java)
- [android/app/src/main/java/com/qoder/cinema/SpiderPlugin.java](file://android/app/src/main/java/com/qoder/cinema/SpiderPlugin.java)
- [android/app/src/main/java/com/qoder/cinema/SpiderCrashAttribution.java](file://android/app/src/main/java/com/qoder/cinema/SpiderCrashAttribution.java)
- [android/app/src/main/java/com/qoder/cinema/MainApplication.java](file://android/app/src/main/java/com/qoder/cinema/MainApplication.java)
- [android/app/src/test/java/com/qoder/cinema/SpiderCrashAttributionTest.java](file://android/app/src/test/java/com/qoder/cinema/SpiderCrashAttributionTest.java)
- [android/app/build.gradle](file://android/app/build.gradle)
- [src/native/exoPlayerPlugin.ts](file://src/native/exoPlayerPlugin.ts)
- [src/player/NativeEngine.ts](file://src/player/NativeEngine.ts)
- [android/app/src/main/java/com/qoder/cinema/LocalRootsPlugin.java](file://android/app/src/main/java/com/qoder/cinema/LocalRootsPlugin.java)
- [src/native/localFs.ts](file://src/native/localFs.ts)
- [src/services/playbackLocatorService.ts](file://src/services/playbackLocatorService.ts)
</cite>

## 目录
1. [简介](#简介)
2. [项目结构](#项目结构)
3. [核心插件概览](#核心插件概览)
4. [架构总览](#架构总览)
5. [下载插件 API 参考](#下载插件-api-参考)
6. [DRPY 与 Spider 爬虫插件 API 参考](#drpy-与-spider-爬虫插件-api-参考)
7. [媒体嗅探插件 API 参考](#媒体嗅探插件-api-参考)
8. [MediaTool 媒体工具插件 API 参考](#mediatool-媒体工具-plugin-api-参考)
9. [网盘账号插件 API 参考](#网盘账号插件-api-参考)
10. [ExoPlayer 播放器插件 API 参考](#exoplayer-播放器插件-api-参考)
11. [本地目录根 SAF 桥：LocalRootsPlugin.resolvePlayableUri](#本地目录根-saf-桥localrootspluginresolveplayableuri)
12. [播放定位服务契约 PL-01](#播放定位服务契约-pl-01)
13. [爬虫崩溃归因与隔离契约](#爬虫崩溃归因与隔离契约)
14. [依赖关系分析](#依赖关系分析)
15. [性能考虑](#性能考虑)
16. [故障排查](#故障排查)
17. [结论](#结论)

## 简介
本文面向前端开发者与 Android 插件实现者，以“前端 JS 封装 → Capacitor 插件调用 → Android 原生实现”的契约为统一视角，文档化以下八个原生插件方法：`downloadPlugin`、`drpyPlugin`、`snifferPlugin`、`mediaToolPlugin`、`netdiskPlugin`、`exoPlayerPlugin`，以及本次新增的本地目录根 SAF 桥方法 `LocalRootsPlugin.resolvePlayableUri`。

由于项目没有服务端 HTTP API，消息边界不再是传统前后端接口，而是：
- 前端服务层负责参数校验、降级策略、重试和用户体验；
- `native/*` 封装通过 `@capacitor/core.registerPlugin` 向 Android 注册插件名称；
- Android 原生实现承担 IO、网络、媒体编解码、WebView 登录态、QuickJS 执行环境与 SAF 文档 URI 拼装；
- WebView console 和 Android logcat 是主要调试通道，而 unit tests / test suites 应验证前端代理的行为而非真实原生结果。

## 项目结构
本项目的原生插件相关代码主要集中在 `src/native/`，调用方位于 `services/`、`sources/`、`player/` 与视图组件中；新增的网盘平台注册表、认证入口与凭据写入则位于 `android/app/src/main/java/com/qoder/cinema/`。

```mermaid
graph TB
  subgraph "前端服务"
    DownSvc["DownloadEngine<br/>下载引擎"]
    Spider["SpiderAdapter<br/>爬虫适配器"]
    PlayerEng["NativeEngine<br/>ExoPlayer 前端桥"]
    NetCfg["netdiskConfig<br/>网盘配置"]
    Locator["playbackLocatorService<br/>PL-01 播放定位"]
  end

  subgraph "Capacitor JS 插件封装"
    Dlp["downloadPlugin"]
    Drp["drpyPlugin"]
    Sni["snifferPlugin"]
    Med["mediaToolPlugin"]
    Ndk["netdiskPlugin"]
    Exo["exoPlayerPlugin"]
    Lfs["localFs.LocalRootsBridge"]
  end

  subgraph "Android 原生"
    AndDlp["Download"]
    AndDrp["Drpy + QuickJS"]
    AndSni["Sniffer WebView"]
    AndMed["MediaTool"]
    AndNdk["NetdiskPlatform<br/>NetdiskAuthService<br/>NetdiskCredentials"]
    AndExo["ExoPlayer"]
    SpiderRt["SpiderPlugin<br/>TVBox jar 运行时"]
    Lrp["LocalRootsPlugin"]
  end

  DownSvc --> Dlp
  Spider --> Drp
  Spider --> Sni
  Spider --> SpiderRt
  DownSvc --> Med
  NetCfg --> Ndk
  PlayerEng --> Exo
  Locator --> Lfs

  Dlp --> AndDlp
  Drp --> AndDrp
  Sni --> AndSni
  Med --> AndMed
  Ndk --> AndNdk
  Exo --> AndExo
  Lfs --> Lrp
  SpiderRt --> Spider
```

**图表来源**   
- [src/services/downloadEngine.ts:23-42](file://src/services/downloadEngine.ts#L23-L42)
- [src/native/downloadPlugin.ts:1-30](file://src/native/downloadPlugin.ts#L1-L30)
- [src/native/drpyPlugin.ts:1-20](file://src/native/drpyPlugin.ts#L1-L20)
- [src/native/snifferPlugin.ts:1-15](file://src/native/snifferPlugin.ts#L1-L15)
- [src/native/mediaToolPlugin.ts:1-25](file://src/native/mediaToolPlugin.ts#L1-L25)
- [src/native/netdiskPlugin.ts:1-18](file://src/native/netdiskPlugin.ts#L1-L18)
- [src/native/exoPlayerPlugin.ts:1-25](file://src/native/exoPlayerPlugin.ts#L1-L25)
- [src/native/localFs.ts:126-135](file://src/native/localFs.ts#L126-L135)
- [src/player/NativeEngine.ts:1-17](file://src/player/NativeEngine.ts#L1-L17)

## 核心插件概览

| 插件 | JS 模块 | 原生插件名 | Android 主要能力 | 平台兼容性 | 主要调用方 |
|---|---|---|---|---|---|
| 下载插件 | `src/native/downloadPlugin.ts` | `Download` | 后台 OkHttp 下载、暂停/恢复/取消、进度事件、断点续传 | Android（Web 不可用，调用方回退） | `src/services/downloadEngine.ts` |
| DRPY 插件 | `src/native/drpyPlugin.ts` | `Drpy` | QuickJS 规则加载、编排式 `home/category/detail/search/play` | Android（Web 应拒绝或降级） | `src/sources/spider/SpiderAdapter.ts` |
| Spider 运行时 | 由 `SpiderAdapter` 间接调用 | `Spider` | TVBox jar 加载、DexClassLoader、反射爬虫方法、jar 级隔离与崩溃哨兵 | Android（Web 不可用） | `src/sources/spider/SpiderAdapter.ts` |
| 嗅探插件 | `src/native/snifferPlugin.ts` | `Sniffer` | 离屏 WebView 捕获 `jx` 解析页的真实媒体直链 | Android（Web 返回 null 保留原语义） | `src/sources/spider/SpiderAdapter.ts` |
| MediaTool 插件 | `src/native/mediaToolPlugin.ts` | `MediaTool` | 转封装、限速、探针检测、TS 扫描、预览帧抽取 | Android/Web 降级 | `src/services/downloadSink.ts`、播放与诊断链路 |
| 网盘插件 | `src/native/netdiskPlugin.ts` | `Netdisk` | 全屏登录、Cookie 读写、备份恢复、所有文件权限、八平台登录态处理 | Android/Web Web 替代实现 | `src/stores/**` 与网盘功能视图 |
| ExoPlayer 插件 | `src/native/exoPlayerPlugin.ts` | `ExoPlayer` | Surface 模式播放、清晰度/字幕/音轨切换、画中画、状态事件 | Android（默认需开启实验开关） | `src/player/NativeEngine.ts` |
| LocalRoots SAF 桥 | `src/native/localFs.ts` | `LocalRoots` | SAF document URI 拼接、MIME 与 size 可播性判断、目录授权探针 | Android（Web 不可用，调用方抛出桥缺失错误） | `src/services/playbackLocatorService.ts` |

**章节来源**   
- [src/native/downloadPlugin.ts:1-30](file://src/native/downloadPlugin.ts#L1-L30)
- [src/native/drpyPlugin.ts:1-12](file://src/native/drpyPlugin.ts#L1-L12)
- [src/native/snifferPlugin.ts:1-16](file://src/native/snifferPlugin.ts#L1-L16)
- [src/native/mediaToolPlugin.ts:1-30](file://src/native/mediaToolPlugin.ts#L1-L30)
- [src/native/netdiskPlugin.ts:1-20](file://src/native/netdiskPlugin.ts#L1-L20)
- [src/native/exoPlayerPlugin.ts:1-30](file://src/native/exoPlayerPlugin.ts#L1-L30)
- [src/native/localFs.ts:126-135](file://src/native/localFs.ts#L126-L135)

## 架构总览
下图说明三类关键消息流：任务提交、规则调用与播放器控制；Spider 插件还承担构建期无 zxing 时的 FATAL 归因；播放定位链路则把本地作品降维为 SAF、app_file 或 blob URL。

```mermaid
sequenceDiagram
  participant FE as "前端服务/页面"
  participant DL as "DownloadEngine"
  participant NP as "native.downloadPlugin"
  participant AND as "Android Download"
  participant SA as "SpiderAdapter"
  participant SP as "SpiderPlugin (TVBox jar)"
  participant ND as "native.drpyPlugin"
  participant QJ as "Android QuickJS"
  participant NE as "NativeEngine"
  participant EX as "native.exoPlayerPlugin"
  participant LOC as "playbackLocatorService"
  participant LFS as "native.localFs → LocalRootsPlugin"

  FE->>DL: run(任务)
  DL->>NP: start(taskId,url,filePath,startBytes,totalBytes)
  NP-->>DL: 进度事件 completed/error
  DL->>FE: 更新 UI / 落库

  SA->>SP: load/invoke Spider jar
  SP-->>SA: JSON / 失败 + CrashSentinel 现场章
  SA->>ND: load(ruleUrl/ruleText), invoke(method,arg)
  ND-->>SA: json(JSON 字符串)+logs

  LOC->>LFS: resolvePlayableUri(root,file)
  LFS->>Lrp: DocumentsContract.buildDocumentUriUsingTree(tree,documentId)
  Lrp-->>LFS: { uri,mimeType,size }
  LFS-->>LOC: LocalPlayableUri(content/blob/file)

  NE->>EX: prepare(url,mime,headers,rect,sessionId)
  NE->>EX: play()/pause()/seek()
  EX-->>NE: exostate ready/buffering/ended/error
```

**图表来源**   
- [src/services/downloadEngine.ts:309-444](file://src/services/downloadEngine.ts#L309-L444)
- [src/native/downloadPlugin.ts:130-162](file://src/native/downloadPlugin.ts#L130-L162)
- [src/sources/spider/SpiderAdapter.ts:900-979](file://src/sources/spider/SpiderAdapter.ts#L900-L979)
- [src/native/drpyPlugin.ts:41-48](file://src/native/drpyPlugin.ts#L41-L48)
- [src/player/NativeEngine.ts:329-380](file://src/player/NativeEngine.ts#L329-L380)
- [src/native/exoPlayerPlugin.ts:1-30](file://src/native/exoPlayerPlugin.ts#L1-L30)
- [src/services/playbackLocatorService.ts:237-249](file://src/services/playbackLocatorService.ts#L237-L249)
- [src/native/localFs.ts:414-425](file://src/native/localFs.ts#L414-L425)

## 下载插件 API 参考

### 设计目标
- 优先使用 Android 原生下载器以获得速度和后台能力；
- 不可用时回退到 JS 下载路径（`filesystem` 以外的 sink，或原生不可用）；
- 将原生进度、完成、错误异步事件映射到前端下载引擎的持久化和通知逻辑；
- 在暂停时保留 `.part` 续传文件，取消时清理未完成的中间文件。

### 公开方法表

| 方法 | 目的 | 入参 | 成功返回值 | 异常/错误行为 | 平台 | 调用方 |
|---|---|---|---|---|---|---|
| `isNativeDownloadAvailable()` | 检查原生下载插件是否可用并缓存状态 | 无 | `Promise<boolean>` | 检查失败记录警告并返回 false | Android | `DownloadEngine.tryNativeDownload` |
| `nativeDownloadStart(task)` | 提交下载任务 | `NativeDownloadTask` | `Promise<void>` | 原生插件不存在时抛错误；启动失败由调用方判断并回退 | Android | `DownloadEngine.tryNativeDownload` |
| `nativeDownloadTruncatePart(filePath,length)` | 截断部分分片文件以便续传 | `{ filePath,string; length,number }` | `Promise<void>` | 原生不可用或底层 IO 失败 | Android | 下载阶段修复逻辑 |
| `nativeDownloadPause(taskId)` | 请求暂停原生下载 | `string taskId` | `Promise<void>` | 忽略不可用情况，便于调用方静默回退 | Android | `DownloadEngine.tryNativeDownload` abort pause |
| `nativeDownloadCancel(taskId)` | 请求取消并清理分片 | `string taskId` | `Promise<void>` | 同 pause，仅用于取消路径 | Android | `DownloadEngine.tryNativeDownload` abort cancel |

#### 入参对象：`NativeDownloadTask`

| 字段 | 类型 | 含义 |
|---|---|---|
| `taskId` | `string` | 与前端任务主键一致的 ID |
| `url` | `string` | 远端源地址；HLS 任务一般走 JS/HlsDownloader 分支，不走原生直下 |
| `filePath` | `string` | Android 上以应用私有目录为前缀的实际落盘路径 |
| `headers` | `Record<string,string>` 可选 | HTTP 请求头 |
| `startBytes` | `number` 可选 | 续传起点，缺省为 0 |
| `totalBytes` | `number` 可选 | 预期总大小，缺省 -1 |

#### 入参对象：分片截断

| 字段 | 类型 | 含义 |
|---|---|---|
| `filePath` | `string` | 对应 `.part` 或其他分片文件的完整路径 |
| `length` | `number` | 截断后的期望长度 |

#### 事件订阅

| 事件 | 参数关键字段 | 用途 |
|---|---|---|
| `progress` | `taskId`、`downloadedBytes`、`totalBytes`、`speedBps` | 每约 1 秒持久化一次速度/位置 |
| `stateChanged` | `taskId`、`state`、可选 `errorCode`、`errorMessage` | 原生侧状态变更，例如 paused/canceled |
| `completed` | `taskId`、`filePath`、`totalBytes` | 下载成功，写入最终 `filePath` |
| `error` | `taskId`、`errorCode`、`errorMessage` | 原生下载失败；调用方通常回退到 JS 下载 |

### 典型调用流程

```mermaid
flowchart TD
  Start(["DownloadEngine.run"]) --> CheckFormat{"格式是否为 HLS？"}
  CheckFormat -->|是| RunHls["走 HlsDownloader<br/>JS 分片下载"]
  CheckFormat -->|否| CheckNative{"sink 是否为 filesystem 且原生可用？"}
  CheckNative -->|否| JsFallback["JS fetch 流式下载"]
  CheckNative -->|是| InitSpeed["下发原生令牌桶限速"]
  InitSpeed --> NativeStart["nativeDownloadStart"]
  NativeStart --> Events["监听 progress/completed/error"]
  Events --> Success{"收到 completed？"}
  Success -->|是| PersistDone["落库 completedAt/filePath"]
  Success -->|否| ErrorF{"收到 error 或 abort？"}
  ErrorF -->|pause| PauseNative["nativeDownloadPause"]
  ErrorF -->|cancel| CancelNative["nativeDownloadCancel"]
  PauseNative --> FallbackOrContinue["根据业务继续或回退"]
  CancelNative --> FallbackOrContinue
```

**图表来源**   
- [src/services/downloadEngine.ts:86-143](file://src/services/downloadEngine.ts#L86-L143)
- [src/services/downloadEngine.ts:309-444](file://src/services/downloadEngine.ts#L309-L444)
- [src/native/downloadPlugin.ts:130-200](file://src/native/downloadPlugin.ts#L130-L200)

### 断点续传语义
- Android 原生下载路径：`startBytes` 来自任务已下载字节数，`totalBytes` 可能小于 0；完成后 `completed.filePath` 作为最终输出文件路径。
- JS 直链路径：不支持 Range 时会把 `resumable` 改为 false，从 0 重新下载。
- 416 响应：被识别为续传越界，重置 `downloadedBytes=0` 并提示“不支持断点续传”。
- 本地资源 URL：在进入下载器前快速拒绝，避免重复空字节任务。

### 错误分支处理
| 场景 | 建议处理 |
|---|---|
| 原生插件不可用 | 直接回退 JS 下载，不中断用户任务 |
| 原生启动失败 | 记录日志，触发 JS 回退，并抛出可分类的下载错误 |
| 原生 error 事件 | 上报 `errorCode`，标记不再原生重试，回到 JS 或提示更换线路 |
| 网络断开/认证失败 | 使用连接分类工具转换为 `E_NETWORK`、`E_AUTH`、`E_HTTP_*` 等错误码 |
| 存储不足 | 使用存储配额错误，阻止进一步写入 |

### 安全注意事项
- 输入 URL 和 headers 应由上游服务和 `sourceGuard` 做基础过滤；不要信任第三方下载的 `filePath` 字段。
- 不要在日志中记录完整 Cookie、Authorization 或鉴权 query string；已有日志强调“路径以外敏感信息不得记录”。
- 对恶意 jar/dex/rules 的风险不在下载插件本身，而在 spider/jar 加载侧；下载环节应配合速率限制和超时。

**章节来源**   
- [src/native/downloadPlugin.ts:130-200](file://src/native/downloadPlugin.ts#L130-L200)
- [src/services/downloadEngine.ts:86-143](file://src/services/downloadEngine.ts#L86-L143)
- [src/services/downloadEngine.ts:309-444](file://src/services/downloadEngine.ts#L309-L444)

## DRPY 与 Spider 爬虫插件 API 参考

本节合并两类同源但运行环境不同的爬虫入口：`drpyPlugin` 用于 JS 规则，`SpiderPlugin` 通过 `SpiderAdapter` 调用 TVBox jar。

### DRPY 规则插件 API 参考

#### 设计目标
- DRPY 规则必须在 Android 原生 QuickJS 环境中执行；
- JS 侧只提供参数转换、句柄管理、URL 候选和结果解析；
- Web 环境下 `isSupported()` 应为 false，`SpiderAdapter` 应拒绝或使用其他爬虫协议（jar/CatVod）。

#### 公开 API

| 方法 | 目的 | 入参 | 成功返回值 | 异常/错误 | 平台 |
|---|---|---|---|---|---|
| `Drpy.load(options)` | 加载一个 drpy 规则实例 | `DrpyLoadOptions` | `{ handle:string }` | 规则加载失败 | Android |
| `Drpy.invoke(options)` | 执行 `home/category/detail/search/play` 等编排方法 | `DrpyInvokeOptions` | `{ json:string|null, logs?:string[] }` | 原生执行失败 | Android |
| `Drpy.unload(options)` | 释放规则实例句柄 | `{ handle:string }` | `{ released:boolean }` | 释放失败 | Android |
| `isDrpyAvailable()` | 探测原生 drpy 运行环境 | 无 | `Promise<boolean>` | 出错视为不可用 | Android/Web |

#### `DrpyLoadOptions`
| 字段 | 类型 | 含义 |
|---|---|---|
| `ruleUrl` | `string` 可选 | 规则脚本下载地址；多个镜像变体在前端依次尝试 |
| `ruleText` | `string` 可选 | 直接传入规则源码；与 `ruleUrl` 二选一 |
| `initExt` | `string|null` 可选 | 传给规则的扩展参数，通常为订阅配置的原文 |

#### `DrpyInvokeOptions`
| 字段 | 类型 | 含义 |
|---|---|---|
| `handle` | `string` | `load` 返回的实例句柄 |
| `method` | `'home'|'category'|'detail'|'search'|'play'` | TVBox 驱动的编排方法 |
| `arg` | `string` 可选 | 单参 JSON 字符串，字段由 `SpiderAdapter` 构造 |

#### `DrpyInvokeResult`
| 字段 | 类型 | 含义 |
|---|---|---|
| `json` | `string|null` | TVBox JSON 结果，`play` 时对应播放内容 |
| `logs` | `string[]` 可选 | 规则运行期日志，用于排查请求、DOM 或模板失败 |

#### 调用方职责
- `SpiderAdapter` 负责：
  - 选择 drpy 地址候选；
  - 将上层 `SpiderMethod` 映射为 `DrpyMethod`；
  - 将位置参数序列化为单个 JSON 字符串；
  - 将 `json` 字符串反序列化为前端数据模型；
  - 对缺失规则和远程失败给出友好错误。

```mermaid
sequenceDiagram
  participant Adapter as "SpiderAdapter"
  participant Plugin as "native.drpyPlugin"
  participant Runtime as "Android QuickJS"
  participant Rule as "规则脚本"

  Adapter->>Plugin: load({ ruleUrl/ruleText, initExt })
  Plugin->>Runtime: 初始化实例并加载脚本
  Runtime-->>Plugin: { handle }
  Plugin-->>Adapter: handle

  Adapter->>Plugin: invoke({ handle, method, arg=JSON.stringify(params) })
  Plugin->>Runtime: __drpyCall(method,arg)
  Runtime->>Rule: 执行 home/category/detail/search/play
  Rule-->>Runtime: TVBox JSON
  Runtime-->>Plugin: { json, logs }
  Plugin-->>Adapter: JSON 字符串 + 可选 logs
```

**图表来源**   
- [src/native/drpyPlugin.ts:15-48](file://src/native/drpyPlugin.ts#L15-L48)
- [src/sources/spider/SpiderAdapter.ts:900-979](file://src/sources/spider/SpiderAdapter.ts#L900-L979)

#### Web 环境处理
- `drpyPlugin.ts` 直接通过 `registerPlugin('Drpy')` 注册；
- Web 上不应把任意规则代码交给浏览器执行；
- 建议在上层先检查 `isDrpyAvailable()`，失败时使用 jar 爬虫、内置源或提示“该规则仅支持 App 环境”。

#### 安全注意事项
- 规则来源于远端，存在任意 JS 执行风险；本项目将其限定在 Android QuickJS，但也不能因此放松对规则地址、体积、来源和版本校验。
- `logs` 可能包含请求 URL、域名或部分响应片段，应谨慎显示给用户，避免泄露 Cookie、Token 或密钥。
- 规则执行是同步耗时操作，`SpiderAdapter` 已体现线程队列与冷却逻辑，避免并发重入。

**章节来源**   
- [src/native/drpyPlugin.ts:15-58](file://src/native/drpyPlugin.ts#L15-L58)
- [src/sources/spider/SpiderAdapter.ts:900-979](file://src/sources/spider/SpiderAdapter.ts#L900-L979)

### Spider TVBox jar 爬虫运行时

`SpiderPlugin` 通过 `@CapacitorPlugin(name = "Spider")` 提供 jar 爬虫运行时：下载 jar、校验 `md5;hash` 后缀、用 `DexClassLoader` 按 `com.github.catvod.spider.{api}` 类名实例化爬虫，然后反射调用 `homeContent`、`categoryContent`、`detailContent`、`searchContent`、`playerContent`。

| 能力 | 说明 |
|---|---|
| jar 缓存 | 下载到 `filesDir/spider-jars`，并按 `md5(下载 URL)` 命名文件名 |
| 最大 jar | `MAX_JAR_BYTES = 8MB`，超过即拒绝 |
| 下载重试 | `JAR_DOWNLOAD_ATTEMPTS = 3`，带 800ms 退避基数 |
| 执行线程池 | core/max 均为 8，LinkedBlockingQueue 容量 32，线程名 `spider-worker`，超出队列丢弃 |
| 调用超时 | 加载上限 75s；invoke 30s；proxy 25s；排队等待上限 30s |
| 块原因 | `spider:<jarMd5>:<api>` 与 `spider:<jarMd5>:*` 两种隔离签名 |
| 崩溃记录 | `SpiderExitLedger.enter(...)`、`noteJavaExitIfInFlight(...)`、`exit()` |

#### 入参与出参要点
- jar 地址允许形如 `...;md5;<32 位十六进制>;hash<...>` 的附加元信息，用于校验与追踪；
- `load` 成功后返回 jar、api、dex 目录和由 `md5(文件内容)` 计算出的 `jarMd5`；
- `unload` 释放 classloader；重复 unload 应保持幂等；
- 同一 jar 只下载一次，多源共用；
- `runSpider` 通过 `watchdog` 在桥线程上 reject，任务线程无法强中断，因此超时会把 `abandoned` 标志置位，避免后续结果误投。

#### 错误分支
| 场景 | 行为 |
|---|---|
| 包类不匹配 | 按“方法名 + 参数个数 + 参数可赋值”的反射规则降级匹配 |
| 加载超时 | `爬虫load 超时（XX 秒），请重试或更换源` |
| 调用超时 | `爬虫invoke 超时（XX 秒），请重试或更换源` |
| 排队等待过长 | `爬虫排队超时，请重试` |
| 本地代理存活 | `SpiderProxyServer.ensureAlive()` 执行前先确保 `127.0.0.1:9978` 可用 |
| 未捕获 Java 异常 | 记录 `SpiderExitLedger.noteJavaExitIfInFlight(e, ...)` 并把异常转为 call.reject 与 `describeFailure(e)` 摘要 |

#### 安全注意事项
- jar 下载必须限制大小、超时与镜像源；
- jar 内的 HTTP 请求也可能打到本地代理，因此代理生命周期要受控；
- 隔离签名的 `jarMd5` 由 `md5(文件内容)` 计算，避免“同名 jar 换内容后隔离键不变”；
- jar 崩溃不会立即终止进程，需要 FATAL 钩子才写入“章”，再由下次启动时的归因决定处置。

**章节来源**   
- [android/app/src/main/java/com/qoder/cinema/SpiderPlugin.java:418-434](file://android/app/src/main/java/com/qoder/cinema/SpiderPlugin.java#L418-L434)
- [android/app/src/main/java/com/qoder/cinema/SpiderPlugin.java:883-957](file://android/app/src/main/java/com/qoder/cinema/SpiderPlugin.java#L883-L957)
- [android/app/src/main/java/com/qoder/cinema/SpiderPlugin.java:1027-1036](file://android/app/src/main/java/com/qoder/cinema/SpiderPlugin.java#L1027-L1036)
- [android/app/src/main/java/com/qoder/cinema/SpiderPlugin.java:1380-1405](file://android/app/src/main/java/com/qoder/cinema/SpiderPlugin.java#L1380-L1405)

## 媒体嗅探插件 API 参考

### 设计目标
- 当播放地址是 `parse=1` 或 jx 解析器地址时，不能静态猜测最终 `m3u8/mp4`；
- 原生创建一个离屏 WebView，拦截实际媒体请求，返回首个命中直链；
- Web 或插件不可用时，`sniffPlayUrl` 返回 `null`，保留调用方原有错误语义。

### 公开 API

| 方法 | 目的 | 入参 | 返回值 | 平台 |
|---|---|---|---|---|
| `Sniffer.sniff(options)` | 直接调用原生嗅探 | `{ url, headers?, timeoutMs? }` | `Promise<{ url:string|null }>` | Android |
| `Sniffer.isSupported()` | 探测能力 | 无 | `Promise<{ supported:boolean }>` | Android |
| `sniffPlayUrl(url, headers?, timeoutMs?)` | 对外友好方法 | 见下 | `Promise<string|null>` | Android/Web |

#### `sniffPlayUrl` 参数
| 字段 | 类型 | 默认值 | 含义 |
|---|---|---|---|
| `url` | `string` | 必选 | 解析页或 jx 地址 |
| `headers` | `Record<string,string>` | 可选 | 解析页所需头部 |
| `timeoutMs` | `number` | 15000 | 嗅探窗口，允许解析页 JS 执行和跳转 |

### 时序图

```mermaid
sequenceDiagram
  participant Caller as "调用方（如 SpiderAdapter）"
  participant Bridge as "snifferPlugin"
  participant Cap as "Sniffer(Capacitor)"
  participant And as "Android 离屏 WebView"

  Caller->>Bridge: sniffPlayUrl(url, headers, timeout)
  Bridge->>Bridge: isNative()
  alt Web 或非原生
    Bridge-->>Caller: null
  else Android 且支持
    Bridge->>Cap: sniff({ url, headers, timeoutMs })
    Cap->>And: 加载 URL 并拦截媒体请求
    And-->>Cap: 第一个媒体 URL 或 null
    Cap-->>Bridge: { url }
    Bridge-->>Caller: url 或 null
  end
```

**图表来源**   
- [src/native/snifferPlugin.ts:16-51](file://src/native/snifferPlugin.ts#L16-L51)

### 错误分支处理
| 场景 | 处理策略 |
|---|---|
| 非原生环境 | 直接返回 null，让上层按普通解析失败处理 |
| `isSupported` 抛错 | 视作不可用，返回 null |
| 超时无命中 | 返回 `url=null`，上层保留原始地址或回退 |
| WebView 崩溃或插件缺失 | 同样按“嗅探失败”返回 null，不阻断整体错误链 |

### 安全注意
- 嗅探插件会访问外部 URL；应在入口限制允许协议，禁止 `javascript:`、`data:` 等危险 scheme。
- 返回的直链可能含签名 token，应在后续请求中复用最小必要头部，避免额外暴露。

**章节来源**   
- [src/native/snifferPlugin.ts:1-51](file://src/native/snifferPlugin.ts#L1-L51)

## MediaTool 媒体工具插件 API 参考

### 设计目标
- 后端 `MediaToolPlugin` 封装 FFmpeg 类转封装、本地存储查询、原生限速、探针检验等；
- 前端只做能力检测、参数转换、失败降级与日志；
- 任何异常都不应向上抛出 UI 错误，而是按“能力不可用”或“降级成功”处理。

### 主要方法族

| 分组 | 方法 | 目的 | 关键入参 | 主要出参 |
|---|---|---|---|---|
| 存储 | `getStorageInfo(path?)` | 查询剩余空间和估算容量 | `path='downloads'` | `{ freeBytes,totalBytes,appBytes } \| null` |
| 限速 | `applyNativeSpeedLimit(bytesPerSec)` | 设置原生限速额度 | 非负数值 | `boolean` |
| 转封装 | `remuxMp4(options)` | TS/fMP4 → MP4 无损转封装 | `inputPath,outputPath,container,...` | 转封装报告 |
| 取消 | `cancelRemux(options)` | 取消转封装并清理临时文件 | `taskId\|inputPath` | `{ canceled }` |
| 校验 | `verifyMedia(options)` | 复检盘上产物 | `path,expectedDurationUs?` | 校验详情 |
| 新方案 | `probeTsRemux(options)` | Media3 Transformer PoC | `inputPath,outputPath` | 探测报告 |
| 预览 | `extractFrames(options)` | 抽进度条缩略帧 | `path,timesMs,...` | 帧数组 |
| TS 自检 | `scanTs(options)` | 离线 TS 对齐自检 | `path` | TS 扫描结果 |
| TS 时间轴 | `scanTsTimeline(options)` | 提取 PTS/DTS/PCR 时间轴 | `path` | 时间轴扫描结果 |

#### 转封装入参与出参摘要
- 输入路径是相对 `Directory.Data` 的路径，不接受绝对路径；
- `container` 接受 `'ts'|'fmp4'|'mp4'|'other'`，用于告知原生如何判定输入容器；
- 出参包括 `ok`、`skipped`、`outputPath`、`probeVerdict`、`inputRetained`、`tracks`、`reason` 等；
- 只有 `probeVerdict === 'pass'` 时才安全删除输入文件。

#### 进度与可用性
- 插件可用性通过 `isMediaToolAvailable()` 判断；
- 可订阅 `remuxProgress`，去抖至每秒不超过两次，按 `inputPath` 归属推送；
- Web 或旧 APK 上使用 `navigator.storage.estimate()` 进行空间估算兜底。

### 流程图：转封装决策

```mermaid
flowchart TD
  Entry["调用 remuxMp4(inputPath, outputPath, container,...)"] --> Avail{"MediaTool 可用？"}
  Avail -->|否| ReturnNull["返回跳过或降级结果"]
  Avail -->|是| CallNative["调用原生转封装"]
  CallNative --> Success{"转封装完成？"}
  Success -->|是| Verify["可选 verifyMedia 复检"]
  Success -->|否| Err{"错误码/原因？"}
  Verify --> Pass{"probeVerdict 为 pass？"}
  Pass -->|是| DeleteInput["可按策略删除输入"]
  Pass -->|否| RetainInput["保留输入和输出"]
  Err --> Report["记录 reason/code/inputRetained"]
```

**图表来源**   
- [src/native/mediaToolPlugin.ts:1-120](file://src/native/mediaToolPlugin.ts#L1-L120)

### 典型调用示例（描述性）
1. **下载结束后转封装**：
   - 生成 `inputPath='downloads/ts.xxx'`；
   - 调用 `MediaTool.remuxMp4`；
   - 成功后检查 `probeVerdict`；
   - 只有通过后再删除 TS 临时文件。

2. **限速**：
   - 用户切换“省电模式”或“低带宽”时调用 `applyNativeSpeedLimit`；
   - 失败只表示“原生限速未生效”，JS 令牌桶仍应继续节流。

### 错误与降级
| 情况 | 处理方式 |
|---|---|
| `isMediaToolAvailable()` 为假 | 使用 JS/Web 降级或直接跳过对应功能 |
| `getStorageInfo` 抛错 | 回退到 `navigator.storage.estimate()`；再失败返回 `null` |
| 转封装失败 | 保留 `code/reason`，不清理未验证产物 |
| 帧抽取失败 | 返回 null 或空数组，UI 退回纯时间气泡 |

### 安全注意事项
- 文件路径预算应与文件系统、内部存储配额和下载路径预算保持一致；
- 不要把 `filePath`、`outputPath` 当作可信网络地址转发给外部服务；
- 不要直接执行第三方提供的二进制文件或 jar；MediaTool 处理的是已知 app 私有目录中的媒体产物。

**章节来源**   
- [src/native/mediaToolPlugin.ts:1-120](file://src/native/mediaToolPlugin.ts#L1-L120)

## 网盘账号插件 API 参考

### 设计目标
- P1：通过 WebView 登录网盘，持久化 cookie；
- P2：多平台抽象，目前覆盖夸克、UC、123、天翼、阿里、百度、迅雷、光鸭八家网盘；
- P3：自动校验、过期提示、备份恢复；
- 所有 Cookie/Token 均保存在应用私有目录，不直接暴露给用户可见的外部共享存储。

### 公共方法

| 方法 | 目的 | 入参 | 返回值 | 异常处理 |
|---|---|---|---|---|
| `hasAllFilesAccess()` | 检查所有文件访问权限 | 无 | `Promise<boolean>` | 失败记录日志并返回 false |
| `requestAllFilesAccess()` | 请求系统文件权限 | 无 | `Promise<void>` | 失败记录日志并抛出原始异常 |
| `writeCookieFile(platform,content)` | 写入平台 cookie 或 Token 文件 | `platform,content` | `Promise<string>` 返回文件路径 | 写入失败抛出错误 |
| `readCookieFile(platform)` | 读取平台 cookie 文件 | `platform` | `{ exists: boolean, content?: string }` | 读取失败返回 `exists:false` |
| `loginWebView(platform,loginUrl)` | 打开登录 WebView 并等待结果 | `platform,loginUrl` | `LoginWebViewResult` | 失败抛出异常 |
| `backupCookieFile(platform)` | 备份 cookie/TOKEN 到应用私有目录 | `platform` | `Promise<boolean>` | 失败返回 false |
| `restoreCookieFile(platform)` | 从备份恢复 cookie/TOKEN 文件 | `platform` | `Promise<boolean>` | 失败返回 false |

#### 登录返回结构：`LoginWebViewResult`

| 字段 | 含义 |
|---|---|
| `success` | 是否成功保存登录态，false 表示用户取消或登录态保存失败 |
| `verified` | 是否已完成账号校验；部分平台不支持在线校验时为 false |
| `nickname` | 用户名或昵称；为空时用 null |
| `memberType` | 会员类型；为空时用 null |
| `note` | 附加说明，用于告诉用户“未验证”的原因 |

#### Web 替代实现
- `netdiskPlugin.ts` 显式提供 web loader：
  ```typescript
  registerPlugin<NetdiskPluginInterface>('Netdisk', {
    web: () => import('./netdiskPlugin.web').then(m => new m.NetdiskWeb())
  })
  ```
- Web 端可使用 Cookie API、IndexedDB 或 mock 实现；但不应把真实的网盘 cookie 或 Token 暴露给网页上下文。

### 安卓端八平台认证契约

网盘原生实现由三个协作类组成：平台元数据、认证流程与凭据写入。

```mermaid
flowchart TD
  UI["网盘设置/登录页面"] --> JSP["netdiskPlugin.loginWebView<br/>{ platform, loginUrl }"]
  JSP --> Plat["NetdiskPlatform.of(platform)<br/>注册表查找"]
  Plat --> Auth["NetdiskAuthService.build(platform, cookie, storage)"]
  Auth --> Extract["NetdiskCredentials.extract(storage)"]
  Extract --> WriteFile["buildTokenFile(...)<br/>写入 aliyun.txt/cloud123.txt/xunlei.txt/guangya.txt 等"]
  Auth --> Result["AuthResult<br/>{ content/rawContent/verified/nickname/memberType/note }"]
  Result --> UI
```

#### NetdiskPlatform：八平台注册表

`NetdiskPlatform` 是八家网盘的统一配置源，保存每个平台的：
- `key`：规范化平台标识；
- `fileName`：对应的 Cookie 或 Token 文件名；
- `loginUrl`：默认登录入口；
- `cookieOrigins`：允许跨域写 Cookie 的来源；
- `ownedHosts`：属于该平台的所有主机名；
- `requiresAccountCheck`：是否需要在线账号校验；
- `requiresWebToken`：是否需要把提取到的 Token 改写为兼容 TVBox Spider 的 Web Token 文件；
- 对夸克还保存 `quarkSuccessPaths` 以识别成功回调页面。

当前支持的八个平台如下：

| 平台 key | 文件名 | 默认登录入口 | 需要账号校验 | 需要 Web Token |
|---|---|---|---:|---:|
| `quark` | `quark_cookie.txt` | `https://pan.quark.cn` | 是 | 否 |
| `uc` | `uc_cookie.txt` | `https://drive.uc.cn` | 否 | 否 |
| `123` | `cloud123.txt` | `https://yun.123pan.cn` | 否 | 是 |
| `tianyi` | `cloud189.txt` | `https://cloud.189.cn` | 否 | 否 |
| `ali` | `aliyun.txt` | `https://www.alipan.com` | 否 | 是 |
| `baidu` | `baidu.txt` | `https://pan.baidu.com` | 否 | 否 |
| `xunlei` | `xunlei.txt` | `https://pan.xunlei.com` | 否 | 是 |
| `guangya` | `guangya.txt` | `https://www.guangyapan.com` | 否 | 是 |

公共方法语义如下：

| 方法 | 行为 |
|---|---|
| `of(platform)` | 按 `platform` 查找注册表；支持 `cloud123→123`、`cloud189/189→tianyi`、`alipan/aliyun→ali` 等别名转换；不存在则抛出非法参数异常 |
| `fileNameFor(platform)` | 返回对应 cookie 文件名；传入常量 key 时返回配置文件名 |
| `matchesAutoSuccess(url)` | 判断某个回调 URL 是否应该被视作“自动登录成功”；夸克需要匹配 `/list`、`/main` 等路径，其它平台只要落在所属 host 且不是登录页即认为成功 |
| `originOf(value)` | 把 URL 解析为 origin，失败时返回原值 |

登录页 URL 会被拒绝的场景包括路径或查询包含 `login`、`passport`、`oauth`、`signin`、`sign_in`、`/auth` 等，以防止误判非登录回调。

#### NetdiskAuthService：按平台分发的认证入口

`NetdiskAuthService.build(platform, cookie, storage)` 根据平台分发差异化认证：

| 平台 | 认证行为 | `verified` |
|---|---|---|
| `quark` | 先用 Cookie 调用会员 API，失败时再查账户 API；从中取昵称和会员类型并返回成功校验 | true |
| `uc` | 只保存 Cookie，不做在线账号校验 | false |
| `baidu` | 尝试读取用户信息，但返回 `verified=false`；content 中包含 userId、username 等 | false |
| `tianyi` | 尝试获取 sessionKey 和 accessToken，但仍标记为未验证；返回 nickName、userAccount 等字段 | false |
| `123` | 从 storage 中提取 Token，写入 `cloud123.txt`，并用 open-api 校验后增强结果，但仍标记为未验证 | false |
| `ali` | 刷新 refresh_token，补充 drive 信息，写入 `aliyun.txt` 的 user/oauth/drive 结构；因未完成在线强校验，也标记为未验证 | false |
| `xunlei`、`guangya` | 从 storage 提取 Token，写入 `token_resp+deviceid` 结构的文件，然后标记未验证 | false |

认证结果通过 `AuthResult` 返回：
| 字段 | 类型/含义 |
|---|---|
| `content` | 平台特定的 JSON 配置内容，通常供下游 Spider/Tvbox 适配层消费 |
| `rawContent` | 原始响应文本，方便调试或诊断 |
| `verified` | 是否完成平台要求的在线账号校验 |
| `nickname` | 识别到的用户名/昵称 |
| `memberType` | 会员类型，常见于夸克等付费平台 |
| `note` | 面向用户的说明，例如“未登录”“登录态已保存（账号信息未验证）” |

异常类型 `AuthException` 包装 Java 侧的错误，包括参数非法、JSON 解析失败、HTTP 请求失败和登录态无效等情况。调用方应把这些异常视为登录失败，而不是把原始异常栈原样交给 UI。

#### NetdiskCredentials：泛化凭据提取与 TVBox 兼容文件写入

`NetdiskCredentials.extract(storage)` 从任意深度不超过 6 层的 `storage` JSON 中提取常用凭据字段：
- `access_token`、`accessToken`、`AccessToken`、`authorToken`；
- `refresh_token`、`refreshToken`、`RefreshToken`；
- `token_type`、`tokenType`；
- `expires_in`、`expiresIn`、`expire`、`expires_end`、`expiresEnd`；
- `sub`、`user_id`、`userId`；
- `device_id`、`deviceId`、`deviceid`；
- `default_drive_id`、`defaultDriveId`；
- `resource_drive_id`、`resourceDriveId`；
- `nick_name`、`nickName`、`nickname`；
- `user_name`、`userName`、`username`；
- `refresh_token_expire_time`、`refreshTokenExpireTime`；
- `signature`；
以及通用短 token：`token` 如果是合法 JSON 则递归展开，否则当成 Bearer token 存入 `access_token`。

`buildTokenFile(platform, extracted, deviceIdFallback)` 会根据平台写出兼容 TVBox Spider 的文件结构：

| 平台 | 文件结构 |
|---|---|
| `ali` | `aliyun.txt` 含 `user`（token_type/access_token/refresh_token/user_id/device_id/nick_name/user_name）、`oauth`（token_type/access_token/refresh_token）、`drive`（default_drive_id/resource_drive_id）、可选 `signature` |
| `123` | `cloud123.txt` 含 `AccessToken`、`userName`、`passWord`、`expire`、`refresh_token_expire_time` |
| `xunlei`、`guangya` | `xunlei.txt` / `guangya.txt` 含 `token_resp`（token_type/access_token/refresh_token/expires_in/sub/expired_end）与 `deviceid`、`username` |

| 情况 | 行为 |
|---|---|
| 未检测到有效 access_token | 抛出“未检测到登录 Token” |
| 平台不使用 Web Token | 抛出“该平台不使用 Web Token” |
| deviceIdFallback 为空 | `xunlei`/`guangya` 使用空 deviceid |

```mermaid
flowchart TD
  Storage["storage JSON<br/>任意嵌套 depth≤6"] --> Extract["NetdiskCredentials.extract()"]
  Extract --> Fields["标准化字段：<br/>access_token/refresh_token/<br/>default_drive_id/nickname/<br/>device_id/username/signature..."]
  Fields --> Decision{"平台决定写入哪种文件？"}
  Decision -->|ali| Ali["aliyun.txt:<br/>user/oauth/drive 结构"]
  Decision -->|123| C123["cloud123.txt:<br/>AccessToken+expire+refresh_token_expire_time"]
  Decision -->|xunlei| Xl["xunlei.txt:<br/>token_resp+deviceid"]
  Decision -->|guangya| Gy["guangya.txt:<br/>token_resp+deviceid"]
  Decision -->|其他| NoWT["抛出：该平台不使用 Web Token"]
```

**图表来源**   
- [android/app/src/main/java/com/qoder/cinema/NetdiskCredentials.java:1-165](file://android/app/src/main/java/com/qoder/cinema/NetdiskCredentials.java#L1-L165)
- [android/app/src/main/java/com/qoder/cinema/NetdiskPlatform.java:1-145](file://android/app/src/main/java/com/qoder/cinema/NetdiskPlatform.java#L1-L145)

### 典型调用流程（描述性）

1. **用户点击某平台登录**：
   - UI 调用 `loginWebView(platform, loginUrl)`；
   - JS 封装把 `platform`、`loginUrl` 发送给原生；
   - 原生打开 WebView，等待用户关闭登录页；
   - `NetdiskPlatform.matchesAutoSuccess(url)` 判断是否自动登录成功；
   - `NetdiskAuthService.build(platform, cookie, storage)` 按平台校验和写文件；
   - JS 返回归一化的 `LoginWebViewResult`。

2. **平台需要 Web Token**：
   - `NetdiskCredentials.extract(storage)` 从登录过程产生的 `storage` JSON 里找出 token；
   - 调用 `buildTokenFile(platform, ...)` 写出兼容 TVBox Spider 的文件；
   - 某些平台还会调用 open-api 回填用户名和设备信息。

3. **未支持账号校验的平台**：
   - 文件已写入，但 `verified=false`；
   - 调用方必须向用户展示“已保存，账号未验证”，不能显示成“登录成功”。

### 时序图：登录

```mermaid
sequenceDiagram
  participant UI as "网盘设置页面"
  participant NS as "netdiskPlugin"
  participant NDK as "Netdisk(原生)"
  participant WV as "原生 WebView"
  participant Plat as "NetdiskPlatform"
  participant Auth as "NetdiskAuthService"
  participant Cred as "NetdiskCredentials"

  UI->>NS: loginWebView(platform, loginUrl)
  NS->>NDK: loginWebView({ platform, loginUrl })
  NDK->>WV: 打开登录页并等待关闭
  WV-->>NDK: success, verified, nickname, memberType, note
  Note over NDK: matchesAutoSuccess(origin/url)
  NDK->>Plat: of(platform)
  NDK->>Auth: build(platform, cookie, storage)
  Auth->>Cred: extract(storage)
  Cred-->>Auth: 标准化凭证 JSON
  Auth-->>NDK: AuthResult(content/rawContent/verified/nickname/memberType/note)
  NDK-->>NS: LoginWebViewResult
  NS-->>UI: 归一化 result
```

**图表来源**   
- [src/native/netdiskPlugin.ts:40-96](file://src/native/netdiskPlugin.ts#L40-L96)
- [android/app/src/main/java/com/qoder/cinema/NetdiskPlatform.java:79-145](file://android/app/src/main/java/com/qoder/cinema/NetdiskPlatform.java#L79-L145)
- [android/app/src/main/java/com/qoder/cinema/NetdiskAuthService.java:59-108](file://android/app/src/main/java/com/qoder/cinema/NetdiskAuthService.java#L59-L108)
- [android/app/src/main/java/com/qoder/cinema/NetdiskCredentials.java:11-165](file://android/app/src/main/java/com/qoder/cinema/NetdiskCredentials.java#L11-L165)

### 安全与隐私要点
- cookie 与 Token 属于强敏感凭据，必须保存在应用私有目录；
- `backupCookieFile`/`restoreCookieFile` 只读写应用私有数据域，不复制 cookie 到用户可见路径；
- 登录 WebView 应避免传递无关 URL fragment 中的 token；
- `NetdishAuthService` 的网络请求应被理解为服务端 API 调用的一部分，不能因为它是“本地计算”就省略网络暴露面审核；
- 权限请求应只在需要时出现，并在用户取消时给予明确反馈；
- 不要把完整 Cookie、Token、refresh_token、accessToken、signature、deviceid 写入通用日志；
- `storage` JSON 可能被包含敏感 token，解析时应遵循深度 ≤ 6 的限制，防止深层嵌套 JSON 造成性能问题。

**章节来源**   
- [src/native/netdiskPlugin.ts:1-168](file://src/native/netdiskPlugin.ts#L1-L168)
- [android/app/src/main/java/com/qoder/cinema/NetdiskPlatform.java:1-145](file://android/app/src/main/java/com/qoder/cinema/NetdiskPlatform.java#L1-L145)
- [android/app/src/main/java/com/qoder/cinema/NetdiskAuthService.java:1-394](file://android/app/src/main/java/com/qoder/cinema/NetdiskAuthService.java#L1-L394)
- [android/app/src/main/java/com/qoder/cinema/NetdiskCredentials.java:1-165](file://android/app/src/main/java/com/qoder/cinema/NetdiskCredentials.java#L1-L165)

## ExoPlayer 播放器插件 API 参考

### 设计目标
- ExoPlayer 以 Media3 surface 模式在 WebView 上方叠加 `PlayerView`；
- JS 侧使用 `setRect` 对齐占位元素；
- 默认不启用：需通过设置项 `experimentalNativePlayer` 才路由到该引擎；
- 所有播放控制方法都有容错包装，避免因旧安装包缺少某个方法导致整个播放崩溃。

### 能力探测

| 方法 | 目的 | 返回值 |
|---|---|---|
| `isSupported()` | 探测是否支持且是否在安全模式 | `{ supported, safeMode? }` |
| `getExoPlayerStatus()` | 标准化可用状态 | `{ available,supported,safeMode,reason }` |
| `isExoPlayerAvailable()` | 布尔快捷方法 | `Promise<boolean>` |

### 播放生命周期方法

| 方法 | 目的 | 入参 | 返回值 | 备注 |
|---|---|---|---|---|
| `prepare(options)` | 准备媒体会话 | `ExoPrepareOptions` | `Promise<void>` | 携带 mime、headers、rect、startTime、sessionId |
| `play()` | 开始播放 | 无 | `Promise<void>` | |
| `pause()` | 暂停 | 无 | `Promise<void>` | JS 层 catch 错误防止传播 |
| `seek(options)` | 拖动定位 | `{ positionMs }` | `Promise<void>` | |
| `setRate(options)` | 设置倍速 | `{ rate }` | `Promise<void}` | |
| `setVolume(options)` | 设置音量 | `{ volume }` | `Promise<void>` | 音量 0~100 |
| `release(options?)` | 释放播放器 | 可选 sessionId/requestGeneration | `Promise<void>` | 带会话参数防止旧 session 迟到事件干扰 |
| `enterPip()/exitPip()` | 画中画控制 | 无 | `Promise<void>` | EXT-07 能力 |
| `setResizeMode(options)` | 设置画面比例 | `{ mode }` | `Promise<void>` | contain/cover/fill |
| `setBackgroundPlayback(options)` | 后台继续播放 | `{ enabled }` | `Promise<void>` | B2 |
| `setAudioOnly(options)` | 纯音频模式 | `{ enabled }` | `Promise<void>` | B2 |

#### `ExoPrepareOptions`
| 字段 | 类型 | 含义 |
|---|---|---|
| `url` | `string` | 播放地址，可能是 http/m3u8/file |
| `headers` | `Array<{key,value}>` | Java 侧还原为 header 数组 |
| `mime` | `string` 可选 | 对于中转/代理 `.m3u8` 必须显式传入 |
| `rect` | `ExoRect` | 与 WebView 占位元素对齐的矩形 |
| `autoPlay` | `boolean` 可选 | 是否准备后立即播放 |
| `startPositionMs` | `number` 可选 | 续播起点 |
| `sessionId` | `string` 可选 | 丢弃旧 player 事件的会话标识 |
| `requestGeneration` | `number` 可选 | 同一前端 Engine 内递增的加载代次 |
| `title/subtitle/artworkUrl` | `string` 可选 | 锁屏、通知栏媒体元数据 |

#### 轨道与统计
| 方法 | 返回摘要 |
|---|---|
| `getQualities()` | 视频清晰度列表 |
| `setQuality({ id })` | 切换清晰度 |
| `getTextTracks()` / `setTextTrack({ id })` | 字幕轨 |
| `getAudioTracks()` / `setAudioTrack({ id })` | 音轨 |
| `getPlaybackStats()` | 缓冲事件、丢帧、比特率、当前播放速度等 |
| `progress()` | 当前位置、时长与累计丢帧 |
| `sampleFrameLuma(...)` | 用于弹幕智能配色的像素亮度网格 |

### 状态事件

ExoPlayer 通过 `addListener('exostate', cb)` 发布大量播放事件，包括：
- `ready/buffering/ended/error`：播放生命期；
- `qualities/textTracks/audioTracks`：轨道能力变化；
- `playing/paused`：播放意图；
- `surface`：Surface 构建/失效代次；
- `remote`：通知栏/锁屏命令，如 `previous/next/stop`；
- `firstframe/seeksettled`：首帧渲染与 seek 收敛；
- `session`/`requestGeneration`：用于隔离跨 release 的迟来事件。

```mermaid
stateDiagram-v2
  [*] --> Prepared : "prepare"
  Prepared --> Playing : "play"
  Prepared --> Paused : "pause"
  Playing --> Buffering : "缓冲/卡顿"
  Buffering --> Playing : "缓冲完成"
  Playing --> Ended : "自然结束"
  Played --> Error : "致命错误"
  Buffering --> Error : "不可恢复错误"
  Error --> Released : "release"
  Ended --> Released : "release"
  Paused --> Released : "release"
```

**图表来源**   
- [src/native/exoPlayerPlugin.ts:150-215](file://src/native/exoPlayerPlugin.ts#L150-L215)

### 前端播放桥接流程

```mermaid
sequenceDiagram
  participant View as "PlayerView / usePlayerController"
  participant Ctrl as "PlayerController"
  participant Eng as "NativeEngine"
  participant Plg as "exoPlayerPlugin"
  participant JNI as "Android ExoPlayer"

  View->>Ctrl: 开始播放(item)
  Ctrl->>Eng: create(engine='native')
  Eng->>Plg: getExoPlayerStatus()
  alt 支持且非安全模式
    Eng->>Plg: prepare({ url,mime,rect,sessionId,... })
    Eng->>Plg: play()
    Plg-->>Eng: exostate buffer/ready/playing
    Eng-->>Ctrl: ready
    Ctrl-->>View: 渲染播放器界面
    Note over Eng,JNI: rect 随尺寸变化调用 setRect
  else 不可用
    Eng->>View: 回退 WebView 播放链路
  end
```

**图表来源**   
- [src/player/NativeEngine.ts:329-380](file://src/player/NativeEngine.ts#L329-L380)
- [src/native/exoPlayerPlugin.ts:180-215](file://src/native/exoPlayerPlugin.ts#L180-L215)

### 错误分支处理
| 分支 | 行为 |
|---|---|
| 插件缺失/不可用 | 返回不可用状态，回退 WebView 引擎 |
| 安全模式 | 认为不支持 native surface，避免 crash |
| `play/pause/seek/setRate` 抛错 | `NativeEngine` 统一 catch，仅打 debug 日志 |
| 旧安装包缺少扩展方法 | 通过 try-catch 或方法是否存在判断跳过，不终止播放 |
| 释放时旧 session 事件到达 | 使用 `sessionId` + `requestGeneration` 过滤掉过期事件 |

### 安全与体验注意事项
- 必须随 `prepare` 传入标题、副标题、封面，因为当前 Media3 版本无法事后修改媒体会话元数据；
- 透传的 headers 不应包含过长或超大字段；
- `rect` 计算要与 WebView 占位区域一致，避免黑边或错位；
- 画中画、后台播放、纯音频模式应与设备能力和用户设置对齐；
- 不要让 `sampleFrameLuma` 无限轮询，要基于 `surface` 事件和 `generation` 启停采样。

**章节来源**   
- [src/native/exoPlayerPlugin.ts:1-235](file://src/native/exoPlayerPlugin.ts#L1-L235)
- [src/player/NativeEngine.ts:329-563](file://src/player/NativeEngine.ts#L329-L563)

## 本地目录根 SAF 桥：LocalRootsPlugin.resolvePlayableUri

`resolvePlayableUri` 是本次新增的原生方法，属于 `LocalRootsPlugin`（Capacitor 插件名 `LocalRoots`，见 `android/app/src/main/java/com/qoder/cinema/LocalRootsPlugin.java`），由 `src/native/localFs.ts` 中的 `LocalRootsBridge.resolvePlayableUri` 调用，并由 `playbackLocatorService` 的 PL-01 播放定位契约配对使用。

### 设计目标
- 把“记录中的相对路径 + 目录 tree URI + documentId”转换成 Android `content://` 文档 URI；
- 仅通过 `ContentResolver.getType` 查询 MIME 并通过文档列查询读取 size，不读取文件内容；
- 用 MIME 与 size 表达“这条记录指向的资源是否可播”，把真正的解码工作留给后续播放器链路；
- 把 SAF 的权限漂移、目录移除、URI 不成立三种原因区分成稳定的错误码，使前端能分别引导“重新授权”和“重新选择目录”。

### 公开方法

| 方法 | 目的 | 入参 | 成功返回值 | 错误/异常 | 平台 | 调用方 |
|---|---|---|---|---|---|---|
| `resolvePlayableUri(options)` | 用 SAF tree + documentId 拼接文件 URI，并返回 MIME/size | `options.uri, options.documentId?, options.relativePath, options.size?` | `{ uri:string, mimeType:string|null, size:number|null }` | `ERR_ROOT_UNAVAILABLE`、`ERR_PERMISSION_REQUIRED`、`ERR_TOO_LARGE` | Android（Web 不可用） | `src/native/localFs.ts` |

#### 入参对象
| 字段 | 类型 | 含义 |
|---|---|---|
| `uri` | `string` | SAF tree URI，即 `Intent.ACTION_OPEN_DOCUMENT_TREE` 选中的目录树，例如 `content://com.android.externalstorage.documents/tree/primary%3AMovies` |
| `documentId` | `string\|null` 可选 | `DocumentsContract.Document.COLUMN_DOCUMENT_ID`，优先用它避免一次 `readdir` 枚举 |
| `relativePath` | `string` 可选 | 文件相对于 tree 根的相对路径；`documentId` 缺省时由它推导 |
| `size` | `number\|null` 可选 | 前端已从文件条目获知的 size；原生拿到后用更准确的一测覆盖 |

#### 成功返回对象
| 字段 | 类型 | 含义 |
|---|---|---|
| `uri` | `string` | 经 `DocumentsContract.buildDocumentUriUsingTree(tree, documentId)` 拼接的 `content://` 文件 URI |
| `mimeType` | `string\|null` 可选 | `ContentResolver.getType(file)` 的结果，`null` 表示无法推断 |
| `size` | `number\|null` 可选 | 若调用方传了 `size` 则原样返回；否则通过 `queryDocumentSize` 查询 `COLUMN_SIZE`，仍未取得时返回 `null` |

### 错误分支

| 条件 | 原生行为 | 错误码/日志 |
|---|---|---|
| `parseTree(uri)` 返回 null | 拒绝，`ERR_ROOT_UNAVAILABLE` | `记录里的目录标识在当前系统里不成立` |
| `hasPersistedRead(tree)` 为 false | 拒绝，`ERR_PERMISSION_REQUIRED` | `系统已不再保留该目录的持久授权` |
| `documentId` 为 null 且 `relativePath` 也推导不出文档 ID | 拒绝，`ERR_ROOT_UNAVAILABLE` | `既没有目录文档标识也无法由相对路径推出` |
| `ContentResolver.getType(file)` 抛 `SecurityException` | 拒绝，`ERR_PERMISSION_REQUIRED` | 附带原始 message |
| 其他 `Throwable` | 拒绝，`ERR_ROOT_UNAVAILABLE` | 附带原始 message |

注意：`SecurityException` 被显式放在前面单独处理，因为它代表“记录仍在、只是权限丢失”，应当给前端指引「重新授权」；其余 `Throwable` 统一落到 `ERR_ROOT_UNAVAILABLE`，由前端走「目录不可用 → 重新授权/换目录」的流程。

### JS 层封装与降级

`src/native/localFs.ts` 的 `LocalRootsBridge.resolvePlayableUri` 先把入参归一化，再把结果映射为 `LocalPlayableUri`：

| 步骤 | 行为 |
|---|---|
| 桥检查 | `bridgeAvailable()` 失败抛出 `E_PERMISSION_REQUIRED:native_bridge_missing`，不会报 `UNIMPLEMENTED_METHOD` |
| 调用原生 | `LocalRootsBridge.resolvePlayableUri({ uri, documentId, relativePath, size })` |
| 结果校验 | `result.uri` 为空时抛出 `E_ROOT_UNAVAILABLE:empty_playable_uri` |
| 输出 | 固定 `scheme='content'`，并带上原生返回的 `uri`、`mimeType` |

这一层的作用是把“SAF 文件 URI 不可播”的判断收敛为单一 `E_` 错误码，避免上层同时面对 `E_PERMISSION_REQUIRED`、`E_ROOT_UNAVAILABLE` 与裸错误字符串。

### 时序图

```mermaid
sequenceDiagram
  participant Loc as "playbackLocatorService"
  participant LFS as "localFs.resolvePlayableUri"
  participant Cap as "LocalRootsBridge(Capacitor)"
  participant Root as "LocalRootsPlugin"
  participant DC as "DocumentsContract"
  participant CR as "ContentResolver"

  Loc->>LFS: resolvePlayableUri(target, file)
  LFS->>Cap: resolvePlayableUri({ uri, documentId, relativePath, size })
  Cap->>Root: @PluginMethod resolvePlayableUri
  Root->>Root: parseTree(uri)
  Root->>Root: hasPersistedRead(tree)
  alt 无持久授权
    Root-->>LFS: reject E_PERMISSION_REQUIRED
  else 有授权
    Root->>Root: sampleDocumentId(tree, documentId, relativePath)
    Root->>DC: buildDocumentUriUsingTree(tree, documentId)
    DC-->>Root: content:// 文件 URI
    Root->>CR: getType(file)
    CR-->>Root: mimeType or null
    Root->>Root: queryDocumentSize(file)
    Root-->>LFS: { uri, mimeType, size }
    LFS-->>Loc: { scheme:'content', uri, mimeType }
  end
```

**图表来源**   
- [android/app/src/main/java/com/qoder/cinema/LocalRootsPlugin.java:612-645](file://android/app/src/main/java/com/qoder/cinema/LocalRootsPlugin.java#L612-L645)
- [src/native/localFs.ts:414-425](file://src/native/localFs.ts#L414-L425)
- [src/services/playbackLocatorService.ts:237-249](file://src/services/playbackLocatorService.ts#L237-L249)

### 与 playbackLocatorService 的 PL-01 契约关系

PL-01 的职责是把“作品 + 集号”解析成具体文件并降维为 `PlaybackSource`。`resolveLocalWork` 在选择完版本后，通过 `getLocalFsProvider().resolvePlayableUri(root, file)` 取得 `LocalPlayableUri`，再按照 `scheme` 分支产出三种 `PlaybackLocator`：

| 分支 | `locator.kind` | `url` 取值 | 用途 |
|---|---|---|---|
| SAF 产物 | `android_saf` | `locator.uri`（`content://`） | 直接进入 ExoPlayer / 系统播放器 |
| 应用私有文件 | `app_file` | `relativePath` | 应用私有目录下的文件 |
| Blob 句柄 | `web_handle` | `locator.uri`（blob URL），并暴露 `revoke()` | WebView 播放场景 |

`toPlaybackSource(locator, { mimeType })` 会把 `android_saf` 的 `localScheme` 设为 `content`，`web_handle` 设为 `blob`，普通文件设为 `file`，从而把 SAF 的 `content://` 与后续 `downloadService.taskToPlayback` 的 `download_task`、在线 `http` 三种来源统一到同一个播放器接口上。

### 可播性判断原则
- **MIME 可推断 ≠ 可解码**：`ContentResolver.getType` 只能回答“这份内容看起来是什么格式”，不能保证 ExoPlayer、系统解码器或硬件加速都能播放；因此该方法声明为“返回可播线索”，而不是“一定能播”的预言。
- **size 为零或 unknown**：0 字节文件和尚未查出 size 的文件都算“未知”，由调用方决定是否继续；`playbackLocatorService` 会在更早的 `availabilityOfEntry` 阶段用 `missing/permission_required` 过滤，而这里负责的是最后一条 URI 装配关。
- **绝不读取正文**：该方法只读元信息和拼接 URI，避免为了“试播一下”而 OOM。真正的大视频采样由 `readSample` 的 `openInputStream + skip` 承担，并且受 `DEFAULT_SAMPLE_BYTES` 与 `MAX_SAMPLE_BYTES` 约束。

### 安全注意事项
- `uri` 来自已持久授权的 SAF tree，但 `documentId` + `relativePath` 组合必须通过 `sampleDocumentId` 才能拼出最终 URI，因此不允许直接把任意外部 `content://` 地址交给这个方法；
- `SecurityException` 的 message 原样进入错误信息字段，不应作为用户提示，日志里也应打印 `AppLog.w` 而非完整堆栈；
- 返回的 `mimeType` 只用于格式识别和日志归类，不应据此信任该 URI 的完整性；
- 如果未来把此方法暴露给外部插件，需要再次确认 `relativePath` 的合法字符集合，避免出现 `../` 之类绕过 documentId 的情况。

### 调试技巧
- **logcat 过滤**：观察 `LocalRoots` 标签下的 `local root granted`、`resolvePlayableUri denied`、`resolvePlayableUri failed`；
- **前端 Console**：检查 `LocalRootsBridge.resolvePlayableUri` 是否抛出 `E_PERMISSION_REQUIRED:native_bridge_missing`，说明桥还没接入；
- **unit test / proxy**：在测试中对 `LocalRootsBridge` 做桩，验证 `scheme` 一定为 `content`、`uri` 不为空、`mimeType` 为 `null` 时也能被正常消费。

**章节来源**   
- [android/app/src/main/java/com/qoder/cinema/LocalRootsPlugin.java:612-645](file://android/app/src/main/java/com/qoder/cinema/LocalRootsPlugin.java#L612-L645)
- [android/app/src/main/java/com/qoder/cinema/LocalRootsPlugin.java:1-200](file://android/app/src/main/java/com/qoder/cinema/LocalRootsPlugin.java#L1-L200)
- [src/native/localFs.ts:126-135](file://src/native/localFs.ts#L126-L135)
- [src/native/localFs.ts:414-425](file://src/native/localFs.ts#L414-L425)
- [src/services/playbackLocatorService.ts:195-260](file://src/services/playbackLocatorService.ts#L195-L260)

## 播放定位服务契约 PL-01

PL-01 是“版本选择”与“播放源降维”两条职责的唯一入口：版本选择是播放前的业务决策，不进播放器也不进下载服务；本体只做纯函数式的 `available → preferredId → resolution → mtime → size` 排序，并在这里顺带列出侧车字幕。

### 关键方法

| 方法 | 目的 | 关键点 |
|---|---|---|
| `pickDefaultVersion(versions, preferredId)` | 用户指定 > 画质标记 > 最近可用 > 文件大小排序 | 画质只认文件名标记，读不到按未知参与排序 |
| `resolve(target, options)` | 汇聚下载任务、在线源、本地作品三条链路 | 下载任务只产 `taskToPlayback` 的 PlaybackSource，不下发 URI |
| `toPlaybackSource(locator, meta)` | 把 locator 降维成现有播放器能消费的 `PlaybackSource` | `localScheme` 在 SAF 时=`content`，`web_handle` 时=`blob`，其余=`file` |
| `listWorkVersions(workId)` | 面向版本面板的数据面 | 每集列出全部版本及其 availability |
| `rememberVersion/saveProgress/readProgress` | 轻量 KV 记忆 | 不走 history、不走备份 |

### 本地作品的可播链路

```mermaid
flowchart TD
  Input["workId + episodeKey"] --> Load["loadWorkGroups<br/>work + root + groups + overrides"]
  Load --> Group{"该集有 video 条目？"}
  Group -->|否| Corrupt["E_LOCAL_CORRUPT<br/>重新扫描目录"]
  Group -->|是| Pick["pickDefaultVersion<br/>available > 画质 > mtime > size"]
  Pick --> HasAny{"有无可用版本？"}
  HasAny -->|否| Corrupt2["E_LOCAL_CORRUPT<br/>这一集没有可播的文件"]
  HasAny -->|是| Avail{"所选版本可用？"}
  Avail -->|permission_required| Perm["E_PERMISSION_REQUIRED<br/>重新授权"]
  Avail -->|missing| CorrMiss["E_LOCAL_CORRUPT<br/>文件已不在索引"]
  Avail -->|available| Resolve["getLocalFsProvider()<br/>resolvePlayableUri(root, file)"]
  Resolve --> Scheme{"scheme"}
  Scheme -->|content| Saf["locator.kind = android_saf"]
  Scheme -->|file| AppFile["locator.kind = app_file"]
  Scheme -->|blob| Blob["locator.kind = web_handle"]
  Saf --> Source["toPlaybackSource<br/>localScheme = content"]
  AppFile --> Source
  Blob --> Source
  Source --> Output["ResoledPlayback<br/>locator + playback + versions + sidecars"]
```

**图表来源**   
- [src/services/playbackLocatorService.ts:97-260](file://src/services/playbackLocatorService.ts#L97-L260)

### 错误分类与用户动作
| 错误码 | 发生阶段 | 推荐用户动作 |
|---|---|---|
| `E_LOCAL_CORRUPT` | 作品或集号索引缺失 | 重新扫描目录 |
| `E_ROOT_UNAVAILABLE` | root 已移除或 `resolvePlayableUri` 找不到 documentId | 重新授权或重新选择目录 |
| `E_PERMISSION_REQUIRED` | 持久授权被系统撤销 | 打开设置页重新授权该目录 |
| `E_INVALID_INPUT` | 用只有 taskId 的 locator 调 `toPlaybackSource` | 改调 `resolve()` |

### 维护纪律
- 新的“版本评分维度”应加进 `pickDefaultVersion` 的排序表达式，而不是新建另一套选择函数；
- `toPlaybackSource` 是一个纯降维函数，不应引入磁盘访问或播放器调用；
- `resolution` 只能来自 `readReleaseMarks`，不要根据体积推测分辨率；
- `localStorage` 只写 KV，不复制任何媒体产物。

**章节来源**   
- [src/services/playbackLocatorService.ts:1-355](file://src/services/playbackLocatorService.ts#L1-L355)

## 爬虫崩溃归因与隔离契约

本节针对 #89 的变更更新 Spider 插件的崩溃处理契约。

### 背景
当某个 TVBox jar 缺少宿主所需的依赖（如 `com.google.zxing.EncodeHintType`）时，Jar 内部会 post 到 main Looper 的回调中直接 `FATAL` 杀死进程。由于它可能没有进入当前“在途”哨兵集，之前的实现只能靠最新哨兵推断凶手，容易出现“漏罚真凶、误罚另一 jar”的问题。本次改进引入 `SpiderCrashAttribution` 三档证据机制，同时在 `build.gradle` 内联引入 `com.google.zxing:core:3.5.3`。

### 三个证据档位

| 档位 | evidence 值 | 触发条件 | 处置 |
|---|---|---|---|
| `fatal-dex-path` | 异常链第 6 层之内出现 `spider-jars/<32 位十六进制>.jar` | 能确定产生崩溃的具体 jar 文件 | `penalize=true`，`jarQuarantine=true`，使用签名里的 `jarMd5` 做整 jar 隔离 |
| `fatal-thread` | 没有 dex path，但死亡线程 pid/threadId 与某个在途爬虫哨兵相同 | 因果可限定到实际崩溃的那根爬虫线程 | `penalize=true`，`jarQuarantine=false`，沿用既有档位但不按整 jar 隔离 |
| `legacy` | 没有 `spider.fatal` 章 | 未捕获的 FATAL 尚未写章，或是 native 直接杀进程、来不及落盘 | 保持旧行为：`penalize=true`，取 `unclearedDesc` 最新的哨兵，`jarQuarantine=false` |
| `fatal-unattributed` | 有章且栈含构件代码，但找不到 dex path 也没有匹配的 in-flight 哨兵 | 证据不足 | `penalize=false`，**只留证据不处置**，防止“拿最近的好源顶罪” |

`Outcome.sentinel` 始终是有章时优先用章哨兵，否则回退到最新的未清除哨兵；`Evidence` 字段通过日志和测试共同约束可读语义。

### 命名空间陷阱
- `SpiderPlugin.ensureJarFile` 以 `md5(下载 URL)` 作为 `spider-jars/<hash>.jar` 的文件名；
- `SpiderPlugin.loadSpider` 以 `md5(文件内容)` 计算 `jarMd5`，后者才是 `crash_history` 和 `CrashSentinel.quarantineJar` 使用的隔离签名命名空间；
- 二者通常不相等，因此不能直接用异常链里的文件名 hash 做隔离；
- 写入“章”时由 `MainApplication.writeFatalStamp` 调用 `SpiderPlugin.md5OfFile(jar)`，先把文件内容 hash 写入 `stamp.jarMd5`，`SpiderCrashAttribution.resolve` 只消费这个已经换算好的字段。

`resolve` 的主要判定顺序为：**先搜 `action == spider.fatal` 的章 → 若章含 `jarMd5` 则 `fatal-dex-path` → 否则按 pid+threadId 在同进程爬虫哨兵中找最接近的匹配 → 最后退为 `fatal-unattributed`**。

### `MainApplication` 中的 FATAL 章写入
`MainApplication` 在 FATAL 路径调用 `writeFatalStamp(throwable)`，步骤如下：
1. 调用 `SpiderCrashAttribution.missingClass(...)` 提取缺类名；
2. 调用 `SpiderCrashAttribution.messageJarFileHash(...)` 提取文件名 hash；
3. 若找到 `spider-jars/<hash>.jar`，再用 `SpiderPlugin.md5OfFile(jar)` 计算内容 md5；
4. 组装字段 `action=spider.fatal`、`jarMd5`、`jarFileHash`、`missingClass`、`pid`、`threadId` 等；
5. 写入 `CrashSentinel.begin(FATAL_ACTION, details)`，并记录 `CrashExit` 警告日志。

### 集成关系

```mermaid
flowchart TD
  Fatal["FATAL 未捕获异常"] --> Stamp["MainApplication.writeFatalStamp()"]
  Stamp --> Missing["SpiderCrashAttribution.missingClass()"]
  Stamp --> FileHash["SpiderCrashAttribution.messageJarFileHash()"]
  FileHash --> JarMd5["SpiderPlugin.md5OfFile()<br/>jarMd5 = md5(文件内容)"]
  Stamp --> Sentinel["CrashSentinel.begin(spider.fatal)"]
  Next["下次应用启动"] --> Read["CrashSentinel.readUnclearedAll()"]
  Read --> Resolve["SpiderCrashAttribution.resolve()"]
  Resolve --> Decision{"evidence 档位"}
  Decision -->|fatal-dex-path| Quarantine["quarantineJar(jarMd5)<br/>整 jar 隔离 7 天"]
  Decision -->|fatal-thread| Penalty["按既有档位冷却 api/jar"]
  Decision -->|fatal-unattributed| Keep["只保留 chlog，不做处罚"]
  Decision -->|legacy| Legacy["按最新哨兵继续旧行为"]
```

**图表来源**   
- [android/app/src/main/java/com/qoder/cinema/MainApplication.java:626-653](file://android/app/src/main/java/com/qoder/cinema/MainApplication.java#L626-L653)
- [android/app/src/main/java/com/qoder/cinema/SpiderCrashAttribution.java:86-125](file://android/app/src/main/java/com/qoder/cinema/SpiderCrashAttribution.java#L86-L125)
- [android/app/src/main/java/com/qoder/cinema/SpiderCrashAttribution.java:140-196](file://android/app/src/main/java/com/qoder/cinema/SpiderCrashAttribution.java#L140-L196)

### build.gradle 依赖契约
`android/app/build.gradle` 已内联引入：
- `com.squareup.okhttp3:okhttp:4.9.3`
- `com.google.code.gson:gson:2.10.1`
- `org.slf4j:slf4j-android:1.7.36`
- `com.google.zxing:core:3.5.3`（#89）
- `wang.harlon.quickjs:wrapper-android:3.2.3`
- `org.jsoup:jsoup:1.18.3`
- `androidx.media3:*` 系列
- `com.iqiyi.xcrash:xcrash-android-lib:3.1.0`

zxing 由 SpiderPlugin 的 parent ClassLoader（`SpiderPlugin.loadSpider` 处的宿主页）共享。新增 jar 如果依赖新符号，应按同样方式加入 Gradle，而不能让它在运行时因 `NoClassDefFoundError` 直接打死进程。

### 测试覆盖
`SpiderCrashAttributionTest` 覆盖了以下行为：
- `messageJarFileHash` 能从 `Didn't find class ... on path: DexPathList[[zip file ".../spider-jars/a7fff367....jar"]]` 提取 `a7fff367...`；
- `missingClass` 同时识别 ART `Failed resolution of: L...;` 与 `Didn't find class "..."` 两种格式；
- `stackNamesJarCode` 能区分 `com.github.catvod.*` 构件帧和 Host/UI 框架帧；
- `jarFileHashInText` 要求 32 位十六进制 + `.jar`，且不会把 `base.apk`、`.zip`、31 位截断串误判为构件；
- `resolve(stampWithContentMd5)` 得到 `fatal-dex-path`、`penalize=true`、`jarQuarantine=true`；
- `resolve(fatal-thread)` 按同一 pid+threadId 的新est in-flight 哨兵处罚，但不是整 jar 隔离；
- `resolve(fatal-unattributed)` 不处罚；
- 不同 pid 残留哨兵不算本次现场；
- 同一死亡线程上有多个哨兵时取 newest。

这些用例表明：改动 `resolve` 判定时必须同步改测试；“罚错一个源的代价远高于漏罚一个坏构件”，因此 `fatal-unattributed` 必须保守地保持 `penalize=false`。

### 调用影响与维护建议
- 对调用方而言，Spider 插件本身不保证每次 FATAL 都产生隔离；`MainApplication.checkLastExit` 只在下次启动按归档哨兵做处置。
- 新增 spider 报错信息时，应优先确认日志中是否包含 `spider-jars/<hash>.jar`、`Missing class`、pid 和 threadId，否则归因会退到 `legacy` 或 `fatal-unattributed`。
- 不要把 `jarMd5` 和 jar 文件名 hash 互换使用；只有 `md5(文件内容)` 可用于 `crash_history` 键、`spiderBlockReason` 和 `quarantineJar`。
- 如果某个 jar 确实需要全局隔离，应确保 `writeFatalStamp` 能读出其内容 md5；否则只能回退到现有 api/jar 粒度计数。

**章节来源**   
- [android/app/src/main/java/com/qoder/cinema/SpiderCrashAttribution.java:1-200](file://android/app/src/main/java/com/qoder/cinema/SpiderCrashAttribution.java#L1-L200)
- [android/app/src/test/java/com/qoder/cinema/SpiderCrashAttributionTest.java:1-200](file://android/app/src/test/java/com/qoder/cinema/SpiderCrashAttributionTest.java#L1-L200)
- [android/app/src/main/java/com/qoder/cinema/MainApplication.java:605-653](file://android/app/src/main/java/com/qoder/cinema/MainApplication.java#L605-L653)
- [android/app/build.gradle:1-199](file://android/app/build.gradle#L1-L199)

## 依赖关系分析

```mermaid
graph LR
  A["DownloadService/Queue/Engine"] --> DP["native.downloadPlugin"]
  B["SpiderAdapter"] --> DR["native.drpyPlugin"]
  B --> SN["native.snifferPlugin"]
  B --> SP["SpiderPlugin"]
  C["downloadSink / 诊断"] --> MT["native.mediaToolPlugin"]
  D["网盘相关 store/view"] --> ND["native.netdiskPlugin"]
  E["NativeEngine/PlayerController"] --> EX["native.exoPlayerPlugin"]
  F["playbackLocatorService.PL-01"] --> LFS["native.localFs → LocalRootsPlugin"]

  DP -.->|"task.progress/completed/error"| A
  DR -.->|"json + logs"| B
  SN -.->|"直链 URL 或 null"| B
  SP -.->|"CRASH/FATAL 哨兵 + blockReason"| B
  ND -.->|"cookie、Token 与登录结果"| D
  EX -.->|"exostate events"| E
  LFS -.->|"content:// SAF URI"| F
```

**图表来源**   
- [src/services/downloadEngine.ts:309-444](file://src/services/downloadEngine.ts#L309-L444)
- [src/sources/spider/SpiderAdapter.ts:900-979](file://src/sources/spider/SpiderAdapter.ts#L900-L979)
- [src/native/snifferPlugin.ts:33-51](file://src/native/snifferPlugin.ts#L33-L51)
- [src/native/mediaToolPlugin.ts:100-120](file://src/native/mediaToolPlugin.ts#L100-L120)
- [src/native/netdiskPlugin.ts:21-96](file://src/native/netdiskPlugin.ts#L21-L96)
- [src/player/NativeEngine.ts:329-380](file://src/player/NativeEngine.ts#L329-L380)
- [src/native/localFs.ts:414-425](file://src/native/localFs.ts#L414-L425)

**章节来源**   
- [src/services/downloadEngine.ts:309-444](file://src/services/downloadEngine.ts#L309-L444)
- [src/sources/spider/SpiderAdapter.ts:252-279](file://src/sources/spider/SpiderAdapter.ts#L252-L279)
- [src/player/NativeEngine.ts:1-30](file://src/player/NativeEngine.ts#L1-L30)

## 性能考虑
- 下载引擎为原生与 JS 两条路径分别节流持久化：原生路径约每秒一次；JS 路径使用 `DOWNLOAD_PROGRESS_PERSIST_MS`；
- 原生路径在下载开始前应用一次令牌桶限速，避免 JS 和原生限速叠加；
- 嗅探插件默认 15 秒超时，应避免同时嗅探大量 `jx` 链接；
- MediaTool 转封装进度去抖至最多每秒两次；
- ExoPlayer 状态回调密集，应合并 UI 刷新，避免每帧更新造成重绘压力；
- `sampleFrameLuma` 只取局部亮度矩阵，不传 base64 图片，但仍需限制行列数和采集频率；
- 网盘 `storage` JSON 的凭据提取使用最大深度 6 层遍历，防止深嵌套 JSON 造成解析开销；
- Spider 插件使用 core/max=8、队列 32 的线程池，排队等待上限 30s，最长加载/调用 75s/30s，避免桥线程被长阻塞爬虫任务拖死；
- `LocalRootsPlugin` 单次桥调用列举上限 `MAX_CHILD_LIMIT = 5000`，`listChildren` 默认页大小 `DEFAULT_CHILD_LIMIT = 2000`，`LOCAL_ROOT_PROBE_LIMIT` 默认 200，都是为避免 WebView JSON 解析同步阻塞；
- `resolvePlayableUri` 不读取文件内容，仅通过 `ContentResolver.getType` 与文档列读取 size，避免在定位阶段触达大文件 I/O。

## 故障排查

### WebView console 调试技巧
1. **观察插件初始化**：
   - 在开发构建的 WebView 控制台查看 logger 输出；
   - 对 `isNativeDownloadAvailable()`、`isDrpyAvailable()`、`isMediaToolAvailable()`、`getExoPlayerStatus()` 的结果进行检查；
   - 对网盘登录，关注 `loginWebView` 返回的 `success`、`verified`、`nickname`、`memberType`、`note`；
   - 对 `LocalRoots.resolvePlayableUri`，注意是否抛出 `E_PERMISSION_REQUIRED:native_bridge_missing`（桥缺失）或 `E_ROOT_UNAVAILABLE:empty_playable_uri`（原生返回空 URI）。
2. **下载任务**：
   - 在 Console 中关注 `downloads:changed` 事件；
   - 确认 `tryNativeDownload` 最终 resolve true/false 的原因；
3. **DRPY 规则**：
   - 查看 `DrpyInvokeResult.logs`；
   - 如果 json 为空且 logs 有 DOM/req 报错，优先检查规则源和镜像地址；
4. **Spider jar**：
   - 关注 `SpiderExitLedger` 输出的 queue/exec/startedAt；
   - 搜索 `spider.load`、`spider.proxy:*`、`spider.invoke:*`；
   - 对 jar 加载失败，看 `description` 中是否包含 `NoClassDefFoundError`、`LinkageError`、`OutOfMemoryError`、`ClassNotFoundException`。
5. **ExoPlayer**：
   - 关注 `exostate` 事件中的 `surfaceValid`、`audioOnly`、`visible`、`reason`；
   - 若一直 buffering，比较 `positionMs`、`durationMs` 与丢帧数。
6. **本地目录**：
   - 关注 `LocalRoots` 日志中的 `local root granted`、`resolvePlayableUri denied`、`resolvePlayableUri failed`；
   - 若一直报 `E_PERMISSION_REQUIRED`，确认系统侧仍存在该 tree 的 `READ_URI_PERMISSION`；
   - 若报 `E_ROOT_UNAVAILABLE`，优先检查目录是否被用户从系统中移除，再检查 `relativePath` 能否被解析成 `documentId`。

### Android logcat 调试
- 过滤器建议包含应用包名及标签，重点关注：
  - `Failed to start native download`；
  - `Native download failed, falling back to JS`；
  - `Drpy 插件不可用`；
  - `MediaTool.* 不可用`；
  - `ExoPlayer .* 不可用/失败`；
  - Spider 的 `爬虫load 超时`、`爬虫invoke 超时`、`爬虫排队超时`、`爬虫失败`、`spider quarantine`；
  - `CrashExit` 中的 `fatal stamp: jarMd5=`、`jarFileHash=`、`missingClass=`；
  - 网盘相关的“未登录或登录已失效”“未检测到登录 Token”“不支持的网盘平台”等提示；
  - `LocalRoots.resolvePlayableUri` 开头的 Permission/Unavailable 行；
- 如果使用 gradle 测试，可在真机连接后用 `adb shell ps` 查找 app 进程，再用 `logcat -s <tag>` 过滤。

### Unit Tests 与 Mock
- 下载方面可重点覆盖：
  - native fallback 分支；
  - `416` 和 Range 不支持；
  - Web 端 1GB 配额拒绝；
  - 取消 vs 暂停语义差异；
  - 参考测试：`tests/unit/nativeDownloadPluginProxy.spec.ts`、`tests/unit/nativeDownloadPlugin.spec.ts`、`tests/unit/downloadEngine.spec.ts`。
- 播放器方面：
  - `tests/unit/exoPlayerPlugin.spec.ts` 可用于验证状态和桥接；
  - `tests/unit/nativeEngine*.spec.ts` 可验证 NativeEngine 在原生与非原生环境的分流。
- 网盘方面：
  - 应验证 `platform` alias（`cloud123`、`cloud189`、`aliyun`、`alipan`）；
  - 应验证 `verified=false` 的平台不会显示成“登录成功”；
  - 应验证 `xunlei`/`guangya` 的 deviceid 回退行为与 `aliyun.txt`/`cloud123.txt` 的 TVBox 兼容字段。
- LocalRoots SAF 桥方面：
  - 应验证 `bridgeAvailable()` 为 false 时抛出 `E_PERMISSION_REQUIRED:native_bridge_missing`；
  - 应验证 `result.uri` 为空时抛出 `E_ROOT_UNAVAILABLE:empty_playable_uri`；
  - 应验证 `scheme` 恒为 `content`，即使 `mimeType` 为 null；
  - 应在桩中覆盖 `PERMISSION_DENIED` 和 `OTHER` 两条 reject 分支。
- Spider 崩溃归因：
  - 优先跑 `SpiderCrashAttributionTest`；
  - 新增异常链或判定分支时必须同步覆盖“误判为 32 位 hash”“基座 apk 路径”“不同 pid 残留”“同一死亡线程多个哨兵”四类边缘输入；
  - 确认 `fatal-unattributed` 始终返回 `penalize=false`。

### 代理与网络暴露面
- DRPY 规则可能发起任意请求，应结合超时、并发与来源白名单；
- Spider jar 内的 HTTP 会经由本地 proxy，需要确保 `ensureAlive` 周期合理且不被滥用；
- 嗅探插件加载解析页前应限制协议；
- 网盘 cookie 与 Token 仅在原生 WebView 中使用，不建议反射到 Web 页面；
- `NetdiskAuthService` 直接调用各网盘开放 API，应视为后端服务暴露面的延伸，严格监控错误码和网络异常；
- 本地代理和服务端口必须最小化暴露面，避免把用户数据暴露给其他应用；
- `LocalRootsPlugin` 的方法只接受已通过 SAF 授权验证的 tree，不要把它改成接受任意 `content://` 地址；
- `resolvePlayableUri` 的 `relativePath` 不应允许 `..` 或绝对路径逃逸 tree。

**章节来源**   
- [src/services/downloadEngine.ts:86-143](file://src/services/downloadEngine.ts#L86-L143)
- [src/services/downloadEngine.ts:309-444](file://src/services/downloadEngine.ts#L309-L444)
- [src/native/drpyPlugin.ts:50-58](file://src/native/drpyPlugin.ts#L50-L58)
- [src/native/snifferPlugin.ts:33-51](file://src/native/snifferPlugin.ts#L33-L51)
- [src/native/exoPlayerPlugin.ts:206-235](file://src/native/exoPlayerPlugin.ts#L206-L235)
- [android/app/src/main/java/com/qoder/cinema/NetdiskAuthService.java:59-108](file://android/app/src/main/java/com/qoder/cinema/NetdiskAuthService.java#L59-L108)
- [android/app/src/main/java/com/qoder/cinema/LocalRootsPlugin.java:612-645](file://android/app/src/main/java/com/qoder/cinema/LocalRootsPlugin.java#L612-L645)

## 结论
这八个 Capacitor 插件构成该项目的“前端可控、原生可靠”的执行底座：
- 下载插件负责高性能 IO 与断点续传；
- DRPY 插件把 JS 规则执行下沉到 Android QuickJS；
- Spider 插件把 TVBox jar 爬虫运行时下沉到 `DexClassLoader`，并通过 `SpiderExitLedger`、`CrashSentinel` 与 `MainApplication.writeFatalStamp` + `SpiderCrashAttribution` 建立从 FATAL 现场到下次启动隔离的闭环；
- 嗅探插件桥接复杂解析页到真实媒体地址；
- MediaTool 插件提供转封装、检测与诊断；
- 网盘插件统一管理夸克、UC、123、天翼、阿里、百度、迅雷、光雅八家网盘的登录态，并通过 `NetdiskPlatform`、`NetdiskAuthService`、`NetdiskCredentials` 形成清晰的注册、认证、凭据写入三层；
- ExoPlayer 插件桥接 Media3 surface 播放状态；
- 本地目录 SAF 桥以 `LocalRootsPlugin.resolvePlayableUri` 完成 SAF tree → `content://` 文档 URI 的安全拼接，并只读 MIME 与 size 作为可播线索，由 PL-01 `playbackLocatorService` 把结果归并为 `android_saf`/`app_file`/`web_handle` 三种 `PlaybackLocator`。

维护这些插件时最重要的原则是：**前端负责可观测性与降级，原生负责能力、资源与崩溃归因**。任何新增参数都应先定义 TypeScript 接口，再通过 unit test 验证错误分支和兼容行为，最后通过 logcat 与真机回放端到端确认；新增网盘平台时还应特别验证别名归一化、`matchesAutoSuccess`、`verified` 语义与 TVBox 兼容 Token 文件结构；新增 jar 依赖时应先在 `build.gradle` 声明，避免再次由 `NoClassDefFoundError` 在 main Looper 回调中打死进程；新增 SAF 桥方法时应坚持“只读元信息、不读正文、区分权限与目录不可用两类错误”的口径，并确保前端能分别给出“重新授权”和“重新选择目录”的用户动作。