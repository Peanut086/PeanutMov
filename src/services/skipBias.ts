/**
 * 线路系统性偏置学习（P2 反馈闭环）
 *
 * 要解决的问题很具体：某条线路的版本总在正片前塞一段「前情提要」，于是从别的版本投影来的
 * 片头边界**每次都差同样的二十几秒**。用户每集手动微调一次，等于替这条线路反复填同一张表。
 * 这里把人工修正量按线路攒起来，样本够了取中位数，投影时先平移再交给置信度闸门。
 *
 * 三条口径：
 * - 只学**重复出现**的偏差：不足 `MIN_BIAS_SAMPLES` 个样本一律不用（一次巧合不该改全局行为）；
 * - 只用**中位数**：某次手滑改了 5 分钟，不该把整条线路带偏，中位数天然抗单点异常；
 * - 一键清除：学错了不必重装 App，管理页删掉这一行就回到"没学过"。
 *
 * 数据落在 kv `skipbias:<线路键>`，不进备份：偏置是「这台设备 + 这批线路」的经验，
 * 换一张线路表（源完全不同）照搬过来只会误平移，价值远低于它带来的意外。
 */
import { kvRepo } from '@/db/repositories/kvRepo';
import { KV_KEY_SKIPBIAS_PREFIX } from '@/shared/constants';
import { toAppError } from '@/shared/errors';
import { logger } from '@/shared/logger';
import type { SkipSideKey } from '@/services/skipProjection';

/** 少于这个样本数不动手：一次修正可能只是那一集真的有额外内容 */
export const MIN_BIAS_SAMPLES = 3;
/** 每侧最多留这么多样本（滚动丢弃最旧的），免得一行 kv 无限膨胀 */
export const MAX_BIAS_SAMPLES = 20;
/** 超过这个量级的"修正"不是偏置，是用户换了集/标错了，不采集 */
export const MAX_BIAS_ABS_SEC = 300;

/** 一条线路的偏置样本（按侧分开：片头多前情提要、片尾多下集预告是两件独立的事） */
export interface SkipBiasRow {
  intro: number[];
  credits: number[];
  updatedAt: number;
}

export interface SkipBias {
  intro: number;
  credits: number;
}

export function biasKeyOf(showKey: string, lineKey: string): string {
  return `${KV_KEY_SKIPBIAS_PREFIX}${showKey}|${lineKey}`;
}

/** 中位数：奇数取正中，偶数取中间两数的平均后再取整（偏置以秒计，不留小数） */
export function medianOf(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const raw = sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
  return Math.round(raw);
}

/** 样本够不够用一个中位数（少于 `MIN_BIAS_SAMPLES` 返回 null，让调用方"别动"） */
export function biasFromSamples(samples: number[]): number | null {
  if (samples.length < MIN_BIAS_SAMPLES) return null;
  return medianOf(samples);
}

/** 采集一个修正样本：超界/非有限的丢掉，够了就滚动挤掉最旧的一个 */
export function pushSample(samples: number[], deltaSec: number): number[] | null {
  if (!Number.isFinite(deltaSec) || deltaSec === 0) return null;
  const delta = Math.round(deltaSec);
  if (Math.abs(delta) > MAX_BIAS_ABS_SEC) return null;
  const next = [...samples, delta];
  return next.length > MAX_BIAS_SAMPLES ? next.slice(next.length - MAX_BIAS_SAMPLES) : next;
}

function normalizeRow(raw: unknown): SkipBiasRow {
  const row: SkipBiasRow = { intro: [], credits: [], updatedAt: 0 };
  if (!raw || typeof raw !== 'object') return row;
  const value = raw as Partial<SkipBiasRow>;
  const clean = (list: unknown): number[] =>
    Array.isArray(list)
      ? list
          .filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && n !== 0)
          .slice(-MAX_BIAS_SAMPLES)
      : [];
  row.intro = clean(value.intro);
  row.credits = clean(value.credits);
  row.updatedAt = typeof value.updatedAt === 'number' ? value.updatedAt : 0;
  return row;
}

