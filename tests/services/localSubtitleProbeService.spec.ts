import { beforeEach, describe, expect, it, vi } from 'vitest';

import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import {
  probeRootSubtitles,
  __resetLocalSubtitleProbeCache,
} from '@/services/localSubtitleProbeService';
import { localRootIdOf, __resetLocalRootService } from '@/services/localRootService';
import { LOCAL_SUBTITLE_MAX_BYTES, LOCAL_SUBTITLE_PROBE_LIMIT } from '@/shared/constants';
import type { LocalFileEntry, LocalRootRecord } from '@/types';

import { resetAll } from '../unit/helpers';

/**
 * IM-04 批次 E：字幕编码的按需校验（`localSubtitleProbeService`）。
 *
 * 替身只换桥（`@/native/localFs`），IndexedDB 用真的：探测哪些条目、revision 变了
 * 缓存换不换键，都以落库的 `localFiles` 行为准——用假仓储就把「索引里根本没有这条」
 * 的实况跳过去了。钉住的回归面：
 * - 四档结论各说各话：判出的（ok/uncertain）与没读成的（too_large/read_failed）不互串，
 *   「没读」的两档绝不伪装成「判过了」；
 * - `.sub` 位图与不可用条目不进校验：位图没有文本编码可判，读出来只会是一句误导；
 * - 会话缓存键带 revision：内容没变不重复读，变了必须重读；
 * - 单次上限截断要如实报余量，再点一次接着读，不从头来；
 * - 索引对不上（文件没了）的旧结论必须丢弃，不留给界面。
 */

interface FakeState {
  /** 相对路径 → 文件字节 */
  contents: Record<string, Uint8Array>;
  /** 相对路径 → 桥层报错原文（前缀决定服务层的分档） */
  errors: Record<string, string>;
  /** 桥调用记录，用于断言「命中缓存不该再读」 */
  calls: string[];
}

const h = vi.hoisted(() => ({
  state: { contents: {}, errors: {}, calls: [] } as unknown as FakeState,
}));

vi.mock('@/native/localFs', () => ({
  LOCAL_FS_CAPABILITY_HINT: {},
  normalizeList: (entries: unknown[], nextOffset: number | null) => ({ entries, nextOffset }),
  getLocalFsProvider: () =>
    Promise.resolve({
      readFileBytes: async (
        _target: { uri: string },
        file: { documentId: string | null; relativePath: string; size?: number | null },
        opts?: { maxBytes?: number },
      ) => {
        h.state.calls.push(file.relativePath);
        expect(opts?.maxBytes).toBe(LOCAL_SUBTITLE_MAX_BYTES);
        const error = h.state.errors[file.relativePath];
        if (error) throw new Error(error);
        return h.state.contents[file.relativePath] ?? new Uint8Array(0);
      },
    }),
}));

const ROOT_URI = 'local-fs:primary:Movies';
const ROOT_ID = localRootIdOf(ROOT_URI);
const enc = new TextEncoder();

const SRT_TEXT = `1
00:00:01,000 --> 00:00:02,000
你好

2
00:00:03,000 --> 00:00:04,000
世界
`;

let seq = 0;
/** 造一条已落库的索引行：只填服务层真正会读的字段，其余给足类型即可 */
function row(over: Partial<LocalFileEntry> & { relativePath: string; kind: LocalFileEntry['kind'] }): LocalFileEntry {
  seq += 1;
  const name = over.relativePath.slice(over.relativePath.lastIndexOf('/') + 1);
  return {
    id: `f${seq}`,
    rootId: ROOT_ID,
    name,
    ext: name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '',
    documentId: `doc:${over.relativePath}`,
    mimeType: null,
    size: 1024,
    mtimeMs: 1,
    firstSeenAt: 1,
    lastSeenAt: 1,
    lastScanId: 's1',
    ...over,
  } as LocalFileEntry;
}

async function seedRoot(): Promise<void> {
  await localRootRepo.save({
    id: ROOT_ID,
    platform: 'web',
    uri: ROOT_URI,
    displayName: 'Movies',
    state: 'granted',
    stateReason: null,
    stateCheckedAt: 1,
    lastScanAt: null,
    addedAt: 10,
    updatedAt: 10,
    handle: null,
  } satisfies LocalRootRecord);
}

beforeEach(async () => {
  await resetAll();
  __resetLocalSubtitleProbeCache();
  __resetLocalRootService();
  h.state.contents = {};
  h.state.errors = {};
  h.state.calls = [];
  seq = 0;
});

