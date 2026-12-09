/**
 * 能力读数的响应式外壳（MX-01 表现层入口）
 *
 * 锁三件事，都是这个外壳存在的理由：
 * 1. **未探测 ≠ 不支持**：注册表还没跑完时 ref 是 `null`，不是 `{supported:false}`——
 *    视图把「还没问」渲染成「这台设备不行」是新缺陷，不是修复；
 * 2. 广播驱动更新：`capabilities:changed` 落到对应槽位，其它能力名不误伤；
 * 3. 槽位按能力名共享：一列 25 张卡片只有一条订阅，不会各订各的。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  cache: new Map<string, { supported: boolean; mode: string; reason: string | null }>(),
}));

vi.mock('@/services/capabilityService', () => ({
  capabilityService: {
    peek: (name: string) => h.cache.get(name) ?? null,
  },
}));

import { appEvents } from '@/services/events';
import { __resetCapabilitySlots, useCapability } from '@/composables/useCapability';

beforeEach(() => {
  h.cache.clear();
  __resetCapabilitySlots();
});

afterEach(() => {
  __resetCapabilitySlots();
});

describe('useCapability', () => {
  it('未探测时给 null，而不是把没问过的能力读成不支持', () => {
    expect(useCapability('spiderRuntime').value).toBeNull();
  });

  it('广播翻转后才更新，且只更新对应能力', () => {
    const spider = useCapability('spiderRuntime');
    const quota = useCapability('quota');

    appEvents.emit('capabilities:changed', {
      name: 'spiderRuntime',
      supported: false,
      mode: 'none',
      reason: 'spider_native_only',
    });

    expect(spider.value).toEqual({ supported: false, mode: 'none', reason: 'spider_native_only' });
    expect(quota.value).toBeNull();
  });

  it('同一能力名共用一个槽位（一列卡片不会各订一条广播）', () => {
    const first = useCapability('notifications');
    h.cache.set('notifications', { supported: true, mode: 'web-notification', reason: null });
    expect(useCapability('notifications')).toBe(first);
  });

  it('注册表已探完时，槽位初值直接取读数，不用等下一次广播', () => {
    h.cache.set('quota', { supported: true, mode: 'storage-estimate', reason: null });
    expect(useCapability('quota').value).toEqual({
      supported: true,
      mode: 'storage-estimate',
      reason: null,
    });
  });

  it('复位会拆掉旧订阅：老槽位不再被写，新槽位照常更新', () => {
    const first = useCapability('quota');
    __resetCapabilitySlots();
    const second = useCapability('quota');
    expect(second).not.toBe(first);
    appEvents.emit('capabilities:changed', {
      name: 'quota',
      supported: true,
      mode: 'storage-estimate',
      reason: null,
    });
    expect(first.value).toBeNull();
    expect(second.value).toEqual({ supported: true, mode: 'storage-estimate', reason: null });
  });
});
