import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { mount } from '@vue/test-utils';

import PlayerControls from '@/components/player/PlayerControls.vue';
import SeekBar from '@/components/player/SeekBar.vue';
import { DENSITY_BINS, densityBandOf } from '@/player/danmakuDensity';
import type { DanmakuComment } from '@/types';

function mountControls(overrides: Record<string, unknown> = {}) {
  return mount(PlayerControls, {
    props: {
      visible: true,
      title: '测试剧集',
      playing: false,
      waiting: false,
      currentTime: 12,
      duration: 100,
      buffered: 40,
      rate: 1,
      canPrev: false,
      canNext: false,
      showEpisodeNav: false,
      fullscreen: false,
      subtitleActive: false,
      qualityLabel: '自动',
      ...overrides,
    },
  });
}

describe('PlayerControls 播放能力', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('总时长未知时诚实提示，并禁用进度条定位', () => {
    const wrapper = mountControls({ duration: 0, seekReliable: false });

    expect(wrapper.text()).toContain('总时长未知');
    expect(wrapper.findComponent(SeekBar).props('seekEnabled')).toBe(false);
  });

  it('时长与定位能力已知时恢复进度条定位', () => {
    const wrapper = mountControls();

    expect(wrapper.text()).toContain('剩余 01:28');
    expect(wrapper.findComponent(SeekBar).props('seekEnabled')).toBe(true);
  });
});

/**
 * P1 三态：胶囊的语气必须把「这条边界是我标的」和「别的版本投影来的」分开说。
 * 疑似档还要挂上 suspect 类——自动跳在那一档是关掉的，视觉不能还一副胸有成竹的样子。
 */
describe('PlayerControls 跳过胶囊三态（P1）', () => {
  it('已确认（含没有来历的老数据）：照旧只说「跳过片头」', () => {
    const wrapper = mountControls({ skipZone: 'intro', skipTargetSec: 90 });

    expect(wrapper.get('.pl-skip__btn').text()).toContain('跳过片头');
    expect(wrapper.get('.pl-skip').classes()).not.toContain('pl-skip--suspect');
  });

  it('沿用别的集/整季：写出「（沿用）」', () => {
    const wrapper = mountControls({ skipZone: 'credits', skipTargetSec: 60, skipTier: 'inherited' });

    expect(wrapper.get('.pl-skip__btn').text()).toContain('跳过片尾（沿用）');
    expect(wrapper.get('.pl-skip').classes()).not.toContain('pl-skip--suspect');
  });

  it('疑似档：改口「疑似片头 · 点击采用」并给胶囊挂 suspect 类', () => {
    const wrapper = mountControls({ skipZone: 'intro', skipTargetSec: 90, skipTier: 'suspect' });

    expect(wrapper.get('.pl-skip__btn').text()).toContain('疑似片头 · 点击采用');
    expect(wrapper.get('.pl-skip').classes()).toContain('pl-skip--suspect');
  });

  it('不命中区间时胶囊整块不出现（与置信度无关）', () => {
    const wrapper = mountControls({ skipZone: null, skipTier: 'suspect' });

    expect(wrapper.find('.pl-skip').exists()).toBe(false);
  });
});

/**
 * P-A｜顶栏「五枚散 chip 收成一条源身份徽标」。
 *
 * 设计稿 note 01 要的是合并呈现，不是删入口：对账表①把画质写成「徽标第三段 + 面板音画首行」、
 * 线路写成「第二段 + 面板线路页签」，所以合并后这两段仍必须各自可点、动作逐字不变。
 * 字幕/弹幕/缓冲按稿子是搬到下带 pill：P-C 落的是竖屏 `pl-fold` 参数带（不掀控制条也能改），
 * 顶栏这三枚留在原位——横屏根本没有 fold，迁走等于挪动 chrome 里的入口位置，需真机复核才动。
 */
