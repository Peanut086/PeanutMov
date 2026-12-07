import { beforeEach, describe, expect, it, vi } from 'vitest';

import { localRootRepo } from '@/db/repositories/localRootRepo';
import { appEvents } from '@/services/events';
import {
  __resetLocalRootService,
  isCheckStale,
  localRootIdOf,
  localRootService,
} from '@/services/localRootService';
import { LOCAL_ROOT_MAX_COUNT, LOCAL_ROOT_STALE_CHECK_MS } from '@/shared/constants';
import { AppError } from '@/shared/errors';
import type {
  LocalFsCapability,
  LocalPermissionDecision,
  LocalRootPickResult,
  LocalRootProbeResult,
  LocalRootRecord,
} from '@/types';

import { resetAll, tick } from './helpers';

/**
 * IM-01 本地目录根状态机（服务层）
 *
 * 这里测的是「状态机 + 事件 + 上限 + 取消」，不是真机授权：能力桥整体替掉，
 * IndexedDB 用真实的（记录要落库才算数，内存态骗不过冷启动）。
 * 三条最容易回归的行为单独钉住：
 * - 用户取消 = 什么都不发生（不落库、不报错、不广播）；
 * - 状态没翻转就不许再发事件（否则首页卡片与面板会互相刷爆）；
 * - 能力缺失要标成 `unsupported`，不能谎报成「你撤了授权」。
 */

interface FakeState {
  supported: boolean;
  reason: string | null;
  probeResult: LocalRootProbeResult;
  probeCalls: number;
  pickResult: LocalRootPickResult | null;
  pickCalls: number;
  accessDecision: LocalPermissionDecision;
  accessCalls: number;
  releaseCalls: number;
  releaseThrows: boolean;
}

const h = vi.hoisted(() => ({
  state: {
    supported: true,
    reason: null,
    probeResult: { ok: true, sampleCount: 5 },
    probeCalls: 0,
    pickResult: null,
    pickCalls: 0,
    accessDecision: 'granted',
    accessCalls: 0,
    releaseCalls: 0,
    releaseThrows: false,
  } as unknown as FakeState,
}));

vi.mock('@/native/localFs', () => ({
  LOCAL_ROOTS_PLUGIN: 'LocalRoots',
  getLocalFsProvider: () =>
    Promise.resolve({
      capability: async (): Promise<LocalFsCapability> => ({
        supported: h.state.supported,
        mode: h.state.supported ? 'fs-access' : 'none',
        reason: h.state.reason,
      }),
      pickRoot: async () => {
        h.state.pickCalls += 1;
        return h.state.pickResult;
      },
      listPersisted: async () => [],
      probe: async () => {
        h.state.probeCalls += 1;
        return h.state.probeResult;
      },
      requestAccess: async () => {
        h.state.accessCalls += 1;
        return h.state.accessDecision;
      },
      release: async () => {
        h.state.releaseCalls += 1;
        if (h.state.releaseThrows) throw new Error('revoke failed');
      },
    }),
}));

function permissionRequired(decision: LocalPermissionDecision | null = null): LocalRootProbeResult {
  return {
    ok: false,
    code: 'E_PERMISSION_REQUIRED',
    reason: decision ? `permission_${decision}` : 'permission_denied',
    decision,
  };
}

async function seed(uri: string, over: Partial<LocalRootRecord> = {}): Promise<LocalRootRecord> {
  const record: LocalRootRecord = {
    id: localRootIdOf(uri),
    platform: 'web',
    uri,
    displayName: 'Movies',
    state: 'checking',
    stateReason: null,
    stateCheckedAt: 1,
    lastScanAt: null,
    addedAt: 10,
    updatedAt: 10,
    handle: null,
    ...over,
  };
  await localRootRepo.save(record);
  return record;
}

