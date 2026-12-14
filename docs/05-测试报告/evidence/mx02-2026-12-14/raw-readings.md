# 批次 D 设备侧原始读数（2026-12-14，MuMu 12 `192.168.3.3:5555`）

本轮是取证轮：不改代码、只取 §6 五行的读数。以下每条都注明取数通道，取不到的写明「通道不可用」。

## 1. 包身份（先证「设备跑的是本轮构建」再取任何读数）

```
$ adb -s 192.168.3.3:5555 shell dumpsys package com.qoder.cinema
  codePath=/data/app/~~eN5z05vET7NzNLHsMxknkg==/com.qoder.cinema-Pz5o1mzHEPoKY6LyQtwrww==
  versionCode=113 minSdk=29 targetSdk=35
  versionName=0.1.13
  lastUpdateTime=2026-12-14 10:56:27

$ adb -s ... shell md5sum <codePath>/base.apk
  078227fd52f447e91b4bab05b2fd622a  33956623 B  2026-12-14 10:56:27.654333332 +0800
$ md5sum android/app/build/outputs/apk/debug/app-debug.apk
  078227fd52f447e91b4bab05b2fd622a  33956623 B
```

构建产物与生效包同 md5 同字节数，装机时刻与 `lastUpdateTime` 一致 ⇒ 后续所有读数归属当前 HEAD 的包。
构建链：`scripts/dev-install.cjs`（前端构建 → `cap sync` → `gradlew.bat assembleDebug` → `adb install -r` → appops → `am start`）。

设备身份见 `naming-truth.txt` 首段：`NTH-AN00` / Android 12 / `x86_64` / `HONOR/Nottingham/...:12/V417IR/2721:user/release-keys`。
**注意**：这是 MuMu 12 模拟器伪造的厂商属性，不是华为真机；`ro.product.cpu.abi = x86_64` 是判据。本轮所有「设备侧」读数只代表 MuMu 这一运行时。

## 2. 命名 15 格 × 可扫 / 可播 / 可备份

- 可扫、可播、可备份三列的逐格结论在 `naming-truth.txt`（设备侧字节级真名，`ls -1` 外加尖括号 + `od -c` 原文）与 `fixture-manifest.md`（夹具意图）里。
- 库内字面证据：`post-import-db.json` 的 `mx02Rows` 共 14 行，`relativePath` 与 `documentId` 逐字符保留前导空格（`MX02/首尾空格/  前后带空格 .mp4`）、全角与〔〕、`#%&`、`+@`、emoji、超长中文名、嵌套四层。
- **尾随空格那一格在 Android/MuMu 上不可构造**：ROM 在创建时就把扩展名后的空格归一掉了（`od -c` 里是 `空格 . m p 4 \n`，即空格在 `.` 之前）。该格跨运行时结论相反，按 MX-02 既有口径**不得**拿任一运行时的本机产物当证据；本轮记为「设备侧不可构造」，不是「通过」。
- **同名不同大小写那一格**：共享存储大小写不敏感，目录里只有 `<A.mp4>` 一条，`a.mp4` 未另存 ⇒ 设备侧真实形态是一行。
- **引号那一格**：夹具未创建成功（`adb push` 侧被拒），设备侧无对照，三列均为「未测」。
- 可播：真片格 `MX02/真片/长津湖.2021.1080p.mp4` 在播放器起播并推进，读数 `currentTime: 13.425`、`levelSource: system`。
- 可备份：导出成功，`scope = referenced`（2 目录 / 6 条被引用文件 / 2 条逐版本进度），整包摘要
  `0e989028f6aed06a7349db53dc5d03518073f324574eacfabbecbb569efadb26`。导出走应用私有目录，不受 `MANAGE_EXTERNAL_STORAGE` 状态影响。
- 可恢复：见 `backup-import.md`。
- **夹具读数缺陷（已修，见下节）**：`scripts/permission-matrix-fixture.cjs` 的 `verifyAdb` 曾对 `ls -1` 逐行做了 `.trim()`，所以「前导/尾随空格」两格在脚本里必然被判成「变形」。设备侧真名以本目录的字节级清单为准，`ls-1-R.json` 那两格读数作废。

