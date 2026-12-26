/**
 * 跨源聚合检索（v2.0 / P0-P1 搜索优化，纯函数无 IO）
 *
 * 把搜索结果按「归一化根标题 + 季号二级归并 + 年份宽容归组」合并成组：
 * - 归一化复用 `stripTitleNoise`（去季/部/清晰度/年份后缀、全半角、繁简不区分）；
 * - 季号（P1-7）：季号从分组键里剥出来再单独作一级——`第N季/Season N/S0N` 各成一组，
 *   不再让「绝命毒师」171 条挤成一组、代表项随机落在第三季；
 * - 年份宽容：同一根标题同同一季号下，一方缺年份则并入有年份组；双方年份冲突才拆分；
 * - 组内按 可播性 → 画质档 → 源健康 tier → 延迟 排序（P0-1 可播优先代表）；
 * - 组间按 相关度 → 查询词点名年份/季号的一致性 → 非正片 → 可播性 → 来源数 → 画质档 → 健康 tier → 延迟 排序。
 *
 * 画质档由调用方注入（`lineQualityService.rankOfItem`），本模块保持零 IO：搜索路径本身
 * 不解析播放地址，只用已经攒下来的证据排序。
 */
import type { AppErrorShape, MediaItem, SearchSortMode, SearchResultGroup, SourceHealth } from '@/types';
import type { PlayabilityStatus } from '@/services/playabilityService';
import { HEALTH_TIER_ORDER, healthTierOf } from '@/shared/healthTier';
import { normalizeTitleForMatch, stripTitleNoise } from '@/sources/douban/playMatch';
import { parseSeasonNumber, parseYear } from '@/sources/mapping/TitleNormalizer';
import { classifySourceFailure, sanitizeSourceMessage } from '@/shared/sourceFailure';
import type { SourceFailureKind } from '@/shared/sourceFailure';

/**
 * 跨季打包写法（`1-5季`、`S01-S05`、`第1~3部`）。
 *
 * 这类条目覆盖整部剧：季号判成「第一季」会把全集包挤进第一季的组，
 * 留在根标题里又会让它跟单季条目不同根。所以从根里剥掉、季号记为未知，落到主条目那一组。
 */
const CROSS_SEASON_RANGE_SRC =
  '(?:[0-9]{1,3}|[一二两三四五六七八九十]{1,4})\\s*[-–~至]\\s*(?:s?\\s*[0-9]{1,3}|[一二两三四五六七八九十]{1,4})\\s*[季部篇]?|\\bs\\s*[0-9]{1,2}\\s*[-–~至]\\s*s?\\s*[0-9]{1,2}';
const CROSS_SEASON_TEST = new RegExp(CROSS_SEASON_RANGE_SRC, 'i');
const CROSS_SEASON_STRIP = new RegExp(CROSS_SEASON_RANGE_SRC, 'gi');

/**
 * 单季写法（`第N季/部/篇`、`Season N`、`Series N`、`S0N`）。
 *
 * `stripTitleNoise` 只认前三种，`S03` 这种短写会留在根里，导致「绝命毒师 S03」与
 * 「绝命毒师 第三季」不同根、各成一组——季号写法互认必须连短写一起剥。
 * 不剥裸尾数（`庆余年2`、`流浪地球2`）：那是续集号，语义不是季。
 */
const SEASON_TOKEN_STRIP = /第\s*(?:[0-9]{1,3}|[一二两三四五六七八九十百零]{1,4})\s*[季部篇]|\b(?:season|series)\s*[0-9]{1,2}\b|\bs\s*[0-9]{1,2}\b/gi;

/** 根标题（归一化后，用于归组）：季号写法一律剥干净，季号本身另算 */
function rootTitleOf(title: string): string {
  const withoutSeason = title.replace(CROSS_SEASON_STRIP, ' ').replace(SEASON_TOKEN_STRIP, ' ');
  return stripTitleNoise(withoutSeason) || normalizeTitleForMatch(withoutSeason) || withoutSeason.trim().toLowerCase();
}

/** 从标题推断年份（item.year 为 null 时的兜底） */
function inferYear(item: MediaItem): number | null {
  if (item.year !== null) return item.year;
  const match = item.title.match(/\b((?:19|20)\d{2})\b(?![集话期])/);
  if (!match) return null;
  const y = parseInt(match[1], 10);
  return y >= 1900 && y <= 2099 ? y : null;
}

/** 季号（复用「别名图谱」同一套解析，不再另立口径）；跨季打包记为未知 */
function seasonOf(title: string): number | null {
  if (CROSS_SEASON_TEST.test(title)) return null;
  return parseSeasonNumber(title);
}

/** 一部作品的身份：根标题 + 季号（与 P1-7 归组、搜索相关度同一口径） */
export interface ShowIdentity {
  /** 根标题：季号写法已剥净，后缀噪声按 `stripTitleNoise` 同一规则去除 */
  root: string;
  /** 季号；无季号写法（电影、单季不带号）为 null */
  season: number | null;
  /** 跨季打包写法（`1-5季` / `S01-S05`）：它覆盖整部，集号与单季条目不可比 */
  crossSeason: boolean;
}

