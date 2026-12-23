/**
 * 字幕工作台装配单测（F03）
 *
 * 服务层整体替身，这一层只钉界面自己该守的规矩：
 * 1. **送去翻译的是源字幕，不是修正后的字幕**——指纹含时间码，拿平移过的表去译，
 *    用户挪一次 0.1 秒就把整集译文作废了；
 * 2. **译文只贴正文，时间码始终来自源**：改平移/缩放后译文要跟着走，且不能串到别的时间上；
 * 3. **三条来源各有各的下一句话**：没配字幕源要当场说，载入失败要说人话，
 *    没带片子进来时不能说"这个目录没有字幕"；
 * 4. **Web 端说实话**：没有本机目录时「存到本机」是禁用的并写明原因，导出那两条照常可用；
 * 5. **换来源即重来**：上一份的译文、平移、双语开关都不能跟到新字幕上面。
 */
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  query: {} as Record<string, string>,
  load: vi.fn(),
  updateSubtitleProvider: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  loadFromLocalFile: vi.fn(),
  loadFromSidecar: vi.fn(),
  loadFromOnlineHit: vi.fn(),
  canSaveLocally: vi.fn(),
  listSaved: vi.fn(),
  saveTrack: vi.fn(),
  deleteSaved: vi.fn(),
  exportSubtitle: vi.fn(),
  searchOnlineSubtitles: vi.fn(),
  listSidecarsForVideo: vi.fn(),
  listSidecarsForFile: vi.fn(),
  translateCues: vi.fn(),
  peekTranslateCache: vi.fn(),
  clearTranslationCache: vi.fn(),
}));

vi.mock('vue-router', () => ({
  useRoute: () => ({ params: {}, query: h.query }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
}));
vi.mock('@/stores/settingsStore', () => ({
  useSettingsStore: () => ({
    load: h.load,
    updateSubtitleProvider: h.updateSubtitleProvider,
    subtitleProvider: { enabled: true, baseUrl: '', language: null },
    player: { subtitle: { preferredLang: 'zh' } },
  }),
}));
vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ success: h.toastSuccess, error: h.toastError, info: vi.fn(), action: vi.fn() }),
}));
vi.mock('@/services/subtitleWorkbenchService', () => ({
  loadFromLocalFile: h.loadFromLocalFile,
  loadFromSidecar: h.loadFromSidecar,
  loadFromOnlineHit: h.loadFromOnlineHit,
  canSaveLocally: h.canSaveLocally,
  listSaved: h.listSaved,
  saveTrack: h.saveTrack,
  deleteSaved: h.deleteSaved,
  exportSubtitle: h.exportSubtitle,
}));
vi.mock('@/services/subtitleProviderService', () => ({ searchOnlineSubtitles: h.searchOnlineSubtitles }));
vi.mock('@/services/localSubtitleService', () => ({
  listSidecarsForVideo: h.listSidecarsForVideo,
  listSidecarsForFile: h.listSidecarsForFile,
}));
vi.mock('@/services/aiSubtitleService', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/services/aiSubtitleService');
  return {
    SUBTITLE_LANG_NAMES: actual.SUBTITLE_LANG_NAMES,
    translateCues: h.translateCues,
    peekTranslateCache: h.peekTranslateCache,
    aiSubtitleService: { clearTranslationCache: h.clearTranslationCache },
  };
});

import SubtitleWorkbenchView from '@/views/SubtitleWorkbenchView.vue';
import ToggleSwitch from '@/components/common/ToggleSwitch.vue';
import { AppError } from '@/shared/errors';
import type { WorkbenchSource } from '@/services/subtitleWorkbenchService';
import type { LocalSubtitleCandidate } from '@/services/localSubtitleService';

