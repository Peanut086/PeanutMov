## 1. 使用的系统与约定

项目基于 TypeScript/Vue 3，**不引入第三方异常库**，在应用层定义了一套统一的 `AppError` 类型与错误码体系，并通过集中映射表向 UI 层暴露用户可读文案。所有业务与服务模块向上抛出 `AppError`，由调用方负责展示与重试。

核心工件：
- `src/shared/errors.ts`：统一错误类、错误码常量映射、可重试集合、原始异常归一化器。
- `src/types/index.ts`：冻结的 `ErrorCode` 联合类型、`AppErrorShape` JSON 序列化形状、`UnsupportedFormatReason` 子原因枚举。
- `src/services/connectivityError.ts`：连接层失败再分类（断网 vs 在线但节点不可达）。
- `src/shared/sourceFailure.ts`：爬虫/规则脚本侧失败的面向用户的 4 大类 + 15+ 细分归因与动作推荐。

## 2. 关键文件与包

| 路径 | 职责 |
|---|---|
| `src/shared/errors.ts` | 定义 `AppError`、`ERROR_MESSAGES`、`RETRYABLE_CODES`、`httpStatusToErrorCode`、`toAppError` |
| `src/types/index.ts` | 声明 `ErrorCode` union、`AppErrorShape`、`UnsupportedFormatReason`，文档标注「冻结版本 v1.0」 |
| `src/services/connectivityError.ts` | `classifyConnectivityError`：把浏览器抛的 `TypeError('Failed to fetch')` 按 `navigator.onLine` 拆成 `E_NETWORK` / `E_SOURCE_UNAVAILABLE` |
| `src/shared/sourceFailure.ts` | `SourceFailureKind` / `SourceFailureAction` / `SourceFailureGuidance` 三件套；`classifySourceFailure`、`guidanceOf`、`sanitizeSourceMessage` 等 |
| `tests/unit/errors.spec.ts` | AC-60 / AC-39 验收测试：断言 34 个 code 均有非空文案、指定四条映射、鉴权码不可重试、`AppError` 行为等价于 shape |

此外，播放器引擎 (`src/player/*`) 与服务层各模块均以 throw/catch 方式消费该模型，不存在 try-catch-finally 之外的 `throw new Error(...)` —— 业务侧一律先经 `toAppError` 或 `new AppError(code, message?, extra?)`。

## 3. 架构与约定

### 3.1 错误类型三角

```
types/index.ts          ← ErrorCode 联合（只读契约）
src/shared/errors.ts    ← ERROR_MESSAGES + RETRYABLE_CODES + AppError
```

`ErrorCode` 是单向契约：新增码必须先在类型中加分支，否则业务侧构造时即报 TS 编译错误。运行时则靠 `tests/unit/errors.spec.ts` 中的 `ALL_ERROR_CODES` 列表对 `ERROR_MESSAGES` 做完整快照断言，确保二者同步（当前为 34 项）。

### 3.2 分层分类链

任意异常自底向上的转换路径为：

1. **原始异常 → `AppError`**：`toAppError(e, fallbackCode)` 优先保留已有 `AppError`；其次匹配 `AbortError` → `E_ABORTED`、`QuotaExceededError` → `E_STORAGE_QUOTA`；网络 `TypeError` → `E_NETWORK`，其余带 `detail` 回落 `fallbackCode`。
2. **HTTP 状态码 → ErrorCode**：`httpStatusToErrorCode` 把 400/401/403/404/429/5xx 各自对应一个 `E_HTTP_*`，兜底回 `E_UNKNOWN`。
3. **连接层 → 对象**：`classifyConnectivityError` 在连接原语失败时才判断 `isOnline()`，仅当本机实际断网才保留 `E_NETWORK`，否则改写为 `E_SOURCE_UNAVAILABLE`（并带「本机网络正常」提示），从而驱动换线而非查 WiFi。
4. **源侧失败 → 用户指导**：`sourceFailure.ts` 把 `AppErrorShape` 进一步归类为 `source_dead` / `source_busy` / `timeout` / `magnet_link` / `dash_manifest` / `player_capability` / `auth` / `quota_exhausted` / `rate_limited` / `quarantined` …… 给出 `actions`（retry / switch-source / switch-line / external / health-check …）。
5. **UI 渲染**：视图层不直接解析原始 message，而是读取 `shape.code` + `shape.retryable`，并按 actions 数组渲染按钮。

### 3.3 可重试性判定

