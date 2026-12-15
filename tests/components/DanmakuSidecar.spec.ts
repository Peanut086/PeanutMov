/**
 * 弹幕旁听席（P-F · UI 侧）
 *
 * 这一列的全部难度都在「跟住播放时钟」：读序、锚点、窗口、以及锚点上那组操作。
 * 四条口径各自有回归风险，所以分开钉：
 * - **升序**：源站不保证到达顺序，右列自己排；抬头计数是**全量**而不是窗口行数。
 * - **锚点＝最后一条已出场**：这一秒没有新弹幕也要留住上一条高亮，否则读着读着基准就没了。
 * - **窗口化**：抽稀上限是一集 10000 条，整份进 DOM 在验收机上是白给的掉帧——
 *   行数必须封顶，且窗口跟着时钟走。
 * - **只读**：行本身是跳转按钮，锚点行另挂操作组；点锚点行不跳位，只唤回/收起操作组。
 */
import { mount, type DOMWrapper, type VueWrapper } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';

import DanmakuSidecar from '@/components/player/DanmakuSidecar.vue';
import { likeKey, type LikeBook } from '@/services/danmakuLikeService';
import type { DanmakuComment } from '@/types';

// happy-dom 没有元素级 scrollTo，而高亮行换人后组件会调它；补桩只为免噪，不判参数。
Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
  configurable: true,
  writable: true,
  value: () => {},
});

function cm(time: number, text = `第 ${time} 秒`): DanmakuComment {
  return { time, text, mode: 'scroll', color: 0xffffff };
}

function mountSidecar(comments: DanmakuComment[], currentSec: number, likes: LikeBook = {}): VueWrapper {
  return mount(DanmakuSidecar, { props: { comments, currentSec, likes } });
}

function rowsOf(wrapper: VueWrapper): DOMWrapper<Element>[] {
  return wrapper.findAll('.pl-side__i');
}

function timesOf(wrapper: VueWrapper): number[] {
  return rowsOf(wrapper).map((row) => Number(row.get('.pl-side__x').text().match(/\d+/)?.[0]));
}

describe('DanmakuSidecar · 排序与窗口', () => {
  it('乱序进来的弹幕按时间升序念，抬头是全量计数', () => {
    const wrapper = mountSidecar([cm(30), cm(10), cm(20)], 60);

    const texts = rowsOf(wrapper).map((row) => row.get('.pl-side__x').text());
    expect(texts).toEqual(['第 10 秒', '第 20 秒', '第 30 秒']);
    expect(wrapper.get('.pl-side__n').text()).toBe('3');
  });

  it('一万条只进 DOM 二十六行，锚点仍在那一窗里', () => {
    const many = Array.from({ length: 10_000 }, (_, i) => cm(i));
    const wrapper = mountSidecar(many, 5_000);

    expect(rowsOf(wrapper).length).toBeLessThanOrEqual(26);
    expect(wrapper.get('.pl-side__n').text()).toBe('10000');
    const hi = wrapper.get('.pl-side__i.is-hi .pl-side__x');
    expect(hi.text()).toBe('第 5000 秒');
  });

  it('窗口跟时钟走：时钟前移后，窗口整体后移且旧锚点出局', async () => {
    const many = Array.from({ length: 400 }, (_, i) => cm(i));
    const wrapper = mountSidecar(many, 10);
    expect(timesOf(wrapper)).toContain(10);
    const first = timesOf(wrapper)[0] as number;

    await wrapper.setProps({ currentSec: 300 });
    const late = timesOf(wrapper);
    expect(late).toContain(300);
    expect(late).not.toContain(10);
    expect(late[0] as number).toBeGreaterThan(first);
  });
});

describe('DanmakuSidecar · 锚点', () => {
  it('锚点是「最后一条已出场」：这一秒没有新弹幕也留住上一条', () => {
    const wrapper = mountSidecar([cm(5), cm(12), cm(40)], 20);

    expect(rowsOf(wrapper)).toHaveLength(3);
    expect(wrapper.get('.pl-side__i.is-hi .pl-side__x').text()).toBe('第 12 秒');
    // 操作组只挂在锚点行
    expect(wrapper.findAll('.pl-side__a')).toHaveLength(1);
  });

  it('还没到第一条：不给锚点，也不留空操作组', () => {
    const wrapper = mountSidecar([cm(50), cm(60)], 10);

    expect(wrapper.find('.pl-side__i.is-hi').exists()).toBe(false);
    expect(wrapper.findAll('.pl-side__a')).toHaveLength(0);
  });
});

