/**
 * B1 · UiSlider 本体（reka-ui 原语 + 令牌样式的统一滑条）
 *
 * 28 处原生 range 收敛到这一个组件后，凡是被替换处的行为都欠一份直接证据：
 * 1. v-model 双向与受控回写（外部值必须能显示出来，不能拖完跳回）；
 * 2. step 吸附——小数步进经 reka 内部加法会出浮点毛刺（0.3+0.1=0.30000000000000004），
 *    tidy() 按步进小数位取整是组件对外承诺的口径；
 * 3. 键盘可达（方向键 / Home / End）与钳制、双滑块不交叉、disabled 失声——
 *    这些全是原生 range 时代靠浏览器白送、换组件后必须由我们自己钉住的部分。
 *
 * 驱动口径：keydown 直接打在 role="slider" 的滑块上（reka 的键位处理挂在滑块本体），
 * 不依赖焦点与指针拖拽，happy-dom 下稳定。
 */
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it } from 'vitest';

import UiSlider from '@/components/ui/UiSlider.vue';

function lastValue(wrapper: ReturnType<typeof mount>): number | number[] | undefined {
  return wrapper.emitted('update:modelValue')?.at(-1)?.[0] as number | number[] | undefined;
}

// UiSlider 挂了触觉反馈（useHaptic 读设置 store），每个用例都要有 pinia 上下文
beforeEach(() => {
  setActivePinia(createPinia());
});

/** reka 的拇指索引与挂载态在 mount 的微任务里才补齐，属性断言前必须先 flush */
async function mountSlider(props: InstanceType<typeof UiSlider>['$props']) {
  const wrapper = mount(UiSlider, { props });
  await wrapper.vm.$nextTick();
  return wrapper;
}

async function press(wrapper: ReturnType<typeof mount>, index: number, key: string): Promise<void> {
  const thumb = wrapper.findAll('[role="slider"]')[index];
  if (!thumb) throw new Error('滑块未渲染');
  // reka 把键位路由给「当前聚焦拇指」，happy-dom 里 trigger 不会自动带来焦点
  await thumb.trigger('focus');
  await thumb.trigger('keydown', { key });
  await wrapper.vm.$nextTick();
}

describe('UiSlider · 受控值与键盘', () => {
  it('外部值渲染进 aria-valuenow，方向键外发新值', async () => {
    const wrapper = await mountSlider({ modelValue: 50, min: 0, max: 100 });

    expect(wrapper.findAll('[role="slider"]')[0]?.attributes('aria-valuenow')).toBe('50');
    await press(wrapper, 0, 'ArrowRight');
    expect(lastValue(wrapper)).toBe(51);
  });

  it('Home/End 落到 min/max', async () => {
    const wrapper = await mountSlider({ modelValue: 1, min: -5, max: 5 });

    await press(wrapper, 0, 'Home');
    expect(lastValue(wrapper)).toBe(-5);
    await press(wrapper, 0, 'End');
    expect(lastValue(wrapper)).toBe(5);
  });

  it('顶到边界再往外推不产生写入', async () => {
    const wrapper = await mountSlider({ modelValue: 100, min: 0, max: 100 });

    await press(wrapper, 0, 'ArrowRight');
    expect(wrapper.emitted('update:modelValue')).toBeUndefined();
  });

  it('小数步进外发值不带浮点毛刺', async () => {
    const wrapper = await mountSlider({ modelValue: 0.3, min: 0, max: 1, step: 0.1 });

    await press(wrapper, 0, 'ArrowRight');
    expect(lastValue(wrapper)).toBe(0.4);
  });
});

describe('UiSlider · 双滑块、无障碍与禁用', () => {
  it('双滑块各自增量；低位拇指跳档顶过高位时值集仍升序', async () => {
    const wrapper = await mountSlider({ modelValue: [20, 80], min: 0, max: 100 });

    await press(wrapper, 1, 'ArrowRight');
    expect(lastValue(wrapper)).toEqual([20, 81]);

    // reka 的 Home/End 固定打两端拇指，交叉保护要看步进路径：
    // PageUp = step×10，[40,50] 的低拇指 +50 越过 50，外发值集按升序排布，不会出现 [90,50]
    const jumped = await mountSlider({ modelValue: [40, 50], min: 0, max: 100, step: 5 });
    await press(jumped, 0, 'PageUp');
    const next = lastValue(jumped) as number[];
    expect(next).toEqual([50, 90]);
    expect(next[0]!).toBeLessThanOrEqual(next[1]!);
  });

  it('label 与 labels 分别落到单滑块与双滑块的 aria-label', async () => {
    const single = await mountSlider({ modelValue: 1, label: '音量' });
    expect(single.findAll('[role="slider"]')[0]?.attributes('aria-label')).toBe('音量');

    const pair = await mountSlider({ modelValue: [10, 20], labels: ['起点', '终点'] });
    const thumbs = pair.findAll('[role="slider"]');
    expect(thumbs[0]?.attributes('aria-label')).toBe('起点');
    expect(thumbs[1]?.attributes('aria-label')).toBe('终点');
  });

  it('disabled：滑块声明禁用态，键盘与指针都不外发', async () => {
    const wrapper = await mountSlider({ modelValue: 40, disabled: true });

    expect(wrapper.classes()).toContain('ui-slider--disabled');
    await press(wrapper, 0, 'ArrowRight');
    expect(wrapper.emitted('update:modelValue')).toBeUndefined();
  });

  it('tone 与 orientation 落成可寻址的类名（样式分层的钩子）', () => {
    const wrapper = mount(UiSlider, {
      props: { modelValue: 40, tone: 'player', orientation: 'vertical' },
    });

    expect(wrapper.classes()).toEqual(
      expect.arrayContaining(['ui-slider--tone-player', 'ui-slider--vertical']),
    );
  });
});
