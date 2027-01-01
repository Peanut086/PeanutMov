/**
 * 详情页「网盘需登录」→ 设置页登录 → 返回重试原剧集的一次性会话。
 *
 * 只在用户从详情页的登录提示明确前往设置时登记；普通设置入口不产生会话。
 * 取消登录（未保存就返回）、切换作品或目标剧集消失时由详情页清除，不会自动起播或回退首集。
 */
export interface NetdiskLoginRetryTarget {
  mediaId: string;
  sourceId: string;
  /** 发起登录时的线路名；用于返回后定位到同一条线路 */
  lineName: string | null;
  episodeId: string;
  episodeNumber: number;
  platformKey: string | null;
  phase: 'awaiting-login' | 'ready';
}

let pending: NetdiskLoginRetryTarget | null = null;

export function beginNetdiskLoginRetry(
  target: Omit<NetdiskLoginRetryTarget, 'phase'>,
): void {
  pending = { ...target, phase: 'awaiting-login' };
}

export function peekNetdiskLoginRetry(): Readonly<NetdiskLoginRetryTarget> | null {
  return pending;
}

/**
 * 登录态保存成功后调用。
 *
 * 保存的平台与发起登录时确认的平台一致（或发起时无法确认平台）才把会话置为可重试，
 * 并返回目标供调用方回到详情页；平台对不上时保持原会话，不误导用户回错页。
 */
export function markNetdiskLoginSaved(
  platformKey: string,
): Readonly<NetdiskLoginRetryTarget> | null {
  if (!pending) return null;
  if (pending.platformKey && pending.platformKey !== platformKey) return null;
  pending = { ...pending, platformKey, phase: 'ready' };
  return pending;
}

export function clearNetdiskLoginRetry(): void {
  pending = null;
}
