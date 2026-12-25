/**
 * 线路画质记忆单测（搜索画质优先批次 A）
 *
 * 覆盖四条口径：
 * - 高度分档与引擎档位文案的读回（阈值与版本侦探一致）；
 * - 声明档必打折、实测档不衰减（TTL 只作用在声明档）；
 * - 汇总只增不减 + LRU 按 media 整组摘除（不留「有线路无汇总」的半条记录）；
 * - 落盘形状能被防御式读回（老形状/手改数据不炸）。
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { KV_KEY_LINE_QUALITY } from '@/db/kvKeys';
import {
  declaredSortRank,
  heightOfQualityLabel,
  lineQualityService,
  rankOfHeight,
} from '@/services/lineQualityService';
import type { MediaItem } from '@/types';
import type { LineQualityStore } from '@/services/lineQualityService';

import { readKv, resetAll } from './helpers';

const SRC = 'src-a';
const ITEM = 'quark-123';

function itemOf(overrides: Partial<MediaItem> = {}): MediaItem {
  return {
    id: 'm1',
    sourceId: SRC,
    sourceItemId: ITEM,
    title: '庆余年',
    year: 2019,
    tags: [],
    ...overrides,
  } as MediaItem;
}

/** 合批窗口一次性交清，断言不等时间 */
async function settled(): Promise<void> {
  await lineQualityService.flush();
}

beforeEach(async () => {
  await resetAll();
  lineQualityService.__reset();
});

describe('档位换算', () => {
  it('高度分档与版本侦探同一阈值', () => {
    expect(rankOfHeight(null)).toBe(0);
    expect(rankOfHeight(0)).toBe(0);
    expect(rankOfHeight(480)).toBe(1);
    expect(rankOfHeight(720)).toBe(2);
    expect(rankOfHeight(1080)).toBe(3);
    expect(rankOfHeight(2160)).toBe(4);
  });

  it('引擎档位文案读回高度，读不出不猜', () => {
    expect(heightOfQualityLabel('1080p')).toBe(1080);
    expect(heightOfQualityLabel('720P')).toBe(720);
    expect(heightOfQualityLabel('4K')).toBe(4000);
    expect(heightOfQualityLabel('蓝光原盘')).toBeNull();
    expect(heightOfQualityLabel(null)).toBeNull();
  });
});

describe('声明档必打折', () => {
  it('4K 记 3 档、1080 记 2 档，读不出档位记 0', () => {
    expect(declaredSortRank('庆余年 4K')).toBe(3);
    expect(declaredSortRank('庆余年 1080P 蓝光')).toBe(2);
    expect(declaredSortRank('庆余年')).toBe(0);
  });

  it('高档先扫：「4K 蓝光」按 4K 打折而不是按蓝光', () => {
    expect(declaredSortRank('庆余年 4K 蓝光')).toBe(3);
  });

  it('标题声明参与条目排序但不落库（不挤掉实测记录）', () => {
    const item = itemOf({ title: '庆余年 1080P' });
    expect(lineQualityService.rankOfItem(item)).toBe(2);
    expect(lineQualityService.mediaCount).toBe(0);
    expect(lineQualityService.chipOf(item)?.text).toBe('1080·宣称');
    expect(lineQualityService.chipOf(item)?.measured).toBe(false);
  });

  it('无证据的条目不画角标，不写「未知」占位', () => {
    expect(lineQualityService.chipOf(itemOf())).toBeNull();
  });
});

