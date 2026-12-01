/**
 * 片头/片尾标记（B-06 / DB v8）
 *
 * 记录键是「作品身份 + 季集号」（`showRefOf`），不再是 mediaId：mediaId 把源编进了哈希，
 * 换源或换线路下一版本就是另一部片，用户得重标一遍。作品身份由标题解析，与续播进度、
 * 换线路重复下载检测同一口径（`showIdentityOf`），避免出现"搜索里是一组、标记里是两部"。
 *
 * 每条记录带 `refDurationSec`（采集时的时长）作投影分母，边界仍存秒：片头按开头锚定、
 * 片尾按结尾锚定，见 `skipProjection`。整季复用因此保留，但不再把 600s 那版的片尾
 * 秒数硬套到 45min 与 52min 两种集上。
 *
 * v7 及以前的 `skipmark:<mediaId>` kv 行由 `migrateLegacyKvMarks()` 在启动时幂等搬进新表，
 * 原行**不删**：降级回 v7 的客户端照旧读它，行为退回升级前而不是读到脏数据。
 */
import { ref, type Ref } from 'vue';

import { withTx } from '@/db/index';
import { kvRepo } from '@/db/repositories/kvRepo';
import { mediaRepo } from '@/db/repositories/mediaRepo';
import { skipMarkRepo } from '@/db/repositories/skipMarkRepo';
import { STORE_NAMES } from '@/db/schema';
import {
  EPISODE_ANY,
  MIN_CREDITS_TAIL_SEC,
  MIN_INTRO_SEC,
  resolveMarksFor,
  showRefOf,
  skipMarkIdOf,
} from '@/services/skipProjection';
import { applyOverlay, introAutoSkippable, type SkipSideKey } from '@/services/skipProjection';
import { biasOf, recordBiasSample, type SkipBias } from '@/services/skipBias';
import { deleteCalibrationsByShow, getCalibration } from '@/services/skipCalibration';
import { toAppError } from '@/shared/errors';
import { KV_KEY_SKIPMARK_PREFIX } from '@/shared/constants';
import { logger } from '@/shared/logger';
import type { SkipCalibration, SkipMarkRecord, SkipMarkSource, SkipMarks } from '@/types';

/** 要标/要清哪一侧 */
export type SkipSide = SkipSideKey;

/** 一次标记归属的条目：mediaId 用于反查作品身份与记录来源，集号用于分集定位 */
export interface SkipMarkTarget {
  mediaId: string;
  /** 集号；解析不出集号时按「整季通用」（`EPISODE_ANY`）存 */
  episodeNumber: number | null;
  /** 已知标题时直接带上，省一次 media 点查 */
  title?: string | null;
  /**
   * L1：正在播的这份产物的内容指纹（`DownloadTask.contentDigest`）。
   * 与某条记录的 `originDigest` 相同即"同一份素材"，秒数原样直传，不看时长也不做闸门。
   */
  contentDigest?: string | null;
  /**
   * P2：线路键（`sourceId + lineId` 之类），用于取/存这一条线路学出来的偏置。
   * 省略 = 不参与偏置学习（本地文件、解析不出线路时就是这样）。
   */
  biasKey?: string | null;
}

/** 每个 mediaId 一份解析结果：播放页与进度条只认这一份，换剧不会残留上一部的区间 */
interface Slot {
  marks: Ref<SkipMarks | null>;
  showKey: string | null;
  season: number | null;
  episodeNumber: number;
  durationSec: number;
  /** 该作品的全部标记记录；null = 还没读过 */
  records: SkipMarkRecord[] | null;
  /** 在途读取，避免同一作品并发点查 */
  pending: Promise<void> | null;
  /** L1：当前产物的内容指纹 */
  digest: string | null;
  /** P2：线路键（没有就不参与偏置） */
  biasKey: string | null;
  /** 这一版线路学出来的平移量；null = 没学过或样本不够 */
  bias: { intro: number; credits: number } | null;
  /** 偏置只读一次（换作品/换线路才重读） */
  biasLoaded: boolean;
  /** P2：这一份素材的校准行（按指纹读来），null = 没校准过 */
  calibration: SkipCalibration | null;
}

