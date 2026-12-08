/**
 * 本地文件名解析（MD-01 批次 A）：把「视频文件叶子名 + 所在目录」读成结构化候选。
 *
 * 输出的是**候选**，不是结论：`title / year / season / episode / episodeTitle` 每格都可能为
 * `null`，并附 `confidence`（把握度）与 `evidence`（命中了哪条规则、吃掉了哪段原文）。
 * 之所以要把把握度与依据一起交出去，是因为下游只有两种消费姿势——直接显示，或进待确认队列；
 * 猜出来的年份被当成识别出来的年份显示，用户没有任何途径发现它是猜的。
 *
 * 三条硬约束：
 *
 * 1. **同步纯函数、零 IO**。调用方是作品投影的游标回调（`localFileRepo.scanPathsInOrder`
 *    的 `onBatch` **必须同步**：事务里 await 非 IDB 的 Promise 会自动提交、游标当场作废），
 *    所以这里不读 NFO、不碰桥、不查库。方案 5.3 把 NFO 列为最高优先级，本批**刻意不做**
 *    （决策 X2：读文件要吃每轮 200 次的采样预算，且侧车解析归 MD-02），四层规则里
 *    NFO 那一层空着。
 * 2. **拿不到就是 `null`，不回落 0 / 'other'**。与 `LocalWorkListItem` 的「空 = 还不知道」同一口径。
 * 3. **`title` 不代表作品身份**。它只是「这个名字里像片名的那一段」，最终作品标题归属
 *    MD-02 的多来源覆盖模型；投影行现在仍然用目录名当 `title`（决策 U1 不变）。
 *
 * 为什么不复用 `TitleNormalizer` 的 `parseSeasonNumber` / `parseEpisodeIndex` / `parseYear`：
 * 那三个服务的是「跨源标题比对」，口径与这里不同——`normalizeTitleKey` 把括号整段吞掉
 * （`(2006)` 里的年份证据就没了）；`parseSeasonNumber` 吃不下 `S01E02`（数字后没有词边界，
 * `localMetadata.ts` 的 `seasonEpisodeOf` 正是为这件事写的）；`parseYear` 取第一个
 * 19xx/20xx，于是把「2001太空漫游」读成 2001 年（本模块的裸年份要求两侧有分隔符且不在串首，
 * 就是为了避开这一坑）。只借它两个真正通用的件：`toHalfWidth` 与 `parseChineseNumber`。
 */
import { parseChineseNumber, toHalfWidth } from '@/sources/mapping/TitleNormalizer';
import type { LocalParseConfidence } from '@/types';

/** 结论主要来自哪一层（方案 5.3 的四层，① 侧车 NFO 本批不做，见文件头约束 1） */
export type LocalParseLayer =
  /** ② 明确季集标记（`S01E02` / `第02集` / `1x02` / `EP02`） */
  | 'mark'
  /** ③ 文件名模板（纯数字集号、年份、画质/压制标记） */
  | 'template'
  /** ④ 目录名推断 */
  | 'dirname'
  /** 什么都没命中 */
  | 'none';
/** 解析器自己能给出的把握度（`'user'` 由覆盖层写：那是用户确认，不是推断结果） */
export type FileNameConfidence = Exclude<LocalParseConfidence, 'user'>;

export interface LocalParseEvidence {
  /** 命中的规则名（如 `sxx-exx`）；待确认面板按它念「凭什么这么说」 */
  rule: string;
  layer: LocalParseLayer;
  /** 命中的原文片段，面板要把它显示出来，用户才能判断这条规则用得对不对 */
  matched: string;
}

export interface LocalFileNameParse {
  /** 像片名的那一段；文件名里只剩标记噪声时为 null，由调用方回落目录名 */
  title: string | null;
  /**
   * `title` 是从哪读出来的（`null` = 哪儿都没有）。
   *
   * 为什么单独给一格而不是让调用方比字符串：待确认面板要说「这个片名是我从文件名里抠的」还是
   * 「从目录名推的」——两者可信度不同，猜错时用户改的地方也不同。字符串相同但来源不同，
   * 比对看不出来。
   */
  titleSource: 'filename' | 'dirname' | null;
  year: number | null;
  season: number | null;
  episode: number | null;
  /** 分集名（`S01E02.生命的重量` 里后半段）；认不出为 null */
  episodeTitle: string | null;
  confidence: FileNameConfidence;
  layer: LocalParseLayer;
  evidence: LocalParseEvidence[];
  /** 是否命中 ② 层「明确季集标记」：聚合侧靠它区分「文件名写了第 2 集」与「我数出来像」 */
  explicitMark: boolean;
}

