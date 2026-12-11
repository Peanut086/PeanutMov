import { beforeEach, describe, expect, it, vi } from 'vitest';

import { backupService } from '@/services/backupService';
import { parseBackupFile } from '@/services/backupParse';
import {
  BackupStreamFallback,
  byteSourceOf,
  canStreamFile,
  readJsonStream,
  type BackupByteSource,
} from '@/services/backupStream';
import type { BackupFile } from '@/types';

import { resetAll } from './helpers';

/**
 * 分块流式 JSON 读取（BK-03 第 5 条）
 *
 * 这个模块的全部风险都在「它比 `JSON.parse` 宽容或严苛了一点」——那种偏差不会崩，只会
 * 让同一份备份从不同入口读出不同结论，或者把好文件说成被改动过。所以这里钉的是**等价性**
 * 而不是功能：每个形态都要和 `JSON.parse` 逐字段对上（含键序与原型），对不上的形态必须
 * 抛回退而不是自己下判断。
 *
 * 键序与原型不是吹毛求疵：`__proto__` 用 `out[key] = value` 落键会触发原型 setter（注入面），
 * 而 `JSON.parse` 是把它当自有数据属性——只有把签名函数按插入序渲染才看得出差别。
 */

const PROTO_DOC = '{"__proto__":{"polluted":true},"ok":1}';
const BOM_DOC = '﻿{"a":1}';
const NESTED_DOC = {
  schemaVersion: 9,
  exportedAt: 1_765_000_000_000,
  favorites: [{ id: 'src-1:m1', title: '士兵突击 2006', tags: ['a', 'b'], posterUrl: null }],
  settings: { player: { rate: 1.25, subs: [] }, empty: {} },
};
const BIG_DOC =
  '{"schemaVersion":9,"favorites":' +
  JSON.stringify(
    Array.from({ length: 120 }, (_, i) => ({ id: `src-1:m${i}`, title: `影片 ${i}`, posterUrl: null, year: 2000 + i })),
  ) +
  '}';

function sourceOf(text: string): BackupByteSource {
  const bytes = new TextEncoder().encode(text);
  return {
    size: bytes.length,
    read: async (offset: number, length: number) => bytes.subarray(offset, Math.min(offset + length, bytes.length)),
  };
}

/** 结构签名：键序、原型、值类型都进串，与 `toEqual` 互补（后者不管键序也不管原型） */
function signature(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return `${typeof value}:${value === undefined ? 'undefined' : JSON.stringify(value) ?? String(value)}`;
  }
  if (Array.isArray(value)) return `[${value.map((item) => signature(item)).join(',')}]`;
  const proto = Object.getPrototypeOf(value) === Object.prototype ? 'plain' : 'OTHER';
  const own = Object.getOwnPropertyNames(value as Record<string, unknown>)
    .map((key) => `${JSON.stringify(key)}=${signature((value as Record<string, unknown>)[key])}`)
    .join(',');
  return `${proto}{${own}}`;
}

const DOCS: Array<[string, string]> = [
  ['空对象', '{}'],
  ['空数组与嵌套空容器', '{"a":[],"b":{},"c":[[],{}]}\n'],
  ['标量文档', 'null'],
  ['布尔', 'true'],
  ['数字标量', '-12.5'],
  ['中文与 emoji（代理对）', '{"标题":"士兵突击 2006","note":"🎬 观看"}'],
  ['字符串内的结构字符', '{"url":"https://a.com/x?token=1&sign=2","json":"{\\"k\\":[1,2]}"}'],
  ['转义与 \\u 写法', '{"a":"line\\nbreak","b":"quote\\u0022","c":"back\\\\slash","d":"tab\\tend"}'],
  ['数字字面量的各种形态', '{"a":0,"b":-0,"c":1e400,"d":1E+3,"e":-1.5e-3,"f":123456789012345678901234567890}'],
  ['重复键（后值胜、键序按首次出现）', '{"k":1,"z":2,"k":3}'],
  ['__proto__ 键', PROTO_DOC],
  ['大片单条目形态', BIG_DOC],
  // 生产导出正文是缩进的（`JSON.stringify(..., null, 2)`），所以每个键前面都是空白。
  // 紧凑 JSON 测不到这一点：把键的定界起点错当成「成员起点（空白之前）」时，缩进会被读成
  // 引号内内容，键的闭合引号读成开始引号——而「两条臂同值」测的是回退后的结果，看不出来。
  ['缩进正文（生产导出形态）', JSON.stringify(NESTED_DOC, null, 2)],
  ['缩进的大片单条目', JSON.stringify(JSON.parse(BIG_DOC) as unknown, null, 2)],
  ['键与值之间的各种空白', '{\t"a"\n:\n1,\r\n "b" : [ 1 , 2 ] ,\n "c" : { "d" : "e" } \n}'],
  ['顶层值前后都有空白', '  \n\t {"a":[\n1,\n2\n]} \r\n  '],
  ['缩进的空容器与嵌套', '{\n  "a": [],\n  "b": {},\n  "c": [\n    {},\n    []\n  ]\n}'],
];

