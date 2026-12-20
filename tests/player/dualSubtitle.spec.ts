/**
 * X11 双语字幕同显 · 正式批（批次九第二笔）
 *
 * spike（`dualSubtitleSpike.spec.ts`）钉死了三件事，这一笔的实现与用例都沿这三条走：
 * - **数据面只需多一个 id 槽**：副轨与主轨共用同一套懒加载、编码修正与独立偏移，不需要第二个
 *   manager；但副轨必须**依附主轨**且**永不与主轨同一条**——否则会出现「主轨关了、画面顶上还飘
 *   一行字而面板没有入口关它」，以及同一份字幕画两遍这种假双语；
 * - **副轨只走摊平文本通道**：spike E1/E2 证明第二个 ASS 实例要按层高等比缩字号（把层压成顶部
 *   条带等于把 48px 缩到不可读），所以副轨拿 `textAt(t, id)`，ASS 的样式与定位不还原（面板已明说）；
 * - **单轨 DOM 形状是回归判据**：验收项「单轨场景 UI 无变化」不看文案看结构，spike 把基线钉成
 *   `['player-surface__host', 'player-surface__dim', 'subtitle-overlay']`，这里原样再钉一遍。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';

import PlayerSurface from '@/components/player/PlayerSurface.vue';
import SubtitleSheet from '@/components/player/SubtitleSheet.vue';
import { parseAss } from '@/player/AssConverter';
import { PlayerController } from '@/player/PlayerController';
import { SubtitleManager } from '@/player/SubtitleManager';
import type { PlayerEventMap } from '@/player/types';
import type { SubtitleFormat, SubtitleSettings, SubtitleTrack } from '@/types';

const SETTINGS: SubtitleSettings = {
  size: 'medium',
  color: 'white',
  background: 'black',
  offsetSec: 0,
  preferredLang: null,
};

function track(id: string, format: SubtitleFormat = 'srt'): SubtitleTrack {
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

/** 主轨：你好 [1,3.5]、世界 [4,6] */
const SRT_ZH = [
  '1',
  '00:00:01,000 --> 00:00:03,500',
  '你好',
  '',
  '2',
  '00:00:04,000 --> 00:00:06,000',
  '世界',
  '',
].join('\n');

/** 副轨：Hello [1,2]、World [2.2,6]——**与主轨时刻重叠但不对齐**，真侧车几乎总是这样 */
const SRT_EN = [
  '1',
  '00:00:01,000 --> 00:00:02,000',
  'Hello',
  '',
  '2',
  '00:00:02,200 --> 00:00:06,000',
  'World',
  '',
].join('\n');

const ASS_PRIMARY = [
  '[Script Info]',
  'PlayResX: 1920',
  'PlayResY: 1080',
  '',
  '[Events]',
  'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  'Dialogue: 0,0:00:01.00,0:00:05.00,Default,,0,0,0,,主轨',
].join('\n');

function contents(): Record<string, { text: string; format: SubtitleFormat }> {
  return { zh: { text: SRT_ZH, format: 'srt' }, en: { text: SRT_EN, format: 'srt' } };
}

/** 注入取字节：省掉网络与文件，同时把「有没有重新拉」变成可数的 */
function harness(ids = ['zh', 'en']) {
  const fetched: string[] = [];
  const bodies = contents();
  const manager = new SubtitleManager({
    fetchText: async (t) => {
      fetched.push(t.id);
      const body = bodies[t.id];
      if (!body) throw new Error(`没有这条轨的内容：${t.id}`);
      return { text: body.text, format: body.format, charset: 'utf-8', confident: true };
    },
  });
  manager.setTracks(ids.map((id) => track(id)));
  return { manager, fetched };
}

/* ---------------- 数据面 ---------------- */

