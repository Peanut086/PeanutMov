/**
 * 画面氛围光驱动（C-09 / P1-4 取样生命周期 / 原生引擎分流）
 *
 * 只做三件事：按固定频率取样、把四边颜色画到光晕画布上、拿不到像素时干净退出。
 *
 * 取样频率是模块常量而不是设置项（8Hz / 低端 4Hz），因为验收红线是"色调变化
 * 150ms 内跟上且帧率下降 <3fps"——把 Hz 暴露成滑条只会让人把它推到 30Hz。
 * 强度是设置项（0~100），只影响渐变峰值不透明度，不增加任何成本。
 *
 * 两条取样路按引擎分流：
 * - WebView 引擎：画 DOM 里的 `<video>`，光晕画在视频下层，靠视频底色透明在信箱区透出；
 * - 原生 ExoPlayer：DOM 里没有视频元素，走 `ExoPlayer.sampleFrameEdges`（PixelCopy 抓帧）；
 *   画面在 WebView 这层之上/之下都不透明，所以光晕按内容区矩形裁切，只画在信箱区。
 *
 * P1-4：取样时钟跟着页面生命周期与视频元素代次走：
 * - 页面不可见 → 停表并擦掉光晕（没人看的时候逐帧画渐变纯属白烧），回前台再起；
 * - 换了视频元素（换集/换线重建）→ 代次变了，旧色调作废、失败计数归零；
 * - WebView 引擎连续找不到视频元素 → 挂起 + 1Hz 存在性探测，元素回来就恢复，
 *   不再把"重建途中"误判成永久不通；
 * - 原生引擎 surface 暂时截不到（纯音频/切集途中）→ 同样挂起等恢复。
 */
import { onBeforeUnmount, ref, watch, type Ref } from 'vue';

import {
  AMBILIGHT_SAMPLE_H,
  AMBILIGHT_SAMPLE_W,
  edgesFromNative,
  glowCanvasSize,
  paintAmbilight,
  sampleEdges,
  type AmbilightEdges,
} from '@/player/AmbilightSampler';
import type { ContentBox } from '@/player/frameLuma';
import { ExoPlayer, type ExoFrameEdges } from '@/native/exoPlayerPlugin';
import { prefersReducedMotion } from '@/composables/useSpring';
import { isLowEndDevice } from '@/shared/deviceTier';

const HIGH_HZ = 8;
const LOW_HZ = 4;
/** 原生引擎每轮都要过桥 + PixelCopy 抓整帧，比 WebView 的 drawImage 贵一个量级，频率砍半 */
const NATIVE_HIGH_HZ = 4;
const NATIVE_LOW_HZ = 2;
/** ≈1.5s 内始终没有视频元素：WebView 引擎挂起等重建，原生引擎判死 */
const MISSING_LIMIT = 12;
/** 挂起后的存在性探测：只查元素 / 只问状态，不读像素 */
const PROBE_PERIOD_MS = 1000;

/**
 * 氛围光为什么用不了——提示文案要能对上原因，而不是笼统一句"不支持"。
 * - `no-video`：DOM 里没有视频元素，或原生引擎不支持截帧
 * - `no-pixels`：拿不到 2D 上下文，或画布被跨域视频污染
 * - `reduced-motion`：系统「减少动态效果」
 */
export type AmbilightBlockReason = 'no-video' | 'no-pixels' | 'reduced-motion';

export interface AmbilightOptions {
  /** 视频容器：WebView 引擎的氛围光只认这里存在的 `<video>`；原生引擎走桥取样，不看 DOM */
  host: Readonly<Ref<HTMLElement | null>>;
  canvas: Readonly<Ref<HTMLCanvasElement | null>>;
  enabled: Readonly<Ref<boolean>>;
  /** 0~100 */
  intensity: Readonly<Ref<number>>;
  /** 当前是否原生引擎：决定取样走 DOM 还是桥，以及"没有视频元素"怎么判 */
  native: Readonly<Ref<boolean>>;
}

export interface AmbilightApi {
  /** null = 正常在跑；非空 = 已自动关闭，调用方据此撤开关并提示 */
  blocked: Ref<AmbilightBlockReason | null>;
  /** 最近一次采样结果，供强度变化时立刻重画，也便于测试观测 */
  edges: Ref<AmbilightEdges | null>;
}