export interface LocalFileNameInput {
  /** 文件叶子名（含扩展名），如 `士兵突击.S01E02.1080p.mkv` */
  fileName: string;
  /** 相对根的目录路径（`/` 分隔、根目录为空串），与 `LocalWorkRecord.dirPath` 同值域 */
  dirPath: string;
}

/** 参与匹配的名字长度上限：防御超长脏名让多条正则线性叠加（同 `MAX_KEY_LENGTH` 的取舍） */
const MAX_PARSE_LENGTH = 240;

/**
 * 画质与压制标记各写一份「替换用」与「探测用」正则太容易分岔（一处改了另一处还在按老口径
 * 判置信度），所以写成字符串源，两个用途从同一份拼出来。
 */
const RESOLUTION_SOURCE = String.raw`\b\d{3,4}[pP]\b|\b\d{3,4}\s?[kK]\b`;
const CODEC_SOURCE = String.raw`\b(?:x\.?26[45]|h\.?26[45]|hevc|avc|av1|vp ?9|xvid|divx|10 ?bit|hdr ?10\+?|web ?-?dl|webrip|hdtv|bd ?rip|bluray|dvd ?rip|hdrip|remux|proper|repack|aac\d?|mp3|flac|ac ?3|e ?ac ?3|dts(?:-hd)?|atmos)\b`;
const RESOLUTION_MARK = new RegExp(RESOLUTION_SOURCE, 'g');
const CODEC_MARK = new RegExp(CODEC_SOURCE, 'gi');
/** 「这个名字带工业标记」= 它是发布文件名而不是随手起的中文名，置信度从 low 升到 medium 的依据 */
const QUALITY_HINT = new RegExp(`${RESOLUTION_SOURCE}|${CODEC_SOURCE}`, 'i');

/**
 * 版本标签：只把文件名里明写出来的画质/编码标记交出去。
 *
 * 与上面的 `QUALITY_HINT` 共用同一份正则源，避免「识别置信度按这套字、版本面板按那套字」。
 * 读不到就是 `null`——界面写「未知」，不拿体积猜分辨率。
 */
const RESOLUTION_READ = new RegExp(RESOLUTION_SOURCE, 'i');
const CODEC_READ = new RegExp(CODEC_SOURCE, 'i');
export function readReleaseMarks(fileName: string): { resolution: string | null; codec: string | null } {
  const leaf = fileName.split(/[\\/]/).pop() ?? fileName;
  return {
    resolution: leaf.match(RESOLUTION_READ)?.[0]?.toUpperCase() ?? null,
    codec: leaf.match(CODEC_READ)?.[0]?.toLowerCase() ?? null,
  };
}

/* ---------- ② 明确季集标记（先长后短：`第2季第3集` 必须整段吃掉，否则被两条短规则分抢） ---------- */

interface MarkRule {
  rule: string;
  re: RegExp;
  read: (m: RegExpExecArray) => { season: number | null; episode: number | null };
}

function intOf(raw: string | undefined | null): number | null {
  if (typeof raw !== 'string') return null;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : null;
}

/** 阿拉伯数字优先、中文数字兜底（`第2集` 与 `第二集` 走同一条规则） */
function numberOf(raw: string | undefined): number | null {
  return intOf(raw) ?? parseChineseNumber(raw);
}

const MARK_RULES: readonly MarkRule[] = [
  {
    rule: 'cn-season-episode',
    re: /第\s*([0-9]{1,2}|[一二两三四五六七八九十]+)\s*季\s*第?\s*([0-9]{1,4}|[一二两三四五六七八九十百零]+)\s*[集话]/,
    read: (m) => ({ season: numberOf(m[1]), episode: numberOf(m[2]) }),
  },
  { rule: 'sxx-exx', re: /\bS(\d{1,2})\s*E(\d{1,3})\b/i, read: (m) => ({ season: intOf(m[1]), episode: intOf(m[2]) }) },
  { rule: 'n-x-n', re: /\b(\d{1,2})x(\d{1,3})\b/i, read: (m) => ({ season: intOf(m[1]), episode: intOf(m[2]) }) },
  {
    rule: 'cn-episode',
    re: /第\s*([0-9]{1,4}|[一二两三四五六七八九十百零]+)\s*[集话期回]/,
    read: (m) => ({ season: null, episode: numberOf(m[1]) }),
  },
  { rule: 'episode-prefix', re: /\bE(?:P\.?|pisode\.?)?\s*[._-]?\s*([0-9]{1,3})\b/i, read: (m) => ({ season: null, episode: intOf(m[1]) }) },
];

