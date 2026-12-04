/**
 * 手动合并关系（B9①）
 *
 * 要钉住的四件事：
 * 1. **落键口径**：所有方法入参都先洗成根标题（界面给「琅琊榜 2015」，kv 存「琅琊榜」），
 *    写侧不洗就会出现「按标题落键、按根查表」的静默不生效；
 * 2. **只存边**：kv 里是 `root → { into, at }` 的网，合并/拆分都是单条增删，没有组成员清单
 *    这种会和边表打架的第二事实源；
 * 3. **等价类语义**：合并前先各自折叠到有效根，所以「已在同一组」返回 false 且不写盘，
 *    「取消合并」删掉的是整类（只删自己那条边会出现「点了取消其它写法还并过来」）；
 * 4. **重启仍在**：关系落在 kv，进程重建后 `refresh()` 原样读回，形状坏掉的行整条跳过。
 *
 * `table` / `loaded` 是模块级缓存，`resetAll()` 清不掉，故每个用例 reset 后再 `refresh()`
 * （等价于「冷启动重新读盘」，正好也是第 4 条要验的路径）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { kvRepo } from '@/db/repositories/kvRepo';
import { mediaMergeKeyOf } from '@/db/kvKeys';
import { mediaMergeService } from '@/services/mediaMerge';
import type { MediaMergeRelation } from '@/services/mediaMerge';

import { readKv, resetAll } from './helpers';

beforeEach(async () => {
  await resetAll();
  await mediaMergeService.refresh();
});

describe('mediaMergeService · 写入', () => {
  it('合并写的是 kv 里那条边，键为根标题', async () => {
    const ok = await mediaMergeService.merge('风起长林', '琅琊榜');
    expect(ok).toBe(true);
    expect(await readKv<MediaMergeRelation>(mediaMergeKeyOf('风起长林'))).toMatchObject({ into: '琅琊榜' });
    // 存储面直读一次，防止 builder 与期望字面量一起改错
    expect(await readKv<MediaMergeRelation>('media.merge.风起长林')).toMatchObject({ into: '琅琊榜' });
    expect(mediaMergeService.table.value).toEqual({ 风起长林: '琅琊榜' });
  });

  it('入参是条目标题也能落对键：年份与季号写法都被洗掉', async () => {
    await mediaMergeService.merge('伪装者 2015', '琅琊榜 第三季');
    expect(mediaMergeService.table.value).toEqual({ 伪装者: '琅琊榜' });
    // 同根写法（换年份 / 带季号）自动跟着并过来，不必各写一条边
    expect(mediaMergeService.effectiveRootOf('伪装者 2016')).toBe('琅琊榜');
    // 洗不掉的别名（「HD版」不在去噪表里）仍是独立根，得单独并一次——这是边表的边界，不是缺陷
    expect(mediaMergeService.effectiveRootOf('伪装者 HD版')).toBe('伪装者hd版');
  });

  it('同作品合并返回 false 且不写盘（已在同一组不是错误）', async () => {
    await mediaMergeService.merge('甲', '乙');
    expect(await mediaMergeService.merge('乙', '甲')).toBe(false);
    expect(await mediaMergeService.merge('甲', '甲')).toBe(false);
    // 第二次调用没写任何新键，也没把方向改成 乙→甲
    expect(mediaMergeService.table.value).toEqual({ 甲: '乙' });
    expect(await readKv(mediaMergeKeyOf('乙'))).toBeNull();
  });

  it('合并等价类而不是单条目：折叠后同根的两种写法再并不写第二条边', async () => {
    await mediaMergeService.merge('甲', '丙');
    await mediaMergeService.merge('乙', '丙');
    expect(await mediaMergeService.merge('甲', '乙')).toBe(false);
    expect(Object.keys(mediaMergeService.table.value).sort()).toEqual(['乙', '甲']);
    expect(mediaMergeService.effectiveRootOf('甲')).toBe('丙');
    expect(mediaMergeService.effectiveRootOf('乙')).toBe('丙');
  });

  it('空作品名抛 E_INVALID_INPUT，不会写出 media.merge. 这样的半截键', async () => {
    await expect(mediaMergeService.merge('  ', '琅琊榜')).rejects.toMatchObject({ code: 'E_INVALID_INPUT' });
    await expect(mediaMergeService.splitOut('   ')).rejects.toMatchObject({ code: 'E_INVALID_INPUT' });
    expect(await kvRepo.keys().then((ks) => ks.filter((k) => k.startsWith('media.merge.')))).toEqual([]);
  });
});

describe('mediaMergeService · 拆分与查询', () => {
  it('splitOut 只拆自己这条边，同组其它写法保持并过来', async () => {
    await mediaMergeService.merge('甲', '丙');
    await mediaMergeService.merge('乙', '丙');
    expect(await mediaMergeService.splitOut('甲')).toBe(true);
    expect(mediaMergeService.table.value).toEqual({ 乙: '丙' });
    expect(mediaMergeService.effectiveRootOf('甲')).toBe('甲');
    expect(mediaMergeService.effectiveRootOf('乙')).toBe('丙');
  });

  it('splitOut 对没有边的作品返回 false（幂等，不报错）', async () => {
    expect(await mediaMergeService.splitOut('孤片')).toBe(false);
  });

  it('splitClass 拆掉整类，返回值是被删的边数', async () => {
    await mediaMergeService.merge('甲', '丙');
    await mediaMergeService.merge('乙', '丙');
    await mediaMergeService.merge('丁', '戊');
    expect(await mediaMergeService.splitClass('甲')).toBe(2);
    expect(mediaMergeService.table.value).toEqual({ 丁: '戊' });
    expect(mediaMergeService.effectiveRootOf('甲')).toBe('甲');
    expect(mediaMergeService.effectiveRootOf('乙')).toBe('乙');
  });

  it('splitClass 从链中间进来也拆干净（含上游那条边）', async () => {
    await mediaMergeService.merge('甲', '乙');
    await mediaMergeService.merge('乙', '丙');
    expect(mediaMergeService.effectiveRootOf('甲')).toBe('丙');
    expect(await mediaMergeService.splitClass('乙')).toBe(2);
    expect(mediaMergeService.table.value).toEqual({});
  });

  it('membersOf 列出并在一起的其它写法且不含自己，isFoldedIn 只说自己的边', async () => {
    await mediaMergeService.merge('风起长林', '琅琊榜');
    await mediaMergeService.merge('伪装者', '琅琊榜');
    expect(mediaMergeService.membersOf('琅琊榜 2015')).toEqual(['伪装者', '风起长林']);
    expect(mediaMergeService.membersOf('伪装者')).toEqual(['风起长林']);
    expect(mediaMergeService.membersOf('琅琊榜')).toEqual(['伪装者', '风起长林']);
    expect(mediaMergeService.isFoldedIn('琅琊榜')).toBe(false);
    expect(mediaMergeService.isFoldedIn('风起长林 2017')).toBe(true);
  });

  it('foldedIntoOf 给直接目标，effectiveRootOf 给链尾（手改出来的链也要自洽）', async () => {
    await kvRepo.set(mediaMergeKeyOf('风起长林'), { into: '琅琊榜', at: 1 } satisfies MediaMergeRelation);
    await kvRepo.set(mediaMergeKeyOf('伪装者'), { into: '风起长林', at: 1 } satisfies MediaMergeRelation);
    await mediaMergeService.refresh();
    // merge() 写的是等价类，所以正常数据深度是 1；链只可能来自手工改 kv
    expect(mediaMergeService.foldedIntoOf('伪装者 2015')).toBe('风起长林');
    expect(mediaMergeService.effectiveRootOf('伪装者')).toBe('琅琊榜');
    expect(mediaMergeService.foldedIntoOf('琅琊榜')).toBeNull();
  });

  it('没有合并关系时查询面全为空：不会凭空造出组', () => {
    expect(mediaMergeService.membersOf('随便一部')).toEqual([]);
    expect(mediaMergeService.isFoldedIn('随便一部')).toBe(false);
    expect(mediaMergeService.effectiveRootOf('随便一部')).toBe('随便一部');
  });
});

describe('mediaMergeService · 读取侧健壮性', () => {
  it('冷启动重读 kv：关系跨进程存活', async () => {
    await mediaMergeService.merge('风起长林', '琅琊榜');
    await mediaMergeService.refresh();
    expect(mediaMergeService.effectiveRootOf('风起长林')).toBe('琅琊榜');
    expect(mediaMergeService.membersOf('琅琊榜')).toEqual(['风起长林']);
  });

  it('手改坏的形状整条跳过，不抛也不进表', async () => {
    await kvRepo.set(mediaMergeKeyOf('坏一'), { into: 123 } as unknown as MediaMergeRelation);
    await kvRepo.set(mediaMergeKeyOf('坏二'), null as unknown as MediaMergeRelation);
    await kvRepo.set(mediaMergeKeyOf('坏三'), { at: 1 } as unknown as MediaMergeRelation);
    await kvRepo.set(mediaMergeKeyOf('好的'), { into: '目标', at: 1 } satisfies MediaMergeRelation);
    await mediaMergeService.refresh();
    expect(mediaMergeService.table.value).toEqual({ 好的: '目标' });
  });

  it('非本前缀的 kv 键不参与读取（差一个字符也不算，形状对了也不收）', async () => {
    // 两条都长成合法的边，只有前缀能把它们挡在外面：少了 startsWith 就会读出 `rlay.abc` 这种键
    await kvRepo.set('media.overlay.abc', { into: '串台了', at: 1 });
    await kvRepo.set('media.mergeX.泄漏', { into: '目标', at: 1 });
    await mediaMergeService.refresh();
    expect(mediaMergeService.table.value).toEqual({});
  });

  it('已加载后 ensureLoaded 不再扫盘', async () => {
    await mediaMergeService.refresh();
    const spy = vi.spyOn(kvRepo, 'keys');
    await Promise.all([mediaMergeService.ensureLoaded(), mediaMergeService.ensureLoaded()]);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
