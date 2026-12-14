# 批次 D-2 装机验收 —— BUG 专项 A / C / B / D 四批合装一轮（2026-12-14）

设备：MuMu 12 模拟器（`192.168.3.3:5555`，`ro.product.cpu.abi = x86_64`，伪装 `NTH-AN00` / Android 12）。
包身份：`com.qoder.cinema` 0.1.13 / versionCode 113，`lastUpdateTime=2026-12-14 10:56:27`，
`base.apk` md5 `078227fd52f447e91b4bab05b2fd622a` / 33,956,623 B（与本地构建产物一致，见 [[raw-readings]] 第 1 节）。
**不需要重编**：`git diff 69a2d1d..HEAD -- src tests android` 输出为空（批次 D/D-1 只动 `docs/` 与 `scripts/`），
所以装机面 = 批次 A/C/B 落地后的代码。DB v19 / 备份 schema 9 / 31 个 store 实测一致。

原始读数：`accept-a1-migration-roundtrip.txt`、`accept-full-index-switch.txt`、`accept-full-index-export.json`、
`accept-c-cycle2-rescan.txt`、`accept-c-ignore-restore.txt`、`accept-c-recompute-rescan.txt`、
`accept-db-state.txt`、`accept-b-invariant.txt`、`accept-causes-rounds.txt`、`accept-causes-page.txt`（同目录，均为 CDP / `run-as` 原样输出）。

## 1 批次 A

### A1 迁移向导往返不留驻（`src/views/MigrationWizard.vue:172`）

页面侧走真实路由 push，20 轮 `home ↔ migration`，每轮 350 ms：

| 读数 | 基线 | 结果 |
| --- | --- | --- |
| 向导页 DOM 节点（第 5/10/15/20 轮各取一次） | 169 | 169 / 169 / 169 / 169 —— 零增长 |
| 首页节点数（往返前 → 往返后） | 530 | 532（+2，落在列表虚拟化与时间戳节点上） |
| 首页 `p/span/div` 数 | 266 | 266 |
| `dumpsys meminfo` TOTAL PSS | 186,226 KB | 184,182 KB（回落 2,044 KB） |
| `run-as` 读 `/proc/8242/fd` | 201 | 201 |

向导页本身可达且渲染真实数据：`#/settings/migration`，标题「迁移与重关联」，五步（备份 / 导入备份 / 授权目录 /
绑定与匹配 / 核对报告 / 写回与校验），并列出批次 D 导入留下的重关联项「PeanutAC 备份内 31 条 ·…」。
`performance.memory.usedJSHeapSize` 恒为 21 MB（与 [[raw-readings]] 第 6 节同结论），故内存面只采信 PSS。

**边界**：`EventBus.listenerCount()`（批次 A2 新增）在页面上仍无句柄，「卸载后监听数归零」这一条只有
vitest 读数；设备侧能证的是**资源回落**，不是计数。

### A4 备份八键 —— 这次是全量索引规模（1,931 条）

上一轮（批次 D）只能在「被引用文件」这个子集上读，本轮补齐全量面。开关落位与操作序列：

1. `#/settings/backup` → `button.switch[aria-label="带全量本地文件索引"]`，真实鼠标 `mouseMoved/mousePressed/mouseReleased`
   → `aria-checked` false → true、类名加 `switch--on`、toast「下次备份会带上全量本地文件索引」。
2. 点「导出备份文件」→ 本轮**没有**再弹凭据确认（`scrim@export: CLOSED`），按钮直接进「正在导出…」；
   约 15 s 后 `files/backup/peanutmov-backup-2026-12-14.json` 从 943,495 B 涨到 **1,676,488 B**
   （md5 `e54f6f9daf0469ab576e5e39b5d702b6`）。
   注：`includeCredentials` 为真时这一步会先弹「包含密码与 Token？」模态（`BackupView` 既有闸门），
   前两轮卡住就是被它的 scrim 挡住，见本节末。

`run-as` 取回后对**整份文档**做字面计数（`accept-full-index-export.json`）：