/** 单独的季号（`第2季` / `Season 2` / `S02`）：只补季号，不构成「明确集号」 */
const SEASON_RULES: readonly MarkRule[] = [
  {
    rule: 'cn-season',
    re: /第\s*([0-9]{1,3}|[一二两三四五六七八九十百零]+)\s*[季部篇]/,
    read: (m) => ({ season: numberOf(m[1]), episode: null }),
  },
  { rule: 'en-season', re: /\b(?:Season|Series)\s*[._-]?\s*([0-9]{1,2})\b/i, read: (m) => ({ season: intOf(m[1]), episode: null }) },
  { rule: 'short-season', re: /\bS\s*([0-9]{1,2})\b/i, read: (m) => ({ season: intOf(m[1]), episode: null }) },
];

/** 纯数字基名（`01` / `1` / `007`）：常见分集命名，但它是「数出来像」而不是「文件名写了集」 */
const BARE_NUMBER = /^[0-9]{1,3}$/;

/* ---------- ③ 文件名模板：年份与噪声 ---------- */

/** `(2006)` / `【2006】` / `[2006 年]` / `（2006）`：括号里的四位年份是强证据（`（）` 已由 `toHalfWidth` 折成 ASCII） */
const YEAR_IN_BRACKET = /[(【[]\s*((?:19|20)[0-9]{2})\s*(?:年)?\s*[)】\]]/;
/** `2006年`：中文年份后缀同样强 */
const CN_YEAR = /((?:19|20)[0-9]{2})\s*年/;
/** 裸四位年份：两侧必须各有一个分隔符、且不在串首，于是 `2001太空漫游` 不当年份 */
const BARE_YEAR = /((?:19|20)[0-9]{2})(?![0-9])/g;
/** `【全12集】` / `(全集)`：完结标记是噪声，里面没有可用的集号（`第N集` 才是） */
const COMPLETED_MARK = /[(【[]\s*全\s*[0-9]{0,3}\s*[集话]\s*[)】\]]/g;
/** 尾部发布组（`-NF` / `-WiKi`）：只在末尾、且连字符前是分隔符或串首 */
const RELEASE_GROUP = /(?:^|(?<=[\s._-]))-[ \t]*[A-Za-z][A-Za-z0-9]{1,11}$/;
/** 中文修饰词（口径取自 `TitleNormalizer` 的 `NOISE_TOKENS`，只留文件名里真会出现的） */
const NOISE_WORDS: readonly string[] = [
  '高清', '超清', '蓝光', '原画', '完整版', '未删减', '无删减', '加长版', '导演剪辑版',
  '国语', '粤语', '中字', '中英双字', '中英字幕', '中文字幕', '双语', '正式版', '抢先版', '枪版',
];

/** 取扩展名之前的基名：与 `stemOfPath` 同一刀法，但**保留大小写**（片名要原样显示） */
function baseNameOf(fileName: string): string {
  const leaf = fileName.slice(fileName.lastIndexOf('/') + 1);
  const dot = leaf.lastIndexOf('.');
  return dot > 0 ? leaf.slice(0, dot) : leaf;
}

/** 统一全半角、把 `_` 与竖线折成空格、收拢连续空白 */
function normalizeName(raw: string): string {
  return toHalfWidth(raw)
    .replace(/[_|｜]/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
    .slice(0, MAX_PARSE_LENGTH);
}

function leafOfDir(dirPath: string): string | null {
  const trimmed = dirPath.replace(/\/+$/, '');
  if (trimmed.length === 0) return null;
  return trimmed.slice(trimmed.lastIndexOf('/') + 1);
}

/** 目录路径的上一段：`士兵突击/Season 1` → `士兵突击`（叶子只是季号时片名在上一级） */
function parentOfDir(dirPath: string): string | null {
  const trimmed = dirPath.replace(/\/+$/, '');
  const at = trimmed.lastIndexOf('/');
  return at > 0 ? trimmed.slice(0, at) : null;
}

/** 像片名的残留：至少 2 个字符且含文字（CJK / 假名 / 拉丁 / 数字），标点与空格不算 */
const TITLE_CHAR = /[0-9A-Za-z぀-ヿ一-鿿]/;
function looksLikeTitle(text: string): boolean {
  return text.length >= 2 && TITLE_CHAR.test(text);
}

/** 抹掉噪声：带工业标记的括号整段撤，再撤裸画质/压制词、完结标记、`1993年`、中文修饰词，最后收拢空白 */
function stripNoise(text: string): string {
  const bracketNoise = new RegExp(
    String.raw`[(【[][^()【】\[\]]*?(?:${RESOLUTION_SOURCE}|${CODEC_SOURCE}|全\s*[0-9]{0,3}\s*[集话]|(?:19|20)[0-9]{2}\s*年?)[^()【】\[\]]*[)】\]]`,
    'gi',
  );
  let out = text
    .replace(bracketNoise, ' ')
    .replace(COMPLETED_MARK, ' ')
    .replace(RESOLUTION_MARK, ' ')
    .replace(CODEC_MARK, ' ')
    .replace(/(?:19|20)[0-9]{2}\s*年/g, ' ')
    .replace(/[(【)\]]/g, ' ');
  for (const word of NOISE_WORDS) out = out.split(word).join(' ');
  return out.replace(/\s{2,}/g, ' ').replace(/^[\s._-]+|[\s._-]+$/g, '').trim();
}

