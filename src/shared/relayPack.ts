/**
 * 观影片段接力包格式（F06）
 *
 * 一句话：把「片名 + 集号 + 看到哪 + 片单 + 片源说明」折成一份**只有元数据**的外发文档，
 * 朋友导入后能接着看。与备份的分工很清楚——备份搬的是本机数据库，接力包搬的是「坐标」，
 * 因此它独立成格式（`PeanutRelay` v1），不搭备份 schema v9 的车：把外发面收窄成一份
 * 可逐字段审计的白名单，比在备份文档上再加一层「导出时删掉这些」可靠得多。
 *
 * 隐私边界（刻意的设计，不是遗漏）：
 * - 不含播放 URL、Cookie、Token、密码；
 * - 不含订阅地址、源 id、`mediaId`/`fileId`/`taskId`；
 * - 不含本机绝对路径与设备标识。
 * 导出侧靠**白名单构造**（未知字段压根不进文档）兜住，导入侧靠 `sanitizeRelayText`
 * 把用户手写的片源说明里的链接与凭据打掉——那一段是自由文本，是这份文档里唯一
 * 可能被人塞进订阅地址的格子。
 *
 * 本模块只做纯计算与形状校验，不碰存储、加密、仓储：脏文本来自外部剪贴板与别人的文件，
 * 属于不可信输入，任何畸形都换成结论字段而不是异常（与 `shareCodeService.decodeShareCode` 同规矩）。
 */
import {
  RELAY_COLLECTION_ITEMS_MAX,
  RELAY_COLLECTIONS_MAX,
  RELAY_ITEMS_MAX,
  RELAY_NOTE_MAX_LENGTH,
  RELAY_SOURCE_HINTS_MAX,
  RELAY_TITLE_MAX_LENGTH,
} from '@/shared/constants';
import type { MediaType } from '@/types';

export const RELAY_FORMAT = 'PeanutRelay';
export const RELAY_VERSION = 1;

/** 接力包里的一部作品（含最后看到的集与位置） */
export interface RelayItem {
  title: string;
  year: number | null;
  season: number | null;
  type: MediaType;
  /** 集号；电影为 null */
  episodeNumber: number | null;
  /** 看到哪（秒）；未知为 null，导入侧不会因此造出一条「第 0 秒」的历史 */
  positionSec: number | null;
  /** 该集时长（秒）；与位置成对才有意义，未知为 null */
  durationSec: number | null;
  finished: boolean;
  note: string | null;
}

/** 接力包里的一张片单快照（只有单名、备注与条目，没有任何本机 id） */
export interface RelayCollection {
  name: string;
  note: string | null;
  items: Array<{ title: string; year: number | null; note: string | null }>;
}

/** 片源说明的类别：采集站 / 网盘 / 其它，只影响界面怎么念 */
export type RelayHintType = 'collect' | 'netdisk' | 'other';

/** 用户手写的片源说明（「我用的是某某订阅里的电影源」那一句） */
export interface RelaySourceHint {
  name: string;
  type: RelayHintType;
  note: string | null;
}

export interface RelayPack {
  format: typeof RELAY_FORMAT;
  version: number;
  createdAt: number;
  items: RelayItem[];
  collections: RelayCollection[];
  sourceHints: RelaySourceHint[];
}

/** 导入侧看到的丢弃计数：预览必须说得出「少了什么、为什么少」，不许静默吞 */
export interface RelayDropStat {
  items: number;
  collections: number;
  sourceHints: number;
}

export type RelayParseFailure = 'empty' | 'not-relay' | 'version-unsupported' | 'malformed' | 'encrypted';

export type RelayParseResult =
  | { ok: true; form: 'file' | 'code'; pack: RelayPack; dropped: RelayDropStat }
  | { ok: false; reason: RelayParseFailure; message: string };

const MEDIA_TYPES: readonly string[] = ['movie', 'series', 'anime', 'variety', 'other'];
const HINT_TYPES: readonly string[] = ['collect', 'netdisk', 'other'];
const EPISODE_MAX = 5000;
const SEASON_MAX = 200;
/** 秒数上限：与口令同一格「一天之内」，超了就是脏数据而不是真的看了 30 小时 */
const POSITION_MAX_SEC = 24 * 60 * 60;
const CODE_PATTERN = /PeanutRelay(\d+)\.([A-Za-z0-9_-]{4,400000})/;
const HINT_NAME_MAX_LENGTH = 30;

