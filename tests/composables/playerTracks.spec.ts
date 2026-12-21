/**
 * B3 第三批①：`usePlayerTracks` 搬出来的音轨 / 字幕轨口径
 *
 * 拆出来必须自己站得住的四条：
 * 1. **订阅只挂一次**：控制器在 `onMounted` 里才创建，`bindEmbeddedTracks` 会被起播链路重复
 *    调用（本地一次、在线一次），靠 `detachTrackSubscription` 防重挂；卸载必须断开，否则回调
 *    闭包把整页留着；
 * 2. **偏好每轮加载应用一次**：`trackPrefsAppliedFor` 是闸门，同一份轨道快照内用户手动切完轨后，
 *    任何轨道回报都不能再拿旧偏好把他打回去；引擎把快照重置回 `loaded: false`（切集、换线都会）
 *    即重新武装，否则实例级音轨覆盖随新实例丢失后再也不会下发。收口按域各记一次，半截快照
 *    （只填了字幕列表或两条列表都空）与「新引擎已推轨道但尚未晋升」的空窗快照都只算让路；
 * 3. **入口按引擎分流只有一份**：原生开内嵌轨菜单并顺带刷新，WebView 开外挂面板；
 *    `toggleSubtitle` 的「没得切就打开面板」因此不必再判一次引擎；
 * 4. **切轨失败不改偏好**：控制器抛错（旧安装包无此能力）只提示，不把失败的选择写进
 *    settings / localStorage。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { defineComponent, h, ref, type Ref } from 'vue';

const stub = vi.hoisted(() => ({ info: vi.fn() }));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ info: stub.info, success: vi.fn(), error: vi.fn(), action: vi.fn() }),
}));

import { usePlayerTracks, type PlayerTracks } from '@/composables/usePlayerTracks';
import {
  emptyEmbeddedTracks,
  type EmbeddedAudioTrack,
  type EmbeddedTextTrack,
  type EmbeddedTrackState,
  type PlayerController,
} from '@/player/PlayerController';
import type { SubtitleTrack } from '@/types';
import { usePlayerStore } from '@/stores/playerStore';

const AUDIO_KEY = 'peanutmov.player.audio-language';
/** `toErrorShape(err, 'E_NOT_IMPLEMENTED').message` 的口径：抛的是登记文案，不是原始 message */
const NOT_IMPLEMENTED = '该源不支持此操作';

function text(id: number, label: string, language: string | null): EmbeddedTextTrack {
  return { id, label, language, mimeType: null };
}

function audio(id: number, label: string, language: string | null): EmbeddedAudioTrack {
  return { id, label, language, mimeType: null, channels: null };
}

function loadedText(): EmbeddedTrackState {
  return { ...emptyEmbeddedTracks(), loaded: true, text: [text(1, '中文', 'zh')] };
}

interface Harness {
  tracks: PlayerTracks;
  ctl: {
    getEmbeddedTracks: ReturnType<typeof vi.fn>;
    onEmbeddedTracksChange: ReturnType<typeof vi.fn>;
    refreshEmbeddedTracks: ReturnType<typeof vi.fn>;
    setEmbeddedSubtitleTrack: ReturnType<typeof vi.fn>;
    setAudioTrack: ReturnType<typeof vi.fn>;
    canSwitchEmbeddedTracks: ReturnType<typeof vi.fn>;
    detach: ReturnType<typeof vi.fn>;
  };
  engineIsNative: Ref<boolean>;
  /** 控制器里的引擎是否已晋升（#59：loading 引擎已推轨道但尚未晋升时为 false） */
  engineReady: Ref<boolean>;
  episodeId: Ref<string | null>;
  preferredLang: Ref<string | null>;
  setPref: ReturnType<typeof vi.fn>;
  selectExternal: ReturnType<typeof vi.fn>;
  subtitleOpen: Ref<boolean>;
  subtitleTrackOpen: Ref<boolean>;
  audioTrackOpen: Ref<boolean>;
  /** 触发一次控制器回报（等价于 Java 侧 onTracksChanged） */
  emit: (state: EmbeddedTrackState) => void;
  unmount: () => void;
}

const mounted: ReturnType<typeof mount>[] = [];

