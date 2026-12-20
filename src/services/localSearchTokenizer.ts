/**
 * SE-01 批次 A：本地搜索索引的分词与打分（纯函数、零 IO）
 *
 * 三层职责切开：这里只把文本变成「token + 字段权重」的纯数据，既不读 IndexedDB，
 * 也不碰 Worker；存储交给 `localSearchIndexRepo`，调度交给 `localSearchIndexService`。
 * 这样 Worker 与主线程分片降级可以跑同一份代码，测试也不必依赖 Worker 环境。
 *
 * 归一复用 `normalizeTitleForMatch`：搜索页的相关度档位已经用它抹平全角/标点/大小写，
 * 本地索引再写一套就会让同一片名在两个界面被当成两个词。
 *
 * X10 在这上面只加了一件事：索引侧为片名的中文连续段多写一条拼音首字母串（`士兵突击` →
 * `sbtj`，权重减半）。查询侧一行没改——ASCII 串本来就走连续段 token，倒排本来就是前缀命中。
 */
import { pinyinInitialOf } from '@/data/pinyinInitials';
import { normalizeTitleForMatch } from '@/sources/douban/playMatch';
import {
  LOCAL_SEARCH_FILE_NAMES_PER_WORK,
  LOCAL_SEARCH_QUERY_MAX_TOKENS,
  LOCAL_SEARCH_TOKENS_PER_WORK,
} from '@/shared/constants';
import type { LocalSearchField, LocalSearchIndexRow } from '@/types';

export const LOCAL_SEARCH_FIELD_WEIGHT: Record<LocalSearchField, number> = {
  title: 4,
  parsedTitle: 4,
  dir: 2,
  fileName: 1,
};

const CJK = /[\u4e00-\u9fa5]/;
const ALNUM = /[a-z0-9]/;
/** 季集号/年份标注保留为 token，但降权：用户搜「第2季」仍该找得到，不该压过片名 */
const SEASON_MARKER = /(?:第[0-9一二三四五六七八九十]+[季部集]|season|part|全[0-9]+集|[0-9]{1,2}[ex][0-9]{1,3})/i;

interface Collected {
  token: string;
  weight: number;
  field: LocalSearchField;
}

/**
 * SE-03 查询 token 的重要性档位（数字越小越该先查）。
 *
 * 索引侧不需要这个：整串与双字片段都按同一权重写进去，谁先命中无所谓。
 * **查询侧需要**——降级阶梯要能「只留最像片名那一个 token」，
 * 而按权重排完再按字典序排的 `tokenizeQuery` 里没有这个信息（查询 token 全是同一字段权重）。
 */
export type QueryTokenKind = 'whole' | 'run' | 'bigram';

const QUERY_KIND_PRIORITY: Record<QueryTokenKind, number> = { whole: 0, run: 1, bigram: 2 };

function betterKind(prev: QueryTokenKind | undefined, next: QueryTokenKind): QueryTokenKind {
  if (!prev) return next;
  return QUERY_KIND_PRIORITY[next] < QUERY_KIND_PRIORITY[prev] ? next : prev;
}

interface CollectOptions {
  kinds?: Map<string, QueryTokenKind>;
  /**
   * 是否为中文连续段追加一条**拼音首字母** token（X10）。
   *
   * 只有索引侧与回退打分开：查询侧也开的话，「士兵突击」这类中文词会顺带产出一条 `sbtj`，
   * 于是中文查询能打中一堆首字母串——那是把召回换成了噪声，用户打中文时并不需要它。
   */
  initials?: boolean;
  /**
   * 这一条 token 按「辅助召回」计权（取字段档的一半）。
   *
   * 刻意与上面的 `initials` 分开：`initials` 是「这一整段要不要顺手产首字母」的开关，会随
   * `opts` 传给同段的整串与双字片段；降权只属于首字母那一条，合并成一个标志就会把
   * 《士兵突击》的片名本身从 4 分压成 2 分，字面命中反被首字母盖过。
   */
  demoted?: boolean;
}

