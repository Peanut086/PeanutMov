/**
 * B2 · UiTooltip 单测
 *
 * 三条硬约束值得钉死（其余交互靠 reka 自身）：
 * 1. 触屏/安卓（canHover=false）与空文案：只渲染插槽，一个 reka 原语都不挂——「触屏零开销」红线；
 * 2. hover 下触发元素被 TooltipTrigger 接管（带 data-state / data-grace-area-trigger）；
 * 3. 展开受 delayDuration 门控（未到点不开），Esc 收起。
 *
 * hover 能力靠 window.matchMedia('(hover: hover)') 判定（isWeb 在测试环境恒真），
 * 各用例挂载前先改桩，别缓存到模块级。
 *
 * TooltipContent 走 TooltipPortal 挂 body——生产需要（逃 overflow:hidden 祖先），测试也照真跑。
 * 卸载必须在 afterEach 里显式 `unmount()`：Vue 会连 Teleport 目标一起清；若只靠 setup.ts 的
 * `document.body.innerHTML = ''` 硬拆，reka Presence 的 nextTick 收尾会撞 null 父节点。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import type { VueWrapper } from '@vue/test-utils';

import UiTooltip from '@/components/ui/UiTooltip.vue';

const mounted: VueWrapper[] = [];

function stubHover(matches: boolean): void {
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query: string) =>
      ({
        matches,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }) as unknown as MediaQueryList,
  );
}

function mountTip(label: string, delayDuration = 300) {
  const wrapper = mount(UiTooltip, {
    props: { label, delayDuration },
    slots: { default: '<button type="button">触发</button>' },
  });
  mounted.push(wrapper);
  return wrapper;
}

function hoverOpen(el: Element): void {
  // reka 仅在 pointerType !== 'touch' 时响应；Event 无 pointerType（undefined）恰满足
  el.dispatchEvent(new Event('pointermove', { bubbles: true }));
}

function tooltipNode(): Element | null {
  return document.querySelector('.ui-tooltip');
}

afterEach(() => {
  // 反向卸载，与 setup.ts 的 body 清空之前先让 Vue 拆掉 Teleport 目标
  while (mounted.length) mounted.pop()?.unmount();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('UiTooltip · 非 hover / 空文案零挂载', () => {
  it('canHover=false 时只渲染插槽，不产生任何 reka 触发节点', () => {
    stubHover(false);
    const wrapper = mountTip('零挂载提示');
    const btn = wrapper.get('button').element;
    expect(btn.getAttribute('data-state')).toBeNull();
    expect(btn.getAttribute('data-grace-area-trigger')).toBeNull();
    hoverOpen(btn);
    expect(tooltipNode()).toBeNull();
    expect(document.body.textContent).not.toContain('零挂载提示');
  });

  it('空文案（含纯空白）即便 hover 也不挂载', () => {
    stubHover(true);
    const wrapper = mountTip('   ');
    const btn = wrapper.get('button').element;
    expect(btn.getAttribute('data-state')).toBeNull();
    expect(btn.getAttribute('data-grace-area-trigger')).toBeNull();
  });
});

describe('UiTooltip · hover 展开受延迟门控', () => {
  beforeEach(() => {
    stubHover(true);
    vi.useFakeTimers();
  });

  it('挂载后触发按钮处于 closed 态且被 Trigger 接管', () => {
    const wrapper = mountTip('门控提示');
    expect(wrapper.get('button').attributes('data-state')).toBe('closed');
    expect(wrapper.get('button').attributes('data-grace-area-trigger')).toBe('');
  });

  it('pointermove 未满 300ms 不展开，满点后才展开', async () => {
    const wrapper = mountTip('门控提示', 300);
    const btn = wrapper.get('button').element;
    hoverOpen(btn);

    await vi.advanceTimersByTimeAsync(200);
    await flushPromises();
    expect(btn.getAttribute('data-state')).toBe('closed');
    expect(tooltipNode()).toBeNull();

    await vi.advanceTimersByTimeAsync(200);
    await flushPromises();
    expect(btn.getAttribute('data-state')).toBe('delayed-open');
    expect(tooltipNode()).not.toBeNull();
    expect(document.body.textContent).toContain('门控提示');
  });
});

describe('UiTooltip · hover 即时展开与 Esc 收起', () => {
  beforeEach(() => {
    stubHover(true);
  });

  it('delayDuration=0 时展开，Esc 关闭', async () => {
    const wrapper = mountTip('即时提示', 0);
    hoverOpen(wrapper.get('button').element);

    await vi.waitFor(() => {
      expect(tooltipNode()).not.toBeNull();
    });
    expect(document.body.textContent).toContain('即时提示');

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await vi.waitFor(() => {
      expect(tooltipNode()).toBeNull();
    });
    expect(wrapper.get('button').attributes('data-state')).toBe('closed');
  });
});
