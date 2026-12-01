/**
 * 跨版本片头/片尾自动校准（P2 · 编排层）
 *
 * 触发点只有一个：**下载完成**。这时新那一版的成品文件一定在本地，而"另一版还留在本机"
 * 也是能做画面比对的前提（`extractSeekFrames` 只能读本地容器），所以不挂在播放链路上——
 * 在线播放时锚点文件多半早删了，硬凑只会变成瞎猜。
 *
 * 四条纪律：
 * - **人工值不被瞎猜盖掉**：校准只落按指纹的 kv 行，读侧 `applyOverlay` 按置信比较——同指纹直传与本集
 *   人工值（0.9/1.0）永远压过机器值（上限 `CONFIDENCE_CALIBRATED_MAX`）。只有跨时长投影把人工值扣到
 *   机器值以下时校准才修正它，那是"直接量这一份素材"换来的更硬证据，不是无视锁定；
 * - **匹配不上就不写**：帧对不足或相似度不够时保留原投影值，"没有校准"远好过"校准歪了"；
 * - **串行**：同一集同时只跑一路，多集排队。抽帧要解码视频，并发跑会把前台播放拖卡；
 * - **不阻塞**：入队即返回，任何一步失败只写日志。校准是锦上添花，不该让下载/播放等它。
 *
 * IO 与解码全部走注入的依赖：单测里换成长度确定的假帧，就能只验编排（排队、跳过、写库口径）。
 */
import { MAX_FRAMES_PER_CALL, extractSeekFrames } from '@/native/mediaToolPlugin';
import { getCalibration, putCalibration } from '@/services/skipCalibration';
import { boundaryFromMatch, matchOffset, type FrameMatch, type FrameSample } from '@/services/skipFrameMatch';
import { confidenceFromMatch, MIN_CREDITS_TAIL_SEC, MIN_INTRO_SEC } from '@/services/skipProjection';
import { skipMarkService } from '@/services/skipMarkService';
import { logger } from '@/shared/logger';
import type { SkipCalibration, SkipMarkRecord } from '@/types';

/** 每侧在锚点边界前后各取多宽的窗（秒）：多出来的内容几乎都紧贴边界 */
export const SAMPLE_SPAN_SEC = 45;
/** 采样步长（秒）：15s 足够跨过片头曲的镜头切换，又不会让一次校准解上百帧 */
export const SAMPLE_STEP_SEC = 15;
/** 只在这个偏移量内找对应画面：超出说明不是"同一集的另一种剪辑" */
export const MAX_CALIBRATE_DELTA_SEC = 120;

/** 一次校准任务：新下载的这一版 + 可作为参照的那一版 + 边界来源记录 */
export interface CalibrateJob {
  showKey: string;
  /** 必须是真实集号：整季通用锚点（-1）没法用画面比对，内容本来就不是同一集 */
  episodeNumber: number;
  mediaId: string;
  /** 新版的条目标题（标记按作品身份键落库，不能拿 showKey 冒充标题） */
  title?: string | null;
  /** 新版成品路径（相对 `Directory.Data`，与下载任务同源） */
  targetPath: string;
  /** 锚点版成品路径 */
  anchorPath: string;
  /** 新版时长（秒）——写记录时当分母 */
  durationSec: number;
  /** 新版内容指纹（写进 `originDigest`，之后这一版走 L1 直传） */
  digest?: string | null;
  anchor: SkipMarkRecord;
}

export interface CalibrateDeps {
  sampleFrames: (path: string, timesMs: number[]) => Promise<(string | null)[] | null>;
  decodeFrame: (dataUrl: string) => Promise<number[] | null>;
  /** 读已有校准行（保留 `createdAt`，重算只更新时间） */
  get: (digest: string) => Promise<SkipCalibration | null>;
  /** 落一行按指纹的校准结果（kv）；返回 false = 没写 */
  put: (row: SkipCalibration) => Promise<boolean>;
}

