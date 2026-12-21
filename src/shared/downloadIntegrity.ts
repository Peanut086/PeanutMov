/**
 * B5 下载产物字节自检的纯判定层。
 *
 * 为什么不用「预检估算 × 0.7」：`DownloadTask.estimatedBytes` 与 `task.preflight`
 * 全仓只在创建时写 `null`（`downloadService.ts:832/833`），唯一会写值的那条预检链路
 * 本身是死代码（见 §B2③ 实况），所以记录里没有任何独立估算可用。这里改用两条实测
 * 存在的数据：
 *
 * 1. **记录自称的字节**（`totalBytes` / `downloadedBytes` 取大）。完成结算时两个引擎
 *    都把这两个字段回写成产物实际大小（`hlsDownloader.ts:1422-1424`、
 *    `downloadEngine.ts:242`），所以它抓的是「完成后被截断/换掉」这一类——也正是
 *    计划里「人为截断一个旧任务产物」那条判据。
 * 2. **同作品兄弟任务的中位字节**。兄弟取的是各自记录字节（不用再去量盘），所以零额外
 *    IO。它抓的是 D8 那类假完成：滑动窗口丢分片时 `result.size` 跟着短产物一起落库，
 *    单看这条记录字节永远自洽，只有跟兄弟比才露馅。
 *
 * 口径：只标记，不改 `status`、不删产物、不自动重下。估算偏差与「特别篇本就更短」
 * 都会造成误报，所以兄弟对比的阈值（0.4）比自检对比（0.7）更严，且要求 ≥3 个样本。
 */
import type { DownloadIntegrityMark, DownloadIntegrityReason, DownloadTask } from '@/types';

/** 产物短于记录字节的这个比例即判「疑似不完整」 */
export const INTEGRITY_SHORT_RATIO = 0.7;
/** 产物短于同作品兄弟中位字节的这个比例即判「疑似不完整」（比上面更严：集与集本来有长短） */
export const INTEGRITY_PEER_RATIO = 0.4;
/** 兄弟对比至少要有几个可比样本，否则中位数没有意义 */
export const INTEGRITY_PEER_MIN_PEERS = 3;
/** 低于 1 KiB 的记录字节视为「没有估算」，不参与比对（0 字节占位另有 DL-P0-2 的指纹闸门） */
const MIN_BASELINE_BYTES = 1024;

export type IntegrityJudgement =
  | { kind: 'ok' }
  | { kind: 'suspect'; reason: DownloadIntegrityReason; artifactBytes: number; expectedBytes: number; ratio: number };

/** 记录自称的字节：完成时 `totalBytes` 就是产物大小，中断/老数据可能只有 `downloadedBytes` */
export function recordedBytesOf(task: DownloadTask): number {
  const total = typeof task.totalBytes === 'number' && task.totalBytes > 0 ? task.totalBytes : 0;
  const done = typeof task.downloadedBytes === 'number' && task.downloadedBytes > 0 ? task.downloadedBytes : 0;
  return Math.max(total, done);
}

/** 同作品的兄弟 completed 任务（排除自己、排除没记录字节的），用于取中位数 */
export function siblingBytesOf(task: DownloadTask, completed: DownloadTask[]): number[] {
  return completed
    .filter((other) => other.id !== task.id && other.mediaId === task.mediaId)
    .map(recordedBytesOf)
    .filter((bytes) => bytes >= MIN_BASELINE_BYTES);
}

