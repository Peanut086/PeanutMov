import { beforeEach, describe, expect, it, vi } from 'vitest';

import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localParseOverrideRepo } from '@/db/repositories/localParseOverrideRepo';
import { localPosterOverrideRepo } from '@/db/repositories/localPosterOverrideRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { localScanIssueRepo } from '@/db/repositories/localScanIssueRepo';
import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { playbackProgressRepo } from '@/db/repositories/playbackProgressRepo';
import { relinkItemRepo } from '@/db/repositories/relinkItemRepo';
import { scanRunRepo } from '@/db/repositories/scanRunRepo';
import { workMetadataRepo } from '@/db/repositories/workMetadataRepo';
import { appEvents } from '@/services/events';
import { ignore, isIgnored } from '@/services/localScanIgnoreService';
import {
  __resetLocalScanService,
  depthOfPath,
  extOfName,
  isResumableScan,
  joinRelPath,
  kindOfExt,
  localScanService,
} from '@/services/localScanService';
import { __resetLocalRootService, localRootIdOf, localRootService } from '@/services/localRootService';
import { localWorkIdOf } from '@/services/localWorkProjectionService';
import { downloadProgressKeyOf, localFileVersionKeyOf, recordProgress } from '@/services/playbackProgressService';
import { LOCAL_SCAN_BATCH_SIZE, LOCAL_SCAN_ISSUE_CAP, LOCAL_SCAN_MAX_DEPTH } from '@/shared/constants';
import type { LocalEntry, LocalFsCapability, LocalRootRecord, LocalScanIssue, LocalScanRun, LocalScanState, PlaybackProgressRecord } from '@/types';

import { resetAll } from './helpers';

/**
 * IM-02 本地扫描状态机（服务层）
 *
 * 桥整体替掉（枚举是可控的假目录树），IndexedDB 用真的——游标、代次闸门、fileId 复用
 * 这三件事只有落库才算验证，内存态骗不过冷启动。钉住的回归面：
 * - 游标只在批边界推进，且与文件写入同事务（中断后不会"游标落后于已落库内容"）；
 * - 根被别的扫描接管时，旧轮次的批写整批丢弃；
 * - 重扫同一路径沿用 fileId（IM-03 的"改名保留身份"靠这一条）；
 * - 暂停/取消只在批边界生效，取消后已入库文件保留；
 * - 冷启动把上一进程的非终态 run 补标成 `interrupted`。
 */

interface FakeEntry {
  name: string;
  isDirectory: boolean;
  documentId?: string | null;
  size?: number | null;
}

interface FakeState {
  /** 目录相对路径 → 该目录的直接子项（'' 表示根） */
  dirs: Record<string, FakeEntry[]>;
  /** 枚举要抛错的目录路径 */
  failPaths: Set<string>;
  /** 抛错时带的原文（真机上桥的错误码就在这个串里） */
  failMessage: string;
  /** 抛错时附在 Error 上的 `code`（原生插件的 OS 错误码走这条，不在文案里） */
  failCode: string | null;
  /** 每次 listChildren 的入参，用于断言分页与下钻顺序 */
  calls: { path: string; offset: number | null; limit: number | undefined }[];
  /** 命中一条就执行一次并等它完成（用来在批中间改库，模拟接管/取消） */
  onCall: ((index: number) => void | Promise<void>) | null;
  supported: boolean;
  /** MX-02：根状态核验的次数与最后一次结论（扫描撞到权限类失败时会去核验一次） */
  probeCalls: number;
  probeOk: boolean;
}

const h = vi.hoisted(() => ({
  state: {
    dirs: {},
    failPaths: new Set<string>(),
    failMessage: 'E_ROOT_UNAVAILABLE',
    failCode: null,
    calls: [],
    onCall: null,
    supported: true,
    probeCalls: 0,
    probeOk: true,
  } as unknown as FakeState,
}));

vi.mock('@/native/localFs', () => ({
  LOCAL_FS_CAPABILITY_HINT: {},
  LOCAL_SCAN_CHILD_LIMIT: 2000,
  normalizeList: (entries: unknown[], nextOffset: number | null) => ({ entries, nextOffset }),
  getLocalFsProvider: () =>
    Promise.resolve({
      capability: async (): Promise<LocalFsCapability> => ({
        supported: h.state.supported,
        mode: h.state.supported ? 'fs-access' : 'none',
        reason: h.state.supported ? null : 'fs_access_missing',
      }),
      listChildren: async (
        _target: unknown,
        dir: { documentId: string | null; path: string },
        opts?: { offset?: number | null; limit?: number },
      ) => {
        const index = h.state.calls.length;
        h.state.calls.push({ path: dir.path, offset: opts?.offset ?? null, limit: opts?.limit });
        await h.state.onCall?.(index);
        if (h.state.failPaths.has(dir.path)) {
          const error = new Error(`${h.state.failMessage}：cannot read ${dir.path}`) as Error & {
            code?: string;
          };
          if (h.state.failCode) error.code = h.state.failCode;
          throw error;
        }
        const all = (h.state.dirs[dir.path] ?? []) as LocalEntry[];
        const offset = opts?.offset ?? 0;
        // 不传 limit 时一次给完，传了则严格按页给（真机上 provider 会自己夹上限）
        const take = opts?.limit == null ? all.length - offset : opts.limit;
        const slice = all.slice(offset, offset + take);
        const nextOffset = offset + take < all.length ? offset + take : null;
        const entries: LocalEntry[] = slice.map((e) => ({
          documentId: e.documentId === undefined ? `doc:${dir.path}/${e.name}` : e.documentId,
          name: e.name,
          isDirectory: e.isDirectory,
          mimeType: null,
          size: e.size ?? null,
          mtimeMs: null,
        }));
        return { entries, nextOffset };
      },
      // MX-02：扫描撞到权限类失败时会请根状态机核验一次，探针就是那次核验的落点
      probe: async () => {
        h.state.probeCalls += 1;
        return h.state.probeOk
          ? { ok: true, sampleCount: 5 }
          : { ok: false, code: 'E_PERMISSION_REQUIRED', reason: 'permission_denied', decision: 'denied' };
      },
    }),
}));

const file = (name: string, size: number | null = 1024): FakeEntry => ({ name, isDirectory: false, size });
const dir = (name: string): FakeEntry => ({ name, isDirectory: true });

async function seedRoot(uri = 'local-fs:primary:Movies', over: Partial<LocalRootRecord> = {}): Promise<string> {
  const id = localRootIdOf(uri);
  await localRootRepo.save({
    id,
    platform: 'web',
    uri,
    displayName: 'Movies',
    state: 'granted',
    stateReason: null,
    stateCheckedAt: 1,
    lastScanAt: null,
    addedAt: 10,
    updatedAt: 10,
    handle: null,
    ...over,
  });
  return id;
}

/** 造一棵两层小树：根 2 文件 + 1 目录，子目录 2 文件 */
function seedTree(): void {
  h.state.dirs = {
    '': [dir('MovieA'), file('a.mp4'), file('notes.txt')],
    MovieA: [file('MovieA.mkv'), file('zh.srt')],
  };
}

/** 递归把在途循环跑完（waitIdle 只等当前这一条循环链） */
async function drain(rootId: string): Promise<void> {
  await localScanService.waitIdle(rootId);
}