function sourceOf(over: Partial<WorkbenchSource> = {}): WorkbenchSource {
  return {
    cues: [
      { startSec: 1, endSec: 2.5, text: '第一句' },
      { startSec: 4, endSec: 6, text: '第二句' },
    ],
    format: 'srt',
    charset: 'utf-8',
    confident: true,
    styleLost: false,
    label: '漫长的季节 S01E03',
    provider: 'local',
    sourceBindingKey: null,
    dropped: { nonFinite: 0, empty: 0, inverted: 0 },
    fingerprint: 'hash-src',
    ...over,
  };
}

function candidateOf(fileId: string, name: string, over: Partial<LocalSubtitleCandidate> = {}): LocalSubtitleCandidate {
  return {
    fileId,
    rootId: 'root-1',
    relativePath: `剧集/${name}`,
    documentId: null,
    name,
    format: 'srt',
    langHint: 'zh',
    size: 1024,
    revision: 2,
    exactStem: false,
    tooLarge: false,
    ...over,
  };
}

const hit = {
  refId: 'a1',
  title: '影片',
  season: 1,
  episode: 3,
  language: 'zh',
  format: 'srt' as const,
  url: 'https://subs.test/a.srt',
  note: null,
};

const savedRow = {
  contentHash: 'hash-1',
  revision: 1,
  provider: 'ai' as const,
  language: 'en',
  targetLang: 'en',
  workKey: '',
  episodeNumber: 3,
  label: '漫长的季节 S01E03',
  cueCount: 2,
  fileName: 'subtitle-workbench/hash-1.en.srt',
  createdAt: Date.now() - 60_000,
  updatedAt: Date.now() - 60_000,
};

async function mountView(): Promise<VueWrapper> {
  const wrapper = mount(SubtitleWorkbenchView, {
    global: {
      stubs: {
        AppHeader: { template: '<div class="header"><slot name="actions" /></div>' },
        // 弹层按 modelValue 才渲染内容：这样"取回后是否真关了"能从 DOM 看出来，而不是只信那个 ref
        BottomSheet: {
          props: ['modelValue', 'title'],
          template: '<div class="sheet" :data-title="title"><template v-if="modelValue"><slot /></template></div>',
        },
      },
    },
  });
  await flushPromises();
  return wrapper;
}

async function loadLocalFile(wrapper: VueWrapper, file = new File(['x'], 'movie.zh.srt')): Promise<void> {
  const input = wrapper.find('[data-test="pick-file"]');
  Object.defineProperty(input.element, 'files', { value: [file], configurable: true });
  await input.trigger('change');
  await flushPromises();
}

/** 走到"已载入一份源字幕"的状态，后面的用例都在这个形状上做 */
async function mountedWithSource(over: Partial<WorkbenchSource> = {}): Promise<VueWrapper> {
  h.loadFromLocalFile.mockResolvedValue(sourceOf(over));
  const wrapper = await mountView();
  await loadLocalFile(wrapper);
  return wrapper;
}

function previewRows(wrapper: VueWrapper) {
  return wrapper.findAll('.wb-preview__item');
}

beforeEach(() => {
  vi.clearAllMocks();
  h.query = {};
  h.canSaveLocally.mockReturnValue(true);
  h.listSaved.mockResolvedValue([]);
  h.peekTranslateCache.mockResolvedValue(0);
  h.clearTranslationCache.mockResolvedValue(undefined);
  h.updateSubtitleProvider.mockResolvedValue(undefined);
  h.listSidecarsForVideo.mockResolvedValue([]);
  h.listSidecarsForFile.mockResolvedValue([]);
  h.searchOnlineSubtitles.mockResolvedValue({ hits: [hit], dropped: 0, message: null });
  h.exportSubtitle.mockResolvedValue({ ok: true, message: '已交给系统分享面板' });
  h.saveTrack.mockResolvedValue({ ok: true, row: savedRow, message: '已存到本机字幕目录' });
  h.deleteSaved.mockResolvedValue({ ok: true, message: '已从台账移除' });
});

