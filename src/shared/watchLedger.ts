/**
 * 逐集完播台账（X5 从 `autoCleanupService` 原样搬来，算法一字未改）。
 *
 * 独立成 shared 模块而不是让别处从服务里 import：B6 的清理服务拖着下载、本地文件桥与
 * kv 一整串依赖，而「谁真的看完了哪一集」这件事观影报告与成就都要用——放在 services 里
 * 会让只读页面依赖写盘服务，也容易长出第二份口径。同一份台账两处读，才算一个真相源。
 */

/**
 * 把所有历史行的逐集台账并成 `mediaId → 集号 → 完播时刻`。
 *
 * 并表而不是只认一条：下载记录只带 `mediaId`，而同一部剧可能在不同源各有一条历史
 * （`id = sourceId:mediaId`），任一源看完过就该认看完过。同一集取**最晚**的时刻，
 * 与 `historyService` 里「重看刷新倒计时」的口径一致。
 *
 * **老记录兜底**：`finishedEpisodes` 是 B6 才加的字段，本版本之前看完的集没有账。这类行按
 * `finished` 认「记录当前停着的那一集」看完过，时刻取 `updatedAt`。依据是 `saveProgress` 里
 * `finished` 每次写入都重算，且判完播时 `finished` / `episodeNumber` / `updatedAt` / 台账出自
 * 同一个 `now`（`historyService.ts:126-156`）——所以 `finished` 为真时 `episodeNumber` 那集确实
 * 看完过，而 `updatedAt` 只会等于或晚于完播时刻，兜底因此只把倒计时**推后**、不会提早删。
 * 覆盖面有上限：一条旧记录只补得出最后那一集。台账里已有该集时以台账为准，不被 `updatedAt` 覆盖。
 */
export function mergeFinishedLedger(
  rows: Array<{
    mediaId: string;
    episodeNumber?: number | null;
    finished?: boolean;
    updatedAt?: number;
    finishedEpisodes?: Record<number, number>;
  }>,
): Map<string, Map<number, number>> {
  const ledger = new Map<string, Map<number, number>>();
  const remember = (mediaId: string, number: number, at: number): void => {
    const bucket = ledger.get(mediaId) ?? new Map<number, number>();
    const previous = bucket.get(number);
    if (previous === undefined || at > previous) bucket.set(number, at);
    ledger.set(mediaId, bucket);
  };

  for (const row of rows) {
    for (const [key, at] of Object.entries(row.finishedEpisodes ?? {})) {
      const number = Number(key);
      if (!Number.isFinite(number) || !Number.isFinite(at)) continue;
      remember(row.mediaId, number, at);
    }

    const number = row.episodeNumber;
    if (!row.finished || number === null || number === undefined || !Number.isFinite(number)) continue;
    if (ledger.get(row.mediaId)?.has(number)) continue;
    const at = row.updatedAt;
    if (typeof at === 'number' && Number.isFinite(at)) remember(row.mediaId, number, at);
  }
  return ledger;
}

/** 台账里一共看完过多少集（跨剧跨源求和，重复的一集只算一次） */
export function countFinishedEpisodes(ledger: Map<string, Map<number, number>>): number {
  let total = 0;
  for (const episodes of ledger.values()) total += episodes.size;
  return total;
}
