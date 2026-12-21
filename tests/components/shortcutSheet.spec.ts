/**
 * 快捷键编辑面板（X4）：捕获、拦截与恢复出厂
 *
 * 识别层的口径由 `tests/unit/playerShortcuts.spec.ts` 钉过，这里只钉界面才会做错的四件事：
 * 1. **绑的是按键不是文本**——面板等一次 `keydown`，用户敲什么就是什么，没有「空格怎么打」这类二义；
 * 2. **一键两义当场拦**（撞车 / 保留键），提示要说清撞在哪一档，并且**保留捕获态**，
 *    让用户换一颗键接着试，而不是从头再点一遍；
 * 3. **Esc 是取消而不是绑定**——Esc 本身是保留键，捕获期间它必须能把用户放出来；
 * 4. **监听与捕获态成对**——离开这页还留着全局捕获，随便按颗键就去改设置，是最坏的一种 bug。
 *
 * `BottomSheet` 用最简桩：它自己那套拖拽/焦点陷阱由 `BottomSheet.spec.ts` 负责，
 * 这里全渲染只会让「第几行」变得不可靠。
 */
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';

import ShortcutSheet from '@/components/settings/ShortcutSheet.vue';
import { DEFAULT_SHORTCUTS, SHORTCUT_SLOTS, type ShortcutMap } from '@/player/keyboardActions';

const SHEET_STUB = {
  BottomSheet: { props: ['modelValue', 'title'], template: '<div class="sheet"><slot /></div>' },
};

function mountSheet(custom?: Partial<ShortcutMap>): VueWrapper {
  return mount(ShortcutSheet, {
    props: { modelValue: true, custom },
    global: { stubs: SHEET_STUB },
  });
}

function rowByText(wrapper: VueWrapper, label: string) {
  const row = wrapper.findAll('.shortcut-item').find((node) => node.find('.shortcut-item__label').text() === label);
  if (!row) throw new Error(`面板里没有「${label}」这一档`);
  return row;
}

function keyCell(wrapper: VueWrapper, label: string): string {
  return rowByText(wrapper, label).find('.shortcut-item__key').text();
}

function press(key: string): void {
  window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}

function emitsSave(wrapper: VueWrapper): ShortcutMap | undefined {
  const calls = wrapper.emitted('save');
  return calls ? (calls[calls.length - 1]![0] as ShortcutMap) : undefined;
}

// 面板的捕获监听挂在 `window` 上，不自动卸载的话上一节的捕获态会吃掉下一节的按键。
// 这笔原先由本文件自己 `enableAutoUnmount(afterEach)`，现由 `tests/setup.ts` 全局注册
// （VTU 只允许注册一次，这里再调一次会让整个文件加载失败）。

describe('ShortcutSheet · 键位捕获（X4）', () => {
  it('18 档逐档成行，出厂态念默认键位且不给自己添堵', () => {
    const wrapper = mountSheet();
    expect(wrapper.findAll('.shortcut-item')).toHaveLength(SHORTCUT_SLOTS.length);
    expect(keyCell(wrapper, '全屏')).toBe('F');
    expect(keyCell(wrapper, '亮度 +')).toBe('Shift + ↑');
    expect(keyCell(wrapper, '播放 / 暂停')).toBe('空格');
    expect(wrapper.get('.shortcut-summary').text()).toBe('当前全部为出厂键位');
    expect(wrapper.get('.shortcut-acts button').attributes('disabled')).toBeDefined();
  });

  it('稀疏表读得回自定义项数，改过的格子念新键', () => {
    const wrapper = mountSheet({ fullscreen: 'g' });
    expect(wrapper.get('.shortcut-summary').text()).toBe('已自定义 1 项');
    expect(keyCell(wrapper, '全屏')).toBe('G');
    expect(wrapper.get('.shortcut-acts button').attributes('disabled')).toBeUndefined();
  });

  it('点一行进入捕获，敲键即以整张表提交，并退出捕获', async () => {
    const wrapper = mountSheet();
    await rowByText(wrapper, '全屏').trigger('click');
    await flushPromises();
    expect(keyCell(wrapper, '全屏')).toContain('按下新键');

    press('g');
    await flushPromises();
    expect(emitsSave(wrapper)).toEqual({ ...DEFAULT_SHORTCUTS, fullscreen: 'g' });
    // 正控制：提交后回到常态显示，不是停在「按下新键…」
    expect(keyCell(wrapper, '全屏')).toBe('F');
  });

  it('撞保留键：不提交、给解释，且 Esc 只负责退出捕获', async () => {
    const wrapper = mountSheet();
    await rowByText(wrapper, '字幕').trigger('click');
    press('Escape');
    await flushPromises();
    expect(emitsSave(wrapper)).toBeUndefined();
    expect(keyCell(wrapper, '字幕')).toBe('S');
    expect(wrapper.find('.shortcut-msg').exists()).toBe(false);

    await rowByText(wrapper, '字幕').trigger('click');
    press('5');
    await flushPromises();
    expect(emitsSave(wrapper)).toBeUndefined();
    expect(wrapper.get('.shortcut-msg').text()).toContain('保留');
  });

  it('撞别的档：报出那一档的名字，捕获态留着，换一颗键就能改成', async () => {
    const wrapper = mountSheet();
    await rowByText(wrapper, '全屏').trigger('click');
    press('m');
    await flushPromises();
    const msg = wrapper.get('.shortcut-msg').text();
    expect(msg).toContain('静音 / 还原');
    expect(emitsSave(wrapper)).toBeUndefined();
    expect(keyCell(wrapper, '全屏')).toContain('按下新键');

    press('g');
    await flushPromises();
    expect(emitsSave(wrapper)).toMatchObject({ fullscreen: 'g' });
    expect(wrapper.find('.shortcut-msg').exists()).toBe(false);
  });

  it('按当前这颗键等于没改：不提交也不留提示', async () => {
    const wrapper = mountSheet();
    await rowByText(wrapper, '弹幕').trigger('click');
    press('d');
    await flushPromises();
    expect(emitsSave(wrapper)).toBeUndefined();
    expect(wrapper.find('.shortcut-msg').exists()).toBe(false);
    expect(keyCell(wrapper, '弹幕')).toBe('D');
  });

  it('恢复出厂：递整张满表，由设置层把这一格删掉', async () => {
    const wrapper = mountSheet({ fullscreen: 'g', lock: 'u' });
    await wrapper.get('.shortcut-acts button').trigger('click');
    await flushPromises();
    expect(emitsSave(wrapper)).toEqual(DEFAULT_SHORTCUTS);
  });

  it('卸载即断监听：离开设置页后按键不会再改键位', async () => {
    const wrapper = mountSheet();
    await rowByText(wrapper, '全屏').trigger('click');
    wrapper.unmount();
    press('g');
    expect(emitsSave(wrapper)).toBeUndefined();
  });
});
