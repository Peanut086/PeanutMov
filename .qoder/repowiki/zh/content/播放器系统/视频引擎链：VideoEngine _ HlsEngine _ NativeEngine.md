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
- [PlayerView.vue](file://src/views/PlayerView.vue)
- [errors.ts](file://src/shared/errors.ts)
- [sourceFailure.ts](file://src/shared/sourceFailure.ts)

</cite>

## 目录

1. [引言](#引言)
2. [工程定位与整体结构](#工程定位与整体结构)
3. [核心引擎接口与能力](#核心引擎接口与能力)
4. [体系结构总览](#体系结构总览)
5. [决策权归属：B3 重構后的三层职责](#决策权归属b3-重构后的三层职责)
6. [VideoEngine：HTMLVideoElement 封装](#videoenginehtmlvideoelement-封装)
7. [HlsEngine：HLS/MPEG-DASH 分片播放与懒初始化](#hlsmpeg-dash-分片播放与懒初始化)
8. [NativeEngine：ExoPlayer 原生桥接](#nativeengineexoplayer-原生桥接)
9. [SourceGuard：DASH/DRM 兼容性检测](#sourceguarddasm-drm-兼容性检测)
10. [播放器控制器与进度回调机制](#播放器控制器与进度回调机制)
11. [选集切换、失败自动换线与手动回退](#选集切换失败自动换线与手动回退)
12. [音轨域与字幕域各自的偏好闸门](#音轨域与字幕域各自的偏好闸门)
13. [依赖关系与耦合分析](#依赖关系与耦合分析)
14. [性能特征与调优点](#性能特征与调优点)
15. [常见异常与排错指南](#常见异常与排错指南)
16. [扩展与最佳实践](#扩展与最佳实践)
17. [结论](#结论)

## 引言

本项目中的“视频引擎链”是一个由三个可插拔播放器后端组成的系统：

- **VideoEngine**：直接封装浏览器原生 `HTMLVideoElement`，承担普通直链媒体、WebVTT、基础缓冲和首帧黑屏检测。
- **HlsEngine**：在 Web 环境下通过 `hls.js` 处理 HLS 清单与分片；它内部持有 `VideoEngine`，自身不承担浏览器底层解码。
- **NativeEngine**：面向 Android 的 ExoPlayer（Media3）表面模式桥接层，把 Java/Kotlin 侧的 `ready/buffering/ended/error/qualities/tracks/surface` 状态同步到 JavaScript 播放器。

这三者均实现统一的 `PlayableEngine` 接口，由播放器控制器根据环境、格式和设置动态选择，并在失败时按策略回退或提示不可用原因。

本次修订还补充了轨道门的最新落地方式：**原生一次 `onTracksChanged` 会连发 textTracks（已 loaded）与 embeddedTracks（audio 仍空）两推，旧版在半截快照上消耗本轮额度会导致切集后菜单停在默认音轨**。修复方案是把字幕域与音轨域各自等待自身列表到位再收口，并通过 `applyText` / `applyAudio` 日志锚点区分两个域，同时新增 `tests/composables/playerTracks.spec.ts` 覆盖该竞态分支。

**本节来源**
- [types.ts:105-186](file://src/player/types.ts#L105-L186)
- [PlayerController.ts:1-50](file://src/player/PlayerController.ts#L1-L50)
- [usePlaybackSession.ts:1-30](file://src/composables/usePlaybackSession.ts#L1-L30)
- [usePlayerTracks.ts:1-30](file://src/composables/usePlayerTracks.ts#L1-L30)
- [PlayerView.vue:2199-2224](file://src/views/PlayerView.vue#L2199-L2224)

## 工程定位与整体结构

从仓库目录看，播放相关代码集中在两个区域：

| 目录 | 职责 |
| --- | --- |
| `src/player/*` | 播放器内核与 UI 控制逻辑：VideoEngine、HlsEngine、NativeEngine、PlayerController、SourceGuard、类型契约 |
| `src/native/exoPlayerPlugin.ts` | Capacitor 插件代理，仅定义 JS 侧对 ExoPlayer 方法的调用类型和监听器签名 |
| `android/app/src/...` | Android 原生 `ExoPlayerPlugin.java`（未在任务范围中展开，但构成 NativeEngine 的真实后端） |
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
    PlayerCtrl --> Guard["源前置守卫<br/>sourceGuard.ts"]
    PlayerCtrl --> Video["HTML 引擎<br/>VideoEngine"]
    PlayerCtrl --> Hls["HLS 引擎<br/>HlsEngine"]
    PlayerCtrl --> Native["原生引擎<br/>NativeEngine"]
    Hls --> Video
    Native --> Exo["ExoPlayer 插件代理<br/>exoPlayerPlugin.ts"]
    Playback -.-> PlayerCtrl : "getter 引用 controller()"
    Tracks -.-> PlayerCtrl : "controller() + onEmbeddedTracksChange"
    Video -.-> Element["HTMLVideoElement"]
    Exo -.-> Android["Android 原生层<br/>ExoPlayer Plugin"]
    PlayerCtrl -.-> Progress["进度汇报<br/>ProgressReporter"]
```

**图示来源**
- [PlayerController.ts:100-160](file://src/player/PlayerController.ts#L100-L160)
- [HlsEngine.ts:70-170](file://src/player/HlsEngine.ts#L70-L170)
- [NativeEngine.ts:200-280](file://src/player/NativeEngine.ts#L200-L280)
- [exoPlayerPlugin.ts:120-235](file://src/native/exoPlayerPlugin.ts#L120-L235)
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
- [PlayerController.ts:1-50](file://src/player/PlayerController.ts#L1-L50)
- [PlayerController.ts:200-420](file://src/player/PlayerController.ts#L200-L420)
- [sourceGuard.ts:200-270](file://src/player/sourceGuard.ts#L200-L270)

## 决策权归属：B3 重構后的三层职责

### B3 重构前后的差异

这次是纯搬迁：`commit 7392a25c26ae` 把播放页最复杂的“谁来决定下一跳”拆成 composable，但没有改变失败的判定口径，也没有改写 `failoverSession` 的模块边界。真正变化的只是这些代码应该从哪里读。

| 关注点 | B3 之前（旧版本） | B3 之后（当前实现） |
| --- | --- | --- |
| 选集、换线、换源的状态机 | 放在 `PlayerView.vue` 内 | `usePlaybackSession` 的 `PlaybackSession` 接口 |
| 起播失败自动换线 → 换源 | 视图里的 try/catch 分支 | `runFailover(error, origin)` |
| 用户手动切换失败的回滚 | 视图本地变量 | `switchLine(targetLineId, { auto })` |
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

```mermaid
flowchart TD
    Start["构造 VideoEngine"] --> CreateVideo["创建 HTMLVideoElement"]
    CreateVideo --> BindEvents["绑定 loadedmetadata 与 error"]
    BindEvents --> Load["调用 load(PlaybackSource)"]
    Load --> Resolve{"loadedmetadata 到达？"}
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
- [VideoEngine.ts:18-50](file://src/player/VideoEngine.ts#L18-L50)
- [VideoEngine.ts:60-140](file://src/player/VideoEngine.ts#L60-L140)

### 普通 mp4/mkv/webm 适配方式

对于普通直链，`VideoEngine.load()` 会根据 `PlaybackSource.headers` 生成 URL 后赋值给 `video.src`，然后调用 `video.load()`。它依赖浏览器内置解码：

- **mp4/m4v/mov/webm/ts/flv/mkv**：最终能否播放取决于浏览器与 WebView 提供的媒体编解码器和容器支持。
- mkv 在多数桌面浏览器中不受直接播放支持，WebView 则更严格；此时浏览器触发 `MEDIA_ERR_SRC_NOT_SUPPORTED`，被转换为 `E_UNSUPPORTED_FORMAT` 并带上 `reason: 'player_capability'`。
- 这使上层 UI 不会误判为“磁力链接未下载”或“种子问题”，而是进入“本机能力不足”的分类。

### 关键事件与生命周期

| 事件或 API | 用途 | 上游处理 |
| --- | --- | --- |
| `loadedmetadata` | 表明元数据就绪，`load` Promise 可结算 | 控制器等待元数据或超时 |
| `error` | 读取 `video.error.code` 并分类 | 上报 `PlayerController.onError` |
| `timeupdate` | 向 `PlayerController` 提供 `currentTime/duration/buffered` | 进度汇报、停滞检测、时间轴更新 |
| `waiting` | 缓冲恢复前标记等待 | 界面显示缓冲 |
| `playing` | 实际开始渲染输出 | 播放态切换 |
| `ended` | 流播放结束 | 结束态及连播流程 |
| `onFirstFrame` | 首帧观察辅助检测黑屏 | 与 `totalVideoFrames` 协同判断 |

### 首帧与黑屏检测

`VideoEngine` 提供：

- `getFrameStats()`：返回 `videoWidth`、`videoHeight` 以及可能的 `totalVideoFrames`。当 `totalVideoFrames === 0` 且宽高大于 0 时，控制器可能判定“有声无画面”。
- `canObserveFirstFrame()`：判断当前环境是否支持 `requestVideoFrameCallback` 或 `getVideoPlaybackQuality`。
- `sampleFrameLuma()`：用于弹幕智能配色等需要逐帧亮度的功能。

这一层的特殊价值在于：某些 Android WebView 能完成元数据解析和视频轨道解码，却一个画面也不提交，因此单纯检查 `videoWidth > 0` 不够，必须结合帧统计或亮度采样。

### 错误文案兜底更新

`VideoEngine.load()` 的错误分支会在没有 `message` 时先去掉空白，再回退到 `'未给出原因'`。Android WebView 上 `code` 等于 `4` 的网络类错误经常携带空字符串；只使用 `??` 不能拦截空串，会导致提示信息成为形如 `格式不支持：` 的悬冒号结果。更新后的分支改为：

- 取 `mediaError.message?.trim()`。
- 结果为 `null`、`undefined` 或空字符串时使用 `'未给出原因'`。
- 不同 MediaError 仍分别映射 `E_NETWORK`、`E_DECODE`、`E_UNSUPPORTED_FORMAT` 或默认 `E_DECODE`。

这意味着用户看到的是完整标题，例如 `格式不支持：未给出原因`，而不是半截提示。

**本节来源**
- [VideoEngine.ts:18-60](file://src/player/VideoEngine.ts#L18-L60)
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
- [VideoEngine.ts:60-210](file://src/player/VideoEngine.ts#L60-210)

**本节来源**
- [HlsEngine.ts:20-170](file://src/player/HlsEngine.ts#L20-L170)
- [HlsEngine.ts:170-300](file://src/player/HlsEngine.ts#L170-L300)

## NativeEngine：ExoPlayer 原生桥接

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

### 播放位置、缓冲、错误码与 PlayQueueItem

虽然 `PlayQueueItem` 的具体类型不在本次分析的三组文件中，但从注释可见其语义与 NativeEngine 的使用场景一致：它代表队列中的一个播放条目，携带剧集 ID、标题、封面、续播位置和状态等信息。NativeEngine 通过 `session Id` 和 `requestGeneration` 与其关联，确保一个剧集对应的原生播放器不会受到后续剧集事件影响。

关于错误码，`NativeEngine` 把原生侧的 `errorCodeName`、结构化信息或 fallback 正则共同归一化后，再通过 `toLoadError` 转换为上层可消费的 `AppError`。这与 `PlayerController` 中维护的“确定性原生错误码”集合相呼应，包括：

- `E_NETWORK`、`E_TIMEOUT`
- `E_SOURCE_UNAVAILABLE`、`E_NO_PLAY_URL`
- `E_HTTP_400` 至 `E_HTTP_429`、`E_HTTP_5XX`
- `E_DRM_PROTECTED`
- `E_SOURCE_BUSY`

这些错误通常被视为“这条地址确实拿不到或不能播”，而不是 WebView 解码器偶然失效，因此会影响引擎选择和容错行为。

#### 原生引擎错误到内置回退的新增分发

过去，原生端收到 HTTP 200 但内容为空或 HTML 片段等伪清单时，`toPlayError` 会把错误继续向下归类。如果它未能匹配确定性的 HTTP 或超时分支，就可能落入默认分支，再被上游当成 `MEDIA_ERR_SRC_NOT_SUPPORTED`。这样 UI 会显示类似“格式不支持：”但不说明真实原因，而这条问题的真实含义其实是“线路返回的不是有效播放清单”。

现在的分支在通用 HTTP、IO 与超时之后、默认解码错误之前增加判断：当 `errorCodeName` 精确等于 `ERROR_CODE_PARSING_MANIFEST_MALFORMED` 时，返回：

- `code`：`E_FAKE_SOURCE_CONTENT`。
- `message`：`该线路返回的正文不是有效播放清单，请更换线路或源`。
- `retryable`：`false`。
- 携带原始 detail，包含消息名和 causeChain。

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
- [NativeEngine.ts:992-1043](file://src/player/NativeEngine.ts#L992-L1043)
- [exoPlayerPlugin.ts:120-235](file://src/native/exoPlayerPlugin.ts#L120-L235)
- [PlayerController.ts:80-140](file://src/player/PlayerController.ts#L80-L140)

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

- 状态机：`idle → loading → ready → playing/paused/ended/error`。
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

新增的 `E_FAKE_SOURCE_CONTENT` 属于“内容本身有问题”而非“原生不可用”，因此不应简单地作为原生回退理由忽略；它会让用户看到针对伪清单内容的提示，而不是一笔糊涂解码错误。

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

控制器维护 `nativeAttemptedInLastChain`，只在最近一次引擎链里真正调用过原生引擎时才置位。`usePlayerDiagnostics` 则监听 `playerStore.engineKind`：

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
- [usePlayerTracks.ts:165-240](file://src/composables/usePlayerTracks.ts#L165-L240)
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

    View["PlayerView.vue"] --> Playback["usePlaybackSession.ts"]
    View --> Diagnostics["usePlayerDiagnostics.ts"]
    View --> Tracks["usePlayerTracks.ts"]
    View --> PlayerController
    Playback --> Failover["failoverSession (模块级)"]
    Playback --> PlayerController
    Diagnostics --> PlayerStore["playerStore.engineKind"]
    Tracks --> PlayerController
    Tracks --> PlayerStore
```

**图示来源**
- [types.ts:105-186](file://src/player/types.ts#L105-L186)
- [HlsEngine.ts:1-50](file://src/player/HlsEngine.ts#L1-L50)
- [NativeEngine.ts:1-40](file://src/player/NativeEngine.ts#L1-L40)
- [PlayerController.ts:1-50](file://src/player/PlayerController.ts#L1-L50)
- [usePlaybackSession.ts:1-30](file://src/composables/usePlaybackSession.ts#L1-L30)
- [usePlayerDiagnostics.ts:58-78](file://src/composables/usePlayerDiagnostics.ts#L58-L78)
- [usePlayerTracks.ts:1-30](file://src/composables/usePlayerTracks.ts#L1-L30)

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

**本节来源**
- [types.ts:105-186](file://src/player/types.ts#L105-L186)
- [errors.ts:1-60](file://src/shared/errors.ts#L1-L60)
- [sourceFailure.ts:1-60](file://src/shared/sourceFailure.ts#L1-L60)
- [usePlaybackSession.ts:1-30](file://src/composables/usePlaybackSession.ts#L1-L30)
- [usePlayerDiagnostics.ts:63-78](file://src/composables/usePlayerDiagnostics.ts#L63-L78)
- [usePlayerTracks.ts:80-120](file://src/composables/usePlayerTracks.ts#L80-L120)

## 性能特征与调优点

| 引擎 | 典型瓶颈 | 已有优化 | 可进一步优化点 |
| --- | --- | --- | --- |
| VideoEngine | 首帧解码慢、HEVC 等编码在 WebView 上黑屏 | 帧统计、第一帧观察、`getFrameStats` | 对已知不支持的容器/编码可提前降级 |
| HlsEngine | 首清单到首帧、频繁 ABR 切换、弱网分片超时 | startFragPrefetch、2Mbps 预估、缩短 starve/loading timeout、按需增大高码率缓冲 | 可按历史带宽曲线调 `abrEwmaDefaultEstimate` |
| NativeEngine | 原生 plugin 方法缺失、Surface 尺寸不稳定、进度轮询开销 | sessionId/requestGeneration、rect watch、`callOptional`、每 1 秒轮询 | 可根据屏幕刷新率或空闲状态降低轮询频率 |
| 引擎链整体 | 路由重建丢失换线预算 | `failoverSession` 模块级、`shallowRef` 句柄 | 避免把兜底状态搬回组件实例 ref |
| 轨道偏好 | 一次 `onTracksChanged` 连发多份快照 | 按域各自 `textPrefDone` / `audioPrefDone` | 可在极高频回调中对快照加防抖窗口 |

**本节来源**
- [HlsEngine.ts:100-220](file://src/player/HlsEngine.ts#L100-L220)
- [NativeEngine.ts:340-440](file://src/player/NativeEngine.ts#L340-L440)
- [NativeEngine.ts:420-520](file://src/player/NativeEngine.ts#L420-L520)
- [usePlaybackSession.ts:100-160](file://src/composables/usePlaybackSession.ts#L100-L160)
- [usePlayerTracks.ts:160-240](file://src/composables/usePlayerTracks.ts#L160-L240)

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
- [errors.ts:12-60](file://src/shared/errors.ts#L12-L60)
- [sourceFailure.ts:30-60](file://src/shared/sourceFailure.ts#L30-L60)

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

**本节来源**
- [VideoEngine.ts:140-210](file://src/player/VideoEngine.ts#L140-L210)
- [NativeEngine.ts:340-440](file://src/player/NativeEngine.ts#L340-L440)
- [NativeEngine.ts:740-860](file://src/player/NativeEngine.ts#L740-L860)
- [usePlayerTracks.ts:160-240](file://src/composables/usePlayerTracks.ts#L160-L240)

### 五、原生返回无效播放清单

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

### 六、Web 端“格式不支持：”悬空文案

#### 表现

用户在 `MEDIA_ERR_SRC_NOT_SUPPORTED` 或同类解码失败后，看到标题中带着冒号但没有原因的提示。

#### 根因

Android WebView 上 MediaError 的 `message` 经常是空字符串；之前的空值合并无法区分空串，于是模板拼出 `格式不支持：`。

#### 正确做法

把 VideoEngine 的 `onError` 改用 `mediaError?.message?.trim() || '未给出原因'`，再套进对应错误信息模板。无论错误码是 `E_NETWORK`、`E_DECODE` 还是 `E_UNSUPPORTED_FORMAT`，用户都能看到完整可读原因。

**本节来源**
- [VideoEngine.ts:78-110](file://src/player/VideoEngine.ts#L78-L110)

### 七、自动换线无效或反复切线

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

### 八、诊断中没有引擎切换记录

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

### 九、切集后音轨菜单停在默认轨

这是本次修订要补充的 Android 特有排错项。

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

如果要加入自定义规则，应在 `detectUnsupportedSource` 之前增加调用，例如校验协议、黑名单域名或业务限播条件。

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

**本节来源**
- [types.ts:105-186](file://src/player/types.ts#L105-L186)
- [sourceGuard.ts:200-270](file://src/player/sourceGuard.ts#L200-L270)
- [usePlaybackSession.ts:80-150](file://src/composables/usePlaybackSession.ts#L80-L150)
- [usePlayerDiagnostics.ts:63-78](file://src/composables/usePlayerDiagnostics.ts#L63-L78)

### 扩展现有引擎轨道能力时的注意事项

- 新增音轨或字幕字段时，必须同时维护 `emptyEmbeddedTracks()` 的输出和 `EmbeddedTrackState` 的必填项，否则 `bindEmbeddedTracks` 赋值的快照会污染计算属性。
- 原生 `onTracksChanged` 的连发特性是所有轨道相关能力的公共前提；任何新的“只在首次收到时执行一次”的逻辑都应按 `textPrefDone` / `audioPrefDone` 的方式拆分，不要再引入整体开关。
- 如果新增的操作可能在不支持的旧安装包上失败，请沿用 `try/catch` + `E_NOT_IMPLEMENTED` 文案的写法，并把成功反馈放在成功分支，不要让失败覆盖用户的原有选择。

**本节来源**
- [usePlayerTracks.ts:80-165](file://src/composables/usePlayerTracks.ts#L80-L165)
- [usePlayerTracks.ts:300-369](file://src/composables/usePlayerTracks.ts#L300-L369)
- [playerTracks.spec.ts:360-555](file://tests/composables/playerTracks.spec.ts#L360-L555)

## 结论

这个视频引擎链的核心思想是“以统一接口封装不同播放后端，并由控制器决定能力边界”——B3 之后还要加上“由 composable 管理跨路由会话级的失败回收口，由诊断模块记录可追溯的决策链”。

- **VideoEngine** 提供最稳定的 Web 直链能力，适合普通 mp4/mkv/webm，并通过 MediaError 分类把“本机能力不足”交给上层判断。更新后的空 message 兜底让 `E_NETWORK`、`E_DECODE` 与 `E_UNSUPPORTED_FORMAT` 不再出现悬冒号提示。
- **HlsEngine** 专注 HLS 分片加载、懒初始化 hls.js、清单元数据和错误恢复，是对 `<video>` 能力的增强层。
- **NativeEngine** 是 Android 端 ExoPlayer 的 JS 桥，负责会话隔离、rect 对齐、进度轮询、轨道状态与错误映射；新增的 `E_FAKE_SOURCE_CONTENT` 分支把伪播放清单与本地容器损坏、HTTP/超时、解码失败区分开。
- **SourceGuard** 阻止 DASH 和明显 DRMed 清单进入解码链路，使 UI 能给出准确的“不支持格式”或“不支持受保护内容”提示。
- **PlayerController** 是引擎装配和低层编排者：选择 engine、订阅事件、进度上报、黑屏检测、原生降级通知和停滞判定；它把“是否已经试过原生引擎”的状态交给上层，而不是自己去决定下一条线路。
- **usePlaybackSession** 是 B3 后真正的“下一跳决策层”，管理 `noteFailoverLoad → switchLine → onSwitchSource → retryWithNativeEngine` 的顺序、额度、deadline、自动/手动回退与错误面板派生态。
- **usePlayerDiagnostics** 把引擎选定、切换和导出能力集中在一处，避免诊断逻辑散落在视图或控制器内部。
- **usePlayerTracks** 把内嵌轨道的镜像、订阅生命周期、每轮加载的偏好闸门和入口分流从视图搬到独立 composable；`textPrefDone` 与 `audioPrefDone` 的双域闸门修正了原生 `onTracksChanged` 连发造成的切集后音轨门停默认行为，并由 `tests/composables/playerTracks.spec.ts` 覆盖半截快照、旧快照吃掉 key、空快照不发偏好等竞态分支。

实际排错时，应始终沿着“源 → SourceGuard → 引擎 → 原生或浏览器 → PlayerController → usePlaybackSession → 诊断 → UI”的顺序追踪错误来源，而不是一上来就归类为“视频解码失败”或“引擎链异常”。在 Android 设备上，还应顺路确认轨道偏好是否按域正确下发；先看 `轨道偏好下发` 日志中 `applyAudio` 与 `audioIds` 的实际取值，再判断是闸门短路、还是 `setAudioTrack` 被同一轨道短路过，最后用对应的单测收尾。