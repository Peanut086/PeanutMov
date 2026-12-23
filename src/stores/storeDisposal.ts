/**
 * 应用根部的退出收口（PL-04 批次 E + HM-03B）
 *
 * 各 store 都写了 `$dispose`（取消订阅、abort 在飞请求、清定时器），但应用根部只调过
 * `library` 那一份——其余几份契约写完就没被履行过：退出与 HMR 重建时订阅仍在、请求仍在飞，
 * 测试里还会跨例串状态。这里把它们一次接上。
 *
 * 三条口径：
 * - **逐个隔离**：一个 store 抛错不能带走其他的。退出路径上没人接异常，抛出来只会把
 *   后面的收口全部跳过，那正是本批次要治的形态。
 * - **缺方法当问题上报**：登记表里的 store 没有 `$dispose` 时计入 `missing` 并记日志，
 *   而不是静默跳过——「新加的 store 忘了接」必须看得见（守卫用例见 `tests/arch/lifecycleGuards`）。
 * - **只调用不销毁实例**：Pinia 实例留在注册表里，重装后 CHG-28 的「返回保留结果」仍成立
 *   （与 `libraryStore.$dispose` 的同款说明）。
 *
 * HM-03B 起还捎上服务层的会话缓存：`libraryService` 那三份聚合/候选/播放地址缓冲住在**模块作用域**，
 * 不受任何 store 生命周期约束——`$dispose` 管不到它们，收口只在这里才有人履行。
 * 它不进 `report`：清缓存失败没有用户可处置的后果（下一次翻页自己回源），记一条日志足够，
 * 而把非 store 的名字塞进 `disposed` 会弄脏守卫用例那条「登记表就是实现 `$dispose` 的 store 全集」的等式。
 *
 * **触发点**（2026-12-10 真机实测后补）：只有 `onUnmounted` 时这条链在 Android 上从不跑——根组件不随
 * activity finish 卸载，实测三种离场 `已收口` 命中 0 条。故另接 `onAppExit`（原生 `App.exitApp()` 之前 +
 * Web `pagehide(persisted=false)`），两者共用幂等的 `runExitDisposal()`；`disposeAllStores()` 保持可重复调用，
 * 供 HMR 与单测直接使用。
 */
import { clearSessionCaches } from '@/services/libraryService';
import { useCacheStore } from '@/stores/cacheStore';
import { useCollectionStore } from '@/stores/collectionStore';
import { useDownloadStore } from '@/stores/downloadStore';
import { useFavoriteStore } from '@/stores/favoriteStore';
import { useHistoryStore } from '@/stores/historyStore';
import { useLibraryStore } from '@/stores/libraryStore';
import { useOfflinePlanStore } from '@/stores/offlinePlanStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useSourceStore } from '@/stores/sourceStore';
import { useUpdateRadarStore } from '@/stores/updateRadarStore';
import { logger } from '@/shared/logger';

/** setup store 返回的同名属性会盖掉 Pinia 自带的 `$dispose`，这里只按「有没有」判定 */
type DisposableStore = { $dispose?: () => void };

const DISPOSAL_TARGETS: ReadonlyArray<readonly [string, () => DisposableStore]> = [
  ['library', useLibraryStore],
  ['history', useHistoryStore],
  ['favorite', useFavoriteStore],
  ['collection', useCollectionStore],
  // F04：台账页订了 `offline-plans:changed`，不收口的话热更新与退出时会留下无人认领的订阅
  ['offlinePlan', useOfflinePlanStore],
  // F01：同上，雷达页订的是 `update-radar:changed`；后台检查随时会 emit，订阅不收就会跨会话留着
  ['updateRadar', useUpdateRadarStore],
  ['settings', useSettingsStore],
  ['download', useDownloadStore],
  ['cache', useCacheStore],
  ['source', useSourceStore],
];

/** 登记表覆盖的 store id：守卫用例用它核对源码里导出 `$dispose` 的 store 全集 */
export const DISPOSED_STORE_IDS: readonly string[] = DISPOSAL_TARGETS.map(([id]) => id);

export interface StoreDisposalReport {
  /** 成功收口的 id */
  disposed: string[];
  /** 调用抛错的 id */
  failed: string[];
  /** 压根没有 `$dispose` 的 id（契约缺失，不是运行期故障） */
  missing: string[];
}

/**
 * 应用根部退出时收口全部登记的 store。
 *
 * 返回值供调用方决定要不要提示，不抛错：这条路只在 `onUnmounted` 上跑，
 * 抛出去只会把同批次的其他清理带走。
 */
export function disposeAllStores(): StoreDisposalReport {
  const report: StoreDisposalReport = { disposed: [], failed: [], missing: [] };
  for (const [id, factory] of DISPOSAL_TARGETS) {
    try {
      const store = factory();
      if (typeof store.$dispose !== 'function') {
        report.missing.push(id);
        logger.warn(`store 退出收口缺失：${id} 未实现 $dispose`);
        continue;
      }
      store.$dispose();
      report.disposed.push(id);
    } catch (error) {
      report.failed.push(id);
      logger.warn(`store 退出收口失败：${id}`, error);
    }
  }
  // 服务层的会话缓存与 store 同批收口，但要单独套一层：登记表里那些 store 谁抛错都不该影响它，
  // 反过来它抛错也不该回头影响 store（store 循环已经跑完了）
  try {
    clearSessionCaches();
  } catch (error) {
    logger.warn('服务层会话缓存收口失败', error);
  }
  return report;
}

let exitDisposalDone = false;

/**
 * 退出路径的统一收口出口（HM-03B 复验）：`onAppExit`、根组件 `onUnmounted` 两个触发点共用，只履行第一次。
 *
 * 为什么要「只一次」：优雅退出时这两条会连着命中（先派发退场通知，再随页面销毁卸载组件），
 * 跑两遍等于在日志里留下两条互相矛盾的账——第二条的条数/字节全是 0，而真机取证要读的就是第一条。
 * 重复触发不再返回报告，`null` 即「本轮已经收过口」。
 */
export function runExitDisposal(): StoreDisposalReport | null {
  if (exitDisposalDone) return null;
  exitDisposalDone = true;
  return disposeAllStores();
}

/** 测试辅助：清掉「本轮已收口」标记（模块级状态，用例之间会串） */
export function __resetExitDisposalGuard(): void {
  exitDisposalDone = false;
}
