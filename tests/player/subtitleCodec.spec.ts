/**
 * MD-04 批次 A：字幕编码判定与 ASS → WebVTT
 *
 * 钉住的都是旧口径会做错、且错得很安静的事：
 * - UTF-16 无 BOM 在旧口径下「严格 UTF-8 成功」→ 产出夹 NUL 的假文本 → 0 条字幕，
 *   用户看到的是「字幕内容无法解析」，而他的文件好好的（验收第 1 条）。
 * - 判定不出来时不许把猜测当结论：`confident: false` 必须能被界面读到。
 * - ASS 只还原对白 + 粗斜下划线，**样式丢失必须报出来**（决策 U5），静默降级等于骗人。
 */
import { describe, expect, it } from 'vitest';

import { parseVtt } from '@/player/SrtConverter';
import {
  assTimeToSeconds,
  assToVtt,
  convertAss,
  decodeSubtitleBytes,
  subtitleFormatOfName,
  type SubtitleCharset,
} from '@/player/subtitleCodec';

/** 判错 UTF-16 的产物就是这个字符塞满全文；按码位构造，测试文件本身不留裸 NUL */
const NUL = String.fromCharCode(0);
const BOM_CHAR = String.fromCharCode(0xfeff);

function bytesOf(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** UTF-16LE（无 BOM）：每字符两字节、小端 */
function utf16le(text: string): Uint8Array {
  const out = new Uint8Array(text.length * 2);
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    out[i * 2] = code & 0xff;
    out[i * 2 + 1] = code >> 8;
  }
  return out;
}

function utf16be(text: string): Uint8Array {
  const out = new Uint8Array(text.length * 2);
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    out[i * 2] = code >> 8;
    out[i * 2 + 1] = code & 0xff;
  }
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** 运行时是否认 gb18030（决定 GBK 档报出来的名字，不影响判定顺序） */
const gb18030Supported = (() => {
  try {
    new TextDecoder('gb18030');
    return true;
  } catch {
    return false;
  }
})();

/** 「中」D6D0 「文」CEC4 —— GBK 家族的双字节序列，严格 UTF-8 必定失败 */
const GBK_ZHONGWEN = new Uint8Array([0xd6, 0xd0, 0xce, 0xc4]);

const SAMPLE_SRT =
  '1\r\n00:00:01,000 --> 00:00:02,000\r\n第一句台词\r\n\r\n2\r\n00:00:03,000 --> 00:00:04,000\r\n第二句台词\r\n';

