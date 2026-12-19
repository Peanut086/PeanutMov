/**
 * 台词搜索的匹配口径（X6）
 *
 * 钉四件事：
 * 1. **分词是 AND**（与 X2 弹幕屏蔽词同一口径）：记不全整句时用两个词，别要求用户记准；
 * 2. **高亮下标要能用**：区间在界面显示的那句上量，切片即所得——cue 自带行首空白也不能错位；
 * 3. **跳转落点是 cue 的原样开始时刻**：验收口径「偏差 ≤1s」，取整反而会白吃 0.5s；
 * 4. **高亮就是命中的词**：区间落在界面显示的那句原文上，重叠相邻自动并格，单条最多六处。
 */
import { describe, expect, it } from 'vitest';

import {
  LINE_SEARCH_LIMIT,
  lineJumpSec,
  lineQueryTerms,
  searchSubtitleLines,
} from '@/player/subtitleSearch';
import type { ParsedCue } from '@/player/SrtConverter';

function cue(startSec: number, endSec: number, text: string): ParsedCue {
  return { startSec, endSec, text };
}

const SCRIPT: ParsedCue[] = [
  cue(0, 3, '差不多，少一帧都会看出去'),
  cue(4.2, 7.8, '说好的是一辈子，少一年，一个月，一天，一个时辰，都不算是一辈子。'),
  cue(9, 12, '不行，得自己来。'),
  cue(13, 16, 'From now on, it is my own stage.'),
  cue(20, 24, '不疯魔不成活'),
];

/** 把命中区间还原成文字，看高亮到底盖住了什么 */
function highlighted(text: string, ranges: Array<[number, number]>): string[] {
  return ranges.map(([from, to]) => text.slice(from, to));
}

describe('lineQueryTerms 分词', () => {
  it('空白切词、转小写、剥掉句读', () => {
    expect(lineQueryTerms('  不疯魔  不成活 ')).toEqual(['不疯魔', '不成活']);
    expect(lineQueryTerms('Now,  ON!')).toEqual(['now', 'on']);
  });

  it('空查询与只有标点都不算一次有效搜索', () => {
    expect(lineQueryTerms('')).toEqual([]);
    expect(lineQueryTerms('   ')).toEqual([]);
    expect(lineQueryTerms('，。 ！')).toEqual([]);
  });
});

describe('searchSubtitleLines 匹配', () => {
  it('空查询不返回任何命中，也不说被截断', () => {
    expect(searchSubtitleLines(SCRIPT, '')).toEqual({ hits: [], total: 0, truncated: false });
    expect(searchSubtitleLines([], '不疯魔')).toEqual({ hits: [], total: 0, truncated: false });
  });

  it('命中按时间先后，一条 cue 只出现一次', () => {
    const r = searchSubtitleLines(SCRIPT, '不');
    expect(r.hits.map((h) => h.startSec)).toEqual([0, 4.2, 9, 20]);
    expect(r.hits.map((h) => h.index)).toEqual([0, 1, 2, 4]);
    expect(r.total).toBe(4);
    expect(r.truncated).toBe(false);
  });

  it('忽略大小写', () => {
    const r = searchSubtitleLines(SCRIPT, 'MY OWN');
    expect(r.hits).toHaveLength(1);
    expect(r.hits[0].startSec).toBe(13);
  });

  it('分词是「逐词都要命中」，不是任一词', () => {
    expect(searchSubtitleLines(SCRIPT, '不疯魔 不成活').total).toBe(1);
    // 「一辈子」与「不行」分处两条，任何一条都不含全部词
    expect(searchSubtitleLines(SCRIPT, '一辈子 不行').total).toBe(0);
  });

  it('句读不算检索词：带标点搜同样的话', () => {
    expect(searchSubtitleLines(SCRIPT, 'now on').total).toBe(1);
    expect(searchSubtitleLines(SCRIPT, 'Now, on!').total).toBe(1);
  });

  it('没有文本或起点无效的 cue 直接跳过', () => {
    const messy: ParsedCue[] = [
      cue(Number.NaN, 1, '不疯魔'),
      cue(2, 3, '   '),
      cue(4, 5, ''),
      cue(6, 7, '不疯魔不成活'),
    ];
    const r = searchSubtitleLines(messy, '不疯魔');
    expect(r.hits).toHaveLength(1);
    expect(r.hits[0].index).toBe(3);
  });

  it('超出上限只截列表，总数照实说', () => {
    const many = Array.from({ length: LINE_SEARCH_LIMIT + 7 }, (_, i) =>
      cue(i, i + 1, `第 ${i} 句 一样`),
    );
    const r = searchSubtitleLines(many, '一样');
    expect(r.hits).toHaveLength(LINE_SEARCH_LIMIT);
    expect(r.total).toBe(LINE_SEARCH_LIMIT + 7);
    expect(r.truncated).toBe(true);
    // 自定义上限同样只管列表
    const capped = searchSubtitleLines(many, '一样', 3);
    expect(capped.hits).toHaveLength(3);
    expect(capped.total).toBe(LINE_SEARCH_LIMIT + 7);
  });

  it('标出来的每个区间都真等于命中的词', () => {
    const r = searchSubtitleLines([cue(1, 2, '说好的是一辈子，少一年，一个月')], '一辈子 一年');
    const hit = r.hits[0];
    expect(hit.text).toBe('说好的是一辈子，少一年，一个月');
    expect(highlighted(hit.text, hit.ranges)).toEqual(['一辈子', '一年']);
  });

  it('单条最多标六处：搜高频字也不至于把整行涂满', () => {
    const r = searchSubtitleLines([cue(1, 2, '一、一、一、一、一、一、一、一')], '一');
    const hit = r.hits[0];
    expect(hit.ranges).toHaveLength(6);
    expect(highlighted(hit.text, hit.ranges)).toEqual(['一', '一', '一', '一', '一', '一']);
  });
});

describe('searchSubtitleLines 的高亮下标', () => {
  it('区间落在界面显示的那句上：cue 带行首空白也不错位', () => {
    const r = searchSubtitleLines([cue(1, 2, '   不疯魔不成活  ')], '疯魔');
    const hit = r.hits[0];
    expect(hit.text).toBe('不疯魔不成活');
    expect(highlighted(hit.text, hit.ranges)).toEqual(['疯魔']);
  });

  it('重叠或相邻的区间会并成一格，不画两遍', () => {
    const r = searchSubtitleLines([cue(1, 2, 'abab')], 'ab a b');
    const hit = r.hits[0];
    expect(hit.ranges).toEqual([[0, 4]]);
    expect(highlighted(hit.text, hit.ranges)).toEqual(['abab']);
  });
});

describe('lineJumpSec 落点', () => {
  it('就是这条 cue 的开始时刻，一位小数都不动', () => {
    const r = searchSubtitleLines(SCRIPT, '说好的');
    expect(lineJumpSec(r.hits[0])).toBe(4.2);
    expect(lineJumpSec(r.hits[0])).toBe(r.hits[0].startSec);
  });
});
