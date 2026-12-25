/**
 * 线路画质记忆服务（搜索/换源/线路排序的画质信号源）
 *
 * 搜索结果只带元数据，画质要么写在标题/线路名里（源自己声明），要么得解析播放地址才知道
 * （实测档位）。所以这里只做一件事：**把已经见过的画质证据攒下来**，让后续查询能排序收敛——
 * 搜索路径本身零网络请求。
 *
 * 三条口径：
 * - **声明必打折**：源写的「4K/蓝光」按低一档参与排序，界面也标「宣称」。真机上吹牛线路
 *   太多，不打折等于把排序交给源方文案（同 `lineRanking` 只把线路名当免费信号）。
 * - **实测不衰减**：分辨率是内容的物理属性，不像健康度会漂移，所以实测档不设 TTL，
 *   只随 LRU 淘汰；声明档 TTL 24h（源会改线路名）。
 * - **只增不减**：同一 media 的档位取见过各线路的最大档（进去后 `lineRanking` 会把高画质
 *   线路排前，所以「有 4K 线路」= 这个源能给出 4K）。淘汰按 media 整组摘除，
 *   不会留下「有线路无汇总」的半条记录。
 *
 * 存储：内存 reactive Map + kvRepo 单 key 持久化（120ms 批量 flush），
 * 线路键与 `lineHealthService` 同构（用线路名而非 lineId：index 会随源返回顺序漂移）。
 */
import { reactive } from 'vue';

import { KV_KEY_LINE_QUALITY } from '@/db/kvKeys';
import type { MediaItem, PlayLine } from '@/types';
import { LruMap } from '@/shared/lruMap';
import { logger } from '@/shared/logger';

/** 画质档：0=无证据、1=标清、2=720 级、3=1080 级、4=4K 级 */
export type QualityRank = 0 | 1 | 2 | 3 | 4;

export interface LineQualityEntry {
  /** 实测视频高度（px）；null = 这条线路没实测过 */
  height: number | null;
  /** 声明文本折出的画质档（已打折）；写入时算好，排序路径不再跑正则 */
  declaredRank: QualityRank;
  /** 声明原文（如「4K」「蓝光」），界面据此写「宣称」而非装作实测 */
  declaredLabel: string | null;
  updatedAt: number;
}

/** 一个媒体条目（跨线路）的画质汇总 */
export interface MediaQualityView {
  rank: QualityRank;
  /** 实测最大高度；仅 `measured` 为真时有意义 */
  height: number | null;
  measured: boolean;
  /** 产出当前档位那条线路的声明原文 */
  declaredLabel: string | null;
  updatedAt: number;
}

export interface QualityChip {
  text: string;
  /** false = 源自己声明的，界面要用「宣称」样式，不与实测混为一谈 */
  measured: boolean;
}

/** 落库形状（`KvSchema` 直接引它）：两张表同进同退，所以是一个值 */
export interface LineQualityStore {
  /** `sourceId|sourceItemId|lineName` → 线路级证据 */
  lines: Record<string, LineQualityEntry>;
  /** `sourceId|sourceItemId` → 条目级汇总 */
  media: Record<string, MediaQualityView>;
}

const TTL_DECLARED_MS = 24 * 60 * 60 * 1000;
/** 按 media 计数的 LRU 上限：一个 media 带十几条线路，500 个 media 已是上万条线路记录 */
const MAX_MEDIA = 500;
const FLUSH_WINDOW_MS = 120;

const lines = reactive(new Map<string, LineQualityEntry>());
const media = reactive(new Map<string, MediaQualityView>());
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let loaded = false;

/** 标题/线路名的声明档备忘：搜索一次见过上千标题，排序重算不该重跑正则 */
const declaredMemo = new LruMap<string, { tier: number; label: string | null }>({ maxEntries: 2048 });

/** 声明档最高 4 档，打折一档后落进 0~3 */
const DECLARED_PATTERNS: Array<[RegExp, number]> = [
  [/(4\s*[kK]|2160|\bUHD\b|原盘|[Rr]emux)/, 4],
  [/(1080|蓝光|[Bb]luray|BD\s*[Rr]ip|全高清|\bFHD\b)/, 3],
  [/(720|超清|高清|\bHD\b)/, 2],
  [/(480|标清|\bSD\b)/, 1],
];