function setup(opts: { initial?: EmbeddedTrackState; withController?: boolean } = {}): Harness {
  const initial = opts.initial ?? emptyEmbeddedTracks();
  const engineReady = ref(true);
  const ctl = {
    getEmbeddedTracks: vi.fn(() => initial),
    onEmbeddedTracksChange: vi.fn(),
    refreshEmbeddedTracks: vi.fn(async () => undefined),
    setEmbeddedSubtitleTrack: vi.fn(async () => undefined),
    setAudioTrack: vi.fn(async () => undefined),
    canSwitchEmbeddedTracks: vi.fn(() => engineReady.value),
    detach: vi.fn(),
  };
  let emitCb: ((state: EmbeddedTrackState) => void) | null = null;
  ctl.onEmbeddedTracksChange.mockImplementation((cb: (state: EmbeddedTrackState) => void) => {
    emitCb = cb;
    return ctl.detach;
  });
  const engineIsNative = ref(true);
  const episodeId = ref<string | null>('e1');
  const preferredLang = ref<string | null>(null);
  const setPref = vi.fn();
  const selectExternal = vi.fn(async () => undefined);
  const subtitleOpen = ref(false);
  const subtitleTrackOpen = ref(false);
  const audioTrackOpen = ref(false);
  const hasController = opts.withController !== false;
  let tracks!: PlayerTracks;
  const wrapper = mount(
    defineComponent({
      setup() {
        tracks = usePlayerTracks({
          controller: () => (hasController ? (ctl as unknown as PlayerController) : null),
          engineIsNative: () => engineIsNative.value,
          mediaId: () => 'm1',
          episodeId: () => episodeId.value,
          subtitlePreferredLang: () => preferredLang.value,
          setSubtitlePreferredLang: setPref,
          selectExternalSubtitle: selectExternal,
          subtitleOpen,
          subtitleTrackOpen,
          audioTrackOpen,
        });
        return () => h('div');
      },
    }),
  );
  mounted.push(wrapper);
  return {
    tracks,
    ctl,
    engineIsNative,
    engineReady,
    episodeId,
    preferredLang,
    setPref,
    selectExternal,
    subtitleOpen,
    subtitleTrackOpen,
    audioTrackOpen,
    emit: (state) => emitCb?.(state),
    unmount: () => wrapper.unmount(),
  };
}

beforeEach(() => {
  setActivePinia(createPinia());
  stub.info.mockReset();
  globalThis.localStorage.clear();
});

afterEach(() => {
  while (mounted.length > 0) mounted.pop()?.unmount();
});

describe('usePlayerTracks · 订阅生命周期', () => {
  it('控制器还没建好时不挂订阅（起播前的入口点击不能炸）', () => {
    const h = setup({ withController: false });
    h.tracks.bindEmbeddedTracks();
    expect(h.ctl.onEmbeddedTracksChange).not.toHaveBeenCalled();
    h.tracks.openSubtitlePanel();
    h.tracks.openExternalSubtitleSheet();
    expect(h.subtitleTrackOpen.value).toBe(true);
  });

  it('镜像当前状态并只订阅一次（重复绑定不会让两份回调来回写）', () => {
    const state = loadedText();
    const h = setup({ initial: state });
    h.tracks.bindEmbeddedTracks();
    h.tracks.bindEmbeddedTracks();
    expect(h.ctl.onEmbeddedTracksChange).toHaveBeenCalledTimes(1);
    expect(h.tracks.embeddedTracks.value.text).toHaveLength(1);
    h.emit({ ...state, audio: [audio(9, '英语 2.0', 'en')] });
    expect(h.tracks.embeddedTracks.value.audio).toHaveLength(1);
  });

  it('只有 loaded 的回报才解除加载态与错误态', () => {
    const h = setup();
    h.tracks.bindEmbeddedTracks();
    h.tracks.tracksLoading.value = true;
    h.tracks.tracksError.value = NOT_IMPLEMENTED;
    h.emit(emptyEmbeddedTracks());
    expect(h.tracks.tracksLoading.value).toBe(true);
    expect(h.tracks.tracksError.value).toBe(NOT_IMPLEMENTED);
    h.emit({ ...emptyEmbeddedTracks(), loaded: true });
    expect(h.tracks.tracksLoading.value).toBe(false);
    expect(h.tracks.tracksError.value).toBeNull();
  });

  it('卸载时断开订阅', () => {
    const h = setup();
    h.tracks.bindEmbeddedTracks();
    h.unmount();
    expect(h.ctl.detach).toHaveBeenCalledTimes(1);
  });
});