describe('SubtitleManager · 双语副轨', () => {
  it('两条轨同时供文本：主轨在底、副轨在顶，同一时刻各答各的', async () => {
    const { manager } = harness();
    await manager.setActive('zh');
    await manager.setSecondary('en');

    expect(manager.getSecondaryId()).toBe('en');
    expect(manager.textAt(1.5)).toBe('你好');
    expect(manager.textAt(1.5, manager.getSecondaryId())).toBe('Hello');
  });

  it('副轨的独立偏移照常生效（读的都是同一份 cue，修正挂在 id 上而不是激活态上）', async () => {
    const { manager } = harness();
    await manager.setActive('zh');
    await manager.setSecondary('en');
    expect(manager.textAt(1.5, 'en')).toBe('Hello');

    manager.setTrackOffset('en', 3);

    // 查询基准挪到 1.5 + 3 = 4.5 → 越过 Hello 落到 World；主轨不吃这一档
    expect(manager.textAt(1.5, 'en')).toBe('World');
    expect(manager.textAt(1.5, 'zh')).toBe('你好');
    expect(manager.effectiveOffset('en')).toBe(3);
    expect(manager.effectiveOffset('zh')).toBe(0);
  });

  it('来回换副轨不重新取字节：懒加载按 id 存，第二次选中同一条是零请求', async () => {
    const { manager, fetched } = harness();
    await manager.setActive('zh');
    await manager.setSecondary('en');
    await manager.setSecondary(null);
    await manager.setSecondary('en');

    expect(fetched).toEqual(['zh', 'en']);
    expect(manager.getSecondaryId()).toBe('en');
  });

  it('副轨依附主轨：主轨是「关闭」时读口恒为 null，且不给越界配对', async () => {
    const { manager } = harness();
    await manager.setSecondary('en');
    expect(manager.getSecondaryId()).toBeNull();
    // 主轨还没选就配副轨：状态机不留这一格，否则关字幕后顶部那行没人能关
    expect(manager.textAt(1.5, manager.getSecondaryId())).toBe('');

    await manager.setActive('zh');
    expect(manager.getSecondaryId()).toBeNull();
  });

  it('同一条不占两个条带：把副轨提为主轨时副轨自动让位', async () => {
    const { manager } = harness();
    await manager.setActive('zh');
    await manager.setSecondary('en');
    expect(manager.getSecondaryId()).toBe('en');

    await manager.setActive('en');
    expect(manager.getSecondaryId()).toBeNull();
    // 反向也一样：选「当前主轨」当副轨等价于关闭副轨，而不是把同一份字幕画两遍
    await manager.setSecondary('en');
    expect(manager.getSecondaryId()).toBeNull();
  });

  it('副轨解不动 → 抛给上层提示，画面留在原来那条（既不清空也不换成坏的）', async () => {
    const manager = new SubtitleManager({
      fetchText: async (t) => {
        if (t.id === 'en') throw new Error('坏了');
        return { text: SRT_ZH, format: 'srt' as SubtitleFormat, charset: 'utf-8', confident: true };
      },
    });
    manager.setTracks([track('zh'), track('en')]);
    await manager.setActive('zh');

    await expect(manager.setSecondary('en')).rejects.toBeTruthy();
    expect(manager.getSecondaryId()).toBeNull();
    expect(manager.getFailedIds()).toEqual(['en']);
    // 主轨不受牵连：副轨失败只影响副轨那一格
    expect(manager.textAt(1.5, 'zh')).toBe('你好');
  });

  it('切集换地址（同 id 不同 url）后副轨一起作废，不会顶着上一集的字幕', async () => {
    const { manager } = harness();
    await manager.setActive('zh');
    await manager.setSecondary('en');

    manager.setTracks([track('zh'), { ...track('en'), url: 'sidecar://en?ep=2' }]);
    expect(manager.getSecondaryId()).toBeNull();
  });

  it('副轨那条从列表里消失 → 读口跟着失效（面板没有入口时更不能留）', async () => {
    const { manager } = harness();
    await manager.setActive('zh');
    await manager.setSecondary('en');

    manager.setTracks([track('zh')]);
    expect(manager.getSecondaryId()).toBeNull();
  });

  it('clear() 之后副轨与主轨一起归零（退出播放不能留着会话状态）', async () => {
    const { manager } = harness();
    await manager.setActive('zh');
    await manager.setSecondary('en');

    manager.clear();
    expect(manager.getActiveId()).toBeNull();
    expect(manager.getSecondaryId()).toBeNull();
    expect(manager.textAt(1.5, 'en')).toBe('');
  });
});

/* ---------------- 事件面 ---------------- */

interface ControllerInternals {
  subtitles: SubtitleManager;
  handleTimeUpdate: (currentTime: number, duration: number, buffered: number) => void;
  /** 置真即可让黑屏看门狗自己让路（`scheduleNoVideoCheck` 的既有闸门），本用例不起播 */
  blackFrameSamplingUnavailable: boolean;
}