describe('localRootService（IM-01 状态机）', () => {
  beforeEach(async () => {
    await resetAll();
    __resetLocalRootService();
    h.state.supported = true;
    h.state.reason = null;
    h.state.probeResult = { ok: true, sampleCount: 5 };
    h.state.probeCalls = 0;
    h.state.pickResult = null;
    h.state.pickCalls = 0;
    h.state.accessDecision = 'granted';
    h.state.accessCalls = 0;
    h.state.releaseCalls = 0;
    h.state.releaseThrows = false;
  });

  it('用户取消选择器：不落库、不抛错、不广播', async () => {
    const events: Array<{ rootId: string | null; state: string }> = [];
    appEvents.on('localRoots:changed', (p) => events.push(p));
    h.state.pickResult = null;

    await expect(localRootService.add()).resolves.toBeNull();
    await tick();
    expect(await localRootRepo.count()).toBe(0);
    expect(events).toEqual([]);
    expect(h.state.pickCalls).toBe(1);
    expect(h.state.probeCalls).toBe(0);
  });

  it('添加成功：先落库再核验，结构事件一次、状态翻转一次', async () => {
    const events: Array<{ rootId: string | null; state: string }> = [];
    appEvents.on('localRoots:changed', (p) => events.push(p));
    h.state.pickResult = { uri: 'local-fs:片库#n1', displayName: '片库', handle: null };

    const added = await localRootService.add();
    expect(added?.displayName).toBe('片库');
    expect(added?.state).toBe('granted');
    expect(added?.id).toBe(localRootIdOf('local-fs:片库#n1'));
    expect((await localRootRepo.get(added!.id))?.state).toBe('granted');
    expect(events.filter((e) => e.rootId === null)).toHaveLength(1);
    expect(events.filter((e) => e.rootId === added!.id)).toHaveLength(1);
  });

  it('选择器没给名字时按 uri 兜底，不把空串交给界面', async () => {
    h.state.pickResult = { uri: 'content://tree/primary:Movies', displayName: '', handle: null };
    const added = await localRootService.add();
    expect(added?.displayName).toBe('Movies');
  });

  it('授权被系统撤销 → revoked，且只在状态真的翻转时广播一次', async () => {
    const record = await seed('local-fs:Movies#r1');
    await localRootService.list();
    h.state.probeResult = permissionRequired(null);

    const events: Array<{ rootId: string | null }> = [];
    appEvents.on('localRoots:changed', (p) => events.push(p));

    await expect(localRootService.refresh(record.id)).resolves.toMatchObject({ state: 'revoked' });
    expect(events).toHaveLength(1);
    expect(events[0]?.rootId).toBe(record.id);

    // 状态没变就不再广播——这是"面板不被探针刷成幻灯片"的唯一保证
    await localRootService.refresh(record.id);
    expect(events).toHaveLength(1);
  });

  it('只是需要用户点一下确认 → needs_action（不等同于 revoked）', async () => {
    const record = await seed('local-fs:Movies#r2');
    await localRootService.list();
    h.state.probeResult = permissionRequired('prompt');
    await expect(localRootService.refresh(record.id)).resolves.toMatchObject({
      state: 'needs_action',
    });
  });

  it('授权还在但目录取不到 → missing，文案指向盘而不是授权', async () => {
    const record = await seed('local-fs:Movies#r3');
    await localRootService.list();
    h.state.probeResult = { ok: false, code: 'E_ROOT_UNAVAILABLE', reason: 'volume_unmounted' };
    await expect(localRootService.refresh(record.id)).resolves.toMatchObject({
      state: 'missing',
      stateReason: 'volume_unmounted',
    });
  });

  it('这一端没有能力：add 抛说明性错误，已有记录标 unsupported 而不是 revoked', async () => {
    const record = await seed('local-fs:Movies#r4');
    await localRootService.list();
    h.state.supported = false;
    h.state.reason = 'fs_access_api_missing';

    const error = await localRootService.add().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe('E_INVALID_STATE');
    expect(h.state.pickCalls).toBe(0);
    await expect(localRootService.refresh(record.id)).resolves.toMatchObject({
      state: 'unsupported',
      stateReason: 'fs_access_api_missing',
    });
  });

  it(`超过 ${LOCAL_ROOT_MAX_COUNT} 个根：拒绝且不拉起选择器`, async () => {
    for (let i = 0; i < LOCAL_ROOT_MAX_COUNT; i += 1) {
      await seed(`local-fs:Movies#${i}`);
    }
    await localRootService.list();
    h.state.pickResult = { uri: 'local-fs:Movies#extra', displayName: 'Movies', handle: null };

    const error = await localRootService.add().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).message).toContain(String(LOCAL_ROOT_MAX_COUNT));
    expect(h.state.pickCalls).toBe(0);
  });

  it('同一根的并发核验合并成一次探针', async () => {
    const record = await seed('local-fs:Movies#r5');
    await localRootService.list();
    await Promise.all([localRootService.refresh(record.id), localRootService.refresh(record.id)]);
    expect(h.state.probeCalls).toBe(1);
  });

  it('refreshAll 串行覆盖每个根，读不到的 id 安静返回 null', async () => {
    await seed('local-fs:A#1');
    await seed('local-fs:B#2');
    await localRootService.list();
    const all = await localRootService.refreshAll();
    expect(all).toHaveLength(2);
    expect(h.state.probeCalls).toBe(2);
    await expect(localRootService.refresh('lr-不存在')).resolves.toBeNull();
  });

  it('「重新授权」先问系统再探针定状态', async () => {
    const record = await seed('local-fs:Movies#r6', { state: 'revoked' });
    await localRootService.list();
    h.state.accessDecision = 'granted';
    const after = await localRootService.ensureRootAccess(record.id);
    expect(h.state.accessCalls).toBe(1);
    expect(after?.state).toBe('granted');
    expect((await localRootRepo.get(record.id))?.state).toBe('granted');
  });

  it('移除：释放授权、删记录、发结构事件；释放失败也照删', async () => {
    const record = await seed('local-fs:Movies#r7');
    await localRootService.list();
    const events: Array<{ rootId: string | null }> = [];
    appEvents.on('localRoots:changed', (p) => events.push(p));

    await expect(localRootService.remove(record.id)).resolves.toBe(true);
    expect(h.state.releaseCalls).toBe(1);
    expect(await localRootRepo.get(record.id)).toBeNull();
    expect(localRootService.roots.value.find((r) => r.id === record.id)).toBeUndefined();
    expect(events).toEqual([{ rootId: null, state: 'revoked', reason: 'removed' }]);

    // 撤销授权本身炸了也不能把"删除"卡住：否则用户连反悔都做不到
    h.state.releaseThrows = true;
    const second = await seed('local-fs:Movies#r8');
    __resetLocalRootService();
    await expect(localRootService.remove(second.id)).resolves.toBe(true);
    expect(await localRootRepo.get(second.id)).toBeNull();

    await expect(localRootService.remove(localRootIdOf('local-fs:没这条'))).resolves.toBe(false);
  });

  it('核验时间超过阈值才提示"可能已过期"', async () => {
    const fresh = await seed('local-fs:Movies#fresh', { stateCheckedAt: Date.now() });
    const stale = await seed('local-fs:Movies#stale', {
      stateCheckedAt: Date.now() - LOCAL_ROOT_STALE_CHECK_MS - 1,
    });
    expect(isCheckStale(fresh)).toBe(false);
    expect(isCheckStale(stale)).toBe(true);
  });

  // 真机实测撞到的缺陷（2026-12-07）：回前台会跑一次 refreshAll，探针拿的是内存缓存那行，
  // 整行回写会把扫描期间推进过的 activeScanId / scanGeneration 抹掉——在跑的那一轮从此卡在
  // 「扫描中」不动（代次闸门再也对不上）。这两条钉住「探针只改状态字段」。
  it('核验回写不得挤掉在跑扫描的代次闸门', async () => {
    const record = await seed('local-fs:Movies#fence');
    await localRootService.refreshAll();
    // 模拟扫描在此期间接管这个根
    await localRootRepo.save({ ...record, activeScanId: 'run-9', scanGeneration: 7 });

    const settled = await localRootService.refresh(record.id);

    expect(settled?.state).toBe('granted');
    const stored = await localRootRepo.get(record.id);
    expect(stored?.activeScanId).toBe('run-9');
    expect(stored?.scanGeneration).toBe(7);
  });

  it('重新授权同一目录时沿用库里的闸门字段，而不是缓存里那行旧的', async () => {
    const record = await seed('local-fs:Movies#fence2');
    await localRootService.refreshAll();
    await localRootRepo.save({
      ...record,
      activeScanId: 'run-10',
      scanGeneration: 4,
      lastScanAt: 555,
    });
    h.state.pickResult = { uri: record.uri, displayName: 'Movies', handle: null };

    const added = await localRootService.add();

    expect(added?.id).toBe(record.id);
    const stored = await localRootRepo.get(record.id);
    expect(stored?.activeScanId).toBe('run-10');
    expect(stored?.scanGeneration).toBe(4);
    expect(stored?.lastScanAt).toBe(555);
  });
});