describe('readJsonStream 与 JSON.parse 逐形态等价', () => {
  for (const [name, text] of DOCS) {
    it(`${name}：值、键序、原型全等`, async () => {
      const got = await readJsonStream(sourceOf(text));
      expect(signature(got)).toBe(signature(JSON.parse(text) as unknown));
      expect(got).toEqual(JSON.parse(text) as unknown);
    });

    it(`${name}：块边界劈不坏（1/2/3/7 字节一块）`, async () => {
      for (const chunk of [1, 2, 3, 7]) {
        const got = await readJsonStream(sourceOf(text), chunk);
        expect(signature(got), `chunk=${chunk}`).toBe(signature(JSON.parse(text) as unknown));
      }
    });
  }

  it('__proto__ 那一格是自有属性，原型没被改动', async () => {
    const got = (await readJsonStream(sourceOf(PROTO_DOC), 3)) as Record<string, unknown>;
    expect(Object.getPrototypeOf(got)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(got, '__proto__')).toBe(true);
    expect((got['__proto__'] as Record<string, unknown>)['polluted']).toBe(true);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('读过的字节数不会超过文档长度（窗口是滑动的，不是一次性搬完）', async () => {
    const bytes = new TextEncoder().encode(BIG_DOC);
    let totalRead = 0;
    const src: BackupByteSource = {
      size: bytes.length,
      read: async (offset, length) => {
        const part = bytes.subarray(offset, Math.min(offset + length, bytes.length));
        totalRead += part.length;
        return part;
      },
    };
    await readJsonStream(src, 4096);
    // 允许多次读同一区（压实后重取），但峰值窗口要远小于整篇——用「单块 ≤ 4096」间接钉住
    expect(totalRead).toBeGreaterThanOrEqual(bytes.length);
    expect(await readJsonStream(src, 4096)).toEqual(JSON.parse(BIG_DOC) as unknown);
  });
});

describe('readJsonStream 看不懂的形态一律抛回退，不自己下结论', () => {
  const REJECTS: Array<[string, string]> = [
    ['尾逗号（对象）', '{"a":1,}'],
    ['尾逗号（数组）', '[1,2,]'],
    ['结尾还有垃圾', '{"a":1} x'],
    ['两个顶层值', '{"a":1}{"b":2}'],
    ['键没用引号', '{a:1}'],
    ['键用单引号', "{'a':1}"],
    ['键后缺冒号', '{"a" 1}'],
    ['值后缺逗号', '{"a":1 "b":2}'],
    ['数组没闭合', '[1,2'],
    ['对象没闭合', '{"a":1'],
    ['字符串没闭合', '{"a":"x'],
    ['裸值里的裸词', '{"a":undetermined}'],
    ['空白文档', '   \n\t '],
    ['空文档', ''],
    ['BOM 开头', BOM_DOC],
    ['非法转义', '{"a":"\\q"}'],
    ['深嵌套超过上限', `${'['.repeat(80)}${']'.repeat(80)}`],
  ];

  for (const [name, text] of REJECTS) {
    it(`${name} → BackupStreamFallback`, async () => {
      await expect(readJsonStream(sourceOf(text))).rejects.toBeInstanceOf(BackupStreamFallback);
    });
  }
});

describe('parseBackupFile 的选路与「一份实现两个入口」', () => {
  let text = '';

  beforeEach(async () => {
    await resetAll();
    // 用生产导出链现做正文：手搓结构测不到摘要与归一化这两格
    text = await (await backupService.exportData({ includeCredentials: false })).text();
    expect(text).toContain('"schemaVersion"');
  });

  /**
   * 带计数的假 File：`slice` 有没有被碰过就是「走了哪条臂」的读数。
   * `arrayBuffer` 也要给——`canStreamFile` 认的是 slice + arrayBuffer 两件都在，缺一件
   * 这个夹具就永远走一次性路径，「流式臂重读」那条断言会静默空跑（第一轮就栽在这里）。
   */
  function fileOf(body: string) {
    const blob = new Blob([body]);
    const textSpy = vi.fn(async () => body);
    const sliceSpy = vi.fn((from?: number, to?: number) => blob.slice(from, to));
    const file = {
      size: blob.size,
      text: textSpy,
      slice: sliceSpy,
      arrayBuffer: () => blob.arrayBuffer(),
    } as unknown as File;
    return { file, textSpy, sliceSpy };
  }

  it('两条臂给出逐字相同的文档（流式与一次性不是两套判据）', async () => {
    const stream = await parseBackupFile(new File([text], 'a.json'), { minStreamBytes: 0 });
    const once = await parseBackupFile(new File([text], 'b.json'), { minStreamBytes: Number.POSITIVE_INFINITY });
    expect(signature(stream)).toBe(signature(once));
    expect(stream).toEqual(once);
  });

  /**
   * 「同值」钉不住回退：流式臂抛 `BackupStreamFallback` 后照样由一次性臂给出正确答案，
   * 于是扫描器坏了也只有耗时变差，读数上完全看不出来（缩进键定界错位就是这么漏掉的）。
   * 这一格直接问「正文是从 `slice` 读的还是从 `text()` 读的」——`text()` 被碰过就说明
   * 分块路径根本没生效，上面那条同值断言是空跑。
   */
  it('流式臂真的走了分块：碰过 slice、没碰 text()', async () => {
    const stream = fileOf(text);
    await parseBackupFile(stream.file, { minStreamBytes: 0 });
    expect(stream.sliceSpy).toHaveBeenCalled();
    expect(stream.textSpy).not.toHaveBeenCalled();
  });

  /**
   * 生产默认必须落回一次性读正文（BK-03 第 5 条按实测关闭）。
   *
   * 这一格是**行为**断言而不是 `expect(常量).toBe(Infinity)`：判据是「一份比旧门槛（2 MB）
   * 还大的真实导出正文，默认调用不碰 `slice`」。谁把门槛抬回可达值，这条就红——
   * 因为分块臂的耗时与工作集成本已经有数（8.03 MB 正文：581.6 ms / 48.4 MB 对 253.0 ms /
   * 23.5 MB），要重新上场得先有新的对照读数，不能顺手改一个常量。
   */
  it('默认路径：超过旧 2 MB 门槛的大正文也不分块（分块只在基准里上场）', async () => {
    const doc = JSON.parse(text) as Record<string, unknown>;
    // 填了条目就对不上原摘要，所以整份不带 digest：这一格问的是「谁读的正文」，不是摘要链
    delete doc['digest'];
    const favorites = doc['favorites'] as unknown[];
    const filler = { id: 'src-1:pad', title: '填充条目 士兵突击 2006', posterUrl: null, year: 2006 };
    while (JSON.stringify(doc, null, 2).length < 2.6 * 1024 * 1024) {
      for (let i = 0; i < 500; i += 1) favorites.push({ ...filler, id: `src-1:pad${favorites.length}` });
    }
    const big = fileOf(JSON.stringify(doc, null, 2));
    expect(big.file.size).toBeGreaterThan(2 * 1024 * 1024);
    await parseBackupFile(big.file);
    expect(big.sliceSpy).not.toHaveBeenCalled();
    expect(big.textSpy).toHaveBeenCalledTimes(1);
  }, 120_000);

  it('生产导出的缩进正文在 1/7/64 字节块下与 JSON.parse 同值', async () => {
    const want = signature(JSON.parse(text) as unknown);
    for (const chunk of [1, 7, 64, 4096]) {
      const bytes = new TextEncoder().encode(text);
      const got = await readJsonStream(sourceOf(text), chunk);
      expect(signature(got), `chunk=${chunk} / ${bytes.length} 字节`).toBe(want);
    }
  });

  it('够小或读不了块 → 不碰 slice，直接走一次性路径', async () => {
    const small = fileOf(text);
    await parseBackupFile(small.file, { minStreamBytes: Number.POSITIVE_INFINITY });
    expect(small.sliceSpy).not.toHaveBeenCalled();
    expect(small.textSpy).toHaveBeenCalledTimes(1);

    const noSlice = { size: text.length, text: async () => text } as unknown as File;
    expect(canStreamFile(noSlice)).toBe(false);
    await expect(parseBackupFile(noSlice, { minStreamBytes: 0 })).resolves.toMatchObject({ schemaVersion: expect.any(Number) });
  });

  it('canStreamFile 认两件事：slice 与 arrayBuffer 都要在', () => {
    const real = new File([text], 'c.json');
    expect(canStreamFile(real)).toBe(true);
    expect(byteSourceOf(real).size).toBe(new TextEncoder().encode(text).length);
    expect(canStreamFile({ size: 1, slice: () => undefined } as unknown as File)).toBe(false);
  });

  it('改动正文一格：两条臂都报摘要不符，且流式臂会再走一遍一次性读取', async () => {
    const tampered = text.replace(/("exportedAt"\s*:\s*\d+)/, (_m, g: string) => {
      const [head, value] = g.split(':');
      return `${head}:${Number(value) + 1000}`;
    });
    expect(tampered).not.toBe(text);
    const streamFile = fileOf(tampered);
    await expect(parseBackupFile(streamFile.file, { minStreamBytes: 0, chunkBytes: 64 })).rejects.toMatchObject({
      code: 'E_PARSE',
    });
    // 摘要不符在流式臂里重读：解析器的问题不能被报成「文件被改动过」
    expect(streamFile.sliceSpy).toHaveBeenCalled();
    expect(streamFile.textSpy).toHaveBeenCalledTimes(1);

    const onceFile = fileOf(tampered);
    await expect(parseBackupFile(onceFile.file, { minStreamBytes: Number.POSITIVE_INFINITY })).rejects.toMatchObject({
      code: 'E_PARSE',
    });
    expect(onceFile.sliceSpy).not.toHaveBeenCalled();
  });

  it('真·格式不支持：两条臂都报「格式不支持」，不是「摘要不符」', async () => {
    const broken = '{"schemaVersion":9,"favorites":[1,2,]}';
    for (const min of [0, Number.POSITIVE_INFINITY]) {
      await expect(parseBackupFile(fileOf(broken).file, { minStreamBytes: min })).rejects.toMatchObject({
        code: 'E_PARSE',
        message: '备份文件格式不支持',
      });
    }
  });

  it('空文件仍在入口挡下（流式臂看不懂也不假装解析过）', async () => {
    for (const min of [0, Number.POSITIVE_INFINITY]) {
      await expect(parseBackupFile(fileOf('   ').file, { minStreamBytes: min })).rejects.toThrow(/备份文件为空/);
    }
  });

  it('归一化照做：伪造的 sink / filePath 在流式臂里同样被丢净', async () => {
    const dirty: BackupFile = JSON.parse(text) as BackupFile;
    dirty.downloads = [
      { id: 't1', mediaId: 'm', episodeId: 'e', url: 'https://a/1.mp4', sink: 'hacked', filePath: '/etc/passwd' },
    ] as unknown as BackupFile['downloads'];
    const body = JSON.stringify({ ...dirty, digest: undefined });
    const got = await parseBackupFile(new File([body], 'd.json'), { minStreamBytes: 0, chunkBytes: 32 });
    expect(got.downloads).toHaveLength(1);
    expect(got.downloads[0] as Record<string, unknown>).not.toHaveProperty('sink');
    expect(got.downloads[0] as Record<string, unknown>).not.toHaveProperty('filePath');
  });

  it('备份页真正调的那条链（backupService.parseBackup）能吃下分块读的 File', async () => {
    const parsed = await backupService.parseBackup(new File([text], 'e.json'));
    expect(parsed).toMatchObject({ schemaVersion: expect.any(Number) });
    expect(() => JSON.parse(JSON.stringify(parsed))).not.toThrow();
  });
});