| 键 | 命中 |
| --- | --- |
| `filePath` / `absolutePath` / `"path"` / `"uri"` / `documentId` / `workId` / `handle` / `localPath` | **各 0** |
| 形如 `/storage/…`、`content://…`、`file://…` 的**字符串值** | **0** |
| `"rootId"` / `"fileId"` | 85 / 85，全部在 `/playbackProgress` 一侧，不在 `localLibrary` 快照里 |

`localLibrary`：`scope:"full"`、`truncated:false`、`roots:2`、`files:1931`、`works:15`、`progress:2`、`excludedRoots:0`；
条目主键是可移植形态 `bk-file:<rootIndex>:<relativePath>~<hash>`（用**根序号**而非设备侧根 id）。
⇒ BK-02 决策 U1（本机专属身份键不出门）在 1,931 条全量规模下成立，且「无绝对路径字符串」比八键更强。

**卡了两轮的真正原因（记进方法论）**：设备侧点击不生效不是 ROM 挑食，而是**模态遮挡**——导出必先弹凭据确认，
`document.elementFromPoint()` 返回 `DIV#dialog-layer__scrim`，CDP 鼠标事件全被 scrim 吞掉；导出写完之后
`ChooserActivity`（系统分享面板）再抢走窗口焦点。判据两条：`adb shell dumpsys window | grep mCurrentFocus`
（用 `input keyevent 4` 收回），以及点击前先 `elementFromPoint` 自证命中。

### A5 `E_NAME_TOO_LONG`

本机不可复现：MuMu 的 ext4/FUSE 让超长名 fixture 在创建侧就被削（批次 D 的命名真值表 `naming-truth.txt` 已录），
App 侧从未抛这个码。分类改动仍只有 vitest 证据，设备面记为未覆盖。

## 2 批次 C `rematch_unmatched` 上设备

做法：对已授权 SAF 根 `PeanutAC` 的 `MX02/同尺寸/` 里那对**同尺寸（4096 B）无指纹** mp4 连做两轮改名，
每轮从报告页真鼠标点「重新扫描」（`src/views/ScanReportView.vue:461` → `scan.scan(rootId)`）。

- **台账行**：轮 `8985e98d`（11:47:04→11:47:05）stats `added:2, missing:2, unmatched:2, issueRematchKept:2`；
  报告页「改名/移动未确认 2 条 / 来源：本轮台账」，逐条列出 `MX02/同尺寸/renamed-a.mp4`、`renamed-b.mp4`，
  成因原样念出「同尺寸候选不止一个，且都没有可信指纹，认不出对应哪一条」= `REMATCH_UNMATCHED_CAUSES.ambiguous`
  （`src/services/localScanService.ts:935-940`，界面侧不再写第二套说法）。第二轮改名（`renamed2-*`）读数完全一致 → 可复现。
- **忽略**：点该行的「忽略」→ 该类计数仍是 2（台账真值不减，`localScanReportService.ts:143-145`），但明细只剩一条，
  并多出「已忽略 1 条，不再列出。」；卡片底部出现台账块「已忽略 1 条记录（不再提醒，可恢复）」+ 逐条「恢复」；
  KV 落一条 `local-scan-ignored:lr:content-//…`，值 `{"reason":"","ignoredAt":1797220802488}`（忽略记账在 `kv`，
  **不是独立 store**，前缀见 `src/services/localScanIgnoreService.ts:36-47`）。
- **恢复**：点「恢复」→ 明细回到 2 条、台账块整体消失、`kv` 里 `ignor` 键数回到 **0** ⇒ 撤销是真删记录而不是加状态位。
- **本轮重算**：把文件名还原后再扫一轮（轮 `308073f1`）→ stats `unmatched:0, issueRematchKept:0`，
  `localScanIssues` 表只剩本轮的 2 条 `ext_skipped` ⇒ 该族按轮重建，旧证据不会跨轮赖着。

