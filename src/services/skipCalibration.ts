/**
 * 按产物指纹存放的校准边界（P2 · kv `skipcal:<digest>`）
 *
 * 一行 = "这一份素材（digest）上，片头在 X 秒结束 / 片尾在 Y 秒开始"，是画面模板匹配的产物。
 * 键选指纹而不是季集，是因为它天生按版本走：同一集两条线路的两个文件，边界秒数本就该不同。
 * 季集那条人工记录（`skipMarks` 表）不动——机器结果永远只是叠加在上面的可删层。
 *
 * 为什么不进备份：这些行是从"本机的另一版 + 本机解码"推出来的，换台设备既有素材也没有解码结果，
 * 搬过去要么用不上，要么在没有证据的情况下改变跳片头行为。删光它们最多让人等一次重新校准。
 */
import { kvRepo } from '@/db/repositories/kvRepo';
import { KV_KEY_SKIPCAL_PREFIX } from '@/shared/constants';
import { toAppError } from '@/shared/errors';
import { logger } from '@/shared/logger';
import type { SkipCalibration } from '@/types';

export function calibrationKeyOf(digest: string): string {
  return `${KV_KEY_SKIPCAL_PREFIX}${digest}`;
}

function sec(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : null;
}

/** kv 里的 JSON 什么都能出现：读的时候重新收一遍形状，脏行按"没有校准"处理 */
function normalize(value: unknown): SkipCalibration | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const digest = typeof raw['digest'] === 'string' ? raw['digest'] : '';
  const showKey = typeof raw['showKey'] === 'string' ? raw['showKey'] : '';
  if (!digest || !showKey) return null;
  const introEndSec = sec(raw['introEndSec']);
  const creditsStartSec = sec(raw['creditsStartSec']);
  if (introEndSec === null && creditsStartSec === null) return null;
  const confidence = typeof raw['confidence'] === 'number' ? raw['confidence'] : 0;
  const now = Date.now();
  return {
    digest,
    showKey,
    episodeNumber: typeof raw['episodeNumber'] === 'number' ? Math.round(raw['episodeNumber']) : -1,
    introEndSec,
    creditsStartSec,
    refDurationSec: typeof raw['refDurationSec'] === 'number' ? Math.max(0, Math.round(raw['refDurationSec'])) : 0,
    score: typeof raw['score'] === 'number' ? raw['score'] : 0,
    pairs: typeof raw['pairs'] === 'number' ? Math.max(0, Math.round(raw['pairs'])) : 0,
    confidence: Math.min(1, Math.max(0, confidence)),
    createdAt: typeof raw['createdAt'] === 'number' ? raw['createdAt'] : now,
    updatedAt: typeof raw['updatedAt'] === 'number' ? raw['updatedAt'] : now,
  };
}

export async function getCalibration(digest: string | null | undefined): Promise<SkipCalibration | null> {
  if (!digest) return null;
  try {
    return normalize(await kvRepo.get<unknown>(calibrationKeyOf(digest)));
  } catch (e) {
    logger.warn('读取片头/片尾校准行失败（按未校准处理）', toAppError(e, 'E_DB').message);
    return null;
  }
}

/** 落一行校准结果；两侧都没数就不留空行 */
export async function putCalibration(row: SkipCalibration): Promise<boolean> {
  const clean = normalize(row);
  if (!clean) return false;
  await kvRepo.set(calibrationKeyOf(clean.digest), clean);
  return true;
}

export async function listCalibrations(): Promise<SkipCalibration[]> {
  let keys: string[] = [];
  try {
    keys = (await kvRepo.keys()).filter((key) => key.startsWith(KV_KEY_SKIPCAL_PREFIX));
  } catch (e) {
    logger.warn('读取片头/片尾校准列表失败（按空列表处理）', toAppError(e, 'E_DB').message);
    return [];
  }
  const out: SkipCalibration[] = [];
  for (const key of keys) {
    const row = normalize(await kvRepo.get<unknown>(key));
    if (row) out.push(row);
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** 删除（管理页逐条删 / 一键清空派生数据） */
export async function deleteCalibrations(digests: string[]): Promise<number> {
  for (const digest of digests) await kvRepo.delete(calibrationKeyOf(digest));
  return digests.length;
}

/** 按作品清：改了整季默认锚之后，那一季旧校准就没有参照价值了 */
export async function deleteCalibrationsByShow(showKey: string): Promise<number> {
  const rows = (await listCalibrations()).filter((row) => row.showKey === showKey);
  await deleteCalibrations(rows.map((row) => row.digest));
  return rows.length;
}

export const skipCalibrationService = {
  calibrationKeyOf,
  getCalibration,
  putCalibration,
  listCalibrations,
  deleteCalibrations,
  deleteCalibrationsByShow,
};
