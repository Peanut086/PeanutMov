/**
 * 启动装配层（REV-09 修复）
 *
 * 《开发任务拆分》2.2 规定 UI 包只允许 import `@/services/{castService,backupService,deviceService}`，
 * 而 `src/main.ts`（SCF 文件）此前直接 import 了 `settingsService` 与 `seedService`，属白名单外引用。
 *
 * 修复方式（未扩白名单）：把"取实现 + 注入"的动作下沉到 Store 层（Store → Service 是合法分层），
 * `main.ts` 只依赖本模块导出的纯函数：
 * - `complianceGate`：注入 router 的合规门禁（API-10 的两个方法子集）；
 * - `initSettings()`：预热设置（失败不阻塞启动）；
 * - `ensureDemoData()`：演示数据幂等种子（失败只记日志）；
 * - `restoreDemoSource()`：设置/源管理页的「恢复演示源」（REV-14 / FR-43 / AC-97）。
 */
import type { Router } from 'vue-router';

import type { ComplianceGateLike } from '@/router';
import { cacheRepo } from '@/db/repositories/cacheRepo';
import { onAppStateChange, type AppLifecycleState } from '@/native/appLifecycle';
import { settingsService } from '@/services/settingsService';
import { bindSessionRestore } from '@/services/sessionRestoreService';
import { seedService } from '@/services/seedService';
import { downloadService } from '@/services/downloadService';
import { AUTO_CLEANUP_FIRST_RUN_DELAY_MS, runAutoCleanup } from '@/services/autoCleanupService';
import { runOfflineRemuxMigration } from '@/services/offlineRemuxMigration';
import { appEvents } from '@/services/events';
import { lineHealthService } from '@/services/lineHealthService';
import { lineQualityService } from '@/services/lineQualityService';
import { mediaMergeService } from '@/services/mediaMerge';
import { mediaOverlayService } from '@/services/mediaOverlay';
import { applySessionCacheCaps, libraryService } from '@/services/libraryService';
import { skipMarkService } from '@/services/skipMarkService';
import { projectFromHistory } from '@/services/playbackProgressService';
import { rebuild as rebuildWorkHistory } from '@/services/workHistoryService';
import { configureDoubanRuntime } from '@/sources/douban/doubanRuntime';
import { useUiStore } from '@/stores/uiStore';
import { toAppError } from '@/shared/errors';
import { logger } from '@/shared/logger';
import type { AppSettings, Source } from '@/types';

/** router 合规门禁实现（只暴露 get / isComplianceAccepted，避免 router 感知 Service） */
export const complianceGate: ComplianceGateLike = {
  get: (): Promise<Pick<AppSettings, 'complianceVersion' | 'complianceAcceptedAt'>> => settingsService.get(),
  isComplianceAccepted: (version: number): Promise<boolean> => settingsService.isComplianceAccepted(version),
};

/** 设置预热：读一次即落内存缓存；失败只记日志（页面各自有错误态） */
export async function initSettings(): Promise<void> {
  try {
    await settingsService.get();
  } catch (e) {
    logger.error('设置初始化失败（不阻塞启动）', toAppError(e, 'E_DB'));
  }
}

let sessionCacheCapsBound = false;
let sessionCacheCapsUnsubscribe: (() => void) | null = null;

async function applyPersistedSessionCacheCaps(): Promise<void> {
  const settings = await settingsService.get();
  applySessionCacheCaps(settings.sessionCacheCaps);
}

/**
 * HM-03 批次 3：媒体库会话缓存上限的装配（冷启动下发 + 设置变更跟随）。
 *
 * 上限活在 `LruMap` 实例里（模块作用域），构造时只读一次常量——不接这一趟，用户改完设置
 * 要等下次冷启动才生效，BK-01 那句「修改立即生效」就只是文案。
 *
 * 为什么订阅 `settings:changed` 而不是让设置页直接调下发：备份恢复与「恢复默认」也改这一格，
 * 走同一个出口才不会出现「一处生效一处不生效」；失败只记日志——水位退回默认档不影响功能。
 */
