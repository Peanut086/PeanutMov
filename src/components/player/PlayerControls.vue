<script setup lang="ts">
/**
 * 播放 chrome（设计稿 ③ 顶栏 / ④ 底栏 / ⑦⑧ 就地弹层）
 *
 * - 顶栏：返回 + 身份簇（片名 / 一行状态摘要 + 缓冲绿点）+ 源身份徽标（源·线路·画质合成）
 *   + 字幕·弹幕·缓冲 chip 轨 + 锁定屏幕（一级入口，常驻可见）+ 更多
 *   （P-A 把画质与线路两枚 chip 并进徽标；P-C 的参数带落在竖屏 `pl-fold`——横屏没有 fold，
 *   这三枚就留在顶栏，入口只增不减。字幕读数由父级传 `subtitle-label`，与竖屏 pill 同口径）
 * - 底栏：进度簇（跳过条 → 时间行 → 轨道）+ 传输簇（上/播放/下）+ 视图簇（倍速·音量亮度·选集·全屏）
 * - 尺寸分档由 .pl-frame 的容器查询驱动，组件不再接 compact / immersive
 * - 倍速与音量亮度是就地弹层（非模态，留在 chrome 内）；选集/线路/字幕/更多交父级面板
 * - 显隐由 .pl-shell[data-chrome] 统一控制（opacity，不位移）
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";

import type { PlaybackRate, SkipBoundary, SkipTier } from "@/types";
import { RATE_OPTIONS } from "@/player/constants";
import { formatPlayerClock } from "@/shared/time";

import SeekBar from "@/components/player/SeekBar.vue";
import UiSlider from "@/components/ui/UiSlider.vue";
import UiTooltip from "@/components/ui/UiTooltip.vue";
import type { RhythmBand } from "@/player/cutRhythm";
import type { DanmakuDensityBand } from "@/player/danmakuDensity";
import IconBack from "@/components/icons/IconBack.vue";
import { useHaptic } from "@/composables/useHaptic";

const props = withDefaults(
  defineProps<{
    visible: boolean;
    title: string;
    /** 当前集序号（1 起）；单集影片传 0 */
    epIndex?: number;
    epTotal?: number;
    playing: boolean;
    waiting: boolean;
    currentTime: number;
    duration: number;
    /** 相对定位是否可靠；false 时进度条与键盘 seek 停用 */
    seekReliable?: boolean;
    /** 已缓冲到的秒数 */
    buffered: number;
    rate: PlaybackRate;
    canPrev: boolean;
    canNext: boolean;
    /** 单集影片隐藏上下集按钮（AC-42） */
    showEpisodeNav: boolean;
    fullscreen: boolean;
    subtitleActive: boolean;
    /** 字幕档位文本（如「简中」），空则按开关显示 开/关 */
    subtitleLabel?: string;
    qualityLabel: string;
    /** 当前线路名（chip 与摘要各用一次） */
    lineName?: string;
    /** P-A：源身份徽标第一段——在线给源站名，本地成品由父级直接写「本地文件」 */
    sourceTier?: string;
    /** 徽标配色走绿（本地）还是紫（在线）；与源段文字同一次判定，不在两处各算一遍 */
    localSource?: boolean;
    danmakuEnabled?: boolean;
    /** 弹幕那一格读数（「2096 条」/「未找到」/「超时」）：只写开关会把「没匹配到」念成「没打开」 */
    danmakuReading?: string;
    /** P-F：旁听席入口能否出现——弹幕开着且本集真有货才给（无数据 = 无入口） */
    sidecarAvailable?: boolean;
    /** P-F：当前是否已出画（第二段的高亮与 aria-pressed 都读这一枚） */
    sidecarOut?: boolean;
    /** 键盘/进度条步进秒数 */
    seekStep?: number;
    /** 音量 / 亮度（0~100 真值，落点由父级按 levelSource 决定） */
    volume?: number;
    brightness?: number;
    /** 屏幕已锁定：顶栏锁按钮换闭合图标 */
    locked?: boolean;
    /** 命中片头/片尾区间时浮出跳过条 */
    skipZone?: "intro" | "credits" | null;
    /** 跳过目标（片头结束时刻 / 片尾长度，秒） */
    skipTargetSec?: number;
    /** P1 三态：决定胶囊怎么说（已确认 / 沿用 / 疑似·点击采用）；null = 按已确认处理 */
    skipTier?: SkipTier | null;
    /** A-03：进度条胶片预览的缩略图（下标即格号，null = 未就绪） */
    film?: (string | null)[] | null;
    /** B-06：片头/片尾区间标记（秒）；P1 起带上两侧来历，进度条据此画实线或虚线 */
    marks?: {
      introEndSec: number | null;
      creditsStartSec: number | null;
      intro?: SkipBoundary | null;
      credits?: SkipBoundary | null;
    } | null;
    /** G-A03：进度条磁吸强度 0~100（0 = 关闭，与升级前一致） */
    seekDetent?: number;
    /** G-A03：进度条一格代表几分之几时长（= 胶片格数；0 = 无分段，不画刻度） */
    seekCells?: number;
    /** G-C05：镜头节奏带（null = 没有数据，进度条与升级前一致） */
    rhythm?: RhythmBand | null;
    /** X7：进度条弹幕密度带（null = 没有弹幕数据，进度条与升级前一致） */
    density?: DanmakuDensityBand | null;
  }>(),
  {
    epIndex: 0,
    epTotal: 0,
    seekReliable: true,
    subtitleLabel: "",
    lineName: "",
    sourceTier: "",
    localSource: false,
    danmakuEnabled: false,
    danmakuReading: "",
    sidecarAvailable: false,
    sidecarOut: false,
    seekStep: 10,
    volume: 100,
    brightness: 100,
    locked: false,
    skipZone: null,
    skipTargetSec: 0,
    skipTier: null,
    film: null,
    marks: null,
    seekDetent: 0,
    seekCells: 0,
    rhythm: null,
    density: null,
  },
);

