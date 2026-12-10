/**
 * 本地目录元数据（B4）：Kodi NFO + 文件名集号
 *
 * 适用对象：以「目录 = 一部剧」组织的源（WebDAV / AList）。这两类源的目录名与文件名
 * 本身携带了全部可读信息，但适配器此前只把它们当自然序字符串用（`number = index + 1`），
 * 于是 `0.预告.mp4`、`花絮.mp4` 这类混入文件会整体顶掉真实集号。
 *
 * 本模块是纯函数层（不碰网络），承担三件事：
 * 1. `parseLocalNfo`：解析 `tvshow.nfo` / `movie.nfo`，读 title / plot / premiered(year)
 *    与 `<episode>` 分集名；SE-02 批次 G 起另读演员 / 导演 / 类型 / 地区四维
 *    （仍是同一套白名单标签 + `textContent`，不新增实体或网络行为）；
 * 2. `orderVideoEntries`：文件名里带集号的按（季, 集）升序，不带的按自然序落到尾部；
 * 3. `pickPosterEntry`：海报优先级（同名图 → poster/folder/cover/banner/fanart → 第一张）。
 *
 * 安全边界：NFO 是「服务端可读文件即用户可控输入」，解析全程只在脱离文档的
 * `DOMParser` 结果上取白名单标签的 `textContent`，既不注入 DOM，也不执行脚本；
 * 浏览器 DOMParser 对外部实体（XXE）不发起网络请求，因此不需要额外的实体开关。
 * 取正文前按扩展名精确匹配文件名，普通目录零额外请求；命中后最多 1 次 GET，
 * 并用 `MAX_NFO_BYTES` 拦住「被改成二进制的 .nfo」。
 */
import { parseEpisodeIndex, parseSeasonNumber, parseYear } from '@/sources/mapping/TitleNormalizer';
import { stripHtml } from '@/sources/base/normalize';

/** NFO 文件名候选（大小写不敏感，按优先级）：tvshow 覆盖 movie，目录即剧 */
const NFO_CANDIDATES = ['tvshow.nfo', 'movie.nfo', 'series.nfo'] as const;

/** 单个 NFO 的体积上限：正常 tvshow.nfo 在几 KB 量级，超限直接放弃读取 */
export const MAX_NFO_BYTES = 256 * 1024;

/** 海报文件名优先级（fanart 是横版背景图，只作靠后兜底） */
const POSTER_HINTS = ['poster', 'folder', 'cover', 'banner', 'fanart'] as const;

/**
 * 分集名里的集号标记：`[S01E01]`、`【S1E1】`、`(S01E01)`、裸 `S01E01` 都算。
 * 包边只用括号字符：中日韩文字本身就是 \W，`\W*` 会把「平凡的世界」一起吞掉。
 */
const EPISODE_MARK = /[[【(]?\s*[Ss]\d{1,2}[Ee]\d{1,4}\s*[\])】]?/g;

export interface LocalEpisodeMeta {
  /** NFO 里的集号（`<episode>` / SxxExx），解析不到为 null */
  number: number | null;
  season: number | null;
  /** NFO 里的分集标题，缺失为 null */
  title: string | null;
  /** `<filename>` 去扩展名后的基名（小写），用于与视频文件对齐 */
  fileNameKey: string | null;
}

