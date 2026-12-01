/**
 * 线路系统性偏置学习（P2 · kv `skipbias:<作品键>|<线路键>`）
 *
 * 学错一次会让整条线路的跳片头都偏，所以这一层的价值全在"克制"：
 * 1. 样本不足不动手（一次巧合不该改全局行为）；
 * 2. 只用中位数，单点手滑带不偏整条线路；
 * 3. 采集口径要收得紧（0 秒、超 5 分钟的"修正"根本不是偏置）；
 * 4. 学歪了一键就能清掉，不必重装 App。
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { kvRepo } from '@/db/repositories/kvRepo';
import {
  MAX_BIAS_ABS_SEC,
  MAX_BIAS_SAMPLES,
  MIN_BIAS_SAMPLES,
  biasFromSamples,
  biasKeyOf,
  biasOf,
  clearBias,
  listBias,
  medianOf,
  pushSample,
  recordBiasSample,
} from '@/services/skipBias';
import { KV_KEY_SKIPBIAS_PREFIX } from '@/shared/constants';

import { readKv, resetAll } from './helpers';

const SHOW = 's:破刃之剑#2';
const LINE = 'src1|item-a|资源线路A';

beforeEach(async () => {
  await resetAll();
});

describe('skipBias · 采集口径', () => {
  it('键带作品与线路两层：换作品或换线路都不该串用另一条的经验', () => {
    expect(biasKeyOf(SHOW, LINE)).toBe(`${KV_KEY_SKIPBIAS_PREFIX}${SHOW}|${LINE}`);
    expect(biasKeyOf(SHOW, 'src1|item-a|备用线')).not.toBe(biasKeyOf(SHOW, LINE));
    expect(biasKeyOf('s:别的剧#1', LINE)).not.toBe(biasKeyOf(SHOW, LINE));
  });

  it('0 秒、非有限、超 ±5 分钟的修正不采集', () => {
    expect(pushSample([], 0)).toBeNull();
    expect(pushSample([], Number.NaN)).toBeNull();
    expect(pushSample([], Number.POSITIVE_INFINITY)).toBeNull();
    expect(pushSample([], MAX_BIAS_ABS_SEC + 1)).toBeNull();
    expect(pushSample([], -MAX_BIAS_ABS_SEC - 1)).toBeNull();
    expect(pushSample([10], MAX_BIAS_ABS_SEC)).toEqual([10, MAX_BIAS_ABS_SEC]);
  });

  it('样本滚动截断：一行 kv 不会无限膨胀', () => {
    let samples: number[] = [];
    for (let i = 1; i <= MAX_BIAS_SAMPLES + 5; i += 1) samples = pushSample(samples, i)!;
    expect(samples).toHaveLength(MAX_BIAS_SAMPLES);
    // 挤掉的是最旧的，保留最近这些
    expect(samples[0]).toBe(6);
    expect(samples[samples.length - 1]).toBe(MAX_BIAS_SAMPLES + 5);
  });

  it('样本不足 MIN_BIAS_SAMPLES 时一律不用', () => {
    expect(biasFromSamples(Array.from({ length: MIN_BIAS_SAMPLES - 1 }, () => 20))).toBeNull();
    expect(biasFromSamples([20, 21, 22])).toBe(21);
  });

  it('中位数抗单点异常：某次手滑改 5 分钟带不偏整条线路', () => {
    expect(medianOf([19, 20, 22, 300])).toBe(21);
    expect(biasFromSamples([20, 22, 19, 300, 21])).toBe(21);
  });
});

describe('skipBias · 落库与读取', () => {
  it('攒够样本后 biasOf 才给出平移量，且两侧各自独立', async () => {
    expect(await biasOf(SHOW, LINE)).toBeNull();
    await recordBiasSample(SHOW, LINE, 'intro', 20);
    await recordBiasSample(SHOW, LINE, 'intro', 22);
    // 片头还差一个样本，片尾一个都没有 → 整行都还不该生效
    expect(await biasOf(SHOW, LINE)).toBeNull();

    await recordBiasSample(SHOW, LINE, 'intro', 19);
    expect(await biasOf(SHOW, LINE)).toEqual({ intro: 20, credits: 0 });

    await recordBiasSample(SHOW, LINE, 'credits', -35);
    await recordBiasSample(SHOW, LINE, 'credits', -30);
    await recordBiasSample(SHOW, LINE, 'credits', -32);
    expect(await biasOf(SHOW, LINE)).toEqual({ intro: 20, credits: -32 });
  });

  it('按中位数生效而不是最后一次：手滑改 5 分钟也不会改口径', async () => {
    for (const delta of [20, 21, 19]) await recordBiasSample(SHOW, LINE, 'intro', delta);
    await recordBiasSample(SHOW, LINE, 'intro', 300);
    // 偶数个样本取中间两数平均：(20+21)/2 = 20.5 → 21，仍然离 300 很远
    expect((await biasOf(SHOW, LINE))!.intro).toBe(21);
  });

  it('非法修正根本不落库（不留空行也不更新时间）', async () => {
    const before = await readKv<unknown>(biasKeyOf(SHOW, LINE));
    expect(before).toBeNull();
    expect(await recordBiasSample(SHOW, LINE, 'intro', 0)).toBe(false);
    expect(await readKv<unknown>(biasKeyOf(SHOW, LINE))).toBeNull();
  });

  it('脏行按"没学过"处理：JSON 里什么都能出现，读侧自己收形状', async () => {
    await kvRepo.set(biasKeyOf(SHOW, LINE), { intro: [20, 'x', null, 22, 21], credits: 7, updatedAt: 'nope' });
    expect(await biasOf(SHOW, LINE)).toEqual({ intro: 21, credits: 0 });
    await kvRepo.set(biasKeyOf(SHOW, LINE), '不是对象');
    expect(await biasOf(SHOW, LINE)).toBeNull();
  });
});

describe('skipBias · 管理页视图', () => {
  it('未达门槛的也列出来（要能让用户知道为什么没生效），并按更新时间倒序', async () => {
    await recordBiasSample('s:甲#1', 'l1', 'intro', 20);
    for (const delta of [12, 14, 13]) await recordBiasSample('s:乙#2', 'l2', 'intro', delta);
    const rows = await listBias();
    expect(rows.map((r) => r.showKey)).toEqual(['s:乙#2', 's:甲#1']);
    const ready = rows.find((r) => r.showKey === 's:乙#2')!;
    expect(ready).toMatchObject({ intro: 13, credits: 0, lineKey: 'l2' });
    expect(ready.samples.intro).toHaveLength(3);
    const pending = rows.find((r) => r.showKey === 's:甲#1')!;
    // 只有 1 个样本：列出来但平移量是 0，UI 据此显示"正在学习"
    expect(pending.intro).toBe(0);
    expect(pending.samples.intro).toEqual([20]);
  });

  it('线路键里带竖线也不会拆错：拆在第一个竖线，线路整段留给 lineKey', async () => {
    await recordBiasSample(SHOW, 'src1|item-a|线路|A', 'credits', -40);
    const [row] = await listBias();
    expect(row!.showKey).toBe(SHOW);
    expect(row!.lineKey).toBe('src1|item-a|线路|A');
  });

  it('形状不对的键不参与列表', async () => {
    await kvRepo.set(`${KV_KEY_SKIPBIAS_PREFIX}没有竖线`, { intro: [20, 20, 20], credits: [], updatedAt: 1 });
    await recordBiasSample(SHOW, LINE, 'intro', 20);
    expect(await listBias()).toHaveLength(1);
  });

  it('一键清除：按作品清与清全部，返回删掉的行数', async () => {
    await recordBiasSample(SHOW, LINE, 'intro', 20);
    await recordBiasSample(SHOW, 'l2', 'intro', 30);
    for (const delta of [40, 41, 39]) await recordBiasSample('s:别的剧#1', 'l1', 'intro', delta);
    expect(await clearBias(SHOW)).toBe(2);
    expect(await biasOf(SHOW, LINE)).toBeNull();
    // 别的剧一行都没动
    expect((await biasOf('s:别的剧#1', 'l1'))!.intro).toBe(40);
    expect(await clearBias()).toBe(1);
    expect(await listBias()).toHaveLength(0);
  });
});
