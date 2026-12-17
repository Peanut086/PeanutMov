/**
 * 平台搜索结果选片：片名精度与年份的分层判据
 *
 * 各站搜索结果的字段名不同，但选片的坑相同：**年份不许越过片名精度**。
 * 资源站给的 `vod_year` 与平台自己的季年份经常对不上（2006 年的《士兵突击》被标成 2013，
 * 而 2013 年腾讯恰好有一档同名不同内容的《士兵突击 第2季》），一旦「年份命中」优先于
 * 「完全同名」，整集弹幕就会串到另一部片上——时间轴、内容全都对不上。
 *
 * 因此统一按两层判：
 * 1. 先按片名精度取最高分候选池（归一化相等 > 去噪后相等）；
 * 2. 年份只在池内做优选；池内年份能校验却全都对不上时不采用（宁缺毋滥）。
 */
import { normalizeTitleForMatch, stripTitleNoise } from '@/sources/douban/playMatch';

const SEARCH_YEAR_IN_BRACKETS = /[（(【[]\s*(?:19|20)\d{2}\s*年?\s*[）)】\]]/g;
const SEARCH_YEAR_AT_TAIL = /(?:\s+|[-_/·])(?:19|20)\d{2}\s*(?:年版|版)?$/;
const SEARCH_UPDATE_SUFFIX = /(?:更新至|更新到|更新)\s*\d+\s*[集话期]?(?:\s*[全完结])?$/;
const SEARCH_COUNT_SUFFIX = /(?:全|共)\s*\d+\s*[集话期](?:\s*[全完结])?$/;

/** Provider 搜索词：只去非身份后缀，季号与片名数字必须原样保留。 */
export function cleanDanmakuSearchTitle(title: string): string {
  const cleaned = title
    .trim()
    .replace(SEARCH_YEAR_IN_BRACKETS, '')
    .replace(SEARCH_UPDATE_SUFFIX, '')
    .replace(SEARCH_COUNT_SUFFIX, '')
    .replace(SEARCH_YEAR_AT_TAIL, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || title.trim();
}

/** 片名匹配精度：2 = 归一化完全相等，1 = 去掉季号/年份/集数后相等，0 = 不相关 */
export function titleMatchScore(candidateTitle: string, queryTitle: string): number {
  const targetExact = normalizeTitleForMatch(queryTitle);
  const targetLoose = stripTitleNoise(queryTitle);
  if (targetLoose.length === 0) return 0;
  const normalized = normalizeTitleForMatch(candidateTitle);
  if (normalized.length === 0) return 0;
  if (normalized === targetExact) return 2;
  return stripTitleNoise(candidateTitle) === targetLoose ? 1 : 0;
}

/** 参与选片的候选都要带这两项：`score` 见 `titleMatchScore`，`year` 为 null 表示不可校验 */
export interface Scored {
  score: number;
  year: number | null;
}

/** 选片结果：`picked` 为 null 时，`yearBlocked` 说明是被年份拦下还是压根没有同名候选 */
export interface PickResult<T extends Scored> {
  picked: T | null;
  /** 最高分池内年份能校验却全都对不上（宁缺毋滥拦下）；此时 `picked` 恒为 null */
  yearBlocked: boolean;
  /** 被年份拦下时池内可校验的候选年份（去重升序）；未被拦下为空数组 */
  candidateYears: number[];
}

/**
 * 从候选里挑一条：先在最高片名精度的池内选，年份只作池内优选。
 * 池内没有年份命中、但存在带年份的候选时返回 `yearBlocked`（交给调用方回退或放宽年份重试）。
 */
export function pickCandidateDetailed<T extends Scored>(candidates: T[], queryYear: number | null): PickResult<T> {
  const none: PickResult<T> = { picked: null, yearBlocked: false, candidateYears: [] };
  let best = 0;
  for (const candidate of candidates) {
    if (candidate.score > best) best = candidate.score;
  }
  if (best === 0) return none;
  const pool = candidates.filter((candidate) => candidate.score === best);
  if (queryYear !== null) {
    const sameYear = pool.find((candidate) => candidate.year === queryYear);
    if (sameYear !== undefined) return { picked: sameYear, yearBlocked: false, candidateYears: [] };
    const years = [...new Set(pool.filter((candidate) => candidate.year !== null).map((candidate) => candidate.year as number))].sort(
      (a, b) => a - b,
    );
    // 年份能校验却全都对不上，宁可无弹幕也不串到别的季
    if (years.length > 0) return { picked: null, yearBlocked: true, candidateYears: years };
  }
  return { picked: pool[0] ?? null, yearBlocked: false, candidateYears: [] };
}

/** 只要选中结果（不需要区分「年份拦下」的调用方用这个） */
export function pickCandidate<T extends Scored>(candidates: T[], queryYear: number | null): T | null {
  return pickCandidateDetailed(candidates, queryYear).picked;
}