/**
 * 手动合并关系的存储键口径（B9①）：就是归组用的根标题（`rootTitleOf`，季号写法与
 * 跨季写法都已被剥净），刻意不含 `showIdentityOf` 的季号与跨季判断——边要覆盖的是
 * 「这个写法的整部作品」，把季号掺进键会让并一次只并上一季。
 * 独立导出是为了让 `mediaMerge` 拿到与归组**同一个函数**，不另写一份洗名规则。
 */
export function normalizeMediaRoot(title: string): string {
  return rootTitleOf(title);
}

/** 合并链最多走这么多跳：正常数据深度是 1，上限只为兜住手工改坏的 kv */
const MERGE_CHAIN_MAX_HOPS = 8;

/**
 * B9①：把根标题折叠到它手动合并后的有效根。
 *
 * 表是「一条边指向另一个根」的关系网，可能成链（A→B→C），也可能被手工数据或并发写
 * 弄成环。这里按链走并在重访时停下：环不会让解析绕圈（结果是确定的——从被查根出发，
 * 第一个回到的节点即终点），但环上两端各自归位，会出现「并成两组」的病态结果。
 * 病态数据不在这里修，属 C2 一致性巡检的清理对象；本函数只保证**不死循环、不随机漂移**。
 */
export function resolveMergeRoot(root: string, mergeTable: Record<string, string>): string {
  if (!mergeTable[root]) return root;
  let current = root;
  const seen = new Set<string>([current]);
  for (let hop = 0; hop < MERGE_CHAIN_MAX_HOPS; hop += 1) {
    const next = mergeTable[current];
    if (!next || seen.has(next)) return current;
    seen.add(next);
    current = next;
  }
  return current;
}

/**
 * B3：同一批任务的标题高度重复（500 集往往就是同一部剧，去重后只剩几十条），
 * 而洗一次标题要跑七八趟正则（`rootTitleOf` / `seasonOf`）。这里按标题备忘一次，
 * 调用方仍然拿到独立对象（现有语义是每次新建，调用方改字段不会污染备忘）。
 *
 * 上限是为了搜索路径：一次查询可能见过万个不同标题，Map 无上限增长会吃内存。
 * `Map` 的迭代序就是插入序，淘汰首个即「最早写入的那条」，够用且不必维护双向链表。
 */
const SHOW_IDENTITY_CACHE_LIMIT = 4_096;
const showIdentityCache = new Map<string, ShowIdentity>();

/**
 * P3-3：把「是不是同一部内容」这个问题交给 P1-7 已经验收过的归组口径。
 *
 * 换线路下载时 `mediaId` 必然不同（不同源、不同 id），`existingKeyOf` 那种字面键判不出来，
 * 用户就可能在本地攒下两份同样的集。这里不另立一套相似标题算法：根标题、季号、跨季写法
 * 全部复用上面的私有实现，避免搜索结果里合并成一组、下载列表里却判成两部。
 */
export function showIdentityOf(title: string): ShowIdentity {
  const cached = showIdentityCache.get(title);
  if (cached) return { ...cached };
  const identity: ShowIdentity = {
    root: rootTitleOf(title),
    season: seasonOf(title),
    crossSeason: CROSS_SEASON_TEST.test(title),
  };
  if (showIdentityCache.size >= SHOW_IDENTITY_CACHE_LIMIT) {
    const oldest = showIdentityCache.keys().next().value;
    if (oldest !== undefined) showIdentityCache.delete(oldest);
  }
  showIdentityCache.set(title, identity);
  return { ...identity };
}

/**
 * 查询词里的季号/年份标注词。
 *
 * P1-7：搜「绝命毒师 第三季」时，这些词不参与「分词都命中」的相关度判定——
 * 否则主条目「绝命毒师」会因为标题里没有「第三季」被判成无关（0 分）折进「其它匹配」。
 */
const QUERY_SEASON_YEAR_TOKEN =
  /^(?:第\s*(?:[0-9]{1,3}|[一二两三四五六七八九十]{1,4})\s*[季部篇]|[0-9]{1,3}\s*[季部篇]|season\s*[0-9]{1,2}|series\s*[0-9]{1,2}|s\s*[0-9]{1,2}|[（(]?(?:19|20)[0-9]{2}[）)]?年?|(?:19|20)[0-9]{2}年度)$/i;

function isQueryMarkerToken(token: string): boolean {
  return QUERY_SEASON_YEAR_TOKEN.test(token.trim());
}

interface RawGroup {
  key: string;
  /**
   * 归组用的根标题（手动合并已折叠完），与 `title` 是两个口径：`title` 是给人看的代表标题，
   * 会被 overlay 投影改名，也可能带年份/后缀噪声。要知道「这一组是哪个根」就取这个字段，
   * 不要去切 `key`——键的段数与分隔符是这里的实现细节。
   */
  root: string;
  title: string;
  year: number | null;
  season: number | null;
  items: MediaItem[];
  order: number;
}

/**
 * 组名取哪个标题：最贴查询词的优先，同分取更短的（后缀噪声更少），再同分取先到。
 *
 * 原来固定取到达顺序第一条，实测代表项就成了「绝命毒师 第三季」这种随机某季的名字。
 */