describe('DanmakuSidecar · 行点击', () => {
  it('点非锚点行＝跳到那一秒', async () => {
    const wrapper = mountSidecar([cm(5), cm(12), cm(40)], 20);
    const first = rowsOf(wrapper)[0]!;

    await first.get('.pl-side__t').trigger('click');
    expect(wrapper.emitted('seek')).toEqual([[5]]);
  });

  it('点锚点行只收起/唤回操作组，不跳位', async () => {
    const wrapper = mountSidecar([cm(5), cm(12), cm(40)], 20);
    const hi = wrapper.get('.pl-side__i.is-hi');

    await hi.get('.pl-side__t').trigger('click');
    expect(wrapper.emitted('seek')).toBeUndefined();
    expect(wrapper.findAll('.pl-side__a')).toHaveLength(0);

    await wrapper.get('.pl-side__i.is-hi .pl-side__t').trigger('click');
    expect(wrapper.findAll('.pl-side__a')).toHaveLength(1);
    expect(wrapper.emitted('seek')).toBeUndefined();
  });

  it('关闭只压当前这一条，锚点换人后操作组自己回来', async () => {
    const wrapper = mountSidecar([cm(5), cm(12), cm(40)], 20);
    wrapper.get('.pl-side__a .pl-side__ab--x').trigger('click');
    await wrapper.vm.$nextTick();
    expect(wrapper.findAll('.pl-side__a')).toHaveLength(0);

    await wrapper.setProps({ currentSec: 45 });
    expect(wrapper.findAll('.pl-side__a')).toHaveLength(1);
  });
});

describe('DanmakuSidecar · 操作组', () => {
  it('四个出口各走各的：点赞/复制/定位/关闭', async () => {
    const anchor = cm(12, '名场面');
    const wrapper = mountSidecar([cm(5), anchor, cm(40)], 20);
    const buttons = wrapper.findAll('.pl-side__a .pl-side__ab');

    await buttons[0]!.trigger('click');
    expect(wrapper.emitted('like')).toEqual([[anchor]]);
    expect(wrapper.emitted('copy')).toBeUndefined();

    await buttons[1]!.trigger('click');
    expect(wrapper.emitted('copy')).toEqual([['名场面']]);

    await buttons[2]!.trigger('click');
    expect(wrapper.emitted('seek')).toEqual([[12]]);

    await buttons[3]!.trigger('click');
    expect(wrapper.findAll('.pl-side__a')).toHaveLength(0);
  });

  it('点赞读数与画面内互动同源（同一枚 likeKey）', () => {
    const anchor = cm(12, '名场面');
    const liked = mountSidecar([anchor], 20, { [likeKey(anchor)]: 3 });
    const btn = liked.get('.pl-side__ab--like');

    expect(btn.classes()).toContain('is-on');
    expect(btn.attributes('aria-pressed')).toBe('true');
    expect(btn.get('.pl-side__svg path').attributes('fill')).toBe('currentColor');
    expect(btn.get('.pl-side__mn').text()).toBe('3');

    const cold = mountSidecar([anchor], 20);
    expect(cold.get('.pl-side__ab--like').attributes('aria-pressed')).toBe('false');
    expect(cold.get('.pl-side__ab--like .pl-side__mn').text()).toBe('0');
  });

  it('行按钮的可读名带时间点，读屏不用听整段文本才知道会跳去哪', () => {
    const wrapper = mountSidecar([cm(88.5, '名场面')], 90);

    expect(wrapper.get('.pl-side__t').attributes('aria-label')).toBe('跳到 1:28：名场面');
    expect(wrapper.get('.pl-side__a .pl-side__ab:nth-child(3)').text()).toContain('定位 1:28');
  });

  it('底部三键：移回画面 / 样式 / 设置各是一个出口', async () => {
    const wrapper = mountSidecar([cm(5)], 10);
    const foot = wrapper.findAll('.pl-side__fx');

    await foot[0]!.trigger('click');
    expect(wrapper.emitted('back')).toHaveLength(1);
    await foot[1]!.trigger('click');
    expect(wrapper.emitted('open-style')).toHaveLength(1);
    await foot[2]!.trigger('click');
    expect(wrapper.emitted('open-settings')).toHaveLength(1);
    expect(wrapper.emitted('back')).toHaveLength(1);
  });
});
