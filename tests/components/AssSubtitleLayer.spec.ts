import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';

import AssSubtitleLayer from '@/components/player/AssSubtitleLayer.vue';
import PlayerSurface from '@/components/player/PlayerSurface.vue';
import { parseAss } from '@/player/AssConverter';
import type { SubtitleSettings } from '@/types';

/**
 * ASS 渲染层的组件契约（MD-04 / 决策 Y4）
 *
 * 换算本身在 `assRender.spec.ts` 里钉死了，这里只管**这条链**：
 * 1. 驱动是 rAF + 每帧现读时刻，不是 `subtitlechange`——同一条字幕的文本不变时动画照走；
 * 2. `offsetSec` 与纯文本通道同一口径；
 * 3. 尺寸量为 0 时不出 0px 的字，量到之后下一帧自己补上；
 * 4. 卸载与切到纯文本轨时把 rAF 停掉（留着就是后台每帧白烧）。
 *
 * rAF 用手搓队列代替计时器：帧序由用例推进，不靠 `vi.advanceTimersByTime` 猜 happy-dom 的实现。
 */

const SETTINGS: SubtitleSettings = {
  size: 'medium',
  color: 'white',
  background: 'none',
  offsetSec: 0,
  preferredLang: null,
};

const FILE = [
  '[Script Info]',
  'PlayResX: 1920',
  'PlayResY: 1080',
  '',
  '[V4+ Styles]',
  'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
  'Style: Default,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,2,1,2,30,30,30,1',
  'Style: Karaoke,Arial,56,&H000000FF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,3,2,8,20,20,40,1',
  '',
  '[Events]',
  'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  'Dialogue: 0,0:00:01.00,0:00:05.00,Default,,0,0,0,,{\\move(0,0,400,0,0,4000)}飘',
  'Dialogue: 0,0:00:02.00,0:00:06.00,Karaoke,,0,0,0,,{\\kf200}填',
].join('\n');

let frames: FrameRequestCallback[] = [];
let cancelCount = 0;

function tick(now = 0): void {
  const pending = frames;
  frames = [];
  pending.forEach((cb) => cb(now));
}

/** 把叠加层量成 1920×540（happy-dom 没有布局，clientWidth 恒为 0） */
function measureAs(wrapper: ReturnType<typeof mount>, width: number, height: number): void {
  const el = wrapper.find('[data-ass-layer]').element as HTMLElement;
  Object.defineProperty(el, 'clientWidth', { configurable: true, get: () => width });
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => height });
}