export interface CalibrateOutcome {
  episodeNumber: number;
  introDeltaSec: number | null;
  creditsDeltaSec: number | null;
  saved: boolean;
  reason?: 'no-boundary' | 'no-frames' | 'no-match';
}

/** 采样时刻表：中心点前后各 `span` 秒，两端都收进正片范围内 */
export function sampleTimes(
  center: number,
  durationSec: number,
  span = SAMPLE_SPAN_SEC,
  step = SAMPLE_STEP_SEC,
): number[] {
  const from = Math.max(0, Math.round(center - span));
  const to = Math.min(Math.max(0, durationSec - 1), Math.round(center + span));
  const out: number[] = [];
  for (let t = from; t <= to; t += step) out.push(t);
  if (out.length === 0) out.push(Math.min(Math.max(0, Math.round(center)), Math.max(0, durationSec - 1)));
  return out;
}

/** 两侧时刻合并成一次抽帧请求（同一次调用要串行解码，能少跑一轮就少跑一轮） */
function mergedTimes(sides: number[][], step: number): number[] {
  const set = new Set<number>();
  for (const side of sides) for (const t of side) set.add(t);
  const sorted = [...set].sort((a, b) => a - b);
  // 去掉与上一点距离不足半步的重复采样，免得把同一帧解两遍
  return sorted.filter((t, i) => i === 0 || t - sorted[i - 1]! >= step / 2);
}

function vectorsOf(times: number[], decoded: (number[] | null)[]): FrameSample[] {
  const out: FrameSample[] = [];
  for (let i = 0; i < times.length; i += 1) {
    const vector = decoded[i];
    if (vector && vector.length > 0) out.push({ sec: times[i]!, vector });
  }
  return out;
}

async function sampleFile(
  path: string,
  times: number[],
  deps: CalibrateDeps,
): Promise<FrameSample[]> {
  const decoded: (number[] | null)[] = [];
  // 原生一次最多 24 点，超了是整条请求被拒（不是截断）：两侧边界铺开就是 40+ 点，必须切片。
  // 片间仍然串行 await，交给原生那条 frameWorker 单线程排队，并行只会把前台播放拖得更卡。
  for (let i = 0; i < times.length; i += MAX_FRAMES_PER_CALL) {
    const chunk = times.slice(i, i + MAX_FRAMES_PER_CALL);
    const urls = await deps.sampleFrames(path, chunk.map((t) => t * 1000));
    if (!urls) return [];
    for (let j = 0; j < chunk.length; j += 1) {
      const url = urls[j];
      decoded.push(url ? await deps.decodeFrame(url) : null);
    }
  }
  return vectorsOf(times, decoded);
}

/**
 * 跑一次校准（两侧各自匹配，能匹配上几侧写几侧）。
 *
 * 返回 `saved: false` 的三种原因都各有含义：锚点两侧都没数、本机读不到帧（文件被清/插件不可用）、
 * 帧读到了但对不上。调用方只关心"要不要写库"，原因进日志与结果对象，便于真机取证。
 */
