# 视频引擎链：VideoEngine / HlsEngine / NativeEngine

<cite>

**本文引用的文件**
- [VideoEngine.ts](file://src/player/VideoEngine.ts)
- [HlsEngine.ts](file://src/player/HlsEngine.ts)
- [NativeEngine.ts](file://src/player/NativeEngine.ts)
- [exoPlayerPlugin.ts](file://src/native/exoPlayerPlugin.ts)
- [sourceGuard.ts](file://src/player/sourceGuard.ts)
- [types.ts](file://src/player/types.ts)
- [PlayerController.ts](file://src/player/PlayerController.ts)
- [usePlaybackSession.ts](file://src/composables/usePlaybackSession.ts)
- [usePlayerDiagnostics.ts](file://src/composables/usePlayerDiagnostics.ts)
- [usePlayerTracks.ts](file://src/composables/usePlayerTracks.ts)
- [playerTracks.spec.ts](file://tests/composables/playerTracks.spec.ts)
- [LocalProxyPlugin.java](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java)
- [UpstreamBreaker.java](file://android/app/src/main/java/com/qoder/cinema/UpstreamBreaker.java)
- [engineChainLogging.spec.ts](file://tests/player/engineChainLogging.spec.ts)
- [videoEngineResumeSeek.spec.ts](file://tests/player/videoEngineResumeSeek.spec.ts)
- [PlayerView.vue](file://src/views/PlayerView.vue)

</cite>

## 目录

1. [引言](#引言)
2. [工程定位与整体结构](#工程定位与整体结构)
3. [核心引擎接口与能力](#核心引擎接口与能力)
4. [体系结构总览](#体系结构总览)
5. [决策权归属：B3 重构后的三层职责](#决策权归属b3-重构后的三层职责)
6. [VideoEngine：HTMLVideoElement 封装](#videoenginehtmlvideoelement-封装)
7. [HlsEngine：HLS/MPEG-DASH 分片播放与懒初始化](#hlsmpeg-dash-分片播放与懒初始化)
8. [NativeEngine：ExoPlayer 原生桥接与失败归因](#nativeengineexoplayer-原生桥接与失败归因)
9. [SourceGuard：DASH/DRM 兼容性检测](#sourceguarddasm-drm-兼容性检测)
10. [播放器控制器与进度回调机制](#播放器控制器与进度回调机制)
11. [选集切换、失败自动换线与手动回退](#选集切换失败自动换线与手动回退)
12. [音轨域与字幕域各自的偏好闸门](#音轨域与字幕域各自的偏好闸门)
13. [引擎切换的帧余量（P0-1③）](#引擎切换的帧余量p0-13)
14. [本地代理上游超时、请求头防护与时短熔断](#本地代理上游超时请求头防护与时短熔断)
15. [依赖关系与耦合分析](#依赖关系与耦合分析)
16. [性能特征与调优点](#性能特征与调优点)
17. [常见异常与排错指南](#常见异常与排错指南)
18. [扩展与最佳实践](#扩展与最佳实践)
19. [结论](#结论)

## 引言

本项目中的“视频引擎链”是一个由三个可插拔播放器后端组成的系统：

- **VideoEngine**：直接封装浏览器原生 `HTMLVideoElement`，承担普通直链媒体、WebVTT、基础缓冲和首帧黑屏检测；它同时负责续播 seek 在时长未知时的挂起与补落。
- **HlsEngine**：在 Web 环境下通过 `hls.js` 处理 HLS 清单与分片；它内部持有 `VideoEngine`，自身不承担浏览器底层解码。
- **NativeEngine**：面向 Android 的 ExoPlayer（Media3）表面模式桥接层，把 Java/Kotlin 侧的 `ready/buffering/ended/error/qualities/tracks/surface` 状态同步到 JavaScript 播放器。

这三者均实现统一的 `PlayableEngine` 接口，由播放器控制器根据环境、格式和设置动态选择，并在失败时按策略回退或提示不可用原因。

Android 上的 HLS 媒体、密钥和部分分片通常经过 `LocalProxyPlugin`。它在响应阶段记录主机、路径、Range、上游耗时以及在时间窗口内重复出现的次数；JS 端再把它解析成结构化 `httpStatus`，从而区分 `E_SOURCE_UNAVAILABLE`、`E_HTTP_401` 与 `E_HTTP_403`，并让 `FAILOVER_*` 日志反映地址刷新前后的后续结果。P2-6 在此基础上补充三项变更：**读超时拆出独立的请求头预算**，避免预连接或半开连接长期占用 4~8 个线程的 proxy-io 池；**`readRequest` 使用 BufferedInputStream 一次性读取请求行与头部**，加入 8KB 单行上限与 200 行上限，畸形首行返回 400、过长返回 431，并在 finally 中恢复 READ_TIMEOUT_MS；**新增按上游主机的 UpstreamBreaker**：60s 内同一主机失败满 3 次即进入 break，期间该主机立即 503，到期自动放行并清零计数，一次 2xx 响应会提前 clear 解除。

**本节来源**
- [types.ts:105-186](file://src/player/types.ts#L105-L186)
- [PlayerController.ts:1-50](file://src/player/PlayerController.ts#L1-L50)
- [usePlaybackSession.ts:1-30](file://src/composables/usePlaybackSession.ts#L1-L30)
- [usePlayerTracks.ts:1-30](file://src/composables/usePlayerTracks.ts#L1-L30)
- [LocalProxyPlugin.java:1-140](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L1-L140)
- [UpstreamBreaker.java:1-108](file://android/app/src/main/java/com/qoder/cinema/UpstreamBreaker.java#L1-L108)

## 工程定位与整体结构

从仓库目录看，播放相关代码集中在两个区域：

| 目录 | 职责 |
| --- | --- |
| `src/player/*` | 播放器内核与 UI 控制逻辑：VideoEngine、HlsEngine、NativeEngine、PlayerController、SourceGuard、类型契约 |
| `src/native/exoPlayerPlugin.ts` | Capacitor 插件代理，仅定义 JS 侧对 ExoPlayer 方法的调用类型和监听器签名 |
| `android/app/src/...` | Android 原生 `ExoPlayerPlugin.java`（未在任务范围中展开，但构成 NativeEngine 的真实后端）以及带 Referer/UA 注入、非 2xx 上游状态码、超时与熔断记录的 `LocalProxyPlugin.java` |
| `src/composables/usePlaybackSession.ts` | B3 搬入后负责选集、换线、换源、起播失败兜底、手动回滚与错误面板派生态的生命周期 |
| `src/composables/usePlayerDiagnostics.ts` | 引擎选定/回退、诊断导出、播放迹线写入等页面级观测 |
| `src/composables/usePlayerTracks.ts` | 内嵌轨道的镜像、订阅生命周期、每轮加载的应用闸门、偏好落盘与入口分流 |
| `docs/*.md`、`tests/player/*.spec.ts`、`tests/composables/playerTracks.spec.ts` | 方案、契约与测试用例，用于理解行为约定 |

```mermaid
graph TB
    View["视图层<br/>PlayerView"] --> Playback["起播兜底链路<br/>usePlaybackSession"]
    View --> PlayerCtrl["播放器控制器<br/>PlayerController"]
    View --> Diagnostics["诊断与播放迹线<br/>usePlayerDiagnostics"]
    View --> Tracks["音轨 / 字幕域<br/>usePlayerTracks"]
    PlayerCtrl --> Guard["源前置守卫\nsourceGuard.ts"]
    PlayerCtrl --> Video["HTML 引擎\nVideoEngine"]
    PlayerCtrl --> Hls["HLS 引擎\nHlsEngine"]
    PlayerCtrl --> Native["原生引擎\nNativeEngine"]
    Hls --> Video
    Native --> Exo["ExoPlayer 插件代理\nexoPlayerPlugin.ts"]
    Playback -.-> PlayerCtrl : "getter 引用 controller()"
    Tracks -.-> PlayerCtrl : "controller() + onEmbeddedTracksChange"
    Video -.-> Element["HTMLVideoElement"]
    Exo -.-> Android["Android 原生层\nExoPlayer Plugin"]
    LocalProxy["LocalProxyPlugin\n非 2xx 日志、短时熔断"] -.-> Native
    PlayerCtrl -.-> Progress["进度汇报\nProgressReporter"]
    PlayerCtrl -.-> Handoff["waitForEngineHandoff()"]
```

**图示来源**
- [PlayerController.ts:100-160](file://src/player/PlayerController.ts#L100-L160)
- [PlayerController.ts:165-190](file://src/player/PlayerController.ts#L165-L190)
- [PlayerController.ts:740-770](file://src/player/PlayerController.ts#L740-L770)
- [PlayerController.ts:870-900](file://src/player/PlayerController.ts#L870-L900)
- [HlsEngine.ts:70-170](file://src/player/HlsEngine.ts#L70-L170)
- [NativeEngine.ts:200-280](file://src/player/NativeEngine.ts#L200-L280)
- [exoPlayerPlugin.ts:120-235](file://src/native/exoPlayerPlugin.ts#L120-L235)
- [LocalProxyPlugin.java:200-814](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L200-L814)
- [UpstreamBreaker.java:1-108](file://android/app/src/main/java/com/qoder/cinema/UpstreamBreaker.java#L1-L108)
- [usePlaybackSession.ts:1-30](file://src/composables/usePlaybackSession.ts#L1-L30)
- [usePlayerDiagnostics.ts:63-78](file://src/composables/usePlayerDiagnostics.ts#L63-L78)
- [usePlayerTracks.ts:1-30](file://src/composables/usePlayerTracks.ts#L1-L30)

**本节来源**
- [PlayerController.ts:1-50](file://src/player/PlayerController.ts#L1-L50)
- [types.ts:105-186](file://src/player/types.ts#L105-L186)

## 核心引擎接口与能力

所有引擎都通过 `PlayableEngine` 暴露统一能力：挂载容器、加载媒体、播放控制、位置查询、缓冲查询、多清晰度切换、画面缩放和销毁。此外，每个引擎都声明了 `EngineCapabilities`，包含：

- `kind`：`'video'` 表示直链 `<video>`，`'hls'` 表示列表式或原生流式引擎。
- `supportsHeaders`：是否允许在加载阶段注入请求头。`VideoEngine` 当前不支持注入，`HlsEngine` 与 `NativeEngine` 支持。

```mermaid
classDiagram
    class EngineCapabilities {
        +string kind
        +boolean supportsHeaders
    }
    class PlayableEngine {
        +capabilities: EngineCapabilities
        +attach(container)
        +load(source, headers) Promise~void~
        +play() Promise~void~
        +pause() void
        +seek(sec) void
        +setRate(rate) void
        +setVolume(volume) void
        +getCurrentTime() number
        +getDuration() number
        +getBuffered() number
        +getFrameStats() any
        +sampleFrameLuma() any
        +canObserveFirstFrame() boolean
        +setQuality(quality) void
        +getQualities() string[]
        +setResizeMode(mode) void
        +destroy() any
    }
    class VideoEngine
    class HlsEngine
    class NativeEngine

    PlayableEngine <|.. VideoEngine
    PlayableEngine <|.. HlsEngine
    PlayableEngine <|.. NativeEngine
```

**图示来源**
- [types.ts:105-186](file://src/player/types.ts#L105-L186)

**本节来源**
- [types.ts:105-186](file://src/player/types.ts#L105-L186)

## 体系结构总览

播放器加载一条新线路时，大致经历以下路径：

1. `PlayerController` 解析传入的 `PlaybackSource`。
2. 对 `source.url` 执行 `assertSourceSupported` 或 `scanManifestForDrm`，拒绝 DASH、网页播放页或受保护内容。
3. 选择具体引擎：
   - 若优先使用实验性原生引擎且原生可用 → `NativeEngine`。
   - 若是 `.m3u8` 且在非 Safari/桌面原生 HLS 环境下 → `HlsEngine`。
   - 其他普通 mp4/mkv/webm/直链 → `VideoEngine`。
4. 控制器负责进度采样、时间更新、黑屏判定、网络重试、原生降级通知、字幕、全屏、画中画等跨引擎行为。

```mermaid
sequenceDiagram
    participant View as "页面"
    participant Ctl as "PlayerController"
    participant Guard as "sourceGuard"
    participant Eng as "选中的引擎"

    View->>Ctl: 触发 load(playback, preferNativeEngine?)
    Ctl->>Guard: assertSourceSupported(url, manifest?)
    Guard-->>Ctl: null 或 AppError
    alt DRM 预检
      Ctl->>Guard: scanManifestForDrm(url)
      Guard-->>Ctl: drm 证据或空
    end
    alt 原生优先且可用
      Ctl->>Eng: new NativeEngine()
    else m3u8 需要 hls.js
      Ctl->>Eng: new HlsEngine()
    else 其它直链
      Ctl->>Eng: new VideoEngine()
    end
    Eng->>Eng: attach(container)
    Ctl->>Eng: load(source)
    Eng-->>Ctl: onLoadedMetadata / onError
```

**图示来源**
- [PlayerController.ts:200-420](file://src/player/PlayerController.ts#L200-L420)
- [sourceGuard.ts:200-270](file://src/player/sourceGuard.ts#L200-L270)

## 决策权归属：B3 重構后的三层职责

### B3 重构前后的差异

这次是纯搬迁：`commit 7392a25c26ae` 把播放页最复杂的“谁来决定下一跳”拆成 composable，但没有改变失败的判定口径，也没有改写 `failoverSession` 的模块边界。真正变化的只是这些代码应该从哪里读。

| 关注点 | B3 之前（旧版本） | B3 之后（当前实现） |
| --- | --- | --- |
| 选集、换线、换源的状态机 | 放在 `PlayerView.vue` 内 | `usePlaybackSession` 的 `PlaybackSession` 接口 |
| 起播失败自动换线 → 换源 | 视图里的 try/catch 分支 | `runFailover(error, origin)` |
| 用户手动切换失败的回滚 | 视图局部变量 | `switchLine(targetLineId, { auto })` |
| 自动链不得回滚原失败线路 | 条件分支写在一起 | `opts.auto ? 不回滚 : 恢复前一线路+原剧集` |
| 会话额度与 deadline | 视图实例 ref | `failoverSession` 模块级；这里只持句柄 |
| “已经试过原生”的判断 | 控制器字段 | 控制器保留 `nativeAttemptedInLastChain`，交给 View 决定是否给「用原生引擎重试」入口 |
| 引擎选定/回退的日志记录 | 控制器自己写 trace | `usePlayerDiagnostics` 监听 `player.engineKind` 变更 |

### 为什么引擎选择不能只写在控制器里

`PlayerController.load()` 确实仍是引擎装配的地方——它递增 `loadSeq`、清理上一轮定时器、选择并挂载引擎、做续播 seek、设置音量和画面比例。但它不再承担“这一条线路失败后该换哪条线路、何时放弃、如何写诊断”。原因是：

1. **路由重建会丢失视图局部状态。** 项目会在换线和换源期间通过 `App.vue` 修改 `PlayerView` 的 key，使组件树重建。过去预算记在实例 ref 上，重建即归零，真机表现就是集号来回跳、线路一直自动切到全部失效。
2. **兜底链需要跨 await 检查页面是否还活着。** `pageAlive()` 与 `pageAbort` 必须由视图生命周期决定；composable 每跨一次 `await` 都要重问一次，否则会改已卸载页面的路由。
3. **错误面板派生态不是播放器内核的事。** 是否显示“健康自检”“从第 1 集播放”“重新下载”“用原生引擎重试”，取决于当前 `mediaId`、`lineIdParam`、当前集号和错误码分组。

因此现在的准确描述是：

> **`PlayerController` 拥有“本次加载中选择哪个引擎”的决策权；`usePlaybackSession` 拥有“本次播放会话可以换几条线路、什么时候换源、能否回到上一页或换整个源”的决策权；`usePlayerDiagnostics` 负责把引擎选定和回退记录为可导出的播放迹线。**

### 三者的调用关系

```mermaid
flowchart TD
    A["PlayerView.resolveAndLoad"] --> B["usePlaybackSession.noteFailoverLoad"]
    B --> C["library.resolvePlay + preparePlayback"]
    C --> D["PlayerController.load(opts)"]
    D --> E["attachEngine → 选择 NativeEngine / HlsEngine / VideoEngine"]
    E --> F{"加载成功？"}
    F -->|否| G["PlayerController.onError"]
    G --> H["PlayerView 捕获结构化错误"]
    H --> I["runFailover(shape, 'resolve')"]
    I --> J{"是否命中 FAILOVER_ERROR_CODES？"}
    J -->|否| K["仅显示错误面板"]
    J -->|是| L{"是否已有待跳转导航？"}
    L -->|是| M["跳过自动兜底"]
    L -->|否| N["beginLoadAttempt → armFailoverNavigation"]
    N --> O{"换 line 还是换 source？"}
    O -->|换 line| P["switchLine(targetLineId, {auto:true})"]
    O -->|换 source| Q["onSwitchSource 限制 5 个候选 + 12s 超时"]
    P --> R{"成功？"}
    R -->|否| S["auto=false 才回滚原线路与原集"]
    S --> T["会话继续，等待新的错误或 succeed"]
    R -->|是| U["进入正常播放态"]
```

**图示来源**
- [PlayerView.vue:1698-1732](file://src/views/PlayerView.vue#L1698-L1732)
- [PlayerView.vue:1856-1860](file://src/views/PlayerView.vue#L1856-L1860)
- [usePlaybackSession.ts:80-150](file://src/composables/usePlaybackSession.ts#L80-L150)
- [usePlaybackSession.ts:220-330](file://src/composables/usePlaybackSession.ts#L220-L330)

**本节来源**
- [PlayerController.ts:387-428](file://src/player/PlayerController.ts#L387-L428)
- [usePlaybackSession.ts:1-30](file://src/composables/usePlaybackSession.ts#L1-L30)
- [usePlaybackSession.ts:80-150](file://src/composables/usePlaybackSession.ts#L80-L150)
- [usePlayerDiagnostics.ts:63-78](file://src/composables/usePlayerDiagnostics.ts#L63-L78)
- [PlayerView.vue:2199-2224](file://src/views/PlayerView.vue#L2199-L2224)

## VideoEngine：HTMLVideoElement 封装

### 核心设计

`VideoEngine` 是 Web 端的最低层引擎。它在构造函数中创建 `HTMLVideoElement`，并启用移动端必需的 `playsinline`/`webkit-playsinline`；默认 `preload='metadata'`，隐藏控件，不显式设置跨域属性以优先保证兼容性。随后绑定 `loadedmetadata`、`error` 等基本事件，并在销毁时移除监听，避免内存泄漏。

构造期间会初始化一个 `pendingSeekSec: number | null` 私有字段，用于保存“当时找不到时长”的续播目标；同时初始化帧采样、`container`、监听器和销毁标记。`attached()` 只负责把 video 节点放进给定容器，不会重新挂载或重复 append。

```mermaid
flowchart TD
    Start["构造 VideoEngine"] --> CreateVideo["创建 HTMLVideoElement"]
    CreateVideo --> InitState["初始化 events、listeners、loading、firstFrameSent<br/>以及 pendingSeekSec = null"]
    InitState --> BindEvents["绑定 loadedmetadata 与 error"]
    BindEvents --> Load["调用 load(PlaybackSource)"]
    Load --> NewUrl["生成 URL 并把 pendingSeekSec 置空"]
    NewUrl --> AttachEvent["监听 once 的 loadedmetadata 与 error"]
    AttachEvent --> Resolve{"loadedmetadata 到达？"}
    Resolve -->|是| Done["Promise resolve"]
    Resolve -->|否| ErrorNode{"video.error 存在？"}
    ErrorNode -->|网络错误| NetworkErr["映射 E_NETWORK"]
    ErrorNode -->|解码错误| DecodeErr["映射 E_DECODE"]
    ErrorNode -->|格式不支持| UnsupportedErr["映射 E_UNSUPPORTED_FORMAT<br/>附带 reason=player_capability"]
    NetworkErr --> Reject["Promise reject"]
    DecodeErr --> Reject
    UnsupportedErr --> Reject
```

**图示来源**
- [VideoEngine.ts:24-45](file://src/player/VideoEngine.ts#L24-L45)
- [VideoEngine.ts:60-140](file://src/player/VideoEngine.ts#L60-L140)

### 续播 seek：长度未知时只记账，不到 1 秒不再硬拽

这是本次修订影响最深、也最容易误读的行为变化。旧实现会把 seek 目标强制夹进 `Math.min(sec, this.getDuration())`；当 `getDuration()` 返回 0 时，任何正数目标都会变成 0，最终表现为续播位置被丢弃，甚至让用户以为回放是从 00:00 开始。

修复后的流程如下：

1. `seek(sec)` 先读取 `this.getDuration()`。
2. 只有“真的拿到了有效时长”时才做上界裁剪；此时 `target = Math.min(Math.max(0, sec), duration)`。
3. 如果 `duration ≤ 0`，则 `target = Math.max(0, sec)`，不做上界压缩。
4. 无论走哪个分支，都把 `target` 存入 `this.pendingSeekSec`，然后立即调用 `flushPendingSeek()`。
5. `flushPendingSeek()` 会先判断：
   - `pendingSeekSec` 已经是 `null` 或者引擎已销毁 → 返回。
   - `video.duration > 0` 尚未成立 → 直接返回，不做任何 `currentTime` 赋值。
   - 已经执行过定位 → 先把字段置空，避免重复写入。
   - 当前位置距离目标不超过 1 秒 → 认为用户已经走到正确位置，不再强行拽回。
   - 否则写入 `v.currentTime = Math.min(target, v.duration)`。

这意味着：

- 续播位置不会因为“时长未上报”而压成 0。
- 首次定位发生在 `loadedmetadata` 或 `durationchange` 触发 `flushPendingSeek` 的时候。
- 用户已经播放过的位置不会在元数据准备好后被再次覆写。
- 越界值仍然会被 `Math.min(target, v.duration)` 限制在元素真实时长内。

测试集中六个场景分别覆盖了上述行为：**时长未知时 seek 不被夹成 0**、**`loadedmetadata` 到来后补上目标位置**、**`durationchange` 到来后补上目标位置**、**时长已知立即定位**、**越界仍被时长夹住**、**挂起只补一次**、**换源作废挂起**。其中前四个用 `duration` 与 `currentTime` getter/setter 复现了 WebView 在元数据阶段静默丢弃 `currentTime` 赋值的行为，从而验证“记账不丢目标”和“到期落地只一次”两条关键约束。

### 换源时清空挂起目标

`load()` 在生成 URL 之后、注册 `loadedmetadata` 之前把 `this.pendingSeekSec = null`。理由很明确：上一条流的 `duration`、起止时间与寻址范围都已经不再属于正在加载的新媒体；如果不清空，上一次换集的续播目标就可能在新流的首次元数据事件中落到错误的起点上。

这个分支位于 Promise 内部、实际 `video.src = url` 与 `video.load()` 之前，所以即使新链接立即 `loadedmetadata`，也不会继承旧的目标位置。

**本节来源**
- [VideoEngine.ts:24-45](file://src/player/VideoEngine.ts#L24-L45)
- [VideoEngine.ts:66-90](file://src/player/VideoEngine.ts#L66-L90)
- [VideoEngine.ts:91-142](file://src/player/VideoEngine.ts#L91-L142)
- [VideoEngine.ts:143-205](file://src/player/VideoEngine.ts#L143-L205)
- [videoEngineResumeSeek.spec.ts:31-160](file://tests/player/videoEngineResumeSeek.spec.ts#L31-L160)

### 普通 mp4/mkv/webm 适配方式

对于普通直链，`VideoEngine.load()` 会根据 `PlaybackSource.headers` 生成 URL 后赋值给 `video.src`，然后调用 `video.load()`。它依赖浏览器内置解码：

- **mp4/m4v/mov/webm/ts/flv/mkv**：最终能否播放取决于浏览器与 WebView 提供的媒体编解码器和容器支持。
- mkv 在多数桌面浏览器中不受直接播放支持，WebView 则更严格；此时浏览器触发 `MEDIA_ERR_SRC_NOT_SUPPORTED`，被转换为 `E_UNSUPPORTED_FORMAT` 并带上 `reason: 'player_capability'`。
- 这使上层 UI 不会误判为“磁力链接未下载”或“种子问题”，而是进入“本机能力不足”的分类。

### 关键事件与生命周期

| 事件或 API | 用途 | 上游处理 |
| --- | --- | --- |
| `loadedmetadata` | 表明元数据就绪，`load` Promise 可结算；也会触发 `flushPendingSeek()` | 控制器等待元数据或超时；也可能唤醒挂起定位 |
| `durationchange` | 时长可能从 NaN/0 变为有效值，同样触发 `flushPendingSeek()` | 位置已在范围内时不硬写；已换源则无挂起目标 |
| `error` | 读取 `video.error.code` 并分类 | 上报 `PlayerController.onError` |
| `timeupdate` | 向 `PlayerController` 提供 `currentTime/duration/buffered` | 进度汇报、停滞检测、时间轴更新 |
| `waiting` | 缓冲恢复前标记等待 | 界面显示缓冲 |
| `playing` | 实际开始渲染输出 | 播放态切换 |
| `ended` | 流播放结束 | 结束态及连播流程 |
| `onFirstFrame` | 首帧观察辅助检测黑屏 | 与 `totalVideoFrames` 协同判断 |

需要注意：`VideoEngine` 自身并不在 `durationchange` 处理器里主动写入位置；真正做“等待 duration > 0 后再补落”的是 `flushPendingSeek()` 内部的短路逻辑。也就是说，它同时接受 `loadedmetadata` 与 `durationchange` 作为唤醒信号，而不是依赖单一事件时序。

### 首帧与黑屏检测

`VideoEngine` 提供：

- `getFrameStats()`：返回 `videoWidth`、`videoHeight` 以及可能的 `totalVideoFrames`。当 `totalVideoFrames === 0` 且宽高大于 0 时，控制器可能判定“有声无画面”。
- `canObserveFirstFrame()`：判断当前环境是否支持 `requestVideoFrameCallback` 或 `getVideoPlaybackQuality`。
- `sampleFrameLuma()`：用于弹幕智能配色等需要逐帧亮度的功能。

这一层的特殊价值在于：某些 Android WebView 能完成元数据解析和视频轨道解码，却一帧都不提交，因此单纯检查 `videoWidth > 0` 不够，必须结合帧统计或亮度采样。

### 错误文案兜底更新

`VideoEngine.load()` 的错误分支会在没有 `message` 时先去掉空白，再回退到 `'未给出原因'`。Android WebView 上 `code` 等于 `4` 的网络类错误经常携带空字符串；只使用 `??` 不能拦截空串，会导致提示信息成为形如 `格式不支持：` 的悬冒号结果。更新后的分支改为：

- 取 `mediaError.message?.trim()`。
- 结果为 `null`、`undefined` 或空字符串时使用 `'未给出原因'`。
- 不同 MediaError 仍分别映射 `E_NETWORK`、`E_DECODE`、`E_UNSUPPORTED_FORMAT` 或默认 `E_DECODE`。

这意味着用户看到的是完整标题，例如 `格式不支持：未给出原因`，而不是半截提示。

**本节来源**
- [VideoEngine.ts:24-45](file://src/player/VideoEngine.ts#L24-L45)
- [VideoEngine.ts:60-140](file://src/player/VideoEngine.ts#L60-L140)
- [VideoEngine.ts:140-210](file://src/player/VideoEngine.ts#L140-L210)

## HlsEngine：HLS/MPEG-DASH 分片播放与懒初始化

### 延迟加载 hls.js

`HlsEngine` 不直接 import `hls.js` 模块，而是通过 `loadHlsModule()` 动态 `import('hls.js')`。这意味着：

- 如果某条源不需要 HLS，该 chunk 不会被加载。
- 并发多次获取模块会共享同一个 Promise。
- `isHlsSupported()` 会在不触网的情况下尝试判断模块是否支持 HLS，而不是简单断言“模块已加载”。

```mermaid
flowchart TD
    Build["构建 HlsEngine"] --> WrapVideo["包装 VideoEngine"]
    WrapVideo --> Attach["attach(container)"]
    Attach --> LoadUrl["调用 load(source)"]
    LoadUrl --> Assert["assertSourceSupported(url)"]
    Assert --> ImportHls["动态 import('hls.js')"]
    ImportHls --> CheckSupported{"Hls.isSupported()?"}
    CheckSupported -->|否| ThrowNotSupported["抛出环境不支持"]
    CheckSupported -->|是| ConstructHls["new Hls(config)"]
    ConstructHls --> AttachMedia["hls.attachMedia(video)"]
```

**图示来源**
- [HlsEngine.ts:40-70](file://src/player/HlsEngine.ts#L40-L70)
- [HlsEngine.ts:70-160](file://src/player/HlsEngine.ts#L70-L160)
- [HlsEngine.ts:160-200](file://src/player/HlsEngine.ts#L160-L200)

### 分片加载、元数据与清晰度

`HlsEngine` 的配置覆盖了起播体验的关键参数：

- `startFragPrefetch=true`：在清单解析阶段就预取首个分片，减少串行等待。
- `testBandwidth=false`、`abrEwmaDefaultEstimate=2_000_000`：VOD 首段跳过额外带宽探测，并用较贴近内网的码率假设避免先选低清晰度再跳档。
- `maxStarvationDelay`、`maxLoadingDelay`、`fragLoadingTimeOut`、`manifestLoadingTimeOut`：收紧卡顿容忍和超时，让移动网络更快切档或报错。
- `backBufferLength`：点播保留更多回放缓冲；直播只保留很短缓冲。
- `capLevelToPlayerSize=true`：自动裁剪分辨率。
- `xhrSetup`：把站点要求的请求头写入 `XMLHttpRequest`。

清单解析成功后，它会：

1. 从 `hls.levels` 构建质量列表。
2. 通过 `onQualityChange` 通知上层。
3. 将 `loading` 置为 false 并 resolve `load` Promise。
4. 根据清晰度高度调整前向缓冲大小，高码率更倾向预缓冲。

```mermaid
stateDiagram-v2
    [*] --> Waiting : "mediaAttached"
    Waiting --> Loading : "loadSource(url)"
    Loading --> Parsed : "manifestParsed"
    Parsed --> LevelSwitch : "levelSwitched"
    LevelSwitch --> Parsed : "切换到新的清晰度"
    Parsed --> Playing : "play()"
    Playing --> Buffering : "waiting/buffering"
    Buffering --> Playing : "playing"
    Parsed --> Error : "fatal error"
    Buffering --> Error : "fatal error"
    Error --> [*]
```

**图示来源**
- [HlsEngine.ts:120-220](file://src/player/HlsEngine.ts#L120-L220)

### HLS 的错误恢复

`HlsEngine` 对 `hls.js` 的致命错误做两类恢复：

| hls.js 错误类型 | 行为 | 结果 |
| --- | --- | --- |
| `networkError` | 最多重发 `NETWORK_RETRY_TIMES` 次，调用 `startLoad()` | 临时网络中断时可自愈 |
| `mediaError` | 最多恢复 `NETWORK_RETRY_TIMES` 次，调用 `recoverMediaError()` | 解码器暂时异常时可自愈 |
| 超过重试次数 | 转为 `AppErrorShape`，code 为 `E_DECODE` 或 `E_NETWORK` | 交给上层 UI 和重试策略 |

注意：这里的 “网络错误” 对应的是 HLS 分片层面的网络失败，与 `VideoEngine` 层 `video.onerror` 的 MediaError 不同；后者是底层 `<video>` 的初始加载或格式失败。

### 与 VideoEngine 的关系

`HlsEngine` 内部持有 `VideoEngine` 实例：

- `attach()` 转发到底层 `VideoEngine.attach()`。
- `play()` 调用 `videoEngine.play()`。
- `getFrameStats()` 复用 `VideoEngine.getFrameStats()`，因为最终像素仍由原生 `<video>` 输出。
- `onError` 中，若已交给 `hls.js`，原生 `video.error` 通常只是副作用；只有在没有 `hls` 实例时才原样上报，防止重复上报。

```mermaid
classDiagram
    class HlsEngine {
        -videoEngine: VideoEngine
        -hls: HlsInstance
        -qualities: string[]
        -currentQuality: string
        -networkRetries: number
        -mediaRetries: number
        +load(source) Promise~void~
        +play() Promise~void~
        +getFrameStats() FrameStats
    }
    class VideoEngine {
        +video: HTMLVideoElement
        +load(source) Promise~void~
        +play() Promise~void~
        +getFrameStats() FrameStats
    }
    HlsEngine --> VideoEngine : "组合"
```

**图示来源**
- [HlsEngine.ts:70-120](file://src/player/HlsEngine.ts#L70-L120)
- [HlsEngine.ts:200-300](file://src/player/HlsEngine.ts#L200-L300)
- [VideoEngine.ts:60-210](file://src/player/VideoEngine.ts#L60-L210)

**本节来源**
- [HlsEngine.ts:20-170](file://src/player/HlsEngine.ts#L20-L170)
- [HlsEngine.ts:170-300](file://src/player/HlsEngine.ts#L170-L300)

## NativeEngine：ExoPlayer 原生桥接与失败归因

### 设计目标

`NativeEngine` 的目标是让 Android 上的 ExoPlayer（Media3 surface 模式）成为优先级高于 WebView 的播放通路：

- 硬解能力更强，尤其在 HEVC/高分辨率场景下优于 WebView。
- 通过 `setRect` 与容器几何对齐，使原生 surface 覆盖预期区域。
- 通过轮询 `progress()` 获得位置和时间，弥补 Android 插件缺少逐帧 `timeupdate` 的短板。
- 通过 `addListener('exostate', ...)` 接收原生侧的 `ready/buffering/firstframe/ended/error/qualities/textTracks/audioTracks/remote` 等事件。

### ExoPlayer 插件代理类型

`src/native/exoPlayerPlugin.ts` 定义了 JS 侧可调用的方法集合：

| 分组 | 方法示例 | 作用 |
| --- | --- | --- |
| 生命周期 | `prepare`、`play`、`pause`、`seek`、`release` | 准备媒体、播放、暂停、跳转、释放 |
| 显示 | `setRect`、`setResizeMode` | 对齐原生 surface、改变 contain/cover/fill |
| 播放控制 | `setRate`、`setVolume` | 倍速、音量 |
| 清晰度 | `getQualities`、`setQuality` | 查询和切换多码率 |
| 字幕 | `getTextTracks`、`setTextTrack` | 枚举和切换内嵌字幕轨 |
| 音轨 | `getAudioTracks`、`setAudioTrack` | EXT-07 新增，Java 合约外部分通过局部类型兼容 |
| 画中画 | `enterPip`、`exitPip`、`isPipSupported`、`isPipActive` | Android 画中画入口 |
| 诊断 | `getPlaybackStats`、`sampleFrameLuma` | 丢帧、画质、亮度取样 |
| 高级选项 | `setBackgroundPlayback`、`setAudioOnly` | B1/B2 能力，旧安装包可能不存在 |
| 事件 | `addListener('exostate', cb)` | 同步原生播放状态 |

此外还有两个便捷函数：

- `getExoPlayerStatus()`：返回 `available/supported/safeMode/reason`。
- `exoHeadersOf(headers)`：把 JS 对象转成插件需要的数组结构。

```mermaid
flowchart TD
    Prepare["ExoPlayer.prepare(options)"] --> Listen["addListender('exostate', cb)"]
    Listen --> State{"原生状态"}
    State --> Ready["ready"]
    State --> First["firstframe"]
    State --> Surf["surface"]
    State --> Buff["buffering"]
    State --> Seek["seeksettled"]
    State --> End["ended"]
    State --> PlayState["playing/paused"]
    State --> Remote["remote(previous/next/stop)"]
    State --> Qual["qualities"]
    Ready --> Metadata["onLoadedMetadata"]
    First --> FirstFrame["onFirstFrame"]
    Buff --> Waiting["onWaiting"]
    SeekSettled["onSeekSettled"] --> Seek
    End --> Ended["onEnded"]
    PlayState --> PlayingChange["onPlayingChange"]
    Remote --> RemoteCmd["onRemoteCommand"]
```

**图示来源**
- [exoPlayerPlugin.ts:120-235](file://src/native/exoPlayerPlugin.ts#L120-L235)
- [NativeEngine.ts:600-740](file://src/player/NativeEngine.ts#L600-L740)

### 播放会话与异步安全

每次 `load()` 都会：

1. 生成新的 `sessionId` 与递增的 `requestGeneration`。
2. 清理上一次的状态监听、滚动观察、矩形观察与轮询定时器。
3. 如有上一轮 native session 正在运行，调用 `releaseNative` 进行隔离释放。
4. 注册 `exostate` 监听，并使用 `isCurrentSession(sessionId, requestGeneration)` 过滤迟到事件。
5. 调用 `ExoPlayer.prepare(...)`。
6. 开启 rect 对齐和 `progress()` 轮询。

这解决了多个常见问题：快速切集、换线、销毁后再重建时，旧 player 产生的 `ready`/`firstframe` 不会污染新会话。

### 进度、缓冲与缓冲近似值

NativeEngine 没有直接拿到浏览器的 `timeupdate`；它的进度模型是：

- `positionSec`、`durationSec` 主要由 `exostate` 的 `ready` 与 `firstframe` 事件更新。
- 同时启动每 1 秒轮询 `progress()`，得到 `positionMs`、`durationMs` 和累计丢帧数。
- `getBuffered()` 直接返回 `positionSec`，注释明确说明这是近似值：原生桥目前用当前位置代替缓冲水位，以保证进度条视觉一致。
- `getDuration()` 依赖原生上报；原生尚未给出时长时可能为 0。

```mermaid
sequenceDiagram
    participant Ctrl as "控制器"
    participant Eng as "NativeEngine"
    participant Exo as "ExoPlayer 插件"
    participant Java as "Android 原生层"

    Ctrl->>Eng: load(source)
    Eng->>Exo: addListener('exostate', ...)
    Eng->>Exo: prepare({ url, mime, rect, sessionId })
    Exo->>Java: Media3 ExoPlayer 准备
    Java-->>Exo: ready(durationMs, positionMs,...)
    Exo-->>Eng: exostate{ state:'ready', ... }
    Eng->>Ctrl: onLoadedMetadata(duration, hasVideoTrack)
    Java-->>Exo: rendering first frame
    Exo-->>Eng: exostate{ state:'firstframe', positionMs }
    Eng->>Ctrl: onFirstFrame(positionSec)
    loop 每秒
      Eng->>Exo: progress()
      Exo-->>Eng: { positionMs, durationMs, droppedFrames }
    end
```

**图示来源**
- [NativeEngine.ts:200-420](file://src/player/NativeEngine.ts#L200-L420)
- [NativeEngine.ts:600-740](file://src/player/NativeEngine.ts#L600-L740)

### 播放位置、缓冲、错误码映射与 PlayQueueItem

`PlayQueueItem` 的语义是队列中的一个播放条目，携带剧集 ID、标题、封面、续播位置和状态等信息。`NativeEngine` 通过 `sessionId` 和 `requestGeneration` 与其关联，确保一个剧集对应的原生播放器不会受到后续剧集事件影响。

关于错误码，原生侧通过 `errorCodeName`、结构化信息或 fallback 正则共同归一化后，再由 JS 端 `toPlayError` 和 `toLoadError` 转换成上层可消费的 `AppError` 与 `AppErrorShape`。与 `PlayerController` 中维护的“确定性原生错误码”集合相呼应的主要包括：

- `E_NETWORK`、`E_TIMEOUT`
- `E_SOURCE_UNAVAILABLE`、`E_NO_PLAY_URL`
- `E_HTTP_400` 至 `E_HTTP_429`、`E_HTTP_5XX`
- `E_DRM_PROTECTED`
- `E_SOURCE_BUSY`
- `E_FAKE_SOURCE_CONTENT`

其中 `E_SOURCE_UNAVAILABLE`、`E_HTTP_401`、`E_HTTP_403` 属于“这条地址确实拿不到或不能播”的来源级结论，会影响引擎选择和容错行为；而 `E_FAKE_SOURCE_CONTENT` 表示线路正文不是有效播放清单，不应被当作“原生不可用”忽略。

#### 本地代理的非 2xx 归因

在 Android 设备上，HLS 媒体、密钥和部分分片通常经过 `LocalProxyPlugin`。过去只有 `handle()` 的异常路径写日志，因此“连上了但被打回”的真实原因无法在日志中体现；401、403 或 404 只能靠 JS 侧错误码反推。

`forward()` 在跟完最多 6 次 3xx 跳转后，对 `status >= 300` 的情况调用 `logUpstreamStatus()`。去抖键是“主机 + status 值”，详情包含主机类型、URL 路径和 Range；同一去抖键在 30 秒窗口内的重复计数会被累积，窗口到期后再随下一条日志一起发出。这样既能看到过期签名 key、防盗链、节点 404 或跳转卡在 3xx 的具体对象，又不会因为死链中大量分片连续 401 挤掉崩溃证据。

这段行为与 JS 端的状态码映射相互配合：`toLoadError` 通过 `httpStatusFromText` 从原始消息或 `causeChain` 中提取 401/402/403/… 以外的 4xx/5xx，交给 `httpPlayError` 映射为 `E_UNKNOWN` 以外的标准错误码；而 `toPlayError` 会对播放期的 `ERROR_CODE_IO_BAD_HTTP_STATUS`、`InvalidResponseCodeException` 等同样提取状态码。由于 `E_HTTP_401` 不在“可自动重试”的白名单中，并且会被视为主机级不可用，`PlayerController` 选择把地址交回页面刷新，而不是交给内置 `VideoEngine` 做第二次猜测。

```mermaid
flowchart TD
    Upstream["远端响应 status"] --> Redirect{"3xx 跳转<br/>MAX_REDIRECTS=6？"}
    Redirect -->|是| Follow["记录真实目标并继续请求"]
    Redirect -->|否| Check{"status >= 300？"}
    Follow --> Check
    Check -->|是| ProxyLog["logUpstreamStatus(hostKind<br/>path range elapsed repeat)"]
    Check -->|否| StreamBody["清单重写或 chunked 流转发"]
    ProxyLog --> JsRaw["JS 收到 play error<br/>message/causeChain"]
    JsRaw --> ToLoad["toLoadError：HTTP 解析失败"]
    JsRaw --> ToPlay["toPlayError：播放期错误"]
    ToLoad --> StatusMap["httpStatusFromText<br/>httpPlayError"]
    ToPlay --> StatusMap
    StatusMap --> Decide{"401/402/403？"}
    Decide -->|401| Code401["E_HTTP_401"]
    Decide -->|402| Code402["E_SOURCE_UNAVAILABLE"]
    Decide -->|403| Code403["E_HTTP_403"]
    Decide -->|其它| Generic["按 httpStatusToErrorCode 映射"]
    Code401 --> PageRefresh["记录‘原生 HLS 地址失效’并交回页面刷新"]
    Code402 --> PageRefresh
    Code403 --> PageRefresh
    Generic --> PageRefresh
```

**图示来源**
- [LocalProxyPlugin.java:508-770](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L508-L770)
- [LocalProxyPlugin.java:325-345](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L325-L345)
- [NativeEngine.ts:974-1043](file://src/player/NativeEngine.ts#L974-L1043)
- [engineChainLogging.spec.ts:414-463](file://tests/player/engineChainLogging.spec.ts#L414-L463)

#### 原生引擎错误到内置回退的新增分发

过去，原生端收到 HTTP 200 但内容为空或 HTML 片段等伪清单时，`toPlayError` 会把错误继续向下归类；如果它未能匹配确定性的 HTTP 或超时分支，就可能落入默认分支，再被上游当成 `MEDIA_ERR_SRC_NOT_SUPPORTED`。这样 UI 会显示类似“格式不支持：”但不说明真实原因，而这条问题的真实含义其实是“线路返回的不是有效播放清单”。

现在的首个分支在通用 HTTP 状态抽取之后、IO/超时与默认解码错误之前判断：当 `errorCodeName` 精确等于 `ERROR_CODE_PARSING_MANIFEST_MALFORMED` 时，返回：

- `code`：`E_FAKE_SOURCE_CONTENT`。
- `message`：`该线路返回的正文不是有效播放清单，请更换线路或源`。
- `retryable`：`false`。
- 携带原始 detail，包含 message 名和 causeChain。

这个判断只命中清单解析伪内容，不吞掉 `*_CONTAINER_MALFORMED` 这类本地文件损坏；离线资源损坏应引导补全或重下，不应当成“线路给假数据”。

```mermaid
flowchart TD
    Raw["原生 error 事件"] --> Classify["收集 message、errorCodeName、causeChain"]
    Classify --> Status{"是否为已知 HTTP 状态？"}
    Status -->|是| HttpErr["httpPlayError"]
    Status -->|否| ManifestCheck{"errorCodeName 是否<br/>ERROR_CODE_PARSING_MANIFEST_MALFORMED？"}
    ManifestCheck -->|是| FakeContent["E_FAKE_SOURCE_CONTENT<br/>line returns non-playlist content"]
    ManifestCheck -->|否| IoTimeout{"是否 IO/超时？"}
    IoTimeout -->|是| NetOrTimeout["E_NETWORK / E_TIMEOUT"]
    IoTimeout -->|否| FallbackErr["E_DECODE，留给下游规则"]
```

**图示来源**
- [NativeEngine.ts:992-1043](file://src/player/NativeEngine.ts#L992-L1043)

**本节来源**
- [NativeEngine.ts:200-420](file://src/player/NativeEngine.ts#L200-L420)
- [NativeEngine.ts:600-740](file://src/player/NativeEngine.ts#L600-L740)
- [NativeEngine.ts:974-1043](file://src/player/NativeEngine.ts#L974-L1043)
- [exoPlayerPlugin.ts:120-235](file://src/native/exoPlayerPlugin.ts#L120-L235)
- [PlayerController.ts:80-140](file://src/player/PlayerController.ts#L80-L140)
- [LocalProxyPlugin.java:325-345](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L325-L345)

## SourceGuard：DASH/DRM 兼容性检测

### 为什么需要 sourceGuard

如果没有前置检测，DASH 列表或带 SAMPLE-AES 的 HLS 地址可能被丢进 `<video>` 或 `hls.js`，最后以通用解码错误出现。用户看到的是“视频解码失败”，UI 可能建议换线路、外部播放器等误导性动作。`sourceGuard` 的职责是把这类“明确不支持”的问题提前拦截。

```mermaid
flowchart TD
    Input["输入 url 与可选 manifestText"] --> DashCheck{"URL 是否以 .mpd 结尾？"}
    DashCheck -->|是| DashReject["返回 E_UNSUPPORTED_FORMAT<br/>reason=dash_manifest"]
    DashCheck -->|否| IsHls{"是否 .m3u8 或有清单文本？"}
    IsHls -->|否| Allow["放行 null"]
    IsHls -->|是| KeyScan["扫描 #EXT-X-KEY / #EXT-X-SESSION-KEY"]
    KeyScan --> Supported{"METHOD 是否为 NONE 或 AES-128？"}
    Supported -->|是| Allow
    Supported -->|否| DrmReject["返回 E_DRM_PROTECTED<br/>retryable=false"]
```

**图示来源**
- [sourceGuard.ts:200-270](file://src/player/sourceGuard.ts#L200-L270)
- [sourceGuard.ts:1-60](file://src/player/sourceGuard.ts#L1-L60)

### DASH 与 DRM 规则

| 场景 | 判定 | 错误码与建议 |
| --- | --- | --- |
| URL pathname 以 `.mpd` 结尾 | DASH | `E_UNSUPPORTED_FORMAT`，reason=`dash_manifest` |
| HLS 清单或 URL fragment 中出现非 `NONE`/`AES-128` 的 KEY/SESSION-KEY | 受保护内容 | `E_DRM_PROTECTED`，不可重试 |
| 普通 `.m3u8` | 放行 | 继续由 `HlsEngine` 或 `VideoEngine` 决定 |
| HTML 播放页路径 | 不是媒体 | 由 `isWebPlayPageUrl` 拦截，交由解析层换线 |

DRM 扫描不只检查顶层 m3u8；对于 master playlist，它会递归提取 `#EXT-X-STREAM-INF` 后的变体清单地址，并发拉取有限数量子清单（最多 8 个），只要任一子清单命中非 AES-128 加密就立即报告证据。任何网络/CORS/超时失败都被视为“不确定”，不强行判 DRM，留给 `hls.js` 继续尝试。

### 便捷断言与使用位置

`assertSourceSupported(url, manifestText)` 是 `detectUnsupportedSource` 的快速封装：如果不支持，直接抛 `AppError`。它在两个引擎里都被调用：

- `HlsEngine.load()` 在创建 hls 实例前调用。
- `NativeEngine.load()` 在真正走 ExoPlayer 前调用。

**本节来源**
- [sourceGuard.ts:1-60](file://src/player/sourceGuard.ts#L1-L60)
- [sourceGuard.ts:200-270](file://src/player/sourceGuard.ts#L200-L270)
- [sourceGuard.ts:270-399](file://src/player/sourceGuard.ts#L270-L399)

## 播放器控制器与进度回调机制

`PlayerController` 是三个引擎之上的一层协调者。它负责：

- 状态机：`idle → loading → ready → playing/paused → ended / error`。
- 引擎选择与切换。
- 事件订阅与解绑。
- 进度上报、字幕管理、全屏控制、手势交互、黑屏检测。
- 原生引擎失败时的静默回退并触发 `notice`。
- 在线停滞（stall）检测：位置和缓冲同时停止超过窗口即上报 `stall` 事件。

### 进度回调链路

无论是 `VideoEngine`、`HlsEngine` 还是 `NativeEngine`，它们都会向上层暴露统一的播放事件模型。`PlayerController` 把这些事件汇总后传给 `ProgressReporter` 或业务层。

```mermaid
sequenceDiagram
    participant Eng as "某个引擎"
    participant Ctl as "PlayerController"
    participant Rep as "ProgressReporter"

    Eng->>Ctl: timeupdate(currentTime, duration, buffered)
    Ctl->>Rep: 记录进度快照
    Eng->>Ctl: waiting
    Eng->>Ctl: playing
    Eng->>Ctl: qualityChange/qualities
    Eng->>Ctl: stall(Position, stuckMs)
    Eng->>Ctl: error(AppErrorShape)
    Ctl->>Rep: 停止进度写或重置
```

**图示来源**
- [types.ts:12-70](file://src/player/types.ts#L12-L70)
- [PlayerController.ts:160-300](file://src/player/PlayerController.ts#L160-L300)

### 原生 vs WebView 的回退

如果启用了原生引擎，但 `ExoPlayer.isSupported()` 返回不安全或未启用，或者 `load` 返回 `E_INVALID_STATE`/`E_TIMEOUT`/`E_NETWORK`/`E_DECODE`/HTTP 错误，`PlayerController` 不会直接让用户认为整条线路失败；它会记录 notice、切回 WebView 引擎并重新尝试。这种设计把“原生不可用”和“媒体本身错误”做了分层：

- 原生不可用 → 给用户可理解的降级提示。
- 媒体确实不可用 → 交给统一的错误面板与动作建议。

新增的 `E_FAKE_SOURCE_CONTENT` 属于“内容本身有问题”而非“原生不可用”，因此不应简单地作为原生回退理由忽略；它会让用户看到针对伪清单内容的提示，而不是一笔糊涂解码错误。同理，401/402/403 也不再被视作普通解码失败，而是明确的来源级不可用，由“原生 HLS 地址失效，交回页面重新获取”路径处理，不写入“播放中引擎报错”的诊断。

**本节来源**
- [PlayerController.ts:1-50](file://src/player/PlayerController.ts#L1-L50)
- [PlayerController.ts:50-120](file://src/player/PlayerController.ts#L50-L120)
- [types.ts:12-70](file://src/player/types.ts#L12-L70)

## 选集切换、失败自动换线与手动回退

### 起点：`PlayerView.resolveAndLoad`

`resolveAndLoad()` 是当前版本的播放入口，它并不只做解析：

1. 清空上次 `loadError`、`loadErrorShape` 和黑屏标记。
2. 调用 `noteFailoverLoad(attemptKey, "resolveAndLoad", userIntent)` 建立本轮预算；key 由 `sourceId`、`currentLineId`、`episode.id` 组成。
3. 记录 `attempt` 播放迹线。
4. `library.resolvePlay` 取 `PlaybackSource`。
5. `preparePlayback` 转换出 `url/format/isLocal/startPositionMs`。
6. 向 `playTraceService` 记下“地址已交给播放器”，携带 elapsed、host、format、isLocal 和学到的 TTL。
7. `history.resolveProgress` 计算起始位置。
8. 最终交给 `PlayerController.load(opts)`。

只有 `load` 抛出结构化错误时，才会写入 `loadErrorShape.value`、`loadError.value`，并异步调用 `runFailover(shape, "resolve")`。

### `runFailover` 的入口判断

`runFailover(error, origin)` 的第一道闸门是错误码：

```text
FAILOVER_ERROR_CODES =
  E_NETWORK
  E_TIMEOUT
  E_DECODE
  E_SOURCE_UNAVAILABLE
  E_NO_PLAY_URL
  E_UNSUPPORTED_FORMAT
  E_PARSE
  E_FAKE_SOURCE_CONTENT     ← 新增：线路返回伪内容也必须换线/换源
  E_SOURCE_BUSY              ← 忙态视为“这条源此刻给不出地址”
```

如果错误码不在表中，会自动兜底被关闭，只显示错误面板。`HEALTH_CHECK_CODES` 则另管错误面板是否显示“去健康中心体检”入口。

### 自动链不允许回滚到同一条失败线路

`switchLine(targetLineId, opts)` 的行为由 `opts.auto` 决定：

- 自动兜底发起时（`auto: true`）：记住当前播放位置，更新 `lineId`，`armFailoverNavigation(true)`，改路由并 `resolveAndLoad()`。如果成功，并且原位置大于 5 秒则回跳转到那里；如果失败，**不回滚**，继续留在当前错误上下文。
- 手动切换失败时（`auto` 不传或为 `false`）：先把 `lineId` 恢复到 `previousLineId`，把 `pendingLineSwitchEpisode` 恢复到上一集的 ID，再尝试 `resolveAndLoad()`。若原线路也失败，提示“切换失败，原线路也无法播放”。

此外：

- 目标线路没有当前集号 → 提示“×× 没有第 N 集，已保持原线路”。
- 同一线路或切换进行中 → 直接 return false。
- 页面已死亡 → 不继续，防止已卸载页面修改路由。

### 换源搜索有硬性预算

`onSwitchSource()` 不使用详情页的完整搜索算法，而是：

- 从健康度排序后的候选集中选取最多 5 个**其它源**。
- 整体超时 12 秒。
- 找到第一个可播候选即返回，不再继续搜索。
- 取消器 `alternateSearchAbort` 与超时器 `alternateSearchTimer` 在 finally 分支清理，不留孤儿请求。

### “用原生引擎重试”入口的判断

控制器维护 `nativeAttemptedInLastChain`，只在最近一次引擎链里真正调用过原生引擎时才置位。`usePlayerDiagnostics` 则监听 `player.engineKind`：

- 首次选定：写入 `engine` 类型（native/hls/video）。
- 后续变更：写入 `prev → current` 的切换轨迹，携带 `preferNative`、`host`、`playback.url.format`。
- 诊断导出表头中记录“引擎”“控制器状态”“位置”“线路”“原生引擎偏好”“地址”“地址已发出”“该 host 的地址寿命”等。

因此，“这条链里原生引擎还没试过的错误”和“两条内核都已失败”在 UI 上是不同的：前者给“用原生引擎重试”，后者不给，避免让用户原地打转。

```mermaid
flowchart TD
    A["PlayerController.onError"] --> B{"是否 DETERMINISTIC_NATIVE_CODES？"}
    B -->|是| C["错误归属：线路级结论"]
    B -->|否| D{"是否 MEDIA_ERR_SRC_NOT_SUPPORTED？"}
    D -->|是| E["谨慎判定：可能是同一坏地址导致两个引擎都失败"]
    D -->|否| F["交给错误面板分类"]
    C --> G["allowAutoFailover"]
    E --> G
    F --> G
    G --> H{"faileverRunning || pendingFailoverNavigation？"}
    H -->|是| I["跳过自动换线"]
    H -->|否| J["beginLoadAttempt + armFailoverNavigation"]
    J --> K{"lineId 是否有同集？"}
    K -->|是| L["自动换 line（不自回滚）"]
    K -->|否| M["换 source：5 个候选 + 12s 超时"]
```

**图示来源**
- [PlayerView.vue:1698-1732](file://src/views/PlayerView.vue#L1698-L1732)
- [PlayerView.vue:1856-1860](file://src/views/PlayerView.vue#L1856-L1860)
- [usePlaybackSession.ts:80-150](file://src/composables/usePlaybackSession.ts#L80-L150)
- [usePlayerDiagnostics.ts:63-78](file://src/composables/usePlayerDiagnostics.ts#L63-L78)

**本节来源**
- [PlayerView.vue:1698-1732](file://src/views/PlayerView.vue#L1698-L1732)
- [PlayerView.vue:1856-1860](file://src/views/PlayerView.vue#L1856-L1860)
- [usePlaybackSession.ts:120-330](file://src/composables/usePlaybackSession.ts#L120-L330)
- [usePlayerDiagnostics.ts:58-103](file://src/composables/usePlayerDiagnostics.ts#L58-L103)

## 音轨域与字幕域各自的偏好闸门

### 为什么需要按域拆分闸门

`usePlayerTracks` 负责三项工作：内嵌轨道状态的唯一镜像、每轮加载的偏好应用、字幕入口的引擎分流。其中“每轮加载应用一次偏好”最容易出问题，原因在于**原生一次 `onTracksChanged` 会连发两次推送**：

1. 第一次推 `textTracks`：已经把 `loaded` 翻为 true，且填好字幕列表，但 `audio` 字段仍然是空数组。
2. 第二次推完整的 `embeddedTracks`：字幕和音轨都到位。

如果按域之外只设一个“本轮已应用”的布尔标志，那么第一次推送就会把闸门消费掉；第二次推送虽然拿到了真实音轨，也不会再下发音轨偏好。**真实机的复判结论是**：页内切集后菜单停在默认的上一条音轨上，日志里只能看见 `audioIds: []`，并且没有任何 `setAudioTrack` 调用。

### 修复做法

`applyTrackPreferencesOnce` 现在维护三个变量，都是函数内部的闭包状态，不参与响应式追踪：

- `trackPrefsAppliedFor`：按 `mediaId:episodeId` 作用的「会话键」。
- `textPrefDone`：字幕域本轮已完成。
- `audioPrefDone`：音轨域本轮已完成。

切换剧集时，`loaded` 从 true 变成 false 会执行一次“重新武装”分支，把三者一并清空。同一份轨道快照内 `trackPrefsAppliedFor` 不变时会直接 skip，所以真正的闸门粒度是“一个 `loaded` 翻转周期 + 同一轨道快照”；切集、换线都会把快照重置为空，从而重新武装，避免旧快照永久吃掉新列。

**按域拆分的具体流程**：

```mermaid
flowchart TD
    Callback["嵌入式轨道回调"] --> Loaded{"embeddedTracks.loaded?"}
    Loaded -->|否| Reset["清空 key + textPrefDone + audioPrefDone"]
    Reset --> Wait["等待下一次 loaded"]
    Loaded -->|是| Compare{"trackPrefsAppliedFor === mediaId:episodeId?"}
    Compare -->|否| Fresh["设为新 key，两个域都重置为未应用"]
    Compare -->|是| Compute["计算 applyText / applyAudio"]
    Fresh --> Compute
    Compute --> ApplyText{"text 列表非空且 textPrefDone=false?"}
    Compute --> ApplyAudio{"audio 列表非空且 audioPrefDone=false?"}
    ApplyText --> MarkText["textPrefDone = true"]
    ApplyAudio --> MarkAudio["audioPrefDone = true"]
    MarkText --> LogAnchor["logger.info('轨道偏好下发', {...})"]
    MarkAudio --> LogAnchor
    LogAnchor --> EmitText{"字幕语言码匹配且 activeTextId=null?"}
    LogAnchor --> EmitAudio{"音频语言码/标签匹配且 activeAudioId 不同?"}
    EmitText --> SetSubtitle["setEmbeddedSubtitleTrack(hit.id)"]
    EmitAudio --> SetAudio["setAudioTrack(hit.id)"]
    SetSubtitle --> Finish["等待下一次回调"]
    SetAudio --> Finish
```

**图示来源**
- [usePlayerTracks.ts:165-240](file://src/composables/usePlayerTracks.ts#L165-240)
- [usePlayerTracks.ts:120-180](file://src/composables/usePlayerTracks.ts#L120-L180)

### 日志锚点区分两个域

`logger.info('轨道偏好下发', {...})` 的 payload 同时列出 `textLang`、`audioLang`、`applyText`、`applyAudio`、`audioIds` 与 `activeAudioId`。调试时应这样定位：

- 若 `applyAudio` 为 `false`，说明闸门判定 audio 列表为空，不需要再查下发逻辑。
- 若 `audioIds` 是非空数组但 `applyAudio` 为 `true`，而调用栈里没有 `setAudioTrack`，再检查是否因 `activeAudioId` 已经是目标轨而被短路。
- 若整条 `轨道偏好下发` 日志都没有出现，说明闸门根本没走到 `applyText && applyAudio` 的判断阶段，多半是 `embeddedTracks.loaded` 为 false、`trackPrefsAppliedFor` 被上一轮占住，或者 `deps.controller()` 返回了空。

### 竞态覆盖用例

`tests/composables/playerTracks.spec.ts` 新增了覆盖这个分支的一组用例，它们验证了四件关键约束：

| 用例 | 要验证的事实 | 失败时最可能的根因 |
| --- | --- | --- |
| 换线后重新下发一次音轨偏好 | 引擎实例重建使实例级音轨覆盖丢失，闸门需要刷新 | 闸门仍停留在上一行 `activeAudioId` |
| 切集时先到的旧快照不得吃掉本集闸门 | 旧 `loaded: true` 回报先于本集重置到达时不能消费 `e2` 的 key | `trackPrefsAppliedFor` 未按集比较 |
| 空轨快照不得吃掉闸门 | `loaded: true` 但 `audio` 仍为空时不该收口 | 按域的 `applyAudio` 没生效 |
| 半截快照不得让音轨域收口 | 第一次推送只有 `text`、第二次才带 `audio` | 只有一个整体 `prefDone` 变量 |
| 引擎已经选中字幕轨时不抢用户选择 | `activeTextId !== null` 直接跳过 | 应用门没检查活跃轨 |
| WebView 引擎不应用内嵌轨偏好 | 只有原生引擎才套用字幕/音轨偏好 | `deps.engineIsNative()` 短路缺失 |
| 旧安装包无此能力时抛错只吞掉 | 失败不打断播放链 | `try/catch` 落点位置不对 |

这些用例不仅守护当前逻辑，也是未来重构 `applyTrackPreferencesOnce` 或 `bindEmbeddedTracks` 时的最小正确性标准。

### 偏好存储与回退策略

- 字幕偏好走 settings 的 `settings.player.subtitle.preferredLang`。
- 音轨偏好暂存 localStorage 的 `peanutmov.player.audio-language`；当前仓库契约没有音频字段，因此采用仓库既有先例，已在自测记录中列为“待迁移到 settings schema”。
- 读/写 `localStorage` 都有独立 `try/catch`，隐私模式或配额满时视为无偏好，不会中断播放链路。
- 音轨命中先按 `language` 匹配，缺失时回退到按 `label` 匹配，便于粤语、导评等不带语言码的轨道也能稳定复现。
- 用户手动切换音轨后才写偏好；失败时用 `toErrorShape(e, 'E_NOT_IMPLEMENTED').message` 显示“该源不支持此操作”，并把偏好保持原值。

**本节来源**
- [usePlayerTracks.ts:1-30](file://src/composables/usePlayerTracks.ts#L1-L30)
- [usePlayerTracks.ts:80-165](file://src/composables/usePlayerTracks.ts#L80-L165)
- [usePlayerTracks.ts:165-240](file://src/composables/usePlayerTracks.ts#L165-L240)
- [playerTracks.spec.ts:1-30](file://tests/composables/playerTracks.spec.ts#L1-L30)
- [playerTracks.spec.ts:180-360](file://tests/composables/playerTracks.spec.ts#L180-L360)

## 引擎切换的帧余量（P0-1③）

### 背景：两帧内重复拆装 Surface 的风险

引擎回退链是由 `PlayerController.load()` 同步串起来的：`disposeLoadingEngine()` 刚把上一个引擎拆掉，下一行就把新引擎挂到同一个 host 上 `load/play`。在同一个 JavaScript 同步调用帧里，旧的 ExoPlayer surface 正在被摘除，新的 SurfaceView 已经挂上去——这正是崩溃栈落在 `BLASTBufferQueue::acquireNextBufferLocked` 上的现场。

当时 Android 原生侧的释放顺序已经被调整为“摘 surface + stop，下一帧再 release”（ExoPlayerPlugin），也就是说**原生已经主动晚了一帧**，但 JS 侧并没有对应等待。即使如此，只要下一帧仍在原帧的后续微任务中被调度，仍可能出现 `acquireNextBufferLocked` 竞争；唯一的可靠解法是让 JS 侧也真正等到下一帧（或至少等 rAF 的下一个可见帧），确认拆除完全走完，再 start 新引擎。

### 常量与工具函数

常量定义在 `PlayerController.ts` 模块顶部：

- `ENGINE_HANDOFF_GRACE_MS = 32`：单次 rAF 之后的二次等待时长（32ms），用于覆盖“rAF 被系统丢弃”的情形。
- `waitForEngineHandoff()`：异步等待一帧 rAF，外加最长 `3 × ENGINE_HANDOFF_GRACE_MS`（96ms）的 backstop；如果 `requestAnimationFrame` 不可用，就直接用 backstop 兜底，**绝不阻塞 96ms**。

等待的终止逻辑是幂等的：`done` 标志保证 `finish()` 只解析一次 Promise，避免 rAF 与 backstop 双重 resolve。这样做是因为页面在销毁过程中 `requestAnimationFrame` 可能不排任务，必须用超时兜底。

### 两处插入点的语义差别

```mermaid
flowchart TD
    NativeFail["原生引擎 load 抛错"] --> Determine{"地址失效 / 离线 .ts？"}
    Determine -->|是| EarlyThrow["抛出 AppError 或 E_UNSUPPORTED_FORMAT<br/>不做引擎回退"]
    Determine -->|否| RecordNotice["emit notice('原生加载失败')">
    RecordNotice --> AwaitA["await waitForEngineHandoff()"]
    AwaitA --> AssertA["assertEngineAttempt"]
    AssertA --> FallThrough["落入下方 WebView 分支继续加载"]

    WebViewFail["WebView engine load 抛错"] --> DisposeB["disposeLoadingEngine(videoEngine)"]
    DisposeB --> GetExo["getExoPlayerStatus()"]
    GetExo --> Prefer{"webviewFailed && 可用？"}
    Prefer -->|否| Exhaust["收集两边合判错误并抛出"]
    Prefer -->|是| AwaitB["await waitForEngineHandoff()"]
    AwaitB --> AssertB["assertEngineAttempt"]
    AssertB --> InitNative["new NativeEngine → attach → setMediaInfo<br/>→ setBackgroundPlayback/setAudioOnly"]
    InitNative --> LoadNative["withMetadataTimeout(nativeEngine.load)"]
```

**图示来源**
- [PlayerController.ts:165-190](file://src/player/PlayerController.ts#L165-190)
- [PlayerController.ts:750-770](file://src/player/PlayerController.ts#L750-770)
- [PlayerController.ts:870-900](file://src/player/PlayerController.ts#L870-900)

两个 `await waitForEngineHandoff()` 的插入点位置分别是：

1. **`nativeAttemptError !== null` 分支，地址失效和离线 `.ts` 判定之后、`fallthrough` 之前**（约第 761–763 行）：此处“确要走 WebView 了才等这一帧——上面可能直接抛出（地址失效 / 离线 .ts），那种情况下不存在‘下一次起播’，不该白等。”也就是说，只有真的进入了下面的 WebView 分支才会 await，否则早退出。
2. **`webviewFailed && fallbackNativeStatus?.available === true` 分支，`<video>` 刚摘掉之后、`new NativeEngine` 之前**（约第 882–886 行）：此处注释写明 "`<video>` 刚从这个 host 上摘掉，原生 overlay 的 SurfaceView 不要同一帧盖上去"。

这两处都是**失败回退**；正常切集的路径中间还有取址、能力查询等往返，不会在同一帧内新旧引擎重叠，因此不应该为此多等两帧。如果为了“统一”而在所有加载路径上都 `await waitForEngineHandoff()`，反而会把每次切集的基础等待拉到 32ms 以上，并带来不必要的回退时机判断风险。

### 与 W016 原生 release 顺序改动的配合关系

W016 改动使 ExoPlayer 原生侧的 `release` 延后到“下一帧”。这意味着如果 JS 侧在析构后立即 `prepare`/`attach` 新引擎，仍然可能在新 player 的 `SurfaceView` 与旧 surface 之间产生 `BLASTBufferQueue` 缓冲区竞争，最终表现为 `SIGSEGV`。`waitForEngineHandoff()` 补上的是 JS 侧的那一帧：它在 `disposeLoadingEngine()` 之后、`new NativeEngine()` 之前 await，确保旧 player 的所有 JS 侧引用已经解除、Native 侧也有足够时间完成 surface 摘除，然后再建立新引擎。

需要注意两点边界情况：

- **回退链已被更早的 `assertEngineAttempt(attempt)` 打断**：如果页面已经切换到另一个 attempt，`disposeLoadingEngine()` 会立刻返回，此时再 await 一帧仍然无害，但 `assertEngineAttempt(attempt)` 会阻止新建错误的 nativeEngine 覆盖全局状态。
- **rAF 被丢弃的情况**：页面在销毁时刻 `requestAnimationFrame` 可能不被调度，因此 backstop 是必要条件；如果删掉 backstop，`waitForEngineHandoff()` 会变成“永远 resolve 不了”，导致回退链卡住，用户体验表现为“点击播放后一直 loading”。

### 验证要点

这条回归的正确性可以通过以下方式交叉验证：

1. 在 Unity/ReMarkable 等 rAF 不执行的 WebView 中，确认 96ms backstop 仍然走通。
2. 在正常 WebView 中，确认第一帧 rAF 在几十毫秒内触发，平均开销接近 0。
3. 复现 BLASTBufferQueue SIGSEGV 的步骤：快速连续切集并强制走“原生 → WebView → 原生”回退链，确认不再发生崩溃。
4. 确认 `engineLoadingAttempt` 与 `engineAttempt` 未被过早清空；`disposeLoadingEngine()` 与 `setNativeAttempt(false, attempt)` 必须位于 await 之前，否则 await 返回后 `nativeAttemptError` 已失效。
5. 确认“地址失效”与“离线 .ts”路径**不**执行 await；测试应校验这两个分支抛出的错误形状中包含 `from: 'native'`、`to: 'resolve'` 以及正确的 `httpStatus`。

**本节来源**
- [PlayerController.ts:165-190](file://src/player/PlayerController.ts#L165-190)
- [PlayerController.ts:750-770](file://src/player/PlayerController.ts#L750-770)
- [PlayerController.ts:870-900](file://src/player/PlayerController.ts#L870-900)
- [PlayerController.ts:577-600](file://src/player/PlayerController.ts#L577-L600)

## 本地代理上游超时、请求头防护与时短熔断

### P2-6 的背景与整体目标

`LocalProxyPlugin.forward()` 原本只用整轮转发的 30 秒作为 `READ_TIMEOUT_MS`。这笔钱是给“上游多久不回数据”准备的，却被第一个 `readLine` 一起用掉了：客户端连上但不发首行（浏览器预连接、WebView 放弃的请求、半开连接）会白占一个 proxy-io 线程 30 秒，而工作队列只有 4~8 个线程。真机上曾出现过 `SocketTimeoutException` 出现在 `readLine` ← `handle` 的案例，`diag` 也只能写成 `req=none`，因为那时还没有取得请求行。

同时，真机的一份故障日志呈现“同一台上游主机反复失败”的形态，例如 `video.cqwqq.com` 失败 25 次、`g.xlzyd.com` 失败 6 次，其中唯一带耗时的记录达到 30014ms。如果把每条失败都当作一次完整 30 秒等待，一轮重试风暴就会把健康的源请求一起挤出 4~8 个 proxy-io 线程池。因此 P2-6 同时解决三类问题：

| 问题 | 现有处理方式 | 为什么不能只用全局 30 秒 |
| --- | --- | --- |
| 请求头阶段长期阻塞 proxy-io 线程 | `HEADER_READ_TIMEOUT_MS = 5_000`；`finally` 还原 `READ_TIMEOUT_MS` | 等客户端首行与等上游数据是两笔预算 |
| 畸形请求行与超大请求头 | `MAX_HTTP_LINE_BYTES = 8 * 1024` 与 `MAX_HEADER_LINES = 200`；首行非法返回 400、头过长返回 431 | 旧代码会抛 `ArrayIndexOutOfBounds` 或无限扩大缓冲区 |
| 同一上游主机反复失败耗尽线程池 | `UpstreamBreaker` 在 60s 内攒满 3 次失败后进入熔断 | 按天计数的失败不能当天直接判死刑 |

### 读超时的两档预算

常量层面保留了：

- `CONNECT_TIMEOUT_MS = 15_000`：连接超时。
- `READ_TIMEOUT_MS = 30_000`：上行响应阶段的超时，仍用于 OkHttp 读超时和 `handle()` 外的 Socket 读超时兜底。
- `HEADER_READ_TIMEOUT_MS = 5_000`：仅用于 `readRequest(Socket)` 阶段。
- `WRITE_TIMEOUT_MS = 30_000`：`fix-D2` 增加，防止写回 WebView 时 worker 永久阻塞。

`handle(Socket client)` 在 `client.setSendBufferSize(64 * 1024)` 之后调用 `readRequest(c)`，并在 `finally` 块中对 `SocketTimeoutException` 打印“proxy upstream read timeout … after Xms”，其余异常打印“proxy connection failed … in Xms”。日志中的 `diag` 在进入请求体处理前为 `req=none`；取得 `req.path` 后升级为 `req=<路径首段>`；进入转发阶段后进一步变成 `host=… kind=… range=…`。因此：

- 如果日志停留在 `req=none`，说明连接在 `readRequest` 内部就挂了。
- 如果是 `SocketTimeoutException`，`handle` 中的 catch 会把 `diag` 解释为“上游读超时”，而非旧的“连接失败 + 栈”。

`readRequest(Socket c)` 的核心流程是：

1. `c.setSoTimeout(HEADER_READ_TIMEOUT_MS)`。
2. 通过 `new java.io.BufferedInputStream(c.getInputStream(), 8 * 1024)` 一次性包装输入流，避免旧代码两次 `c.getInputStream()` 逐字节 `read()` 造成的首字节丢失。
3. `readLine(in, MAX_HTTP_LINE_BYTES)` 取请求行；如果读到 `IOException`，记录 `proxy request line unreadable, closing (...)` 并 `return null`。
4. `requestLine.split(" ")` 后要求长度 ≥ 2；否则返回 400 的 `Bad Request`。
5. `for (int i = 1; i < MAX_HEADER_LINES; i++)` 循环解析头：
   - 每次 `readLine` 抛出 `IOException` 时记录 `proxy request headers unreadable req=... (...)` 并 `return null`。
   - 空行结束头部解析。
   - 只把合法的 `range` 头存入 `HttpReq`；其余本机回环头一律不接受。
6. 若循环走完仍未遇到空行，记录 `proxy request headers exceed ... lines req=..., rejecting`，返回 431，并 `return null`。
7. `finally` 分支无条件 `c.setSoTimeout(READ_TIMEOUT_MS)`，把 5 秒头阶段预算换回 30 秒上游预算。

`readLine(InputStream in, int maxBytes)` 则以 1024 字节为单位块读，遇到 LF 返回字符串；字符数超过 `maxBytes` 时抛出 `java.io.IOException`；EOF 返回 null。这个方法同时服务于请求行与请求头，因此 `MAX_HTTP_LINE_BYTES` 既是请求行行长阈值，也是所有头部字节的单行上限。

### readRequest 对调用方的归因口径

`handle` 中 `HttpReq req = readRequest(c); if (req == null) return;` 意味着：所有“读不出合法请求”的分支都不继续转发，而是在各自分支写出 400/431 或关闭连接。日志关键词包括：

- `proxy request line unreadable, closing (SocketTimeoutException): ...`
- `proxy malformed request line: ...`
- `proxy request headers unreadable req=<kind> (<IOException 名>): ...`
- `proxy request headers exceed 200 lines req=<kind>, rejecting`

`diag` 在 `readRequest` 返回时仍为 `req=none`，因此这部分问题会被归入“连接失败”大类；但如果异常来自 OkHttp 之外的上游阶段，`handle` 中的 `try / finally` 仍可借助剩余 `diag` 与耗时区分“请求头阶段”和“转发阶段”。这也是本次修订强调“不要把 readRequest 的失败混进常规 401/403 归因日志”的原因。

### 按上游主机的短时熔断

`UpstreamBreaker` 是一个进程内、不跨进程落盘的熔断器，构造参数分别是：

- `tripCount`：最少 `Math.max(1, tripCount)`，保证判定逻辑不会除以或按 0 计数。
- `windowMs`：失败计数窗口。
- `breakMs`：进入 break 后禁止回源的时长。
- `hostCap`：统计项上限，默认按传入值取最大 1 的上限。

内部 `Stat` 保存 `lastFailureAt`、`failures` 和 `breakUntil`；`stats` 是 `accessOrder=true` 的 `LinkedHashMap`，并通过 `Collections.synchronizedMap` 保证读写同步，LRU 淘汰在 `removeEldestEntry` 中按 `UpstreamBreaker.hostCap` 剪裁。

| 方法 | 返回值 | 语义 |
| --- | --- | --- |
| `noteFailure(host, now)` | `true` 表示刚刚触发熔断 | 距上次失败超过窗口则重计；失败数 ≥ tripCount 且未到 breakUntil 时写入 breakUntil，并把 failures 清零 |
| `remainingMs(host, now)` | 0 = 放行，> 0 = 还需等待的毫秒 | breakUntil ≤ now 时先清空旧状态再放行；到期不清零会令恢复后的第一次抖动再次熔断，因此实现中会重置 `breakUntil` 和 `failures` |
| `clear(host)` | void | 一次 2xx/3xx 后可用响应即遗忘该主机失败节奏 |

`LocalProxyPlugin` 在模块级初始化：

- `UPSTREAM_WINDOW_MS = 60_000L`。
- `UPSTREAM_TRIP_COUNT = 3`。
- `UPSTREAM_BREAK_MS = 60_000L`。
- `MAX_UPSTREAM_HOSTS = 64`。
- `private final UpstreamBreaker upstream = new UpstreamBreaker(UPSTREAM_TRIP_COUNT, UPSTREAM_WINDOW_MS, UPSTREAM_BREAK_MS, MAX_UPSTREAM_HOSTS);`

熔断判定由 `noteUpstreamFailure(String url, String reason)` 完成：先用 `upstreamHost(url)` 抽主机；`hostOf` 解析失败时返回 `"unparsed"`，`upstreamHost` 把空主机或 `"unparsed"` 统一视为 null，此时**宁可不熔断也不把一堆解析不了的地址并成一条死线路**。一旦 `upstream.noteFailure(host, SystemClock.elapsedRealtime())` 返回 true，就打印一行固定模板日志，包含 host、`UPSTREAM_BREAK_MS`、`UPSTREAM_TRIP_COUNT` 与 `UPSTREAM_WINDOW_MS`，并以 `brief(reason, 90)` 截断具体失败原因。

### forward 中的熔断检查、剩余时长与 upstreamp-broken 日志

`forward()` 的主体顺序值得逐条确认：

1. 解析 `redirectCacheKey(token, target.url)`，命中缓存则直接覆盖 `url`。
2. `String brokenHost = upstreamHost(url); long breakLeft = brokenHost == null ? 0L : upstream.remainingMs(brokenHost, SystemClock.elapsedRealtime());`
3. `if (breakLeft > 0)`：
   - 调用 `logUpstreamStatus("upstream-broken status=503", 503, hostKind + " reason=broken remaining=" + breakLeft + "ms range=...", -1L)`。
   - 直接 `writeSimple(client, 503, "Upstream Temporarily Broken")` 并 `return`。
4. `buildRequest(target, url, range).build()`。
5. `httpClient.newCall(request).execute()`；catch 分支把连接失败或读到一半的超时登记为上游失败后 `throw e`。
6. `int status = response.code();`。
7. 最多 `MAX_REDIRECTS` 次 3xx 跳转；跳转期间的 `IOException` 会携带 `redirect hop N` 后缀再次进入 `noteUpstreamFailure`。
8. 成功分支中，对 `status < 400` 用 `upstream.clear(host)` 提前放行。
9. `status >= 500` 按一次上游失败登记；`4xx` 不登记，因为它们代表“这次请求的内容不对”，熔断另一台主机并不能解决问题。
10. 最终 `if (status >= 300) logUpstreamStatus(...)`，带上主机、`pathOf(url)` 与 `range`，以及从 `upstreamStartedAt` 算出的上游耗时。

值得注意的是：熔断检查放在 `buildRequest` 之前，但在 3xx 跳转解析之后。注释解释了这一点——缓存指向的 CDN 也可能是当前正在熔断的主机。

upstream-broken 日志的去抖键是字符串 `"upstream-broken status=503"`，因此同一分钟内对同一个主机连续 503 只会发一次“首次立即记 + 后续计入 repeat”的组合；它没有附加 URL 主机，这是刻意的——熔断本身就是按主机维度保护的聚合行为，不需要用每一条 503 日志重复证明同一件事。真正需要逐条确认的是跳转完成后的 `hostKind + " status=" + status` 键，它记录了真实上游返回的 path 与 range。

```mermaid
flowchart TD
    Forward["forward(client, target, range, token, hostKind)"] --> Cache["查找 302 跳转缓存"]
    Cache --> Host["upstreamHost(url)"]
    Host --> Remaining["upstream.remainingMs(host,<br/>elapsedRealtime())"]
    Remaining --> Check{"breakLeft > 0？"}
    Check -->|是| Broken["logUpstreamStatus(\"upstream-broken status=503\",<br/>503, hostKind + ' reason=broken<br/>remaining=Xms range=...' , -1L)"]
    Broken --> Write503["writeSimple(503, 'Upstream Temporarily Broken')<br/>return"]
    Check -->|否| Exec["httpClient.newCall(request).execute()"]
    Exec --> Catch{"IOException？"}
    Catch -->|是| FailNote["noteUpstreamFailure(url, 异常类型)<br/>throw e"]
    Catch -->|否| Redirect["最多 6 次 3xx 跳转"]
    Redirect --> Status["读取 status"]
    Status --> Success{"status < 400？"}
    Success -->|是| Clear["upstream.clear(host)"]
    Success -->|否| Fifth{"status >= 500？"}
    Fifth -->|是| Count["noteUpstreamFailure(url, 'status=' + status)"]
    Fifth -->|否| NoAction["4xx 不算熔断依据"]
    Clear --> MaybeLog["status >= 300 仍记录 hostKind status=...]
    Count --> MaybeLog
    NoAction --> MaybeLog
    MaybeLog --> WriteBack["流式回写或清单重写"]
```

**图示来源**
- [LocalProxyPlugin.java:508-770](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L508-L770)
- [UpstreamBreaker.java:20-108](file://android/app/src/main/java/com/qoder/cinema/UpstreamBreaker.java#L20-L108)

### UpstreamBreaker 的时序细节

`noteFailure(host, now)` 在 `synchronized (stats)` 中的顺序是：

1. `stat.failures` 在 `now - stat.lastFailureAt > windowMs` 时被重置为 0。
2. `stat.lastFailureAt = now`。
3. `stat.failures++`。
4. 若 `failures >= tripCount` 且 `stat.breakUntil <= now`，写入 `breakUntil = now + breakMs`、`failures = 0`，并返回 true。

这个实现有一个需要特别注意的点：**进入 break 时把 failures 清零**。此后再次调用 `noteFailure` 的累计值会从 0 开始；真正的“熔断窗口”由 `breakUntil - now` 表达，而不是 failures 字段。

`remainingMs(host, now)` 的顺序则是：

1. 找不到 stat → 返回 0。
2. `breakUntil <= now` → 先清理旧状态，再返回 0。
3. 否则返回 `breakUntil - now`。

`clear(host)` 只写入，不走 `breakUntil <= now` 的清理分支，因为它本身就在 `synchronized (stats)` 内。

| 场景 | noteFailure | remainingMs | 后续 behavior |
| --- | --- | --- | --- |
| 第一次失败 | `failures = 1`，返回 false | 0 | 继续回源 |
| 60s 内累计到 3 次 | `breakUntil = now + 60000`，返回 true | `≤ 60000` | 下一条请求立即 503 |
| break 期间收到 2xx | `clear` 置 `failures = 0`、`breakUntil = 0` | 0 | 提前恢复 |
| break 到期 | `remainingMs` 清理后返回 0 | 0 | 自然恢复，不计额外失败 |
| 主机无法解析 | `noteFailure(null, ...)` 在方法开头 `return false` | 0 | 既不熔断也不阻断 |

### 与上游状态码日志的配合

`logUpstreamStatus(dedupeKey, status, details, elapsedMs)` 仍是 P0-2 的聚合入口。它基于 `(dedupeKey, status)` 去抖，最多 `MAX_UPSTREAM_LOG_KEYS = 64` 条键，窗口内重复请求累计 `repeat`，到期后把重复数附在下一条日志上。新增的 upstream-broken 分支也走同一个表，区别是：

- 键固定为 `"upstream-broken status=503"`。
- `details` 包含 `hostKind`、`reason=broken`、`remaining=Xms` 与 `range`。
- `elapsedMs` 固定为 `-1`，因此最终字符串里不会出现 “in -1ms”。

这符合 P2-6 的取舍：**熔断是高频抑制手段，不需要和每个上游返回状态一样详细；但它必须留下 503、主机类型、剩余时长和请求种类，才能让排查者知道“这条连接是被熔断拦下的，而不是上游真的没回”。**

### 常见问题定位

| 现象 | 优先查看的线索 | 下一步 |
| --- | --- | --- |
| 播放请求完全没有进入转发 | `proxy request line unreadable`、`proxy malformed request line`、`proxy request headers exceed ...` | 这类问题在 `readRequest` 阶段就终止；`diag` 为 `req=none`，不要把它归因到上游 401/403 上 |
| 5 秒内客户端断开 | `readRequest` 中 `HEADER_READ_TIMEOUT_MS` 的 `SocketTimeoutException` | 通常是预连接、页面切走的半途请求或半开连接；检查客户端是否存在空闲 keep-alive 长尾 |
| 同一主机在短时间内持续报 503 | `"proxy upstream status=503"` 或 `"upstream-broken status=503"` | 先看 `remaining=Xms` 判断是否还在 60s 熔断窗口 |
| 同一主机 2xx 后突然又熔断 | `UpstreamBreaker.noteFailure` 是否被 `IOException` 分支、`stream:` 分支或 3xx 跳转 catch 误调用 | 只有 5xx、连接失败与流中途断才算上游失败；4xx 不登记 |
| 熔断窗口已到但仍 503 | `remainingMs` 是否被其他并发写入抢占；检查日志里是否存在新的 `noteFailure` 调用点 | 若 `breakUntil` 一直为正，说明窗口内又一次失败重新更新了 `breakUntil` |
| 某主机始终不被熔断，但线程池仍被拖慢 | `hostOf(url)` 返回 `"unparsed"`，`upstreamHost` 将其变成 null | 主机不健全时宁可不断链；排查 URL 是否含残缺 Scheme 或 Query |

**本节来源**
- [LocalProxyPlugin.java:1-140](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L1-L140)
- [LocalProxyPlugin.java:325-345](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L325-L345)
- [LocalProxyPlugin.java:508-814](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L508-L814)
- [UpstreamBreaker.java:1-108](file://android/app/src/main/java/com/qoder/cinema/UpstreamBreaker.java#L1-L108)

## 依赖关系与耦合分析

```mermaid
graph LR
    PlayerTypes["types.ts<br/>PlayableEngine 接口"] --> VideoEngine["VideoEngine.ts"]
    PlayerTypes --> HlsEngine["HlsEngine.ts"]
    PlayerTypes --> NativeEngine["NativeEngine.ts"]

    SourceGuard["sourceGuard.ts"] --> HlsEngine
    SourceGuard --> NativeEngine
    SharedErrors["errors.ts"] --> All["各引擎与控制器"]
    SharedFail["sourceFailure.ts"] --> Errors["错误分类/文案"]

    HlsEngine --> VideoEngine
    NativeEngine --> ExoPlugin["exoPlayerPlugin.ts"]
    PlayerController["PlayerController.ts"] --> VideoEngine
    PlayerController --> HlsEngine
    PlayerController --> NativeEngine
    PlayerController --> ExoPlugin
    PlayerController --> SourceGuard
    PlayerController --> Handoff["waitForEngineHandoff()"]

    View["PlayerView.vue"] --> Playback["usePlaybackSession.ts"]
    View --> Diagnostics["usePlayerDiagnostics.ts"]
    View --> Tracks["usePlayerTracks.ts"]
    View --> PlayerController
    Playback --> Failover["failoverSession (模块级)"]
    Playback --> PlayerController
    Diagnostics --> PlayerStore["playerStore.engineKind"]
    Tracks --> PlayerController
    Tracks --> PlayerStore
    LocalProxy["LocalProxyPlugin.java<br/>非 2xx 日志、超时拆分与熔断"] -.-> ExoPlugin
```

**图示来源**
- [types.ts:105-186](file://src/player/types.ts#L105-L186)
- [HlsEngine.ts:1-50](file://src/player/HlsEngine.ts#L1-L50)
- [NativeEngine.ts:1-40](file://src/player/NativeEngine.ts#L1-L40)
- [PlayerController.ts:1-50](file://src/player/PlayerController.ts#L1-L50)
- [PlayerController.ts:165-190](file://src/player/PlayerController.ts#L165-190)
- [usePlaybackSession.ts:1-30](file://src/composables/usePlaybackSession.ts#L1-L30)
- [usePlayerDiagnostics.ts:58-78](file://src/composables/usePlayerDiagnostics.ts#L58-L78)
- [usePlayerTracks.ts:1-30](file://src/composables/usePlayerTracks.ts#L1-L30)
- [LocalProxyPlugin.java:325-345](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L325-L345)
- [UpstreamBreaker.java:1-108](file://android/app/src/main/java/com/qoder/cinema/UpstreamBreaker.java#L1-L108)

### 耦合要点

1. **PlayableEngine 解耦引擎实现**  
   UI 和业务只依赖 `PlayableEngine` 的公开方法，不需要感知使用的是浏览器视频标签还是 ExoPlayer。
2. **HlsEngine 强依赖 VideoEngine**  
   HlsEngine 复用 VideoEngine 的视频元素、事件和帧统计；这是合理组合而非循环依赖。
3. **NativeEngine 依赖 exoPlayerPlugin 类型契约**  
   新能力若只新增于 JS 类而没有在 `exoPlayerPlugin.ts` 中声明，会导致运行时找不到方法；当前代码通过局部类型和可选探测缓解此风险。
4. **SourceGuard 与 errors 解耦 shared 和 player**  
   `DASH_UNSUPPORTED_MESSAGE` 放在 shared，避免 shared 反向依赖 player；错误码和用户文案也集中在 `errors.ts`。
5. **NativeEngine 到 `E_FAKE_SOURCE_CONTENT` 的单向分流**  
   该错误码是新增的专用分支，目的是把“伪播放清单”从通用解码错误中剥离出来，不影响其它 IO、超时和本地容器损坏的处置。
6. **B3 后 View 与引擎之间多出两条细管道**  
   `usePlaybackSession` 通过 `controller()` getter 访问当前 `PlayerController`，而不用保存构造引用；`usePlayerDiagnostics` 监听 `player.engineKind` 做诊断写入。两者都不复制引擎决策的结果，只消费状态变化。
7. **`usePlayerTracks` 以 getter 形式接入 controller**  
   因为它在 `usePlayerTracks` 中被引用，而 `controller()` 必须在 `onMounted` 之后才有值；模块内部只做空指针快速退出，不做全局寻找。
8. **本地代理的非 2xx 日志与熔断不归约 JS 端职责**  
   `LocalProxyPlugin` 不负责把状态码翻译成 `E_HTTP_401` 等业务码，也不把请求头异常翻译为上游 4xx/5xx。它只做“主机 + 路径 + Range + 耗时 + 重复计数”与“60s 内三次失败的短期熔断”，JS 的 `httpStatusFromText` / `httpPlayError` / `toLoadError` / `toPlayError` 才是最终的错误码与重试归属层。
9. **引擎回退的两条路共享同一帧余量原语**  
   两个 `await waitForEngineHandoff()` 都挂在同一个 `ENGINE_HANDOFF_GRACE_MS` 上，新增其它回退分支时应优先复用该函数，而不是复制自己的 setTimeout/rAF 计时。
10. **P2-6 的 `readRequest` 与 `forward` 是两个互不重复的防线**  
   `readRequest` 负责“请求能不能被我们正确读取”，返回 null 表示这条连接不必继续处理；`forward` 中的 `upstream.remainingMs(...)` 负责“上游这条主机现在是不是还在一分钟的惩罚窗口”。两者共用同一 `SYSTEM_CLOCK` 口径，但前者不碰 `UpstreamBreaker`，后者只对连接失败、5xx 和流中断登记失败。

**本节来源**
- [types.ts:105-186](file://src/player/types.ts#L105-L186)
- [LocalProxyPlugin.java:325-345](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L325-L345)
- [LocalProxyPlugin.java:508-814](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L508-L814)
- [UpstreamBreaker.java:20-108](file://android/app/src/main/java/com/qoder/cinema/UpstreamBreaker.java#L20-L108)
- [NativeEngine.ts:974-1043](file://src/player/NativeEngine.ts#L974-L1043)
- [usePlaybackSession.ts:1-30](file://src/composables/usePlaybackSession.ts#L1-L30)
- [usePlayerDiagnostics.ts:63-78](file://src/composables/usePlayerDiagnostics.ts#L63-L78)
- [usePlayerTracks.ts:80-120](file://src/composables/usePlayerTracks.ts#L80-L120)
- [PlayerController.ts:165-190](file://src/player/PlayerController.ts#L165-190)

## 性能特征与调优点

| 引擎 | 典型瓶颈 | 已有优化 | 可进一步优化点 |
| --- | --- | --- | --- |
| VideoEngine | 首帧解码慢、HEVC 等编码在 WebView 上黑屏；时长未知时续播 seek 被压成 0 | 帧统计、第一帧观察、`getFrameStats`、挂起式 `flushPendingSeek` | 对已知不支持的容器/编码可提前降级；持续监听 `durationchange` 直到 `duration > 0` 再补落目标 |
| HlsEngine | 首清单到首帧、频繁 ABR 切换、弱网分片超时 | startFragPrefetch、2Mbps 预估、缩短 starve/loading timeout、按需增大高码率缓冲 | 可按历史带宽曲线调 `abrEwmaDefaultEstimate` |
| NativeEngine | 原生 plugin 方法缺失、Surface 尺寸不稳定、进度轮询开销 | sessionId/requestGeneration、rect watch、`callOptional`、每 1 秒轮询 | 可根据屏幕刷新率或空闲状态降低轮询频率 |
| 引擎链整体 | 路由重建丢失换线预算 | `failoverSession` 模块级、`shallowRef` 句柄 | 避免把兜底状态搬回组件实例 ref |
| 轨道偏好 | 一次 `onTracksChanged` 连发多份快照 | 按域各自 `textPrefDone` / `audioPrefDone` | 可在极高频回调中对快照加防抖窗口 |
| 本地代理上游状态码 | 死链反复 401 淹没诊断 | `UPSTREAM_LOG_WINDOW_MS` 与 `MAX_UPSTREAM_LOG_KEYS` 去抖 | 可考虑按 `hostKind` 单独限流，但仍不能牺牲首次上报 |
| 引擎回退 | 回退时同步拆旧 + 起新引发 BLASTBufferQueue 竞争 | `disposeLoadingEngine` 前置、rAF + 96ms backstop 余量 | 仅在回退两条路使用，不要在正常切集分支引入额外等待 |
| 本地代理请求头 | 无缓冲逐字节 read + 无行长与行数上限 | BufferedInputStream + `MAX_HTTP_LINE_BYTES` + `MAX_HEADER_LINES` | 无需继续扩大行缓冲；超限应由 400/431 终止连接 |
| 本地代理上游熔断 | 同一主机反复失败耗尽 4~8 线程池 | `UPSTREAM_WINDOW_MS = 60s`、`UPSTREAM_TRIP_COUNT = 3`、`UPSTREAM_BREAK_MS = 60s` | 如需更严格的单实例保护，可增加 per-request 配额，但不要破坏 `clear()` 提前放行 |

**本节来源**
- [HlsEngine.ts:100-220](file://src/player/HlsEngine.ts#L100-L220)
- [NativeEngine.ts:340-440](file://src/player/NativeEngine.ts#L340-L440)
- [NativeEngine.ts:420-520](file://src/player/NativeEngine.ts#L420-L520)
- [usePlaybackSession.ts:100-160](file://src/composables/usePlaybackSession.ts#L100-L160)
- [usePlayerTracks.ts:160-240](file://src/composables/usePlayerTracks.ts#L160-L240)
- [LocalProxyPlugin.java:200-814](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L200-L814)
- [UpstreamBreaker.java:20-108](file://android/app/src/main/java/com/qoder/cinema/UpstreamBreaker.java#L20-L108)
- [PlayerController.ts:165-190](file://src/player/PlayerController.ts#L165-L190)

## 常见异常与排错指南

### 一、HLS 首段延迟

#### 表现

- 列表解析很快，但首帧很慢。
- 首次选到低清晰度后跳到更高清晰度时短暂卡顿。
- 移动网络下出现分段超时。

#### 根因线索

- 清单解析完成，但首片段还未开始拉取或仍在排队。
- ABR 评估过于保守或激进。
- 弱网下 `fragLoadingTimeOut=20s`、`manifestLoadingTimeOut=8s` 已比较敏感，但仍可能遇到 CDN 冷加载。

#### 排查步骤

1. 查看 `HlsEngine` 日志中的 `networkError` 和 `mediaError`，确认是网络失败还是解码失败。
2. 观察 `levels` 和 `currentLevel` 是否在 `MANIFEST_PARSED` 后立即变化。
3. 如果是 VOD 场景，重点验证 `startFragPrefetch` 与 `testBandwidth=false` 的组合是否生效。
4. 若频繁切清导致闪烁，可考虑提高 `abrBandWidthFactor` 或 `abrBandWidthUpFactor`。

**本节来源**
- [HlsEngine.ts:100-220](file://src/player/HlsEngine.ts#L100-L220)

### 二、DRM 白屏或“视频解码失败”

#### 表现

- HLS 地址能打开，但进入解码后才报 `E_DECODE`。
- DASH `.mpd` 被当作普通地址，最终解码失败。
- 有些用户看到空白画面，但没有直观文案说明“本 App 不支持受保护内容”。

#### 根因线索

- 清单中有 `SAMPLE-AES`、`FAIRPLAY`、`WIDEVINE` 等非 AES-128 密钥方法。
- URL 末尾 fragment 带 `#EXT-X-KEY`。
- 顶层清单没解密标识，只有变体清单有。

#### 正确修复路径

1. 通过 `detectUnsupportedSource` 或 `assertSourceSupported` 前置判断。
2. DASH 直接返回 `E_UNSUPPORTED_FORMAT`。
3. DRM 清单返回 `E_DRM_PROTECTED`，不可重试。
4. UI 通过 `ERROR_MESSAGES` 和 `classifySourceFailure` 展示“暂不支持 DASH(.mpd) 格式”或“不支持受保护内容”。
5. 不要试图绕过 DRM 或用外部浏览器兜底，除非产品明确要求。

**本节来源**
- [sourceGuard.ts:200-320](file://src/player/sourceGuard.ts#L200-L320)
- [LocalProxyPlugin.java:325-345](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L325-L345)
- [NativeEngine.ts:974-1043](file://src/player/NativeEngine.ts#L974-L1043)

### 三、NativeEngine 类型不匹配

#### 常见现象

- `ExoPlayer.setAudioTrack is not a function`。
- `ExoPlayer.isPipActive is not a function`。
- 切后台行为不生效或崩溃。

#### 根因

- 安装包版本缺少新版桥接方法。
- JS 侧调用了一个同步方法，但 `.catch()` 无法捕获同步 `TypeError`。

#### 修复方式

- 用 `callOptional` 分支调用可能不存在的方法。
- 使用局部结构类型 `ExoPlayerExtBridge` 配合 try/catch 探测可选方法。
- 对 UI 能力（画中画、音轨列表）做 `try/catch` 兜底，并把异常记为 debug 日志而非播放失败。

**本节来源**
- [NativeEngine.ts:480-580](file://src/player/NativeEngine.ts#L480-L580)
- [exoPlayerPlugin.ts:160-235](file://src/native/exoPlayerPlugin.ts#L160-L235)

### 四、Web 与 Android 行为差异

| 方面 | Web VideoEngine/HlsEngine | Android NativeEngine |
| --- | --- | --- |
| 播放态来源 | `HTMLVideoElement` 事件 | `exostate` 事件 + `progress()` |
| 进度缓冲 | `video.buffered` | 用当前进度近似替代 |
| 首帧 | `requestVideoFrameCallback` / `totalVideoFrames` | `firstframe` + `hasVideoTrack` |
| DRM | 由 hls.js + SourceGuard 组合 | 由 `E_DRM_PROTECTED` / `not supported` 等原生错误码驱动 |
| 多清晰度 | `hls.levels` | ExoPlayer 视频轨道列表 |
| 画中画 | 视浏览器支持 | `ExoPlayer.enterPip/exitPip/isPipSupported/isPipActive` |
| 纯音频 | 正常走 video | `setAudioOnly` 收起 surface |
| Surface 黑屏 | 可能表现为总帧数为 0 | 通过 `surfaceValid`、`firstFrameRendered` 诊断 |
| 内嵌轨道回调 | 不适用 | 一次 `onTracksChanged` 连发 textTracks 与 embeddedTracks |
| 非 2xx 来源 | 一般由 fetch/XHR 或 MediaError 表达 | 本地代理先记录主机/路径/Range/耗时，JS 从报错文本提取 HTTP 状态码 |

**本节来源**
- [VideoEngine.ts:140-210](file://src/player/VideoEngine.ts#L140-L210)
- [NativeEngine.ts:340-440](file://src/player/NativeEngine.ts#L340-L440)
- [NativeEngine.ts:740-860](file://src/player/NativeEngine.ts#L740-L860)
- [usePlayerTracks.ts:160-240](file://src/composables/usePlayerTracks.ts#L160-L240)

### 五、续播位置在 `duration` 未上报时被压成 0

#### 表现

原生引擎超时回退到 WebView 后，界面从 `00:00` 起播，续播位置整轮丢失；真机读数中常见的 `prepare startPositionMs` 被解释器接受，但最终没有生效。

#### 根因

`VideoEngine.seek()` 旧实现调用 `Math.min(sec, this.getDuration())`。`getDuration()` 会把 `NaN` 或 `0` 的浏览器时长归一化为 0；在 Android WebView 的 HLS 场景中，`loadedmetadata` 到达时时长常常仍未上报，于是续播位置被强制夹成 0。

#### 已落地的修复

1. 把上界判断收窄为“只有 `duration > 0` 才用 `Math.min(Math.max(0, sec), duration)`；否则用 `Math.max(0, sec)`。
2. 用 `pendingSeekSec: number | null` 记录目标，不再把 0 当作最终位置。
3. `flushPendingSeek()` 只在 `video.duration > 0`、`pendingSeekSec !== null` 且未到目标 1 秒范围内时才写入 `currentTime`；写入前先把字段置空，避免重复落地。
4. `loadedmetadata` 与 `durationchange` 都成为唤醒点；Android WebView 可能在 `loadedmetadata` 阶段就拿到 `duration`，因此不应只依赖 `durationchange`。
5. `load()` 中 `pendingSeekSec = null`，让下一条媒体的挂起目标不泄露到新流。
6. 测试覆盖“时长未知时 seek 不被夹成 0”“`durationchange` 落地挂起目标”“`loadedmetadata` 落地挂起目标”“时长已知立即定位”“越界仍被时长夹住”“挂起只补一次”“换源作废挂起”七个事实。

排错时，应优先用相同的方式 mock `duration` 的 getter/setter，再断言 `engine.video.currentTime` 或测试 stub 暴露的 `time`；不要只断言 `duration`，否则测不出 WebView 对 `currentTime` 的静默丢弃。

**本节来源**
- [VideoEngine.ts:24-45](file://src/player/VideoEngine.ts#L24-L45)
- [VideoEngine.ts:91-142](file://src/player/VideoEngine.ts#L91-L142)
- [videoEngineResumeSeek.spec.ts:31-160](file://tests/player/videoEngineResumeSeek.spec.ts#L31-L160)

### 六、原生返回无效播放清单

#### 表现

- 地址可以 HTTP 200 返回。
- `HlsEngine` 或 ExoPlayer 在解析阶段失败。
- 旧实现可能把它折叠成“格式不支持”或“解码失败”，甚至出现“格式不支持：”这样的不完整提示。

#### 根因

当服务端返回的不是有效播放清单，而 `errorCodeName` 被原生确定为 `ERROR_CODE_PARSING_MANIFEST_MALFORMED` 时，这条错误应当表达“线路内容不正确”，不能当作本地解码器失效。

#### 正确做法

- NativeEngine 的 `toPlayError` 识别该错误名后，返回 `E_FAKE_SOURCE_CONTENT` 和“该线路返回的正文不是有效播放清单，请更换线路或源”。
- 仅命中 `PARSING_MANIFEST_MALFORMED`，不波及 `*_CONTAINER_MALFORMED` 等本地损坏。
- UI 按“伪内容”分类，不建议简单地把这条错误全部等同于未知解码错误。
- 由于 `E_FAKE_SOURCE_CONTENT` 已加入 `FAILOVER_ERROR_CODES`，自动换线/换源仍然是合法动作，但必须保证“只换线路，不换到另一条也返回同样伪内容”的源。

**本节来源**
- [NativeEngine.ts:992-1043](file://src/player/NativeEngine.ts#L992-L1043)
- [usePlaybackSession.ts:80-120](file://src/composables/usePlaybackSession.ts#L80-L120)

### 七、Web 端“格式不支持：”悬空文案

#### 表现

用户在 `MEDIA_ERR_SRC_NOT_SUPPORTED` 或同类解码失败后，看到标题中带着冒号但没有原因的提示。

#### 根因

Android WebView 上 MediaError 的 `message` 经常是空字符串；之前的空值合并无法区分空串，于是模板拼出 `格式不支持：`。

#### 正确做法

把 VideoEngine 的 `onError` 改用 `mediaError?.message?.trim() || '未给出原因'`，再套进对应错误信息模板。无论错误码是 `E_NETWORK`、`E_DECODE` 还是 `E_UNSUPPORTED_FORMAT`，用户都能看到完整可读原因。

**本节来源**
- [VideoEngine.ts:78-110](file://src/player/VideoEngine.ts#L78-L110)

### 八、401/402/403 被误判为普通解码错误

#### 表现

- m3u8、分片或密钥请求返回 401/402/403。
- 用户只看到通用播放失败。
- 日志里没有清楚指出是过期签名 key、计费网关拦截还是防盗链。
- 旧实现可能让失败再次进入内置引擎，进一步混淆诊断。

#### 根因

这类失败不是 WebView 解码能力问题，而是远端明确拒绝。由于 HLS 清单、分片和密钥会经本地代理转发，真正知道“哪个 host、哪条 path、哪个 Range、花费多少毫秒”的环节是 `LocalProxyPlugin.forward()`。若只在 JS 侧看错误码，就无法区分它们是清单、密钥还是分片请求。

#### 已落地处理

1. `forward()` 在完成所有 3xx 跳转后，对所有 `status >= 300` 的请求调用 `logUpstreamStatus()`。
2. 日志键是 `hostKind + " status=" + status`，内容包含 host、path 与 range，并通过 `UPSTREAM_LOG_WINDOW_MS` 与 `repeat` 抑制死链风暴。
3. JS 端 `toLoadError` 与 `toPlayError` 从 message 或 `causeChain` 中抽出 401/402/403/…，经 `httpStatusToErrorCode` 映射后，把 402 统一为 `E_SOURCE_UNAVAILABLE`，其余按标准 HTTP 错误码输出。
4. 测试通过 `it.each([401, 402, 403])` 确认：日志类别是“原生 HLS 地址失效，交回页面重新获取”，不产生“播放中引擎报错”，不会残留 `video` DOM，也不会继续调用内置引擎。

```mermaid
flowchart TD
    Failure["原生 prepare 失败"] --> Text["取出 message 与 errorCodeName"]
    Text --> Extract{"causeChain 或 message<br/>含 Response code 吗？"}
    Extract -->|否| Other["交给 IO/超时/解码常规分支"]
    Extract -->|是| Parse["httpStatusFromText(text)"]
    Parse --> Map["httpPlayError(status)"]
    Map --> Choice{"status 是 401/402/403？"}
    Choice -->|401| E401["E_HTTP_401"]
    Choice -->|402| E402["E_SOURCE_UNAVAILABLE"]
    Choice -->|403| E403["E_HTTP_403"]
    Choice -->|其它| EGeneric["httpStatusToErrorCode(status)"]
    E401 --> Refresh["record ‘原生 HLS 地址失效’<br/>交给页面刷新"]
    E402 --> Refresh
    E403 --> Refresh
    EGeneric --> Refresh
```

**图示来源**
- [NativeEngine.ts:974-1043](file://src/player/NativeEngine.ts#L974-L1043)
- [engineChainLogging.spec.ts:414-463](file://tests/player/engineChainLogging.spec.ts#L414-L463)

### 九、自动换线无效或反复切线

#### 典型症状

- 报错弹出来了，但没有自动换下一条线路。
- 路由 key 重建后，原本有效的“再试 N 条线路”额度归零。
- 用户在 A 线和 B 线之间反复跳转。

#### 排查顺序

1. **错误码是否在 `FAILOVER_ERROR_CODES` 内？** 不在则自动兜底直接被拒。
2. **当前是否已有 `failoverRunning` 或未完成的换线/换源导航？** 是的话 `runFailover` 直接退出，避免竞争条件。
3. **是否命中 `pendingLineSwitchEpisode` 或 `pendingMediaSwitch`？** 这两个标记用于让路由 watcher 跳过自己发起的那一次加载。
4. **目标线路是否存在同一集号？** 不存在会提示并保持原线路，不会用第 1 集冒充切线成功。
5. **是否 `auto: true` 却被回滚了原线路？** 正常行为是不回滚；若发现回滚，说明调用方传入的 `opts.auto` 不是 `true`。
6. **换源是否超 5 个候选或 12s 超时？** 超出时只取已完成的候选；没有成功候选时交回错误面板。

**本节来源**
- [usePlaybackSession.ts:120-330](file://src/composables/usePlaybackSession.ts#L120-L330)
- [PlayerView.vue:2202-2224](file://src/views/PlayerView.vue#L2202-L2224)

### 十、诊断中没有引擎切换记录

#### 表现

导出播放诊断包后，“引擎”字段只有首项，看不出 `video → hls → native`。

#### 根因

- `usePlayerDiagnostics` 是通过 `watch(() => player.engineKind, fn)` 观察 `playerStore.engineKind`。
- 如果 View 没有把最新的 `player.engineKind` 同步进 store，或 store 在重建时被丢弃，就不会触发 watch。
- 另外，引擎链代次通过 `engineAttempt` 与 `engineLoadingAttempt` 隔离，旧引擎事件的写入会被判定过期，这一点与诊断写入无关，但如果混淆两者，可能在排查时误判。

#### 修复方式

确认 `usePlayerController` 或 `usePlayerStore` 中 `engineKind` 的 setter 始终在引擎挂载成功、切换或销毁处更新；不要在 `PlayerController` 内部直接写 store，而应由统一订阅点同步。

**本节来源**
- [usePlayerDiagnostics.ts:63-78](file://src/composables/usePlayerDiagnostics.ts#L63-L78)
- [PlayerController.ts:304-310](file://src/player/PlayerController.ts#L304-L310)

### 十一、切集后音轨菜单停在默认轨

#### 表现

- 用户在 A 集选了“国语 5.1”，切到 B 集后再次切回 A 集，菜单又回到英文或其他默认音轨。
- 切线后同样的现象也会出现。
- 日志里能看到 `轨道偏好下发`，但 payload 的 `audioIds` 为空；或者完全看不到这条日志。

#### 根因链条

1. 原生一次 `onTracksChanged` 会连发 `textTracks` 与 `embeddedTracks` 两推。
2. 第一份推送只有字幕轨道，但 `loaded` 已被翻为 true。
3. 若整体只设一个 `prefDone`，这份半截快照就会消费闸门。
4. 第二份推送虽然带了真实音轨，也不会再调用 `setAudioTrack`。
5. 如果切集过程中先到的旧快照比本集的重置更早到达，又会用旧 `mediaId:episodeId` 把本集 key 永久占住。

#### 排查清单

- 用设备日志筛选 `轨道偏好下发`，确认 `applyText`、`applyAudio`、`audioIds` 的实际值。
- 若 `applyAudio` 一直是 `false` 而 `audioIds` 为空，说明闸门没有放行，应核对 `embeddedTracks.value.audio.length` 与 `audioPrefDone`。
- 若整条日志都不出现，先检查 `embeddedTracks.loaded` 是否真的由 false 转 true，再检查 `trackPrefsAppliedFor` 是否被上一行遗留的 key 拦下。
- 用 `tests/composables/playerTracks.spec.ts` 中的「半截快照」和「切集旧快照」两段测试做回归验证；它们模拟的是相同的竞态形状，可以直接跑单测确认改动没有破坏闸门开关。

**本节来源**
- [usePlayerTracks.ts:80-165](file://src/composables/usePlayerTracks.ts#L80-L165)
- [usePlayerTracks.ts:165-240](file://src/composables/usePlayerTracks.ts#L165-L240)
- [playerTracks.spec.ts:210-340](file://tests/composables/playerTracks.spec.ts#L210-L340)

### 十二、本地代理上游状态码日志太多或太少

#### 过多

- 死链接会让每个分片连续 401。
- 如果按每次请求都写完整日志，诊断包会被中间的分片日志淹没。

现有做法是按去抖键“主机 + status 值”累计 `repeat`，每 30 秒写一条汇总，并限制上游状态码日志最多 64 个键。因此应优先相信“这条 host 的某个状态码短时间内发生了 N 次”，而不是期待看到相同地址的每条 N 条日志。

#### 过少

- 401/402/403 必须出现在日志中，否则无法区分过期签名 key、防盗链和节点失效。
- 如果只看到 `E_HTTP_401` 却没有主机、路径或耗时信息，应先确认 `forward()` 是否在 `status >= 300` 分支打了日志，再检查 `logUpstreamStatus` 的去抖键是否与上游实际返回的主机类型一致。
- 如果日志只有一条初始记录，后续重复请求都在窗口内，`repeat` 字段不会立即出现，要到下一个时间窗才输出；这是有意设计的缓冲，不代表失败消失。

**本节来源**
- [LocalProxyPlugin.java:325-345](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L325-L345)
- [LocalProxyPlugin.java:400-420](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L400-L420)

### 十三、引擎回退后仍发生 BLASTBufferQueue SIGSEGV

#### 表现

- 快速切集、手动重放、或“内置失败自动降级到原生”时，Crashlytics/Firebase 上报 `BLASTBufferQueue::acquireNextBufferLocked`。
- 崩溃通常不在 JavaScript 堆栈顶端，而在 RenderThread 或 SurfaceFlinger 线程。
- 旧实现只改了 Android 侧的 release 顺序（下一帧 release），但未在 JS 侧增加等待，导致拆旧与起新仍在同一帧。

#### 根因

`disposeLoadingEngine()` 执行完后，下一个语句就 `new NativeEngine().attach().load()`。即使原生层已经延迟 release，只要 JS 侧没有在 rAF 或 backstop 之后继续执行，仍然可能抢占到同一个 Surface 句柄序列，最终在 `acquireNextBufferLocked` 处崩溃。

#### 已落地的防护

- 在 `nativeAttemptError` 分支，只有当“地址失效”与“离线 .ts”两个 early-throw 条件都不满足时才 `await waitForEngineHandoff()`。
- 在 `webviewFailed && available` 分支，`disposeLoadingEngine(videoEngine)` 之后、`new NativeEngine()` 之前 `await waitForEngineHandoff()`。
- 常量 `ENGINE_HANDOFF_GRACE_MS = 32`，backstop 为 `3 × 32 = 96ms`；如果 rAF 不排（如页面销毁瞬间），则走 96ms 超时返回，绝不阻塞回退链。
- 注释明确：只在回退两条路使用此等待，正常切集的路径中间有取址与能力查询往返，不需要等多帧起播。

#### 排错与回归清单

| 检查项 | 期望结果 |
| --- | --- |
| 非回退的普通切集 | 不执行 `waitForEngineHandoff()` |
| 地址失效（401/402/403）分支 | 直接抛出，不走 `await` |
| 离线裸 `.ts` 失败分支 | 直接抛出 `E_UNSUPPORTED_FORMAT`，不走 `await` |
| rAF 不可用环境 | 96ms backstop 正常 resolve，回退继续 |
| `disposeLoadingEngine` 返回值 | 在 await 之前已执行完毕 |
| `setNativeAttempt(false, attempt)` | 在 await 之前执行，否则 await 结束后 `nativeAttemptError` 不可信 |
| `engineLoadingAttempt` | 应在 await 之后才被置空，否则新 native engine 的 event 会被旧 attempt 判定为过期 |
| 两次回退路径共用同一个等待函数 | 新增回退分支应复用 `waitForEngineHandoff()` |

```mermaid
flowchart TD
    TryNative["try 原生引擎 load"] --> CatchN["catch nativeError"]
    CatchN --> Stale{"destroyed / attempt 不符<br/>E_ABORTED / E_CANCELED？"}
    Stale -->|是| AbortN["disposeLoadingEngine(nativeEngine)<br/>throw E_ABORTED"]
    Stale -->|否| DisposeN["disposeLoadingEngine(nativeEngine)<br/>setNativeAttempt(false, attempt)"]
    DisposeN --> AddressCheck{"格式为 hls<br/>且地址失效？"}
    AddressCheck -->|是| ThrowA["记录 from=native to=resolve<br/>抛出 nativeError"]
    AddressCheck -->|否| TSCheck{"离线 + .ts？"}
    TSCheck -->|是| ThrowT["抛出 E_UNSUPPORTED_FORMAT"]
    TSCheck -->|否| Notice["emit notice('原生加载失败')"]
    Notice --> Grace["await waitForEngineHandoff()"]
    Grace --> Assert["assertEngineAttempt(attempt)"]
    Assert --> FallThrough["落入下方 WebView 分支"]

    TryWebView["try WebView engine load"] --> CatchV["catch shape"]
    CatchV --> StaleV{"destroyed / attempt 不符？"}
    StaleV -->|是| AbortV["disposeLoadingEngine(videoEngine)"]
    StaleV -->|否| DisposeV["disposeLoadingEngine(videoEngine)"]
    DisposeV --> Status["getExoPlayerStatus()"]
    Status --> Fallback{"webviewFailed && available？"}
    Fallback -->|否| Exhaust["收集两边合判错误并抛出"]
    Fallback -->|是| GraceV["await waitForEngineHandoff()"]
    GraceV --> NewNative["new NativeEngine → attach → load"]
```

**图示来源**
- [PlayerController.ts:165-190](file://src/player/PlayerController.ts#L165-190)
- [PlayerController.ts:740-770](file://src/player/PlayerController.ts#L740-L770)
- [PlayerController.ts:870-945](file://src/player/PlayerController.ts#L870-L945)

### 十四、引擎回退被 await 卡住，一直 loading

#### 表现

- 回退链不继续执行，`PlayerView` 一直停在 `loading`。
- 控制台没有报错，也没有 `emit('notice')`。
- 日志中没有 `waitForEngineHandoff`，也没有 `assertEngineAttempt` 抛出的 `E_ABORTED`。

#### 根因

如果 rAF 既不排任务、也没有 backstop，`waitForEngineHandoff()` 的 Promise 会永远不 resolve，`load()` 中的 `await` 永远不会返回。当前实现已经有 `setTimeout(finish, ENGINE_HANDOFF_GRACE_MS * 3)` 兜底，但任何新增的不 await 同一函数的路径都会破坏这个假设。

#### 排查方式

- 确认回退分支的 `disposeLoadingEngine()` 一定在 `await waitForEngineHandoff()` 之前执行。
- 确认 `finish()` 是幂等的 `done` 标志，没有被其它逻辑提前关闭。
- 在 rAF 禁用环境中跑一次回退流程，验证 96ms backstop 仍能正常推进到下一分支。
- 确认 await 之后的 `this.assertEngineAttempt(attempt)` 仍携带本次 attempt；一旦 `await` 期间发生了切集，它必须抛出 `E_ABORTED`，不能让旧 attempt 的新引擎覆盖 `this.engine`。

**本节来源**
- [PlayerController.ts:165-190](file://src/player/PlayerController.ts#L165-L190)
- [PlayerController.ts:750-770](file://src/player/PlayerController.ts#L750-L770)
- [PlayerController.ts:880-900](file://src/player/PlayerController.ts#L880-L900)

### 十五、Proxy 请求行不可读、400 或 431

#### 表现

- 播放一开始就失败，没有进入“原生 HLS 地址失效”或“播放中引擎报错”。
- 日志中出现 `proxy request line unreadable`、`proxy malformed request line`、`proxy request headers exceed ... lines`。
- `diag` 一直停留在 `req=none`，即使后续转发阶段也失败了。

#### 根因

`readRequest(c)` 在 `setSoTimeout(HEADER_READ_TIMEOUT_MS = 5_000)` 之后只读取一次输入流，再通过 `readLine(...)` 限制单行长为 `MAX_HTTP_LINE_BYTES = 8 * 1024`、总头行为 `MAX_HEADER_LINES = 200`。

| 分支 | 条件 | 返回值或写入 |
| --- | --- | --- |
| 行不可读 | `IOException` 来自请求行 | 返回 null，关闭连接，`diag` 保留 `req=none` |
| 畸形首行 | `requestLine.split(" ").length < 2` | 返回 400 `Bad Request` |
| 头阶段读取失败 | 读取任意头部行时抛出 `IOException` | 返回 null |
| 头过多 | 循环完 200 行仍无空行 | 返回 431 `Request Header Fields Too Large` |
| 正常结束 | 遇到空行或读到请求头结束 | 返回 `HttpReq`，`finally` 中恢复 `READ_TIMEOUT_MS` |

`handle` 在 `readRequest(c)` 返回 null 后直接 return，不会继续写 path、range、token、hostKind 或调用 `forward()`。因此这类问题与“上游返回 401/403”的日志是完全不同的类别，排查时要先判断 `diag` 是否已经进入 `host=... kind=... range=...` 阶段。

#### 排错清单

| 检查项 | 说明 |
| --- | --- |
| `req=none` 日志 | 连接在 `readRequest` 内终止；优先检查预连接、页面切走的半途请求或半开连接 |
| `socket read timeout` | 发生在 5 秒头阶段窗口内；不要把它解读为上游 30 秒读超时 |
| `malformed request line` | 客户端<docs>
# 视频引擎链：VideoEngine / HlsEngine / NativeEngine

<cite>

**本文引用的文件**
- [VideoEngine.ts](file://src/player/VideoEngine.ts)
- [HlsEngine.ts](file://src/player/HlsEngine.ts)
- [NativeEngine.ts](file://src/player/NativeEngine.ts)
- [exoPlayerPlugin.ts](file://src/native/exoPlayerPlugin.ts)
- [sourceGuard.ts](file://src/player/sourceGuard.ts)
- [types.ts](file://src/player/types.ts)
- [PlayerController.ts](file://src/player/PlayerController.ts)
- [usePlaybackSession.ts](file://src/composables/usePlaybackSession.ts)
- [usePlayerDiagnostics.ts](file://src/composables/usePlayerDiagnostics.ts)
- [usePlayerTracks.ts](file://src/composables/usePlayerTracks.ts)
- [playerTracks.spec.ts](file://tests/composables/playerTracks.spec.ts)
- [LocalProxyPlugin.java](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java)
- [UpstreamBreaker.java](file://android/app/src/main/java/com/qoder/cinema/UpstreamBreaker.java)
- [engineChainLogging.spec.ts](file://tests/player/engineChainLogging.spec.ts)
- [videoEngineResumeSeek.spec.ts](file://tests/player/videoEngineResumeSeek.spec.ts)
- [PlayerView.vue](file://src/views/PlayerView.vue)

</cite>

## 目录

1. [引言](#引言)
2. [工程定位与整体结构](#工程定位与整体结构)
3. [核心引擎接口与能力](#核心引擎接口与能力)
4. [体系结构总览](#体系结构总览)
5. [决策权归属：B3 重構后的三层职责](#决策权归属b3-重构后的三层职责)
6. [VideoEngine：HTMLVideoElement 封装](#videoenginehtmlvideoelement-封装)
7. [HlsEngine：HLS/MPEG-DASH 分片播放与懒初始化](#hlsmpeg-dash-分片播放与懒初始化)
8. [NativeEngine：ExoPlayer 原生桥接与失败归因](#nativeengineexoplayer-原生桥接与失败归因)
9. [SourceGuard：DASH/DRM 兼容性检测](#sourceguarddasm-drm-兼容性检测)
10. [播放器控制器与进度回调机制](#播放器控制器与进度回调机制)
11. [选集切换、失败自动换线与手动回退](#选集切换失败自动换线与手动回退)
12. [音轨域与字幕域各自的偏好闸门](#音轨域与字幕域各自的偏好闸门)
13. [引擎切换的帧余量（P0-1③）](#引擎切换的帧余量p0-13)
14. [本地代理上游超时、请求头防护与时短熔断](#本地代理上游超时请求头防护与时短熔断)
15. [依赖关系与耦合分析](#依赖关系与耦合分析)
16. [性能特征与调优点](#性能特征与调优点)
17. [常见异常与排错指南](#常见异常与排错指南)
18. [扩展与最佳实践](#扩展与最佳实践)
19. [结论](#结论)

## 引言

本项目中的“视频引擎链”是一个由三个可插拔播放器后端组成的系统：

- **VideoEngine**：直接封装浏览器原生 `HTMLVideoElement`，承担普通直链媒体、WebVTT、基础缓冲和首帧黑屏检测；它同时负责续播 seek 在时长未知时的挂起与补落。
- **HlsEngine**：在 Web 环境下通过 `hls.js` 处理 HLS 清单与分片；它内部持有 `VideoEngine`，自身不承担浏览器底层解码。
- **NativeEngine**：面向 Android 的 ExoPlayer（Media3）表面模式桥接层，把 Java/Kotlin 侧的 `ready/buffering/ended/error/qualities/tracks/surface` 状态同步到 JavaScript 播放器。

这三者均实现统一的 `PlayableEngine` 接口，由播放器控制器根据环境、格式和设置动态选择，并在失败时按策略回退或提示不可用原因。

Android 上的 HLS 媒体、密钥和部分分片通常经过 `LocalProxyPlugin`。它在响应阶段记录主机、路径、Range、上游耗时以及在时间窗口内重复出现的次数；JS 端再把它解析成结构化 `httpStatus`，从而区分 `E_SOURCE_UNAVAILABLE`、`E_HTTP_401` 与 `E_HTTP_403`，并让 `FAILOVER_*` 日志反映地址刷新前后的后续结果。P2-6 在此基础上补充三项变更：**读超时拆出独立的请求头预算**，避免预连接或半开连接长期占用 4~8 个线程的 proxy-io 池；**`readRequest` 使用 BufferedInputStream 一次性读取请求行与头部**，加入 8KB 单行上限与 200 行上限，畸形首行返回 400、过长返回 431，并在 finally 中恢复 READ_TIMEOUT_MS；**新增按上游主机的 UpstreamBreaker**：60s 内同一主机失败满 3 次即进入 break，期间该主机立即 503，到期自动放行并清零计数，一次 2xx 响应会提前 clear 解除。

**本节来源**
- [types.ts:105-186](file://src/player/types.ts#L105-L186)
- [PlayerController.ts:1-50](file://src/player/PlayerController.ts#L1-L50)
- [usePlaybackSession.ts:1-30](file://src/composables/usePlaybackSession.ts#L1-L30)
- [usePlayerTracks.ts:1-30](file://src/composables/usePlayerTracks.ts#L1-L30)
- [LocalProxyPlugin.java:1-140](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L1-L140)
- [UpstreamBreaker.java:1-108](file://android/app/src/main/java/com/qoder/cinema/UpstreamBreaker.java#L1-L108)

## 工程定位与整体结构

从仓库目录看，播放相关代码集中在两个区域：

| 目录 | 职责 |
| --- | --- |
| `src/player/*` | 播放器内核与 UI 控制逻辑：VideoEngine、HlsEngine、NativeEngine、PlayerController、SourceGuard、类型契约 |
| `src/native/exoPlayerPlugin.ts` | Capacitor 插件代理，仅定义 JS 侧对 ExoPlayer 方法的调用类型和监听器签名 |
| `android/app/src/...` | Android 原生 `ExoPlayerPlugin.java`（未在任务范围中展开，但构成 NativeEngine 的真实后端）以及带 Referer/UA 注入、非 2xx 上游状态码、超时与熔断记录的 `LocalProxyPlugin.java` |
| `src/composables/usePlaybackSession.ts` | B3 搬入后负责选集、换线、换源、起播失败兜底、手动回滚与错误面板派生态的生命周期 |
| `src/composables/usePlayerDiagnostics.ts` | 引擎选定/回退、诊断导出、播放迹线写入等页面级观测 |
| `src/composables/usePlayerTracks.ts` | 内嵌轨道的镜像、订阅生命周期、每轮加载的应用闸门、偏好落盘与入口分流 |
| `docs/*.md`、`tests/player/*.spec.ts`、`tests/composables/playerTracks.spec.ts` | 方案、契约与测试用例，用于理解行为约定 |

```mermaid
graph TB
    View["视图层<br/>PlayerView"] --> Playback["起播兜底链路<br/>usePlaybackSession"]
    View --> PlayerCtrl["播放器控制器<br/>PlayerController"]
    View --> Diagnostics["诊断与播放迹线<br/>usePlayerDiagnostics"]
    View --> Tracks["音轨 / 字幕域<br/>usePlayerTracks"]
    PlayerCtrl --> Guard["源前置守卫\nsourceGuard.ts"]
    PlayerCtrl --> Video["HTML 引擎\nVideoEngine"]
    PlayerCtrl --> Hls["HLS 引擎\nHlsEngine"]
    PlayerCtrl --> Native["原生引擎\nNativeEngine"]
    Hls --> Video
    Native --> Exo["ExoPlayer 插件代理\nexoPlayerPlugin.ts"]
    Playback -.-> PlayerCtrl : "getter 引用 controller()"
    Tracks -.-> PlayerCtrl : "controller() + onEmbeddedTracksChange"
    Video -.-> Element["HTMLVideoElement"]
    Exo -.-> Android["Android 原生层\nExoPlayer Plugin"]
    LocalProxy["LocalProxyPlugin\n非 2xx 日志、短时熔断"] -.-> Native
    PlayerCtrl -.-> Progress["进度汇报\nProgressReporter"]
    PlayerCtrl -.-> Handoff["waitForEngineHandoff()"]
```

**图示来源**
- [PlayerController.ts:100-160](file://src/player/PlayerController.ts#L100-L160)
- [PlayerController.ts:165-190](file://src/player/PlayerController.ts#L165-L190)
- [PlayerController.ts:740-770](file://src/player/PlayerController.ts#L740-L770)
- [PlayerController.ts:870-900](file://src/player/PlayerController.ts#L870-L900)
- [HlsEngine.ts:70-170](file://src/player/HlsEngine.ts#L70-L170)
- [NativeEngine.ts:200-280](file://src/player/NativeEngine.ts#L200-L280)
- [exoPlayerPlugin.ts:120-235](file://src/native/exoPlayerPlugin.ts#L120-L235)
- [LocalProxyPlugin.java:200-814](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L200-L814)
- [UpstreamBreaker.java:1-108](file://android/app/src/main/java/com/qoder/cinema/UpstreamBreaker.java#L1-L108)
- [usePlaybackSession.ts:1-30](file://src/composables/usePlaybackSession.ts#L1-L30)
- [usePlayerDiagnostics.ts:63-78](file://src/composables/usePlayerDiagnostics.ts#L63-L78)
- [usePlayerTracks.ts:1-30](file://src/composables/usePlayerTracks.ts#L1-L30)

**本节来源**
- [PlayerController.ts:1-50](file://src/player/PlayerController.ts#L1-L50)
- [types.ts:105-186](file://src/player/types.ts#L105-L186)

## 核心引擎接口与能力

所有引擎都通过 `PlayableEngine` 暴露统一能力：挂载容器、加载媒体、播放控制、位置查询、缓冲查询、多清晰度切换、画面缩放和销毁。此外，每个引擎都声明了 `EngineCapabilities`，包含：

- `kind`：`'video'` 表示直链 `<video>`，`'hls'` 表示列表式或原生流式引擎。
- `supportsHeaders`：是否允许在加载阶段注入请求头。`VideoEngine` 当前不支持注入，`HlsEngine` 与 `NativeEngine` 支持。

```mermaid
classDiagram
    class EngineCapabilities {
        +string kind
        +boolean supportsHeaders
    }
    class PlayableEngine {
        +capabilities: EngineCapabilities
        +attach(container)
        +load(source, headers) Promise~void~
        +play() Promise~void~
        +pause() void
        +seek(sec) void
        +setRate(rate) void
        +setVolume(volume) void
        +getCurrentTime() number
        +getDuration() number
        +getBuffered() number
        +getFrameStats() any
        +sampleFrameLuma() any
        +canObserveFirstFrame() boolean
        +setQuality(quality) void
        +getQualities() string[]
        +setResizeMode(mode) void
        +destroy() any
    }
    class VideoEngine
    class HlsEngine
    class NativeEngine

    PlayableEngine <|.. VideoEngine
    PlayableEngine <|.. HlsEngine
    PlayableEngine <|.. NativeEngine
```

**图示来源**
- [types.ts:105-186](file://src/player/types.ts#L105-L186)

**本节来源**
- [types.ts:105-186](file://src/player/types.ts#L105-L186)

## 体系结构总览

播放器加载一条新线路时，大致经历以下路径：

1. `PlayerController` 解析传入的 `PlaybackSource`。
2. 对 `source.url` 执行 `assertSourceSupported` 或 `scanManifestForDrm`，拒绝 DASH、网页播放页或受保护内容。
3. 选择具体引擎：
   - 若优先使用实验性原生引擎且原生可用 → `NativeEngine`。
   - 若是 `.m3u8` 且在非 Safari/桌面原生 HLS 环境下 → `HlsEngine`。
   - 其他普通 mp4/mkv/webm/直链 → `VideoEngine`。
4. 控制器负责进度采样、时间更新、黑屏判定、网络重试、原生降级通知、字幕、全屏、画中画等跨引擎行为。

```mermaid
sequenceDiagram
    participant View as "页面"
    participant Ctl as "PlayerController"
    participant Guard as "sourceGuard"
    participant Eng as "选中的引擎"

    View->>Ctl: 触发 load(playback, preferNativeEngine?)
    Ctl->>Guard: assertSourceSupported(url, manifest?)
    Guard-->>Ctl: null 或 AppError
    alt DRM 预检
      Ctl->>Guard: scanManifestForDrm(url)
      Guard-->>Ctl: drm 证据或空
    end
    alt 原生优先且可用
      Ctl->>Eng: new NativeEngine()
    else m3u8 需要 hls.js
      Ctl->>Eng: new HlsEngine()
    else 其它直链
      Ctl->>Eng: new VideoEngine()
    end
    Eng->>Eng: attach(container)
    Ctl->>Eng: load(source)
    Eng-->>Ctl: onLoadedMetadata / onError
```

**图示来源**
- [PlayerController.ts:200-420](file://src/player/PlayerController.ts#L200-L420)
- [sourceGuard.ts:200-270](file://src/player/sourceGuard.ts#L200-L270)

## 决策权归属：B3 重構后的三层职责

### B3 重构前后的差异

这次是纯搬迁：`commit 7392a25c26ae` 把播放页最复杂的“谁来决定下一跳”拆成 composable，但没有改变失败的判定口径，也没有改写 `failoverSession` 的模块边界。真正变化的只是这些代码应该从哪里读。

| 关注点 | B3 之前（旧版本） | B3 之后（当前实现） |
| --- | --- | --- |
| 选集、换线、换源的状态机 | 放在 `PlayerView.vue` 内 | `usePlaybackSession` 的 `PlaybackSession` 接口 |
| 起播失败自动换线 → 换源 | 视图里的 try/catch 分支 | `runFailover(error, origin)` |
| 用户手动切换失败的回滚 | 视图局部变量 | `switchLine(targetLineId, { auto })` |
| 自动链不得回滚原失败线路 | 条件分支写在一起 | `opts.auto ? 不回滚 : 恢复前一线路+原剧集` |
| 会话额度与 deadline | 视图实例 ref | `failoverSession` 模块级；这里只持句柄 |
| “已经试过原生”的判断 | 控制器字段 | 控制器保留 `nativeAttemptedInLastChain`，交给 View 决定是否给「用原生引擎重试」入口 |
| 引擎选定/回退的日志记录 | 控制器自己写 trace | `usePlayerDiagnostics` 监听 `player.engineKind` 变更 |

### 为什么引擎选择不能只写在控制器里

`PlayerController.load()` 确实仍是引擎装配的地方——它递增 `loadSeq`、清理上一轮定时器、选择并挂载引擎、做续播 seek、设置音量和画面比例。但它不再承担“这一条线路失败后该换哪条线路、何时放弃、如何写诊断”。原因是：

1. **路由重建会丢失视图局部状态。** 项目会在换线和换源期间通过 `App.vue` 修改 `PlayerView` 的 key，使组件树重建。过去预算记在实例 ref 上，重建即归零，真机表现就是集号来回跳、线路一直自动切到全部失效。
2. **兜底链需要跨 await 检查页面是否还活着。** `pageAlive()` 与 `pageAbort` 必须由视图生命周期决定；composable 每跨一次 `await` 都要重问一次，否则会改已卸载页面的路由。
3. **错误面板派生态不是播放器内核的事。** 是否显示“健康自检”“从第 1 集播放”“重新下载”“用原生引擎重试”，取决于当前 `mediaId`、`lineIdParam`、当前集号和错误码分组。

因此现在的准确描述是：

> **`PlayerController` 拥有“本次加载中选择哪个引擎”的决策权；`usePlaybackSession` 拥有“本次播放会话可以换几条线路、什么时候换源、能否回到上一页或换整个源”的决策权；`usePlayerDiagnostics` 负责把引擎选定和回退记录为可导出的播放迹线。**

### 三者的调用关系

```mermaid
flowchart TD
    A["PlayerView.resolveAndLoad"] --> B["usePlaybackSession.noteFailoverLoad"]
    B --> C["library.resolvePlay + preparePlayback"]
    C --> D["PlayerController.load(opts)"]
    D --> E["attachEngine → 选择 NativeEngine / HlsEngine / VideoEngine"]
    E --> F{"加载成功？"}
    F -->|否| G["PlayerController.onError"]
    G --> H["PlayerView 捕获结构化错误"]
    H --> I["runFailover(shape, 'resolve')"]
    I --> J{"是否命中 FAILOVER_ERROR_CODES？"}
    J -->|否| K["仅显示错误面板"]
    J -->|是| L{"是否已有待跳转导航？"}
    L -->|是| M["跳过自动兜底"]
    L -->|否| N["beginLoadAttempt → armFailoverNavigation"]
    N --> O{"换 line 还是换 source？"}
    O -->|换 line| P["switchLine(targetLineId, {auto:true})"]
    O -->|换 source| Q["onSwitchSource 限制 5 个候选 + 12s 超时"]
    P --> R{"成功？"}
    R -->|否| S["auto=false 才回滚原线路与原集"]
    S --> T["会话继续，等待新的错误或 succeed"]
    R -->|是| U["进入正常播放态"]
```

**图示来源**
- [PlayerView.vue:1698-1732](file://src/views/PlayerView.vue#L1698-L1732)
- [PlayerView.vue:1856-1860](file://src/views/PlayerView.vue#L1856-L1860)
- [usePlaybackSession.ts:80-150](file://src/composables/usePlaybackSession.ts#L80-L150)
- [usePlaybackSession.ts:220-330](file://src/composables/usePlaybackSession.ts#L220-L330)

**本节来源**
- [PlayerController.ts:387-428](file://src/player/PlayerController.ts#L387-L428)
- [usePlaybackSession.ts:1-30](file://src/composables/usePlaybackSession.ts#L1-L30)
- [usePlaybackSession.ts:80-150](file://src/composables/usePlaybackSession.ts#L80-L150)
- [usePlayerDiagnostics.ts:63-78](file://src/composables/usePlayerDiagnostics.ts#L63-L78)
- [PlayerView.vue:2199-2224](file://src/views/PlayerView.vue#L2199-L2224)

## VideoEngine：HTMLVideoElement 封装

### 核心设计

`VideoEngine` 是 Web 端的最低层引擎。它在构造函数中创建 `HTMLVideoElement`，并启用移动端必需的 `playsinline`/`webkit-playsinline`；默认 `preload='metadata'`，隐藏控件，不显式设置跨域属性以优先保证兼容性。随后绑定 `loadedmetadata`、`error` 等基本事件，并在销毁时移除监听，避免内存泄漏。

构造期间会初始化一个 `pendingSeekSec: number | null` 私有字段，用于保存“当时找不到时长”的续播目标；同时初始化帧采样、`container`、监听器和销毁标记。`attached()` 只负责把 video 节点放进给定容器，不会重新挂载或重复 append。

```mermaid
flowchart TD
    Start["构造 VideoEngine"] --> CreateVideo["创建 HTMLVideoElement"]
    CreateVideo --> InitState["初始化 events、listeners、loading、firstFrameSent<br/>以及 pendingSeekSec = null"]
    InitState --> BindEvents["绑定 loadedmetadata 与 error"]
    BindEvents --> Load["调用 load(PlaybackSource)"]
    Load --> NewUrl["生成 URL 并把 pendingSeekSec 置空"]
    NewUrl --> AttachEvent["监听 once 的 loadedmetadata 与 error"]
    AttachEvent --> Resolve{"loadedmetadata 到达？"}
    Resolve -->|是| Done["Promise resolve"]
    Resolve -->|否| ErrorNode{"video.error 存在？"}
    ErrorNode -->|网络错误| NetworkErr["映射 E_NETWORK"]
    ErrorNode -->|解码错误| DecodeErr["映射 E_DECODE"]
    ErrorNode -->|格式不支持| UnsupportedErr["映射 E_UNSUPPORTED_FORMAT<br/>附带 reason=player_capability"]
    NetworkErr --> Reject["Promise reject"]
    DecodeErr --> Reject
    UnsupportedErr --> Reject
```

**图示来源**
- [VideoEngine.ts:24-45](file://src/player/VideoEngine.ts#L24-L45)
- [VideoEngine.ts:60-140](file://src/player/VideoEngine.ts#L60-L140)

### 续播 seek：长度未知时只记账，不到 1 秒不再硬拽

这是本次修订影响最深、也最容易误读的行为变化。旧实现会把 seek 目标强制夹进 `Math.min(sec, this.getDuration())`；当 `getDuration()` 返回 0 时，任何正数目标都会变成 0，最终表现为续播位置被丢弃，甚至让用户以为回放是从 00:00 开始。

修复后的流程如下：

1. `seek(sec)` 先读取 `this.getDuration()`。
2. 只有“真的拿到了有效时长”时才做上界裁剪；此时 `target = Math.min(Math.max(0, sec), duration)`。
3. 如果 `duration ≤ 0`，则 `target = Math.max(0, sec)`，不做上界压缩。
4. 无论走哪个分支，都把 `target` 存入 `this.pendingSeekSec`，然后立即调用 `flushPendingSeek()`。
5. `flushPendingSeek()` 会先判断：
   - `pendingSeekSec` 已经是 `null` 或者引擎已销毁 → 返回。
   - `video.duration > 0` 尚未成立 → 直接返回，不做任何 `currentTime` 赋值。
   - 已经执行过定位 → 先把字段置空，避免重复写入。
   - 当前位置距离目标不超过 1 秒 → 认为用户已经走到正确位置，不再强行拽回。
   - 否则写入 `v.currentTime = Math.min(target, v.duration)`。

这意味着：

- 续播位置不会因为“时长未上报”而压成 0。
- 首次定位发生在 `loadedmetadata` 或 `durationchange` 触发 `flushPendingSeek` 的时候。
- 用户已经播放过的位置不会在元数据准备好后被再次覆写。
- 越界值仍然会被 `Math.min(target, v.duration)` 限制在元素真实时长内。

测试集中六个场景分别覆盖了上述行为：**时长未知时 seek 不被夹成 0**、**`loadedmetadata` 到来后补上目标位置**、**`durationchange` 到来后补上目标位置**、**时长已知立即定位**、**越界仍被时长夹住**、**挂起只补一次**、**换源作废挂起**。其中前四个用 `duration` 与 `currentTime` getter/setter 复现了 WebView 在元数据阶段静默丢弃 `currentTime` 赋值的行为，从而验证“记账不丢目标”和“到期落地只一次”两条关键约束。

### 换源时清空挂起目标

`load()` 在生成 URL 之后、注册 `loadedmetadata` 之前把 `this.pendingSeekSec = null`。理由很明确：上一条流的 `duration`、起止时间与寻址范围都已经不再属于正在加载的新媒体；如果不清空，上一次换集的续播目标就可能在新流的首次元数据事件中落到错误的起点上。

这个分支位于 Promise 内部、实际 `video.src = url` 与 `video.load()` 之前，所以即使新链接立即 `loadedmetadata`，也不会继承旧的目标位置。

**本节来源**
- [VideoEngine.ts:24-45](file://src/player/VideoEngine.ts#L24-L45)
- [VideoEngine.ts:66-90](file://src/player/VideoEngine.ts#L66-L90)
- [VideoEngine.ts:91-142](file://src/player/VideoEngine.ts#L91-L142)
- [VideoEngine.ts:143-205](file://src/player/VideoEngine.ts#L143-L205)
- [videoEngineResumeSeek.spec.ts:31-160](file://tests/player/videoEngineResumeSeek.spec.ts#L31-L160)

### 普通 mp4/mkv/webm 适配方式

对于普通直链，`VideoEngine.load()` 会根据 `PlaybackSource.headers` 生成 URL 后赋值给 `video.src`，然后调用 `video.load()`。它依赖浏览器内置解码：

- **mp4/m4v/mov/webm/ts/flv/mkv**：最终能否播放取决于浏览器与 WebView 提供的媒体编解码器和容器支持。
- mkv 在多数桌面浏览器中不受直接播放支持，WebView 则更严格；此时浏览器触发 `MEDIA_ERR_SRC_NOT_SUPPORTED`，被转换为 `E_UNSUPPORTED_FORMAT` 并带上 `reason: 'player_capability'`。
- 这使上层 UI 不会误判为“磁力链接未下载”或“种子问题”，而是进入“本机能力不足”的分类。

### 关键事件与生命周期

| 事件或 API | 用途 | 上游处理 |
| --- | --- | --- |
| `loadedmetadata` | 表明元数据就绪，`load` Promise 可结算；也会触发 `flushPendingSeek()` | 控制器等待元数据或超时；也可能唤醒挂起定位 |
| `durationchange` | 时长可能从 NaN/0 变为有效值，同样触发 `flushPendingSeek()` | 位置已在范围内时不硬写；已换源则无挂起目标 |
| `error` | 读取 `video.error.code` 并分类 | 上报 `PlayerController.onError` |
| `timeupdate` | 向 `PlayerController` 提供 `currentTime/duration/buffered` | 进度汇报、停滞检测、时间轴更新 |
| `waiting` | 缓冲恢复前标记等待 | 界面显示缓冲 |
| `playing` | 实际开始渲染输出 | 播放态切换 |
| `ended` | 流播放结束 | 结束态及连播流程 |
| `onFirstFrame` | 首帧观察辅助检测黑屏 | 与 `totalVideoFrames` 协同判断 |

需要注意：`VideoEngine` 自身并不在 `durationchange` 处理器里主动写入位置；真正做“等待 duration > 0 后再补落”的是 `flushPendingSeek()` 内部的短路逻辑。也就是说，它同时接受 `loadedmetadata` 与 `durationchange` 作为唤醒信号，而不是依赖单一事件时序。

### 首帧与黑屏检测

`VideoEngine` 提供：

- `getFrameStats()`：返回 `videoWidth`、`videoHeight` 以及可能的 `totalVideoFrames`。当 `totalVideoFrames === 0` 且宽高大于 0 时，控制器可能判定“有声无画面”。
- `canObserveFirstFrame()`：判断当前环境是否支持 `requestVideoFrameCallback` 或 `getVideoPlaybackQuality`。
- `sampleFrameLuma()`：用于弹幕智能配色等需要逐帧亮度的功能。

这一层的特殊价值在于：某些 Android WebView 能完成元数据解析和视频轨道解码，却一帧都不提交，因此单纯检查 `videoWidth > 0` 不够，必须结合帧统计或亮度采样。

### 错误文案兜底更新

`VideoEngine.load()` 的错误分支会在没有 `message` 时先去掉空白，再回退到 `'未给出原因'`。Android WebView 上 `code` 等于 `4` 的网络类错误经常携带空字符串；只使用 `??` 不能拦截空串，会导致提示信息成为形如 `格式不支持：` 的悬冒号结果。更新后的分支改为：

- 取 `mediaError.message?.trim()`。
- 结果为 `null`、`undefined` 或空字符串时使用 `'未给出原因'`。
- 不同 MediaError 仍分别映射 `E_NETWORK`、`E_DECODE`、`E_UNSUPPORTED_FORMAT` 或默认 `E_DECODE`。

这意味着用户看到的是完整标题，例如 `格式不支持：未给出原因`，而不是半截提示。

**本节来源**
- [VideoEngine.ts:24-45](file://src/player/VideoEngine.ts#L24-L45)
- [VideoEngine.ts:60-140](file://src/player/VideoEngine.ts#L60-L140)
- [VideoEngine.ts:140-210](file://src/player/VideoEngine.ts#L140-L210)

## HlsEngine：HLS/MPEG-DASH 分片播放与懒初始化

### 延迟加载 hls.js

`HlsEngine` 不直接 import `hls.js` 模块，而是通过 `loadHlsModule()` 动态 `import('hls.js')`。这意味着：

- 如果某条源不需要 HLS，该 chunk 不会被加载。
- 并发多次获取模块会共享同一个 Promise。
- `isHlsSupported()` 会在不触网的情况下尝试判断模块是否支持 HLS，而不是简单断言“模块已加载”。

```mermaid
flowchart TD
    Build["构建 HlsEngine"] --> WrapVideo["包装 VideoEngine"]
    WrapVideo --> Attach["attach(container)"]
    Attach --> LoadUrl["调用 load(source)"]
    LoadUrl --> Assert["assertSourceSupported(url)"]
    Assert --> ImportHls["动态 import('hls.js')"]
    ImportHls --> CheckSupported{"Hls.isSupported()?"}
    CheckSupported -->|否| ThrowNotSupported["抛出环境不支持"]
    CheckSupported -->|是| ConstructHls["new Hls(config)"]
    ConstructHls --> AttachMedia["hls.attachMedia(video)"]
```

**图示来源**
- [HlsEngine.ts:40-70](file://src/player/HlsEngine.ts#L40-L70)
- [HlsEngine.ts:70-160](file://src/player/HlsEngine.ts#L70-L160)
- [HlsEngine.ts:160-200](file://src/player/HlsEngine.ts#L160-L200)

### 分片加载、元数据与清晰度

`HlsEngine` 的配置覆盖了起播体验的关键参数：

- `startFragPrefetch=true`：在清单解析阶段就预取首个分片，减少串行等待。
- `testBandwidth=false`、`abrEwmaDefaultEstimate=2_000_000`：VOD 首段跳过额外带宽探测，并用较贴近内网的码率假设避免先选低清晰度再跳档。
- `maxStarvationDelay`、`maxLoadingDelay`、`fragLoadingTimeOut`、`manifestLoadingTimeOut`：收紧卡顿容忍和超时，让移动网络更快切档或报错。
- `backBufferLength`：点播保留更多回放缓冲；直播只保留很短缓冲。
- `capLevelToPlayerSize=true`：自动裁剪分辨率。
- `xhrSetup`：把站点要求的请求头写入 `XMLHttpRequest`。

清单解析成功后，它会：

1. 从 `hls.levels` 构建质量列表。
2. 通过 `onQualityChange` 通知上层。
3. 将 `loading` 置为 false 并 resolve `load` Promise。
4. 根据清晰度高度调整前向缓冲大小，高码率更倾向预缓冲。

```mermaid
stateDiagram-v2
    [*] --> Waiting : "mediaAttached"
    Waiting --> Loading : "loadSource(url)"
    Loading --> Parsed : "manifestParsed"
    Parsed --> LevelSwitch : "levelSwitched"
    LevelSwitch --> Parsed : "切换到新的清晰度"
    Parsed --> Playing : "play()"
    Playing --> Buffering : "waiting/buffering"
    Buffering --> Playing : "playing"
    Parsed --> Error : "fatal error"
    Buffering --> Error : "fatal error"
    Error --> [*]
```

**图示来源**
- [HlsEngine.ts:120-220](file://src/player/HlsEngine.ts#L120-L220)

### HLS 的错误恢复

`HlsEngine` 对 `hls.js` 的致命错误做两类恢复：

| hls.js 错误类型 | 行为 | 结果 |
| --- | --- | --- |
| `networkError` | 最多重发 `NETWORK_RETRY_TIMES` 次，调用 `startLoad()` | 临时网络中断时可自愈 |
| `mediaError` | 最多恢复 `NETWORK_RETRY_TIMES` 次，调用 `recoverMediaError()` | 解码器暂时异常时可自愈 |
| 超过重试次数 | 转为 `AppErrorShape`，code 为 `E_DECODE` 或 `E_NETWORK` | 交给上层 UI 和重试策略 |

注意：这里的 “网络错误” 对应的是 HLS 分片层面的网络失败，与 `VideoEngine` 层 `video.onerror` 的 MediaError 不同；后者是底层 `<video>` 的初始加载或格式失败。

### 与 VideoEngine 的关系

`HlsEngine` 内部持有 `VideoEngine` 实例：

- `attach()` 转发到底层 `VideoEngine.attach()`。
- `play()` 调用 `videoEngine.play()`。
- `getFrameStats()` 复用 `VideoEngine.getFrameStats()`，因为最终像素仍由原生 `<video>` 输出。
- `onError` 中，若已交给 `hls.js`，原生 `video.error` 通常只是副作用；只有在没有 `hls` 实例时才原样上报，防止重复上报。

```mermaid
classDiagram
    class HlsEngine {
        -videoEngine: VideoEngine
        -hls: HlsInstance
        -qualities: string[]
        -currentQuality: string
        -networkRetries: number
        -mediaRetries: number
        +load(source) Promise~void~
        +play() Promise~void~
        +getFrameStats() FrameStats
    }
    class VideoEngine {
        +video: HTMLVideoElement
        +load(source) Promise~void~
        +play() Promise~void~
        +getFrameStats() FrameStats
    }
    HlsEngine --> VideoEngine : "组合"
```

**图示来源**
- [HlsEngine.ts:70-120](file://src/player/HlsEngine.ts#L70-L120)
- [HlsEngine.ts:200-300](file://src/player/HlsEngine.ts#L200-L300)
- [VideoEngine.ts:60-210](file://src/player/VideoEngine.ts#L60-L210)

**本节来源**
- [HlsEngine.ts:20-170](file://src/player/HlsEngine.ts#L20-L170)
- [HlsEngine.ts:170-300](file://src/player/HlsEngine.ts#L170-L300)

## NativeEngine：ExoPlayer 原生桥接与失败归因

### 设计目标

`NativeEngine` 的目标是让 Android 上的 ExoPlayer（Media3 surface 模式）成为优先级高于 WebView 的播放通路：

- 硬解能力更强，尤其在 HEVC/高分辨率场景下优于 WebView。
- 通过 `setRect` 与容器几何对齐，使原生 surface 覆盖预期区域。
- 通过轮询 `progress()` 获得位置和时间，弥补 Android 插件缺少逐帧 `timeupdate` 的短板。
- 通过 `addListener('exostate', ...)` 接收原生侧的 `ready/buffering/firstframe/ended/error/qualities/textTracks/audioTracks/remote` 等事件。

### ExoPlayer 插件代理类型

`src/native/exoPlayerPlugin.ts` 定义了 JS 侧可调用的方法集合：

| 分组 | 方法示例 | 作用 |
| --- | --- | --- |
| 生命周期 | `prepare`、`play`、`pause`、`seek`、`release` | 准备媒体、播放、暂停、跳转、释放 |
| 显示 | `setRect`、`setResizeMode` | 对齐原生 surface、改变 contain/cover/fill |
| 播放控制 | `setRate`、`setVolume` | 倍速、音量 |
| 清晰度 | `getQualities`、`setQuality` | 查询和切换多码率 |
| 字幕 | `getTextTracks`、`setTextTrack` | 枚举和切换内嵌字幕轨 |
| 音轨 | `getAudioTracks`、`setAudioTrack` | EXT-07 新增，Java 合约外部分通过局部类型兼容 |
| 画中画 | `enterPip`、`exitPip`、`isPipSupported`、`isPipActive` | Android 画中画入口 |
| 诊断 | `getPlaybackStats`、`sampleFrameLuma` | 丢帧、画质、亮度取样 |
| 高级选项 | `setBackgroundPlayback`、`setAudioOnly` | B1/B2 能力，旧安装包可能不存在 |
| 事件 | `addListener('exostate', cb)` | 同步原生播放状态 |

此外还有两个便捷函数：

- `getExoPlayerStatus()`：返回 `available/supported/safeMode/reason`。
- `exoHeadersOf(headers)`：把 JS 对象转成插件需要的数组结构。

```mermaid
flowchart TD
    Prepare["ExoPlayer.prepare(options)"] --> Listen["addListender('exostate', cb)"]
    Listen --> State{"原生状态"}
    State --> Ready["ready"]
    State --> First["firstframe"]
    State --> Surf["surface"]
    State --> Buff["buffering"]
    State --> Seek["seeksettled"]
    State --> End["ended"]
    State --> PlayState["playing/paused"]
    State --> Remote["remote(previous/next/stop)"]
    State --> Qual["qualities"]
    Ready --> Metadata["onLoadedMetadata"]
    First --> FirstFrame["onFirstFrame"]
    Buff --> Waiting["onWaiting"]
    SeekSettled["onSeekSettled"] --> Seek
    End --> Ended["onEnded"]
    PlayState --> PlayingChange["onPlayingChange"]
    Remote --> RemoteCmd["onRemoteCommand"]
```

**图示来源**
- [exoPlayerPlugin.ts:120-235](file://src/native/exoPlayerPlugin.ts#L120-L235)
- [NativeEngine.ts:600-740](file://src/player/NativeEngine.ts#L600-L740)

### 播放会话与异步安全

每次 `load()` 都会：

1. 生成新的 `sessionId` 与递增的 `requestGeneration`。
2. 清理上一次的状态监听、滚动观察、矩形观察与轮询定时器。
3. 如有上一轮 native session 正在运行，调用 `releaseNative` 进行隔离释放。
4. 注册 `exostate` 监听，并使用 `isCurrentSession(sessionId, requestGeneration)` 过滤迟到事件。
5. 调用 `ExoPlayer.prepare(...)`。
6. 开启 rect 对齐和 `progress()` 轮询。

这解决了多个常见问题：快速切集、换线、销毁后再重建时，旧 player 产生的 `ready`/`firstframe` 不会污染新会话。

### 进度、缓冲与缓冲近似值

NativeEngine 没有直接拿到浏览器的 `timeupdate`；它的进度模型是：

- `positionSec`、`durationSec` 主要由 `exostate` 的 `ready` 与 `firstframe` 事件更新。
- 同时启动每 1 秒轮询 `progress()`，得到 `positionMs`、`durationMs` 和累计丢帧数。
- `getBuffered()` 直接返回 `positionSec`，注释明确说明这是近似值：原生桥目前用当前位置代替缓冲水位，以保证进度条视觉一致。
- `getDuration()` 依赖原生上报；原生尚未给出时长时可能为 0。

```mermaid
sequenceDiagram
    participant Ctrl as "控制器"
    participant Eng as "NativeEngine"
    participant Exo as "ExoPlayer 插件"
    participant Java as "Android 原生层"

    Ctrl->>Eng: load(source)
    Eng->>Exo: addListener('exostate', ...)
    Eng->>Exo: prepare({ url, mime, rect, sessionId })
    Exo->>Java: Media3 ExoPlayer 准备
    Java-->>Exo: ready(durationMs, positionMs,...)
    Exo-->>Eng: exostate{ state:'ready', ... }
    Eng->>Ctrl: onLoadedMetadata(duration, hasVideoTrack)
    Java-->>Exo: rendering first frame
    Exo-->>Eng: exostate{ state:'firstframe', positionMs }
    Eng->>Ctrl: onFirstFrame(positionSec)
    loop 每秒
      Eng->>Exo: progress()
      Exo-->>Eng: { positionMs, durationMs, droppedFrames }
    end
```

**图示来源**
- [NativeEngine.ts:200-420](file://src/player/NativeEngine.ts#L200-L420)
- [NativeEngine.ts:600-740](file://src/player/NativeEngine.ts#L600-L740)

### 播放位置、缓冲、错误码映射与 PlayQueueItem

`PlayQueueItem` 的语义是队列中的一个播放条目，携带剧集 ID、标题、封面、续播位置和状态等信息。`NativeEngine` 通过 `sessionId` 和 `requestGeneration` 与其关联，确保一个剧集对应的原生播放器不会受到后续剧集事件影响。

关于错误码，原生侧通过 `errorCodeName`、结构化信息或 fallback 正则共同归一化后，再由 JS 端 `toPlayError` 和 `toLoadError` 转换成上层可消费的 `AppError` 与 `AppErrorShape`。与 `PlayerController` 中维护的“确定性原生错误码”集合相呼应的主要包括：

- `E_NETWORK`、`E_TIMEOUT`
- `E_SOURCE_UNAVAILABLE`、`E_NO_PLAY_URL`
- `E_HTTP_400` 至 `E_HTTP_429`、`E_HTTP_5XX`
- `E_DRM_PROTECTED`
- `E_SOURCE_BUSY`
- `E_FAKE_SOURCE_CONTENT`

其中 `E_SOURCE_UNAVAILABLE`、`E_HTTP_401`、`E_HTTP_403` 属于“这条地址确实拿不到或不能播”的来源级结论，会影响引擎选择和容错行为；而 `E_FAKE_SOURCE_CONTENT` 表示线路正文不是有效播放清单，不应被当作“原生不可用”忽略。

#### 本地代理的非 2xx 归因

在 Android 设备上，HLS 媒体、密钥和部分分片通常经过 `LocalProxyPlugin`。过去只有 `handle()` 的异常路径写日志，因此“连上了但被打回”的真实原因无法在日志中体现；401、403 或 404 只能靠 JS 侧错误码反推。

`forward()` 在跟完最多 6 次 3xx 跳转后，对 `status >= 300` 的情况调用 `logUpstreamStatus()`。去抖键是“主机 + status 值”，详情包含主机类型、URL 路径和 Range；同一去抖键在 30 秒窗口内的重复计数会被累积，窗口到期后再随下一条日志一起发出。这样既能看到过期签名 key、防盗链、节点 404 或跳转卡在 3xx 的具体对象，又不会因为死链中大量分片连续 401 挤掉崩溃证据。

这段行为与 JS 端的状态码映射相互配合：`toLoadError` 通过 `httpStatusFromText` 从原始消息或 `causeChain` 中提取 401/402/403/… 以外的 4xx/5xx，交给 `httpPlayError` 映射为 `E_UNKNOWN` 以外的标准错误码；而 `toPlayError` 会对播放期的 `ERROR_CODE_IO_BAD_HTTP_STATUS`、`InvalidResponseCodeException` 等同样提取状态码。由于 `E_HTTP_401` 不在“可自动重试”的白名单中，并且会被视为主机级不可用，`PlayerController` 选择把地址交回页面刷新，而不是交给内置 `VideoEngine` 做第二次猜测。

```mermaid
flowchart TD
    Upstream["远端响应 status"] --> Redirect{"3xx 跳转<br/>MAX_REDIRECTS=6？"}
    Redirect -->|是| Follow["记录真实目标并继续请求"]
    Redirect -->|否| Check{"status >= 300？"}
    Follow --> Check
    Check -->|是| ProxyLog["logUpstreamStatus(hostKind<br/>path range elapsed repeat)"]
    Check -->|否| StreamBody["清单重写或 chunked 流转发"]
    ProxyLog --> JsRaw["JS 收到 play error<br/>message/causeChain"]
    JsRaw --> ToLoad["toLoadError：HTTP 解析失败"]
    JsRaw --> ToPlay["toPlayError：播放期错误"]
    ToLoad --> StatusMap["httpStatusFromText<br/>httpPlayError"]
    ToPlay --> StatusMap
    StatusMap --> Decide{"401/402/403？"}
    Decide -->|401| Code401["E_HTTP_401"]
    Decide -->|402| Code402["E_SOURCE_UNAVAILABLE"]
    Decide -->|403| Code403["E_HTTP_403"]
    Decide -->|其它| Generic["按 httpStatusToErrorCode 映射"]
    Code401 --> PageRefresh["记录‘原生 HLS 地址失效’并交回页面刷新"]
    Code402 --> PageRefresh
    Code403 --> PageRefresh
    Generic --> PageRefresh
```

**图示来源**
- [LocalProxyPlugin.java:508-770](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L508-L770)
- [LocalProxyPlugin.java:325-345](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L325-L345)
- [NativeEngine.ts:974-1043](file://src/player/NativeEngine.ts#L974-L1043)
- [engineChainLogging.spec.ts:414-463](file://tests/player/engineChainLogging.spec.ts#L414-L463)

#### 原生引擎错误到内置回退的新增分发

过去，原生端收到 HTTP 200 但内容为空或 HTML 片段等伪清单时，`toPlayError` 会把错误继续向下归类；如果它未能匹配确定性的 HTTP 或超时分支，就可能落入默认分支，再被上游当成 `MEDIA_ERR_SRC_NOT_SUPPORTED`。这样 UI 会显示类似“格式不支持：”但不说明真实原因，而这条问题的真实含义其实是“线路返回的不是有效播放清单”。

现在的首个分支在通用 HTTP 状态抽取之后、IO/超时与默认解码错误之前判断：当 `errorCodeName` 精确等于 `ERROR_CODE_PARSING_MANIFEST_MALFORMED` 时，返回：

- `code`：`E_FAKE_SOURCE_CONTENT`。
- `message`：`该线路返回的正文不是有效播放清单，请更换线路或源`。
- `retryable`：`false`。
- 携带原始 detail，包含 message 名和 causeChain。

这个判断只命中清单解析伪内容，不吞掉 `*_CONTAINER_MALFORMED` 这类本地文件损坏；离线资源损坏应引导补全或重下，不应当成“线路给假数据”。

```mermaid
flowchart TD
    Raw["原生 error 事件"] --> Classify["收集 message、errorCodeName、causeChain"]
    Classify --> Status{"是否为已知 HTTP 状态？"}
    Status -->|是| HttpErr["httpPlayError"]
    Status -->|否| ManifestCheck{"errorCodeName 是否<br/>ERROR_CODE_PARSING_MANIFEST_MALFORMED？"}
    ManifestCheck -->|是| FakeContent["E_FAKE_SOURCE_CONTENT<br/>line returns non-playlist content"]
    ManifestCheck -->|否| IoTimeout{"是否 IO/超时？"}
    IoTimeout -->|是| NetOrTimeout["E_NETWORK / E_TIMEOUT"]
    IoTimeout -->|否| FallbackErr["E_DECODE，留给下游规则"]
```

**图示来源**
- [NativeEngine.ts:992-1043](file://src/player/NativeEngine.ts#L992-L1043)

**本节来源**
- [NativeEngine.ts:200-420](file://src/player/NativeEngine.ts#L200-L420)
- [NativeEngine.ts:600-740](file://src/player/NativeEngine.ts#L600-L740)
- [NativeEngine.ts:974-1043](file://src/player/NativeEngine.ts#L974-L1043)
- [exoPlayerPlugin.ts:120-235](file://src/native/exoPlayerPlugin.ts#L120-L235)
- [PlayerController.ts:80-140](file://src/player/PlayerController.ts#L80-L140)
- [LocalProxyPlugin.java:325-345](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L325-L345)

## SourceGuard：DASH/DRM 兼容性检测

### 为什么需要 sourceGuard

如果没有前置检测，DASH 列表或带 SAMPLE-AES 的 HLS 地址可能被丢进 `<video>` 或 `hls.js`，最后以通用解码错误出现。用户看到的是“视频解码失败”，UI 可能建议换线路、外部播放器等误导性动作。`sourceGuard` 的职责是把这类“明确不支持”的问题提前拦截。

```mermaid
flowchart TD
    Input["输入 url 与可选 manifestText"] --> DashCheck{"URL 是否以 .mpd 结尾？"}
    DashCheck -->|是| DashReject["返回 E_UNSUPPORTED_FORMAT<br/>reason=dash_manifest"]
    DashCheck -->|否| IsHls{"是否 .m3u8 或有清单文本？"}
    IsHls -->|否| Allow["放行 null"]
    IsHls -->|是| KeyScan["扫描 #EXT-X-KEY / #EXT-X-SESSION-KEY"]
    KeyScan --> Supported{"METHOD 是否为 NONE 或 AES-128？"}
    Supported -->|是| Allow
    Supported -->|否| DrmReject["返回 E_DRM_PROTECTED<br/>retryable=false"]
```

**图示来源**
- [sourceGuard.ts:200-270](file://src/player/sourceGuard.ts#L200-L270)
- [sourceGuard.ts:1-60](file://src/player/sourceGuard.ts#L1-L60)

### DASH 与 DRM 规则

| 场景 | 判定 | 错误码与建议 |
| --- | --- | --- |
| URL pathname 以 `.mpd` 结尾 | DASH | `E_UNSUPPORTED_FORMAT`，reason=`dash_manifest` |
| HLS 清单或 URL fragment 中出现非 `NONE`/`AES-128` 的 KEY/SESSION-KEY | 受保护内容 | `E_DRM_PROTECTED`，不可重试 |
| 普通 `.m3u8` | 放行 | 继续由 `HlsEngine` 或 `VideoEngine` 决定 |
| HTML 播放页路径 | 不是媒体 | 由 `isWebPlayPageUrl` 拦截，交由解析层换线 |

DRM 扫描不只检查顶层 m3u8；对于 master playlist，它会递归提取 `#EXT-X-STREAM-INF` 后的变体清单地址，并发拉取有限数量子清单（最多 8 个），只要任一子清单命中非 AES-128 加密就立即报告证据。任何网络/CORS/超时失败都被视为“不确定”，不强行判 DRM，留给 `hls.js` 继续尝试。

### 便捷断言与使用位置

`assertSourceSupported(url, manifestText)` 是 `detectUnsupportedSource` 的快速封装：如果不支持，直接抛 `AppError`。它在两个引擎里都被调用：

- `HlsEngine.load()` 在创建 hls 实例前调用。
- `NativeEngine.load()` 在真正走 ExoPlayer 前调用。

**本节来源**
- [sourceGuard.ts:1-60](file://src/player/sourceGuard.ts#L1-L60)
- [sourceGuard.ts:200-270](file://src/player/sourceGuard.ts#L200-L270)
- [sourceGuard.ts:270-399](file://src/player/sourceGuard.ts#L270-L399)

## 播放器控制器与进度回调机制

`PlayerController` 是三个引擎之上的一层协调者。它负责：

- 状态机：`idle → loading → ready → playing/paused → ended / error`。
- 引擎选择与切换。
- 事件订阅与解绑。
- 进度上报、字幕管理、全屏控制、手势交互、黑屏检测。
- 原生引擎失败时的静默回退并触发 `notice`。
- 在线停滞（stall）检测：位置和缓冲同时停止超过窗口即上报 `stall` 事件。

### 进度回调链路

无论是 `VideoEngine`、`HlsEngine` 还是 `NativeEngine`，它们都会向上层暴露统一的播放事件模型。`PlayerController` 把这些事件汇总后传给 `ProgressReporter` 或业务层。

```mermaid
sequenceDiagram
    participant Eng as "某个引擎"
    participant Ctl as "PlayerController"
    participant Rep as "ProgressReporter"

    Eng->>Ctl: timeupdate(currentTime, duration, buffered)
    Ctl->>Rep: 记录进度快照
    Eng->>Ctl: waiting
    Eng->>Ctl: playing
    Eng->>Ctl: qualityChange/qualities
    Eng->>Ctl: stall(Position, stuckMs)
    Eng->>Ctl: error(AppErrorShape)
    Ctl->>Rep: 停止进度写或重置
```

**图示来源**
- [types.ts:12-70](file://src/player/types.ts#L12-L70)
- [PlayerController.ts:160-300](file://src/player/PlayerController.ts#L160-L300)

### 原生 vs WebView 的回退

如果启用了原生引擎，但 `ExoPlayer.isSupported()` 返回不安全或未启用，或者 `load` 返回 `E_INVALID_STATE`/`E_TIMEOUT`/`E_NETWORK`/`E_DECODE`/HTTP 错误，`PlayerController` 不会直接让用户认为整条线路失败；它会记录 notice、切回 WebView 引擎并重新尝试。这种设计把“原生不可用”和“媒体本身错误”做了分层：

- 原生不可用 → 给用户可理解的降级提示。
- 媒体确实不可用 → 交给统一的错误面板与动作建议。

新增的 `E_FAKE_SOURCE_CONTENT` 属于“内容本身有问题”而非“原生不可用”，因此不应简单地作为原生回退理由忽略；它会让用户看到针对伪清单内容的提示，而不是一笔糊涂解码错误。同理，401/402/403 也不再被视作普通解码失败，而是明确的来源级不可用，由“原生 HLS 地址失效，交回页面重新获取”路径处理，不写入“播放中引擎报错”的诊断。

**本节来源**
- [PlayerController.ts:1-50](file://src/player/PlayerController.ts#L1-L50)
- [PlayerController.ts:50-120](file://src/player/PlayerController.ts#L50-L120)
- [types.ts:12-70](file://src/player/types.ts#L12-L70)

## 选集切换、失败自动换线与手动回退

### 起点：`PlayerView.resolveAndLoad`

`resolveAndLoad()` 是当前版本的播放入口，它并不只做解析：

1. 清空上次 `loadError`、`loadErrorShape` 和黑屏标记。
2. 调用 `noteFailoverLoad(attemptKey, "resolveAndLoad", userIntent)` 建立本轮预算；key 由 `sourceId`、`currentLineId`、`episode.id` 组成。
3. 记录 `attempt` 播放迹线。
4. `library.resolvePlay` 取 `PlaybackSource`。
5. `preparePlayback` 转换出 `url/format/isLocal/startPositionMs`。
6. 向 `playTraceService` 记下“地址已交给播放器”，携带 elapsed、host、format、isLocal 和学到的 TTL。
7. `history.resolveProgress` 计算起始位置。
8. 最终交给 `PlayerController.load(opts)`。

只有 `load` 抛出结构化错误时，才会写入 `loadErrorShape.value`、`loadError.value`，并异步调用 `runFailover(shape, "resolve")`。

### `runFailover` 的入口判断

`runFailover(error, origin)` 的第一道闸门是错误码：

```text
FAILOVER_ERROR_CODES =
  E_NETWORK
  E_TIMEOUT
  E_DECODE
  E_SOURCE_UNAVAILABLE
  E_NO_PLAY_URL
  E_UNSUPPORTED_FORMAT
  E_PARSE
  E_FAKE_SOURCE_CONTENT     ← 新增：线路返回伪内容也必须换线/换源
  E_SOURCE_BUSY              ← 忙态视为“这条源此刻给不出地址”
```

如果错误码不在表中，会自动兜底被关闭，只显示错误面板。`HEALTH_CHECK_CODES` 则另管错误面板是否显示“去健康中心体检”入口。

### 自动链不允许回滚到同一条失败线路

`switchLine(targetLineId, opts)` 的行为由 `opts.auto` 决定：

- 自动兜底发起时（`auto: true`）：记住当前播放位置，更新 `lineId`，`armFailoverNavigation(true)`，改路由并 `resolveAndLoad()`。如果成功，并且原位置大于 5 秒则回跳转到那里；如果失败，**不回滚**，继续留在当前错误上下文。
- 手动切换失败时（`auto` 不传或为 `false`）：先把 `lineId` 恢复到 `previousLineId`，把 `pendingLineSwitchEpisode` 恢复到上一集的 ID，再尝试 `resolveAndLoad()`。若原线路也失败，提示“切换失败，原线路也无法播放”。

此外：

- 目标线路没有当前集号 → 提示“×× 没有第 N 集，已保持原线路”。
- 同一线路或切换进行中 → 直接 return false。
- 页面已死亡 → 不继续，防止已卸载页面修改路由。

### 换源搜索有硬性预算

`onSwitchSource()` 不使用详情页的完整搜索算法，而是：

- 从健康度排序后的候选集中选取最多 5 个**其它源**。
- 整体超时 12 秒。
- 找到第一个可播候选即返回，不再继续搜索。
- 取消器 `alternateSearchAbort` 与超时器 `alternateSearchTimer` 在 finally 分支清理，不留孤儿请求。

### “用原生引擎重试”入口的判断

控制器维护 `nativeAttemptedInLastChain`，只在最近一次引擎链里真正调用过原生引擎时才置位。`usePlayerDiagnostics` 则监听 `player.engineKind`：

- 首次选定：写入 `engine` 类型（native/hls/video）。
- 后续变更：写入 `prev → current` 的切换轨迹，携带 `preferNative`、`host`、`playback.url.format`。
- 诊断导出表头中记录“引擎”“控制器状态”“位置”“线路”“原生引擎偏好”“地址”“地址已发出”“该 host 的地址寿命”等。

因此，“这条链里原生引擎还没试过的错误”和“两条内核都已失败”在 UI 上是不同的：前者给“用原生引擎重试”，后者不给，避免让用户原地打转。

```mermaid
flowchart TD
    A["PlayerController.onError"] --> B{"是否 DETERMINISTIC_NATIVE_CODES？"}
    B -->|是| C["错误归属：线路级结论"]
    B -->|否| D{"是否 MEDIA_ERR_SRC_NOT_SUPPORTED？"}
    D -->|是| E["谨慎判定：可能是同一坏地址导致两个引擎都失败"]
    D -->|否| F["交给错误面板分类"]
    C --> G["allowAutoFailover"]
    E --> G
    F --> G
    G --> H{"faileverRunning || pendingFailoverNavigation？"}
    H -->|是| I["跳过自动换线"]
    H -->|否| J["beginLoadAttempt + armFailoverNavigation"]
    J --> K{"lineId 是否有同集？"}
    K -->|是| L["自动换 line（不自回滚）"]
    K -->|否| M["换 source：5 个候选 + 12s 超时"]
```

**图示来源**
- [PlayerView.vue:1698-1732](file://src/views/PlayerView.vue#L1698-L1732)
- [PlayerView.vue:1856-1860](file://src/views/PlayerView.vue#L1856-L1860)
- [usePlaybackSession.ts:80-150](file://src/composables/usePlaybackSession.ts#L80-L150)
- [usePlayerDiagnostics.ts:63-78](file://src/composables/usePlayerDiagnostics.ts#L63-L78)

**本节来源**
- [PlayerView.vue:1698-1732](file://src/views/PlayerView.vue#L1698-L1732)
- [PlayerView.vue:1856-1860](file://src/views/PlayerView.vue#L1856-L1860)
- [usePlaybackSession.ts:120-330](file://src/composables/usePlaybackSession.ts#L120-L330)
- [usePlayerDiagnostics.ts:58-103](file://src/composables/usePlayerDiagnostics.ts#L58-L103)

## 音轨域与字幕域各自的偏好闸门

### 为什么需要按域拆分闸门

`usePlayerTracks` 负责三项工作：内嵌轨道状态的唯一镜像、每轮加载的偏好应用、字幕入口的引擎分流。其中“每轮加载应用一次偏好”最容易出问题，原因在于**原生一次 `onTracksChanged` 会连发两次推送**：

1. 第一次推 `textTracks`：已经把 `loaded` 翻为 true，且填好字幕列表，但 `audio` 字段仍然是空数组。
2. 第二次推完整的 `embeddedTracks`：字幕和音轨都到位。

如果按域之外只设一个“本轮已应用”的布尔标志，那么第一次推送就会把闸门消费掉；第二次推送虽然拿到了真实音轨，也不会再下发音轨偏好。**真实机的复判结论是**：页内切集后菜单停在默认的上一条音轨上，日志里只能看见 `audioIds: []`，并且没有任何 `setAudioTrack` 调用。

### 修复做法

`applyTrackPreferencesOnce` 现在维护三个变量，都是函数内部的闭包状态，不参与响应式追踪：

- `trackPrefsAppliedFor`：按 `mediaId:episodeId` 作用的「会话键」。
- `textPrefDone`：字幕域本轮已完成。
- `audioPrefDone`：音轨域本轮已完成。

切换剧集时，`loaded` 从 true 变成 false 会执行一次“重新武装”分支，把三者一并清空。同一份轨道快照内 `trackPrefsAppliedFor` 不变时会直接 skip，所以真正的闸门粒度是“一个 `loaded` 翻转周期 + 同一轨道快照”；切集、换线都会把快照重置为空，从而重新武装，避免旧快照永久吃掉新列。

**按域拆分的具体流程**：

```mermaid
flowchart TD
    Callback["嵌入式轨道回调"] --> Loaded{"embeddedTracks.loaded?"}
    Loaded -->|否| Reset["清空 key + textPrefDone + audioPrefDone"]
    Reset --> Wait["等待下一次 loaded"]
    Loaded -->|是| Compare{"trackPrefsAppliedFor === mediaId:episodeId?"}
    Compare -->|否| Fresh["设为新 key，两个域都重置为未应用"]
    Compare -->|是| Compute["计算 applyText / applyAudio"]
    Fresh --> Compute
    Compute --> ApplyText{"text 列表非空且 textPrefDone=false?"}
    Compute --> ApplyAudio{"audio 列表非空且 audioPrefDone=false?"}
    ApplyText --> MarkText["textPrefDone = true"]
    ApplyAudio --> MarkAudio["audioPrefDone = true"]
    MarkText --> LogAnchor["logger.info('轨道偏好下发', {...})"]
    MarkAudio --> LogAnchor
    LogAnchor --> EmitText{"字幕语言码匹配且 activeTextId=null?"}
    LogAnchor --> EmitAudio{"音频语言码/标签匹配且 activeAudioId 不同?"}
    EmitText --> SetSubtitle["setEmbeddedSubtitleTrack(hit.id)"]
    EmitAudio --> SetAudio["setAudioTrack(hit.id)"]
    SetSubtitle --> Finish["等待下一次回调"]
    SetAudio --> Finish
```

**图示来源**
- [usePlayerTracks.ts:165-240](file://src/composables/usePlayerTracks.ts#L165-240)
- [usePlayerTracks.ts:120-180](file://src/composables/usePlayerTracks.ts#L120-180)

### 日志锚点区分两个域

`logger.info('轨道偏好下发', {...})` 的 payload 同时列出 `textLang`、`audioLang`、`applyText`、`applyAudio`、`audioIds` 与 `activeAudioId`。调试时应这样定位：

- 若 `applyAudio` 为 `false`，说明闸门判定 audio 列表为空，不需要再查下发逻辑。
- 若 `audioIds` 是非空数组但 `applyAudio` 为 `true`，而调用栈里没有 `setAudioTrack`，再检查是否因 `activeAudioId` 已经是目标轨而被短路。
- 若整条 `轨道偏好下发` 日志都没有出现，说明闸门根本没走到 `applyText && applyAudio` 的判断阶段，多半是 `embeddedTracks.loaded` 为 false、`trackPrefsAppliedFor` 被上一轮占住，或者 `deps.controller()` 返回了空。

### 竞态覆盖用例

`tests/composables/playerTracks.spec.ts` 新增了覆盖这个分支的一组用例，它们验证了四件关键约束：

| 用例 | 要验证的事实 | 失败时最可能的根因 |
| --- | --- | --- |
| 换线后重新下发一次音轨偏好 | 引擎实例重建使实例级音轨覆盖丢失，闸门需要刷新 | 闸门仍停留在上一行 `activeAudioId` |
| 切集时先到的旧快照不得吃掉本集闸门 | 旧 `loaded: true` 回报先于本集重置到达时不能消费 `e2` 的 key | `trackPrefsAppliedFor` 未按集比较 |
| 空轨快照不得吃掉闸门 | `loaded: true` 但 `audio` 仍为空时不该收口 | 按域的 `applyAudio` 没生效 |
| 半截快照不得让音轨域收口 | 第一次推送只有 `text`、第二次才带 `audio` | 只有一个整体 `prefDone` 变量 |
| 引擎已经选中字幕轨时不抢用户选择 | `activeTextId !== null` 直接跳过 | 应用门没检查活跃轨 |
| WebView 引擎不应用内嵌轨偏好 | 只有原生引擎才套用字幕/音轨偏好 | `deps.engineIsNative()` 短路缺失 |
| 旧安装包无此能力时抛错只吞掉 | 失败不打断播放链 | `try/catch` 落点位置不对 |

这些用例不仅守护当前逻辑，也是未来重构 `applyTrackPreferencesOnce` 或 `bindEmbeddedTracks` 时的最小正确性标准。

### 偏好存储与回退策略

- 字幕偏好走 settings 的 `settings.player.subtitle.preferredLang`。
- 音轨偏好暂存 localStorage 的 `peanutmov.player.audio-language`；当前仓库契约没有音频字段，因此采用仓库既有先例，已在自测记录中列为“待迁移到 settings schema”。
- 读/写 `localStorage` 都有独立 `try/catch`，隐私模式或配额满时视为无偏好，不会中断播放链路。
- 音轨命中先按 `language` 匹配，缺失时回退到按 `label` 匹配，便于粤语、导评等不带语言码的轨道也能稳定复现。
- 用户手动切换音轨后才写偏好；失败时用 `toErrorShape(e, 'E_NOT_IMPLEMENTED').message` 显示“该源不支持此操作”，并把偏好保持原值。

**本节来源**
- [usePlayerTracks.ts:1-30](file://src/composables/usePlayerTracks.ts#L1-L30)
- [usePlayerTracks.ts:80-165](file://src/composables/usePlayerTracks.ts#L80-L165)
- [usePlayerTracks.ts:165-240](file://src/composables/usePlayerTracks.ts#L165-L240)
- [playerTracks.spec.ts:1-30](file://tests/composables/playerTracks.spec.ts#L1-L30)
- [playerTracks.spec.ts:180-360](file://tests/composables/playerTracks.spec.ts#L180-L360)

## 引擎切换的帧余量（P0-1③）

### 背景：两帧内重复拆装 Surface 的风险

引擎回退链是由 `PlayerController.load()` 同步串起来的：`disposeLoadingEngine()` 刚把上一个引擎拆掉，下一行就把新引擎挂到同一个 host 上 `load/play`。在同一个 JavaScript 同步调用帧里，旧的 ExoPlayer surface 正在被摘除，新的 SurfaceView 已经挂上去——这正是崩溃栈落在 `BLASTBufferQueue::acquireNextBufferLocked` 上的现场。

当时 Android 原生侧的释放顺序已经被调整为“摘 surface + stop，下一帧再 release”（ExoPlayerPlugin），也就是说**原生已经主动晚了一帧**，但 JS 侧并没有对应等待。即使如此，只要下一帧仍在原帧的后续微任务中被调度，仍可能出现 `acquireNextBufferLocked` 竞争；唯一的可靠解法是让 JS 侧也真正等到下一帧（或至少等 rAF 的下一个可见帧），确认拆除完全走完，再 start 新引擎。

### 常量与工具函数

常量定义在 `PlayerController.ts` 模块顶部：

- `ENGINE_HANDOFF_GRACE_MS = 32`：单次 rAF 之后的二次等待时长（32ms），用于覆盖“rAF 被系统丢弃”的情形。
- `waitForEngineHandoff()`：异步等待一帧 rAF，外加最长 `3 × ENGINE_HANDOFF_GRACE_MS`（96ms）的 backstop；如果 `requestAnimationFrame` 不可用，就直接用 backstop 兜底，**绝不阻塞 96ms**。

等待的终止逻辑是幂等的：`done` 标志保证 `finish()` 只解析一次 Promise，避免 rAF 与 backstop 双重 resolve。这样做是因为页面在销毁过程中 `requestAnimationFrame` 可能不排任务，必须用超时兜底。

### 两处插入点的语义差别

```mermaid
flowchart TD
    NativeFail["原生引擎 load 抛错"] --> Determine{"地址失效 / 离线 .ts？"}
    Determine -->|是| EarlyThrow["抛出 AppError 或 E_UNSUPPORTED_FORMAT<br/>不做引擎回退"]
    Determine -->|否| RecordNotice["emit notice('原生加载失败')">
    RecordNotice --> AwaitA["await waitForEngineHandoff()"]
    AwaitA --> AssertA["assertEngineAttempt"]
    AssertA --> FallThrough["落入下方 WebView 分支继续加载"]

    WebViewFail["WebView engine load 抛错"] --> DisposeB["disposeLoadingEngine(videoEngine)"]
    DisposeB --> GetExo["getExoPlayerStatus()"]
    GetExo --> Prefer{"webviewFailed && 可用？"}
    Prefer -->|否| Exhaust["收集两边合判错误并抛出"]
    Prefer -->|是| AwaitB["await waitForEngineHandoff()"]
    AwaitB --> AssertB["assertEngineAttempt"]
    AssertB --> InitNative["new NativeEngine → attach → setMediaInfo<br/>→ setBackgroundPlayback/setAudioOnly"]
    InitNative --> LoadNative["withMetadataTimeout(nativeEngine.load)"]
```

**图示来源**
- [PlayerController.ts:165-190](file://src/player/PlayerController.ts#L165-190)
- [PlayerController.ts:750-770](file://src/player/PlayerController.ts#L750-770)
- [PlayerController.ts:870-900](file://src/player/PlayerController.ts#L870-900)

两个 `await waitForEngineHandoff()` 的插入点位置分别是：

1. **`nativeAttemptError !== null` 分支，地址失效和离线 `.ts` 判定之后、`fallthrough` 之前**（约第 761–763 行）：此处“确要走 WebView 了才等这一帧——上面可能直接抛出（地址失效 / 离线 .ts），那种情况下不存在‘下一次起播’，不该白等。”也就是说，只有真的进入了下面的 WebView 分支才会 await，否则早退出。
2. **`webviewFailed && fallbackNativeStatus?.available === true` 分支，`<video>` 刚摘掉之后、`new NativeEngine` 之前**（约第 882–886 行）：此处注释写明 "`<video>` 刚从这个 host 上摘掉，原生 overlay 的 SurfaceView 不要同一帧盖上去"。

这两处都是**失败回退**；正常切集的路径中间还有取址、能力查询等往返，不会在同一帧内新旧引擎重叠，因此不应该为此多等两帧。如果为了“统一”而在所有加载路径上都 `await waitForEngineHandoff()`，反而会把每次切集的基础等待拉到 32ms 以上，并带来不必要的回退时机判断风险。

### 与 W016 原生 release 顺序改动的配合关系

W016 改动使 ExoPlayer 原生侧的 `release` 延后到“下一帧”。这意味着如果 JS 侧在析构后立即 `prepare`/`attach` 新引擎，仍然可能在新 player 的 `SurfaceView` 与旧 surface 之间产生 `BLASTBufferQueue` 缓冲区竞争，最终表现为 `SIGSEGV`。`waitForEngineHandoff()` 补上的是 JS 侧的那一帧：它在 `disposeLoadingEngine()` 之后、`new NativeEngine()` 之前 await，确保旧 player 的所有 JS 侧引用已经解除、Native 侧也有足够时间完成 surface 摘除，然后再建立新引擎。

需要注意两点边界情况：

- **回退链已被更早的 `assertEngineAttempt(attempt)` 打断**：如果页面已经切换到另一个 attempt，`disposeLoadingEngine()` 会立刻返回，此时再 await 一帧仍然无害，但 `assertEngineAttempt(attempt)` 会阻止新建错误的 nativeEngine 覆盖全局状态。
- **rAF 被丢弃的情况**：页面在销毁时刻 `requestAnimationFrame` 可能不被调度，因此 backstop 是必要条件；如果删掉 backstop，`waitForEngineHandoff()` 会变成“永远 resolve 不了”，导致回退链卡住，用户体验表现为“点击播放后一直 loading”。

### 验证要点

这条回归的正确性可以通过以下方式交叉验证：

1. 在 Unity/ReMarkable 等 rAF 不执行的 WebView 中，确认 96ms backstop 仍然走通。
2. 在正常 WebView 中，确认第一帧 rAF 在几十毫秒内触发，平均开销接近 0。
3. 复现 BLASTBufferQueue SIGSEGV 的步骤：快速连续切集并强制走“原生 → WebView → 原生”回退链，确认不再发生崩溃。
4. 确认 `engineLoadingAttempt` 与 `engineAttempt` 未被过早清空；`disposeLoadingEngine()` 与 `setNativeAttempt(false, attempt)` 必须位于 await 之前，否则 await 返回后 `nativeAttemptError` 已失效。
5. 确认“地址失效”与“离线 .ts”路径**不**执行 await；测试应校验这两个分支抛出的错误形状中包含 `from: 'native'`、`to: 'resolve'` 以及正确的 `httpStatus`。

**本节来源**
- [PlayerController.ts:165-190](file://src/player/PlayerController.ts#L165-190)
- [PlayerController.ts:750-770](file://src/player/PlayerController.ts#L750-770)
- [PlayerController.ts:870-900](file://src/player/PlayerController.ts#L870-900)
- [PlayerController.ts:577-600](file://src/player/PlayerController.ts#L577-L600)

## 本地代理上游超时、请求头防护与时短熔断

### P2-6 的背景与整体目标

`LocalProxyPlugin.forward()` 原本只用整轮转发的 30 秒作为 `READ_TIMEOUT_MS`。这笔钱是给“上游多久不回数据”准备的，却被第一个 `readLine` 一起用掉了：客户端连上但不发首行（浏览器预连接、WebView 放弃的请求、半开连接）会白占一个 proxy-io 线程 30 秒，而工作队列只有 4~8 个线程。真机上曾出现过 `SocketTimeoutException` 出现在 `readLine` ← `handle` 的案例，`diag` 也只能写成 `req=none`，因为那时还没有取得请求行。

同时，真机的一份故障日志呈现“同一台上游主机反复失败”的形态，例如 `video.cqwqq.com` 失败 25 次、`g.xlzyd.com` 失败 6 次，其中唯一带耗时的记录达到 30014ms。如果把每条失败都当作一次完整 30 秒等待，一轮重试风暴就会把健康的源请求一起挤出 4~8 个 proxy-io 线程池。因此 P2-6 同时解决三类问题：

| 问题 | 现有处理方式 | 为什么不能只用全局 30 秒 |
| --- | --- | --- |
| 请求头阶段长期阻塞 proxy-io 线程 | `HEADER_READ_TIMEOUT_MS = 5_000`；`finally` 还原 `READ_TIMEOUT_MS` | 等客户端首行与等上游数据是两笔预算 |
| 畸形请求行与超大请求头 | `MAX_HTTP_LINE_BYTES = 8 * 1024` 与 `MAX_HEADER_LINES = 200`；首行非法返回 400、头过长返回 431 | 旧代码会抛 `ArrayIndexOutOfBounds` 或无限扩大缓冲区 |
| 同一上游主机反复失败耗尽线程池 | `UpstreamBreaker` 在 60s 内攒满 3 次失败后进入熔断 | 按天计数的失败不能当天直接判死刑 |

### 读超时的两档预算

常量层面保留了：

- `CONNECT_TIMEOUT_MS = 15_000`：连接超时。
- `READ_TIMEOUT_MS = 30_000`：上行响应阶段的超时，仍用于 OkHttp 读超时和 `handle()` 外的 Socket 读超时兜底。
- `HEADER_READ_TIMEOUT_MS = 5_000`：仅用于 `readRequest(Socket)` 阶段。
- `WRITE_TIMEOUT_MS = 30_000`：`fix-D2` 增加，防止写回 WebView 时 worker 永久阻塞。

`handle(Socket client)` 在 `client.setSendBufferSize(64 * 1024)` 之后调用 `readRequest(c)`，并在 `finally` 块中对 `SocketTimeoutException` 打印“proxy upstream read timeout … after Xms”，其余异常打印“proxy connection failed … in Xms”。日志中的 `diag` 在进入请求体处理前为 `req=none`；取得 `req.path` 后升级为 `req=<路径首段>`；进入转发阶段后进一步变成 `host=… kind=… range=…`。因此：

- 如果日志停留在 `req=none`，说明连接在 `readRequest` 内部就挂了。
- 如果是 `SocketTimeoutException`，`handle` 中的 catch 会把 `diag` 解释为“上游读超时”，而非旧的“连接失败 + 栈”。

`readRequest(Socket c)` 的核心流程是：

1. `c.setSoTimeout(HEADER_READ_TIMEOUT_MS)`。
2. 通过 `new java.io.BufferedInputStream(c.getInputStream(), 8 * 1024)` 一次性包装输入流，避免旧代码两次 `c.getInputStream()` 逐字节 `read()` 造成的首字节丢失。
3. `readLine(in, MAX_HTTP_LINE_BYTES)` 取请求行；如果读到 `IOException`，记录 `proxy request line unreadable, closing (...)` 并 `return null`。
4. `requestLine.split(" ")` 后要求长度 ≥ 2；否则返回 400 的 `Bad Request`。
5. `for (int i = 1; i < MAX_HEADER_LINES; i++)` 循环解析头：
   - 每次 `readLine` 抛出 `IOException` 时记录 `proxy request headers unreadable req=... (...)` 并 `return null`。
   - 空行结束头部解析。
   - 只把合法的 `range` 头存入 `HttpReq`；其余本机回环头一律不接受。
6. 若循环走完仍未遇到空行，记录 `proxy request headers exceed ... lines req=..., rejecting`，返回 431，并 `return null`。
7. `finally` 分支无条件 `c.setSoTimeout(READ_TIMEOUT_MS)`，把 5 秒头阶段预算换回 30 秒上游预算。

`readLine(InputStream in, int maxBytes)` 则以 1024 字节为单位块读，遇到 LF 返回字符串；字符数超过 `maxBytes` 时抛出 `java.io.IOException`；EOF 返回 null。这个方法同时服务于请求行与请求头，因此 `MAX_HTTP_LINE_BYTES` 既是请求行行长阈值，也是所有头部字节的单行上限。

### readRequest 对调用方的归因口径

`handle` 中 `HttpReq req = readRequest(c); if (req == null) return;` 意味着：所有“读不出合法请求”的分支都不继续转发，而是在各自分支写出 400/431 或关闭连接。日志关键词包括：

- `proxy request line unreadable, closing (SocketTimeoutException): ...`
- `proxy malformed request line: ...`
- `proxy request headers unreadable req=<kind> (<IOException 名>): ...`
- `proxy request headers exceed 200 lines req=<kind>, rejecting`

`diag` 在 `readRequest` 返回时仍为 `req=none`，因此这部分问题会被归入“连接失败”大类；但如果异常来自 OkHttp 之外的上游阶段，`handle` 中的 `try / finally` 仍可借助剩余 `diag` 与耗时区分“请求头阶段”和“转发阶段”。这也是本次修订强调“不要把 readRequest 的失败混进常规 401/403 归因日志”的原因。

### 按上游主机的短时熔断

`UpstreamBreaker` 是一个进程内、不跨进程落盘的熔断器，构造参数分别是：

- `tripCount`：最少 `Math.max(1, tripCount)`，保证判定逻辑不会除以或按 0 计数。
- `windowMs`：失败计数窗口。
- `breakMs`：进入 break 后禁止回源的时长。
- `hostCap`：统计项上限，默认按传入值取最大 1 的上限。

内部 `Stat` 保存 `lastFailureAt`、`failures` 和 `breakUntil`；`stats` 是 `accessOrder=true` 的 `LinkedHashMap`，并通过 `Collections.synchronizedMap` 保证读写同步，LRU 淘汰在 `removeEldestEntry` 中按 `UpstreamBreaker.hostCap` 剪裁。

| 方法 | 返回值 | 语义 |
| --- | --- | --- |
| `noteFailure(host, now)` | `true` 表示刚刚触发熔断 | 距上次失败超过窗口则重计；失败数 ≥ tripCount 且未到 breakUntil 时写入 breakUntil，并把 failures 清零 |
| `remainingMs(host, now)` | 0 = 放行，> 0 = 还需等待的毫秒 | breakUntil ≤ now 时先清空旧状态再放行；到期不清零会令恢复后的第一次抖动再次熔断，因此实现中会重置 `breakUntil` 和 `failures` |
| `clear(host)` | void | 一次 2xx/3xx 后可用响应即遗忘该主机失败节奏 |

`LocalProxyPlugin` 在模块级初始化：

- `UPSTREAM_WINDOW_MS = 60_000L`。
- `UPSTREAM_TRIP_COUNT = 3`。
- `UPSTREAM_BREAK_MS = 60_000L`。
- `MAX_UPSTREAM_HOSTS = 64`。
- `private final UpstreamBreaker upstream = new UpstreamBreaker(UPSTREAM_TRIP_COUNT, UPSTREAM_WINDOW_MS, UPSTREAM_BREAK_MS, MAX_UPSTREAM_HOSTS);`

熔断判定由 `noteUpstreamFailure(String url, String reason)` 完成：先用 `upstreamHost(url)` 抽主机；`hostOf` 解析失败时返回 `"unparsed"`，`upstreamHost` 把空主机或 `"unparsed"` 统一视为 null，此时**宁可不熔断也不把一堆解析不了的地址并成一条死线路**。一旦 `upstream.noteFailure(host, SystemClock.elapsedRealtime())` 返回 true，就打印一行固定模板日志，包含 host、`UPSTREAM_BREAK_MS`、`UPSTREAM_TRIP_COUNT` 与 `UPSTREAM_WINDOW_MS`，并以 `brief(reason, 90)` 截断具体失败原因。

### forward 中的熔断检查、剩余时长与 upstreamp-broken 日志

`forward()` 的主体顺序值得逐条确认：

1. 解析 `redirectCacheKey(token, target.url)`，命中缓存则直接覆盖 `url`。
2. `String brokenHost = upstreamHost(url); long breakLeft = brokenHost == null ? 0L : upstream.remainingMs(brokenHost, SystemClock.elapsedRealtime());`
3. `if (breakLeft > 0)`：
   - 调用 `logUpstreamStatus("upstream-broken status=503", 503, hostKind + " reason=broken remaining=" + breakLeft + "ms range=" + (range == null ? "-" : range), -1L)`。
   - 直接 `writeSimple(client, 503, "Upstream Temporarily Broken")` 并 `return`。
4. `buildRequest(target, url, range).build()`。
5. `httpClient.newCall(request).execute()`；catch 分支把连接失败或读到一半的超时登记为上游失败后 `throw e`。
6. `int status = response.code();`。
7. 最多 `MAX_REDIRECTS` 次 3xx 跳转；跳转期间的 `IOException` 会携带 `redirect hop N` 后缀再次进入 `noteUpstreamFailure`。
8. 成功分支中，对 `status < 400` 用 `upstream.clear(host)` 提前放行。
9. `status >= 500` 按一次上游失败登记；`4xx` 不登记，因为它们代表“这次请求的内容不对”，熔断另一台主机并不能解决问题。
10. 最终 `if (status >= 300) logUpstreamStatus(...)`，带上主机、`pathOf(url)` 与 `range`，以及从 `upstreamStartedAt` 算出的上游耗时。

值得注意的是：熔断检查放在 `buildRequest` 之前，但在 3xx 跳转解析之后。注释解释了这一点——缓存指向的 CDN 也可能是当前正在熔断的主机。

upstream-broken 日志的去抖键是字符串 `"upstream-broken status=503"`，因此同一分钟内对同一个主机连续 503 只会发一次“首次立即记 + 后续计入 repeat”的组合；它没有附加 URL 主机，这是刻意的——熔断本身就是按主机维度保护的聚合行为，不需要用每一条 503 日志重复证明同一件事。真正需要逐条确认的是跳转完成后的 `hostKind + " status=" + status` 键，它记录了真实上游返回的 path 与 range。

```mermaid
flowchart TD
    Forward["forward(client, target, range, token, hostKind)"] --> Cache["查找 302 跳转缓存"]
    Cache --> Host["upstreamHost(url)"]
    Host --> Remaining["upstream.remainingMs(host,<br/>elapsedRealtime())"]
    Remaining --> Check{"breakLeft > 0？"}
    Check -->|是| Broken["logUpstreamStatus(\"upstream-broken status=503\",<br/>503, hostKind + ' reason=broken<br/>remaining=Xms range=...' , -1L)"]
    Broken --> Write503["writeSimple(503, 'Upstream Temporarily Broken')<br/>return"]
    Check -->|否| Exec["httpClient.newCall(request).execute()"]
    Exec --> Catch{"IOException？"}
    Catch -->|是| FailNote["noteUpstreamFailure(url, 异常类型)<br/>throw e"]
    Catch -->|否| Redirect["最多 6 次 3xx 跳转"]
    Redirect --> Status["读取 status"]
    Status --> Success{"status < 400？"}
    Success -->|是| Clear["upstream.clear(host)"]
    Success -->|否| Fifth{"status >= 500？"}
    Fifth -->|是| Count["noteUpstreamFailure(url, 'status=' + status)"]
    Fifth -->|否| NoAction["4xx 不算熔断依据"]
    Clear --> MaybeLog["status >= 300 仍记录 hostKind status=...]
    Count --> MaybeLog
    NoAction --> MaybeLog
    MaybeLog --> WriteBack["流式回写或清单重写"]
```

**图示来源**
- [LocalProxyPlugin.java:508-770](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L508-L770)
- [UpstreamBreaker.java:20-108](file://android/app/src/main/java/com/qoder/cinema/UpstreamBreaker.java#L20-L108)

### UpstreamBreaker 的时序细节

`noteFailure(host, now)` 在 `synchronized (stats)` 中的顺序是：

1. `stat.failures` 在 `now - stat.lastFailureAt > windowMs` 时被重置为 0。
2. `stat.lastFailureAt = now`。
3. `stat.failures++`。
4. 若 `failures >= tripCount` 且 `stat.breakUntil <= now`，写入 `breakUntil = now + breakMs`、`failures = 0`，并返回 true。

这个实现有一个需要特别注意的点：**进入 break 时把 failures 清零**。此后再次调用 `noteFailure` 的累计值会从 0 开始；真正的“熔断窗口”由 `breakUntil - now` 表达，而不是 failures 字段。

`remainingMs(host, now)` 的顺序则是：

1. 找不到 stat → 返回 0。
2. `breakUntil <= now` → 先清理旧状态，再返回 0。
3. 否则返回 `breakUntil - now`。

`clear(host)` 只写入，不走 `breakUntil <= now` 的清理分支，因为它本身就在 `synchronized (stats)` 内。

| 场景 | noteFailure | remainingMs | 后续 behavior |
| --- | --- | --- | --- |
| 第一次失败 | `failures = 1`，返回 false | 0 | 继续回源 |
| 60s 内累计到 3 次 | `breakUntil = now + 60000`，返回 true | `≤ 60000` | 下一条请求立即 503 |
| break 期间收到 2xx | `clear` 置 `failures = 0`、`breakUntil = 0` | 0 | 提前恢复 |
| break 到期 | `remainingMs` 清理后返回 0 | 0 | 自然恢复，不计额外失败 |
| 主机无法解析 | `noteFailure(null, ...)` 在方法开头 `return false` | 0 | 既不熔断也不阻断 |

### 与上游状态码日志的配合

`logUpstreamStatus(dedupeKey, status, details, elapsedMs)` 仍是 P0-2 的聚合入口。它基于 `(dedupeKey, status)` 去抖，最多 `MAX_UPSTREAM_LOG_KEYS = 64` 条键，窗口内重复请求累计 `repeat`，到期后把重复数附在下一条日志上。新增的 upstream-broken 分支也走同一个表，区别是：

- 键固定为 `"upstream-broken status=503"`。
- `details` 包含 `hostKind`、`reason=broken`、`remaining=Xms` 与 `range`。
- `elapsedMs` 固定为 `-1`，因此最终字符串里不会出现 “in -1ms”。

这符合 P2-6 的取舍：**熔断是高频抑制手段，不需要和每个上游返回状态一样详细；但它必须留下 503、主机类型、剩余时长和请求种类，才能让排查者知道“这条连接是被熔断拦下的，而不是上游真的没回”。**

### 常见问题定位

| 现象 | 优先查看的线索 | 下一步 |
| --- | --- | --- |
| 播放请求完全没有进入转发 | `proxy request line unreadable`、`proxy malformed request line`、`proxy request headers exceed ...` | 这类问题在 `readRequest` 阶段就终止；`diag` 为 `req=none`，不要把它归因到上游 401/403 上 |
| 5 秒内客户端断开 | `readRequest` 中 `HEADER_READ_TIMEOUT_MS` 的 `SocketTimeoutException` | 通常是预连接、页面切走的半途请求或半开连接；检查客户端是否存在空闲 keep-alive 长尾 |
| 同一主机在短时间内持续报 503 | `"proxy upstream status=503"` 或 `"upstream-broken status=503"` | 先看 `remaining=Xms` 判断是否还在 60s 熔断窗口 |
| 同一主机 2xx 后突然又熔断 | `UpstreamBreaker.noteFailure` 是否被 `IOException` 分支、`stream:` 分支或 3xx 跳转 catch 误调用 | 只有 5xx、连接失败与流中途断才算上游失败；4xx 不登记 |
| 某主机始终不被熔断，但线程池仍被拖慢 | `hostOf(url)` 返回 `"unparsed"`，`upstreamHost` 将其变成 null | 主机不健全时宁可不断链；排查 URL 是否含残缺 Scheme 或 Query |

**本节来源**
- [LocalProxyPlugin.java:1-140](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L1-L140)
- [LocalProxyPlugin.java:325-345](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L325-L345)
- [LocalProxyPlugin.java:508-814](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L508-L814)
- [UpstreamBreaker.java:1-108](file://android/app/src/main/java/com/qoder/cinema/UpstreamBreaker.java#L1-L108)

## 依赖关系与耦合分析

```mermaid
graph LR
    PlayerTypes["types.ts<br/>PlayableEngine 接口"] --> VideoEngine["VideoEngine.ts"]
    PlayerTypes --> HlsEngine["HlsEngine.ts"]
    PlayerTypes --> NativeEngine["NativeEngine.ts"]

    SourceGuard["sourceGuard.ts"] --> HlsEngine
    SourceGuard --> NativeEngine
    SharedErrors["errors.ts"] --> All["各引擎与控制器"]
    SharedFail["sourceFailure.ts"] --> Errors["错误分类/文案"]

    HlsEngine --> VideoEngine
    NativeEngine --> ExoPlugin["exoPlayerPlugin.ts"]
    PlayerController["PlayerController.ts"] --> VideoEngine
    PlayerController --> HlsEngine
    PlayerController --> NativeEngine
    PlayerController --> ExoPlugin
    PlayerController --> SourceGuard
    PlayerController --> Handoff["waitForEngineHandoff()"]

    View["PlayerView.vue"] --> Playback["usePlaybackSession.ts"]
    View --> Diagnostics["usePlayerDiagnostics.ts"]
    View --> Tracks["usePlayerTracks.ts"]
    View --> PlayerController
    Playback --> Failover["failoverSession (模块级)"]
    Playback --> PlayerController
    Diagnostics --> PlayerStore["playerStore.engineKind"]
    Tracks --> PlayerController
    Tracks --> PlayerStore
    LocalProxy["LocalProxyPlugin.java<br/>非 2xx 日志、超时拆分与熔断"] -.-> ExoPlugin
```

**图示来源**
- [types.ts:105-186](file://src/player/types.ts#L105-L186)
- [HlsEngine.ts:1-50](file://src/player/HlsEngine.ts#L1-L50)
- [NativeEngine.ts:1-40](file://src/player/NativeEngine.ts#L1-L40)
- [PlayerController.ts:1-50](file://src/player/PlayerController.ts#L1-L50)
- [PlayerController.ts:165-190](file://src/player/PlayerController.ts#L165-190)
- [usePlaybackSession.ts:1-30](file://src/composables/usePlaybackSession.ts#L1-L30)
- [usePlayerDiagnostics.ts:58-78](file://src/composables/usePlayerDiagnostics.ts#L58-L78)
- [usePlayerTracks.ts:1-30](file://src/composables/usePlayerTracks.ts#L1-L30)
- [LocalProxyPlugin.java:325-345](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L325-L345)
- [UpstreamBreaker.java:1-108](file://android/app/src/main/java/com/qoder/cinema/UpstreamBreaker.java#L1-L108)

### 耦合要点

1. **PlayableEngine 解耦引擎实现**  
   UI 和业务只依赖 `PlayableEngine` 的公开方法，不需要感知使用的是浏览器视频标签还是 ExoPlayer。
2. **HlsEngine 强依赖 VideoEngine**  
   HlsEngine 复用 VideoEngine 的视频元素、事件和帧统计；这是合理组合而非循环依赖。
3. **NativeEngine 依赖 exoPlayerPlugin 类型契约**  
   新能力若只新增于 JS 类而没有在 `exoPlayerPlugin.ts` 中声明，会导致运行时找不到方法；当前代码通过局部类型和可选探测缓解此风险。
4. **SourceGuard 与 errors 解耦 shared 和 player**  
   `DASH_UNSUPPORTED_MESSAGE` 放在 shared，避免 shared 反向依赖 player；错误码和用户文案也集中在 `errors.ts`。
5. **NativeEngine 到 `E_FAKE_SOURCE_CONTENT` 的单向分流**  
   该错误码是新增的专用分支，目的是把“伪播放清单”从通用解码错误中剥离出来，不影响其它 IO、超时和本地容器损坏的处置。
6. **B3 后 View 与引擎之间多出两条细管道**  
   `usePlaybackSession` 通过 `controller()` getter 访问当前 `PlayerController`，而不用保存构造引用；`usePlayerDiagnostics` 监听 `player.engineKind` 做诊断写入。两者都不复制引擎决策的结果，只消费状态变化。
7. **`usePlayerTracks` 以 getter 形式接入 controller**  
   因为它在 `usePlayerTracks` 中被引用，而 `controller()` 必须在 `onMounted` 之后才有值；模块内部只做空指针快速退出，不做全局寻找。
8. **本地代理的非 2xx 日志与熔断不归约 JS 端职责**  
   `LocalProxyPlugin` 不负责把状态码翻译成 `E_HTTP_401` 等业务码，也不把请求头异常翻译为上游 4xx/5xx。它只做“主机 + 路径 + Range + 耗时 + 重复计数”与“60s 内三次失败的短期熔断”，JS 的 `httpStatusFromText` / `httpPlayError` / `toLoadError` / `toPlayError` 才是最终的错误码与重试归属层。
9. **引擎回退的两条路共享同一帧余量原语**  
   两个 `await waitForEngineHandoff()` 都挂在同一个 `ENGINE_HANDOFF_GRACE_MS` 上，新增其它回退分支时应优先复用该函数，而不是复制自己的 setTimeout/rAF 计时。
10. **P2-6 的 `readRequest` 与 `forward` 是两个互不重复的防线**  
   `readRequest` 负责“请求能不能被我们正确读取”，返回 null 表示这条连接不必继续处理；`forward` 中的 `upstream.remainingMs(...)` 负责“上游这条主机现在是不是还在一分钟的惩罚窗口”。两者共用同一 `SYSTEM_CLOCK` 口径，但前者不碰 `UpstreamBreaker`，后者只对连接失败、5xx 和流中断登记失败。

**本节来源**
- [types.ts:105-186](file://src/player/types.ts#L105-L186)
- [LocalProxyPlugin.java:325-345](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L325-L345)
- [LocalProxyPlugin.java:508-814](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L508-L814)
- [UpstreamBreaker.java:20-108](file://android/app/src/main/java/com/qoder/cinema/UpstreamBreaker.java#L20-L108)
- [NativeEngine.ts:974-1043](file://src/player/NativeEngine.ts#L974-L1043)
- [usePlaybackSession.ts:1-30](file://src/composables/usePlaybackSession.ts#L1-L30)
- [usePlayerDiagnostics.ts:63-78](file://src/composables/usePlayerDiagnostics.ts#L63-L78)
- [usePlayerTracks.ts:80-120](file://src/composables/usePlayerTracks.ts#L80-L120)
- [PlayerController.ts:165-190](file://src/player/PlayerController.ts#L165-190)

## 性能特征与调优点

| 引擎 | 典型瓶颈 | 已有优化 | 可进一步优化点 |
| --- | --- | --- | --- |
| VideoEngine | 首帧解码慢、HEVC 等编码在 WebView 上黑屏；时长未知时续播 seek 被压成 0 | 帧统计、第一帧观察、`getFrameStats`、挂起式 `flushPendingSeek` | 对已知不支持的容器/编码可提前降级；持续监听 `durationchange` 直到 `duration > 0` 再补落目标 |
| HlsEngine | 首清单到首帧、频繁 ABR 切换、弱网分片超时 | startFragPrefetch、2Mbps 预估、缩短 starve/loading timeout、按需增大高码率缓冲 | 可按历史带宽曲线调 `abrEwmaDefaultEstimate` |
| NativeEngine | 原生 plugin 方法缺失、Surface 尺寸不稳定、进度轮询开销 | sessionId/requestGeneration、rect watch、`callOptional`、每 1 秒轮询 | 可根据屏幕刷新率或空闲状态降低轮询频率 |
| 引擎链整体 | 路由重建丢失换线预算 | `failoverSession` 模块级、`shallowRef` 句柄 | 避免把兜底状态搬回组件实例 ref |
| 轨道偏好 | 一次 `onTracksChanged` 连发多份快照 | 按域各自 `textPrefDone` / `audioPrefDone` | 可在极高频回调中对快照加防抖窗口 |
| 本地代理上游状态码 | 死链反复 401 淹没诊断 | `UPSTREAM_LOG_WINDOW_MS` 与 `MAX_UPSTREAM_LOG_KEYS` 去抖 | 可考虑按 `hostKind` 单独限流，但仍不能牺牲首次上报 |
| 引擎回退 | 回退时同步拆旧 + 起新引发 BLASTBufferQueue 竞争 | `disposeLoadingEngine` 前置、rAF + 96ms backstop 余量 | 仅在回退两条路使用，不要在正常切集分支引入额外等待 |
| 本地代理请求头 | 无缓冲逐字节 read + 无行长与行数上限 | BufferedInputStream + `MAX_HTTP_LINE_BYTES` + `MAX_HEADER_LINES` | 无需继续扩大行缓冲；超限应由 400/431 终止连接 |
| 本地代理上游熔断 | 同一主机反复失败耗尽 4~8 线程池 | `UPSTREAM_WINDOW_MS = 60s`、`UPSTREAM_TRIP_COUNT = 3`、`UPSTREAM_BREAK_MS = 60s` | 如需更严格的单实例保护，可增加 per-request 配额，但不要破坏 `clear()` 提前放行 |

**本节来源**
- [HlsEngine.ts:100-220](file://src/player/HlsEngine.ts#L100-L220)
- [NativeEngine.ts:340-440](file://src/player/NativeEngine.ts#L340-L440)
- [NativeEngine.ts:420-520](file://src/player/NativeEngine.ts#L420-L520)
- [usePlaybackSession.ts:100-160](file://src/composables/usePlaybackSession.ts#L100-L160)
- [usePlayerTracks.ts:160-240](file://src/composables/usePlayerTracks.ts#L160-L240)
- [LocalProxyPlugin.java:200-814](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L200-L814)
- [UpstreamBreaker.java:20-108](file://android/app/src/main/java/com/qoder/cinema/UpstreamBreaker.java#L20-L108)
- [PlayerController.ts:165-190](file://src/player/PlayerController.ts#L165-190)

## 常见异常与排错指南

### 一、HLS 首段延迟

#### 表现

- 列表解析很快，但首帧很慢。
- 首次选到低清晰度后跳到更高清晰度时短暂卡顿。
- 移动网络下出现分段超时。

#### 根因线索

- 清单解析完成，但首片段还未开始拉取或仍在排队。
- ABR 评估过于保守或激进。
- 弱网下 `fragLoadingTimeOut=20s`、`manifestLoadingTimeOut=8s` 已比较敏感，但仍可能遇到 CDN 冷加载。

#### 排查步骤

1. 查看 `HlsEngine` 日志中的 `networkError` 和 `mediaError`，确认是网络失败还是解码失败。
2. 观察 `levels` 和 `currentLevel` 是否在 `MANIFEST_PARSED` 后立即变化。
3. 如果是 VOD 场景，重点验证 `startFragPrefetch` 与 `testBandwidth=false` 的组合是否生效。
4. 若频繁切清导致闪烁，可考虑提高 `abrBandWidthFactor` 或 `abrBandWidthUpFactor`。

**本节来源**
- [HlsEngine.ts:100-220](file://src/player/HlsEngine.ts#L100-L220)

### 二、DRM 白屏或“视频解码失败”

#### 表现

- HLS 地址能打开，但进入解码后才报 `E_DECODE`。
- DASH `.mpd` 被当作普通地址，最终解码失败。
- 有些用户看到空白画面，但没有直观文案说明“本 App 不支持受保护内容”。

#### 根因线索

- 清单中有 `SAMPLE-AES`、`FAIRPLAY`、`WIDEVINE` 等非 AES-128 密钥方法。
- URL 末尾 fragment 带 `#EXT-X-KEY`。
- 顶层清单没解密标识，只有变体清单有。

#### 正确修复路径

1. 通过 `detectUnsupportedSource` 或 `assertSourceSupported` 前置判断。
2. DASH 直接返回 `E_UNSUPPORTED_FORMAT`。
3. DRM 清单返回 `E_DRM_PROTECTED`，不可重试。
4. UI 通过 `ERROR_MESSAGES` 和 `classifySourceFailure` 展示“暂不支持 DASH(.mpd) 格式”或“不支持受保护内容”。
5. 不要试图绕过 DRM 或用外部浏览器兜底，除非产品明确要求。

**本节来源**
- [sourceGuard.ts:200-320](file://src/player/sourceGuard.ts#L200-L320)
- [LocalProxyPlugin.java:325-345](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L325-L345)
- [NativeEngine.ts:974-1043](file://src/player/NativeEngine.ts#L974-L1043)

### 三、NativeEngine 类型不匹配

#### 常见现象

- `ExoPlayer.setAudioTrack is not a function`。
- `ExoPlayer.isPipActive is not a function`。
- 切后台行为不生效或崩溃。

#### 根因

- 安装包版本缺少新版桥接方法。
- JS 侧调用了一个同步方法，但 `.catch()` 无法捕获同步 `TypeError`。

#### 修复方式

- 用 `callOptional` 分支调用可能不存在的方法。
- 使用局部结构类型 `ExoPlayerExtBridge` 配合 try/catch 探测可选方法。
- 对 UI 能力（画中画、音轨列表）做 `try/catch` 兜底，并把异常记为 debug 日志而非播放失败。

**本节来源**
- [NativeEngine.ts:480-580](file://src/player/NativeEngine.ts#L480-L580)
- [exoPlayerPlugin.ts:160-235](file://src/native/exoPlayerPlugin.ts#L160-L235)

### 四、Web 与 Android 行为差异

| 方面 | Web VideoEngine/HlsEngine | Android NativeEngine |
| --- | --- | --- |
| 播放态来源 | `HTMLVideoElement` 事件 | `exostate` 事件 + `progress()` |
| 进度缓冲 | `video.buffered` | 用当前进度近似替代 |
| 首帧 | `requestVideoFrameCallback` / `totalVideoFrames` | `firstframe` + `hasVideoTrack` |
| DRM | 由 hls.js + SourceGuard 组合 | 由 `E_DRM_PROTECTED` / `not supported` 等原生错误码驱动 |
| 多清晰度 | `hls.levels` | ExoPlayer 视频轨道列表 |
| 画中画 | 视浏览器支持 | `ExoPlayer.enterPip/exitPip/isPipSupported/isPipActive` |
| 纯音频 | 正常走 video | `setAudioOnly` 收起 surface |
| Surface 黑屏 | 可能表现为总帧数为 0 | 通过 `surfaceValid`、`firstFrameRendered` 诊断 |
| 内嵌轨道回调 | 不适用 | 一次 `onTracksChanged` 连发 textTracks 与 embeddedTracks |
| 非 2xx 来源 | 一般由 fetch/XHR 或 MediaError 表达 | 本地代理先记录主机/路径/Range/耗时，JS 从报错文本提取 HTTP 状态码 |

**本节来源**
- [VideoEngine.ts:140-210](file://src/player/VideoEngine.ts#L140-L210)
- [NativeEngine.ts:340-440](file://src/player/NativeEngine.ts#L340-L440)
- [NativeEngine.ts:740-860](file://src/player/NativeEngine.ts#L740-L860)
- [usePlayerTracks.ts:160-240](file://src/composables/usePlayerTracks.ts#L160-L240)

### 五、续播位置在 `duration` 未上报时被压成 0

#### 表现

原生引擎超时回退到 WebView 后，界面从 `00:00` 起播，续播位置整轮丢失；真机读数中常见的 `prepare startPositionMs` 被解释器接受，但最终没有生效。

#### 根因

`VideoEngine.seek()` 旧实现调用 `Math.min(sec, this.getDuration())`。`getDuration()` 会把 `NaN` 或 `0` 的浏览器时长归一化为 0；在 Android WebView 的 HLS 场景中，`loadedmetadata` 到达时时长常常仍未上报，于是续播位置被强制夹成 0。

#### 已落地的修复

1. 把上界判断收窄为“只有 `duration > 0` 才用 `Math.min(Math.max(0, sec), duration)`；否则用 `Math.max(0, sec)`。
2. 用 `pendingSeekSec: number | null` 记录目标，不再把 0 当作最终位置。
3. `flushPendingSeek()` 只在 `video.duration > 0`、`pendingSeekSec !== null` 且未到目标 1 秒范围内时才写入 `currentTime`；写入前先把字段置空，避免重复落地。
4. `loadedmetadata` 与 `durationchange` 都成为唤醒点；Android WebView 可能在 `loadedmetadata` 阶段就拿到 `duration`，因此不应只依赖 `durationchange`。
5. `load()` 中 `pendingSeekSec = null`，让下一条媒体的挂起目标不泄露到新流。
6. 测试覆盖“时长未知时 seek 不被夹成 0”“`durationchange` 落地挂起目标”“`loadedmetadata` 落地挂起目标”“时长已知立即定位”“越界仍被时长夹住”“挂起只补一次”“换源作废挂起”七个事实。

排错时，应优先用相同的方式 mock `duration` 的 getter/setter，再断言 `engine.video.currentTime` 或测试 stub 暴露的 `time`；不要只断言 `duration`，否则测不出 WebView 对 `currentTime` 的静默丢弃。

**本节来源**
- [VideoEngine.ts:24-45](file://src/player/VideoEngine.ts#L24-L45)
- [VideoEngine.ts:91-142](file://src/player/VideoEngine.ts#L91-L142)
- [videoEngineResumeSeek.spec.ts:31-160](file://tests/player/videoEngineResumeSeek.spec.ts#L31-L160)

### 六、原生返回无效播放清单

#### 表现

- 地址可以 HTTP 200 返回。
- `HlsEngine` 或 ExoPlayer 在解析阶段失败。
- 旧实现可能把它折叠成“格式不支持”或“解码失败”，甚至出现“格式不支持：”这样的不完整提示。

#### 根因

当服务端返回的不是有效播放清单，而 `errorCodeName` 被原生确定为 `ERROR_CODE_PARSING_MANIFEST_MALFORMED` 时，这条错误应当表达“线路内容不正确”，不能当作本地解码器失效。

#### 正确做法

- NativeEngine 的 `toPlayError` 识别该错误名后，返回 `E_FAKE_SOURCE_CONTENT` 和“该线路返回的正文不是有效播放清单，请更换线路或源”。
- 仅命中 `PARSING_MANIFEST_MALFORMED`，不波及 `*_CONTAINER_MALFORMED` 等本地损坏。
- UI 按“伪内容”分类，不建议简单地把这条错误全部等同于未知解码错误。
- 由于 `E_FAKE_SOURCE_CONTENT` 已加入 `FAILOVER_ERROR_CODES`，自动换线/换源仍然是合法动作，但必须保证“只换线路，不换到另一条也返回同样伪内容”的源。

**本节来源**
- [NativeEngine.ts:992-1043](file://src/player/NativeEngine.ts#L992-L1043)
- [usePlaybackSession.ts:80-120](file://src/composables/usePlaybackSession.ts#L80-L120)

### 七、Web 端“格式不支持：”悬空文案

#### 表现

用户在 `MEDIA_ERR_SRC_NOT_SUPPORTED` 或同类解码失败后，看到标题中带着冒号但没有原因的提示。

#### 根因

Android WebView 上 MediaError 的 `message` 经常是空字符串；之前的空值合并无法区分空串，于是模板拼出 `格式不支持：`。

#### 正确做法

把 VideoEngine 的 `onError` 改用 `mediaError?.message?.trim() || '未给出原因'`，再套进对应错误信息模板。无论错误码是 `E_NETWORK`、`E_DECODE` 还是 `E_UNSUPPORTED_FORMAT`，用户都能看到完整可读原因。

**本节来源**
- [VideoEngine.ts:78-110](file://src/player/VideoEngine.ts#L78-L110)

### 八、401/402/403 被误判为普通解码错误

#### 表现

- m3u8、分片或密钥请求返回 401/402/403。
- 用户只看到通用播放失败。
- 日志里没有清楚指出是过期签名 key、计费网关拦截还是防盗链。
- 旧实现可能让失败再次进入内置引擎，进一步混淆诊断。

#### 根因

这类失败不是 WebView 解码能力问题，而是远端明确拒绝。由于 HLS 清单、分片和密钥会经本地代理转发，真正知道“哪个 host、哪条 path、哪个 Range、花费多少毫秒”的环节是 `LocalProxyPlugin.forward()`。若只在 JS 侧看错误码，就无法区分它们是清单、密钥还是分片请求。

#### 已落地处理

1. `forward()` 在完成所有 3xx 跳转后，对所有 `status >= 300` 的请求调用 `logUpstreamStatus()`。
2. 日志键是 `hostKind + " status=" + status`，内容包含 host、path 与 range，并通过 `UPSTREAM_LOG_WINDOW_MS` 与 `repeat` 抑制死链风暴。
3. JS 端 `toLoadError` 与 `toPlayError` 从 message 或 `causeChain` 中抽出 401/402/403/…，经 `httpStatusToErrorCode` 映射后，把 402 统一为 `E_SOURCE_UNAVAILABLE`，其余按标准 HTTP 错误码输出。
4. 测试通过 `it.each([401, 402, 403])` 确认：日志类别是“原生 HLS 地址失效，交回页面重新获取”，不产生“播放中引擎报错”，不会残留 `video` DOM，也不会继续调用内置引擎。

```mermaid
flowchart TD
    Failure["原生 prepare 失败"] --> Text["取出 message 与 errorCodeName"]
    Text --> Extract{"causeChain 或 message<br/>含 Response code 吗？"}
    Extract -->|否| Other["交给 IO/超时/解码常规分支"]
    Extract -->|是| Parse["httpStatusFromText(text)"]
    Parse --> Map["httpPlayError(status)"]
    Map --> Choice{"status 是 401/402/403？"}
    Choice -->|401| E401["E_HTTP_401"]
    Choice -->|402| E402["E_SOURCE_UNAVAILABLE"]
    Choice -->|403| E403["E_HTTP_403"]
    Choice -->|其它| EGeneric["httpStatusToErrorCode(status)"]
    E401 --> Refresh["record ‘原生 HLS 地址失效’<br/>交给页面刷新"]
    E402 --> Refresh
    E403 --> Refresh
    EGeneric --> Refresh
```

**图示来源**
- [NativeEngine.ts:974-1043](file://src/player/NativeEngine.ts#L974-L1043)
- [engineChainLogging.spec.ts:414-463](file://tests/player/engineChainLogging.spec.ts#L414-L463)

### 九、自动换线无效或反复切线

#### 典型症状

- 报错弹出来了，但没有自动换下一条线路。
- 路由 key 重建后，原本有效的“再试 N 条线路”额度归零。
- 用户在 A 线和 B 线之间反复跳转。

#### 排查顺序

1. **错误码是否在 `FAILOVER_ERROR_CODES` 内？** 不在则自动兜底直接被拒。
2. **当前是否已有 `failoverRunning` 或未完成的换线/换源导航？** 是的话 `runFailover` 直接退出，避免竞争条件。
3. **是否命中 `pendingLineSwitchEpisode` 或 `pendingMediaSwitch`？** 这两个标记用于让路由 watcher 跳过自己发起的那一次加载。
4. **目标线路是否存在同一集号？** 不存在会提示并保持原线路，不会用第 1 集冒充切线成功。
5. **是否 `auto: true` 却被回滚了原线路？** 正常行为是不回滚；若发现回滚，说明调用方传入的 `opts.auto` 不是 `true`。
6. **换源是否超 5 个候选或 12s 超时？** 超出时只取已完成的候选；没有成功候选时交回错误面板。

**本节来源**
- [usePlaybackSession.ts:120-330](file://src/composables/usePlaybackSession.ts#L120-L330)
- [PlayerView.vue:2202-2224](file://src/views/PlayerView.vue#L2202-L2224)

### 十、诊断中没有引擎切换记录

#### 表现

导出播放诊断包后，“引擎”字段只有首项，看不出 `video → hls → native`。

#### 根因

- `usePlayerDiagnostics` 是通过 `watch(() => player.engineKind, fn)` 观察 `playerStore.engineKind`。
- 如果 View 没有把最新的 `player.engineKind` 同步进 store，或 store 在重建时被丢弃，就不会触发 watch。
- 另外，引擎链代次通过 `engineAttempt` 与 `engineLoadingAttempt` 隔离，旧引擎事件的写入会被判定过期，这一点与诊断写入无关，但如果混淆两者，可能在排查时误判。

#### 修复方式

确认 `usePlayerController` 或 `usePlayerStore` 中 `engineKind` 的 setter 始终在引擎挂载成功、切换或销毁处更新；不要在 `PlayerController` 内部直接写 store，而应由统一订阅点同步。

**本节来源**
- [usePlayerDiagnostics.ts:63-78](file://src/composables/usePlayerDiagnostics.ts#L63-L78)
- [PlayerController.ts:304-310](file://src/player/PlayerController.ts#L304-L310)

### 十一、切集后音轨菜单停在默认轨

#### 表现

- 用户在 A 集选了“国语 5.1”，切到 B 集后再次切回 A 集，菜单又回到英文或其他默认音轨。
- 切线后同样的现象也会出现。
- 日志里能看到 `轨道偏好下发`，但 payload 的 `audioIds` 为空；或者完全看不到这条日志。

#### 根因链条

1. 原生一次 `onTracksChanged` 会连发 `textTracks` 与 `embeddedTracks` 两推。
2. 第一份推送只有字幕轨道，但 `loaded` 已被翻为 true。
3. 若整体只设一个 `prefDone`，这份半截快照就会消费闸门。
4. 第二份推送虽然带了真实音轨，也不会再调用 `setAudioTrack`。
5. 如果切集过程中先到的旧快照比本集的重置更早到达，又会用旧 `mediaId:episodeId` 把本集 key 永久占住。

#### 排查清单

- 用设备日志筛选 `轨道偏好下发`，确认 `applyText`、`applyAudio`、`audioIds` 的实际值。
- 若 `applyAudio` 一直是 `false` 而 `audioIds` 为空，说明闸门没有放行，应核对 `embeddedTracks.value.audio.length` 与 `audioPrefDone`。
- 若整条日志都不出现，先检查 `embeddedTracks.loaded` 是否真的由 false 转 true，再检查 `trackPrefsAppliedFor` 是否被上一行遗留的 key 拦下。
- 用 `tests/composables/playerTracks.spec.ts` 中的「半截快照」和「切集旧快照」两段测试做回归验证；它们模拟的是相同的竞态形状，可以直接跑单测确认改动没有破坏闸门开关。

**本节来源**
- [usePlayerTracks.ts:80-165](file://src/composables/usePlayerTracks.ts#L80-L165)
- [usePlayerTracks.ts:165-240](file://src/composables/usePlayerTracks.ts#L165-240)
- [playerTracks.spec.ts:210-340](file://tests/composables/playerTracks.spec.ts#L210-L340)

### 十二、本地代理上游状态码日志太多或太少

#### 过多

- 死链接会让每个分片连续 401。
- 如果按每次请求都写完整日志，诊断包会被中间的分片日志淹没。

现有做法是按去抖键“主机 + status 值”累计 `repeat`，每 30 秒写一条汇总，并限制上游状态码日志最多 64 个键。因此应优先相信“这条 host 的某个状态码短时间内发生了 N 次”，而不是期待看到相同地址的每条 N 条日志。

#### 过少

- 401/402/403 必须出现在日志中，否则无法区分过期签名 key、防盗链和节点失效。
- 如果只看到 `E_HTTP_401` 却没有主机、路径或耗时信息，应先确认 `forward()` 是否在 `status >= 300` 分支打了日志，再检查 `logUpstreamStatus` 的去抖键是否与上游实际返回的主机类型一致。
- 如果日志只有一条初始记录，后续重复请求都在窗口内，`repeat` 字段不会立即出现，要到下一个时间窗才输出；这是有意设计的缓冲，不代表失败消失。

**本节来源**
- [LocalProxyPlugin.java:325-345](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L325-L345)
- [LocalProxyPlugin.java:400-420](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L400-L420)

### 十三、引擎回退后仍发生 BLASTBufferQueue SIGSEGV

#### 表现

- 快速切集、手动重放、或“内置失败自动降级到原生”时，Crashlytics/Firebase 上报 `BLASTBufferQueue::acquireNextBufferLocked`。
- 崩溃通常不在 JavaScript 堆栈顶端，而在 RenderThread 或 SurfaceFlinger 线程。
- 旧实现只改了 Android 侧的 release 顺序（下一帧 release），但未在 JS 侧增加等待，导致拆旧与起新仍在同一帧。

#### 根因

`disposeLoadingEngine()` 执行完后，下一个语句就 `new NativeEngine().attach().load()`。即使原生层已经延迟 release，只要 JS 侧没有在 rAF 或 backstop 之后继续执行，仍然可能抢占到同一个 Surface 句柄序列，最终在 `acquireNextBufferLocked` 处崩溃。

#### 已落地的防护

- 在 `nativeAttemptError` 分支，只有当“地址失效”与“离线 .ts”两个 early-throw 条件都不满足时才 `await waitForEngineHandoff()`。
- 在 `webviewFailed && available` 分支，`disposeLoadingEngine(videoEngine)` 之后、`new NativeEngine()` 之前 `await waitForEngineHandoff()`。
- 常量 `ENGINE_HANDOFF_GRACE_MS = 32`，backstop 为 `3 × 32 = 96ms`；如果 rAF 不排（如页面销毁瞬间），则走 96ms 超时返回，绝不阻塞回退链。
- 注释明确：只在回退两条路使用此等待，正常切集的路径中间有取址与能力查询往返，不需要等多帧起播。

#### 排错与回归清单

| 检查项 | 期望结果 |
| --- | --- |
| 非回退的普通切集 | 不执行 `waitForEngineHandoff()` |
| 地址失效（401/402/403）分支 | 直接抛出，不走 `await` |
| 离线裸 `.ts` 失败分支 | 直接抛出 `E_UNSUPPORTED_FORMAT`，不走 `await` |
| rAF 不可用环境 | 96ms backstop 正常 resolve，回退继续 |
| `disposeLoadingEngine` 返回值 | 在 await 之前已执行完毕 |
| `setNativeAttempt(false, attempt)` | 在 await 之前执行，否则 await 结束后 `nativeAttemptError` 不可信 |
| `engineLoadingAttempt` | 应在 await 之后才被置空，否则新 native engine 的 event 会被旧 attempt 判定为过期 |
| 两次回退路径共用同一个等待函数 | 新增回退分支应复用 `waitForEngineHandoff()` |

```mermaid
flowchart TD
    TryNative["try 原生引擎 load"] --> CatchN["catch nativeError"]
    CatchN --> Stale{"destroyed / attempt 不符<br/>E_ABORTED / E_CANCELED？"}
    Stale -->|是| AbortN["disposeLoadingEngine(nativeEngine)<br/>throw E_ABORTED"]
    Stale -->|否| DisposeN["disposeLoadingEngine(nativeEngine)<br/>setNativeAttempt(false, attempt)"]
    DisposeN --> AddressCheck{"格式为 hls<br/>且地址失效？"}
    AddressCheck -->|是| ThrowA["记录 from=native to=resolve<br/>抛出 nativeError"]
    AddressCheck -->|否| TSCheck{"离线 + .ts？"}
    TSCheck -->|是| ThrowT["抛出 E_UNSUPPORTED_FORMAT"]
    TSCheck -->|否| Notice["emit notice('原生加载失败')"]
    Notice --> Grace["await waitForEngineHandoff()"]
    Grace --> Assert["assertEngineAttempt(attempt)"]
    Assert --> FallThrough["落入下方 WebView 分支"]

    TryWebView["try WebView engine load"] --> CatchV["catch shape"]
    CatchV --> StaleV{"destroyed / attempt 不符？"}
    StaleV -->|是| AbortV["disposeLoadingEngine(videoEngine)"]
    StaleV -->|否| DisposeV["disposeLoadingEngine(videoEngine)"]
    DisposeV --> Status["getExoPlayerStatus()"]
    Status --> Fallback{"webviewFailed && available？"}
    Fallback -->|否| Exhaust["收集两边合判错误并抛出"]
    Fallback -->|是| GraceV["await waitForEngineHandoff()"]
    GraceV --> NewNative["new NativeEngine → attach → load"]
```

**图示来源**
- [PlayerController.ts:165-190](file://src/player/PlayerController.ts#L165-190)
- [PlayerController.ts:740-770](file://src/player/PlayerController.ts#L740-L770)
- [PlayerController.ts:870-945](file://src/player/PlayerController.ts#L870-L945)

### 十四、引擎回退被 await 卡住，一直 loading

#### 表现

- 回退链不继续执行，`PlayerView` 一直停在 `loading`。
- 控制台没有报错，也没有 `emit('notice')`。
- 日志中没有 `waitForEngineHandoff`，也没有 `assertEngineAttempt` 抛出的 `E_ABORTED`。

#### 根因

如果 rAF 既不排任务、也没有 backstop，`waitForEngineHandoff()` 的 Promise 会永远不 resolve，`load()` 中的 `await` 永远不会返回。当前实现已经有 `setTimeout(finish, ENGINE_HANDOFF_GRACE_MS * 3)` 兜底，但任何新增的不 await 同一函数的路径都会破坏这个假设。

#### 排查方式

- 确认回退分支的 `disposeLoadingEngine()` 一定在 `await waitForEngineHandoff()` 之前执行。
- 确认 `finish()` 是幂等的 `done` 标志，没有被其它逻辑提前关闭。
- 在 rAF 禁用环境中跑一次回退流程，验证 96ms backstop 仍能正常推进到下一分支。
- 确认 await 之后的 `this.assertEngineAttempt(attempt)` 仍携带本次 attempt；一旦 `await` 期间发生了切集，它必须抛出 `E_ABORTED`，不能让旧 attempt 的新引擎覆盖 `this.engine`。

**本节来源**
- [PlayerController.ts:165-190](file://src/player/PlayerController.ts#L165-190)
- [PlayerController.ts:750-770](file://src/player/PlayerController.ts#L750-770)
- [PlayerController.ts:880-900](file://src/player/PlayerController.ts#L880-L900)

### 十五、Proxy 请求行不可读、400 或 431

#### 表现

- 播放一开始就失败，没有进入“原生 HLS 地址失效”或“播放中引擎报错”。
- 日志中出现 `proxy request line unreadable`、`proxy malformed request line`、`proxy request headers exceed ... lines`。
- `diag` 一直停留在 `req=none`，即使后续转发阶段也失败了。

#### 根因

`readRequest(c)` 在 `setSoTimeout(HEADER_READ_TIMEOUT_MS = 5_000)` 之后只读取一次输入流，再通过 `readLine(...)` 限制单行长为 `MAX_HTTP_LINE_BYTES = 8 * 1024`、总头行为 `MAX_HEADER_LINES = 200`。

| 分支 | 条件 | 返回值或写入 |
| --- | --- | --- |
| 行不可读 | `IOException` 来自请求行 | 返回 null，关闭连接，`diag` 保留 `req=none` |
| 畸形首行 | `requestLine.split(" ").length < 2` | 返回 400 `Bad Request` |
| 头阶段读取失败 | 读取任意头部行时抛出 `IOException` | 返回 null |
| 头过多 | 循环完 200 行仍无空行 | 返回 431 `Request Header Fields Too Large` |
| 正常结束 | 遇到空行或读到请求头结束 | 返回 `HttpReq`，`finally` 中恢复 `READ_TIMEOUT_MS` |

`handle` 在 `readRequest(c)` 返回 null 后直接 return，不会继续写 path、range、token、hostKind 或调用 `forward()`。因此这类问题与“上游返回 401/403”的日志是完全不同的类别，排查时要先判断 `diag` 是否已经进入 `host=... kind=... range=...` 阶段。

#### 排错清单

| 检查项 | 说明 |
| --- | --- |
| `req=none` 日志 | 连接在 `readRequest` 内终止；优先检查预连接、页面切走的半途请求或半开连接 |
| `socket read timeout` | 发生在 5 秒头阶段窗口内；不要把它解读为上游 30 秒读超时 |
| `malformed request line` | 客户端发出的请求行空格少于 2 段；检查代理前端或播放器 SDK 的 HTTP 构造逻辑 |
| `exceed 200 lines` | 请求头总数突破 200 行，通常出现在请求头过多；这是畸形或异常客户端的明确信号，不应按常规上游 4xx/5xx 归因 |
| `forward` 之后仍立即 503 | 看 `"upstream-broken status=503"` 中的 `remaining=Xms`，确认是否仍在 UpstreamBreaker 窗口 |
| `readRequest` 正常但 `httpClient.newCall` 抛错 | 这是连接失败或流中断，会走 `noteUpstreamFailure(url, e.getClass().getSimpleName())`；检查上游主机的 TLS、DNS 和 OkHttp 连接池健康度 |

**本节来源**
- [LocalProxyPlugin.java:200-510](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L200-L510)
- [LocalProxyPlugin.java:508-770](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L508-L770)
- [UpstreamBreaker.java:20-108](file://android/app/src/main/java/com/qoder/cinema/UpstreamBreaker.java#L20-L108)

### 十六、本地代理上游状态码日志太多或太少

#### 过多

- 死链接会让每个分片连续 401。
- 如果按每次请求都写完整日志，诊断包会被中间的分片日志淹没。

现有做法是按去抖键“主机 + status 值”累计 `repeat`，每 30 秒写一条汇总，并限制上游状态码日志最多 64 个键。因此应优先相信“这条 host 的某个状态码短时间内发生了 N 次”，而不是期待看到相同地址的每条 N 条日志。

#### 过少

- 401/402/403 必须出现在日志中，否则无法区分过期签名 key、防盗链和节点失效。
- 如果只看到 `E_HTTP_401` 却没有主机、路径或耗时信息，应先确认 `forward()` 是否在 `status >= 300` 分支打了日志，再检查 `logUpstreamStatus` 的去抖键是否与上游实际返回的主机类型一致。
- 如果日志只有一条初始记录，后续重复请求都在窗口内，`repeat` 字段不会立即出现，要到下一个时间窗才输出；这是有意设计的缓冲，不代表失败消失。

**本节来源**
- [LocalProxyPlugin.java:325-345](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L325-L345)
- [LocalProxyPlugin.java:400-420](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L400-L420)

### 十七、引擎回退后仍发生 BLASTBufferQueue SIGSEGV

#### 表现

- 快速切集、手动重放、或“内置失败自动降级到原生”时，Crashlytics/Firebase 上报 `BLASTBufferQueue::acquireNextBufferLocked`。
- 崩溃通常不在 JavaScript 堆栈顶端，而在 RenderThread 或 SurfaceFlinger 线程。
- 旧实现只改了 Android 侧的 release 顺序（下一帧 release），但未在 JS 侧增加等待，导致拆旧与起新仍在同一帧。

#### 根因

`disposeLoadingEngine()` 执行完后，下一个语句就 `new NativeEngine().attach().load()`。即使原生层已经延迟 release，只要 JS 侧没有在 rAF 或 backstop 之后继续执行，仍然可能抢占到同一个 Surface 句柄序列，最终在 `acquireNextBufferLocked` 处崩溃。

#### 已落地的防护

- 在 `nativeAttemptError` 分支，只有当“地址失效”与“离线 .ts”两个 early-throw 条件都不满足时才 `await waitForEngineHandoff()`。
- 在 `webviewFailed && available` 分支，`disposeLoadingEngine(videoEngine)` 之后、`new NativeEngine()` 之前 `await waitForEngineHandoff()`。
- 常量 `ENGINE_HANDOFF_GRACE_MS = 32`，backstop 为 `3 × 32 = 96ms`；如果 rAF 不排（如页面销毁瞬间），则走 96ms 超时返回，绝不阻塞回退链。
- 注释明确：只在回退两条路使用此等待，正常切集的路径中间有取址与能力查询往返，不需要等多帧起播。

#### 排错与回归清单

| 检查项 | 期望结果 |
| --- | --- |
| 非回退的普通切集 | 不执行 `waitForEngineHandoff()` |
| 地址失效（401/402/403）分支 | 直接抛出，不走 `await` |
| 离线裸 `.ts` 失败分支 | 直接抛出 `E_UNSUPPORTED_FORMAT`，不走 `await` |
| rAF 不可用环境 | 96ms backstop 正常 resolve，回退继续 |
| `disposeLoadingEngine` 返回值 | 在 await 之前已执行完毕 |
| `setNativeAttempt(false, attempt)` | 在 await 之前执行，否则 await 结束后 `nativeAttemptError` 不可信 |
| `engineLoadingAttempt` | 应在 await 之后才被置空，否则新 native engine 的 event 会被旧 attempt 判定为过期 |
| 两次回退路径共用同一个等待函数 | 新增回退分支应复用 `waitForEngineHandoff()` |

```mermaid
flowchart TD
    TryNative["try 原生引擎 load"] --> CatchN["catch nativeError"]
    CatchN --> Stale{"destroyed / attempt 不符<br/>E_ABORTED / E_CANCELED？"}
    Stale -->|是| AbortN["disposeLoadingEngine(nativeEngine)<br/>throw E_ABORTED"]
    Stale -->|否| DisposeN["disposeLoadingEngine(nativeEngine)<br/>setNativeAttempt(false, attempt)"]
    DisposeN --> AddressCheck{"格式为 hls<br/>且地址失效？"}
    AddressCheck -->|是| ThrowA["记录 from=native to=resolve<br/>抛出 nativeError"]
    AddressCheck -->|否| TSCheck{"离线 + .ts？"}
    TSCheck -->|是| ThrowT["抛出 E_UNSUPPORTED_FORMAT"]
    TSCheck -->|否| Notice["emit notice('原生加载失败')"]
    Notice --> Grace["await waitForEngineHandoff()"]
    Grace --> Assert["assertEngineAttempt(attempt)"]
    Assert --> FallThrough["落入下方 WebView 分支"]

    TryWebView["try WebView engine load"] --> CatchV["catch shape"]
    CatchV --> StaleV{"destroyed / attempt 不符？"}
    StaleV -->|是| AbortV["disposeLoadingEngine(videoEngine)"]
    StaleV -->|否| DisposeV["disposeLoadingEngine(videoEngine)"]
    DisposeV --> Status["getExoPlayerStatus()"]
    Status --> Fallback{"webviewFailed && available？"}
    Fallback -->|否| Exhaust["收集两边合判错误并抛出"]
    Fallback -->|是| GraceV["await waitForEngineHandoff()"]
    GraceV --> NewNative["new NativeEngine → attach → load"]
```

**图示来源**
- [PlayerController.ts:165-190](file://src/player/PlayerController.ts#L165-190)
- [PlayerController.ts:740-770](file://src/player/PlayerController.ts#L740-L770)
- [PlayerController.ts:870-945](file://src/player/PlayerController.ts#L870-L945)

### 十八、引擎回退被 await 卡住，一直 loading

#### 表现

- 回退链不继续执行，`PlayerView` 一直停在 `loading`。
- 控制台没有报错，也没有 `emit('notice')`。
- 日志中没有 `waitForEngineHandoff`，也没有 `assertEngineAttempt` 抛出的 `E_ABORTED`。

#### 根因

如果 rAF 既不排任务、也没有 backstop，`waitForEngineHandoff()` 的 Promise 会永远不 resolve，`load()` 中的 `await` 永远不会返回。当前实现已经有 `setTimeout(finish, ENGINE_HANDOFF_GRACE_MS * 3)` 兜底，但任何新增的不 await 同一函数的路径都会破坏这个假设。

#### 排查方式

- 确认回退分支的 `disposeLoadingEngine()` 一定在 `await waitForEngineHandoff()` 之前执行。
- 确认 `finish()` 是幂等的 `done` 标志，没有被其它逻辑提前关闭。
- 在 rAF 禁用环境中跑一次回退流程，验证 96ms backstop 仍能正常推进到下一分支。
- 确认 await 之后的 `this.assertEngineAttempt(attempt)` 仍携带本次 attempt；一旦 `await` 期间发生了切集，它必须抛出 `E_ABORTED`，不能让旧 attempt 的新引擎覆盖 `this.engine`。

**本节来源**
- [PlayerController.ts:165-190](file://src/player/PlayerController.ts#L165-190)
- [PlayerController.ts:750-770](file://src/player/PlayerController.ts#L750-L770)
- [PlayerController.ts:880-900](file://src/player/PlayerController.ts#L880-L900)

## 扩展与最佳实践

### 如何用 SourceGuard 决定是否进入 HLS 链

推荐顺序：

1. 先调用 `detectUnsupportedSource(url, manifestText)`，或直接 `assertSourceSupported(url, manifestText)`。
2. 如果返回 `null`：
   - URL 是 `.m3u8`，且 WebView 不支持原生 HLS → 进入 `HlsEngine`。
   - 其他直链 → 进入 `VideoEngine`。
3. 如果返回错误：
   - `E_UNSUPPORTED_FORMAT`：DASH、磁力或本机能力不足，不进入任何播放链。
   - `E_DRM_PROTECTED`：不尝试绕过，也不尝试 hls.js 解密 SAMPLE-AES。
   - 其它错误：交给上游解析或 UI 分类。
4. 播放进入 NativeEngine 后，还应准备好承接 `E_FAKE_SOURCE_CONTENT`。它来自原生 `ERROR_CODE_PARSING_MANIFEST_MALFORMED`，不是“原生不可用”，适合交给统一错误面板，而不是盲目切换到其它原生或 WebView 通道。
5. 如果是 Android HLS，还应留意代理层非 2xx 日志：真正命中 `E_HTTP_401`/`E_HTTP_403` 或 `E_SOURCE_UNAVAILABLE` 时，应该由页面刷新重新获取地址，而不继续走内置引擎。
6. 如果要加入自定义规则，应在 `detectUnsupportedSource` 之前增加调用，例如校验协议、黑名单域名或业务限播条件。

### 如何注册或扩展新的 EngineChain 实现

若要实现第四个引擎（例如 ffmpeg.wasm、本地 remuxer、第三方库）：

1. 实现 `PlayableEngine`，满足 `types.ts` 中定义的公开方法。
2. 在 `EngineCapabilities.kind` 中体现新引擎身份；如果需要头部，设 `supportsHeaders=true`。
3. 在 `PlayerController` 的引擎选择处加入分支：
   - 检查平台与环境能力。
   - 调用 `assertSourceSupported` 或预检方法。
   - 决定是优先新引擎，还是作为失败回退。
   - 不要把新引擎接入 `usePlaybackSession` 的兜底链，除非它的失败确实意味着“换一条线路可能有效”。
4. 如需原生桥，遵循 `exoPlayerPlugin.ts` 的类型契约新增方法；JS 侧调用时要区分同步方法与可选方法。
5. 实现进度与健康反馈：
   - `timeupdate` / 轮询位置。
   - `waiting/playing/ended`。
   - `error` 使用 `AppError`，保持与现有 `ERROR_MESSAGES` 一致。
6. 如果你希望新引擎的切换也能进诊断记录，只需让 `playerStore.engineKind` 在新引擎 `attach` 成功或失败回退时更新；`usePlayerDiagnostics` 会自动产生 `engine` 迹线。
7. 如果新引擎的成功/失败应该参与自动换线，请在它抛出的 `AppError` 中使用正确的错误码。`FAILOVER_ERROR_CODES` 是一张显式白名单，新增错误码需要两处同步维护。
8. 如果新引擎的路径会经过 Android 本地代理，也应确认上游非 2xx 能被 `logUpstreamStatus` 记录，并避免把任意 3xx 以上状态码都翻译成业务错误。
9. **如果新引擎本身涉及 Surface/SurfaceView 的切换或替换，新增回退分支必须复用 `waitForEngineHandoff()`。** 复制它的 rAF + 96ms backstop 逻辑是不可接受的，因为常数、幂等保护和 backstop 都是实现的一部分。
10. **如果新引擎需要做续播定位，且其宿主元素可能在元数据阶段不提供 `duration`，应参照 VideoEngine 的做法**：使用 `pendingSeekSec` 只记账不硬写，`flushPendingSeek()` 只在 `duration > 0` 且距当前位置不超过 1 秒时落地，并在 `load()` 或换源流程中清空旧挂起目标；同时对 `loadedmetadata` 和 `durationchange` 都留出补落入口。

### 扩展现有引擎轨道能力时的注意事项

- 新增音轨或字幕字段时，必须同时维护 `emptyEmbeddedTracks()` 的输出和 `EmbeddedTrackState` 的必填项，否则 `bindEmbeddedTracks` 赋值的快照会污染计算属性。
- 原生 `onTracksChanged` 的连发特性是所有轨道相关能力的公共前提；任何新的“只在首次收到时执行一次”的逻辑都应按 `textPrefDone` / `audioPrefDone` 的方式拆分，不要再引入整体开关。
- 如果新增的操作可能在不支持的旧安装包上失败，请沿用 `try/catch` + `E_NOT_IMPLEMENTED` 文案的写法，并把成功反馈放在成功分支，不要让失败覆盖用户的原有选择。

### 扩展 Proxy 熔断或请求头阈值时的安全要求

P2-6 的三个常量互相影响，修改前应按以下顺序验证：

| 要改动的变量 | 直接影响 | 最小回归 |
| --- | --- | --- |
| `HEADER_READ_TIMEOUT_MS` | 头阶段可占用的 proxy-io 线程时长 | “客户端连上不发首行”是否在 ≤5s 内释放线程 |
| `MAX_HTTP_LINE_BYTES` | 单次 readLine 缓冲区上限 | 畸形超长行是否能稳定触发 IOException，而不是 OOM |
| `MAX_HEADER_LINES` | 请求头总行数 | 正常 Referer/UA/Range/Host 不会误伤 |
| `UPSTREAM_WINDOW_MS`、`UPSTREAM_TRIP_COUNT`、`UPSTREAM_BREAK_MS` | 熔断触发速度、持续时间和恢复节奏 | 同一主机一天失败二十几次不应当天永久判死；可用响应仍需提前 clear |
| `MAX_UPSTREAM_HOSTS` | 熔断表 LRU 容量 | 大量不同 host 的请求不会被旧统计拖垮 |

断言方面，推荐新增用例覆盖：**请求首行少于两段返回 400**、**请求头超过 200 行返回 431**、**读请求行超 8KB 抛出 IO 异常**、**finally 后 socket 超时恢复为 READ_TIMEOUT_MS**、**60s 内同一主机第 3 次失败立刻返回 503**、**503 期间的一次 2xx 提前解除熔断**、**breakUntil ≤ now 时 remainingMs 返回 0 且清空旧计数**、**hostOf 返回 unparsed 时不上报 noteUpstreamFailure**。

**本节来源**
- [types.ts:105-186](file://src/player/types.ts#L105-L186)
- [sourceGuard.ts:200-270](file://src/player/sourceGuard.ts#L200-L270)
- [usePlaybackSession.ts:80-150](file://src/composables/usePlaybackSession.ts#L80-L150)
- [usePlayerDiagnostics.ts:63-78](file://src/composables/usePlayerDiagnostics.ts#L63-L78)
- [LocalProxyPlugin.java:325-345](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L325-L345)
- [LocalProxyPlugin.java:508-814](file://android/app/src/main/java/com/qoder/cinema/LocalProxyPlugin.java#L508-L814)
- [UpstreamBreaker.java:20-108](file://android/app/src/main/java/com/qoder/cinema/UpstreamBreaker.java#L20-L108)
- [PlayerController.ts:165-190](file://src/player/PlayerController.ts#L165-190)

## 结论

这个视频引擎链的核心思想是“以统一接口封装不同播放后端，并由控制器决定能力边界”——B3 之后还要加上“由 composable 管理跨路由会话级的失败回收口，由诊断模块记录可追溯的决策链”。

- **VideoEngine** 提供最稳定的 Web 直链能力，适合普通 mp4/mkv/webm，并通过 MediaError 分类把“本机能力不足”交给上层判断。这次修订的续播定位实现不再把 `getDuration()` 的 0 当作上界，改为先把目标存入 `pendingSeekSec`，再由 `flushPendingSeek()` 在 `loadedmetadata` 或 `durationchange` 抵达且 `duration > 0`、距当前位置不超过 1 秒时才写入 `currentTime`；`load()` 换源时清空挂起目标，使新流不继承旧定位。测试 `videoEngineResumeSeek.spec.ts` 覆盖七个事实场景。更新后的空 message 兜底让 `E_NETWORK`、`E_DECODE` 与 `E_UNSUPPORTED_FORMAT` 不再出现悬冒号提示。
- **HlsEngine** 专注 HLS 分片加载、懒初始化 hls.js、清单元数据和错误恢复，是对 `<video>` 能力的增强层。
- **NativeEngine** 是 Android 端 ExoPlayer 的 JS 桥，负责会话隔离、rect 对齐、进度轮询、轨道状态与错误映射；新增的 `E_FAKE_SOURCE_CONTENT` 分支把伪播放清单与本地容器损坏、HTTP/超时、解码失败区分开。HTTP 状态码则从 `message` 与 `causeChain` 中提取，统一转为 `E_HTTP_401`、`E_SOURCE_UNAVAILABLE` 或 `E_HTTP_403`，不再被 `PLAYER_CONTROLLER` 的错误分类掩盖。
- **LocalProxyPlugin** 在非 2xx 响应时补充主机、路径、Range 和上游耗时的可归因日志，并做 30 秒去抖；P2-6 进一步把整轮 30 秒预算拆出 HEADER_READ_TIMEOUT_MS=5s 的请求头预算，用 BufferedInputStream 一次性读取请求行与头部，限制 8KB 单行与 200 行总数，畸形首行返回 400、头过长返回 431，并在 finally 恢复 READ_TIMEOUT_MS；同时新增 UpstreamBreaker 对 60s 内同一主机失败满 3 次的情况短路成 503，到期自动放行并清零计数，一次 2xx 响应会 clear 提前解除。
- **SourceGuard** 阻止 DASH 和明显 DRMed 清单进入解码链路，使 UI 能给出准确的“不支持格式”或“不支持受保护内容”提示。
- **PlayerController** 是引擎装配和低层编排者：选择 engine、订阅事件、进度上报、黑屏检测、原生降级通知和停滞判定；它把“是否已经试过原生引擎”的状态交给上层，并把 401/402/403 这样的来源级失败交给“页面刷新地址”路径，而不是内置引擎。
- **usePlaybackSession** 是 B3 后真正的“下一跳决策层”，管理 `noteFailoverLoad → switchLine → onSwitchSource → retryWithNativeEngine` 的顺序、额度、deadline、自动/手动回退与错误面板派生态。
- **usePlayerDiagnostics** 把引擎选定、切换和导出能力集中在一处，避免诊断逻辑散落在视图或控制器内部。
- **usePlayerTracks** 把内嵌轨道的镜像、订阅生命周期、每轮加载的偏好闸门和入口分流从视图搬到独立 composable；`textPrefDone` 与 `audioPrefDone` 的双域闸门修正了原生 `onTracksChanged` 连发造成的切集后音轨门停默认行为，并由 `tests/composables/playerTracks.spec.ts` 覆盖半截快照、旧快照吃掉 key、空快照不发偏好等竞态分支。
- **P0-1③ 帧余量** 把 `disposeLoadingEngine()` 与 `new NativeEngine()` 之间的同一帧 Surface 竞争消除：`ENGINE_HANDOFF_GRACE_MS = 32` 与 `waitForEngineHandoff()` 只在两条失败回退路径上 await 一帧 rAF，外加最长 96ms backstop，且不阻塞“地址失效”和“离线 .ts”两种早退分支。它与 W016 的“下一帧 release”配合，确保 JS 侧拆除真正走完再起新引擎，避免 `BLASTBufferQueue::acquireNextBufferLocked` 上崩溃。

实际排错时，应始终沿着“源 → SourceGuard → 引擎 → 原生或浏览器 → PlayerController → usePlaybackSession → 诊断 → UI”的顺序追踪错误来源，并在 Android 上顺路检查本地代理是否留下了正确的非 2xx 归因。具体而言：先看 `proxy upstream status=... in Xms` 或 `upstream-broken status=503` 确定是哪个 host、path、range 被打回、剩余多少毫秒，再看 JS 层 log 中的 `E_HTTP_401`/`E_SOURCE_UNAVAILABLE`/`E_HTTP_403`，确认后走“原生 HLS 地址失效，交回页面重新获取”，避免再次陷入内置解码失败。续播定位问题应先从 `VideoEngine.seek()` 上界判断、`pendingSeekSec` 清空、`flushPendingSeek()` 与 `loadedmetadata`/`durationchange` 两处唤醒入手；回退过程中的 Crash 或长时间 loading，还应检查 `waitForEngineHandoff()` 是否被正确插入在“确要走另一条引擎”的分支上，以及 96ms backstop 是否仍能正常 resolve；本地代理端的 400/431/头读超时则需要单独确认，因为此时 `diag` 仍为 `req=none`，属于播放器请求尚未真正发给上游的阶段。最后还要确认，如果是轨道问题，应当先读 `轨道偏好下发` 中的 `applyAudio` 与 `audioIds`，再用 `tests/composables/playerTracks.spec.ts` 中与半截快照和旧快照相关的用例确认闸门没有被意外短路。