export async function initSessionCacheCaps(): Promise<void> {
  if (sessionCacheCapsBound) return;
  sessionCacheCapsBound = true;
  sessionCacheCapsUnsubscribe = appEvents.on('settings:changed', () => {
    void applyPersistedSessionCacheCaps().catch((e: unknown) => {
      logger.debug('会话缓存水位跟随设置失败（按当前水位继续）', toAppError(e, 'E_DB'));
    });
  });
  try {
    await applyPersistedSessionCacheCaps();
  } catch (e) {
    logger.error('会话缓存上限下发失败（按默认水位运行）', toAppError(e, 'E_DB'));
  }
}

/** 测试用：清掉装配标记并摘掉监听 */
export function __resetSessionCacheCapsBinding(): void {
  sessionCacheCapsUnsubscribe?.();
  sessionCacheCapsUnsubscribe = null;
  sessionCacheCapsBound = false;
}

/**
 * 批次1：线路健康记忆初始化（加载持久化数据）；失败只记日志，不阻塞启动。
 *
 * 画质记忆跟它同一条链：两者都是「读要同步、键位同构」的线路级记忆，缺这一份时排序
 * 只是退回原口径，不值得为它单开一个启动阶段。
 */
export async function initLineHealth(): Promise<void> {
  try {
    await Promise.all([lineHealthService.init(), lineQualityService.init()]);
  } catch (e) {
    logger.error('线路健康记忆初始化失败（不阻塞启动）', toAppError(e, 'E_DB'));
  }
}

/**
 * B9：手动合并关系 + 用户自定义元数据的装载。
 *
 * 两个服务都是「内存表先有，computed 才投影得到」，所以放在挂载前那一组并行里：
 * 代价只有一次 `kv.keys()` 扫描加几条读（无网络、无全表遍历），收益是首屏卡片直接就是
 * 合并后的一张卡，不会先渲染成两张再收拢。失败只记日志——读不到时按「没有手动关系」
 * 走原口径，比挡启动或报错更符合这两份数据的定位。
 */
export async function initMediaCustomization(): Promise<void> {
  try {
    await Promise.all([mediaMergeService.ensureLoaded(), mediaOverlayService.ensureLoaded()]);
  } catch (e) {
    logger.error('手动合并/自定义元数据加载失败（不阻塞启动）', toAppError(e, 'E_DB'));
  }
}

/**
 * G3：冷启动会话恢复接线。
 *
 * 必须在 `app.use(router)` 之前 await 完成——首帧导航要被一次性 beforeEach 改写，
 * 安装后再 replace 会先挂载首页再跳播放页，看得见一次闪跳。
 * 失败只记日志，退回"每次启动都从首页开始"的原行为。
 */
export async function initSessionRestore(router: Router): Promise<void> {
  try {
    await bindSessionRestore(router);
  } catch (e) {
    logger.error('会话恢复接线失败（不阻塞启动）', toAppError(e, 'E_DB'));
  }
}

/** 演示数据种子：幂等；失败不阻塞启动（FR-43 / AC-95） */
export async function ensureDemoData(): Promise<void> {
  try {
    await seedService.ensureDemo();
  } catch (e) {
    logger.error('演示数据初始化失败（不阻塞启动）', toAppError(e, 'E_DB'));
  }
}

/**
 * 下载队列初始化 + 应用生命周期接线（AC-72 / REV-22）。
 *
 * `downloadService.bootstrap()` 会：
 * 1. 订阅前后台切换：进后台把所有"下载中"转"已暂停"并保留进度；回前台按
 *    `settings.download.autoResume` 自动恢复；
 * 2. 重新入队可恢复任务（离线时跳过，回前台/联网后由生命周期再次触发）。
 *
 * REV-24：僵尸任务检测在 bootstrap 之前执行，把 app 重启后残留的 "downloading"
 * 任务标记为 failed（进程已死，任务必然是僵尸）。
 *
 * 幂等；失败只记日志，不阻塞启动。
 */
