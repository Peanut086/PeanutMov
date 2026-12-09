/**
 * 会话缓存水位的设置链路（HM-03 批次 3 / BK-01「缓存策略可查看、修改立即生效」）
 *
 * 这条链路三段，少任一段设置面就是个摆设：
 * 1. `settingsService.sanitize` 把档位收成枚举内的值——脏值（越界、非档位、非有限）逐项回落默认，
 *    否则一个手改的 0 就把上限关掉，HM-03 第 1 条直接归零；
 * 2. `initSessionCacheCaps` 冷启动把持久化档位下发一次，并订阅 `settings:changed` 跟随后续修改。
 *    口径同既有设置生效链路：**不在设置页里直调下发**，避免备份恢复 / 重置 / 导入这些不经设置页
 *    的路径留下旧水位（两处真相）；
 * 3. 装配幂等——启动路径重入不该叠第二份监听。
 *
 * 三份缓存的淘汰语义本身在 `lruMap.spec.ts`，「档位接没接上」的差别在
 * `librarySessionCacheCap.spec.ts`；这里只钉「设置 → 水位」这条线。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { applySessionCacheCaps, sessionCacheStats } from '@/services/libraryService';
import { settingsService } from '@/services/settingsService';
import {
  LIBRARY_AGGREGATE_BUFFER_MAX_BYTES,
  LIBRARY_AGGREGATE_KEYS_MAX,
  LIBRARY_CANDIDATE_CACHE_MAX_ENTRIES,
  LIBRARY_RESOLVED_PLAY_MAX_ENTRIES,
} from '@/shared/constants';
import { logger } from '@/shared/logger';
import { __resetSessionCacheCapsBinding, initSessionCacheCaps } from '@/stores/bootstrap';
import type { SessionCacheCaps } from '@/types';

import { resetAll } from './helpers';

/** 让 fire-and-forget 的下发链路落地（监听里是 `void async`，不等就一定读不到） */
async function flush(times = 6): Promise<void> {
  for (let i = 0; i < times; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
}

/** 只读水位：断言的是「缓存上生效的值」，不是设置里存了什么 */
function liveCaps(): { aggregateKeys: number; aggregateBytes: number; candidateEntries: number; resolvedPlayEntries: number } {
  const stats = sessionCacheStats();
  return {
    aggregateKeys: stats.aggregate.entryCap,
    aggregateBytes: stats.aggregate.byteCap,
    candidateEntries: stats.candidate.entryCap,
    resolvedPlayEntries: stats.resolvedPlay.entryCap,
  };
}

const DEFAULT_CAPS = {
  aggregateKeys: LIBRARY_AGGREGATE_KEYS_MAX,
  aggregateBytes: LIBRARY_AGGREGATE_BUFFER_MAX_BYTES,
  candidateEntries: LIBRARY_CANDIDATE_CACHE_MAX_ENTRIES,
  resolvedPlayEntries: LIBRARY_RESOLVED_PLAY_MAX_ENTRIES,
};

beforeEach(async () => {
  await resetAll();
  __resetSessionCacheCapsBinding();
  // 水位是模块级可变状态，用例之间会互相污染：每条用例都从 Y1 默认档起步
  applySessionCacheCaps(null);
});

afterEach(() => {
  __resetSessionCacheCapsBinding();
  applySessionCacheCaps(null);
  vi.restoreAllMocks();
});

describe('档位校验（settingsService.sanitize）', () => {
  it('默认档就是 Y1 那组常量，且读得到', async () => {
    const settings = await settingsService.get();
    expect(settings.sessionCacheCaps).toEqual(DEFAULT_CAPS);
  });

  it('档位内的值原样收下', async () => {
    const next: SessionCacheCaps = {
      aggregateKeys: 50,
      aggregateBytes: 16 * 1024 * 1024,
      candidateEntries: 100,
      resolvedPlayEntries: 500,
    };
    await settingsService.update({ sessionCacheCaps: next });
    expect((await settingsService.get()).sessionCacheCaps).toEqual(next);
  });

  it('越界 / 非档位 / 非有限值逐项回落默认：不允许把上限调没', async () => {
    await settingsService.update({
      sessionCacheCaps: {
        aggregateKeys: 7,
        aggregateBytes: 0,
        candidateEntries: Number.NaN,
        resolvedPlayEntries: Number.POSITIVE_INFINITY,
      },
    });
    expect((await settingsService.get()).sessionCacheCaps).toEqual(DEFAULT_CAPS);
  });

  it('字符串数字要认（跨端传值、手改备份文件的常见形态）', async () => {
    await settingsService.update({ sessionCacheCaps: { aggregateKeys: '10' as unknown as number } });
    expect((await settingsService.get()).sessionCacheCaps?.aggregateKeys).toBe(10);
  });

  it('只改一项不动其余三项：设置页逐组点档位靠的就是这个合并语义', async () => {
    await settingsService.update({ sessionCacheCaps: { aggregateKeys: 10 } });
    await settingsService.update({ sessionCacheCaps: { candidateEntries: 20 } });
    expect((await settingsService.get()).sessionCacheCaps).toEqual({
      aggregateKeys: 10,
      aggregateBytes: LIBRARY_AGGREGATE_BUFFER_MAX_BYTES,
      candidateEntries: 20,
      resolvedPlayEntries: LIBRARY_RESOLVED_PLAY_MAX_ENTRIES,
    });
  });

  it('空对象 / 无关键（旧版本设置、旧备份的形状）补默认档，不写 undefined 进结构', async () => {
    await settingsService.update({ sessionCacheCaps: {} });
    expect((await settingsService.get()).sessionCacheCaps).toEqual(DEFAULT_CAPS);
    await settingsService.update({ sessionCacheCaps: { legacyField: true } as unknown as SessionCacheCaps });
    expect((await settingsService.get()).sessionCacheCaps).toEqual(DEFAULT_CAPS);
  });
});

describe('装配（initSessionCacheCaps）', () => {
  it('冷启动把持久化档位下发给三份缓存', async () => {
    await settingsService.update({
      sessionCacheCaps: {
        aggregateKeys: 10,
        aggregateBytes: 4 * 1024 * 1024,
        candidateEntries: 20,
        resolvedPlayEntries: 100,
      },
    });
    // 装配前水位还是默认档：证明下面的读数是这条链路给的，不是构造时常量
    expect(liveCaps().aggregateKeys).toBe(LIBRARY_AGGREGATE_KEYS_MAX);

    await initSessionCacheCaps();
    expect(liveCaps()).toEqual({
      aggregateKeys: 10,
      aggregateBytes: 4 * 1024 * 1024,
      candidateEntries: 20,
      resolvedPlayEntries: 100,
    });
  });

  it('改设置后水位跟着变（设置页不直调下发，只发事件）', async () => {
    await initSessionCacheCaps();
    await settingsService.update({ sessionCacheCaps: { candidateEntries: 100 } });
    await flush();
    expect(liveCaps().candidateEntries).toBe(100);
  });

  it('重复装配不叠第二份监听：一次修改只下发一次', async () => {
    await initSessionCacheCaps();
    await initSessionCacheCaps();
    const infoSpy = vi.spyOn(logger, 'info');

    await settingsService.update({ sessionCacheCaps: { resolvedPlayEntries: 500 } });
    await flush();

    const hits = infoSpy.mock.calls.filter((call) => call[0] === '媒体库会话缓存上限已生效');
    expect(hits).toHaveLength(1);
    expect(liveCaps().resolvedPlayEntries).toBe(500);
  });

  it('解绑后的设置变更不再动水位（卸载 / HMR 不留监听）', async () => {
    await initSessionCacheCaps();
    __resetSessionCacheCapsBinding();
    await settingsService.update({ sessionCacheCaps: { aggregateKeys: 50 } });
    await flush();
    expect(liveCaps().aggregateKeys).toBe(LIBRARY_AGGREGATE_KEYS_MAX);
  });

  it('冷启动读设置失败只记日志，且后续变更照样生效', async () => {
    const getSpy = vi.spyOn(settingsService, 'get').mockRejectedValueOnce(new Error('DB 未就绪'));
    await expect(initSessionCacheCaps()).resolves.toBeUndefined();
    getSpy.mockRestore();

    await settingsService.update({ sessionCacheCaps: { aggregateKeys: 10 } });
    await flush();
    // 冷启动那次失败不该把监听一起带走：下一次变更仍要落到水位上
    expect(liveCaps().aggregateKeys).toBe(10);
  });
});
