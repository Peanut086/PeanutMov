/**
 * 播放器的音轨 / 字幕轨域：内嵌轨状态镜像、按集应用一次偏好、字幕入口的引擎分流。
 *
 * B3（第三批①）从 `PlayerView.vue` 的 EXT-07 段整段搬出，行为与拆前逐行一致。这几件事
 * 本来就是一套，分开放会各说各话：
 * - **内嵌轨状态的唯一镜像**：控制器在 `onMounted` 里才创建，所以订阅（`bindEmbeddedTracks`）
 *   只能在那之后挂、且必须靠 `detachTrackSubscription` 防重挂；`embeddedTracks` 同时被字幕
 *   菜单、音轨菜单、沉浸态 chip 和 `S` 键消费，镜像只该有一份；
 * - **偏好每轮加载应用一次**：`trackPrefsAppliedFor` 是「本轮已覆盖过」的闸门（本轮 = 一次
 *   `loaded` 由 false 转 true，且字幕域与音轨域各自等到列表到位才收口）。少了它，每次轨道回调都会拿
 *   localStorage / settings 里的旧偏好
 *   把用户刚手动选的轨打回去；只按集 key 判定，则切集 / 换线时先到的旧快照会把闸门吃掉，
 *   真列表到位后就不再下发（真机实证：页内切集后菜单仍是上一轮的音轨）；收口还要求引擎已晋升，
 *   否则那一轮额度会烧在一次必然抛错的下发上（#59）；
 * - **入口按引擎分流**：原生引擎看内嵌轨，WebView 引擎看外挂字幕，判定只在
 *   `openSubtitlePanel` 里做一次，`toggleSubtitle` 的「没得切就打开面板」才不用再判一次引擎；
 * - **两条绘制通道互锁**：原生引擎下内嵌轨由 `SubtitleView` 画、侧车轨由 DOM 画，同时有轨就是
 *   两行重叠且位置不受控。互锁与生效态读数放在同一份状态里，正是因为它要同时看
 *   `embeddedTracks` 与 `player.activeSubtitleId`——分开两处就会各说各话（X11 尾巴，12-21）。
 *
 * 边界与第一、二批一致：视图自持状态（引擎、当前集、控制器）按 getter 注入，本模块不认识
 * `PlayerView`；播放器 store 按既有写法直取（与 `usePlayerChrome` 同一实例）；三个浮层开关
 * 来自 `usePlayerChrome`，直接传 ref——打开菜单这一步要写它们。
 */
import { computed, onBeforeUnmount, ref, watch, type ComputedRef, type Ref } from 'vue';

import {
  emptyEmbeddedTracks,
  type EmbeddedTrackState,
  type PlayerController,
} from '@/player/PlayerController';
import { toErrorShape } from '@/shared/errors';
import { logger } from '@/shared/logger';
import { usePlayerStore } from '@/stores/playerStore';
import { useToast } from '@/composables/useToast';

export interface PlayerTracksDeps {
  /** 播放控制器（`onMounted` 里创建，未创建时为 null） */
  controller: () => PlayerController | null;
  /** 当前是否 ExoPlayer 原生引擎：决定字幕走内嵌轨还是外挂 */
  engineIsNative: () => boolean;
  mediaId: () => string;
  /** 正在播的那一集 id（本地与在线都有）；偏好作用域按集 */
  episodeId: () => string | null;
  /** `settings.player.subtitle.preferredLang`（null = 用户主动关掉过字幕） */
  subtitlePreferredLang: () => string | null;
  /** 把字幕语言偏好写回 settings（视图侧仍是 `settings.update` 的唯一出口） */
  setSubtitlePreferredLang: (lang: string | null) => void;
  /** 外挂字幕选择（WebView 引擎那条路，带本页的字幕样式与持久化） */
  selectExternalSubtitle: (id: string | null) => Promise<void>;
  /** 外挂字幕面板（来自 `usePlayerChrome`） */
  subtitleOpen: Ref<boolean>;
  /** EXT-07：内嵌字幕轨菜单 */
  subtitleTrackOpen: Ref<boolean>;
  /** EXT-07：内嵌音轨菜单 */
  audioTrackOpen: Ref<boolean>;
}