export function medianOf(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function suspect(
  reason: DownloadIntegrityReason,
  artifactBytes: number,
  expectedBytes: number,
): IntegrityJudgement {
  return {
    reason,
    kind: 'suspect',
    artifactBytes,
    expectedBytes,
    // 只用于展示与日志：1e-2 的粒度足够，不留浮点尾巴
    ratio: expectedBytes > 0 ? Math.round((artifactBytes / expectedBytes) * 100) / 100 : 0,
  };
}

/**
 * 判定一条已完成任务的产物字节是否对得上。
 *
 * @param artifactBytes 量到的产物字节；`null` = 产物不存在（量不到由调用方跳过并计数）
 * @param siblings 同作品其它已完成任务的记录字节（由 `siblingBytesOf` 产出）
 */
export function judgeArtifactBytes(
  task: DownloadTask,
  artifactBytes: number | null,
  siblings: number[],
): IntegrityJudgement {
  if (artifactBytes === null) return suspect('artifact-missing', 0, recordedBytesOf(task));

  const recorded = recordedBytesOf(task);
  if (recorded >= MIN_BASELINE_BYTES && artifactBytes < recorded * INTEGRITY_SHORT_RATIO) {
    return suspect('artifact-short', artifactBytes, recorded);
  }
  if (siblings.length >= INTEGRITY_PEER_MIN_PEERS) {
    const median = medianOf(siblings);
    if (median > 0 && artifactBytes < median * INTEGRITY_PEER_RATIO) {
      return suspect('peer-outlier', artifactBytes, median);
    }
  }
  // 记录字节太短（老数据没记账）且兄弟不足：没有可比基准，判 ok。
  // 每轮启动都会重扫，将来攒出可比兄弟仍会被检出。
  return { kind: 'ok' };
}

/** 判定结果 → 落库标记 */
export function markOf(judgement: IntegrityJudgement, checkedAt: number): DownloadIntegrityMark {
  if (judgement.kind !== 'suspect') return { state: 'ok', checkedAt };
  return {
    state: 'suspect',
    checkedAt,
    reason: judgement.reason,
    artifactBytes: judgement.artifactBytes,
    expectedBytes: judgement.expectedBytes,
    ratio: judgement.ratio,
  };
}

/** 结论是否变化（只为减少无谓写库；`checkedAt` 每次都会刷新） */
export function isSameVerdict(
  previous: DownloadIntegrityMark | null | undefined,
  next: DownloadIntegrityMark,
): boolean {
  if (!previous) return false;
  if (previous.state !== next.state) return false;
  if (next.state !== 'suspect') return true;
  return previous.reason === next.reason && previous.expectedBytes === next.expectedBytes;
}

/**
 * 这条记录现在该不该按「疑似不完整」呈现。
 *
 * 结论是对**已完成产物**的判断：重下或回退后同一行描述的是另一份文件（旧产物已被
 * 替换/清空），标记要等下一轮自检重写，中途不能继续挂着徽标。展示面（徽标、页签、
 * 详情入口）统一走这里，避免三处各写一套条件。
 */
export function isSuspectTask(task: DownloadTask): boolean {
  return task.status === 'completed' && task.integrity?.state === 'suspect';
}

/** 展示文案：与徽标、详情行、日志三处共用，避免各写一套 */
export function integrityLabelOf(mark: DownloadIntegrityMark | null | undefined): string {
  if (!mark || mark.state !== 'suspect') return '';
  switch (mark.reason) {
    case 'artifact-missing':
      return '疑似不完整：产物文件已丢失';
    case 'peer-outlier':
      return `疑似不完整：仅同作品其它集的 ${pctOf(mark)}，疑似分片缺失`;
    default:
      return `疑似不完整：仅记录字节的 ${pctOf(mark)}`;
  }
}

/**
 * 这条记录现在真的占着多少盘（R7）。
 *
 * 完成项按总大小（与组头 `sizeBytes` 同一把尺），未完成项按已落盘部分——报总大小会把没下完的
 * 高估成整集，报 0 又低估了断点文件。删除报账、批量栏、组头三处共用这一个口径。
 */
export function onDiskBytesOf(task: DownloadTask): number {
  return task.status === 'completed' ? task.totalBytes ?? task.downloadedBytes : task.downloadedBytes;
}

function pctOf(mark: DownloadIntegrityMark): string {
  return `${Math.round((mark.ratio ?? 0) * 100)}%`;
}