function controllerHarness(contentsMap: Record<string, string>) {
  const fetchMock = vi.fn(async (url: string) => ({
    ok: true,
    status: 200,
    arrayBuffer: async () =>
      new TextEncoder().encode(contentsMap[String(url).replace('sidecar://', '')]).buffer,
  }));
  vi.stubGlobal('fetch', fetchMock);
  const ctl = new PlayerController({ onProgress: () => {} });
  const priv = ctl as unknown as ControllerInternals;
  priv.blackFrameSamplingUnavailable = true;
  const events: PlayerEventMap['subtitlechange'][] = [];
  ctl.on('subtitlechange', (payload) => events.push(payload));
  priv.subtitles.setTracks([track('zh'), track('en')]);
  return { ctl, priv, events };
}

describe('PlayerController · 两个字幕槽', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('setSecondarySubtitle 把副轨 id 与文本一起报出去；关闭时两格同时归零', async () => {
    const { ctl, events } = controllerHarness(contentsTexts());

    await ctl.setSubtitle('zh');
    await ctl.setSecondarySubtitle('en');
    const last = events[events.length - 1]!;
    expect(last.activeId).toBe('zh');
    expect(last.secondaryId).toBe('en');
    // 无引擎 → `getCurrentTime()` 恒 0，两句都还没进窗口。这条钉的是「字段带上了」，
    // 文本内容归下面那条 timeupdate 用例
    expect(last.secondaryText).toBe('');

    await ctl.setSecondarySubtitle(null);
    expect(events[events.length - 1]!.secondaryId).toBeNull();
  });

  it('timeupdate 两个槽各自判变：只有副轨换句也必须发，否则副轨静默停在旧词', async () => {
    const { ctl, priv, events } = controllerHarness(contentsTexts());
    await ctl.setSubtitle('zh');
    await ctl.setSecondarySubtitle('en');
    events.length = 0;

    priv.handleTimeUpdate(1.5, 0, 0); // 你好 / Hello
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ text: '你好', secondaryText: 'Hello' });

    priv.handleTimeUpdate(1.6, 0, 0); // 两句都没变
    expect(events).toHaveLength(1);

    priv.handleTimeUpdate(2.5, 0, 0); // 只有副轨换句（主轨仍在「你好」窗口内）
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ text: '你好', secondaryText: 'World' });

    priv.handleTimeUpdate(4.5, 0, 0); // 只有主轨换句
    expect(events).toHaveLength(3);
    expect(events[2]).toMatchObject({ text: '世界', secondaryText: 'World' });
  });

  it('关掉主轨时副轨跟着收口：最后一次回报两格都是空，画面不留顶部那条', async () => {
    const { ctl, priv, events } = controllerHarness(contentsTexts());
    await ctl.setSubtitle('zh');
    await ctl.setSecondarySubtitle('en');
    priv.handleTimeUpdate(2.5, 0, 0);
    events.length = 0;

    await ctl.setSubtitle(null);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ activeId: null, secondaryId: null, text: '', secondaryText: '' });

    // 之后即使引擎继续跑也不该再推字幕：主轨关了，副轨读口恒 null，没有可发的内容
    const before = events.length;
    priv.handleTimeUpdate(4.5, 0, 0);
    expect(events).toHaveLength(before);
  });
});

function contentsTexts(): Record<string, string> {
  return { zh: SRT_ZH, en: SRT_EN };
}

/* ---------------- 渲染面 ---------------- */

