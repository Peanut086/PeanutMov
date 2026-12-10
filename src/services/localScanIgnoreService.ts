/**
 * 本地扫描问题的忽略清单（IM-04 批次 C）
 *
 * 职责只有一件事：把「这条别再提醒我」记下来，并如实回答「这条被忽略了吗」。
 * 它不改扫描、不改台账、也不删证据——下一轮扫描照常把 `ext_skipped` / `dir_failed`
 * 写进 `localScanIssues`，「不再出现」是报告读模型把忽略集合减掉的结果（见
 * `localScanReportService`）。恢复（`unignore`）因此不需要任何重扫：删掉键，
 * 下一轮报告自己会念回来。
 *
 * 键位与生命周期（详见 `KV_PREFIX_LOCAL_SCAN_IGNORED` 与 `LocalScanIgnoreRecord`）：
 * - 按 `rootId + relativePath` 存，因为两类可忽略对象都没有 fileId；
 * - 根移除时随 `localScanService.purgeRoot` 清账（kv 与那条事务链不在一处，失败只记日志）；
 * - 路径改名/移动后忽略自然失效，下一轮重新提示——这是按路径存的代价，界面文案如实说。
 */
import { KV_PREFIX_LOCAL_SCAN_IGNORED, localScanIgnoredKeyOf } from '@/db/kvKeys';
import { kvRepo } from '@/db/repositories/kvRepo';
import { appEvents } from '@/services/events';
import { toAppError } from '@/shared/errors';
import { logger } from '@/shared/logger';
import type { LocalScanIgnoreRecord } from '@/types';

export interface LocalScanIgnoreEntry extends LocalScanIgnoreRecord {
  relativePath: string;
}

/** 落库值是 `unknown`：老数据或手工改过的库都可能给出任意形状，读时归一而不是信它 */
function normalizeRecord(raw: unknown): LocalScanIgnoreRecord | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const at = (raw as { ignoredAt?: unknown }).ignoredAt;
  const reason = (raw as { reason?: unknown }).reason;
  if (typeof at !== 'number' || !Number.isFinite(at)) return null;
  return { reason: typeof reason === 'string' ? reason : '', ignoredAt: at };
}

/** 某根的全部忽略记录，按路径排（同一份数据两次读回给出同一个列表） */
export async function listByRoot(rootId: string): Promise<LocalScanIgnoreEntry[]> {
  const prefix = `${KV_PREFIX_LOCAL_SCAN_IGNORED}${rootId}|`;
  const out: LocalScanIgnoreEntry[] = [];
  for (const key of await kvRepo.keys()) {
    if (!key.startsWith(prefix)) continue;
    const record = normalizeRecord(await kvRepo.get<unknown>(key));
    if (record) out.push({ ...record, relativePath: key.slice(prefix.length) });
  }
  return out.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

/**
 * 报告读模型用的快查：只要路径集合。读失败按空集处理 = 一条也不忽略——
 * 宁可多提醒一条，也不能把「该处理的」悄悄藏掉。
 */
export async function ignoredPathsOf(rootId: string): Promise<Set<string>> {
  try {
    return new Set((await listByRoot(rootId)).map((entry) => entry.relativePath));
  } catch (e) {
    logger.warn('读取本地扫描忽略清单失败（按无忽略处理）', { rootId, error: toAppError(e, 'E_DB').message });
    return new Set();
  }
}

export async function isIgnored(rootId: string, relativePath: string): Promise<boolean> {
  return (await kvRepo.get<unknown>(localScanIgnoredKeyOf(rootId, relativePath))) !== null;
}

/** 忽略一条。重复忽略同一路径 = 覆盖写（更新时间与理由），幂等 */
export async function ignore(rootId: string, relativePath: string, reason = ''): Promise<void> {
  const record: LocalScanIgnoreRecord = { reason, ignoredAt: Date.now() };
  await kvRepo.set(localScanIgnoredKeyOf(rootId, relativePath), record);
  appEvents.emit('localScanIgnore:changed', { rootId });
}

/**
 * 恢复提醒。删键而不是留 tombstone（同字幕修正的撤销口径）；键本来就不在时静默返回、
 * 不发事件——「只在状态真的翻转时广播」是事件总线的既定纪律。
 */
export async function unignore(rootId: string, relativePath: string): Promise<void> {
  const key = localScanIgnoredKeyOf(rootId, relativePath);
  if ((await kvRepo.get<unknown>(key)) === null) return;
  await kvRepo.delete(key);
  appEvents.emit('localScanIgnore:changed', { rootId });
}

/**
 * 根移除时的清账：kv 与 `localScanService.purgeRoot` 的事务不在同一处，逐键删、
 * 单键失败只记日志不中断（根记录已经删了，不该让用户删不掉目录）。返回删除条数供日志核对。
 */
export async function purgeRoot(rootId: string): Promise<number> {
  const prefix = `${KV_PREFIX_LOCAL_SCAN_IGNORED}${rootId}|`;
  let removed = 0;
  for (const key of await kvRepo.keys()) {
    if (!key.startsWith(prefix)) continue;
    try {
      await kvRepo.delete(key);
      removed += 1;
    } catch (e) {
      logger.warn('清理本地扫描忽略记录失败（根已移除）', { key, error: toAppError(e, 'E_DB').message });
    }
  }
  return removed;
}