function pickDisplayTitle(items: MediaItem[], keyword: string): string {
  let best = items[0]!;
  let bestScore = Number.NEGATIVE_INFINITY;
  let bestLength = Number.POSITIVE_INFINITY;
  for (const item of items) {
    const score = scoreRelevance(item.title, keyword);
    const length = normalizeTitleForMatch(item.title).length;
    if (score > bestScore || (score === bestScore && length < bestLength)) {
      best = item;
      bestScore = score;
      bestLength = length;
    }
  }
  return best.title;
}

/**
 * 年份宽容归组（P1-5）：
 * 同一根标题下，一方缺年份则并入有年份组；双方年份冲突才拆分。
 */
function splitByYearTolerance(bucketItems: MediaItem[]): Array<{ year: number | null; items: MediaItem[] }> {
  const yearGroups = new Map<number, MediaItem[]>();
  const nullItems: MediaItem[] = [];
  for (const item of bucketItems) {
    const y = inferYear(item);
    if (y === null) {
      nullItems.push(item);
      continue;
    }
    const sameYear = yearGroups.get(y);
    if (sameYear) sameYear.push(item);
    else yearGroups.set(y, [item]);
  }
  if (yearGroups.size <= 1) {
    const year = yearGroups.keys().next().value ?? null;
    return [{ year, items: [...bucketItems] }];
  }
  // 缺年份的条目并入条目最多的那一年，而不是另开一组
  let largestYear = yearGroups.keys().next().value as number;
  let largestSize = yearGroups.get(largestYear)?.length ?? 0;
  for (const [year, sameYear] of yearGroups) {
    if (sameYear.length > largestSize) {
      largestSize = sameYear.length;
      largestYear = year;
    }
  }
  yearGroups.get(largestYear)!.push(...nullItems);
  return [...yearGroups.entries()].map(([year, items]) => ({ year, items }));
}

/**
 * 被手动并过的组：年份层不再拆分（B9①）。
 *
 * `splitByYearTolerance` 的拆分是为了保护「同名不同作」（两部都叫「白鹿原」的剧），
 * 但用户既然手工写了「A 并入 B」，就已经替我们回答过这个问题；而年份恰恰是跨源最不可靠
 * 的元数据（缺标、错标、源侧自己加），不收口的话「并完还是两张卡」，功能在它最该生效的
 * 场景里失效。这里合成一组，组年份取出现次数最多的那个（并列取更早的），只用于展示与
 * 查询一致性排序，不再作为拆分依据。
 */
function foldYearGroups(bucketItems: MediaItem[]): { year: number | null; items: MediaItem[] } {
  const counts = new Map<number, number>();
  for (const item of bucketItems) {
    const y = inferYear(item);
    if (y === null) continue;
    counts.set(y, (counts.get(y) ?? 0) + 1);
  }
  let year: number | null = null;
  let best = 0;
  for (const [y, n] of counts) {
    if (n > best || (n === best && year !== null && y < year)) {
      best = n;
      year = y;
    }
  }
  return { year, items: [...bucketItems] };
}

/**
 * 根标题 → 季号 → 年份，三层归组（P1-7 改动点在中间那层）。
 *
 * B9①：`mergeTable`（手动合并的 root→root 边）作用在**最外层根标题**上，先折叠再分季，
 * 所以「把 A 并进 B」对 A 的所有年份写法一次性生效；季层仍分开（合并的是作品不是季）。
 * 空表 = 与改动前逐字节同行为。
 */
function buildYearTolerantGroups(
  items: MediaItem[],
  keyword: string,
  mergeTable: Record<string, string> = {},
): Map<string, RawGroup> {
  const rootBuckets = new Map<string, MediaItem[]>();
  const rootOrder = new Map<string, number>();
  // 被手动并进来的组：年份层要让位（见 mergeYearGroups）
  const mergedRoots = new Set<string>();
  let orderCounter = 0;
  for (const item of items) {
    const rawRoot = rootTitleOf(item.title);
    const root = resolveMergeRoot(rawRoot, mergeTable);
    if (root !== rawRoot) mergedRoots.add(root);
    let bucket = rootBuckets.get(root);
    if (!bucket) {
      bucket = [];
      rootBuckets.set(root, bucket);
      rootOrder.set(root, orderCounter++);
    }
    bucket.push(item);
  }

  const groups = new Map<string, RawGroup>();
  for (const [root, rootItems] of rootBuckets) {
    const order = rootOrder.get(root)!;
    const seasonBuckets = new Map<number | null, MediaItem[]>();
    for (const item of rootItems) {
      const season = seasonOf(item.title);
      const sameSeason = seasonBuckets.get(season);
      if (sameSeason) sameSeason.push(item);
      else seasonBuckets.set(season, [item]);
    }
    for (const [season, seasonItems] of seasonBuckets) {
      // 季层照旧分（合并的是作品，不是把第一季和第三季塞进一张卡）；
      // 年份层在被手动并过的组里让位，否则「A 2015」并「B 2017」并完还是两张卡。
      const splits = mergedRoots.has(root) ? [foldYearGroups(seasonItems)] : splitByYearTolerance(seasonItems);
      for (const { year, items: groupItems } of splits) {
        const key = `${root}:${year ?? 'unknown'}:${season ?? 'na'}`;
        groups.set(key, {
          key,
          root,
          title: pickDisplayTitle(groupItems, keyword),
          year,
          season,
          items: groupItems,
          order,
        });
      }
    }
  }
  return groups;
}