describe('PlayerControls 源身份徽标（P-A）', () => {
  it('源·线路·画质合成一枚徽标，三段读数都在', () => {
    const wrapper = mountControls({
      lineName: '源·星辰',
      sourceTier: '极速',
      qualityLabel: '1080p',
    });
    const src = wrapper.get('.pl-src');

    expect(src.get('.pl-src__tier').text()).toBe('极速');
    // X-B：源段的「从哪来」不再只活在 :title 里，读屏走 aria-describedby 拿同一句话
    expect(src.get('.pl-src__tier').attributes('aria-describedby')).toBe('pl-src-tier-note');
    expect(src.get('[id="pl-src-tier-note"]').text()).toBe('来源：极速');
    // 线路名去掉「源·」前缀（与升级前那枚 chip 同一口径）
    expect(src.get('.pl-src__part--line').text()).toBe('星辰');
    expect(src.get('.pl-src__part:not(.pl-src__part--line)').text()).toBe('1080p');
  });

  it('两段各自仍可点，打开的还是抽屉那两个页签', async () => {
    const wrapper = mountControls({ lineName: '主线路', sourceTier: '本地文件' });

    await wrapper.get('.pl-src__part--line').trigger('click');
    await wrapper.get('.pl-src__part:not(.pl-src__part--line)').trigger('click');

    expect(wrapper.emitted('open-line')).toHaveLength(1);
    expect(wrapper.emitted('open-quality')).toHaveLength(1);
    // 没有可见标签词了，可读名靠 aria-label 兜住
    expect(wrapper.get('.pl-src__part--line').attributes('aria-label')).toContain('线路');
    expect(wrapper.findAll('.pl-src button[aria-haspopup="dialog"]')).toHaveLength(2);
  });

  it('源段只读；本地成品挂 data-local 换绿档', () => {
    const online = mountControls({ lineName: '主线路', sourceTier: '极速' });
    expect(online.get('.pl-src__tier').element.tagName).toBe('SPAN');
    expect(online.get('.pl-src').attributes('data-local')).toBeUndefined();

    const local = mountControls({ lineName: '主线路', sourceTier: '本地文件', localSource: true });
    expect(local.get('.pl-src').attributes('data-local')).toBe('1');
    // X-B：本地那档的说法与在线不同，且同样有无障碍通道
    expect(local.get('[id="pl-src-tier-note"]').text()).toBe('本机成品文件，不经网络取址');
  });

  it('没有线路名时线路段不出现，画质段不受影响', () => {
    const wrapper = mountControls({ lineName: '', sourceTier: '极速' });

    expect(wrapper.find('.pl-src__part--line').exists()).toBe(false);
    expect(wrapper.findAll('.pl-src__part')).toHaveLength(1);
  });

  it('字幕/弹幕/缓冲三枚 chip 留在顶栏（P-C 的参数带在竖屏 fold，横屏没有 fold）', () => {
    const wrapper = mountControls({ danmakuEnabled: true, danmakuReading: '612 条' });
    const chips = wrapper.findAll('.pl-top__chips .pl-chip');

    expect(chips).toHaveLength(3);
    expect(wrapper.text()).toContain('612 条');
    expect(wrapper.text()).toContain('缓冲 40%');
    expect(wrapper.get('.pl-chip--static').classes()).toContain('pl-chip--net');
  });

  it('字幕 chip 吃父级传的 `subtitle-label`（与竖屏 pill 同一份口径），没名字才退成开/关', () => {
    const named = mountControls({ subtitleActive: true, subtitleLabel: '简中' });
    const sub = named.get('.pl-chip--sub');
    expect(sub.get('.pl-chip__v').text()).toBe('简中');
    expect(sub.attributes('aria-pressed')).toBe('true');

    // 轨道还没探到 / 引擎不回报 label 时，读数仍要把开关态说清
    expect(
      mountControls({ subtitleActive: true }).get('.pl-chip--sub').get('.pl-chip__v').text(),
    ).toBe('开');
    expect(
      mountControls({ subtitleActive: false }).get('.pl-chip--sub').get('.pl-chip__v').text(),
    ).toBe('关');
  });

  it('绿点在时长已知时常驻并带缓冲读数；取不上流就降琥珀', () => {
    const healthy = mountControls();
    const dot = healthy.get('.pl-top__dot');
    expect(dot.attributes('title')).toContain('缓冲 40%');
    expect(dot.classes()).not.toContain('pl-top__dot--low');

    // 等流中：读数仍是 40%，但点不能再说健康
    const stalled = mountControls({ waiting: true });
    expect(stalled.get('.pl-top__dot').classes()).toContain('pl-top__dot--low');
    expect(stalled.get('.pl-top__dot').attributes('title')).toContain('取流偏紧');

    // 缓冲只领先 5 秒：静置也算紧，不靠 waiting 一个信号
    const thin = mountControls({ buffered: 17, currentTime: 12 });
    expect(thin.get('.pl-top__dot').classes()).toContain('pl-top__dot--low');
  });

  it('总时长未知时不给绿点，免得凭猜画「健康」', () => {
    const wrapper = mountControls({ duration: 0, buffered: 0 });

    expect(wrapper.find('.pl-top__dot').exists()).toBe(false);
  });
});

/**
 * P-F｜顶栏弹幕 chip 的第二段「出画」。
 *
 * 把开关与出画并作一枚分段药丸的代价是「开关那条契约不许动」：读段、title、
 * `aria-pressed`、发的事件都得逐字如旧。所以两侧都钉——没货时长段不出现
 * （无数据＝无入口），有货时长段只发 `toggle-sidecar`，绝不串到总开关上。
 */
