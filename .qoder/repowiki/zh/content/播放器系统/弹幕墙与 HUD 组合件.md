# 弹幕墙与 HUD 组合件

<cite>
**本文引用的文件**   
- [useDanmakuPanel.ts](file://src/composables/useDanmakuPanel.ts)
- [usePlayerChrome.ts](file://src/composables/usePlayerChrome.ts)
- [playerChrome.spec.ts](file://tests/composables/playerChrome.spec.ts)
- [DanmakuOverlay.ts](file://src/player/DanmakuOverlay.ts)
- [danmakuIdentity.ts](file://src/player/danmakuIdentity.ts)
- [cutRhythm.ts](file://src/player/cutRhythm.ts)
- [settingsStore.ts](file://src/stores/settingsStore.ts)
- [uiStore.ts](file://src/stores/uiStore.ts)
</cite>

## 目录
1. [引言](#引言)
2. [项目结构定位](#项目结构定位)
3. [核心组件总览](#核心组件总览)
4. [架构概览](#架构概览)
5. [弹幕面板组合件分析](#弹幕面板组合件分析)
6. [播放器外壳组合件分析](#播放器外壳组合件分析)
7. [依赖与契约关系](#依赖与契约关系)
8. [性能与可维护性](#性能与可维护性)
9. [故障排查指南](#故障排查指南)
10. [结论](#结论)

## 引言
本文档记录 PlayerView 从播放器逻辑中拆分出的两个第二批组合式函数：**useDanmakuPanel**（弹幕加载、挂载、重匹配、本地 XML 导入、DanmakuLoadOutcome 五种结局、智能配色阻断、镜头节奏带 danmakuPick 互动）和 **usePlayerChrome**（九个浮层开关、统一 chromeState、openDrawer 抽屉协议、手势帮助、横屏沉浸、屏幕锁、seek 胶片预览生命周期）。文档不替代“W017”中已有弹幕引擎与管线章节，只聚焦这两个组合件的职责边界、输入依赖、输出状态及行为约束，并以测试用例作为契约证据。

## 项目结构定位
| 模块 | 位置 | 主要职责 |
|---|---|---|
| `useDanmakuPanel` | `src/composables/useDanmakuPanel.ts` | 弹幕设置、就绪性、DanmakuOverlay 挂载/卸载/重匹配、本地 XML 导入、DanmakuLoadOutcome、智能配色阻断、镜头节奏带、弹幕互动 API |
| `usePlayerChrome` | `src/composables/usePlayerChrome.ts` | HUD 外壳：浮动面板登记、非常态层状态机、抽屉、手势帮助、横竖屏沉浸、屏幕锁、进度条胶片预览 |
| PlayerView | 视图层 | 提供 getter 注入的响应式真相值，并消费两个组合件返回的状态与方法 |

```mermaid
graph TB
  PV["PlayerView 视图"] --> UDP["useDanmakuPanel"]
  PV --> UPC["usePlayerChrome"]
  UDP["useDanmakuPanel"] --> DO["DanmakuOverlay"]
  UDP --> DS["settingsStore"]
  UDP --> DTI["danmakuIdentity"]
  UDP --> CRT["cutRhythm / useCutRhythm"]
  UPC --> PS["playerStore"]
  UPC --> UIS["uiStore"]
```

**图示来源**
- [useDanmakuPanel.ts:1-120](file://src/composables/useDanmakuPanel.ts#L1-L120)
- [usePlayerChrome.ts:1-60](file://src/composables/usePlayerChrome.ts#L1-L60)

**小节来源**
- [useDanmakuPanel.ts:1-60](file://src/composables/useDanmakuPanel.ts#L1-L60)
- [usePlayerChrome.ts:1-40](file://src/composables/usePlayerChrome.ts#L1-L40)

## 核心组件总览

### useDanmakuPanel 输出摘要
| 键名 | 类型 | 含义 |
|---|---|---|
| `danmakuOpen` | `Ref<boolean>` | 弹幕设置抽屉开关 |
| `danmakuStylePanelOpen` | `Ref<boolean>` | 弹幕样式面板开关 |
| `danmakuSettings` | `ComputedRef<DanmakuSettings>` | 包含缺省值的弹幕设置快照 |
| `danmakuReady` | `ComputedRef<boolean>` | 设置开启 + 有当前集身份 + 详情页未加载中 |
| `danmakuChipReading` | `ComputedRef<string>` | 顶栏弹幕读数：“关”“开”“X 条”“没挂上”等 |
| `canIgnoreDanmakuYear` | `ComputedRef<boolean>` | 本集允许忽略年份重新匹配的条件 |
| `danmakuContrastBlocked` | `Ref<DanmakuContrastBlockReason \| null>` | 智能配色自动关闭原因 |
| `rhythmBandData` | `ComputedRef<RhythmBand \| null>` | 镜头节奏带数据，条件关闭时为 null |
| `danmakuPick` | `DanmakuPickApi` | 点中弹幕的置顶操作 API |
| `danmakuPicked / LikeCount` | `API` 字面 | 已选中条目与点赞计数 |
| `toggleDanmaku / rematchDanmaku / importLocalDanmaku / copyDanmakuText` | `function` | 切换、重试、导入、复制弹幕入口 |

**小节来源**
- [useDanmakuPanel.ts:121-199](file://src/composables/useDanmakuPanel.ts#L121-L199)
- [useDanmakuPanel.ts:570-646](file://src/composables/useDanmakuPanel.ts#L570-L646)

### usePlayerChrome 输出摘要
| 键名 | 类型 | 含义 |
|---|---|---|
| 九个浮层开关 | `Ref<boolean>` | speed / subtitle / subtitleTrack / audioTrack / quality / displayMode / drawer / picker / gestureHelpVisible |
| `drawerTab` | `Ref<DrawerTab>` | 播放面板当前页签 |
| `openDrawer(tab)` | `function` | 打开或切换播放面板抽屉 |
| `gestureHelpEnabled` | `ComputedRef<boolean>` | 是否允许显示手势帮助 |
| `chromeState` | `ComputedRef<State>` | “idle / loading / buffering / playing / paused / error”单一口径 |
| `screenLocked` | `Ref<boolean>` | 横屏屏幕锁状态 |
| `toggleScreenLock()` | `function` | 锁定或解锁屏幕 |
| `chromeVisible` | `ComputedRef<boolean>` | 控制条最终可见性 |
| `seekPreviewUrl / seekFilm / seekCells` | `Ref / Computed / Slots` | 进度条胶片预览数据 |
| `onSeekPreview / onSeekCommit / clearSeekPreview` | `function` | 拖动预览、提交定位、清理预览 |

**小节来源**
- [usePlayerChrome.ts:61-141](file://src/composables/usePlayerChrome.ts#L61-L141)
- [usePlayerChrome.ts:300-338](file://src/composables/usePlayerChrome.ts#L300-L338)

## 架构概览
```mermaid
flowchart TD
  Start(["组合件初始化"]) --> DPD["接收 DanmakuPanelDeps"]
  Start --> PCD["接收 PlayerChromeDeps"]

  DPD --> DSP["读取 settingsStore 默认弹幕设置"]
  DPD --> DRI["包装 identity / stageOf / engineIsNative 等 getter"]
  DPD --> DOM["watch danmakuReady+stageOf<br/>确保 DanmakuOverlay 挂载"]
  DPD --> DLB["同一集在途链路 Map 去重"]
  DPD --> DIC["解析 match / missReason → DanmakuLoadOutcome"]
  DPD --> UDC["useDanmakuContrast + useCutRhythm<br/>采样 → 镜头节奏带"]
  DPD --> DUP["useDanmakuPick<br/>悬浮置顶/点赞/复制"]

  PCD --> PFS["九个浮层状态集中管理"]
  PCD --> PCS["统一 watch → pauseAutoHide"]
  PCD --> CPS["chromeState 单一判定顺序"]
  PCD --> CSL["toggleScreenLock 一组动作"]
  PCD --> USP["useSeekThumbnails → 胶片预览"]
```

**图示来源**
- [useDanmakuPanel.ts:61-120](file://src/composables/useDanmakuPanel.ts#L61-L120)
- [useDanmakuPanel.ts:250-405](file://src/composables/useDanmakuPanel.ts#L250-L405)
- [useDanmakuPanel.ts:476-569](file://src/composables/useDanmakuPanel.ts#L476-L569)
- [usePlayerChrome.ts:61-120](file://src/composables/usePlayerChrome.ts#L61-L120)
- [usePlayerChrome.ts:201-338](file://src/composables/usePlayerChrome.ts#L201-L338)

## 弹幕面板组合件分析

### 责任边界
- 持有 `DanmakuOverlay` 实例并在画面区域可用后挂载；画面不可用时卸载。
- 以本集身份为 key 维护在途弹幕加载链路，防止切集与挂载竞态导致重复请求。
- 把原始 Boolean 结果扩展为 `DanmakuLoadOutcome`，使“不显示弹幕”具有五种明确语义。
- 负责用户触发的重匹配、忽略年份重匹配、导入本地 XML、切换弹幕开关。
- 共享智能配色取样的亮场数据到 `useCutRhythm`，产出镜头节奏带。
- 绑定 `useDanmakuPick`，将点中弹幕置顶、复制链接、跳转定位与媒体点赞记账串联起来。
- 不持有播放器主状态，所有运行时真值通过 deps getter 获取。

**小节来源**
- [useDanmakuPanel.ts:1-60](file://src/composables/useDanmakuPanel.ts#L1-L60)

### 输入依赖契约：DanmakuPanelDeps
| 属性 | 类型 | 行为契约 |
|---|---|---|
| `identity()` | `() => DanmakuPlaybackIdentity \| null` | 返回当前集弹幕身份，未就绪为 null |
| `pageLoading()` | `() => boolean` | 详情加载期弹幕可用性为 false |
| `stageOf()` | `() => HTMLElement \| null` | 渲染层挂载目标元素 |
| `currentTime()` | `() => number` | 驱动弹幕 tick 的真实时间 |
| `duration()` | `() => number` | 镜头节奏带百分比宽度基准 |
| `playing()/waiting()/rate()` | `boolean/number` | 控制原生引擎插值与智能配色取样 |
| `engineIsNative()` | `() => boolean` | 分流字幕路、取样路与渲染路径 |
| `resizeMode()` | `() => ResizeMode` | 传入智能配色采样参数 |
| `mediaId()` | `() => string` | 点赞/置顶等互动行为的媒体键 |
| `titleOf()` | `() => string \| null` | 日志中与误判提示附带片名 |
| `seek(sec)` | `(sec) => void` | 跳转到指定秒数 |
| `pauseAutoHide()` | `() => void` | 面板打开时阻止控制条自动隐藏 |

```mermaid
classDiagram
  class DanmakuPanelDeps {
    +identity() DanmakuPlaybackIdentity|null
    +pageLoading() boolean
    +stageOf() HTMLElement|null
    +currentTime() number
    +duration() number
    +playing() boolean
    +waiting() boolean
    +rate() number
    +engineIsNative() boolean
    +resizeMode() ResizeMode
    +mediaId() string
    +titleOf() string|null
    +seek(sec) void
    +pauseAutoHide() void
  }
  class useDanmakuPanel {
    -settingsStore
    -toast
    -danmakuOverlay
    -danmakuInFlight
  }
  useDanmakuPanel --> DanmakuPanelDeps : "仅读 getter 接入"
```

**图示来源**
- [useDanmakuPanel.ts:82-119](file://src/composables/useDanmakuPanel.ts#L82-L119)

**小节来源**
- [useDanmakuPanel.ts:82-119](file://src/composables/useDanmakuPanel.ts#L82-L119)

### 弹幕加载流程与 DanmakuLoadOutcome
`DanmakuLoadOutcome` 是这一子系统最重要的决策接口之一，五种结局由加载入口统一产生，避免调用方用 Boolean 猜错：

| kind | 语义 | 触发点 |
|---|---|---|
| `shown` | 命中并加载评论 | fetch 成功且评论数大于阈值 |
| `skipped` | 未开始加载 | 无身份或未开启弹幕 |
| `not-mounted` | 渲染层尚未挂载 | `ensureDanmakuOverlay` 无法 attach |
| `error` | 异常但播放不受影响 | try/catch 分支 |
| `miss` | 无结果或低于阈值 | 携带 `missReason` |

```mermaid
flowchart TD
  A["loadDanmaku(identity)"] --> B{"身份存在且弹幕开启？"}
  B -- 否 --> C["清理 overlay 并发回 skipped"]
  B -- 是 --> D["按 episodeId|matchKey 查重 inFlight"]
  D --> E["清空本集读数 danmakuOutcome=null"]
  E --> F["fetchDanmaku(title,year,episode)"]
  F --> G{"overlay 已挂载？"}
  G -- 否 --> H["返回 not-mounted"]
  G -- 是 --> I["danmakuService.match"]
  I --> J{"命中且有评论？"}
  J -- 否 --> K["清空旧弹幕 → miss(reason)"]
  J -- 是 --> L["去重/处理 shift → overlay.load → shown(count)"]
  K --> M["写出 playTrace 与本集 outcome"]
  L --> M
  H --> M
  M --> N["finally 清除 key"]
```

**图示来源**
- [useDanmakuPanel.ts:272-359](file://src/composables/useDanmakuPanel.ts#L272-L359)

**小节来源**
- [useDanmakuPanel.ts:250-405](file://src/composables/useDanmakuPanel.ts#L250-L405)

#### 关键行为验证
- 自动加载路径只在第一次未命中时给出一次引导语；手动触发（开关、导入 XML、重匹配）每次都响应。[来源](file://src/composables/useDanmakuPanel.ts#L201-L249)
- 切换关闭弹幕时会清除覆盖层内弹幕，并发出关闭提示。[来源](file://src/composables/useDanmakuPanel.ts#L440-L470)
- 重匹配会先清空在途链路，再执行 `danmakuService.rematch`，并提供忽略年份分支。[来源](file://src/composables/useDanmakuPanel.ts#L418-L470)
- 导入本地 XML 成功后会强制打开弹幕总开关、清空在途缓存并重走加载流程。[来源](file://src/composables/useDanmakuPanel.ts#L360-L416)

**小节来源**
- [useDanmakuPanel.ts:201-249](file://src/composables/useDanmakuPanel.ts#L201-L249)
- [useDanmakuPanel.ts:360-470](file://src/composables/useDanmakuPanel.ts#L360-L470)

### 挂载竞态与渲染循环
- `ensureDanmakuOverlay` 保证幂等：同一 overlay 不会重复创建。
- 挂载 watcher 监听 `[danmakuReady, stageRef]`，并设置 `immediate:true, flush:'post'`，解决“本集先就绪、画面区后出现”的场景。
- 渲染时间轴通过 `requestAnimationFrame` 合并对 `tick(t)` 的调用，避免每次时间变化都触发子组件刷新。
- 切集时 reset `useCutRhythm`，并按新身份重新拉取弹幕。

**小节来源**
- [useDanmakuPanel.ts:230-256](file://src/composables/useDanmakuPanel.ts#L230-L256)
- [useDanmakuPanel.ts:511-550](file://src/composables/useDanmakuPanel.ts#L511-L550)

### 智能配色阻断与镜头节奏带
- `autoContrast` 缺省为 true，老设置缺少该键也不会报错。
- 当处于暂停且不在缓冲中时，采样通道应被禁用以减少无效抓帧。
- 节奏带数据与智能配色开关联动：关掉采样则重置并清空节奏数据，避免上一段格子继续误导下一集。
- 节奏带复用智能配色取样路，不再另起一条独立的视频采样链。

**小节来源**
- [useDanmakuPanel.ts:520-558](file://src/composables/useDanmakuPanel.ts#L520-L558)

### danmakuPick 互动契约
| 能力 | 行为 |
|---|---|
| `pick` | 冻结选中的弹幕条目并展示顶部操作条 |
| `liked` / `likeCount` | 同步点赞状态与数量 |
| `locate` | 使用 `deps.seek(sec)` 跳转到弹幕时间点 |
| `copyText` | 使用 `navigator.clipboard` 写剪贴板，失败则退化为 toast 展示文本 |

互动功能由 `DanmakuSettings.interactive` 控制，并与媒体 ID、集号绑定以便记账。

**小节来源**
- [useDanmakuPanel.ts:559-609](file://src/composables/useDanmakuPanel.ts#L559-L609)

## 播放器外壳组合件分析

### 责任边界
- 集中声明并维护九个 HUD 浮层的布尔开关，并把它们统一注册进 `pauseAutoHide` 监听器。
- 维护唯一的 `chromeState` 非常态层状态机，供加载层、缓冲层、错误层共用。
- 定义 `openDrawer(tab)` 抽屉协议，实现同页签收起、异页签替换，以及错误态下禁止打开。
- 封装手势帮助策略：播放中禁用、策略拒绝时不弹出、主动显示不设门槛。
- 管理横屏屏幕锁：锁屏时隐藏控制条、关闭抽屉与手势帮助、移除焦点、提示用户；退出全屏自动解锁。
- 封装进度条胶片预览：拖动中跟随手指、提交后保留静帧至引擎到位或达到上限。

**小节来源**
- [usePlayerChrome.ts:1-60](file://src/composables/usePlayerChrome.ts#L1-L60)
- [usePlayerChrome.ts:61-120](file://src/composables/usePlayerChrome.ts#L61-L120)

### 输入依赖契约：PlayerChromeDeps
| 属性 | 类型 | 含义 |
|---|---|---|
| `loadError()` | `() => string \| null` | 详情/解析链路错误文案 |
| `pageLoading()` | `() => boolean` | 详情页加载中，屏蔽非“真实播放器错误” |
| `playback()` | `() => PlaybackSource \| null` | 胶片预览需要本地路径 |
| `seek(sec)` | `(sec) => void` | 视图侧定位并提交进度写回 |
| `pauseAutoHide()` | `() => void` | 任一面板打开时禁止自动收走控制条 |
| `controlsVisible()` | `() => boolean` | 控制器内部可见性 ref 的值 |
| `setControlsVisible(v)` | `(v) => void` | 锁屏/解锁直接接管控制条显隐 |

**小节来源**
- [usePlayerChrome.ts:51-76](file://src/composables/usePlayerChrome.ts#L51-L76)

### 九个浮层与统一 watch
九个受管面板为：speed、subtitle、subtitleTrack、audioTrack、quality、displayMode、drawer、picker、gestureHelpVisible。其中 sleep/picker 属于“定时关闭”，不进入登记表；其余任意一个变为 true 都会立即调用 `pauseAutoHide`。

```mermaid
sequenceDiagram
  participant View as "视图模板"
  participant Chrome as "usePlayerChrome"
  participant Store as "playerStore/uiStore"
  participant Dep as "deps.pauseAutoHide"

  View->>Chrome: 把某个浮层设为 true
  Chrome->>Chrome: watch([speed,...,gestureHelpVisible])
  Chrome->>Dep: pauseAutoHide()
  Note over Chrome,Dep: sleep/picker 不在登记数组
```

**图示来源**
- [usePlayerChrome.ts:121-141](file://src/composables/usePlayerChrome.ts#L121-L141)
- [playerChrome.spec.ts:143-180](file://tests/composables/playerChrome.spec.ts#L143-L180)

**小节来源**
- [usePlayerChrome.ts:121-141](file://src/composables/usePlayerChrome.ts#L121-L141)

### 非常态层状态机：chromeState
判断顺序严格保持一致：

1. 若存在 `player.error` 且页面未加载中 → error  
2. 若有 `loadError` → error  
3. 若 `pageLoading` → loading  
4. 若 `loading` 或 `waiting` → buffering  
5. 若 `playing` → playing  
6. 否则 → paused  

同时，进入 error 态会自动关闭 drawer，因为错误层 z-index 高于抽屉，残留的抽屉会成为“看得见但点不动”的死面板。

**小节来源**
- [usePlayerChrome.ts:230-270](file://src/composables/usePlayerChrome.ts#L230-L270)
- [playerChrome.spec.ts:182-230](file://tests/composables/playerChrome.spec.ts#L182-L230)

### openDrawer 抽屉协议
- 错误态不接受打开：调用后立即返回。
- 同一页签再次点击即收起。
- 切换到其他页签时保持打开并更新 tab。
- 抽屉容器替代原来的四个底部表单，成为单容器多页签。

**小节来源**
- [usePlayerChrome.ts:91-110](file://src/composables/usePlayerChrome.ts#L91-L110)
- [playerChrome.spec.ts:201-220](file://tests/composables/playerChrome.spec.ts#L201-L220)

### 手势帮助策略
- `gestureHelpEnabled` 基于 `!player.playing`：播放中的长按交给倍速手势。
- `maybeShowGestureHelp` 走 `canShowGestureHelp` 和 `markGestureHelpShown`，用于长按自动触达。
- `showGestureHelp` 从菜单呼出时无条件显示，不因冷却拒绝。
- `closeGestureHelp` 显式关闭，并由锁屏自动调用。

**小节来源**
- [usePlayerChrome.ts:111-139](file://src/composables/usePlayerChrome.ts#L111-L139)
- [playerChrome.spec.ts:232-270](file://tests/composables/playerChrome.spec.ts#L232-L270)

### 横竖屏沉浸与屏幕锁
- 沉浸态直接映射 `player.fullscreen`。
- 切换锁屏时：关闭手势帮助、关闭抽屉、隐藏控制条、移出信息区焦点、弹出 info 提示。
- 退出全屏时：如果仍为锁屏状态，自动解锁并恢复控制条可见性。
- `chromeVisible` = `controlsVisible && !screenLocked`，这是唯一被 `data-chrome` 和控制器共同认的可见性条件。
- 退出全屏时也会收起 `audioTrack` 与 `subtitleTrack`，防止沉浸式轨道菜单残留在竖屏。

```mermaid
stateDiagram-v2
  [*] --> Unlocked
  Unlocked --> Locked : "toggleScreenLock(true)"
  Locked --> Unlocked : "toggleScreenLock(false)"
  Locked --> Unlocked : "退出全屏"
```

**图示来源**
- [usePlayerChrome.ts:272-320](file://src/composables/usePlayerChrome.ts#L272-L320)
- [playerChrome.spec.ts:201-330](file://tests/composables/playerChrome.spec.ts#L201-L330)

**小节来源**
- [usePlayerChrome.ts:230-320](file://src/composables/usePlayerChrome.ts#L230-L320)
- [playerChrome.spec.ts:201-330](file://tests/composables/playerChrome.spec.ts#L201-L330)

### 进度条胶片预览生命周期
- `onSeekPreview(sec)`：准备 thumbnails、临时 patch 当前时间、取 `frameAt`；取不到帧时不替换 URL，保留旧图避免黑屏。
- `onSeekCommit(sec)`：真正执行 `deps.seek`，若无预览帧则不留下定时器；若有则最多保留 1.2s。
- `player.currentTime` 回到目标 ±2s 时提前撤销预览帧。
- `seekCells` 复用 `useSeekThumbnails.count`：在线源无帧时给 0，避免绘制假刻度。

```mermaid
flowchart TD
  S["onSeekPreview(sec)"] --> T["prepare + currentTime=sec"]
  T --> U{"frameAt(sec) 能取到图？"}
  U -- 是 --> V["更新 seekPreviewUrl"]
  U -- 否 --> W["保持原图层"]
  X["onSeekCommit(sec)"] --> Y{"是否有预览图？"}
  Y -- 否 --> Z["仅执行 deps.seek"]
  Y -- 是 --> AA["设定 previewHoldSec + setTimeout(1200ms)"]
  BB["currentTime 变化"] --> CC{"|t-target| ≤ 2？"}
  CC -- 是 --> DD["clearSeekPreview"]
  CC -- 否 --> EE["保留预览"]
```

**图示来源**
- [usePlayerChrome.ts:201-229](file://src/composables/usePlayerChrome.ts#L201-L229)
- [playerChrome.spec.ts:272-401](file://tests/composables/playerChrome.spec.ts#L272-L401)

**小节来源**
- [usePlayerChrome.ts:201-229](file://src/composables/usePlayerChrome.ts#L201-L229)
- [playerChrome.spec.ts:272-401](file://tests/composables/playerChrome.spec.ts#L272-L401)

## 依赖与契约关系

### 被 PlayerView 注入的接口
| 提供方 | 调用方 | 被注入接口 |
|---|---|---|
| `PlayerView` | `useDanmakuPanel` | identity / pageLoading / stageOf / currentTime / duration / playing / waiting / rate / engineIsNative / resizeMode / mediaId / titleOf / seek / pauseAutoHide |
| `PlayerView` | `usePlayerChrome` | loadError / pageLoading / playback / seek / pauseAutoHide / controlsVisible / setControlsVisible |
| `useDanmakuPanel` | `settingsStore` | 读取并整体回写 DanmakuSettings |
| `useDanmakuPanel` | `DanmakuOverlay` | 新建、attach、detach、load、setSettings、tick |
| `useDanmakuPanel` | `danmakuService` | match / dedupe / importLocalXml / rematch |
| `usePlayerChrome` | `playerStore` | fullscreen / playing / error / waiting / currentTime 等 |
| `usePlayerChrome` | `uiStore` | toast |
| `usePlayerChrome` | `useSeekThumbnails` | prepare / frameAt / count / slots |

```mermaid
graph LR
  subgraph "视图装配层"
    PV["PlayerView"]
  end
  subgraph "组合件"
    UDP["useDanmakuPanel"]
    UPC["usePlayerChrome"]
  end
  subgraph "运行时基础设施"
    SS["settingsStore"]
    PS["playerStore"]
    UI["uiStore"]
    DO["DanmakuOverlay"]
    DMS["danmakuService"]
    USK["useSeekThumbnails"]
  end

  PV --> UDP
  PV --> UPC
  UDP --> SS
  UDP --> DO
  UDP --> DMS
  UPC --> PS
  UPC --> UI
  UPC --> USK
```

**图示来源**
- [useDanmakuPanel.ts:61-119](file://src/composables/useDanmakuPanel.ts#L61-L119)
- [usePlayerChrome.ts:51-76](file://src/composables/usePlayerChrome.ts#L51-L76)

**小节来源**
- [useDanmakuPanel.ts:61-119](file://src/composables/useDanmakuPanel.ts#L61-L119)
- [usePlayerChrome.ts:51-76](file://src/composables/usePlayerChrome.ts#L51-L76)

## 性能与可维护性

### 性能特征
| 机制 | 目的 | 复杂度/代价 |
|---|---|---|
| `inFlight` Map 去重 | 防止同集挂载与切集双重拉起同一份弹幕 | O(1) 查找与删除 |
| `shallowRef(DanmakuOverlay)` | 组件层面只关注挂载状态，不深比较 overlay 对象 | 减少不必要的 Vue 重渲染 |
| `requestAnimationFrame` 合并 tick | 一帧多次时间更新只触发一次 overlay.tick | 降低高频 watch 开销 |
| 复用 `useDanmakuContrast` 采样通道出节奏带 | 避免第二条视频帧采集成本 | O(1) 附加采样回调 |
| 九面板统一 watch | 一处登记一处生效，减少重复逻辑 | 每次任一面板变化调用一次 `some(Boolean)` |
| 胶片预览 1.2s 超时 + ±2s 早撤 | 避免长时间遮挡画面或悬挂定时器 | clearTimeout/O(1) |

**小节来源**
- [useDanmakuPanel.ts:336-359](file://src/composables/useDanmakuPanel.ts#L336-L359)
- [useDanmakuPanel.ts:550-569](file://src/composables/useDanmakuPanel.ts#L550-L569)
- [usePlayerChrome.ts:121-141](file://src/composables/usePlayerChrome.ts#L121-L141)
- [usePlayerChrome.ts:201-229](file://src/composables/usePlayerChrome.ts#L201-L229)

### 可维护性要点
- 新增弹窗类面板必须加入 usePlayerChrome 的统一 watch 数组，否则会导致控制条过早收起。
- 弹幕提示语集中来自 DANMAKU_MISS_GUIDANCE，不应在模板再拼装第二套解释。
- DanmakuLoadOutcome 五端语义是业务文案入口，修改缺失语义时必须同步补充 chip reading 和 announce。
- 屏幕锁相关操作必须由 `toggleScreenLock` 统一执行，不能拆散成多处 set。

**小节来源**
- [usePlayerChrome.ts:111-141](file://src/composables/usePlayerChrome.ts#L111-L141)
- [usePlayerChrome.ts:272-320](file://src/composables/usePlayerChrome.ts#L272-L320)

## 故障排查指南

| 症状 | 可能原因 | 检查点 |
|---|---|---|
| 弹幕不显示且没有任何提示 | 画面区域还未挂载，或者 stageRef 先到而 danmakuReady 未到 | 查看 `not-mounted` 结局与 ensureDanmakuOverlay |
| 同一集发起两次弹幕匹配 | 挂载与切集落入同一批 watcher | 检查 `inFlight` 是否仍在、是否被误清 |
| 导入本地 XML 后仍看不到弹幕 | 导入成功后未触发 rematch 或未打开弹幕开关 | 检查 importLocalDanmaku 路径 |
| 重匹配无效 | 在途链路没有被清空或 fetcher 仍然走默认 match | 确认调用的是 rematch 分支 |
| 面板开着但控制条消失 | 面板未加入 nine-panel register | 核对 playerChrome watch 依赖数组 |
| 锁屏后还能换集 | 忘记关 drawer 或直接在模板里改可见性 | 必须使用 toggleScreenLock |
| 胶片预览一直不消失 | 引擎没有回到 ±2s 范围，也没有到达 1.2s 超时 | 检查 onSeekCommit 与 currentTime watch |
| 错误层下抽屉可见但打不开 | 错误层 z-index 高，抽屉按钮被压住但仍为 open | chromeState===error 时应阻止 openDrawer 并已自动关闭 |

**小节来源**
- [useDanmakuPanel.ts:230-256](file://src/composables/useDanmakuPanel.ts#L230-L256)
- [useDanmakuPanel.ts:360-470](file://src/composables/useDanmakuPanel.ts#L360-L470)
- [usePlayerChrome.ts:111-141](file://src/composables/usePlayerChrome.ts#L111-L141)
- [usePlayerChrome.ts:230-320](file://src/composables/usePlayerChrome.ts#L230-L320)

## 结论
`useDanmakuPanel` 把“弹幕可用性与五种失败语义”提升到组合件层级，解决了以前散落视图内的提示判断、挂载竞态与切集重复匹配问题；`usePlayerChrome` 把播放器 HUD 外壳收敛为一份可控状态机，统一管理九个浮层、very-state 判断、抽屉、手势帮助、横竖屏沉浸与屏幕锁，并通过 `useSeekThumbnails` 稳定实现进度条胶片预览。两者都以 getter 依赖模式对接 PlayerView，既解耦又不复制播放器主状态，是本次第二批拆分的关键基础。