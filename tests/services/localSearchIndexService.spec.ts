import { beforeEach, describe, expect, it, vi } from 'vitest';

import { KV_KEY_LOCAL_SEARCH_INDEX_VERSION, localSearchIndexStampKeyOf } from '@/db/kvKeys';
import { kvRepo } from '@/db/repositories/kvRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { localSearchIndexRepo } from '@/db/repositories/localSearchIndexRepo';
import { appEvents } from '@/services/events';
import { localSearchIndexService } from '@/services/localSearchIndexService';
import { setSearchIndexWorkerFactory } from '@/services/localSearchWorkerClient';
import { tokenizeWork, type TokenizeWorkInput } from '@/services/localSearchTokenizer';
import { LOCAL_SEARCH_INDEX_VER } from '@/shared/constants';
import type { LocalRootRecord, LocalWorkRecord } from '@/types';
import { resetAll } from '../unit/helpers';

const ROOT = 'r1';
const BUILT_AT = 1_700_000_000_000;

const root = (): LocalRootRecord => ({
  id: ROOT,
  platform: 'android',
  uri: 'content://tree/test',
  displayName: '测试目录',
  state: 'granted',
  stateReason: null,
  stateCheckedAt: BUILT_AT,
  lastScanAt: BUILT_AT,
  addedAt: BUILT_AT,
  updatedAt: BUILT_AT,
});

const work = (id: string, title: string): LocalWorkRecord => ({
  workId: id,
  rootId: ROOT,
  dirPath: title,
  title,
  fileCount: 1,
  subtitleCount: 0,
  hasSubtitle: false,
  hasMissing: false,
  hasPermissionIssue: false,
  availableCount: 1,
  lastScannedAt: BUILT_AT,
  sourceRunId: 'run1',
  scanGeneration: 1,
  builtAt: BUILT_AT,
});

async function untilReady(): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (localSearchIndexService.statuses.value[ROOT]?.state === 'ready') return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`索引未就绪：${JSON.stringify(localSearchIndexService.statuses.value[ROOT])}`);
}

describe('SE-01 批次 C：本地搜索索引调度', () => {
  beforeEach(async () => {
    await resetAll();
    localSearchIndexService.__reset();
    setSearchIndexWorkerFactory(() => ({
      tokenize: async (items) => items.map((item) => tokenizeWork(item)),
      dispose: () => undefined,
    }));
  });

  it('投影重建事件触发索引构建，命中与幂等戳都落账', async () => {
    await localRootRepo.save(root());
    await localWorksRepo.replaceRoot(ROOT, [work('w1', '士兵突击'), work('w2', '我的团长我的团')]);
    const tokenize = vi.fn(async (items: TokenizeWorkInput[]) => items.map((item) => tokenizeWork(item)));
    setSearchIndexWorkerFactory(() => ({ tokenize, dispose: () => undefined }));

    localSearchIndexService.start();
    appEvents.emit('localWorks:changed', { rootId: ROOT, builtAt: BUILT_AT, works: 2 });
    await untilReady();

    const hit = await localSearchIndexRepo.queryTokens(['士兵突击']);
    expect(hit.scores.get('w1')).toBeGreaterThan(0);
    expect(await kvRepo.get<number>(localSearchIndexStampKeyOf(ROOT))).toBe(BUILT_AT);
    expect(await localSearchIndexService.available()).toBe(true);
    expect(tokenize).toHaveBeenCalledTimes(1);

    // 同一代次再发一次：戳命中直接跳过，不重复付整根分词成本
    appEvents.emit('localWorks:changed', { rootId: ROOT, builtAt: BUILT_AT, works: 2 });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(tokenize).toHaveBeenCalledTimes(1);
  });

  it('冷启动按 builtAt 戳补建，并对版本不匹配整库重建', async () => {
    await localRootRepo.save(root());
    await localWorksRepo.replaceRoot(ROOT, [work('w1', '士兵突击')]);
    await localSearchIndexRepo.replaceRoot(ROOT, [
      { token: '过期', workId: 'stale', rootId: ROOT, field: 'title', weight: 4 },
    ]);
    await kvRepo.set(KV_KEY_LOCAL_SEARCH_INDEX_VERSION, 999);

    localSearchIndexService.start();
    await untilReady();

    expect(await kvRepo.get<number>(KV_KEY_LOCAL_SEARCH_INDEX_VERSION)).toBe(LOCAL_SEARCH_INDEX_VER);
    const hit = await localSearchIndexRepo.queryTokens(['过期']);
    expect(hit.scores.size).toBe(0);
    expect((await localSearchIndexRepo.queryTokens(['士兵突击'])).scores.has('w1')).toBe(true);
  });

  it('移除根连带清索引与戳', async () => {
    await localRootRepo.save(root());
    await localWorksRepo.replaceRoot(ROOT, [work('w1', '士兵突击')]);
    localSearchIndexService.start();
    appEvents.emit('localWorks:changed', { rootId: ROOT, builtAt: BUILT_AT, works: 1 });
    await untilReady();

    appEvents.emit('localRoots:changed', { rootId: ROOT, state: 'revoked', reason: 'removed' });
    for (let i = 0; i < 100 && (await localSearchIndexRepo.count()) > 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(await localSearchIndexRepo.count()).toBe(0);
    expect(await kvRepo.get<number>(localSearchIndexStampKeyOf(ROOT))).toBeNull();
  });

  it('Worker 失败退回主线程分片，索引照常建起来', async () => {
    await localRootRepo.save(root());
    await localWorksRepo.replaceRoot(ROOT, [work('w1', '士兵突击')]);
    setSearchIndexWorkerFactory(() => ({
      tokenize: async () => {
        throw new Error('worker down');
      },
      dispose: () => undefined,
    }));

    localSearchIndexService.start();
    appEvents.emit('localWorks:changed', { rootId: ROOT, builtAt: BUILT_AT, works: 1 });
    await untilReady();

    expect((await localSearchIndexRepo.queryTokens(['士兵突击'])).scores.has('w1')).toBe(true);
  });
});
