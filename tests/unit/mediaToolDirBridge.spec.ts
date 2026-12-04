/**
 * §B12 尾巴 / §B6 噪音：目录通道的 JS 桥契约
 *
 * 这两个包装是所有调用方唯一的判定入口（`@/native/fs` 只看布尔），所以必须锁住三件事：
 * 1. **只有原生明确说「做了」才算成功**——`removed:false` / `reason:'invalid'` 不能翻成 `true`，
 *    否则上层以为空目录已回收、或以为原生接管了而不再走 `Filesystem.mkdir`；
 * 2. **任何失败形态都降级不是抛错**——插件未注册（旧 APK）、原生 reject、路径为空，一律 `false`，
 *    删除链路不能为一次尽力而为的清扫多一种失败；
 * 3. 非原生侧一次调用都不发（Web 没有目录概念，产物是 IndexedDB blob）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { nativeDeleteEmptyDir, nativeEnsureDir } from '@/native/mediaToolPlugin';

const env = vi.hoisted(() => ({
  native: true,
  registered: true,
  deleteResult: null as Record<string, unknown> | null,
  ensureResult: null as Record<string, unknown> | null,
  error: null as Error | null,
  calls: [] as Array<{ method: string; path: string }>,
}));

vi.mock('@/shared/platform', () => ({ isNative: () => env.native }));

vi.mock('@capacitor/core', () => ({
  Capacitor: { isPluginAvailable: () => env.registered },
  registerPlugin: () => ({
    deleteEmptyDir: (options: { path: string }) => {
      env.calls.push({ method: 'deleteEmptyDir', path: options.path });
      if (env.error) return Promise.reject(env.error);
      return Promise.resolve(env.deleteResult ?? {});
    },
    ensureDir: (options: { path: string }) => {
      env.calls.push({ method: 'ensureDir', path: options.path });
      if (env.error) return Promise.reject(env.error);
      return Promise.resolve(env.ensureResult ?? {});
    },
  }),
}));

describe('nativeDeleteEmptyDir', () => {
  beforeEach(() => {
    env.native = true;
    env.registered = true;
    env.deleteResult = null;
    env.ensureResult = null;
    env.error = null;
    env.calls = [];
  });

  it('只在原生回 removed:true 时算回收成功', async () => {
    env.deleteResult = { removed: true, reason: 'removed' };
    await expect(nativeDeleteEmptyDir('downloads/demo_m1')).resolves.toBe(true);
    expect(env.calls).toEqual([{ method: 'deleteEmptyDir', path: 'downloads/demo_m1' }]);
  });

  it.each([
    ['目录里还有兄弟集产物', { removed: false, reason: 'not-empty' }],
    ['越界/类型不符', { removed: false, reason: 'invalid' }],
    ['本来就没有', { removed: false, reason: 'absent' }],
    ['旧 APK 少字段', {}],
  ])('%s 都降级成 false 而不是 true：%j', async (_label, result) => {
    env.deleteResult = result;
    await expect(nativeDeleteEmptyDir('downloads/demo_m1')).resolves.toBe(false);
  });

  it('原生 reject / 插件未注册 / 非原生 / 空路径：一律 false', async () => {
    env.error = new Error('EIO');
    await expect(nativeDeleteEmptyDir('downloads/demo_m1')).resolves.toBe(false);

    env.error = null;
    env.calls = [];
    env.registered = false;
    await expect(nativeDeleteEmptyDir('downloads/demo_m1')).resolves.toBe(false);
    expect(env.calls).toHaveLength(0);

    env.registered = true;
    env.native = false;
    await expect(nativeDeleteEmptyDir('downloads/demo_m1')).resolves.toBe(false);
    await expect(nativeDeleteEmptyDir('')).resolves.toBe(false);
    expect(env.calls).toHaveLength(0);
  });
});

describe('nativeEnsureDir', () => {
  beforeEach(() => {
    env.native = true;
    env.registered = true;
    env.deleteResult = null;
    env.ensureResult = null;
    env.error = null;
    env.calls = [];
  });

  it.each([
    ['created', true],
    ['exists', true],
    ['invalid', false],
  ])('reason 为 %s 时回传 %s（false 会让调用方回退 Filesystem.mkdir）', async (reason, expected) => {
    env.ensureResult = { created: reason === 'created', reason };
    await expect(nativeEnsureDir('downloads/demo_m1')).resolves.toBe(expected);
    expect(env.calls).toEqual([{ method: 'ensureDir', path: 'downloads/demo_m1' }]);
  });

  it('缺 reason 字段（旧 APK）算不可用，交给调用方回退', async () => {
    env.ensureResult = { created: true };
    await expect(nativeEnsureDir('downloads/demo_m1')).resolves.toBe(false);
  });

  it('原生 reject 时不吃掉真故障以外的信息：回 false 让 mkdir 原通道报错', async () => {
    env.error = new Error('not implemented');
    await expect(nativeEnsureDir('downloads/demo_m1')).resolves.toBe(false);
  });
});