const emit = defineEmits<{
  (e: "back"): void;
  (e: "toggle-play"): void;
  (e: "prev"): void;
  (e: "next"): void;
  (e: "seek", sec: number): void;
  (e: "seeking", sec: number): void;
  /** 透传 SeekBar 的拖动状态（控制条在此期间保持常驻） */
  (e: "scrub", active: boolean): void;
  (e: "set-rate", rate: number): void;
  (e: "set-volume", value: number): void;
  (e: "set-brightness", value: number): void;
  (e: "open-quality"): void;
  (e: "open-line"): void;
  (e: "open-subtitle"): void;
  (e: "open-episodes"): void;
  (e: "open-more"): void;
  (e: "toggle-danmaku"): void;
  /** P-F：弹幕整批搬到右列（出画）/ 移回画面 */
  (e: "toggle-sidecar"): void;
  (e: "toggle-fullscreen"): void;
  (e: "toggle-lock"): void;
  (e: "skip"): void;
  (e: "skip-dismiss"): void;
  /** 弹层打开期间暂停控制条自动隐藏；关闭后重新计时 */
  (e: "pause-auto-hide"): void;
  (e: "nudge"): void;
}>();

const { haptic } = useHaptic();
/** chip 的提示与 title 兜底同一出处，防两处漂移 */
const danmakuChipNote = computed(
  () => `弹幕：${props.danmakuEnabled ? props.danmakuReading || "开" : "关"}（点按开关）`,
);
const sidecarChipNote = computed(() =>
  props.sidecarOut ? "弹幕已出画，点按移回画面" : "把弹幕整批搬到右侧窄列，画面让出 25%",
);
const lockBtnNote = computed(() =>
  props.locked ? "解除屏幕锁定（K）" : "锁定屏幕（K）",
);

const rootRef = ref<HTMLElement | null>(null);
/** 就地弹层：同一时刻只开一个 */
const openPop = ref<"rate" | "av" | null>(null);