describe('usePlayerTracks · 偏好套用时机', () => {
  it('字幕偏好命中语言码时应用一次，同集后续回报不再覆盖用户手选', async () => {
    const h = setup();
    h.preferredLang.value = 'zh';
    h.tracks.bindEmbeddedTracks();
    h.emit(loadedText());
    await flushPromises();
    expect(h.ctl.setEmbeddedSubtitleTrack).toHaveBeenCalledTimes(1);
    expect(h.ctl.setEmbeddedSubtitleTrack).toHaveBeenCalledWith(1);
    h.emit({ ...loadedText(), activeTextId: null, audio: [audio(2, '国语', 'zh')] });
    await flushPromises();
    expect(h.ctl.setEmbeddedSubtitleTrack).toHaveBeenCalledTimes(1);
  });

  it('换集后重新应用一次偏好', async () => {
    const h = setup();
    h.preferredLang.value = 'zh';
    h.tracks.bindEmbeddedTracks();
    h.emit(loadedText());
    await flushPromises();
    h.emit(emptyEmbeddedTracks());
    await flushPromises();
    h.episodeId.value = 'e2';
    h.emit(loadedText());
    await flushPromises();
    expect(h.ctl.setEmbeddedSubtitleTrack).toHaveBeenCalledTimes(2);
  });

  it('换线（同一集、引擎重建）后重新下发一次音轨偏好', async () => {
    // 换线不改集 key，但 `ExoPlayerPlugin.prepare()` 每次都新建实例：实例级音轨覆盖随之丢失。
    // 闸门若只按集 key 判定，这条就永远不会再下发（真机表现：换线后菜单又回到默认音轨）。
    const h = setup();
    globalThis.localStorage.setItem(AUDIO_KEY, 'zh');
    h.tracks.bindEmbeddedTracks();
    const lines = {
      ...emptyEmbeddedTracks(),
      loaded: true,
      audio: [audio(5, 'English 2.0', 'en'), audio(3, '国语 5.1', 'zh')],
      activeAudioId: 5,
    };
    h.emit(lines);
    await flushPromises();
    expect(h.ctl.setAudioTrack).toHaveBeenLastCalledWith(3);
    // 引擎回报快照重置（load() 里的 emptyEmbeddedTracks）
    h.emit(emptyEmbeddedTracks());
    await flushPromises();
    h.emit({ ...lines, activeAudioId: 5 });
    await flushPromises();
    expect(h.ctl.setAudioTrack).toHaveBeenCalledTimes(2);
    expect(h.ctl.setAudioTrack).toHaveBeenLastCalledWith(3);
  });

  it('切集时先到的旧快照不得吃掉本集闸门', async () => {
    // 编码的是疑似时序（不是已证实的）：路由先翻集 key，上一实例的 `loaded` 回报随后才到，
    // 之后才是本集的重置与真列表。只按集 key 判定时，那份旧快照会把本集 key 消费掉，
    // 真列表到位就不再下发——菜单停在上一轮的音轨上。
    const h = setup();
    globalThis.localStorage.setItem(AUDIO_KEY, 'zh');
    h.tracks.bindEmbeddedTracks();
    const stale = {
      ...emptyEmbeddedTracks(),
      loaded: true,
      audio: [audio(5, 'English 2.0', 'en'), audio(3, '国语 5.1', 'zh')],
      activeAudioId: 5,
    };
    h.emit({ ...stale });
    await flushPromises();
    h.episodeId.value = 'e2';
    h.emit({ ...stale }); // 上一实例迟到的回报：key 已是 e2
    await flushPromises();
    h.emit(emptyEmbeddedTracks()); // 本集 load() 的重置
    await flushPromises();
    const before = h.ctl.setAudioTrack.mock.calls.length;
    h.emit({ ...stale }); // 本集真列表到位
    await flushPromises();
    expect(h.ctl.setAudioTrack.mock.calls.length).toBe(before + 1);
    expect(h.ctl.setAudioTrack).toHaveBeenLastCalledWith(3);
  });

  it('空轨快照（loaded 已翻但一条轨都没有）不得吃掉闸门', async () => {
    // 真机实证（12-03 装包复判 #58）：同一次 `onTracksChanged` 连发 `textTracks` 与 `embeddedTracks`
    // 两推，前者只把 `loaded` 翻真、`audio` 仍是空数组。这份快照若算「本轮已应用」，真列表到位后
    // 就再也不下发——切集后日志只有 `audioIds: []` 且没有 `setAudioTrack`，菜单停在默认音轨。
    const h = setup();
    globalThis.localStorage.setItem(AUDIO_KEY, 'zh');
    h.tracks.bindEmbeddedTracks();
    h.emit({ ...emptyEmbeddedTracks(), loaded: true });
    await flushPromises();
    expect(h.ctl.setAudioTrack).not.toHaveBeenCalled();
    h.emit({
      ...emptyEmbeddedTracks(),
      loaded: true,
      audio: [audio(5, 'English 2.0', 'en'), audio(3, '国语 5.1', 'zh')],
      activeAudioId: 5,
    });
    await flushPromises();
    expect(h.ctl.setAudioTrack).toHaveBeenCalledTimes(1);
    expect(h.ctl.setAudioTrack).toHaveBeenLastCalledWith(3);
  });

  it('半截快照（只有字幕列表到位）不得让音轨域收口', async () => {
    // 原生 `onTracksChanged` 先推 `textTracks`（字幕填好、audio 仍空）再推 `embeddedTracks`
    // （两者一起）。闸门若整体只记一次，带内嵌字幕的片子就会拿第一份快照收口，音轨偏好再也不下发。
    const h = setup();
    globalThis.localStorage.setItem(AUDIO_KEY, 'zh');
    h.preferredLang.value = 'zh';
    h.tracks.bindEmbeddedTracks();
    h.emit({ ...emptyEmbeddedTracks(), loaded: true, text: [text(1, '中文', 'zh')] });
    await flushPromises();
    expect(h.ctl.setEmbeddedSubtitleTrack).toHaveBeenCalledTimes(1);
    expect(h.ctl.setAudioTrack).not.toHaveBeenCalled();
    h.emit({
      ...emptyEmbeddedTracks(),
      loaded: true,
      text: [text(1, '中文', 'zh')],
      audio: [audio(5, 'English 2.0', 'en'), audio(3, '国语 5.1', 'zh')],
      activeAudioId: 5,
      activeTextId: 1,
    });
    await flushPromises();
    expect(h.ctl.setAudioTrack).toHaveBeenCalledTimes(1);
    expect(h.ctl.setAudioTrack).toHaveBeenLastCalledWith(3);
    // 两域都收口后，同一轮再来的快照既不再抢用户手选，也不重复下发
    h.emit({
      ...emptyEmbeddedTracks(),
      loaded: true,
      text: [text(1, '中文', 'zh')],
      audio: [audio(5, 'English 2.0', 'en'), audio(3, '国语 5.1', 'zh')],
      activeAudioId: 5,
      activeTextId: null,
    });
    await flushPromises();
    expect(h.ctl.setAudioTrack).toHaveBeenCalledTimes(1);
    expect(h.ctl.setEmbeddedSubtitleTrack).toHaveBeenCalledTimes(1);
  });

  it('引擎未晋升的空窗只让路不收口，晋升后重放的快照照样套用偏好', async () => {
    // #59：页内切集时新引擎在 load() 期间就推轨道，而控制器的 `engine` 要到元数据解析完才晋升，
    // 空窗里 `setAudioTrack` 只会抛 E_NOT_IMPLEMENTED。闸门若照样收口，这一轮偏好永久丢失
    // （真机实证见计划文档 §B3 第三批 实况）。
    const h = setup();
    globalThis.localStorage.setItem(AUDIO_KEY, 'zh');
    h.preferredLang.value = 'zh';
    h.tracks.bindEmbeddedTracks();
    h.engineReady.value = false;
    const full = {
      ...emptyEmbeddedTracks(),
      loaded: true,
      text: [text(1, '中文', 'zh')],
      audio: [audio(5, 'English 2.0', 'en'), audio(3, '国语 5.1', 'zh')],
      activeAudioId: 5,
      activeTextId: null,
    };
    h.emit(full);
    await flushPromises();
    expect(h.ctl.setEmbeddedSubtitleTrack).not.toHaveBeenCalled();
    expect(h.ctl.setAudioTrack).not.toHaveBeenCalled();
    // 控制器晋升后重放同一份快照（内容相同、引用不同）→ 两域各下发一次
    h.engineReady.value = true;
    h.emit({ ...full });
    await flushPromises();
    expect(h.ctl.setEmbeddedSubtitleTrack).toHaveBeenCalledTimes(1);
    expect(h.ctl.setEmbeddedSubtitleTrack).toHaveBeenLastCalledWith(1);
    expect(h.ctl.setAudioTrack).toHaveBeenCalledTimes(1);
    expect(h.ctl.setAudioTrack).toHaveBeenLastCalledWith(3);
    // 收口之后同轮再来的快照不重复下发，也不抢用户手选
    h.emit({ ...full, activeAudioId: 3 });
    await flushPromises();
    expect(h.ctl.setAudioTrack).toHaveBeenCalledTimes(1);
    expect(h.ctl.setEmbeddedSubtitleTrack).toHaveBeenCalledTimes(1);
  });

  it('引擎已经选中字幕轨时不抢用户的选择', async () => {
    const h = setup();
    h.preferredLang.value = 'zh';
    h.tracks.bindEmbeddedTracks();
    h.emit({ ...loadedText(), activeTextId: 1 });
    await flushPromises();
    expect(h.ctl.setEmbeddedSubtitleTrack).not.toHaveBeenCalled();
  });

  it('WebView 引擎不应用内嵌轨偏好（内嵌轨是原生引擎能力）', async () => {
    const h = setup();
    h.engineIsNative.value = false;
    h.preferredLang.value = 'zh';
    h.tracks.bindEmbeddedTracks();
    h.emit(loadedText());
    await flushPromises();
    expect(h.ctl.setEmbeddedSubtitleTrack).not.toHaveBeenCalled();
  });

  it('音轨偏好先按语言码命中，语言码缺失时按标签命中', async () => {
    globalThis.localStorage.setItem(AUDIO_KEY, '粤语');
    const h = setup();
    h.tracks.bindEmbeddedTracks();
    h.emit({
      ...emptyEmbeddedTracks(),
      loaded: true,
      audio: [audio(3, '普通话', 'zh'), audio(4, '粤语', null)],
    });
    await flushPromises();
    expect(h.ctl.setAudioTrack).toHaveBeenCalledTimes(1);
    expect(h.ctl.setAudioTrack).toHaveBeenCalledWith(4);
  });

  it('当前已经是那条音轨时不重复下发', async () => {
    globalThis.localStorage.setItem(AUDIO_KEY, 'zh');
    const h = setup();
    h.tracks.bindEmbeddedTracks();
    h.emit({
      ...emptyEmbeddedTracks(),
      loaded: true,
      audio: [audio(3, '普通话', 'zh')],
      activeAudioId: 3,
    });
    await flushPromises();
    expect(h.ctl.setAudioTrack).not.toHaveBeenCalled();
  });

  it('旧安装包无此能力时抛错只吞掉，不打断播放链路', async () => {
    const h = setup();
    h.ctl.setEmbeddedSubtitleTrack.mockRejectedValueOnce(new Error('not implemented'));
    h.preferredLang.value = 'zh';
    h.tracks.bindEmbeddedTracks();
    h.emit(loadedText());
    await flushPromises();
    expect(h.ctl.setEmbeddedSubtitleTrack).toHaveBeenCalledTimes(1);
    expect(stub.info).not.toHaveBeenCalled();
  });
});

