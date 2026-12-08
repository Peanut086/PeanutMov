/**
 * 本地目录的封面选取（MD-03 批次 A）
 *
 * 一句话职责：**给一个目录里的图片行，挑出一张能代表这部作品的**，输出的是身份
 * （`fileId + revision`）而不是地址——地址要等读图回来才存在，属于渲染侧（批次 B）。
 *
 * 三条口径决定了它长这样：
 *
 * 1. **选图口径复用远端目录那一份 `pickPosterEntry`**（同名图 → poster/folder/cover/
 *    banner/fanart → 第一张）。同一个 `TV/TV.jpg` 摆在 WebDAV 上是海报、摆在本地目录里
 *    就不是，这种事没法向用户解释；两份规则也迟早会漂成两个答案。
 * 2. **`names` 只给作品名，不给集号**。目录里有一堆 `S01E03.jpg` 剧照时，把它们当候选名
 *    会让某一集的剧照变成整部作品的封面——剧照是那一集的，封面是这部作品的。
 *    远端那份注释说得很清楚（`localMetadata.ts:328`）：图常按**目录名**命名。
 * 3. **不可用的图不算证据**。`missing` / `permission_required` 的图片挑进来，界面就是
 *    「有封面但永远加载不出来」——比直接显示占位更糟，因为用户会以为是软件坏了。
 *
 * 顺序无要求但有上限：候选只留字典序最小的 `LOCAL_POSTER_MAX_CANDIDATES` 张（相册混进
 * 片库目录时不至于把整目录名字握在手里），而扫描本身按 `[rootId, relativePath]` 字典序
 * 产出，所以两次重建必然选到同一张。
 */
import { pickPosterEntry } from '@/sources/mapping/localMetadata';
import { availabilityOf, revisionOf } from '@/services/localFingerprint';
import { LOCAL_POSTER_MAX_CANDIDATES } from '@/shared/constants';
import type { LocalFileEntry, LocalPosterRef, LocalPosterSource } from '@/types';

/** 一张候选图：`name` 给选图规则比，`relativePath` 只给面板念「来自哪张图」 */
export interface LocalPosterCandidate {
  fileId: string;
  revision: number;
  name: string;
  relativePath: string;
}

/** 单目录滚动累加器（与 `IdentityAccumulator` 同因：结算必须在 IDB 游标回调里同步跑完） */
export interface PosterAccumulator {
  candidates: LocalPosterCandidate[];
  /** 目录内**可用**图片总数，可能大于 `candidates.length`（触顶） */
  available: number;
  /** 被可用性挡掉的图片数：不当证据，但重建日志要念得出「为什么这个目录没封面」 */
  unusable: number;
}

export function createPosterAccumulator(): PosterAccumulator {
  return { candidates: [], available: 0, unusable: 0 };
}

/**
 * 一张图片进账。调用方按 `kind === 'image'` 过滤（与视频/字幕同一分工：
 * 侧车各归各的账，混进来只会让计数说不清）。
 */
export function feedImage(acc: PosterAccumulator, entry: LocalFileEntry): void {
  if (availabilityOf(entry) !== 'available') {
    acc.unusable += 1;
    return;
  }
  acc.available += 1;
  if (acc.candidates.length >= LOCAL_POSTER_MAX_CANDIDATES) return;
  acc.candidates.push({
    fileId: entry.id,
    revision: revisionOf(entry),
    name: entry.name,
    relativePath: entry.relativePath,
  });
}

/** 候选集是否被截断（面板要照实说「只在前 N 张里挑」，口径同片库查询的 `scanTruncated`） */
export function posterCandidatesTruncated(acc: PosterAccumulator): boolean {
  return acc.available > acc.candidates.length;
}

export function posterRefOf(
  candidate: LocalPosterCandidate,
  source: LocalPosterSource,
): LocalPosterRef {
  return { fileId: candidate.fileId, revision: candidate.revision, source };
}

/**
 * 结算：这个目录的封面是谁。
 *
 * `names` 是「这部作品可能叫什么」——目录名与文件名里认出来的片名，空串与重复由这里收掉。
 * 一张可用图都没有就是 `null`，不返回一个「猜出来的占位」。
 */
export function resolveDirPoster(
  acc: PosterAccumulator,
  names: readonly (string | null)[],
): LocalPosterRef | null {
  if (acc.candidates.length === 0) return null;
  const wants: string[] = [];
  for (const raw of names) {
    const name = (raw ?? '').trim();
    if (name && !wants.includes(name)) wants.push(name);
  }
  const picked = pickPosterEntry(acc.candidates, wants);
  return picked ? posterRefOf(picked, 'dir-image') : null;
}
