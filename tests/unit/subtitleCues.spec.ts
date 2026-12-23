/**
 * F03：字幕 cue 的序列化与几何变换（纯函数层）。
 *
 * 这一层钉的是"导出去的东西还回得来"和"校正不会偷偷改时间"两件事：
 * - 序列化用**播放器自己的 `parseVtt`** 回读，而不是我们自己的正则——工作台写出的文件
 *   最终要由那条链路消费，两边对不上就是"导出能用、挂载是空的"；
 * - 时间码在平移/缩放/双语合并里都必须可预期：合并只换正文，缩放只按倍率，
 *   非法输入一律退回"什么都不做"而不是把整份压进第 0 秒；
 * - 丢弃要计数（乱码 / 空正文 / 时间倒挂分档），界面上"没漏，是这几条本来就不合法"
 *   这句话的证据就在这里。
 */
import { describe, expect, it } from 'vitest';

import { parseVtt } from '@/player/SrtConverter';
import {
  chunkCues,
  cueFingerprint,
  cuesEndSec,
  cuesToSrt,
  cuesToVtt,
  formatCueTimestamp,
  mergeBilingual,
  normalizeCueText,
  sanitizeCues,
  scaleCues,
  shiftCues,
  stripCueMarkup,
} from '@/shared/subtitleCues';
import type { SubtitleCueLike } from '@/types';

function cue(startSec: number, endSec: number, text: string): SubtitleCueLike {
  return { startSec, endSec, text };
}

const SAMPLE: SubtitleCueLike[] = [cue(0, 2.5, '第一句'), cue(2.5, 5.123, '第二句\n还在说'), cue(61, 63.5, '第三句')];

describe('时间码格式化', () => {
  it('毫秒三位、小时补零，SRT 走逗号分隔', () => {
    expect(formatCueTimestamp(0)).toBe('00:00:00.000');
    expect(formatCueTimestamp(61.5)).toBe('00:01:01.500');
    expect(formatCueTimestamp(3661.004)).toBe('01:01:01.004');
    expect(formatCueTimestamp(2.5, true)).toBe('00:00:02,500');
  });

  it('负数与非有限数都钳到 0，而不是写出解析端整行丢掉的负号', () => {
    expect(formatCueTimestamp(-3)).toBe('00:00:00.000');
    expect(formatCueTimestamp(Number.NaN)).toBe('00:00:00.000');
    expect(formatCueTimestamp(Number.POSITIVE_INFINITY)).toBe('00:00:00.000');
  });
});

describe('文本归一', () => {
  it('换行归一 + 去首尾空白', () => {
    expect(normalizeCueText('a\r\nb\rc')).toBe('a\nb\nc');
    expect(normalizeCueText('  填过的  ')).toBe('填过的');
  });

  it('剥掉 VTT/SRT/ASS 的行内标记，但保留正文', () => {
    expect(stripCueMarkup('<i>斜体</i> 台词')).toBe('斜体 台词');
    expect(stripCueMarkup('{\\an8}{\\pos(320,40)}居中台词')).toBe('居中台词');
    expect(stripCueMarkup('尾行\n  ')).toBe('尾行');
  });

  it('超长的尖括号内容不当标记处理（那是正文里的一个符号，不是标签）', () => {
    const long = `<${'x'.repeat(120)}>`;
    expect(stripCueMarkup(long)).toBe(long);
  });
});

describe('cue → 文件正文，且播放器读得回来', () => {
  it('WebVTT 往返：条数、时间码、多行正文都不变形', () => {
    const round = parseVtt(cuesToVtt(SAMPLE));
    expect(round.map((row) => [row.startSec, row.endSec])).toEqual([
      [0, 2.5],
      [2.5, 5.123],
      [61, 63.5],
    ]);
    expect(round.map((row) => row.text)).toEqual(['第一句', '第二句\n还在说', '第三句']);
  });

  it('SRT 正文也能被同一个解析器读回（逗号毫秒在 `parseTimestamp` 里按点处理）', () => {
    const round = parseVtt(cuesToSrt(SAMPLE));
    expect(round).toHaveLength(3);
    expect(round[2].startSec).toBe(61);
    expect(round[1].text).toBe('第二句\n还在说');
  });

  it('导出时就把标记清干净，用户拿到的文件里没有我们剥掉的那类噪声', () => {
    const text = cuesToVtt([cue(1, 2, '<i>带标记</i> 的台词')]);
    expect(text).toContain('带标记 的台词');
    expect(text).not.toContain('<i>');
  });

  it('空表只出一个带头的文件，不是半截字幕', () => {
    expect(cuesToVtt([]).trim()).toBe('WEBVTT F03 字幕工作台');
    expect(parseVtt(cuesToVtt([]))).toEqual([]);
  });
});