/** 可播性排序权重：playable=0, verifying/unknown=1, empty/error=2 */
function playabilityRank(status: PlayabilityStatus): number {
  if (status === 'playable') return 0;
  if (status === 'verifying' || status === 'unknown') return 1;
  return 2;
}

/** 组内条目排序：可播性 → 画质档 → 健康 tier → 延迟 → 到达顺序 */
function sortGroupItems(
  items: MediaItem[],
  healthOf: (sourceId: string) => SourceHealth,
  latencyOf: (sourceId: string) => number | null,
  playabilityOf: (mediaId: string) => PlayabilityStatus,
  qualityOf: (item: MediaItem) => number,
): MediaItem[] {
  if (items.length <= 1) return [...items];
  const indexed = items.map((item, i) => ({ item, i }));
  return indexed
    .sort((a, b) => {
      const pA = playabilityRank(playabilityOf(a.item.id));
      const pB = playabilityRank(playabilityOf(b.item.id));
      if (pA !== pB) return pA - pB;
      // 画质压在健康档位之前：同一条源的健康度是「取不取得到地址」，画质是「拿到的是几 P」，
      // 用户抱怨的是后者；而健康档位跨源比较仍有延迟兜底，不会被一个过期画质记录长期顶住。
      const qA = qualityOf(a.item);
      const qB = qualityOf(b.item);
      if (qA !== qB) return qB - qA;
      const tierA = HEALTH_TIER_ORDER[healthTierOf(healthOf(a.item.sourceId), latencyOf(a.item.sourceId))];
      const tierB = HEALTH_TIER_ORDER[healthTierOf(healthOf(b.item.sourceId), latencyOf(b.item.sourceId))];
      if (tierA !== tierB) return tierA - tierB;
      const latA = latencyOf(a.item.sourceId);
      const latB = latencyOf(b.item.sourceId);
      const rA = latA === null || !Number.isFinite(latA) ? Number.POSITIVE_INFINITY : latA;
      const rB = latB === null || !Number.isFinite(latB) ? Number.POSITIVE_INFINITY : latB;
      if (rA !== rB) return rA - rB;
      return a.i - b.i;
    })
    .map((e) => e.item);
}

/**
 * F6：非正片内容形态——字面命中关键词、但不是剧集的内容。
 *
 * 真机四档实测（关键词「绝命毒师」）：正片始终排第一（第五季 88 来源），所以症状
 * 「只返回 B 站解说/网盘资源」不是排序压制了正片，而是这批条目混在结果尾部：
 * `【第1次补档】…【非AI真人语音解说】`(560分鐘)、`【黑屏·弹幕版】一口气24小时看完…`(1536分鐘)、
 * `【加急点播-…reaction】`、`【yuwapeach ASMR】绝命毒师乐高收藏`、`跟经典美剧《绝命毒师》学英语-001`、
 * `王橹杰最新微博视频re：…`，以及网盘源的垃圾命名 `绝命毒师的搜索有80条`。
 *
 * `scoreRelevance` 只看标题包含、`isKeywordIgnored` 又要求整批相关度全 0，两者都抓不到它们，
 * 所以单列一个形态维度。词表只收实测出现过的形态，不预防性地扩张（避免误杀真实片名）。
 *
 * 第二轮实测（关键词「庆余年」）补进 有声 / 混剪 / MV / 片尾曲 / 古筝 / 幕后纪实 这几类，
 * 同时**有意不收**：`纪录片`（正经品类）、`合集` `全集`（正片常这么命名）、
 * `特别篇` `特别版`（正式发行物）、`剪辑`（「导演剪辑版」是正片，只收 `混剪`）、
 * `钢琴`（「海上钢琴师」是片名，只收 `钢琴曲`）。
 * 另一类实测出现但**抓不到**的形态是营销号标题（`这部国产剧有毒！千万不要去看《庆余年》！！！`），
 * 标题里没有稳定形态词，只能靠来源平台判定，而按平台降权会连带压掉同一源上的正片，故不做。
 *
 * 注意：这里只降权、不删除；且不动 `stripTitleNoise`——那个函数服务于豆瓣跨源借播放地址，
 * 把「解说」剥掉会让解说条目匹配到正片地址，属于制造错误播放。
 */
const NON_FEATURE_FORMS = [
  '解说|解读|解析|赏析|拆解|盘点|梳理|回顾|reaction|微博视频',
  '一口气.{0,10}(看完|解读)|补档|黑屏|弹幕版|乐高|asmr|学英语',
  '有声|纯享|混剪|二创|同人|饭拍|直拍',
  '幕后|花絮|彩蛋|片花|制作记录|预告',
  '片尾曲|主题曲|插曲|翻唱|\\bmv\\b|古筝|古琴|钢琴曲|纯音乐|演奏',
];
const NON_FEATURE_PATTERN = new RegExp(NON_FEATURE_FORMS.join('|'), 'i');

/** 网盘源的垃圾结果名（把"搜索结果条数"当成片名返回） */
const NETDISK_JUNK_TITLE = /的搜索有\d+条$/;

