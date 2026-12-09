# 本地字幕侧车编码偏好与 ASS 降级

<cite>
**本文引用的文件**
- [src/services/localSubtitleService.ts](file://src/services/localSubtitleService.ts)
- [src/services/subtitlePrefsService.ts](file://src/services/subtitlePrefsService.ts)
- [src/components/player/SubtitleSheet.vue](file://src/components/player/SubtitleSheet.vue)
- [src/components/player/SubtitleTrackMenu.vue](file://src/components/player/SubtitleTrackMenu.vue)
- [src/player/subtitleCodec.ts](file://src/player/subtitleCodec.ts)
- [src/db/kvKeys.ts](file://src/db/kvKeys.ts)
- [src/shared/constants.ts](file://src/shared/constants.ts)
</cite>

## 目录

1. [引言](#引言)
2. [项目结构与阅读范围](#项目结构与阅读范围)
3. [核心机制概览](#核心机制概览)
4. [A 层：字幕解码顺序与 ASS 降级](#a-层字幕解码顺序与-ass-降级)
5. [B 层：本地侧车发现与 VTT 归一](#b-层本地侧车发现与-vtt-归一)
6. [C 层：字幕面板的修正入口](#c-层字幕面板的修正入口)
7. [D 层：字符集偏好落盘与回滚](#d-层字符集偏好落盘与回滚)
8. [边界条件与容量上限](#边界条件与容量上限)
9. [关键流程图](#关键流程图)
10. [依赖关系分析](#依赖关系分析)
11. [问题排查清单](#问题排查清单)
12. [结论](#结论)

## 引言

本主题说明 MD-04 中“本地字幕侧车”这条能力如何通过四层协作完成闭环：**A 层负责字节级解码序与 ASS 降级、B 层负责从同一视频目录找出可挂载字幕并归一为 WebVTT、C 层在播放界面暴露字符集手选和偏移量修正、D 层把用户的修正落到键值库，同时保证写失败时内存状态回滚**。

实现上需要注意三条长期约定：

| 约定 | 承载位置 | 用户感知 |
|---|---|---|
| 解码结果可能不确定 | `subtitleCodec.decodeSubtitleBytes` 返回 `confident` | 不报“文件损坏”，改说“编码未能确认，可手动指定” |
| ASS 只降级保留基础样式 | `subtitleCodec.convertAss` 返回 `styleLost` | 明确告知样式有丢失，而不是静默丢内容 |
| 稳定身份才能持久化 | `subtitlePrefsService.isPersistable` + `sidecarBindingKey` | 远程轨或临时外挂的修正这次有效，下次重来 |

理解这些约定的关键是记住：**编码判断是猜测，必须能回溯依据；ASS 降级是有损转换，必须明确告知。**

## 项目结构与阅读范围

本次只围绕四条直接证据文件展开，它们分别对应一个职责层级：

```mermaid
graph TB
    A["subtitleCodec<br/>解码序与 ASS 转 VTT"] --> B["localSubtitleService<br/>发现侧车与读取"]
    B --> C["SubtitleSheet<br/>字符集与偏移面板"]
    D["subtitlePrefsService<br/>修正值的读写"] --> C
    K["kvKeys<br/>键前缀"] --> D
    S["constants<br/>大小限制等常量"] --> B
    T["SubtitleTrackMenu<br/>内嵌轨菜单"] -.不混用.-> C
```

**图表来源**

- [src/player/subtitleCodec.ts:1-403](file://src/player/subtitleCodec.ts#L1-L403)
- [src/services/localSubtitleService.ts:1-261](file://src/services/localSubtitleService.ts#L1-L261)
- [src/components/player/SubtitleSheet.vue:1-702](file://src/components/player/SubtitleSheet.vue#L1-L702)
- [src/services/subtitlePrefsService.ts:1-198](file://src/services/subtitlePrefsService.ts#L1-L198)
- [src/db/kvKeys.ts:1-283](file://src/db/kvKeys.ts#L1-L283)
- [src/components/player/SubtitleTrackMenu.vue:1-183](file://src/components/player/SubtitleTrackMenu.vue#L1-L183)

这四个文件构成完整的调用链：侧车列表由 `localSubtitleService` 产出，实际字节读取也在它这里完成；解码与转换下沉到 `subtitleCodec`；用户手选编码后通过 `SubtitleSheet` 发出事件；`subtitlePrefsService` 负责把这些选择记忆下来。

**章节来源**

- [src/services/localSubtitleService.ts:1-261](file://src/services/localSubtitleService.ts#L1-L261)
- [src/services/subtitlePrefsService.ts:1-198](file://src/services/subtitlePrefsService.ts#L1-L198)
- [src/components/player/SubtitleSheet.vue:1-702](file://src/components/player/SubtitleSheet.vue#L1-L702)
- [src/components/player/SubtitleTrackMenu.vue:1-183](file://src/components/player/SubtitleTrackMenu.vue#L1-L183)

## 核心机制概览

一条侧车字幕进入播放器要经过五段处理，每段都能给出明确的失败原因：

```mermaid
flowchart TD
    Start["开始加载字幕"] --> Find["按视频主干匹配同目录字幕候选"]
    Find --> TooLarge{"是否超过 LOCAL_SUBTITLE_MAX_BYTES"}
    TooLarge -->|"是"| FailLarge["报告 too_large"]
    TooLarge -->|"否"| Read["桥层读取字节（maxBytes 兜住）"]
    Read --> ReadOk{"读取成功？"}
    ReadOk -->|"授权/路径不可用"| FailPerm["permission 或 unavailable"]
    ReadOk -->|"成功"| Empty{"字节数为零？"}
    Empty -->|"是"| FailEmpty["empty：zero_byte_file"]
    Empty -->|"否"| Decode["decodeSubtitleBytes 判定编码"]
    Decode --> Format{"格式是 ASS？"}
    Format -->|"是"| ConvertAss["convertAss 降级为 VTT"]
    Format -->|"否"| Normalize["SRT 转 VTT 或直接使用"]
    ConvertAss --> Parse["parseVtt 数条目"]
    Normalize --> Parse
    Parse --> Count{"是否有解析出的 cue？"}
    Count -->|"无"| NoCues["no_cues，区分 ass_without_dialogue"]
    Count -->|"有"| Cache["写入进程内缓存并按字符预算淘汰"]
    Cache --> Return["返回 vtt、charset、confident、styleLost、cueCount"]
```

**图表来源**

- [src/services/localSubtitleService.ts:1-261](file://src/services/localSubtitleService.ts#L1-L261)
- [src/player/subtitleCodec.ts:1-403](file://src/player/subtitleCodec.ts#L1-L403)
- [src/shared/constants.ts:1-675](file://src/shared/constants.ts#L1-L675)

失败分档不是随意列举的，而是把“系统读不到”和“我读到了但不认识”彻底分开。前者可能是权限被收回、根目录断开，后者则可能只是文件用了不在默认探测列表里的编码——后者不该归罪于用户的文件。

### A 层字幕解码顺序与 ASS 降级

解码流程有三条必须遵守的次序，违反任意一条都会出现难以排查的错误表现：

1. **UTF-16 必须在 UTF-8 之前被判掉**：UTF-16LE 的 ASCII 段字节里一半是 `0x00`，在严格校验下也是合法 UTF-8，但会把真正的字符错位。如果先试 UTF-8，会产出一堆夹着空字符的假文本，再按结构锚点检查时要么误判成功，要么整份字幕变成零行。
2. **GB18030 排在最后**：它对几乎任意的字节流都能严格解码成功。如果提前尝试，会把普通 UTF-8 字幕误判成 GB18030，再把正确文本交给下一个判定，反而失去机会。
3. **所有探测都必须过结构命中**：只拿 `-->`、`Dialogue:`、`[Events]` 这几个 ASCII 锚点做二次校验。这样能挡住“恰好能解码但不是字幕”的样本，也能挡住 UTF-8 误判出来的乱码中文。

当上述分支全部失败时，`decodeSubtitleBytes` 不会报错，而是以 `confident: false` 返回一份按 UTF-8 解出的文本。这是刻意设计的容错：**“我不知道这是什么编码”不等于“这个文件坏了”**。

`SubtitleDecodeResult` 携带四样信息：最终采用的 `charset`、`confident`、判定依据 `evidence`，以及纯文本。`evidence` 的取值来自用户指定、文件头 BOM、NUL 分布规律、严格解码命中或兜底，UI 可以据此回答“为什么是这个编码”。

ASS 部分走的是**降级式转换**，不做完整渲染：

- 只保留粗体、斜体、下划线三种标签。
- 时间轴列名严格按文件中的 `Format:` 声明查找，找不到才退回到默认列序。
- 反斜杠标签如 `\pos`、`\move`、`\c`、`\r` 会被剥掉；只要出现过即标记 `styleLost`。
- 不支持的位置、旋转、淡入淡出等内容被丢弃，但这一事实要透传到上层。

返回值 `AssConversion` 同时报告 `vtt`、`cueCount`、`styleLost` 和被丢弃的行数。UI 只应在真正包含矢量绘制内容时才提示样式未还原，否则每条 ASS 都收到相同提示会变成噪音。

**章节来源**

- [src/player/subtitleCodec.ts:1-403](file://src/player/subtitleCodec.ts#L1-L403)
- [src/services/localSubtitleService.ts:201-261](file://src/services/localSubtitleService.ts#L201-L261)

### B 层本地侧车发现与 VTT 归一

`listSidecarsForVideo` 的职责被刻意收敛：它只做目录索引上的匹配，不走桥层，也不打开文件。这意味着扫描速度可控，而且不会因磁盘慢而拖长列表渲染时间。

配对规则复用的是本地的 `subtitleStemMatchesVideo`：**文件名主干必须和视频一致，最多带一段后缀**。例如 `movie.mp4` 匹配 `movie.srt`，也匹配 `movie.zh.srt`。

关于语言标记的处理有一个重要约束：只有符合 `[a-z]{2,3}(-[a-z0-9]{2,4})?` 的 ASCII 片段才当成语言（如 `zh`、`en-us`）。像 `1080p`、未删减这类描述性后缀一律不算。原因是一旦把它们当作语言填进轨道信息，“按首选语言自动挂字幕”就会选错，而且这种错误没有修复入口。

候选排序固定为先放完全同主干的那一项，其余按名称字典序排。每次打开顺序一致，对定位问题和回归测试都很重要。

`srtToVtt` 与 `parseVtt` 承担文本归一：

- `.srt` 先转成 VTT。
- `.ass` 先经 `convertAss` 降级，再用 VTT 解析器计数。
- `.vtt` 直接使用。
- `.sub` 位图字幕不被列为候选——当前批次不认、不解析。

归一之后唯一的目的就是得到可交给 `SubtitleManager` 的 VTT 文本字符串以及一行元数据。

### C 层字幕面板的修正入口

`SubtitleSheet` 是用户与字幕偏好交互的唯一前端入口。它接收整个字幕轨道投影，显示当前激活轨，并通过事件向外派发选择、重试、本地文件、字符集、独立偏移等动作。

面板的关键状态包括：

| 状态 | 决定方式 | 界面对应文案 |
|---|---|---|
| 读取后才知道编码 | 还没有 charsetState | “读取后才会知道编码” |
| 已按你指定编码读取 | `charsetState.manual` | “已按你指定的 … 读取” |
| 自动判定站得住 | `charsetState.confident` | “自动判定为 …（可手动改）” |
| 自动判定不确定 | 其余情况 | “未能确认，暂按 … 读取（可手动指定）” |
| 只能本次生效 | `bindingKey` 为空 | 面板标注仅本次有效 |

`charsetOptions` 不是抄 `SUBTITLE_CHARSET_LABELS` 的键，而是用 `availableCharsets()` 过滤后再映射为 `{ charset, label }`。这保证了运行环境不支持的编码根本不出现在下拉框——**探测端支持集合与可选集合必须来自同一个判据**。

`trackTag` 对轨道行的编码打标有额外约束：失败轨道不打码；本地轨标“本地”，侧车轨标“同目录”，其它格式大写原样输出；`encoding` 为空时跳过编码标签，避免把“没把握”告诉成确定的“UTF-8”。

`isUnavailable` 配合父层传入的 `failedIds` 给故障轨道加禁用样式，点击不是切换，而是触发一次重试。这样不会把已经失败的字幕当成正常轨道继续播放。

### D 层字符集偏好落盘与回滚

`subtitlePrefsService` 存储的是“某一条字幕”的修正值，字段只有 `charset` 与 `offsetSec`，两者都允许 `null` 表示撤销：

- `charset: null`：回到自动探测。
- `offsetSec: null`：跟随全局设置，本条不再单独偏移。

持久化的主键是 `SubtitleTrack.bindingKey`，不是 `track.id`。原因在于手动外挂那一路的 id 是每次会话重新生成的临时标识，用它存只会留下一堆对不上的记录。侧车轨的稳定 key 来自本地 `fileId`，下载轨则是任务 id 加语言。

`isPersistable(bindingKey)` 的判定很直接：必须是存在的非空字符串。**没有稳定 bindingKey 的轨道不落盘**，它们的修正只在播放页停留期间有效，关闭页面就忘掉。代码注释明确指出这是如实缺，不是漏实现：宁可下次再点一次，也不能把“我以为是你那条”的判断安到别人头上。

读写顺序是文档要求中最容易出错的一段：**先改内存 ref，再落库；失败则整体回滚到 `before`**。

```mermaid
flowchart LR
    User["用户手选字符集或偏移"] --> Patch["patch 写入内存 ref"]
    Patch --> Write["按 field 计算 kv 键"]
    Write --> Db{"kvRepo.set/delete 成功？"}
    Db -->|"是"| Done["完成"]
    Db -->|"否"| Rollback["恢复 prefs.value[bindingKey] = before"]
    Rollback --> Log["记录警告并抛出 E_DB"]
    Log --> UI["UI 保持旧档位，不留下对不上的状态"]
```

**图表来源**

- [src/services/subtitlePrefsService.ts:130-198](file://src/services/subtitlePrefsService.ts#L130-L198)

`KV_PREFIX_SUBTITLE_CHARSET` 与 `KV_PREFIX_SUBTITLE_OFFSET` 都在 `kvKeys.ts` 登记，键形如 `subtitle-charset:<bindingKey>` 和 `subtitle-offset:<bindingKey>`。文档层面这两类键**不进备份白名单**，因为它们绑定的是本机 `fileId` 或任务 id，换机后多半无法复现。这与 MD-01 中 `localParseOverrides` 的口径一致：都是本机上下文下的补偿值，不能当成跨设备资产搬运。

偏移量有两个上限：面板滑块步进取十分之一秒，局部偏移按 `±60` 钳制，而全局偏移是 `±5`。写前也做同样钳制，避免出现内存里 ±480、落盘又收缩回 ±60 的两套解释。

首次进入播放页调用 `ensureSubtitlePrefsLoaded()`，并发调用会共享同一个 Promise。读取失败按“没有任何修正”继续执行，因为编码与偏移是增强项，不能让它阻塞播放；但失败要进日志，否则用户会发现“开机修正全丢了还无人提醒”。

`clearSubtitlePrefs` 会同时把字符集和偏移清成 `null`，等价于回到“自动编码 + 跟随全局偏移”。`__resetSubtitlePrefs` 用于测试场景，清空进程内的内存状态并重置 loading 指针。

**章节来源**

- [src/services/subtitlePrefsService.ts:1-198](file://src/services/subtitlePrefsService.ts#L1-L198)
- [src/db/kvKeys.ts:150-205](file://src/db/kvKeys.ts#L150-L205)

## 边界条件与容量上限

### 本地侧车文件大小上限

`LOCAL_SUBTITLE_MAX_BYTES` 是桥层读取的最大字节数，由 `loadSidecarSubtitle` 传进 `readFileBytes` 的 `maxBytes`。触顶后不会拿到完整内容，所以后续解析必然失败。

服务层的两个防护点是互补的：

| 检查位置 | 作用 | 局限 |
|---|---|---|
| `toCandidate` 里对比 `entry.size > LOCAL_SUBTITLE_MAX_BYTES` | 用索引 stat 预判 `tooLarge`，排序可见 | stat 可能过期，桥层仍会复核 |
| 桥层 `maxBytes` | 实际阻止超大文件读进内存 | 失败后需要能分出是“超限”还是别的错误 |

因此 `reasonOfError` 只看错误消息前缀：

- `E_TOO_LARGE:*` → `too_large`
- `E_PERMISSION_REQUIRED:*` → `permission`
- 其他 → `unavailable`

不属于这三种前缀的错误不会伪造新分档，统一按“根到不了”处理。这样即使新增底层错误也不会悄悄产生新的、界面无法解释的原因。

### 内存缓存上限

`loadSidecarSubtitle` 的结果缓存在进程内 `Map` 中，键由 `localFileCacheKey(fileId, revision)` 加上 override 编码组成：

- 最多保留 `CACHE_MAX_ENTRIES = 8` 条。
- 累计 VTT 字符数不超过 `CACHE_MAX_CHARS = 8 × 1024 × 1024`。
- 超限时从最早插入的那条开始淘汰，不做 LRU。
- 不带 revision 的重读会拿到新键，自然失效，不需要额外的失效逻辑。

之所以不用 LRU，是因为字幕通常是“看完这一集就不看”的一次性消费，维护命中率比简单插入成本更高。字符数当作内存下限估算：WebVTT 是 UTF-16 文本，字符数越大基本意味着占用的 `Uint16` 空间也越大。

`__resetLocalSubtitleCache` 对外暴露，供测试或其他模块强制清理。它只是清空 `Map`，不会影响已落盘的字符集和偏移。

### 与 ASS 结构化文档的配合

`SubtitleSheet` 接收可选的 `assDoc`，仅在结构化解析确实存在且含有矢量绘制内容时，才把“样式未还原”的限制收窄到当前这条。这样做的原因是结构化渲染接管之后，很多原先认为丢掉的样式已经能够重建，不应一刀切地吓到用户。

**章节来源**

- [src/services/localSubtitleService.ts:140-195](file://src/services/localSubtitleService.ts#L140-L195)
- [src/services/localSubtitleService.ts:201-261](file://src/services/localSubtitleService.ts#L201-L261)
- [src/components/player/SubtitleSheet.vue:1-702](file://src/components/player/SubtitleSheet.vue#L1-L702)
- [src/shared/constants.ts:1-675](file://src/shared/constants.ts#L1-L675)

## 关键流程图

### 侧车读取完整时序

```mermaid
sequenceDiagram
    participant PV as "PlayerView"
    participant LS as "localSubtitleService"
    participant FS as "本地文件系统"
    participant SC as "subtitleCodec"
    participant CM as "内存缓存"

    PV->>LS: loadSidecarSubtitle(candidate)
    LS->>CM: 查 localFileCacheKey(fileId, revision)
    alt 命中
        CM-->>LS: CacheEntry
        LS-->>PV: ok=true 且 fromCache=true
    else 未命中
        LS->>FS: readFileBytes(maxBytes=LOCAL_SUBTITLE_MAX_BYTES)
        FS-->>LS: Uint8Array 或抛错
        LS->>LS: reasonOfError(错误消息)
        alt 权限/路径问题
            LS-->>PV: ok=false
        else 成功
            LS->>SC: decodeSubtitleBytes(bytes)
            SC-->>LS: SubtitleDecodeResult
            alt 格式为 ASS
                LS->>SC: convertAss(text)
                SC-->>LS: styleLost、cueCount
            else 格式为 SRT
                LS->>SC: srtToVtt(text)
            end
            LS->>SC: parseVtt(vtt)
            alt cue 为零
                LS-->>PV: no_cues
            else
                LS->>CM: cachePut(key, entry)
                LS-->>PV: ok=true 且 fromCache=false
            end
        end
    end
```

**图表来源**

- [src/services/localSubtitleService.ts:140-261](file://src/services/localSubtitleService.ts#L140-L261)
- [src/player/subtitleCodec.ts:1-403](file://src/player/subtitleCodec.ts#L1-L403)

### 偏好落盘时序与回滚

```mermaid
sequenceDiagram
    participant UI as "SubtitleSheet"
    participant PS as "subtitlePrefsService"
    participant KV as "kvRepo"

    UI->>PS: setSubtitleCharsetPref(bindingKey, charset)
    Note over PS: 若 bindingKey 不存在则立即 resolve
    PS->>PS: before = 旧值
    PS->>PS: patch(bindingKey, { charset })
    PS->>KV: set or delete key
    alt 成功
        PS-->>UI: Promise 完成
    else 失败
        PS->>PS: prefs.value[bindingKey] = before
        PS-->>UI: 抛出 E_DB 异常
        Note over UI: 界面上仍显示旧值，不会出现“写了却无效”
    end
```

**图表来源**

- [src/services/subtitlePrefsService.ts:130-198](file://src/services/subtitlePrefsService.ts#L130-L198)

### 字符集判定流程

```mermaid
flowchart TD
    Enter(["decodeSubtitleBytes"]) --> CheckOverride{"override 是否为真"}
    CheckOverride -->|"是"| UseOverride["按用户指定编码宽泛解码"]
    CheckOverride -->|"否"| CheckBom{"BOM 是否命中"}
    UseOverride --> ReturnTrue["返回 confident:true"]
    CheckBom -->|"是"| StrictBom["按 BOM 编码严格解码并检查结构锚点"]
    StrictBom --> BomOk{"严格解码且含锚点？"}
    BomOk -->|"是"| ReturnBom["返回 confident:true，证据 bom"]
    BomOk -->|"否"| NulCheck["检查 UTF-16 NUL 分布"]
    CheckBom -->|"否"| NulCheck
    NulCheck --> NulOk{"NUL 分布成立且含锚点？"}
    NulOk -->|"是"| ReturnNul["返回 confident:true，证据 nul"]
    NulOk -->|"否"| Probe["按 utf-8、utf-16le、utf-16be、gb18030/gbk 顺序严格探测"]
    Probe --> ProbeOk{"找到含锚点的编码？"}
    ProbeOk -->|"是"| ReturnStrict["返回 confident:true，证据 strict"]
    ProbeOk -->|"否"| Fallback["退回 utf-8 或 gb18030/gbk"]
    Fallback --> ReturnFallback["返回 confident:false，证据 fallback"]
```

**图表来源**

- [src/player/subtitleCodec.ts:1-180](file://src/player/subtitleCodec.ts#L1-L180)

## 依赖关系分析

### 组件与服务之间的依赖方向

```mermaid
classDiagram
    class LocalSubtitleCandidate {
        +string fileId
        +string rootId
        +string relativePath
        +string documentId
        +string name
        +string format
        +string langHint
        +number size
        +number revision
        +boolean exactStem
        +boolean tooLarge
    }

    class SubtitleDecodeResult {
        +string text
        +string charset
        +boolean confident
        +string evidence
    }

    class AssConversion {
        +string vtt
        +number cueCount
        +boolean styleLost
        +number dropped
    }

    class SubtitlePrefs {
        +SubtitleCharset charset
        +number offsetSec
    }

    class LocalSubtitleLoadResult {
        +boolean ok
        +string vtt
        +string charset
        +boolean confident
        +boolean styleLost
        +number cueCount
        +boolean fromCache
    }

    LocalSubtitleLoadResult --> SubtitleDecodeResult : "复用 charset、confident"
    LocalSubtitleLoadResult --> AssConversion : "复用 styleLost、cueCount"
    SubtitleSheet --> SubtitlePrefs : "读取 availableCharsets 与 labels"
    subtitlePrefsService --> kvKeys : "使用 subtitleCharsetKeyOf / subtitleOffsetKeyOf"
    localSubtitleService --> subtitleCodec : "decodeSubtitleBytes / convertAss"
    localSubtitleService --> constants : "LOCAL_SUBTITLE_MAX_BYTES"
```

**图表来源**

- [src/services/localSubtitleService.ts:30-110](file://src/services/localSubtitleService.ts#L30-L110)
- [src/player/subtitleCodec.ts:30-55](file://src/player/subtitleCodec.ts#L30-L55)
- [src/player/subtitleCodec.ts:310-403](file://src/player/subtitleCodec.ts#L310-L403)
- [src/services/subtitlePrefsService.ts:1-100](file://src/services/subtitlePrefsService.ts#L1-L100)
- [src/db/kvKeys.ts:175-205](file://src/db/kvKeys.ts#L175-L205)

### 与内嵌字幕轨菜单的关系

`SubtitleTrackMenu.vue` 与 `SubtitleSheet.vue` 的职责是分离的：

- 前者只处理**码流内嵌**字幕轨，包括 ExoPlayer 上报的 `EmbeddedTextTrack`。
- 后者处理外挂字幕文件、字符集、偏移、字体大小与颜色。
- 前者提供底部按钮跳转到后者，原生引擎下的侧车字幕同样走外层自绘通道，不走内嵌轨闸门。

这种分工避免了一次改动把两条完全不同的字幕来源串在一起。

**章节来源**

- [src/components/player/SubtitleTrackMenu.vue:1-183](file://src/components/player/SubtitleTrackMenu.vue#L1-L183)
- [src/components/player/SubtitleSheet.vue:1-702](file://src/components/player/SubtitleSheet.vue#L1-L702)

## 问题排查清单

| 现象 | 优先检查位置 | 说明 |
|---|---|---|
| 字幕列出但全是乱码 | `subtitleCodec.decodeSubtitleBytes` 的 `confident` | 不确定结果应该让面板说“未能确认”，而非自动闭口用 UTF-8 |
| ASS 对白消失 | `convertAss` 的 `dropped` 与 `styleLost` | 时间列名、结束时间早于开始时间、正文为空都会被丢弃 |
| ASS 样式全丢 | `convertAss` 的 `styleLost` | 位置、颜色、旋转都不在保留标签列表中，属于预期降级 |
| 选了 GB18030 还是乱 | `charsetSupported` 的运行期判断 | 该能力取决于 WebView 提供的 `TextDecoder`，编译期常量不够 |
| 上次选的编码下次没了 | `isPersistable(bindingKey)` 与 `sidecarBindingKey` | 远程轨与临时外挂没有稳定 bindingKey，本来就不落盘 |
| 写入失败但界面勾选成了 | `persist` 的回滚逻辑 | 先 patch 内存，失败后立刻恢复 `before` |
| 改了文件字幕还是旧的 | `sidecarTrackId` 与 `cachePut` 的 revision 键 | 内容变了会自动生成新键；跨账号可用 `__resetLocalSubtitleCache` |
| 超大字幕被截断 | `LOCAL_SUBTITLE_MAX_BYTES` 与 `reasonOfError` | 超限时报 `too_large`，别处错误报 `unavailable` |
| 同步打开多个播放页，偏好互相污染 | `prefs` 是单一 ref | 各实例共享；不同 `bindingKey` 才隔离 |
| 搜索页说有字幕，播放页找不到 | 只用 `subtitleStemMatchesVideo` | 不允许首页放宽规则再去猜季集号，否则两端答案不一致 |
| 偏移量记错或下次变样 | 写前的 `±60` 钳制 | 内存与落盘用同一上下限，避免两边各自解释 |
| 切换频道或退出重进后偏移消失 | 仅 `sidecar` 与下载轨可持久化 | 临时轨道只在会话内存活，这是设计行为 |
| 备份迁移后没有字幕偏好 | 键前缀不在备份白名单 | 与 MD-01 `localParseOverrides` 同一口径，本机上下文值不参与搬迁 |

## 结论

MD-04 的本地字幕侧车是一条以“可解释的容错”为主线的能力。它不把模糊的失败合并成一句话，也不把降级伪装成功能完整：

- A 层先把 UTF-16 和 GB18030 的边界讲清楚，再用结构锚点收口；ASS 只做必要降级并报告样式丢失。
- B 层坚持用最严格的文件名主干匹配，避免片库说“有字幕”而播放器说“找不到”。
- C 层把解码信心状态、持久化身份和可手选项一起暴露出去，让用户能看到依据。
- D 层用稳定的 `bindingKey` 绑定到具体文件，内存先行落库，失败回滚；远程轨和不稳定轨道不提供跨会话承诺。

最大的风险面集中在两处：一是解码结果的不确定性，二是 ASS 的有损转换。两者都没有用“更激进的猜测”掩盖，而是通过 `confident`、`styleLost`、`evidence` 和不同的失败原因分档，把判断责任交还给用户。这也解释了为什么偏好键要按 `fileId` 登记、不进备份、以及写失败时必须回滚——任何一处放松，都会让“这次看起来对了”变成“下次再也对不上”。