describe('probeRootSubtitles（IM-04 批次 E）', () => {
  it('四档各说各话：判出的带字符集，没读成的两档 charset 为 null', async () => {
    await seedRoot();
    h.state.contents['Movies/a.srt'] = enc.encode(SRT_TEXT);
    h.state.contents['Movies/b.srt'] = enc.encode('hello'); // 没有结构锚点 → 认不出
    h.state.errors['Movies/c.srt'] = `E_TOO_LARGE:${5 * 1024 * 1024}`;
    h.state.errors['Movies/d.srt'] = 'E_PERMISSION_REQUIRED:SAF 拒绝';
    await localFileRepo.putBatch([
      row({ relativePath: 'Movies/a.srt', kind: 'subtitle' }),
      row({ relativePath: 'Movies/b.srt', kind: 'subtitle' }),
      row({ relativePath: 'Movies/c.srt', kind: 'subtitle' }),
      row({ relativePath: 'Movies/d.srt', kind: 'subtitle' }),
    ]);

    const state = await probeRootSubtitles(ROOT_ID);
    expect(state.total).toBe(4);
    expect(state.remaining).toBe(0);
    const byPath = new Map(state.results.map((r) => [r.relativePath, r]));

    const a = byPath.get('Movies/a.srt')!;
    expect(a.outcome).toBe('ok');
    expect(a.confident).toBe(true);
    expect(a.charset).toBe('utf-8');
    const b = byPath.get('Movies/b.srt')!;
    expect(b.outcome).toBe('uncertain');
    expect(b.confident).toBe(false);
    const c = byPath.get('Movies/c.srt')!;
    expect(c.outcome).toBe('too_large');
    expect(c.charset).toBeNull();
    const d = byPath.get('Movies/d.srt')!;
    expect(d.outcome).toBe('read_failed');
    expect(d.charset).toBeNull();
    expect(h.state.calls).toEqual([
      'Movies/a.srt',
      'Movies/b.srt',
      'Movies/c.srt',
      'Movies/d.srt',
    ]);
  });

  it('.sub 位图与不可用条目不进校验，total 只数可判的', async () => {
    await seedRoot();
    h.state.contents['Movies/a.srt'] = enc.encode(SRT_TEXT);
    await localFileRepo.putBatch([
      row({ relativePath: 'Movies/a.srt', kind: 'subtitle' }),
      row({ relativePath: 'Movies/x.sub', kind: 'subtitle' }),
      row({ relativePath: 'Movies/y.srt', kind: 'subtitle', availability: 'missing' }),
      row({ relativePath: 'Movies/movie.mkv', kind: 'video' }),
    ]);

    const state = await probeRootSubtitles(ROOT_ID);
    expect(state.total).toBe(1);
    expect(state.results.map((r) => r.relativePath)).toEqual(['Movies/a.srt']);
    expect(h.state.calls).toEqual(['Movies/a.srt']);
  });

  it('命中会话缓存不重复读：第二次调用零桥调用', async () => {
    await seedRoot();
    h.state.contents['Movies/a.srt'] = enc.encode(SRT_TEXT);
    await localFileRepo.putBatch([row({ relativePath: 'Movies/a.srt', kind: 'subtitle' })]);

    const first = await probeRootSubtitles(ROOT_ID);
    expect(first.results[0]!.outcome).toBe('ok');
    expect(h.state.calls).toEqual(['Movies/a.srt']);

    const second = await probeRootSubtitles(ROOT_ID);
    expect(second.results).toHaveLength(1);
    expect(h.state.calls).toEqual(['Movies/a.srt']);
    expect(second.remaining).toBe(0);
  });

  it('revision 变了必须重读，新结论跟新代次走', async () => {
    await seedRoot();
    const entry = row({ relativePath: 'Movies/a.srt', kind: 'subtitle' });
    await localFileRepo.putBatch([entry]);
    h.state.contents['Movies/a.srt'] = enc.encode(SRT_TEXT);

    const first = await probeRootSubtitles(ROOT_ID);
    expect(first.results[0]!.revision).toBe(1);

    await localFileRepo.putBatch([{ ...entry, revision: 2 }]);
    const second = await probeRootSubtitles(ROOT_ID);
    expect(h.state.calls).toEqual(['Movies/a.srt', 'Movies/a.srt']);
    expect(second.results[0]!.revision).toBe(2);
  });

  it('单次上限截断如实报余量；再点一次接着读，不从头来', async () => {
    await seedRoot();
    h.state.contents['Movies/a.srt'] = enc.encode(SRT_TEXT);
    h.state.contents['Movies/b.srt'] = enc.encode(SRT_TEXT);
    h.state.contents['Movies/c.srt'] = enc.encode(SRT_TEXT);
    await localFileRepo.putBatch([
      row({ relativePath: 'Movies/a.srt', kind: 'subtitle' }),
      row({ relativePath: 'Movies/b.srt', kind: 'subtitle' }),
      row({ relativePath: 'Movies/c.srt', kind: 'subtitle' }),
    ]);

    const progress: Array<[number, number]> = [];
    const first = await probeRootSubtitles(ROOT_ID, {
      limit: 2,
      onProgress: (done, total) => progress.push([done, total]),
    });
    expect(LOCAL_SUBTITLE_PROBE_LIMIT).toBeGreaterThan(2);
    expect(first.results).toHaveLength(2);
    expect(first.remaining).toBe(1);
    expect(progress).toEqual([
      [1, 2],
      [2, 2],
    ]);

    const second = await probeRootSubtitles(ROOT_ID);
    expect(h.state.calls).toEqual(['Movies/a.srt', 'Movies/b.srt', 'Movies/c.srt']);
    expect(second.results).toHaveLength(3);
    expect(second.remaining).toBe(0);
  });

  it('扫描后文件没了：旧结论被丢弃，不给界面留对不上索引的答案', async () => {
    await seedRoot();
    const entry = row({ relativePath: 'Movies/a.srt', kind: 'subtitle' });
    await localFileRepo.putBatch([entry]);
    h.state.contents['Movies/a.srt'] = enc.encode(SRT_TEXT);

    const first = await probeRootSubtitles(ROOT_ID);
    expect(first.results).toHaveLength(1);

    await localFileRepo.deleteMany([entry.id]);
    const second = await probeRootSubtitles(ROOT_ID);
    expect(second.total).toBe(0);
    expect(second.results).toEqual([]);
  });

  it('空文件按「认不出」归类，不说成读失败', async () => {
    await seedRoot();
    h.state.contents['Movies/a.srt'] = new Uint8Array(0);
    await localFileRepo.putBatch([row({ relativePath: 'Movies/a.srt', kind: 'subtitle' })]);

    const state = await probeRootSubtitles(ROOT_ID);
    expect(state.results[0]!.outcome).toBe('uncertain');
  });

  it('根记录不存在时抛错，不编一个空结论', async () => {
    await expect(probeRootSubtitles('lr:nope')).rejects.toThrow();
  });
});
