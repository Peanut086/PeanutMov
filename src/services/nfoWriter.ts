/**
 * F09：NFO 文本的生成与差异对照（纯函数，不碰文件系统）
 *
 * 这一层只产字符串。为什么 NFO 的写在服务之外还要单独一层：
 *
 * 1. **写回本机目录这一步本批做不到**（`localFs` 桥只有读面，没有 SAF 写面，见
 *    `src/native/localFs.ts` 的 provider 接口）。所以产物以"草稿"的形式交出：
 *    复制、导出、分享三条路都吃同一个字符串，将来接上写面只是换落点，不改生成逻辑。
 * 2. **差异预览必须结构化**。直接给用户看整份 XML 的字符 diff 是没用的——他们要的是
 *    「年份从 2019 改成 2023、导演新增两位」这一句。所以这里既生成 XML，也能把任意
 *    NFO 读回成 `tag → 值` 的表，两者一比就是差异行。
 * 3. **只写 Kodi 认得的标签**，不发明标签。字段口径跟着 `LocalShowMeta`
 *    （MD-02 那份 nfo 契约）走，这样下一轮扫描时我们生成的文件能被自己的解析器读回去——
 *    这是这一版真正的验收标准：**生成的 NFO 必须能被 `localMetadata` 解析回同样的字段**。
 */
import { SCRAPE_OVERVIEW_MAX } from '@/shared/constants';
import type { NfoDraft, NfoFieldDiff, ScrapeMatch } from '@/types';

/** 每部作品的 NFO 文件名沿用 Kodi/Emby 的目录级约定，与 `localMetadata` 的候选顺序一致 */
export function nfoFileName(kind: 'movie' | 'series'): string {
  return kind === 'movie' ? 'movie.nfo' : 'tvshow.nfo';
}

function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function unescapeXml(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)))
    .replace(/&amp;/g, '&');
}

function line(tag: string, value: string | number | null | undefined): string[] {
  const text = value === null || value === undefined ? '' : String(value).trim();
  return text === '' ? [] : [`    <${tag}>${escapeXml(text)}</${tag}>`];
}

function lines(tag: string, values: readonly string[]): string[] {
  return values.filter((v) => v.trim().length > 0).map((v) => `    <${tag}>${escapeXml(v.trim())}</${tag}>`);
}

/** 演员写成块：Kodi 认 `<actor><name>`，也兼容裸 `<actor>名字</actor>`；这里按前者输出 */
function actorLines(names: readonly string[]): string[] {
  return names
    .filter((n) => n.trim().length > 0)
    .flatMap((n) => ['    <actor>', `        <name>${escapeXml(n.trim())}</name>`, '    </actor>']);
}

function cleanText(text: string): string {
  return text.replace(/\r/g, '').replace(/\s+/g, ' ').trim();
}

/** 简介里的换行保留（多行简介很常见），但先掐掉超长与 CR */
function plotText(match: ScrapeMatch): string {
  return match.overview.replace(/\r/g, '').trim().slice(0, SCRAPE_OVERVIEW_MAX);
}

/**
 * 电影 NFO。字段顺序按 Kodi 文档常见写法，稳定顺序也让 diff 只反映"值变了"而不是"排版变了"。
 */
export function buildMovieNfo(match: ScrapeMatch): string {
  const body = [
    ...line('title', match.title),
    ...line('originaltitle', match.originalTitle),
    ...line('sorttitle', match.title),
    ...line('plot', plotText(match)),
    ...line('tagline', match.tagline),
    ...line('year', match.year),
    ...line('premiered', match.firstDate),
    ...line('runtime', match.runtimeMin),
    ...lines('genre', match.genres),
    ...lines('country', match.countries),
    ...lines('studio', match.studios),
    ...lines('director', match.directors),
    ...actorLines(match.actors),
    `    <uniqueid type="tmdb" default="true">${match.tmdbId}</uniqueid>`,
  ];
  return ['<?xml version="1.0" encoding="UTF-8" standalone="yes" ?>', '<movie>', ...body, '</movie>', ''].join('\n');
}

/**
 * 剧集 NFO（目录级 `tvshow.nfo`，描述整部剧）。
 *
 * 刻意不写分集 `.nfo`：那需要每集的 TMDB 剧集详情，一次要再打 N 个请求，
 * 且本批没有写盘面，多产 N 个文件只会让"复制粘贴"更麻烦。整部剧一份，够用。
 */
export function buildShowNfo(match: ScrapeMatch): string {
  const body = [
    ...line('title', match.title),
    ...line('originaltitle', match.originalTitle),
    ...line('sorttitle', match.title),
    ...line('plot', plotText(match)),
    ...line('year', match.year),
    ...line('premiered', match.firstDate),
    ...lines('genre', match.genres),
    ...lines('country', match.countries),
    ...lines('studio', match.studios),
    ...lines('director', match.directors),
    ...actorLines(match.actors),
    `    <uniqueid type="tmdb" default="true">${match.tmdbId}</uniqueid>`,
  ];
  return ['<?xml version="1.0" encoding="UTF-8" standalone="yes" ?>', '<tvshow>', ...body, '</tvshow>', ''].join('\n');
}