const slots = new Map<string, Slot>();
/** mediaId → 标题（一次会话内查一次；查不到也记住"查过"，别每帧再点查） */
const titleByMedia = new Map<string, string | null>();
/** `showKey|lineKey` → 偏置（同一作品多集连播时不必每集点一次 kv） */
const biasCache = new Map<string, SkipBias | null>();
/** `digest` → 校准行（同一版文件反复起播只读一次） */
const calibrationCache = new Map<string, SkipCalibration | null>();

function slotOf(mediaId: string): Slot {
  let slot = slots.get(mediaId);
  if (!slot) {
    slot = {
      marks: ref<SkipMarks | null>(null),
      showKey: null,
      season: null,
      episodeNumber: EPISODE_ANY,
      durationSec: 0,
      records: null,
      pending: null,
      digest: null,
      biasKey: null,
      bias: null,
      biasLoaded: false,
      calibration: null,
    };
    slots.set(mediaId, slot);
  }
  return slot;
}

export function marksRef(mediaId: string): Ref<SkipMarks | null> {
  return slotOf(mediaId).marks;
}

async function titleOf(mediaId: string): Promise<string | null> {
  if (titleByMedia.has(mediaId)) return titleByMedia.get(mediaId) ?? null;
  let title: string | null = null;
  try {
    title = (await mediaRepo.get(mediaId))?.title ?? null;
  } catch (e) {
    logger.warn('标记归属查询条目标题失败（退回按 mediaId 存）', toAppError(e, 'E_DB').message);
  }
  titleByMedia.set(mediaId, title);
  return title;
}

async function ensureRecords(slot: Slot): Promise<void> {
  if (slot.records !== null || slot.showKey === null) return;
  const showKey = slot.showKey;
  slot.pending ??= (async () => {
    try {
      const rows = await skipMarkRepo.listByShow(showKey);
      if (slot.showKey === showKey) slot.records = rows;
    } catch (e) {
      logger.warn('读取片头/片尾标记失败（按无标记处理）', toAppError(e, 'E_DB').message);
      if (slot.showKey === showKey) slot.records = [];
    } finally {
      if (slot.showKey === showKey) slot.pending = null;
    }
  })();
  await slot.pending;
}

/**
 * 读这一版线路学出来的偏置（P2）。
 *
 * 只在「作品键 + 线路键」都齐时读一次：偏置是这台设备攒出来的经验，读失败按"没学过"处理，
 * 绝不能因为 kv 抖动就把已经能用的区间抹掉。
 */
async function ensureBias(slot: Slot): Promise<void> {
  if (slot.biasLoaded) return;
  slot.biasLoaded = true;
  if (!slot.showKey || !slot.biasKey) {
    slot.bias = null;
    return;
  }
  const cacheKey = `${slot.showKey}|${slot.biasKey}`;
  let value = biasCache.get(cacheKey);
  if (value === undefined) {
    value = await biasOf(slot.showKey, slot.biasKey);
    biasCache.set(cacheKey, value);
  }
  slot.bias = value;
}

/**
 * 读这一份素材的校准行（P2）。按指纹读，一次会话每版只读一次；换文件（换 digest）重读。
 */
async function ensureCalibration(slot: Slot): Promise<void> {
  const digest = slot.digest;
  if (!digest) {
    slot.calibration = null;
    return;
  }
  let value = calibrationCache.get(digest);
  if (value === undefined) {
    value = await getCalibration(digest);
    calibrationCache.set(digest, value);
  }
  slot.calibration = value;
}

