/**
 * 屏蔽词表的管理面（X2）：面板里手动加词走 contains 档，点按屏蔽写入的 exact 条目
 * 要认得出（「整条」标签）、解得掉。P-J 只锁观感六项，这块在播放页上下文同样可写。
 */
import { mount, type VueWrapper } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { reactive } from 'vue';

import DanmakuSettingsSheet from '@/components/player/DanmakuSettingsSheet.vue';
import type { DanmakuBlockRule, DanmakuSettings } from '@/types';

const stub = vi.hoisted(() => ({
  updateNonBlocking: vi.fn(),
  state: { settings: {} as Record<string, unknown> },
}));

vi.mock('@/stores/settingsStore', () => ({
  useSettingsStore: () => ({
    settings: stub.state.settings,
    updateNonBlocking: stub.updateNonBlocking,
  }),
}));

/** 与生产缺省值同形（写全：滑块草稿从这些字段起步，缺字段会在渲染里炸） */
function DEFAULT_SETTINGS(): DanmakuSettings {
  return {
    enabled: true,
    fontSize: 16,
    opacity: 0.8,
    speed: 1,
    areaPercent: 50,
    merge: true,
    safeBottomPercent: 15,
    bold: false,
    strokeStyle: 'shadow',
    density: 'normal',
    filterTop: false,
    filterBottom: false,
    interactive: true,
    autoContrast: true,
    blocklist: [],
  };
}

function mountSheet(blocklist: DanmakuBlockRule[], appearanceReadOnly = false): VueWrapper {
  stub.state.settings = reactive({ danmaku: { ...DEFAULT_SETTINGS(), blocklist } });
  stub.updateNonBlocking.mockImplementation((patch: Record<string, unknown>) => {
    Object.assign(stub.state.settings, patch);
  });
  return mount(DanmakuSettingsSheet, {
    props: { open: true, appearanceReadOnly },
    global: { stubs: { BottomSheet: { template: '<div><slot /></div>' } } },
  });
}

function addButton(wrapper: VueWrapper) {
  return wrapper.findAll('button').find((btn) => btn.text() === '添加');
}

function addWord(wrapper: VueWrapper, word: string): Promise<void> {
  return wrapper.get('input[placeholder="输入要屏蔽的词"]').setValue(word).then(() => {
    addButton(wrapper)!.trigger('click');
  });
}

beforeEach(() => {
  stub.updateNonBlocking.mockReset();
});

describe('DanmakuSettingsSheet · 屏蔽词（X2）', () => {
  it('加词走 contains 档并回显「含词」标签', async () => {
    const wrapper = mountSheet([]);
    await addWord(wrapper, '广告');
    await wrapper.vm.$nextTick();

    expect(stub.updateNonBlocking).toHaveBeenCalledWith({
      danmaku: expect.objectContaining({ blocklist: [{ text: '广告', mode: 'contains' }] }),
    });
    expect(wrapper.text()).toContain('广告');
    expect(wrapper.text()).toContain('含词');
  });

  it('空词与重复词不写第二条', async () => {
    const wrapper = mountSheet([]);
    await addWord(wrapper, '   ');
    expect(stub.updateNonBlocking).not.toHaveBeenCalled();

    await addWord(wrapper, '广告');
    await addWord(wrapper, '广告');
    const calls = stub.updateNonBlocking.mock.calls.length;
    // 第二次加同词：直接清输入框，不再写设置
    expect(calls).toBe(1);
  });

  it('点按屏蔽写入的 exact 条目认得出（「整条」）、解得掉（取消屏蔽恢复）', async () => {
    const wrapper = mountSheet([{ text: '666', mode: 'exact' }]);
    expect(wrapper.text()).toContain('666');
    expect(wrapper.text()).toContain('整条');

    await wrapper.get('button[aria-label="解除屏蔽 666"]').trigger('click');
    expect(stub.updateNonBlocking).toHaveBeenCalledWith({
      danmaku: expect.objectContaining({ blocklist: [] }),
    });
    await wrapper.vm.$nextTick();
    expect(wrapper.text()).not.toContain('666');
  });

  it('只读观感（P-J）只锁滑块，屏蔽词照常可加', async () => {
    const wrapper = mountSheet([], true);
    await addWord(wrapper, '剧透');
    await wrapper.vm.$nextTick();

    expect(stub.updateNonBlocking).toHaveBeenCalledWith({
      danmaku: expect.objectContaining({ blocklist: [{ text: '剧透', mode: 'contains' }] }),
    });
    expect(wrapper.text()).toContain('剧透');
  });
});