/**
 * 是否为非正片内容。
 *
 * `keyword` 参与判定做自卫：用户主动搜「绝命毒师 解说」时不该把这些内容再压下去。
 */
export function isNonFeatureContent(title: string, keyword = ''): boolean {
  if (NON_FEATURE_PATTERN.test(keyword)) return false;
  return NON_FEATURE_PATTERN.test(title) || NETDISK_JUNK_TITLE.test(title.trim().toLowerCase());
}

/**
 * P1-7：查询词点名的年份/季号参与组间排序。
 * 0=与查询一致，1=这一项未知（主条目常不带季号、采集站常缺年份），2=与查询冲突。
 * 查询没点名的维度恒为 0——不猜用户想要哪一季、哪一年。
 */
function queryAffinity(keyword: string, year: number | null, season: number | null): number {
  const queryYear = parseYear(keyword);
  const querySeason = seasonOf(keyword);
  let worst = 0;
  if (queryYear !== null) worst = Math.max(worst, year === null ? 1 : year === queryYear ? 0 : 2);
  if (querySeason !== null) worst = Math.max(worst, season === null ? 1 : season === querySeason ? 0 : 2);
  return worst;
}

/**
 * 聚合分组（v2.0）：根标题 + 季号二级归并 + 年份宽容 + 可播性优先排序。
 *
 * 组间排序：**相关度 → 年份/季号一致性 → 是否非正片 → 已确认有集 → 来源数 → 画质档 → 健康 tier → 延迟 → 首次出现顺序**。
 * 来源数（同一作品被多少个来源命中）提到健康档位之前，是「首位命中错误作品」的对症修法：
 * 真机上 2023 年同名动画只有 1~2 个来源，2008 剧版有几十个，档位/延迟却可能反过来。
 * 画质档排在来源数之后、健康档位之前（组内才是画质主战场：同一部作品的不同源之间
 * 「谁给 1080」才是可行动的选择，组间拿画质越过来源数就会把同名错片顶上来）。
 */
export function groupSearchResults(
  items: MediaItem[],
  keyword: string,
  healthOf: (sourceId: string) => SourceHealth = () => 'unknown',
  latencyOf: (sourceId: string) => number | null = () => null,
  playabilityOf: (mediaId: string) => PlayabilityStatus = () => 'unknown',
  mergeTable: Record<string, string> = {},
  qualityOf: (item: MediaItem) => number = () => 0,
): SearchResultGroup[] {
  const rawGroups = buildYearTolerantGroups(items, keyword, mergeTable);

  const list: Array<RawGroup & { items: MediaItem[] }> = [];
  for (const group of rawGroups.values()) {
    list.push({
      ...group,
      items: sortGroupItems(group.items, healthOf, latencyOf, playabilityOf, qualityOf),
    });
  }

  type RankTuple = [number, number, number, number, number, number, number, number];
  const rankOf = (group: (typeof list)[number]): RankTuple => {
    const rep = group.items[0];
    const pRank = rep ? playabilityRank(playabilityOf(rep.id)) : 1;
    const tier = rep
      ? HEALTH_TIER_ORDER[healthTierOf(healthOf(rep.sourceId), latencyOf(rep.sourceId))]
      : HEALTH_TIER_ORDER.unknown;
    const latency = rep ? latencyOf(rep.sourceId) : null;
    const latencyRank = latency === null || !Number.isFinite(latency) ? Number.POSITIVE_INFINITY : latency;
    // F6：非正片（解说/reaction/ASMR/网盘垃圾命名）整组沉到正片之后，但不删除
    const nonFeature = isNonFeatureContent(group.title, keyword) ? 1 : 0;
    // 组级画质取组内最高档：一个作品只要有一个源能给 1080，这组就值得比「全组标清」的组靠前
    let quality = 0;
    for (const item of group.items) quality = Math.max(quality, qualityOf(item));
    return [
      -groupRelevanceScore(group, keyword),
      queryAffinity(keyword, group.year, group.season),
      nonFeature,
      pRank,
      -group.items.length,
      -quality,
      tier,
      latencyRank,
    ];
  };

  return list
    .sort((a, b) => {
      const rA = rankOf(a);
      const rB = rankOf(b);
      for (let i = 0; i < rA.length; i++) {
        if (rA[i] !== rB[i]) return rA[i] - rB[i];
      }
      return a.order - b.order;
    })
    .map(({ key, root, title, year, items: groupItems }) => ({ key, root, title, year, items: groupItems }));
}

/**
 * 选出组的代表条目（可播优先 + 线路可靠度）：
 * 1. 第一个 status === 'playable' 且线路可靠度 > 0.3 的条目；
 * 2. 都没有则取 playable 中可靠度最高的；
 * 3. 都不可播则取排序后的第一个（tier/latency 最优）。
 */
