/**
 * 成就 / 彩蛋池 Store（F2 爆米花桶里程碑 + X5 观影里程碑）
 *
 * 三部分：
 * - 连看会话计数（内存）：跨播放页逐集重建存活；离开播放页由路由守卫复位；
 * - 连看徽章（kvRepo 持久化）：首页入口读取；
 * - 观影里程碑徽章（同一份 kv 数组，X5）：观影报告判定，称号与达成值一并冻结。
 *
 * 播放页每切一集都会重建（App.vue 以 fullPath 为 key），所以会话计数不能放在
 * 组件局部 ref，也不能放在 playerStore（其 reset 每次卸载都跑）。这里独立持有。
 * 仪式何时播放由播放页决定（暂停 / 片尾），本 store 只负责计数、落徽章与 pending 标记。
 *
 * 两类徽章同住 `achievement-badges` 而不另开 kv 键：一张池子一个读接口，备份与清理
 * 不必再记第二个名字。代价是裁剪必须分 kind——连看徽章是「最近 30 次爆米花」，多一张
 * 少一张无所谓；里程碑徽章是「百集俱乐部」这类身份成就，按 FIFO 挤掉就是把它偷走了。
 */
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';

import { KV_KEY_ACHIEVEMENT_BADGES } from '@/db/kvKeys';
import { kvRepo } from '@/db/repositories/kvRepo';
import { logger } from '@/shared/logger';
import { newId } from '@/shared/id';
import { milestoneValue, reachedMilestones, type MilestoneMetric, type MilestoneStats } from '@/shared/milestones';

export interface BingeBadge {
  id: string;
  kind: 'binge';
  count: number;
  mediaId: string;
  title: string | null;
  earnedAt: number;
}

/**
 * 观影里程碑徽章（X5）。
 *
 * `label` / `target` / `value` 是达成那一刻的快照而不是引用：阶梯文案将来会改，历史行不该
 * 因此换名字；`value` 冻结还能挡住「删掉历史后徽章跟着掉」——达成过这件事不会被撤销。
 */
export interface MilestoneBadge {
  id: string;
  kind: 'milestone';
  milestoneId: string;
  label: string;
  metric: MilestoneMetric;
  target: number;
  value: number;
  earnedAt: number;
}

export type AchievementBadge = BingeBadge | MilestoneBadge;

const BADGE_MAX = 30;
/** 连看里程碑集数 */
export const BINGE_MILESTONE = 3;

function isBingeBadge(v: unknown): v is BingeBadge {
  if (typeof v !== 'object' || v === null) return false;
  const b = v as Record<string, unknown>;
  return (
    b.kind === 'binge' &&
    typeof b.id === 'string' &&
    typeof b.count === 'number' &&
    typeof b.earnedAt === 'number'
  );
}

function isMilestoneBadge(v: unknown): v is MilestoneBadge {
  if (typeof v !== 'object' || v === null) return false;
  const b = v as Record<string, unknown>;
  return (
    b.kind === 'milestone' &&
    typeof b.id === 'string' &&
    typeof b.milestoneId === 'string' &&
    typeof b.label === 'string' &&
    typeof b.target === 'number' &&
    typeof b.value === 'number' &&
    typeof b.earnedAt === 'number'
  );
}

function isBadge(v: unknown): v is AchievementBadge {
  return isBingeBadge(v) || isMilestoneBadge(v);
}

/** 只挤连看那一族：里程碑徽章不上限（八档封顶，天生有界） */
function trimBadges(list: AchievementBadge[]): AchievementBadge[] {
  const binge = list.filter((b): b is BingeBadge => isBingeBadge(b));
  if (binge.length <= BADGE_MAX) return list;
  const drop = new Set(binge.slice(0, binge.length - BADGE_MAX).map((b) => b.id));
  return list.filter((b) => !drop.has(b.id));
}