const rateLabel = computed(() => `${props.rate}x`);
const playLabel = computed(() =>
  props.waiting ? "缓冲中" : props.playing ? "暂停" : "播放",
);
const volLabel = computed(() =>
  props.volume <= 0 ? "静音" : String(Math.round(props.volume)),
);
const subtitleText = computed(
  () => props.subtitleLabel || (props.subtitleActive ? "开" : "关"),
);
const epText = computed(() =>
  props.epTotal > 1 ? `${props.epIndex}/${props.epTotal}` : "",
);
/** chip 位窄，线路名去掉「源·」前缀（摘要里仍给全名） */
const lineShort = computed(() => props.lineName.replace(/^源·/, ""));
/**
 * 源徽标那句补充说明。原先只挂在 :title 上：触屏没有悬浮提示，读屏也不念
 * span 的 title，等于这段话只对拿鼠标的人存在（X-B 补 aria-describedby 通道）。
 */
const sourceTierNote = computed(() =>
  props.localSource
    ? "本机成品文件，不经网络取址"
    : `来源：${props.sourceTier}`,
);
const bufferPercent = computed(() =>
  props.duration > 0
    ? Math.round(
        Math.min(100, Math.max(0, (props.buffered / props.duration) * 100)),
      )
    : 0,
);
/**
 * 绿点那一眼只回答「现在卡不卡」，与百分比读数分两个通道：
 * 已缓冲领先播放位置不足 10 秒、或正在等流，就降成琥珀——静置满格但取流跟不上时不说健康。
 */
const bufferStalled = computed(
  () => props.waiting || props.buffered - props.currentTime < 10,
);
const remainingSec = computed(() =>
  Math.max(0, props.duration - props.currentTime),
);
const remainingText = computed(() =>
  props.duration > 0 ? `剩余 ${formatPlayerClock(remainingSec.value)}` : "总时长未知",
);
/**
 * P1 三态文案：低置信沿用要说清「这不是本集标过的」，疑似档改口「点击采用」——
 * 那一档宿主不给自动跳，措辞必须让用户明白是按下去才生效。
 */
const SKIP_LABEL: Record<'intro' | 'credits', string> = {
  intro: "跳过片头",
  credits: "跳过片尾",
};
const SKIP_SUSPECT_LABEL: Record<'intro' | 'credits', string> = {
  intro: "疑似片头 · 点击采用",
  credits: "疑似片尾 · 点击采用",
};

const skipLabel = computed(() => {
  const zone = props.skipZone ?? "intro";
  if (props.skipTier === "suspect") return SKIP_SUSPECT_LABEL[zone];
  return props.skipTier === "inherited" ? `${SKIP_LABEL[zone]}（沿用）` : SKIP_LABEL[zone];
});
const miniProgress = computed(() =>
  props.duration > 0
    ? Math.min(100, Math.max(0, (props.currentTime / props.duration) * 100))
    : 0,
);

/**
 * G-A03：进度条刻度跨界给一次轻触觉，吸附到片头/片尾边界给一次中等触觉。
 * 触觉留在本组件而不是 SeekBar 里——SeekBar 不依赖 Pinia，现有几何单测才能继续裸挂。
 * 两档同帧触发时被 useHaptic 的 50ms 节流合成一次，不会叠成"嗡嗡响"。
 */
function onSeekDetent(kind: "tick" | "boundary"): void {
  haptic(kind === "boundary" ? "medium" : "light");
}
const miniBuffered = computed(() =>
  props.duration > 0
    ? Math.min(100, Math.max(0, (props.buffered / props.duration) * 100))
    : 0,
);
/** 滑杆已填充比例（webkit 轨道渐变靠它，与 thumb 位置同源） */
function togglePop(name: "rate" | "av"): void {
  haptic("light");
  openPop.value = openPop.value === name ? null : name;
}

function onTogglePlay(): void {
  haptic("light");
  emit("toggle-play");
}

function onRatePreset(value: number): void {
  haptic("light");
  emit("set-rate", value);
}

function onFineRate(v: number): void {
  emit("set-rate", v);
}

function onVolume(v: number): void {
  emit("set-volume", v);
}

function onBrightness(v: number): void {
  emit("set-brightness", v);
}