describe('decodeSubtitleBytes —— 字符集判定', () => {
  it('UTF-8 无 BOM：严格解码且命中结构锚点，判为可信', () => {
    const res = decodeSubtitleBytes(bytesOf(SAMPLE_SRT));
    expect(res.charset).toBe('utf-8');
    expect(res.confident).toBe(true);
    expect(res.evidence).toBe('strict');
    expect(res.text).toContain('第一句台词');
  });

  it('UTF-8 BOM：走 BOM 档并剥掉 BOM（旧实现把 BOM 留给下游处理）', () => {
    const input = concat(new Uint8Array([0xef, 0xbb, 0xbf]), bytesOf('00:00:01,000 --> 00:00:02,000\n中文\n'));
    const res = decodeSubtitleBytes(input);
    expect(res.evidence).toBe('bom');
    expect(res.charset).toBe('utf-8');
    expect(res.text.startsWith(BOM_CHAR)).toBe(false);
    expect(res.text).toContain('中文');
  });

  it('UTF-16LE 带 BOM', () => {
    const input = concat(new Uint8Array([0xff, 0xfe]), utf16le('00:00:01,000 --> 00:00:02,000\n测试字幕\n'));
    const res = decodeSubtitleBytes(input);
    expect(res.charset).toBe('utf-16le');
    expect(res.evidence).toBe('bom');
    expect(res.text).toContain('-->');
    expect(res.text).toContain('测试字幕');
  });

  it('UTF-16BE 带 BOM', () => {
    const input = concat(new Uint8Array([0xfe, 0xff]), utf16be('00:00:01,000 --> 00:00:02,000\n測試\n'));
    const res = decodeSubtitleBytes(input);
    expect(res.charset).toBe('utf-16be');
    expect(res.text).toContain('測試');
  });

  /** 这条是旧实现最典型的错法：UTF-16LE 的 ASCII 段是合法 UTF-8，严格校验会"成功" */
  it('UTF-16LE 无 BOM：按 NUL 分布判掉，不产出夹 NUL 的假文本', () => {
    const res = decodeSubtitleBytes(utf16le(SAMPLE_SRT));
    expect(res.charset).toBe('utf-16le');
    expect(res.evidence).toBe('nul');
    expect(res.confident).toBe(true);
    expect(res.text).not.toContain(NUL);
    expect(res.text).toContain('第一句台词');
    expect(parseVtt(res.text)).toHaveLength(2);
  });

  /** 中文密集的 UTF-16：NUL 占比可能被空行摊薄，靠「严格解码 + 露出锚点」这一关翻案 */
  it('NUL 分布判不出的 UTF-16LE，仍能靠结构锚点判对而不是兜底', () => {
    const res = decodeSubtitleBytes(utf16le('00:00:01,000 --> 00:00:02,000\n中文台词\n'));
    expect(['nul', 'strict']).toContain(res.evidence);
    expect(res.charset).toBe('utf-16le');
    expect(res.confident).toBe(true);
    expect(res.text).not.toContain(NUL);
    expect(res.text).toContain('中文台词');
  });

  it('GBK 中文：严格 UTF-8 失败后按 GBK 家族解出且判为可信', () => {
    const input = concat(bytesOf('00:00:01,000 --> 00:00:02,000\n'), GBK_ZHONGWEN, bytesOf('\n'));
    const res = decodeSubtitleBytes(input);
    expect(['gbk', 'gb18030']).toContain(res.charset);
    expect(res.confident).toBe(true);
    expect(res.text).toContain('中文');
  });

  /** 旧实现只试 `gbk`：GB18030 的四字节序列严格解码失败 → 落到宽容 UTF-8 → 乱码 */
  it('GB18030 四字节序列不再退化成乱码', () => {
    // 82 31 8F 35 是 GB18030 的标准四字节例（GBK 视之为非法，严格 UTF-8 也解不出）
    const input = concat(
      bytesOf('00:00:01,000 --> 00:00:02,000\n'),
      new Uint8Array([0x82, 0x31, 0x8f, 0x35]),
      bytesOf('\n'),
    );
    const res = decodeSubtitleBytes(input);
    const lenientUtf8 = new TextDecoder('utf-8').decode(input);
    if (!gb18030Supported) {
      // 运行时不认 gb18030 时，宁可报「编码未确认」也不要把猜测当结论
      expect(res.confident).toBe(false);
      return;
    }
    expect(res.charset).toBe('gb18030');
    expect(res.confident).toBe(true);
    expect(res.text).toBe(new TextDecoder('gb18030').decode(input));
    expect(res.text).not.toBe(lenientUtf8);
  });

  /** ASS 没有 `-->`；锚点只认时间轴的话，非 UTF-8 的 ASS 会被冤枉成「编码未确认」 */
  it('GBK 编码的 ASS 也能判可信（锚点含 ASS 的 Dialogue / Events）', () => {
    const input = concat(
      bytesOf(
        '[Script Info]\nTitle: demo\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,',
      ),
      GBK_ZHONGWEN,
      bytesOf('\n'),
    );
    const res = decodeSubtitleBytes(input);
    expect(['gbk', 'gb18030']).toContain(res.charset);
    expect(res.confident).toBe(true);
    expect(convertAss(res.text).cueCount).toBe(1);
  });

  /** 实测存在「带 UTF-8 BOM 但正文混 GBK」的坏文件：自动档只能按 BOM 解，手选 GBK 才救得回来 */
  it('用户指定的编码优先于 BOM，且手选时先剥 BOM 免得配对错位', () => {
    const input = concat(new Uint8Array([0xef, 0xbb, 0xbf]), GBK_ZHONGWEN, bytesOf(' --> x\n'));
    // 自动档：BOM 说了算，按 UTF-8 解 → 正文是替换符，且这份内容本身判不出可信度
    const auto = decodeSubtitleBytes(input);
    // 声明（UTF-8）与内容（GBK 正文）对不上：不去猜别的字符集，而是老实说「没确认」
    expect(auto.confident).toBe(false);
    expect(auto.evidence).toBe('fallback');
    const res = decodeSubtitleBytes(input, 'gbk' as SubtitleCharset);
    expect(res.evidence).toBe('user');
    expect(res.charset).toBe('gbk');
    expect(res.text).toContain('中文');
    expect(res.text).not.toContain('锘');
  });

  it('认不出时不谎报：兜底文本照给，但 confident 为假（界面据此说「编码未确认」）', () => {
    const res = decodeSubtitleBytes(new Uint8Array([0xf0, 0x28, 0x8c, 0xbc, 0xf0, 0x28, 0x8c, 0xbc, 0xf0, 0x28]));
    expect(res.confident).toBe(false);
    expect(res.evidence).toBe('fallback');
  });

  it('空输入不抛异常（挂载失败与内容不可解析要分得开）', () => {
    const res = decodeSubtitleBytes(new Uint8Array(0));
    expect(res.text).toBe('');
    expect(res.confident).toBe(false);
  });
});