export interface LocalShowMeta {
  /** `<title>`；movie 与 tvshow 同义 */
  title: string | null;
  /** `<plot>`，缺失时退 `<outline>`；已去 HTML 标签 */
  plot: string | null;
  /** `<premiered>` 的年份，缺失时退 `<year>` / `<aired>` */
  year: number | null;
  /**
   * 类型判定（MD-02 / 决策 U2）：只由 nfo 的**根元素**说，`<movie>` → 电影，
   * `<tvshow>` / `<series>` → 剧集。
   *
   * 口径是「有 nfo 才有，没有即 null」，绝不从「有没有分集」「目录里有几个视频」反推：
   * 那种推断会把单片目录（`movie.nfo` 缺失的一部电影）说成剧集，而 MD-02 的整条立场是
   * 「本地元数据层只陈述文件里写了什么」。也**判不出** `anime` / `variety`——Kodi 的
   * nfo 体系没有这两个概念，硬给就是凭空发明；它们仍归 MD-01/MD-03。
   */
  kind: 'movie' | 'series' | null;
  /**
   * nfo 声明的集数（MD-02 / 决策 U3）：目录级 nfo 里 `<episode>` / `<episodedetails>`
   * 块的**个数**。
   *
   * 它与「目录里有几个视频文件」是两回事，也**不许**在拿不到时回退成文件数——
   * 后者正是本项目要修的病灶：花絮把集数顶上去、缺片把集数压下来。0 就是 0（这份 nfo
   * 没声明任何分集），由调用方按「没有这个字段」处理（写 `null`，界面念「集数未知」）。
   */
  episodeCount: number;
  episodeMeta: LocalEpisodeMeta[];
  /**
   * `<actor><name>` 的姓名（SE-02 批次 G）：按文档序、去重、截到 `LOCAL_META_LIST_CAP`。
   *
   * 空数组就是「这份 nfo 没写演员」，与「写了但一个都没读出来」不同——后者不可能：
   * 读得出 `<actor>` 就一定读得出它的文本。调用方据此决定「这一格连格子一起缺」。
   */
  actors: string[];
  /** `<director>`（Kodi 的 `<director>` 与 `<director><name>` 两种写法都吃） */
  directors: string[];
  /** `<genre>`：可重复出现，逐个收 */
  genres: string[];
  /** `<country>` / `<productioncountry>`：Kodi 两个标签都在用，按出现顺序合并去重 */
  countries: string[];
}

export interface EpisodeTitleInput {
  /** 视频文件名（含扩展名） */
  fileName: string;
  /** orderVideoEntries 之后的下标（0 基） */
  position: number;
}

function baseNameOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

/** 取目录列表里实际存在的 NFO 文件名；没有 → null（调用方据此省掉一次请求） */
export function findNfoFileName(names: readonly string[]): string | null {
  const lower = names.map((name) => ({ raw: name, key: name.toLowerCase() }));
  for (const candidate of NFO_CANDIDATES) {
    const hit = lower.find((item) => item.key === candidate);
    if (hit) return hit.raw;
  }
  return null;
}

/** NFO 是否值得读取：文件名精确命中候选且体积在上限内（size <= 0 表示服务端未给，放行） */
export function shouldReadNfo(fileName: string | null, sizeBytes: number): boolean {
  if (fileName === null) return false;
  const isCandidate = (NFO_CANDIDATES as readonly string[]).includes(fileName.toLowerCase());
  return isCandidate && !(sizeBytes > MAX_NFO_BYTES);
}

function childByLocalName(parent: Element, localName: string): Element | null {
  for (let i = 0; i < parent.children.length; i += 1) {
    const child = parent.children.item(i);
    if (child && (child.localName === localName || child.nodeName === localName)) return child;
  }
  return null;
}

function descendantsByLocalName(parent: Element, localName: string): Element[] {
  const out: Element[] = [];
  for (let i = 0; i < parent.children.length; i += 1) {
    const child = parent.children.item(i);
    if (!child) continue;
    if (child.localName === localName || child.nodeName === localName) out.push(child);
    out.push(...descendantsByLocalName(child, localName));
  }
  return out;
}

function textOf(element: Element | null): string {
  return (element?.textContent ?? '').trim();
}

function toPositiveInt(value: string): number | null {
  const num = Number.parseInt(value, 10);
  return Number.isFinite(num) && num > 0 ? num : null;
}