/** 按当前上下文重算解析结果（时长到达、写入、清除、偏置到位之后都要再走一次） */
function apply(slot: Slot): SkipMarks | null {
  const usable = slot.durationSec > 0;
  const base =
    !usable || slot.showKey === null || slot.records === null
      ? null
      : resolveMarksFor(slot.records, slot.episodeNumber, slot.durationSec, {
          digest: slot.digest,
          bias: slot.bias ?? undefined,
          lineKey: slot.biasKey,
        });
  // 校准行是按这份素材量出来的绝对秒，只在有分母可用时参与合并（没有时长就整个功能都不该出胶囊）
  // P3：合并完再压一道片头合理性上限——拖错的长片头只出胶囊，不替用户跳（见 `introAutoSkippable`）
  const marks = usable
    ? introAutoSkippable(applyOverlay(base, slot.calibration, slot.episodeNumber), slot.durationSec)
    : null;
  slot.marks.value = marks;
  return marks;
}

/**
 * 载入并解析该条目当前该用的区间。
 *
 * 播放页会在时长未知时先调一次（引擎报出时长后再调一次）：投影需要分母，
 * 没有分母时不给区间，宁可这一集暂时不跳，也不能把片尾算到正片中间。
 */
export async function resolve(
  target: SkipMarkTarget,
  durationSec: number,
): Promise<SkipMarks | null> {
  const slot = slotOf(target.mediaId);
  slot.durationSec = Number.isFinite(durationSec) && durationSec > 0 ? Math.round(durationSec) : 0;
  slot.episodeNumber = target.episodeNumber ?? EPISODE_ANY;
  slot.digest = target.contentDigest ?? null;
  if (slot.durationSec === 0 && slot.marks.value !== null) {
    // 分母没了就地清区间，不等下面几步读库：槽里挂着的是上一个时长算出的边界，
    // 进度条照画就会把片尾画进正片，而 resolve 万一在读库处抛错这一挂就是永久。
    slot.marks.value = null;
  }
  if (slot.biasKey !== (target.biasKey ?? null)) {
    // 换线路 = 换经验：上一版的偏置不能跟着过来，否则 A 线的多塞片头会套到 B 线上
    slot.biasKey = target.biasKey ?? null;
    slot.biasLoaded = false;
    slot.bias = null;
  }
  const title = target.title ?? (await titleOf(target.mediaId));
  const show = showRefOf(title, target.mediaId);
  // 标题晚到（详情异步补齐）时换键重读，否则标记会留在 `m:<mediaId>` 这种私人键上
  if (slot.showKey !== show.showKey) {
    slot.showKey = show.showKey;
    slot.season = show.season;
    slot.records = null;
    slot.pending = null;
    slot.biasLoaded = false;
    slot.bias = null;
  }
  await ensureRecords(slot);
  await ensureBias(slot);
  await ensureCalibration(slot);
  return apply(slot);
}

function upsertRecord(slot: Slot, record: SkipMarkRecord): void {
  const rows = slot.records ? slot.records.filter((r) => r.id !== record.id) : [];
  rows.push(record);
  slot.records = rows;
}

async function removeRecord(slot: Slot, id: string): Promise<void> {
  await skipMarkRepo.remove(id);
  slot.records = (slot.records ?? []).filter((r) => r.id !== id);
  apply(slot);
}

/** 写入侧的物理校验，与 v7 同一口径：太靠近两头的位置标了也跳不出效果 */
function isMarkable(side: SkipSide, value: number, duration: number): boolean {
  if (side === 'intro') return value >= MIN_INTRO_SEC && value < duration - MIN_CREDITS_TAIL_SEC;
  return value > MIN_CREDITS_TAIL_SEC && value <= duration - MIN_CREDITS_TAIL_SEC;
}

/**
 * 落一条记录（写入侧唯一出口）。
 *
 * `episodeNumber` 由调用方给：本集记录用槽位里的集号，「整季套用」显式写 `EPISODE_ANY`。
 * `verified` 只有人工动作能置真——P2 的自动校准写 false，才有「用户改过的不许覆盖」这条界。
 *
 * `originDigest` 记的是"这些秒数是在哪一份素材上量出来的"：只在确实知道当前产物指纹时写，
 * 不知道就留 null。宁可下次少一次 L1 直传，也不能让一条来历不明的指纹把偏移量不同的版本带偏。
 */