export function buildNfo(match: ScrapeMatch): string {
  return match.mediaKind === 'movie' ? buildMovieNfo(match) : buildShowNfo(match);
}

/* ---------- 任意 NFO → 表（差异预览的"改前"侧） ---------- */

/** 差异预览跟踪的标签。名单之外的标签原样保留在文件里，不参与比对也不被我们生成 */
const DIFF_TAGS = [
  'title',
  'originaltitle',
  'plot',
  'year',
  'premiered',
  'runtime',
  'genre',
  'country',
  'studio',
  'director',
  'actor',
  'uniqueid',
] as const;

const DIFF_LABELS: Record<string, string> = {
  title: '片名',
  originaltitle: '原名',
  plot: '简介',
  year: '年份',
  premiered: '首播日期',
  runtime: '单集时长（分钟）',
  genre: '类型',
  country: '国家/地区',
  studio: '制片方',
  director: '导演',
  actor: '演员',
  uniqueid: 'TMDB 编号',
};

/** 人类可读名；名单外的标签退回标签本身（不编一个错的中文名） */
export function nfoFieldLabel(tag: string): string {
  return DIFF_LABELS[tag] ?? tag;
}

/**
 * 读回一个标签的所有值。
 *
 * 只处理我们关心形状的那几种：标量直接取正文；`<actor>` 是块，钻进去找 `<name>`；
 * `<uniqueid>` 带 `type` 属性，只认 `tmdb` 那些（IMDb 编号与本次刮削无关，比出来只会噪音）。
 * **这不是 XML 解析器**——NFO 实践中是扁平的一层标签，真要处理实体、CDATA、命名空间，
 * 该引库而不是把正则写得更长。
 */
export function valuesOfTag(xml: string, tag: string): string[] {
  const re = new RegExp(`<${tag}(\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'gi');
  const out: string[] = [];
  let m: RegExpExecArray | null = re.exec(xml);
  while (m !== null) {
    const attrs = m[1] ?? '';
    const inner = m[2] ?? '';
    if (tag === 'uniqueid' && !/tmdb/i.test(attrs)) {
      m = re.exec(xml);
      continue;
    }
    if (tag === 'actor') {
      const names = [...inner.matchAll(/<name(?:\s[^>]*)?>([\s\S]*?)<\/name>/gi)].map((n) => unescapeXml(cleanText(n[1] ?? '')));
      const picked = names.length > 0 ? names : [unescapeXml(cleanText(stripTags(inner)))];
      out.push(...picked.filter((v) => v.length > 0));
    } else {
      const text = unescapeXml(cleanText(inner));
      if (text.length > 0) out.push(text);
    }
    m = re.exec(xml);
  }
  return out;
}

function stripTags(text: string): string {
  return text.replace(/<[^>]*>/g, ' ');
}

/**
 * 两份 NFO 的逐标签对照。`existing` 为 null（本机没有这个文件）时"改前"侧全空。
 *
 * 本机声明了、草稿里没有的标签**照样成行**（`changed: true`、after 为空）：草稿是整份替换，
 * 不说这一行就是让用户以为自己的旧字段会原样留着。两边都没声明的标签直接不占行。
 */
export function diffNfo(existing: string | null, draft: string): NfoFieldDiff[] {
  const rows: NfoFieldDiff[] = [];
  for (const tag of DIFF_TAGS) {
    const before = existing ? valuesOfTag(existing, tag) : [];
    const after = valuesOfTag(draft, tag);
    if (before.length === 0 && after.length === 0) continue;
    rows.push({ tag, label: nfoFieldLabel(tag), before, after, changed: !sameList(before, after) });
  }
  return rows;
}

/** 顺序也参与比较：演员表换了次序是真变化，Kodi 的 credits 排序会跟着变 */
function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/**
 * 组装草稿：生成 XML + 与本机已有文件的差异。
 *
 * `existingState` 三态是分开的，因为界面上三句话不同：「本机没有这个文件（全新写入）」/
 * 「已有一份，这是差异」/「有一份但读不动（编码不认识或体积超限），无法比对」。
 * 把第三种说成第一种会让用户以为要覆盖掉的东西是空的。
 */
export function buildNfoDraft(match: ScrapeMatch, existing: { xml: string | null; state: 'ok' | 'absent' | 'unreadable' }): NfoDraft {
  const xml = buildNfo(match);
  const fileName = nfoFileName(match.mediaKind);
  return {
    fileName,
    xml,
    diffs: diffNfo(existing.state === 'ok' ? existing.xml : null, xml),
    hasExisting: existing.state === 'ok' && (existing.xml ?? '').length > 0,
    existingState: existing.state,
  };
}
