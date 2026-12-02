# 存储后端与 HLS 分片下载

<cite>
**本文引用的文件**
- [hlsDownloader.ts](file://src/services/hlsDownloader.ts)
- [localHlsIndex.ts](file://src/services/localHlsIndex.ts)
- [downloadSink.ts](file://src/services/downloadSink.ts)
- [remuxDelivery.ts](file://src/services/remuxDelivery.ts)
- [downloadPlugin.ts](file://src/native/downloadPlugin.ts)
- [fs.ts](file://src/native/fs.ts)
- [downloadService.ts](file://src/services/downloadService.ts)
- [downloadIntegrity.ts](file://src/shared/downloadIntegrity.ts)
- [DownloadsView.vue](file://src/views/DownloadsView.vue)
- [playbackProgressService.ts](file://src/services/playbackProgressService.ts)
</cite>

## 目录
1. [简介](#简介)
2. [项目结构定位](#项目结构定位)
3. [双后端存储对比](#双后端存储对比)
4. [系统总览与职责边界](#系统总览与职责边界)
5. [HLS 分片下载流程](#hls-分片下载流程)
6. [本地 HLS 索引持久化](#本地-hls-索引持久化)
7. [中断恢复与崩溃重建](#中断恢复与崩溃重建)
8. [大文件回退策略与大小限制](#大文件回退策略与大小限制)
9. [下载产物字节自检（B5）](#下载产物字节自检b5)
10. [组件关系图](#组件关系图)
11. [依赖关系分析](#依赖关系分析)
12. [性能与高延迟网络调整](#性能与高延迟网络调整)
13. [调试清单](#调试清单)
14. [故障排查](#故障排查)
15. [实操示例](#实操示例)
16. [结论](#结论)

## 简介

本项目的下载模块支持两类后端：

| 维度 | Android 原生下载 | Web Blob 存储 |
|---|---|---|
| 目标载体 | Android 应用私有文件系统，根目录为 `downloads`，子路径形如 `downloads/{mediaId}/{episodeId}.{ext}`；临时文件以 `.part` 存在，最终原子 rename 到成品名。 | 浏览器内存中的 `Blob[]`，完成后写入 IndexedDB `blobs` 表。 |
| 权限模型 | 通过 Capacitor Filesystem 访问内部存储目录；需要插件正常加载并拥有写盘权限。 | 由浏览器按源站策略管理存储配额；不直接暴露文件系统路径给用户。 |
| 断点续传 | `startBytes`、`.part` 文件大小、Range 请求和分片索引共同决定能否续传；若 `.part` 比数据库记录大且 sink 支持截断，会保留已记账区间后截掉未记账尾部。 | Web 端 `begin` 明确忽略 `startBytes`，始终从 0 开始；页面刷新后无法用原内存续传。 |
| 文件追加 | `appendBase64` 把二进制块追加到 `.part`，并通过滑动窗口缓冲减少桥接调用。 | Web 端把字节存入内存数组，完成前没有真实文件可追加。 |
| 大小限制 | 文件系统上限由设备和平台错误映射处理；异常会被统一映射为 `E_FILE_MISSING` / `E_STORAGE_QUOTA` / `E_NAME_TOO_LONG` / `E_UNKNOWN` 等。 | `IdbBlobSink.finish` 对单文件设硬上限（`DOWNLOAD_WEB_SIZE_WARN_BYTES`，默认约 1GB）；超出立即抛出存储配额错误。 |
| 大文件回退 | 无固定“因大小拒绝”的软阈值；真正限制由底层文件和存储配额承担。 | 体积达到 1GB 时建议改用 App 下载。 |

Android 原生侧的下载插件封装了状态查询、进度监听、暂停/取消、启动和片段截断能力；当插件不可用时，上层逻辑走 JS 下载管线（NativeFsSink 或 IdbBlobSink），而不是把整条下载链路视为不可用。Web 环境不走原生插件，也不具备操作系统级后台下载能力，因此更适合短时、小体积内容，或者作为 Android 下载完成后的播放来源读取。

需要注意的是，当前文档聚焦“双后端存储 + HLS 分片 + 产物字节自检”。真正的“Android 原生完整下载器”在实现上更复杂，可能涉及独立进程、队列、通知、广播、重试调度以及跨生命周期保持。代码中已经确认有原生下载器的可用性检测与事件转发机制，但具体 Android 工程类名并不在本仓库前端源码范围内展开。本文只分析前端 TypeScript 层可用的能力边界，不对未知 Android Kotlin/Java 内部实现作假设。

**本节来源**
- [downloadPlugin.ts:12-24](file://src/native/downloadPlugin.ts#L12-L24)
- [downloadPlugin.ts:72-132](file://src/native/downloadPlugin.ts#L72-L132)
- [downloadPlugin.ts:136-180](file://src/native/downloadPlugin.ts#L136-L180)
- [fs.ts:8-15](file://src/native/fs.ts#L8-L15)
- [fs.ts:103-180](file://src/native/fs.ts#L103-L180)
- [downloadSink.ts:164-194](file://src/services/downloadSink.ts#L164-L194)
- [downloadSink.ts:417-505](file://src/services/downloadSink.ts#L417-L505)

## 项目结构定位

```mermaid
graph TB
    DL["下载任务<br/>DownloadTask"] --> DSINK["下载 Sink<br/>NativeFsSink / IdbBlobSink"]
    DL --> HDL["HLS 解析器与调度器<br/>HlsDownloader"]
    HDL --> DPL["本机回环代理判断与令牌转换"]
    HDL --> LIDX["本地 HLS 索引<br/>localHlsIndex"]
    DSINK --> FS["文件系统 API<br/>native/fs.ts"]
    DSINK --> IDB["IndexedDB blobs 仓库"]
    HDL --> RDX["转封装交付<br/>remuxDelivery"]
    DSINK --> RDX
```

**图示来源**
- [hlsDownloader.ts:23-150](file://src/services/hlsDownloader.ts#L23-L150)
- [downloadSink.ts:30-194](file://src/services/downloadSink.ts#L30-L194)
- [localHlsIndex.ts:5-73](file://src/services/localHlsIndex.ts#L5-L73)
- [remuxDelivery.ts:23-65](file://src/services/remuxDelivery.ts#L23-L65)

**本节来源**
- [hlsDownloader.ts:1-200](file://src/services/hlsDownloader.ts#L1-L200)
- [downloadSink.ts:1-200](file://src/services/downloadSink.ts#L1-L200)
- [localHlsIndex.ts:1-73](file://src/services/localHlsIndex.ts#L1-L73)
- [remuxDelivery.ts:1-65](file://src/services/remuxDelivery.ts#L1-L65)

## 双后端存储对比

### Android 原生文件路径与权限

Android 侧的文件路径构造遵循以下规则：

| 元素 | 规则 | 目的 |
|---|---|---|
| 根目录 | `downloads` | 应用私有目录，避免与其他 App 共享数据区冲突。 |
| 媒体段 | `sanitizeSegment(task.mediaId)` | 清理非法字符，并在 UTF-8 超限时用哈希后缀去歧义。 |
| 剧集段 | `sanitizeSegment(task.episodeId)` | 同样保护中文文件名在 ext4 255 字节限制内。 |
| 扩展名 | `extensionOf(task.url, task.format)` | 下载期使用任务声明的格式；fMP4 也会得到 `.mp4.part`。 |
| 临时文件 | 最终路径 + `.part` | 允许失败重下而不污染最终视频名。 |
| 最终路径 | 成功写入后通过 `renameFile` 原子改名为最终文件名 | 避免播放侧读到半截 `.part` 文件。 |

权限方面，所有 Filesystem 调用都被包裹为 `AppError`。关键行为包括：

- “不存在”映射为 `E_FILE_MISSING`。
- 空间不足映射为 `E_STORAGE_QUOTA`。
- 文件名过长映射为 `E_NAME_TOO_LONG`，并被标记为不可重试。
- 其他无法辨识的错误被归入 `E_UNKNOWN`，交由上层重试或续传。

这层封装特别修复了一个实际故障：Capacitor 7 在某些场景下返回 `{code, message}` 普通对象而非 Error 实例，旧代码如果只用 `message` 或字符串化就会丢失错误码，导致各种权限/插件问题最后都被误判成“文件不存在”，用户只能看到“重新下载”而看不到真因。

```mermaid
flowchart TD
    Start["FS 操作失败"] --> Inspect["解析 code/message"]
    Inspect --> Exists{"是否存在？"}
    Exists -->|"否"| Missing["E_FILE_MISSING"]
    Exists -->|"是"| Quota{"是否配额/空间错误？"}
    Quota -->|"是"| Full["E_STORAGE_QUOTA"]
    Quota -->|"否"| Long{"是否名称超长？"}
    Long -->|"是"| NameLong["E_NAME_TOO_LONG"]
    Long -->|"否"| Other["E_UNKNOWN"]
    Missing --> End["结束"]
    Full --> End
    NameLong --> End
    Other --> End
```

**图示来源**
- [fs.ts:31-82](file://src/native/fs.ts#L31-L82)

**本节来源**
- [fs.ts:31-82](file://src/native/fs.ts#L31-L82)
- [fs.ts:86-180](file://src/native/fs.ts#L86-L180)
- [downloadSink.ts:135-210](file://src/services/downloadSink.ts#L135-L210)
- [downloadSink.ts:269-372](file://src/services/downloadSink.ts#L269-L372)

### Web Blob 存储与 IndexedDB 边界

Web 端的 `IdbBlobSink` 采用“内存分段收集 + 一次性落库”的模式：

1. `begin` 初始化空数组，并将 `mime` 根据任务类型确定。
2. `write` 复制每个传入的 `Uint8Array`，包装为 `Blob` 后推入数组。
3. `finish` 用全部 `Blob` 构造新 `Blob`，然后调用 `blobRepo.put` 写入 IndexedDB。
4. `abort` 清空内存并尝试删除对应 blob key。
5. `suspend` 保留内存数据；仅当页面不刷新时才可能继续复用，但这不是正式断点协议。

它与真实文件系统的边界非常清晰：

- Web 端不会创建 `downloads/{mediaId}/...` 文件。
- 下载完成后的产物以 `blobKey`（通常就是任务 id）检索，而不是真实路径。
- Android 端的 `readBlob` 可从 IndexedDB 取出已完成 blob，用于离线回放。
- Android 真实文件系统中没有对应的 `index.m3u8` 或同名 blob 元数据必须一一对应；两者可通过各自的状态和服务互相发现，但不是同一个物理对象。

此外，Web 端 MIME 类型对 HLS 合并后的容器做了修正：fMP4 输出为 `video/mp4`，其余 HLS TS 流为 `video/mp2t`，不再是过去容易混淆的 m3u8 或 mp2t 误标。

**本节来源**
- [downloadSink.ts:417-505](file://src/services/downloadSink.ts#L417-L505)

## 系统总览与职责边界

```mermaid
sequenceDiagram
    participant Engine as "下载引擎"
    participant Hls as "HlsDownloader"
    participant Sink as "NativeFsSink / IdbBlobSink"
    participant Lidx as "LocalHlsIndex"
    participant Remux as "RemuxDelivery"
    participant FS as "Filesystem / Web Storage"

    Engine->>Hls: run(DownloadTask, AbortSignal)
    Hls->>Hls: 拉取并解析 m3u8
    Hls->>Hls: 选择变体/加载 init segment
    Hls->>Hls: 加载密钥缓存
    Hls->>Sink: begin(startBytes)
    Sink-->>Hls: actualStartBytes / adoptedArtifact
    Hls->>Sink: write(initSegment/data/chunks)
    Hls->>Lidx: 更新本地分段索引
    Hls->>Engine: 持续保存进度
    Sink->>FS: .part 追加 / 内存切片
    Hls->>Sink: finish()
    Sink->>FS: rename(.part → 最终文件) 或 写 IndexedDB
    Hls->>Remux: fMP4 改名或直接转封装
    Remux-->>Engine: 最终可交付产物
```

**图示来源**
- [hlsDownloader.ts:590-1450](file://src/services/hlsDownloader.ts#L590-L1450)
- [downloadSink.ts:210-372](file://src/services/downloadSink.ts#L210-L372)
- [remuxDelivery.ts:23-110](file://src/services/remuxDelivery.ts#L23-L110)

核心职责划分如下：

| 组件 | 主要职责 | 不负责的部分 |
|---|---|---|
| `HlsDownloader` | 清单解析、变体选择、分片调度、超时/重试、完整性校验、索引与进度同步。 | 不直接持有 UI；回调交给注入的 `saveProgress`。 |
| `NativeFsSink` | Android 真实文件 `.part` 写入、截断、原子命名、缓冲落盘。 | 不关心 HLS 协议细节；只按字节接收。 |
| `IdbBlobSink` | Web 端多段 Blob 聚合并持久化。 | 不提供跨会话断点续传。 |
| `localHlsIndex` | 生成、校验和写出本地 `videoPath.m3u8` 索引。 | 不负责网络拉取或播放器本身。 |
| `remuxDelivery` | 把转封装结果安全落库，并在崩溃后帮助找回孤儿 MP4。 | 不分发分片，不参与原始下载流量控制。 |
| `checkArtifactBytes / judgeArtifactBytes` | 扫描已完成任务的产物字节，只设置 `integrity` 标记。 | 不改 status、不删文件、不触发自动重下。 |

**本节来源**
- [hlsDownloader.ts:23-120](file://src/services/hlsDownloader.ts#L23-L120)
- [downloadSink.ts:30-95](file://src/services/downloadSink.ts#L30-L95)
- [localHlsIndex.ts:5-73](file://src/services/localHlsIndex.ts#L5-L73)
- [remuxDelivery.ts:23-65](file://src/services/remuxDelivery.ts#L23-L65)
- [downloadService.ts:2000-2100](file://src/services/downloadService.ts#L2000-L2100)
- [downloadIntegrity.ts:1-150](file://src/shared/downloadIntegrity.ts#L1-L150)

## HLS 分片下载流程

### 清单解析

`HlsDownloader.run` 的工作入口是一个带作用域 `AbortController` 的任务循环。它依次完成：

1. 获取 `proxyBase`；本机回环代理可帮助解决部分 Capacitor HTTP 不支持 3xx 的场景。
2. 用 `fetchManifestText` 拿到 manifest 文本、落地基线和 content-type。
3. 调用 `parseM3u8`。如果首行不是 `#EXTM3U`，再尝试识别 HTML 网页或接口错误，并把这类“看起来像清单却并非清单”的结果分类为可重试的源不可用错误，而不是纯解析错误。
4. 若是 master playlist，则先根据质量档位选择一条变体流，再拉取 media playlist。
5. 对本地代理改写过的 URL 做还原，避免 token 绑定失效。
6. 检查加密方式：目前仅支持 AES-128。DRM、SAMPLE-AES、SESSION-KEY 等情况会提前拒绝下载，避免产出“能显示任务完成但播放不出”的假文件。

master playlist 选择算法满足需求 AC-146 / AC-147：

- `max` 与 `auto` 选最高码率。
- `1080p` / `720p` 选第一个分辨率不大于目标高度的变体。
- 无可用分辨率时回退到最低码率，并由调用方提示降级。

```mermaid
flowchart TD
    In["收到任务"] --> FetchM["拉取 m3u8"]
    FetchM --> Parse["解析 #EXTM3U / master / media"]
    Parse --> Master{"是否 master playlist？"}
    Master -->|"是"| Variant["按清晰度选择变体"]
    Master -->|"否"| VerifyEnc["检查加密方式"]
    Variant --> FetchM2["拉取媒体清单"]
    FetchM2 --> VerifyEnc
    VerifyEnc --> InitSeg["下载初始化片段"]
    InitSeg --> Keys["预加载不同密钥"]
    Keys --> Ready["准备 Sink 与并发下载窗口"]
```

**图示来源**
- [hlsDownloader.ts:201-330](file://src/services/hlsDownloader.ts#L201-L330)
- [hlsDownloader.ts:400-650](file://src/services/hlsDownloader.ts#L400-L650)
- [hlsDownloader.ts:668-760](file://src/services/hlsDownloader.ts#L668-L760)

**本节来源**
- [hlsDownloader.ts:201-650](file://src/services/hlsDownloader.ts#L201-L650)

### 分片拉取、排序与顺序写入

分片下载使用“队列头 + 并发窗口”的方式：

- `pendingSegments` 是尚未完成的媒体分片列表。
- `queueIdx` 指向即将发起的下个分片位置。
- `inflight` 统计同时发起但未完成的分片数。
- `settled` 是按实际完成顺序追加的结果队列，不再靠全局变量保存 Promise 完成状态。
- `nextWriteIndex` 表示下一个期望写入的序号；初始值等于连续完成的最大序号，从而保证续传后仍能按原始顺序拼接。

每个分片的下载过程是：

1. 根据 `byteRange` 拼装 `Range: bytes=offset-end` 头部。
2. 请求 URL，支持代理 fallback 和上游签名地址还原。
3. 检查响应状态、Content-Length、content-type。
4. 如果是 AES-128，从密钥缓存取出密钥并按 IV 解密。
5. 对明文执行结构校验：TS 同步字节扫描、fMP4 box 头检查、残缺尾包裁剪。
6. 如果遇到 CDN 特殊行为，尝试剔除前置非法字节，再按 TS 对齐定位真实片段起点。
7. 内容指纹只参与“重复占位素材”判定；校验通过后再写入 Sink。
8. 失败时最多重试两次，等待 500ms、1500ms 指数退避；超过阈值就抛错并让主循环处理。
9. 父级信号中止时，当前分片立即退出，并终止作用域内的其他 in-flight 请求，避免成为僵尸请求。

```mermaid
flowchart TD
    Head["构造 Range / 请求分片"] --> HttpOK{"HTTP 200？"}
    HttpOK -->|"否"| MapErr["映射 HTTP 错误"]
    HttpOK -->|"是"| LenCheck["检查 Content-Length"]
    LenCheck --> TypeCheck["检查 text/html / application/json"]
    TypeCheck --> Decrypt{"是否 AES-128？"}
    Decrypt -->|"是"| Dec["解密并累计解密失败次数"]
    Decrypt -->|"否"| Integrity["结构校验 / 去前缀"]
    Dec --> Integrity
    Integrity --> Fingerprint["内容指纹与重复采样"]
    Fingerprint --> Write["按 index 顺序写入 Sink"]
    MapErr --> Retry{"是否可重试且未到上限？"}
    Retry -->|"是"| Backoff["等待退避时间"]
    Retry -->|"否"| Fail["加入 settled 队列并报错"]
    Backoff --> Head
```

**图示来源**
- [hlsDownloader.ts:1085-1247](file://src/services/hlsDownloader.ts#L1085-L1247)

**本节来源**
- [hlsDownloader.ts:1085-1247](file://src/services/hlsDownloader.ts#L1085-L1247)

### 断点续传与结尾对齐

HLS 下载的断点由三件东西共同表达：

| 字段 | 含义 |
|---|---|
| `completedSegments` | 已成功写入的媒体分片索引集合，过滤掉 `-1` 初始化分片。 |
| `downloadedBytes` | 已成功落盘的字节总量。 |
| `hlsIndex` / `hlsIndexPath` | Android 非 fMP4 下载产物的本地 `.m3u8` 分段描述。 |

续传起点来自 `completedSegments.length > 0 ? downloadedBytes : 0`。`NativeFsSink.begin` 再以 `.part` 实际大小为最终权威：

- 如果文件更大：尝试安全截断到数据库记录的 `startBytes`；否则说明磁盘与 DB 不一致，直接从头下载并提示“本地进度与文件对不上，本集将重新下载”。
- 如果更小：认为是分片缺失，同样从头下载。
- 如果恰好匹配：按续传继续。

特别地，sink 还支持“采纳已晋升成品”。当下载阶段已结算（HLS 且分片索引覆盖清单）、最终成品存在且不小于 `startBytes` 时，可以直接把成品改名为 `.part`，跳过整轮重下。这是为了应对“下载阶段完成、只差转封装/结算”时被强杀的情况。

```mermaid
flowchart TD
    Start["Begin(startBytes)"] --> Stat["读取 .part 实际大小"]
    Stat --> Compare{"文件大小 vs startBytes"}
    Compare -->|"等于"| Continue["直接使用"]
    Compare -->|"更大"| Trunc{"sink 支持安全截断？"}
    Trunc -->|"是"| Cut["截断未记账尾部"]
    Trunc -->|"否"| Reset["重置并从零开始"]
    Compare -->|"更小"| Reset
    Continue --> Done(["返回实际起点"])
    Cut --> Done
    Reset --> Done
```

**图示来源**
- [hlsDownloader.ts:990-1065](file://src/services/hlsDownloader.ts#L990-L1065)
- [downloadSink.ts:210-269](file://src/services/downloadSink.ts#L210-L269)

**本节来源**
- [hlsDownloader.ts:955-1065](file://src/services/hlsDownloader.ts#L955-L1065)
- [downloadSink.ts:210-372](file://src/services/downloadSink.ts#L210-L372)

## 本地 HLS 索引持久化

`localHlsIndex.ts` 的核心对象是 `DownloadHlsIndex`，由 `HlsDownloader` 在 Android 非 fMP4 下载场景中构建，并通过 `task.hlsIndex` 和 `task.hlsIndexPath` 随下载任务一起持久化。

它至少包含这些语义字段：

| 字段 | 含义 |
|---|---|
| `version` | 当前索引格式版本；老版本会被拒绝。 |
| `playlistFingerprint` | 本次解析得到的清单结构指纹，防止旧索引混用在新清单上。 |
| `targetDuration` | 清单目标时长。 |
| `mediaSequence` | 清单媒体序列起始编号。 |
| `segments` | 按写入顺序排列的分段元数据。 |

每个分段包含：

| 字段 | 含义 |
|---|---|
| `index` | 分片序号，从零开始，且与写入顺序一致。 |
| `offset` | 该分片在完整 TS 文件中的偏移量。 |
| `length` | 该分片长度，必须为正整数。 |
| `duration` | 该分片时长，必须为非负有限数值。 |
| `discontinuity` | 是否为 DISCONTINUITY 边界。 |

索引完整性校验会验证：

- version 等于 1。
- `mediaSequence` / `targetDuration` 是非负安全整数。
- `segments` 数量等于预期总数。
- 第 i 段的 index 等于 i。
- offset 严格递增且累加到文件大小。
- length 为正、duration 为非负、discontinuity 为布尔。
- 可选校验最终文件大小是否与累积 offset 一致。

校验通过的索引会生成一个标准 VOD 播放清单：

- 开头 `#EXTM3U`。
- `#EXT-X-VERSION:7`。
- 正确的 `TARGETDURATION`、`MEDIA-SEQUENCE` 和 `PLAYLIST-TYPE:VOD`。
- 每个分段提供 `EXTINF` 时长和 `EXT-X-BYTERANGE` 偏移。
- 遇到 discontinuity 插入 `#EXT-X-DISCONTINUITY`。
- 结尾 `#EXT-X-ENDLIST`。

```mermaid
erDiagram
  DOWNLOAD_HLS_INDEX {
    int version PK
    string playlist_fingerprint
    int target_duration
    int media_sequence
    array segments
  }

  HLS_SEGMENT {
    int index PK
    int offset
    int length
    float duration
    boolean discontinuity
  }

  DOWNLOAD_HLS_INDEX ||--o{ HLS_SEGMENT : contains
```

**图示来源**
- [localHlsIndex.ts:5-73](file://src/services/localHlsIndex.ts#L5-L73)

写入 `localHlsIndex.ts` 的流程使用 `.part.m3u8` 临时文件再加 rename：

1. 计算最终路径 `videoPath + ".m3u8"`。
2. 生成 `path.part`。
3. Base64 编码文本并写到 part。
4. rename 到最终文件名。
5. 任何失败都尝试清理 part，再抛出真实错误。

这使得索引文件也遵循“部分数据不会冒充完成品”的原则。

**本节来源**
- [localHlsIndex.ts:1-73](file://src/services/localHlsIndex.ts#L1-L73)
- [hlsDownloader.ts:955-1010](file://src/services/hlsDownloader.ts#L955-L1010)

## 中断恢复与崩溃重建

### 网络中断与常规暂停

单次分片超时常量是 30 秒，清单和密钥获取常量是 15 秒；主循环停滞阈值为 60 秒。每次分片请求发起时会刷新“最后活动时间”，以避免一次“30s 超时 + 退避重试”的正常节奏被误判为下载停滞。

分片级重试规则：

- 失败后立即进入 retry loop。
- `MAX_SEGMENT_RETRIES = 2`，即最多再试两回。
- 退避间隔为 `[500ms, 1500ms]`。
- 只有带有 `retryable` 或符合可重试语义的异常才会进入退避。
- 解密密失败不可重试：连续解密失败三次就切换到 DRM 或换线错误，而不是盲目重试 987 个分片。

### 浏览器刷新

Web 端的 `IdbBlobSink` 只在运行时内存里保存 `Blob[]`。刷新后内存消失，所以不能沿用旧内存数据续传；其 `begin` 方法会把 `actualStartBytes` 设为 0。

如果这次是 HLS 下载：

- `completedSegments`、`downloadedBytes`、`hlsTotalSegments` 等仍然保存在数据库的任务记录中。
- 但 Web 端 sink 不读 `.part`，也不支持 IndexedDB 里的旧 blob 接续。
- 因此 Web 环境下的 HLS 刷新通常等价于重新下载整集；Android 上如果使用 NativeFsSink，仍有可能基于 `.part` 和 index 恢复。

### Android 后台重启

Android 环境恢复主要依赖三个层：

1. `completedSegments` / `downloadedBytes`：即使进程杀死，下次启动时仍可从任务库加载。
2. `.part` 文件与最终成品：sink.begin 会再次比对磁盘和 DB。
3. `hlsIndex` / `hlsIndexPath`：如果本地索引与当前清单指纹匹配且部分有效，可作为 ts 分片的位置索引，避免逐段探测。

当清单指纹变化时，`HlsDownloader` 会显式认为旧分片索引不再可用，清理已完成分片、总字节数和 index，并标记 resumable 为 false——这意味着它宁愿重新下载，也不接受新旧 list 不匹配的拼接。

```mermaid
stateDiagram-v2
    [*] --> 初始化
    初始化 --> 解析清单 : 拉取 m3u8
    解析清单 --> 下载阶段 : 媒体分片可用
    下载阶段 --> 续传对齐 : 检测到 .part / completedSegments
    续传对齐 --> 下载阶段 : 对齐成功
    续传对齐 --> 重新下载 : .part 与 DB 不一致
    下载阶段 --> 合并与索引 : 所有分片写完
    合并与索引 --> 转封装 : fMP4 可交付
    下载阶段 --> 失败 : 不可重试错误
    失败 --> 待重试 : 可重试
    待重试 --> 解析清单
    合并与索引 --> 完成 : 最终产物确认
```

**图示来源**
- [hlsDownloader.ts:600-650](file://src/services/hlsDownloader.ts#L600-L650)
- [hlsDownloader.ts:1065-1247](file://src/services/hlsDownloader.ts#L1065-L1247)
- [downloadSink.ts:210-372](file://src/services/downloadSink.ts#L210-L372)

**本节来源**
- [hlsDownloader.ts:590-650](file://src/services/hlsDownloader.ts#L590-L650)
- [hlsDownloader.ts:1005-1247](file://src/services/hlsDownloader.ts#L1005-L1247)
- [downloadSink.ts:210-372](file://src/services/downloadSink.ts#L210-L372)

## 大文件回退策略与大小限制

### Web 端硬上限

`IdbBlobSink` 的单文件上限与全局常量 `DOWNLOAD_WEB_SIZE_WARN_BYTES` 保持一致（大约 1GB）。它在写任意分片时累加 size，超过就抛出存储配额错误，并在 finish 发生配额异常时主动清空 chunks，避免 IndexedDB 留下半截 Blob。

这个策略适合小体积下载和快速预览；对于长视频或高清剧集，代码的设计倾向是让 Android 原生文件系统下载完成后再使用原生媒体能力播放。

### Android 真实文件大小

Android 端没有同样的 1GB 硬拒绝，而是通过文件系统错误来体现限制。典型情况：

- 空间不足 → `E_STORAGE_QUOTA`。
- 文件名超限 → `E_NAME_TOO_LONG`。
- 插件未初始化或权限问题 → 归类为 `E_UNKNOWN`，由上层重试逻辑判断是否值得重试。

### 回退与降级

HLS 下载本身并不是简单的“大文件回退为另一后端”，而是根据平台、sink、容器类型和多阶段流程选择最佳写法：

| 条件 | 行为 |
|---|---|
| Web 且大于 1GB | `IdbBlobSink` 直接报配额错误，提示改用 App 下载。 |
| Android 非 fMP4 | 使用 `NativeFsSink` 写真实文件，并生成本地 `.m3u8` 索引。 |
| fMP4 已具备完整内容 | 优先走 `deliverRenamedArtifact`，只对内容进行复检；复检通过才改名成交付 MP4。 |
| 传统 TS 分片 | 调用原生转封装能力生成 MP4，再由交付层负责落库和清理输入。 |

```mermaid
flowchart TD
    Input["下载完成"] --> Platform{"是否 fMP4 且可检？"}
    Platform -->|"是"| Rename["deliverRenamedArtifact"]
    Platform -->|"否"| Remux["原生转封装"]
    Rename --> Verify["verifyRemuxedMedia"]
    Remux --> Deliver["deliverRemux"]
    Verify --> Decide["decideRemuxDelivery"]
    Deliver --> Decide
    Decide -->|"可交付"| Publish["发布 MP4 并改指文件路径"]
    Decide -->|"不可交付"| KeepTs["保留 .ts 原件"]
```

**图示来源**
- [remuxDelivery.ts:365-475](file://src/services/remuxDelivery.ts#L365-L475)
- [remuxDelivery.ts:23-110](file://src/services/remuxDelivery.ts#L23-L110)
- [downloadSink.ts:417-505](file://src/services/downloadSink.ts#L417-L505)

**本节来源**
- [downloadSink.ts:417-505](file://src/services/downloadSink.ts#L417-L505)
- [remuxDelivery.ts:23-110](file://src/services/remuxDelivery.ts#L23-L110)
- [remuxDelivery.ts:365-475](file://src/services/remuxDelivery.ts#L365-L475)

## 下载产物字节自检（B5）

### 设计动机与责任边界

B5 的目的是补全“完成态 ≠ 产物完整”的空缺。此前的 `checkCorruptedHlsTasks` 只在 `hlsTotalSegments` 存在时对部分 HLS 任务做分片索引判断，但对 D8 那样“记录跟着短产物落库”的假完成、直链任务和未完成分片记录的存量任务覆盖不足；`localMissingTaskOf` 又偏惰性、在播放时才暴露。

B5 的定位是**扫描已完成任务**，量出实际产物字节，与两条基准比较，并把“疑似不完整”写进任务记录的 `integrity` 标记。它**不改变任务 status**、不删除文件、也不会自动触发重下：误报只会让 UI 多一个徽标或筛选标签，避免自动回退造成“完成态被悄悄改掉”的更高代价。

```mermaid
flowchart TD
    Completed["已完成任务集合"] --> Reserved{"正在被谁占用？"}
    Reserved -->|"被安全候选/离线优化/后处理占用"| Skip["skipped +1"]
    Reserved -->|"空闲"| Measure["measureArtifact: 三态测量"]
    Measure -->|"undefined 无法测量"| Skip2["skipped +1"]
    Measure -->|"null 确找不到文件"| Judge["judgeArtifactBytes"]
    Measure -->|"number 量到字节"| MoveCheck{"路径是否在自检快照后移动？"}
    MoveCheck -->|"是，产物已换容器"| Skip3["skipped +1"]
    MoveCheck -->|"否"| Judge
    Judge --> Mark{"isSuspect?"}
    Mark -->|"是"| Persist["持久化 integrity.mark"]
    Mark -->|"否"| Clear["清除可疑标记"]
    Persist --> Emit["emit('integrity', task)"]
    Clear --> Emit
```

**图示来源**
- [downloadService.ts:720-810](file://src/services/downloadService.ts#L720-L810)
- [downloadService.ts:2004-2100](file://src/services/downloadService.ts#L2004-L2100)
- [downloadIntegrity.ts:1-150](file://src/shared/downloadIntegrity.ts#L1-L150)

### 扫描入口：`checkArtifactBytes`

`checkArtifactBytes` 的职责是批量遍历所有已完成任务，并对每条任务做“安全测量 + 判定 + 落库 + 报告”：

1. 并发读取已完成任务与仍在飞的任务。
2. 把“被安全重下的兄弟替换掉的旧产物”、正在离线优化中的产物、以及处于受跟踪后处理阶段（转封装 / 字幕）的任务排除掉，记作 `reserved` 和 `offline-file-in-use` 跳过项。
3. 对每条任务 `measureArtifact`。
4. 如果量不到（`undefined`）或任务路径在快照后已被转封装/候选晋升改写（`artifact-missing` 但路径已移动），跳过该条。
5. 对可度量条调用 `judgeArtifactBytes`，再用 `markOf` 转为 `DownloadIntegrityMark`。
6. 如果结论与旧 `integrity` 相同，不写库；否则重读 fresh 任务后更新标记和时间戳。
7. 发出 `type: 'integrity'` 事件，让 UI 立刻刷新该行。
8. 累计 `scanned` / `detected` / `cleared` / `skipped` / `errored`，并以对象形式记录日志。

其中 `reserved` 排除的是“正在用这条记录的文件做安全重下基线”的 sibling；`isOfflineFileInUse` 排除被离线优化占用的产物。这样做的目的是避免“正被重写/替换”的半截文件被误判为不完整。

| 指标 | 含义 |
|---|---|
| `scanned` | 参与本轮扫描的已完成任务数。 |
| `detected` | 新增或被重新判为“疑似不完整”的条数。 |
| `cleared` | 之前被标记、本轮测到没问题因而清除了怀疑标记的条数。 |
| `skipped` | 没有可测量句柄、产物正被占用、或路径刚被改写的条数。 |
| `errored` | 逐条 try/catch 吞掉的异常条数，确保自检故障不阻断启动链路。 |

**本节来源**
- [downloadService.ts:720-810](file://src/services/downloadService.ts#L720-L810)
- [downloadService.ts:2004-2100](file://src/services/downloadService.ts#L2004-L2100)
- [downloadIntegrity.ts:88-150](file://src/shared/downloadIntegrity.ts#L88-L150)

### 产物测量：`measureArtifact` 的三态

`measureArtifact(task)` 返回值定义清晰，不应被笼统解释成“文件大小”：

| 返回值 | 含义 | 判定口径 |
|---|---|---|
| `number` | 量到了产物字节。 | 真实命中某个存在文件。 |
| `null` | 记录指向的产物确实不在。 | 走到“找不到文件”分支并确知至少一个候选 path 都不存在。 |
| `undefined` | 这条记录没有可量的句柄。 | Web 端 non-filesystem 任务没有 `blobKey`、Android 非原生环境没有 `filePath`/`remux.mp4Path`、`stat` 抛权限/配额错误等。 |

区分后两者的原因很重要：

- `null` 是**明确否定**：证据说“这里有个文件应该存在但没找到”。
- `undefined` 是**信息不足**：不能证明文件一定丢失，可能是当前 sink 根本不暴露路径；此时应跳过整条任务，不让竞态、权限失败或未知上下文洗成“产物丢失”假报。

Web 端逻辑：如果 sink 不是 `filesystem`，检查 `task.blobKey`；找不到 blob key 返回 `undefined`，否则查 IndexedDB，有记录返回 `size`，没有返回 `null`。

Android 端逻辑：非原生环境直接返回 `undefined`；否则优先查 `task.filePath`，再回退查 `task.remux?.mp4Path`。只要任意候选 `stat().exists === true`，就返回文件大小；否则如果至少有一个 candidate，返回 `null`，否则返回 `undefined`。

这解释了为什么“转封装交付后 .ts 被替换成 .mp4”不会被轻易报成 artifact-missing：产物可能移到 `remux.mp4Path`，而且服务还会用 `isPathMovedSince` 在 null 命中后二次确认路径是否被改写。

```mermaid
flowchart TD
    Task["measureArtifact(task)"] --> SinkType{"sink 是 filesystem？"}
    SinkType -->|"否"| BlobKey{"有 blobKey？"}
    BlobKey -->|"否"| Undef["return undefined"]
    BlobKey -->|"是"| CheckBlob["blobRepo.get(blobKey)"]
    CheckBlob --> HasBlob{"Blob 存在？"}
    HasBlob -->|"是"| Num["return size"]
    HasBlob -->|"否"| Null["return null"]
    SinkType -->|"是"| Native{"isNative()？"}
    Native -->|"否"| Undef2["return undefined"]
    Native -->|"是"| Paths["候选：filePath, remux.mp4Path"]
    Paths --> None{"有候选？"}
    None -->|"否"| Undef3["return undefined"]
    None -->|"是"| TryStat["逐一 stat(path)"]
    TryStat --> Found{"任一 exists？"}
    Found -->|"是"| Size["return info.size"]
    Found -->|"否"| SomeCandidate{"至少一个候选？"}
    SomeCandidate -->|"是"| Null2["return null"]
    SomeCandidate -->|"否"| Undef4["return undefined"]
```

**图示来源**
- [downloadService.ts:732-763](file://src/services/downloadService.ts#L732-L763)

**本节来源**
- [downloadService.ts:732-763](file://src/services/downloadService.ts#L732-L763)

### 判定基准：self-baseline × 0.7 与 peer median × 0.4

`judgeArtifactBytes` 使用两个实测存在的数据源，而不是依赖 `estimatedBytes`（因为记录中普遍仍是 `null`）：

| 基准 | 计算方式 | 阈值 | 意图 |
|---|---|---:|---|
| **记录自称字节** | `Math.max(totalBytes, downloadedBytes)`，两者都小于或等于 0 时按 0 算。 | `< recordedBytes × 0.7` | 抓已完成产物“完成时被截断、换掉、残留短版”等问题。 |
| **同作品兄弟中位字节** | 同 `mediaId`、排除自身、排除 `<1 KiB` 记录后的 `recordedBytesOf`，取数学中位数。 | `< median × 0.4` 且样本 ≥ 3 | 抓 D8 型假完成：单条记录自洽，但明显比同剧其它集短很多。 |

判定优先级：

1. 如果 `artifactBytes === null`，直接判 `artifact-missing`。
2. 如果 `recordedBytes ≥ 1024` 且 `artifactBytes < recordedBytes × 0.7`，判 `artifact-short`。
3. 如果兄弟样本 ≥ 3 且 `median > 0` 且 `artifactBytes < median × 0.4`，判 `peer-outlier`。
4. 记录字节太小且兄弟不足：没有可比基准，判 `ok`，留给未来攒够兄弟再检。

关键边界：

- 阈值是“小于”，等于阈值放行；`INTEGRITY_SHORT_RATIO = 0.7`，`INTEGRITY_PEER_RATIO = 0.4`。
- `INTEGRITY_PEER_MIN_PEERS = 3`。
- `MIN_BASELINE_BYTES = 1024`：低于 1 KiB 的记录视为没有估算，不参与 self-baseline 自检。
- `ratio` 保留两位小数，便于展示和日志。
- `artifact-short` 优先于 `peer-outlier`；同一任务两个基准都命中时，report 的是更贴近的那条。
- `isSuspectTask` 只看“记录状态已是 `completed` 且 `integrity.state === 'suspect'`”，避免“重下中同一行描述旧产物”继续挂徽标。

```mermaid
flowchart TD
    A["artifactBytes"] --> N{"是否为 null？"}
    N -->|"是"| M["mark suspect('artifact-missing')"]
    N -->|"否"| Self["recorded = max(total, downloaded)"]
    Self --> Min{"recorded ≥ 1024？"}
    Min -->|"否"| Peers{"peers ≥ 3？"}
    Min -->|"是"| Short{"artifact < recorded × 0.7？"}
    Short -->|"是"| MS["mark suspect('artifact-short')"]
    Short -->|"否"| Peers2{"peers ≥ 3？"}
    Peers -->|"否"| OK["ok"]
    Peers2 -->|"否"| OK
    Peers2 -->|"是"| Med["median(sibling bytes)"]
    Med --> Zero{"median > 0 且 artifact < median × 0.4？"}
    Zero -->|"是"| MP["mark suspect('peer-outlier')"]
    Zero -->|"否"| OK2["ok"]
```

**图示来源**
- [downloadIntegrity.ts:53-100](file://src/shared/downloadIntegrity.ts#L53-L100)

**本节来源**
- [downloadIntegrity.ts:1-100](file://src/shared/downloadIntegrity.ts#L1-L100)

### 持久化：`markOf`、`isSameVerdict` 与 integrityLabel

`markOf(judgement, checkedAt)` 把纯判定结果转为可落库的 `DownloadIntegrityMark`：

- ok 判定只写 `state: 'ok'` 和 `checkedAt`。
- suspect 判定携带 `reason` / `artifactBytes` / `expectedBytes` / `ratio` / `checkedAt`。

`isSameVerdict(previous, next)` 减少无谓写库：只要两者都是 suspect 且 reason 与 expectedBytes 完全一样，就算 `checkedAt` 刷新了，也不再视作“结论变化”。只有 state 变化、reason 变化或 expectedBytes 变化才触达后续持久化。

`integrityLabelOf` 统一给出三条用户可见文案：

| reason | 文案 |
|---|---|
| `artifact-missing` | “疑似不完整：产物文件已丢失” |
| `peer-outlier` | “疑似不完整：仅同作品其它集的 `X%`，疑似分片缺失” |
| `artifact-short` | “疑似不完整：仅记录字节的 `X%`” |

这三处文案与 DownloadItem 徽标、详情弹层、日志三处共用，避免各写一套显示逻辑。

**本节来源**
- [downloadIntegrity.ts:100-150](file://src/shared/downloadIntegrity.ts#L100-L150)

### 展示收口：DownloadsView 与徽标筛选

`DownloadsView.vue` 并不自行实现 B5 业务判断，而是通过 `shared/downloadIntegrity.ts` 提供的 `isSuspectTask` 与 `integrityLabelOf` 统一呈现：

| UI 区域 | 行为 |
|---|---|
| 详情页 | 用 `detailIntegrityNote = integrityLabelOf(detailTask.value.integrity)` 渲染警告行；`detailSuspect = isSuspectTask(...)` 控制完整行与“重新下载”按钮出现。 |
| 筛选入口 | 计算 `hasSuspect = downloads.tasks.some(isSuspectTask)`，有可疑任务时追加“不完整”页签。 |
| 筛选分组 | 按 suspect 分组时只保留 `status === 'completed' && integrity.state === 'suspect'` 的任务；重下/暂停中的历史标记不被纳入可见集合。 |
| 交互入口 | 针对 `isSuspectTask(task)` 且当前不忙的任务，弹出“将清空进度并重新下载，原文件会被覆盖”的确认对话框。 |

需要注意：**徽标只显示已完成可疑任务**，不是所有有 integrity 标记的任务。测试用例明确覆盖了 downloading/paused/stale 状态应隐藏徽章。

```mermaid
flowchart TD
    Row["下载行"] --> Check["isSuspectTask(row)"]
    Check -->|"是"| Chip["显示『疑似不完整』徽标"]
    Check -->|"否"| NoChip["不显示徽标"]
    Filter["筛选『不完整』"] --> Group["buildDownloadRecordGroups({filter:'suspect'})"]
    Group --> Visible["只保留 completed + suspect 行"]
```

**图示来源**
- [DownloadsView.vue:47-88](file://src/views/DownloadsView.vue#L47-L88)
- [DownloadsView.vue:186-192](file://src/views/DownloadsView.vue#L186-L192)
- [DownloadsView.vue:661-670](file://src/views/DownloadsView.vue#L661-L670)
- [DownloadsView.vue:1138-1194](file://src/views/DownloadsView.vue#L1138-L1194)
- [downloadIntegrityUi.spec.ts:66-108](file://tests/unit/downloadIntegrityUi.spec.ts#L66-L108)

**本节来源**
- [DownloadsView.vue:47-88](file://src/views/DownloadsView.vue#L47-L88)
- [DownloadsView.vue:186-192](file://src/views/DownloadsView.vue#L186-L192)
- [DownloadsView.vue:661-670](file://src/views/DownloadsView.vue#L661-L670)
- [DownloadsView.vue:1138-1194](file://src/views/DownloadsView.vue#L1138-L1194)
- [downloadIntegrityUi.spec.ts:1-108](file://tests/unit/downloadIntegrityUi.spec.ts#L1-L108)

## 组件关系图

```mermaid
classDiagram
    class HlsDownloader {
        +run(task, signal) Promise<void>
        +selectVariant(variants, quality)
        -fetchManifestText(url, headers, proxyBase, fetchImpl, signal, label)
        -fetchResourceWithFallback(...)
        -decryptAes128(data, key, iv) Uint8Array
    }

    class NativeFsSink {
        +kind : filesystem
        +begin(init) BeginResult
        +write(chunk) void
        +flush() void
        +truncateTo(size) void
        +finish() FileInfo
        +suspend() void
        +abort() void
        -resetToZero() void
        -adoptPromotedArtifact(task, startBytes) number|null
    }

    class IdbBlobSink {
        +kind : idb-blob
        +begin(init) BeginResult
        +write(chunk) void
        +finish() FileInfo
        +suspend() void
        +abort() void
    }

    class LocalHlsIndex {
        +buildLocalHlsManifest(index, videoPath) string
        +isCompleteLocalHlsIndex(index, expectedSegments, fileSize) boolean
        +writeLocalHlsIndex(videoPath, index) string
    }

    class RemuxDelivery {
        +decideRemuxDelivery(input) RemuxDecision
        +deliverRemux(args) RemuxDelivery
        +deliverRenamedArtifact(args) RemuxDelivery
        +reconcileRemuxDeliveries(deps) Summary
    }

    class DownloadService {
        +checkArtifactBytes() ArtifactScanReport
        -measureArtifact(task) Promise<number|null|undefined>
    }

    class DownloadIntegrity {
        +recordedBytesOf(task) number
        +siblingBytesOf(task, completed) number[]
        +judgeArtifactBytes(task, artifactBytes, siblings)
        +markOf(judgement, checkedAt) DownloadIntegrityMark
        +isSameVerdict(prev, next) boolean
        +isSuspectTask(task) boolean
        +integrityLabelOf(mark) string
    }

    HlsDownloader --> NativeFsSink : "Android 分片写入"
    HlsDownloader --> IdbBlobSink : "Web 分片写入"
    HlsDownloader --> LocalHlsIndex : "构建 & 校验本地索引"
    HlsDownloader --> RemuxDelivery : "fMP4/TS 交付"
    NativeFsSink --> RemuxDelivery : "转封装产物归属"
    IdbBlobSink ..> RemuxDelivery : "Web 通常不走原生转封装"
    DownloadService --> DownloadIntegrity : "字节自检判定层"
```

**图示来源**
- [hlsDownloader.ts:590-1450](file://src/services/hlsDownloader.ts#L590-L1450)
- [downloadSink.ts:30-505](file://src/services/downloadSink.ts#L30-L505)
- [localHlsIndex.ts:5-73](file://src/services/localHlsIndex.ts#L5-L73)
- [remuxDelivery.ts:23-475](file://src/services/remuxDelivery.ts#L23-L475)
- [downloadService.ts:720-810](file://src/services/downloadService.ts#L720-L810)
- [downloadIntegrity.ts:1-150](file://src/shared/downloadIntegrity.ts#L1-L150)

**本节来源**
- [hlsDownloader.ts:23-120](file://src/services/hlsDownloader.ts#L23-L120)
- [downloadSink.ts:30-505](file://src/services/downloadSink.ts#L30-L505)
- [localHlsIndex.ts:5-73](file://src/services/localHlsIndex.ts#L5-L73)
- [remuxDelivery.ts:23-475](file://src/services/remuxDelivery.ts#L23-L475)
- [downloadService.ts:2004-2100](file://src/services/downloadService.ts#L2004-L2100)
- [downloadIntegrity.ts:1-150](file://src/shared/downloadIntegrity.ts#L1-L150)

## 依赖关系分析

```mermaid
graph LR
    Sub["业务调用方<br/>下载引擎 / 视图 / 服务"] --> HDL["hlsDownloader.ts"]
    HDL --> LIDX["localHlsIndex.ts"]
    HDL --> DPKG["downloadPlugin.ts"]
    HDL --> DSNK["downloadSink.ts"]
    HDL --> RMX["remuxDelivery.ts"]
    DSINK --> FSAPI["fs.ts"]
    DSINK --> IDB["blobRepo"]
    HDL --> NET["Fetch / LocalProxy"]
    DSV["downloadService.ts"] --> DI["downloadIntegrity.ts"]
    DVW["DownloadsView.vue"] --> DI
```

**图示来源**
- [hlsDownloader.ts:23-45](file://src/services/hlsDownloader.ts#L23-L45)
- [downloadSink.ts:43-65](file://src/services/downloadSink.ts#L43-L65)
- [localHlsIndex.ts:1-4](file://src/services/localHlsIndex.ts#L1-L4)
- [remuxDelivery.ts:23-45](file://src/services/remuxDelivery.ts#L23-L45)
- [downloadService.ts:720-810](file://src/services/downloadService.ts#L720-L810)
- [DownloadsView.vue:47-88](file://src/views/DownloadsView.vue#L47-L88)

耦合点需要注意：

- `HlsDownloader` 通过注入 `fetchImpl`、`createSinkImpl`、`now` 降低测试难度。
- `downloadSink.ts` 既是 Android 下载后端，也是 Web blob 后端，还承担容器 MIME 判断和本地路径命名规范。
- `localHlsIndex.ts` 只关注 TS 分片元数据，不依赖网络层，因此可以被修复、迁移、替换等多个服务复用。
- `remuxDelivery.ts` 是转封装结果的唯一结算口径；它使“新下载”和“存量迁移”两条线共用交付一致性。
- `downloadService.checkArtifactBytes` 把测量、权限/配额异常和路径竞争都放在业务层，纯判定逻辑下沉到 `downloadIntegrity.ts`，UI 再通过 `isSuspectTask` / `integrityLabelOf` 展示。
- DownloadsView 只消费函数结果，不承担判定决策，避免 View 变成第二个判定中心。

潜在的循环依赖在这里被拆解为分层函数组合，而不是类之间互相引用；例如 `localHlsIndex` 不会被 `hlsDownloader` 以外的文件反向强依赖其内部实现细节，只是通过公开工具函数接入。

**本节来源**
- [hlsDownloader.ts:23-45](file://src/services/hlsDownloader.ts#L23-L45)
- [downloadSink.ts:43-65](file://src/services/downloadSink.ts#L43-L65)
- [downloadService.ts:2004-2100](file://src/services/downloadService.ts#L2004-L2100)
- [downloadIntegrity.ts:1-150](file://src/shared/downloadIntegrity.ts#L1-L150)
- [DownloadsView.vue:47-88](file://src/views/DownloadsView.vue#L47-L88)

## 性能与高延迟网络调整

### 默认并发与超时

| 参数 | 默认值 | 作用 |
|---|---:|---|
| `parallelSegments` | 6 | 并行分片并发数；由 `HlsDownloaderDeps.parallelSegments` 提供。 |
| `SEGMENT_FETCH_TIMEOUT_MS` | 30,000 ms | 单个分片下载超时，触发重试。 |
| `MANIFEST_KEY_TIMEOUT_MS` | 15,000 ms | 清单、密钥、初始化分片获取超时。 |
| `STALL_TIMEOUT_MS` | 60,000 ms | 主循环无活动时的停滞阈值。 |
| `MAX_SEGMENT_RETRIES` | 2 | 每片最多重试次数。 |
| `RETRY_BACKOFF_MS` | `[500, 1500]` | 重试间隔。 |
| `WRITE_BUFFER_LIMIT` | 512KB | NativeFsSink 合并落盘缓冲区。 |

### 高延迟网络下的建议

在高 RTT、弱网或远端限流环境下：

1. **不要盲目提高并发。** 每条分片都可能触发 30 秒超时和多次重试；12~18 路并发叠加 2 次重试很容易把服务器打挂，或被限流/鉴权拒绝。
2. **可适当增加超时。** 如果服务器稳定但速度慢，增大 `SEGMENT_FETCH_TIMEOUT_MS` 比提升并发更稳。
3. **适度缩小并发。** 移动网络下可把并发降到 2~4，减少连接建立开销和服务器压力。
4. **关注停滞阈值。** 停滞判断基于“发起请求”，因此在正常退避重试期间不应误判停滞；但若并发过低，要确认分片确实持续在发起，否则会接近 60 秒停滞阈值。
5. **谨慎对待重试。** 如果服务器返回 401/403/429，短时间内频繁重试可能加重惩罚。应优先检查鉴权链、Referer、User-Agent、Token 有效期，而不是无限扩大 `MAX_SEGMENT_RETRIES`。
6. **Web 端特别注意内存增长。** 每个分片都会复制一份 `Uint8Array` 并放入 `Blob[]`；高并发下内存峰值约为“并发 × 平均分片大小”。

B5 自检本身不会在网络层并发大量下载：它主要调用 `downloadRepo.listByStatus`、`blobRepo.get` 和 `stat`；由于单条任务 try/catch，异常只计入 `errored`，不会中断后续任务。不过要注意，自检是对“所有已完成任务”逐个测量，如果本地产物很多且磁盘 IO 慢，应预期启动链路耗时上升。

**本节来源**
- [hlsDownloader.ts:120-160](file://src/services/hlsDownloader.ts#L120-L160)
- [hlsDownloader.ts:590-760](file://src/services/hlsDownloader.ts#L590-L760)
- [downloadSink.ts:330-372](file://src/services/downloadSink.ts#L330-L372)
- [downloadSink.ts:435-475](file://src/services/downloadSink.ts#L435-L475)
- [downloadService.ts:2004-2100](file://src/services/downloadService.ts#L2004-L2100)

## 调试清单

### CORS、User-Agent、Referer 与鉴权头

- `HlsDownloader` 通过 `resourceHeaders(extra)` 把 task 自带的 headers 附加到清单、密钥和初始化分片请求。
- 分片 Range 请求会在现有 headers 基础上额外添加 Range 头。
- 如果走本机回环代理，headers 传递会有区别：代理模式下 `resourceHeaders()` 返回空对象，因为代理侧负责携带上下文；直连模式才附加 `task.headers`。
- 客户端侧调试时，优先确认清单是否被拦截器改为错误页、是否缺少鉴权头、Referer/CORS 头是否被浏览器或代理剥离。

建议的检查步骤：

1. 比较 manifest URL 与分片 URL 的 Host、Scheme、Path 差异。
2. 检查首次拉取清单后，分支变体 URL 和分片 URL 是否仍带正确鉴权参数。
3. 确认代理是否改写 `/p/{token}/...` 后未正确还原上游 URL。
4. 观察 401、403、429 是否集中发生在某个域名。
5. 在 `fetchResourceWithFallback` 外部增加通用日志时，注意脱敏鉴权头和签名 URL。

### 分段顺序与时间戳

`HlsDownloader` 不会按“分片到达时间”决定写入顺序，而是维护 `nextWriteIndex`：

- 已完成的 index 放入 `doneSet`。
- 未完成分片放进 `pendingSegments`。
- 每个分片带着自身 `index` 返回。
- `settled` 队列只用来暂存，但最终按 `index` 顺序推进 `nextWriteIndex`。
- `hlsIndex.segments` 也是按 index、offset、length 顺序写入。
- `isCompleteLocalHlsIndex` 要求第 i 段的 index 必须等于 i，确保本地播放清单顺序正确。

如果播放出现花屏、跳帧或前后颠倒，应优先检查：

1. `#EXT-X-MEDIA-SEQUENCE` 是否正确。
2. `#EXT-X-DISCONTINUITY` 是否被当作分隔段。
3. `#EXT-X-BYTERANGE` 的 offset 是否连续递增。
4. `hlsIndex.segments` 的 index 和 offset 是否符合单调递增规则。

### 常见症状对照表

| 现象 | 可能原因 | 优先看哪一层 |
|---|---|---|
| 任务完成但不能播放 | 解密失败、TS 包错位、fMP4 box 头不匹配、伪完成重复片段。 | `screenSegmentBytes` / 解密计数 / 重复指纹判定。 |
| 进度停在某个分片 | 该分片 URL 失效、鉴权过期、CORS 或 Range 不支持。 | 分片请求日志 + 清单 base URL 解析。 |
| 刷新后全量重下 | Web 端 `begin` 总是从 0 开始。 | IdbBlobSink 或任务索引是否持久化到数据库。 |
| 文件变大但不能播放 | 末尾残缺 TS 包、CDN 前置非法字节。 | 结构校验、`stripSegmentPrefix` 日志。 |
| 转封装后 `.ts` 还在 | 复检不过、落库失败、输入删除失败。 | `remuxDelivery` 的对账日志。 |
| 列表出现「疑似不完整」徽标 | 产物 short / missing / peer-outlier 或已有可疑标记未及时清除。 | `integrityLabelOf` / DownloadItem 徽标 / Download 筛选。 |
| 自检把换容器的产物误报为丢失 | 自检快照与路径修改之间存在竞态。 | `isPathMovedSince` + `remux.mp4Path` 路径检查。 |

**本节来源**
- [hlsDownloader.ts:1085-1247](file://src/services/hlsDownloader.ts#L1085-L1247)
- [hlsDownloader.ts:668-760](file://src/services/hlsDownloader.ts#L668-L760)
- [localHlsIndex.ts:11-33](file://src/services/localHlsIndex.ts#L11-L33)
- [downloadSink.ts:330-372](file://src/services/downloadSink.ts#L330-L372)
- [downloadService.ts:720-810](file://src/services/downloadService.ts#L720-L810)

## 故障排查

### 清单损坏或结构变化

当新清单与之前记录的结构指纹不一致时，`HlsDownloader` 不会沿用旧 `completedSegments` 和 `hlsIndex`，而是把下载状态复位：

- 清零 `downloadedBytes` / `totalBytes`。
- 清空 `completedSegments`。
- 清零 `hlsTotalSegments`。
- 更新当前清单指纹。
- 清除 `hlsIndex` 和 `hlsIndexPath`。
- 禁用 resumable。

这样设计的理由是：清单可能换了变体、增减分片、改变 container 或更换 init segment，旧下载产物不能再安全拼接。

### 本地索引损坏

重建与恢复流程大致如下：

1. 检查 `task.hlsIndex.version === 1`。
2. 检查 `playlistFingerprint` 与当前解析结果一致。
3. 检查 `segments` 数量大于 0。
4. 若存在已完成的连续前缀，则以该前缀作为 `completedCount`。
5. 若 `isCompleteLocalHlsIndex(hlsIndex, completedCount)` 失败，丢弃旧索引并重建空索引。
6. 后续每个写成功的分片都要补进 `hlsIndex.segments`，并记录 offset、length、duration 和 discontinuity。
7. 每轮保存进度时把 patch 后的 `hlsIndex` 和 `hlsIndexPath` 一并落库。

一旦索引不完整，后续播放无法直接由 index 生成 VOD 播放清单；此时应按“碎片缺失”策略重新补齐缺失片段。若整个清单结构已变化，则不应尝试重建索引，而是整体重下。

```mermaid
flowchart TD
    Load["加载 hlsIndex"] --> Valid{"version 与指纹匹配？"}
    Valid -->|"否"| RebuildNull["抛弃旧索引"]
    Valid -->|"是"| Count["计算连续完成前缀"]
    Count --> Complete{"isCompleteLocalHlsIndex 通过？"}
    Complete -->|"否"| RebuildNull
    Complete -->|"是"| Use["按已有连续分片继续"]
    RebuildNull --> New["新建空 local index"]
    Use --> DownloadNext["继续写下一个分片"]
    New --> DownloadNext
```

**图示来源**
- [hlsDownloader.ts:955-1010](file://src/services/hlsDownloader.ts#L955-L1010)
- [hlsDownloader.ts:1080-1100](file://src/services/hlsDownloader.ts#L1080-L1100)
- [localHlsIndex.ts:11-33](file://src/services/localHlsIndex.ts#L11-L33)

### 播放地址转换与本地回放

当 HLS 已下载到本地时，本地播放侧会使用 `buildLocalHlsManifest` 构造稳定的 VOD 清单：

- 目标目录是最终视频文件的同级 `.m3u8`。
- 片段名来自 `videoPath.split('/')` 的最后一部分，并做 encodeURI。
- 每个片段带上字节范围和时长。
- 本地播放地址应优先指向生成的 `localHlsIndexPathOf(path)`，而不是原始 CDN URL；这样可以避开直链过期、签名过期和远程鉴权。

本地播放还受限于播放能力：fMP4 和 TS 的解码路径不同，`remuxDelivery.ts` 会在转封装失败或能力不可用时尽量保留 `.ts` 原件，由播放层按容器选择解码器。

**本节来源**
- [localHlsIndex.ts:11-47](file://src/services/localHlsIndex.ts#L11-L47)
- [remuxDelivery.ts:365-475](file://src/services/remuxDelivery.ts#L365-L475)

### 自检标记长期挂在“重下中”的任务上

如果用户在标记为 suspect 后点击“重新下载”，任务状态会离开 `completed`；此时 `isSuspectTask` 应返回 false，徽标应消失。这正是为什么 UI 层的判定必须是 `task.status === 'completed' && task.integrity?.state === 'suspect'`，而不能只看 `integrity`。

测试用例覆盖了 downloading、paused、stale 三种状态，都应隐藏徽标；“不完整”筛选也只保留 `completed + suspect` 的行。

```mermaid
flowchart TD
    OldRow["旧产物 suspect 标记"] --> UserReplay["用户点击重新下载"]
    UserReplay --> ChangedState["task.status 变为 queued/downloading..."]
    ChangedState --> NewCheck["isSuspectTask(task)"]
    NewCheck --> NotCompleted["status !== 'completed'"]
    NotCompleted --> HideBadge["隐藏徽标 + 移除筛选可见性"]
```

**图示来源**
- [DownloadsView.vue:87-88](file://src/views/DownloadsView.vue#L87-L88)
- [downloadIntegrity.ts:120-127](file://src/shared/downloadIntegrity.ts#L120-L127)
- [downloadIntegrityUi.spec.ts:72-96](file://tests/unit/downloadIntegrityUi.spec.ts#L72-L96)

**本节来源**
- [DownloadsView.vue:87-88](file://src/views/DownloadsView.vue#L87-L88)
- [downloadIntegrity.ts:120-150](file://src/shared/downloadIntegrity.ts#L120-L150)
- [downloadIntegrityUi.spec.ts:66-108](file://tests/unit/downloadIntegrityUi.spec.ts#L66-L108)

## 实操示例

### 添加新的 HLS 源 URL

操作步骤：

1. 准备有效的 master playlist URL 或 media playlist URL。
2. 确保该 URL 能被应用发出请求访问；必要时检查网络代理、防火墙、DNS 和证书。
3. 设置 `task.headers`，使其能够绕过防盗链、Signature、Referer 限制。
4. 如果需要限速或并发控制，注入 `parallelSegments` 和 `quality`：
   - 低延迟局域网可调高并发；弱网调低。
   - `max` 选择最高码率；`auto` 与 P1-6 质量策略结合。
5. 确认 `task.sink`：Android 上用 `filesystem`；Web 开发或小文件测试可用 `idb-blob`。
6. 监控首次拉取的 manifest、变体、init segment、密钥和首批分片 URL。

关键检查点：

- manifest 是否被拦截为 HTML。
- 变体 URL 是否在本地代理后被还原为上游 URL。
- 分片 URL 是否正确继承鉴权信息。
- 响应 Content-Type 是否是 TS、fMP4 或允许的媒体类型。

参考位置：

- [hlsDownloader.ts:600-760](file://src/services/hlsDownloader.ts#L600-L760)
- [hlsDownloader.ts:1065-1247](file://src/services/hlsDownloader.ts#L1065-L1247)

**本节来源**
- [hlsDownloader.ts:600-760](file://src/services/hlsDownloader.ts#L600-L760)
- [hlsDownloader.ts:1065-1247](file://src/services/hlsDownloader.ts#L1065-L1247)

### 启用 HLS 缓存与本地清单回放

这里的“HLS 缓存”在实现上更接近“本地分片索引 + 本地 TS 文件”：

1. 在 Android 环境启动 HLS 下载，sink 为 `filesystem`。
2. 下载完成后确认：
   - 最终视频文件存在。
   - `videoPath + ".m3u8"` 生成成功。
   - `task.container` 与产物容器一致。
3. 后续本地播放优先使用 `buildLocalHlsManifest` 生成的清单路径。
4. 若清单文件丢失，可在恢复流程中依据现有 `.ts` 重建 `hlsIndex`，前提是分段顺序、偏移和时长可推断且未被破坏。

注意：这不是“透明缓存 CDNs”，而是“把分片落到本地并生成 VOD 播放清单”。它依赖文件完整性和索引一致性。

参考位置：

- [localHlsIndex.ts:5-73](file://src/services/localHlsIndex.ts#L5-L73)
- [hlsDownloader.ts:955-1010](file://src/services/hlsDownloader.ts#L955-L1010)

**本节来源**
- [localHlsIndex.ts:5-73](file://src/services/localHlsIndex.ts#L5-L73)
- [hlsDownloader.ts:955-1010](file://src/services/hlsDownloader.ts#L955-L1010)

### 定位某个分片丢失

步骤：

1. 查看任务记录中的 `completedSegments`，确认缺失的具体 index。
2. 查看 `hlsIndex.segments` 中该 index 对应的 offset 和 length 是否存在。
3. 检查对应分片 URL 是否曾返回 404/401/403/429。
4. 如果 index 不存在但 `.part` 存在，确认 `isCompleteLocalHlsIndex` 是否因 index 缺失被判定为不完整。
5. 如果清单指纹已变化，不要尝试局部恢复，应接受整体重下。
6. 如果仅是某个分片超时失败，确认它是否触发了退避重试；若连续失败超过两次，则按当前错误处理，可能需要修复链接或鉴权。

参考位置：

- [hlsDownloader.ts:1080-1140](file://src/services/hlsDownloader.ts#L1080-L1140)
- [hlsDownloader.ts:1180-1247](file://src/services/hlsDownloader.ts#L1180-L1247)
- [localHlsIndex.ts:11-33](file://src/services/localHlsIndex.ts#L11-L33)

**本节来源**
- [hlsDownloader.ts:1080-1247](file://src/services/hlsDownloader.ts#L1080-L1247)
- [localHlsIndex.ts:11-33](file://src/services/localHlsIndex.ts#L11-L33)

### 检查 localHlsIndex 记录

推荐检查字段：

| 检查项 | 正确状态 |
|---|---|
| `version` | 等于 1 |
| `playlistFingerprint` | 与当前解析出的 playlist fingerprint 相同 |
| `mediaSequence` | 非负安全整数 |
| `targetDuration` | 非负整数 |
| `segments.length` | 等于预期分片数 |
| 每个 segment.index | 等于数组索引 i |
| 每个 segment.offset | 严格单调递增 |
| 每个 segment.length | 正整数 |
| 每个 segment.duration | 非负有限数 |
| 每个 segment.discontinuity | 布尔值 |
| 最后一个 offset + length | 等于文件大小（可选校验） |

如果上述任一项不成立，播放侧应视索引损坏，优先按“重建或重下”处理，而不是信任损坏的 byterange。

参考位置：

- [localHlsIndex.ts:11-33](file://src/services/localHlsIndex.ts#L11-L33)
- [hlsDownloader.ts:1140-1247](file://src/services/hlsDownloader.ts#L1140-L1247)

**本节来源**
- [localHlsIndex.ts:11-33](file://src/services/localHlsIndex.ts#L11-L33)
- [hlsDownloader.ts:1140-1247](file://src/services/hlsDownloader.ts#L1140-L1247)

### 检查下载产物字节自检结果

B5 自检的典型工作流是启动链路中调用 `downloadService.checkArtifactBytes()`，然后在 UI 上监听 `integrity` 事件或直接订阅下载库的更新。

操作步骤：

1. 确认目标任务是 `status === 'completed'`。
2. 如果 sink 是 `filesystem`，确认它是原生环境且有 `task.filePath`；如果没有文件路径，`measureArtifact` 会返回 `undefined` 并被记为 skipped，不代表产物丢失。
3. 如果 sink 是 `idb-blob`，确认有 `task.blobKey`；没有 blobKey 同样是 skipped。
4. 如果 `integrity.state === 'suspect'`，检查 `integrity.reason`：
   - `artifact-missing`：产物文件找不到了。
   - `artifact-short`：文件存在但小于记录字节的 70%。
   - `peer-outlier`：在同作品已完成兄弟中位数面前短于 40%，且样本数 ≥ 3。
5. 如果徽标出现在“正在下载”或“暂停”的任务上，属于显示问题；`isSuspectTask` 应屏蔽这些非 completed 状态。
6. 如果想复现“路径移动误报”的规避逻辑，可手动检查 `task.filePath` 和 `task.remux?.mp4Path`：若前者不存在、后者存在，并且产品路径在自检开始时被改写成新产物，那么该任务会被跳过，而不是被记为 artifact-missing。

参考位置：

- [downloadService.ts:732-810](file://src/services/downloadService.ts#L732-L810)
- [downloadService.ts:2004-2100](file://src/services/downloadService.ts#L2004-L2100)
- [downloadIntegrity.ts:1-150](file://src/shared/downloadIntegrity.ts#L1-L150)
- [Tests: downloadIntegrity.spec.ts](file://tests/unit/downloadIntegrity.spec.ts#L1-L189)
- [Tests: downloadIntegrityUi.spec.ts](file://tests/unit/downloadIntegrityUi.spec.ts#L1-L108)

**本节来源**
- [downloadService.ts:732-810](file://src/services/downloadService.ts#L732-L810)
- [downloadService.ts:2004-2100](file://src/services/downloadService.ts#L2004-L2100)
- [downloadIntegrity.ts:1-150](file://src/shared/downloadIntegrity.ts#L1-L150)
- [tests/unit/downloadIntegrity.spec.ts:1-189](file://tests/unit/downloadIntegrity.spec.ts#L1-L189)
- [tests/unit/downloadIntegrityUi.spec.ts:1-108](file://tests/unit/downloadIntegrityUi.spec.ts#L1-L108)

### 区分 IndexedDB blobs 与真实文件系统

| 指标 | IndexedDB blobs | Android 真实文件 |
|---|---|---|
| 标识符 | `blobKey`，通常为任务 id | `filePath`，形如 `downloads/{mediaId}/{episodeId}.{ext}` |
| 位置 | 浏览器存储区，不直接暴露给用户 | 设备内部存储的应用私有目录 |
| 读取方式 | `readBlob(key)` | 直接打开文件或使用媒体播放器 |
| 续传能力 | 页面内可暂停但刷新后丢失 | 可凭 `.part` 和任务状态恢复 |
| 适用场景 | 小体积、短暂任务、Web 环境 | 长视频、大文件、后台下载、本地回放 |

两者可以共存：同一任务可能先经 Web 端短暂缓存，再由 Android 下载管线接管；也可以先 Android 下载到真文件，随后通过播放器或回放服务转为本地播放。但它们不是同一份数据副本，修改其中一方不会影响另一方。

B5 自检对两条通道都有分支：Web non-filesystem 任务按 `blobKey` 查 IndexedDB；Android filesystem 任务按 `filePath` 和 `remux.mp4Path` 查真实文件。

**本节来源**
- [downloadSink.ts:417-505](file://src/services/downloadSink.ts#L417-L505)
- [downloadService.ts:732-763](file://src/services/downloadService.ts#L732-L763)

## 结论

这套下载系统在三个层面实现了稳健性设计：

1. **存储后端分离：** Android 使用真实文件系统和 `.part` 原子交付，支持大范围断点和续传；Web 使用内存 Blob 聚合和 IndexedDB 持久化，体积小、风险可控，但不承担跨会话续传。
2. **HLS 分片可控：** 清单解析、变体选择、AES-128 解密、init segment、Range 请求、分片并发、结构校验、重复内容检测、清单指纹保护、本地 index 和进度写入共同构成完整的 HLS 下载流水线。
3. **产物字节自检隔离：** B5 把扫描入口、三态产物测量、self-baseline × 0.7 与 peer median × 0.4 判定、`isSuspectTask` 展示收口和 integrity 日志拆分为清晰的层次，只做标记、不改 status、不替用户做决定。

实际维护时应重点关注：

- 清单和分片 URL 是否走正确基线与鉴权路径。
- 分片顺序、ByteRange 和持续时间是否与播放清单一致。
- 清单结构变化时是否果断放弃旧索引，而不是拼接错误产物。
- Android 大文件是否优先使用真实文件系统，而非 IndexedDB blob。
- 高延迟网络的并发和超时是否适配目标服务器行为。
- `measureArtifact` 返回值必须严格区分 number/null/undefined，不要让权限或路径竞态伪造出 artifact-missing。
- `isSuspectTask` 必须保持 `completed` 状态门槛，防止重下后的旧标记误导用户。
- 转封装和交付过程的每一步落库和文件清理都可被开机对账修复，尽量避免让用户看到“无中间态”的彻底失败。

**本节来源**
- [hlsDownloader.ts:590-1247](file://src/services/hlsDownloader.ts#L590-L1247)
- [localHlsIndex.ts:5-73](file://src/services/localHlsIndex.ts#L5-L73)
- [downloadSink.ts:135-505](file://src/services/downloadSink.ts#L135-L505)
- [remuxDelivery.ts:23-475](file://src/services/remuxDelivery.ts#L23-L475)
- [downloadService.ts:720-810](file://src/services/downloadService.ts#L720-L810)
- [downloadService.ts:2004-2100](file://src/services/downloadService.ts#L2004-L2100)
- [downloadIntegrity.ts:1-150](file://src/shared/downloadIntegrity.ts#L1-L150)