/**
 * 字幕面板里的「字幕工作台存档」（F03 一键挂载）组件级单测。
 *
 * 这一格要钉住的是三件容易悄悄坏掉的事：
 * 1. **不给够不着的入口**——没有本机字幕目录（Web / 旧包）时整块不出现，而不是出现一排点了报错的按钮；
 * 2. **挂载复用既有那一条通道**——发的是与「选择本地字幕文件」完全同形的 `local-file`（一个真 `File`，
 *    文件名带 `.srt`/`.vtt` 后缀），不新开挂载口；文件名取自台账的标签，因为面板与提示都拿它当人话；
 * 3. **台账实况**——按最近改动排序、封顶条数要说得出、读文件失败要说清是哪一条读不到而不是静默。
 */
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SavedSubtitleTrack, SubtitleSettings } from '@/types';
import SubtitleSheet from '@/components/player/SubtitleSheet.vue';
import { AppError } from '@/shared/errors';
import { subtitleWorkbenchService } from '@/services/subtitleWorkbenchService';

vi.mock('@/services/subtitleWorkbenchService', () => ({
  subtitleWorkbenchService: {
    canSaveLocally: vi.fn(() => true),
    listSaved: vi.fn(async () => []),
    readSavedText: vi.fn(async () => '1\n00:00:00,000 --> 00:00:01,000\n第一句\n'),
    safeFileName: vi.fn((raw: string) => raw.replace(/[\\/:*?"<>|]/g, '')),
  },
}));

const SHEET_STUB = {
  props: ['modelValue', 'title'],
  template: '<div class="sheet"><slot /></div>',
};

const SETTINGS: SubtitleSettings = {
  size: 'medium',
  color: 'white',
  background: 'black',
  offsetSec: 0,
  preferredLang: null,
};

function rowOf(overrides: Partial<SavedSubtitleTrack> = {}): SavedSubtitleTrack {
  return {
    contentHash: 'hash-1',
    revision: 1,
    provider: 'online',
    language: 'zh',
    targetLang: null,
    workKey: '',
    episodeNumber: null,
    label: '漫长的季节 S01E03',
    cueCount: 130,
    fileName: 'subtitle-workbench/hash-1.zh.srt',
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

function mountSheet(props: Record<string, unknown> = {}) {
  const push = vi.fn();
  const wrapper = mount(SubtitleSheet, {
    props: { modelValue: true, tracks: [], activeId: null, settings: SETTINGS, ...props },
    global: {
      stubs: { BottomSheet: SHEET_STUB },
      mocks: { $router: { push } },
    },
  });
  return { wrapper, push };
}

/** `watch(modelValue, { immediate: true })` 里的取数是异步的，等一轮微任务让台账落到界面 */
async function settled(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  setActivePinia(createPinia());
  vi.mocked(subtitleWorkbenchService.canSaveLocally).mockReturnValue(true);
  vi.mocked(subtitleWorkbenchService.listSaved).mockResolvedValue([]);
  vi.mocked(subtitleWorkbenchService.readSavedText).mockResolvedValue('1\n00:00:00,000 --> 00:00:01,000\n第一句\n');
});

describe('入口出现与否', () => {
  it('这台设备没有本机字幕目录时整块不出现，也不去读台账', async () => {
    vi.mocked(subtitleWorkbenchService.canSaveLocally).mockReturnValue(false);
    const { wrapper } = mountSheet();
    await settled();
    expect(wrapper.find('[data-test="workbench-archive"]').exists()).toBe(false);
    expect(subtitleWorkbenchService.listSaved).not.toHaveBeenCalled();
  });

  it('有目录但一条没存过时说「还没有」，并给出去 workbench 的入口（有片子身份时）', async () => {
    const { wrapper } = mountSheet({ localFileId: 'file-9', localTitle: '漫长的季节', localEpisode: 3 });
    await settled();
    expect(wrapper.find('[data-test="archive-empty"]').text()).toContain('还没有存好的字幕');
    expect(wrapper.find('[data-test="archive-goto-workbench"]').exists()).toBe(true);
  });

  it('不知道在放哪部片时不给深链，避免把一部空片名带过去', async () => {
    const { wrapper } = mountSheet();
    await settled();
    expect(wrapper.find('[data-test="archive-goto-workbench"]').exists()).toBe(false);
  });
});

describe('挂载那一条通道', () => {
  it('点存档行发的是 local-file，文件名取自台账标签并带原格式后缀', async () => {
    vi.mocked(subtitleWorkbenchService.listSaved).mockResolvedValue([rowOf()]);
    const { wrapper } = mountSheet();
    await settled();
    const btn = wrapper.find('[data-test="archive-mount-hash-1-zh"]');
    expect(btn.exists()).toBe(true);
    await btn.trigger('click');

    expect(subtitleWorkbenchService.readSavedText).toHaveBeenCalledWith('subtitle-workbench/hash-1.zh.srt');
    const events = wrapper.emitted('local-file');
    expect(events).toHaveLength(1);
    const [file, charset] = events![0] as [File, unknown];
    expect(charset).toBeNull();
    expect(file.name).toBe('漫长的季节 S01E03.srt');
    expect(file.size).toBeGreaterThan(0);
  });

  it('`.vtt` 存档按 vtt 后缀挂载，因为播放侧只认文件名后缀判格式', async () => {
    vi.mocked(subtitleWorkbenchService.listSaved).mockResolvedValue([
      rowOf({ fileName: 'subtitle-workbench/hash-1.zh.vtt' }),
    ]);
    const { wrapper } = mountSheet();
    await settled();
    await wrapper.find('[data-test="archive-mount-hash-1-zh"]').trigger('click');
    const [file] = wrapper.emitted('local-file')![0] as [File];
    expect(file.name.endsWith('.vtt')).toBe(true);
  });

  it('Web 端存的旧行没有 fileName：不发请求也不发事件，只当这条不能挂', async () => {
    vi.mocked(subtitleWorkbenchService.listSaved).mockResolvedValue([rowOf({ fileName: null })]);
    const { wrapper } = mountSheet();
    await settled();
    await wrapper.find('[data-test="archive-mount-hash-1-zh"]').trigger('click');
    expect(subtitleWorkbenchService.readSavedText).not.toHaveBeenCalled();
    expect(wrapper.emitted('local-file')).toBeUndefined();
  });

  it('读不到本机那份时说得出原因，不把它吞成"点了没反应"', async () => {
    vi.mocked(subtitleWorkbenchService.listSaved).mockResolvedValue([rowOf()]);
    // 用 AppError 而不是裸 Error：`toErrorShape` 会把普通 Error 泛化成「操作失败，请重试」，测不出原文有没有到界面
    vi.mocked(subtitleWorkbenchService.readSavedText).mockRejectedValue(
      new AppError('E_FILE_MISSING', '这份字幕文件已不在本机'),
    );
    const { wrapper } = mountSheet();
    await settled();
    await wrapper.find('[data-test="archive-mount-hash-1-zh"]').trigger('click');
    expect(wrapper.find('[data-test="archive-note"]').text()).toContain('这份字幕文件已不在本机');
    expect(wrapper.emitted('local-file')).toBeUndefined();
  });
});

describe('台账的界面形状', () => {
  it('按最近改动排序并封顶，超出时说「只列出最近 N 条」', async () => {
    vi.mocked(subtitleWorkbenchService.listSaved).mockResolvedValue(
      Array.from({ length: 10 }, (_, i) =>
        rowOf({ contentHash: `h${i}`, label: `第 ${i} 部`, updatedAt: i * 10 }),
      ),
    );
    const { wrapper } = mountSheet();
    await settled();
    const labels = wrapper.findAll('.subtitle-archive__label').map((el) => el.text());
    expect(labels).toHaveLength(8);
    expect(labels[0]).toBe('第 9 部');
    expect(wrapper.text()).toContain('只列出最近 8 条');
  });

  it('深链只带身份：fileId / workKey / 片名 / 集号，不带地址', async () => {
    const { wrapper, push } = mountSheet({
      localFileId: 'file-9',
      localWorkKey: 'work-3',
      localTitle: '漫长的季节',
      localEpisode: 3,
    });
    await settled();
    await wrapper.find('[data-test="archive-goto-workbench"]').trigger('click');
    expect(push).toHaveBeenCalledWith({
      name: 'subtitle-workbench',
      query: { fileId: 'file-9', workKey: 'work-3', title: '漫长的季节', episode: '3' },
    });
  });
});