describe('usePlayerTracks · 面板入口与刷新', () => {
  it('原生开内嵌字幕菜单并刷新；WebView 开外挂面板且不刷新', async () => {
    const h = setup();
    h.tracks.openSubtitlePanel();
    await flushPromises();
    expect(h.subtitleTrackOpen.value).toBe(true);
    expect(h.subtitleOpen.value).toBe(false);
    expect(h.ctl.refreshEmbeddedTracks).toHaveBeenCalledTimes(1);
    h.engineIsNative.value = false;
    h.tracks.openSubtitlePanel();
    expect(h.subtitleOpen.value).toBe(true);
    expect(h.ctl.refreshEmbeddedTracks).toHaveBeenCalledTimes(1);
  });

  it('未 loaded 时打开音轨菜单会置加载态，刷新落定后清掉并以快照为准', async () => {
    const h = setup();
    h.tracks.bindEmbeddedTracks();
    h.ctl.getEmbeddedTracks.mockReturnValue(loadedText());
    h.ctl.refreshEmbeddedTracks.mockImplementationOnce(async () => {
      expect(h.tracks.tracksLoading.value).toBe(true);
    });
    await h.tracks.openEmbeddedAudioMenu();
    expect(h.audioTrackOpen.value).toBe(true);
    expect(h.tracks.tracksLoading.value).toBe(false);
    expect(h.tracks.embeddedTracks.value.loaded).toBe(true);
  });

  it('刷新失败落 tracksError，成功后清空', async () => {
    const h = setup();
    h.ctl.refreshEmbeddedTracks.mockRejectedValueOnce(new Error('boom'));
    await h.tracks.refreshEmbeddedTracks();
    expect(h.tracks.tracksError.value).toBe(NOT_IMPLEMENTED);
    expect(h.tracks.tracksLoading.value).toBe(false);
    h.ctl.getEmbeddedTracks.mockReturnValue(loadedText());
    await h.tracks.refreshEmbeddedTracks();
    expect(h.tracks.tracksError.value).toBeNull();
    expect(h.tracks.embeddedTracks.value.loaded).toBe(true);
  });

  it('控制器缺失时刷新只收加载态，不报错', async () => {
    const h = setup({ withController: false });
    h.tracks.tracksLoading.value = true;
    await h.tracks.refreshEmbeddedTracks();
    expect(h.tracks.tracksLoading.value).toBe(false);
    expect(h.tracks.tracksError.value).toBeNull();
  });

  it('菜单底部的「外挂字幕」入口只开面板，不碰内嵌轨', () => {
    const h = setup();
    h.tracks.openExternalSubtitleSheet();
    expect(h.subtitleOpen.value).toBe(true);
    expect(h.subtitleTrackOpen.value).toBe(false);
    expect(h.ctl.refreshEmbeddedTracks).not.toHaveBeenCalled();
  });
});