export async function initDownloads(): Promise<void> {
  try {
    // P0-3：先清洗「地址指向本地文件」的存量坏任务，再跑僵尸检测——
    // 顺序颠倒会让它们被 autoResume 重新入队，回到"进度 0 的重试循环"。
    await downloadService.repairLocalArtifactTasks();
    await downloadService.checkZombieTasks();
    await downloadService.checkCorruptedHlsTasks();
    await downloadService.bootstrap();
    // B5：字节自检要逐条 stat/idb 取产物字节（几百次桥调用），不进启动关键路径；
    // 跑完自己落一条「下载字节自检」日志，UI 靠 integrity 事件刷新徽标。
    void downloadService.checkArtifactBytes().catch((e: unknown) => {
      logger.warn('下载产物字节自检失败（不阻塞启动）', toAppError(e).message);
    });
    // P0-1：存量 .ts 离线文件的后台转封装（内部延迟 + 等队列空闲，不阻塞启动）
    void runOfflineRemuxMigration();
  } catch (e) {
    logger.error('下载队列初始化失败（不阻塞启动）', toAppError(e, 'E_DB'));
  }
}

/** 恢复演示源（重新启用并补齐条目，不重复插入）；供源管理页「恢复演示源」使用 */
export function restoreDemoSource(): Promise<Source> {
  return seedService.restoreDemo();
}

/**
 * B6：看完自动清理（设置里选了天数才动文件，默认关）。
 *
 * 排在下载初始化之后、且再等一轮：它要读全量历史与全部已完成任务、逐条删产物，
 * 而启动窗口里首屏、队列恢复、B5 字节自检都在抢 IDB 与原生桥。删完会发 `cleanup:auto`
 * 事件让下载页刷新列表与撤销入口。
 * 失败只记日志——清理没跑成，最坏是磁盘多留几个文件，比启动链路上抛错好。
 */
export async function initAutoCleanup(): Promise<void> {
  try {
    await new Promise((resolve) => setTimeout(resolve, AUTO_CLEANUP_FIRST_RUN_DELAY_MS));
    await runAutoCleanup();
  } catch (e) {
    logger.warn('看完自动清理失败（不阻塞启动）', toAppError(e).message);
  }
}

/**
 * v7 → v8 片头/片尾标记搬表（B-06 / DB v8），幂等。
 *
 * 旧数据是 `skipmark:<mediaId>` 的 kv 行（绝对秒、整季一条），要换算成「作品身份 + 集号」
 * 的新记录，而作品身份靠条目标题解析——所以放在演示数据种子之后跑，别把键退化成
 * `m:<mediaId>` 这种换源即失效的私人键。原 kv 行保留，降级回 v7 仍读得懂。
 * 失败只记日志：新表读不到旧标记，比启动卡住好。
 */
export async function initSkipMarkMigration(): Promise<void> {
  try {
    const { migrated } = await skipMarkService.migrateLegacyKvMarks();
    if (migrated > 0) logger.debug('片头/片尾标记已迁入 v8 表', { migrated });
  } catch (e) {
    logger.warn('片头/片尾标记迁移失败（不阻塞启动）', toAppError(e, 'E_DB').message);
  }
}

/**
 * PL-02 批次 E：`history` → `playbackProgress` 的一次性补建（决策 V3）。
 *
 * 与 `initSkipMarkMigration` 的差别是**不 await**：补建要读 `history` 全表并逐行写版本表，
 * 老用户是几百到几千行——挡在挂载前就是白屏。而它晚一点没有正确性代价：读路径本来就是
 * 「版本表命中就用，没命中回退 `history`」，补建期间起播只是少借一次同集位置。
 *
 * 幂等靠两道（见 `projectFromHistory`）：kv 标记决定这轮值不值得跑，`putGuarded` 决定这行
 * 该不该写——只补不覆盖，重跑无副作用。失败只记日志，不阻塞启动。
 */
