/**
 * 画质优先排序接线单测（批次 B）
 *
 * 钉三条决策：
 * - 组内（同一部作品的不同源）：可播性之后立刻比画质，健康档位让到画质之后；
 * - 组间（不同作品）：画质排在**来源数之后**（决策 D1=b）——来源数是「首位命中错误作品」
 *   的对症修法，不能被一个画质记录越过；
 * - 线路评分：实测档能重排同一健康档内部，但抬不回一条已判死的线路。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { groupSearchResults } from '@/services/searchAggregate';
import { rankLines } from '@/services/lineRanking';
import { lineHealthService, lineKey } from '@/services/lineHealthService';
import { lineQualityService } from '@/services/lineQualityService';
import { buildSourceCandidates } from '@/components/media/sourceCandidates';
import { playabilityService } from '@/services/playabilityService';
import type { MediaItem, PlayLine, Source } from '@/types';

const SRC = 'src-a';
const TITLE = '庆余年';

function makeItem(overrides: Partial<MediaItem> & { sourceId: string; title: string }): MediaItem {
  const now = Date.now();
  return {
    id: `${overrides.sourceId}:${overrides.title}`,
    sourceItemId: `${overrides.sourceId}:${overrides.title}`,
    originalTitle: null,
    type: 'series',
    year: null,
    area: null,
    genres: [],
    tags: [],
    rating: null,
    posterUrl: null,
    backdropUrl: null,
    description: null,
    durationSec: null,
    episodeCount: null,
    titleLower: overrides.title.toLowerCase(),
    isDemo: false,
    cachedAt: now,
    updatedAt: now,
    ...overrides,
  } as MediaItem;
}

/** 只给「来源 c 的条目」记一条 1080 实测证据 */
function rememberHighQuality(item: MediaItem, height: number): void {
  lineQualityService.recordMeasured(item.sourceId, item.sourceItemId, '线路一', height);
}

beforeEach(() => {
  lineQualityService.__reset();
  lineHealthService.__reset();
});

afterEach(() => {
  lineQualityService.__reset();
  lineHealthService.__reset();
});

describe('组内排序（画质接在可播性之后）', () => {
  it('同可播性下，有实测画质的源排到前面（健康档位与延迟都不变）', () => {
    const low = makeItem({ sourceId: 'a', title: TITLE, year: 2019 });
    const high = makeItem({ sourceId: 'b', title: TITLE, year: 2019 });
    rememberHighQuality(high, 1080);
    const groups = groupSearchResults(
      [low, high],
      TITLE,
      () => 'ok',
      () => 100,
      () => 'unknown',
      {},
      (item) => lineQualityService.rankOfItem(item),
    );
    expect(groups.length).toBe(1);
    expect(groups[0]!.items[0]!.sourceId).toBe('b');
  });

  it('可播性仍然压在画质之前：能播的标清源不让给播不动的 4K 源', () => {
    const playable = makeItem({ sourceId: 'a', title: TITLE, year: 2019 });
    const dead = makeItem({ sourceId: 'b', title: TITLE, year: 2019 });
    rememberHighQuality(dead, 2160);
    const groups = groupSearchResults(
      [playable, dead],
      TITLE,
      () => 'ok',
      () => 100,
      (mediaId) => (mediaId === dead.id ? 'error' : 'playable'),
      {},
      (item) => lineQualityService.rankOfItem(item),
    );
    expect(groups[0]!.items[0]!.sourceId).toBe('a');
  });

  it('不传画质读口时行为与批次 B 之前一致（默认恒 0）', () => {
    const a = makeItem({ sourceId: 'a', title: TITLE, year: 2019 });
    const b = makeItem({ sourceId: 'b', title: TITLE, year: 2019 });
    rememberHighQuality(b, 2160);
    const groups = groupSearchResults([a, b], TITLE, () => 'ok', () => 100, () => 'unknown');
    expect(groups[0]!.items.map((i) => i.sourceId)).toEqual(['a', 'b']);
  });
});