/** `<title>` / `<plot>` 这类标量：只认根元素的直接子节点，避免抓到嵌套的剧集块 */
function scalar(root: Element, localName: string): string | null {
  const text = textOf(childByLocalName(root, localName));
  return text.length > 0 ? text : null;
}

/**
 * 可重复标量的行存储上限（SE-02 批次 G）。
 *
 * 有 `movie.nfo` 会写几百个演员；`workMetadata` 每轮整根替换，全存进去等于让一次元数据采集
 * 背上几百 KB 的写放大。截到 40 之后筛「第 41 个演员」筛不到——那是已声明的取舍，
 * 界面对应「只列了采到的那部分」这一句，不假装整个演职员表都在手里。
 */
export const LOCAL_META_LIST_CAP = 40;

/** 一个块下所有同名**直接**子节点，按文档序（`<genre>` / `<country>` 在 Kodi nfo 里可重复） */
function childrenByLocalName(parent: Element, localName: string): Element[] {
  const out: Element[] = [];
  for (let i = 0; i < parent.children.length; i += 1) {
    const child = parent.children.item(i);
    if (child && (child.localName === localName || child.nodeName === localName)) out.push(child);
  }
  return out;
}

/** 收成一串去重的可读值：空文本丢掉，大小写差异算同一个 */
function pushUnique(out: string[], seen: Set<string>, raw: string): boolean {
  if (raw.length === 0) return false;
  const key = raw.toLowerCase();
  if (seen.has(key)) return false;
  seen.add(key);
  out.push(raw);
  return out.length < LOCAL_META_LIST_CAP;
}

/** `<genre>` / `<country>` 这类可重复标量 */
function scalarList(root: Element, localNames: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const localName of localNames) {
    for (const el of childrenByLocalName(root, localName)) {
      if (!pushUnique(out, seen, textOf(el))) return out;
    }
  }
  return out;
}

/**
 * `<actor>` / `<director>` 的两种真实写法都要吃下：
 * - 对象块：`<actor><name>Tom Hanks</name><role> Woody </role><thumb>…</thumb></actor>`
 *   —— 直接取 `textContent` 会把角色名与封面 URL 一起串进「演员」，所以只取 `<name>`；
 * - 裸串：`<actor>Tom Hanks</actor>`（Kodi 旧导出与不少手工 nfo）。
 */
function personList(root: Element, localName: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const el of childrenByLocalName(root, localName)) {
    const text = el.children.length > 0 ? textOf(childByLocalName(el, 'name')) : textOf(el);
    if (!pushUnique(out, seen, text)) return out;
  }
  return out;
}

/** 年份：premiered / aired / firstaired 里的 19xx-20xx，其次裸 `<year>` */
function yearOf(root: Element): number | null {
  for (const tag of ['premiered', 'aired', 'firstaired', 'releasedate', 'year']) {
    const raw = scalar(root, tag);
    if (raw === null) continue;
    const year = parseYear(raw);
    if (year !== null) return year;
  }
  return null;
}

/**
 * 解析一条分集记录。两种真实形态都要吃下：
 * - 对象块：`<episode><title>..</title><season>1</season><episode>1</episode><filename>..</filename></episode>`
 *   / 根元素为 `<episodedetails>` 的单集 nfo；
 * - 扁平串：`<episode>平凡的世界 [S01E01] 1080P.mp4</episode>`（豆瓣/Kodi 常见导出）。
 */
/** 分集名里的压制/来源标记：出现在标题尾部只是噪声 */
const CODEC_MARK = /\b\d{3,4}[pi]\b|\bx26[45]\b|\bhevc\b|\bweb-?dl\b|\bhdtv\b/gi;

/**
 * 分集标题清洗：去掉 `[S01E01]` 标记段与 `1080P` 这类压制标记，再收拢空白；
 * 全被标记占满（纯文件名）则返回 null，由调用方回落基名。
 */