export async function initPlaybackProgressProjection(): Promise<void> {
  try {
    const report = await projectFromHistory();
    if (report.written > 0 || report.rejected > 0) {
      logger.debug('版本进度补建完成', { ...report });
    }
  } catch (e) {
    logger.warn('版本进度补建失败（不阻塞启动）', toAppError(e, 'E_DB').message);
  }
}

/**
 * HI-01：`history` + `playbackProgress` → `workHistory` 的开机补建（决策 W2）。
 *
 * 与 PL-02 那道补建的差别只在**接棒顺序**：`main.ts` 把它挂在 `initPlaybackProgressProjection()`
 * 之后跑。版本表是投影的主要事实源，抢在它前面折会得到「只按 history 算」的卡，而 kv 标记会把
 * 这轮结论锁成「已是最新」，要等下一次事实变化才纠正。幂等同样两道：kv 标记决定这轮扫不扫，
 * 重算本身决定每张卡写什么（见 `rebuild`）。失败只记日志，不阻塞启动。
 */
export async function initWorkHistoryProjection(): Promise<void> {
  try {
    const report = await rebuildWorkHistory();
    if (report.written > 0 || report.skipped > 0) {
      logger.debug('作品级投影补建完成', { ...report });
    }
  } catch (e) {
    logger.warn('作品级投影补建失败（不阻塞启动）', toAppError(e, 'E_DB').message);
  }
}

/**
 * OPT-10：缓存清扫（弹幕 / EPG 的过期条目 + 超出 LRU 上限的最旧条目）。
 *
 * 每次启动一次、fire-and-forget：读时过期只覆盖"还会被读到"的键，换过关键词的弹幕匹配
 * 与看过一次的频道节目单没人再读，就永久留在盘上（单条弹幕缓存可达数 MB）。
 * 失败只记日志——纯缓存，清不动也不影响功能。
 */
export async function initCacheSweep(): Promise<void> {
  try {
    const swept = await cacheRepo.sweep();
    if (swept.danmaku > 0 || swept.epg > 0) {
      logger.debug('缓存清扫完成', { danmaku: swept.danmaku, epg: swept.epg });
    }
  } catch (e) {
    logger.warn('缓存清扫失败（不阻塞启动）', toAppError(e, 'E_DB').message);
  }
}

/**
 * 豆瓣源跨源播放装配（幂等）。
 *
 * 豆瓣只有片单，播放地址要向 CMS 源借用；装配后 registry 里的
 * `DoubanAdapter` 才能解析出真实播放地址。幂等，可重复调用。
 */
export function initDoubanRuntime(): void {
  try {
    configureDoubanRuntime();
  } catch (e) {
    logger.error('豆瓣跨源播放装配失败（不阻塞启动）', toAppError(e, 'E_UNKNOWN'));
  }
}

/**
 * FIX-06 / FR-51 / AC-119：订阅自动刷新（启动 + 回前台触发，Q-05=A）。
 *
 * - 启动即触发一次；
 * - 同时接线应用生命周期：仅在「回前台」时补触发（进后台不做任何事）；
 * - 24h TTL 去重、在途合并、离线跳过全部在 `subscriptionLifecycleService.autoRefreshIfDue`
 *   内部完成，**不使用 `setInterval` 等常驻定时器**；
 * - 全部 fire-and-forget（服务层不抛异常），不阻塞启动。
 */