describe('清洗与丢弃分档', () => {
  it('非有限时间、倒挂时间、空正文各归各的计数', () => {
    const { cues, dropped } = sanitizeCues([
      cue(1, 2, '好的'),
      cue(Number.NaN, 3, '坏时间'),
      cue(5, 4, '倒着来'),
      cue(7, 8, '   '),
      cue(3, 4, '<i></i>'),
    ]);
    expect(dropped).toEqual({ nonFinite: 1, empty: 2, inverted: 1 });
    expect(cues.map((row) => row.text)).toEqual(['好的']);
  });

  it('按起始时间重排，导出顺序与时间轴一致', () => {
    const { cues } = sanitizeCues([cue(30, 31, '后'), cue(2, 3, '先')]);
    expect(cues.map((row) => row.startSec)).toEqual([2, 30]);
  });

  it('整条落在片头之前（负时间）按丢弃处理，而不是留一条 0→0 闪一下就没了', () => {
    const { cues, dropped } = sanitizeCues([cue(-5, -1, '片头前的对白'), cue(-1, 3, '跨过零点')]);
    expect(cues.map((row) => [row.startSec, row.endSec])).toEqual([[0, 3]]);
    expect(dropped.inverted).toBe(1);
  });
});

describe('平移与缩放', () => {
  it('整体平移保持时长不变，且不写出负时间', () => {
    const shifted = shiftCues(SAMPLE, -1);
    expect(shifted.map((row) => [row.startSec, row.endSec])).toEqual([
      [0, 1.5],
      [1.5, 4.123],
      [60, 62.5],
    ]);
  });

  it('非有限倍率与 1 都等于原样，正倍率按比例走', () => {
    expect(scaleCues(SAMPLE, Number.NaN).map((row) => row.endSec)).toEqual(SAMPLE.map((row) => row.endSec));
    expect(scaleCues(SAMPLE, 0).map((row) => row.endSec)).toEqual(SAMPLE.map((row) => row.endSec));
    expect(scaleCues([cue(10, 20, 'x')], 2).map((row) => [row.startSec, row.endSec])).toEqual([[20, 40]]);
  });

  it('缩放不会把正文改掉半字（只动时间）', () => {
    expect(scaleCues(SAMPLE, 1.042).map((row) => row.text)).toEqual(SAMPLE.map((row) => row.text));
  });
});

describe('内容指纹', () => {
  it('同内容同序同时间 ⇒ 同号；续传与缓存命中全靠这条稳定性', () => {
    expect(cueFingerprint(SAMPLE)).toBe(cueFingerprint(SAMPLE.map((row) => ({ ...row }))));
    expect(cueFingerprint(SAMPLE)).toMatch(/^[0-9a-f]{16}$/);
  });

  it('改一个字、改时间码、换顺序都换号——「改了源字幕还拿旧译文」这条路是关着的', () => {
    const base = cueFingerprint(SAMPLE);
    expect(cueFingerprint([cue(0, 2.5, '第一句。'), cue(2.5, 5.123, '第二句\n还在说'), cue(61, 63.5, '第三句')])).not.toBe(base);
    expect(cueFingerprint([cue(0.1, 2.5, '第一句'), cue(2.5, 5.123, '第二句\n还在说'), cue(61, 63.5, '第三句')])).not.toBe(base);
    expect(cueFingerprint([...SAMPLE].reverse())).not.toBe(base);
  });

  it('行内标记与首尾空白不算内容差异（同一句话的两种写法同号）', () => {
    expect(cueFingerprint([cue(1, 2, '<i>你好</i>')])).toBe(cueFingerprint([cue(1, 2, '你好  ')]));
  });
});

describe('分块', () => {
  it('按上限切块，最后一块可以不满', () => {
    const many = Array.from({ length: 125 }, (_, i) => cue(i, i + 1, `第${i}句`));
    expect(chunkCues(many, 60).map((chunk) => chunk.length)).toEqual([60, 60, 5]);
  });

  it('空表回空数组，而不是一块空 prompt', () => {
    expect(chunkCues([], 60)).toEqual([]);
  });

  it('非法块大小按 1 处理，不会死循环也不会整份吞进一块', () => {
    expect(chunkCues([cue(1, 2, 'a'), cue(3, 4, 'b')], 0)).toHaveLength(2);
  });
});

describe('双语合并', () => {
  it('按序号对位，时间码始终取源', () => {
    const target = [cue(0, 2.5, 'Line one'), cue(2.5, 5, 'Line two')];
    const merged = mergeBilingual([cue(0, 9, '第一句'), cue(2.5, 9, '第二句')], target);
    expect(merged.map((row) => [row.startSec, row.endSec])).toEqual([
      [0, 9],
      [2.5, 9],
    ]);
    expect(merged[0].text).toBe('第一句\nLine one');
  });

  it('译文短一截时只补缺的那部分，不把后面的译文串到别的时间上', () => {
    const source = [cue(0, 1, '甲'), cue(1, 2, '乙'), cue(2, 3, '丙')];
    const merged = mergeBilingual(source, [cue(0, 1, 'A')]);
    expect(merged.map((row) => row.text)).toEqual(['甲\nA', '乙', '丙']);
    expect(merged[2].text).toBe('丙');
  });

  it('目标在前时上下顺序反过来，且空译文不产出半行', () => {
    const source = [cue(0, 1, '甲'), cue(1, 2, '乙')];
    const merged = mergeBilingual(source, [cue(0, 1, 'A'), cue(1, 2, '   ')], 'target-first');
    expect(merged[0].text).toBe('A\n甲');
    expect(merged[1].text).toBe('乙');
  });
});

describe('覆盖时长', () => {
  it('取最后一条的结束时刻，坏数据不参与', () => {
    expect(cuesEndSec([cue(0, 5, 'a'), cue(6, Number.NaN, 'b'), cue(7, 42, 'c')])).toBe(42);
    expect(cuesEndSec([])).toBe(0);
  });
});
