/**
 * 应用生命周期（`@capacitor/app` 封装，Web 用 visibilitychange 兜底）
 *
 * 服务层与播放器只依赖本模块，不直接接触 DOM / Capacitor 插件。
 */
import { App } from '@capacitor/app';

import { isNative } from '@/shared/platform';
import { logger } from '@/shared/logger';

export type AppLifecycleState = 'active' | 'background';
type StateListener = (state: AppLifecycleState) => void;
type BackListener = () => boolean;
type ExitListener = () => void;

const stateListeners = new Set<StateListener>();
const backListeners = new Set<BackListener>();
/** 「应用自己决定退出」的订阅者，见 `onAppExit` */
const exitListeners = new Set<ExitListener>();
/**
 * 全局兜底：业务监听器都没消费返回键时调用。
 *
 * 由 App.vue 注入"能否回退路由"的判断（原生层不依赖 vue-router）。
 * 返回 true 表示已处理（例如 router.back()），否则退出 App。
 */
let backFallback: BackListener | null = null;
let webAttached = false;
let nativeAttached = false;
let sourceRefCount = 0;

function emitState(state: AppLifecycleState): void {
  for (const listener of [...stateListeners]) {
    try {
      listener(state);
    } catch (e) {
      logger.warn('生命周期监听器异常', e);
    }
  }
}

function emitExit(): void {
  for (const listener of [...exitListeners]) {
    try {
      listener();
    } catch (e) {
      logger.warn('退出收口监听器异常', e);
    }
  }
}

/**
 * 派发一次「返回」：后注册的先问，任一消费即短路（P3-17）。
 *
 * 正序 + 全跑是叠层弹层的隐患：详情页上再开一层弹层时，两个监听器都返回 true，
 * 一次返回键会把两层一起关掉（用户看到"直接回到页面本体"）。而"最后打开的那层
 * 才该响应返回"正是 Set 的插入序反过来读的那件事。
 */
function emitBack(): boolean {
  for (const listener of [...backListeners].reverse()) {
    try {
      if (listener()) return true;
    } catch (e) {
      logger.warn('返回键监听器异常', e);
    }
  }
  return false;
}

function attachWeb(): void {
  if (webAttached || typeof document === 'undefined') return;
  webAttached = true;
  document.addEventListener('visibilitychange', () => {
    emitState(document.visibilityState === 'hidden' ? 'background' : 'active');
  });
  window.addEventListener('pagehide', (event) => {
    emitState('background');
    // 进 bfcache 的 pagehide（persisted=true）用户还会原样回来，收口等于把翻页缓冲白扔一次
    if (!event.persisted) emitExit();
  });
  window.addEventListener('pageshow', () => emitState('active'));
}

async function attachNative(): Promise<void> {
  if (nativeAttached) return;
  nativeAttached = true;
  try {
    await App.addListener('appStateChange', ({ isActive }) => {
      emitState(isActive ? 'active' : 'background');
    });
    await App.addListener('backButton', () => {
      /*
       * 返回键优先级：
       * 1. 页面自己注册的监听（弹层 / 播放器全屏）先消费；
       * 2. 未消费时走全局兜底：有可回退路由 → router.back()；
       * 3. 都没有才退出 App（首页再按返回才退，避免二级页误退）。
       */
      if (emitBack()) return;
      let handled = false;
      try {
        handled = backFallback?.() === true;
      } catch (e) {
        logger.warn('返回键兜底处理异常', e);
      }
      if (!handled) void exitApp();
    });
  } catch (e) {
    logger.debug('App 插件监听不可用，回退 Web 事件', e);
    nativeAttached = false;
    attachWeb();
  }
}

/** 订阅前后台切换；返回取消函数 */
export function onAppStateChange(cb: StateListener): () => void {
  attachWeb();
  if (isNative()) void attachNative();
  stateListeners.add(cb);
  sourceRefCount += 1;
  return () => {
    stateListeners.delete(cb);
    sourceRefCount = Math.max(0, sourceRefCount - 1);
  };
}