export function initSubscriptionAutoRefresh(): void {
  // P1-6：本模块静态 import 会把整条订阅生命周期链（→ importService → 各类解析器 + 刷新台账）
  // 压进首屏 chunk。改成动态导入后，首屏只需装配层本身，刷新语义不变：
  // 仍是「启动即发起一次 + 接线回前台」，只是延后到模块取到之后，TTL 去重与在途合并照旧。
  void import('@/services/subscriptionLifecycleService').then(({ subscriptionLifecycleService }) => {
    void subscriptionLifecycleService.autoRefreshIfDue('startup');
    subscriptionLifecycleService.bindAutoRefresh();
  });
}

/**
 * F01：更新雷达的启动装配（冷启动补一轮 + 接线回前台，无常驻定时器）。
 *
 * 与 `initSubscriptionAutoRefresh` 同一套取舍：触发点只有「启动 / 回前台 / 进雷达页」，
 * 因为后台轮询在 Android 上既会被省电策略杀掉，又会长期占着和点播同一批爬虫实例。
 * 让路判定（播放/搜索/下载高峰）、TTL 去重、在途合并全在 `episodeRadarService.checkDue` 内部，
 * 这里只负责发起与接线；`bindLifecycle` 幂等，返回的 unbind 由服务自己的 `__resetRadarState` 摘除。
 *
 * 不 await：一轮要逐个打源，首屏不该为此等。动态导入与 P1-6 同因——静态引入会把
 * `updateRadarRepo` + 聚合链压进首屏 chunk。
 */
export function initEpisodeRadar(): void {
  void import('@/services/episodeRadarService').then(({ episodeRadarService }) => {
    episodeRadarService.bindLifecycle();
    void episodeRadarService.checkDue('startup').catch((e: unknown) => {
      logger.warn('更新雷达启动检查失败（不阻塞使用）', toAppError(e, 'E_DB').message);
    });
  });
}

/**
 * F7 / FR-51：启动后批量预热爬虫源（fire-and-forget，不阻塞启动）。
 *
 * 既有的 `prewarm` 全部挂在真实请求路径上，所以「装完 / 重启后的第一次搜索」必然把
 * jar 下载 + dex + 防护初始化算进单源搜索超时——真机实测启动后 30 秒即搜有 12 个源
 * 因此被记成「搜索超时」，等后台体检加载完再搜同一关键词则超时数为 0。
 * 这里补上主动起跑点；扫描内部并发 ≤4，且一旦有搜索在途立即让路。
 */
export function initSpiderWarmup(): void {
  void libraryService.warmupSources();
}

let unbindToasts: (() => void) | null = null;
let localRootsBound = false;

/**
 * IM-01 批次 C：本地目录根的核验接线（冷启动 + 回前台，决策 U3）。
 *
 * 刻意不挂 `setInterval`：Android 没有「持久授权被用户撤销」的广播，探针是唯一可信的判定，
 * 但 10 个根 × 每根最多列举 200 条的代价不该由常驻定时器长期付。用户看得见的新鲜度来自三处
 * ——冷启动跑一遍、回前台再跑一遍、进「本地目录」面板时那一次；同一根的并发核验由服务层
 * 合并在途任务，不会重复打桥。
 *
 * 不 await：首屏不该等探针。状态翻转走 `localRoots:changed`，首页就绪卡与设置页各自订阅刷新。
 * 动态导入与 P1-6 同因——静态引入会把 `localRootRepo` + `localFs` 桥压进首屏 chunk。
 * 幂等：重复调用（如热更/测试重装）只接一次生命周期监听。
 */
export function initLocalRoots(): void {
  if (localRootsBound) return;
  localRootsBound = true;
  void import('@/services/localRootService').then(({ localRootService }) => {
    void localRootService.refreshAll().catch((e: unknown) => {
      logger.warn('本地目录根启动核验失败（不阻塞启动）', toAppError(e, 'E_DB').message);
    });
    let lastState: AppLifecycleState | null = null;
    onAppStateChange((state) => {
      if (state === lastState) return;
      lastState = state;
      if (state !== 'active') return;
      void localRootService.refreshAll().catch((e: unknown) => {
        logger.warn('本地目录根回前台核验失败（不阻塞使用）', toAppError(e, 'E_DB').message);
      });
    });
  });
}

