/**
 * 能力读数的响应式外壳（MX-01 的表现层入口）
 *
 * 注册表刻意做成普通对象（探针要摸原生桥，不适合塞进 store），所以视图直接
 * `capabilityService.peek()` 只会读到一次性快照：启动探测通常在首屏之后才回，
 * 标注就永远停在「未探测」。这里给每项能力挂一个模块级 ref，并在首个消费者出现时
 * 订一次 `capabilities:changed`——一列 25 张源卡片共用同一条订阅，不在组件里各写各的监听。
 *
 * `null` 是「还没探」而不是「不支持」：消费者必须自己决定未就绪时显示什么，
 * 把没问过的能力渲染成「这台设备不行」是 MX-01 明令禁止的口径。
 */
import { shallowRef, type ShallowRef } from 'vue';

import { capabilityService } from '@/services/capabilityService';
import { appEvents } from '@/services/events';
import type { CapabilityName, CapabilityStatus } from '@/types';

const slots = new Map<CapabilityName, ShallowRef<CapabilityStatus | null>>();
let unsubscribe: (() => void) | null = null;

function slotOf(name: CapabilityName): ShallowRef<CapabilityStatus | null> {
  const existing = slots.get(name);
  if (existing) return existing;
  const created = shallowRef<CapabilityStatus | null>(capabilityService.peek(name));
  slots.set(name, created);
  if (!unsubscribe) {
    unsubscribe = appEvents.on('capabilities:changed', (payload) => {
      const slot = slots.get(payload.name);
      if (!slot) return;
      slot.value = { supported: payload.supported, mode: payload.mode, reason: payload.reason };
    });
  }
  return created;
}

/** 某项能力的实时读数；未探测过为 `null`（调用方自行决定未就绪态） */
export function useCapability(name: CapabilityName): ShallowRef<CapabilityStatus | null> {
  return slotOf(name);
}

/** 测试辅助：丢弃共享订阅与缓存槽位，避免用例之间互相吃掉对方的广播 */
export function __resetCapabilitySlots(): void {
  unsubscribe?.();
  unsubscribe = null;
  slots.clear();
}
