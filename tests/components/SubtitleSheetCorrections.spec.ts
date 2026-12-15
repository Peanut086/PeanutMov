/**
 * 字幕面板的修正区（SubtitleSheet / MD-04 批次 D）组件级单测
 *
 * 面板是这一批唯一会"说谎"的地方：编码结论、偏移是否生效、修正能否跨会话留着，全靠这里的文案
 * 交代。所以断言集中在三件事——
 * 1. **实况投影**：`charsetState` 缺/自动/手选/没把握四档各说各的话，绝不把未知写成 UTF-8；
 * 2. **交互契约**：手选编码、批量套档、单条独立偏移（含跟随全局与钳位）emit 的载荷正确；
 * 3. **能力边界**：没有稳定 `bindingKey` 的轨要说「只对本次播放有效」，`.sub` 位图字幕要解释而非报错。
 *
 * `BottomSheet` 用透传桩替掉：它把内容 teleport 到 body 并带进出场动画，与这里要验的无关。
 */
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it } from 'vitest';

import type { SubtitleCharsetState, SubtitleSettings, SubtitleTrack } from '@/types';
import SubtitleSheet from '@/components/player/SubtitleSheet.vue';
import UiSlider from '@/components/ui/UiSlider.vue';
import {
  SUBTITLE_CHARSET_LABELS,
  SUBTITLE_OFFSET_LIMIT_SEC,
  availableCharsets,
} from '@/services/subtitlePrefsService';

const SHEET_STUB = {
  props: ['modelValue', 'title'],
  template: '<div class="sheet"><slot /></div>',
};

/** 面板换用 UiSlider 后引入了 useHaptic → 设置 store，挂载需要 pinia 上下文 */
beforeEach(() => {
  setActivePinia(createPinia());
});

/** UiSlider 驱动口径：外发一次 update:modelValue（相当于拖动一帧到该值） */
function sliderByDataTest(wrapper: VueWrapper, testId: string) {
  const found = wrapper
    .findAllComponents(UiSlider)
    .find((s) => s.attributes('data-test') === testId);
  if (!found) throw new Error(`未找到 [data-test=${testId}] 的 UiSlider`);
  return found;
}

function driveSlider(wrapper: VueWrapper, slider: VueWrapper, value: number): Promise<void> {
  slider.vm.$emit('update:modelValue', value);
  return wrapper.vm.$nextTick();
}

const SETTINGS: SubtitleSettings = {
  size: 'medium',
  color: 'white',
  background: 'black',
  offsetSec: 0,
  preferredLang: null,
};

function trackOf(overrides: Partial<SubtitleTrack> = {}): SubtitleTrack {
  return {
    id: 'downloaded:t1:zh',
    label: '中文',
    lang: 'zh',
    url: 'blob:x',
    format: 'vtt',
    source: 'downloaded',
    bindingKey: 'downloaded:t1:zh',
    ...overrides,
  };
}

function stateOf(
  charset: SubtitleCharsetState['charset'],
  overrides: Partial<SubtitleCharsetState> = {},
): SubtitleCharsetState {
  return {
    charset,
    confident: true,
    manual: false,
    evidence: 'strict',
    ...overrides,
  };
}

function mountSheet(
  tracks: SubtitleTrack[],
  activeId: string | null,
  extra: { failedIds?: string[]; settings?: Partial<SubtitleSettings> } = {},
): VueWrapper {
  return mount(SubtitleSheet, {
    props: {
      modelValue: true,
      tracks,
      activeId,
      settings: { ...SETTINGS, ...(extra.settings ?? {}) },
      failedIds: extra.failedIds ?? [],
    },
    global: { stubs: { BottomSheet: SHEET_STUB, ToggleSwitch: true } },
  });
}

const lastEmit = (wrapper: VueWrapper, event: string): unknown[] =>
  wrapper.emitted(event)?.at(-1) as unknown[];

