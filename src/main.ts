import { installConsoleCapture } from "@/shared/logBus";
import { registerAppShell } from "@/shared/pwaShell";
import { restoreLogLevel } from "@/native/logs";

// P1：安装 console 捕获（必须在所有业务代码之前，确保 logger.* 和裸 console.* 都被记录）
installConsoleCapture();

import { createApp } from "vue";
import { createPinia } from "pinia";

import App from "@/App.vue";
import router, { setComplianceGate } from "@/router";
import {
  bindAppToasts,
  complianceGate,
  ensureDemoData,
  initAutoCleanup,
  initCacheSweep,
  initCapabilities,
  initDoubanRuntime,
  initDownloads,
  initEpisodeRadar,
  initLineHealth,
  initLocalRoots,
  initLocalScans,
  initLocalMetadata,
  initLocalSearchIndex,
  initLocalWorkProjection,
  initMediaCustomization,
  initPlaybackProgressProjection,
  initSessionCacheCaps,
  initSessionRestore,
  initSettings,
  initSkipMarkMigration,
  initSpiderWarmup,
  initSubscriptionAutoRefresh,
  initWorkHistoryProjection,
} from "@/stores/bootstrap";

import "@/styles/global.css";
import "@/styles/player.css";
import "@/styles/player-chrome.css";

/**
 * 应用入口（SCF）。
 *
 * 启动顺序：
 * 1. 注册合规门禁实现（`@/stores/bootstrap` 暴露的 API-10 子集）
 * 2. 挂载 Pinia
 * 3. 演示数据启动钩子 `ensureDemoData()`（幂等；失败不阻塞启动）
 * 4. 挂载 router（守卫需要能读到设置）
 *
 * 分层约束（REV-09）：本文件作为 UI 侧装配层，**不直接 import `@/services/*`**；
 * 取实现与注入的动作集中在 `src/stores/bootstrap.ts`（Store → Service 链路合法）。
 */