describe('usePlayerTracks · 切轨落点', () => {
  it('选中内嵌字幕轨写回语言偏好并提示；选「关闭」落 null', async () => {
    const h = setup();
    h.tracks.bindEmbeddedTracks();
    h.emit(loadedText());
    await h.tracks.onSelectEmbeddedSubtitle(1);
    expect(h.ctl.setEmbeddedSubtitleTrack).toHaveBeenCalledWith(1);
    expect(h.setPref).toHaveBeenCalledWith('zh');
    expect(stub.info).toHaveBeenLastCalledWith('已切换字幕：中文', 1500);
    await h.tracks.onSelectEmbeddedSubtitle(null);
    expect(h.setPref).toHaveBeenLastCalledWith(null);
    expect(stub.info).toHaveBeenLastCalledWith('字幕已关闭', 1500);
  });

  it('切字幕轨失败时不改偏好', async () => {
    const h = setup();
    h.tracks.bindEmbeddedTracks();
    h.emit(loadedText());
    h.ctl.setEmbeddedSubtitleTrack.mockRejectedValueOnce(new Error('boom'));
    await h.tracks.onSelectEmbeddedSubtitle(1);
    expect(h.setPref).not.toHaveBeenCalled();
    expect(stub.info).toHaveBeenCalledWith(NOT_IMPLEMENTED);
  });

  it('切音轨成功才记住偏好并提示；失败保持原偏好', async () => {
    const h = setup();
    h.tracks.bindEmbeddedTracks();
    h.emit({ ...emptyEmbeddedTracks(), loaded: true, audio: [audio(7, '国语 5.1', 'zh')] });
    await h.tracks.onSelectAudioTrack(7);
    expect(h.ctl.setAudioTrack).toHaveBeenCalledWith(7);
    expect(globalThis.localStorage.getItem(AUDIO_KEY)).toBe('zh');
    expect(stub.info).toHaveBeenLastCalledWith('已切换音轨：国语 5.1', 1500);
    h.ctl.setAudioTrack.mockRejectedValueOnce(new Error('boom'));
    await h.tracks.onSelectAudioTrack(8);
    expect(globalThis.localStorage.getItem(AUDIO_KEY)).toBe('zh');
    expect(stub.info).toHaveBeenLastCalledWith(NOT_IMPLEMENTED);
  });

  it('语言码缺失的音轨按标签记偏好', async () => {
    const h = setup();
    h.tracks.bindEmbeddedTracks();
    h.emit({ ...emptyEmbeddedTracks(), loaded: true, audio: [audio(7, '导评', null)] });
    await h.tracks.onSelectAudioTrack(7);
    expect(globalThis.localStorage.getItem(AUDIO_KEY)).toBe('导评');
  });
});

