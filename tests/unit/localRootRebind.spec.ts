import { beforeEach, describe, expect, it, vi } from 'vitest';

import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { __resetLocalRootService, localRootService } from '@/services/localRootService';
import { AppError } from '@/shared/errors';
import type { LocalDirectoryHandle, LocalFsCapability, LocalRootRecord } from '@/types';

import { resetAll } from './helpers';

/**
 * MX-02 批次 B/C3：`revoked` 在 Web 端不再是死路，以及系统台账对账。
 *
 * 钉住的六条都是「做错就伤数据」的边界：
 * - 换绑只换句柄：`id` / `uri` / 扫描进度与代次闸门必须一个字节都不动——换 id 等于把用户
 *   已经扫出来的索引、播放进度、作品归组全丢掉；
 * - 抽检不像就拒接，且**接错的代价远大于让用户再点一次**，所以宁可抛错；
 * - 用户取消选择器不是故障（不落库、不报错、不改任何东西）；
 * - 原生端没有 `rebindHandle`：追问失败也只是安静地再核验一次，不能变成红色报错；
 * - 落库前按主键重读整行（`probeAndSettle` 同一条规矩），否则换绑这一等会把正在跑的
 *   扫描代次挤掉，扫描就此停在「扫描中」不动；
 * - 残留授权清理只放系统侧，某一条放开失败不中断整批，返回值只算真的放开的。
 *
 * `localRoots` 用内存表替掉真 IndexedDB：`toStorable` 走的是结构化克隆，而假句柄是带方法的
 * 普通对象、克隆不了（真浏览器的 `FileSystemDirectoryHandle` 是平台对象才克隆得动）。
 * 本例要证的是「服务层往库里写了哪几格」，内存表反而能把句柄的对象身份原样留住。
 */

interface FakeState {
  supported: boolean;
  reason: string | null;
  probeResult: {
    ok: boolean;
    sampleCount?: number;
    code?: 'E_PERMISSION_REQUIRED' | 'E_ROOT_UNAVAILABLE';
    reason?: string | null;
    decision?: 'granted' | 'prompt' | 'denied' | null;
  };
  accessDecision: 'granted' | 'prompt' | 'denied';
  rebindResult: { decision: 'granted' | 'prompt' | 'denied'; handle: LocalDirectoryHandle | null } | null;
  rebindCalls: number;
  persisted: Array<{ uri: string; displayName: string }>;
  released: string[];
  releaseThrowsFor: Set<string>;
  /** 假的 `localRoots` 表：save 时浅拷贝一份，断言读到的确实是写进去的值 */
  store: Map<string, LocalRootRecord>;
  /** provider 是否提供 `rebindHandle`：原生端的形状靠这个开关模拟 */
  withRebind: boolean;
}

const h = vi.hoisted(() => ({
  state: {
    supported: true,
    reason: null,
    probeResult: { ok: true, sampleCount: 5 },
    accessDecision: 'denied',
    rebindResult: null,
    rebindCalls: 0,
    persisted: [],
    released: [],
    releaseThrowsFor: new Set<string>(),
    store: new Map<string, LocalRootRecord>(),
    withRebind: true,
  } as unknown as FakeState,
}));

vi.mock('@/db/repositories/localRootRepo', () => ({
  localRootRepo: {
    get: async (id: string) => h.state.store.get(id) ?? null,
    list: async () => [...h.state.store.values()].sort((a, b) => a.addedAt - b.addedAt),
    save: async (record: LocalRootRecord) => {
      h.state.store.set(record.id, { ...record });
    },
    remove: async (id: string) => {
      h.state.store.delete(id);
    },
    count: async () => h.state.store.size,
    clear: async () => {
      h.state.store.clear();
    },
  },
}));

vi.mock('@/native/localFs', () => ({
  LOCAL_ROOTS_PLUGIN: 'LocalRoots',
  getLocalFsProvider: () => Promise.resolve(buildProvider()),
}));

