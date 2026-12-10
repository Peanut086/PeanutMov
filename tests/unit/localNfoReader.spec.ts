/**
 * 目录级 NFO 的字节读取与编码识别（MD-02 批次 A）
 *
 * 这里钉的是 `localNfoReader.ts` 文件头那三条硬口径里的两条：
 * - **不猜编码**：BOM → UTF-8 严格 → GB18030（两边都 fatal）。乱码是「合法但全错」的字符串，
 *   会顺利写进库并在片库里念出来，比读不到更难发现；
 * - **`absent` 与 `unreadable` 分开**：前者是「整份读回来、确实没有目录级元数据」，允许服务层
 *   清掉旧行；后者只是「这次没结论」，只允许保留。把后者执行成前者就是无中生有地删数据。
 *
 * 桥用替身（口径同 `localFsListChildren.spec.ts`：真机才验 `readSample` 的真实行为）。
 */
import { describe, expect, it, vi } from 'vitest';

import { decodeNfoBytes, readLocalNfo } from '@/services/localNfoReader';
import { MAX_NFO_BYTES } from '@/sources/mapping/localMetadata';
import type { LocalFsProvider, LocalRootTarget } from '@/native/localFs';
import type { LocalFileSample, LocalSampleFile } from '@/types';

const TARGET = { uri: 'content://tree/1' } as LocalRootTarget;