describe('SubtitleSheet 编码结论的实况文案（MD-04 批次 D）', () => {
  it('没选中字幕时整块修正区不出现（没有"当前字幕"就没有可修正的对象）', () => {
    const wrapper = mountSheet([trackOf()], null);

    expect(wrapper.text()).not.toContain('当前字幕修正');
    expect(wrapper.find('[data-test="charset-auto"]').exists()).toBe(false);
  });

  it('未解析的轨说「读取后才会知道编码」，而不是替它编一个 UTF-8', () => {
    const wrapper = mountSheet([trackOf()], 'downloaded:t1:zh');

    expect(wrapper.text()).toContain('读取后才会知道编码');
    expect(wrapper.text()).not.toContain('自动判定为');
  });

  it('自动命中的档说清是自动判定并允许改', () => {
    const wrapper = mountSheet(
      [trackOf({ charsetState: stateOf('gb18030'), encoding: 'gb18030' })],
      'downloaded:t1:zh',
    );

    expect(wrapper.text()).toContain(
      `自动判定为 ${SUBTITLE_CHARSET_LABELS.gb18030}（可手动改）`,
    );
    // 自动档不等于"有修正"：撤销按钮此时没有意义
    expect(wrapper.find('[data-test="reset-corrections"]').exists()).toBe(false);
    // 手选态没建立时，高亮的是「自动」而不是任何具体字符集
    expect(wrapper.find('[data-test="charset-auto"]').classes()).toContain(
      'subtitle-chip--active',
    );
  });

  it('手选过的档要说「你指定的」，并高亮对应档位', () => {
    const wrapper = mountSheet(
      [
        trackOf({
          encoding: 'big5',
          charsetState: stateOf('big5', { manual: true, evidence: 'user' }),
        }),
      ],
      'downloaded:t1:zh',
    );

    expect(wrapper.text()).toContain(`已按你指定的 ${SUBTITLE_CHARSET_LABELS.big5} 读取`);
    expect(wrapper.find('[data-test="charset-big5"]').classes()).toContain(
      'subtitle-chip--active',
    );
    expect(wrapper.find('[data-test="charset-auto"]').classes()).not.toContain(
      'subtitle-chip--active',
    );
  });

  it('没把握的档说「未能确认」，并且不把兜底字符集当成结论标在轨道行上', () => {
    const wrapper = mountSheet(
      [trackOf({ charsetState: stateOf('utf-8', { confident: false, evidence: 'fallback' }) })],
      'downloaded:t1:zh',
    );

    expect(wrapper.text()).toContain(
      `未能确认，暂按 ${SUBTITLE_CHARSET_LABELS['utf-8']} 读取（可手动指定）`,
    );
    // 轨道行的标记只在结论站得住时才带编码名
    const meta = wrapper.findAll('.subtitle-item__meta').at(-1)?.text();
    expect(meta).not.toContain('UTF-8');
    expect(meta).toContain('VTT');
  });

  it('ASS 降级挂载要额外说明样式未还原（决策 U5）', () => {
    const wrapper = mountSheet(
      [
        trackOf({
          format: 'ass',
          styleLost: true,
          charsetState: stateOf('gb18030'),
          encoding: 'gb18030',
        }),
      ],
      'downloaded:t1:zh',
    );

    expect(wrapper.text()).toContain('ASS 样式未还原');
  });

  it('没有稳定身份的轨如实说「只对本次播放有效」，有 bindingKey 时不啰嗦', () => {
    const sessionOnly = mountSheet([trackOf({ bindingKey: undefined })], 'downloaded:t1:zh');
    expect(sessionOnly.text()).toContain('修正只对本次播放有效');

    const persistable = mountSheet([trackOf()], 'downloaded:t1:zh');
    expect(persistable.text()).not.toContain('修正只对本次播放有效');
  });
});