describe('组间排序（决策 D1=b：画质在来源数之后）', () => {
  /** 两个同相关度档（都是「包含」）的不同作品，用来单独看来源数与画质谁先说话 */
  const MANY = `${TITLE}假期`;
  const ONE = `${TITLE}正片`;

  it('来源数更多的组仍然在前，即使对面的组有 4K 实测', () => {
    const many = ['a', 'b', 'c'].map((sourceId) => makeItem({ sourceId, title: MANY, year: 2019 }));
    const one = makeItem({ sourceId: 'd', title: ONE, year: 2019 });
    rememberHighQuality(one, 2160);
    const groups = groupSearchResults(
      [...many, one],
      TITLE,
      () => 'ok',
      () => 100,
      () => 'unknown',
      {},
      (item) => lineQualityService.rankOfItem(item),
    );
    expect(groups.map((g) => g.title)).toEqual([MANY, ONE]);
  });

  it('来源数打平时，画质高的那组靠前', () => {
    const sd = makeItem({ sourceId: 'a', title: MANY, year: 2019 });
    const hd = makeItem({ sourceId: 'b', title: ONE, year: 2019 });
    lineQualityService.recordMeasured(sd.sourceId, sd.sourceItemId, '线路一', 480);
    lineQualityService.recordMeasured(hd.sourceId, hd.sourceItemId, '线路一', 2160);
    const groups = groupSearchResults(
      [sd, hd],
      TITLE,
      () => 'ok',
      () => 100,
      () => 'unknown',
      {},
      (item) => lineQualityService.rankOfItem(item),
    );
    expect(groups.map((g) => g.title)).toEqual([ONE, MANY]);
  });
});

describe('线路评分里的画质档', () => {
  const lines = [
    { id: 'L1', name: '电信线路' },
    { id: 'L2', name: '联通线路' },
  ] as unknown as PlayLine[];

  function rank(): string[] {
    return rankLines({
      lines,
      historyEpisodeId: null,
      episodes: [],
      buildKey: (line) => lineKey(SRC, 'si-1', line.name),
    }).map((line) => line.id);
  }

  it('同为 unknown 时，实测 1080 的线路抬到默认位', () => {
    expect(rank()).toEqual(['L1', 'L2']);
    lineQualityService.recordMeasured(SRC, 'si-1', '联通线路', 1080);
    expect(rank()).toEqual(['L2', 'L1']);
  });

  it('源自己声明的 4K 抬不过另一条的实测 1080', () => {
    lineQualityService.recordDeclared(SRC, 'si-1', '电信线路', '4K');
    lineQualityService.recordMeasured(SRC, 'si-1', '联通线路', 1080);
    expect(rank()).toEqual(['L2', 'L1']);
  });

  it('已判死的线路不会被 4K 实测抬回来', () => {
    lineQualityService.recordMeasured(SRC, 'si-1', '联通线路', 2160);
    lineHealthService.recordFail(lineKey(SRC, 'si-1', '联通线路'), 'E_SOURCE_UNAVAILABLE', { immediate: true });
    expect(rank()).toEqual(['L1', 'L2']);
  });
});

describe('来源候选（切换来源弹层）', () => {
  const sources = [
    { id: 'a', name: '源甲', health: 'ok' },
    { id: 'b', name: '源乙', health: 'ok' },
  ] as unknown as Source[];

  function build(items: MediaItem[]) {
    return buildSourceCandidates(items, {
      sources,
      playabilityOf: (mediaId) => playabilityService.statusOf(mediaId),
    });
  }

  it('按画质档排序并带上角标文案', () => {
    const low = makeItem({ sourceId: 'a', title: '庆余年' });
    const high = makeItem({ sourceId: 'b', title: '庆余年 2' });
    lineQualityService.recordMeasured(high.sourceId, high.sourceItemId, '线路一', 2160);
    const candidates = build([low, high]);
    expect(candidates.map((c) => c.sourceId)).toEqual(['b', 'a']);
    expect(candidates[0]!.qualityChip).toEqual({ text: '4K', measured: true });
    expect(candidates[1]!.qualityChip).toBeNull();
  });
});
