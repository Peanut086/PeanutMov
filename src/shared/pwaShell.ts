/**
 * Web 端应用壳离线缓存的注册判定（E1/C4）
 *
 * 计划要的是「浏览器端可安装，断网可冷启动并看已下载内容」，而同一份 `dist` 也要装进
 * APK 当 WebView 资源，所以**注册必须只在 Web 里发生**：原生容器已经有自己的更新链路
 * （应用内检查更新 + APK 签名校验），再叠一层 SW 只会造出第三种「装了新版但壳还是旧的」
 * 的状态，而那正是本仓库最难排查的一类问题。
 *
 * 四道闸门，顺序即优先级，判定纯函数化以便逐条钉：
 * - `native`：Capacitor 容器（含 Android WebView 的 `http://localhost`，它在安全上下文里，
 *   光靠协议判不出来）；
 * - `dev`：`npm run dev` 下不注册——否则改完代码刷新拿到的是幽灵壳，而这看起来像代码没生效；
 *   SW 文件本身也由构建期写出（`build/swPrecache.ts`），dev 里根本没有 `sw.js`；
 * - `unsupported`：无 SW 能力的浏览器 / Node / 测试环境；
 * - `insecure`：非安全上下文下 `navigator.serviceWorker` 存在但注册必拒，提前收口少一条噪音。
 *
 * 与 `posterCacheService` 同一立场：**任何失败都不抛、不提示、不影响功能**。壳缓存是可用性
 * 优化，注册失败就退回普通的在线访问 + 浏览器 HTTP 缓存，用户不该为此看到任何东西。
 */
import { logger } from '@/shared/logger';
import { isNative } from '@/shared/platform';

/** 与 `build/swPrecache.ts` 写出的产物位置一致（同源根路径，作用域随之为整站） */
export const SW_URL = '/sw.js';

export type ShellVerdict =
  | 'register'
  | 'registered'
  | 'skip:native'
  | 'skip:dev'
  | 'skip:unsupported'
  | 'skip:insecure'
  | 'failed';

export interface ShellEnv {
  native: boolean;
  dev: boolean;
  supported: boolean;
  secure: boolean;
}

/** 现读运行环境；每一项都单独兜底，缺哪个就按「不许注册」的方向收敛 */
export function readShellEnv(): ShellEnv {
  const w = typeof window === 'undefined' ? undefined : (window as Window & { isSecureContext?: boolean });
  return {
    native: isNative(),
    dev: Boolean(import.meta.env?.DEV),
    supported: Boolean(w && (w.navigator as Navigator & { serviceWorker?: unknown })?.serviceWorker),
    secure: Boolean(w && (w.isSecureContext ?? globalThis.isSecureContext)),
  };
}

/** 判定：返回 `register` 才注册；跳过原因按「native 优先」排序，日志页据此能读出被哪条挡的 */
export function shellDecision(env: ShellEnv): ShellVerdict {
  if (env.native) return 'skip:native';
  if (env.dev) return 'skip:dev';
  if (!env.supported) return 'skip:unsupported';
  if (!env.secure) return 'skip:insecure';
  return 'register';
}

/**
 * 注册应用壳。返回判定结果供日志读数，**永不 reject**；overrides 只为测试注入环境，
 * 生产调用一律不带参数。
 */
export async function registerAppShell(overrides: Partial<ShellEnv> = {}): Promise<ShellVerdict> {
  const env = { ...readShellEnv(), ...overrides };
  const verdict = shellDecision(env);
  if (verdict !== 'register') return verdict;
  try {
    await navigator.serviceWorker.register(SW_URL);
    return 'registered';
  } catch (e) {
    logger.debug('pwa shell register failed', { message: (e as Error)?.message });
    return 'failed';
  }
}
