/**
 * 应用事件订阅（HM-01）
 *
 * 统一收集 `appEvents` 取消函数，并在组件作用域销毁时释放。
 */
import { onBeforeUnmount } from 'vue';

import { appEvents } from '@/services/events';
import type { AppEventMap, AppEventName } from '@/services/events';

export type AppEventRegistrar = <K extends AppEventName>(
  event: K,
  handler: (payload: AppEventMap[K]) => void,
) => () => void;

export function useEventSubscriptions(register: (on: AppEventRegistrar) => void): void {
  const unsubscribers: Array<() => void> = [];

  const on = <K extends AppEventName>(
    event: K,
    handler: (payload: AppEventMap[K]) => void,
  ): (() => void) => {
    const unsubscribe = appEvents.on(event, handler);
    unsubscribers.push(unsubscribe);
    return unsubscribe;
  };

  register(on);

  onBeforeUnmount(() => {
    while (unsubscribers.length > 0) {
      unsubscribers.shift()?.();
    }
  });
}
