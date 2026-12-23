/**
 * 轻量事件总线（技术方案 3.9）
 *
 * 用途：Store/UI 订阅数据层变化（`sources:changed`、`history:changed`、`download` 等）。
 * 约束：
 * - 同步派发，处理器异常被捕获并记录日志，不影响其它订阅者；
 * - 订阅返回取消函数；
 * - 不持有 DOM 引用，服务层可直接使用。
 */
import { logger } from '@/shared/logger';
import type { CapabilityMode, CapabilityName, LocalRootState, LocalScanStats, LocalScanState } from '@/types';

export type AppEventMap = {
  'sources:changed': { reason: 'create' | 'update' | 'remove' | 'enable' | 'reorder' | 'default' | 'import' | 'restore' };
  'sources:health': { sourceId: string; health: string };
  /** 批量测速进度（CHG-05 / AC-107）：起点 {0,total}，逐源 +1，终点 {total,total} */
  'sources:healthProgress': { done: number; total: number };
  'library:changed': { sourceId: string };
  /** 直播域数据变化（直播源 / EPG 源 / 频道偏好 / 提醒），备份导入后广播 */
  'live:changed': { reason: 'import' | 'restore' };
  /**
   * BK-02：本次导入往 `relinkItems` 写了待重关联行。
   *
   * 单独一个事件而不是塞进 `history:changed`：重关联引导页要的是「有一批本地用户数据正等着
   * 授权目录」这句话，历史页订的整表重取对它毫无意义。`dropped` 是超上限被截断的条数，
   * 报告页必须念出来——不念就是「全在这」的假话。
   */
  'relink:pending': { sessionId: string; items: number; dropped: number };
  'history:changed': { id: string | null };
  /**
   * HI-01：作品级观看记录投影变化。`workId = null` 沿用仓内 `*:changed` 口径 = 整表重算过，
   * 订阅方重取全量；单独发它而不是让历史页去订 `history:changed`——投影是异步写穿的，
   * 订事实事件会读到写穿还没落下的旧卡。
   */
  'work-history:changed': { workId: string | null };
  'favorites:changed': { id: string | null };
  /**
   * HI-02：片单域变化。`id` 是**片单** id，`null` 沿用仓内 `*:changed` 口径 = 整域重取
   * （清空全部、备份导入、级联删除都走 null）。
   *
   * 条目的增删重排也发这一条而不是另立事件：详情页订的是「这张单变了」，条目级 id
   * 对它没有额外含义，多一个事件只会多一处漏发的地方。
   */
  'collections:changed': { id: string | null };
  'downloads:changed': { id: string | null };
  /** 已下载任务但本地文件/Blob 丢失（AC-78 / REV-23）：UI 提示并提供「重新下载」 */
  'local:missing': { taskId: string; mediaId: string; episodeId: string; text: string };
  /**
   * IM-01：本地目录根的权限状态发生变化（含新增/移除，此时 `rootId` 为 null）。
   * 只在状态真的翻转时发一次，探针无变化不广播——避免首页卡片和设置面板互相刷爆。
   */
  'localRoots:changed': { rootId: string | null; state: LocalRootState; reason: string | null };
  /**
   * IM-02：扫描进度，每批落库成功后一次。
   *
   * 与 `localScan:changed` 分开是有意的：进度是高频数值刷新（批边界最多 200 条），
   * 状态翻转是低频结构变化。首页卡片只订后者，扫描页两个都订。
   */
  'localScan:progress': {
    rootId: string;
    runId: string;
    state: LocalScanState;
    stats: LocalScanStats;
    currentDir: string | null;
  };
  /** IM-02：扫描状态翻转或台账被清。`rootId = null` 沿用仓内 `*:changed` 口径 = 结构变了，订阅方重取整表 */
  'localScan:changed': { rootId: string | null; runId: string | null; state: LocalScanState | null };
  /**
   * IM-04 批次 C：某个根的忽略清单发生变化（忽略 / 恢复提醒）。
   * 只在写库成功后发。报告读模型订它丢缓存——忽略记录不在报告的缓存戳（轮次+投影代次）里，
   * 不订这个事件的话，忽略一条要等下一轮扫描才从界面上消失。
   */
  'localScanIgnore:changed': { rootId: string };
  /**
   * MX-01：某项能力的探测结论发生变化（含首次探测完成）。
   *
   * 只在读数真的翻转时发，重复探测同一结果不广播——口径同 `localRoots:changed`，
   * 否则能力面板会自己把自己刷爆。
   */
  'capabilities:changed': {
    name: CapabilityName;
    supported: boolean;
    mode: CapabilityMode;
    reason: string | null;
  };
  /**
   * SE-01：作品投影整根重建成功。索引服务订它而不是订 `localScan:changed`——
   * 两者同时订扫描终态时索引会读到重建前的旧投影，这个竞态没有报错、只有搜不到新片。
   */
  'localWorks:changed': { rootId: string; builtAt: number; works: number };
  'settings:changed': { patch: Record<string, unknown> };
  'toast': { text: string; type: 'info' | 'success' | 'error' };
  /** 播放链路阶段上报（问题一/问题二：进度条 + 重试提示） */
  'play:stage': { stage: 'resolving' | 'preparing' | 'connecting' | 'buffering' | 'retrying' | 'done'; detail?: string };
  /** P0-1：离线 `.ts` → `.mp4` 后台优化进度（仅优化期出现，结束后 active=false） */
  'offline:optimize': OfflineOptimizeSnapshot;
  /** B6 看完自动清理跑完一轮：UI 据此刷新列表与撤销入口 */
  'cleanup:auto': { removed: number; freedBytes: number };
  /**
   * F04：离线片单台账发生变化（生成落库 / 确认入队 / 删除 / 修剪）。
   *
   * 只在写库成功后发，草稿阶段不发——`OfflinePlanLedger` 订它刷新，草稿还没成型就广播
   * 只会让台账页闪一次空态。`id` 是发生变化的片单，`null` 留给整表操作（清空）。
   */
  'offline-plans:changed': { id: string | null };
  /**
   * F01：更新雷达台账发生变化（追更 / 取消 / 改开关 / 一轮检查写入了读数或事件）。
   *
   * 只在写库成功后发。`id` 是发生变化的作品键，`null` 留给整表操作（`markSeen` 一次清完、清空数据）。
   * 后台发起的检查也走这条——雷达页自己不轮询，新鲜度全靠这个事件驱动重取。
   */
  'update-radar:changed': { id: string | null };
};

