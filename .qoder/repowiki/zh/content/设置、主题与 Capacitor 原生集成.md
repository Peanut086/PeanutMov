# 设置、主题与 Capacitor 原生集成

<cite>
**本文引用的文件**
- [settingsStore.ts](file://src/stores/settingsStore.ts)
- [settingsService.ts](file://src/services/settingsService.ts)
- [useTheme.ts](file://src/composables/useTheme.ts)
- [useBackButton.ts](file://src/composables/useBackButton.ts)
- [useEdgeBackSwipe.ts](file://src/composables/useEdgeBackSwipe.ts)
- [useToast.ts](file://src/composables/useToast.ts)
- [useOnlineStatus.ts](file://src/composables/useOnlineStatus.ts)
- [appLifecycle.ts](file://src/native/appLifecycle.ts)
- [castPlugin.ts](file://src/native/castPlugin.ts)
- [exoPlayerPlugin.ts](file://src/native/exoPlayerPlugin.ts)
- [network.ts](file://src/native/network.ts)
- [notificationScheduler.ts](file://src/native/notificationScheduler.ts)
- [updatePlugin.ts](file://src/native/updatePlugin.ts)
- [capacitor.config.ts](file://capacitor.config.ts)
</cite>

## 目录

1. [引言](#引言)
2. [项目结构定位](#项目结构定位)
3. [设置持久化层：settingsStore 与 settingsService](#设置持久化层settingsstore-与-settingservice)
4. [主题系统：useTheme](#主题系统usetheme)
5. [移动端交互 Composable](#移动端交互-composable)
6. [Capacitor 原生封装与桥接](#capacitor-原生封装与桥接)
7. [WebView、Android 能力与安全边界](#webviewandroid-能力与安全边界)
8. [配置示例与排障清单](#配置示例与排障清单)
9. [性能与健壮性说明](#性能与健壮性说明)
10. [总结](#总结)

## 引言

本文件聚焦 PeanutMov 的 Android 原生集成面，围绕三个核心职责展开：

| 维度 | 责任 |
| --- | --- |
| 设置持久化 | 播放、下载、弹幕、网盘、备份、通用偏好通过 `settingsStore` + `settingsService` 写回数据库。 |
| 主题与可访问性 | `useTheme` 支持深色、浅色、跟随系统，并处理主题切换闪烁和系统主题监听。 |
| 原生桥接 | 返回键、应用生命周期、网络状态、投屏、ExoPlayer、通知排期、自动更新等由 Web 逻辑通过 Capacitor 插件调用原生实现。 |

## 项目结构定位

需要关注的代码分布在四层：

```mermaid
graph TB
    UI["界面组件<br/>SettingsView / PlayerView"] --> Stores["Pinia Store<br/>settingsStore.ts"]
    Stores --> Services["业务服务层<br/>settingsService.ts / events.ts"]
    Services --> Composables["组合式函数<br/>useTheme / useBackButton / useEdgeBackSwipe"]
    Composables --> NativeBridge["原生桥接层<br/>appLifecycle / castPlugin / exoPlayerPlugin"]
    NativeBridge --> Capacitor["@capacitor/* 插件"]
    NativeBridge --> Android["Android 自定义插件<br/>CastShare / Reminder / AppUpdate / ExoPlayer"]
```

**图表来源**
- [settingsStore.ts:1-159](file://src/stores/settingsStore.ts#L1-L159)
- [settingsService.ts:1-100](file://src/services/settingsService.ts#L1-L100)
- [useTheme.ts:1-97](file://src/composables/useTheme.ts#L1-L97)
- [appLifecycle.ts:1-175](file://src/native/appLifecycle.ts#L1-L175)

**节来源**
- [capacitor.config.ts:1-39](file://capacitor.config.ts#L1-L39)

## 设置持久化层：settingsStore 与 settingsService

### 整体关系

`settingsStore` 是 Vue 界面的唯一入口，负责：

- 暴露 `theme`、`player`、`gesture`、`download`、`netdisk`、`backup`、`easterEggsEnabled` 等只读计算属性；
- 提供 `load` / `update` / `updateBackup` / `updateNonBlocking` / `resetAllData` 等方法；
- 在设置读取成功后启动备份调度器；
- 订阅 `settings:changed` 事件同步本地状态。

`settingsService` 是真正的数据层，负责：

- 定义默认设置和 Schema 版本；
- 将配置写入名为 `app-settings` 的 KV 表；
- 对部分子对象做深合并；
- 归一化备份设置，防止脏数据导致页面或调度器崩溃。

```mermaid
sequenceDiagram
    participant View as "界面"
    participant Store as "settingsStore"
    participant Service as "settingsService"
    participant DB as "kvRepo / blobRepo"
    participant Events as "appEvents"

    View->>Store: load()
    Store->>Service: get()
    Service->>DB: 查询 app-settings
    DB-->>Service: 已存在配置或默认配置
    Service-->>Store: AppSettings
    Store-->>View: ready = true
    Store->>Store: bootstrapBackupScheduler()
    Store->>Events: on("settings:changed")
    Events-->>Store: reload()
```

**图表来源**
- [settingsStore.ts:18-107](file://src/stores/settingsStore.ts#L18-L107)
- [settingsService.ts:1-96](file://src/services/settingsService.ts#L1-L96)

### 播放、下载、网络和通用偏好

默认设置集中定义于 `settingsService.defaultSettings`，关键分组如下：

| 偏好组 | 关键字段 | 行为说明 |
| --- | --- | --- |
| `theme` | `system` / `dark` / `light` | 默认跟随系统；由 `useTheme` 单独管理 localStorage 中的用户选择。 |
| `player` | `defaultRate`、`autoPlayNext`、`subtitle`、`resizeMode`、`seekDetent`、`pinchResizeEnabled`、`backgroundPlayback` 等 | 控制播放器速率、字幕、画质模式、捏合缩放、后台播放。 |
| `gesture` | `sensitivity`、`seekMaxSec` | 手势灵敏度和滑动跳转上限。 |
| `download` | `concurrency`、`wifiOnly`、`autoResume`、`segmentConcurrency`、`remuxToMp4`、`attachSubtitles`、`hlsQuality`、`maxQueueTasks` | 并发、仅 Wi-Fi、断点续传、分段并发、转封装、字幕策略和队列上限。 |
| `danmaku` | `enabled`、`fontSize`、`opacity`、`merge`、`autoContrast`、`interactive` 等 | 弹幕基础参数和增强功能开关。 |
| `netdisk` | `quality`、`threadCount` | 网盘下载的质量与线程数，缺省为自动质量、4 线程。 |
| 通用偏好 | `searchBudget`、`hapticEnabled`、`pipAutoEnter`、`smartPreloadEnabled`、`preloadStorageLimitMb`、`backgroundLineProbeEnabled`、`easterEggsEnabled` | 搜索预算、触觉反馈、画中画、智能预加载、存储限制等。 |

### 备份偏好

备份设置在 EXT-05 引入，并通过 `sanitizeBackup` 做输入清洗：

| 字段 | 类型 / 范围 | 默认值 | 约束 |
| --- | --- | --- | --- |
| `scheduleMode` | `'off' | 'daily' | 'weekly'` | `'off'` | 非合法值降级为关闭。 |
| `scheduleHour` | 0–23 | `3` | 整数截断后取 `[0,23]`。 |
| `scheduleWeekday` | 1–7 | `1` | 整数截断后取 `[1,7]`。 |
| `retentionCount` | 1–20 | `5` | 超出最小/最大值会被夹紧。 |
| `encryptionEnabled` | 布尔值 | `false` | 缺少 salt 或 verifier 时强制关闭。 |
| `lastScheduledAt` | 时间戳 | `null` | 非正数重置为空。 |
| `lastBackupAt` | 时间戳 | `null` | 非正数重置为空。 |
| `lastError` | 字符串 | `null` | 空字符串会清空错误信息。 |

### 写入策略与非阻塞更新

- `update(patch)`：先合并再落盘，成功后刷新 store。
- `updateBackup(patch)`：局部更新 backup，不依赖 `DeepPartial<AppSettings>` 的泛型推断，避免误删其他偏好。
- `updateNonBlocking(patch)`：用于滑块/开关等快速交互；如果底层写库失败，会将错误形状写入 `error` 并通过全局 Toast 通道提示用户。
- `$dispose()`：释放事件监听，避免 Pinia store 销毁后残留回调。

```mermaid
flowchart TD
    Start(["用户修改设置"]) --> IsUI{"是否为快速交互？"}
    IsUI -->|是| UpdateBlocking["update(patch)"]
    IsUI -->|否| UpdateAsync["updateNonBlocking(patch)"]
    UpdateBlocking --> WriteOK{"落盘成功？"}
    WriteOK -->|是| Reload["reload() 刷新状态"]
    WriteOK -->|否| ShowError["写入 error 并触发 toast"]
    UpdateAsync --> TryCatch["Promise.catch 捕获错误"]
    TryCatch --> ShowError
    Reload --> Ready["ready = true<br/>error = null"]
    ShowError --> End(["完成"])
    Ready --> End
```

**图表来源**
- [settingsStore.ts:87-134](file://src/stores/settingsStore.ts#L87-L134)

**节来源**
- [settingsStore.ts:1-159](file://src/stores/settingsStore.ts#L1-L159)
- [settingsService.ts:27-173](file://src/services/settingsService.ts#L27-L173)
- [settingsService.ts:173-200](file://src/services/settingsService.ts#L173-L200)

## 主题系统：useTheme

`useTheme` 不负责把主题存到 `AppSettings`，而是独立管理浏览器/设备侧的主题偏好：

- 从 `localStorage['peanutmov:theme']` 读取用户上次选择的 `light`、`dark` 或 `system`。
- 使用 `window.matchMedia('(prefers-color-scheme: dark)')` 监听系统主题变化。
- 计算 `resolved`：跟随系统时按系统深浅返回 `dark` 或 `light`。
- 向 `<html data-theme="dark|light">` 写入属性，并临时加上 `theme-switching` 类以抑制过渡闪烁。
- Web 环境不支持时使用兼容方法（`addListener` 或 `addEventListener`）监听媒体查询。

```mermaid
stateDiagram-v2
    [*] --> System
    System : mode = 'system'<br/>resolved = 系统主题
    Light : mode = 'light'<br/>resolved = 'light'
    Dark : mode = 'dark'<br/>resolved = 'dark'

    System --> Light : setMode('light')
    System --> Dark : setMode('dark')
    Light --> System : setMode('system')
    Dark --> System : setMode('system')

    System --> Light : prefers-color-scheme = light
    System --> Dark : prefers-color-scheme = dark
```

**图表来源**
- [useTheme.ts:11-97](file://src/composables/useTheme.ts#L11-L97)

**节来源**
- [useTheme.ts:1-97](file://src/composables/useTheme.ts#L1-L97)

## 移动端交互 Composable

### useBackButton：返回键统一入口

`useBackButton` 把页面返回语义收敛到一条链路：

1. 优先执行页面注册的 handler；返回 `true` 表示已消费。
2. 未消费且存在可回退历史时，调用 `router.back()`。
3. 否则用首页替代当前路由，避免直接退出 App。

它同时定义了 `canGoBack`，排除两类“不能视为返回”的路由状态：

- 没有来路（`history.state.back` 为空）；
- 两个 `requiresLayout` 均为真的一级 Tab 页之间，Tab 切换不是前进/后退。

```mermaid
sequenceDiagram
    participant Page as "页面"
    participant Hook as "useBackButton"
    participant Lifecycle as "appLifecycle"
    participant Router as "vue-router"

    Hook->>Hook: runHandler()
    alt 页面已消费
        Hook-->>Page: 不触发路由
    else 无页面处理
        Hook->>Hook: canGoBack()
        alt 可以回退
            Hook->>Router: back()
        else 不可回退
            Hook->>Router: replace(fallback)
        end
    end

    Note over Lifecycle: Android 上 onBackButton 同样进入同一链
```

**图表来源**
- [useBackButton.ts:40-83](file://src/composables/useBackButton.ts#L40-L83)
- [appLifecycle.ts:74-152](file://src/native/appLifecycle.ts#L74-L152)

**节来源**
- [useBackButton.ts:1-83](file://src/composables/useBackButton.ts#L1-L83)

### useEdgeBackSwipe：边到边滑动返回

该 Composable 的目标是让侧滑动作看起来像拖拽整页，但实际提交逻辑复用系统返回键流程：

- 拖动阶段只修改容器 `translate3d`，不阻止列表滚动或其他手势。
- 起点若在水平滚动的容器中，则放弃侧滑，避免与列表交互冲突。
- 松手时根据 `EdgeSwipeRecognizer` 判定：丢弃、回弹或直接提交。
- 提交调用 `pressBackButton()`，而不是直接调 `router.back()`，保证与物理返回键的弹层消费顺序一致。
- 回弹阶段结合 `animateSpring`，并在降低动画偏好模式下跳过弹簧动画。

```mermaid
flowchart TD
    Down["PointerDown"] --> Check["判断是否启用<br/>是否鼠标右击<br/>是否在横向滚动区"]
    Check --> Pending{"Recognizer.begin<br/>处于 pending？"}
    Pending -->|否| Ignore["忽略本次触控"]
    Pending -->|是| Move["PointerMove"]
    Move --> Verdict{"recognizer.move<br/>判定结果"}
    Verdict --> Abandon["abandon/none"]
    Abandon --> Clear["清除拖拽样式"]
    Verdict --> Drag["drag"]
    Drag --> Apply["applyOffset(translate3d)"]
    Apply --> Up["PointerUp"]
    Verdict --> Up
    Clear --> End["结束"]
    Up --> Commit{"commit？"}
    Commit -->|是| Cancel["清除位移"]
    Cancel --> Press["pressBackButton()"]
    Press --> End
    Commit -->|否| Spring{"减少动画？"}
    Spring -->|是| Reset["清除样式结束"]
    Spring -->|否| Animate["animateSpring 回弹"]
    Animate --> Settle["settle -> clearSurface"]
    Settle --> End
    Reset --> End
```

**图表来源**
- [useEdgeBackSwipe.ts:18-159](file://src/composables/useEdgeBackSwipe.ts#L18-L159)
- [appLifecycle.ts:139-152](file://src/native/appLifecycle.ts#L139-L152)

**节来源**
- [useEdgeBackSwipe.ts:1-159](file://src/composables/useEdgeBackSwipe.ts#L1-L159)

### useToast：统一提示入口

`useToast` 是对全局 UI Store 的轻量包装，提供：

| 方法 | 用途 |
| --- | --- |
| `info(text, durationMs?)` | 普通信息提示。 |
| `success(text, durationMs?)` | 成功提示。 |
| `error(text, durationMs?)` | 错误提示。 |
| `action(text, action, type?, durationMs?)` | 带操作的提示；若未指定超时，默认 8 秒后自动关闭，避免按钮永远悬挂。 |

设置层也借由 `appEvents` 的 `toast` 事件统一显示写库失败的错误消息。

**节来源**
- [useToast.ts:1-40](file://src/composables/useToast.ts#L1-L40)
- [settingsStore.ts:109-134](file://src/stores/settingsStore.ts#L109-L134)

### useOnlineStatus：在线/离线状态

`useOnlineStatus` 主要提供 UI 层面的在线状态展示和恢复提示：

- 初始值基于 `navigator.onLine`。
- 监听 `online` / `offline` 事件后更新 UI Store 的离线标志。
- 网络恢复时主动弹出成功 Toast。
- 在纯 Web 或 `navigator` 不存在的环境中退回安全假设。

它与 `@capacitor/network` 的原始 `getNetworkStatus` 不同：后者提供更精确的原生网络连接类型，前者偏向前端状态和用户体验。

**节来源**
- [useOnlineStatus.ts:1-48](file://src/composables/useOnlineStatus.ts#L1-L48)

## Capacitor 原生封装与桥接

### appLifecycle：应用生命周期与返回键总线

`appLifecycle.ts` 是 WebView 和 Android 之间的抽象层：

| 能力 | 原生实现 | Web 降级路径 |
| --- | --- | --- |
| 前后台状态 | `@capacitor/app` 的 `appStateChange` | `visibilitychange`、`pagehide`、`pageshow`。 |
| 返回键 | `App.addListener('backButton')` | 不注册；Web 由浏览器后退或外部逻辑处理。 |
| 退出 App | `App.exitApp()` | no-op。 |
| 返回分发 | 反向遍历 `backListeners` | 通过全局 fallback 或不调用。 |

```mermaid
flowchart TD
    AndroidBack["Android 返回键"] --> Emit["emitBack()<br/>反向遍历监听器"]
    Emit --> Handled{"有监听器返回 true？"}
    Handled -->|是| Stop["停止退出"]
    Handled -->|否| Fallback["调用 backFallback()"]
    Fallback --> StillHandled{"兜底返回 true？"}
    StillHandled -->|是| Stop
    StillHandled -->|否| Exit["App.exitApp()"]

    NoteLeftOf AndroidBack: 只在 isNative() 时 attachNative
```

**图表来源**
- [appLifecycle.ts:20-126](file://src/native/appLifecycle.ts#L20-L126)
- [appLifecycle.ts:128-175](file://src/native/appLifecycle.ts#L128-L175)

**节来源**
- [appLifecycle.ts:1-175](file://src/native/appLifecycle.ts#L1-L175)

### castPlugin：投屏与 Intent 分享

`castPlugin.ts` 代理一个名为 `CastShare` 的自定义插件：

| API | 行为 |
| --- | --- |
| `isSupported()` | 探测原生实现是否可用。 |
| `shareFile({path, mime, title, text?})` | 分享应用私有目录中的下载内容。 |
| `shareUrl({url, title, mime?})` | 分享远程链接。 |
| `openExternal({url})` | 使用系统 `ACTION_VIEW` 打开任意 scheme，例如磁力链接交给外部下载器。 |

当 Capacitor 没有找到对应 JS 插件时，`registerPlugin` 会返回一个调用即抛错的代理，因此应通过 `isCastShareAvailable` 或直接 catch 异常来检测可用性。

**节来源**
- [castPlugin.ts:1-67](file://src/native/castPlugin.ts#L1-L67)

### exoPlayerPlugin：ExoPlayer 原生引擎

`exoPlayerPlugin.ts` 是 Media3/ExoPlayer 的原生能力代理。注释明确说明：

- 这是 v1.7 的 PoC，默认**不启用**；
- 只有当用户开启 `experimentalNativePlayer` 时才路由到该引擎；
- 未启用时 WebView 视频链路不受影响。

主要能力包括：

| 能力类别 | 接口摘要 |
| --- | --- |
| 播放控制 | `prepare`、`play`、`pause`、`seek`、`setRate`、`setVolume`。 |
| 对齐与尺寸 | `setRect`，让 WebView 上的占位元素与原生 `PlayerView` 对齐。 |
| 清晰度/字幕/音轨 | `getQualities`、`setQuality`、`getTextTracks`、`setTextTrack`、`getAudioTracks`、`setAudioTrack`。 |
| 进度统计 | `progress`、`getPlaybackStats`。 |
| 画中画 | `isPipSupported`、`enterPip`、`exitPip`、`isPipActive`。 |
| 画面采样 | `sampleFrameLuma`，用于弹幕智能配色。 |
| 后台/音频模式 | `setBackgroundPlayback`、`setAudioOnly`。 |
| 画面比例 | `setResizeMode`。 |
| 事件监听 | `addListener('exostate', ...)`，包含播放状态、远端指令、surface 代次变化、清晰度和轨道信息。 |

注意：ExoPlayer 的状态监听带 sessionId 与 requestGeneration，避免新旧播放器实例交错事件互相污染。

**节来源**
- [exoPlayerPlugin.ts:1-200](file://src/native/exoPlayerPlugin.ts#L1-L200)

### network：网络状态封装

`network.ts` 将 `@capacitor/network` 的能力统一为模块内的状态广播：

| 接口 | 用途 |
| --- | --- |
| `getNetworkStatus()` | 异步查询连接状态和网络类型。 |
| `onNetworkChange(cb)` | 订阅网络变化，返回取消函数。 |
| `isOnline()` | 同步读取当前在线状态。 |
| `currentNetworkType()` | 同步读取最后一次网络类型。 |
| `primeNetworkStatus()` | 启动播种：先查询一次真实网络类型，避免首次变化前的初始值为 `unknown`。 |

原生侧监听网络变化；若插件不可用，则回退到浏览器的 `online` / `offline` 事件。类型映射中蜂窝网和 Wi-Fi 被保留为精确类型，其他有效连接记为 `unknown`，断线记为 `none`。

```mermaid
sequenceDiagram
    participant NetworkLayer as "network.ts"
    participant CapacitorNet as "@capacitor/network"
    participant Window as "window online/offline"

    NetworkLayer->>NetworkLayer: attachWebListeners()
    alt 原生环境可用
        NetworkLayer->>CapacitorNet: addListener('networkStatusChange')
        CapacitorNet-->>NetworkLayer: 推送 connected/type
    else 原生不可用
        Window->>NetworkLayer: online/offline 事件
    end
```

**图表来源**
- [network.ts:1-136](file://src/native/network.ts#L1-L136)

**节来源**
- [network.ts:1-136](file://src/native/network.ts#L1-L136)

### notificationScheduler：通知排期与权限诊断

通知功能由两条桥组成：

| 组件 | 作用 |
| --- | --- |
| `@capacitor/local-notifications` | 实际创建、调度、取消本地通知。 |
| `Reminder` 自定义 Bridge 插件 | 读取权限、渠道、精确闹钟、电池优化等 Capacitor 官方插件读不到的状态。 |

关键点：

- 排期必须显式携带 `channelId: REMINDER_CHANNEL_ID`，否则会走到自建默认渠道，而不是已建立的“节目提醒”高重要性渠道。
- `ensurePermission()` 会请求用户授权；`peekPermission()` 仅读取，不会弹窗。
- Web 环境下通知权限恒为 `unsupported`，排期直接报错，上层需降级为页内提示。
- 过期时间表项会修正为“当前时间 + 5 秒”，避免选择太早导致立即失败。
- 提供 `openSettings({target})` 打开通知、精确闹钟或电池优化设置，ROM 裁剪可能失败，调用方应报告原因。

```mermaid
sequenceDiagram
    participant UI as "提醒页面"
    participant Scheduler as "notificationScheduler"
    participant LocalNotif as "@capacitor/local-notifications"
    participant Reminder as "Reminder Bridge"

    UI->>Scheduler: ensurePermission()
    Scheduler->>LocalNotif: checkPermissions()
    alt 已授予
        LocalNotif-->>Scheduler: granted
        Scheduler-->>UI: 'granted'
    else 未检查/拒绝
        Scheduler->>LocalNotif: requestPermissions()
        LocalNotif-->>Scheduler: 授权结果
        Scheduler-->>UI: 'granted' | 'denied' | 'unsupported'
    end

    UI->>Scheduler: schedule(item)
    Scheduler->>LocalNotif: schedule({ channelId, schedule })
    Scheduler-->>UI: { scheduled: true }
```

**图表来源**
- [notificationScheduler.ts:1-200](file://src/native/notificationScheduler.ts#L1-L200)

**节来源**
- [notificationScheduler.ts:1-200](file://src/native/notificationScheduler.ts#L1-L200)

### updatePlugin：自动更新插件

`updatePlugin.ts` 注册一个名为 `AppUpdate` 的自定义插件，期望 Android 端实现以下能力：

| 方法 | 含义 |
| --- | --- |
| `getCurrentVersion()` | 获取当前应用版本名称和版本码。 |
| `canInstallPackages()` | 探测是否允许安装未知来源安装包。 |
| `openUnknownSourcesSettings()` | 跳转到系统设置打开安装未知来源权限。 |
| `installApk({path, sha256, versionCode})` | 安装已下载的 APK。 |

Web 环境下若无此插件，调用会抛出错误，应由上层检测可用性并提供降级路径。

**节来源**
- [updatePlugin.ts:1-21](file://src/native/updatePlugin.ts#L1-L21)

## WebView、Android 能力与安全边界

### Edge-to-edge 与 Safe Area

Capacitor 配置文件中有两处关键设置：

| 配置项 | 含义 |
| --- | --- |
| `android.adjustMarginsForEdgeToEdge: 'auto'` | 让 Capacitor 按系统栏 insets 调整 WebView 边距，覆盖状态栏和底部手势条区域。 |
| `plugins.StatusBar.overlaysWebView: false` | 使 WebView 回到状态栏下方，避免顶部控件被状态栏遮挡。 |

注释也解释了 Android 15+ 的 edge-to-edge 行为：WebView 的 CSS `env(safe-area-inset-top)` 恒为 0，因此仅靠 CSS 变量不足，必须由 Capacitor 调整边距。

### WebView 与 Android 原生能力

本项目采用典型的 Capacitor Hybrid 架构：

```mermaid
graph TB
    WebView["WebView / Vue 界面"] --> CapacitorJS["Capacitor JS 运行时"]
    CapacitorJS --> Core["@capacitor/core registerPlugin"]
    Core --> CustomPlugins["自定义 Android 插件<br/>CastShare / Reminder / AppUpdate"]
    Core --> OfficialPlugins["官方插件<br/>@capacitor/app / @capacitor/network"]
    CustomPlugins --> AndroidFramework["Android Framework<br/>System Dialog / NotificationManager / PackageManager"]
```

**图表来源**
- [castPlugin.ts:13-67](file://src/native/castPlugin.ts#L13-L67)
- [notificationScheduler.ts:22-67](file://src/native/notificationScheduler.ts#L22-L67)
- [updatePlugin.ts:1-21](file://src/native/updatePlugin.ts#L1-L21)
- [appLifecycle.ts:13-22](file://src/native/appLifecycle.ts#L13-L22)

### Web 环境降级路径

| 功能 | Web 表现 |
| --- | --- |
| 返回键 | 不注册原生监听器，由浏览器后退机制处理。 |
| 网络变化 | 使用 `navigator.onLine` 和 `online/offline` 事件。 |
| 通知排期 | 权限检查返回 `unsupported`；排期抛错，由调用方降级为页面内提醒。 |
| 应用退出 | `exitApp` 为 no-op。 |
| 主题跟随 | 使用 `matchMedia` 模拟系统主题，不在 web server 外读写本机设置。 |
| ExoPlayer | 插件未启用时不走原生播放链路。 |

**节来源**
- [appLifecycle.ts:62-126](file://src/native/appLifecycle.ts#L62-L126)
- [network.ts:26-97](file://src/native/network.ts#L26-L97)
- [notificationScheduler.ts:90-148](file://src/native/notificationScheduler.ts#L90-L148)

### 权限与安全事项

| 风险领域 | 建议 |
| --- | --- |
| 自定义方案 | 打开磁力链接等 URL 前先校验 scheme 白名单，避免注入任意 `javascript:` 或恶意 URL。 |
| 通知权限 | 先使用 `peekPermission()` 显示诊断信息，仅在排期前调用 `ensurePermission()`。 |
| 电池优化与精确闹钟 | Android 12+ 的精确闹钟需要显式授权；电池优化关闭也不是所有 ROM 都能跳转。 |
| APK 安装 | 确认 `sha256` 已在服务端和下载流程中验证，避免签名篡改；安装前再次校验路径合法性。 |
| 文件分享 | `shareFile` 使用应用私有目录相对路径；不应信任用户上传任意路径，需限制到受控根目录。 |
| 混合内容与明文 | `allowMixedContent: true` 和 `cleartext: true` 适合开发/内部调试，生产应根据后端证书配置收紧。 |

**节来源**
- [notificationScheduler.ts:1-90](file://src/native/notificationScheduler.ts#L1-L90)
- [updatePlugin.ts:1-21](file://src/native/updatePlugin.ts#L1-L21)
- [capacitor.config.ts:1-39](file://capacitor.config.ts#L1-L39)

## 配置示例与排障清单

### 启用 ExoPlayer 原生播放

1. 在设置中将 `experimentalNativePlayer` 置为 `true`。
2. 确保 Android 构建包中包含 `ExoPlayerPlugin.java` 对应的原生实现。
3. 初始化播放器前调用 `isSupported()`，并在结果为假时回退到 WebView 渲染。
4. 准备阶段传入必要的 `rect`、`title`、`subtitle`、`artworkUrl`，以确保 MediaSession 元数据正确。
5. 若出现事件错乱，确认会话标识 `sessionId` 和请求代次 `requestGeneration` 是否递增。

**节来源**
- [exoPlayerPlugin.ts:1-120](file://src/native/exoPlayerPlugin.ts#L1-L120)

### 配置边到边布局与 Safe Area

- 保持 `capacitor.config.ts` 中 `adjustMarginsForEdgeToEdge: 'auto'`。
- 如需控制状态栏外观，可保留 `StatusBar.background` 与 `overlaysWebView: false`。
- UI 层应避免硬编码顶间距；优先依赖 Capacitor 计算的 inset 或使用安全的顶部 padding。
- 测试时在 Android 15+ 机型上验证状态栏和底部手势条下是否仍有元素被遮挡。

**节来源**
- [capacitor.config.ts:1-39](file://capacitor.config.ts#L1-L39)

### 配置悬浮通知

- 优先调用 `notificationScheduler.ensurePermission()` 取得用户授权。
- 使用 `REMINDER_CHANNEL_ID` 排期，不要留空 `channelId`。
- 如需区分能力缺失和用户拒绝，分别使用 `peekPermission()` 与 `ensurePermission()`。
- 无法确定系统设置能否跳转时，使用 `openSettings(target).opened` 并结合 reason 向用户解释。

**节来源**
- [notificationScheduler.ts:68-200](file://src/native/notificationScheduler.ts#L68-L200)

### 配置投屏与外部 Intent

- 使用 `isCastShareAvailable()` 或 try-catch 包裹 share/open 调用。
- 分享文件时限定到应用私有目录，例如下载路径；不要直接使用未经校验的用户输入路径。
- 使用 `openExternal(url)` 打开磁力链接时，由调用层保证 URL 格式和 scheme 安全。

**节来源**
- [castPlugin.ts:13-67](file://src/native/castPlugin.ts#L13-L67)

### 配置自动更新

1. 调用 `getCurrentVersion()` 与服务器版本对比。
2. 下载并验证 APK 的 SHA256。
3. 检查 `canInstallPackages()`。
4. 如果不允许，调用 `openUnknownSourcesSettings()`。
5. 安装前再次校验 `versionCode` 与本地已安装版本，避免重复安装旧版本。

**节来源**
- [updatePlugin.ts:1-21](file://src/native/updatePlugin.ts#L1-L21)

### 常见问题排查

| 现象 | 可能原因 | 排查步骤 |
| --- | --- | --- |
| 设置改动立刻生效但未持久化 | 使用了 `void settings.update(...)` 并且底层写库失败。 | 查看 `settingsStore.error` 和 Toast；必要时改用同步更新逻辑观察返回值。 |
| 侧滑返回无效 | 组件未绑定 surface 或 `enabled` 为 false；或触摸点在水平滚动容器中。 | 检查传入的 `surface` ref 和 `enabled` ref，排除表格、横向卡片。 |
| 侧滑与列表手势冲突 | 边缘识别器没检测到拖拽，或手势被父容器抢占。 | 确认页面顶层容器未被拦截指针事件；降低手势灵敏度或缩小边缘宽度。 |
| 主题切换闪屏 | 未正确设置 `data-theme`，或 CSS 过度响应了切换过程。 | 保留 `theme-switching` 类的短时清除逻辑，并确保根节点读取 `data-theme`。 |
| 网络类型一直为 `unknown` | 未在原生环境执行 `primeNetworkStatus()`。 | 在应用冷启动时调用一次 `getNetworkStatus()` 或 `primeNetworkStatus()`。 |
| 蜂窝下载不提示二次确认 | 初始网络类型为 `unknown`，未落入 `cellular` 分支。 | 在启动时播种网络状态。 |
| 通知没响 | 未使用 `REMINDER_CHANNEL_ID`；权限被拒绝；精确闹钟被关闭；电池优化阻断。 | 通过 `getDeliveryState()` 查看渠道是否存在、渠道重要性和精确闹钟状态。 |
| 打开系统设置失败 | ROM 裁剪或缺少对应 intent。 | 捕获返回的 `reason`，并向用户给出手动引导文案。 |
| 投屏失败 | 自定义插件未打包；URI 非法；系统没有可分享内容的应用。 | 先用 `isCastShareAvailable()` 探测，再打印原始错误原因供日志采集。 |
| ExoPlayer 无法起播 | 原生插件不可用；播放列表为空；URL 或 headers 不符合 Media3 要求。 | 先查 `isSupported()`，再看 `exostate` 事件的 `errorCodeName` 和 `causeChain`。 |

## 性能与健壮性说明

- 设置加载采用单例模式，重复调用 `load()` 会直接返回已有状态；事件订阅也只建立一次，并在 `$dispose` 中清理。
- 备份调度器使用动态导入启动，失败只会记录警告，不影响主设置流程和手动备份。
- 网络监听使用 Set 维护回调，并对每个监听器单独 try-catch，防止某个监听器抛错影响其余回调。
- 通知调度使用惰性动态 import，避免 Web 首屏加载无用原生桥接代码。
- 主题切换短暂添加 `theme-switching` 类，减少全屏过渡闪烁，并延迟移除该类以兼容较长动画。

**节来源**
- [settingsStore.ts:39-66](file://src/stores/settingsStore.ts#L39-L66)
- [network.ts:21-43](file://src/native/network.ts#L21-L43)
- [notificationScheduler.ts:72-89](file://src/native/notificationScheduler.ts#L72-L89)
- [useTheme.ts:33-58](file://src/composables/useTheme.ts#L33-L58)

## 总结

PeanutMov 的设置与原生集成遵循明确的分层原则：界面通过 `settingsStore` 和 Composable 表达状态；`settingsService` 负责数据契约与持久化；Capacitor 插件与自定义 Android 插件共同桥接系统能力。

开发时应始终牢记：

1. 用户偏好的只读访问走 Pinia store；写操作要考虑到落盘失败并给用户反馈。
2. 主题、导航、手势、网络、通知等行为在 Web 和原生两端都要有明确降级路径。
3. 所有原生能力必须先探测可用性，不能假定 `registerPlugin` 一定成功。
4. Android 15+ 的 edge-to-edge、通知权限、精确闹钟、电池优化和未知来源安装都必须作为可降级特性处理。
5. 在移动端体验上，把“侧滑返回”“Toast”“在线提示”“返回键层级”统一到现有桥接链路，不要让各页面自行实现一套返回行为。