beforeEach(async () => {
  await resetAll();
  __resetLocalScanService();
  // 根状态机是进程内缓存：不清的话，上一例留下的 `roots` 会让本例的核验读到已经不存在的根
  __resetLocalRootService();
  h.state.dirs = {};
  h.state.failPaths = new Set();
  h.state.failMessage = 'E_ROOT_UNAVAILABLE';
  h.state.failCode = null;
  h.state.calls = [];
  h.state.onCall = null;
  h.state.supported = true;
  h.state.probeCalls = 0;
  h.state.probeOk = true;
});

describe('纯函数：路径与扩展名分类', () => {
  it('扩展名取末段并小写，无扩展名/结尾点返回空串', () => {
    expect(extOfName('Movie.MKV')).toBe('mkv');
    expect(extOfName('a.tar.gz')).toBe('gz');
    expect(extOfName('README')).toBe('');
    expect(extOfName('.nomedia')).toBe('');
    expect(extOfName('tail.')).toBe('');
  });

  it('白名单外不认识（决策 V3）', () => {
    expect(kindOfExt('mkv')).toBe('video');
    expect(kindOfExt('srt')).toBe('subtitle');
    expect(kindOfExt('nfo')).toBe('nfo');
    expect(kindOfExt('png')).toBe('image');
    expect(kindOfExt('txt')).toBeNull();
    expect(kindOfExt('')).toBeNull();
  });

  it('路径拼接统一斜杠且无前导斜杠，深度按段数算', () => {
    expect(joinRelPath('', 'MovieA')).toBe('MovieA');
    expect(joinRelPath('MovieA', '/bdmv')).toBe('MovieA/bdmv');
    expect(depthOfPath('')).toBe(0);
    expect(depthOfPath('a/b/c')).toBe(3);
  });
});

describe('完整一轮扫描', () => {
  it('按深度优先下钻、只落白名单条目，并把统计与根记录写对', async () => {
    const rootId = await seedRoot();
    seedTree();

    const run = await localScanService.scan(rootId);
    expect(run?.state).toBe('running');
    await drain(rootId);

    const done = localScanService.get(rootId);
    expect(done?.state).toBe('completed');
    expect(done?.finishedAt).not.toBeNull();
    // seen 只数文件类条目：目录走 dirs，不然同一个子项会被记两次
    // IM-03 的四类账由收尾对账补齐：干净走完的整轮才会写 missing / rematched
    expect(done?.stats).toEqual({
      seen: 4,
      written: 3,
      skippedByExt: 1,
      dirs: 2,
      failedDirs: 0,
      skippedByDepth: 0,
      added: 3,
      changed: 0,
      missing: 0,
      rematched: 0,
      unmatched: 0,
      permissionMarked: 0,
      hashSkipped: 0,
      // IM-04 批次 B：唯一那条白名单外的 `notes.txt` 随同一批留下逐条证据（计数仍是上面那格）
      issueExtKept: 1,
      issueDirKept: 0,
      // BUG-04 批次 C：首轮全是新增、没有旧条目可配，所以这一格是核算完的 0，不是"没核算"
      issueRematchKept: 0,
    });

    const entries = await localFileRepo.listByRoot(rootId, 50);
    expect(entries.map((e) => e.relativePath).sort()).toEqual(
      ['MovieA/MovieA.mkv', 'MovieA/zh.srt', 'a.mp4'].sort(),
    );
    expect(entries.length).toBe(3);
    expect(entries.find((e) => e.relativePath === 'a.mp4')?.kind).toBe('video');
    expect(entries.find((e) => e.relativePath === 'MovieA/zh.srt')?.kind).toBe('subtitle');

    const root = await localRootRepo.get(rootId);
    expect(root?.lastScanAt).not.toBeNull();
    expect(root?.activeScanId ?? null).toBeNull();
    expect(root?.scanGeneration).toBe(1);

    // 枚举次序：根 → 第一个子目录；子目录不传 offset（从头取），每批都带页大小
    expect(h.state.calls.map((c) => c.path)).toEqual(['', 'MovieA']);
    expect(h.state.calls.every((c) => c.limit === LOCAL_SCAN_BATCH_SIZE)).toBe(true);
  });

  it('大目录靠 nextOffset 原地续取，不提前弹栈', async () => {
    const rootId = await seedRoot();
    const many = Array.from({ length: LOCAL_SCAN_BATCH_SIZE + 2 }, (_, i) => file(`v${i}.mp4`));
    h.state.dirs = { '': many };

    await localScanService.scan(rootId);
    await drain(rootId);

    expect(h.state.calls).toEqual([
      { path: '', offset: null, limit: LOCAL_SCAN_BATCH_SIZE },
      { path: '', offset: LOCAL_SCAN_BATCH_SIZE, limit: LOCAL_SCAN_BATCH_SIZE },
    ]);
    const run = localScanService.get(rootId);
    expect(run?.state).toBe('completed');
    expect(run?.stats.written).toBe(LOCAL_SCAN_BATCH_SIZE + 2);
    expect(await localFileRepo.countByRoot(rootId)).toBe(LOCAL_SCAN_BATCH_SIZE + 2);
  });

  it('重扫同一路径沿用 fileId 与 firstSeenAt（决策 V2 的增量语义）', async () => {
    const rootId = await seedRoot();
    seedTree();
    await localScanService.scan(rootId);
    await drain(rootId);
    const first = await localFileRepo.listByRoot(rootId, 50);
    const firstById = new Map(first.map((e) => [e.relativePath, e]));

    // 内容"变了"：size 改一下，再扫一轮
    h.state.dirs = { ...h.state.dirs, '': [dir('MovieA'), file('a.mp4', 4096), file('notes.txt')] };
    await localScanService.scan(rootId);
    await drain(rootId);

    const second = await localFileRepo.listByRoot(rootId, 50);
    expect(second.length).toBe(first.length);
    for (const e of second) {
      const before = firstById.get(e.relativePath);
      expect(before).toBeTruthy();
      expect(e.id).toBe(before?.id);
      expect(e.firstSeenAt).toBe(before?.firstSeenAt);
      expect(e.lastSeenAt).toBeGreaterThanOrEqual(before?.lastSeenAt ?? 0);
    }
    expect(second.find((e) => e.relativePath === 'a.mp4')?.size).toBe(4096);
    // 每一轮都是新台账行，代次递增
    const runs = await scanRunRepo.listByRoot(rootId);
    expect(runs.length).toBe(2);
    expect(runs[0]?.generation).toBe(2);
    expect((await localRootRepo.get(rootId))?.scanGeneration).toBe(2);
  });

  it('documentId 变化但路径相同仍复用同一条记录', async () => {
    const rootId = await seedRoot();
    h.state.dirs = { '': [{ name: 'a.mp4', isDirectory: false, documentId: 'doc:v1', size: 10 }] };
    await localScanService.scan(rootId);
    await drain(rootId);
    const before = await localFileRepo.findByPath(rootId, 'a.mp4');
    expect(before[0]?.documentId).toBe('doc:v1');

    h.state.dirs = { '': [{ name: 'a.mp4', isDirectory: false, documentId: 'doc:v2', size: 11 }] };
    await localScanService.scan(rootId);
    await drain(rootId);
    const after = await localFileRepo.findByPath(rootId, 'a.mp4');
    expect(after.length).toBe(1);
    expect(after[0]?.id).toBe(before[0]?.id);
    expect(after[0]?.documentId).toBe('doc:v2');
  });
});