export const useAchievementStore = defineStore('achievement', () => {
  const badges = ref<AchievementBadge[]>([]);
  const loaded = ref(false);

  /* 连看会话（内存，不落库） */
  const bingeMediaId = ref<string | null>(null);
  const bingeLastEp = ref<string | null>(null);
  const bingeCount = ref(0);
  const bingePending = ref(false);
  let bingeReached = false;

  const latestBingeBadge = computed<BingeBadge | null>(() => {
    for (let i = badges.value.length - 1; i >= 0; i -= 1) {
      const b = badges.value[i];
      if (b && isBingeBadge(b)) return b;
    }
    return null;
  });

  /** X5：已达成的里程碑徽章（阶梯序无关，这里保持入库序 = 达成序） */
  const milestoneBadges = computed<MilestoneBadge[]>(() => badges.value.filter(isMilestoneBadge));

  async function load(): Promise<void> {
    if (loaded.value) return;
    try {
      const stored = await kvRepo.get<AchievementBadge[]>(KV_KEY_ACHIEVEMENT_BADGES);
      badges.value = Array.isArray(stored) ? stored.filter(isBadge) : [];
    } catch (e) {
      logger.warn('成就徽章读取失败', e);
      badges.value = [];
    } finally {
      loaded.value = true;
    }
  }

  async function persist(): Promise<void> {
    try {
      // 逐条摊成普通对象再落库：`ref` 里读出来的是响应式代理，Proxy 进 IndexedDB 会抛
      // `DataCloneError`，而这个函数一直把失败吞成一条 warn——F2 起徽章其实从没真正落过盘，
      // 重启即丢。X5 的里程碑是「身份成就」，丢不起，所以先修这条通路。
      await kvRepo.set(
        KV_KEY_ACHIEVEMENT_BADGES,
        badges.value.map((b) => ({ ...b })),
      );
    } catch (e) {
      logger.warn('成就徽章写入失败', e);
    }
  }

  async function earnBingeBadge(mediaId: string, title: string | null): Promise<void> {
    const badge: BingeBadge = {
      id: newId(),
      kind: 'binge',
      count: bingeCount.value,
      mediaId,
      title,
      earnedAt: Date.now(),
    };
    badges.value = trimBadges([...badges.value, badge]);
    await persist();
  }

  /**
   * 按当前读数补齐里程碑徽章，返回这一轮**新拿到**的那几枚（顺序即阶梯序）。
   *
   * 先 `await load()`：没读到库里已有徽章就写盘，等于把用户攒下的成就整表覆盖掉。
   * 已存在的档位只跳过不刷新——达成那一刻的值是历史，不该被后来的读数改写；同理
   * 删掉观看记录也不会退回徽章（见 `MilestoneBadge` 的冻结口径）。
   */
  async function syncMilestones(stats: Partial<MilestoneStats> | null | undefined): Promise<MilestoneBadge[]> {
    await load();
    const known = new Set(milestoneBadges.value.map((b) => b.milestoneId));
    const fresh = reachedMilestones(stats).filter((def) => !known.has(def.id));
    if (fresh.length === 0) return [];
    const now = Date.now();
    const rows: MilestoneBadge[] = fresh.map((def) => ({
      id: newId(),
      kind: 'milestone',
      milestoneId: def.id,
      label: def.label,
      metric: def.metric,
      target: def.target,
      value: milestoneValue(def.metric, stats),
      earnedAt: now,
    }));
    badges.value = trimBadges([...badges.value, ...rows]);
    await persist();
    return rows;
  }

  /**
   * 记录一次「进入某集」。同一部片连续进入不同集 → 计数 +1；换片复位；
   * 重复进入同一集（重建 / 回退）不计数。返回当前连看集数。
   * 首次达到里程碑：置 pending（仪式由播放页择机播放）并立即落徽章，
   * 这样即使仪式被推迟，首页入口也能马上看到成就。
   */
  function noteEpisodeEntry(mediaId: string, episodeId: string | null, title: string | null): number {
    const epKey = episodeId ?? '__first__';
    if (mediaId !== bingeMediaId.value) {
      bingeMediaId.value = mediaId;
      bingeLastEp.value = epKey;
      bingeCount.value = 1;
      bingeReached = false;
      bingePending.value = false;
      return 1;
    }
    if (epKey !== bingeLastEp.value) {
      bingeLastEp.value = epKey;
      bingeCount.value += 1;
    }
    if (bingeCount.value >= BINGE_MILESTONE && !bingeReached) {
      bingeReached = true;
      bingePending.value = true;
      void earnBingeBadge(mediaId, title);
    }
    return bingeCount.value;
  }

  function clearBingePending(): void {
    bingePending.value = false;
  }

  function resetBingeSession(): void {
    bingeMediaId.value = null;
    bingeLastEp.value = null;
    bingeCount.value = 0;
    bingePending.value = false;
    bingeReached = false;
  }

  return {
    badges,
    loaded,
    latestBingeBadge,
    milestoneBadges,
    bingeCount,
    bingePending,
    load,
    syncMilestones,
    noteEpisodeEntry,
    clearBingePending,
    resetBingeSession,
  };
});

export type AchievementStore = ReturnType<typeof useAchievementStore>;