function addToken(
  bucket: Map<string, Collected>,
  token: string,
  field: LocalSearchField,
  kind: QueryTokenKind,
  opts: CollectOptions = {},
): void {
  if (token.length === 0) return;
  const base = LOCAL_SEARCH_FIELD_WEIGHT[field];
  let weight = SEASON_MARKER.test(token) ? Math.max(1, Math.floor(base / 4)) : base;
  // 打「sbtj」的人要的是找到，但结果里真含 `sbtj` 字面的片名（英文名、番号）仍该排在
  // 只靠首字母对上的那部前面，所以首字母那条只给一半权重。
  if (opts.demoted) weight = Math.max(1, Math.floor(weight / 2));
  const prev = bucket.get(token);
  if (!prev || prev.weight < weight) bucket.set(token, { token, weight, field });
  // 同一个 token 可能以多种身份出现（「士兵突击」既是整串也是某段的 run）：取最像片名那个
  if (opts.kinds) opts.kinds.set(token, betterKind(opts.kinds.get(token), kind));
}

/**
 * 一段中文连续段 → 拼音首字母串（`士兵突击` → `sbtj`）。
 *
 * 遇表外字（GB2312 一级之外）整段放弃，而不是截断到能映上的那一截：截出来的 `sj` 会比原意
 * 宽得多（任何前两字读 s…j… 的片名都被召回），宁可这次没有首字母。
 */
function initialsOfRun(run: string): string | null {
  let out = '';
  for (const ch of run) {
    const initial = pinyinInitialOf(ch);
    if (!initial) return null;
    out += initial;
  }
  return out;
}

/** 首字母只给片名两格：目录路径与文件名的首字母串几乎不可能被用户打出来，只会占索引容量 */
const INITIALS_FIELDS: readonly LocalSearchField[] = ['title', 'parsedTitle'];

/** 一段归一文本 → 整串 + 中文双字片段 + 连续的英文/数字串（索引侧另加中文段的拼音首字母串） */
function collectText(
  bucket: Map<string, Collected>,
  text: string,
  field: LocalSearchField,
  opts: CollectOptions = {},
): void {
  const normalized = normalizeTitleForMatch(text);
  if (normalized.length === 0) return;
  addToken(bucket, normalized, field, 'whole', opts);
  const wantInitials = opts.initials === true && INITIALS_FIELDS.includes(field);

  let i = 0;
  while (i < normalized.length) {
    if (CJK.test(normalized[i]!)) {
      let end = i + 1;
      while (end < normalized.length && CJK.test(normalized[end]!)) end += 1;
      const run = normalized.slice(i, end);
      if (run.length >= 2) {
        addToken(bucket, run, field, 'run', opts);
        for (let at = 0; at + 2 <= run.length; at += 1) addToken(bucket, run.slice(at, at + 2), field, 'bigram', opts);
        if (wantInitials) {
          const initials = initialsOfRun(run);
          if (initials) addToken(bucket, initials, field, 'run', { ...opts, demoted: true });
        }
      } else {
        addToken(bucket, run, field, 'run', opts);
      }
      i = end;
      continue;
    }
    if (ALNUM.test(normalized[i]!)) {
      let end = i + 1;
      while (end < normalized.length && ALNUM.test(normalized[end]!)) end += 1;
      addToken(bucket, normalized.slice(i, end), field, 'run', opts);
      i = end;
      continue;
    }
    i += 1;
  }
}

function sortedTokens(bucket: Map<string, Collected>): Collected[] {
  return [...bucket.values()].sort((a, b) =>
    b.weight !== a.weight ? b.weight - a.weight : a.token.localeCompare(b.token),
  );
}

export interface TokenizeWorkInput {
  workId: string;
  rootId: string;
  title: string;
  dirPath: string;
  parsedTitle: string | null;
  fileNames: readonly string[];
}

export interface TokenizeWorkResult {
  rows: LocalSearchIndexRow[];
  /** 被每作品 token 上限截掉了一部分（计数用，不阻断写库） */
  truncated: boolean;
}

