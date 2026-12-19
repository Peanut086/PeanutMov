/**
 * 观影里程碑阶梯（X5）的判定与读数口径。
 *
 * 这里钉的是「阈值就是拍板的那八个数字」和「差一点点不算达成」两件事：
 * 前者改一个数就等于改成就语义，必须有测试拦着；后者是诚实口径——估到 9.98 小时
 * 画在进度条上快满了，也不该发徽章，否则界面上一边说「约 10 小时」一边给成就，两头都对不上。
 */
import { describe, expect, it } from 'vitest';

import {
  MILESTONES,
  MILESTONE_UNIT,
  evaluateMilestones,
  formatMilestoneTarget,
  formatMilestoneValue,
  milestoneById,
  milestoneValue,
  reachedMilestones,
  type MilestoneStats,
} from '@/shared/milestones';

function stats(overrides: Partial<MilestoneStats> = {}): MilestoneStats {
  return { episodes: 0, hours: 0, days: 0, ...overrides };
}

describe('MILESTONES 阶梯', () => {
  it('八档阈值就是拍板口径：首集/10/50/100 集，10/50/100 小时，连续 7 天', () => {
    expect(MILESTONES.map((def) => `${def.metric}:${def.target}`)).toEqual([
      'episodes:1',
      'episodes:10',
      'episodes:50',
      'episodes:100',
      'hours:10',
      'hours:50',
      'hours:100',
      'days:7',
    ]);
  });

  it('id 唯一，且每档都有称号与说明（界面与卡片都要念）', () => {
    expect(new Set(MILESTONES.map((def) => def.id)).size).toBe(MILESTONES.length);
    for (const def of MILESTONES) {
      expect(def.label.length).toBeGreaterThan(0);
      expect(def.caption.length).toBeGreaterThan(0);
    }
  });

  it('时长那几档的说明必须自带「估算」二字，不包装成精确统计', () => {
    const hourDefs = MILESTONES.filter((def) => def.metric === 'hours');
    expect(hourDefs).toHaveLength(3);
    for (const def of hourDefs) expect(def.caption).toContain('估算');
  });

  it('milestoneById：表内取回定义，表外（改名/删档）一律当不认识', () => {
    expect(milestoneById('episode-100')?.label).toBe('百集俱乐部');
    expect(milestoneById('episode-999')).toBeNull();
    expect(milestoneById(undefined)).toBeNull();
  });
});

describe('evaluateMilestones', () => {
  it('全零读数：一枚都不达标，比例全 0', () => {
    const rows = evaluateMilestones(stats());
    expect(rows.every((row) => !row.reached)).toBe(true);
    expect(rows.every((row) => row.ratio === 0)).toBe(true);
  });

  it('逐档按 >= 判定，差一点点不算', () => {
    expect(evaluateMilestones(stats({ episodes: 1 })).find((r) => r.def.id === 'episode-1')!.reached).toBe(true);
    expect(evaluateMilestones(stats({ episodes: 9 })).find((r) => r.def.id === 'episode-10')!.reached).toBe(false);
    expect(evaluateMilestones(stats({ hours: 9.98 })).find((r) => r.def.id === 'hours-10')!.reached).toBe(false);
    expect(evaluateMilestones(stats({ hours: 10 })).find((r) => r.def.id === 'hours-10')!.reached).toBe(true);
    expect(evaluateMilestones(stats({ days: 6 })).find((r) => r.def.id === 'days-7')!.reached).toBe(false);
    expect(evaluateMilestones(stats({ days: 7 })).find((r) => r.def.id === 'days-7')!.reached).toBe(true);
  });

  it('达标线以下按比例，超过就钳到 1（画不出「120% 的条」）', () => {
    const half = evaluateMilestones(stats({ episodes: 5 })).find((r) => r.def.id === 'episode-10')!;
    expect(half.ratio).toBeCloseTo(0.5);
    const over = evaluateMilestones(stats({ episodes: 9_999 })).find((r) => r.def.id === 'episode-100')!;
    expect(over.ratio).toBe(1);
  });

  it('非法输入按 0 算：null、缺字段、NaN、负数都不炸也不发徽章', () => {
    for (const input of [null, undefined, {}, stats({ episodes: Number.NaN, hours: Number.NEGATIVE_INFINITY, days: -3 })]) {
      const rows = evaluateMilestones(input as Partial<MilestoneStats> | null);
      expect(rows).toHaveLength(MILESTONES.length);
      expect(rows.every((row) => !row.reached && row.value === 0 && row.ratio === 0)).toBe(true);
    }
  });

  it('reachedMilestones 只给达标那几档，顺序仍是阶梯序', () => {
    const ids = reachedMilestones(stats({ episodes: 12, hours: 11, days: 8 })).map((def) => def.id);
    expect(ids).toEqual(['episode-1', 'episode-10', 'hours-10', 'days-7']);
    expect(reachedMilestones(stats())).toEqual([]);
  });
});

describe('读数与单位念法', () => {
  it('milestoneValue 取对应量族的值，非法即 0', () => {
    expect(milestoneValue('hours', stats({ hours: 12.5 }))).toBe(12.5);
    expect(milestoneValue('episodes', { hours: 99 })).toBe(0);
    expect(milestoneValue('days', null)).toBe(0);
  });

  it('集数与天数取整，小时向下留一位小数（宁可少报也不四舍五入成达标）', () => {
    expect(formatMilestoneValue('episodes', 127.9)).toBe('127');
    expect(formatMilestoneValue('days', 6.9)).toBe('6');
    expect(formatMilestoneValue('hours', 9.99)).toBe('9.9');
    expect(formatMilestoneValue('hours', 10)).toBe('10');
    expect(formatMilestoneValue('hours', 123.45)).toBe('123.4');
  });

  it('目标读法带单位：集 / 小时 / 天', () => {
    expect(formatMilestoneTarget(milestoneById('episode-100')!)).toBe('100 集');
    expect(formatMilestoneTarget(milestoneById('hours-10')!)).toBe('10 小时');
    expect(formatMilestoneTarget(milestoneById('days-7')!)).toBe('7 天');
    expect(MILESTONE_UNIT).toEqual({ episodes: '集', hours: '小时', days: '天' });
  });
});