export interface PlayerTracks {
  embeddedTracks: Ref<EmbeddedTrackState>;
  tracksLoading: Ref<boolean>;
  tracksError: Ref<string | null>;
  /** 字幕是否生效：内嵌轨与外挂字幕任一有轨（通道互锁保证同时只有一条在画） */
  subtitleOn: ComputedRef<boolean>;
  activeAudioTrack: ComputedRef<EmbeddedTrackState['audio'][number] | null>;
  /** 沉浸态浮动音轨入口文案：有选中轨时带名称 */
  audioChipLabel: ComputedRef<string>;
  /** 字幕当前生效值（轨名优先，退化成「开 / 关」）：顶栏 chip 与竖屏参数带共用 */
  subtitleTrackText: ComputedRef<string>;
  /** 音轨当前生效值（无选中轨 = 「默认」）：竖屏参数带与抽屉行共用 */
  audioTrackText: ComputedRef<string>;
  bindEmbeddedTracks(): void;
  refreshEmbeddedTracks(): Promise<void>;
  openEmbeddedAudioMenu(): Promise<void>;
  onSelectEmbeddedSubtitle(id: number | null): Promise<void>;
  onSelectAudioTrack(id: number): Promise<void>;
  openExternalSubtitleSheet(): void;
  openSubtitlePanel(): void;
  /** `S` 键：有轨可切就直接切/关，一轨都没有时打开字幕面板 */
  toggleSubtitle(): Promise<void>;
}

/**
 * 音轨偏好的本地存储 key。
 *
 * `settings.player` 契约没有音频字段（不在本次可改范围），按仓库既有先例
 * （如 `shared/healthTier` 的排序偏好）先存 localStorage，并已在自测记录里
 * 列为「待协调：迁移到 settings schema」。字幕偏好走 settings 的 `preferredLang`。
 */
const AUDIO_LANG_STORAGE_KEY = 'peanutmov.player.audio-language';

