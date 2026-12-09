/**
 * `LruMap` 的淘汰语义（HM-03B 批次 A）
 *
 * 这份容器要替四份会话缓存兜住「只增不减」，所以钉的不是「能不能存」，而是三件会直接
 * 决定内存上界的事：淘汰序（`get` 算不算用过）、两条上限谁先到、单条就把字节上限撑爆时
 * 怎么办。最后一件最容易写错——留着它，上限就只是个装饰。
 */
import { describe, expect, it } from 'vitest';

import { LruMap, estimateJsonBytes } from '@/shared/lruMap';

describe('LruMap 条数上限', () => {
  it('写超上限后从队首淘汰，size 恒不超过上限', () => {
    const cache = new LruMap<string, number>({ maxEntries: 3 });
    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('c', 3);
    cache.set('d', 4);
    expect(cache.size).toBe(3);
    expect(cache.has('a')).toBe(false);
    expect(cache.get('d')).toBe(4);
  });

  it('get 命中算「用过」：被读过的那条最后才出去', () => {
    const cache = new LruMap<string, number>({ maxEntries: 3 });
    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('c', 3);
    expect(cache.get('a')).toBe(1);
    cache.set('d', 4);
    expect(cache.has('b')).toBe(false);
    expect(cache.has('a')).toBe(true);
  });

  it('has 不改变淘汰序：看一眼不该把老数据顶成新数据', () => {
    const cache = new LruMap<string, number>({ maxEntries: 2 });
    cache.set('a', 1);
    cache.set('b', 2);
    expect(cache.has('a')).toBe(true);
    cache.set('c', 3);
    expect(cache.has('a')).toBe(false);
  });

  it('同键改写不涨条数，且按新值重算字节', () => {
    const cache = new LruMap<string, number[]>({
      maxEntries: 2,
      maxBytes: 100,
      sizeOf: (v) => v.length,
    });
    cache.set('a', new Array(20).fill(0));
    cache.set('b', new Array(10).fill(0));
    expect(cache.bytes).toBe(30);
    cache.set('a', new Array(5).fill(0));
    expect(cache.size).toBe(2);
    expect(cache.bytes).toBe(15);
  });

  it('上限传 0 / 负数 / 非有限值一律钳到 1，不允许关掉上限', () => {
    for (const cap of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const cache = new LruMap<string, number>({ maxEntries: cap });
      cache.set('a', 1);
      cache.set('b', 2);
      expect(cache.size).toBe(1);
      expect(cache.entryCapOf).toBe(1);
    }
  });
});

describe('LruMap 字节上限', () => {
  it('条数没超但字节超了照样淘汰（条数挡不住一条大缓冲）', () => {
    const cache = new LruMap<string, number[]>({
      maxEntries: 10,
      maxBytes: 50,
      sizeOf: (v) => v.length,
    });
    cache.set('a', new Array(30).fill(0));
    cache.set('b', new Array(30).fill(0));
    expect(cache.size).toBe(1);
    expect(cache.bytes).toBeLessThanOrEqual(50);
    expect(cache.has('a')).toBe(false);
  });

  it('单条估值就超上限：写进去立刻被自己挤出去，不留装饰品', () => {
    const cache = new LruMap<string, number[]>({
      maxEntries: 10,
      maxBytes: 10,
      sizeOf: (v) => v.length,
    });
    cache.set('big', new Array(100).fill(0));
    expect(cache.size).toBe(0);
    expect(cache.bytes).toBe(0);
  });

  it('没配 sizeOf 时字节上限形同不传：不记账也不误删', () => {
    const cache = new LruMap<string, number>({ maxEntries: 2, maxBytes: 1 });
    cache.set('a', 1);
    cache.set('b', 2);
    expect(cache.size).toBe(2);
  });

  it('sizeOf 同时拿到值与键：按键算账的调用点不必再自己维护一份', () => {
    const seen: Array<[string, number[]]> = [];
    const cache = new LruMap<string, number[]>({
      maxEntries: 2,
      sizeOf: (value, key) => {
        seen.push([key, value]);
        return value.length;
      },
    });
    cache.set('a', [1, 2]);
    expect(seen).toEqual([['a', [1, 2]]]);
  });

  it('sizeOf 抛错或给出脏数值都记 0，且不把异常抛回调用方', () => {
    const boom = new LruMap<string, unknown>({ maxEntries: 2, sizeOf: () => {
      throw new Error('估值不该把读路径带崩');
    } });
    expect(() => boom.set('a', {})).not.toThrow();
    expect(boom.bytes).toBe(0);

    const dirty = new LruMap<string, number>({ maxEntries: 2, maxBytes: 100, sizeOf: () => Number.NaN });
    dirty.set('a', 1);
    expect(dirty.bytes).toBe(0);
    expect(dirty.size).toBe(1);
  });
});