export function selectRepresentative(
  group: SearchResultGroup,
  playabilityOf: (mediaId: string) => PlayabilityStatus = () => 'unknown',
  reliabilityOf?: (sourceId: string) => number,
): MediaItem | undefined {
  // 批次2-5：引入线路可靠度
  const RELIABILITY_THRESHOLD = 0.3;
  
  // 优先选 playable + 可靠度高的
  let bestPlayable: MediaItem | undefined;
  let bestReliability = -1;
  
  for (const item of group.items) {
    if (playabilityOf(item.id) === 'playable') {
      const reliability = reliabilityOf ? reliabilityOf(item.sourceId) : 0.5;
      if (reliability > RELIABILITY_THRESHOLD && reliability > bestReliability) {
        bestPlayable = item;
        bestReliability = reliability;
      }
    }
  }
  
  if (bestPlayable) return bestPlayable;
  
  // 退而求其次：任何 playable
  for (const item of group.items) {
    if (playabilityOf(item.id) === 'playable') return item;
  }
  
  // 都不可播，取第一个
  return group.items[0];
}

/**
 * 相关度打分（v1.9/AC-121）：精确(4) > 前缀(3) > 包含(2) > 分词包含(1) > 无关(0)。
 *
 * P1-7：分词那一步跳过查询词里的季号/年份标注词——搜「绝命毒师 第三季」时主条目
 * 「绝命毒师」仍算同作品命中（1 分、留在结果里），季号本身的一致性由 `queryAffinity`
 * 负责排序，不该把整部剧判定成无关。
 *
 * P2-8 曾想给分词档加「词长 ≥2」下限压噪声，但那会让「庆余年 2」这类查询整批判 0，
 * 连带被 `isKeywordIgnored` 当成"源忽略关键词"整源丢弃——召回代价大于收益，改为
 * 由结果区直接说明「没有直接匹配」（见 `countDirectMatches` 的调用方）。
 */
export function scoreRelevance(title: string, keyword: string): number {
  const t = normalizeTitleForMatch(title);
  const k = normalizeTitleForMatch(keyword);
  if (t.length === 0 || k.length === 0) return 0;
  if (t === k) return 4;
  if (t.startsWith(k)) return 3;
  if (t.includes(k)) return 2;
  const words = keyword
    .trim()
    .split(/\s+/)
    .filter((token) => !isQueryMarkerToken(token))
    .map((token) => normalizeTitleForMatch(token))
    .filter((token) => token.length > 0);
  if (words.length === 0) return 0;
  // 单 token 的情形只可能是"原词被季号/年份拆出来的剩余部分"：多 token 的 AND 判定沿用旧口径
  if (words.every((token) => t.includes(token))) return 1;
  return 0;
}

/** 演员比对的最短长度：单字（「王」「李」）能沾上一片人名，不算命中 */
const MIN_ACTOR_MATCH_LEN = 2;

/**
 * 查询词里可用于比对演员的形态：整体 + 去掉季号/年份标注后的分词。
 * 归一化复用 `normalizeTitleForMatch`，所以「凯莉·库恩」与「凯莉库恩」同形。
 */
function actorQueryForms(keyword: string): string[] {
  const tokens = keyword
    .trim()
    .split(/\s+/)
    .filter((token) => !isQueryMarkerToken(token))
    .map((token) => normalizeTitleForMatch(token));
  const whole = normalizeTitleForMatch(keyword);
  return [...new Set([whole, ...tokens])].filter((form) => form.length >= MIN_ACTOR_MATCH_LEN);
}

/**
 * 主演命中：查询形态与某位主演互为包含（双向，为了「沈腾 飞驰人生」这类混合查询和
 * 带空格/间隔号的译名都能对上）。
 *
 * 只给标题完全不沾的结果兜底，不参与标题档的排序竞争——用户搜演员时，源站返回的标题
 * 天然不含关键词，此前会被 `isKeywordIgnored` 整批判成「源忽略关键词」丢掉。
 */
export function matchesActor(actors: readonly string[] | undefined, keyword: string): boolean {
  if (!actors || actors.length === 0) return false;
  const forms = actorQueryForms(keyword);
  if (forms.length === 0) return false;
  return actors.some((raw) => {
    const name = normalizeTitleForMatch(raw);
    if (name.length < MIN_ACTOR_MATCH_LEN) return false;
    return forms.some((form) => form.includes(name) || name.includes(form));
  });
}

/** 条目的相关度档：标题档优先；标题完全不沾但主演命中，按「包含」档计入 */
export function relevanceScoreOf(item: Pick<MediaItem, 'title' | 'actors'>, keyword: string): number {
  const titleScore = scoreRelevance(item.title, keyword);
  if (titleScore > 0) return titleScore;
  return matchesActor(item.actors, keyword) ? 2 : 0;
}

/**
 * 分组的相关度档：组名（片名）的标题档，与「组内主演命中」取高者。
 * 组名不会带演员，所以主演命中只能从组内条目抬上来。
 */
export function groupRelevanceScore(group: Pick<SearchResultGroup, 'title' | 'items'>, keyword: string): number {
  const titleScore = scoreRelevance(group.title, keyword);
  if (titleScore > 0) return titleScore;
  return group.items.some((item) => matchesActor(item.actors, keyword)) ? 2 : 0;
}

