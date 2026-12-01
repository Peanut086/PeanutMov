/**
 * A5（2026-12-01）：搜索扇出的失败要回写源健康
 *
 * 此前 `healthOfError` 的结论只在「重试失败源 / 手动切源 / 详情加载」三处落库，搜索本身
 * 只把失败塞进 `failed` 列表——于是 130 源的订阅包里，凭据失效、配置损坏的源每一轮都重新
 * 挨一遍扇出，首装覆盖数被这批必死的源拖住。现在确定性类别（auth_failed / bad_config）
 * 连续两轮即定罪，`searchCandidate` 下一轮自然把它排除；超时与网络类不回写（断网一次就把
 * 整库判死是不可接受的误伤），只保留 store 侧的会话退避。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { sourceRepo } from '@/db/repositories/sourceRepo';
import { libraryService } from '@/services/libraryService';
import { settingsService } from '@/services/settingsService';
import { sourceService } from '@/services/sourceService';
import { sourceRegistry } from '@/sources/registry';
import { AppError } from '@/shared/errors';
import { tick, readKv, resetAll } from './helpers';

const KV_SEARCH_FAIL_STREAK = 'source-search-fail-streak';

async function createSiteSource(name: string) {
  return sourceService.create({ name, type: 'site', baseUrl: `https://${name}.example.com` });
}

/** 跑一轮单源搜索：全源失败时服务层是抛错返回的，这里把「抛错」也当成一轮正常收口 */
async function searchOnce(sourceId: string): Promise<void> {
  await libraryService
    .search({ keyword: '绝命毒师', sourceIds: [sourceId] })
    .catch(() => undefined);
}

describe('libraryService.search 失败回写源健康（A5）', () => {
  beforeEach(async () => {
    await resetAll();
    settingsService.__resetCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('凭据类失败连续两轮 → 落 auth_failed，第三轮不再进候选', async () => {
    const source = await createSiteSource('登录失效源');
    const adapter = sourceRegistry.get('site');
    const spy = vi.spyOn(adapter, 'search').mockRejectedValue(new AppError('E_AUTH'));

    await searchOnce(source.id);
    let row = await sourceRepo.get(source.id);
    expect(row?.health).toBe('unknown');
    // 第一轮只记账，不定罪
    expect(await readKv<Record<string, { count: number }>>(KV_SEARCH_FAIL_STREAK)).toEqual({
      [source.id]: { health: 'auth_failed', count: 1 },
    });

    await searchOnce(source.id);
    row = await sourceRepo.get(source.id);
    expect(row?.health).toBe('auth_failed');
    expect(row?.lastErrorCode).toBe('E_AUTH');
    // 定罪后连击清零，不会反复重写
    expect(await readKv<Record<string, unknown>>(KV_SEARCH_FAIL_STREAK)).toEqual({});

    spy.mockClear();
    const third = await libraryService.search({ keyword: '绝命毒师', sourceIds: [source.id] });
    expect(third.candidates).toBe(0);
    expect(third.filteredOut).toBe(1);
    expect(spy).not.toHaveBeenCalled();
  });

  it('配置类失败同样定罪（E_PARSE → bad_config）', async () => {
    const source = await createSiteSource('规则损坏源');
    vi.spyOn(sourceRegistry.get('site'), 'search').mockRejectedValue(
      new AppError('E_PARSE', '解析不出列表'),
    );

    await searchOnce(source.id);
    await searchOnce(source.id);

    expect((await sourceRepo.get(source.id))?.health).toBe('bad_config');
  });

  it('超时与网络类失败永不回写健康（连续三轮也不）', async () => {
    const source = await createSiteSource('慢源');
    const adapter = sourceRegistry.get('site');
    vi.spyOn(adapter, 'search').mockRejectedValue(new AppError('E_TIMEOUT'));

    for (let round = 0; round < 3; round += 1) await searchOnce(source.id);
    expect((await sourceRepo.get(source.id))?.health).toBe('unknown');

    // E_NETWORK 走 unreachable，同理不落库——否则断网一次整包订阅就全变坏源
    vi.spyOn(adapter, 'search').mockRejectedValue(new AppError('E_NETWORK'));
    for (let round = 0; round < 3; round += 1) await searchOnce(source.id);
    expect((await sourceRepo.get(source.id))?.health).toBe('unknown');
    // 一笔确定性失败都没有 → 连击表压根不建
    expect(await readKv<Record<string, unknown>>(KV_SEARCH_FAIL_STREAK)).toBeNull();
  });

  it('中间成功一轮把连击清零，需要重新累计两轮才定罪', async () => {
    const source = await createSiteSource('时好时坏源');
    const adapter = sourceRegistry.get('site');
    vi.spyOn(adapter, 'search').mockRejectedValue(new AppError('E_AUTH'));

    await searchOnce(source.id);
    expect((await sourceRepo.get(source.id))?.health).toBe('unknown');

    vi.mocked(adapter.search).mockResolvedValue([]);
    await searchOnce(source.id);
    await tick(5);
    expect((await readKv<Record<string, unknown>>(KV_SEARCH_FAIL_STREAK))).toEqual({});

    vi.mocked(adapter.search).mockRejectedValue(new AppError('E_AUTH'));
    await searchOnce(source.id);
    expect((await sourceRepo.get(source.id))?.health).toBe('ok');

    await searchOnce(source.id);
    expect((await sourceRepo.get(source.id))?.health).toBe('auth_failed');
  });

  it('类别换了就重新计数：一次 401 加一次解析失败不足以定罪', async () => {
    const source = await createSiteSource('换毛病源');
    const adapter = sourceRegistry.get('site');
    vi.spyOn(adapter, 'search').mockRejectedValue(new AppError('E_AUTH'));
    await searchOnce(source.id);

    vi.mocked(adapter.search).mockRejectedValue(new AppError('E_PARSE'));
    await searchOnce(source.id);

    expect((await sourceRepo.get(source.id))?.health).toBe('unknown');
    expect(await readKv<Record<string, { health: string; count: number }>>(KV_SEARCH_FAIL_STREAK)).toEqual({
      [source.id]: { health: 'bad_config', count: 1 },
    });
  });

  it('forceAll 翻案：定罪后显式重试成功即恢复候选', async () => {
    const source = await createSiteSource('可翻案源');
    const adapter = sourceRegistry.get('site');
    vi.spyOn(adapter, 'search').mockRejectedValue(new AppError('E_AUTH'));
    await searchOnce(source.id);
    await searchOnce(source.id);
    expect((await sourceRepo.get(source.id))?.health).toBe('auth_failed');

    vi.mocked(adapter.search).mockResolvedValue([]);
    const retried = await libraryService.search({
      keyword: '绝命毒师',
      sourceIds: [source.id],
      forceAll: true,
    });
    expect(retried.candidates).toBe(1);
    expect(retried.failed).toEqual([]);
    await tick(5);
    expect((await sourceRepo.get(source.id))?.health).toBe('ok');

    const after = await libraryService.search({ keyword: '绝命毒师', sourceIds: [source.id] });
    expect(after.candidates).toBe(1);
    expect(after.filteredOut).toBe(0);
  });
});