/**
 * 链接形态：带协议的、`www.` 开头的、以及常见顶级域的裸域名（订阅地址多半是最后这一类）。
 *
 * 协议段允许不带 `//`：`magnet:?xt=…` 与 `thunder://` 不同形，只按 `://` 匹配会让磁力链接
 * 整条留在自由文本里，而那正是「片源说明」这一格最可能被塞进去的东西。
 */
const URL_PATTERNS: RegExp[] = [
  /\b(?:https?|ftp|file|magnet|thunder|ed2k):(?:\/\/)?[^\s，。；、)）\]]+/gi,
  /\bwww\.[^\s，。；、)）\]]+/gi,
  /\b[\w-]+(?:\.[\w-]+)*\.(?:com|net|org|cc|cn|io|me|tv|app|dev|xyz|top|vip|club|info|biz|site|live)(?:\/[^\s，。；、)）\]]*)?/gi,
];
/** 凭据赋值：`cookie: xxx`、`__pus=xxx`、`token=xxx`…… 值整段打掉 */
const CREDENTIAL_PATTERN = /\b(?:cookie|set-cookie|authorization|token|access[_-]?token|password|passwd|pwd|secret|__pus|__puus|__sdts)\b\s*[:=]\s*\S+/gi;
/** 本机绝对路径：Windows 盘符与类 Unix 数据根 */
const ABS_PATH_PATTERN = /(?:[a-z]:[\\/]|\\\\)[^\s，。；、)）\]]*|(?:\/(?:storage|data|home|mnt|sdcard|Users|var|root)\/)[^\s，。；、)）\]]*/gi;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 洗一段自由文本：去掉链接、凭据与绝对路径，压掉控制字符与多余空白，再截到上限。
 *
 * 先删再截而不是先截再删：截断点落在一条链接中间会让剩下的半截看起来像正文。
 */
export function sanitizeRelayText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  let text = value.replace(/[\u0000-\u001f\u007f]/g, ' ');
  for (const pattern of URL_PATTERNS) text = text.replace(pattern, '');
  text = text.replace(CREDENTIAL_PATTERN, '').replace(ABS_PATH_PATTERN, '');
  text = text.replace(/\s{2,}/g, ' ').trim();
  if (!text) return null;
  return text.slice(0, max);
}

function intOrNull(raw: unknown, min: number, max: number): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  const value = Math.round(raw);
  if (value < min || value > max) return null;
  return value;
}

function secondsOrNull(raw: unknown): number | null {
  const value = intOrNull(raw, 0, POSITION_MAX_SEC);
  return value;
}

function mediaTypeOf(value: unknown): MediaType {
  return MEDIA_TYPES.includes(String(value)) ? (value as MediaType) : 'other';
}

function hintTypeOf(value: unknown): RelayHintType {
  return HINT_TYPES.includes(String(value)) ? (value as RelayHintType) : 'other';
}

/* ---------- 构造（导出侧唯一的成文入口） ---------- */

/**
 * 把散落的读数收成一份合法文档。
 *
 * 逐字段白名单复制而不是展开入参：未知字段进不了文档，等于「以后谁在源记录上又加一格
 * 敏感字段」不会顺着 `...item` 漏到朋友手机上。
 */