function buildProvider(): Record<string, unknown> {
  const provider: Record<string, unknown> = {
    capability: async (): Promise<LocalFsCapability> => ({
      supported: h.state.supported,
      mode: h.state.supported ? 'fs-access' : 'none',
      reason: h.state.reason,
    }),
    pickRoot: async () => null,
    listPersisted: async () => h.state.persisted,
    probe: async () => h.state.probeResult,
    listChildren: async () => ({ entries: [], nextOffset: null }),
    requestAccess: async () => h.state.accessDecision,
    release: async (target: { uri: string }) => {
      if (h.state.releaseThrowsFor.has(target.uri)) throw new Error('revoke refused');
      h.state.released.push(target.uri);
    },
  };
  // 原生端刻意没有这一格：接口里它是可选的，缺了就走「安静核验」那条路
  if (h.state.withRebind) {
    provider.rebindHandle = async () => {
      h.state.rebindCalls += 1;
      return h.state.rebindResult ?? { decision: 'denied', handle: null };
    };
  }
  return provider;
}

/** 一枚能按相对路径下钻的假目录句柄；`files` 决定它「认为自己有什么」 */
function fakeDir(name: string, files: string[]): LocalDirectoryHandle {
  const nested = new Map<string, string[]>();
  for (const p of files) {
    const segs = p.split('/');
    if (segs.length > 1) {
      const kids = nested.get(segs[0]) ?? [];
      kids.push(segs.slice(1).join('/'));
      nested.set(segs[0], kids);
    }
  }
  return {
    name,
    getDirectoryHandle: async (child: string) => {
      const kids = nested.get(child);
      if (!kids) throw new Error('missing');
      return fakeDir(child, kids);
    },
    getFileHandle: async (child: string) => {
      if (!files.includes(child)) throw new Error('missing');
      return { name: child };
    },
  };
}

async function seed(id: string, over: Partial<LocalRootRecord> = {}): Promise<LocalRootRecord> {
  const record: LocalRootRecord = {
    id,
    platform: 'web',
    uri: `local-fs:Movies#${id}`,
    displayName: 'Movies',
    state: 'revoked',
    stateReason: 'permission_denied',
    stateCheckedAt: 1,
    lastScanAt: 20,
    addedAt: 10,
    updatedAt: 10,
    handle: null,
    activeScanId: 'scan-7',
    scanGeneration: 3,
    ...over,
  };
  await localRootRepo.save(record);
  return record;
}

/** 让服务层的缓存指向表里那条：`ensureRootAccess` 读的是缓存，不是直接读库 */
async function loadCache(): Promise<void> {
  __resetLocalRootService();
  await localRootService.list();
}

function indexedPaths(paths: string[]): void {
  vi.spyOn(localFileRepo, 'listByRoot').mockResolvedValue(
    paths.map((relativePath) => ({ relativePath }) as never),
  );
}