/** 测试用：清掉「已装配」标记，让 `initLocalRoots` 可重复验证（监听本身由 appLifecycle 的 reset 清） */
export function __resetLocalRootsBinding(): void {
  localRootsBound = false;
}

let localScansBound = false;

/**
 * IM-02 批次 C：本地扫描的启动装配（补标中断 + 前后台自动暂停/继续）。
 *
 * 两件必须挂在启动链上的事：
 * 1. **补标 `interrupted`**（决策 V5 前半段）：进程被系统杀掉时没人有机会写终态，
 *    台账里会留着一条永远"在跑"的记录。冷启动先把它落成中断态，界面才敢说真话，
 *    用户也才知道"点继续能从上次那儿接着扫"。
 * 2. **回后台自动暂停、回前台自动继续**（决策 V5 后半段）：只在进程内标记过"我是被
 *    后台暂停的"的那些根才自动继续——用户自己按过暂停的，不能替他偷偷跑回去。
 *
 * 与 `initLocalRoots` 同样的三条纪律：动态 import（不把扫描链压进首屏 chunk）、
 * 不 await（冷启动不该等台账）、不挂 `setInterval`（决策 U3 的口径延续到 IM-02）。
 * 幂等：重复调用只接一次生命周期监听。
 */
export function initLocalScans(): void {
  if (localScansBound) return;
  localScansBound = true;
  void import('@/services/localScanService').then(({ localScanService }) => {
    // 补标要先跑完再挂生命周期：晚一步的话回前台的续扫可能把中断态记录又当成在途目标。
    void localScanService
      .recoverInterrupted()
      .catch((e: unknown) => {
        logger.warn('本地扫描中断态补标失败（不阻塞启动）', toAppError(e, 'E_DB').message);
      })
      .finally(() => {
        let lastState: AppLifecycleState | null = null;
        onAppStateChange((state) => {
          if (state === lastState) return;
          lastState = state;
          if (state === 'background') {
            localScanService.pauseForBackground();
            return;
          }
          void localScanService.resumeFromForeground().catch((e: unknown) => {
            logger.warn('本地扫描回前台续扫失败（不阻塞使用）', toAppError(e, 'E_DB').message);
          });
        });
      });
  });
}

/** 测试用：清掉「已装配」标记（监听本身由 appLifecycle 的 reset 清） */
export function __resetLocalScansBinding(): void {
  localScansBound = false;
}

let localWorksBound = false;

/**
 * HM-02B 批次 B：本地作品投影的启动装配（订扫描终态 + 冷启动补建）。
 *
 * 只做两件事：接上 `localScan:changed`（一轮干净走完就重建该根的投影），以及冷启动核对一遍
 * 已知根——有投影就标 `ready`，没有但有合格轮次就排队补建（用户说的「索引待建立」就是这段）。
 *
 * 与 `initLocalRoots` / `initLocalScans` 同样的三条纪律：动态 import（不把投影链压进首屏 chunk）、
 * 不 await（补建要读整根 `localFiles`，首屏不该等它）、不挂 `setInterval`（触发全靠事件）。
 * 幂等：重复调用只接一次。放在 `initLocalScans` 之后只是让中断态先落账，冷启动那一次核对读到
 * 的就是终态而不是在途态；判据本身不依赖这个顺序（`judge` 只认 `completed`）。
 */
export function initLocalWorkProjection(): void {
  if (localWorksBound) return;
  localWorksBound = true;
  void import('@/services/localWorkProjectionService').then(({ localWorkProjectionService }) => {
    localWorkProjectionService.start();
  });
}

/** 测试用：清掉「已装配」标记 */
export function __resetLocalWorksBinding(): void {
  localWorksBound = false;
}

let localMetadataBound = false;