## 2b. 夹具修复后的复验（同日，`ls-1-R-postfix-*.json`）

`verifyAdb` 改为**按盘上字面比对**：只剥行尾 CR、剔掉 `ls -R` 的「绝对路径 + 冒号」标题行，不再 `trim()`；`loose` 的 trim 兜底保留为**诊断**而不是命中，字面不中时新增 `actual` 字段把盘上真名带出来，控制台那句从「变形」改成「归一 …（ROM 改的名，不是读本改的）」。

两棵树各跑一轮，读数一致（`原样命中 12 / 15`）：

| 产物 | 远端 | 字面命中 | 与修复前的差异 |
| --- | --- | --- | --- |
| `ls-1-R-postfix-download.json` | `/storage/emulated/0/Download/MX02` | 12 / 15（修复前 11） | `首尾空格/  前后带空格 .mp4` 由假「变形」翻成字面命中，`actual` = `"  前后带空格 .mp4"` |
| `ls-1-R-postfix-safroot.json` | `/storage/emulated/0/Movies/PeanutAC/MX02`（已授权 SAF 根） | 12 / 15 | 同上 |

修复后剩下的三条非字面命中全是设备侧真实行为，不再是脚本读歪：`扩展名后面还有空格.mp4 ` → 盘上 `扩展名后面还有空格.mp4`（ROM 创建时归一，`loose` 仍为真）；`a.mp4`、`引号/双引号"和单引号'.mp4` → 盘上没有（`loose` 为假，即「丢失」）。`loose` 总数修复前后都是 13，说明改动只翻了「字面是否相等」这一判，没有放宽命中口径。

## 3. Android `revoked` 文案与行为

- 撤销手段只能用 `cmd appops set com.qoder.cinema MANAGE_EXTERNAL_STORAGE deny`（系统设置里没有单项 SAF 撤销入口；`appops` 裸命令在该 ROM 不在 PATH，需走 `cmd appops`）。
- 撤销瞬间：`logcat -b events -s am_kill` → `12-14 11:00:58.752 I am_kill : [0,3423,com.qoder.cinema,0,MANAGE_EXTERNAL_STORAGE changed.]`，`logcat -b crash` 对该包 **0 命中** ⇒ 是系统直接杀进程，不是 App 自己走进可恢复态。所以「权限撤销后 1 次操作内进可恢复状态」这一判据**不能用这条杠杆在 Android 上验**，它只能验「进程被杀后重启能否自恢复」。
- 恢复：`MANAGE_EXTERNAL_STORAGE: allow; time=+14m56s ago; rejectTime=+15m43s ago`（拒绝时刻与 `am_kill` 对齐）。重启 App 后根仍为 `granted`、索引与进度未受影响。
- 改测真正影响 SAF 根的那一格（把已授权根所在目录改名）：
  - 点「核验」仍判**可访问** —— 列举返回空不等于授权失效，`localRoots.state` 不翻 `revoked`；
  - 整根重扫在根枚举处抛错 → 扫描级 `E_ROOT_UNAVAILABLE`（「本地目录当前不可访问，请检查存储设备或更换目录」），**脏轮不洗账**：14 行 MX02 的 `availability` 仍为 `available`，台账未被清空（批次 C 的口径在设备上成立）；
  - 还原目录名后在同一 rootId 上点「继续」即恢复，`scanGeneration` 19 → 20。
- 结论：`LocalRootSheet.vue:95` 的「`revoked` 且 Web 才写『重新选择该目录』」分档在 Android 侧本轮**不可达** —— Android 走的是「状态仍可访问 + 扫描报错」形态，不产生 `revoked` 行。因此**不必为 Android 追加 revoked 文案**（分档已存在且方向正确），但「真撤销 SAF 树授权」下的 revoked 态仍需在真机人工复核（`LocalRootsPlugin.java:53` 注释：Android 没有持久授权被撤销的广播，只能靠 `query()` 抛错判定）。