describe('localRootService.ensureRootAccess（MX-02 换绑）', () => {
  beforeEach(async () => {
    await resetAll();
    h.state.store.clear();
    vi.restoreAllMocks();
    h.state.supported = true;
    h.state.reason = null;
    h.state.probeResult = { ok: true, sampleCount: 5 };
    h.state.accessDecision = 'denied';
    h.state.rebindResult = null;
    h.state.rebindCalls = 0;
    h.state.persisted = [];
    h.state.released = [];
    h.state.releaseThrowsFor = new Set<string>();
    h.state.withRebind = true;
  });

  it('追问就拿到权限时，一次换绑都不会发起', async () => {
    h.state.accessDecision = 'granted';
    await seed('a1', { state: 'needs_action' });
    await loadCache();
    indexedPaths(['a.mp4']);

    const out = await localRootService.ensureRootAccess('a1');
    expect(h.state.rebindCalls).toBe(0);
    expect(out?.state).toBe('granted');
  });

  it('重新指认同一个目录：句柄换了，id / uri / 扫描进度与代次闸门一律不动', async () => {
    await seed('a2');
    await loadCache();
    indexedPaths(['a.mp4', 'sub/b.mkv']);
    const fresh = fakeDir('Movies', ['a.mp4', 'sub/b.mkv']);
    h.state.rebindResult = { decision: 'granted', handle: fresh };

    await localRootService.ensureRootAccess('a2');
    const after = h.state.store.get('a2')!;

    expect(h.state.rebindCalls).toBe(1);
    expect(after.id).toBe('a2');
    expect(after.uri).toBe('local-fs:Movies#a2');
    expect(after.activeScanId).toBe('scan-7');
    expect(after.scanGeneration).toBe(3);
    expect(after.lastScanAt).toBe(20);
    expect(after.handle).toBe(fresh);
  });

  it('新句柄与已索引路径对不上时抛错保持原样：绝不允许整片「文件丢失」', async () => {
    await seed('a3');
    await loadCache();
    indexedPaths(['a.mp4', 'sub/b.mkv']);
    h.state.rebindResult = { decision: 'granted', handle: fakeDir('Other', ['totally/different.mp4']) };

    await expect(localRootService.ensureRootAccess('a3')).rejects.toThrow(AppError);
    await expect(localRootService.ensureRootAccess('a3')).rejects.toThrow('对不上');

    expect(h.state.store.get('a3')!.handle).toBeNull();
  });

  it('还没扫过（无可对样本）时直接接回：这一下没有任何东西会对不上', async () => {
    await seed('a4', { lastScanAt: null });
    await loadCache();
    indexedPaths([]);
    const fresh = fakeDir('Movies', ['whatever.mp4']);
    h.state.rebindResult = { decision: 'granted', handle: fresh };

    await localRootService.ensureRootAccess('a4');
    expect(h.state.store.get('a4')!.handle).toBe(fresh);
  });

  it('抽检命中率低于 0.5 就拒接，等于阈值的接（宁可让用户再点一次）', async () => {
    const paths = ['a.mp4', 'b.mp4', 'c.mp4', 'd.mp4'];
    await seed('a7');
    await loadCache();
    indexedPaths(paths);
    // 只摸回 1/4：更像是「重选时挑到了别的目录」，接回去等于让整片索引变成「文件丢失」
    h.state.rebindResult = { decision: 'granted', handle: fakeDir('Movies', ['a.mp4']) };
    await expect(localRootService.ensureRootAccess('a7')).rejects.toThrow(AppError);
    expect(h.state.store.get('a7')!.handle).toBeNull();

    // 恰好 2/4 = 阈值：判定用的是「低于才拒」，边界上按「像」处理
    await seed('a8');
    await loadCache();
    indexedPaths(paths);
    h.state.rebindResult = { decision: 'granted', handle: fakeDir('Movies', ['a.mp4', 'b.mp4']) };
    await localRootService.ensureRootAccess('a8');
    expect(h.state.store.get('a8')!.handle).not.toBeNull();
  });

  it('用户取消选择器 = 什么都不改，也不报错（口径同添加目录）', async () => {
    await seed('a5');
    await loadCache();
    indexedPaths(['a.mp4']);
    h.state.probeResult = {
      ok: false,
      code: 'E_PERMISSION_REQUIRED',
      reason: 'permission_denied',
      decision: 'denied',
    };
    h.state.rebindResult = { decision: 'denied', handle: null };

    const out = await localRootService.ensureRootAccess('a5');
    expect(h.state.store.get('a5')!.handle).toBeNull();
    // 状态由探针定档：这里探针仍拿不到权限，所以还是 revoked——没有谎报成「已恢复」
    expect(out?.state).toBe('revoked');
  });

  it('原生端没有 rebindHandle：追问失败只是安静核验，不弹红字', async () => {
    h.state.withRebind = false;
    await seed('a6', { platform: 'android', uri: 'content://tree/doc#a6' });
    await loadCache();
    indexedPaths(['a.mp4']);
    h.state.probeResult = {
      ok: false,
      code: 'E_PERMISSION_REQUIRED',
      reason: 'permission_denied',
      decision: 'denied',
    };

    const out = await localRootService.ensureRootAccess('a6');
    expect(out?.state).toBe('revoked');
    expect(out?.id).toBe('a6');
  });

  it('换绑后再核验一次，状态由探针定档而不是由「我要回来」决定', async () => {
    await seed('d3');
    await loadCache();
    indexedPaths(['a.mp4']);
    h.state.rebindResult = { decision: 'granted', handle: fakeDir('Movies', ['a.mp4']) };
    h.state.probeResult = { ok: false, code: 'E_ROOT_UNAVAILABLE', reason: 'not_found', decision: null };

    const out = await localRootService.ensureRootAccess('d3');
    expect(out?.state).toBe('missing');
  });
});