describe('暂停 / 取消 / 接管', () => {
  it('暂停停在批边界，游标留在库里；继续后同一轮跑完', async () => {
    const rootId = await seedRoot();
    const many = Array.from({ length: LOCAL_SCAN_BATCH_SIZE * 2 + 1 }, (_, i) => file(`v${i}.mp4`));
    h.state.dirs = { '': many };
    h.state.onCall = (index) => {
      if (index === 0) void localScanService.pause(rootId);
    };

    const run = await localScanService.scan(rootId);
    await drain(rootId);
    const paused = localScanService.get(rootId);
    expect(paused?.state).toBe('paused');
    expect(paused?.cursor.offset).toBe(LOCAL_SCAN_BATCH_SIZE);
    expect(paused?.id).toBe(run?.id);
    expect(await localFileRepo.countByRoot(rootId)).toBe(LOCAL_SCAN_BATCH_SIZE);
    // paused 不算终态：根仍归这一轮所有，才能"接着跑"
    expect((await localRootRepo.get(rootId))?.activeScanId).toBe(run?.id);
    expect(isResumableScan(paused as LocalScanRun)).toBe(true);

    h.state.onCall = null;
    await localScanService.resume(rootId);
    await drain(rootId);
    const done = localScanService.get(rootId);
    expect(done?.state).toBe('completed');
    expect(done?.id).toBe(run?.id);
    expect(done?.generation).toBe(1);
    expect(await localFileRepo.countByRoot(rootId)).toBe(LOCAL_SCAN_BATCH_SIZE * 2 + 1);
  });

  it('取消后已入库文件保留、游标作废，根放开写权限', async () => {
    const rootId = await seedRoot();
    const many = Array.from({ length: LOCAL_SCAN_BATCH_SIZE * 2 }, (_, i) => file(`v${i}.mp4`));
    h.state.dirs = { '': many };
    h.state.onCall = (index) => {
      if (index === 0) void localScanService.cancel(rootId);
    };
    await localScanService.scan(rootId);
    await drain(rootId);

    const run = localScanService.get(rootId);
    expect(run?.state).toBe('canceled');
    expect(run?.errorCode).toBe('E_CANCELED');
    expect(run?.finishedAt).not.toBeNull();
    expect(await localFileRepo.countByRoot(rootId)).toBe(LOCAL_SCAN_BATCH_SIZE);
    const root = await localRootRepo.get(rootId);
    expect(root?.activeScanId ?? null).toBeNull();
    // 取消的一轮不写"上次扫描"：它没扫完
    expect(root?.lastScanAt).toBeNull();
  });

  it('根被另一轮接管时，旧轮次的批写整批丢弃', async () => {
    const rootId = await seedRoot();
    const many = Array.from({ length: LOCAL_SCAN_BATCH_SIZE * 2 }, (_, i) => file(`v${i}.mp4`));
    h.state.dirs = { '': many };
    let firstRunId = '';
    h.state.onCall = (index) => {
      if (index !== 1) return;
      // 模拟第二个窗口接管：根指向别的 run、代次 +1，并把旧 run 补标成 interrupted
      return (async () => {
        const fresh = await localRootRepo.get(rootId);
        if (!fresh) return;
        await localRootRepo.save({ ...fresh, activeScanId: 'other-window', scanGeneration: 2 });
        const stale = await scanRunRepo.get(firstRunId);
        if (stale) await scanRunRepo.save({ ...stale, state: 'interrupted' });
      })();
    };

    const run = await localScanService.scan(rootId);
    firstRunId = run?.id ?? '';
    await drain(rootId);

    // 第一批照常落库，第二批被闸门挡下：文件数停在第一批，游标不再前进
    expect(await localFileRepo.countByRoot(rootId)).toBe(LOCAL_SCAN_BATCH_SIZE);
    const stored = await scanRunRepo.get(firstRunId);
    expect(stored?.state).toBe('interrupted');
    expect(stored?.cursor.offset).toBe(LOCAL_SCAN_BATCH_SIZE);
  });

  it('同一根重复点扫描只跑一轮（互斥）', async () => {
    const rootId = await seedRoot();
    seedTree();
    const a = await localScanService.scan(rootId);
    const b = await localScanService.scan(rootId);
    expect(b?.id).toBe(a?.id);
    await drain(rootId);
    expect((await scanRunRepo.listByRoot(rootId)).length).toBe(1);
  });

  it('能力缺失时不开轮次，直接把原因抛给界面', async () => {
    const rootId = await seedRoot();
    h.state.supported = false;
    seedTree();
    await expect(localScanService.scan(rootId)).rejects.toThrow(/当前端暂不支持/);
    expect(localScanService.get(rootId)).toBeNull();
  });
});

describe('中断补标与前后台（决策 V5）', () => {
  it('冷启动把上一进程留下的进行中记录补标为 interrupted，且保留根的归属', async () => {
    const rootId = await seedRoot();
    const now = Date.now();
    const orphan: LocalScanRun = {
      id: 'run-orphan',
      rootId,
      generation: 1,
      state: 'running',
      trigger: 'manual',
      cursor: { pendingDirs: [{ documentId: 'MovieA', path: 'MovieA' }], offset: 3 },
      stats: { seen: 9, written: 7, skippedByExt: 2, dirs: 1, failedDirs: 0, skippedByDepth: 0 },
      currentDir: 'MovieA',
      startedAt: now - 1000,
      updatedAt: now - 1000,
      finishedAt: null,
      errorCode: null,
      errorMessage: null,
    };
    await scanRunRepo.save(orphan);
    await localRootRepo.save({ ...(await localRootRepo.get(rootId))!, activeScanId: 'run-orphan', scanGeneration: 1 });

    expect(await localScanService.recoverInterrupted()).toBe(1);
    const back = await scanRunRepo.get('run-orphan');
    expect(back?.state).toBe('interrupted');
    expect(back?.cursor).toEqual(orphan.cursor);
    expect(back?.stats).toEqual(orphan.stats);
    expect((await localRootRepo.get(rootId))?.activeScanId).toBe('run-orphan');

    // 补标后从游标处继续：另起一轮并继承统计，界面不会因为"重来一轮"把进度清零
    // 游标里 offset=3：续扫要接着这个偏移往下取，前 3 个文件不该再枚举一遍
    h.state.dirs = {
      '': [dir('MovieA')],
      MovieA: Array.from({ length: 5 }, (_, i) => file(`go${i}.mp4`)),
    };
    const beforeCalls = h.state.calls.length;
    const resumed = await localScanService.resume(rootId);
    expect(resumed?.trigger).toBe('resume');
    expect(resumed?.generation).toBe(2);
    expect(resumed?.stats.written).toBe(7);
    expect(resumed?.cursor).toEqual({ pendingDirs: [{ documentId: 'MovieA', path: 'MovieA' }], offset: 3 });
    await drain(rootId);
    expect(localScanService.get(rootId)?.state).toBe('completed');
    expect(await localFileRepo.countByRoot(rootId)).toBe(2);
    expect(h.state.calls.slice(beforeCalls)).toEqual([{ path: 'MovieA', offset: 3, limit: LOCAL_SCAN_BATCH_SIZE }]);
    // 上一轮的进行中记录不会再被补标第二次
    expect(await localScanService.recoverInterrupted()).toBe(0);
  });

  it('回后台自动暂停在批边界，回前台只继续被自动暂停的那些', async () => {
    const rootId = await seedRoot();
    const many = Array.from({ length: LOCAL_SCAN_BATCH_SIZE * 2 }, (_, i) => file(`v${i}.mp4`));
    h.state.dirs = { '': many };
    let pausedByBackground = false;
    h.state.onCall = (index) => {
      if (index === 0 && !pausedByBackground) {
        pausedByBackground = true;
        localScanService.pauseForBackground();
      }
    };
    await localScanService.scan(rootId);
    await drain(rootId);
    expect(localScanService.get(rootId)?.state).toBe('paused');
    expect(localScanService.isRunning(rootId)).toBe(false);

    h.state.onCall = null;
    await localScanService.resumeFromForeground();
    await drain(rootId);
    expect(localScanService.get(rootId)?.state).toBe('completed');
  });

  it('用户手动暂停的，回前台不替他继续', async () => {
    const rootId = await seedRoot();
    const many = Array.from({ length: LOCAL_SCAN_BATCH_SIZE * 2 }, (_, i) => file(`v${i}.mp4`));
    h.state.dirs = { '': many };
    h.state.onCall = (index) => {
      if (index === 0) void localScanService.pause(rootId);
    };
    await localScanService.scan(rootId);
    await drain(rootId);
    expect(localScanService.get(rootId)?.state).toBe('paused');

    await localScanService.resumeFromForeground();
    expect(localScanService.get(rootId)?.state).toBe('paused');
    expect(localScanService.isRunning(rootId)).toBe(false);
  });
});

