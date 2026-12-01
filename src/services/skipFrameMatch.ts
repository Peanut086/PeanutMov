/**
 * 跨版本片头/片尾边界的画面模板匹配（P2 · 纯函数，零 IO）
 *
 * 干什么：已知 A 版上「片头在 90s 结束」，求同一集 B 版上这个边界落在哪一秒。
 * 做法是在两边各采一帧序列，把 A 的每帧去 B 里找最像的一帧，得到一批候选偏移量，
 * **取中位数**当结论——单帧的巧合（黑场、台标、字幕闪一下）不该决定整条边界。
 *
 * 为什么不用更重的办法（光流、镜头切点检测）：这两版的画面本来就是同一份内容，
 * 差别只在两头多了别的东西与编码/亮度差异。粗粒度灰度向量的相似度足够判"像不像同一幕"，
 * 而且能在手机上用 `extractSeekFrames` 的 128px 缩略图跑完，不必解码整帧。
 *
 * 亮度/对比不参与判定：向量先减均值再算余弦，所以压制过黑、整体偏亮、色深不同都不影响得分，
 * 只有"画面内容不同"才会拉开距离。
 */

/** 一帧的采样结果：时刻（秒）+ 灰度向量（同一尺寸、0~1 归一） */
export interface FrameSample {
  sec: number;
  vector: number[];
}

/** 匹配结果：偏移量（B 减 A）、支撑该结论的帧对数与平均相似度 */
export interface FrameMatch {
  deltaSec: number;
  pairs: number;
  score: number;
}

/** 少于这么多帧对说得上话：一帧对上了可能是巧合 */
export const MIN_PAIRS = 3;
/** 平均相似度低于这个数就当"没匹配上"，宁可不校准也不能把边界挪歪 */
export const MIN_SCORE = 0.75;
/** 只在这个窗口内找对应帧：两版差得多于此已经不是"同一集的不同剪辑"，而是内容不同 */
export const MAX_ABS_DELTA_SEC = 180;
/** 落在中位数 ± 该秒数内的帧对算"互相印证" */
export const MATCH_TOLERANCE_SEC = 5;

function center(vector: number[]): number[] {
  let sum = 0;
  for (const v of vector) sum += v;
  const mean = sum / vector.length;
  return vector.map((v) => v - mean);
}

/**
 * 两帧的相似度（0~1）。用去均值余弦：与整体亮度、对比度、色深都无关，只对画面结构敏感。
 * 长度不一致 / 全黑（零方差）帧没有可比性，返回 0 让投票阶段自然把它排除。
 */
export function frameSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  const za = center(a);
  const zb = center(b);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < za.length; i += 1) {
    dot += za[i]! * zb[i]!;
    na += za[i]! * za[i]!;
    nb += zb[i]! * zb[i]!;
  }
  if (na <= 1e-9 || nb <= 1e-9) return 0;
  const cos = dot / Math.sqrt(na * nb);
  return Math.min(1, Math.max(0, (cos + 1) / 2));
}

/** 对 A 的每一帧，在 B 的窗口里找最像的一帧，返回偏移量与相似度 */
function bestOffsets(ref: FrameSample[], cand: FrameSample[], maxDelta: number) {
  const out: { delta: number; score: number }[] = [];
  for (const r of ref) {
    let best: { delta: number; score: number } | null = null;
    for (const c of cand) {
      const delta = c.sec - r.sec;
      if (delta < -maxDelta || delta > maxDelta) continue;
      const score = frameSimilarity(r.vector, c.vector);
      if (!best || score > best.score) best = { delta, score };
    }
    if (best) out.push(best);
  }
  return out;
}

function median(values: number[]): number {
  const sorted = [...values].sort((x, y) => x - y);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

/**
 * 求 B 相对 A 的边界偏移量（秒，可为负）。
 *
 * 中位数由**全部**帧对投票决定（哪怕半数帧对没对上，只要剩下的彼此印证就能定），
 * 但结论只由落在中位数邻域内的帧对计分：这样"整体平移 + 个别巧合"不会被拉偏，
 * 而"根本没有对应内容"会因为计分帧对不足或相似度不够而返回 null。
 */
export function matchOffset(
  ref: FrameSample[],
  cand: FrameSample[],
  opts: { maxDelta?: number; minPairs?: number; minScore?: number; tolerance?: number } = {},
): FrameMatch | null {
  if (ref.length === 0 || cand.length === 0) return null;
  const maxDelta = opts.maxDelta ?? MAX_ABS_DELTA_SEC;
  const minPairs = opts.minPairs ?? MIN_PAIRS;
  const minScore = opts.minScore ?? MIN_SCORE;
  const tolerance = opts.tolerance ?? MATCH_TOLERANCE_SEC;
  const pairs = bestOffsets(ref, cand, maxDelta);
  if (pairs.length < minPairs) return null;
  const delta = Math.round(median(pairs.map((p) => p.delta)));
  const agreeing = pairs.filter((p) => Math.abs(p.delta - delta) <= tolerance);
  if (agreeing.length < minPairs) return null;
  const score = agreeing.reduce((sum, p) => sum + p.score, 0) / agreeing.length;
  if (score < minScore) return null;
  return { deltaSec: delta, pairs: agreeing.length, score: Math.round(score * 1000) / 1000 };
}

/**
 * 把 A 版边界换算成 B 版边界；匹配失败返回 null（保持投影值，不改标记）。
 *
 * 结果必须仍在"可标记"的物理范围内，否则宁可不写——校准的意义是让边界更准，
 * 不是为了有个数而把片头推到片尾后面。
 */
export function boundaryFromMatch(
  refSec: number,
  match: FrameMatch | null,
  durationSec: number,
  limits: { minSec: number; maxSec: number },
): number | null {
  if (!match) return null;
  if (!Number.isFinite(refSec) || !Number.isFinite(durationSec) || durationSec <= 0) return null;
  const next = Math.round(refSec + match.deltaSec);
  if (next < limits.minSec || next > Math.min(limits.maxSec, durationSec - limits.minSec)) return null;
  return next;
}
