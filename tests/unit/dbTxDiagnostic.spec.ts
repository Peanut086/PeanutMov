/**
 * A7①：事务提前结束诊断脱离开发期闸门 + 同签名倍增去抖。
 *
 * 原实现 `if (!isDevBuild()) return;` 让发布包里的嵌套事务缺陷完全静默，而日志页
 * 是用户侧唯一取证入口（现场复现拿不到 dev 构建）。这两条用例把口径钉住：
 * - DEV=false 也必须落 logger.error（人为嵌套：回调里 await 非 IDB 的宏任务）
 * - 同一处代码反复踩时只在第 1、2、4、8… 次输出，避免刷屏
 *
 * 各用例用不同 store 组合，签名互不串扰（去抖按 stores + mode + outcome 计数）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { withTx } from '@/db/index';
import { logger } from '@/shared/logger';

const MSG = 'withTx 回调结束时事务已提前结束';

/** 回调里 await 一个宏任务：idb 会在等待期间自动提交本事务 → 命中诊断 */
async function nestThen(stores: Parameters<typeof withTx>[0]): Promise<void> {
  await withTx(stores, 'readonly', async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('withTx 提前提交诊断（A7①）', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errorSpy = vi.spyOn(logger, 'error');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    errorSpy.mockRestore();
  });

  it('生产构建（DEV=false）同样记录，且带上累计次数', async () => {
    vi.stubEnv('DEV', false);
    await nestThen(['sources']);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const [message, payload] = errorSpy.mock.calls[0] as [string, { hits: number; mode: string }];
    expect(message).toContain(MSG);
    expect(payload.mode).toBe('readonly');
    expect(payload.hits).toBe(1);
  });

  it('同签名只在 2 的幂次输出：5 次命中落 3 条日志', async () => {
    for (let i = 0; i < 5; i++) await nestThen(['kv']);
    expect(errorSpy).toHaveBeenCalledTimes(3);
    expect(errorSpy.mock.calls.map((c) => (c[1] as { hits: number }).hits)).toEqual([1, 2, 4]);
  });

  it('不同 store 组合各自独立计数，互不压制', async () => {
    await nestThen(['history']);
    await nestThen(['favorites']);
    expect(errorSpy).toHaveBeenCalledTimes(2);
  });
});
