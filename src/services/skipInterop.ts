/**
 * 片头/片尾标记的对外格式适配（P3）
 *
 * 三条口径决定了这套适配器能不能放心给用户用：
 *
 * 1. **内部只认秒**。外部单位（毫秒、Jellyfin 的 tick=100ns、按帧的帧÷fps）一律在这一层换算完
 *    再进 `SkipMarkRecord`，别处不再出现第二种时间单位。帧率因此根本不进模型：只有在读某个
 *    「以帧计」的载体时才除一次 fps。
 * 2. **导入不覆盖人工事实**。同键（作品 + 集号）本地已有更新或已锁定的记录时跳过并计入
 *    `conflicts`——外部工具看不见本机用户后来改了什么，静默盖掉是最坏的行为。
 * 3. **导出要能原样吃回来**。自有格式带 `showKey`/集号/分母/来源/时间戳，往返幂等（单测钉住）；
 *    外部格式没有这些字段，所以只做导入不做导出，不假装支持。
 *
 * 单位换算收在 `secOf` 一个出口上：猜错单位（片头跳到 90000 秒）是最难受的失效，
 * 只留一个发生点，也就只有一个测试点。
 *
 * 外部载体的字段名来自读源码，不是照印象拼的：Jellyfin 侧对齐 `MediaSegmentDto`
 * （`Type`/`StartTicks`/`EndTicks`）与 Intro Skipper 的 `IntroEnd`/`CreditsStart`，作品与集号
 * 用本仓库 `JellyfinAdapter` 已在用的 `SeriesName`/`ParentIndexNumber`/`IndexNumber`；Plex 侧对齐
 * plexapi 的 `Marker.startTimeOffset`/`endTimeOffset`（毫秒）。Plex 的 `<Video>` 归属属性
 * （`grandparentTitle`/`parentIndex`/`index`/`duration`）本轮没能再对一份真实导出样本，
 * 认错的最坏结果是"归不了属、算进 skipped"，不会写进错的秒数。
 */
import { EPISODE_ANY, showRefOf, skipMarkIdOf } from '@/services/skipProjection';
import { logger } from '@/shared/logger';
import type { SkipMarkRecord, SkipMarkSource } from '@/types';

/** 自有格式标识：导出文件里写死，导入时先按它认门 */
export const OWN_FORMAT = 'peanutmov-skipmarks';
export const OWN_FORMAT_VERSION = 1;

export type SkipImportFormat = 'peanutmov' | 'jellyfin' | 'plex' | 'unknown';

/** 时间单位：只有这四种，超出这个集合的外部载体不做（宁可让用户转一次） */
export type SkipTimeUnit = 'sec' | 'ms' | 'tick';

/** 一条外部标记（时间单位已折成秒） */
export interface ImportedMark {
  /** 载体自带作品键（只有自有格式有）时为真值；null = 由 `title` 解析作品身份 */
  showKey: string | null;
  title: string | null;
  /** 载体自带的季号（Jellyfin `ParentIndexNumber` / Plex `parentIndex`）；null = 对方没标 */
  season?: number | null;
  /** 集号；-1 = 整季通用 */
  episodeNumber: number;
  introEndSec: number | null;
  creditsStartSec: number | null;
  /** 外部那一版的时长（秒）；0 = 对方没给，只能按绝对秒用（无分母不投影） */
  refDurationSec: number;
  /** 外部给的最后修改时间（毫秒）；0 = 没有，落笔时用当前时间 */
  updatedAt: number;
  /** 外部给的创建时间（毫秒）；0 = 没有，用 `updatedAt` 顶上。自有格式带这个，往返才不篡改历史 */
  createdAt: number;
  /** 出处，写进 `originMediaId`，排查时知道这条是哪来的 */
  origin: string;
  verified: boolean;
  source: SkipMarkSource;
  originDigest?: string | null;
  originLine?: string | null;
}

/** 一个格式的读法：`detect` 只管"像不像"，字段容错都在 `toMarks` 里 */
export interface SkipImporter {
  id: SkipImportFormat;
  label: string;
  detect(payload: string): boolean;
  toMarks(payload: string): ImportedMark[];
}

