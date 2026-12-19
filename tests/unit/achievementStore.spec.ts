/**
 * 成就池 Store 的两族徽章（F2 连看 + X5 观影里程碑）。
 *
 * F2 那半原先没有独立用例（仪式触发由播放页用例覆盖），这次把裁剪规则一并钉上，因为 X5
 * 动到的正是它：两族同住一个 kv 数组，所以「按 FIFO 留最近 30 条」这句原话会把成就一起吃掉。
 * 这里钉四条会静默出错的口径：
 * 1. **裁剪只挤连看**：里程碑是身份成就，被挤掉等于用户的「百集俱乐部」凭空消失；
 * 2. **同步先读库**：没读就写盘会把已有的整表覆盖成只有新几枚；
 * 3. **达成即冻结**：之后删记录不撤徽章、也不刷新达成值；
 * 4. **脏行只丢自己**：库里一条形状不对的徽章不该让整池读不出来。
 */
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it } from 'vitest';

import { KV_KEY_ACHIEVEMENT_BADGES } from '@/db/kvKeys';
import { kvRepo } from '@/db/repositories/kvRepo';
import { useAchievementStore, type AchievementBadge, type MilestoneBadge } from '@/stores/achievementStore';

import { resetAll } from './helpers';

function ids(badges: AchievementBadge[]): string[] {
  return badges.map((b) => (b.kind === 'milestone' ? `m:${b.milestoneId}` : `b:${b.count}`));
}

beforeEach(async () => {
  setActivePinia(createPinia());
  await resetAll();
});

describe('achievementStore · 里程碑徽章（X5）', () => {
  it('首次同步按达标档位补齐，八档全中就拿满八枚并落库', async () => {
    const store = useAchievementStore();
    const fresh = await store.syncMilestones({ episodes: 120, hours: 130, days: 9 });

    expect(fresh.map((b) => b.milestoneId)).toEqual([
      'episode-1',
      'episode-10',
      'episode-50',
      'episode-100',
      'hours-10',
      'hours-50',
      'hours-100',
      'days-7',
    ]);
    expect(store.milestoneBadges).toHaveLength(8);

    const stored = await kvRepo.get<AchievementBadge[]>(KV_KEY_ACHIEVEMENT_BADGES);
    expect(stored).toHaveLength(8);
  });

  it('再跑一次不重复审：已有的档位跳过，只补新达标的', async () => {
    const store = useAchievementStore();
    await store.syncMilestones({ episodes: 12, hours: 0, days: 0 });
    expect(store.milestoneBadges.map((b) => b.milestoneId)).toEqual(['episode-1', 'episode-10']);

    const again = await store.syncMilestones({ episodes: 12, hours: 0, days: 0 });
    expect(again).toEqual([]);

    const grown = await store.syncMilestones({ episodes: 60, hours: 0, days: 0 });
    expect(grown.map((b) => b.milestoneId)).toEqual(['episode-50']);
    expect(store.milestoneBadges).toHaveLength(3);
  });

  it('达成值冻结：徽章存的是那一刻的读数与称号，之后删记录既不撤章也不改写', async () => {
    const store = useAchievementStore();
    const rows = await store.syncMilestones({ episodes: 100, hours: 0, days: 0 });
    const hundred = rows.find((b) => b.milestoneId === 'episode-100');
    expect(hundred).toMatchObject({ label: '百集俱乐部', value: 100, target: 100, metric: 'episodes' });

    const later = await store.syncMilestones({ episodes: 3, hours: 0, days: 0 });
    expect(later).toEqual([]);
    expect(store.milestoneBadges).toHaveLength(4);
    expect(store.milestoneBadges.find((b) => b.milestoneId === 'episode-100')).toMatchObject({
      value: 100,
      label: '百集俱乐部',
    });
  });

  it('同步前一定先读库：没读过的 store 不会把已有徽章整表覆盖掉', async () => {
    const kept: MilestoneBadge = {
      id: 'legacy-1',
      kind: 'milestone',
      milestoneId: 'episode-1',
      label: '初次完播',
      metric: 'episodes',
      target: 1,
      value: 1,
      earnedAt: 1_700_000_000_000,
    };
    await kvRepo.set(KV_KEY_ACHIEVEMENT_BADGES, [kept]);

    setActivePinia(createPinia());
    const store = useAchievementStore();
    expect(store.loaded).toBe(false);

    const fresh = await store.syncMilestones({ episodes: 12, hours: 0, days: 0 });
    // `episode-1` 库里已有 → 只补 `episode-10`
    expect(fresh.map((b) => b.milestoneId)).toEqual(['episode-10']);
    expect(store.badges).toHaveLength(2);
    expect(ids(store.badges)).toEqual(['m:episode-1', 'm:episode-10']);
  });

  it('0 / 非法读数一枚都不发，也不会写库', async () => {
    const store = useAchievementStore();
    expect(await store.syncMilestones({ episodes: 0, hours: 0, days: 0 })).toEqual([]);
    expect(await store.syncMilestones(null)).toEqual([]);
    expect(await store.syncMilestones({ episodes: Number.NaN, hours: Number.NaN, days: Number.NaN })).toEqual([]);
    expect(store.badges).toHaveLength(0);
    expect(await kvRepo.get(KV_KEY_ACHIEVEMENT_BADGES)).toBeNull();
  });

  it('落库是真的落库：换一个 store 实例（等同重启）还读得到同一批徽章', async () => {
    const store = useAchievementStore();
    await store.syncMilestones({ episodes: 12, hours: 0, days: 0 });

    setActivePinia(createPinia());
    const reopened = useAchievementStore();
    await reopened.load();
    expect(reopened.milestoneBadges.map((b) => b.milestoneId)).toEqual(['episode-1', 'episode-10']);
  });

  it('连看徽章同样落盘（这条通路在 F2 起就是断的，X5 一并接上）', async () => {
    const store = useAchievementStore();
    store.noteEpisodeEntry('m1', 'e1', '庆余年');
    store.noteEpisodeEntry('m1', 'e2', '庆余年');
    store.noteEpisodeEntry('m1', 'e3', '庆余年');
    await new Promise((resolve) => setTimeout(resolve, 30));

    setActivePinia(createPinia());
    const reopened = useAchievementStore();
    await reopened.load();
    expect(reopened.latestBingeBadge).toMatchObject({ count: 3, title: '庆余年', mediaId: 'm1' });
  });

  it('小时档带小数也认：10.4 达标、9.9 不达标', async () => {
    const store = useAchievementStore();
    await store.syncMilestones({ episodes: 0, hours: 9.9, days: 0 });
    expect(store.milestoneBadges).toHaveLength(0);

    const fresh = await store.syncMilestones({ episodes: 0, hours: 10.4, days: 0 });
    expect(fresh[0]).toMatchObject({ milestoneId: 'hours-10', value: 10.4 });
  });
});