describe('载入三条路', () => {
  it('手选文件即进工作台：条数、编码结论、预览都到位', async () => {
    const wrapper = await mountedWithSource();
    expect(h.loadFromLocalFile).toHaveBeenCalledOnce();
    expect(wrapper.find('[data-test="cue-count"]').text()).toContain('共 2 条');
    expect(wrapper.find('[data-test="encode-note"]').text()).toContain('SRT · UTF-8');
    expect(previewRows(wrapper)).toHaveLength(2);
    expect(wrapper.text()).toContain('第一句');
  });

  it('清洗掉的条数要报出来，不静默少几行', async () => {
    const wrapper = await mountedWithSource({ dropped: { nonFinite: 1, empty: 2, inverted: 0 } });
    const note = wrapper.find('[data-test="cue-count"]').text();
    expect(note).toContain('1 条时间码不合法');
    expect(note).toContain('2 条正文是空的');
  });

  it('编码没把握与 ASS 降级各说一句，且不是报错色', async () => {
    const wrapper = await mountedWithSource({ format: 'ass', confident: false, styleLost: true });
    const note = wrapper.find('[data-test="encode-note"]');
    expect(note.text()).toContain('编码没把握');
    expect(note.text()).toContain('样式还原不了');
    expect(note.classes()).not.toContain('wb-note--danger');
  });

  it('读不出来的那份说人话，不留下半截字幕', async () => {
    h.loadFromLocalFile.mockRejectedValue(new AppError('E_LOCAL_CORRUPT', '读不出正文，可能是编码不对——可以指定编码再试一次'));
    const wrapper = await mountView();
    await loadLocalFile(wrapper);
    expect(wrapper.find('[data-test="source-note"]').text()).toContain('可能是编码不对');
    expect(wrapper.find('[data-test="cue-count"]').exists()).toBe(false);
  });

  it('带 ?rootId=&fileId= 进来才列同目录字幕，点载入走侧车那一路', async () => {
    h.query = { rootId: 'root-1', fileId: 'video-9' };
    h.listSidecarsForVideo.mockResolvedValue([candidateOf('sub-1', 'movie.zh.srt')]);
    h.loadFromSidecar.mockResolvedValue(sourceOf({ sourceBindingKey: 'sidecar:sub-1', provider: 'local' }));
    const wrapper = await mountView();
    await flushPromises();
    expect(h.listSidecarsForVideo).toHaveBeenCalledWith('root-1', 'video-9');
    await wrapper.find('[data-test="open-sidecars"]').trigger('click');
    expect(wrapper.text()).toContain('movie.zh.srt');
    await wrapper.find('[data-test="sidecar-load"]').trigger('click');
    await flushPromises();
    expect(h.loadFromSidecar).toHaveBeenCalledWith(expect.objectContaining({ fileId: 'sub-1' }));
    expect(wrapper.find('[data-test="cue-count"]').exists()).toBe(true);
  });

  it('只带 ?fileId= 进来也列侧车：归属根由服务层反查，界面不必自己带 rootId', async () => {
    h.query = { fileId: 'video-9' };
    h.listSidecarsForFile.mockResolvedValue([candidateOf('sub-7', 'movie.zh.srt')]);
    const wrapper = await mountView();
    await flushPromises();
    expect(h.listSidecarsForFile).toHaveBeenCalledWith('video-9');
    expect(h.listSidecarsForVideo).not.toHaveBeenCalled();
    await wrapper.find('[data-test="open-sidecars"]').trigger('click');
    expect(wrapper.text()).toContain('movie.zh.srt');
  });

  it('带片子进来但目录里没配得上时说「这个目录里没有」，不退回「没带片子」那句', async () => {
    h.query = { fileId: 'video-9' };
    const wrapper = await mountView();
    await flushPromises();
    await wrapper.find('[data-test="open-sidecars"]').trigger('click');
    expect(wrapper.find('[data-test="sidecar-scoped-empty"]').text()).toContain('没有配得上的字幕');
    expect(wrapper.find('[data-test="sidecar-empty"]').exists()).toBe(false);
  });

  it('没带片子进来说的是"这页没带片子"，不谎报那个目录没有字幕', async () => {
    const wrapper = await mountView();
    await wrapper.find('[data-test="open-sidecars"]').trigger('click');
    expect(wrapper.find('[data-test="sidecar-empty"]').text()).toContain('没有从片库带片子进来');
    expect(h.listSidecarsForVideo).not.toHaveBeenCalled();
  });
});