describe('故障与闸门', () => {
  it('根目录读不动 → 整轮 failed，并保留桥回来的错误码', async () => {
    const rootId = await seedRoot();
    seedTree();
    h.state.failPaths = new Set(['']);
    h.state.failMessage = 'E_PERMISSION_REQUIRED';
    await localScanService.scan(rootId);
    await drain(rootId);
    const run = localScanService.get(rootId);
    expect(run?.state).toBe('failed');
    expect(run?.errorCode).toBe('E_PERMISSION_REQUIRED');
    expect(run?.errorMessage).toContain('E_PERMISSION_REQUIRED');
    expect(await localFileRepo.countByRoot(rootId)).toBe(0);
    // 失败的一轮不占着根，也不冒充"上次扫描"
    expect((await localRootRepo.get(rootId))?.activeScanId ?? null).toBeNull();
    expect((await localRootRepo.get(rootId))?.lastScanAt).toBeNull();
  });

  it('认不出的报错按缺权限归类（口径同 IM-01 探针：宁可多问一次授权）', async () => {
    const rootId = await seedRoot();
    seedTree();
    h.state.failPaths = new Set(['']);
    h.state.failMessage = 'ContentResolver crashed';
    await localScanService.scan(rootId);
    await drain(rootId);
    expect(localScanService.get(rootId)?.errorCode).toBe('E_PERMISSION_REQUIRED');
  });

  /**
   * BUG-05：路径过长不是授权问题。旧口径把它并成 `E_PERMISSION_REQUIRED`，界面于是
   * 引导用户去重选目录、重新授权——回来还是同一个失败，而且报告页会念成「授权问题」。
   */
  it('路径过长（ENAMETOOLONG）单列一档，不再冒充缺权限', async () => {
    const rootId = await seedRoot();
    seedTree();
    h.state.failPaths = new Set(['']);
    h.state.failMessage = 'File name too long';
    await localScanService.scan(rootId);
    await drain(rootId);
    const run = localScanService.get(rootId);
    expect(run?.errorCode).toBe('E_NAME_TOO_LONG');
    expect(run?.errorMessage).toContain('路径过长');
    // 缺权限才会去核验根状态；路径过长是确定性失败，核验一次纯属误导
    expect(h.state.probeCalls).toBe(0);
  });

  it('原生插件的 OS-PLUG-FILE-0013 走 code 通道，子目录只记账且证据行留对码', async () => {
    const rootId = await seedRoot();
    seedTree();
    h.state.failPaths = new Set(['MovieA']);
    h.state.failMessage = 'readChildren failed';
    h.state.failCode = 'OS-PLUG-FILE-0013';
    await localScanService.scan(rootId);
    await drain(rootId);
    expect(localScanService.get(rootId)?.state).toBe('completed');
    const row = (await localScanIssueRepo.listByRoot(rootId)).find((r) => r.kind === 'dir_failed');
    expect(row?.code).toBe('E_NAME_TOO_LONG');
    expect(row?.relativePath).toBe('MovieA');
  });

  it('子目录读不动只记账，整轮仍能 completed', async () => {
    const rootId = await seedRoot();
    seedTree();
    h.state.failPaths = new Set(['MovieA']);
    await localScanService.scan(rootId);
    await drain(rootId);
    const run = localScanService.get(rootId);
    expect(run?.state).toBe('completed');
    expect(run?.stats).toMatchObject({ dirs: 2, failedDirs: 1 });
    expect(await localFileRepo.countByRoot(rootId)).toBe(1);
  });

  /* ---------- MX-02：撞到权限类失败时请根状态机核验一次 ---------- */

  it('权限类失败只核验一次根状态，多个坏目录不会把首页刷成幻灯片', async () => {
    const rootId = await seedRoot();
    h.state.dirs = { '': [dir('a'), dir('b'), file('x.mp4')], a: [], b: [] };
    h.state.failPaths = new Set(['a', 'b']);
    h.state.failMessage = 'E_PERMISSION_REQUIRED';
    h.state.probeOk = false;
    await localScanService.scan(rootId);
    await drain(rootId);
    expect(localScanService.get(rootId)?.state).toBe('completed');
    expect(h.state.probeCalls).toBe(1);
    // 核验的结论要落到根记录上：报告与根卡片必须说同一件事
    expect((await localRootRepo.get(rootId))?.state).toBe('revoked');
  });

  it('根级权限失败同样核验一次，之后整轮判失败', async () => {
    const rootId = await seedRoot();
    seedTree();
    h.state.failPaths = new Set(['']);
    h.state.failMessage = 'E_PERMISSION_REQUIRED';
    h.state.probeOk = false;
    await localScanService.scan(rootId);
    await drain(rootId);
    expect(localScanService.get(rootId)?.state).toBe('failed');
    expect(h.state.probeCalls).toBe(1);
  });

  it('目录消失（E_ROOT_UNAVAILABLE）不去核验根：那不是授权问题', async () => {
    const rootId = await seedRoot();
    h.state.dirs = { '': [dir('a'), file('x.mp4')], a: [] };
    h.state.failPaths = new Set(['a']);
    await localScanService.scan(rootId);
    await drain(rootId);
    expect(localScanService.get(rootId)?.state).toBe('completed');
    expect(h.state.probeCalls).toBe(0);
    expect((await localRootRepo.get(rootId))?.state).toBe('granted');
  });

  it('核验本身炸了也不影响扫描结论（探针失败不该让扫描背锅）', async () => {
    const rootId = await seedRoot();
    h.state.dirs = { '': [dir('a'), file('x.mp4')], a: [] };
    h.state.failPaths = new Set(['a']);
    h.state.failMessage = 'E_PERMISSION_REQUIRED';
    const spy = vi.spyOn(localRootService, 'refresh').mockRejectedValue(new Error('probe blew up'));
    await localScanService.scan(rootId);
    await drain(rootId);
    expect(spy).toHaveBeenCalledTimes(1);
    const run = localScanService.get(rootId);
    expect(run?.state).toBe('completed');
    expect(run?.stats).toMatchObject({ failedDirs: 1 });
    spy.mockRestore();
  });

  it('每个目录都读不动时不谎报完成', async () => {
    const rootId = await seedRoot();
    h.state.dirs = { '': [dir('a'), dir('b')], a: [], b: [] };
    h.state.failPaths = new Set(['a', 'b']);
    await localScanService.scan(rootId);
    await drain(rootId);
    const run = localScanService.get(rootId);
    // 根目录读成功了，所以不算"全部失败"；但失败数要如实留在统计里
    expect(run?.state).toBe('completed');
    expect(run?.stats).toMatchObject({ dirs: 3, failedDirs: 2 });
  });

  it('超过深度上限的目录不进入，单独记 skippedByDepth', async () => {
    const rootId = await seedRoot();
    const deep = 'd'.repeat(1);
    const chain: Record<string, FakeEntry[]> = {};
    let path = '';
    for (let i = 0; i < LOCAL_SCAN_MAX_DEPTH + 3; i += 1) {
      const child = `${deep}${i}`;
      const next = joinRelPath(path, child);
      chain[path] = [dir(child), file(`keep${i}.mp4`)];
      path = next;
    }
    h.state.dirs = chain;
    await localScanService.scan(rootId);
    await drain(rootId);
    const run = localScanService.get(rootId);
    expect(run?.state).toBe('completed');
    expect(run?.stats.skippedByDepth).toBeGreaterThan(0);
    const entries = await localFileRepo.listByRoot(rootId, 500);
    const maxDepth = Math.max(...entries.map((e) => depthOfPath(e.relativePath.replace(/[^/]*$/, ''))));
    expect(maxDepth).toBeLessThanOrEqual(LOCAL_SCAN_MAX_DEPTH);
  });

  it('根移除时索引、台账与派生表一起清掉', async () => {
    const rootId = await seedRoot();
    seedTree();
    await localScanService.scan(rootId);
    await drain(rootId);
    expect(await localFileRepo.countByRoot(rootId)).toBeGreaterThan(0);

    // 两张派生表（HM-02B 投影 / MD-02 元数据）与索引同属这个根：漏删就是永远 join 不上的死行
    await localWorksRepo.replaceRoot(rootId, [
      {
        workId: localWorkIdOf(rootId, 'a'),
        rootId,
        dirPath: 'a',
        title: 'a',
        fileCount: 1,
        subtitleCount: 0,
        hasSubtitle: false,
        hasMissing: false,
        hasPermissionIssue: false,
        availableCount: 1,
        lastScannedAt: 100,
        sourceRunId: 'run-1',
        scanGeneration: 1,
        builtAt: 100,
      },
    ]);
    await workMetadataRepo.replaceRoot(rootId, [
      {
        workId: localWorkIdOf(rootId, 'a'),
        rootId,
        dirPath: 'a',
        year: 1997,
        mediaKind: 'movie',
        provenance: { year: { source: 'nfo', confidence: 1, updatedAt: 100 } },
        nfoPath: 'a/tvshow.nfo',
        nfoFileId: 'lf-a',
        nfoRevision: 1,
        builtAt: 100,
        sourceRunId: 'run-1',
        scanGeneration: 1,
      },
    ]);

    // HI-03 批次 C（决策 U4）：整根移除前这个根有三族进度各一行。
    // 本地那族只该被标 `missing`，别的根与不随根消失的下载行都不该被牵连。
    const video = (await localFileRepo.listByRoot(rootId, 50)).find((e) => e.kind === 'video')!;
    const localKey = localFileVersionKeyOf(video.id);
    await recordProgress({ origin: 'local', fileId: video.id, rootId, episodeNumber: 1, title: 'a', positionSec: 400, durationSec: 600, finished: false });
    await recordProgress({ origin: 'local', fileId: 'file-other-root', rootId: 'root-other', episodeNumber: 1, title: '别的根', positionSec: 100, durationSec: 600, finished: false });
    await recordProgress({ origin: 'download', taskId: 'task-other', episodeNumber: 1, title: '下载的任务', positionSec: 200, durationSec: 600, finished: false });
    expect(await playbackProgressRepo.count()).toBe(3);
    // IM-04 批次 C：清账前种两条忽略，一条挂在本根、一条挂在别的根
    await ignore(rootId, 'MovieA', '不想再提醒');
    await ignore('root-other', 'MovieA');

    await localScanService.purgeRoot(rootId);
    expect(await localFileRepo.countByRoot(rootId)).toBe(0);
    expect(await scanRunRepo.listByRoot(rootId)).toEqual([]);
    // IM-04 批次 B：逐条证据跟着根走。台账清了证据没清，报告的样本就会指向已经不存在的条目
    expect(await localScanIssueRepo.listByRoot(rootId)).toEqual([]);
    // IM-04 批次 C：本根的忽略记录一起清，别的根的同名路径不受牵连
    expect(await isIgnored(rootId, 'MovieA')).toBe(false);
    expect(await isIgnored('root-other', 'MovieA')).toBe(true);
    expect(await localWorksRepo.countByRoot(rootId)).toBe(0);
    expect(await workMetadataRepo.countByRoot(rootId)).toBe(0);
    expect(localScanService.get(rootId)).toBeNull();

    // 进度一条都没删（决策 U4）：删行等于把「看到第 40 分钟」这个唯一事实一起销毁
    expect(await playbackProgressRepo.count()).toBe(3);
    expect(await playbackProgressRepo.get(localKey)).toMatchObject({ availability: 'missing', positionSec: 400 });
    expect(await playbackProgressRepo.get(localFileVersionKeyOf('file-other-root'))).toMatchObject({ availability: 'available' });
    expect(await playbackProgressRepo.get(downloadProgressKeyOf('task-other'))).toMatchObject({ availability: 'available' });
  });

  it('整根移除后同 fileId 再写一次即翻回可用（重挂自动清标记，不靠额外开关）', async () => {
    const rootId = await seedRoot();
    seedTree();
    await localScanService.scan(rootId);
    await drain(rootId);
    const video = (await localFileRepo.listByRoot(rootId, 50)).find((e) => e.kind === 'video')!;

    await recordProgress({ origin: 'local', fileId: video.id, rootId, episodeNumber: 1, title: 'a', positionSec: 400, durationSec: 600, finished: false });
    await localScanService.purgeRoot(rootId);
    expect(await playbackProgressRepo.get(localFileVersionKeyOf(video.id))).toMatchObject({ availability: 'missing' });

    // 根记录还在时重扫会沿用同一 `fileId`（IM-03），于是下一次续写自动把标记翻回来
    await recordProgress({ origin: 'local', fileId: video.id, rootId, episodeNumber: 1, title: 'a', positionSec: 430, durationSec: 600, finished: false });
    const row = await playbackProgressRepo.get(localFileVersionKeyOf(video.id));
    expect(row).toMatchObject({ availability: 'available', positionSec: 430 });
    // 只翻标记，不叠行：一行 = 一个版本是本表的不变量
    expect(await playbackProgressRepo.count()).toBe(1);
  });
});

