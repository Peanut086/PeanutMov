/**
 * 帮助卡的键盘组跟着键位表走（X4 界面侧）
 *
 * 这张卡是对用户的**书面承诺**：卡上写「空格 = 播放」，用户改了键之后还在教空格，
 * 等于整张卡从此不可信。所以这里不测样式也不测文案措辞，只测一件事——
 * **卡上念的键位是不是当前生效的那张表**，逐行对：
 * - 出厂表下 14 行与改键前逐字一致（防止重构把说明卡自己改出一套新说法）；
 * - 改一格，只有那一行跟着变，没动的行不许被牵连；
 * - 表外两族（`0–9`、`Esc`）永远固定——它们是家族与逃生口，不进入可改表；
 * - 表是宿主递进来的（不是组件里再读一遍设置），换 props 即换内容。
 */
import { mount, type VueWrapper } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';

import GestureHelpOverlay from '@/components/player/GestureHelpOverlay.vue';
import { DEFAULT_SHORTCUTS, type ShortcutMap } from '@/player/keyboardActions';

/** 键盘组是第二个 `.pl-help__group`（第一个是手势）；行序即 `KEYBOARD_ROWS` 的书写序 */
function keyboardRows(wrapper: VueWrapper): Array<{ label: string; keys: string }> {
  const group = wrapper.findAll('.pl-help__group')[1]!;
  return group.findAll('.pl-help__list > div').map((row) => ({
    label: row.find('span').text(),
    keys: row.find('kbd').text(),
  }));
}

function keysOf(wrapper: VueWrapper): Record<string, string> {
  return Object.fromEntries(keyboardRows(wrapper).map((row) => [row.label, row.keys]));
}

function mountOverlay(props: { shortcuts?: Partial<ShortcutMap> } = {}): VueWrapper {
  return mount(GestureHelpOverlay, {
    props: {
      visible: true,
      longPressRate: 2,
      seekMaxSec: 90,
      pinchEnabled: true,
      shortcuts: props.shortcuts,
    },
  });
}

describe('GestureHelpOverlay · 键盘组（X4）', () => {
  it('不传键位表 = 出厂读法，14 行与改键前逐字一致', () => {
    const wrapper = mountOverlay();
    const rows = keyboardRows(wrapper);
    expect(rows.map((row) => row.keys)).toEqual([
      '空格',
      '← →',
      'J L',
      '↓ ↑',
      'Shift + ↓ ↑',
      'M',
      ', .',
      '0 – 9',
      'F',
      'S',
      'D',
      'E',
      'K',
      '? Esc',
    ]);
    // 正控制：行数与档位对得上，滚轮那行仍在手势组而不是冒充键
    expect(rows).toHaveLength(14);
    expect(wrapper.findAll('.pl-help__group')[0]!.text()).toContain('画面上的滚轮');
  });

  it('改一格只有那一行跟着变，没动的行原样', () => {
    const wrapper = mountOverlay({ shortcuts: { fullscreen: 'g' } });
    const keys = keysOf(wrapper);
    expect(keys['全屏']).toBe('G');
    expect(keys['字幕']).toBe('S');
    expect(keys['锁定屏幕']).toBe('K');
    expect(keys['播放 / 暂停']).toBe('空格');
  });

  it('一行里只有一半带 Shift 时逐格标修饰符（不然卡上就在教假话）', () => {
    const wrapper = mountOverlay({ shortcuts: { brightnessUp: 'b' } });
    expect(keysOf(wrapper)['亮度 − / +']).toBe('Shift + ↓ B');
    // 正控制：整行同修饰符时才提一次
    expect(keysOf(mountOverlay())['亮度 − / +']).toBe('Shift + ↓ ↑');
  });

  it('解锁档改键后卡上跟着改，锁屏时才按得开', () => {
    const wrapper = mountOverlay({ shortcuts: { lock: 'u' } });
    expect(keysOf(wrapper)['锁定屏幕']).toBe('U');
  });

  it('表外两族恒定：把别的格改花也不影响 0–9 与 Esc', () => {
    const wrapper = mountOverlay({
      shortcuts: { play: 'p', help: 'y', seekBack: 'q', seekForward: 'w' },
    });
    const keys = keysOf(wrapper);
    expect(keys['跳到百分比']).toBe('0 – 9');
    expect(keys['本帮助 / 关闭']).toBe('Y Esc');
    expect(keys['快退 / 快进']).toBe('Q W');
    expect(keys['播放 / 暂停']).toBe('P');
  });

  it('换 props 即换内容：表是宿主递进来的，组件不自己存一份', async () => {
    const wrapper = mountOverlay();
    expect(keysOf(wrapper)['全屏']).toBe('F');
    await wrapper.setProps({ shortcuts: { ...DEFAULT_SHORTCUTS, fullscreen: 'v' } });
    expect(keysOf(wrapper)['全屏']).toBe('V');
  });
});
