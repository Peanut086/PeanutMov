# Service、Store 与事件总线扩展点

<cite>
**本文引用文件**   
- [src/main.ts](file://src/main.ts)
- [src/stores/bootstrap.ts](file://src/stores/bootstrap.ts)
- [src/services/events.ts](file://src/services/events.ts)
- [src/composables/useEventSubscriptions.ts](file://src/composables/useEventSubscriptions.ts)
- [src/views/HomeView.vue](file://src/views/HomeView.vue)
- [src/stores/settingsStore.ts](file://src/stores/settingsStore.ts)
- [src/services/settingsService.ts](file://src/services/settingsService.ts)
- [src/App.vue](file://src/App.vue)
</cite>

## 目录
1. [引言](#引言)
2. [分层架构总览](#分层架构总览)
3. [服务、状态与视图职责边界](#服务状态与视图职责边界)
4. [通过启动装配层注入扩展](#通过启动装配层注入扩展)
5. [应用级事件总线规范](#应用级事件总线规范)
6. [新增业务服务的标准步骤](#新增业务服务的标准步骤)
7. [示例：设置偏好变更的联动流程](#示例设置偏好变更的联动流程)
8. [平台与稳定性约束](#平台与稳定性约束)
9. [性能考量](#性能考量)
10. [常见问题排查](#常见问题排查)
11. [总结](#总结)

## 引言
本文件面向 PeanutMov 中 Service、Pinia Store 与事件总线三类扩展点，目标是明确如何在 **不破坏 SCF（Service / Component / Feature）分层** 的前提下接入新能力。重点包括：

- `bootstrap.ts` 是 `main.ts` 与业务服务之间的唯一装配入口，避免入口文件直接 import 服务实现。
- UI 只读 Pinia Store；写逻辑进入 service，service 通过 Pinia 读取状态并通过事件总线广播结果。
- `events.ts` 提供的 `appEvents` 支持类型化的事件命名、参数结构与幂等处理器。
- `useEventSubscriptions` 把订阅收集与释放收敛到组件作用域，配合 AppEventRegistrar 限制可注册事件集合。
- Android 生命周期、离线状态、网络故障和存储写入都需要被显式处理，不能假设本地操作总是成功。

## 分层架构总览
PeanutMov 的前端分层可理解为：

```mermaid
flowchart TB
  subgraph "视图层"
    Views["Vue 视图组件<br/>SettingsView / PlayerView / HomeView"]
  end

  subgraph "状态层"
    Stores["Pinia Store<br/>settingsStore / sourceStore / ..."]
  end

  subgraph "业务与服务层"
    Services["业务 Service<br/>settingsService / downloadService / ..."]
  end

  subgraph "数据与原生层"
    DB["IndexedDB Repository<br/>kvRepo / mediaRepo / ..."]
    Native["Capacitor 原生插件<br/>appLifecycle / fs / network / ..."]
  end

  Events["事件总线<br/>appEvents"]
  Subscriptions["useEventSubscriptions"]

  Views --> Stores
  Stores --> Services
  Services --> DB
  Services --> Native
  Views -.-> Subscriptions
  Subscriptions --> Events
  Services --> Events
  Events --> Views
```

### 关键原则
- **视图不直接操作数据库或原生插件**：它们调用 Store 暴露的响应式属性和动作方法。
- **Store 不直接持有复杂领域逻辑**：它负责渲染友好的状态、订阅事件、触发 service 并提供副作用清理。
- **Service 是副作用入口**：读取持久化数据、调用原生能力、发出全局事件。
- **事件总线用于跨模块广播“已经发生的结果”**，而不是封装完整的业务流程。
- **`main.ts` 只依赖 `stores/bootstrap.ts`**，把 service 实例化和启动钩子下沉到 bootstrap 层。

**分节来源**
- [src/main.ts:18-96](file://src/main.ts#L18-L96)
- [src/stores/bootstrap.ts:1-64](file://src/stores/bootstrap.ts#L1-L64)

## 服务、状态与视图职责边界

### Store 的职责
Pinia Store 是视图的单一事实来源，核心职责包括：

| 维度 | Store 应该做什么 | 不应做什么 |
| --- | --- | --- |
| 状态 | 持有最小必要数据，如 settings、history、download 列表、播放控制状态 | 不做重合并、校验、迁移等数据库逻辑 |
| 副作用 | 在初始化时触发加载；在卸载时取消事件订阅 | 直接读写 IndexedDB 或调用底层原生 API |
| 错误态 | 把服务层异常转换为轻量 UI 错误形状并标记 ready/error | 向视图抛出未处理异常 |
| 交互 | 提供 update、load、reset、$dispose 等方法 | 在计算属性里执行异步 I/O |
| 事件 | 订阅 application 级事件，并刷新本地缓存状态 | 自行维护复杂的状态同步契约 |

`settingsStore` 体现了该模式：

- 持有 `settings`、`ready`、`error`。
- `load()` 调用 `settingsService.get()`，成功后启用 `settings:changed` 监听。
- `update` 走 service 持久化，`updateNonBlocking` 对失败路径广播 toast。
- `$dispose()` 统一取消事件订阅。

**分节来源**
- [src/stores/settingsStore.ts:1-159](file://src/stores/settingsStore.ts#L1-L159)

### Service 的职责
Service 是领域逻辑和副作用的统一入口，应关注：

- **状态读取**：如果需要当前配置，从 Pinia store 读取，而不是直接构造状态。
- **持久化**：集中通过 repository 访问 IndexedDB，保证事务顺序、迁移、默认值和校验。
- **事件广播**：在状态变更后 emit 语义明确的业务事件，例如 `settings:changed`。
- **幂等性**：重试不会复制写入重复数据；多次 reset 或 restore 应可安全再执行。
- **错误收敛**：向上层抛出结构化错误，同时为 UI 提供降级行为。

以 settingsService 为例：

- `get()` 返回经过 sanitize 和 schema 版本修正后的设置。
- `update()` 使用写队列串行合并、落库并发修改。
- 写成功后通过 `appEvents.emit('settings:changed', { patch })` 广播。
- 对废弃字段做 prune，对越界值回落默认值。

**分节来源**
- [src/services/settingsService.ts:273-333](file://src/services/settingsService.ts#L273-L333)
- [src/services/settingsService.ts:335-358](file://src/services/settingsService.ts#L335-L358)

### 视图的职责
视图只做三件事：

1. 从 store 读取响应式数据。
2. 调用 store 暴露的动作方法。
3. 根据 event 展示反馈，但不在视图中保存核心业务状态。

`App.vue` 通过 `useSettingsStore()` 在根层加载设置并驱动主题，是一个“消费 store”的典型入口：视图只读 `settings.ready`、`settings.settings`，而不直接调 `settingsService.get()`。

**分节来源**
- [src/App.vue:1-30](file://src/App.vue#L1-L30)
- [src/App.vue:146-170](file://src/App.vue#L146-L170)

## 通过启动装配层注入扩展

### `main.ts` 的分层约束
`main.ts` 作为应用入口（SCF 中的 UI 侧装配层），明确要求：

- 先安装 console 捕获和日志恢复。
- 注册 Pinia。
- 通过 `@/stores/bootstrap` 暴露的函数完成所有服务装配。
- **不得直接 import `@/services/*`**，否则会把具体 service 实现耦合进入口文件，破坏分层和白名单约束。

当前入口导入了以下启动能力：

| 函数 | 作用 | 是否 await |
| --- | --- | --- |
| `bindAppToasts()` | 桥接 `toast`、`local:missing` 到 uiStore | 否 |
| `initSettings()` | 预热设置读取，失败不阻塞 | 是 |
| `initLineHealth()` | 线路健康记忆初始化 | 并行，失败不阻塞 |
| `ensureDemoData()` | 幂等种子数据 | 并行，失败不阻塞 |
| `initDownloads()` | 下载队列、僵尸任务、生命周期接线 | 后续 fire-and-forget |
| `initDoubanRuntime()` | 豆瓣源播放运行时装配 | 否 |
| `initSubscriptionAutoRefresh()` | 订阅自动刷新 | 否 |
| `initSpiderWarmup()` | 爬虫源批量预热 | 否 |
| `initCacheSweep()` | 弹幕/EPG 缓存清扫 | 否 |
| `initSessionRestore(router)` | 冷启动恢复上次播放位置 | 必须在路由挂载前 await |

**分节来源**
- [src/main.ts:18-96](file://src/main.ts#L18-L96)

### `bootstrap.ts` 的设计意图
`bootstrap.ts` 是“取实现 + 注入”的汇聚点，它承担：

- 暴露 router 合规门禁。
- 定义各启动阶段的 init 函数。
- 组合外部依赖（settings、seed、download、library、session 等）。
- 将数据层事件桥接到 UI Toast。
- 对外只导出纯函数，保持 `main.ts` 干净且可测试。

```mermaid
sequenceDiagram
  participant M as "main.ts"
  participant B as "stores/bootstrap.ts"
  participant S as "业务 service"
  participant E as "event bus"
  participant P as "Pinia store"

  M->>B: 调用 initSettings()
  B->>S: settingsService.get()
  S-->>B: 已加载设置

  M->>B: 调用 bindAppToasts()
  B->>E: 订阅 toast/local:missing
  B->>P: 通过 useUiStore() 写入通知

  Note over B,S: bootstrap 是唯一允许直接导入 service 的 UI 装配层
```

**图表来源**
- [src/main.ts:26-96](file://src/main.ts#L26-L96)
- [src/stores/bootstrap.ts:31-64](file://src/stores/bootstrap.ts#L31-L64)
- [src/stores/bootstrap.ts:134-200](file://src/stores/bootstrap.ts#L134-L200)

**分节来源**
- [src/stores/bootstrap.ts:1-28](file://src/stores/bootstrap.ts#L1-L28)
- [src/stores/bootstrap.ts:31-64](file://src/stores/bootstrap.ts#L31-L64)
- [src/stores/bootstrap.ts:66-200](file://src/stores/bootstrap.ts#L66-L200)

## 应用级事件总线规范

### `appEvents` 的类型模型
`events.ts` 提供了一个轻量、类型化的事件总线，核心类型为：

- `AppEventMap`：以事件名为键，payload 对象为值的映射。
- `AppEventName`：所有有效事件名的联合类型。
- `EventBus`：内部类提供 `on`、`off`、`emit`、`clear`。
- `appEvents`：唯一的单例总线实例。

当前定义的事件包括：

| 事件名 | payload | 说明 |
| --- | --- | --- |
| `sources:changed` | `{ reason }` | 源清单创建/更新/移除/启用/重排/默认/导入/恢复 |
| `sources:health` | `{ sourceId, health }` | 单个源的测速健康结果 |
| `sources:healthProgress` | `{ done, total }` | 批量测速进度 |
| `library:changed` | `{ sourceId }` | 媒体库变化 |
| `live:changed` | `{ reason }` | 直播域数据变化，含 import/restore |
| `history:changed` | `{ id }` | 观看历史变化 |
| `favorites:changed` | `{ id }` | 收藏变化 |
| `downloads:changed` | `{ id }` | 下载项变化 |
| `local:missing` | `{ taskId, mediaId, episodeId, text }` | 已下载任务本地文件缺失 |
| `settings:changed` | `{ patch }` | 设置变更，patch 为变更记录 |
| `toast` | `{ text, type }` | 通用轻提示 |
| `play:stage` | `{ stage, detail? }` | 播放链路阶段上报 |
| `offline:optimize` | `OfflineOptimizeSnapshot` | 离线 `.ts` 转封装进度 |
| `cleanup:auto` | `{ removed, freedBytes }` | 清理轮结束后刷新列表与撤销入口 |

**分节来源**
- [src/services/events.ts:1-83](file://src/services/events.ts#L1-L83)

### 订阅与发布规则

#### 命名约定
- 使用小写字母、冒号分隔领域和操作，例如 `settings:changed`、`downloads:changed`。
- 冒号左边是资源名称，右边是变更原因。
- 特殊事件如 `toast`、`play:stage`、`offline:optimize`、`cleanup:auto` 属于应用层基础能力。

#### 参数结构
- payload 必须是一个稳定对象，避免空对象承载无意义信息。
- 需要携带上下文的数据（例如 `taskId`、`mediaId`、`episodeId`）应放在同一 payload 中，便于消费者区分。
- 不需要向 DOM 传复杂引用，避免事件处理器持有视图节点。

#### 幂等要求
- 同一个事件的多次派发不应导致重复写入或 UI 错乱。
- Store 应在收到 `settings:changed` 后重新从 service 拉取最新设置，而不是信任旧快照再次合并。
- handler 抛异常会被 try/catch 捕获并记录日志，不影响其他订阅者继续接收。

### 统一订阅 composable：useEventSubscriptions
`useEventSubscriptions(register)` 用于**替代在每个视图中手工维护 unsubscribers 的模式**。它的行为约定如下：

1. **接收一个注册函数**，形参为 `on`。
2. **内部收集 `appEvents.on` 返回的取消函数**，保存在局部数组中。
3. **把 `register` 与 `on` 立即调用**，让订阅在 setup 阶段生效。
4. **在 `onBeforeUnmount` 中批量释放**，按入栈顺序逐个调用每个取消函数。

因此，典型用法是把所有 `on(event, handler)` 放入一个闭包中交给 `useEventSubscriptions`，不再声明 `let unsubscribe`，也不再编写独立的 unmount 钩子。

```typescript
useEventSubscriptions((on) => {
  on('downloads:changed', () => { isDirty = true; });
  on('favorites:changed', () => { isDirty = true; });
  on('history:changed', () => { isDirty = true; });
});
```

这一模式的收益：

- **不会泄漏订阅**：每次组件销毁都会释放对应回调，即使某个处理器抛出异常也不影响其他订阅的清理。
- **事件名受类型约束**：`on` 的参数类型为 `AppEventName`，拼错事件名会在编译期报错。
- **handler 参数带类型**：`AppEventMap[K]` 让 payload 形状自动推导，无需手写接口。
- **首次加载即可建立订阅**：由于 `register(on)` 立即执行，订阅早于组件渲染完成，能覆盖服务端提前 emit 的历史事件（前提是 Store 本身在首次加载后再发一次完整状态）。

#### AppEventRegistrar 暴露的类型化接口
`useEventSubscriptions` 导出 `AppEventRegistrar`，即：

```ts
export type AppEventRegistrar = <K extends AppEventName>(
  event: K,
  handler: (payload: AppEventMap[K]) => void,
) => () => void;
```

该类型把 `event` 限制为 `AppEventName`，并把 `payload` 固定为 `AppEventMap[K]`，形成「事件名 → 载荷」一一对应的契约。使用方式有两种等价形态：

- **内联形式**：直接在组件中 `useEventSubscriptions((on) => {...})`，由 TypeScript 推导出 `on` 的实际签名。
- **外部注册函数形式**：把回调抽成具名函数后传入，仍受 `AppEventRegistrar` 约束，适合跨文件或共享的场景。

`HomeView` 是第一个消费者：它以事件驱动的方式把 `downloads:changed`、`favorites:changed`、`history:changed` 三个事件归并为 `isDirty` 标志，由 KeepAlive 下的 `onActivated` 触发的 `load()` 统一重新读取全部数据，从而避免在事件回调中执行昂贵 I/O。

**分节来源**
- [src/composables/useEventSubscriptions.ts:1-35](file://src/composables/useEventSubscriptions.ts#L1-L35)
- [src/views/HomeView.vue:184-191](file://src/views/HomeView.vue#L184-L191)
- [src/views/HomeView.vue:193-215](file://src/views/HomeView.vue#L193-L215)

#### 何时仍然手写 appEvents.on
`useEventSubscriptions` 适用于**整个组件作用域的生命周期订阅**。若存在以下场景，可退回到直接使用 `appEvents.on`：

- 在 Store 的 `$dispose` 中手动取消某条订阅，且需要把取消函数传给上层。
- 条件订阅：只有满足某些状态才注册，且需要在状态回滚时单独注销。
- 单元测试中需要精确断言 `on/off/emit/clear` 的行为。

无论采用哪种方式，都必须保证取消，避免出现「组件销毁后还在触发 store 刷新」。

### 事件发射与处理器行为
事件发射对每个订阅者按 `Set` 副本逐一执行：

- 处理器应尽量轻量。
- 持有大量 DOM 节点或闭包会拖慢广播路径。
- Store 订阅刷新建议通过 Pinia 的 computed 和惰性更新机制，而不是立即触发昂贵重建。
- 任一处理器抛出的异常会被 `logger.warn` 记录，其余订阅者照常运行。

**分节来源**
- [src/services/events.ts:53-71](file://src/services/events.ts#L53-L71)

### 时序图
```mermaid
flowchart TD
  Start["业务操作提交"] --> Persist["写入持久化层"]
  Persist --> Success{"持久化成功？"}
  Success -- "否" --> ErrorPath["向调用方抛出结构化错误"]
  Success -- "是" --> Emit["appEvents.emit(业务事件)"]
  Emit --> Handlers["各 Store / View 订阅回调"]
  Handlers --> Update["更新本地状态或显示反馈"]
```

**图表来源**
- [src/services/events.ts:43-64](file://src/services/events.ts#L43-L64)
- [src/stores/settingsStore.ts:71-96](file://src/stores/settingsStore.ts#L71-L96)

**分节来源**
- [src/services/events.ts:1-42](file://src/services/events.ts#L1-L42)
- [src/services/events.ts:65-85](file://src/services/events.ts#L65-L85)

## 新增业务服务的标准步骤

下面以“为某个功能新增一个 service + store + 事件联动”的最小流程为例：

1. **定义类型**  
   在 `src/types/index.ts` 或对应类型文件中声明领域模型，不要只在 service 内联隐式类型。

2. **创建 Service**  
   新建 `src/services/yourFeatureService.ts`，实现状态读取、写入、校验、默认值和处理异常。

3. **在 service 中广播事件**  
   若变更可能影响多个页面，调用 `appEvents.emit`，并在 `AppEventMap` 中声明事件名和 payload。

4. **通过 bootstrap 初始化（可选）**  
   如果服务需要在启动时预热，添加一个像 `initYourFeature()` 的函数，并由 `main.ts` 调用。

5. **创建 Pinia Store**  
   在 `src/stores/yourFeatureStore.ts` 中暴露 state、computed、actions 和 $dispose。Store 读取 state 并调用 service。

6. **在服务中消费 store 状态（如有需要）**  
   使用 Pinia 的 `useXxxStore()` 读取当前应用状态，不要在 service 中构造状态。

7. **在视图中消费**  
   视图只访问 store 的响应式字段，或使用 `useEventSubscriptions((on) => {...})` 订阅相关事件做轻量反馈。

8. **编写测试**  
   用现有的 `tests/unit` 和 `tests/services` 风格覆盖初始化、幂等、异常和事件回调。

### 类型 → Service → Store → Bootstrap → 视图

```mermaid
flowchart LR
  Types["类型定义<br/>AppSettings / YourFeatureType"] --> Service["yourFeatureService"]
  Service --> Event["appEvents"]
  Service --> Store["yourFeatureStore"]
  Store --> View["设置/功能视图"]
  Registrar["AppEventRegistrar<br/>useEventSubscriptions"] --> View
  Bootstrap["stores/bootstrap.ts"] --> Service
  Main["src/main.ts"] --> Bootstrap
```

**图表来源**
- [src/main.ts:26-96](file://src/main.ts#L26-L96)
- [src/stores/bootstrap.ts:1-28](file://src/stores/bootstrap.ts#L1-L28)
- [src/services/events.ts:10-40](file://src/services/events.ts#L10-L40)
- [src/composables/useEventSubscriptions.ts:12-17](file://src/composables/useEventSubscriptions.ts#L12-L17)

**分节来源**
- [src/services/events.ts:10-40](file://src/services/events.ts#L10-L40)
- [src/stores/settingsStore.ts:39-159](file://src/stores/settingsStore.ts#L39-L159)
- [src/services/settingsService.ts:273-358](file://src/services/settingsService.ts#L273-L358)

## 示例：设置偏好变更的联动流程

场景：用户在设置页新增一项偏好开关。这个例子沿用现有 settings 的三层结构，但说明新增字段时应如何扩展。

### 涉及文件
- 类型：`AppSettings`（由现有 types 决定）
- Service：`settingsService`
- Store：`settingsStore`
- 事件：`settings:changed`
- 视图：`SettingsView`
- 入口：`bootstrap.ts`、`main.ts`

### 步骤

#### 1. 扩展类型
在 AppSettings 中添加新字段，并为默认值和清洗逻辑提供 fallback。

- 默认值放在 `defaultSettings()` 中，确保新用户不会拿到 undefined。
- 校验逻辑放在 sanitize 中，防止脏配置崩溃 UI。

#### 2. 更新 Service
- 让 `update()` 接受新字段。
- 让 `sanitize()` 对该字段做合法值回归。
- 在更新成功后仍保持 emit `settings:changed`。

#### 3. 初始化 Store
如果新字段只在设置加载后有意义，无需额外初始化；`settingsStore.load()` 已经会通过 service 读取全量设置。

如果该功能还需要后台调度器，可以像备份调度器一样在 Store 中按需动态导入，避免循环依赖。

#### 4. 视图中消费
- 直接绑定 store 的新字段。
- 如果是强一致性操作，await store.update；如果是非阻塞操作，优先使用 store.updateNonBlocking，并由 toast 通道提示失败。

#### 5. Bootstrap 与主入口
一般不需要修改 bootstrap 或 main.ts；只有当你新增的是独立于设置的启动期服务时才需要加入。

### 流程图

```mermaid
sequenceDiagram
  participant V as "SettingsView"
  participant S as "settingsStore"
  participant SVC as "settingsService"
  participant DB as "kvRepo"
  participant BUS as "appEvents"
  participant VIEW as "其他视图"

  V->>S: update(patch{ newPreference })
  S->>SVC: update(patch)
  SVC->>DB: 序列化+落盘
  DB-->>SVC: 成功
  SVC->>BUS: emit('settings:changed',{ patch })
  BUS-->>S: 触发 settings:changed 监听
  S->>SVC: reload/get()
  SVC-->>S: 最新设置
  BUS-->>VIEW: 其他页面重新渲染
```

**图表来源**
- [src/stores/settingsStore.ts:60-123](file://src/stores/settingsStore.ts#L60-L123)
- [src/services/settingsService.ts:335-358](file://src/services/settingsService.ts#L335-L358)
- [src/services/events.ts:26-40](file://src/services/events.ts#L26-L40)

### 为什么不走“视图直接通知其它视图”
- 视图之间共享状态应通过 Pinia Store。
- 跨组件、跨模块、异步最终结果的广播才应走事件总线。
- 这样能保持单向数据流：service → event store → view。

**分节来源**
- [src/stores/settingsStore.ts:1-159](file://src/stores/settingsStore.ts#L1-L159)
- [src/services/settingsService.ts:335-358](file://src/services/settingsService.ts#L335-L358)
- [src/views/SettingsView.vue:36-93](file://src/views/SettingsView.vue#L36-L93)

## 平台与稳定性约束

### Android 应用生命周期
下载生命周期已经在 `bootstrap.initDownloads()` 中对接：

- 进入后台：暂停“下载中”任务并保留进度。
- 回到前台：根据设置决定是否自动恢复。
- 离线跳过，联网后再恢复。

其他后台任务也遵循类似模式：仅在回前台触发补操作，避免进后台就频繁唤醒系统资源。

**分节来源**
- [src/stores/bootstrap.ts:87-116](file://src/stores/bootstrap.ts#L87-L116)

### 离线状态
- `uiStore.isOffline` 由网络状态组合计算。
- 部分初始化（如下载）在离线时跳过，在线后再继续。
- Store 应优先显示“加载中/不可用”状态，而不是无限重试。

**分节来源**
- [src/App.vue:18-28](file://src/App.vue#L18-L28)

### 网络故障
- Service 层应捕获网络异常并返回结构化错误。
- Store 捕获后填充 `error` 和 `ready = false`。
- UI 通过错误态提示，而不是让整个应用闪退。

### 存储失败
settingsService 使用 writeQueue 把所有设置写入串行化：

- 避免两次并发读取同一份 current 后被后者覆盖。
- 即使某次写入失败，writeQueue 也会 swallow 失败，不被一次错误永久卡住。
- Store 的 `updateNonBlocking` 会将失败转为 toast 和本地 error 状态。

**分节来源**
- [src/services/settingsService.ts:322-333](file://src/services/settingsService.ts#L322-L333)
- [src/stores/settingsStore.ts:109-123](file://src/stores/settingsStore.ts#L109-L123)

## 性能考量

### 启动阶段
- `Promise.all([initLineHealth(), ensureDemoData()])` 减少一次索引数据库往返。
- `initDownloads()` 内部检查会扫描全表并 stat 本地文件，因此改为 fire-and-forget，避免首屏卡顿。
- 缓存清扫、订阅刷新、爬虫预热均不阻塞主引导流程。

**分节来源**
- [src/main.ts:58-93](file://src/main.ts#L58-L93)

### 写入节流
settingsService 的写队列本质是把高并发设置更新归并为有序事务，适合如下高频场景：

- 搜索历史去重追加。
- 播放器退出时同时写入音量和进度。
- UI 快速切换主题时的连续 set 调用。

但注意：

- writeQueue 只在 settingsService 内部串行化写，不是全局锁。
- 对于大文档或复杂写入，应尽量减少每次合并的字段数量。
- 对批量场景应考虑在 service 层做一次性合并，而非反复逐条 emit。

**分节来源**
- [src/services/settingsService.ts:322-333](file://src/services/settingsService.ts#L322-L333)

### 事件处理的开销
事件发射对每个订阅者按数组拷贝逐一执行：

- 处理器应尽量轻量。
- 持有大量 DOM 节点或闭包会拖慢广播路径。
- Store 订阅刷新建议通过 Pinia 的 computed 和惰性更新机制，而不是立即触发昂贵重建。
- 推荐把事件仅用来置位 flag（如 `isDirty`），真正的数据刷新集中在 `load()` 中批量执行，参考 `HomeView` 的做法。

**分节来源**
- [src/services/events.ts:53-71](file://src/services/events.ts#L53-L71)
- [src/views/HomeView.vue:184-215](file://src/views/HomeView.vue#L184-L215)

## 常见问题排查

### 问题一：循环导入
**现象**：service A 需要 service B，而 service B 又需要 service A；或者 backupScheduler 反向引用 settingsService。

**诊断**：
- 检查两个 service 是否有直接 `import`。
- 如果发现反向依赖，考虑抽取公共类型或使用动态导入。

**解决方案**：
- 把真正双向依赖的时序放到 bootstrap 或 Store 的静态初始化点。
- 使用 `import('@/services/x')` 延迟加载，避免编译期形成环。
- settingsStore 中的备份调度器就是这一模式的示范。

**参考路径**
- [src/stores/settingsStore.ts:46-58](file://src/stores/settingsStore.ts#L46-L58)

### 问题二：事件丢失
**现象**：某个页面收到初始状态，但没有收到后续 `xxx:changed`。

**常见原因**：
- 订阅在组件销毁时没有调用返回的取消函数。
- 订阅时机晚于服务端 emit，但服务没有主动同步一次当前状态。
- 多实例或 HMR 下重复订阅导致多次刷新或内存泄漏。

**解决方案**：
- Store 中使用 `let unsubscribe` 保存返回的取消函数，并在 `$dispose` 中调用。
- 初次加载完成后建立订阅。
- 对于不可变快照场景，必要时在 subscribe 后立即同步一次当前状态。
- 若在视图中订阅，改用 `useEventSubscriptions`，避免忘记手动调用取消函数。

**参考路径**
- [src/stores/settingsStore.ts:60-96](file://src/stores/settingsStore.ts#L60-L96)
- [src/stores/settingsStore.ts:147-159](file://src/stores/settingsStore.ts#L147-L159)
- [src/composables/useEventSubscriptions.ts:21-33](file://src/composables/useEventSubscriptions.ts#L21-L33)

### 问题三：异步初始化竞态
**现象**：首页在设置还未就绪时就渲染，出现 null 分支或默认 UI。

**原因**：
- 视图中没有在 settingsStore.ready 上守卫。
- 父组件提前触发了子组件的副作用。
- session restore 或 router 导航发生在设置准备好之前。

**解决方案**：
- 根 App 中优先等待 `settings.load()`。
- 页面内对 `ready`、`error`、`null` 值分别给占位和错误态。
- 必须发生在 router 挂载前的初始化（如 session restore）应严格 await。

**参考路径**
- [src/App.vue:146-170](file://src/App.vue#L146-L170)
- [src/stores/bootstrap.ts:39-53](file://src/stores/bootstrap.ts#L39-L53)

### 问题四：IndexedDB 写入失败导致 store 不一致
**现象**：UI 看起来已更改，但重启后无效，或不同页面看到不同值。

**原因**：
- UI 直接改 store state，而没有走 service 持久化。
- service 的 writeQueue 因异常被中断，后续请求全部卡死。
- 多个 service 各自维护本地缓存但未同步。

**解决方案**：
- 所有写操作必须经 service。
- 保持 writeQueue 对异常免疫。
- Store 收到 `settings:changed` 后重新拉取，而不是就地 merge。
- 对 `updateNonBlocking` 失败路径记录错误状态。

**参考路径**
- [src/services/settingsService.ts:322-333](file://src/services/settingsService.ts#L322-L333)
- [src/stores/settingsStore.ts:98-123](file://src/stores/settingsStore.ts#L98-L123)

### 问题五：在视图中直接调用 service
**现象**：Views/Component 中直接 import settingsService / downloadService。

**规则**：
- 普通视图应消费 store。
- 只有 `stores/bootstrap.ts` 可以在 UI 启动装配层直接引入 service。
- `main.ts` 同样不允许直接 import services。

**例外**：
- 已有白名单注释允许某些 UI 模块直接依赖少数 service，但新增能力不应扩大白名单。

**参考路径**
- [src/main.ts:28-46](file://src/main.ts#L28-L46)
- [src/stores/bootstrap.ts:1-17](file://src/stores/bootstrap.ts#L1-L17)

### 问题六：useEventSubscriptions 的订阅未被释放
**现象**：KeepAlive 来回切换 tab 时，事件回调累积，每次切换都重复执行刷新逻辑。

**原因**：
- 未使用 `useEventSubscriptions`，而是每次渲染都 `appEvents.on`。
- 或在 `useEventSubscriptions` 的外部自行调用 `appEvents.on` 而未收集其返回值。

**解决方案**：
- 统一把 `on(...)` 放入 `useEventSubscriptions((on) => {...})` 参数函数中。
- 不要在注册函数之外额外订阅，如需条件订阅请在闭包内判断。
- 若需要知道某条订阅是否已被释放，请改用 `appEvents.on` 并自行管理生命周期。

**参考路径**
- [src/views/HomeView.vue:184-191](file://src/views/HomeView.vue#L184-L191)
- [src/composables/useEventSubscriptions.ts:19-33](file://src/composables/useEventSubscriptions.ts#L19-L33)

### 问题七：AppEventRegistrar 报类型错误
**现象**：把字符串字面量传给 `on` 时 TS 报错，无法通过编译。

**原因**：
- `AppEventRegistrar` 的参数类型是 `<K extends AppEventName>`，只有 `AppEventMap` 中已声明的事件名才是合法取值。

**解决方案**：
- 在 `AppEventMap` 中补齐目标事件名及其 payload，再在 `on('事件名', handler)` 中引用。
- 若是临时调试用的私有事件，可先在 `AppEventMap` 中补充占位类型，避免破坏全局类型契约。

**参考路径**
- [src/composables/useEventSubscriptions.ts:12-17](file://src/composables/useEventSubscriptions.ts#L12-L17)
- [src/services/events.ts:12-40](file://src/services/events.ts#L12-L40)

## 总结

PeanutMov 的扩展点应始终遵守以下纪律：

1. **Service 负责状态变化与副作用**。它从 store 读取当前应用状态，持久化数据，并通过 `appEvents` 广播结果。
2. **Store 负责向 UI 暴露最小必要状态**。它订阅事件、调用 service、管理生命周期和资源清理。
3. **视图只读 store**。不要在视图中直接写数据源，也不要直接广播全局事件。
4. **`bootstrap.ts` 是唯一服务注入装配层**。新增启动期任务应加函数并挂在 `main.ts` 的启动序列中。
5. **事件是跨模块广播的工具**，不是替代 service 的业务封装。事件名称、payload 必须类型化且幂等。
6. **统一订阅优先使用 `useEventSubscriptions`**。它会接管取消函数的收集与释放，并在 `onBeforeUnmount` 中批量回收。
7. **`AppEventRegistrar` 限定可注册事件集合**，任何新的业务事件都应先在 `AppEventMap` 中声明，以保证类型安全。
8. **Android 生命周期、离线状态和网络/存储错误都必须显式处理**，不能依赖“通常没问题”。
9. **性能优先体现在首屏不阻塞、写入串行化、事件处理器轻量化、事件置位 + 批量刷新的模式和懒加载**。

按这些规则，新增业务能力的代价会集中在 service 和少量 store 代码中，视图仍然保持可读、可测试、可替换。