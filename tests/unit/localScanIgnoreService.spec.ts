import { beforeEach, describe, expect, it } from 'vitest';

import { KV_PREFIX_LOCAL_SCAN_IGNORED, localScanIgnoredKeyOf } from '@/db/kvKeys';
import { kvRepo } from '@/db/repositories/kvRepo';
import { appEvents } from '@/services/events';
import {
  ignore,
  ignoredPathsOf,
  isIgnored,
  listByRoot,
  purgeRoot,
  unignore,
} from '@/services/localScanIgnoreService';

import { resetAll } from './helpers';

/**
 * IM-04 批次 C：本地扫描问题的忽略清单（kv 前缀族）。
 *
 * 服务很薄，值得钉的是三条**为什么**：
 * - 键按 `rootId|relativePath`：两类可忽略对象（扩展名跳过的文件、读失败的目录）都没有
 *   fileId，只有路径是共享身份——路径里含 `|` 也不能撞坏解析（按第一个 `|` 切）；
 * - 「忽略」不改扫描与证据：台账照记、下一轮照扫，「不再出现」是报告层把集合减掉，
 *   所以恢复不需要重扫，删键即可；
 * - 跨根隔离 + 根移除清账：A 根的忽略不能压住 B 根的同名路径，根没了忽略就是死账。
 */

beforeEach(async () => {
  await resetAll();
});

describe('localScanIgnoreService（IM-04 批次 C）', () => {
  it('ignore 后 listByRoot / isIgnored / ignoredPathsOf 三条读法一致，值带理由与时刻', async () => {
    await ignore('root-a', 'notes.txt', '本来就不想要');
    const entries = await listByRoot('root-a');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ relativePath: 'notes.txt', reason: '本来就不想要' });
    expect(entries[0]?.ignoredAt).toBeGreaterThan(0);
    expect(await isIgnored('root-a', 'notes.txt')).toBe(true);
    expect(await isIgnored('root-a', 'other.txt')).toBe(false);
    expect(await ignoredPathsOf('root-a')).toEqual(new Set(['notes.txt']));
  });

  it('重复忽略同一路径是覆盖写：不翻倍，理由与时刻随最后一次', async () => {
    await ignore('root-a', 'notes.txt', '第一次');
    const first = (await listByRoot('root-a'))[0];
    await ignore('root-a', 'notes.txt', '第二次');
    const entries = await listByRoot('root-a');
    expect(entries).toHaveLength(1);
    expect(entries[0]?.reason).toBe('第二次');
    expect(entries[0]?.ignoredAt).toBeGreaterThanOrEqual(first?.ignoredAt ?? 0);
  });

  it('unignore 删键而不是留 tombstone；键本来就不在时静默返回', async () => {
    await ignore('root-a', 'notes.txt');
    await unignore('root-a', 'notes.txt');
    expect(await listByRoot('root-a')).toEqual([]);
    // 未存在的键再恢复一次也不报错、不写任何东西
    await unignore('root-a', 'ghost.txt');
    expect((await kvRepo.keys()).filter((k) => k.startsWith(KV_PREFIX_LOCAL_SCAN_IGNORED))).toEqual([]);
  });

  it('跨根隔离：同一相对路径在两个根是两条记录，清一根不动另一根', async () => {
    await ignore('root-a', 'Movie/a.txt');
    await ignore('root-b', 'Movie/a.txt');
    expect(await isIgnored('root-a', 'Movie/a.txt')).toBe(true);
    expect(await isIgnored('root-b', 'Movie/a.txt')).toBe(true);
    const removed = await purgeRoot('root-a');
    expect(removed).toBe(1);
    expect(await isIgnored('root-a', 'Movie/a.txt')).toBe(false);
    expect(await isIgnored('root-b', 'Movie/a.txt')).toBe(true);
  });

  it('路径里的 `|` 不撞坏键位解析（按第一个 `|` 切，rootId 永不含 `|`）', async () => {
    await ignore('root-a', '片名 | 第一季/a.txt');
    expect(await isIgnored('root-a', '片名 | 第一季/a.txt')).toBe(true);
    expect((await listByRoot('root-a')).map((e) => e.relativePath)).toEqual(['片名 | 第一季/a.txt']);
    // 键形状登记在 kvKeys，这里顺带钉住字面量来源的唯一出处
    expect(await kvRepo.get<unknown>(localScanIgnoredKeyOf('root-a', '片名 | 第一季/a.txt'))).toMatchObject({
      reason: '',
    });
  });

  it('ignore / unignore 各发一次 `localScanIgnore:changed`，恢复不存在的键不发', async () => {
    const seen: string[] = [];
    const off = appEvents.on('localScanIgnore:changed', ({ rootId }) => seen.push(rootId));
    try {
      await ignore('root-a', 'a.txt');
      await ignore('root-a', 'b.txt');
      await unignore('root-a', 'a.txt');
      await unignore('root-a', 'ghost.txt');
    } finally {
      off();
    }
    expect(seen).toEqual(['root-a', 'root-a', 'root-a']);
  });

  it('读侧对任意形状的落库值归一：非法记录被跳过而不是让整个清单读炸', async () => {
    await kvRepo.set(localScanIgnoredKeyOf('root-a', 'good.txt'), { reason: 'ok', ignoredAt: 123 });
    await kvRepo.set(localScanIgnoredKeyOf('root-a', 'bad-shape.txt'), { oops: true });
    await kvRepo.set(localScanIgnoredKeyOf('root-a', 'bad-type.txt'), 'garbage');
    await kvRepo.set(localScanIgnoredKeyOf('root-a', 'no-time.txt'), { reason: 'x' });
    const entries = await listByRoot('root-a');
    expect(entries.map((e) => e.relativePath)).toEqual(['good.txt']);
    expect(await ignoredPathsOf('root-a')).toEqual(new Set(['good.txt']));
  });
});