**首页与报告页念出不同数字的口径（不是假绿）**：首页卡「修复队列」走跨根合并
`localScanReportService.summarize()`（`src/services/localScanReportService.ts:654-693`）——
**任一 ready 根**该类没有证据，整类就是 `null`（`:683-686`），非 ready 根另外抬 `anyUnknown`（`:671-677`）。
本机 `PeanutStress` 那根最后一轮是「已取消」，三类都是 `未知`，于是首页念「改名/移动未确认 未知 / 2 类待处理 · 3 类未知」，
而 `PeanutAC` 单根报告念 2 条。两处都对，读者要知道自己看的是哪个口径。

## 3 批次 B 归并的装机面

- **归并笔本身**：轮 `1914fbab`（11:07:11）stats `duplicatesMerged:1, duplicateDataMoved:1`，报告页念
  「本轮合并 1 条同路径重复行，其中 1 项挂在旧行上的用户数据已改到新行。」（`mergeNoteOf(stats)` 那两档文案的长档）。
- **幂等**：之后三轮（含本轮两次改名实验）stats 里**不再有 `duplicatesMerged` 键**，报告页那一行整行不渲染 ⇒ 归并不反复咬。
- **终态不变量**（`accept-b-invariant.txt`）：`localFiles` 1935 行，按 `rootId + relativePath` 分组后**重复组 0**；
  可用性 `available:1928 / missing:7`。
- **用户数据没搬丢**：`playbackProgress` 共 87 行，其中 `local:` 前缀 2 行，两条的 `fileId` 都仍指向**活行**
  （`fileIdExists:true`）、`rootId` 齐、`finished:true`、时长 14 s ⇒ `moveProgress` 换主键后没有孤儿进度。
- 作品投影 `localWorks` 15 个（片名清单与 fixture 族一一对上），首页「继续观看」10 项、本地片库卡随实验轮次从 1,931 涨到 1,935 条。

## 4 批次 D 的本轮增量

批次 D 的四格（命名 15 格、权限撤销、根失效、备份导入）已在 [[raw-readings]] / [[backup-import]] 录完，本轮不动。
本轮补上的是它欠的两件：**全量索引规模的八键体检**（§1 A4）与**报告页/首页两个口径的对照读数**（§2 末）。

## 5 批次 D-3 追加（同日午后）—— `rematch_unmatched` 四档成因全部上设备

上一节把 `cap` / `sample_failed` / `hash_mismatch` 记成「设备侧造不出来，靠 vitest 夹具」。这个结论**只在
随机造样的思路下成立**：把三档的触发条件读回代码后可以精确摆出来，于是本轮补齐。
原始读数：`accept-causes-rounds.txt`（逐轮台账 + 索引行）、`accept-causes-page.txt`（证据表与报告页原样文本）。
包身份与 §开头同一份（md5 `078227fd…`、`lastUpdateTime 10:56:27`），本轮零代码改动、不需重编。

夹具落在已授权 SAF 根内的新目录 `MX02/成因档/`。一个通道事实先记下：**`adb shell` 直接写的文件不做
MediaScanner 广播，下一轮扫描就进 `added`**（轮 `6c3be35a`）。

| 档 | 摆法 | 台账 | 证据行 |
| --- | --- | --- | --- |
| `hash_mismatch` | 两个同尺寸文件原地改写拿到指纹 → 一起改名，其中一个再改内容 | `239a5413` `added:2, rematched:1, unmatched:1, issueRematchKept:1` | `MX02/成因档/n2.mp4` = 「内容指纹与所有候选都对不上」 |
| `sample_failed` | 先原地改写 210 个 filler 吃满 `LOCAL_SCAN_HASH_BUDGET_PER_RUN=200`，同轮改名两个已有指纹的同尺寸文件 | `1abfcbe8` `changed:210, hashSkipped:12, unmatched:2` | `q1/q2.mp4` 两条 = 「新文件采样读不到，无法用内容指纹对齐」 |
| `cap` | 501 条**两两不同尺寸**的稀疏文件一起改名（`truncate -s 7000000+i*1009`，不占盘） | `e0bccca7` `rematched:500, unmatched:1` —— 正好压在 `LOCAL_SCAN_REMATCH_LIMIT=500` | `cap/d455.mp4` = 「配对工作量已用尽，这一条没去核对」 |
| `ambiguous` | 不必再造：254 字节名那条正好撞上 4096 档的多条无指纹 stale 行 | `9086a993` `added:1, unmatched:1` | 同一句「同尺寸候选不止一个…」，且 `relativePath` 原样留着 254 字节 |