describe('换绑落库的时序不变量', () => {
  beforeEach(async () => {
    await resetAll();
    h.state.store.clear();
    vi.restoreAllMocks();
    h.state.supported = true;
    h.state.probeResult = { ok: true, sampleCount: 5 };
    h.state.accessDecision = 'denied';
    h.state.rebindResult = null;
    h.state.rebindCalls = 0;
    h.state.persisted = [];
    h.state.released = [];
    h.state.releaseThrowsFor = new Set<string>();
    h.state.withRebind = true;
  });

  it('换绑等待期间扫描推进过的字段，落库时以库里最新整行为底，不回滚代次', async () => {
    await seed('d1');
    await loadCache();
    indexedPaths(['a.mp4']);
    const fresh = fakeDir('Movies', ['a.mp4']);
    h.state.rebindResult = { decision: 'granted', handle: fresh };

    // 抽检（换绑里唯一会等的一步）进行中，另一次写入把代次推进了：真机上就是扫描在后台跑
    vi.spyOn(localFileRepo, 'listByRoot').mockImplementation(async () => {
      const row = h.state.store.get('d1')!;
      h.state.store.set('d1', { ...row, scanGeneration: 99, activeScanId: 'scan-later' });
      return [{ relativePath: 'a.mp4' }] as never;
    });

    await localRootService.ensureRootAccess('d1');
    const after = h.state.store.get('d1')!;
    expect(after.scanGeneration).toBe(99);
    expect(after.activeScanId).toBe('scan-later');
    expect(after.handle).toBe(fresh);
  });

  it('抽检只读已入库路径、最多 60 条：换绑不该为了确认目录而扫全库', async () => {
    await seed('d2');
    await loadCache();
    const spy = vi.spyOn(localFileRepo, 'listByRoot').mockResolvedValue([]);
    h.state.rebindResult = { decision: 'granted', handle: fakeDir('Movies', []) };

    await localRootService.ensureRootAccess('d2');
    expect(spy).toHaveBeenCalledWith('d2', 60);
  });
});

describe('localRootService 残留授权对账（MX-02 决策 V2）', () => {
  beforeEach(async () => {
    await resetAll();
    h.state.store.clear();
    vi.restoreAllMocks();
    h.state.supported = true;
    h.state.probeResult = { ok: true, sampleCount: 5 };
    h.state.persisted = [];
    h.state.released = [];
    h.state.releaseThrowsFor = new Set<string>();
  });

  it('台账里多出来的那几条才算残留，正在用的根不会被列进来', async () => {
    await seed('b1');
    await loadCache();
    h.state.persisted = [
      { uri: 'local-fs:Movies#b1', displayName: 'Movies' },
      { uri: 'local-fs:Old#b9', displayName: 'Old' },
      { uri: '', displayName: '脏数据' },
    ];
    const orphans = await localRootService.listOrphanGrants();
    expect(orphans.map((o) => o.uri)).toEqual(['local-fs:Old#b9']);
  });

  it('清理只放系统侧，某条失败不中断整批，计数只算真放开的', async () => {
    await seed('b2');
    await loadCache();
    h.state.persisted = [
      { uri: 'local-fs:Old#c1', displayName: 'Old1' },
      { uri: 'local-fs:Old#c2', displayName: 'Old2' },
      { uri: 'local-fs:Movies#b2', displayName: 'Movies' },
    ];
    h.state.releaseThrowsFor = new Set(['local-fs:Old#c2']);

    const dropped = await localRootService.dropOrphanGrants();
    expect(dropped).toBe(1);
    expect(h.state.released).toEqual(['local-fs:Old#c1']);
    expect(h.state.store.get('b2')).toBeTruthy();
  });

  it('清理不发 localRoots:changed：库里一条都没动，广播只会让界面白刷一次', async () => {
    await seed('b3');
    await loadCache();
    h.state.persisted = [{ uri: 'local-fs:Old#c3', displayName: 'Old3' }];
    const { appEvents } = await import('@/services/events');
    const spy = vi.spyOn(appEvents, 'emit');

    await localRootService.dropOrphanGrants();
    expect(spy).not.toHaveBeenCalled();
  });
});