/**
 * P2-8：直接命中（精确/前缀/包含）的条数。
 *
 * 只有分词档（1 分）或完全无关（0 分）时，屏上那些片子其实都是"拆词沾边"，不能当成有效命中
 * 摆出来——调用方据此把计数口径改成「沾边候选」，并给出「没有直接匹配」的说明与改写建议。
 * 真机实测：乱码关键词返回 37~44 部，页头仍写「N 部 · 来源 M 条」，用户无从判断是命中还是凑数。
 */
export function countDirectMatches(titles: Iterable<string>, keyword: string): number {
  let hits = 0;
  for (const title of titles) {
    if (scoreRelevance(title, keyword) >= 2) hits += 1;
  }
  return hits;
}

/** 同上口径，但主演命中也算直接命中（搜演员时标题必然不含关键词，按纯标题口径会误报「没有直接匹配」） */
export function countDirectItemMatches(items: readonly MediaItem[], keyword: string): number {
  return items.filter((item) => relevanceScoreOf(item, keyword) >= 2).length;
}

/** 同上口径的分组版 */
export function countDirectGroupMatches(groups: readonly SearchResultGroup[], keyword: string): number {
  return groups.filter((group) => groupRelevanceScore(group, keyword) >= 2).length;
}

/**
 * P0-1：判定一批搜索结果是否属于"源忽略关键词"（典型：采集站关闭搜索，返回最新目录）。
 *
 * 判定条件（保守，避免误杀演员搜索）：
 * - 返回条数 ≥ `minCount`（默认 15，量子资源等采集站固定返回 20）；
 * - 所有条目标题对关键词的相关度均为 0（既不包含、也不分词命中），且没有任一条目主演命中。
 *
 * 主演那一刀是为了真演员搜索：源站按演员匹配时返回的标题必然不含关键词，
 * 只看标题会把整批真结果当成"源忽略关键词"丢掉。目录页冒充结果的演员也不含关键词，
 * 所以豁免不会把噪声放回来。
 *
 * 命中即视为"源忽略关键词"，调用方应过滤这批结果（不上屏、不落库、不判活）。
 */
export function isKeywordIgnored(
  items: ReadonlyArray<{ title: string; actors?: string[] }>,
  keyword: string,
  minCount = 15,
): boolean {
  if (items.length < minCount) return false;
  for (const item of items) {
    if (scoreRelevance(item.title, keyword) > 0) return false;
    if (matchesActor(item.actors, keyword)) return false;
  }
  return true;
}

/** 按相关度降序稳定排序（同分保持到达顺序；主演命中计入包含档） */
export function sortByRelevance(items: MediaItem[], keyword: string): MediaItem[] {
  if (items.length <= 1) return [...items];
  return [...items]
    .map((item, index) => ({ item, index, score: relevanceScoreOf(item, keyword) }))
    .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.index - b.index))
    .map((entry) => entry.item);
}

/**
 * 平铺视图的去重键（保留兼容旧调用方；主流程已改用年份宽容归组）。
 */
export function titleDedupKey(title: string, year: number | null): string {
  const normalized = title.trim().toLowerCase().replace(/\s+/g, '');
  return `${normalized}:${year ?? 'unknown'}`;
}

/** SE-SORT 的取值通道：聚合行读组内代表条目，平铺行读条目自己，两边口径由调用方给定 */
export interface SearchSortAccessors<T> {
  titleOf: (row: T) => string;
  yearOf: (row: T) => number | null;
  /** 必须是卡片上显示的那个数：排序值与可见值不同源，列表就成了「说不通为什么这样排」 */
  ratingOf: (row: T) => number | null;
  qualityOf: (row: T) => number;
}

/**
 * SE-SORT：用户显式排序，只在展示层重排，一行不碰 `groupSearchResults` 的 8 元组。
 *
 * 三条不变量：
 * - `relevance` 直接返回原数组（连拷贝都不做，避免默认态白白触发一次重渲染）；
 * - F6 的非正片沉底压过一切排序（解说/reaction 排到第一屏是制造噪声，不是满足偏好）；
 * - 缺失值沉底，平局回落到既有相关度顺序（比较器带原索引，稳定可复现）。
 */
export function sortResultsForDisplay<T>(
  rows: readonly T[],
  mode: SearchSortMode,
  keyword: string,
  acc: SearchSortAccessors<T>,
): T[] {
  if (mode === 'relevance' || rows.length <= 1) return rows as T[];
  const keyed = rows.map((row, index) => ({
    row,
    index,
    nonFeature: isNonFeatureContent(acc.titleOf(row), keyword) ? 1 : 0,
    year: acc.yearOf(row),
    rating: acc.ratingOf(row),
    quality: acc.qualityOf(row),
  }));
  // 缺失值取 +∞：升序比较器里它排最后，也就是「没数据的沉底」
  const missing = (value: number | null): number =>
    value === null || !Number.isFinite(value) ? Number.POSITIVE_INFINITY : -value;
  return keyed
    .sort((a, b) => {
      if (a.nonFeature !== b.nonFeature) return a.nonFeature - b.nonFeature;
      const primary =
        mode === 'year'
          ? missing(a.year) - missing(b.year)
          : mode === 'rating'
            ? missing(a.rating) - missing(b.rating)
            : b.quality - a.quality;
      return primary !== 0 ? primary : a.index - b.index;
    })
    .map((entry) => entry.row);
}

/* ---------- OPT-04：失败源汇总 ---------- */