function normalizeEpisodeTitle(raw: string): string | null {
  const cleaned = raw
    .replace(EPISODE_MARK, ' ')
    .replace(CODEC_MARK, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return cleaned.length > 0 ? cleaned : null;
}

/** 只取路径最后一段再去扩展名：nfo 的 `<filename>` 常带 `Season 2/` 前缀 */
function leafBaseName(fileName: string): string {
  const leaf = fileName.slice(fileName.lastIndexOf('/') + 1);
  return baseNameOf(leaf);
}

/** 取 `<episode>` / `<season>` 的数字：先直接子节点，再后代（新版 nfo 把它们放在 `<ids>` 里） */
function numberTag(root: Element, localName: string): number | null {
  const direct = toPositiveInt(textOf(childByLocalName(root, localName)));
  if (direct !== null) return direct;
  for (const node of descendantsByLocalName(root, localName)) {
    const value = toPositiveInt(textOf(node));
    if (value !== null) return value;
  }
  return null;
}

function parseEpisodeElement(element: Element): LocalEpisodeMeta | null {
  // 对象块（有子元素）与扁平串（纯文本）互斥：前者的 textContent 会把子节点数字串成一串
  const inline = element.children.length === 0 ? textOf(element) : '';
  const titleElement = childByLocalName(element, 'title');
  const rawTitle = titleElement ? textOf(titleElement) : inline;
  // 扁平串通常是文件名：先脱扩展名，再脱 `[S01E01]` 标记段，否则选集列表出现 `.mp4`
  const title = normalizeEpisodeTitle(titleElement ? rawTitle : baseNameOf(rawTitle));
  // 季集一次取回：TitleNormalizer 的季号正则吃不下 `S01E02`（数字后无词边界）
  const pair = seasonEpisodeOf(inline || rawTitle);
  const number =
    numberTag(element, 'episode') ??
    pair?.episode ??
    parseEpisodeIndex(inline) ??
    parseEpisodeIndex(rawTitle) ??
    null;
  const season =
    numberTag(element, 'season') ?? pair?.season ?? parseSeasonNumber(inline || rawTitle) ?? null;
  const fileName = textOf(childByLocalName(element, 'filename')) || inline || null;
  if (number === null && title === null) return null;
  return {
    number,
    season,
    title,
    fileNameKey: fileName === null ? null : leafBaseName(fileName).toLowerCase(),
  };
}

/** 分集记录：`<episode>` / `<episodedetails>`，排除作为另一条分集子节点的那些，按文档序 */
function episodeBlocks(root: Element): Element[] {
  const blocks = [
    ...descendantsByLocalName(root, 'episode'),
    ...descendantsByLocalName(root, 'episodedetails'),
  ].filter((el) => !hasEpisodeAncestor(el, root));
  blocks.sort((a, b) => compareDocumentPosition(a, b));
  return blocks;
}

function toEpisodeMeta(blocks: readonly Element[]): LocalEpisodeMeta[] {
  return blocks
    .map((block) => parseEpisodeElement(block))
    .filter((meta): meta is LocalEpisodeMeta => meta !== null)
    .map((meta, index) => (meta.number === null ? { ...meta, number: index + 1 } : meta));
}

/** 文档顺序比较（episode 与 episodedetails 两批合并后需要恢复原始出现顺序） */
function compareDocumentPosition(a: Element, b: Element): number {
  const relation = a.compareDocumentPosition(b);
  if (relation & 4) return -1;
  if (relation & 2) return 1;
  return 0;
}

function hasEpisodeAncestor(el: Element, stop: Element): boolean {
  let node = el.parentElement;
  while (node && node !== stop) {
    const name = (node.localName || node.nodeName).toLowerCase();
    if (name === 'episode' || name === 'episodedetails') return true;
    node = node.parentElement;
  }
  return false;
}

/**
 * 按本地名找最外层的目录级根。不能用 `documentElement`：happy-dom（单测环境）把 XML
 * 按 HTML 解析，根变成 `<html>`，真机 Chromium 才给 `<tvshow>`——扫描本地名让两个环境
 * 走同一条判定路径，测过的就是跑着的。
 */
function findKnownRoot(doc: Document, names: string[]): Element | null {
  const all = doc.getElementsByTagName('*');
  for (let i = 0; i < all.length; i += 1) {
    const el = all.item(i);
    if (!el) continue;
    if (names.includes((el.localName || el.nodeName).toLowerCase())) return el;
  }
  return null;
}

/**
 * 解析 `tvshow.nfo` / `movie.nfo` / `movieset.nfo` 正文。
 * 非 XML、空串、根元素不是 Kodi 系列标签 → 返回 null（调用方按「没有本地元数据」处理）。
 */
export function parseLocalNfo(xml: string | null | undefined): LocalShowMeta | null {
  const trimmed = (xml ?? '').trim();
  if (trimmed.length === 0) return null;
  let doc: Document;
  try {
    doc = new DOMParser().parseFromString(trimmed, 'application/xml');
  } catch {
    return null;
  }
  if (doc.getElementsByTagName('parsererror').length > 0) return null;
  // 只认目录级 nfo 的根元素：`<episodedetails>` 是分集文件，把它的 `<title>` 当片名会张冠李戴
  const knownRoot = ['tvshow', 'movie', 'series'];
  const root = findKnownRoot(doc, knownRoot);
  if (!root) return null;

  const blocks = episodeBlocks(root);
  // 类型只认根元素这个名字（决策 U2）：`<movie>` 是电影，`<tvshow>` / `<series>` 是剧集。
  // 不看有没有分集——一部电影的 nfo 里也可能有 `<episodelist>`，反过来空剧集目录也不构成剧集。
  const rootName = (root.localName || root.nodeName).toLowerCase();
  return {
    title: scalar(root, 'title'),
    plot: stripHtml(scalar(root, 'plot') ?? scalar(root, 'outline') ?? undefined),
    year: yearOf(root),
    kind: rootName === 'movie' ? 'movie' : 'series',
    // 数的是**声明块**，不是「能解析出众集号的那几块」：`<episode>某某.mp4</episode>` 解析不出
    // 集号也照样是一集（决策 U3 的口径是「nfo 说了多少集」，与目录里实际有几个文件无关）
    episodeCount: blocks.length,
    episodeMeta: toEpisodeMeta(blocks),
    // 四维（SE-02 批次 G）只从**目录级根元素**的直接子节点取：分集块里的 `<genre>`
    // 说的是那一集，冒充整部作品的类型就是把话说重了。
    actors: personList(root, 'actor'),
    directors: personList(root, 'director'),
    genres: scalarList(root, ['genre']),
    countries: scalarList(root, ['country', 'productioncountry']),
  };
}

interface NumberedEntry<T> {
  entry: T;
  index: number;
  number: number | null;
  season: number;
}

function toNumbered<T extends { name: string }>(entry: T, index: number): NumberedEntry<T> {
  const base = baseNameOf(entry.name);
  const pair = seasonEpisodeOf(base);
  return {
    entry,
    index,
    number: pair ? pair.episode : parseEpisodeIndex(base),
    season: pair ? pair.season : (parseSeasonNumber(base) ?? 1),
  };
}

/**
 * SxxExx 一次取回季与集。不能拆成 TitleNormalizer 的两个函数：
 * 它的季号正则要求数字后出现词边界，而 `S01E02` 里 `01` 后面是字母 `E`，季号恒为 null，
 * 跨季目录就会只按集号排序（S02E01 排到 S01E02 前面）。
 */
function seasonEpisodeOf(name: string): { season: number; episode: number } | null {
  const hit = /\bs\s*(\d{1,2})\s*e\s*(\d{1,4})\b/i.exec(name);
  if (!hit || !hit[1] || !hit[2]) return null;
  return { season: Number(hit[1]), episode: Number(hit[2]) };
}

/**
 * 按集号重排视频文件。
 *
 * - 没有任何文件带可解析集号 → 原样返回（无 NFO / 纯电影目录行为不变）；
 * - 只有 1 个文件带集号 → 原样返回：单点无法判断这是剧集目录还是「片名里恰好有数字」，
 *   此时重排的期望收益低于误排风险；
 * - 否则：带集号的按（季, 集, 原自然序）升序，不带的（花絮 / 预告 / 无编号）按原自然序落尾。
 *
 * 返回顺序即最终集号（`number = 下标 + 1`），所以 `getDetail` 与 `resolvePlayUrl`
 * 必须共用本函数，否则集号会漂移、集 ID 对不上。
 */
export function orderVideoEntries<T extends { name: string }>(entries: readonly T[]): T[] {
  const numbered = entries.map(toNumbered);
  const withNumber = numbered.filter((item) => item.number !== null);
  if (withNumber.length < 2) return [...entries];
  const without = numbered.filter((item) => item.number === null);
  withNumber.sort((a, b) => {
    if (a.season !== b.season) return a.season - b.season;
    if (a.number !== b.number) return (a.number ?? 0) - (b.number ?? 0);
    return a.index - b.index;
  });
  return [...withNumber, ...without].map((item) => item.entry);
}

/**
 * 海报选取（B4 口径，两个适配器共用）：
 * 同名图（依次比对给定候选名）→ poster/folder/cover/banner/fanart → 第一张；空列表 → null。
 * `names` 传多个是因为有 nfo 时片名来自 `<title>`，而图常按目录名命名（TV/TV.jpg）。
 */
export function pickPosterEntry<T extends { name: string }>(
  images: readonly T[],
  names: readonly (string | null)[],
): T | null {
  if (images.length === 0) return null;
  for (const raw of names) {
    const want = (raw ?? '').trim().toLowerCase();
    if (want.length === 0) continue;
    const exact = images.find((image) => baseNameOf(image.name).toLowerCase() === want);
    if (exact) return exact;
  }
  const hinted = pickHintedPoster(images);
  return hinted ?? images[0] ?? null;
}

/** 按 HINTS 优先级逐个比对：先整段基名命中（poster.jpg），再退到包含关系（show-poster.jpg） */
function pickHintedPoster<T extends { name: string }>(images: readonly T[]): T | null {
  const keys = images.map((image) => baseNameOf(image.name).toLowerCase());
  for (const hint of POSTER_HINTS) {
    const exact = keys.indexOf(hint);
    if (exact >= 0) return images[exact] ?? null;
    const partial = keys.findIndex((key) => key.includes(hint));
    if (partial >= 0) return images[partial] ?? null;
  }
  return null;
}

/**
 * 从 NFO 分集记录里取一集显示名。
 * 匹配次序：文件名基名一致 →（季, 集）一致 → 列表位置一致；都不中则返回 null，
 * 由调用方保留文件名基名（现有行为）。
 */
export function episodeTitleFromMeta(meta: LocalShowMeta | null, input: EpisodeTitleInput): string | null {
  if (!meta || meta.episodeMeta.length === 0) return null;
  const fileKey = baseNameOf(input.fileName).toLowerCase();
  const byName = meta.episodeMeta.find(
    (item) => item.fileNameKey !== null && item.fileNameKey.length > 0 && item.fileNameKey === fileKey,
  );
  const named = byName ?? null;
  if (named?.title) return named.title;
  const fileNumber = parseEpisodeIndex(fileKey);
  const byNumber =
    fileNumber === null
      ? null
      : meta.episodeMeta.find((item) => item.number === fileNumber && item.title !== null);
  if (byNumber?.title) return byNumber.title;
  return meta.episodeMeta[input.position]?.title ?? null;
}