/** 一个作品的文本 → 去重后的倒排行；同 token 多字段时取最高权重 */
export function tokenizeWork(input: TokenizeWorkInput): TokenizeWorkResult {
  const bucket = new Map<string, Collected>();
  // 只有片名两格开拼音首字母；dirPath 与 fileName 仍按原样喂，首字母不进它们的行
  collectText(bucket, input.title, 'title', { initials: true });
  if (input.parsedTitle) collectText(bucket, input.parsedTitle, 'parsedTitle', { initials: true });
  // dirPath 自己带 `/` 分隔符，逐段喂而不是整串喂：跨段的双字片段（如「影士」）没有检索意义
  for (const segment of input.dirPath.split('/')) collectText(bucket, segment, 'dir');
  for (const name of input.fileNames.slice(0, LOCAL_SEARCH_FILE_NAMES_PER_WORK)) {
    collectText(bucket, name.replace(/\.[a-z0-9]+$/i, ''), 'fileName');
  }

  const all = sortedTokens(bucket);
  const kept = all.slice(0, LOCAL_SEARCH_TOKENS_PER_WORK);
  return {
    rows: kept.map((item) => ({
      token: item.token,
      workId: input.workId,
      rootId: input.rootId,
      field: item.field,
      weight: item.weight,
    })),
    truncated: all.length > kept.length,
  };
}

/** 查询词 → 待查 token 集合；与索引侧同一套归一，不做「用户可能想搜别的词」的猜测 */
export function tokenizeQuery(keyword: string): string[] {
  const bucket = new Map<string, Collected>();
  collectText(bucket, keyword, 'title');
  return sortedTokens(bucket)
    .slice(0, LOCAL_SEARCH_QUERY_MAX_TOKENS)
    .map((item) => item.token);
}

export interface RankedQueryToken {
  token: string;
  kind: QueryTokenKind;
  weight: number;
  field: LocalSearchField;
}

/**
 * SE-03 批次 B：查询词 → **按重要性排序**的 token 清单，供降级阶梯按档截断。
 *
 * 为什么不复用 `tokenizeQuery` 的顺序：查询 token 全部来自 `title` 字段、权重同为 4，
 * 那个排序实际只剩字典序——截断时会留下「a1」这类片段而丢掉整串片名，正好把最有用的那一格切掉。
 * 这里的顺序是 整串 → 连续段（英文/数字/CJK 段）→ 双字片段，同档内再按权重与字典序，
 * 于是「第 1 个 token」就是「最像片名的那一个」，L3 档的「仅标题前缀」才有意义。
 *
 * token **集合**与 `tokenizeQuery` 完全一致（同一套 `collectText`），所以 L0 档的召回与
 * SE-01 逐字节相同，改的只是截断顺序。
 */
export function tokenizeQueryRanked(keyword: string): RankedQueryToken[] {
  const bucket = new Map<string, Collected>();
  const kinds = new Map<string, QueryTokenKind>();
  collectText(bucket, keyword, 'title', { kinds });
  return [...bucket.values()]
    .map((item) => ({ ...item, kind: kinds.get(item.token) ?? ('bigram' as const) }))
    .sort((a, b) => {
      const byKind = QUERY_KIND_PRIORITY[a.kind] - QUERY_KIND_PRIORITY[b.kind];
      if (byKind !== 0) return byKind;
      if (b.weight !== a.weight) return b.weight - a.weight;
      return a.token.localeCompare(b.token);
    })
    .slice(0, LOCAL_SEARCH_QUERY_MAX_TOKENS);
}

/** 回退打分能看见的行内文本。刻意不含文件名：全表扫描时手上只有投影行 */
export interface FallbackScoreInput {
  title: string;
  parsedTitle: string | null;
  dirPath: string;
}

/**
 * 精确整名命中的加分。取值刻意大于「一个长片名能累出来的那点权重差」（同一 token 最多
 * 命中 4 分 × 两个字段），否则它压不过长标题的多 token 求和。
 */
export const LOCAL_SEARCH_EXACT_TITLE_BONUS = 8;

/**
 * 生成「这一行的片名是不是就是用户打的那几个字」的加分函数（决策 U1① 的配套）。
 *
 * 为什么在查询期加、而不是给索引加一档权重：加权重要改存储内容，得升
 * `LOCAL_SEARCH_INDEX_VER` 让全库重建（决策 U1 明确不走这条路）；而这条语义只跟
 * 「用户打的词 == 目录名」有关，查询时就拿得到，两路同一处加，索引路径也顺带补齐了
 * SE-01 在回退路径上才有的那条「精确命中在最前」——搜索页与片库页因此继续同序。
 *
 * 归一复用同一条 `normalizeTitleForMatch`：全角、标点、大小写差异都算「同一个名字」。
 */
