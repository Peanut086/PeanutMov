/**
 * 台词搜索的纯逻辑（X6）
 *
 * 只搜「文本到得了页面这边」的字幕：侧车轨、远程轨、手动挂载的本地轨——它们在 JS 侧解析成
 * `ParsedCue[]`（MD-04 批次 E 之后 ASS 也在这条链上）。原生引擎选的内嵌轨由 ExoPlayer 渲染，
 * 页面只拿到轨道元数据，没有 cue，所以搜不到；这个边界在面板里明说，不假装支持。
 *
 * 匹配口径与 X2 弹幕屏蔽词一致：**空白分词后逐词都要命中**（子串包含，忽略大小写）。
 * 长句用户记不全，分隔词既放宽了召回，又不会把「不」这类常见字单独当命中。
 */
import type { ParsedCue } from '@/player/SrtConverter';

export interface LineHit {
  /** 在 cue 数组里的下标 */
  index: number;
  startSec: number;
  endSec: number;
  text: string;
  /** 命中词在 `text` 里的区间，供高亮；靠空白折叠才命中的词不给区间（宁缺毋滥） */
  ranges: Array<[number, number]>;
}

export interface LineSearchResult {
  hits: LineHit[];
  /** 命中总数：列表被截断时，界面仍能念「共 N 处，只显示前 M 处」 */
  total: number;
  truncated: boolean;
}

/** 一次最多给这么多条：再多没人看，也让长轨的首屏不必渲染上千行 */
export const LINE_SEARCH_LIMIT = 80;

/** 单个命中最多标这几处：搜「的」这种字时高亮会盖满整行 */
const MAX_RANGES_PER_HIT = 6;

/** 句读不参与检索：抄半句话时尾随的逗号顿号不该变成检索词 */
const PUNCTUATION = /[.,;:!?、，。：；！？…—·~～]/g;

/** 分词：与匹配同一口径，面板可用它判「算不算一次有效搜索」 */
export function lineQueryTerms(query: string): string[] {
  return normalizeLineText(query)
    .split(' ')
    .map((term) => term.replace(PUNCTUATION, ''))
    .filter(Boolean);
}

/** 折叠空白 + 转小写：只在判命中时用，长度会变，所以不能拿它算高亮位置 */
function normalizeLineText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * 高亮区间在**界面上那句的原文**上量（trim 后、转小写，长度不变），这样界面按下标切片就是对的字。
 * 若某个词只在折叠空白的形态下命中（`the  end` 搜 `the end`），这里找不到就不标——
 * 少一处高亮比标错位置诚实。
 */
function rangesOf(lower: string, terms: string[]): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const term of terms) {
    if (!term) continue;
    let from = 0;
    for (;;) {
      const at = lower.indexOf(term, from);
      if (at < 0) break;
      out.push([at, at + term.length]);
      from = at + Math.max(1, term.length);
      if (out.length >= MAX_RANGES_PER_HIT) return mergeRanges(out);
    }
  }
  return mergeRanges(out);
}

function mergeRanges(ranges: Array<[number, number]>): Array<[number, number]> {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push([range[0], range[1]]);
  }
  return merged;
}

/**
 * 全量扫一遍 cue：字幕轨量级在千条，比一次网络请求便宜得多。
 * 命中按时间先后排（就是数组顺序），跳着看台词时这个顺序才是能读的。
 */
export function searchSubtitleLines(
  cues: readonly ParsedCue[],
  query: string,
  limit: number = LINE_SEARCH_LIMIT,
): LineSearchResult {
  const terms = lineQueryTerms(query);
  if (terms.length === 0) return { hits: [], total: 0, truncated: false };
  const hits: LineHit[] = [];
  let total = 0;
  for (let index = 0; index < cues.length; index += 1) {
    const cue = cues[index];
    if (!cue || !Number.isFinite(cue.startSec) || !cue.text) continue;
    const normalized = normalizeLineText(cue.text);
    if (!normalized) continue;
    if (!terms.every((term) => normalized.includes(term))) continue;
    total += 1;
    if (hits.length >= limit) continue;
    // 高亮区间必须在**界面上要显示的那段文本**上量：先 trim 再量，否则 cue 自带的行首空白
    // 会让下标整体偏移，界面按区间切出来的就不是命中的词。
    const shown = cue.text.trim();
    const lower = shown.toLowerCase();
    hits.push({
      index,
      startSec: cue.startSec,
      endSec: cue.endSec,
      text: shown,
      ranges: rangesOf(lower, terms),
    });
  }
  return { hits, total, truncated: total > hits.length };
}

/** 跳转落点：就是这条 cue 的开始时刻，不做整秒取整（取整本身就要吃掉最多 0.5s 偏差） */
export function lineJumpSec(hit: LineHit): number {
  return hit.startSec;
}