describe('subtitleFormatOfName', () => {
  it('认四种后缀且大小写无关，`.ssa` 与 `.ass` 同族', () => {
    expect(subtitleFormatOfName('Movie.SRT')).toBe('srt');
    expect(subtitleFormatOfName('a/b/c.vtt')).toBe('vtt');
    expect(subtitleFormatOfName('x.ass')).toBe('ass');
    expect(subtitleFormatOfName('x.ASS')).toBe('ass');
    expect(subtitleFormatOfName('x.ssa')).toBe('ass');
    expect(subtitleFormatOfName('Movie.sub')).toBe('sub');
  });

  it('非字幕后缀返回 null，不猜', () => {
    expect(subtitleFormatOfName('Movie.mkv')).toBeNull();
    expect(subtitleFormatOfName('notes.txt')).toBeNull();
    expect(subtitleFormatOfName('noextension')).toBeNull();
    expect(subtitleFormatOfName('Movie.srt.bak')).toBeNull();
  });
});

describe('convertAss —— ASS/SSA → WebVTT', () => {
  const HEADER = [
    '[Script Info]',
    'Title: demo',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour',
    'Style: Default,Arial,48,&H00FFFFFF',
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ].join('\n');

  function ass(lines: string[]): string {
    return `${HEADER}\n${lines.join('\n')}\n`;
  }

  /** 默认列序里 Text 在第 10 列：时间轴按"Text 往前数两列"取的话，这里会变成 0 条 */
  it('普通对白：时间补到毫秒、可直接被 parseVtt 吃下', () => {
    const src = ass([
      'Dialogue: 0,0:01:02.50,0:01:05.00,Default,,0,0,0,,第一句',
      'Dialogue: 0,0:01:06.00,0:01:08.00,Default,,0,0,0,,第二句',
    ]);
    const out = convertAss(src);
    expect(out.dropped).toBe(0);
    expect(out.cueCount).toBe(2);
    expect(out.styleLost).toBe(false);
    expect(out.vtt).toContain('00:01:02.500 --> 00:01:05.000');
    const cues = parseVtt(out.vtt);
    expect(cues).toHaveLength(2);
    expect(cues[0]?.text).toBe('第一句');
    expect(cues[0]?.endSec).toBeCloseTo(65, 3);
    expect(cues[1]?.startSec).toBeCloseTo(66, 3);
  });

  it('`{\\pos \\c}` 等覆盖块剥掉文本，但必须报样式丢失', () => {
    const out = convertAss(ass(['Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\pos(100,200)\\c&H0000FF&}带样式的一句']));
    expect(out.vtt).toContain('带样式的一句');
    expect(out.vtt).not.toContain('\\pos');
    expect(out.styleLost).toBe(true);
  });

  it('\\N 转换行，\\i1/\\i0 映射成 VTT 的 <i>，且不算样式丢失', () => {
    const out = convertAss(ass(['Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,上半\\N下半\\i1强调\\i0收尾']));
    expect(out.styleLost).toBe(false);
    expect(parseVtt(out.vtt)[0]?.text).toBe('上半\n下半<i>强调</i>收尾');
  });

  it('未闭合的 <b> 补齐，免得半截标签变成屏幕上的字面尖括号', () => {
    const out = convertAss(ass(['Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,\\b1只开不闭']));
    expect(out.vtt).toContain('<b>只开不闭</b>');
  });

  it('Text 在最后一列时，正文里的逗号原样保留', () => {
    const out = convertAss(ass(['Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,你好，世界, 第二半']));
    expect(parseVtt(out.vtt)[0]?.text).toBe('你好，世界, 第二半');
  });

  it('自定义 Format 改了列序，按文件自己的列名取时间轴', () => {
    const src = ['[Events]', 'Format: Start, End, Text', 'Dialogue: 0:00:03.00,0:00:04.00,按新列序取'].join('\n');
    const out = convertAss(src);
    expect(out.dropped).toBe(0);
    expect(out.cueCount).toBe(1);
    expect(out.vtt).toContain('00:00:03.000 --> 00:00:04.000');
    expect(out.vtt).toContain('按新列序取');
  });

  it('`Comment:` 行不进 cue；时间倒挂的行被丢掉并计数', () => {
    const out = convertAss(ass([
      'Comment: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,被注释掉的一句',
      'Dialogue: 0,0:00:05.00,0:00:04.00,Default,,0,0,0,,倒挂',
      'Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,正常',
    ]));
    expect(out.cueCount).toBe(1);
    expect(out.dropped).toBe(1);
    expect(out.vtt).not.toContain('被注释掉的一句');
  });

  it('cue 按起始时间排序，序号连续（文件里乱序写也不影响展示顺序）', () => {
    const out = convertAss(ass([
      'Dialogue: 0,0:00:09.00,0:00:10.00,Default,,0,0,0,,后',
      'Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,先',
    ]));
    expect(parseVtt(out.vtt).map((c) => c.text)).toEqual(['先', '后']);
    expect(out.vtt).toContain('1\n00:00:01.000');
    expect(out.vtt).toContain('2\n00:00:09.000');
  });

  it('空白正文的行被丢掉（不产出没有内容的 cue）', () => {
    const out = convertAss(ass(['Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,  {\\pos(1,1)} ']));
    expect(out.cueCount).toBe(0);
    expect(out.dropped).toBe(1);
  });

  it('整份都是注释 → 0 条 cue 且只剩 WEBVTT 头（调用方据此报「无对白」）', () => {
    const out = convertAss(ass([]));
    expect(out.cueCount).toBe(0);
    expect(out.vtt).toBe('WEBVTT\n\n');
  });

  it('assToVtt 是 convertAss 的薄封装', () => {
    const src = ass(['Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,一句话']);
    expect(assToVtt(src)).toBe(convertAss(src).vtt);
  });
});

describe('assTimeToSeconds', () => {
  it('标准厘秒写法', () => {
    expect(assTimeToSeconds('0:00:01.50')).toBeCloseTo(1.5, 6);
    expect(assTimeToSeconds('1:02:03.04')).toBeCloseTo(3723.04, 6);
  });

  /** 小数位按位数换算：写死 /100 的话 `.500` 会变成 5 秒 */
  it('小数位数不是两位时仍按十进制小数读', () => {
    expect(assTimeToSeconds('0:00:01.5')).toBeCloseTo(1.5, 6);
    expect(assTimeToSeconds('0:00:01.500')).toBeCloseTo(1.5, 6);
    expect(assTimeToSeconds('0:00:01.05')).toBeCloseTo(1.05, 6);
  });

  it('不合法的时间返回 NaN，由调用方按丢弃处理', () => {
    expect(Number.isNaN(assTimeToSeconds(''))).toBe(true);
    expect(Number.isNaN(assTimeToSeconds('00:00:01,500'))).toBe(true);
    expect(Number.isNaN(assTimeToSeconds('abc'))).toBe(true);
  });
});