describe('PlayerSurface · 顶部副轨条带', () => {
  function surface(props: Record<string, unknown> = {}) {
    return mount(PlayerSurface, {
      props: {
        subtitleText: '',
        subtitle: SETTINGS,
        brightness: 100,
        mask: true,
        ...props,
      },
    });
  }

  it('双语 = 底部主轨 + 顶部副轨两个条带，副轨带 --top 修饰类', () => {
    const wrapper = surface({ subtitleText: '你好', subtitleTextSecondary: 'Hello' });
    const bands = wrapper.findAll('.subtitle-overlay');

    expect(bands).toHaveLength(2);
    expect(bands[0]!.classes()).toEqual(['subtitle-overlay']);
    expect(bands[0]!.text()).toBe('你好');
    expect(bands[1]!.classes()).toContain('subtitle-overlay--top');
    expect(bands[1]!.text()).toBe('Hello');
  });

  it('副轨的字号与颜色跟主轨同源（同一份面板设置，只换锚边）', () => {
    const wrapper = surface({
      subtitleText: '你好',
      subtitleTextSecondary: 'Hello',
      subtitle: { ...SETTINGS, size: 'large', color: 'yellow' },
    });
    const bands = wrapper.findAll('.subtitle-overlay');

    for (const band of bands) {
      expect(band.classes()).toContain('subtitle-overlay--large');
      expect(band.classes()).toContain('subtitle-overlay--yellow');
    }
    // 只有第二条换锚边：主轨仍钉在画面底部
    expect(bands[0]!.classes()).not.toContain('subtitle-overlay--top');
  });

  it('主轨走 ASS 结构化层时副轨照常在顶部（两个通道不再互斥）', () => {
    const wrapper = surface({
      subtitleText: '不该出现',
      subtitleTextSecondary: 'Hello',
      assDoc: parseAss(ASS_PRIMARY),
      readSubtitleTime: () => 2,
    });

    expect(wrapper.findAll('[data-ass-layer]')).toHaveLength(1);
    const bands = wrapper.findAll('.subtitle-overlay');
    expect(bands).toHaveLength(1);
    expect(bands[0]!.classes()).toContain('subtitle-overlay--top');
    expect(bands[0]!.text()).toBe('Hello');
    // 主轨的摊平文本此时是 ASS 层自己的无障碍读白，不再额外占一个条带
    expect(wrapper.text()).not.toContain('不该出现');
  });

  it('单轨场景的 DOM 形状逐字不变（spike 钉下的验收基线）', () => {
    const textOnly = surface({ subtitleText: '你好\n世界' });
    expect(
      textOnly.findAll('.player-surface > *').map((node) => node.attributes('class')),
    ).toEqual(['player-surface__host', 'player-surface__dim', 'subtitle-overlay']);
    expect(textOnly.findAll('.subtitle-overlay--top')).toHaveLength(0);

    const assOnly = surface({ assDoc: parseAss(ASS_PRIMARY), readSubtitleTime: () => 2 });
    expect(
      assOnly.findAll('.player-surface > *').map((node) => node.attributes('class')),
    ).toEqual(['player-surface__host', 'player-surface__dim', 'ass-subtitle-layer']);
    expect(assOnly.findAll('.subtitle-overlay')).toHaveLength(0);
  });
});

/* ---------------- 入口面 ---------------- */

describe('SubtitleSheet · 双语副轨那一格', () => {
  const SHEET_STUB = {
    props: ['modelValue', 'title'],
    template: '<div class="sheet"><slot /></div>',
  };

  beforeEach(() => {
    setActivePinia(createPinia());
  });

  function mountSheet(tracks: SubtitleTrack[], activeId: string | null, secondaryId: string | null) {
    return mount(SubtitleSheet, {
      props: { modelValue: true, tracks, activeId, secondaryId, settings: SETTINGS },
      global: { stubs: { BottomSheet: SHEET_STUB } },
    });
  }

  it('候选排除主轨本身，并给出「关闭」档', () => {
    const tracks = [track('zh'), track('en'), track('ja')];
    const wrapper = mountSheet(tracks, 'zh', null);

    const ids = wrapper
      .findAll('[data-test^="secondary-"]')
      .map((node) => node.attributes('data-test'));
    expect(ids).toEqual(['secondary-none', 'secondary-en', 'secondary-ja']);
    expect(wrapper.text()).toContain('双语副轨');
  });

  it('点副轨候选：emit select-secondary 带该轨 id，主轨那条不受影响', async () => {
    const wrapper = mountSheet([track('zh'), track('en')], 'zh', null);
    await wrapper.find('[data-test="secondary-en"]').trigger('click');

    expect(wrapper.emitted('select-secondary')).toEqual([['en']]);
    expect(wrapper.emitted('select')).toBeUndefined();
  });

  it('没有主轨时整组不出现（副轨依附主轨，界面也不给这个入口）', () => {
    const wrapper = mountSheet([track('zh'), track('en')], null, null);
    expect(wrapper.text()).not.toContain('双语副轨');
    expect(wrapper.find('[data-test="secondary-none"]').exists()).toBe(false);
  });

  it('只有一条轨时整组不出现（没得配就不给入口，单轨面板照旧）', () => {
    const wrapper = mountSheet([track('zh')], 'zh', null);
    expect(wrapper.text()).not.toContain('双语副轨');
  });

  it('副轨还开着但候选空了 → 仍留着「关闭」档，且它不是选中态', () => {
    // 副轨那条可能已被切集/换线路摘掉：这一格若整组消失，顶部那行字就没有任何入口能关掉
    const wrapper = mountSheet([track('zh')], 'zh', 'en');
    const chips = wrapper.findAll('[data-test^="secondary-"]');

    expect(chips.map((n) => n.attributes('data-test'))).toEqual(['secondary-none']);
    expect(chips[0]!.classes()).not.toContain('subtitle-chip--active');
  });
});