describe('实测档与汇总', () => {
  it('同一条线路取见过最高的那档，低档不覆盖', () => {
    lineQualityService.recordMeasured(SRC, ITEM, '线路1', 1080);
    lineQualityService.recordMeasured(SRC, ITEM, '线路1', 720);
    expect(lineQualityService.rankOfLine(SRC, ITEM, '线路1')).toBe(3);
  });

  it('汇总取各线路最大档，实测标记一旦为真不再回落', () => {
    lineQualityService.recordDeclared(SRC, ITEM, '线路1', '高清');
    expect(lineQualityService.viewOf(SRC, ITEM)?.measured).toBe(false);
    lineQualityService.recordMeasured(SRC, ITEM, '线路2', 2160);
    const view = lineQualityService.viewOf(SRC, ITEM);
    expect(view?.rank).toBe(4);
    expect(view?.height).toBe(2160);
    expect(view?.measured).toBe(true);
  });

  it('角标：实测写实值，线路级读回同一条证据', () => {
    lineQualityService.recordMeasured(SRC, ITEM, '线路1', 2160);
    expect(lineQualityService.chipOfLine(SRC, ITEM, '线路1')).toEqual({ text: '4K', measured: true });
    expect(lineQualityService.chipOfLine(SRC, ITEM, '没探过的线路')).toBeNull();
    lineQualityService.recordDeclared(SRC, ITEM, '线路3', '蓝光');
    expect(lineQualityService.chipOfLine(SRC, ITEM, '线路3')?.measured).toBe(false);
  });

  it('高度为 0 的实测不算证据（引擎没报出来不等于标清）', () => {
    lineQualityService.recordMeasured(SRC, ITEM, '线路1', 0);
    expect(lineQualityService.rankOfLine(SRC, ITEM, '线路1')).toBe(0);
    expect(lineQualityService.viewOf(SRC, ITEM)).toBeNull();
  });

  it('详情页整批登记只扫线路名与 quality 字段，零请求', () => {
    const item = itemOf();
    lineQualityService.recordFromLines(item, [
      { id: 'l0', name: '蓝光线', quality: null },
      { id: 'l1', name: '线路 2', quality: '1080P' },
      { id: 'l2', name: '普通线路', quality: null },
    ] as never);
    expect(lineQualityService.rankOfLine(SRC, ITEM, '蓝光线')).toBe(2);
    expect(lineQualityService.rankOfLine(SRC, ITEM, '线路 2')).toBe(2);
    expect(lineQualityService.rankOfLine(SRC, ITEM, '普通线路')).toBe(0);
  });
});

describe('组级角标（搜索结果行徽）', () => {
  it('首位没证据但组里有实测：行徽画那一条，不留空白', () => {
    const plain = itemOf({ id: 'm-plain', sourceId: 'src-plain', sourceItemId: 'sid-plain' });
    const proven = itemOf({ id: 'm-proven', sourceId: 'src-b', sourceItemId: 'sid-b' });
    lineQualityService.recordMeasured('src-b', 'sid-b', '线路1', 1080);

    expect(lineQualityService.chipOf(plain)).toBeNull();
    expect(lineQualityService.chipOfGroup([plain, proven])).toEqual({ text: '1080P', measured: true });
  });

  it('取组内最高档，与条目先后无关', () => {
    const hd = itemOf({ id: 'm-hd', sourceId: 'src-hd', sourceItemId: 'sid-hd' });
    const sd = itemOf({ id: 'm-sd', sourceId: 'src-sd', sourceItemId: 'sid-sd' });
    lineQualityService.recordMeasured('src-hd', 'sid-hd', '线路1', 1080);
    lineQualityService.recordMeasured('src-sd', 'sid-sd', '线路1', 720);

    expect(lineQualityService.chipOfGroup([hd, sd])?.text).toBe('1080P');
    expect(lineQualityService.chipOfGroup([sd, hd])?.text).toBe('1080P');
  });

  it('同档时实测压过宣称（源吹的 1080 盖不住真测出的 720）', () => {
    const declared = itemOf({ id: 'm-dec', sourceId: 'src-dec', sourceItemId: 'sid-dec', tags: ['1080P'] });
    const measured = itemOf({ id: 'm-mea', sourceId: 'src-mea', sourceItemId: 'sid-mea' });
    lineQualityService.recordMeasured('src-mea', 'sid-mea', '线路1', 720);

    const chip = lineQualityService.chipOfGroup([declared, measured]);
    expect(chip).toEqual({ text: '720P', measured: true });
  });

  it('整组没证据返回 null，不画「未知」占位', () => {
    const a = itemOf({ id: 'm-a', sourceId: 'src-a1', sourceItemId: 'sid-a1' });
    const b = itemOf({ id: 'm-b', sourceId: 'src-b1', sourceItemId: 'sid-b1' });
    expect(lineQualityService.chipOfGroup([a, b])).toBeNull();
    expect(lineQualityService.chipOfGroup([])).toBeNull();
  });
});