describe('LruMap 摘除与清空', () => {
  it('deleteWhere 只摘命中的键并返回条数、同步扣减字节', () => {
    const cache = new LruMap<string, number[]>({ maxEntries: 10, sizeOf: (v) => v.length });
    cache.set('m1|l1|e1', new Array(4).fill(0));
    cache.set('m1|l2|e1', new Array(6).fill(0));
    cache.set('m2|l1|e1', new Array(5).fill(0));
    expect(cache.bytes).toBe(15);
    const removed = cache.deleteWhere((key) => key.startsWith('m1|'));
    expect(removed).toBe(2);
    expect(cache.size).toBe(1);
    expect(cache.bytes).toBe(5);
  });

  it('clear 把条数与字节一起归零', () => {
    const cache = new LruMap<string, number[]>({ maxEntries: 10, sizeOf: (v) => v.length });
    cache.set('a', new Array(9).fill(0));
    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.bytes).toBe(0);
  });

  it('delete 不存在的键返回 false 且不动账', () => {
    const cache = new LruMap<string, number>({ maxEntries: 2, sizeOf: () => 3 });
    cache.set('a', 1);
    expect(cache.delete('nope')).toBe(false);
    expect(cache.bytes).toBe(3);
  });
});

describe('LruMap 淘汰计数与改水位', () => {
  it('evictions 只数被上限挤出去的条数，读写自身不计数', () => {
    const cache = new LruMap<string, number>({ maxEntries: 2 });
    expect(cache.evictions).toBe(0);
    cache.set('a', 1);
    cache.get('a');
    cache.has('a');
    cache.delete('a');
    expect(cache.evictions).toBe(0);
    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('c', 3);
    expect(cache.evictions).toBe(1);
  });

  it('字节上限挤掉的同样计数（单条自挤也是淘汰，不是没写进去）', () => {
    const cache = new LruMap<string, number[]>({
      maxEntries: 10,
      maxBytes: 10,
      sizeOf: (v) => v.length,
    });
    cache.set('big', new Array(100).fill(0));
    expect(cache.size).toBe(0);
    expect(cache.evictions).toBe(1);
  });

  it('setCaps 收紧条数上限：超出部分立即出去，水位与条数同步', () => {
    const cache = new LruMap<string, number>({ maxEntries: 5 });
    for (const key of ['a', 'b', 'c', 'd', 'e']) cache.set(key, 1);
    expect(cache.evictions).toBe(0);
    cache.setCaps({ maxEntries: 2 });
    expect(cache.entryCapOf).toBe(2);
    expect(cache.size).toBe(2);
    expect(cache.evictions).toBe(3);
    expect(cache.has('e')).toBe(true);
    expect(cache.has('a')).toBe(false);
  });

  it('setCaps 放宽上限不清空在用的数据：改档不该把翻页缓冲扔掉', () => {
    const cache = new LruMap<string, number>({ maxEntries: 2 });
    cache.set('a', 1);
    cache.set('b', 2);
    cache.setCaps({ maxEntries: 4 });
    cache.set('c', 3);
    cache.set('d', 4);
    expect(cache.size).toBe(4);
    expect(cache.entryCapOf).toBe(4);
    // 放宽水位不该顺手淘汰任何一条：计数为 0 才是「只动水位」的证据
    expect(cache.evictions).toBe(0);
  });

  it('setCaps 未传的项保持原水位（聚合缓冲只调键数时不该顺手关掉字节上限）', () => {
    const cache = new LruMap<string, number[]>({
      maxEntries: 3,
      maxBytes: 100,
      sizeOf: (v) => v.length,
    });
    cache.setCaps({ maxEntries: 9 });
    expect(cache.entryCapOf).toBe(9);
    expect(cache.byteCapOf).toBe(100);
    cache.setCaps({});
    expect(cache.entryCapOf).toBe(9);
    expect(cache.byteCapOf).toBe(100);
  });

  it('setCaps 与构造同口径钳制脏值：允许退化不允许关掉上限', () => {
    const cache = new LruMap<string, number>({ maxEntries: 4 });
    for (const cap of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      cache.setCaps({ maxEntries: cap });
      expect(cache.entryCapOf).toBe(1);
    }
    cache.setCaps({ maxBytes: -3 });
    expect(cache.byteCapOf).toBe(0);
  });

  it('setCaps 收紧字节上限也会立即淘汰', () => {
    const cache = new LruMap<string, number[]>({
      maxEntries: 10,
      maxBytes: 100,
      sizeOf: (v) => v.length,
    });
    cache.set('a', new Array(40).fill(0));
    cache.set('b', new Array(40).fill(0));
    expect(cache.bytes).toBe(80);
    cache.setCaps({ maxBytes: 50 });
    expect(cache.byteCapOf).toBe(50);
    expect(cache.bytes).toBeLessThanOrEqual(50);
    expect(cache.has('a')).toBe(false);
    expect(cache.evictions).toBe(1);
  });

  it('淘汰计数是累计值，clear 不清零（收口后设置页仍看得见历史淘汰量）', () => {
    const cache = new LruMap<string, number>({ maxEntries: 1 });
    cache.set('a', 1);
    cache.set('b', 2);
    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.evictions).toBe(1);
  });
});

describe('estimateJsonBytes', () => {
  it('按 UTF-16 码元数 ×2 估：一个中文与一个字母同样计两字节', () => {
    // '["ab"]' 与 '["士兵"]' 都是 6 个码元 → 12
    expect(estimateJsonBytes(['ab'])).toBe(12);
    expect(estimateJsonBytes(['士兵'])).toBe(12);
  });

  it('不可序列化的顶层值记 0，不抛', () => {
    expect(estimateJsonBytes(undefined)).toBe(0);
    expect(estimateJsonBytes(() => 1)).toBe(0);
  });
});
