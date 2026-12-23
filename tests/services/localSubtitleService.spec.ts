import { beforeEach, describe, expect, it, vi } from 'vitest';

import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import {
  listSidecarsForFile,
  listSidecarsForVideo,
  loadSidecarSubtitle,
  sidecarBindingKey,
  sidecarTrackId,
  __resetLocalSubtitleCache,
} from '@/services/localSubtitleService';
import { localRootIdOf, __resetLocalRootService } from '@/services/localRootService';
import { LOCAL_SUBTITLE_MAX_BYTES } from '@/shared/constants';
import type { LocalFileEntry, LocalRootRecord } from '@/types';

import { resetAll } from '../unit/helpers';

/**
 * MD-04 批次 B：本地侧车字幕的发现与读取。
 *
 * 替身只换桥（`@/native/localFs`），IndexedDB 用真的：候选列不列、revision 变了缓存换不换键，
 * 都以落库的 `localFiles` 行为准——用假仓储就是把「索引里根本没有这条」的实况跳过去。
 * 钉住的回归面：
 * - 配对只用 `subtitleStemMatchesVideo`，与首页「含字幕」小标同一份规则（两处各写迟早互相打脸）；
 * - `.sub` 位图字幕不列成候选（本批只认不解），列出来就是挂一条必定失败的轨；
 * - 只认同目录直属条目：深一层属于别的作品行，混进来会把隔壁那部的字幕挂到本片；
 * - 语言后缀只认 ASCII 形态，`1080p` / 中文描述不许冒充语言（错挂比不挂更糟）；
 * - 失败分档不合并：过大 / 没授权 / 根没了 / 空文件 / 没有对白各说各话；
 * - 缓存键含 `revision`，内容一变必须重读；失败结果不入缓存（否则用户修好文件仍被判坏）。
 */

