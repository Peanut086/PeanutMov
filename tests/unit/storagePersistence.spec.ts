import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  __resetStoragePersistence,
  ensureStoragePersisted,
  peekStoragePersistence,
  readStoragePersistence,
  requestStoragePersistence,
} from '@/services/storagePersistence';
import { logger } from '@/shared/logger';

/**
 * B2①：Web 存储持久化申请
 *
 * 未申请持久化时，浏览器/WebView 可按站点空间压力整块丢弃本站 IndexedDB——
 * 表现是「放着不动，第二天历史、收藏、下载记录全没了」，而这类丢失不可复现、无法归因。
 * 这里只验申请链路的四个契约：只在首次真正发、并发共用、失败不外抛、状态可被设置页读到。
 */

interface StorageStub {
  persist?: ReturnType<typeof vi.fn>;
  persisted?: ReturnType<typeof vi.fn>;
  estimate?: ReturnType<typeof vi.fn>;
}

function stubStorage(stub: StorageStub | null): void {
  Object.defineProperty(globalThis.navigator, 'storage', {
    value: stub,
    configurable: true,
    writable: true,
  });
}

function spies() {
  const persist = vi.fn();
  const persisted = vi.fn();
  const estimate = vi.fn();
  stubStorage({ persist, persisted, estimate });
  return { persist, persisted, estimate };
}

describe('B2① 存储持久化申请', () => {
  beforeEach(() => {
    __resetStoragePersistence();
    vi.restoreAllMocks();
  });

  it('内核不提供 persist：supported=false，不抛异常', async () => {
    stubStorage({ estimate: vi.fn().mockResolvedValue({ quota: 0, usage: 0 }) });
    const status = await ensureStoragePersisted();
    expect(status).toMatchObject({ supported: false, persisted: false, requested: false });
  });

  it('完全没有 navigator.storage 也不炸', async () => {
    stubStorage(null);
    await expect(ensureStoragePersisted()).resolves.toMatchObject({ supported: false });
  });

  it('已持久化：不再发申请（requested=false）', async () => {
    const { persist, persisted } = spies();
    persisted.mockResolvedValue(true);
    const status = await ensureStoragePersisted();
    expect(persist).not.toHaveBeenCalled();
    expect(status).toMatchObject({ supported: true, persisted: true, requested: false });
  });

  it('未持久化且获批：发一次申请并落 info 日志', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const { persist, persisted, estimate } = spies();
    persisted.mockResolvedValue(false);
    persist.mockResolvedValue(true);
    estimate.mockResolvedValue({ quota: 1024, usage: 512 });

    const status = await ensureStoragePersisted();
    expect(persist).toHaveBeenCalledTimes(1);
    expect(status).toMatchObject({ supported: true, persisted: true, requested: true, quotaBytes: 1024 });
    const line = info.mock.calls.find(([msg]) => msg === '存储持久化申请');
    expect(line?.[1]).toMatchObject({ previouslyPersisted: false, requested: true, persisted: true });
  });

  it('结果按进程缓存：二次调用与并发调用都只发一次申请', async () => {
    const { persist, persisted } = spies();
    persisted.mockResolvedValue(false);
    persist.mockResolvedValue(true);

    const [a, b] = await Promise.all([ensureStoragePersisted(), ensureStoragePersisted()]);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);

    await ensureStoragePersisted();
    expect(persist).toHaveBeenCalledTimes(1);
    expect(peekStoragePersistence()).toBe(a);
  });

  it('申请被拒：persisted=false，仍算成功返回（不影响写入）', async () => {
    const { persist, persisted } = spies();
    persisted.mockResolvedValue(false);
    persist.mockResolvedValue(false);
    const status = await ensureStoragePersisted();
    expect(status).toMatchObject({ supported: true, persisted: false, requested: true });
  });

  it('申请抛异常：吞掉并记 warn，失败态也缓存（不再逐次写入重试）', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const { persist, persisted } = spies();
    persisted.mockResolvedValue(false);
    persist.mockRejectedValue(new Error('NotAllowedError'));

    await expect(ensureStoragePersisted()).resolves.toMatchObject({ supported: true, persisted: false });
    expect(warn).toHaveBeenCalled();
    await ensureStoragePersisted();
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it('estimate 抛异常时读数取 null，不影响状态判定', async () => {
    const { persisted, estimate } = spies();
    persisted.mockResolvedValue(true);
    estimate.mockRejectedValue(new Error('boom'));
    const status = await ensureStoragePersisted();
    expect(status).toMatchObject({ persisted: true, quotaBytes: null, usageBytes: null });
  });

  it('只读态不发申请；设置页点击才绕过缓存重发', async () => {
    const { persist, persisted } = spies();
    persisted.mockResolvedValue(false);
    persist.mockResolvedValue(true);

    const read = await readStoragePersistence();
    expect(persist).not.toHaveBeenCalled();
    expect(read).toMatchObject({ persisted: false, requested: false });
    // 只读不缓存"未持久化"，避免把后续真实申请机会吃掉
    expect(peekStoragePersistence()).toBeNull();

    await ensureStoragePersisted();
    expect(persist).toHaveBeenCalledTimes(1);

    await requestStoragePersistence();
    expect(persist).toHaveBeenCalledTimes(2);
  });
});