describe('事件', () => {
  it('每批一条 progress，状态翻转才一条 changed', async () => {
    const rootId = await seedRoot();
    h.state.dirs = { '': Array.from({ length: LOCAL_SCAN_BATCH_SIZE + 1 }, (_, i) => file(`v${i}.mp4`)) };
    const progress: LocalScanState[] = [];
    const changed: LocalScanState[] = [];
    const off1 = appEvents.on('localScan:progress', (p) => progress.push(p.state));
    const off2 = appEvents.on('localScan:changed', (c) => changed.push(c.state as LocalScanState));
    await localScanService.scan(rootId);
    await drain(rootId);
    off1();
    off2();
    expect(progress.length).toBe(2);
    expect(changed).toEqual(['running', 'completed']);
  });
});

/**
 * IM-04 批次 B：逐条证据落账（`localScanIssues`，DB v17）
 *
 * 台账只有「本轮跳过 N 个扩展名、读不动 M 个目录」这种数字，报告要给出「是哪几条」就必须有证据表。
 * 这一节钉的是证据表与扫描状态机的接缝——四处最容易错的地方：
 * ① 证据与文件写入、游标推进同事务，闸门丢掉那批时证据也一起不算；
 * ② 整根重扫清账（本轮还没走到的失败不能冒充本轮的），续扫不清（同一轮的延续）；
 * ③ 触顶只停写样本，台账计数仍是全量——报告的「共 N 条」取台账，取样本就会少报；
 * ④ 目录级证据带**分类后**的错误码，报告层据此把「要重新授权」和「文件没了」分开排。
 */