interface FakeState {
  /** 相对路径 → 文件字节 */
  contents: Record<string, Uint8Array>;
  /** 相对路径 → 桥层报错原文（前缀决定服务层的分档） */
  errors: Record<string, string>;
  /** 桥调用记录，用于断言"命中缓存不该再读" */
  calls: Array<{ path: string; size: number | null; maxBytes: number; documentId: string | null; uri: string }>;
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
        target: { uri: string },
        file: { documentId: string | null; relativePath: string; size?: number | null },
        opts?: { maxBytes?: number },
      ) => {
        h.state.calls.push({
          path: file.relativePath,
          size: file.size ?? null,
          maxBytes: opts?.maxBytes ?? 0,
          documentId: file.documentId ?? null,
          uri: target.uri,
        });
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

const ASS_TEXT = `[Script Info]
Title: t

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\pos(100,200)}第一句
Dialogue: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,第二句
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

/** 落一个已授权的根 + 一部片 + 若干同目录字幕，返回根 id 与视频条目 id */
async function seedLib(videoPath = 'Movies/movie.mkv', subs: LocalFileEntry[] = []): Promise<{ videoId: string }> {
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
  const video = row({ relativePath: videoPath, kind: 'video' });
  await localFileRepo.putBatch([video, ...subs]);
  return { videoId: video.id };
}

/** 视频 + 单条字幕，返回那条候选（读取用例的公共前置） */
async function oneCandidate(subPath = 'Movies/movie.srt') {
  const { videoId } = await seedLib('Movies/movie.mkv', [row({ relativePath: subPath, kind: 'subtitle' })]);
  const out = await listSidecarsForVideo(ROOT_ID, videoId);
  expect(out).toHaveLength(1);
  return out[0];
}

beforeEach(async () => {
  await resetAll();
  __resetLocalSubtitleCache();
  __resetLocalRootService();
  h.state.contents = {};
  h.state.errors = {};
  h.state.calls = [];
  seq = 0;
});

describe('listSidecarsForVideo：候选发现', () => {
  it('同主干与带后缀的都列出，无后缀那条排最前', async () => {
    const { videoId } = await seedLib('Movies/movie.mkv', [
      row({ relativePath: 'Movies/movie.zh.srt', kind: 'subtitle' }),
      row({ relativePath: 'Movies/movie.srt', kind: 'subtitle' }),
      row({ relativePath: 'Movies/movie.chs.ass', kind: 'subtitle' }),
    ]);
    const out = await listSidecarsForVideo(ROOT_ID, videoId);
    expect(out.map((c) => c.relativePath)).toEqual([
      'Movies/movie.srt',
      'Movies/movie.chs.ass',
      'Movies/movie.zh.srt',
    ]);
    expect(out[0]).toMatchObject({ exactStem: true, format: 'srt', langHint: null });
    expect(out[1]).toMatchObject({ format: 'ass', langHint: 'chs', exactStem: false });
    expect(out[2]).toMatchObject({ langHint: 'zh' });
  });

  it('主干只是"前缀相同"不算配对（movie vs moviehood）', async () => {
    const { videoId } = await seedLib('Movies/movie.mkv', [
      row({ relativePath: 'Movies/moviehood.srt', kind: 'subtitle' }),
    ]);
    expect(await listSidecarsForVideo(ROOT_ID, videoId)).toEqual([]);
  });

  it('别的作品的字幕不进来：不同主干、深一层、浅一层都排除', async () => {
    const { videoId } = await seedLib('Movies/movie.mkv', [
      row({ relativePath: 'Movies/other.srt', kind: 'subtitle' }),
      row({ relativePath: 'Movies/extra/movie.zh.srt', kind: 'subtitle' }),
      row({ relativePath: 'movie.zh.srt', kind: 'subtitle' }),
    ]);
    expect(await listSidecarsForVideo(ROOT_ID, videoId)).toEqual([]);
  });

  it('.sub 位图字幕只认不解，不列成候选', async () => {
    const { videoId } = await seedLib('Movies/movie.mkv', [
      row({ relativePath: 'Movies/movie.sub', kind: 'subtitle' }),
      row({ relativePath: 'Movies/movie.idx', kind: 'subtitle' }),
    ]);
    expect(await listSidecarsForVideo(ROOT_ID, videoId)).toEqual([]);
  });

  it('语言后缀只认 ASCII 形态：1080p 与中文描述不当语言', async () => {
    const { videoId } = await seedLib('Movies/movie.mkv', [
      row({ relativePath: 'Movies/movie.1080p.srt', kind: 'subtitle' }),
      row({ relativePath: 'Movies/movie.未删减.srt', kind: 'subtitle' }),
      row({ relativePath: 'Movies/movie.zh-CN.srt', kind: 'subtitle' }),
    ]);
    const byPath = Object.fromEntries((await listSidecarsForVideo(ROOT_ID, videoId)).map((c) => [c.name, c.langHint]));
    expect(byPath).toEqual({ 'movie.1080p.srt': null, 'movie.zh-CN.srt': 'zh-cn', 'movie.未删减.srt': null });
  });

  it('主干大小写不同仍算同一部（与首页小标同口径）', async () => {
    const { videoId } = await seedLib('Movies/Movie.MKV', [row({ relativePath: 'Movies/movie.SSA', kind: 'subtitle' })]);
    const out = await listSidecarsForVideo(ROOT_ID, videoId);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ format: 'ass', exactStem: true });
  });

  it('非字幕条目、缺失与待授权的条目都不列', async () => {
    const { videoId } = await seedLib('Movies/movie.mkv', [
      row({ relativePath: 'Movies/movie.nfo', kind: 'nfo' }),
      row({ relativePath: 'Movies/movie.a.srt', kind: 'subtitle', availability: 'missing' }),
      row({ relativePath: 'Movies/movie.b.srt', kind: 'subtitle', availability: 'permission_required' }),
      row({ relativePath: 'Movies/movie.c.srt', kind: 'subtitle', availability: 'available' }),
    ]);
    const out = await listSidecarsForVideo(ROOT_ID, videoId);
    expect(out.map((c) => c.relativePath)).toEqual(['Movies/movie.c.srt']);
  });

  it('视频条目不存在时回空数组而不是抛', async () => {
    await seedLib();
    expect(await listSidecarsForVideo(ROOT_ID, 'nope')).toEqual([]);
  });

  it('条目 kind 不是视频时不配侧车', async () => {
    await seedLib();
    const sub = row({ relativePath: 'Movies/movie.srt', kind: 'subtitle' });
    await localFileRepo.putBatch([sub]);
    expect(await listSidecarsForVideo(ROOT_ID, sub.id)).toEqual([]);
  });

  it('视频被标缺失时不再挂侧车（读得到字幕也读不到画面）', async () => {
    const { videoId } = await seedLib('Movies/movie.mkv', [
      row({ relativePath: 'Movies/movie.srt', kind: 'subtitle' }),
    ]);
    const stored = await localFileRepo.get(videoId);
    await localFileRepo.putBatch([{ ...stored!, availability: 'missing' }]);
    expect(await listSidecarsForVideo(ROOT_ID, videoId)).toEqual([]);
  });

  it('超上限的条目仍列出但带 tooLarge；size 未知不算超限', async () => {
    const { videoId } = await seedLib('Movies/movie.mkv', [
      row({ relativePath: 'Movies/movie.big.srt', kind: 'subtitle', size: LOCAL_SUBTITLE_MAX_BYTES + 1 }),
      row({ relativePath: 'Movies/movie.unknown.srt', kind: 'subtitle', size: null }),
    ]);
    const out = await listSidecarsForVideo(ROOT_ID, videoId);
    expect(out.map((c) => c.tooLarge)).toEqual([true, false]);
    expect(out.map((c) => c.size)).toEqual([LOCAL_SUBTITLE_MAX_BYTES + 1, null]);
  });

  it('缺 revision 的存量行按 1 读，轨 id 因此不会是 r0', async () => {
    const { videoId } = await seedLib('Movies/movie.mkv', [
      row({ relativePath: 'Movies/movie.srt', kind: 'subtitle', revision: undefined }),
    ]);
    const out = await listSidecarsForVideo(ROOT_ID, videoId);
    expect(out[0].revision).toBe(1);
    expect(sidecarTrackId(out[0].fileId, out[0].revision)).toBe(`sidecar:${out[0].fileId}:r1`);
  });
});

describe('listSidecarsForFile：只有 fileId 时自己反查归属根', () => {
  it('播放器与片库只带 fileId 进来也能列全，结果与自带 rootId 同形', async () => {
    const { videoId } = await seedLib('Movies/movie.mkv', [
      row({ relativePath: 'Movies/movie.zh.srt', kind: 'subtitle' }),
      row({ relativePath: 'Movies/movie.en.srt', kind: 'subtitle' }),
    ]);
    const byFile = await listSidecarsForFile(videoId);
    expect(byFile.map((c) => c.name)).toEqual(['movie.en.srt', 'movie.zh.srt']);
    expect(byFile).toEqual(await listSidecarsForVideo(ROOT_ID, videoId));
  });

  it('条目不存在时回空数组而不是抛（深链带来的 id 可能已经删了）', async () => {
    await seedLib();
    expect(await listSidecarsForFile('nope')).toEqual([]);
  });

  it('归属根取自条目本身：另一根里的同名侧车不会被当成这一部的', async () => {
    await seedLib();
    const otherRoot = 'root-2';
    const video = row({ relativePath: 'Movies/x.mkv', kind: 'video', rootId: otherRoot });
    const mine = row({ relativePath: 'Movies/x.zh.srt', kind: 'subtitle', rootId: otherRoot });
    // 主根下的同名词条：若反查漏掉、拿页面以为的根去列，就会挂上这条别人的字幕
    const decoy = row({ relativePath: 'Movies/x.zh.srt', kind: 'subtitle' });
    await localFileRepo.putBatch([video, mine, decoy]);
    const out = await listSidecarsForFile(video.id);
    expect(out.map((c) => c.fileId)).toEqual([mine.id]);
  });
});

describe('loadSidecarSubtitle：取字节、判编码、归一 VTT', () => {
  it('SRT 走通：转成 VTT 并报出条数，第二次读命中缓存不再碰桥', async () => {
    const candidate = await oneCandidate();
    h.state.contents[candidate.relativePath] = enc.encode(SRT_TEXT);
    const first = await loadSidecarSubtitle(candidate);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.vtt.startsWith('WEBVTT')).toBe(true);
    expect(first.vtt).toContain('你好');
    expect(first).toMatchObject({ confident: true, styleLost: false, cueCount: 2, fromCache: false });
    expect(h.state.calls).toHaveLength(1);
    // 桥收到的是索引里的定位信息，不是服务层现编的
    expect(h.state.calls[0]).toMatchObject({
      path: 'Movies/movie.srt',
      documentId: 'doc:Movies/movie.srt',
      uri: ROOT_URI,
      maxBytes: LOCAL_SUBTITLE_MAX_BYTES,
    });

    const second = await loadSidecarSubtitle(candidate);
    expect(second.ok && second.fromCache).toBe(true);
    expect(second.ok && second.cueCount).toBe(2);
    expect(h.state.calls).toHaveLength(1);
  });

  it('ASS 转 VTT 并如实报样式丢失（含 \\pos 的特效字幕要说得出"样式未还原"）', async () => {
    const candidate = await oneCandidate('Movies/movie.ass');
    h.state.contents[candidate.relativePath] = enc.encode(ASS_TEXT);
    const res = await loadSidecarSubtitle(candidate);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.styleLost).toBe(true);
    expect(res.cueCount).toBe(2);
    expect(res.vtt).toContain('第一句');
    expect(res.vtt).not.toContain('\\pos');
  });

  it('内容变了（revision +1）必须重读，不吃上一代缓存', async () => {
    const candidate = await oneCandidate();
    h.state.contents[candidate.relativePath] = enc.encode(SRT_TEXT);
    expect((await loadSidecarSubtitle(candidate)).ok).toBe(true);
    const next = await loadSidecarSubtitle({ ...candidate, revision: 2 });
    expect(next.ok && next.fromCache).toBe(false);
    expect(h.state.calls).toHaveLength(2);
  });

  it('手动指定编码与自动档各占一条缓存，互不串台', async () => {
    const candidate = await oneCandidate();
    h.state.contents[candidate.relativePath] = enc.encode(SRT_TEXT);
    const auto = await loadSidecarSubtitle(candidate);
    expect(auto.ok && auto.charset).toBe('utf-8');
    expect(h.state.calls).toHaveLength(1);
    const forced = await loadSidecarSubtitle(candidate, { encodingOverride: 'gb18030' });
    expect(forced.ok && forced.charset).toBe('gb18030');
    expect(forced.ok && forced.confident).toBe(true);
    expect(h.state.calls).toHaveLength(2);
    // 同一次指定再读一次才该命中
    const again = await loadSidecarSubtitle(candidate, { encodingOverride: 'gb18030' });
    expect(again.ok && again.fromCache).toBe(true);
    expect(h.state.calls).toHaveLength(2);
  });

  it.each([
    ['E_TOO_LARGE:9437184', 'too_large'],
    ['E_PERMISSION_REQUIRED:need_user_gesture', 'permission'],
    ['E_ROOT_UNAVAILABLE:gone', 'unavailable'],
    ['boom', 'unavailable'],
  ])('桥报「%s」归一成「%s」档，不把四种失败说成同一句', async (message, reason) => {
    const candidate = await oneCandidate();
    h.state.errors[candidate.relativePath] = message;
    const res = await loadSidecarSubtitle(candidate);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res).toMatchObject({ reason, detail: message });
  });

  it('根记录不存在时直接判"到不了"，一次桥都不调（不拿空字节冒充读到了）', async () => {
    const candidate = await oneCandidate();
    const res = await loadSidecarSubtitle({ ...candidate, rootId: localRootIdOf('local-fs:primary:Nope') });
    expect(res).toMatchObject({ ok: false, reason: 'unavailable', detail: 'local_root_record_missing' });
    expect(h.state.calls).toHaveLength(0);
  });

  it('0 字节文件说「空文件」，与「读不到」分开', async () => {
    const candidate = await oneCandidate();
    h.state.contents[candidate.relativePath] = new Uint8Array(0);
    const res = await loadSidecarSubtitle(candidate);
    expect(res).toMatchObject({ ok: false, reason: 'empty' });
  });

  it('ASS 只有样式头没有对白：no_cues 并留出 ass 专属 detail', async () => {
    const candidate = await oneCandidate('Movies/movie.ass');
    h.state.contents[candidate.relativePath] = enc.encode('[Script Info]\nTitle: t\n[Events]\n');
    const res = await loadSidecarSubtitle(candidate);
    expect(res).toMatchObject({ ok: false, reason: 'no_cues', detail: 'ass_without_dialogue' });
  });

  it('纯文本不像字幕时按「没有对白」交回，并留下编码未确认的事实', async () => {
    const candidate = await oneCandidate();
    // 没有 BOM、也没有任何结构锚点：解码层只能兜底，服务层不能替它编一句"文件坏了"
    h.state.contents[candidate.relativePath] = enc.encode('this is not a subtitle at all\n');
    const res = await loadSidecarSubtitle(candidate);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res).toMatchObject({ reason: 'no_cues', detail: 'no_parsed_cues' });
  });

  it('失败结果不入缓存：用户把文件修好后同一键要能重新读', async () => {
    const candidate = await oneCandidate();
    h.state.errors[candidate.relativePath] = 'E_ROOT_UNAVAILABLE:gone';
    expect((await loadSidecarSubtitle(candidate)).ok).toBe(false);
    delete h.state.errors[candidate.relativePath];
    h.state.contents[candidate.relativePath] = enc.encode(SRT_TEXT);
    const res = await loadSidecarSubtitle(candidate);
    expect(res.ok && res.fromCache).toBe(false);
    expect(res.ok && res.cueCount).toBe(2);
  });

  it('缓存有条数上限，超了从最早那条开始丢（内存不随看过的部数无限涨）', async () => {
    const { videoId } = await seedLib(
      'Movies/movie.mkv',
      Array.from({ length: 9 }, (_v, i) => row({ relativePath: `Movies/movie.t${i}.srt`, kind: 'subtitle' })),
    );
    const candidates = await listSidecarsForVideo(ROOT_ID, videoId);
    expect(candidates).toHaveLength(9);
    for (const c of candidates) h.state.contents[c.relativePath] = enc.encode(SRT_TEXT);
    for (const c of candidates) await loadSidecarSubtitle(c);
    expect(h.state.calls).toHaveLength(9);
    // 最早那条已被丢出，重读要再走一次桥；最后一条仍在缓存里
    await loadSidecarSubtitle(candidates[0]);
    expect(h.state.calls).toHaveLength(10);
    await loadSidecarSubtitle(candidates[8]);
    expect(h.state.calls).toHaveLength(10);
  });
});

describe('身份键', () => {
  it('轨 id 带 revision、落盘键不带（换代次不该清空用户选的编码）', () => {
    expect(sidecarTrackId('f1', 3)).toBe('sidecar:f1:r3');
    expect(sidecarBindingKey('f1')).toBe('sidecar:f1');
  });
});