describe('usePlayerTracks · 生效态与 S 键', () => {
  it('subtitleOn：原生看内嵌轨选中项，WebView 看外挂字幕 id', () => {
    const h = setup();
    const player = usePlayerStore();
    h.tracks.bindEmbeddedTracks();
    h.emit(loadedText());
    expect(h.tracks.subtitleOn.value).toBe(false);
    h.emit({ ...loadedText(), activeTextId: 1 });
    expect(h.tracks.subtitleOn.value).toBe(true);
    h.engineIsNative.value = false;
    expect(h.tracks.subtitleOn.value).toBe(false);
    player.activeSubtitleId = 'sub-1';
    expect(h.tracks.subtitleOn.value).toBe(true);
  });

  it('audioChipLabel 只在有选中轨时带名称', () => {
    const h = setup();
    h.tracks.bindEmbeddedTracks();
    expect(h.tracks.audioChipLabel.value).toBe('音轨');
    h.emit({
      ...emptyEmbeddedTracks(),
      loaded: true,
      audio: [audio(2, 'DTS 5.1', null)],
      activeAudioId: 2,
    });
    expect(h.tracks.activeAudioTrack.value?.label).toBe('DTS 5.1');
    expect(h.tracks.audioChipLabel.value).toBe('音轨 · DTS 5.1');
  });

  it('subtitleTrackText：认得轨名就写轨名，认不出才退成开/关（引擎分流与 subtitleOn 同一条路）', () => {
    const h = setup();
    const player = usePlayerStore();
    h.tracks.bindEmbeddedTracks();

    expect(h.tracks.subtitleTrackText.value).toBe('关');
    h.emit({ ...loadedText(), activeTextId: 1 });
    expect(h.tracks.subtitleTrackText.value).toBe('中文');

    // 选中 id 指向一条不在列表里的轨（半截快照）：不编轨名，只说「开」
    h.emit({ ...loadedText(), activeTextId: 9 });
    expect(h.tracks.subtitleTrackText.value).toBe('开');

    // WebView：读外挂字幕那份 label，而不是内嵌轨
    h.engineIsNative.value = false;
    h.emit({ ...loadedText(), activeTextId: 1 });
    expect(h.tracks.subtitleTrackText.value).toBe('关');
    player.subtitles = [
      { id: 'sub-1', label: '简体中文', lang: 'zh', url: 'file:///zh.vtt', format: 'vtt', source: 'remote' },
    ];
    player.activeSubtitleId = 'sub-1';
    expect(h.tracks.subtitleTrackText.value).toBe('简体中文');
  });

  /** X11 双语：副轨与主轨都读外挂那一份（内嵌轨不参与双语，决策 D1） */
  function externalSubs(): SubtitleTrack[] {
    return [
      { id: 'sub-1', label: '简体中文', lang: 'zh', url: 'file:///zh.vtt', format: 'vtt', source: 'remote' },
      { id: 'sub-2', label: 'English', lang: 'en', url: 'file:///en.vtt', format: 'vtt', source: 'remote' },
    ];
  }

  it('subtitleTrackText · 双语：副轨名跟在主轨之后，单轨读数逐字不变（X11 / 决策 D4）', () => {
    const h = setup();
    const player = usePlayerStore();
    h.engineIsNative.value = false;
    player.subtitles = externalSubs();
    player.activeSubtitleId = 'sub-1';

    // 没配副轨时与拆前逐字一致：这一格是顶栏 chip 与竖屏 pill 共用的读数
    expect(h.tracks.subtitleTrackText.value).toBe('简体中文');
    player.activeSubtitleSecondaryId = 'sub-2';
    expect(h.tracks.subtitleTrackText.value).toBe('简体中文 · English');

    // 副轨那条被切集摘掉了：读数回单轨，不留一个孤零零的「 · 」
    player.activeSubtitleSecondaryId = 'gone';
    expect(h.tracks.subtitleTrackText.value).toBe('简体中文');
  });

  it('subtitleTrackText · 原生 + 双语：内嵌轨没选中时让位给外挂主轨，不写「关 · English」', () => {
    const h = setup();
    const player = usePlayerStore();
    h.tracks.bindEmbeddedTracks();
    player.subtitles = externalSubs();
    player.activeSubtitleId = 'sub-1';
    player.activeSubtitleSecondaryId = 'sub-2';

    h.emit({ ...loadedText(), activeTextId: 1 });
    expect(h.tracks.subtitleTrackText.value).toBe('中文 · English');

    // 双语的第二条必然是 JS 轨，所以内嵌轨关掉时画面顶部仍有字，读数得跟着说清是哪条
    h.emit(loadedText());
    expect(h.tracks.subtitleTrackText.value).toBe('简体中文 · English');
  });

  /** X11 尾巴（12-21 立为缺陷）：内嵌轨与外挂字幕是两条互不知晓的绘制通道 */
  function externalTracks(): SubtitleTrack[] {
    return [
      { id: 'sub-1', label: '简体中文', lang: 'zh', url: 'file:///zh.vtt', format: 'vtt', source: 'remote' },
      { id: 'sub-2', label: 'English', lang: 'en', url: 'file:///en.vtt', format: 'vtt', source: 'remote' },
    ];
  }

  describe('usePlayerTracks · 字幕通道互锁', () => {
    it('内嵌轨刚点亮而外挂本来在画：外挂让位，且不写「主动关闭字幕」的偏好', async () => {
      const h = setup();
      const player = usePlayerStore();
      player.subtitles = externalTracks();
      player.activeSubtitleId = 'sub-1';
      h.tracks.bindEmbeddedTracks();
      h.emit({ ...loadedText(), activeTextId: 1 });
      await flushPromises();
      expect(h.selectExternal).toHaveBeenCalledWith(null);
      expect(stub.info).toHaveBeenCalledWith('字幕只显示一条：已关闭外挂字幕', 1800);
      expect(h.setPref).not.toHaveBeenCalled();
    });

    it('外挂刚点亮而内嵌本来在画：内嵌让位走控制器，同样不得把偏好写成 null', async () => {
      // 写成 null 的语义是「用户主动关掉过字幕」，会让下一部片子连自动选轨都不做——
      // 用户在这里只是换了条通道，没有关字幕。
      const h = setup();
      const player = usePlayerStore();
      h.tracks.bindEmbeddedTracks();
      h.emit({ ...loadedText(), activeTextId: 1 });
      await flushPromises();
      expect(h.selectExternal).not.toHaveBeenCalled();
      player.subtitles = externalTracks();
      player.activeSubtitleId = 'sub-1';
      await flushPromises();
      expect(h.ctl.setEmbeddedSubtitleTrack).toHaveBeenLastCalledWith(null);
      expect(stub.info).toHaveBeenCalledWith('字幕只显示一条：已关闭内嵌字幕轨', 1800);
      expect(h.setPref).not.toHaveBeenCalled();
    });

    it('单条通道在画时互锁完全不介入（外挂单独开是正常用法）', async () => {
      const h = setup();
      const player = usePlayerStore();
      h.tracks.bindEmbeddedTracks();
      h.emit(loadedText());
      player.subtitles = externalTracks();
      player.activeSubtitleId = 'sub-1';
      await flushPromises();
      expect(h.selectExternal).not.toHaveBeenCalled();
      expect(h.ctl.setEmbeddedSubtitleTrack).not.toHaveBeenCalled();
      expect(stub.info).not.toHaveBeenCalled();
    });

    it('subtitleOn：原生引擎 + 只开侧车字幕也算「开」（改前这条报 false，画面却有字）', () => {
      const h = setup();
      const player = usePlayerStore();
      h.tracks.bindEmbeddedTracks();
      h.emit(loadedText());
      expect(h.tracks.subtitleOn.value).toBe(false);
      player.subtitles = externalTracks();
      player.activeSubtitleId = 'sub-1';
      expect(h.tracks.subtitleOn.value).toBe(true);
      expect(h.tracks.subtitleTrackText.value).toBe('简体中文');
    });

    it('S 键关的是当下真的在画的那条，而不是按引擎空切', async () => {
      const h = setup();
      const player = usePlayerStore();
      h.tracks.bindEmbeddedTracks();
      h.emit({ ...loadedText(), activeTextId: null });
      player.subtitles = externalTracks();
      player.activeSubtitleId = 'sub-1';
      await h.tracks.toggleSubtitle();
      expect(h.selectExternal).toHaveBeenCalledWith(null);
      expect(h.ctl.setEmbeddedSubtitleTrack).not.toHaveBeenCalled();
    });

    it('内嵌轨切不动（空窗/旧安装包）时只留痕：不弹提示、不写偏好，同轮快照不重复下发', async () => {
      const h = setup();
      const player = usePlayerStore();
      h.ctl.setEmbeddedSubtitleTrack.mockImplementation(async () => {
        throw new Error(NOT_IMPLEMENTED);
      });
      h.tracks.bindEmbeddedTracks();
      h.emit({ ...loadedText(), activeTextId: 1 });
      player.subtitles = externalTracks();
      player.activeSubtitleId = 'sub-1';
      await flushPromises();
      // 让位确实下发过但失败了：用户侧不该看到「已关闭内嵌字幕轨」这种没发生的说法
      const yields = h.ctl.setEmbeddedSubtitleTrack.mock.calls.filter(([id]) => id === null);
      expect(yields).toHaveLength(1);
      expect(stub.info).not.toHaveBeenCalled();
      expect(h.setPref).not.toHaveBeenCalled();
      // 同一轮里 audio 才到位的后续快照没有变化，不得再触发一次必然失败的让位
      h.emit({ ...loadedText(), activeTextId: 1, audio: [audio(9, '英语 2.0', 'en')] });
      await flushPromises();
      expect(h.ctl.setEmbeddedSubtitleTrack).toHaveBeenCalledTimes(1);
      // 空窗会自愈，所以失败不能做成粘性状态：下一次通道翻转要重新尝试
      player.activeSubtitleId = null;
      await flushPromises();
      player.activeSubtitleId = 'sub-2';
      await flushPromises();
      expect(h.ctl.setEmbeddedSubtitleTrack).toHaveBeenCalledTimes(2);
    });

    it('自动字幕偏好不得顶掉用户显式选的外挂轨', async () => {
      const h = setup();
      const player = usePlayerStore();
      h.preferredLang.value = 'zh';
      h.tracks.bindEmbeddedTracks();
      h.emit(loadedText());
      player.subtitles = externalTracks();
      player.activeSubtitleId = 'sub-1';
      await flushPromises();
      expect(h.ctl.setEmbeddedSubtitleTrack).not.toHaveBeenCalled();
      // 正控制：同一份快照把外挂摘掉，自动偏好照常下发
      player.activeSubtitleId = null;
      const h2 = setup();
      h2.preferredLang.value = 'zh';
      h2.tracks.bindEmbeddedTracks();
      h2.emit(loadedText());
      await flushPromises();
      expect(h2.ctl.setEmbeddedSubtitleTrack).toHaveBeenCalledWith(1);
    });
  });

  it('audioTrackText：播放器自选（未回报选中 id）时按「默认」口径，抽屉行与竖屏 pill 同源', () => {
    const h = setup();
    h.tracks.bindEmbeddedTracks();
    h.emit({ ...emptyEmbeddedTracks(), loaded: true, audio: [audio(2, 'DTS 5.1', null)] });
    expect(h.tracks.audioTrackText.value).toBe('默认');

    h.emit({
      ...emptyEmbeddedTracks(),
      loaded: true,
      audio: [audio(2, 'DTS 5.1', null)],
      activeAudioId: 2,
    });
    expect(h.tracks.audioTrackText.value).toBe('DTS 5.1');
  });

  it('原生：字幕开着时 S 关掉，关着时切第一条轨', async () => {
    const h = setup();
    h.tracks.bindEmbeddedTracks();
    h.emit({ ...loadedText(), activeTextId: 1 });
    await h.tracks.toggleSubtitle();
    expect(h.ctl.setEmbeddedSubtitleTrack).toHaveBeenLastCalledWith(null);
    h.emit(loadedText());
    await h.tracks.toggleSubtitle();
    expect(h.ctl.setEmbeddedSubtitleTrack).toHaveBeenLastCalledWith(1);
  });

  it('原生：一条内嵌轨都没有时 S 打开菜单而不是无声无息', async () => {
    const h = setup();
    h.tracks.bindEmbeddedTracks();
    h.emit(emptyEmbeddedTracks());
    await h.tracks.toggleSubtitle();
    expect(h.ctl.setEmbeddedSubtitleTrack).not.toHaveBeenCalled();
    expect(h.subtitleTrackOpen.value).toBe(true);
  });

  it('WebView：S 切外挂轨，没有外挂轨时打开外挂面板', async () => {
    const h = setup();
    const player = usePlayerStore();
    h.engineIsNative.value = false;
    await h.tracks.toggleSubtitle();
    expect(h.selectExternal).not.toHaveBeenCalled();
    expect(h.subtitleOpen.value).toBe(true);
    player.subtitles = [
      { id: 'sub-1', label: '中文', lang: 'zh', url: 'file:///zh.vtt', format: 'vtt', source: 'remote' },
    ];
    await h.tracks.toggleSubtitle();
    expect(h.selectExternal).toHaveBeenLastCalledWith('sub-1');
    player.activeSubtitleId = 'sub-1';
    await h.tracks.toggleSubtitle();
    expect(h.selectExternal).toHaveBeenLastCalledWith(null);
  });
});