async function writeRecord(
  slot: Slot,
  mediaId: string,
  duration: number,
  values: { introEndSec: number | null; creditsStartSec: number | null },
  opts: { episodeNumber: number; verified: boolean; source?: SkipMarkSource },
): Promise<boolean> {
  if (slot.showKey === null) return false;
  const now = Date.now();
  const prev = slot.records?.find((row) => row.episodeNumber === opts.episodeNumber) ?? null;
  const record: SkipMarkRecord = {
    id: skipMarkIdOf(slot.showKey, opts.episodeNumber),
    showKey: slot.showKey,
    season: slot.season,
    episodeNumber: opts.episodeNumber,
    introEndSec: values.introEndSec,
    creditsStartSec: values.creditsStartSec,
    refDurationSec: Number.isFinite(duration) && duration > 0 ? Math.round(duration) : (prev?.refDurationSec ?? 0),
    originMediaId: prev?.originMediaId ?? mediaId,
    originDigest: slot.digest,
    // 这条秒数量自哪条线路（P2）：同线路的锚点读时不再叠加线路偏置，避免二次平移
    originLine: slot.biasKey,
    source: opts.source ?? 'manual',
    verified: opts.verified,
    createdAt: prev?.createdAt ?? now,
    updatedAt: now,
  };
  await skipMarkRepo.save(record);
  upsertRecord(slot, record);
  apply(slot);
  return true;
}

/** 本集记录 + 当前槽位集号，是三个写入口最常用的组合 */
function writeEpisode(
  slot: Slot,
  target: SkipMarkTarget,
  duration: number,
  values: { introEndSec: number | null; creditsStartSec: number | null },
  verified = true,
): Promise<boolean> {
  return writeRecord(slot, target.mediaId, duration, values, {
    episodeNumber: slot.episodeNumber,
    verified,
  });
}

/**
 * 攒一个线路偏置样本（P2 反馈闭环）。
 *
 * 只采集"机器给的数被人挪了多少"：本集已经有自己的人工值时，用户再改是改自己的判断，
 * 不是这条线路的系统性偏差，采进去会把偶发的个人习惯当成线路规律。
 * 判据因此是"这一侧的现值是继承/校准/外部导入来的"（`inherited` 或来源是机器给的那两类）——
 * 从 Jellyfin/Plex 读进来的那条秒数同样不是用户在这一版上量的，挪它就是线路偏差信号；
 * 而 `kv_legacy` 是本机老库里迁出来的人工值，挪它等于改自己的判断，不采。
 */
const MACHINE_SOURCES: readonly SkipMarkSource[] = ['frame_match', 'imported'];

async function feedBias(
  slot: Slot,
  side: SkipSide,
  value: number,
  current: SkipMarks | null,
): Promise<void> {
  if (!slot.showKey || !slot.biasKey) return;
  const boundary = side === 'intro' ? current?.intro : current?.credits;
  if (!boundary) return;
  if (!boundary.inherited && !MACHINE_SOURCES.includes(boundary.source)) return;
  const delta = value - boundary.sec;
  if (delta === 0) return;
  const ok = await recordBiasSample(slot.showKey, slot.biasKey, side, delta);
  if (ok) {
    // 刚攒够门槛就立刻生效：用户在这一集改准了，下一集不该再改一遍
    biasCache.delete(`${slot.showKey}|${slot.biasKey}`);
    slot.biasLoaded = false;
    slot.bias = null;
    await ensureBias(slot);
    apply(slot);
  }
}

/**
 * 落一侧标记。
 *
 * 本集记录会被写成「本集两侧的事实」：另一侧沿用本次解析出的值（可能来自其它集的锚点），
 * 这样只重标片头不会把继承来的片尾弄丢，而解析层又能把「本集记录」当权威。
 */