function mediaKeyOf(sourceId: string, sourceItemId: string): string {
  return `${sourceId}|${sourceItemId}`;
}

function lineKeyOf(sourceId: string, sourceItemId: string, lineName: string): string {
  return `${mediaKeyOf(sourceId, sourceItemId)}|${lineName}`;
}

/**
 * 高度 → 画质档。阈值与版本侦探的实测分档同源（`versionDetectiveService.scoreQuality`），
 * 两处各写一套就会出现「侦探说 1080、排序说 720」。
 */
export function rankOfHeight(height: number | null | undefined): QualityRank {
  if (!height || !Number.isFinite(height) || height <= 0) return 0;
  if (height >= 2000) return 4;
  if (height >= 1000) return 3;
  if (height >= 700) return 2;
  return 1;
}

/** 引擎档位文案（`1080p` / `4K` / `720P`）→ 高度；读不出返回 null，不拿档位序号猜 */
export function heightOfQualityLabel(label: string | null | undefined): number | null {
  if (!label) return null;
  const p = label.match(/(\d{3,4})\s*[pP]/);
  if (p) return parseInt(p[1]!, 10);
  const k = label.match(/(\d{1,4})\s*[kK]/);
  if (k) return parseInt(k[1]!, 10) * 1000;
  return null;
}

/**
 * 声明文本 → 原始档与原文。高档先扫，命中即返回（「4K 蓝光」按 4K 记）。
 * 只认字面写得出来的档位；读不到就是 0——不拿体积、码率或线路序号反推画质。
 */
function matchDeclared(text: string): { tier: number; label: string | null } {
  const memo = declaredMemo.get(text);
  if (memo) return memo;
  let result: { tier: number; label: string | null } = { tier: 0, label: null };
  for (const [re, tier] of DECLARED_PATTERNS) {
    const hit = text.match(re);
    if (!hit) continue;
    result = { tier, label: hit[0]!.toUpperCase().replace(/\s+/g, '') };
    break;
  }
  declaredMemo.set(text, result);
  return result;
}

/** 声明参与排序的档（打折一档）；0 表示文本里读不出档位 */
export function declaredSortRank(text: string): QualityRank {
  return Math.max(0, matchDeclared(text).tier - 1) as QualityRank;
}

function joinTexts(...parts: Array<string | null | undefined>): string {
  return parts.filter((p): p is string => Boolean(p && p.trim())).join(' ');
}

/** 条目的自带声明（标题 + 备注标签）：搜索时零成本可得，刻意不落库 */
function itemDeclaredText(item: MediaItem): string {
  return joinTexts(item.title, ...(item.tags ?? []).slice(0, 3));
}

function rankLabel(rank: QualityRank): string {
  return rank >= 4 ? '4K' : rank === 3 ? '1080P' : rank === 2 ? '720P' : rank === 1 ? '标清' : '';
}

function heightLabel(height: number): string {
  return height >= 2000 ? '4K' : `${height}P`;
}

function scheduleFlush(): void {
  if (flushTimer !== null) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushNow();
  }, FLUSH_WINDOW_MS);
}

/**
 * LRU：`reactive` Map 的迭代序 = 写入序（每次写入都先 delete 再 set），队首即最久没动的 media。
 * 整组摘除——只删汇总不删线路行，下一次读会拿线路行重建出「新」汇总，等于没淘汰。
 */
function evictMedia(): void {
  while (media.size > MAX_MEDIA) {
    const oldest = media.keys().next();
    if (oldest.done) return;
    const key = oldest.value;
    media.delete(key);
    const prefix = `${key}|`;
    for (const lineKey of [...lines.keys()]) {
      if (lineKey.startsWith(prefix)) lines.delete(lineKey);
    }
  }
}