/**
 * 发布名拿 `.` / `-` 当词分隔（`The.Movie.1080p`），显示时段间折成空格。
 *
 * 只在**词已经定稿**之后做：`RELEASE_GROUP` 要靠尾部那个 `-` 认出 `-NF`，先折就认不出了；
 * 两侧都要求是字母数字，于是 `3.14` 会折但 `v2.` 的悬空点不会变成两个空格。
 */
function foldSeparators(text: string): string {
  return text.replace(/(?<=[0-9A-Za-z])[._-]+(?=[0-9A-Za-z])/g, ' ').trim();
}

/** 「两侧有分隔符且不在串首」——裸四位年份能不能算年份的位置式判据 */
function boundedAt(text: string, at: number, len: number): boolean {
  const after = text[at + len] ?? '';
  return at > 0 && /[\s._()-]/.test(text[at - 1] ?? '') && (after === '' || /[\s._()-]/.test(after));
}

/** 裸四位年份的位置式判定：`BARE_YEAR` 带 `g`，进出都要复位 `lastIndex`，否则会跳过命中 */
function delimiterBoundedYear(text: string): number | null {
  BARE_YEAR.lastIndex = 0;
  let hit = BARE_YEAR.exec(text);
  while (hit) {
    if (boundedAt(text, hit.index, hit[0].length)) {
      const year = intOf(hit[1]);
      BARE_YEAR.lastIndex = 0;
      return year;
    }
    hit = BARE_YEAR.exec(text);
  }
  BARE_YEAR.lastIndex = 0;
  return null;
}

/**
 * 把**已认定**的裸年份从名字段里抹掉（片名不该重复显示年份）。
 * 复用同一条位置判据，于是 `2019款` 这类没被分隔符包住的串不会被误吞。
 */
function cutBoundedYear(text: string, year: number): string {
  const token = String(year);
  BARE_YEAR.lastIndex = 0;
  let hit = BARE_YEAR.exec(text);
  while (hit) {
    if (hit[1] === token && boundedAt(text, hit.index, hit[0].length)) {
      const out = text.slice(0, hit.index) + ' ' + text.slice(hit.index + hit[0].length);
      BARE_YEAR.lastIndex = 0;
      return out;
    }
    hit = BARE_YEAR.exec(text);
  }
  BARE_YEAR.lastIndex = 0;
  return text;
}

/** 目录名能给什么：片名（本段抹掉季号后不像片名就退到上一级）+ 季号 */
function readDir(dirPath: string): { title: string | null; season: number | null } {
  const leaf = leafOfDir(dirPath);
  if (leaf === null) return { title: null, season: null };
  const name = normalizeName(leaf);
  let season: number | null = null;
  let marker: RegExp | null = null;
  for (const rule of SEASON_RULES) {
    const hit = rule.re.exec(name);
    const read = hit ? rule.read(hit).season : null;
    if (read !== null) {
      season = read;
      marker = rule.re;
      break;
    }
  }
  const own = foldSeparators(stripNoise(marker ? name.replace(marker, ' ') : name));
  if (looksLikeTitle(own)) return { title: own, season };
  const parent = parentOfDir(dirPath);
  const up = parent === null ? '' : foldSeparators(stripNoise(normalizeName(parent)));
  return { title: looksLikeTitle(up) ? up : null, season };
}

/**
 * 解析一个本地视频文件名。
 *
 * 规则次序即优先级（方案 5.3 的分层，去掉本批不做的 NFO 层）：
 * ② 明确季集标记 → ③ 文件名模板 → ④ 目录名推断；什么都没命中就 `low`。
 * 每层只取**第一个**命中，不做「多线索投票」：投票会把「看不出」包装成「看得准」，
 * 而界面上只有一个数字可显示，用户无从发现它是几条弱线索的平均值。
 */
