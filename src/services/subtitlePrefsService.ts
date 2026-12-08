/**
 * 字幕修正记忆（MD-04 批次 D）
 *
 * 用户为**某一条字幕**指定的编码与偏移要跨会话留着：同一部片重看、同一个文件夹再扫一次，
 * 都不该再让他把 GBK 手选一遍。落盘主键是 `SubtitleTrack.bindingKey` 而不是 `track.id`——
 * 手动外挂那一路的 id 是 `local:<Date.now()>`，每次重进都变，用它存等于写一条再也对不上的记录。
 *
 * 因此**没有稳定 bindingKey 的轨道不落盘**（远程轨、临时外挂文件）：它们的修正只在本次会话内
 * 生效，出了播放页就忘。这是如实缺，不是漏实现——宁可下次再点一次，也不能把「我以为是你那条」
 * 的判断安到别人头上。
 *
 * 键位登记在 `@/db/kvKeys`（`subtitle-charset:` / `subtitle-offset:`），**不进备份白名单**：
 * 值绑的是本地 fileId / taskId，换机后多半对不上，与 MD-01 的 `localParseOverrides` 同一口径。
 */
import { ref } from 'vue';

import {
  KV_PREFIX_SUBTITLE_CHARSET,
  KV_PREFIX_SUBTITLE_OFFSET,
  subtitleCharsetKeyOf,
  subtitleOffsetKeyOf,
} from '@/db/kvKeys';
import { kvRepo } from '@/db/repositories/kvRepo';
import { charsetSupported, type SubtitleCharset } from '@/player/subtitleCodec';
import { logger } from '@/shared/logger';
import { toAppError } from '@/shared/errors';

export interface SubtitlePrefs {
  /** `null` = 自动探测（没有手动档） */
  charset: SubtitleCharset | null;
  /** `null` = 跟随全局设置，本条没有独立偏移 */
  offsetSec: number | null;
}

/**
 * 面板可手选的字符集档位。这份名单刻意放在服务层而不是 `shared/constants`：能不能选取决于
 * 运行环境的 `TextDecoder` 支不支持（原生 WebView 与部分浏览器不同），所以最终档位要过
 * `availableCharsets()` 的过滤，抄一份常量列表会给出选了照样乱码的选项。
 */
export const SUBTITLE_PREFERENCE_CHARSETS: readonly SubtitleCharset[] = [
  'utf-8',
  'gb18030',
  'gbk',
  'big5',
  'utf-16le',
  'utf-16be',
];

/** 可读名（面板直接显示，免得用户对着 `gb18030` 猜这是哪种中文） */
export const SUBTITLE_CHARSET_LABELS: Record<SubtitleCharset, string> = {
  'utf-8': 'UTF-8',
  gb18030: 'GB18030',
  gbk: 'GBK',
  big5: 'BIG5',
  'utf-16le': 'UTF-16 LE',
  'utf-16be': 'UTF-16 BE',
};

/**
 * 单条字幕的偏移上下限（秒）。全局那档只到 ±5，这里放宽到 ±60：外挂字幕对不齐时常见的
 * 是整片差几十秒（不同帧率、不同版本），±5 治不了那种。
 */
export const SUBTITLE_OFFSET_LIMIT_SEC = 60;

/** 本环境真能解的档位：解不动的不给选 */
export function availableCharsets(): SubtitleCharset[] {
  return SUBTITLE_PREFERENCE_CHARSETS.filter((charset) => charsetSupported(charset));
}

export const EMPTY_SUBTITLE_PREFS: SubtitlePrefs = { charset: null, offsetSec: null };

/** bindingKey → 修正值。整个前缀族一次性读回，UI 直接读这同一个 ref */
const prefs = ref<Record<string, SubtitlePrefs>>({});
let loading: Promise<void> | null = null;

/** 落库值是 `unknown`：老数据或手工改过的库都可能给出任意形状，读时归一而不是信它 */
function normalizeCharset(raw: unknown): SubtitleCharset | null {
  return (SUBTITLE_PREFERENCE_CHARSETS as readonly unknown[]).includes(raw)
    ? (raw as SubtitleCharset)
    : null;
}

function normalizeOffset(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  return Math.min(SUBTITLE_OFFSET_LIMIT_SEC, Math.max(-SUBTITLE_OFFSET_LIMIT_SEC, raw));
}

async function readFamily(prefix: string): Promise<Array<[string, unknown]>> {
  const keys = (await kvRepo.keys()).filter((key) => key.startsWith(prefix));
  const out: Array<[string, unknown]> = [];
  for (const key of keys) {
    out.push([key.slice(prefix.length), await kvRepo.get<unknown>(key)]);
  }
  return out;
}