export function useAmbilight(options: AmbilightOptions): AmbilightApi {
  const { host, canvas, enabled, intensity, native } = options;
  const blocked = ref<AmbilightBlockReason | null>(null);
  const edges = ref<AmbilightEdges | null>(null);

  let timer: ReturnType<typeof setInterval> | null = null;
  let probeTimer: ReturnType<typeof setInterval> | null = null;
  let scratchCtx: CanvasRenderingContext2D | null = null;
  let missing = 0;
  let visible = typeof document === 'undefined' ? true : document.visibilityState !== 'hidden';
  /** 挂起 = 视频元素暂时不在（重建途中），路本身是通的 */
  let suspended = false;
  /** 上一次取样用的视频元素：换了元素就是换了一代，旧色调不能留着 */
  let lastVideo: HTMLVideoElement | null = null;
  /** 原生引擎：桥在飞的轮次直接跳过，避免请求排队 */
  let nativePending = false;
  /** 原生引擎：上一帧的 surface 代次，换了代旧色调作废 */
  let lastGeneration: number | null = null;
  /** 原生引擎：内容区在 host 里的归一化矩形（光晕只画在它外面） */
  let contentBox: ContentBox | null = null;
  let disposed = false;

  function periodMs(): number {
    if (native.value) return 1000 / (isLowEndDevice() ? NATIVE_LOW_HZ : NATIVE_HIGH_HZ);
    return 1000 / (isLowEndDevice() ? LOW_HZ : HIGH_HZ);
  }

  function ensureScratch(): CanvasRenderingContext2D | null {
    if (scratchCtx) return scratchCtx;
    if (typeof document === 'undefined') return null;
    const el = document.createElement('canvas');
    el.width = AMBILIGHT_SAMPLE_W;
    el.height = AMBILIGHT_SAMPLE_H;
    // 每帧都要读回像素，明确告诉浏览器别按 GPU 纹理优化
    scratchCtx = el.getContext('2d', { willReadFrequently: true });
    return scratchCtx;
  }

  function clearTimer(): void {
    if (timer === null) return;
    clearInterval(timer);
    timer = null;
  }

  function clearProbe(): void {
    if (probeTimer === null) return;
    clearInterval(probeTimer);
    probeTimer = null;
  }

  function clearLayer(): void {
    const el = canvas.value;
    el?.getContext('2d')?.clearRect(0, 0, el.width, el.height);
  }

  /** 拿不到帧：撤掉定时器与光晕层内容，但绝不影响播放本身 */
  function giveUp(reason: AmbilightBlockReason): void {
    blocked.value = reason;
    edges.value = null;
    contentBox = null;
    suspended = false;
    clearProbe();
    clearTimer();
    clearLayer();
  }

  /**
   * 原生回传的 box 相对的是 host（= `.player-surface`），而光晕画布带 inset 略大于它：
   * 用实测矩形换算成画布坐标，别把「-6%」抄成第二份常量。
   */
  function contentBoxInCanvas(el: HTMLCanvasElement): ContentBox | null {
    if (!contentBox) return null;
    const hostEl = host.value;
    if (!hostEl) return contentBox;
    const canvasRect = el.getBoundingClientRect();
    const hostRect = hostEl.getBoundingClientRect();
    if (canvasRect.width <= 0 || canvasRect.height <= 0 || hostRect.width <= 0 || hostRect.height <= 0) {
      return contentBox;
    }
    return {
      left: (hostRect.left + contentBox.left * hostRect.width - canvasRect.left) / canvasRect.width,
      top: (hostRect.top + contentBox.top * hostRect.height - canvasRect.top) / canvasRect.height,
      width: (contentBox.width * hostRect.width) / canvasRect.width,
      height: (contentBox.height * hostRect.height) / canvasRect.height,
    };
  }

  function paint(source: AmbilightEdges): void {
    const el = canvas.value;
    if (!el) return;
    const dpr = Math.min(window.devicePixelRatio || 1, isLowEndDevice() ? 1 : 1.5);
    const size = glowCanvasSize(el.clientWidth, el.clientHeight, dpr);
    if (el.width !== size.w || el.height !== size.h) {
      el.width = size.w;
      el.height = size.h;
    }
    const ctx = el.getContext('2d');
    if (ctx) paintAmbilight(ctx, source, size.w, size.h, intensity.value, contentBoxInCanvas(el));
  }

  /** 取样时钟的唯一开关：开着 + 没被判死 + 页面可见 + 不在挂起中，才建定时器 */
  function sync(): void {
    if (disposed) return;
    const live = enabled.value && blocked.value === null && visible && !prefersReducedMotion();
    if (live && !suspended) {
      clearProbe();
      if (timer === null) timer = setInterval(tick, periodMs());
      return;
    }
    if (timer !== null) {
      clearTimer();
      edges.value = null;
      clearLayer();
    }
    if (live && suspended) {
      if (probeTimer === null) probeTimer = setInterval(probe, PROBE_PERIOD_MS);
    } else {
      clearProbe();
    }
  }

  /** 挂起期间只查元素在不在，不做任何像素回读 */
  function probe(): void {
    if (native.value) {
      // 原生引擎：surface 回来没有 DOM 信号，直接问一次（桥内部有互斥，失败不算错误）
      void tickNative();
      return;
    }
    const video = host.value?.querySelector('video');
    if (!video || video.videoWidth <= 0 || video.readyState < 2) return;
    suspended = false;
    missing = 0;
    sync();
  }

  /** 原生引擎取样：PixelCopy 截帧 → 四边均色（与弹幕配色共用同一条管线） */
  async function tickNative(): Promise<void> {
    if (nativePending) return;
    nativePending = true;
    let result: ExoFrameEdges | null = null;
    try {
      result = await ExoPlayer.sampleFrameEdges();
    } catch {
      result = null;
    } finally {
      nativePending = false;
    }
    if (disposed || !enabled.value || !native.value) return;
    if (result === null || result.unsupported) {
      giveUp('no-video');
      return;
    }
    if (result.surfaceInvalid) {
      // surface 暂时截不到（纯音频/切集途中）：挂起等恢复，不判死
      if (!suspended) {
        suspended = true;
        missing = 0;
        edges.value = null;
        contentBox = null;
        clearLayer();
        sync();
      }
      return;
    }
    if (result.available !== true || !result.edges) return;
    const generation = result.generation;
    if (lastGeneration !== null && generation !== undefined && generation !== lastGeneration) {
      edges.value = null;
      clearLayer();
    }
    if (generation !== undefined) lastGeneration = generation;
    missing = 0;
    contentBox = result.box ?? null;
    const sampled = edgesFromNative(result.edges);
    edges.value = sampled;
    paint(sampled);
    if (suspended) {
      suspended = false;
      sync();
    }
  }

  function tick(): void {
    if (native.value) {
      void tickNative();
      return;
    }
    const video = host.value?.querySelector('video') ?? null;
    if (!video) {
      // WebView 引擎：换集/换线会把 video 拆了重建，这不是永久不通
      missing += 1;
      if (missing >= MISSING_LIMIT) {
        suspended = true;
        missing = 0;
        sync();
      }
      return;
    }
    if (lastVideo !== null && video !== lastVideo) {
      // 换了一代画面：上一代的色调与失败计数都作废（首次取样不算换代，层本来就是空的）
      edges.value = null;
      clearLayer();
    }
    lastVideo = video;
    missing = 0;
    // 首帧未到 / 正在缓冲不算失败，等下一个周期
    if (video.videoWidth <= 0 || video.readyState < 2) return;
    const ctx = ensureScratch();
    if (!ctx) {
      giveUp('no-pixels');
      return;
    }
    const sampled = sampleEdges(video, ctx);
    if (!sampled) {
      // 像素读不回来（跨域未开 CORS 会污染画布）：一次抖动都不会有，直接收摊
      giveUp('no-pixels');
      return;
    }
    edges.value = sampled;
    paint(sampled);
  }

  function onVisibility(): void {
    visible = document.visibilityState !== 'hidden';
    sync();
  }

  watch(
    [enabled, native],
    ([on]) => {
      if (!on) {
        suspended = false;
        clearProbe();
        clearTimer();
        clearLayer();
        contentBox = null;
        return;
      }
      // 系统减少动效：氛围光是持续变化的效果，归零而不是"变慢一点"
      if (prefersReducedMotion()) {
        blocked.value = 'reduced-motion';
        return;
      }
      blocked.value = null;
      suspended = false;
      missing = 0;
      lastVideo = null;
      lastGeneration = null;
      contentBox = null;
      sync();
    },
    { immediate: true },
  );

  // 强度改动立刻重画一次：不必等下一个采样周期
  watch(intensity, () => {
    if (timer !== null && edges.value) paint(edges.value);
  });

  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);

  onBeforeUnmount(() => {
    disposed = true;
    clearTimer();
    clearProbe();
    scratchCtx = null;
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
  });

  return { blocked, edges };
}