`RETRYABLE_CODES` 是唯一决策来源（Set）：
```
E_UNKNOWN / E_NETWORK / E_TIMEOUT / E_HTTP_429 / E_HTTP_5XX /
E_PARSE / E_SOURCE_UNAVAILABLE / E_SOURCE_BUSY / E_DECODE
```
- 认证类 (`E_AUTH`, `E_HTTP_401`, `E_HTTP_403`) 和输入类明确不在其中——AC-39 要求这些码不允许自动重试。
- `E_SOURCE_BUSY` 在界面上显示可重试（有计时），但在 `isTransientFailure` 中故意不算瞬态故障，避免二次压原生线程。

### 3.4 `AppErrorShape` 与日志边界

`AppError.toShape()` 输出的是纯数据：`{code, message, detail, retryable, httpStatus}`，以及可选的 `reason`、`retryAfterMs`。像 `cause`（原始异常）和 `meta`（一次 catch 内有效的结构化字段）被显式排除出序列化形状，避免污染落库/上报的数据流。

### 3.5 源失败文案隔离

`sourceFailure.ts` 提供一组面向用户的统一文本常量（`RULE_SCRIPT_MESSAGE`、`SOURCE_INTERNAL_MESSAGE`、`MAGNET_MESSAGE`、`DASH_UNSUPPORTED_MESSAGE`、`SAFE_MODE_MESSAGE`、`QUARANTINE_MESSAGE`、`COOLDOWN_MESSAGE`、`SPIDER_MISMATCH_MESSAGE`、`KEYWORD_IGNORED_MESSAGE` 等），由 JS 规则异常、Java 爬虫 NPE/JSON 解析错误、Jar LinkageError、429 限流、免费额度耗尽等真实线上形态匹配而来，避免把内部堆栈直接泄漏到 UI 明细。

## 4. 约定与约束（描述性与强制性并存）

### 4.1 描述性约定（实践中普遍遵循）

- 业务侧 `throw` 一律 `new AppError(code, message?, extra?)`，不再裸 `throw new Error(...)`，以便 `toAppError` 能拦截包装。
- UI 组件通过 `AppErrorShape.code` 走条件分支渲染提示，而不是解析中文 message。
- 新增错误码需同时更新三段：`ErrorCode` union、`ERROR_MESSAGES`、`RETRYABLE_CODES`，并在 `errors.spec.ts` 的 `ALL_ERROR_CODES` 中加入新项。
- 同一码下出现多种成因时使用 `reason: UnsupportedFormatReason`（如 `E_UNSUPPORTED_FORMAT` 下的 `magnet_link`/`dash_manifest`/`protocol_unsupported`/`player_capability`）替代扩展枚举。
- 连接层失败统一经由 `classifyConnectivityError` 处理后再返回，不直接向外抛 `E_NETWORK`。

### 4.2 强约束（由代码/测试强制保证）

- **RFC 规范级**：`src/shared/errors.ts` 顶部注释写明“统一错误模型（SCF 冻结，PKG-B 只读）”，并把规则指向“技术方案第 13 章”。这意味着错误模型是一个跨进程的 Service Contract File (SCF)，禁止下游随意修改语义。
- **类型安全**：`ErrorCode` 为 frozen union，任何拼写错误或未声明码在编译期报错。
- **完整性校验**：`tests/unit/errors.spec.ts` 通过全量枚举 + 快照断言 `ERROR_MESSAGES`，若新增码遗漏映射则单测失败。
- **文案冻结**：AC-60 指定的 4 条映射（`E_NOT_FOUND` = `'资源不存在(404)'`、`E_DRM_PROTECTED` = `'不支持受保护内容'`、`E_UNSUPPORTED_FORMAT` = `'暂不支持该格式'`、未知码回退）被 `expect(...).toBe(...)` 逐条硬断。
- **不可重试性**：AC-39 要求 401/403/auth 不可重试，测试 `RETRYABLE_CODES.has(...)` 覆盖这三者。
- **无 try/catch/finally**：仓库范围内未发现 `try { ... } catch (e) { ... } finally { ... }` 语句，说明未使用传统 try-finally 模式作为错误恢复手段；恢复逻辑走 `AppErrorShape.retryable` + 上层重试策略。
- **无 panic/recover**：TypeScript 工程不使用 Java-style recover；原生侧崩溃通过 Capacitor plugin / 崩溃收集通道上报，前端侧由 `AppError` 传播。

## 5. 与其他层的衔接

- 播放器引擎 (`src/player/FailoverSession.ts`、`NativeEngine.ts` 等) 抛出包含 `AppErrorShape` 的重试信号，被上层的 failover / 线路健康探测消费。
- 下载链路 (`src/services/download*`) 对 `E_SOURCE_UNAVAILABLE` 触发直链刷新后重试，体现“码决定动作”的分派设计。
- 爬虫适配器 (`src/sources/pipeline/*`、`spiderPlugin.ts`) 捕获 QuickJS/JAVA 异常后统一转 `AppError`，再由 `classifySourceFailure` 收敛文案。
