/**
 * A7②：滚动容器挂在 `v-if` 下时，命中数与渲染行必须同源同步。
 *
 * 日志页的列表容器只在「有命中」分支里渲染。旧实现只在 onMounted 测一次视口高，
 * 那一刻容器还不存在 → `viewportH` 恒为 0 → `computeWindow` 直接返回空窗口 →
 * 表现为「搜索命中 5 条，列表一行都不出」。用例按这条链路回归：
 * 容器后出现要重测重渲染，容器销毁再重建也要跟上。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defineComponent, ref, nextTick } from 'vue';
import { mount } from '@vue/test-utils';

import { useVirtualRows } from '@/components/media/useVirtualRows';

const ROW_H = 24;
const VIEWPORT_H = 600;

type Row = { id: string };

function rows(n: number): Row[] {
  return Array.from({ length: n }, (_, i) => ({ id: `r${i}` }));
}

const Harness = defineComponent({
  setup() {
    const items = ref<Row[]>([]);
    const api = useVirtualRows(items, ROW_H, 10);
    return { items, ...api };
  },
  template: `
    <div v-if="items.length > 0" ref="containerRef" class="box">
      <div :style="{ paddingTop: padTop + 'px', paddingBottom: padBottom + 'px' }">
        <div v-for="r in rows" :key="r.id" class="row">{{ r.id }}</div>
      </div>
    </div>
    <div v-else class="empty">无命中</div>
  `,
});

beforeAll(() => {
  // happy-dom 不做布局：给所有元素固定视口高，模拟「容器可见且有高度」
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get: () => VIEWPORT_H,
  });
});

afterAll(() => {
  delete (HTMLElement.prototype as { clientHeight?: unknown }).clientHeight;
});

describe('useVirtualRows 容器随 v-if 出现（A7②）', () => {
  it('挂载时容器不存在，命中后再出现：命中 5 条就渲染 5 行', async () => {
    const wrapper = mount(Harness);
    expect(wrapper.find('.box').exists()).toBe(false);

    wrapper.vm.items = rows(5);
    await nextTick();

    expect(wrapper.vm.count).toBe(5);
    expect(wrapper.vm.rows.map((r) => r.id)).toEqual(['r0', 'r1', 'r2', 'r3', 'r4']);
    expect(wrapper.findAll('.row')).toHaveLength(5);
  });

  it('容器销毁后重建（切 tab / 清空再搜索）：窗口跟着新元素重新测量', async () => {
    const wrapper = mount(Harness);
    wrapper.vm.items = rows(80);
    await nextTick();
    expect(wrapper.findAll('.row').length).toBeGreaterThan(0);

    wrapper.vm.items = [];
    await nextTick();
    expect(wrapper.find('.box').exists()).toBe(false);
    expect(wrapper.vm.rows).toHaveLength(0);

    wrapper.vm.items = rows(3);
    await nextTick();
    expect(wrapper.vm.count).toBe(3);
    expect(wrapper.findAll('.row')).toHaveLength(3);
  });

  it('行数超过一屏时只渲染窗口内的行，底部留白补总高差额', async () => {
    const wrapper = mount(Harness);
    wrapper.vm.items = rows(1000);
    await nextTick();

    const visible = Math.ceil(VIEWPORT_H / ROW_H) + 10;
    expect(wrapper.vm.rows).toHaveLength(visible);
    expect(wrapper.vm.padBottom).toBe((1000 - visible) * ROW_H);
    expect(wrapper.vm.padTop).toBe(0);
  });

  it('滚动后窗口平移，渲染的仍是同一数组的切片', async () => {
    const wrapper = mount(Harness);
    wrapper.vm.items = rows(1000);
    await nextTick();

    const el = wrapper.find('.box').element as HTMLElement;
    Object.defineProperty(el, 'scrollTop', { configurable: true, value: 2400 });
    await wrapper.find('.box').trigger('scroll');
    await nextTick();

    expect(wrapper.vm.rows[0].id).toBe('r90');
    expect(wrapper.vm.padTop).toBe(90 * ROW_H);
  });
});