/**
 * MD-02 批次 B：本地作品元数据（目录级 NFO）采集的启动装配（订扫描终态 + 冷启动补采）。
 *
 * 三条纪律与投影同源（动态 import / 不 await / 不挂定时器），而且**必须排在投影之后**：
 * 采集服务复用投影服务的干净轮闸门与 `workId` 口径，同一次扫描完成事件两边各排一次队，
 * 但各自串行——把补采放在首屏等不到的位置，是因为它每根最多花 200 次桥读取（决策 V2），
 * 比投影的纯库读慢一到两个数量级，绝不能变成开屏的同步代价。
 */
export function initLocalMetadata(): void {
  if (localMetadataBound) return;
  localMetadataBound = true;
  void import('@/services/localMetadataService').then(({ localMetadataService }) => {
    localMetadataService.start();
  });
}

/** 测试用：清掉「已装配」标记 */
export function __resetLocalMetadataBinding(): void {
  localMetadataBound = false;
}

let localSearchIndexBound = false;

/**
 * SE-01 批次 C：本地搜索索引的启动装配。
 *
 * 排在投影之后：索引服务订的是 `localWorks:changed`，而冷启动补建投影时也会发这个事件；
 * 先装订才能接住那一轮。与同组三条纪律一致——动态 import、不 await、不挂定时器。
 */
export function initLocalSearchIndex(): void {
  if (localSearchIndexBound) return;
  localSearchIndexBound = true;
  void import('@/services/localSearchIndexService').then(({ localSearchIndexService }) => {
    localSearchIndexService.start();
  });
}

/** 测试用：清掉「已装配」标记 */
export function __resetLocalSearchIndexBinding(): void {
  localSearchIndexBound = false;
}

let capabilitiesBound = false;

/**
 * MX-01 批次 A：能力探测的启动装配（冷启动探一遍 + 回前台重探）。
 *
 * 三条纪律与同组一致：动态 import（探针要摸 `@/native`，别压进首屏 chunk）、不 await
 * （最贵的一次是 `ExoPlayer.isSupported()` 的桥往返，首屏不等它）、不挂定时器（触发靠生命周期）。
 *
 * 为什么必须重探而不是一次冻死：桥会随升级出现或消失（旧 APK 没有 `LocalRoots` 就是实例），
 * 能力读数停在安装那一刻，就等于把「现在能不能用」重新变回一个猜。读数翻转走
 * `capabilities:changed`，界面（MX-03 的能力提示面）订阅它。
 */
export function initCapabilities(): void {
  if (capabilitiesBound) return;
  capabilitiesBound = true;
  void import('@/services/capabilityService').then(({ capabilityService }) => {
    void capabilityService.init();
    let lastState: AppLifecycleState | null = null;
    onAppStateChange((state) => {
      if (state === lastState) return;
      lastState = state;
      if (state !== 'active') return;
      void capabilityService.refresh();
    });
  });
}

/** 测试用：清掉「已装配」标记 */
export function __resetCapabilitiesBinding(): void {
  capabilitiesBound = false;
}

/**
 * 数据层事件 → 全局 Toast 桥接。
 *
 * - `toast`：服务层（如下载引擎的"该地址不支持断点续传"）发出的全局轻提示；
 * - `local:missing`：已下载任务但本地文件丢失（AC-78 / REV-23），回退网络源时提示。
 *
 * 幂等；调用前需已 `app.use(pinia)`（`main.ts` 中位于 `initSettings()` 之前的位置即可）。
 */
export function bindAppToasts(): void {
  if (unbindToasts) return;
  const ui = useUiStore();
  const offToast = appEvents.on('toast', ({ text, type }) => {
    ui.toast(text, type);
  });
  const offMissing = appEvents.on('local:missing', ({ text }) => {
    ui.toast(text, 'error');
  });
  unbindToasts = () => {
    offToast();
    offMissing();
    unbindToasts = null;
  };
}