/**
 * 订阅「应用正在退场」；返回取消函数。HM-03B 复验接的线。
 *
 * 两个来源：原生侧在 `App.exitApp()` 之前发（含返回键按到栈底那条路），Web 侧在
 * `pagehide` 且 `persisted === false` 时发（真卸载/关页，进 bfcache 不发）。
 * **边界要认**：Android 上被系统回收、最近任务划掉、`force-stop` 都不会发——那三种情况进程
 * 连同堆一起没了，收口没有对象；本通知管的是「应用自己走优雅退出」这一档。
 */
export function onAppExit(cb: ExitListener): () => void {
  attachWeb();
  if (isNative()) void attachNative();
  exitListeners.add(cb);
  return () => {
    exitListeners.delete(cb);
  };
}

/**
 * 订阅 Android 返回键；回调返回 true 表示已处理（不再默认退出）。
 * Web 下退化为 `popstate` 监听（仅当回调返回 true 时阻止默认行为不可能，故 Web 直接不注册）。
 */
export function onBackButton(cb: BackListener): () => void {
  if (isNative()) void attachNative();
  backListeners.add(cb);
  return () => {
    backListeners.delete(cb);
  };
}

/**
 * 注册返回键全局兜底（由 App.vue 注入路由回退判断）。
 *
 * 只有业务监听器全部未消费时才会被调用；返回 true 表示已处理，
 * 返回 false 则退出 App。传 null 可解除。
 */
export function setBackFallback(cb: BackListener | null): void {
  backFallback = cb;
}

/**
 * 主动走一次「返回」（B-07 边缘滑动用）。
 *
 * 与系统返回键共用同一条链路：先让页面监听器消费（弹层 / 播放器全屏），
 * 再交给 App.vue 的路由兜底。区别只有一个——这里**永不退出 App**：
 * 手势没有"再滑一次就退出"的语义，栈到底时返回 false，由调用方回弹。
 */
export function pressBackButton(): boolean {
  if (emitBack()) return true;
  try {
    return backFallback?.() === true;
  } catch (e) {
    logger.warn('返回键兜底处理异常', e);
    return false;
  }
}

/**
 * 退出 App（Web 下 no-op）。
 *
 * 真的会走原生退出时才派发一次「应用正在退场」：`App.exitApp()` 是全仓唯一的优雅退出出口
 * （返回键栈底也走这里），收口只能挂在这儿——Capacitor 的 `terminate` 事件**只有 iOS 发**，
 * Android 的 AppPlugin 只 notify appStateChange / pause / resume / backButton / appUrlOpen /
 * appRestoredResult（@capacitor/app 7.1.2 源码核对），挂 `terminate` 等于再写一条永不执行的接线。
 * Web 侧不派发：这里的 no-op 不会关掉标签页，清了缓存页面还活着，等于凭空把翻页缓冲扔一次。
 */
export async function exitApp(): Promise<void> {
  if (!isNative()) return;
  emitExit();
  try {
    await App.exitApp();
  } catch (e) {
    logger.warn('退出 App 失败', e);
  }
}

/** 当前是否处于前台（Web 依据 visibilityState） */
export function isAppActive(): boolean {
  if (typeof document !== 'undefined' && typeof document.visibilityState === 'string') {
    return document.visibilityState === 'visible';
  }
  return true;
}

/** 测试辅助：重置所有监听（不解除已注册的原生监听，仅清空业务回调） */
export function resetLifecycleState(): void {
  stateListeners.clear();
  backListeners.clear();
  exitListeners.clear();
  sourceRefCount = 0;
}

/** 当前业务订阅数（测试用） */
export function listenerCount(): { state: number; back: number } {
  return { state: stateListeners.size, back: backListeners.size };
}