describe('过期与失效', () => {
  it('声明档过 24h 不再当证据，实测档不受 TTL 影响', async () => {
    const { kvRepo } = await import('@/db/repositories/kvRepo');
    const stale = Date.now() - 25 * 60 * 60 * 1000;
    await kvRepo.set(KV_KEY_LINE_QUALITY, {
      lines: {
        [`${SRC}|${ITEM}|吹牛线`]: { height: null, declaredRank: 3, declaredLabel: '4K', updatedAt: stale },
        [`${SRC}|${ITEM}|实测线`]: { height: 1080, declaredRank: 0, declaredLabel: null, updatedAt: stale },
      },
      media: {
        [`${SRC}|${ITEM}`]: { rank: 3, height: null, measured: false, declaredLabel: '4K', updatedAt: stale },
      },
    } as unknown as LineQualityStore);
    lineQualityService.__reset();
    await lineQualityService.init();
    expect(lineQualityService.rankOfLine(SRC, ITEM, '吹牛线')).toBe(0);
    expect(lineQualityService.rankOfLine(SRC, ITEM, '实测线')).toBe(3);
    // 全声明的汇总过期后不给读数：不拿昨天的文案冒充今天的证据
    expect(lineQualityService.viewOf(SRC, ITEM)).toBeNull();
  });

  it('单条 media 失效只摘这一组，别的条目不受影响', () => {
    lineQualityService.recordMeasured(SRC, ITEM, '线路1', 1080);
    lineQualityService.recordMeasured(SRC, 'other-item', '线路1', 2160);
    lineQualityService.invalidate(SRC, ITEM);
    expect(lineQualityService.viewOf(SRC, ITEM)).toBeNull();
    expect(lineQualityService.rankOfLine(SRC, ITEM, '线路1')).toBe(0);
    expect(lineQualityService.viewOf(SRC, 'other-item')?.rank).toBe(4);
  });
});

describe('落盘与读回', () => {
  it('批量 flush 写一个 kv 键，重启后读回同一份证据', async () => {
    lineQualityService.recordMeasured(SRC, ITEM, '线路1', 2160);
    await settled();
    const stored = await readKv<LineQualityStore>(KV_KEY_LINE_QUALITY);
    expect(Object.keys(stored?.lines ?? {})).toEqual([`${SRC}|${ITEM}|线路1`]);
    expect(stored?.media[`${SRC}|${ITEM}`]?.rank).toBe(4);

    lineQualityService.__reset();
    expect(lineQualityService.viewOf(SRC, ITEM)).toBeNull();
    await lineQualityService.init();
    expect(lineQualityService.viewOf(SRC, ITEM)?.height).toBe(2160);
    expect(lineQualityService.rankOfLine(SRC, ITEM, '线路1')).toBe(4);
  });

  it('脏数据（老形状/手改）只丢认不出的行，不炸启动', async () => {
    const { kvRepo } = await import('@/db/repositories/kvRepo');
    await kvRepo.set(KV_KEY_LINE_QUALITY, {
      lines: {
        [`${SRC}|${ITEM}|线路1`]: { height: 1080, declaredRank: 0, declaredLabel: null, updatedAt: Date.now() },
        [`${SRC}|${ITEM}|线路2`]: { height: '一千零八十' },
        bad: null,
      },
      media: {
        [`${SRC}|${ITEM}`]: { rank: 3, height: 1080, measured: true, declaredLabel: null, updatedAt: Date.now() },
        [`${SRC}|x`]: { rank: 99 },
      },
    } as unknown as LineQualityStore);
    lineQualityService.__reset();
    await lineQualityService.init();
    expect(lineQualityService.rankOfLine(SRC, ITEM, '线路1')).toBe(3);
    expect(lineQualityService.viewOf(SRC, ITEM)?.rank).toBe(3);
    expect(lineQualityService.viewOf(SRC, 'x')).toBeNull();
  });

  it('clear 连落盘一起摘掉', async () => {
    lineQualityService.recordMeasured(SRC, ITEM, '线路1', 1080);
    await settled();
    expect(await readKv<LineQualityStore>(KV_KEY_LINE_QUALITY)).toBeTruthy();
    await lineQualityService.clear();
    expect(await readKv<LineQualityStore>(KV_KEY_LINE_QUALITY)).toBeFalsy();
    expect(lineQualityService.viewOf(SRC, ITEM)).toBeNull();
  });
});

describe('LRU 上限', () => {
  it('超过 500 个 media 时整组摘除最久没动的（线路行不留残骸）', () => {
    for (let i = 0; i < 505; i++) {
      lineQualityService.recordMeasured(SRC, `item-${i}`, '线路1', 1080);
    }
    expect(lineQualityService.mediaCount).toBe(500);
    expect(lineQualityService.viewOf(SRC, 'item-0')).toBeNull();
    expect(lineQualityService.rankOfLine(SRC, 'item-0', '线路1')).toBe(0);
    expect(lineQualityService.viewOf(SRC, 'item-504')?.rank).toBe(3);
  });
});