describe('SubtitleSheet 编码手选与批量套档（MD-04 批次 D）', () => {
  it('面板档位 = 运行时真能解的档位（给了选不动的档等于骗用户）', () => {
    const wrapper = mountSheet([trackOf()], 'downloaded:t1:zh');

    const rendered = wrapper
      .findAll('.subtitle-field [data-test^="charset-"]')
      .map((el) => el.attributes('data-test'))
      .filter((name) => name !== 'charset-auto');
    expect(rendered).toEqual(availableCharsets().map((c) => `charset-${c}`));
    expect(availableCharsets().length).toBeGreaterThan(0);
  });

  it('点档位 emit 当前轨的编码档；点「自动」emit null 撤销手选', async () => {
    const wrapper = mountSheet(
      [trackOf({ id: 'a' }), trackOf({ id: 'b', label: '英文' })],
      'b',
    );

    await wrapper.find('[data-test="charset-gb18030"]').trigger('click');
    expect(lastEmit(wrapper, 'charset')).toEqual(['b', 'gb18030']);

    await wrapper.find('[data-test="charset-auto"]').trigger('click');
    expect(lastEmit(wrapper, 'charset')).toEqual(['b', null]);
  });

  it('「其余按此编码」只在有多条且已手选时出现，条数不含当前轨', async () => {
    const auto = mountSheet([trackOf({ id: 'a' }), trackOf({ id: 'b' })], 'a');
    expect(auto.find('[data-test="charset-others"]').exists()).toBe(false);

    const manual = mountSheet(
      [
        trackOf({
          id: 'a',
          charsetState: stateOf('gbk', { manual: true, evidence: 'user' }),
        }),
        trackOf({ id: 'b' }),
        trackOf({ id: 'c' }),
      ],
      'a',
    );
    const btn = manual.find('[data-test="charset-others"]');
    expect(btn.text()).toContain('其余 2 条');

    await btn.trigger('click');
    expect(lastEmit(manual, 'charset-others')).toEqual(['gbk']);
  });

  it('「撤销这条的修正」按实际有的修正分别 emit，缺的那项不发', async () => {
    const wrapper = mountSheet(
      [trackOf({ charsetState: stateOf('big5', { manual: true, evidence: 'user' }) })],
      'downloaded:t1:zh',
    );
    expect(wrapper.find('[data-test="reset-corrections"]').exists()).toBe(true);

    await wrapper.find('[data-test="reset-corrections"]').trigger('click');
    expect(wrapper.emitted('charset')).toEqual([['downloaded:t1:zh', null]]);
    expect(wrapper.emitted('track-offset')).toBeUndefined();
  });

  it('外挂文件的编码档独立于已挂载字幕，随文件一起 emit', async () => {
    const wrapper = mountSheet([trackOf()], 'downloaded:t1:zh');

    await wrapper.find('[data-test="pending-charset-big5"]').trigger('click');
    expect(wrapper.text()).toContain(`新选择的文件一律按 ${SUBTITLE_CHARSET_LABELS.big5} 读取`);

    const file = new File(['WEBVTT'], 'movie.zh.srt');
    const input = wrapper.find('input[type="file"]');
    Object.defineProperty(input.element, 'files', { value: [file], configurable: true });
    await input.trigger('change');

    expect(lastEmit(wrapper, 'local-file')).toEqual([file, 'big5']);
    // accept 覆盖四种文本字幕，但不含位图字幕
    const accept = input.attributes('accept') ?? '';
    expect(['.srt', '.ass', '.ssa', '.vtt'].every((ext) => accept.includes(ext))).toBe(true);
    expect(wrapper.text()).toContain('位图字幕');
  });
});