describe('achievementStore · 两族共存', () => {
  it('连看徽章挤到上限时只挤连看，里程碑一枚不少', async () => {
    const store = useAchievementStore();
    await store.syncMilestones({ episodes: 12, hours: 0, days: 0 });
    const milestones = store.milestoneBadges.map((b) => b.milestoneId);

    for (let i = 0; i < 40; i += 1) {
      await store.noteEpisodeEntry(`media-${i}`, 'ep-1', null);
      await store.noteEpisodeEntry(`media-${i}`, 'ep-2', null);
      await store.noteEpisodeEntry(`media-${i}`, 'ep-3', null);
    }

    const binge = store.badges.filter((b) => b.kind === 'binge');
    const kept = store.badges.filter((b) => b.kind === 'milestone');
    expect(binge.length).toBeLessThanOrEqual(30);
    expect(kept.map((b) => b.milestoneId)).toEqual(milestones);
  });

  it('库里的脏行只丢自己：形状不对的一律读不进来，好行不受影响', async () => {
    await kvRepo.set(KV_KEY_ACHIEVEMENT_BADGES, [
      { id: 'x', kind: 'unknown', earnedAt: 1 },
      { id: 'y', kind: 'milestone', milestoneId: 'episode-1' },
      { id: 'z', kind: 'binge', count: 3, mediaId: 'm', title: null, earnedAt: 2 },
      { id: 'w', kind: 'milestone', milestoneId: 'days-7', label: '七日不歇', metric: 'days', target: 7, value: 7, earnedAt: 3 },
    ]);

    const store = useAchievementStore();
    await store.load();
    expect(ids(store.badges)).toEqual(['b:3', 'm:days-7']);
    expect(store.latestBingeBadge).toMatchObject({ count: 3 });
  });
});