describe('PlayerControls 弹幕出画分段（P-F）', () => {
  it('没货时长段不出现：仍是三枚 chip，弹幕那枚照旧只管开关', async () => {
    const wrapper = mountControls({ danmakuEnabled: true, danmakuReading: '612 条' });
    const dmk = wrapper.get('.pl-chip--dmk');

    expect(wrapper.find('.pl-chip--out').exists()).toBe(false);
    expect(wrapper.findAll('.pl-top__chips .pl-chip')).toHaveLength(3);
    expect(dmk.attributes('title')).toBe('弹幕：612 条（点按开关）');

    await dmk.trigger('click');
    expect(wrapper.emitted('toggle-danmaku')).toHaveLength(1);
    expect(wrapper.emitted('toggle-sidecar')).toBeUndefined();
  });

  it('有货时长段并进来，点它只发出画事件', async () => {
    const wrapper = mountControls({ danmakuEnabled: true, sidecarAvailable: true });
    const out = wrapper.get('.pl-chip--out');

    expect(wrapper.findAll('.pl-dmk .pl-chip')).toHaveLength(2);
    expect(out.text()).toBe('出画');
    expect(out.attributes('aria-pressed')).toBe('false');
    expect(out.attributes('title')).toContain('25%');

    await out.trigger('click');
    expect(wrapper.emitted('toggle-sidecar')).toHaveLength(1);
    expect(wrapper.emitted('toggle-danmaku')).toBeUndefined();
  });

  it('已出画时 aria-pressed 与说法一起改口', async () => {
    const wrapper = mountControls({ sidecarAvailable: true, sidecarOut: true });
    const out = wrapper.get('.pl-chip--out');

    expect(out.attributes('aria-pressed')).toBe('true');
    expect(out.attributes('title')).toContain('移回画面');
  });

  it('两段都挂 `.opt`：窄容器一起让位，不留半截分段', () => {
    const wrapper = mountControls({ sidecarAvailable: true });

    wrapper.findAll('.pl-dmk .pl-chip').forEach((chip) => {
      expect(chip.classes()).toContain('opt');
    });
    expect(wrapper.findAll('.pl-dmk .pl-chip')).toHaveLength(2);
  });
});

/**
 * 拖动状态是宿主「控制条常驻」的唯一输入源：漏发会让进度条在用户手指下消失，
 * 多停一次会让控制条永久挂在屏上。弹层并存那条是这次改动最容易踩的边角。
 */
describe('PlayerControls 拖动状态透传', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('起止原样交给宿主，不额外动隐藏计时', async () => {
    const wrapper = mountControls();
    const bar = wrapper.findComponent(SeekBar);

    bar.vm.$emit('scrub', true);
    bar.vm.$emit('scrub', false);
    await wrapper.vm.$nextTick();

    expect(wrapper.emitted('scrub')).toEqual([[true], [false]]);
    expect(wrapper.emitted('pause-auto-hide')).toBeUndefined();
  });

  it('弹层开着时松手，补发一次停表', async () => {
    const wrapper = mountControls();

    // 只认 openPop 那两个就地弹层按钮（其余 aria-haspopup 走抽屉，不参与本契约）
    wrapper.get('[aria-expanded]').trigger('click');
    await wrapper.vm.$nextTick();
    const bar = wrapper.findComponent(SeekBar);
    bar.vm.$emit('scrub', true);
    bar.vm.$emit('scrub', false);
    await wrapper.vm.$nextTick();

    expect(wrapper.emitted('scrub')).toEqual([[true], [false]]);
    // 第一发来自弹层打开，第二发来自松手补发：宿主结束拖动时会重新计时，这里再停掉
    expect(wrapper.emitted('pause-auto-hide')).toHaveLength(2);
  });
});

/**
 * X7：密度带的三层接线（PlayerView → PlayerControls → SeekBar）。
 *
 * 算法与画法各有专项单测，这里只钉「别在中间某层漏传」——漏传不会报错，只会静默不画，
 * 而带子不画正是它「与升级前一致」的那条承诺，任何断链都看不出来。夹具用真函数造，
 * 免得手搓出一个算法层根本产不出的形状。
 */
describe('PlayerControls 透传弹幕密度带（X7）', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('没给带子时透传 null，进度条保持升级前形态', () => {
    const wrapper = mountControls();
    expect(wrapper.findComponent(SeekBar).props('density')).toBeNull();
    expect(wrapper.find('.seekbar__density').exists()).toBe(false);
  });

  it('给了就一路传到进度条并画出来', () => {
    const comments = Array.from({ length: 24 }, (_, i) => ({
      time: i * 4,
      text: `#${i}`,
      color: 16777215,
      mode: 'scroll',
    })) as unknown as DanmakuComment[];
    const band = densityBandOf(comments, 100);
    expect(band).not.toBeNull();

    const wrapper = mountControls({ density: band });
    // 走 toEqual：props 递进去的是响应式包装，身份比不过但载荷一字不差
    expect(wrapper.findComponent(SeekBar).props('density')).toEqual(band);
    expect(wrapper.findAll('.seekbar__density-bar')).toHaveLength(DENSITY_BINS);
  });
});
