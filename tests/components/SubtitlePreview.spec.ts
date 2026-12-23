/**
 * 字幕预览组件单测（F03）
 *
 * 这个组件只有三条自己的规矩，用例就钉这三条：
 * 1. 时间码与导出同一份口径（`formatCueTimestamp`），预览对不上文件是最糟的错；
 * 2. 长列表只画前 `max` 条，并且**说明还有多少没画**——不能让用户以为整片就这几条；
 * 3. 正文按字面渲染：模型或字幕文件带回的 `<i>`、`<script>` 只会显示出来，不会被执行。
 */
import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';

import SubtitlePreview from '@/components/subtitle/SubtitlePreview.vue';
import type { SubtitleCueLike } from '@/types';

function cuesOf(n: number): SubtitleCueLike[] {
  return Array.from({ length: n }, (_, i) => ({ startSec: i * 2, endSec: i * 2 + 1.5, text: `第 ${i + 1} 句` }));
}

describe('SubtitlePreview', () => {
  it('没有字幕时给一句话，不留下空白区块', () => {
    const wrapper = mount(SubtitlePreview, { props: { cues: [] } });
    expect(wrapper.find('.wb-preview__empty').text()).toContain('还没有字幕可看');
    expect(wrapper.find('ol').exists()).toBe(false);
  });

  it('时间码口径与导出一致：秒换算成 hh:mm:ss.mmm，序号从 1 起', () => {
    const wrapper = mount(SubtitlePreview, { props: { cues: [{ startSec: 1, endSec: 2.5, text: '第一句' }] } });
    const row = wrapper.find('.wb-preview__item');
    expect(row.find('.wb-preview__no').text()).toBe('1');
    expect(row.find('.wb-preview__time').text()).toBe('00:00:01.000 → 00:00:02.500');
    expect(row.find('.wb-preview__text').text()).toBe('第一句');
  });

  it('超出上限只画前 max 条，并把剩下的条数说出来', () => {
    const wrapper = mount(SubtitlePreview, { props: { cues: cuesOf(10), max: 4 } });
    expect(wrapper.findAll('.wb-preview__item')).toHaveLength(4);
    expect(wrapper.find('.wb-preview__more').text()).toBe('仅预览前 4 条，还有 6 条在导出的文件里。');
  });

  it('没超出上限时不多说一句"仅预览"', () => {
    const wrapper = mount(SubtitlePreview, { props: { cues: cuesOf(3), max: 4 } });
    expect(wrapper.find('.wb-preview__more').exists()).toBe(false);
  });

  it('正文按字面画：标记与换行都不解释成结构', () => {
    const wrapper = mount(SubtitlePreview, {
      props: { cues: [{ startSec: 0, endSec: 1, text: '第一句\n<i>粗体</i><script>alert(1)</script>' }] },
    });
    const text = wrapper.find('.wb-preview__text');
    expect(text.text()).toContain('<i>粗体</i>');
    expect(wrapper.html()).not.toContain('<i>');
    expect(wrapper.findAll('.wb-preview__item')).toHaveLength(1);
  });
});