export function usePlayerTracks(deps: PlayerTracksDeps): PlayerTracks {
  const player = usePlayerStore();
  const toast = useToast();

  const embeddedTracks = ref<EmbeddedTrackState>(emptyEmbeddedTracks());
  const tracksLoading = ref(false);
  const tracksError = ref<string | null>(null);
  /**
   * 本轮是否已应用过偏好（同一份轨道快照内不再覆盖用户的手动选择）。
   *
   * 作用域按集（见 `trackPrefsKey`），并在引擎回报 `loaded: false` 时重新武装：
   * 切集与换线都会先重置一次轨道快照，若只按集 key 判定，重置前到达的那份旧快照
   * 就会把本集 key 消费掉，真列表到位后便不再下发（真机实证见计划文档 §B3 第三批 实况）。
   *
   * 「本轮」按域各自收口（`textPrefDone` / `audioPrefDone`），因为一个 key 内到达的不止一份
   * 快照：原生一次 `onTracksChanged` 连发 `textTracks` 与 `embeddedTracks` 两推，前者只填字幕
   * 列表、`audio` 还是空的。整体只记一次的话，带内嵌字幕的片子会拿这份半截快照收口，
   * 音轨偏好再也不下发（真机实证见计划文档 §B3 第三批 实况的 12-03 复判）。
   *
   * 还有一个「引擎未就位」的让路条件（#59）：页内切集时新引擎在 `load()` 期间就推轨道，
   * 而控制器要到元数据解析完才晋升它，空窗里的下发只会抛 `E_NOT_IMPLEMENTED`。这种快照
   * 同样不算收口，等控制器晋升后重放的快照再套一次。
   */
  let trackPrefsAppliedFor: string | null = null;
  /** 字幕域本轮已应用过（`text` 到位且已按偏好切或已尊重引擎选中项） */
  let textPrefDone = false;
  /** 音轨域本轮已应用过（`audio` 到位且已按偏好切或已是目标轨） */
  let audioPrefDone = false;
  let detachTrackSubscription: (() => void) | null = null;

  /**
   * 原生通道是否有轨在画（Media3 的 `SubtitleView`，JS 管不了它的位置）。
   *
   * 只在原生引擎下认这份镜像：原生失败回落内置引擎时，镜像里可能还留着上一轮的选中项，
   * 而新引擎根本不会有内嵌轨——不判这一步，pill 会报一条已经不存在的字幕。
   */
  const embeddedSubtitleOn = computed(
    () => deps.engineIsNative() && embeddedTracks.value.activeTextId !== null,
  );
  /** DOM 通道是否有轨在画（侧车 / 外挂 / 下载轨，含 X11 的副轨） */
  const externalSubtitleOn = computed(() => player.activeSubtitleId !== null);
  /**
   * 字幕是否生效：**任一通道有轨就算开**。
   *
   * 此前按引擎分流（原生只看内嵌轨），于是「原生引擎 + 只开侧车字幕」这一格 pill 报「关」
   * 而画面上确实有字——12-21 立为 X11 尾巴缺陷。互锁保证两条通道不会同时有轨，所以这里
   * 不必再判引擎：WebView 下内嵌轨恒为 null，同一条表达式自然退化成只看外挂。
   */
  const subtitleOn = computed(() => embeddedSubtitleOn.value || externalSubtitleOn.value);
  const activeAudioTrack = computed(
    () =>
      embeddedTracks.value.audio.find(
        (t) => t.id === embeddedTracks.value.activeAudioId,
      ) ?? null,
  );
  const audioChipLabel = computed(() =>
    activeAudioTrack.value ? `音轨 · ${activeAudioTrack.value.label}` : '音轨',
  );
  /**
   * 字幕的当前生效值：认得轨名就写轨名，认不出才退成开关态。
   *
   * 顶栏 chip、竖屏参数带与抽屉那一行共用这一个口径（此前 chip 的 `subtitleLabel` 视图从没传过，
   * 抽屉那行又自己写了「已开启 / 未开启」，同一个事实三套说法）。取值通道与
   * `subtitleOn` 严格一致：内嵌轨优先，没有内嵌轨时读外挂那一份——互锁之后两条通道不会
   * 同时有轨，所以不必再按引擎分岔；X11 的副轨必然是 JS 轨（决策 D1），主轨读数跟着走。
   */
  const subtitleTrackText = computed(() => {
    const secondary =
      player.subtitles.find((s) => s.id === player.activeSubtitleSecondaryId)?.label ?? '';
    const embedded = embeddedSubtitleOn.value
      ? embeddedTracks.value.text.find((t) => t.id === embeddedTracks.value.activeTextId)
      : undefined;
    const external = player.subtitles.find((s) => s.id === player.activeSubtitleId);
    const head = (embedded ?? external)?.label || (subtitleOn.value ? '开' : '关');
    return secondary ? `${head} · ${secondary}` : head;
  });
  /** 音轨的当前生效值；引擎未回报选中轨（播放器自选）时按「默认」口径 */
  const audioTrackText = computed(() => activeAudioTrack.value?.label ?? '默认');

  /**
   * 通道互锁（X11 尾巴，12-21 立为缺陷）：原生引擎下字幕有两条互不知晓的绘制通道——内嵌轨
   * 由 Media3 的 `SubtitleView` 画，侧车 / 外挂轨由本页 DOM 画。两边同时有轨就是**两行重叠、
   * 位置不受控**，而内嵌菜单与字幕面板各自显示自己是「当前」，谁也看不见谁。
   *
   * 规则：**后写入的那次赢**，输的一方被明确关掉（不是隐藏），所以在原面板重选一次就能回来。
   * watcher 用 `flush: 'sync'`，每次只会有一条通道翻真，`prev` 直接指出新点亮的那条——不存在
   * 「同 tick 双双点亮」需要额外裁决的形态。
   *
   * 落点选在响应式不变量而不是各入口：点亮 DOM 通道的不止字幕面板（`addLocalSubtitle` 直接
   * 写 store、引擎回落也会翻 `engineIsNative`），漏一处就是线上双行。
   */
  async function yieldExternalSubtitle(): Promise<void> {
    try {
      await deps.selectExternalSubtitle(null);
      logger.info('字幕通道互锁：外挂字幕让位给内嵌轨', {
        embeddedId: embeddedTracks.value.activeTextId,
      });
      toast.info('字幕只显示一条：已关闭外挂字幕', 1800);
    } catch (e) {
      logger.warn('字幕通道互锁：外挂让位失败', toErrorShape(e).message);
    }
  }

  async function yieldEmbeddedSubtitle(): Promise<void> {
    const c = deps.controller();
    if (!c) return;
    try {
      await c.setEmbeddedSubtitleTrack(null);
      logger.info('字幕通道互锁：内嵌轨让位给外挂字幕', {
        externalId: player.activeSubtitleId,
      });
      toast.info('字幕只显示一条：已关闭内嵌字幕轨', 1800);
    } catch (e) {
      // 引擎还没晋升（切集空窗）或旧安装包无此能力：双行可能仍在，但已留痕。让位不在这里重试，
      // 靠下一次通道翻转再下发——空窗是会自愈的，做成粘性「内嵌不可切」反而把恢复堵死。
      // 这里**不写** `subtitlePreferredLang(null)`——用户没有关闭字幕，只是换了一条通道，
      // 写成 null 会让下一部片子连自动选轨都被禁掉。
      logger.warn('字幕通道互锁：内嵌轨让位失败', toErrorShape(e, 'E_NOT_IMPLEMENTED').message);
    }
  }

  watch(
    [embeddedSubtitleOn, externalSubtitleOn],
    ([emb, ext], [prevEmb]) => {
      // 只会有一条通道刚翻真，`prev` 直接指出新点亮的那条；让位失败后两条同时为真也不会再触发
      // （没有变化），所以这里不需要额外的「同时点亮」裁决，也不需要去重闸门。
      if (!emb || !ext) return;
      if (!prevEmb) void yieldExternalSubtitle();
      else void yieldEmbeddedSubtitle();
    },
    { flush: 'sync' },
  );

  /** 订阅控制器轨道状态（控制器在 onMounted 里创建，创建后调用一次） */
  function bindEmbeddedTracks(): void {
    const c = deps.controller();
    if (!c || detachTrackSubscription) return;
    embeddedTracks.value = c.getEmbeddedTracks();
    detachTrackSubscription = c.onEmbeddedTracksChange((state) => {
      embeddedTracks.value = state;
      if (state.loaded) {
        tracksLoading.value = false;
        tracksError.value = null;
      }
    });
  }

  function readAudioLanguagePref(): string | null {
    try {
      return globalThis.localStorage?.getItem(AUDIO_LANG_STORAGE_KEY) ?? null;
    } catch {
      // localStorage 不可用（隐私模式/配额满）→ 无偏好
      return null;
    }
  }

  function writeAudioLanguagePref(value: string): void {
    try {
      globalThis.localStorage?.setItem(AUDIO_LANG_STORAGE_KEY, value);
    } catch {
      // 写失败不影响本次会话内已生效的切换
    }
  }

  /** 偏好作用域：按集（同一影片切集也重新应用一次） */
  function trackPrefsKey(): string {
    return `${deps.mediaId()}:${deps.episodeId() ?? ''}`;
  }

  /**
   * 起播后应用一次偏好：
   * - 字幕：`settings.player.subtitle.preferredLang`（语言码；null = 上次主动关闭）
   * - 音轨：localStorage 里的语言码（无语言码时按标签匹配）
   * 只在「本轮该域尚未应用过」时执行：本轮 = 一次 `loaded` 由 false 转 true，
   * 避免每次轨道回调都覆盖用户手动选择，又保证切集 / 换线后重新下发。
   * 字幕域与音轨域各自收口：只有对应列表到位（非空）且引擎已晋升才算应用过，
   * 半截快照与空窗快照都只算让路。
   */
  async function applyTrackPreferencesOnce(): Promise<void> {
    const c = deps.controller();
    if (!c || !deps.engineIsNative()) return;
    if (!embeddedTracks.value.loaded) {
      trackPrefsAppliedFor = null;
      textPrefDone = false;
      audioPrefDone = false;
      return;
    }
    const key = trackPrefsKey();
    if (trackPrefsAppliedFor !== key) {
      trackPrefsAppliedFor = key;
      textPrefDone = false;
      audioPrefDone = false;
    }
    const applyText = !textPrefDone && embeddedTracks.value.text.length > 0;
    const applyAudio = !audioPrefDone && embeddedTracks.value.audio.length > 0;
    if (!applyText && !applyAudio) return;
    if (!c.canSwitchEmbeddedTracks()) {
      // #59 取证锚点：切集空窗（新引擎已推轨道但尚未晋升）里下发必抛 E_NOT_IMPLEMENTED，
      // 所以让路且不收口——控制器晋升后会重放一次快照，那一轮才真正套用偏好
      logger.info('轨道偏好下发让路·引擎未就位', { key, applyText, applyAudio });
      return;
    }
    if (applyText) textPrefDone = true;
    if (applyAudio) audioPrefDone = true;

    const textLang = deps.subtitlePreferredLang();
    const audioLang = readAudioLanguagePref();
    // #58 取证锚点：这条在 = 该域偏好确实下发过；这条缺席 = 闸门或引擎判定没放行
    logger.info('轨道偏好下发', {
      key,
      textLang,
      audioLang,
      applyText,
      applyAudio,
      audioIds: embeddedTracks.value.audio.map((t) => t.id),
      activeAudioId: embeddedTracks.value.activeAudioId,
    });
    if (
      applyText &&
      textLang &&
      embeddedTracks.value.activeTextId === null &&
      // 互锁的第三道入口：自动偏好不得顶掉用户显式选的那条外挂字幕。走 watcher 也能收口，
      // 但那时用户什么都没做，侧车字幕就被内嵌轨吃掉了——让路比让位更合适。
      !externalSubtitleOn.value
    ) {
      const hit = embeddedTracks.value.text.find((t) => t.language === textLang);
      if (hit) {
        try {
          await c.setEmbeddedSubtitleTrack(hit.id);
        } catch (e) {
          // 旧安装包无此能力：保持播放器默认字幕
          logger.warn('内嵌字幕轨偏好下发失败', toErrorShape(e, 'E_NOT_IMPLEMENTED').message);
        }
      }
    }

    if (applyAudio && audioLang) {
      const hit =
        embeddedTracks.value.audio.find((t) => t.language === audioLang) ??
        embeddedTracks.value.audio.find((t) => t.label === audioLang);
      if (hit && hit.id !== embeddedTracks.value.activeAudioId) {
        try {
          await c.setAudioTrack(hit.id);
        } catch (e) {
          // 同上：失败不打断播放
          logger.warn('音轨偏好下发失败', toErrorShape(e, 'E_NOT_IMPLEMENTED').message);
        }
      }
    }
  }

  watch(embeddedTracks, () => void applyTrackPreferencesOnce());

  async function refreshEmbeddedTracks(): Promise<void> {
    const c = deps.controller();
    if (!c) {
      tracksLoading.value = false;
      return;
    }
    try {
      await c.refreshEmbeddedTracks();
      embeddedTracks.value = c.getEmbeddedTracks();
      tracksError.value = null;
    } catch (e) {
      tracksError.value = toErrorShape(e, 'E_NOT_IMPLEMENTED').message;
    } finally {
      tracksLoading.value = false;
    }
  }

  async function openEmbeddedSubtitleMenu(): Promise<void> {
    deps.subtitleTrackOpen.value = true;
    tracksError.value = null;
    if (!embeddedTracks.value.loaded) tracksLoading.value = true;
    await refreshEmbeddedTracks();
  }

  async function openEmbeddedAudioMenu(): Promise<void> {
    deps.audioTrackOpen.value = true;
    tracksError.value = null;
    if (!embeddedTracks.value.loaded) tracksLoading.value = true;
    await refreshEmbeddedTracks();
  }

  async function onSelectEmbeddedSubtitle(id: number | null): Promise<void> {
    const c = deps.controller();
    if (!c) return;
    try {
      await c.setEmbeddedSubtitleTrack(id);
      const track =
        id === null
          ? null
          : (embeddedTracks.value.text.find((t) => t.id === id) ?? null);
      // 记住偏好：语言码；「关闭字幕」落 null，下次起播保持关闭
      deps.setSubtitlePreferredLang(track?.language ?? null);
      toast.info(track ? `已切换字幕：${track.label}` : '字幕已关闭', 1500);
    } catch (e) {
      toast.info(toErrorShape(e, 'E_NOT_IMPLEMENTED').message);
    }
  }

  async function onSelectAudioTrack(id: number): Promise<void> {
    const c = deps.controller();
    if (!c) return;
    const track = embeddedTracks.value.audio.find((t) => t.id === id) ?? null;
    try {
      await c.setAudioTrack(id);
      if (track) {
        writeAudioLanguagePref(track.language ?? track.label);
        toast.info(`已切换音轨：${track.label}`, 1500);
      }
    } catch (e) {
      toast.info(toErrorShape(e, 'E_NOT_IMPLEMENTED').message);
    }
  }

  function openExternalSubtitleSheet(): void {
    deps.subtitleOpen.value = true;
  }

  /**
   * 字幕入口（控制条图标）：
   * - 原生引擎：打开内嵌字幕轨菜单（菜单底部可跳转外挂字幕与样式）
   * - WebView 引擎：维持原有外挂字幕面板
   */
  function openSubtitlePanel(): void {
    if (deps.engineIsNative()) {
      void openEmbeddedSubtitleMenu();
      return;
    }
    deps.subtitleOpen.value = true;
  }

  /**
   * `S`：有轨可切就直接切/关，一轨都没有时打开字幕面板——
   * 这键在没得切的情况下必须说句话，而不是什么都不发生。
   *
   * 关的是**当下真的在画的那条通道**：互锁之后两条通道不会同时有轨，所以先内嵌后外挂即可。
   * 都空着时才按引擎选起点（原生切内嵌轨，id 是数字；WebView 切外挂轨），与面板同一条落点，
   * `openSubtitlePanel()` 本身就按引擎分流，兜底不必再判一次。
   */
  async function toggleSubtitle(): Promise<void> {
    if (embeddedSubtitleOn.value) {
      await onSelectEmbeddedSubtitle(null);
      return;
    }
    if (externalSubtitleOn.value) {
      await deps.selectExternalSubtitle(null);
      return;
    }
    if (deps.engineIsNative()) {
      const first = embeddedTracks.value.text[0]?.id;
      if (first === undefined) {
        openSubtitlePanel();
        return;
      }
      await onSelectEmbeddedSubtitle(first);
      return;
    }
    const first = player.subtitles[0]?.id;
    if (!first) {
      openSubtitlePanel();
      return;
    }
    await deps.selectExternalSubtitle(first);
  }

  // EXT-07：解除轨道订阅（控制器销毁时也会清订阅表，这里显式断开避免闭包留着 View）
  onBeforeUnmount(() => {
    detachTrackSubscription?.();
    detachTrackSubscription = null;
  });

  return {
    embeddedTracks,
    tracksLoading,
    tracksError,
    subtitleOn,
    activeAudioTrack,
    audioChipLabel,
    subtitleTrackText,
    audioTrackText,
    bindEmbeddedTracks,
    refreshEmbeddedTracks,
    openEmbeddedAudioMenu,
    onSelectEmbeddedSubtitle,
    onSelectAudioTrack,
    openExternalSubtitleSheet,
    openSubtitlePanel,
    toggleSubtitle,
  };
}