describe('字幕源与在线搜索', () => {
  it('没配地址时打开弹层就提示，不等用户点一次搜索才撞出来', async () => {
    const wrapper = await mountView();
    await wrapper.find('[data-test="open-search"]').trigger('click');
    expect(wrapper.find('[data-test="search-note"]').text()).toContain('还没配置字幕源');
  });

  it('搜索把季/集与丢弃数带上界面，命中按 provider 原样列出', async () => {
    h.searchOnlineSubtitles.mockResolvedValue({ hits: [hit], dropped: 3, message: '只列出前面这些' });
    const wrapper = await mountView();
    await wrapper.find('[data-test="open-search"]').trigger('click');
    await wrapper.find('[data-test="query-title"]').setValue('漫长的季节');
    await wrapper.find('[data-test="query-season"]').setValue('1');
    await wrapper.find('[data-test="query-episode"]').setValue('3');
    await wrapper.find('[data-test="run-search"]').trigger('click');
    await flushPromises();
    expect(h.searchOnlineSubtitles).toHaveBeenCalledWith(
      { title: '漫长的季节', season: 1, episode: 3 },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    const note = wrapper.find('[data-test="search-note"]').text();
    expect(note).toContain('只列出前面这些');
    expect(note).toContain('另有 3 条字段不全');
    expect(wrapper.text()).toContain('S1E3');
  });

  it('点「取回」才发第二次请求，取回成功后关弹层并进预览', async () => {
    h.loadFromOnlineHit.mockResolvedValue(sourceOf({ provider: 'online', label: '影片' }));
    const wrapper = await mountView();
    await wrapper.find('[data-test="open-search"]').trigger('click');
    await wrapper.find('[data-test="run-search"]').trigger('click');
    await flushPromises();
    await wrapper.find('[data-test="hit-load"]').trigger('click');
    await flushPromises();
    expect(h.loadFromOnlineHit).toHaveBeenCalledWith(hit);
    expect(wrapper.find('[data-test="hit-load"]').exists()).toBe(false);
    expect(previewRows(wrapper)).toHaveLength(2);
  });

  it('保存字幕源：空的语言码归 null，界面不替用户编一个', async () => {
    const wrapper = await mountView();
    await wrapper.find('[data-test="open-provider"]').trigger('click');
    await wrapper.find('[data-test="provider-url"]').setValue('https://subs.test/api');
    await wrapper.find('[data-test="provider-save"]').trigger('click');
    await flushPromises();
    expect(h.updateSubtitleProvider).toHaveBeenCalledWith({ baseUrl: 'https://subs.test/api', language: null });
    expect(h.toastSuccess).toHaveBeenCalled();
  });
});

describe('时间轴修正', () => {
  it('平移只动时间码，正文与条数不变', async () => {
    const wrapper = await mountedWithSource();
    await wrapper.find('[data-test="shift-plus-1"]').trigger('click');
    expect(wrapper.find('[data-test="shift-readout"]').text()).toContain('1.0');
    const first = previewRows(wrapper)[0].text();
    expect(first).toContain('00:00:02.000');
    expect(first).toContain('第一句');
    expect(wrapper.find('[data-test="cue-count"]').text()).toContain('共 2 条');
  });

  it('帧率换算按比例压时间，23.976→25 取 0.959', async () => {
    const wrapper = await mountedWithSource();
    await wrapper.find('[data-test="scale-23976"]').trigger('click');
    expect(previewRows(wrapper)[0].text()).toContain('00:00:00.959');
  });

  it('导出送的是修正后的字幕，不是源文件那份', async () => {
    const wrapper = await mountedWithSource();
    await wrapper.find('[data-test="shift-plus-1"]').trigger('click');
    await wrapper.find('[data-test="export-srt"]').trigger('click');
    await flushPromises();
    const [cues, input] = h.exportSubtitle.mock.calls[0];
    expect(cues.map((row: { startSec: number }) => row.startSec)).toEqual([2, 5]);
    expect(input).toMatchObject({ format: 'srt', label: '漫长的季节 S01E03' });
  });
});

describe('翻译', () => {
  /** 译完回一份逐位对齐的结果（前缀 `译` 便于断言对位没错） */
  function translated(outOver: Record<string, unknown> = {}) {
    h.loadFromLocalFile.mockResolvedValue(sourceOf());
    return {
      ok: true,
      cues: sourceOf().cues.map((cue) => ({ ...cue, text: `译·${cue.text}` })),
      sourceLang: null,
      targetLang: 'en',
      passthrough: 0,
      progress: { totalChunks: 1, doneChunks: 1, failedChunks: 0, cachedChunks: 0, cueCount: 2 },
      message: null,
      ...outOver,
    };
  }

  it('送去翻译的是源字幕：平移过后时间码仍是原来那份', async () => {
    const wrapper = await mountedWithSource();
    h.translateCues.mockResolvedValue(translated());
    await wrapper.find('[data-test="shift-plus-1"]').trigger('click');
    await wrapper.find('[data-test="translate"]').trigger('click');
    await flushPromises();
    const sent = h.translateCues.mock.calls[0][0];
    expect(sent.map((row: { startSec: number }) => row.startSec)).toEqual([1, 4]);
  });

  it('译文只换正文：平移 +1s 之后，译文跟着新时间码走', async () => {
    const wrapper = await mountedWithSource();
    h.translateCues.mockResolvedValue(translated());
    await wrapper.find('[data-test="translate"]').trigger('click');
    await flushPromises();
    await wrapper.find('[data-test="shift-plus-1"]').trigger('click');
    const first = previewRows(wrapper)[0].text();
    expect(first).toContain('译·第一句');
    expect(first).toContain('00:00:02.000');
  });

  it('双语并列开启时一行两句，源在上、译文在下', async () => {
    const wrapper = await mountedWithSource();
    h.translateCues.mockResolvedValue(translated());
    await wrapper.find('[data-test="translate"]').trigger('click');
    await flushPromises();
    await wrapper.findComponent(ToggleSwitch).vm.$emit('update:model-value', true);
    const text = previewRows(wrapper)[0].find('.wb-preview__text').text();
    expect(text).toBe('第一句\n译·第一句');
  });

  it('模型没回的那几条沿用原文，不填空行也不谎报成译文', async () => {
    const wrapper = await mountedWithSource();
    h.translateCues.mockResolvedValue(
      translated({
        ok: false,
        cues: [sourceOf().cues[0], { ...sourceOf().cues[1], text: '译·第二句' }],
        passthrough: 1,
        message: '1 块没译出来，其余已留在本机',
      }),
    );
    await wrapper.find('[data-test="translate"]').trigger('click');
    await flushPromises();
    const rows = previewRows(wrapper);
    expect(rows[0].text()).toContain('第一句');
    expect(rows[0].text()).not.toContain('译·');
    expect(rows[1].text()).toContain('译·第二句');
    expect(wrapper.text()).toContain('已译出 1 条，其余沿用原文');
    expect(wrapper.text()).toContain('1 块没译出来');
  });

  it('在飞时只有取消这条路，进度按块报；取消后按钮回位', async () => {
    let release: (value: unknown) => void = () => undefined;
    let report: ((p: unknown) => void) | undefined;
    h.translateCues.mockImplementation((_cues: unknown, opts: { onProgress: (p: unknown) => void }) => {
      report = opts.onProgress;
      return new Promise((resolve) => (release = resolve));
    });
    const wrapper = await mountedWithSource();
    await wrapper.find('[data-test="translate"]').trigger('click');
    expect(wrapper.find('[data-test="cancel-translate"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="translate"]').attributes('disabled')).toBeDefined();
    report?.({ totalChunks: 3, doneChunks: 1, failedChunks: 0, cachedChunks: 1, cueCount: 180 });
    await flushPromises();
    expect(wrapper.text()).toContain('1/3 块（其中 1 块来自本机缓存）');
    release(translated({ progress: { totalChunks: 3, doneChunks: 1, failedChunks: 0, cachedChunks: 1, cueCount: 180 } }));
    await flushPromises();
    expect(wrapper.find('[data-test="cancel-translate"]').exists()).toBe(false);
  });

  it('重译先清这一份这一语言的缓存，再跑一轮', async () => {
    const wrapper = await mountedWithSource();
    h.translateCues.mockResolvedValue(translated());
    await wrapper.find('[data-test="retranslate"]').trigger('click');
    await flushPromises();
    expect(h.clearTranslationCache).toHaveBeenCalledWith(expect.any(Array), 'en');
    expect(h.translateCues).toHaveBeenCalledOnce();
  });

  it('本机已有半成品时按钮改字为「继续翻译」，并说明只补没译的', async () => {
    h.peekTranslateCache.mockResolvedValue(60);
    const wrapper = await mountedWithSource();
    expect(wrapper.find('[data-test="translate"]').text()).toBe('继续翻译');
    expect(wrapper.text()).toContain('本机已有 60 条译文');
    expect(h.peekTranslateCache).toHaveBeenCalledWith(expect.any(Array), 'en');
  });

  it('超过单次上限那句照原样念出来，界面不写"翻译失败"', async () => {
    const wrapper = await mountedWithSource();
    h.translateCues.mockResolvedValue(translated({ ok: false, message: '这份字幕有 4200 条，超过单次上限 4000 条，没有开跑' }));
    await wrapper.find('[data-test="translate"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="translate-note"]').text()).toContain('超过单次上限 4000 条');
    expect(wrapper.text()).not.toContain('翻译失败');
  });

  it('离开页面时断掉在飞的那一轮', async () => {
    let captured: AbortSignal | undefined;
    h.translateCues.mockImplementation((_cues: unknown, opts: { signal: AbortSignal }) => {
      captured = opts.signal;
      return new Promise(() => undefined);
    });
    const wrapper = await mountedWithSource();
    await wrapper.find('[data-test="translate"]').trigger('click');
    wrapper.unmount();
    expect(captured?.aborted).toBe(true);
  });
});