/* 弹层打开时停掉自动隐藏，关闭后重新计时；控制条被隐藏时一并收起弹层 */
watch(openPop, (value) => {
  if (value) emit("pause-auto-hide");
  else emit("nudge");
});

/**
 * 松手那一刻如果就地弹层还开着，紧接着再停一次计时：宿主结束拖动常驻时会重新
 * 登记隐藏，而弹层要的恰好是「开着就别收」——先让宿主跑完，再把那一发清掉。
 */
function onScrub(active: boolean): void {
  emit("scrub", active);
  if (!active && openPop.value !== null) emit("pause-auto-hide");
}
watch(
  () => props.visible,
  (value) => {
    if (!value) openPop.value = null;
  },
);

/** 点到弹层与它的触发按钮之外就收起（chrome 内其余按钮照常工作） */
function onDocPointerDown(ev: PointerEvent): void {
  if (!openPop.value) return;
  const target = ev.target as HTMLElement | null;
  if (target?.closest(".pl-cell--open")) return;
  openPop.value = null;
}

function onDocKeydown(ev: KeyboardEvent): void {
  if (ev.key !== "Escape" || !openPop.value) return;
  openPop.value = null;
  ev.stopPropagation();
}

onMounted(() => {
  document.addEventListener("pointerdown", onDocPointerDown, true);
  document.addEventListener("keydown", onDocKeydown, true);
});

onBeforeUnmount(() => {
  document.removeEventListener("pointerdown", onDocPointerDown, true);
  document.removeEventListener("keydown", onDocKeydown, true);
});
</script>

