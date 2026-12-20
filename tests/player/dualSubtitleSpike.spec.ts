/**
 * X11 双语字幕同显 · spike（批次九第一笔）
 *
 * **这一笔不改 `src/` 的任何一行业务代码**：spike 的任务是把「做不做得到、代价在哪」用可运行的
 * 证据钉死，而不是先把功能铺进去。零改动本身也是「单轨场景 UI 无变化」那条验收的第一层保证。
 *
 * 四件事、四组探针：
 * - E1 数据面：一个 `SubtitleManager` 能否同时供两条轨（真实例跑双侧车，看切轨后旧轨的 cue
 *   还在不在、要不要重解，以及哪些读口只认激活轨）；
 * - E2 渲染面：`AssSubtitleLayer` 能否开两个实例（同帧挂两层，看串台、rAF 成本、卸载隔离，
 *   以及 `\pos` 那条排版分支会不会让"抬升副轨"落空）；
 * - E3 装配面：`PlayerSurface` 现在是 ASS 层 xor 纯文本层的**单槽**，证明三重组合
 *   （文+文 / ASS+ASS / ASS+文）今天表达不出来，并把单轨 DOM 形状钉成正式批的回归判据；
 * - E4 几何面：副轨要抬多少取决于主轨占了多高，而这个量在 happy-dom 里根本量不到 →
 *   如实记成真机项，不在单测里装懂。
 *
 * 结论写在报告里；文件里只留「证据 + 这条证据支撑哪个取舍」。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';

import AssSubtitleLayer from '@/components/player/AssSubtitleLayer.vue';
import PlayerSurface from '@/components/player/PlayerSurface.vue';
import { parseAss } from '@/player/AssConverter';
import { SubtitleManager } from '@/player/SubtitleManager';
import type { SubtitleFormat, SubtitleSettings, SubtitleTrack } from '@/types';

const SETTINGS: SubtitleSettings = {
  size: 'medium',
  color: 'white',
  background: 'none',
  offsetSec: 0,
  preferredLang: null,
};

/** 侧车轨的真实形状（MD-04 两键口径：`id` 带 revision，持久化修正键另算） */
function sidecar(id: string, format: SubtitleFormat): SubtitleTrack {
  return {
    id,
    label: id,
    lang: 'und',
    url: `sidecar://${id}`,
    format,
    source: 'sidecar',
    fileId: `lf-${id}`,
    revision: 1,
    bindingKey: `bk-${id}`,
  };
}

const SRT_PRIMARY = [
  '1',
  '00:00:01,000 --> 00:00:03,000',
  '你好',
  '',
  '2',
  '00:00:04,000 --> 00:00:06,000',
  '世界',
  '',
].join('\n');

/** 刻意与主轨**时刻重叠但不对齐**：真实的双语侧车几乎总是这样，合成对齐的数据会把缺口藏起来 */
const SRT_SECONDARY = ['1', '00:00:02,000 --> 00:00:05,000', 'Hello', ''].join('\n');

const ASS_HEAD = [
  '[Script Info]',
  'PlayResX: 1920',
  'PlayResY: 1080',
  '',
  '[V4+ Styles]',
  'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
  'Style: Default,Arial,48,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,2,1,2,30,30,30,1',
  '',
  '[Events]',
  'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
].join('\n');

/** 主轨：底部居中（走 marginV 那条分支） */
const ASS_PRIMARY = [
  ASS_HEAD,
  'Dialogue: 0,0:00:01.00,0:00:05.00,Default,,0,0,0,,主轨',
].join('\n');

/** 副轨：两句接续，用来验"另一个实例卸载后它还在跟帧" */
const ASS_SECONDARY = [
  ASS_HEAD,
  'Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,副轨前',
  'Dialogue: 0,0:00:03.00,0:00:06.00,Default,,0,0,0,,副轨后',
].join('\n');

/** 作者手摆位置：这类事件不吃边距，是"整层平移"这个策略唯一能覆盖的情况 */
const ASS_POSITIONED = [
  ASS_HEAD,
  'Dialogue: 0,0:00:01.00,0:00:05.00,Default,,0,0,0,,{\\pos(960,200)}手摆',
].join('\n');