describe('换来源即重来', () => {
  it('上一份的译文、平移与双语开关都不跟过来', async () => {
    const wrapper = await mountedWithSource();
    h.translateCues.mockResolvedValue(translatedOf('译·'));
    await wrapper.find('[data-test="translate"]').trigger('click');
    await flushPromises();
    await wrapper.find('[data-test="shift-plus-1"]').trigger('click');

    h.loadFromLocalFile.mockResolvedValue(
      sourceOf({ cues: [{ startSec: 10, endSec: 11, text: '另一部的句子' }], fingerprint: 'hash-other' }),
    );
    await loadLocalFile(wrapper, new File(['y'], 'other.en.srt'));
    expect(wrapper.find('[data-test="shift-readout"]').text()).toContain('0.0');
    expect(wrapper.find('[data-test="bilingual-row"]').exists()).toBe(false);
    expect(previewRows(wrapper)[0].text()).toContain('另一部的句子');
    expect(wrapper.text()).not.toContain('译·');
  });
});

describe('出口与台账', () => {
  it('Web 端没有本机目录：存本机禁用并写明原因，导出照常可用', async () => {
    h.canSaveLocally.mockReturnValue(false);
    const wrapper = await mountedWithSource();
    const save = wrapper.find('[data-test="save"]');
    expect(save.attributes('disabled')).toBeDefined();
    expect(wrapper.text()).toContain('Web 端只能导出文件');
    await wrapper.find('[data-test="export-vtt"]').trigger('click');
    await flushPromises();
    expect(h.exportSubtitle).toHaveBeenCalledOnce();
    expect(wrapper.find('[data-test="notice"]').text()).toContain('已交给系统分享面板');
  });

  it('存本机送的是当前工作的那份 cue，并按目标语言记账', async () => {
    const wrapper = await mountedWithSource();
    h.translateCues.mockResolvedValue(translatedOf('译·'));
    await wrapper.find('[data-test="translate"]').trigger('click');
    await flushPromises();
    await wrapper.find('[data-test="save"]').trigger('click');
    await flushPromises();
    const input = h.saveTrack.mock.calls[0][0];
    expect(input.cues.map((row: { text: string }) => row.text)).toEqual(['译·第一句', '译·第二句']);
    expect(input).toMatchObject({ language: 'en', targetLang: 'en', provider: 'ai', label: '漫长的季节 S01E03' });
    expect(wrapper.find('[data-test="notice"]').text()).toContain('已存到本机字幕目录');
  });

  it('没译过时按源字幕的语言与来源记账，不冒充 AI 产物', async () => {
    const wrapper = await mountedWithSource({ provider: 'online' });
    await wrapper.find('[data-test="track-lang"]').setValue('zh');
    await wrapper.find('[data-test="save"]').trigger('click');
    await flushPromises();
    expect(h.saveTrack.mock.calls[0][0]).toMatchObject({ language: 'zh', targetLang: null, provider: 'online' });
  });

  it('台账列出存过的每一版，删除后同轮刷新列表并把回话留在台账那格', async () => {
    h.listSaved.mockResolvedValue([savedRow]);
    const wrapper = await mountView();
    await flushPromises();
    expect(wrapper.find('[data-test="ledger-row"]').text()).toContain('漫长的季节 S01E03');
    expect(wrapper.find('[data-test="ledger-row"]').text()).toContain('AI 翻译');
    await wrapper.find('[data-test="ledger-delete"]').trigger('click');
    await flushPromises();
    expect(h.deleteSaved).toHaveBeenCalledWith('hash-1', 'en');
    expect(wrapper.find('[data-test="ledger-notice"]').text()).toContain('已从台账移除');
    expect(h.listSaved).toHaveBeenCalledTimes(2);
  });

  it('删除失败时那句失败话留在台账旁边，列表不假装少了一行', async () => {
    h.listSaved.mockResolvedValue([savedRow]);
    h.deleteSaved.mockResolvedValue({ ok: false, message: '台账里没有这一条' });
    const wrapper = await mountView();
    await flushPromises();
    await wrapper.find('[data-test="ledger-delete"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="ledger-notice"]').text()).toContain('台账里没有这一条');
    expect(wrapper.findAll('[data-test="ledger-row"]')).toHaveLength(1);
  });
});

/** 与 `translated()` 同形状，但前缀可指定（用于断言"没跟过来"这类跨来源判断） */
function translatedOf(prefix: string) {
  return {
    ok: true,
    cues: sourceOf().cues.map((cue) => ({ ...cue, text: `${prefix}${cue.text}` })),
    sourceLang: null,
    targetLang: 'en',
    passthrough: 0,
    progress: { totalChunks: 1, doneChunks: 1, failedChunks: 0, cachedChunks: 0, cueCount: 2 },
    message: null,
  };
}