async function readRow(key: string): Promise<SkipBiasRow> {
  return normalizeRow(await kvRepo.get<unknown>(key));
}

/** 记下「这次人工修正把投影值挪了多少秒」（`markSide` 在写完标记后调用） */
export async function recordBiasSample(
  showKey: string,
  lineKey: string,
  side: SkipSideKey,
  deltaSec: number,
): Promise<boolean> {
  const key = biasKeyOf(showKey, lineKey);
  try {
    const row = await readRow(key);
    const next = pushSample(row[side], deltaSec);
    if (next === null) return false;
    row[side] = next;
    row.updatedAt = Date.now();
    await kvRepo.set(key, row);
    return true;
  } catch (e) {
    logger.warn('记录片头/片尾线路偏置失败（本次不学习）', toAppError(e, 'E_DB').message);
    return false;
  }
}

/**
 * 这条线路当前学出来的平移量；样本不足的一侧返回 0（不平移），两侧都是 0 时返回 null。
 * 投影层拿到 null 与拿到 `{intro:0, credits:0}` 是同一种结果，没必要让调用方处理两种形状。
 */
export async function biasOf(showKey: string, lineKey: string): Promise<SkipBias | null> {
  try {
    const row = await readRow(biasKeyOf(showKey, lineKey));
    const intro = biasFromSamples(row.intro) ?? 0;
    const credits = biasFromSamples(row.credits) ?? 0;
    return intro === 0 && credits === 0 ? null : { intro, credits };
  } catch (e) {
    logger.warn('读取片头/片尾线路偏置失败（按未学习处理）', toAppError(e, 'E_DB').message);
    return null;
  }
}

export interface SkipBiasEntry extends SkipBias {
  showKey: string;
  lineKey: string;
  key: string;
  samples: SkipBiasRow;
}

/** 管理页：列出所有已学习/正在攒样本的线路偏置（未达门槛的也列出来，好让用户知道为什么没生效） */
export async function listBias(): Promise<SkipBiasEntry[]> {
  let keys: string[] = [];
  try {
    keys = (await kvRepo.keys()).filter((key) => key.startsWith(KV_KEY_SKIPBIAS_PREFIX));
  } catch (e) {
    logger.warn('读取片头/片尾线路偏置列表失败（按空列表处理）', toAppError(e, 'E_DB').message);
    return [];
  }
  const out: SkipBiasEntry[] = [];
  for (const key of keys) {
    const rest = key.slice(KV_KEY_SKIPBIAS_PREFIX.length);
    // 拆在第一个竖线：showKey 由标题+季号拼成，线路键才是带竖线的那个（`sourceId|sourceItemId|线路名`）。
    // 标题里真出现竖线时这里会拆错，但只影响管理页怎么显示这一行，不影响投影用不用它。
    const split = rest.indexOf('|');
    if (split <= 0) continue;
    const samples = await readRow(key);
    out.push({
      key,
      showKey: rest.slice(0, split),
      lineKey: rest.slice(split + 1),
      intro: biasFromSamples(samples.intro) ?? 0,
      credits: biasFromSamples(samples.credits) ?? 0,
      samples,
    });
  }
  return out.sort((a, b) => b.samples.updatedAt - a.samples.updatedAt);
}

/** 一键清除（管理页）：不传 showKey 清全部 */
export async function clearBias(showKey?: string): Promise<number> {
  let keys: string[] = [];
  try {
    keys = (await kvRepo.keys()).filter(
      (key) =>
        key.startsWith(KV_KEY_SKIPBIAS_PREFIX) &&
        (showKey === undefined || key.startsWith(biasKeyOf(showKey, ''))),
    );
  } catch (e) {
    logger.warn('清除片头/片尾线路偏置失败', toAppError(e, 'E_DB').message);
    return 0;
  }
  for (const key of keys) await kvRepo.delete(key);
  return keys.length;
}

export const skipBiasService = { biasKeyOf, recordBiasSample, biasOf, listBias, clearBias };