/** 导入结果：能落库的记录 + 落不了地的原因计数 */
export interface SkipImportPlan {
  format: SkipImportFormat;
  label: string;
  /** 主键已算好、可直接落库的记录 */
  records: SkipMarkRecord[];
  /** 与本地更新/已锁定的记录撞键，按本地为准跳过 */
  conflicts: number;
  /** 读出了边界但没法归属（解析不出作品、两侧都没数、集号非法） */
  skipped: number;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** 秒数收口：非有限/负数/不足 1 秒都按「没有」处理——0 秒片头等于没标 */
export function secOf(value: unknown, unit: SkipTimeUnit = 'sec'): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  const sec = unit === 'ms' ? value / 1000 : unit === 'tick' ? value / 1e7 : value;
  const rounded = Math.round(sec);
  return rounded > 0 ? rounded : null;
}

/** 按帧计的外部载体：只在这读的一刻除 fps，模型里仍然是秒 */
export function frameSecOf(frames: unknown, fps: number): number | null {
  const count = num(frames);
  if (count === null || count < 0) return null;
  if (!Number.isFinite(fps) || fps <= 0) return null;
  return secOf(count / fps);
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

/** 整数字段：XML 属性与某些导出全是字符串，`"3"` 得当成 3，`"3.5"`/`""` 当成没有 */
function intOf(value: unknown): number | null {
  const text = typeof value === 'string' ? value.trim() : null;
  if (text !== null) return /^-?\d+$/.test(text) ? Number(text) : null;
  const n = num(value);
  return n === null ? null : Math.trunc(n);
}

function sourceOf(value: unknown): SkipMarkSource {
  return value === 'kv_legacy' || value === 'frame_match' || value === 'imported'
    ? value
    : 'manual';
}

function ownRows(payload: string): Record<string, unknown>[] | null {
  const parsed = JSON.parse(payload) as unknown;
  if (!parsed || typeof parsed !== 'object') return null;
  const raw = parsed as Record<string, unknown>;
  if (raw['format'] !== OWN_FORMAT || !Array.isArray(raw['marks'])) return null;
  return raw['marks'] as Record<string, unknown>[];
}

/** 自有 JSON 一条记录照原样读回：分母、指纹、锁定、来源都带回来，这才叫往返 */
function ownMarks(payload: string): ImportedMark[] {
  const rows = ownRows(payload);
  if (!rows) return [];
  return rows.map((row) => ({
    showKey: str(row['showKey']),
    title: null,
    season: intOf(row['season']),
    episodeNumber: num(row['episodeNumber']) ?? 0,
    introEndSec: secOf(row['introEndSec']),
    creditsStartSec: secOf(row['creditsStartSec']),
    refDurationSec: Math.max(0, num(row['refDurationSec']) ?? 0),
    updatedAt: num(row['updatedAt']) ?? 0,
    createdAt: num(row['createdAt']) ?? 0,
    origin: str(row['originMediaId']) ?? '',
    verified: row['verified'] !== false,
    source: sourceOf(row['source']),
    originDigest: str(row['originDigest']),
    originLine: str(row['originLine']),
  }));
}

export const peanutmovImporter: SkipImporter = {
  id: 'peanutmov',
  label: 'PeanutMov 自有格式',
  detect: (payload) => payload.includes(`"${OWN_FORMAT}"`),
  toMarks: (payload) => {
    try {
      return ownMarks(payload);
    } catch (e) {
      logger.warn('解析自有片头/片尾标记失败（按无数据处理）', String(e));
      return [];
    }
  },
};

/**
 * Jellyfin / Intro Skipper 的段落（只做导入）。
 *
 * 三种载体都见过源码，字段名不猜：
 * - Jellyfin 核心 `MediaSegmentDto`：`Type` = `Intro`|`Outro`，时间是 `StartTicks`/`EndTicks`
 *   （1 tick = 100ns）。核心枚举没有"片尾"，片尾就是 `Outro`。
 * - Intro Skipper 12.0 `SegmentDto`：`Type` = `Introduction`|`Credits`，HTTP 边界上给的是**秒**
 *   （`Start`/`End`），库里才存 ticks。
 * - Intro Skipper v1：`IntroStart`/`IntroEnd`（秒），没有 Type。
 * 归属只认 `SeriesName` + `IndexNumber`（单集标题不能当作品键，否则 `第3集` 会变成一部新片）；
 * 两者都没有的裸段落导出算进 `skipped`——宁可不放，也不造一条永远匹配不上的孤儿标记。
 */
const JELLYFIN_CHILD_KEYS = [
  'Segments',
  'segments',
  'Items',
  'items',
  'MediaSources',
  'Introduction',
  'Credits',
] as const;

/** Jellyfin 默认 JSON 是 PascalCase，但不少工具导出 camelCase；两侧都读一次 */
function fieldOf(row: Record<string, unknown>, key: string): unknown {
  const direct = row[key];
  if (direct !== undefined) return direct;
  return row[`${key.charAt(0).toLowerCase()}${key.slice(1)}`];
}

/** 段落属于哪一侧；预告（Preview）、前情（Recap）、广告（Commercial）一律不要 */
function jellyfinSideOf(value: unknown): 'intro' | 'credits' | null {
  const code = num(value);
  if (code === 5) return 'intro';
  if (code === 4) return 'credits';
  const name = str(value)?.trim().toLowerCase() ?? '';
  if (name === 'intro' || name === 'introduction') return 'intro';
  if (name === 'outro' || name === 'credits') return 'credits';
  return null;
}

interface JellyfinNode {
  row: Record<string, unknown>;
  series: string | null;
  season: number | null;
  episode: number | null;
  durationSec: number | null;
  itemId: string | null;
}

/** 递归展开成「一条 = 一个能读到边界的宿主」，作品/季集/时长按父上下文继承 */
function collectJellyfinNodes(value: unknown, parent: JellyfinNode | null, out: JellyfinNode[]): void {
  if (Array.isArray(value)) {
    for (const child of value) collectJellyfinNodes(child, parent, out);
    return;
  }
  if (!value || typeof value !== 'object') return;
  const row = value as Record<string, unknown>;
  const node: JellyfinNode = {
    row,
    series: str(fieldOf(row, 'SeriesName')) ?? parent?.series ?? null,
    season: intOf(fieldOf(row, 'ParentIndexNumber')) ?? parent?.season ?? null,
    episode: intOf(fieldOf(row, 'IndexNumber')) ?? parent?.episode ?? null,
    durationSec: secOf(num(fieldOf(row, 'RunTimeTicks')), 'tick') ?? parent?.durationSec ?? null,
    itemId: str(fieldOf(row, 'ItemId')) ?? str(fieldOf(row, 'Id')) ?? parent?.itemId ?? null,
  };
  out.push(node);
  for (const key of JELLYFIN_CHILD_KEYS) {
    const child = row[key];
    if (child !== undefined) collectJellyfinNodes(child, node, out);
  }
}

/**
 * 一段边界 → 我们模型里的那一个点。片头取区间**末尾**（`introEndSec`），片尾取区间**起点**
 * （`creditsStartSec`）——两侧的语义不同，混着取会把整段片头当成片尾开始。
 * `undefined` = 这条根本不是一段（父级条目），`null` = 是一段但秒数读不出来。
 */
interface JellyfinSides {
  intro?: number | null;
  credits?: number | null;
}

function jellyfinSides(row: Record<string, unknown>): JellyfinSides {
  const ticks = {
    start: secOf(num(fieldOf(row, 'StartTicks')), 'tick'),
    end: secOf(num(fieldOf(row, 'EndTicks')), 'tick'),
  };
  const secs = { start: secOf(fieldOf(row, 'Start')), end: secOf(fieldOf(row, 'End')) };
  const side = jellyfinSideOf(fieldOf(row, 'Type'));
  if (side === 'intro') return { intro: first(ticks.end, secs.end, secOf(fieldOf(row, 'IntroEnd'))) };
  if (side === 'credits') {
    return { credits: first(ticks.start, secs.start, secOf(fieldOf(row, 'CreditsStart'))) };
  }
  const out: JellyfinSides = {};
  const intro = secOf(fieldOf(row, 'IntroEnd'));
  const credits = secOf(fieldOf(row, 'CreditsStart'));
  if (intro !== null) out.intro = intro;
  if (credits !== null) out.credits = credits;
  return out;
}

function first(...values: (number | null)[]): number | null {
  return values.find((value) => value !== null) ?? null;
}

function jellyfinMarks(payload: string): ImportedMark[] {
  const nodes: JellyfinNode[] = [];
  collectJellyfinNodes(JSON.parse(payload), null, nodes);
  const merged = new Map<string, ImportedMark>();
  for (const node of nodes) {
    const sides = jellyfinSides(node.row);
    if (sides.intro === undefined && sides.credits === undefined) continue;
    mergeMark(merged, {
      showKey: null,
      title: node.series,
      season: node.season,
      episodeNumber: node.episode ?? EPISODE_ANY,
      introEndSec: sides.intro ?? null,
      creditsStartSec: sides.credits ?? null,
      refDurationSec: node.durationSec ?? 0,
      updatedAt: 0,
      createdAt: 0,
      origin: node.itemId ?? 'jellyfin',
      verified: false,
      source: 'imported',
    });
  }
  return [...merged.values()];
}

export const jellyfinImporter: SkipImporter = {
  id: 'jellyfin',
  label: 'Jellyfin / Intro Skipper',
  detect: (payload) =>
    /"(?:Type|type)"\s*:\s*"(?:Intro|Introduction|Outro|Credits)"/i.test(payload) ||
    /IntroEnd|CreditsStart|StartTicks|EndTicks/i.test(payload),
  toMarks: (payload) => {
    try {
      return jellyfinMarks(payload);
    } catch (e) {
      logger.warn('解析 Jellyfin 片头/片尾段落失败（按无数据处理）', String(e));
      return [];
    }
  },
};

/**
 * Plex 的 `<Marker>`（XML，只做导入）。
 *
 * 属性名按 Plex Media Server 的 XML 与 plexapi 的解析口径：`type` 取 `intro` / `credits`
 * （`commercial` 不要），`startTimeOffset` / `endTimeOffset` 与 `duration` 一律是**毫秒**，
 * 作品名在 `<Video>` 上是 `grandparentTitle`（退回 `parentTitle`），集号是 `index`，
 * 季号是 `parentIndex`。一集多版本（多个 `<Media>`）时按先出现的那条算——我们的键只有一个
 * 季集位，本来也存不下两个版本各自的偏移。
 */
const PLEX_ITEM_TEST = /<(Video|Episode)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
const PLEX_MARKER_TEST = /<Marker\b[^>]*>/gi;

/** 从 XML 开标签里取一个属性（属性名来自固定清单，不接受外部拼接） */
function attrOf(tag: string, name: string): string | null {
  const hit = new RegExp(`\\b${name}="([^"]*)"`).exec(tag);
  return hit && hit[1] !== '' ? hit[1] : null;
}

function plexMarks(payload: string): ImportedMark[] {
  const merged = new Map<string, ImportedMark>();
  for (const item of Array.from(payload.matchAll(PLEX_ITEM_TEST))) {
    const [, tagName, openTag, body] = item;
    // 自闭合的 `<Video .../>` 里没有 `<Marker>`，而 `[^>]*>…</Video>` 会一路吃到下一个闭合标签，
    // 把标记算到别的集上，所以直接跳过
    if (!tagName || !openTag || openTag.trimEnd().endsWith('/') || !body) continue;
    const markers = Array.from(body.matchAll(PLEX_MARKER_TEST));
    if (!markers.length) continue;
    const title = attrOf(openTag, 'grandparentTitle') ?? attrOf(openTag, 'parentTitle');
    if (!title) continue;
    let intro: number | null = null;
    let credits: number | null = null;
    for (const marker of markers) {
      const tag = marker[0];
      const type = attrOf(tag, 'type')?.toLowerCase() ?? '';
      if (type === 'intro') intro = first(intro, secOf(intOf(attrOf(tag, 'endTimeOffset')), 'ms'));
      else if (type === 'credits') {
        credits = first(credits, secOf(intOf(attrOf(tag, 'startTimeOffset')), 'ms'));
      }
    }
    if (intro === null && credits === null) continue;
    mergeMark(merged, {
      showKey: null,
      title,
      season: intOf(attrOf(openTag, 'parentIndex')),
      episodeNumber: intOf(attrOf(openTag, 'index')) ?? EPISODE_ANY,
      introEndSec: intro,
      creditsStartSec: credits,
      refDurationSec: secOf(intOf(attrOf(openTag, 'duration')), 'ms') ?? 0,
      updatedAt: 0,
      createdAt: 0,
      origin: attrOf(openTag, 'ratingKey') ?? 'plex',
      verified: false,
      source: 'imported',
    });
  }
  return [...merged.values()];
}

export const plexImporter: SkipImporter = {
  id: 'plex',
  label: 'Plex 标记（XML）',
  detect: (payload) => /<Marker\b/i.test(payload),
  toMarks: (payload) => {
    try {
      return plexMarks(payload);
    } catch (e) {
      logger.warn('解析 Plex 标记失败（按无数据处理）', String(e));
      return [];
    }
  },
};

/** 同 (作品, 季, 集号) 的多个段落并成一条：已有的一侧不被后面的覆盖 */
function mergeMark(map: Map<string, ImportedMark>, mark: ImportedMark): void {
  // 季号必须在键里：`绝命毒师` 的 S01E05 与 S02E05 是两条不同边界，合成一条就互相吞了
  const key = `${mark.showKey ?? mark.title ?? ''}/${mark.season ?? 0}#${mark.episodeNumber}`;
  const prev = map.get(key);
  if (!prev) {
    map.set(key, mark);
    return;
  }
  if (prev.introEndSec === null) prev.introEndSec = mark.introEndSec;
  if (prev.creditsStartSec === null) prev.creditsStartSec = mark.creditsStartSec;
  if (!prev.refDurationSec) prev.refDurationSec = mark.refDurationSec;
  if (prev.season === null || prev.season === undefined) prev.season = mark.season;
}

/** 读取侧的格式注册表：按顺序取第一个 detect 命中的 */
export const SKIP_IMPORTERS: SkipImporter[] = [peanutmovImporter, jellyfinImporter, plexImporter];

export function detectImporter(payload: string): SkipImporter | null {
  const text = payload.trim();
  if (!text) return null;
  return SKIP_IMPORTERS.find((importer) => importer.detect(text)) ?? null;
}

/** 导出用的载荷形状（字段顺序固定，同内容同文本 = 往返幂等） */
interface OwnPayloadMark {
  showKey: string;
  season: number | null;
  episodeNumber: number;
  introEndSec: number | null;
  creditsStartSec: number | null;
  refDurationSec: number;
  originMediaId: string;
  originDigest: string | null;
  originLine: string | null;
  source: SkipMarkSource;
  verified: boolean;
  createdAt: number;
  updatedAt: number;
}

interface OwnPayload {
  format: string;
  version: number;
  exportedAt: number;
  marks: OwnPayloadMark[];
}

function toOwnPayloadMark(record: SkipMarkRecord): OwnPayloadMark {
  return {
    showKey: record.showKey,
    season: record.season,
    episodeNumber: record.episodeNumber,
    introEndSec: record.introEndSec,
    creditsStartSec: record.creditsStartSec,
    refDurationSec: record.refDurationSec,
    originMediaId: record.originMediaId,
    originDigest: record.originDigest ?? null,
    originLine: record.originLine ?? null,
    source: record.source,
    verified: record.verified,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

/**
 * 导出自有格式。按 `showKey + 集号` 排序而不是按时间，重复导出得到同一份文本（`exportedAt`
 * 除外的字段完全稳定）——用户把这份文件当备份丢网盘时，diff 才有意义。
 */
export function buildOwnPayload(records: SkipMarkRecord[], exportedAt = 0): OwnPayload {
  const marks = records
    .filter((row) => row.introEndSec !== null || row.creditsStartSec !== null)
    .map(toOwnPayloadMark)
    .sort((a, b) =>
      a.showKey === b.showKey ? a.episodeNumber - b.episodeNumber : a.showKey < b.showKey ? -1 : 1,
    );
  return { format: OWN_FORMAT, version: OWN_FORMAT_VERSION, exportedAt, marks };
}

/** 导出自有格式（`exportedAt` 带真实时间，仅用于人看；往返比对走 buildOwnPayload） */
export function exportOwnJson(records: SkipMarkRecord[]): string {
  return `${JSON.stringify(buildOwnPayload(records, Date.now()), null, 2)}\n`;
}

/**
 * 一条外部标记 → 一条记录。
 *
 * 作品键优先用载体自带的（自有格式），否则由标题解析；两边都给不出作品身份时不落地——
 * 落到 `m:<出处>` 这种键上等于造一条永远匹配不上的孤儿标记，不如算进 `skipped`。
 */
function toRecord(
  mark: ImportedMark,
  existing: SkipMarkRecord[],
  now: number,
): { record: SkipMarkRecord | null; conflict: boolean } {
  if (!Number.isInteger(mark.episodeNumber) || mark.episodeNumber < -1) {
    return { record: null, conflict: false };
  }
  if (mark.introEndSec === null && mark.creditsStartSec === null) {
    return { record: null, conflict: false };
  }
  // 季号进键：外部载体的作品名（Jellyfin `SeriesName` / Plex `grandparentTitle`）通常不带季号
  // 写法，直接建键会把多季剧各季的同集号并成一条（S01E05 与 S02E05 撞主键）。第一季不加标注词，
  // 与本机"标题里没有季号写法"的既有键保持同一个 `#0` 口径——最常见的单季情形因此能对上。
  const titled =
    mark.season && mark.season > 1 && mark.title ? `${mark.title} 第${mark.season}季` : mark.title;
  const identity = showRefOf(titled, mark.origin);
  const showKey = mark.showKey ?? (titled ? identity.showKey : null);
  if (!showKey) return { record: null, conflict: false };
  const id = skipMarkIdOf(showKey, mark.episodeNumber);
  const local = existing.find((row) => row.id === id);
  // 带时间戳的（自有格式）按时间比；不带的（外部工具）只要本地这条是人工标的就不覆盖
  if (local) {
    const stale = mark.updatedAt > 0 ? local.updatedAt >= mark.updatedAt : local.verified;
    if (stale) return { record: null, conflict: true };
  }
  const updatedAt = mark.updatedAt || now;
  return {
    record: {
      id,
      showKey,
      season: local?.season ?? mark.season ?? identity.season,
      episodeNumber: mark.episodeNumber,
      introEndSec: mark.introEndSec,
      creditsStartSec: mark.creditsStartSec,
      refDurationSec: Math.max(0, Math.round(mark.refDurationSec)),
      originMediaId: mark.origin,
      originDigest: mark.originDigest ?? null,
      originLine: mark.originLine ?? null,
      source: mark.source,
      verified: mark.verified,
      createdAt: local?.createdAt ?? (mark.createdAt || updatedAt),
      updatedAt,
    },
    conflict: false,
  };
}

/**
 * 解析一段外部导出并算出「该写哪些」。
 *
 * 解析失败（JSON 语法错）按"没识别出来"处理：管理页给出可读提示，不把异常抛给用户。
 */
export function planImport(payload: string, existing: SkipMarkRecord[]): SkipImportPlan {
  const importer = detectImporter(payload);
  if (!importer) {
    return { format: 'unknown', label: '无法识别的格式', records: [], conflicts: 0, skipped: 0 };
  }
  const now = Date.now();
  const out: SkipMarkRecord[] = [];
  let conflicts = 0;
  let skipped = 0;
  for (const mark of importer.toMarks(payload)) {
    const { record, conflict } = toRecord(mark, existing, now);
    if (conflict) conflicts += 1;
    else if (!record) skipped += 1;
    else out.push(record);
  }
  return { format: importer.id, label: importer.label, records: out, conflicts, skipped };
}

/** 让 UI 能列出「支持读哪些格式」，不必自己拼字符串 */
export function importerLabels(): { id: SkipImportFormat; label: string }[] {
  return SKIP_IMPORTERS.map((importer) => ({ id: importer.id, label: importer.label }));
}

export const skipInterop = {
  OWN_FORMAT,
  OWN_FORMAT_VERSION,
  SKIP_IMPORTERS,
  buildOwnPayload,
  exportOwnJson,
  planImport,
  detectImporter,
  importerLabels,
  secOf,
  frameSecOf,
};