export function buildRelayPack(input: {
  createdAt?: number;
  items: readonly Partial<RelayItem>[];
  collections?: readonly Partial<RelayCollection>[];
  sourceHints?: readonly Partial<RelaySourceHint>[];
}): { pack: RelayPack; dropped: RelayDropStat } {
  const dropped: RelayDropStat = { items: 0, collections: 0, sourceHints: 0 };
  const items: RelayItem[] = [];
  for (const raw of input.items) {
    if (items.length >= RELAY_ITEMS_MAX) {
      dropped.items += 1;
      continue;
    }
    const title = sanitizeRelayText(raw.title, RELAY_TITLE_MAX_LENGTH);
    if (!title) {
      dropped.items += 1;
      continue;
    }
    const position = typeof raw.positionSec === 'number' ? secondsOrNull(raw.positionSec) : null;
    const duration = typeof raw.durationSec === 'number' ? secondsOrNull(raw.durationSec) : null;
    items.push({
      title,
      year: intOrNull(raw.year, 1900, 2100),
      season: intOrNull(raw.season, 1, SEASON_MAX),
      type: mediaTypeOf(raw.type),
      episodeNumber: intOrNull(raw.episodeNumber, 1, EPISODE_MAX),
      positionSec: position,
      // 时长只跟位置成对出现：没有位置的一行，时长对导入侧毫无用处
      durationSec: position === null ? null : duration,
      finished: raw.finished === true,
      note: sanitizeRelayText(raw.note, RELAY_NOTE_MAX_LENGTH),
    });
  }

  const collections: RelayCollection[] = [];
  for (const raw of input.collections ?? []) {
    if (collections.length >= RELAY_COLLECTIONS_MAX) {
      dropped.collections += 1;
      continue;
    }
    const name = sanitizeRelayText(raw.name, RELAY_TITLE_MAX_LENGTH);
    if (!name) {
      dropped.collections += 1;
      continue;
    }
    const entries: RelayCollection['items'] = [];
    for (const entry of raw.items ?? []) {
      if (entries.length >= RELAY_COLLECTION_ITEMS_MAX) {
        dropped.items += 1;
        continue;
      }
      const title = sanitizeRelayText(entry?.title, RELAY_TITLE_MAX_LENGTH);
      if (!title) {
        dropped.items += 1;
        continue;
      }
      entries.push({
        title,
        year: intOrNull(entry.year, 1900, 2100),
        note: sanitizeRelayText(entry.note, RELAY_NOTE_MAX_LENGTH),
      });
    }
    if (entries.length === 0) {
      dropped.collections += 1;
      continue;
    }
    collections.push({ name, note: sanitizeRelayText(raw.note, RELAY_NOTE_MAX_LENGTH), items: entries });
  }

  const sourceHints: RelaySourceHint[] = [];
  for (const raw of input.sourceHints ?? []) {
    if (sourceHints.length >= RELAY_SOURCE_HINTS_MAX) {
      dropped.sourceHints += 1;
      continue;
    }
    const name = sanitizeRelayText(raw.name, HINT_NAME_MAX_LENGTH);
    if (!name) {
      dropped.sourceHints += 1;
      continue;
    }
    sourceHints.push({ name, type: hintTypeOf(raw.type), note: sanitizeRelayText(raw.note, RELAY_NOTE_MAX_LENGTH) });
  }

  return {
    pack: {
      format: RELAY_FORMAT,
      version: RELAY_VERSION,
      createdAt: Number.isFinite(input.createdAt) ? Math.round(input.createdAt as number) : Date.now(),
      items,
      collections,
      sourceHints,
    },
    dropped,
  };
}

/* ---------- 编码 ---------- */

