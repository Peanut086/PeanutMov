# 跳过片头/片尾（Skip Intro / Skip Credits）

<cite>
**本文引用的文件列表**   
- [skipMarkService.ts](file://src/services/skipMarkService.ts)
- [skipProjection.ts](file://src/services/skipProjection.ts)
- [useSkipIntro.ts](file://src/composables/useSkipIntro.ts)
- [skipCalibration.ts](file://src/services/skipCalibration.ts)
- [skipRecalibrate.ts](file://src/services/skipRecalibrate.ts)
- [skipFrameMatch.ts](file://src/services/skipFrameMatch.ts)
- [skipMarkRepo.ts](file://src/db/repositories/skipMarkRepo.ts)
- [migrations.ts](file://src/db/migrations.ts)
- [index.ts](file://src/types/index.ts)
- [constants.ts](file://src/shared/constants.ts)
- [SkipMarksView.vue](file://src/views/SkipMarksView.vue)
- [SeekBar.vue](file://src/components/player/SeekBar.vue)
- [SkipMarkSheet.vue](file://src/components/player/SkipMarkSheet.vue)
- [PlayerView.vue](file://src/views/PlayerView.vue)
- [backupService.ts](file://src/services/backupService.ts)
</cite>

## 目录
1. [概述](#概述)
2. [系统架构与职责划分](#系统架构与职责划分)
3. [数据模型与持久化](#数据模型与持久化)
4. [播放生命周期与解析流程](#播放生命周期与解析流程)
5. [候选排序与锚点选择](#候选排序与锚点选择)
6. [画面校准与线路偏置](#画面校准与线路偏置)
7. [界面交互](#界面交互)
8. [版本迁移与备份兼容](#版本迁移与备份兼容)
9. [依赖关系分析](#依赖关系分析)
10. [性能与错误处理](#性能与错误处理)
11. [故障排查](#故障排查)
12. [结论](#结论)

## 概述
本功能提供“跳过片头、跳过片尾”的能力，核心从 v7 的 kv `skipmark:<mediaId>` 单条绝对秒演进为 v8 的 `skipMarks` 表：主键为「作品身份 + 集号」，支持整季通用（集号 `-1`）、按采集时长投影到不同版本、保留来源与置信度三档，并在 P2 引入画面模板匹配与线路系统偏置。

它贯穿下载完成链路、播放页、进度条、控制面板与管理页，并兼顾跨设备备份与旧客户端降级。

**章节来源**
- [skipMarkService.ts:1-35](file://src/services/skipMarkService.ts#L1-L35)

## 系统架构与职责划分
| 层级 | 文件 | 职责 | 关键约束 |
|---|---|---|---|
| 业务编排 | [skipMarkService.ts](file://src/services/skipMarkService.ts) | 记录写入、当前解析结果、v7→v8 迁移、偏好与缓存管理 | 同一 `mediaId` 一个内存槽，避免并发重复读取 |
| 纯函数投影 | [skipProjection.ts](file://src/services/skipProjection.ts) | 作品身份键、集数投影、候选排序、侧向解析、可信度映射 | 零 I/O；边界逻辑独立于仓库与 UI |
| 播放交互编排 | [useSkipIntro.ts](file://src/composables/useSkipIntro.ts) | 区段判定、倒计时、自动跳、一次会话去重 | 仅对可信区间自动跳，“疑似”只提示 |
| 机器校准入口 | [skipRecalibrate.ts](file://src/services/skipRecalibrate.ts) | 下载完成后判断是否入队 | 没指纹/没锚点/时长一样就直接放弃 |
| 实际校准任务 | [skipCalibration.ts](file://src/services/skipCalibration.ts) | 读写产物指纹维度的 `skipcal:<digest>` 校准行 | 不在备份内；失败读回为未校准 |
| 画面匹配纯函数 | [skipFrameMatch.ts](file://src/services/skipFrameMatch.ts) | 帧采样 → 余弦相似度 → 中位数偏移 | 低于最小帧对或分数不写库 |
| 持久化仓储 | [skipMarkRepo.ts](file://src/db/repositories/sipkMarkRepo.ts) | `skipMarks` store 增删查改 | 前缀索引先取 -1 再取正整数 |
| DB 结构升级 | [migrations.ts](file://src/db/migrations.ts) | 创建 v8 `skipMarks` store 及两个索引 | v7 客户机忽略新 store |
| 类型契约 | [index.ts](file://src/types/index.ts) | `SkipBoundary`、`SkipMarks`、`SkipMarkRecord` 等 | 时间毫秒、可空字段显式 `null` |
| 常量 | [constants.ts](file://src/shared/constants.ts) | DB 版本、kv 前缀 | v8；`KV_KEY_SKIPMARK_PREFIX` 仍保留 |
| 页面 | [SkipMarksView.vue](file://src/views/SkipMarksView.vue) | 账本、分组、导入导出、批量操作 | 删除只动人工记录 |
| 播放界面 | [PlayerView.vue](file://src/views/PlayerView.vue) | 连接 Composable 与各子组件 | 不直接操作标记值 |
| 进度条 | [SeekBar.vue](file://src/components/player/SeekBar.vue) | 把区间画成轨道段与虚线边界 | 低置信侧用 pending 态 |
| 控制面板 | [SkipMarkSheet.vue](file://src/components/player/SkipMarkSheet.vue) | “此刻/微调/套用整季/锁定” | 时长未知禁用标 |
| 备份 | [backupService.ts](file://src/services/backupService.ts) | 导出 `skipMarks` + legacy kv | 恢复未升级设备仍可降级读 |

```mermaid
graph TB
    PlayerView["播放页<br/>PlayerView.vue"] --> UseSkipIntro["useSkipIntro()<br/>composables/useSkipIntro.ts"]
    UseSkipIntro --> SkipMarkService["skipMarkService<br/>services/skipMarkService.ts"]
    SkipMarkService --> SkipProj["skipProjection 纯函数<br/>services/skipProjection.ts"]
    SkipMarkService --> Repo["skipMarkRepo<br/>db/repositories/skipMarkRepo.ts"]
    Repo --> Store["IndexedDB skipMarks 表"]
    SkipMarkService --> KV["kv 表<br/>skipbias / skipcal / skipmark"]
    PlayerView --> SeekBar["进度条<br/>components/player/SeekBar.vue"]
    PlayerView --> SkipSheet["控制面板<br/>components/player/SkipMarkSheet.vue"]
    PlayerView --> SkipView["管理页<br/>views/SkipMarksView.vue"]
    Download["下载完成"] --> Recalibrate["skipRecalibrate<br/>services/skipRecalibrate.ts"]
    Recalibrate --> Calibration["skipCalibration<br/>services/skipCalibration.ts"]
    Calibration --> FrameMatch["skipFrameMatch<br/>services/skipFrameMatch.ts"]
```

**图示来源**
- [PlayerView.vue:1-180](file://src/views/PlayerView.vue#L1-L180)
- [useSkipIntro.ts:1-80](file://src/composables/useSkipIntro.ts#L1-L80)
- [skipMarkService.ts:1-60](file://src/services/skipMarkService.ts#L1-L60)
- [skipProjection.ts:200-260](file://src/services/skipProjection.ts#L200-L260)
- [skipRecalibrate.ts:1-35](file://src/services/skipRecalibrate.ts#L1-L35)
- [skipCalibration.ts:1-30](file://src/services/skipCalibration.ts#L1-L30)
- [skipFrameMatch.ts:1-45](file://src/services/skipFrameMatch.ts#L1-L45)

**章节来源**
- [PlayerView.vue:1-180](file://src/views/PlayerView.vue#L1-L180)
- [useSkipIntro.ts:1-80](file://src/composables/useSkipIntro.ts#L1-L80)
- [skipMarkService.ts:1-60](file://src/services/skipMarkService.ts#L1-L60)
- [skipProjection.ts:200-260](file://src/services/skipProjection.ts#L200-L260)
- [skipRecalibrate.ts:1-35](file://src/services/skipRecalibrate.ts#L1-L35)
- [skipCalibration.ts:1-30](file://src/services/skipCalibration.ts#L1-L30)
- [skipFrameMatch.ts:1-45](file://src/services/skipFrameMatch.ts#L1-L45)
- [seekBar.vue:1-60](file://src/components/player/SeekBar.vue#L1-L60)
- [SkipMarksView.vue:1-35](file://src/views/SkipMarksView.vue#L1-L35)

## 数据模型与持久化

### 主要类型
| 类型 | 关键字段 | 含义 |
|---|---|---|
| `SkipMarkRecord` | `id`、`showKey`、`season`、`episodeNumber`、`introEndSec`、`creditsStartSec`、`refDurationSec`、`originMediaId`、`originDigest`、`originLine`、`source`、`verified` | `skipMarks` 表的主实体，一条代表某作品某集的一次标记 |
| `SkipBoundary` | `sec`、`episodeNumber`、`source`、`confidence`、`verified`、`inherited`、`biasSec?` | 解析给 UI 的一边边界 |
| `SkipMarks` | `introEndSec`、`creditsStartSec`、`updatedAt`、`intro?`、`credits?` | 播放页运行时已解析的区间对象 |
| `SkipCalibration` | `digest`、`showKey`、`episodeNumber`、两侧边界、`score`、`pairs`、`confidence` | 按片段指纹存储的机器校准层 |
| `SkipMarkSource` | `'manual'`、`'kv_legacy'`、`'frame_match'`、`'imported'` | 区分人工、老 kv、画面匹配和外部导入 |
| `SkipTier` | `'confirmed'`、`'inherited'`、`'suspect'` | 用户可见的可信档位 |

`SkipMarkRecord.id` 由 `showKey + episodeNumber` 生成；`episodeNumber=-1` 表示整季通用。`by-show` 索引覆盖整季范围，所以解析时能先匹配同集，再回退到通用记录。

**章节来源**
- [index.ts:779-895](file://src/types/index.ts#L779-L895)
- [skipMarkRepo.ts:10-35](file://src/db/repositories/skipMarkRepo.ts#L10-L35)

### IDB schema：v8 `skipMarks`
- store：`skipMarks`，keyPath 为记录 `id`。
- 索引：
  - `by-show`：复合索引 `[showKey, episodeNumber]`，用于按作品拉取所有记录；查询使用极小/极大边界以包含 `-1`。
  - `by-updated`：倒序排列，用作管理页默认顺序。
- v8 升级只新增 store 和索引；`versionchange` 窗口里不尝试迁业者数据，真正迁移由服务层在启动时幂等执行。

```mermaid
erDiagram
  SKIPMARKS {
    string id PK
    string showKey
    number season
    number episodeNumber
    number introEndSec
    number creditsStartSec
    number refDurationSec
    string originMediaId
    string originDigest
    string originLine
    enum source
    boolean verified
    timestamp createdAt
    timestamp updatedAt
  }

  INDEX_BYSHOW {
    composite_key showKey_episodeNumber
  }

  INDEX_UPDATED {
    field updatedAt
  }

  SKIPMARKS ||--o{ INDEX_BYSHOW : "按作品+集号"
  SKIPMARKS ||--o{ INDEX_UPDATED : "倒序"
```

**图示来源**
- [migrations.ts:150-173](file://src/db/migrations.ts#L150-L173)
- [skipMarkRepo.ts:15-35](file://src/db/repositories/skipMarkRepo.ts#L15-L35)

**章节来源**
- [migrations.ts:122-173](file://src/db/migrations.ts#L122-L173)
- [skipMarkRepo.ts:1-98](file://src/db/repositories/skipMarkRepo.ts#L1-L98)
- [index.ts:863-895](file://src/types/index.ts#L863-L895)

## 播放生命周期与解析流程

### 解析主流程
`useSkipIntro` 在播放头变化、时长更新、目标条目变化时调用 `skipMarkService.resolve(target, duration)`。解析逻辑大致如下：

```mermaid
flowchart TD
    Start(["进入 resolve"]) --> SetSlot["设置 duration / episodeNumber / contentDigest / biasKey"]
    SetSlot --> DurationOk{"duration > 0 ?"}
    DurationOk -->|否| ClearMarks["清掉上次挂载的区间"] --> ResolveDone["返回 null"]
    DurationOk -->|是| ComputeTitle["解析 showRefOf(title, mediaId)"]
    ComputeTitle --> ShowChanged{"showKey 变了？"}
    ShowChanged -->|是| Invalidate["重置 records/bias/calibration 缓存"]
    ShowChanged --> LoadRecords["读取 by-show 记录"]
    LoadRecords --> LoadBias["按 showKey|lineKey 读线路偏置"]
    LoadBias --> LoadCalibration["按 contentDigest 读校准行"]
    LoadCalibration --> Project["resolveMarksFor 投影到当前剧集"]
    Project --> Overlay["applyOverlay 叠加校准行"]
    Overlay --> SaveSlot["slot.marks = 最新结果"]
    SaveSlot --> ResolveDone
```

关键点：
- 没有分母（`duration <= 0`）不会显示胶囊，避免误判片尾落在正片中间。
- 标题可能异步到达；`showKey` 变化后重新拉取记录。
- `resolve` 每次返回后都会触发 `apply(slot)`，因此写入、清除、偏置到位都要能再次重算。
- L1 短路：当前 `contentDigest` 与记录的 `originDigest` 一致时，直接沿用那版素材上的边界秒数，不走时长投影。

**图示来源**
- [skipMarkService.ts:201-266](file://src/services/skipMarkService.ts#L201-L266)
- [skipMarkService.ts:268-303](file://src/services/skipMarkService.ts#L268-L303)

### 写入与边界校验
写入走 `writeRecord`，保证：
- `isMarkable` 防止把边界标在太靠近开头或结尾的位置。
- 一侧修改另一侧继续存在；但冲突时会清理被吞掉的边界。
- `originDigest` 只在确实知道当前产物的指纹时才落盘。
- `originLine` 记录“这条人工边界最初是在哪条线路上量出来”，用来抑制偏置二次平移。
- `verified=true` 只能来自人工动作；P2 自动校准落库为 `false`。

**章节来源**
- [skipMarkService.ts:201-303](file://src/services/skipMarkService.ts#L201-L303)
- [skipMarkService.ts:305-372](file://src/services/skipMarkService.ts#L305-L372)

### 播放区间与自动跳闸门
`useSkipIntro` 暴露：
- `marks`：供进度条显示的区间值。
- `zone`：当前应出“跳过片头/片尾”胶囊的区段。
- `countdown`：剩余秒数。
- `auto`：是否自动跳过。
- `tier`：当前区段可信档。
- `skip`、`dismiss`：主动跳过与关闭提示。

行为规则：
1. 进入“片头结束前”区间标记为 `intro`，进入“片尾开始到结尾前”标记为 `credits`。
2. 同一 `episodeId:zone` 会话内只提示一次。
3. 若用户设置了自动跳过且置信度不低于 `CONFIDENCE_AUTO`，则开始 1 秒倒数；否则只展示点击按钮。
4. “疑似”档位点“立刻跳过”会自动提升到“确认”级别，避免下一集再次疑似。
5. 跳过片头会跳到边界点后移 1s，避免引擎再次判定仍在片头；跳过片尾会跳到结尾，让连播接管。

```mermaid
sequenceDiagram
    participant View as "PlayerView.vue"
    participant Composable as "useSkipIntro.ts"
    participant Service as "skipMarkService.ts"
    participant Store as "IndexedDB"

    View->>Composable: 计算 target/currentTime/duration
    Composable->>Service: resolve(target, duration)
    Service->>Store: listByShow(showKey)
    Store-->>Service: SkipMarkRecord[]
    Service->>Service: 投影 + 校准叠加
    Service-->>Composable: SkipMarks|null

    Composable->>Composable: zoneAt(time, duration, marks)
    alt 进入新区间
        Composable->>Composable: 记录 prompted
        opt 配置允许且可信度高
            Composable->>Composable: 倒计时
            Note over Composable: 结束后自动 jumpTarget()
        else 疑似或用户关闭自动
            Composable->>Composable: countdown=0
        end
    else 离开区间
        Composable->>Composable: hide()
    end
```

**图示来源**
- [useSkipIntro.ts:1-166](file://src/composables/useSkipIntro.ts#L1-L166)
- [skipMarkService.ts:201-303](file://src/services/skipMarkService.ts#L201-L303)

**章节来源**
- [useSkipIntro.ts:1-166](file://src/composables/useSkipIntro.ts#L1-L166)
- [useSkipIntro.ts:201-220](file://src/composables/useSkipIntro.ts#L201-L220)

## 候选排序与锚点选择

`sortAnchors` 是确定下一条可用标记的最终决策门：同一作品下多个候选记录（可能是同一集的多份历史、其他集、整季通用）必须稳定排序，才能让 `pickSide` 正确取第一个能投影出数值的候选。

当前比较遵循以下优先级：

| 排序阶段 | 条件 | 说明 |
|---|---|---|
| 集数权威级 | `episodeNumber === 当前集`、`EPISODE_ANY`、其它集 | 当前集第一、整季通用最后 |
| 人工确认优先 | `a.verified !== b.verified` | `true` 的记录始终排在 `false` 前面 |
| 更新时间先后 | `a.updatedAt !== b.updatedAt` | 较新的 `updatedAt` 靠前 |
| 同源线路优先 | `!!lineKey && record.originLine === lineKey` | `updatedAt` 完全并列时打破平局 |
| 集号回退 | `a.episodeNumber - b.episodeNumber` | `originLine` 为空或未命中时的最终顺序 |

这里需要特别注意“同毫秒并列”的边界情况：`updatedAt` 是毫秒精度，两条不同线路产生的锚点可能落到同一毫秒。如果不考虑 `originLine`，排序回退到升序 `episodeNumber`，会把更早写出但跨线路的那条顶在前面——既可能把锚点继承到错误的集，也会让后续偏置重复计费。

因此自 f903322（2026-12-02）起，比较函数在通过集数、`verified`、`updatedAt` 三关后，再判断是否为已知 `lineKey` 下的同源记录。只有当两者都满足或都不满足同源条件时，才退回到原始 `episodeNumber` 升序。该修法影响的是多线路并行场景中“恰好同毫秒产生两条锚点”的情形；它不改 `resolvedMarksFor` 之外任何调用方的参数，也不影响更新时间明显不同的正常路径。

**章节来源**
- [skipProjection.ts:213-234](file://src/services/skipProjection.ts#L213-L234)
- [tests/unit/skipProjection.spec.ts:190-240](file://tests/unit/skipProjection.spec.ts#L190-L240)

## 画面校准与线路偏置

### 自动校准触发条件
下载完成后，[skipRecalibrate.ts](file://src/services/skipRecalibrate.ts) 检查：
- 新版有 `contentDigest`。
- 不是文件系统 sink（blob sink 无法抽帧）。
- 本集在同作品中至少有一侧有过边界记录。
- 锚点是不同 `originDigest`。
- 新旧版本时长差超过 `NEAR_SAME_DURATION_SEC = 1` 秒。
- 能在本地历史任务中找到可比对的锚点产物路径。

如果命中，则构造 `CalibrateJob` 入队，并由队列串行运行校准。

**章节来源**
- [skipRecalibrate.ts:1-60](file://src/services/skipRecalibrate.ts#L1-L60)
- [skipRecalibrate.ts:99-154](file://src/services/skipRecalibrate.ts#L99-L154)

### 帧匹配算法
[skipFrameMatch.ts](file://src/services/skipFrameMatch.ts) 提供零 IO 的纯函数匹配：
- 从 A、B 两个文件的帧序列中各取若干时刻。
- 用去均值余弦相似度计算相邻帧相似性。
- 遍历参考帧在候选帧窗口中的最佳偏移。
- 对全部偏移取中位数作为结论。
- 只接受落在中位数容差内、帧对数不少于 `MIN_PAIRS`、平均相似度不低于 `MIN_SCORE` 的结果。
- 最终边界必须还在“可标记”的物理范围内，否则宁可不写。

典型常数：
- `MIN_PAIRS = 3`
- `MIN_SCORE = 0.75`
- `MAX_ABS_DELTA_SEC = 180`
- `MATCH_TOLERANCE_SEC = 5`

```mermaid
flowchart TD
    Start(["开始 matchOffset"]) --> SamplesOK{"两边都有样本？"}
    SamplesOK -->|否| NullReturn["返回 null"]
    SamplesOK -->|是| BestOffsets["为每个参考帧找窗口内最佳偏移"]
    BestOffsets --> EnoughPairs{"配对数 ≥ MIN_PAIRS？"}
    EnoughPairs -->|否| NullReturn
    EnoughPairs --> Median["取所有 delta 的中位数"]
    Median --> Agreeing["筛选落在中位数 ± MATCH_TOLERANCE_SEC 内的帧对"]
    Agreeing --> EnoughAgree{"同意帧对 ≥ MIN_PAIRS？"}
    EnoughAgree -->|否| NullReturn
    EnoughAgree --> ScoreAvg["计算同意帧对的平均相似度"]
    ScoreAvg --> EnoughScore{"score ≥ MIN_SCORE？"}
    EnoughScore -->|否| NullReturn
    EnoughScore --> ReturnMatch["返回 {deltaSec, pairs, score}"]
```

**图示来源**
- [skipFrameMatch.ts:47-118](file://src/services/skipFrameMatch.ts#L47-L118)

**章节来源**
- [skipFrameMatch.ts:1-132](file://src/services/skipFrameMatch.ts#L1-L132)

### 校准结果存储与作用域
校准行存在 kv 的 `skipcal:<digest>` 下，而不是 `skipMarks` 表：
- 一行对应某一产物指纹，带 `showKey`、`episodeNumber`、两侧绝对秒数、采样得分与置信度。
- 不参与备份，因为换设备后只有内容没有解码结果，移植可能适得其反。
- 读失败时按“未校准”处理；写失败或无效值也静默退回无校准状态。
- 管理页可逐条清空并按作品批量清理。

```mermaid
flowchart TD
    NewVersion["新版本下载完成"] --> CheckAnchor["查找同集不同指纹的历史锚点"]
    CheckAnchor --> AnchorFound{"找到锚点且时长不同？"}
    AnchorFound -->|否| Abort["不校准，直接退出"]
    AnchorFound --> FindPath["在同一作品任务池中找出原产物路径"]
    FindPath --> PathFound{"路径可用？"}
    PathFound -->|否| Abort
    PathFound --> Enqueue["构造 CalibrateJob 并入队"]
    Enqueue --> Queue["runCalibrationQueue 串行执行"]
    Queue --> Match["帧匹配得出 deltaSec"]
    Match --> BoundaryOK{"边界落在合法范围？"}
    BoundaryOK -->|否| Abort
    BoundaryOK -->|是| PutKV["putCalibration(digest → skipcal:<digest>)"]
```

**图示来源**
- [skipRecalibrate.ts:99-154](file://src/services/skipRecalibrate.ts#L99-L154)
- [skipCalibration.ts:24-68](file://src/services/skipCalibration.ts#L24-L68)

**章节来源**
- [skipCalibration.ts:1-106](file://src/services/skipCalibration.ts#L1-L106)
- [skipRecalibrate.ts:60-99](file://src/services/skipRecalibrate.ts#L60-L99)

### 线路偏置
P2 在 kv 中以 `skipbias:<showKey>|<lineKey>` 为单位学习某条线路的系统偏差：
- 仅当当前边界来自“继承/非本机手工值”（机器来源包括 `frame_match` 与 `imported`），且用户实际调整过该边时，才计算 `delta = value - boundary.sec`。
- 积累到最少样本数后才加载新的偏置。
- 换作品或换线路清空偏置缓存；刚学到新偏置后立即刷新。
- 同一 `originLine` 的人工标记不叠加偏置，避免“用户已经在 A 线上调准的值”又被当成跨线经验平移。

**章节来源**
- [skipMarkService.ts:347-400](file://src/services/skipMarkService.ts#L347-L400)

## 界面交互

### 播放控制面板：SkipMarkSheet
- “此刻”写入对应侧。
- 显示来源信息：本集手动值、继承自整季/其它集、外部导入或画面校准。
- 置信度高于自动阈值时文案语气更确定，否则说明是“疑似沿用”。
- 提供 ±30s、±5s 微调，以及“套用整季”“锁定本集边界”切换。
- 时长未知时禁止标记，避免没有 `refDurationSec` 的分母场景写出无意义绝对值。

控制事件向上冒泡到播放器宿主：
- `mark(side, sec)`
- `clear(side)`
- `nudge(side, deltaSec)`
- `apply-season()`
- `lock(locked)`
- `update:autoSkip(autoSkip)`

**章节来源**
- [SkipMarkSheet.vue:1-160](file://src/components/player/SkipMarkSheet.vue#L1-L160)
- [SkipMarkSheet.vue:201-266](file://src/components/player/SkipMarkSheet.vue#L201-L266)

### 进度条：SeekBar
- 收到 `{ introEndSec, creditsStartSec, intro?, credits? }` 后在轨道上画出两段区域。
- 低置信边界（`confidence < CONFIDENCE_CONFIRMED`）渲染为虚线 `pending` 态；老 kv 数据因为没有置信侧信息则视为已确认实线。
- 越界边界不画，避免源站不可靠时产生假区间。
- 磁吸能力打开时，拖动靠近边界会把预览值吸到“片头结束/片尾开始”。

**章节来源**
- [SeekBar.vue:1-110](file://src/components/player/SeekBar.vue#L1-L110)
- [SeekBar.vue:160-240](file://src/components/player/SeekBar.vue#L160-L240)
- [SeekBar.vue:240-360](file://src/components/player/SeekBar.vue#L240-L360)

### 管理页：SkipMarksView
提供完整“账本式”管理能力：
- 按 `showKey` 分组显示，标题形式包括 `s:root#season`、`x:root`、`m:mediaId`。
- 四态徽标：
  - “已标”：人工确认的本集记录。
  - “复用”：整季通用或老 kv 迁移来的条。
  - “待确认”：非人工锁定（例如校准写入）。
  - “冲突”：机器校准与人工记录相差 ≥5 秒。
- 列出校准次数与每条线路经验数量。
- 支持：
  - 按作品分组导出 `peanutmov-skipmarks` v1 格式文本。
  - 粘贴导入或使用选择器读取文本文件。
  - 批量删除指定记录。
  - 整季“重算”：先清旧校准，再把已完成版本按统一口径入队。
  - 清除本季的线路偏置并刷新内存缓存。
  - 单条删除校准。

**章节来源**
- [SkipMarksView.vue:1-120](file://src/views/SkipMarksView.vue#L1-L120)
- [SkipMarksView.vue:201-400](file://src/views/SkipMarksView.vue#L201-L400)
- [SkipMarksView.vue:401-790](file://src/views/SkipMarksView.vue#L401-L790)

### 播放页桥接：PlayerView
`PlayerView.vue` 负责组装以下链路：
- 创建 `SkipMarkTarget`。
- 调用 `useSkipIntro` 取得区段、倒计时、自动跳转决策与 `marks`。
- 向 `SkipMarkSheet` 透传 `mark/markCreditsStart/nudgeSide/applyToSeason/setLock/clearSide`。
- 将计算好的 `marks` 传给 `SeekBar`。
- 根据 `skipTierOf(confidence)` 决定提示与自动跳行为。

**章节来源**
- [PlayerView.vue:1-180](file://src/views/PlayerView.vue#L1-L180)

## 版本迁移与备份兼容

### 初始化迁移：v7 → v8
启动阶段执行 `migrateLegacyKvMarks()`：
1. 扫描 kv 表中所有 `skipmark:<mediaId>` 键。
2. 解析两侧边界；没有两侧则为空。
3. 通过媒体表查标题，得到 `showKey` 与 `season`。
4. 把记录写成整季通用（`episodeNumber = EPISODE_ANY`），`refDurationSec = 0` 表示无投影分母。
5. `source='kv_legacy'`，`verified=true`。
6. 写入前查重：新表已有同名记录就跳过。
7. **原始 kv 行不清理**，以便降级回到 v7 客户端仍能读取。

**章节来源**
- [skipMarkService.ts:450-553](file://src/services/skipMarkService.ts#L450-L553)
- [migrations.ts:150-173](file://src/db/migrations.ts#L150-L173)

### 备份与恢复
`backupService.ts` 明确处理两条证据链：
- 导出的备份包含 `skipMarks` 表完整数据。
- 同时保留 `skipmark:*` legacy kv 键。
- 恢复到尚未升级到 v8 的设备时，只能读到 kv 行；恢复到 v8 之后既能读表又能回补老数据。
- 其他受保护表（lives/epgSources/channelPrefs/reminders/history/favorites/source/subscription/settings/kv 等）走独立导入事务，`skipMarks` 表与其他表一起原子写入；整个导入失败时回滚。

**章节来源**
- [backupService.ts:1-45](file://src/services/backupService.ts#L1-L45)
- [backupService.ts:95-140](file://src/services/backupService.ts#L95-L140)

## 依赖关系分析

```mermaid
graph LR
    Types["types/index.ts"] --> Services["services/skipMarkService.ts"]
    Constants["shared/constants.ts"] --> Migrations["db/migrations.ts"]
    Migrations --> Repo["db/repositories/skipMarkRepo.ts"]
    Repo --> Services
    Services --> SkipProj["services/skipProjection.ts"]
    Services --> Composable["composables/useSkipIntro.ts"]
    Services --> Backup["services/backupService.ts"]
    Services --> SkipView["views/SkipMarksView.vue"]
    Services --> PlayerView["views/PlayerView.vue"]
    Composable --> PlayerView
    PlayerView --> SeekBar["components/player/SeekBar.vue"]
    PlayerView --> SkipSheet["components/player/SkipMarkSheet.vue"]
    Recalibrate["services/skipRecalibrate.ts"] --> Services
    Calibration["services/skipCalibration.ts"] --> Services
    FrameMatch["services/skipFrameMatch.ts"] --> Calibration
```

**图示来源**
- [skipMarkService.ts:1-40](file://src/services/skipMarkService.ts#L1-L40)
- [skipProjection.ts:200-260](file://src/services/skipProjection.ts#L200-L260)
- [migrations.ts:150-173](file://src/db/migrations.ts#L150-L173)
- [skipRecalibrate.ts:1-35](file://src/services/skipRecalibrate.ts#L1-L35)
- [skipCalibration.ts:1-25](file://src/services/skipCalibration.ts#L1-L25)
- [skipFrameMatch.ts:1-45](file://src/services/skipFrameMatch.ts#L1-L45)
- [backupService.ts:90-130](file://src/services/backupService.ts#L90-L130)

### 耦合与内聚评估
- `skipMarkService.ts` 是最高耦合节点，聚合了仓储、kv、回放上下文、偏置、校准与服务级迁移。
- `skipProjection.ts` 是纯函数层，仅依赖类型与常量，把投影、排序与侧向解析抽离为可独立测试的行为。
- `useSkipIntro.ts` 是播放交互的唯一编排入口，依赖少且职责单一。
- `skipFrameMatch.ts` 是纯函数模块，IO 完全外移，便于单测与替换实现。
- `SkipMarksView.vue` 聚合管理操作，但不直接操作 IndexedDB，保持表现层与仓库层的分离。
- 缓存位于服务层内存 (`slots`、`titleByMedia`、`biasCache`、`calibrationCache`)，需要在切换作品、换线路、删库、清除偏置时显式失效。

**章节来源**
- [skipMarkService.ts:62-139](file://src/services/skipMarkService.ts#L62-L139)
- [skipMarkService.ts:570-593](file://src/services/skipMarkService.ts#L570-L593)
- [SkipMarksView.vue:260-340](file://src/views/SkipMarksView.vue#L260-L340)

## 性能与错误处理

### 性能特征
| 场景 | 复杂度/行为 | 优化点 |
|---|---|---|
| `listByShow` | IndexedDB 前缀索引，时间取决于同一作品的标记数量 | 播放端按 slot 缓存，不会每帧读库 |
| 投影解析 | 同步计算为主，开销与记录数线性相关 | 解析前立即清空旧 marks，避免长时间悬挂 |
| 自动校准 | 下载完成后入队，队列串行，逐个任务解码若干帧 | 相同时长差异小于 1s 的直接跳过 |
| 帧匹配 | O(N_ref × N_cand)，N 为采样帧数，不扫描整视频 | 使用缩略图灰度向量，不在 CPU 上跑全分辨率光流 |
| 线路偏置 | 记忆化按 `showKey|lineKey` | 换线或样本变化后只刷缓存项 |
| 备份 | 单次大事务写入多表 | `downloads` 元数据不包含视频 blob |

### 关键健壮性设计
- 没有 `duration > 0` 时直接返回 null，不让进度条画出无意义的区间。
- 投影边界必须落在可标记物理范围内，否则 `boundaryFromMatch` 丢弃该校准结果。
- DB 查询失败在多数地方转为 warn 日志并退化为无标记或空列表。
- 校准行 kv 读取失败时 normalize 函数拒绝脏数据，等同于“没有校准”。
- 写标志段使用 `isMarkable` 做边界守卫。
- 备份恢复失败整体回滚，防止部分恢复造成状态不一致。
- 多线路并列排序改用确定性三级比较（集数 → verified → updatedAt → originLine → episodeNumber），避免毫秒时钟碰撞造成不确定行为。

**章节来源**
- [skipFrameMatch.ts:97-132](file://src/services/skipFrameMatch.ts#L97-L132)
- [skipCalibration.ts:24-68](file://src/services/skipCalibration.ts#L24-L68)
- [skipMarkService.ts:212-238](file://src/services/skipMarkService.ts#L212-L238)
- [skipMarkService.ts:317-344](file://src/services/skipMarkService.ts#L317-L344)
- [skipProjection.ts:213-234](file://src/services/skipProjection.ts#L213-L234)
- [backupService.ts:1-45](file://src/services/backupService.ts#L1-L45)

## 故障排查

| 现象 | 可能原因 | 建议排查 |
|---|---|---|
| 播放时不出“跳过片头/片尾”胶囊 | 还没拿到 duration，或当前 `contentDigest` 未命中 L1，也未累积足够校准 | 先查看时长是否为正；再看管理页是否有本集或整季记录 |
| 进度条上边界线是虚线 | 置信度低于 `CONFIDENCE_CONFIRMED`，属于投影继承或校准结果 | 在 Play 面板查看置信信息，必要时“此刻”确认为人工值 |
| 自动跳过不生效 | 设置关闭，或置信档是“疑似” | 检查 `autoSkip`；点击“立刻跳过”会自动提升为该集确认值 |
| 换线路后间隔突然变宽或变窄 | 线路偏置在学习过程中 | 管理页查看线路经验；必要时“清除线路偏置”重新积累 |
| 换了更高码率版本后边界不准 | 校准匹配失败或新旧版本时长差异太大 | 在管理页“重算整季”，等待对比版本出现 |
| 校准一直不生效 | 本机只有单版本、没有本地产物路径，或锚点产物已删除 | 检查任务是否 filesystem sink、是否仍有原版本成品 |
| 恢复备份后仍然需要重标 | 降到了未升 v8 的设备 | 应在 v8 设备或完成 v8 升级后，让迁移把 kv 补齐到表 |
| 删除校准后又出现 | 自动校准链路发现新老版本差异，重新推入队列 | 删除的是派生层；只要比对条件仍在，就会重建 |
| 多线路连续写后继承到错误的集或行为不稳定 | 同毫秒 `updatedAt` 并列导致排序不确定 | 已修复于 f903322；验证同毫秒条件下 `originLine === lineKey` 记录优先 |

**章节来源**
- [useSkipIntro.ts:54-116](file://src/composables/useSkipIntro.ts#L54-L116)
- [skipMarkService.ts:372-450](file://src/services/skipMarkService.ts#L372-L450)
- [skipProjection.ts:213-234](file://src/services/skipProjection.ts#L213-L234)
- [SkipMarksView.vue:121-200](file://src/views/SkipMarksView.vue#L121-L200)
- [SkipMarksView.vue:240-340](file://src/views/SkipMarksView.vue#L240-L340)
- [tests/unit/skipProjection.spec.ts:201-240](file://tests/unit/skipProjection.spec.ts#L201-L240)

## 结论
「跳过片头/片尾」在本仓库中已经从一个简单的“按 mediaId 记绝对秒”的功能，扩展为围绕作品身份的完整数据-播放-机器校正-用户校准联动系统。其设计重点在于：

1. **持久化模型稳定**：`skipMarks` 以 `showKey + episodeNumber` 为主键，既支持整季复用，又支持按集差异化。
2. **分层事实清晰**：人工标记（`verified`）、投影继承、机器校准、线路偏置各自有语义和覆盖策略。
3. **播放体验保守**：没有时长、没有可靠区间或置信太低时，优先不误导用户；自动跳过只对“确认及以上”开放。
4. **容错与降级成熟**：DB 升级只做加法，kv 迁移幂等，异常路径大多退化为“无效果但不破坏已有数据”，备份同时保留新旧两套证据。
5. **用户可解释**：管理页与播放面板能够回答“这个边界是哪来的、为什么现在长这样、我能不能改它”。
6. **确定性锚点排序**：f903322 修正了 `updatedAt` 同毫秒并列场景下的 `originLine` 优先规则，使多线路并行写入具备稳定顺序，避免跨线路锚点抢占到当前集，也让线路偏置的学习不再重复计费。

未来如需进一步增强，优先考虑的方向仍然是“降低误校准概率、提高首次标定成功率”，而不是单纯增加更多可配置开关——当前实现已经把来源、置信、偏置和校准拆成多个可控层，后续改动应尊重现有边界。