/* ---------------- 帧驱动与量尺寸的手搓环境（同 AssSubtitleLayer.spec） ---------------- */

let frames: FrameRequestCallback[] = [];
let cancelCount = 0;

function tick(now = 0): void {
  const pending = frames;
  frames = [];
  pending.forEach((cb) => cb(now));
}

/** happy-dom 没有布局，`clientWidth` 恒为 0，得手动喂一个视口 */
function measureAs(wrapper: ReturnType<typeof mount>, width: number, height: number): void {
  const el = wrapper.find('[data-ass-layer]').element as HTMLElement;
  Object.defineProperty(el, 'clientWidth', { configurable: true, get: () => width });
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => height });
}

function mountLayer(doc: ReturnType<typeof parseAss>, readTime: () => number) {
  const wrapper = mount(AssSubtitleLayer, {
    props: { doc, subtitle: SETTINGS, readTime },
  });
  measureAs(wrapper, 1920, 540);
  return wrapper;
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

/* ---------------- E1 数据面 ---------------- */

describe('E1 一个 SubtitleManager 能否同时供两条轨', () => {
  /** 注入取字节：省掉网络与文件，同时把「有没有重新拉」变成可数的 */
  function harness(contents: Record<string, { text: string; format: SubtitleFormat }>) {
    const fetched: string[] = [];
    const manager = new SubtitleManager({
      fetchText: async (track, charset) => {
        fetched.push(track.id);
        const body = contents[track.id];
        if (!body) throw new Error(`没有这条轨的内容：${track.id}`);
        return { text: body.text, format: body.format, charset: charset ?? 'utf-8', confident: true };
      },
    });
    manager.setTracks(Object.keys(contents).map((id) => sidecar(id, contents[id]!.format)));
    return { manager, fetched };
  }

  it('两条轨的 cue 能同时在内存里，切回来不重新解析', async () => {
    const { manager, fetched } = harness({
      zh: { text: SRT_PRIMARY, format: 'srt' },
      en: { text: SRT_SECONDARY, format: 'srt' },
    });

    await manager.setActive('zh');
    await manager.setActive('en');
    expect(manager.getCues('zh').map((cue) => cue.text)).toEqual(['你好', '世界']);
    expect(manager.getCues('en').map((cue) => cue.text)).toEqual(['Hello']);
    expect(fetched).toEqual(['zh', 'en']);

    // 切回主轨：`loaded` 按 id 存，第三条拉取不该发生 → 副轨不需要第二个 manager
    await manager.setActive('zh');
    expect(fetched).toEqual(['zh', 'en']);
    expect(manager.getActiveId()).toBe('zh');
  });

  it('文本读口只有一格：`textAt` 永远只给激活轨，同一时刻取不到两句', async () => {
    const { manager } = harness({
      zh: { text: SRT_PRIMARY, format: 'srt' },
      en: { text: SRT_SECONDARY, format: 'srt' },
    });
    await manager.setActive('zh');
    await manager.setActive('en');

    // t=2.5 时两条轨各自都有 cue，但 API 只答得出激活那条
    expect(manager.getCues('zh').length).toBe(2);
    expect(manager.textAt(2.5)).toBe('Hello');
    await manager.setActive('zh');
    expect(manager.textAt(2.5)).toBe('你好');

    // 偏移在 textAt 内部消化，而 getCues 给的是原始 cue：正式批若复用 getCues 拼副轨，
    // 必须自己走 effectiveOffset(id) + findCueIndex，否则副轨的独立偏移档位会静默失效
    manager.setTrackOffset('zh', 5);
    expect(manager.textAt(2.5)).toBe('');
    expect(manager.effectiveOffset('zh')).toBe(5);
    expect(manager.effectiveOffset('en')).toBe(0);
    expect(manager.getCues('zh').map((cue) => cue.text)).toEqual(['你好', '世界']);
  });

  it('非激活轨的 ASS 文档没有任何公开读口（副轨是 ASS 时得补一个）', async () => {
    const { manager } = harness({
      ass: { text: ASS_PRIMARY, format: 'ass' },
      srt: { text: SRT_SECONDARY, format: 'srt' },
    });
    await manager.setActive('ass');
    expect(manager.getActiveAssDoc()).not.toBeNull();

    await manager.setActive('srt');
    expect(manager.getCues('ass').length).toBeGreaterThan(0); // 摊平文本那条通道仍在
    expect(manager.getActiveAssDoc()).toBeNull(); // 但按 id 要文档，今天无路可走
    // 于是「主 ASS + 副文本」能做（副轨吃 getCues），「主文本 + 副 ASS」必须新增 getAssDoc(id)，
    // 否则副轨的样式、定位、卡拉 OK 全丢——那不如不显示
  });

  it('切轨时旧轨的所有会话状态一起留着：副轨的编码与偏移修正不会因换主轨而掉', async () => {
    const { manager } = harness({
      zh: { text: SRT_PRIMARY, format: 'srt' },
      en: { text: SRT_SECONDARY, format: 'srt' },
    });
    await manager.setActive('zh');
    await manager.setCharset('zh', 'gb18030');
    manager.setTrackOffset('zh', 1.5);
    await manager.setActive('en');

    expect(manager.getCharsetOverride('zh')).toBe('gb18030');
    expect(manager.getCharsetState('zh')).toMatchObject({ charset: 'gb18030', manual: true });
    expect(manager.effectiveOffset('zh')).toBe(1.5);
    expect(manager.getTracks().map((t) => t.offsetSec)).toEqual([1.5, 0]);
    // 修正挂在 id 上而不是"激活态"上，所以双语只需多一个 id 槽，不需要多一套修正体系
  });
});

/* ---------------- E2 渲染面 ---------------- */

describe('E2 AssSubtitleLayer 双实例', () => {
  it('同帧挂两个实例：各画各的，没有共享模块态', async () => {
    let t = 2;
    const primary = mountLayer(parseAss(ASS_PRIMARY), () => t);
    const secondary = mountLayer(parseAss(ASS_SECONDARY), () => t);
    tick();
    await nextTick();

    expect(primary.text()).toContain('主轨');
    expect(primary.text()).not.toContain('副轨前');
    expect(secondary.text()).toContain('副轨前');
    expect(secondary.text()).not.toContain('主轨');
  });

  it('两个实例各注册一次 rAF：帧驱动成本翻倍，不是共用一条', async () => {
    const primary = mountLayer(parseAss(ASS_PRIMARY), () => 2);
    expect(frames).toHaveLength(1);
    const secondary = mountLayer(parseAss(ASS_SECONDARY), () => 2);
    expect(frames).toHaveLength(2);

    tick();
    expect(frames).toHaveLength(2); // 每帧各自续订 → 两条独立的每帧求值
    primary.unmount();
    secondary.unmount();
  });

  it('卸载其中一个，另一个照常跟帧（实例隔离，不漏帧也不互相掐停）', async () => {
    let t = 2;
    const primary = mountLayer(parseAss(ASS_PRIMARY), () => t);
    const secondary = mountLayer(parseAss(ASS_SECONDARY), () => t);
    tick();
    await nextTick();

    primary.unmount();
    expect(cancelCount).toBeGreaterThan(0);

    t = 4;
    tick();
    await nextTick();
    expect(secondary.text()).toContain('副轨后');
    secondary.unmount();
  });

  it('底部边距与 `\\pos` 是两条排版分支：副轨抬升只能整层平移', async () => {
    const margin = mountLayer(parseAss(ASS_PRIMARY), () => 2);
    tick();
    await nextTick();
    const marginStyle = margin.find('.ass-subtitle-layer__cue').attributes('style') ?? '';
    expect(marginStyle).toContain('bottom: 15px'); // MarginV 30 × (540 / 1080)

    const positioned = mountLayer(parseAss(ASS_POSITIONED), () => 2);
    tick();
    await nextTick();
    const posStyle = positioned.find('.ass-subtitle-layer__cue').attributes('style') ?? '';
    expect(posStyle).toContain('left: 960px'); // \pos 横坐标按 sx=1 原样落位
    expect(posStyle).toContain('top: 100px'); // 200 × (540 / 1080)
    expect(posStyle).not.toContain('bottom:');

    // 含义：改 `marginV` 只能挪开边距那一支，手摆的字纹丝不动；而层根节点是唯一的
    // `position: absolute; inset: 0` 容器，整层 translate 才能把两支一起抬走
    expect(positioned.find('[data-ass-layer]').exists()).toBe(true);
    margin.unmount();
    positioned.unmount();
  });
});

/* ---------------- E3 装配面 ---------------- */

describe('E3 PlayerSurface 只有一个字幕槽', () => {
  /** 背景取「有底」：否则 `--no-bg` 修饰类会混进 class 断言里，测的就不是结构了 */
  const SURFACE_SUBTITLE: SubtitleSettings = { ...SETTINGS, background: 'black' };

  function surface(props: Record<string, unknown>) {
    return mount(PlayerSurface, {
      props: { subtitleText: '', subtitle: SURFACE_SUBTITLE, brightness: 100, mask: true, ...props },
    });
  }

  it('主轨是 ASS 时，第二条纯文本轨进不来（今天直接被结构化层吃掉）', async () => {
    const wrapper = surface({
      subtitleText: '副轨文本',
      assDoc: parseAss(ASS_PRIMARY),
      readSubtitleTime: () => 2,
    });
    tick();
    await nextTick();

    expect(wrapper.findAll('[data-ass-layer]')).toHaveLength(1);
    expect(wrapper.findAll('.subtitle-overlay')).toHaveLength(0);
    expect(wrapper.text()).not.toContain('副轨文本');
  });

  it('单轨场景的 DOM 形状：正式批不许动的基线（验收项「单轨 UI 无变化」的机械判据）', () => {
    const textOnly = surface({ subtitleText: '你好\n世界' });
    expect(
      textOnly.findAll('.player-surface > *').map((node) => node.attributes('class')),
    ).toEqual(['player-surface__host', 'player-surface__dim', 'subtitle-overlay']);
    expect(textOnly.find('.subtitle-overlay span').text()).toBe('你好\n世界');
    expect(textOnly.findAll('[data-ass-layer]')).toHaveLength(0);

    const assOnly = surface({ assDoc: parseAss(ASS_PRIMARY), readSubtitleTime: () => 2 });
    expect(
      assOnly.findAll('.player-surface > *').map((node) => node.attributes('class')),
    ).toEqual(['player-surface__host', 'player-surface__dim', 'ass-subtitle-layer']);
    expect(assOnly.findAll('.subtitle-overlay')).toHaveLength(0);
  });

  it('没有 `readSubtitleTime` 时 ASS 轨退回摊平文本：双语的组合数会顺着这条路翻倍', () => {
    const fallback = surface({ subtitleText: '主轨', assDoc: parseAss(ASS_PRIMARY) });
    expect(fallback.findAll('[data-ass-layer]')).toHaveLength(0);
    expect(fallback.text()).toContain('主轨');
    // 含义：副轨同样有「结构化 / 摊平」两态，主×副 = 2×2，比三组合还多一种。
    // 正式批要么把副轨限定成只走摊平文本（组合数 2），要么把两槽收敛成一个能自己选路的组件
  });
});

/* ---------------- E4 几何面 ---------------- */

describe('E4 副轨抬升量在单测环境里量不到', () => {
  it('主轨占多高取决于真实布局，happy-dom 一律给 0', () => {
    const wrapper = mount(PlayerSurface, {
      props: {
        subtitleText: '第一行\n第二行\n第三行',
        subtitle: SETTINGS,
        brightness: 100,
        mask: true,
      },
    });
    const el = wrapper.find('.subtitle-overlay').element as HTMLElement;

    expect(el.clientHeight).toBe(0);
    expect(el.getBoundingClientRect().height).toBe(0);
    // 落点那两枚变量（--chrome-bottom-h 分 100 / 128 / 132 三档 + --sub-offset）由容器查询决定，
    // 单测里既没有布局也没有容器查询 → 「副轨抬到主轨之上」这个数只能真机取，
    // 或用「行数 × 字号 × line-height 1.5」估一个上限再装机校准
  });
});