## 4. 批次 B 的设备侧实证（重复行归并）

- 设备上手工造一条同 rootId + 同 relativePath 的重复行（复制保留行的主键与身份字段，原行不动），在该行上真实播放以生成逐版本进度（进度行 `local:bde8488e-...~1v4ft3i`）。
- 触发整根重扫后读数：`duplicatesMerged: 1`、`duplicateDataMoved: 1`；该路径在 `localFiles` 只剩一行，进度按新者胜挂到保留行，死 id 上零残留。
- 报告页念出归并句「本轮归并 1 条」——这是 §5 报告文案在设备上的首次呈现。
- 归并后「继续观看」与识别确认原样还在（覆盖表未牵连同目录其他行）。

## 5. 扫描报告页逐类读数（批次 C 的界面侧）

PeanutAC 根（干净轮）：

| 类别 | 读数 | 出处 |
| --- | --- | --- |
| 文件不存在 | 3 条 | 整根现算 |
| 不支持的扩展名 | 2 条 | 本轮台账 |
| 识别待确认（含元数据冲突） | 16 条 | 整根现算，明细是目录粒度 |
| 改名/移动未接上 | 见下 | 本轮台账 |
| 本轮归并同路径重复行 | 1 条 | 台账 `duplicatesMerged` |

PeanutStress 根（1900 条、未建立作品索引）：识别待确认那一类念**未知**，句子是「这个根还没有建立作品索引，待确认数没法念」；脏轮次里「改名/移动未接上」念「这一轮没做改名/移动配对（目录没读全或整根没扫完），没有可念的数」——`unavailable` 而不是 0，批次 C 的诚实分档在设备上成立。

## 6. BUG-09 首页/搜索/媒体库反复进出（`nav-switch-2026-12-14.json`）

判据沿用 `scripts/device-memory-switch-probe.cjs` 的分档阈值，只把导航目标从播放页切集换成 `home → search → library → search → home → library`（临时探针，不入库）。

```
ROUNDS=20，每轮 6 次 router.push，SETTLE 900ms
round  0: dom=452 pss=188147 fd=206 blob=null
round 10: dom=452 pss=187245 fd=203 blob=null
verdict: domGrowth 0 / pssRatio 0.9969 / fdGrowth 0 / blobGrowth 0 / pass=true
limits : dom≤800, pssRatio≤1.25, fd≤24, blob≤4
```

**通道边界（这三格取不到，不是零增长）**：

- `Memory.getBrowserCounters` 在 MuMu 的 WebView 上返回 `-32601 'Memory.getBrowserCounters' wasn't found` ⇒ BlobURL 列恒为 `null`。
- `performance.memory.usedJSHeapSize` 在该 WebView 上恒值（`heapGrowthKB` 恒 0），与既有结论一致，不可作为证据；内存读数一律走 `dumpsys meminfo` 的 `TOTAL PSS`。
- 裸 `ls /proc/<pid>/fd` 被 deny（返回 1 行错误 → 计数假成 1）；debuggable 包必须 `run-as com.qoder.cinema sh -c 'ls /proc/<pid>/fd | wc -l'`，本轮 fd 基线 202–206。
- 「监听计数归零」这一格设备侧取不到：`EventBus.listenerCount()`（批次 A2 新增）只在模块内可达，页面上下文没有 `appEvents` 句柄 ⇒ 该格只有 `tests/views/MigrationWizardEvents.spec.ts` 的 4 条自动化读数，装机读数需 Web 端或加调试入口后才能取。

## 7. 未复现 / 未覆盖

- A5 的 `E_NAME_TOO_LONG`：MuMu/Android 12 这层未触发 255 字节级拒止（文件名与全路径都在上限内），文案在设备上的呈现仍未验。
- BUG-05 / BUG-08 的「真授权撤销下的播放与备份」：本轮只验了 appop 撤销（表现为系统杀进程）与目录失联（表现为扫描失败），SAF 树授权的真实撤销需系统设置逐项点，仍欠人工轮。
- Web 侧装机验收四批全欠。
