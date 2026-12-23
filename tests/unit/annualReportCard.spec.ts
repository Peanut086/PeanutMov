/**
 * 年度报告卡取数（F07A）
 *
 * 卡片只负责把报告读数排好，不重复算统计；这里钉住年度口径、时长文案、
 * 「按估算时长而非部数选第一」以及未知归类不会上卡。
 */
import { describe, expect, it } from 'vitest';

import {
  annualHoursText,
  buildAnnualReportCardContent,
} from '@/shared/annualReportCard';
import { buildWatchReport } from '@/shared/watchReport';
import type { HistoryRecord } from '@/types';

const NOW = new Date(2026, 10, 12, 10, 0, 0).getTime();

function rec(mediaId: string, overrides: Partial<HistoryRecord> = {}): HistoryRecord {
  return {
    id: `s1:${mediaId}`,
    sourceId: 's1',
    mediaId,
    episodeId: null,
    episodeNumber: null,
    title: `片 ${mediaId}`,
    posterUrl: null,
    positionSec: 0,
    durationSec: 3600,
    progress: 0,
    finished: false,
    totalEpisodes: null,
    createdAt: NOW,
    updatedAt: new Date(2025, 5, 10).getTime(),
    ...overrides,
  };
}

describe('annualHoursText', () => {
  it('不足十小时保留一位，达到十小时后取整，非法值归零', () => {
    expect(annualHoursText(9 * 3600 + 30 * 60)).toBe('9.5');
    expect(annualHoursText(10 * 3600)).toBe('10');
    expect(annualHoursText(-100)).toBe('0.0');
    expect(annualHoursText(Number.NaN)).toBe('0.0');
  });
});

describe('buildAnnualReportCardContent', () => {
  it('非年度或没有记录时不造一张空卡', () => {
    const allTime = buildWatchReport({
      records: [rec('a')],
      meta: new Map(),
      sourceNames: new Map(),
      now: NOW,
    });
    expect(buildAnnualReportCardContent(allTime, () => '电影')).toBeNull();

    const emptyYear = buildWatchReport({
      records: [rec('a')],
      meta: new Map(),
      sourceNames: new Map(),
      now: NOW,
      year: 2024,
    });
    expect(buildAnnualReportCardContent(emptyYear, () => '电影')).toBeNull();
  });

  it('年度读数逐项来自所选年份，而不是偷偷退回全部记录', () => {
    const report = buildWatchReport({
      records: [
        rec('current', { finished: true, progress: 1, durationSec: 3600, updatedAt: NOW }),
        rec('previous', { finished: true, progress: 1, durationSec: 3600, updatedAt: new Date(2025, 5, 10).getTime() }),
      ],
      meta: new Map(),
      sourceNames: new Map(),
      now: NOW,
      year: 2025,
    });
    const content = buildAnnualReportCardContent(report, () => '电影');

    expect(content).toMatchObject({
      year: 2025,
      hoursText: '1.0',
      titleCount: 1,
      finishedCount: 1,
      activeDays: 1,
      streakDays: 1,
      topTitle: '片 previous',
    });
  });

  it('口味取时长第一，并过滤未识别与未分类', () => {
    const report = buildWatchReport({
      records: [
        rec('many', { finished: true, progress: 1, durationSec: 600, updatedAt: NOW }),
        rec('long', { finished: true, progress: 1, durationSec: 7200, updatedAt: NOW }),
        rec('untyped', { finished: true, progress: 1, updatedAt: NOW }),
      ],
      meta: new Map([
        ['many', { type: 'movie', genres: ['科幻'], area: null }],
        ['long', { type: 'series', genres: ['动作'], area: null }],
        ['untyped', { type: 'movie', genres: [], area: null }],
      ]),
      sourceNames: new Map(),
      now: NOW,
      year: 2026,
    });
    const content = buildAnnualReportCardContent(report, (key) => (key === 'series' ? '剧集' : '电影'));

    expect(content?.tasteSummary).toBe('最常看 剧集 · 偏好题材 动作');
  });
});