function b64urlEncode(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(encoded: string): string | null {
  try {
    const padded = encoded.replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

/** 文件形态：缩进两格的 JSON，方便用户自己打开看一眼里面有没有不该有的东西 */
export function serializeRelayPack(pack: RelayPack): string {
  return JSON.stringify(pack, null, 2);
}

/** 文本形态：一段可粘贴的接力码，与观影口令同族写法，粘进接力包页即可导入 */
export function encodeRelayCode(pack: RelayPack): string {
  return `#${RELAY_FORMAT}${pack.version}.${b64urlEncode(JSON.stringify(pack))}#`;
}

/** 分享文案：人话两行 + 接力码一行（文件形态走系统分享面板，不需要这段） */
export function buildRelayShareText(pack: RelayPack): string {
  const head = `这份 PeanutMov 接力包有 ${pack.items.length} 部片子`;
  const collections = pack.collections.length;
  const hints = pack.sourceHints.length;
  const extras: string[] = [];
  if (collections > 0) extras.push(`${collections} 张片单`);
  if (hints > 0) extras.push(`${hints} 条片源说明`);
  return [
    `${head}${extras.length > 0 ? `，带${extras.join('、')}` : ''}，把下面的接力码粘到 PeanutMov 的「接力包」页就能接着看：`,
    encodeRelayCode(pack),
  ].join('\n');
}

/* ---------- 解析（导入侧的不可信入口） ---------- */

function failure(reason: RelayParseFailure, message: string): RelayParseResult {
  return { ok: false, reason, message };
}

/** 加密外壳的结构性判定（不引 `backupEncryption`：shared 是冻结层，不依赖 services） */
function looksEncrypted(raw: Record<string, unknown>): boolean {
  return (
    typeof raw['data'] === 'string' &&
    typeof raw['iv'] === 'string' &&
    typeof raw['salt'] === 'string' &&
    raw['format'] !== RELAY_FORMAT
  );
}

/**
 * 校验并归一一份接力文档。
 *
 * 走一遍 `buildRelayPack` 而不是直接采信对方给的字段：别人的文件里可能塞着超长标题、
 * 播放 URL、`sourceId`，白名单重建一遍是唯一能保证「进来的只有那九格」的写法。
 */
function normalizePack(raw: Record<string, unknown>): { pack: RelayPack; dropped: RelayDropStat } | null {
  const items = Array.isArray(raw['items']) ? (raw['items'] as unknown[]) : null;
  if (!items) return null;
  const collections = Array.isArray(raw['collections']) ? (raw['collections'] as unknown[]) : [];
  const sourceHints = Array.isArray(raw['sourceHints']) ? (raw['sourceHints'] as unknown[]) : [];
  const createdAt = typeof raw['createdAt'] === 'number' && Number.isFinite(raw['createdAt']) ? raw['createdAt'] : undefined;
  return buildRelayPack({
    createdAt,
    items: items.filter(isRecord) as Partial<RelayItem>[],
    collections: collections.filter(isRecord) as Partial<RelayCollection>[],
    sourceHints: sourceHints.filter(isRecord) as Partial<RelaySourceHint>[],
  });
}

/**
 * 从任意文本解析接力包：整份 JSON 文件、带接力码的分享文案、裸接力码，都从这里进。
 *
 * 永不抛错：文本可能来自剪贴板，`JSON.parse` 崩了也说不出人话，只能返回结论。
 */
export function parseRelayInput(text: string): RelayParseResult {
  const source = typeof text === 'string' ? text.trim() : '';
  if (!source) return failure('empty', '没有内容，先选个文件或粘一段接力码');

  if (source.startsWith('{')) {
    let raw: unknown;
    try {
      raw = JSON.parse(source);
    } catch {
      return failure('malformed', '文件不是一份合法的 JSON，可能已损坏');
    }
    if (!isRecord(raw)) return failure('malformed', '文件结构不对，顶层不是一份对象');
    if (looksEncrypted(raw)) return failure('encrypted', '这是一份加密接力包，请输入密码后导入');
    if (raw['format'] !== RELAY_FORMAT) return failure('not-relay', '这不是 PeanutMov 的接力包文件');
    const version = typeof raw['version'] === 'number' ? raw['version'] : Number.NaN;
    if (!Number.isFinite(version) || version > RELAY_VERSION || version < 1) {
      return failure('version-unsupported', `接力包版本 v${String(raw['version'])} 暂不支持，请升级 App`);
    }
    const normalized = normalizePack(raw);
    if (!normalized) return failure('malformed', '接力包里没有可认的片单条目');
    return { ok: true, form: 'file', pack: normalized.pack, dropped: normalized.dropped };
  }

  const match = CODE_PATTERN.exec(source);
  if (!match) return failure('not-relay', '没找到接力码，请粘贴完整的那一段');
  const version = Number.parseInt(match[1] ?? '0', 10);
  if (!Number.isFinite(version) || version > RELAY_VERSION || version < 1) {
    return failure('version-unsupported', `接力码版本 v${version} 暂不支持，请升级 App`);
  }
  const json = b64urlDecode(match[2] ?? '');
  if (json === null) return failure('malformed', '接力码没能还原，可能被截断了');
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return failure('malformed', '接力码内容不是合法 JSON，可能被截断了');
  }
  if (!isRecord(raw) || raw['format'] !== RELAY_FORMAT) return failure('not-relay', '接力码不是 PeanutMov 的接力包');
  const normalized = normalizePack(raw);
  if (!normalized) return failure('malformed', '接力码里没有可认的片单条目');
  return { ok: true, form: 'code', pack: normalized.pack, dropped: normalized.dropped };
}

/** 一句人话念掉丢弃计数：全零就回 null，界面不必为「什么都没丢」占一行 */
export function relayDropText(dropped: RelayDropStat): string | null {
  const parts: string[] = [];
  if (dropped.items > 0) parts.push(`${dropped.items} 条作品`);
  if (dropped.collections > 0) parts.push(`${dropped.collections} 张片单`);
  if (dropped.sourceHints > 0) parts.push(`${dropped.sourceHints} 条片源说明`);
  return parts.length > 0 ? `已跳过不合规的 ${parts.join('、')}` : null;
}