async function markSide(
  target: SkipMarkTarget,
  side: SkipSide,
  sec: number,
  duration: number,
): Promise<boolean> {
  if (!Number.isFinite(sec) || !Number.isFinite(duration) || duration <= 0) return false;
  const value = Math.round(sec);
  if (!isMarkable(side, value, duration)) return false;

  const current = await resolve(target, duration);
  const slot = slotOf(target.mediaId);
  if (slot.showKey === null) return false;
  const prev = slot.records?.find((r) => r.episodeNumber === slot.episodeNumber) ?? null;
  let introEndSec = prev?.introEndSec ?? current?.introEndSec ?? null;
  let creditsStartSec = prev?.creditsStartSec ?? current?.creditsStartSec ?? null;
  if (side === 'intro') {
    introEndSec = value;
    // 新区间把旧片尾吃掉了（片尾跑到片头前面）：宁可丢一侧，也不留一段永远跳不对的标记
    if (creditsStartSec !== null && creditsStartSec <= value) creditsStartSec = null;
  } else {
    creditsStartSec = value;
    if (introEndSec !== null && introEndSec >= value) introEndSec = null;
  }

  const saved = await writeEpisode(slot, target, duration, { introEndSec, creditsStartSec });
  if (saved) await feedBias(slot, side, value, current);
  return saved;
}

export function markIntroEnd(target: SkipMarkTarget, sec: number, duration: number): Promise<boolean> {
  return markSide(target, 'intro', sec, duration);
}

export function markCreditsStart(
  target: SkipMarkTarget,
  sec: number,
  duration: number,
): Promise<boolean> {
  return markSide(target, 'credits', sec, duration);
}

/**
 * 清一侧。
 *
 * 落一条本集记录（另一侧沿用当前解析值），而不是把锚点删掉：删锚点会把别的集一起清掉，
 * 不写记录又会被整季锚点立刻"继承"回来，看起来像没清。两侧都空时留下这条记录当墓碑——
 * 它表达的是「本集明确不跳」，要恢复继承用 `clearMarks`。
 */
export async function clearSide(
  target: SkipMarkTarget,
  side: SkipSide,
  duration: number,
): Promise<void> {
  const current = await resolve(target, duration);
  const slot = slotOf(target.mediaId);
  if (slot.showKey === null) return;
  const prev = slot.records?.find((r) => r.episodeNumber === slot.episodeNumber) ?? null;
  await writeEpisode(slot, target, duration, {
    introEndSec: side === 'intro' ? null : (prev?.introEndSec ?? current?.introEndSec ?? null),
    creditsStartSec:
      side === 'credits' ? null : (prev?.creditsStartSec ?? current?.creditsStartSec ?? null),
  });
}

/**
 * 微调一侧（P1）：在当前解析出的边界上加减，落在区间外就按拒绝处理。
 *
 * 给的是相对量而不是绝对值——用户看着「01:30」按 −5s，比先算出 85 再输入省事得多。
 */
export async function nudgeSide(
  target: SkipMarkTarget,
  side: SkipSide,
  deltaSec: number,
  duration: number,
): Promise<boolean> {
  if (!Number.isFinite(deltaSec) || deltaSec === 0) return false;
  const current = await resolve(target, duration);
  const base = side === 'intro' ? current?.introEndSec : current?.creditsStartSec;
  if (base === null || base === undefined) return false;
  return markSide(target, side, base + deltaSec, duration);
}

/**
 * 整季套用（P1）：把当前这一集正在用的两侧写成「整季通用」锚点（集号 -1）。
 *
 * 用户手改过的位置就是这一季最好的猜测，落成通用锚点后，别的集不必各自再标一遍。
 */
export async function applyToSeason(target: SkipMarkTarget, duration: number): Promise<boolean> {
  const current = await resolve(target, duration);
  if (!current || (current.introEndSec === null && current.creditsStartSec === null)) return false;
  const slot = slotOf(target.mediaId);
  return writeRecord(
    slot,
    target.mediaId,
    duration,
    { introEndSec: current.introEndSec, creditsStartSec: current.creditsStartSec },
    { episodeNumber: EPISODE_ANY, verified: true },
  );
}