<template>
  <div ref="rootRef" class="pl-chrome">
    <!-- ③ 顶部 chrome：身份簇（左） + 内容层簇（右） + 锁屏/更多 -->
    <header class="pl-top">
      <button
        class="pl-ico"
        type="button"
        aria-label="返回"
        @click="emit('back')"
      >
        <IconBack :size="22" />
      </button>

      <div class="pl-top__id">
        <h1 class="pl-top__title truncate-1">{{ title }}</h1>
        <!-- 一行状态摘要替代分散的三段信息；窄容器只留集号与剩余时间 -->
        <p class="pl-top__meta">
          <template v-if="epText">
            <span class="pl-top__ep"
              ><span class="wide">第 </span>{{ epText
              }}<span class="wide"> 集</span></span
            >
            <span class="sep">·</span>
          </template>
          <span>{{ remainingText }}</span>
          <!-- P-A：缓冲绿点。总时长未知时既没有读数也没有点，免得凭猜画「健康」 -->
          <i
            v-if="duration > 0"
            class="pl-top__dot"
            :class="{ 'pl-top__dot--low': bufferStalled }"
            :title="`缓冲 ${bufferPercent}%${bufferStalled ? '（取流偏紧）' : ''}`"
          ></i>
          <span class="tail">
            <span class="pl-top__buf"
              ><span class="sep">·</span>缓冲 {{ bufferPercent }}%</span
            >
            <template v-if="lineName">
              <span class="sep">·</span>
              <span>{{ lineName }}</span>
            </template>
          </span>
        </p>
      </div>

      <div class="pl-top__chips">
        <!-- P-A｜源身份徽标：画质与线路两枚 chip 合成一条读数。两段的动作与升级前逐字一致
             （线路→抽屉「线路」页签，画质→抽屉「音画」页签），只去掉各占一格的注意力开销。
             源段说的是「这帧从哪来」，没有对应操作，因此保持不可点。 -->
        <div class="pl-src" :data-local="localSource ? '1' : undefined">
          <UiTooltip v-if="sourceTier" :label="sourceTierNote">
            <span
              class="pl-src__tier"
              :title="sourceTierNote"
              aria-describedby="pl-src-tier-note"
              >{{ sourceTier }}</span
            >
          </UiTooltip>
          <span v-if="sourceTier" id="pl-src-tier-note" class="sr-only">{{ sourceTierNote }}</span>
          <UiTooltip v-if="lineShort" label="切换线路（抽屉「线路」页签）">
            <button
              class="pl-src__part pl-src__part--line"
              type="button"
              aria-haspopup="dialog"
              :aria-label="`线路 ${lineShort}，切换线路`"
              title="切换线路（抽屉「线路」页签）"
              @click="emit('open-line')"
            >
              {{ lineShort }}
            </button>
          </UiTooltip>
          <UiTooltip label="画质与音画参数（抽屉「音画」页签首行）">
            <button
              class="pl-src__part"
              type="button"
              aria-haspopup="dialog"
              :aria-label="`画质 ${qualityLabel}，音画参数`"
              title="画质与音画参数（抽屉「音画」页签首行）"
              @click="emit('open-quality')"
            >
              {{ qualityLabel }}
            </button>
          </UiTooltip>
        </div>
        <UiTooltip label="字幕设置（抽屉「字幕」页签）">
          <button
            class="pl-chip pl-chip--sub"
            type="button"
            :aria-pressed="subtitleActive"
            @click="emit('open-subtitle')"
          >
            <span class="pl-chip__k">字幕</span
            ><span class="pl-chip__v">{{ subtitleText }}</span>
          </button>
        </UiTooltip>
        <!-- P-F｜弹幕 chip 的第二段「出画」：把整批弹幕搬进右列窄栏读。
             第一段的开关语义、读数与 title 逐字未动；第二段只在有货可听时出现。 -->
        <div class="pl-dmk">
          <UiTooltip :label="danmakuChipNote">
            <button
              class="pl-chip opt pl-chip--dmk"
              type="button"
              :aria-pressed="danmakuEnabled"
              :title="danmakuChipNote"
              @click="emit('toggle-danmaku')"
            >
              <span class="pl-chip__k">弹幕</span
              ><span class="pl-chip__v">{{
                danmakuEnabled ? danmakuReading || "开" : "关"
              }}</span>
            </button>
          </UiTooltip>
          <UiTooltip v-if="sidecarAvailable" :label="sidecarChipNote">
            <button
              class="pl-chip opt pl-chip--out"
              type="button"
              :aria-pressed="sidecarOut"
              :title="sidecarChipNote"
              @click="emit('toggle-sidecar')"
            >
              出画
            </button>
          </UiTooltip>
        </div>
        <!-- 实时码率当前引擎读不到，这一格诚实显示缓冲水位 -->
        <UiTooltip label="缓冲水位">
          <span
            class="pl-chip pl-chip--static pl-chip--net opt"
            title="缓冲水位"
          >
            <span class="pl-chip__v">缓冲 {{ bufferPercent }}%</span>
          </span>
        </UiTooltip>
      </div>

      <!-- 锁定屏幕：一级入口常驻顶栏（藏在「更多」里等于找不到） -->
      <UiTooltip :label="lockBtnNote">
        <button
          class="pl-ico"
          type="button"
          :aria-pressed="locked"
          :aria-label="locked ? '解除屏幕锁定' : '锁定屏幕'"
          :title="lockBtnNote"
          @click="emit('toggle-lock')"
        >
          <svg
            v-if="!locked"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
            aria-hidden="true"
          >
            <rect x="5" y="11" width="14" height="9" rx="2.4" />
            <path d="M8.5 11V8a3.5 3.5 0 0 1 7 0" />
          </svg>
          <svg
            v-else
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
            aria-hidden="true"
          >
            <rect x="5" y="11" width="14" height="9" rx="2.4" />
            <path d="M8.5 11V8a3.5 3.5 0 0 1 7 0v3" />
          </svg>
        </button>
      </UiTooltip>

      <button
        class="pl-ico pl-ico--more"
        type="button"
        aria-label="更多"
        aria-haspopup="dialog"
        @click="emit('open-more')"
      >
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <circle cx="5" cy="12" r="2" />
          <circle cx="12" cy="12" r="2" />
          <circle cx="19" cy="12" r="2" />
        </svg>
      </button>
    </header>

    <!-- ④ 底部 chrome：进度簇 + 传输簇 + 视图簇 -->
    <footer class="pl-bottom">
      <!-- 进度簇：跳过条（条件出现） → 时间行 → 轨道 -->
      <div class="pl-timeline">
        <div v-if="skipZone" class="pl-skip" :class="{ 'pl-skip--suspect': skipTier === 'suspect' }">
          <button class="pl-skip__btn" type="button" @click="emit('skip')">
            <span>{{ skipLabel }}</span>
            <!-- 就是宿主「跳过」会去的地方：疑似片尾那档给的是正片结尾，与点击采用后的落点一致 -->
            <span class="num">{{ formatPlayerClock(skipTargetSec) }}</span>
          </button>
          <button
            class="pl-skip__dismiss"
            type="button"
            aria-label="本集不再提示"
            @click="emit('skip-dismiss')"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              aria-hidden="true"
            >
              <path d="M6 6l12 12M18 6 6 18" />
            </svg>
          </button>
        </div>

        <SeekBar
          :current-time="currentTime"
          :duration="duration"
          :buffered="buffered"
          :disabled="waiting && duration === 0"
          :seek-enabled="seekReliable"
          :seek-step="seekStep"
          :film="film"
          :marks="marks"
          :detent="seekDetent"
          :cells="seekCells"
          :rhythm="rhythm"
          :density="density"
          @seek="emit('seek', $event)"
          @seeking="emit('seeking', $event)"
          @scrub="onScrub"
          @detent="onSeekDetent"
        />
      </div>

      <div class="pl-row">
        <button
          v-if="showEpisodeNav"
          class="pl-btn"
          type="button"
          aria-label="上一集"
          :disabled="!canPrev"
          @click="emit('prev')"
        >
          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M19 5.6v12.8L9.4 12Z" />
            <rect x="5" y="5.6" width="2.2" height="12.8" rx="1" />
          </svg>
        </button>

        <button
          class="pl-btn pl-btn--play"
          type="button"
          :data-busy="waiting ? '1' : '0'"
          :aria-label="playLabel"
          :aria-busy="waiting ? 'true' : undefined"
          @click="onTogglePlay"
        >
          <svg
            v-if="!playing"
            viewBox="0 0 24 24"
            fill="currentColor"
            aria-hidden="true"
          >
            <path
              d="M7 4.6c0-1.4 1.6-2.3 2.8-1.5l9.4 7.4c1 .8 1 2.2 0 3L9.8 20.9C8.6 21.7 7 20.8 7 19.4Z"
            />
          </svg>
          <svg
            v-else
            viewBox="0 0 24 24"
            fill="currentColor"
            aria-hidden="true"
          >
            <rect x="6" y="4.5" width="4" height="15" rx="1.3" />
            <rect x="14" y="4.5" width="4" height="15" rx="1.3" />
          </svg>
        </button>

        <button
          v-if="showEpisodeNav"
          class="pl-btn"
          type="button"
          aria-label="下一集"
          :disabled="!canNext"
          @click="emit('next')"
        >
          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M5 5.6v12.8L14.6 12Z" />
            <rect x="16.8" y="5.6" width="2.2" height="12.8" rx="1" />
          </svg>
        </button>

        <div class="pl-row__end">
          <!-- 倍速弹层：预设档 + 精细滑杆（靠右缘，弹层右对齐避免溢出画面） -->
          <div
            class="pl-cell pl-cell--end"
            :class="{ 'pl-cell--open': openPop === 'rate' }"
          >
            <UiTooltip label="调整倍速（预设档与精细滑杆）">
              <button
                class="pl-btn"
                type="button"
                aria-haspopup="dialog"
                :aria-expanded="openPop === 'rate'"
                @click="togglePop('rate')"
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.8"
                  stroke-linecap="round"
                  aria-hidden="true"
                >
                  <path d="M4.6 17a8.4 8.4 0 1 1 14.8 0" />
                  <path d="M12 17v-.2M15.6 11.4 13 13.6" />
                </svg>
                <span class="pl-btn__val">{{ rateLabel }}</span>
              </button>
            </UiTooltip>
            <div
              class="pl-pop"
              :open="openPop === 'rate' || null"
              role="dialog"
              aria-label="倍速"
            >
              <p class="pl-pop__head">
                <span>倍速</span><b>{{ rateLabel }}</b>
              </p>
              <div class="pl-pop__grid pl-pop__grid--wrap">
                <button
                  v-for="option in RATE_OPTIONS"
                  :key="option"
                  class="pl-mini-btn"
                  type="button"
                  :aria-pressed="option === rate"
                  @click="onRatePreset(option)"
                >
                  {{ option }}x
                </button>
              </div>
              <div class="pl-rng__row">
                <UiSlider
                  class="pl-rng"
                  tone="player"
                  :min="0.5"
                  :max="2"
                  :step="0.05"
                  :model-value="rate"
                  label="精细倍速"
                  @update:model-value="onFineRate($event as number)"
                />
              </div>
            </div>
          </div>

          <!-- 音量 + 亮度合并弹层（手势仍然可用，这里是可发现入口） -->
          <div
            class="pl-cell pl-cell--vol"
            :class="{ 'pl-cell--open': openPop === 'av' }"
          >
            <button
              class="pl-btn"
              type="button"
              aria-haspopup="dialog"
              :aria-expanded="openPop === 'av'"
              aria-label="音量与亮度"
              @click="togglePop('av')"
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="1.8"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path d="M4 9.5h3.2L12 5.5v13l-4.8-4H4Z" />
                <path d="M15.4 9a4.2 4.2 0 0 1 0 6" />
                <path d="M18 6.6a7.6 7.6 0 0 1 0 10.8" />
              </svg>
              <span class="pl-btn__val">{{ volLabel }}</span>
            </button>
            <div
              class="pl-pop"
              :open="openPop === 'av' || null"
              role="dialog"
              aria-label="音量与亮度"
            >
              <div>
                <p class="pl-pop__head">
                  <span>音量</span><b>{{ Math.round(volume) }}%</b>
                </p>
                <div class="pl-rng__row">
                  <UiSlider
                    class="pl-rng"
                    tone="player"
                    :max="100"
                    :model-value="volume"
                    label="音量"
                    @update:model-value="onVolume($event as number)"
                  />
                </div>
              </div>
              <div>
                <p class="pl-pop__head">
                  <span>亮度</span><b>{{ Math.round(brightness) }}%</b>
                </p>
                <div class="pl-rng__row">
                  <UiSlider
                    class="pl-rng"
                    tone="player"
                    :max="100"
                    :model-value="brightness"
                    label="亮度"
                    @update:model-value="onBrightness($event as number)"
                  />
                </div>
              </div>
              <p class="pl-pop__head pl-pop__head--note">
                <span>在画面上竖向拖动同样可调：左半屏亮度、右半屏音量</span>
              </p>
            </div>
          </div>

          <button
            class="pl-btn pl-btn--eps"
            type="button"
            aria-label="选集与线路"
            @click="emit('open-episodes')"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              aria-hidden="true"
            >
              <path d="M4 7h11M4 12h11M4 17h7" />
              <path d="M18.5 9.5 21 12l-2.5 2.5" />
            </svg>
            <span class="pl-btn__val">{{ epText || "选集" }}</span>
          </button>

          <button
            class="pl-btn"
            type="button"
            :aria-label="fullscreen ? '退出全屏' : '进入全屏'"
            @click="emit('toggle-fullscreen')"
          >
            <svg
              v-if="!fullscreen"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.9"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M4 9V4h5M20 15v5h-5M15 4h5v5M9 20H4v-5" />
            </svg>
            <svg
              v-else
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.9"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M9 4v5H4M15 20v-5h5M20 9h-5V4M4 15h5v5" />
            </svg>
          </button>
        </div>
      </div>
    </footer>

    <!-- 控制条隐藏时的微进度（画面底缘 3px，让「画面还在走」可被感知） -->
    <div v-if="duration > 0" class="pl-mini" aria-hidden="true">
      <i class="pl-mini__buf" :style="{ width: `${miniBuffered}%` }" />
      <i class="pl-mini__played" :style="{ width: `${miniProgress}%` }" />
    </div>
  </div>
</template>