async function flushNow(): Promise<void> {
  // reactive Map 取出来的是 Proxy，直接进 IndexedDB 会 `DataCloneError`；
  // 落盘前逐字段抄成普通对象（字段全是原始值，不需要深拷贝）。
  const linesOut: Record<string, LineQualityEntry> = {};
  for (const [key, entry] of lines) {
    linesOut[key] = {
      height: entry.height,
      declaredRank: entry.declaredRank,
      declaredLabel: entry.declaredLabel,
      updatedAt: entry.updatedAt,
    };
  }
  const mediaOut: Record<string, MediaQualityView> = {};
  for (const [key, view] of media) {
    mediaOut[key] = {
      rank: view.rank,
      height: view.height,
      measured: view.measured,
      declaredLabel: view.declaredLabel,
      updatedAt: view.updatedAt,
    };
  }
  const store: LineQualityStore = { lines: linesOut, media: mediaOut };
  try {
    const { kvRepo } = await import('@/db/repositories/kvRepo');
    await kvRepo.set(KV_KEY_LINE_QUALITY, store);
  } catch (e) {
    logger.debug('画质记忆落盘失败', { error: (e as Error)?.message });
  }
}

/** 线路证据写进汇总：档位只抬不降，文案跟着抬档的那条证据走 */
function mergeMedia(sourceId: string, sourceItemId: string, entry: LineQualityEntry): void {
  const lineRank: QualityRank = entry.height ? rankOfHeight(entry.height) : entry.declaredRank;
  if (lineRank === 0) return;
  const key = mediaKeyOf(sourceId, sourceItemId);
  const prev = media.get(key);
  const promotes = lineRank >= (prev?.rank ?? 0);
  const view: MediaQualityView = {
    rank: Math.max(prev?.rank ?? 0, lineRank) as QualityRank,
    height: Math.max(prev?.height ?? 0, entry.height ?? 0) || null,
    measured: (prev?.measured ?? false) || Boolean(entry.height),
    declaredLabel: promotes ? (entry.declaredLabel ?? prev?.declaredLabel ?? null) : (prev?.declaredLabel ?? null),
    updatedAt: Date.now(),
  };
  media.delete(key);
  media.set(key, view);
}

function writeLine(sourceId: string, sourceItemId: string, lineName: string, entry: LineQualityEntry): void {
  const key = lineKeyOf(sourceId, sourceItemId, lineName);
  lines.delete(key);
  lines.set(key, entry);
  mergeMedia(sourceId, sourceItemId, entry);
  // 上限在写入时就把住，不等落盘：落盘是 120ms 合批的，窗口里可能已经攒了几百条新线路
  evictMedia();
  scheduleFlush();
}

/** 声明档过期只看这一条线路；实测档不受 TTL 影响 */
function usableLine(entry: LineQualityEntry | undefined): LineQualityEntry | undefined {
  if (!entry) return undefined;
  if (entry.height) return entry;
  return Date.now() - entry.updatedAt < TTL_DECLARED_MS ? entry : undefined;
}