async function bootstrap(): Promise<void> {
  const app = createApp(App);
  const pinia = createPinia();

  app.use(pinia);

  // 合规门禁：router 只依赖 get() 与 isComplianceAccepted()（技术方案 8.1 / FR-45）
  setComplianceGate(complianceGate);

  // 数据层事件 → 全局 Toast（服务层 toast 与 local:missing 提示，REV-23）
  bindAppToasts();

  await initSettings();

  // HM-03 批次 3：把设置里的会话缓存水位下发给媒体库那三份 LruMap（读的是刚预热好的缓存）。
  // 放在 initSettings 之后是硬要求——提前跑就只是把默认档又写一遍。
  await initSessionCacheCaps();

  // 批次1 + 演示数据 + B9 手动合并/自定义元数据：三者互不依赖（分别读写 kv 的独立键与
  // sources/media/lines/episodes），并行省掉一次 IDB 冷启动往返。仍在挂载前完成——HomeView
  // 不订阅 `sources:changed`，种子数据晚于首屏就会一直停在空态；两张表晚于首屏，
  // `searchGroups` 第一轮分组会漏掉合并与改名，表现为「刷一下搜索才生效」。
  await Promise.all([
    initLineHealth(),
    ensureDemoData(),
    initMediaCustomization(),
  ]);

  // DB v8：把 v7 的 `skipmark:<mediaId>` kv 行搬进 skipMarks 表（幂等，无旧数据时只有一次读键）。
  // 要 await 且在挂载前完成——播放页首帧就会读标记，迁移晚于它本轮会话只能看到空表。
  await initSkipMarkMigration();

  // P1：恢复 JS logger 级别（根据原生存储的详细日志开关状态）
  // 只影响后续日志 verbosity，内部已静默兜错，没必要让它挡首屏。
  void restoreLogLevel();

  // 下载队列 + 前后台生命周期（AC-72 / REV-22）：切后台暂停、回前台按设置自动恢复。
  // 内部的四个启动自检（存量坏任务清洗 / 僵尸检测 / HLS 完整性 / 重新入队）要扫全表并
  // 逐个 stat() 本地文件，是首屏最长的一段等待，因此不 await：任务列表页自己有 `load()`，
  // 自检过程又持续抛 `download` 事件，晚到的纠正一样会反映到 UI。
  // 注意 initDownloads 内部仍保持「清洗 → 僵尸 → 完整性 → bootstrap」原序，顺序颠倒会让
  // 坏任务被 autoResume 重新入队（见 downloadService.repairLocalArtifactTasks 注释）。
  void initDownloads();

  // B6：看完自动清理。设置里选了天数才会动文件（默认关），内部还要再等 20s 让首屏、
  // 队列恢复和字节自检先跑完，所以不 await；删完发 `cleanup:auto`，下载页据此刷新与挂撤销入口。
  void initAutoCleanup();

  // 豆瓣源跨源播放：让「仅片单」的豆瓣源能借 CMS 源的播放地址
  initDoubanRuntime();

  // v1.7/CHG-19：订阅自动刷新（24h TTL，fire-and-forget，不阻塞启动）
  initSubscriptionAutoRefresh();

  // F01：更新雷达（追更台账）。同样只在「启动 + 回前台 + 进本页」发轮，不常驻定时器；
  // 一轮要逐个打源，且内部已给播放/搜索/下载高峰让路，因此不 await。
  initEpisodeRadar();

  // F7：延迟一段时间后批量预热爬虫源，让「装完/重启后第一次搜索」不必现场加载 jar
  // （内部并发 ≤4，搜索一在途就自动让路）
  initSpiderWarmup();

  // MX-01：端能力探测（冷启动一遍 + 回前台重探）。放在目录核验之前只是为了让读数先落表，
  // 两者没有依赖：探针各自委托自己域内的判定源，谁先跑完都不改变对方的结论。
  initCapabilities();

  // IM-01：本地目录根核验（冷启动一遍 + 回前台一遍，无常驻定时器）。不 await——
  // 探针要逐个查 ContentResolver，首屏不该为此等着；结果翻转由 localRoots:changed 驱动界面。
  initLocalRoots();

  // IM-02：本地扫描的启动装配（补标上一进程留下的中断态 + 回后台自动暂停、回前台自动继续）。
  // 同样不 await：台账只有几行读，但它在 initLocalRoots 之后，让它自己排队即可；
  // 补标结果由 localScan:changed 驱动扫描页与首页卡片。
  initLocalScans();
  // HM-02B：本地作品投影的启动装配（订扫描终态重建 + 冷启动补建）。同样不 await——
  // 补建要整根读 localFiles，慢设备上是百毫秒级；进度由 localScan:changed 与状态快照驱动界面。
  initLocalWorkProjection();
  // MD-02：目录级 NFO 元数据采集的启动装配（订扫描终态补采 + 冷启动核对）。同样不 await——
  // 每根最多 200 次桥读取，慢盘上是秒级；结果只影响片库的年代/类型/集数三格，没有同步等待方。
  initLocalMetadata();
  // SE-01：本地搜索索引的启动装配（订作品投影重建 + 冷启动按 builtAt 戳补建）。同样不 await——
  // 分词可能走 Worker，整根写索引也不是首屏的前置条件；没建好之前查询侧会退回全表扫描并明说。
  initLocalSearchIndex();
  // OPT-10：弹幕/EPG 纯缓存的 TTL 过期 + 超上限淘汰（内部只开两个小事务，
  // 不 await——读时过期已覆盖功能正确性，这里只解决「再也不会被读到」的占用滞留）
  void initCacheSweep();

  // PL-02 批次 E：把老历史反推成「逐集逐版本」进度（只补不覆盖，重跑无副作用）。同样不 await——
  // 补建要整表读 history，老用户是几百到几千行；期间起播自然回落到 history 那条老路，没有正确性代价。
  // HI-01 接在它后面是有意的顺序依赖：版本表还没长出来就折投影，得到的是「只按 history 算」的卡，
  // 而 kv 标记会把这轮结论锁成「已是最新」，要等到下一次事实变化才纠正。两者都自捕异常，不会 reject。
  void initPlaybackProgressProjection().then(initWorkHistoryProjection);

  // G3：冷启动回到上次那集（进程被 ROM 清掉时用户看到的就是"闪退"）。
  // 必须 await 且在 app.use(router) 之前——它要抢在首帧导航前挂好改写守卫。
  await initSessionRestore(router);

  app.use(router);
  await router.isReady();
  app.mount("#app");

  // E1/C4：Web 端应用壳离线缓存。放在挂载之后且不 await——注册与预缓存不该占首帧，
  // 而原生容器里这条恒为 skip:native（判定见 pwaShell，四道闸门逐条有测试钉住）。
  void registerAppShell();
}

void bootstrap();