function bytesOf(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function sampleWith(head: Uint8Array | null, size: number | null): LocalFileSample {
  return { head, tail: null, size };
}

/** 只替 `readSample`：其余桥方法在本层用不到， Casting 比补六个空实现更诚实 */
function providerFor(...results: Array<LocalFileSample | Error>): LocalFsProvider & { readSample: ReturnType<typeof vi.fn> } {
  const list = [...results];
  const readSample = vi.fn(async () => {
    const next = list.shift();
    if (next instanceof Error) throw next;
    if (next === undefined) throw new Error('测试替身没有为这次 readSample 准备返回值');
    return next;
  });
  return { readSample } as unknown as LocalFsProvider & { readSample: ReturnType<typeof vi.fn> };
}

function nfoFile(relativePath: string, size: number | null): LocalSampleFile {
  return { documentId: null, relativePath, size };
}

describe('decodeNfoBytes', () => {
  it('UTF-8、UTF-8 BOM、UTF-16LE/BE 都认，且 BOM 不留在正文里', () => {
    const body = '<movie><title>Dune</title></movie>';
    expect(decodeNfoBytes(bytesOf(body))).toBe(body);

    const utf8Bom = new Uint8Array([0xef, 0xbb, 0xbf, ...bytesOf(body)]);
    expect(decodeNfoBytes(utf8Bom)).toBe(body);

    const le = new Uint8Array(2 + body.length * 2);
    le.set([0xff, 0xfe]);
    for (let i = 0; i < body.length; i += 1) le[2 + i * 2] = body.charCodeAt(i);
    expect(decodeNfoBytes(le)).toBe(body);

    const be = new Uint8Array(2 + body.length * 2);
    be.set([0xfe, 0xff]);
    for (let i = 0; i < body.length; i += 1) be[3 + i * 2] = body.charCodeAt(i);
    expect(decodeNfoBytes(be)).toBe(body);

    expect(decodeNfoBytes(new Uint8Array())).toBe('');
  });

  it('GBK 存的中文按 GB18030 兜底解出正字（不是替换字符，也不是 null）', () => {
    // 「平凡的世界」的 GBK 字节序列，首字节 0xC6 不是合法 UTF-8 起始
    const gbk = new Uint8Array([0xc6, 0xbd, 0xb7, 0xb2, 0xb5, 0xc4, 0xca, 0xc0, 0xbd, 0xe7]);
    expect(decodeNfoBytes(gbk)).toBe('平凡的世界');
  });

  it('两边都解不动的字节返回 null，不产出冒充正文的替换字符', () => {
    // GB18030 的第二字节域是 0x40–0xFE / 0x30–0x39，0xFF 与 0x20 都落在域外
    expect(decodeNfoBytes(new Uint8Array([0xff, 0xff, 0xfe, 0x20]))).toBeNull();
  });
});

describe('readLocalNfo 的读法', () => {
  it('解析成功：meta 带出年份与类型，bytesRead 是读回的字节数', async () => {
    const body = '<movie><title>Dune</title><premiered>2021-10-22</premiered></movie>';
    const bytes = bytesOf(body);
    const provider = providerFor(sampleWith(bytes, bytes.length));

    const outcome = await readLocalNfo(provider, TARGET, nfoFile('Dune/movie.NFO', bytes.length));

    expect(outcome).toEqual({
      status: 'parsed',
      meta: {
        title: 'Dune',
        plot: null,
        year: 2021,
        kind: 'movie',
        episodeCount: 0,
        episodeMeta: [],
        // SE-02 批次 G 起解析多四维；这份 nfo 只写了 title 与 premiered，所以四维全空
        actors: [],
        directors: [],
        genres: [],
        countries: [],
      },
      bytesRead: bytes.length,
    });
    // 请求体积按文件大小收敛，不无脑要满上限
    expect(provider.readSample.mock.calls[0]?.[2]).toEqual({ headBytes: bytes.length, tailBytes: 0 });
  });

  it('根元素已知但什么都没写：仍是 parsed（缺格由调用方决定怎么写，本层不判）', async () => {
    const bytes = bytesOf('<tvshow></tvshow>');
    const outcome = await readLocalNfo(providerFor(sampleWith(bytes, bytes.length)), TARGET, nfoFile('tvshow.nfo', bytes.length));

    expect(outcome).toMatchObject({
      status: 'parsed',
      meta: { title: null, year: null, kind: 'series', episodeCount: 0 },
    });
  });

  it('体积未知的文件按上限请求，并带 stat 值兜底', async () => {
    const body = '<tvshow><title>X</title></tvshow>';
    const bytes = bytesOf(body);
    const provider = providerFor(sampleWith(bytes, 4_096));

    await readLocalNfo(provider, TARGET, nfoFile('tvshow.nfo', null));

    expect(provider.readSample.mock.calls[0]?.[2]).toEqual({ headBytes: MAX_NFO_BYTES, tailBytes: 0 });
  });
});

describe('readLocalNfo 的闸门与失败分档', () => {
  it('文件名不在候选集 → not_candidate 且一次桥都不发', async () => {
    const provider = providerFor();

    const outcome = await readLocalNfo(provider, TARGET, nfoFile('Dune/info.txt', 20));

    expect(outcome).toEqual({ status: 'unreadable', reason: 'not_candidate' });
    expect(provider.readSample).not.toHaveBeenCalled();
  });

  it('体积超过上限 → not_candidate 且不发桥请求（闸门放在离桥最近的地方）', async () => {
    const provider = providerFor();

    const outcome = await readLocalNfo(provider, TARGET, nfoFile('tvshow.nfo', MAX_NFO_BYTES + 1));

    expect(outcome).toEqual({ status: 'unreadable', reason: 'not_candidate' });
    expect(provider.readSample).not.toHaveBeenCalled();
  });

  it('桥报根不可用 → permission_required，并带出错误原文', async () => {
    const outcome = await readLocalNfo(
      providerFor(new Error('E_ROOT_UNAVAILABLE: 授权已失效')),
      TARGET,
      nfoFile('tvshow.nfo', 40),
    );

    expect(outcome.status).toBe('unreadable');
    expect(outcome).toMatchObject({ reason: 'permission_required' });
    expect(outcome.status === 'unreadable' ? outcome.message : '').toContain('E_ROOT_UNAVAILABLE');
  });

  it('桥的其它失败 → bridge_failed', async () => {
    const outcome = await readLocalNfo(providerFor(new Error('EIO: 读取失败')), TARGET, nfoFile('tvshow.nfo', 40));

    expect(outcome).toMatchObject({ status: 'unreadable', reason: 'bridge_failed' });
  });

  it('head 为 null → no_bytes（与「取回来是空文件」是两回事）', async () => {
    const outcome = await readLocalNfo(providerFor(sampleWith(null, 100)), TARGET, nfoFile('tvshow.nfo', 100));

    expect(outcome).toEqual({ status: 'unreadable', reason: 'no_bytes' });
  });

  it('字节解不动 → undecodable，不能升级成「这份 nfo 没有元数据」', async () => {
    const binary = new Uint8Array([0xff, 0xff, 0xfe, 0x20]);
    const outcome = await readLocalNfo(providerFor(sampleWith(binary, binary.length)), TARGET, nfoFile('movie.nfo', binary.length));

    expect(outcome).toEqual({ status: 'unreadable', reason: 'undecodable' });
  });
});

describe('readLocalNfo 的 absent 资格', () => {
  it('整份读回但不是 kodi 根 → absent', async () => {
    const bytes = bytesOf('<notakodi><title>x</title></notakodi>');
    const outcome = await readLocalNfo(providerFor(sampleWith(bytes, bytes.length)), TARGET, nfoFile('movie.nfo', bytes.length));

    expect(outcome).toEqual({ status: 'absent', bytesRead: bytes.length });
  });

  it('只拿到前缀（桥回的真实体积更大）→ truncated，不许冒充 absent', async () => {
    // 前缀截在 XML 声明里，连根元素都还没出现；解析器对「有根无尾」是宽容的，那种截断会照常 parsed
    const bytes = bytesOf('<?xml version="1.0" ');
    const outcome = await readLocalNfo(providerFor(sampleWith(bytes, 4_096)), TARGET, nfoFile('tvshow.nfo', 4_096));

    expect(outcome).toEqual({ status: 'unreadable', reason: 'truncated' });
  });

  it('体积未知且解不出 → truncated：没有「读全了」的证据', async () => {
    const bytes = bytesOf('not xml at all');
    const outcome = await readLocalNfo(providerFor(sampleWith(bytes, null)), TARGET, nfoFile('movie.nfo', null));

    expect(outcome).toEqual({ status: 'unreadable', reason: 'truncated' });
  });
});