describe('SubtitleSheet 单条偏移（MD-04 批次 D）', () => {
  it('默认跟随全局：勾选「单独偏移」时以当前生效值起算，不跳回 0', async () => {
    const wrapper = mountSheet([trackOf({ offsetSec: 3 })], 'downloaded:t1:zh', {
      settings: { offsetSec: 3 },
    });
    const toggle = wrapper.find('[data-test="track-offset-toggle"]').element as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(wrapper.find('[data-test="track-offset-range"]').exists()).toBe(false);

    await wrapper.find('[data-test="track-offset-toggle"]').setValue(true);
    expect(lastEmit(wrapper, 'track-offset')).toEqual(['downloaded:t1:zh', 3]);
  });

  it('已有独立档时滑块带出该值，拖动 emit 钳位后的秒数', async () => {
    const wrapper = mountSheet(
      [trackOf({ offsetSec: -12, trackOffsetSec: -12 })],
      'downloaded:t1:zh',
    );
    const range = sliderByDataTest(wrapper, 'track-offset-range');
    expect(range.props('min')).toBe(-SUBTITLE_OFFSET_LIMIT_SEC);
    expect(range.props('max')).toBe(SUBTITLE_OFFSET_LIMIT_SEC);
    expect(wrapper.find('[data-test="track-offset-value"]').text()).toBe('-12.0s');

    await driveSlider(wrapper, range, 480);
    expect(lastEmit(wrapper, 'track-offset')).toEqual(['downloaded:t1:zh', SUBTITLE_OFFSET_LIMIT_SEC]);

    await driveSlider(wrapper, range, -480);
    expect(lastEmit(wrapper, 'track-offset')).toEqual(['downloaded:t1:zh', -SUBTITLE_OFFSET_LIMIT_SEC]);

    await driveSlider(wrapper, range, 0.5);
    expect(lastEmit(wrapper, 'track-offset')).toEqual(['downloaded:t1:zh', 0.5]);
  });

  it('取消勾选回到跟随全局（emit null），生效值读回全局档', async () => {
    const wrapper = mountSheet(
      [trackOf({ offsetSec: 4, trackOffsetSec: 4 })],
      'downloaded:t1:zh',
      { settings: { offsetSec: 4 } },
    );

    await wrapper.find('[data-test="track-offset-toggle"]').setValue(false);
    expect(lastEmit(wrapper, 'track-offset')).toEqual(['downloaded:t1:zh', null]);
  });

  it('全局偏移仍限 ±5s（单条放宽到 ±60 不等于全局也跟着放宽）', async () => {
    const wrapper = mountSheet([trackOf()], null, { settings: { offsetSec: 1 } });
    const global = wrapper.findAllComponents(UiSlider).find((s) => String(s.props('label')).includes('全局'))!;

    await driveSlider(wrapper, global, 99);
    expect(lastEmit(wrapper, 'update-settings')).toEqual([{ offsetSec: 5 }]);
  });
});

describe('SubtitleSheet 轨道列表与不可用态（AC-46 回归）', () => {
  it('失败的轨标「不可用」，点击走重试而不是选中', async () => {
    const wrapper = mountSheet([trackOf({ id: 'bad' })], 'good', { failedIds: ['bad'] });
    const item = wrapper.findAll('.subtitle-item').at(-1);
    expect(item?.text()).toContain('不可用');
    expect(item?.classes()).toContain('subtitle-item--unavailable');

    await item?.trigger('click');
    expect(lastEmit(wrapper, 'retry')).toEqual(['bad']);
    expect(wrapper.emitted('select')).toBeUndefined();
  });

  it('轨道行的标记带来源与置信编码，失败的不标编码', () => {
    const wrapper = mountSheet([
      trackOf({ id: 'a', source: 'sidecar', charsetState: stateOf('gbk'), encoding: 'gbk' }),
      trackOf({ id: 'b', source: 'remote' }),
      trackOf({ id: 'c', source: 'local', format: 'ass' }),
    ], 'a', { failedIds: ['b'] });

    // 失败那条不渲染编码标记（位置被「不可用」占了），其余按「来源 · 置信编码」
    const tags = wrapper.findAll('.subtitle-item__meta').map((el) => el.text());
    expect(tags).toEqual([`同目录 · ${SUBTITLE_CHARSET_LABELS.gbk}`, '本地']);
  });
});
