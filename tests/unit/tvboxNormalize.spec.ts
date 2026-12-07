import { describe, expect, it } from 'vitest';

import { pickDetailVod, vodIdTail } from '@/sources/site/tvboxNormalize';
import type { TvboxVod } from '@/sources/site/tvboxTypes';

/**
 * P2-7：详情回包的条目挑选（`site` / `spider` 共用）。
 *
 * 真机 12-07 那条样本是本文件的锚点：源把 `$$$` 复合 id 的标题段改花了（`大明王朝1566json搜索`
 * → `大明王朝1566`），P0-3 的字面相等把它判成「条目不一致」并拒绝，用户看到的就是详情页进不去。
 * 其余用例都在钉「不放宽」的那半边——放行只在单条时发生。
 */
const REQUESTED = '大明王朝1566json搜索$$$https://img.example.com/a.webp$$$https://www.wangfeitv.org/voddetail/28687';
const RETURNED = '大明王朝1566$$$https://img.example.com/a.webp$$$https://www.wangfeitv.org/voddetail/28687';

function vod(id: number | string | null, name = '片名'): TvboxVod {
  return { vod_id: id, vod_name: name };
}

describe('vodIdTail', () => {
  it('取最后一段 `$$$` 之后的内容', () => {
    expect(vodIdTail(REQUESTED)).toBe('https://www.wangfeitv.org/voddetail/28687');
  });

  it('非复合 id 退化成整串', () => {
    expect(vodIdTail('102')).toBe('102');
    expect(vodIdTail('  tt-1  ')).toBe('tt-1');
  });

  it('空值不报错', () => {
    expect(vodIdTail('')).toBe('');
    expect(vodIdTail(undefined as unknown as string)).toBe('');
  });
});

describe('pickDetailVod', () => {
  it('字面相等优先放行', () => {
    const list = [vod(REQUESTED), vod(RETURNED)];
    expect(pickDetailVod(list, REQUESTED)).toEqual({ vod: list[0], by: 'exact' });
  });

  it('单条且标题段被源改花时按尾段放行（真机样本）', () => {
    const list = [vod(RETURNED, '大明王朝1566')];
    const result = pickDetailVod(list, REQUESTED);
    expect(result.by).toBe('tail');
    expect(result.vod).toBe(list[0]);
  });

  it('多条回包即便有尾段相同的也不放行', () => {
    // 挑一条尾段相同的等于把「哪条是用户要的」交给猜测，P0-3 的拒绝理由还在
    const list = [vod(RETURNED), vod('别的$$$https://other.example.com/voddetail/1')];
    expect(pickDetailVod(list, REQUESTED)).toEqual({ vod: null, by: 'mismatch' });
  });

  it('单条但尾段不同 → 仍然拒绝', () => {
    expect(pickDetailVod([vod('大明王朝1566$$$https://www.wangfeitv.org/voddetail/999')], REQUESTED)).toEqual({
      vod: null,
      by: 'mismatch',
    });
  });

  it('纯数字 id 对不上时不放宽（没有 `$$$` 就没有第二套判据）', () => {
    expect(pickDetailVod([vod(101)], '102')).toEqual({ vod: null, by: 'mismatch' });
  });

  it('单条且完全没有 id 时按既有兜底放行', () => {
    const list = [vod(null, '无名')];
    expect(pickDetailVod(list, '102')).toEqual({ vod: list[0], by: 'no_id' });
  });

  it('空列表判不一致（调用方据此报错，不是拿到 undefined）', () => {
    expect(pickDetailVod([], '102')).toEqual({ vod: null, by: 'mismatch' });
  });
});