三条副产品读数，都比原计划更有价值：

- **触发① 的设备侧直证**：原地改写（size 不变、mtime 变）后 `changed:2` 且两行 `contentHash` 从 `null`
  变成 `d028442b6442` / `6aae1626840b`；新建路径不采样（新行 `hash:null`）——`collectSampleHints` 的
  「只捞 stat 变过的旧行」这条在读码之外的第二处证据。
- **`sample_failed` 是预算产物、不是文件读不到**：下一轮（`96699c07`）把 `q1/q2` 再改名成 `r1/r2`，
  预算被 `beginRun` 铺回 200 → `rematched:2, hashSkipped:0, unmatched:0`，上一轮那两条证据整族消失。
  同一轮再一次证到「按轮重算」，且是在**换了成因**的情况下（`hash_mismatch` 轮 → `sample_failed` 轮 →
  `cap` 轮，每轮 `localScanIssues` 只剩本轮的族）。
- **触顶归属仍随游标顺序**：吃 `cap` 的是 `d455` 不是 `d500`，与批次 C 单测夹具「断言只能按 `code`
  不能按路径」那条教训同构，设备侧复现了一次。

A5 的边界也顺手钉死：254 字节名创建/扫描/入库全通（且未截断），300 字节名在**创建侧**就被 FUSE 拒掉——
`head -c … > …mmm….mp4` 报 `Protocol error`（EPROTO，不是 ENAMETOOLONG），名字根本落不到盘上，
App 侧无从读到。⇒ `E_NAME_TOO_LONG` 在这套运行时从「本机不可复现」升级为「已证不可达」。

**本轮收口不变量**：`dupGroups:0`（11 轮扫描 + 501 条改名之后，批次 B 的口径仍成立），
`rows:2654 / available:2643 / missing:11`；报告页「文件不存在」从 7 条涨到 11 条，全是本实验各轮
留下的 stale `missing`（配对不认亲就不删行，见 §3 末与 §5 结论表的残留口径）。

## 6 结论与遗留

| 批次 | 设备侧结论 | 仍欠 |
| --- | --- | --- |
| A（A1/A2/A3/A4/A5） | A1 往返零驻留 + PSS 回落；A4 全量 1,931 条八键零命中、绝对路径字符串零命中 | A2/A3 是静态与架构守卫（无设备面）；A5 已证本机不可达（D-3：300 字节名在创建侧即 EPROTO）；华为真机 + Web |
| C | `ambiguous` 成因逐条可见、忽略→台账→恢复闭环、按轮重算；首页/报告页口径差异已钉死；**四档成因 `cap`/`ambiguous`/`sample_failed`/`hash_mismatch` 全部有设备读数（D-3）** | 华为真机 + Web |
| B | 归并 1 条 + 用户数据改嫁 + 三轮幂等 + 重复组归零 + 进度无孤儿 | 华为真机 + Web |
| D | 取证面完整，另补两件 | 华为真机一轮（决策 U6 的 `local` 模式仍只作旁证） |

**设备残留（如实记录，未清理）**：`MX02/同尺寸` 目录因两轮改名实验在索引里留下 4 条 `missing` 行
（`renamed-a/b`、`renamed2-a/b`），加上批次 D 的 3 条，报告页「文件不存在」现在念 **7 条**。这是设计使然而非缺陷：
`localFileRepo.deleteMany` 只在两处到达——归并掉的那一行（`localScanService.ts:914`）与**配对成功**时被并入旧行的新行
（`:1170`）；歧义配对（`ambiguous`）不认亲，所以旧名留在索引里。整根移除走的 `purgeRoot` 也是标 `missing`、**不删行**
（`src/services/playbackProgressService.ts:442`）。盘上文件名已还原为 `same-size-a/b.mp4`，索引量级 1,935 行。