describe('IM-04 批次 B：逐条证据落账（localScanIssues）', () => {
  /** 仓储只有一个 `by-root` 索引，顺序由主键（哈希）决定；断言前自己排（排序是调用方的事） */
  const ordered = (rows: LocalScanIssue[]) =>
    [...rows].sort((a, b) => a.kind.localeCompare(b.kind) || a.relativePath.localeCompare(b.relativePath));

  it('不支持的扩展名留条目级证据：相对路径 + 扩展名，没有错误码', async () => {
    const rootId = await seedRoot();
    seedTree();
    const run = await localScanService.scan(rootId);
    await drain(rootId);

    const rows = await localScanIssueRepo.listByRoot(rootId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      rootId,
      runId: run?.id,
      kind: 'ext_skipped',
      relativePath: 'notes.txt',
      code: null,
      detail: 'txt',
    });
    expect(rows[0]?.at).toBeGreaterThan(0);
    // 证据条数与台账计数在这一轮里相等（未触顶时应当如此，报告的差额提示靠这两个数）
    expect(localScanService.get(rootId)?.stats).toMatchObject({ skippedByExt: 1, issueExtKept: 1 });
  });

  it('读不动的目录留目录级证据，错误码是分类后的那个', async () => {
    const rootId = await seedRoot();
    seedTree();
    h.state.failPaths = new Set(['MovieA']);
    h.state.failMessage = 'SecurityError：grant me';
    await localScanService.scan(rootId);
    await drain(rootId);

    expect(ordered(await localScanIssueRepo.listByRoot(rootId)).map((r) => [r.kind, r.relativePath, r.code])).toEqual([
      ['dir_failed', 'MovieA', 'E_PERMISSION_REQUIRED'],
      ['ext_skipped', 'notes.txt', null],
    ]);
    // 原文留在 detail 里，界面不直接展示（真机的串可能很长且是英文）
    const dirRow = (await localScanIssueRepo.listByRoot(rootId)).find((r) => r.kind === 'dir_failed');
    expect(dirRow?.detail).toContain('SecurityError');
    expect(dirRow?.relativePath).toBe('MovieA');
    expect(localScanService.get(rootId)?.stats).toMatchObject({ failedDirs: 1, issueDirKept: 1 });
    // 权限类目录仍进 `permissionDirs`：批次 A 的「需重新授权」口径不能因为本表换实现
    expect(localScanService.get(rootId)?.permissionDirs).toContain('MovieA');
  });

  it('读不动但不是权限问题：错误码原样进证据，授权清单不收它', async () => {
    const rootId = await seedRoot();
    seedTree();
    // 默认串含 `E_ROOT_UNAVAILABLE`（真机上目录被删/移动就是这类），按分类口径不判成缺权限
    h.state.failPaths = new Set(['MovieA']);
    await localScanService.scan(rootId);
    await drain(rootId);

    const dirRow = (await localScanIssueRepo.listByRoot(rootId)).find((r) => r.kind === 'dir_failed');
    expect(dirRow).toMatchObject({ code: 'E_ROOT_UNAVAILABLE', relativePath: 'MovieA' });
    // 非权限失败不该混进「要重新授权」那份清单，否则用户按引导去授权也解决不了
    expect(localScanService.get(rootId)?.permissionDirs ?? []).toEqual([]);
    expect(localScanService.get(rootId)?.stats).toMatchObject({ failedDirs: 1, issueDirKept: 1 });
  });

  it('根本身读不动是整轮 failed，不冒充"一个坏目录"的证据', async () => {
    const rootId = await seedRoot();
    seedTree();
    h.state.failPaths = new Set(['']);
    await localScanService.scan(rootId);
    await drain(rootId);

    expect(localScanService.get(rootId)?.state).toBe('failed');
    expect(await localScanIssueRepo.listByRoot(rootId)).toEqual([]);
  });

  it('整根重扫前清掉上一轮证据：本轮没走到的失败不算本轮的', async () => {
    const rootId = await seedRoot();
    seedTree();
    h.state.failPaths = new Set(['MovieA']);
    await localScanService.scan(rootId);
    await drain(rootId);
    expect(await localScanIssueRepo.listByRoot(rootId)).toHaveLength(2);

    // 授权修好后再扫一轮：报告这时只该说「还有一个不支持的扩展名」
    h.state.failPaths = new Set();
    await localScanService.scan(rootId);
    await drain(rootId);
    expect((await localScanIssueRepo.listByRoot(rootId)).map((r) => r.relativePath)).toEqual(['notes.txt']);
    expect(localScanService.get(rootId)?.stats).toMatchObject({ failedDirs: 0, issueDirKept: 0, issueExtKept: 1 });
  });

  it('续扫换轮不清证据，也不因重放翻倍', async () => {
    const rootId = await seedRoot();
    const many = [
      file('notes.txt'),
      ...Array.from({ length: LOCAL_SCAN_BATCH_SIZE * 2 - 1 }, (_, i) => file(`v${i}.mp4`)),
    ];
    h.state.dirs = { '': many };
    let firstRunId = '';
    h.state.onCall = (index) => {
      if (index !== 1) return;
      return (async () => {
        const fresh = await localRootRepo.get(rootId);
        if (!fresh) return;
        await localRootRepo.save({ ...fresh, activeScanId: 'other-window', scanGeneration: 2 });
        const stale = await scanRunRepo.get(firstRunId);
        if (stale) await scanRunRepo.save({ ...stale, state: 'interrupted' });
      })();
    };

    const run = await localScanService.scan(rootId);
    firstRunId = run?.id ?? '';
    await drain(rootId);
    // 第一批的证据已落账，第二批整批丢弃
    expect((await localScanIssueRepo.listByRoot(rootId)).map((r) => r.runId)).toEqual([firstRunId]);

    h.state.onCall = null;
    const again = await localScanService.resume(rootId);
    await drain(rootId);
    // 续扫另起一轮（游标继承），上一轮攒下的证据仍然成立，所以既不清也不复制
    expect(again?.id).not.toBe(firstRunId);
    expect(localScanService.get(rootId)?.stats.issueExtKept).toBe(1);
    expect(await localScanIssueRepo.listByRoot(rootId)).toHaveLength(1);
  });

  it('证据触顶只停写样本：台账计数仍是全量，报告的分母不会因此少报', async () => {
    const rootId = await seedRoot();
    const total = LOCAL_SCAN_ISSUE_CAP + 5;
    h.state.dirs = { '': Array.from({ length: total }, (_, i) => file(`t${i}.txt`)) };
    await localScanService.scan(rootId);
    await drain(rootId);

    const rows = await localScanIssueRepo.listByRoot(rootId);
    expect(rows).toHaveLength(LOCAL_SCAN_ISSUE_CAP);
    expect(new Set(rows.map((r) => r.kind))).toEqual(new Set(['ext_skipped']));
    const run = localScanService.get(rootId);
    expect(run?.stats).toMatchObject({ issueExtKept: LOCAL_SCAN_ISSUE_CAP, skippedByExt: total });
    expect(run?.state).toBe('completed');
  });

  it('闸门丢弃的批不留下证据：被否掉的写入不该出现在报告里', async () => {
    const rootId = await seedRoot();
    const many = [
      ...Array.from({ length: LOCAL_SCAN_BATCH_SIZE }, (_, i) => file(`v${i}.mp4`)),
      ...Array.from({ length: LOCAL_SCAN_BATCH_SIZE - 1 }, (_, i) => file(`w${i}.mp4`)),
      file('late.txt'),
    ];
    h.state.dirs = { '': many };
    let firstRunId = '';
    h.state.onCall = (index) => {
      if (index !== 1) return;
      return (async () => {
        const fresh = await localRootRepo.get(rootId);
        if (!fresh) return;
        await localRootRepo.save({ ...fresh, activeScanId: 'other-window', scanGeneration: 2 });
        const stale = await scanRunRepo.get(firstRunId);
        if (stale) await scanRunRepo.save({ ...stale, state: 'interrupted' });
      })();
    };

    const run = await localScanService.scan(rootId);
    firstRunId = run?.id ?? '';
    await drain(rootId);

    expect(await localFileRepo.countByRoot(rootId)).toBe(LOCAL_SCAN_BATCH_SIZE);
    expect(await localScanIssueRepo.listByRoot(rootId)).toEqual([]);
    expect((await scanRunRepo.get(firstRunId))?.stats.issueExtKept ?? 0).toBe(0);
  });
});