/**
 * 锁定 / 解锁（P1）。
 *
 * 锁定 = 把本集当前用的两侧固化为「人工确认」（`verified`），P2 的自动校准只读不写它；
 * 解锁写 false，让自动链路重新有权覆盖。两条路都写本集记录，所以锁定后的置信恒为最高档。
 */
export async function setLock(
  target: SkipMarkTarget,
  locked: boolean,
  duration: number,
): Promise<boolean> {
  const current = await resolve(target, duration);
  if (!current || (current.introEndSec === null && current.creditsStartSec === null)) return false;
  const slot = slotOf(target.mediaId);
  return writeEpisode(
    slot,
    target,
    duration,
    { introEndSec: current.introEndSec, creditsStartSec: current.creditsStartSec },
    locked,
  );
}

/** 抹掉本集这条记录（回到「沿用整季锚点」的状态） */
export async function clearMarks(target: SkipMarkTarget, duration = 0): Promise<void> {
  const slot = slotOf(target.mediaId);
  // 没解析过就没有作品身份可用，先走一次载入（同一对象，返回后 showKey 已就位）
  if (slot.showKey === null) await resolve(target, duration);
  const id = skipMarkIdOf(slot.showKey ?? `m:${target.mediaId}`, slot.episodeNumber);
  await removeRecord(slot, id);
}

/** 测试/管理页：重置内存槽位（不动库） */
export function resetCache(): void {
  slots.clear();
  titleByMedia.clear();
  biasCache.clear();
  calibrationCache.clear();
}

/** 一条旧 kv 记录（v7 形态） */
export interface LegacySkipMarks {
  introEndSec?: unknown;
  creditsStartSec?: unknown;
  updatedAt?: unknown;
}

function legacySec(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : null;
}

/**
 * v7 → v8 一次性搬表（启动调用，幂等）。
 *
 * 只做「新表里没有这条就补上」：已经标过的集不会被老 kv 行盖回去。
 * kv 原行保留（见文件头）。标题要点查 media 表，而事务回调里不能 await 外部事务，
 * 所以先在事务外把键与标题读齐，最后在同一个事务里「查重 + 落库」——
 * 中途用户标了同一集也不会被这里覆盖。
 */
export async function migrateLegacyKvMarks(): Promise<{ migrated: number }> {
  let keys: string[] = [];
  try {
    keys = (await kvRepo.keys()).filter((key) => key.startsWith(KV_KEY_SKIPMARK_PREFIX));
  } catch (e) {
    logger.warn('片头/片尾标记迁移读键失败（跳过本次迁移）', toAppError(e, 'E_DB').message);
    return { migrated: 0 };
  }
  if (keys.length === 0) return { migrated: 0 };

  const pending: SkipMarkRecord[] = [];
  for (const key of keys) {
    const mediaId = key.slice(KV_KEY_SKIPMARK_PREFIX.length);
    if (!mediaId) continue;
    const legacy = await kvRepo.get<LegacySkipMarks>(key);
    if (!legacy) continue;
    const introEndSec = legacySec(legacy.introEndSec);
    const creditsStartSec = legacySec(legacy.creditsStartSec);
    if (introEndSec === null && creditsStartSec === null) continue;
    const { showKey, season } = showRefOf(await titleOf(mediaId), mediaId);
    const now = Date.now();
    pending.push({
      id: skipMarkIdOf(showKey, EPISODE_ANY),
      showKey,
      season,
      episodeNumber: EPISODE_ANY,
      introEndSec,
      creditsStartSec,
      // 旧口径没存采集时长：记 0 表示「无分母」，投影时只能按绝对秒直取（等价升级前）
      refDurationSec: 0,
      originMediaId: mediaId,
      source: 'kv_legacy',
      verified: true,
      createdAt: typeof legacy.updatedAt === 'number' ? legacy.updatedAt : now,
      updatedAt: typeof legacy.updatedAt === 'number' ? legacy.updatedAt : now,
    });
  }
  if (pending.length === 0) return { migrated: 0 };

  let migrated = 0;
  await withTx(['skipMarks'], 'readwrite', async (tx) => {
    const store = tx.objectStore(STORE_NAMES.skipMarks);
    for (const record of pending) {
      if (await store.get(record.id)) continue;
      await store.put(record);
      migrated += 1;
    }
  });
  return { migrated };
}