export async function calibrateJob(job: CalibrateJob, deps: CalibrateDeps): Promise<CalibrateOutcome> {
  const empty: CalibrateOutcome = {
    episodeNumber: job.episodeNumber,
    introDeltaSec: null,
    creditsDeltaSec: null,
    saved: false,
  };
  const refIntro = job.anchor.introEndSec;
  const refCredits = job.anchor.creditsStartSec;
  if (refIntro === null && refCredits === null) return { ...empty, reason: 'no-boundary' };

  const refBase = job.anchor.refDurationSec > 0 ? job.anchor.refDurationSec : job.durationSec;
  const introAt = refIntro ?? 0;
  const creditsAt = refCredits ?? refBase;
  // 锚点侧只看边界邻域（那里内容必然相同，是"模板"）；目标侧要铺开一个偏移窗口，
  // 因为多出来的前情提要/花絮正好把对应画面推开了若干秒，窗口上限由 MAX_CALIBRATE_DELTA_SEC 定。
  const anchorTimes = mergedTimes(
    [
      refIntro === null ? [] : sampleTimes(introAt, refBase),
      refCredits === null ? [] : sampleTimes(creditsAt, refBase),
    ],
    SAMPLE_STEP_SEC,
  );
  const wide = SAMPLE_SPAN_SEC + MAX_CALIBRATE_DELTA_SEC;
  const targetTimes = mergedTimes(
    [
      refIntro === null ? [] : sampleTimes(introAt, job.durationSec, wide),
      refCredits === null ? [] : sampleTimes(creditsAt, job.durationSec, wide),
    ],
    SAMPLE_STEP_SEC,
  );

  const anchorFrames = await sampleFile(job.anchorPath, anchorTimes, deps);
  const targetFrames = await sampleFile(job.targetPath, targetTimes, deps);
  if (anchorFrames.length === 0 || targetFrames.length === 0) return { ...empty, reason: 'no-frames' };

  const matchSide = (center: number, refSec: number): { match: FrameMatch; sec: number } | null => {
    const match = matchOffset(
      anchorFrames.filter((f) => Math.abs(f.sec - center) <= SAMPLE_SPAN_SEC + 1),
      targetFrames.filter((f) => Math.abs(f.sec - center) <= SAMPLE_SPAN_SEC + MAX_CALIBRATE_DELTA_SEC + 1),
      { maxDelta: MAX_CALIBRATE_DELTA_SEC },
    );
    // 边界必须在正片范围内：越界的匹配等于"没匹配上"，写进去只会让胶囊卡在片头片尾
    const sec = boundaryFromMatch(refSec, match, job.durationSec, {
      minSec: MIN_INTRO_SEC,
      maxSec: job.durationSec - MIN_CREDITS_TAIL_SEC,
    });
    return sec === null || !match ? null : { match, sec };
  };
  const intro = refIntro === null ? null : matchSide(introAt, refIntro);
  const credits = refCredits === null ? null : matchSide(creditsAt, refCredits);
  if (intro === null && credits === null) return { ...empty, reason: 'no-match' };
  if (intro !== null && credits !== null && intro.sec >= credits.sec) {
    return { ...empty, reason: 'no-match' };
  }
  // 没有指纹就没有落脚点：校准结果按素材存，指纹缺失时写下去也永远读不到
  const digest = job.digest ?? null;
  if (!digest) return { ...empty, reason: 'no-match' };

  const matched = [intro, credits].filter((m): m is { match: FrameMatch; sec: number } => m !== null);
  // 两侧各跑一次匹配，置信按较弱那侧折算：一侧蒙对不该让整行都显得可信
  const score = Math.min(...matched.map((m) => m.match.score));
  const pairs = Math.min(...matched.map((m) => m.match.pairs));
  const previous = await deps.get(digest);
  const saved = await deps.put({
    digest,
    showKey: job.showKey,
    episodeNumber: job.episodeNumber,
    introEndSec: intro?.sec ?? null,
    creditsStartSec: credits?.sec ?? null,
    refDurationSec: Math.round(job.durationSec),
    score,
    pairs,
    confidence: confidenceFromMatch(score),
    createdAt: previous?.createdAt ?? Date.now(),
    updatedAt: Date.now(),
  });
  return {
    episodeNumber: job.episodeNumber,
    introDeltaSec: intro ? intro.sec - refIntro! : null,
    creditsDeltaSec: credits ? credits.sec - refCredits! : null,
    saved,
  };
}

/* ---------- 默认依赖（真机解码：JPEG → 16x16 灰度向量） ---------- */

const GRID = 16;