export const SEARCH_FAILURE_LABELS: Record<SourceFailureKind, string> = {
  source_dead: '源站已失效',
  // P1-3：本机线程池排队已满不是源的错，汇总里要跟「源正忙」分开说，否则用户会去换源
  native_saturated: '本机并发已满',
  source_busy: '源正忙',
  timeout: '解析超时',
  // OPT-26（P0-②-1）：`E_UNSUPPORTED_FORMAT` 拆成四档，汇总里「格式不支持」必须说清是哪一种
  magnet_link: '种子地址',
  dash_manifest: 'DASH 不支持',
  player_capability: '本机播不了',
  // PL-03 批次 C：容器层与编码层各自成档，汇总里都归到「本机」侧而不是源侧
  container_unsupported: '封装不支持',
  codec_unsupported: '编码不支持',
  // MuMu 验收 D3：内容判定档（HTML/纯文本），与封装/编码分开——「转封装」对它无效
  not_video_content: '不是视频内容',
  protocol_unsupported: '格式不支持',
  rule_script: '规则脚本异常',
  source_internal: '源侧执行异常',
  safe_mode: '安全模式暂停',
  quarantined: '爬虫被隔离',
  cooldown: '爬虫冷却中',
  spider_mismatch: '爬虫类缺失',
  jar_conflict: 'jar 依赖冲突',
  auth: '需要登录',
  netdisk_login: '网盘未登录',
  rate_limited: '被限流',
  quota_exhausted: '接口额度用尽',
  no_play_url: '线路无播放地址',
  fake_content: '线路返回假内容',
  // PL-03 批次 C：搜索扇出不会产出这一档（它是本地文件的事实），登记只为让标签表保持全量
  local_unavailable: '本地文件读不到',
  keyword_ignored: '源忽略关键词',
  unknown: '原因未知',
};

export const SEARCH_FAILURE_REASON_LIMIT = 2;

export interface SearchFailureRow {
  sourceId: string;
  kind: SourceFailureKind;
  label: string;
  detail: string;
}

export interface SearchFailureSummary {
  total: number;
  rows: SearchFailureRow[];
  reasons: Array<{ label: string; count: number }>;
  text: string;
}

export function failedSourceIds(
  failures: ReadonlyArray<{ sourceId: string; error: AppErrorShape }>,
): string[] {
  return [...new Set(failures.map((failure) => failure.sourceId))];
}

export function summarizeSearchFailures(
  failures: ReadonlyArray<{ sourceId: string; error: AppErrorShape }>,
  opts?: { reasonLimit?: number },
): SearchFailureSummary {
  const rowsBySource = new Map<string, SearchFailureRow>();
  for (const failure of failures) {
    const error = failure.error;
    const kind = classifySourceFailure(error);
    const detail = sanitizeSourceMessage(error?.detail || error?.message);
    rowsBySource.set(failure.sourceId, {
      sourceId: failure.sourceId,
      kind,
      label: SEARCH_FAILURE_LABELS[kind],
      detail,
    });
  }
  const rows = [...rowsBySource.values()];

  const counts = new Map<string, { label: string; count: number; order: number }>();
  rows.forEach((row, index) => {
    const found = counts.get(row.kind);
    if (found) found.count += 1;
    else counts.set(row.kind, { label: row.label, count: 1, order: index });
  });
  const reasons = [...counts.values()]
    .sort((a, b) => (b.count !== a.count ? b.count - a.count : a.order - b.order))
    .map(({ label, count }) => ({ label, count }));

  const limit = Math.max(0, Math.min(opts?.reasonLimit ?? SEARCH_FAILURE_REASON_LIMIT, reasons.length));
  return {
    total: rows.length,
    rows,
    reasons,
    text: reasons
      .slice(0, limit)
      .map((reason) => `${reason.count} ${reason.label}`)
      .join(' · '),
  };
}

/**
 * P0-2：关键词规范化
 *
 * 去除用户可能从标题复制时带入的标点符号，提取纯文本关键词。
 * 例如：《今天是太阳雨》 → 今天是太阳雨
 */
export function normalizeSearchKeyword(raw: string): string {
  return raw
    .replace(/[《》「」【】\[\]（）()〈〉〝〞〟‟‟″＂]/g, '')
    .trim();
}

/**
 * C-12：搜不到时的尾词建议（最多 3 条）。
 *
 * 「去掉尾字」排第一——中文搜索最后一字打错的概率最高；其余是缩短兜底。
 * 算不出就返回空数组，不用无意义的短词硬凑到 3 个。
 */
export function buildTailSuggestions(rawKeyword: string): string[] {
  const keyword = normalizeSearchKeyword(rawKeyword);
  if (keyword.length < 3) return [];
  const candidates = [keyword.slice(0, -1), keyword.slice(0, 2)];
  if (keyword.length >= 5) candidates.push(keyword.slice(-3));
  if (keyword.length >= 4) candidates.push(keyword.slice(-2));
  const out: string[] = [];
  for (const candidate of candidates) {
    if (candidate.length < 2 || candidate === keyword) continue;
    if (out.includes(candidate)) continue;
    out.push(candidate);
    if (out.length >= 3) break;
  }
  return out;
}
