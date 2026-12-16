/**
 * UI Store（PKG-A 自有）
 *
 * 只承载纯界面状态：Toast 队列、离线标记、确认对话框请求。
 * 契约见技术方案 API-14 的 `uiStore` 部分；不读写 IndexedDB。
 *
 * 底部导航选中态不在这里：它由路由 `meta.tab` 单点决定（见 AppTabBar），
 * 存第二份只会带来不同步。
 */
import { defineStore } from 'pinia';
import { computed, ref, shallowRef } from 'vue';

import type { ConfirmState, LoadState, ToastMessage } from '@/types';
import { newId } from '@/shared/id';
import { redactLogText } from '@/shared/redact';

export type TabKey = 'home' | 'library' | 'live' | 'downloads' | 'me';

const TOAST_MAX = 3;
const TOAST_DURATION = { info: 2400, error: 2400, success: 1800 } as const;

export const useUiStore = defineStore('ui', () => {
  const toasts = ref<ToastMessage[]>([]);
  const isOffline = ref(false);
  const confirmState = ref<ConfirmState | null>(null);
  /** B6 · Web 命令面板的开关（纯界面态，不碰 IndexedDB；宿主在 App.vue，Ctrl+K / 顶栏入口唤起） */
  const paletteOpen = ref(false);

  /** 全局页面级 loading（仅欢迎页等少数场景使用） */
  const globalState = shallowRef<LoadState>('idle');

  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let confirmResolver: ((value: boolean) => void) | null = null;

  const hasToasts = computed(() => toasts.value.length > 0);

  function dismiss(id: string): void {
    const timer = timers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      timers.delete(id);
    }
    toasts.value = toasts.value.filter((t) => t.id !== id);
  }

  function toast(
    text: string,
    type: ToastMessage['type'] = 'info',
    durationMs?: number,
    action?: ToastMessage['action'],
  ): string {
    const id = newId();
    const duration = durationMs ?? TOAST_DURATION[type];
    // Toast 是唯一的展示出口，脱敏在这一处兜：上游 msg 习惯把 cookie、签名直链拼进提示里，
    // 逐个调用点改必漏。App 自己写的中文文案不含「键=值」区，经过这里不变。
    toasts.value = [
      ...toasts.value,
      { id, type, text: redactLogText(text), durationMs: duration, action },
    ];
    // 超上限移除最旧
    while (toasts.value.length > TOAST_MAX) {
      const oldest = toasts.value[0];
      if (oldest) dismiss(oldest.id);
      else break;
    }
    if (duration > 0) {
      timers.set(
        id,
        setTimeout(() => dismiss(id), duration),
      );
    }
    return id;
  }

  function setOffline(v: boolean): void {
    isOffline.value = v;
  }

  function setGlobalState(state: LoadState): void {
    globalState.value = state;
  }

  /**
   * 弹出确认框，返回用户选择。
   * 同一时刻只允许一个确认框；新的请求会先把旧的按"取消"结束，避免悬挂 Promise。
   */
  function confirm(opts: Partial<ConfirmState> & { title: string }): Promise<boolean> {
    if (confirmResolver) {
      confirmResolver(false);
      confirmResolver = null;
    }
    confirmState.value = {
      title: opts.title,
      message: opts.message ?? '',
      confirmText: opts.confirmText ?? '确定',
      cancelText: opts.cancelText ?? '取消',
      danger: opts.danger ?? false,
    };
    return new Promise<boolean>((resolve) => {
      confirmResolver = resolve;
    });
  }

  function resolveConfirm(value: boolean): void {
    const resolver = confirmResolver;
    confirmResolver = null;
    confirmState.value = null;
    resolver?.(value);
  }

  /** B6 · 命令面板：同一时刻只一个，开合由宿主组件（App.vue 的 CommandPalette）读 `paletteOpen` 驱动 */
  function openPalette(): void {
    paletteOpen.value = true;
  }
  function closePalette(): void {
    paletteOpen.value = false;
  }
  function togglePalette(): void {
    paletteOpen.value = !paletteOpen.value;
  }

  /** 测试辅助 */
  function reset(): void {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    toasts.value = [];
    isOffline.value = false;
    paletteOpen.value = false;
    resolveConfirm(false);
  }

  return {
    toasts,
    isOffline,
    confirmState,
    globalState,
    paletteOpen,
    hasToasts,
    toast,
    dismiss,
    setOffline,
    setGlobalState,
    confirm,
    resolveConfirm,
    openPalette,
    closePalette,
    togglePalette,
    reset,
  };
});