function decodeFrameDefault(dataUrl: string): Promise<number[] | null> {
  if (typeof Image === 'undefined' || typeof document === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    const image = new Image();
    image.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = GRID;
        canvas.height = GRID;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) {
          resolve(null);
          return;
        }
        ctx.drawImage(image, 0, 0, GRID, GRID);
        const data = ctx.getImageData(0, 0, GRID, GRID).data;
        const vector: number[] = new Array(GRID * GRID);
        for (let i = 0, p = 0; i < vector.length; i += 1, p += 4) {
          // Rec.601 亮度：比"三通道均值"更贴近人眼对画面结构的感知，也省掉色彩差异带来的噪声
          vector[i] = (data[p]! * 0.299 + data[p + 1]! * 0.587 + data[p + 2]! * 0.114) / 255;
        }
        resolve(vector);
      } catch {
        resolve(null);
      }
    };
    image.onerror = () => resolve(null);
    image.src = dataUrl;
  });
}

const defaultDeps: CalibrateDeps = {
  // 96px / 55 质量：够算 16x16 灰度结构，又不至于为一集解出几十张大图
  sampleFrames: (path, timesMs) => extractSeekFrames(path, timesMs, 96, 55),
  decodeFrame: decodeFrameDefault,
  get: (digest) => getCalibration(digest),
  put: (row) => putCalibration(row),
};

/* ---------- 串行队列 ---------- */

const queue: CalibrateJob[] = [];
const queued = new Set<string>();
let running: Promise<void> | null = null;

function jobKey(job: CalibrateJob): string {
  // 带指纹：同一集的两条线路可能共用 mediaId，只按集号去重会把第二个版本当成重复请求丢掉
  return `${job.showKey}:${job.episodeNumber}:${job.mediaId}:${job.digest ?? ''}`;
}

/**
 * 入队一次校准（下载完成回调调这里）。同集同版本重复入队会被去掉——
 * 断点续传、复检、手动"立即校准"都可能连着报同一集。
 */
export function enqueueCalibration(job: CalibrateJob): boolean {
  if (job.episodeNumber <= 0) return false;
  const key = jobKey(job);
  if (queued.has(key)) return false;
  queued.add(key);
  queue.push(job);
  return true;
}

async function drain(deps: CalibrateDeps): Promise<void> {
  while (queue.length > 0) {
    const job = queue.shift()!;
    queued.delete(jobKey(job));
    try {
      const outcome = await calibrateJob(job, deps);
      if (outcome.saved && job.digest) {
        // 正在播同一版文件时（比如边下边播）要立刻用上新结果，别等下次进播放页
        await skipMarkService.invalidateCalibration(job.digest);
        logger.info(
          '片头/片尾自动校准已写入',
          `show=${job.showKey} ep=${job.episodeNumber} intro=${outcome.introDeltaSec}s credits=${outcome.creditsDeltaSec}s`,
        );
      } else if (outcome.reason === 'no-frames') {
        // 一帧都取不到 = 参照件被清或抽帧能力不通，属于"整条链路白搭"，必须留在生产日志里
        logger.warn('片头/片尾自动校准取不到帧', `show=${job.showKey} ep=${job.episodeNumber}`);
      } else {
        logger.debug('片头/片尾自动校准未落笔', { ep: job.episodeNumber, reason: outcome.reason ?? 'skipped' });
      }
    } catch (e) {
      logger.warn('片头/片尾自动校准失败（保留原投影值）', (e as Error)?.message ?? String(e));
    }
  }
}

/**
 * 排空队列（同一时刻只跑一路）。返回的 promise 在队列清空后 resolve；
 * 已有另一处在跑时直接挂到那一处，避免两个 drain 抢同一批任务。
 */
export function runCalibrationQueue(deps: CalibrateDeps = defaultDeps): Promise<void> {
  running ??= drain(deps).finally(() => {
    running = null;
  });
  return running;
}

/** 测试用：看清队列状态并复位（不影响库里的记录） */
export function pendingCalibrations(): number {
  return queue.length;
}

export function resetCalibrationQueue(): void {
  queue.length = 0;
  queued.clear();
  running = null;
}