beforeEach(() => {
  frames = [];
  cancelCount = 0;
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    frames.push(cb);
    return frames.length;
  });
  vi.stubGlobal('cancelAnimationFrame', () => {
    cancelCount += 1;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('AssSubtitleLayer', () => {
  it('量到尺寸前不出字，量到之后下一帧自己补上', async () => {
    let t = 1.2;
    const wrapper = mount(AssSubtitleLayer, {
      props: { doc: parseAss(FILE), subtitle: SETTINGS, readTime: () => t },
    });
    tick();
    await nextTick();
    expect(wrapper.findAll('.ass-subtitle-layer__cue')).toHaveLength(0);

    measureAs(wrapper, 1920, 540);
    tick();
    await nextTick();
    expect(wrapper.findAll('.ass-subtitle-layer__cue')).toHaveLength(1);
    expect(wrapper.text()).toContain('飘');
  });

  it('文本不变的那段动画照走：每帧现读时刻，而不是等 subtitlechange', async () => {
    let t = 1.5;
    const wrapper = mount(AssSubtitleLayer, {
      props: { doc: parseAss(FILE), subtitle: SETTINGS, readTime: () => t },
    });
    measureAs(wrapper, 1920, 540);
    tick();
    await nextTick();
    const cue = wrapper.find('.ass-subtitle-layer__cue');
    expect(cue.text()).toBe('飘');
    const first = cue.attributes('style') ?? '';

    // 同一条字幕（文本仍是「飘」），位置已经沿 \move 走了一半
    t = 3;
    tick();
    await nextTick();
    const second = wrapper.find('.ass-subtitle-layer__cue').attributes('style') ?? '';
    expect(second).not.toBe(first);
    expect(second).toContain('left: 200px');
  });

  it('offsetSec 与纯文本通道同一口径：整体前移等于把时刻往后读', async () => {
    const doc = parseAss(FILE);
    const withOffset = mount(AssSubtitleLayer, {
      props: { doc, subtitle: SETTINGS, offsetSec: 1, readTime: () => 2 },
    });
    measureAs(withOffset, 1920, 540);
    tick();
    await nextTick();

    const without = mount(AssSubtitleLayer, {
      props: { doc, subtitle: SETTINGS, readTime: () => 3 },
    });
    measureAs(without, 1920, 540);
    tick();
    await nextTick();

    expect(withOffset.find('.ass-subtitle-layer__cue').attributes('style'))
      .toBe(without.find('.ass-subtitle-layer__cue').attributes('style'));
  });

  it('卡拉 OK 铺成两层：底字留副色，覆盖层按进度裁宽并带主色', async () => {
    const doc = parseAss(FILE);
    const wrapper = mount(AssSubtitleLayer, {
      props: { doc, subtitle: SETTINGS, readTime: () => 3 }, // \kf200 = 2 秒窗口，事件起于 2s → 此刻填到一半
    });
    measureAs(wrapper, 1920, 540);
    tick();
    await nextTick();

    const span = wrapper.find('.ass-kara');
    expect(span.exists()).toBe(true);
    expect(span.find('.ass-kara__base').text()).toBe('填');
    const fill = span.find('.ass-kara__fill');
    expect(fill.text()).toBe('填');
    expect(fill.attributes('style')).toContain('width: 50.00%');
    expect(fill.attributes('style')).toContain('color: rgba(255, 0, 0, 1.000)');
  });

  it('切到纯文本轨（doc=null）就清场并停帧，卸载同理', async () => {
    const wrapper = mount(AssSubtitleLayer, {
      props: { doc: parseAss(FILE), subtitle: SETTINGS, readTime: () => 2 },
    });
    measureAs(wrapper, 1920, 540);
    tick();
    await nextTick();
    expect(wrapper.find('[data-ass-layer]').exists()).toBe(true);

    await wrapper.setProps({ doc: null });
    await nextTick();
    expect(wrapper.find('[data-ass-layer]').exists()).toBe(false);
    expect(cancelCount).toBeGreaterThan(0);

    frames = [];
    wrapper.unmount();
    tick();
    expect(frames).toHaveLength(0);
  });

  it('面板改设置会立刻重算当前帧，不必等下一个 cue', async () => {
    let t = 1.5;
    const wrapper = mount(AssSubtitleLayer, {
      props: { doc: parseAss(FILE), subtitle: SETTINGS, readTime: () => t },
    });
    measureAs(wrapper, 1920, 540);
    tick();
    await nextTick();
    const before = wrapper.find('.ass-subtitle-layer__span').attributes('style') ?? '';
    expect(before).toContain('font-size: 24px');

    await wrapper.setProps({ subtitle: { ...SETTINGS, size: 'large' } });
    await nextTick();
    tick();
    await nextTick();
    expect(wrapper.find('.ass-subtitle-layer__span').attributes('style')).toContain('font-size: 30px');
  });
});

/**
 * 两条字幕通道的互斥（在 PlayerSurface 里选路，不在渲染层里兜底）：
 * 同一条 ASS 字幕被摊平文本与结构化层各画一遍，画面就是重影——比不支持 ASS 更难看。
 */
describe('PlayerSurface 的字幕通道选择', () => {
  const SURFACE_SUBTITLE = { ...SETTINGS, background: 'black' as const };

  function surface(props: Record<string, unknown>) {
    return mount(PlayerSurface, {
      props: { subtitleText: '', subtitle: SURFACE_SUBTITLE, brightness: 100, mask: true, ...props },
    });
  }

  it('ASS 轨只挂结构化层，纯文本层收起', () => {
    const wrapper = surface({
      subtitleText: '飘',
      assDoc: parseAss(FILE),
      readSubtitleTime: () => 1.2,
    });
    expect(wrapper.find('[data-ass-layer]').exists()).toBe(true);
    expect(wrapper.text()).not.toContain('飘');
  });

  it('纯文本轨照旧；只有关联的文档没有读时刻的函数时才走结构化层', () => {
    expect(surface({ subtitleText: '纯文本' }).find('[data-ass-layer]').exists()).toBe(false);
    const plain = surface({ subtitleText: '纯文本', assDoc: parseAss(FILE) });
    expect(plain.find('[data-ass-layer]').exists()).toBe(false);
    expect(plain.text()).toContain('纯文本');
  });
});