export function parseLocalFileName(input: LocalFileNameInput): LocalFileNameParse {
  const raw = normalizeName(baseNameOf(input.fileName));
  const dir = readDir(input.dirPath);
  const evidence: LocalParseEvidence[] = [];
  const out: LocalFileNameParse = {
    title: dir.title,
    titleSource: dir.title === null ? null : 'dirname',
    year: null,
    season: dir.season,
    episode: null,
    episodeTitle: null,
    confidence: 'low',
    layer: dir.title !== null ? 'dirname' : 'none',
    evidence,
    explicitMark: false,
  };
  if (raw.length === 0) return out;

  let before = raw;
  let after = '';

  // ② 明确季集标记：命中即定集号，标记两侧分别是片名段与分集名段
  for (const rule of MARK_RULES) {
    const hit = rule.re.exec(raw);
    if (!hit) continue;
    const read = rule.read(hit);
    if (read.episode === null) continue;
    // 只覆盖**这一层读到的**季号：`士兵突击 Season 2/第3集.mp4` 的季号在目录名里，
    // 标记层只给集号，无条件赋值会把目录那条证据抹成 null。
    if (read.season !== null) out.season = read.season;
    out.episode = read.episode;
    out.layer = 'mark';
    out.explicitMark = true;
    out.confidence = 'high';
    evidence.push({ rule: rule.rule, layer: 'mark', matched: hit[0] });
    before = raw.slice(0, hit.index);
    after = raw.slice(hit.index + hit[0].length);
    break;
  }

  // 孤立季号（`S02` / `第2季`）：不带来集号，所以不算明确标记，但它是文件名里写着的字面证据
  if (out.season === null) {
    for (const rule of SEASON_RULES) {
      const hit = rule.re.exec(before);
      if (!hit) continue;
      const season = rule.read(hit).season;
      if (season === null) continue;
      out.season = season;
      out.layer = out.layer === 'none' ? 'template' : out.layer;
      if (out.confidence === 'low') out.confidence = 'medium';
      evidence.push({ rule: rule.rule, layer: 'template', matched: hit[0] });
      before = before.replace(hit[0], ' ');
      break;
    }
  }

  // ③ 纯数字基名：没有 ② 层标记时才认，它只是「像分集号」
  if (out.episode === null && BARE_NUMBER.test(raw)) {
    out.episode = intOf(raw);
    out.layer = 'template';
    out.confidence = 'medium';
    evidence.push({ rule: 'bare-number', layer: 'template', matched: raw });
    before = '';
  }

  // ③ 年份：括号与 `年` 后缀强，裸四位要两侧有分隔符且不在串首
  const strong = YEAR_IN_BRACKET.exec(raw) ?? CN_YEAR.exec(raw);
  if (strong) {
    out.year = intOf(strong[1]);
    evidence.push({ rule: 'bracket-year', layer: 'template', matched: strong[0] });
  } else {
    const bare = delimiterBoundedYear(raw);
    if (bare !== null) {
      out.year = bare;
      evidence.push({ rule: 'bare-year', layer: 'template', matched: String(bare) });
      // 认定的年份要从片名段里撤掉，否则卡片上念出「The Movie 2019 2019」这种重复
      before = cutBoundedYear(before, bare);
      after = cutBoundedYear(after, bare);
    }
  }
  if (out.confidence === 'low' && (out.year !== null || QUALITY_HINT.test(raw))) {
    out.confidence = 'medium';
    if (out.layer === 'none') out.layer = 'template';
  }

  // 分集名只在 ② 层命中时才有意义：`S01E02.生命的重量` 的后半段
  if (out.layer === 'mark') {
    const tail = foldSeparators(trimReleaseGroup(stripNoise(after)));
    out.episodeTitle = looksLikeTitle(tail) ? tail : null;
  }

  const titleFromName = foldSeparators(trimReleaseGroup(stripNoise(before)));
  if (looksLikeTitle(titleFromName)) {
    out.title = titleFromName;
    out.titleSource = 'filename';
  } else {
    out.title = dir.title;
    out.titleSource = dir.title === null ? null : 'dirname';
  }
  // 走到这里还是 `none`，说明目录名什么也没给，结论只剩文件名里抠出来的那段 → 归 ③ 层
  if (out.layer === 'none' && out.titleSource !== null) out.layer = 'template';
  return out;
}

/** 去掉尾部发布组；去掉后不像片名了就交回调用方回落目录名（返回空串即「别用这段」） */
function trimReleaseGroup(text: string): string {
  const hit = RELEASE_GROUP.exec(text);
  if (!hit) return text;
  const cut = text.slice(0, hit.index);
  return cut.replace(/[\s._-]+$/, '');
}