export function exactTitleMatcherOf(keyword: string): (title: string | null) => number {
  const want = normalizeTitleForMatch(keyword);
  if (want.length === 0) return () => 0;
  return (title) => (title && normalizeTitleForMatch(title) === want ? LOCAL_SEARCH_EXACT_TITLE_BONUS : 0);
}

/**
 * 四维筛选的比对口径（SE-02 批次 G）：整格相等，不做子串。
 *
 * 为什么不用倒排那套「前缀命中」：`genre` 与 `country` 是小基数封闭集合，用户从弹层里的
 * 清单选一项（决策 U4②），点错成「剧情」和「剧情片」就是两个条件；子串匹配会让前者悄悄
 * 命中后者，筛完的条数说不清是哪一格在起作用。归一化只抹平全角/大小写/空白这类写法差异。
 *
 * 归一成空串的标签（纯标点）退回字面比较：否则任何「全是被剥掉的符号」的标签都会互相命中，
 * 那是把「不像」说成「一样」。
 */
export function facetLabelKey(raw: string): string {
  const normalized = normalizeTitleForMatch(raw);
  return normalized.length > 0 ? normalized : raw.trim();
}

export function facetLabelEquals(raw: string, want: string): boolean {
  return facetLabelKey(raw) === facetLabelKey(want);
}

/**
 * 这一格有没有采到「那一项」。`undefined` / 空数组都算「没采到」——目录级 nfo 缺这四格时
 * 既不 match「剧情」也不 match「非剧情」，那行从结果里消失（与年代同一立场：不知道 ≠ 不是）。
 */
export function hasFacetValue(values: readonly string[] | undefined, want: string): boolean {
  if (!values || values.length === 0) return false;
  const key = facetLabelKey(want);
  return values.some((value) => facetLabelKey(value) === key);
}

/**
 * 索引没建好时的同尺打分（决策 U1①）：把这一行的文本按 `tokenizeWork` 同一套分词，
 * 再按「query token 是行内 token 的前缀」求权重和——与 `localSearchIndexRepo.queryTokens`
 * 完全同一量纲。
 *
 * 为什么不用 `scoreRelevance` 的四档：那是「精确 4 / 前缀 3 / 包含 2 / 分词 1」的**档位**，
 * 索引给的是**权重求和**。两套量纲在同一查询里换着用最伤用户——「搜得着但换了个词就掉到
 * 第二页」会被读成索引坏了，而回退路径恰恰是最该长得像索引的那条。
 *
 * 与索引路径的既有差异只剩两处，都由数据面决定，不是口径分叉：
 * - 看不见 `fileName` token（投影行里没有文件名），只按文件名命中的作品在回退时排不上；
 *   `indexMissing` 的披露文案负责说这句话。
 * - 没有每 token 命中上限与时间阶梯（那是 SE-03 为索引游标开销设的闸门），所以本函数自身不会
 *   把一次打分做「半截」；但 SE-03 给兜底那一轮另设了 `LOCAL_SEARCH_FALLBACK_SCAN_CAP`（6000 行
 *   投影），受它限制的是「这个函数被叫到多少次」，不是单次打分的质量，触顶由 `scanTruncated` 播报。
 */
export function scoreWorkAgainstQueryTokens(
  input: FallbackScoreInput,
  queryTokens: readonly string[],
): number {
  if (queryTokens.length === 0) return 0;
  const bucket = new Map<string, Collected>();
  collectText(bucket, input.title, 'title', { initials: true });
  if (input.parsedTitle) collectText(bucket, input.parsedTitle, 'parsedTitle', { initials: true });
  // 与 tokenizeWork 同口径：dirPath 逐段喂，跨段的双字片段没有检索意义
  for (const segment of input.dirPath.split('/')) collectText(bucket, segment, 'dir');
  const tokens = sortedTokens(bucket).slice(0, LOCAL_SEARCH_TOKENS_PER_WORK);
  let score = 0;
  for (const token of queryTokens) {
    for (const item of tokens) {
      if (item.token.startsWith(token)) score += item.weight;
    }
  }
  return score;
}