export type AppEventName = keyof AppEventMap;

/** P0-1 离线文件优化的对外状态（定义在此以避免 `events ↔ offlineRemuxMigration` 循环引用） */
export interface OfflineOptimizeSnapshot {
  active: boolean;
  done: number;
  total: number;
  /** 当前文件进度 0~1（拿不到原生进度事件时为 0） */
  percent: number;
  title: string | null;
}
type Handler<K extends AppEventName> = (payload: AppEventMap[K]) => void;

class EventBus {
  private readonly handlers = new Map<AppEventName, Set<(payload: never) => void>>();

  on<K extends AppEventName>(event: K, handler: Handler<K>): () => void {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(handler as (payload: never) => void);
    return () => {
      this.off(event, handler);
    };
  }

  off<K extends AppEventName>(event: K, handler: Handler<K>): void {
    this.handlers.get(event)?.delete(handler as (payload: never) => void);
  }

  /**
   * 在册订阅数：省略 `event` 时是全部事件的总数。
   *
   * 存在的理由是让「订阅必须随组件释放」这件事可断言——守卫扫源码只能看出没写取消函数，
   * 看不出运行时到底留下了几个。用例把它当泄漏读数用，别拿它做业务判断。
   */
  listenerCount(event?: AppEventName): number {
    if (event) return this.handlers.get(event)?.size ?? 0;
    let total = 0;
    for (const set of this.handlers.values()) total += set.size;
    return total;
  }

  emit<K extends AppEventName>(event: K, payload: AppEventMap[K]): void {
    const set = this.handlers.get(event);
    if (!set) return;
    for (const handler of [...set]) {
      try {
        (handler as Handler<K>)(payload);
      } catch (e) {
        logger.warn('事件处理器异常', event, e);
      }
    }
  }

  /** 测试辅助：清空全部订阅 */
  clear(): void {
    this.handlers.clear();
  }
}

export const appEvents = new EventBus();
