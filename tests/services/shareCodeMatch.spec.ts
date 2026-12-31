import { describe, expect, it } from 'vitest';
import type { MediaItem, SearchResultGroup } from '@/types';
import { resolveShareCodeMatch } from '@/services/shareCodeMatch';

function item(title: string, year: number | null, id = `s:${title}:${year ?? 'unknown'}`): MediaItem {
  return {
    id,
    sourceId: 's',
    sourceItemId: id,
    title,
    year,
  } as MediaItem;
}

function group(title: string, year: number | null, items: MediaItem[], key = `${title}:${year}`): SearchResultGroup {
  return { key, root: title, title, year, items };
}

describe('shareCodeMatch · 口令作品匹配', () => {
  it('唯一片名和年份匹配：直接播放对应条目', () => {
    const target = item('三体', 2019, 's:target');
    const result = resolveShareCodeMatch(
      { title: '三体', year: 2019 },
      [group('三体', 2019, [target])],
    );
    expect(result).toMatchObject({ kind: 'play', item: target });
  });

  it('同名不同年份且口令没带年份：让用户选择', () => {
    const old = item('三体', 2008);
    const remake = item('三体', 2019);
    const result = resolveShareCodeMatch(
      { title: '三体', year: null },
      [group('三体', 2008, [old]), group('三体', 2019, [remake])],
    );
    expect(result.kind).toBe('choose');
    if (result.kind === 'choose') {
      expect(result.choices.map((choice) => choice.year)).toEqual([2008, 2019]);
    }
  });

  it('口令带年份时只自动选年份吻合的候选', () => {
    const old = item('三体', 2008);
    const remake = item('三体', 2019);
    const result = resolveShareCodeMatch(
      { title: '三体', year: 2019 },
      [group('三体', 2008, [old]), group('三体', 2019, [remake])],
    );
    expect(result).toMatchObject({ kind: 'play', item: remake });
  });

  it('只有年份冲突的候选：不自动播放，交给用户确认', () => {
    const remake = item('三体', 2019);
    const result = resolveShareCodeMatch(
      { title: '三体', year: 2008 },
      [group('三体', 2019, [remake])],
    );
    expect(result.kind).toBe('choose');
  });

  it('组内缺年份的条目不能被当作年份匹配的证据', () => {
    const unknown = item('三体', null, 's:unknown');
    const exact = item('三体', 2019, 's:exact');
    const result = resolveShareCodeMatch(
      { title: '三体', year: 2019 },
      [group('三体', 2019, [unknown, exact])],
    );
    expect(result).toMatchObject({ kind: 'play', item: exact });
  });

  it('同名异季：带季号才自动选对应季，不带季号则让用户选择', () => {
    const season1 = item('三体 第一季', 2019, 's:s1');
    const season2 = item('三体 第二季', 2019, 's:s2');
    const groups = [group('三体 第一季', 2019, [season1]), group('三体 第二季', 2019, [season2])];
    expect(resolveShareCodeMatch({ title: '三体 第二季', year: 2019 }, groups)).toMatchObject({
      kind: 'play',
      item: season2,
    });
    expect(resolveShareCodeMatch({ title: '三体', year: 2019 }, groups).kind).toBe('choose');
  });

  it('预告片 / 续集编号不能被当成同一部作品', () => {
    expect(
      resolveShareCodeMatch({ title: '三体', year: 2019 }, [
        group('三体 预告片', 2019, [item('三体 预告片', 2019)]),
      ]).kind,
    ).toBe('none');
    expect(
      resolveShareCodeMatch({ title: '流浪地球2', year: 2023 }, [
        group('流浪地球', 2019, [item('流浪地球', 2019)]),
      ]).kind,
    ).toBe('none');
  });

  it('同一作品多个来源但身份一致：直接选组内首个来源', () => {
    const first = item('三体', 2019, 's:first');
    const second = item('三体', 2019, 's:second');
    const result = resolveShareCodeMatch(
      { title: '三体', year: 2019 },
      [group('三体', 2019, [first, second])],
    );
    expect(result).toMatchObject({ kind: 'play', item: first });
  });
});