function patch(bindingKey: string, next: Partial<SubtitlePrefs>): void {
  prefs.value = {
    ...prefs.value,
    [bindingKey]: { ...(prefs.value[bindingKey] ?? EMPTY_SUBTITLE_PREFS), ...next },
  };
}

async function loadFamily(): Promise<void> {
  const next: Record<string, SubtitlePrefs> = {};
  for (const [bindingKey, value] of await readFamily(KV_PREFIX_SUBTITLE_CHARSET)) {
    const charset = normalizeCharset(value);
    if (!charset) continue;
    next[bindingKey] = { ...(next[bindingKey] ?? EMPTY_SUBTITLE_PREFS), charset };
  }
  for (const [bindingKey, value] of await readFamily(KV_PREFIX_SUBTITLE_OFFSET)) {
    const offsetSec = normalizeOffset(value);
    if (offsetSec === null) continue;
    next[bindingKey] = { ...(next[bindingKey] ?? EMPTY_SUBTITLE_PREFS), offsetSec };
  }
  prefs.value = next;
}

/**
 * 首次进入播放页时读一次；并发调用共享同一份读取。
 * 读失败按「没有任何修正」继续（编码与偏移是可选增强，不能因为它把字幕面板锁死），
 * 但要把失败说出来——静默回空等于下次开机修正全丢还无人知晓。
 */
export function ensureSubtitlePrefsLoaded(): Promise<void> {
  loading ??= loadFamily()
    .catch((e) => {
      logger.warn('读取字幕修正记录失败（按无修正处理）', toAppError(e, 'E_DB').message);
    })
    .finally(() => {
      loading = null;
    });
  return loading;
}

/** 该条字幕有没有可持久化的身份（决定面板说「已记住」还是「仅本次」） */
export function isPersistable(bindingKey: string | undefined | null): bindingKey is string {
  return typeof bindingKey === 'string' && bindingKey.length > 0;
}

export function prefsOf(bindingKey: string | undefined | null): SubtitlePrefs {
  if (!isPersistable(bindingKey)) return EMPTY_SUBTITLE_PREFS;
  return prefs.value[bindingKey] ?? EMPTY_SUBTITLE_PREFS;
}

/** 记一条修正。写内存先于写库，UI 立刻可见；写库失败回滚而不是留着个对不上的档位 */
async function persist(
  bindingKey: string,
  field: 'charset' | 'offsetSec',
  value: SubtitleCharset | number | null,
): Promise<void> {
  const before = prefs.value[bindingKey] ?? EMPTY_SUBTITLE_PREFS;
  patch(bindingKey, { [field]: value });
  const key = field === 'charset' ? subtitleCharsetKeyOf(bindingKey) : subtitleOffsetKeyOf(bindingKey);
  try {
    // `null` = 撤销该字段：删键而不是留一个 null 占位，下次读回的形状更干净
    if (value === null) await kvRepo.delete(key);
    else await kvRepo.set(key, value);
  } catch (e) {
    prefs.value = { ...prefs.value, [bindingKey]: before };
    logger.warn('字幕修正未能保存', `${field}=${String(value)}（${bindingKey}）`);
    throw toAppError(e, 'E_DB');
  }
}

export function setSubtitleCharsetPref(
  bindingKey: string | undefined | null,
  charset: SubtitleCharset | null,
): Promise<void> {
  if (!isPersistable(bindingKey)) return Promise.resolve();
  return persist(bindingKey, 'charset', charset);
}

export function setSubtitleOffsetPref(
  bindingKey: string | undefined | null,
  offsetSec: number | null,
): Promise<void> {
  if (!isPersistable(bindingKey)) return Promise.resolve();
  // 写前钳位（与读时同一口径）：只靠读时收敛会让内存档位与落库值不一致，界面显示 ±480，下次
  // 开机变 ±60——用户会以为记错了，实际是同一份数据被两个地方各自解释了一遍。
  const clamped =
    offsetSec === null || !Number.isFinite(offsetSec)
      ? null
      : Math.min(SUBTITLE_OFFSET_LIMIT_SEC, Math.max(-SUBTITLE_OFFSET_LIMIT_SEC, offsetSec));
  return persist(bindingKey, 'offsetSec', clamped);
}

/** 这条的修正全清：回到「自动编码 + 跟随全局偏移」 */
export async function clearSubtitlePrefs(bindingKey: string | undefined | null): Promise<void> {
  if (!isPersistable(bindingKey)) return;
  await setSubtitleCharsetPref(bindingKey, null);
  await setSubtitleOffsetPref(bindingKey, null);
}

/** 测试用：进程内缓存跨例会串，重置后重新读库 */
export function __resetSubtitlePrefs(): void {
  prefs.value = {};
  loading = null;
}