/** 管理页：全部标记（按更新时间倒序） */
export function listRecords(): Promise<SkipMarkRecord[]> {
  return skipMarkRepo.list();
}

/** 管理页：某个作品的全部标记 */
export function recordsByShow(showKey: string): Promise<SkipMarkRecord[]> {
  return skipMarkRepo.listByShow(showKey);
}

/** 库删了要同步内存槽位，否则播放页还按旧记录出胶囊 */
function dropFromSlots(showKey: string, ids: Set<string>): void {
  for (const slot of slots.values()) {
    if (slot.showKey !== showKey || !slot.records) continue;
    slot.records = slot.records.filter((row) => !ids.has(row.id));
    apply(slot);
  }
}

/** 批量删除（管理页勾选后一次删净） */
export async function deleteRecords(records: SkipMarkRecord[]): Promise<number> {
  const ids = new Set(records.map((row) => row.id));
  for (const record of records) await skipMarkRepo.remove(record.id);
  const showKeys = new Set(records.map((row) => row.showKey));
  for (const showKey of showKeys) dropFromSlots(showKey, ids);
  return records.length;
}

/**
 * 导入落库（P3：外部格式的适配器已经算好记录，冲突也筛过了）。
 *
 * 走仓储直存而不是 `markSide`：这些秒数来自别的工具，没有"本条目 + 本时长"的上下文，
 * 硬套写入口等于按本机某一条的时长把它们再投影一次，那是把别人的事实改坏。
 */
export async function importRecords(records: SkipMarkRecord[]): Promise<number> {
  for (const record of records) {
    await skipMarkRepo.save(record);
    for (const slot of slots.values()) {
      if (slot.showKey !== record.showKey || slot.records === null) continue;
      upsertRecord(slot, record);
      apply(slot);
    }
  }
  return records.length;
}

/**
 * 校准行刚落笔 / 刚清掉时同步内存：否则播放页还按旧的一版秒数出胶囊。
 */
export async function invalidateCalibration(digest: string): Promise<void> {
  calibrationCache.delete(digest);
  for (const slot of slots.values()) {
    if (slot.digest !== digest) continue;
    await ensureCalibration(slot);
    apply(slot);
  }
}

/**
 * 批量重算整季（管理页）：把这一季按指纹的校准行连缓存一起清掉，等下一轮起播/下载重新推。
 *
 * 人工记录一律不动——那些是用户亲手标的位置，不在"重算"范围内；能重算的只有机器算的那层，
 * 而机器那层的价值本来就在于"删了还能再长回来"。真正的重新抽帧由下载完成回调或
 * `recalibrateShow`（`downloadService`，它才知道哪两版都还在本机）触发。
 */
export async function resetDerivedMarks(showKey: string): Promise<number> {
  const purged = await deleteCalibrationsByShow(showKey);
  calibrationCache.clear();
  for (const slot of slots.values()) {
    if (slot.calibration === null) continue;
    slot.calibration = null;
    apply(slot);
  }
  return purged;
}

export const skipMarkService = {
  marksRef,
  resolve,
  markIntroEnd,
  markCreditsStart,
  clearSide,
  clearMarks,
  nudgeSide,
  applyToSeason,
  setLock,
  listRecords,
  recordsByShow,
  deleteRecords,
  importRecords,
  invalidateCalibration,
  resetDerivedMarks,
  resetCache,
  migrateLegacyKvMarks,
};
