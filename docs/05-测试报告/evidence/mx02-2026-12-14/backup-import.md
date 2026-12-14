# 「可恢复」格：备份在设备上的真实导入读数（2026-12-14）

## 通道

原生 SAF 文件选择器无法自动化，改走 CDP 直接给备份页那个 `<input class="backup-file-input" type="file">` 塞设备侧文件（`DOM.setFileInputFiles`，临时探针 `backup-import-probe.cjs` / `backup-run-import.cjs`，不入库）：

```
goto: ok  hash: #/settings/backup  inputFound: true
setFileInputFiles: {}                      # 成功，无 exception
selected: ["已选择：mx02-restore-clean.json"]
parseError: null
```

被导入的文件就是本轮从同一台设备导出的那份（`run-as` 从 `/data/user/0/com.qoder.cinema/files/backup/peanutmov-backup-2026-12-14.json` 取回，943,614 B，再推回 `/storage/emulated/0/Download/`）。即「设备导出 → 设备导入」闭环，摘要 `0e989028…` 与 §raw-readings 第 2 节同源。

## 界面读数（导入前）

- 包内计数：源 617 · 收藏 0 · 历史 24 · 下载 2 · 直播源 8 · EPG 源 1 · 订阅 11 · `schemaVersion 9` · 导出于 2026-12-14 11:02:03。
- 与当前库的差异：**新增 17 · 覆盖 750 · 删除 0**；分类明细里「本地片库（待重关联）」是唯一有新增的一行（17），其余全是覆盖。
- 本地片库那一句：`本地片库 2 个目录 / 6 条文件 / 2 条逐版本进度（仅被引用的文件），导入后需授权目录才能接回`。
- 本机专属引用缺口：`13 条本机专属引用未随备份恢复：下载 2、待重关联的进度 2、本地片库投影 9，需本机重新可用后才会生效`。

## 导入结果（合并模式，一次点击跑完）

```
导入前快照        1   已留快照（不含凭据，921 KB，7 天内可回退）
设置回落          1   设置已按备份回落
观看历史与播放进度 109  24 条观看历史、85 条逐版本进度已恢复；作品级投影已重算
片头片尾标记       5   标记表已随备份恢复
节目提醒排期       0   原生排期已重新对账：核对 0 / 改期 0 / 错过 0
本地片库重关联    17   17 条已写入重关联暂存表，需在片库页授权目录并匹配后才会真正生效
```

快照面板随即出现两条可回退记录：`2026/12/14 11:15 · 921.4 KB`（本次）与 `2026/12/10 12:58 · 919.2 KB`（更早一份），并明写「回退只还原正式表，本地片库域与重关联写回不受影响」。

## 落库核对（`post-import-db.json` / `post-import-relink.json`）

```
DB version 19（store 30 个，重关联表名为 relinkItems）
counts: relinkItems 17 · localFiles 1931 · playbackProgress 87 · localRoots 2 · localWorks 15
```

- **正式表未被污染**：`localFiles` 仍 1931 行（= PeanutAC 31 + PeanutStress 1900），与导入前一致；两个根仍 `granted`。这正是 BK-02 批次 E 的设计——本地片库只进暂存表，正式表一条没动。
- **暂存 17 条按族分布**：`file 6 / work 3 / progress 2 / versionPref 2 / root 2 / localProgress 1 / workMetadata 1`，全部 `match: 'pending'`。
- **命名字面在暂存表里也没变形**：`kind: 'file'` 那 6 行的 `payload.relativePath` 逐字符保留原样（`MX02/真片/长津湖.2021.1080p.mp4`、`士兵突击 S01/士兵突击 S01E12 [中文 空格 emoji 🔥 方括号].mp4`、`坏文件/伪装成mp4的网页.mp4` …）。
- **便携键刻意归一**：同一行的 `portableKey` 是小写形态（`bk-file:1:mx02/真片/长津湖.2021.1080p.mp4~jny3z6`）——跨机匹配走大小写不敏感的键，界面与重关联走字面路径。两者不是一回事，取证时别拿 `portableKey` 当「路径变形」的证据。
- **新者守在设备上生效**：备份里那条未完成的 `local:bde8488e-0571-45dd-88fb-3be7b66a33fb~1v4ft3i`（4.52s、更旧的 `updatedAt`）**没有**盖掉现场那条（`pos: 0`、`updatedAt: 1797217606243`，即播完写 0 的 AC-51 语义）。85 条恢复的都是线上源的 `web:` 进度，本机 2 条 `local:` 进度原样保留 ⇒ 逐版本进度「新者胜」不是只在单测里成立。

## 这一格该怎么念

`可恢复 = 备份能被本机解析并落库，但「文件接回」是设计上的两步（授权目录 + 匹配），不是一次导入完成的事`。界面把这一点说透了（导入后仍在页面上挂着「其中 17 条本地片库记录还在等重关联——授权这台设备上的目录并匹配后，续播位置与整理结果才会真正落回片库」+「打开迁移与重关联」入口）。

未覆盖：跨机场景（换一台设备、rootId 变化后的重关联向导）与 SAF 树授权真撤销下的导入，本轮都在同一台模拟器上、同一个根上完成，不构成跨机证据。