export const lineQualityService = {
  /** 立刻落盘（把合批窗口里的挂账一次交清）：退出收口与单测用它拿确定读数 */
  async flush(): Promise<void> {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    await flushNow();
  },

  /** 应用启动时加载持久化数据；失败按「没有记忆」继续跑，不阻塞启动 */
  async init(): Promise<void> {
    if (loaded) return;
    loaded = true;
    try {
      const { kvRepo } = await import('@/db/repositories/kvRepo');
      const store = await kvRepo.get<unknown>(KV_KEY_LINE_QUALITY);
      if (!store || typeof store !== 'object') return;
      const { lines: lineRows, media: mediaRows } = store as Partial<{
        lines: Record<string, unknown>;
        media: Record<string, unknown>;
      }>;
      // 防御式读取：kv 里可能是老形状或手改数据，只认认得出的字段，其余整条丢
      for (const [key, raw] of Object.entries(lineRows ?? {})) {
        if (!raw || typeof raw !== 'object') continue;
        const row = raw as Partial<LineQualityEntry>;
        const height = typeof row.height === 'number' && row.height > 0 ? row.height : null;
        const declaredRank = typeof row.declaredRank === 'number'
          ? (Math.max(0, Math.min(3, Math.round(row.declaredRank))) as QualityRank)
          : 0;
        if (!height && declaredRank === 0) continue;
        lines.set(key, {
          height,
          declaredRank,
          declaredLabel: typeof row.declaredLabel === 'string' ? row.declaredLabel : null,
          updatedAt: typeof row.updatedAt === 'number' ? row.updatedAt : 0,
        });
      }
      for (const [key, raw] of Object.entries(mediaRows ?? {})) {
        if (!raw || typeof raw !== 'object') continue;
        const row = raw as Partial<MediaQualityView>;
        const rank = typeof row.rank === 'number'
          ? (Math.max(0, Math.min(4, Math.round(row.rank))) as QualityRank)
          : 0;
        if (rank === 0) continue;
        media.set(key, {
          rank,
          height: typeof row.height === 'number' && row.height > 0 ? row.height : null,
          measured: row.measured === true,
          declaredLabel: typeof row.declaredLabel === 'string' ? row.declaredLabel : null,
          updatedAt: typeof row.updatedAt === 'number' ? row.updatedAt : 0,
        });
      }
    } catch (e) {
      logger.debug('加载画质记忆失败', { error: (e as Error)?.message });
    }
  },

  /**
   * 线路级证据（组合键版）：`lineRanking` / `lineProbeService` 手上只有
   * `lineKey(sourceId, sourceItemId, lineName)` 拼出来的键，拆不回三段，所以按键读。
   */
  evidenceOfKey(key: string): { rank: QualityRank; measured: boolean } | null {
    const entry = usableLine(lines.get(key));
    if (!entry) return null;
    return entry.height
      ? { rank: rankOfHeight(entry.height), measured: true }
      : { rank: entry.declaredRank, measured: false };
  },

  /** 线路级读数（`lineRanking` 用）：实测档优先，其次打折后的声明档 */
  rankOfLine(sourceId: string, sourceItemId: string, lineName: string): QualityRank {
    return lineQualityService.evidenceOfKey(lineKeyOf(sourceId, sourceItemId, lineName))?.rank ?? 0;
  },

  /** 条目级汇总读数；声明档全过期时返回 null（不拿过期文案冒充证据） */
  viewOf(sourceId: string, sourceItemId: string): MediaQualityView | null {
    const view = media.get(mediaKeyOf(sourceId, sourceItemId));
    if (!view) return null;
    if (view.measured) return view;
    return Date.now() - view.updatedAt < TTL_DECLARED_MS ? view : null;
  },

  /**
   * 条目参与排序的画质档 = 记忆档 与 标题/备注声明档 取高。
   * 标题声明每次现算（带备忘）而不落库：一次搜索见过上千标题，全写进记忆只会
   * 把真正有价值的实测记录挤出 LRU。
   */
  rankOfItem(item: MediaItem): QualityRank {
    const stored = lineQualityService.viewOf(item.sourceId, item.sourceItemId)?.rank ?? 0;
    return Math.max(stored, declaredSortRank(itemDeclaredText(item))) as QualityRank;
  },

  /** 界面角标：无证据返回 null（不画「未知」占位），声明档明写「宣称」 */
  chipOf(item: MediaItem): QualityChip | null {
    const view = lineQualityService.viewOf(item.sourceId, item.sourceItemId);
    if (view?.measured && view.height) return { text: heightLabel(view.height), measured: true };
    const storedRank = view?.rank ?? 0;
    const titleText = itemDeclaredText(item);
    const titleRank = declaredSortRank(titleText);
    // 标题声明与记忆同档时按标题走：它是这一条条目此刻的字面事实，记忆是历史聚合
    if (titleRank >= storedRank) {
      if (titleRank === 0) return null;
      const label = matchDeclared(titleText).label ?? rankLabel(titleRank);
      return { text: `${label || rankLabel(titleRank)}·宣称`, measured: false };
    }
    const label = view?.declaredLabel ?? rankLabel(storedRank);
    return { text: `${label || rankLabel(storedRank)}·宣称`, measured: false };
  },

  /**
   * 组级角标（搜索结果聚合视图的行徽）：画这一组里**证据最好那条**的档，而不是首位条目的档。
   *
   * 组内排序把可播性压在画质之前（`sortGroupItems`），所以首位条目常是「能播但没测过」，
   * 而组里另一条源可能已经有 1080P 实测——只读首位会让这格永远空着，等于把用户最关心的
   * 信号丢掉。同档时实测优先（宣称不该盖住实测）。
   */
  chipOfGroup(items: MediaItem[]): QualityChip | null {
    let best: QualityChip | null = null;
    let bestRank = 0;
    for (const item of items) {
      const rank = lineQualityService.rankOfItem(item);
      if (rank === 0) continue;
      const chip = lineQualityService.chipOf(item);
      if (!chip) continue;
      if (rank > bestRank || (rank === bestRank && chip.measured && !best?.measured)) {
        best = chip;
        bestRank = rank;
      }
    }
    return best;
  },

  /**
   * 线路级角标（详情页/播放页的线路列表用）：实测档写实值，声明档写「宣称」。
   * 无证据返回 null——线路表里 27 条线路画 27 个「未知」只会变成噪音。
   */
  chipOfLine(sourceId: string, sourceItemId: string, lineName: string): QualityChip | null {
    const entry = usableLine(lines.get(lineKeyOf(sourceId, sourceItemId, lineName)));
    if (!entry) return null;
    if (entry.height) return { text: heightLabel(entry.height), measured: true };
    if (entry.declaredRank === 0) return null;
    return { text: `${entry.declaredLabel ?? rankLabel(entry.declaredRank)}·宣称`, measured: false };
  },

  /** 记录实测高度（起播后引擎报的档位、清单探测到的最高变体、本地文件轨高） */
  recordMeasured(
    sourceId: string,
    sourceItemId: string,
    lineName: string,
    height: number | null | undefined,
  ): void {
    if (rankOfHeight(height) === 0) return;
    const prev = usableLine(lines.get(lineKeyOf(sourceId, sourceItemId, lineName)));
    writeLine(sourceId, sourceItemId, lineName, {
      // 同一条线路不同集可能给不同高度，取见过最高的那档
      height: Math.max(prev?.height ?? 0, height ?? 0),
      declaredRank: prev?.declaredRank ?? 0,
      declaredLabel: prev?.declaredLabel ?? null,
      updatedAt: Date.now(),
    });
  },

  /** 记录线路名/`quality` 标签里的声明档（详情加载时整批调用，零请求） */
  recordDeclared(sourceId: string, sourceItemId: string, lineName: string, text: string): void {
    const hit = matchDeclared(text);
    if (hit.tier === 0) return;
    const prev = usableLine(lines.get(lineKeyOf(sourceId, sourceItemId, lineName)));
    writeLine(sourceId, sourceItemId, lineName, {
      height: prev?.height ?? null,
      declaredRank: Math.max(prev?.declaredRank ?? 0, hit.tier - 1) as QualityRank,
      declaredLabel: prev?.declaredLabel ?? hit.label,
      updatedAt: Date.now(),
    });
  },

  /** 详情页拿到线路后整批登记声明档；线路名与 `PlayLine.quality` 一起扫 */
  recordFromLines(item: MediaItem, detailLines: PlayLine[]): void {
    for (const line of detailLines) {
      lineQualityService.recordDeclared(
        item.sourceId,
        item.sourceItemId,
        line.name,
        joinTexts(line.name, line.quality),
      );
    }
  },

  /** 单条 media 失效（源改配置、线路名换法后重探） */
  invalidate(sourceId: string, sourceItemId: string): void {
    const key = mediaKeyOf(sourceId, sourceItemId);
    media.delete(key);
    const prefix = `${key}|`;
    for (const lineKey of [...lines.keys()]) {
      if (lineKey.startsWith(prefix)) lines.delete(lineKey);
    }
  },

  /** 清空全部（含持久化） */
  async clear(): Promise<void> {
    lines.clear();
    media.clear();
    declaredMemo.clear();
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    try {
      const { kvRepo } = await import('@/db/repositories/kvRepo');
      await kvRepo.delete(KV_KEY_LINE_QUALITY);
    } catch (e) {
      logger.debug('清除画质记忆失败', { error: (e as Error)?.message });
    }
  },

  /** 测试辅助：重置内部状态 */
  __reset(): void {
    lines.clear();
    media.clear();
    declaredMemo.clear();
    loaded = false;
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  },

  /** 测试辅助：当前记忆的 media 条数（LRU 上限的可验读数） */
  get mediaCount(): number {
    return media.size;
  },
};