/**
 * BUG-03 批次 B：同路径重复行归并
 *
 * 归并是本专项唯一会**删 `localFiles` 行**的改动，全部风险在「被删那条 id 身上挂着用户的话」：
 * 逐版本进度、解析确认、封面指定三族都以 `fileId` 为键（`localScanIssues` 钉的是路径，所以不动）。
 * 这一节钉住五件事：
 * - 留下的是本轮 documentId 命中并续写过的那条，不是「看起来新一点」的那条；
 * - 三族用户数据要么跟着活下来的行，要么按新者胜取舍，绝不随归并静默丢失；
 * - 指向死行的 `relinkItems` 一起清掉（留着就是「等一个已经不存在的行」那种死账）；
 * - 归并只发生一次：第二轮没有重复可并，台账那格随之缺省；
 * - 归并不吃干净轮闸门（两条同路径行是在场证据），但脏轮照常不标缺失。
 *
 * 进度行直接写 `playbackProgressRepo` 而不走 `recordProgress`：归并的判定只看 `updatedAt` 的先后，
 * 测试要的是可控的大小关系，真链路在同一毫秒内落库会分不出胜负（同 HI-03 的用例口径）。
 */
describe('同路径重复行归并（BUG-03 批次 B）', () => {
  /** 把本轮扫到的一条复制成同路径的第二行 —— MX-02 决策 U6 之前攒下的存量重复就是这个形状 */
  async function seedDuplicate(rootId: string, relativePath: string, id: string): Promise<string> {
    const origin = (await localFileRepo.listByRoot(rootId, 50)).find((e) => e.relativePath === relativePath)!;
    await localFileRepo.putBatch([
      {
        ...origin,
        id,
        documentId: `doc:stale:${relativePath}`,
        firstSeenAt: origin.firstSeenAt + 1_000,
        lastSeenAt: origin.lastSeenAt + 1_000,
      },
    ]);
    return id;
  }

  async function seedProgress(fileId: string, rootId: string, over: Partial<PlaybackProgressRecord> = {}) {
    await playbackProgressRepo.saveMany([
      {
        id: localFileVersionKeyOf(fileId),
        origin: 'local',
        showKey: 'show:movie-a',
        season: null,
        episodeNumber: 1,
        episodeId: null,
        sourceId: null,
        mediaId: null,
        lineId: null,
        taskId: null,
        fileId,
        fileRevision: 1,
        rootId,
        positionSec: 400,
        durationSec: 600,
        finished: false,
        availability: 'available',
        rev: 1,
        sessionId: 'sess-1',
        title: 'MovieA',
        createdAt: 100,
        updatedAt: 100,
        ...over,
      },
    ]);
  }

  async function seedParseOverride(fileId: string, rootId: string, relativePath: string, title: string) {
    await localParseOverrideRepo.save({
      fileId,
      rootId,
      relativePath,
      name: relativePath.slice(relativePath.lastIndexOf('/') + 1),
      revision: 1,
      patch: { title },
      confirmedAt: 100,
    });
  }

  async function seedPosterOverride(fileId: string, rootId: string, dirPath: string, name: string) {
    await localPosterOverrideRepo.restoreMany([
      { fileId, rootId, dirPath, name, revision: 1, pickedAt: 100 },
    ]);
  }

  async function seedRelink(id: string, rootId: string, fileId: string | null) {
    await relinkItemRepo.saveMany([
      {
        id,
        sessionId: 'sess-1',
        kind: 'localProgress',
        rootIndex: 0,
        portableKey: `pk:${id}`,
        rootName: 'Movies',
        rootId,
        fileId,
        workId: null,
        match: 'matched',
        matchLevel: 'path',
        payload: {},
        note: null,
        createdAt: 100,
        updatedAt: 100,
      },
    ]);
  }

  /** 先跑一轮建立身份，再把两条路径各造一个重复行（此时还没归并，等调用方自己续扫） */
  async function makeTwoDuplicates(rootId: string) {
    seedTree();
    await localScanService.scan(rootId);
    await drain(rootId);
    const rows = await localFileRepo.listByRoot(rootId, 50);
    const keepA = rows.find((e) => e.relativePath === 'a.mp4')!;
    const keepB = rows.find((e) => e.relativePath === 'MovieA/MovieA.mkv')!;
    const dropA = await seedDuplicate(rootId, 'a.mp4', 'dup-a');
    const dropB = await seedDuplicate(rootId, 'MovieA/MovieA.mkv', 'dup-b');
    return { keepA: keepA.id, keepB: keepB.id, dropA, dropB };
  }

  it('两条同路径行并成一条，留下的是本轮续写的那条', async () => {
    const rootId = await seedRoot();
    seedTree();
    await localScanService.scan(rootId);
    await drain(rootId);
    const keep = (await localFileRepo.listByRoot(rootId, 50)).find((e) => e.relativePath === 'a.mp4')!;
    const drop = await seedDuplicate(rootId, 'a.mp4', 'dup-a');
    expect(await localFileRepo.countByRoot(rootId)).toBe(4);

    const run = await localScanService.scan(rootId);
    await drain(rootId);

    expect(await localFileRepo.findByPath(rootId, 'a.mp4')).toMatchObject([{ id: keep.id }]);
    expect(await localFileRepo.get(drop)).toBeNull();
    expect(await localFileRepo.countByRoot(rootId)).toBe(3);
    const ledger = await scanRunRepo.get(run?.id ?? '');
    expect(ledger?.stats.duplicatesMerged).toBe(1);
    // 这一组什么都没挂，搬的账当然是 0 ——虚报「搬了」比不报更难查
    expect(ledger?.stats.duplicateDataMoved).toBe(0);
    // 旧行没被标 missing 就消失了：它是在归并里退场的，不是「文件不见了」
    expect((await localFileRepo.listByRoot(rootId, 50)).every((e) => e.availability === 'available')).toBe(true);
  });

  it('进度跟着活下来的那一行走：keep 没有就改键搬，两边都有则新者胜', async () => {
    const rootId = await seedRoot();
    const { keepA, keepB, dropA, dropB } = await makeTwoDuplicates(rootId);

    // A：只有旧行有位置。「看到第 400 秒」是用户唯一的事实，改键搬到幸存行（决策 U4 的同一条理由）
    await seedProgress(dropA, rootId, { positionSec: 400, updatedAt: 900 });
    // B：两边都有，keep 那份更新（1_000 > 500）⇒ 留 keep、丢 drop，且这一笔不记进「搬了」
    await seedProgress(keepB, rootId, { positionSec: 210, updatedAt: 1_000 });
    await seedProgress(dropB, rootId, { positionSec: 90, updatedAt: 500 });

    const run = await localScanService.scan(rootId);
    await drain(rootId);

    const ledger = await scanRunRepo.get(run?.id ?? '');
    expect(ledger?.stats.duplicatesMerged).toBe(2);
    expect(ledger?.stats.duplicateDataMoved).toBe(1);
    expect(await playbackProgressRepo.get(localFileVersionKeyOf(keepA))).toMatchObject({
      fileId: keepA,
      positionSec: 400,
      updatedAt: 900,
    });
    expect(await playbackProgressRepo.get(localFileVersionKeyOf(keepB))).toMatchObject({
      positionSec: 210,
      updatedAt: 1_000,
    });
    // 死 id 上的行一条都不留，否则下一轮又冒出一条 join 不上的进度
    expect(await playbackProgressRepo.get(localFileVersionKeyOf(dropA))).toBeNull();
    expect(await playbackProgressRepo.get(localFileVersionKeyOf(dropB))).toBeNull();
    // 一搬一丢之间没多出行：一行 = 一个版本是本表的不变量
    expect(await playbackProgressRepo.count()).toBe(2);
  });

  it('覆盖表按「keep 那份才是用户看得见的那一份」取舍：冲突丢 drop，缺位改键搬过去', async () => {
    const rootId = await seedRoot();
    const { keepA, keepB, dropA, dropB } = await makeTwoDuplicates(rootId);

    // A：两边都说过话 → 留幸存行那一份原话，丢重复行的（它指的文件行马上就不存在了）
    await seedParseOverride(keepA, rootId, 'a.mp4', '幸存行的确认');
    await seedParseOverride(dropA, rootId, 'a.mp4', '重复行的确认');
    await seedPosterOverride(keepA, rootId, '', 'keep.jpg');
    await seedPosterOverride(dropA, rootId, '', 'drop.jpg');
    // B：只有重复行说过话 → 改键搬过去，那句话不跟着死行一起蒸发
    await seedParseOverride(dropB, rootId, 'MovieA/MovieA.mkv', '只有重复行有确认');
    await seedPosterOverride(dropB, rootId, 'MovieA', 'only-drop.jpg');

    const run = await localScanService.scan(rootId);
    await drain(rootId);

    expect(await localParseOverrideRepo.get(keepA)).toMatchObject({ patch: { title: '幸存行的确认' } });
    expect(await localParseOverrideRepo.get(dropA)).toBeNull();
    expect(await localPosterOverrideRepo.get(keepA)).toMatchObject({ name: 'keep.jpg' });
    expect(await localPosterOverrideRepo.get(dropA)).toBeNull();
    expect(await localParseOverrideRepo.get(keepB)).toMatchObject({
      fileId: keepB,
      relativePath: 'MovieA/MovieA.mkv',
      patch: { title: '只有重复行有确认' },
    });
    expect(await localParseOverrideRepo.get(dropB)).toBeNull();
    expect(await localPosterOverrideRepo.get(keepB)).toMatchObject({ fileId: keepB, name: 'only-drop.jpg' });
    expect(await localPosterOverrideRepo.get(dropB)).toBeNull();
    const ledger = await scanRunRepo.get(run?.id ?? '');
    // 只有 B 那组的封面 + 解析真搬了：A 那组是「丢重复方」，不算搬
    expect(ledger?.stats.duplicateDataMoved).toBe(2);
  });

  it('指向被删行的暂存重关联行一起清掉，别的行不动', async () => {
    const rootId = await seedRoot();
    const { keepA, dropA } = await makeTwoDuplicates(rootId);
    await seedRelink('ri-drop', rootId, dropA);
    await seedRelink('ri-keep', rootId, keepA);
    await seedRelink('ri-null', rootId, null);
    await seedRelink('ri-other', 'lr:other-root', dropA);

    const run = await localScanService.scan(rootId);
    await drain(rootId);

    // 死行删干净；指向幸存行的、以及没有 fileId 的（作品级/根级）都不该被牵连
    expect((await relinkItemRepo.listByRoot(rootId)).map((r) => r.id).sort()).toEqual(['ri-keep', 'ri-null']);
    // 别的根上同 id 的行不归本轮管（清单按 rootId 取行）
    expect(await relinkItemRepo.get('ri-other')).not.toBeNull();
    const ledger = await scanRunRepo.get(run?.id ?? '');
    // 清死账不进「搬了用户数据」那格：那些行指的是已经不存在的行，删掉才是对的
    expect(ledger?.stats.duplicatesMerged).toBe(2);
    expect(ledger?.stats.duplicateDataMoved).toBe(0);
  });

  it('归并只发生一次：第二轮没有重复可并，台账那格随之缺省', async () => {
    const rootId = await seedRoot();
    const { dropA } = await makeTwoDuplicates(rootId);
    expect(await localFileRepo.findByPath(rootId, 'a.mp4')).toHaveLength(2);

    await localScanService.scan(rootId);
    await drain(rootId);
    const first = await scanRunRepo.latestByRoot(rootId);
    expect(first?.stats.duplicatesMerged).toBe(2);
    expect(await localFileRepo.findByPath(rootId, 'a.mp4')).toHaveLength(1);

    await localScanService.scan(rootId);
    await drain(rootId);
    const second = await scanRunRepo.latestByRoot(rootId);

    expect(second?.id).not.toBe(first?.id);
    // 没撞见重复就不写这格（可选字段），报告页据此整句不出现，而不是念「合并 0 条」
    expect(second?.stats.duplicatesMerged).toBeUndefined();
    expect(await localFileRepo.countByRoot(rootId)).toBe(3);
    expect(await localFileRepo.get(dropA)).toBeNull();
  });

  it('脏轮（有目录读失败）照样归并，但不新增缺失标记', async () => {
    const rootId = await seedRoot();
    const { keepA, dropA } = await makeTwoDuplicates(rootId);
    // 让 MovieA 这一层读不到 → 本轮不是干净轮，W3 不许再拿「没见过」推「不在了」
    h.state.failPaths = new Set(['MovieA']);

    const run = await localScanService.scan(rootId);
    await drain(rootId);

    const ledger = await scanRunRepo.get(run?.id ?? '');
    // 归并不吃干净轮闸门：两条行同路径是正面证据，不是推断
    expect(ledger?.stats.duplicatesMerged).toBe(1);
    expect(await localFileRepo.findByPath(rootId, 'a.mp4')).toMatchObject([{ id: keepA }]);
    expect(await localFileRepo.get(dropA)).toBeNull();
    // 脏轮的缺失账保持缺省（未核算），幸存行也没被顺手标坏
    expect(ledger?.stats.missing ?? 0).toBe(0);
    expect((await localFileRepo.get(keepA))?.availability).toBe('available');
    expect(ledger?.stats.failedDirs).toBe(1);
  });
});
