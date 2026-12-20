/**
 * A4：体积文案的两把尺各自有主，重复实现收敛到这一处。
 *
 * 收敛前有 5 份字节梯子（备份页里还抄了两遍、日志页一份、导入诊断一份，加上共享的那个），
 * 行为只差在非法值和大数——所以这里把**两把尺的分歧**钉成断言，而不是把它们并成一把：
 * - `formatBytes`：媒体/下载体积，设计规范 §11 的 MB/GB 口径，小到不足 1 KB 也说「1 KB」，
 *   拿不到数就说「0 MB」（VersionSheet 的 MuMu 验收 D5 就是从这个口径里补出来的 KB 档）；
 * - `formatBytesExact`：备份文件、日志文件、jar 估算这类「小到你想知道到底几字节」的产物，
 *   从 B 起跳，非法值给 `0 B`，够大时进 GB。
 *
 * 最后一条用例故意把同一个 512 B 在两把尺下的不同答案并排放着，防止后来者"顺手统一"。
 */
import { describe, expect, it } from 'vitest';

import { formatBytes, formatBytesExact } from '@/components/common/format';

describe('媒体体积口径（formatBytes，设计规范 §11）', () => {
  it('MB / GB 一把尺，1 位小数', () => {
    expect(formatBytes(1.5 * 1024 * 1024)).toBe('1.5 MB');
    expect(formatBytes(128.4 * 1024 * 1024)).toBe('128.4 MB');
    expect(formatBytes(3 * 1024 * 1024 * 1024)).toBe('3.0 GB');
  });

  it('不足 1 MB 进 KB 档，且不再出现「0 MB」的整除假象', () => {
    expect(formatBytes(512)).toBe('1 KB');
    expect(formatBytes(40 * 1024)).toBe('40 KB');
    expect(formatBytes(1023 * 1024)).toBe('1023 KB');
  });

  it('拿不到数一律 0 MB（null / undefined / 非有限 / 非正数）', () => {
    expect(formatBytes(0)).toBe('0 MB');
    expect(formatBytes(-1)).toBe('0 MB');
    expect(formatBytes(Number.NaN)).toBe('0 MB');
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe('0 MB');
    expect(formatBytes(null)).toBe('0 MB');
    expect(formatBytes(undefined)).toBe('0 MB');
  });
});

describe('产物体积口径（formatBytesExact，字节起跳）', () => {
  it('B / KB / MB / GB，1 位小数', () => {
    expect(formatBytesExact(512)).toBe('512 B');
    expect(formatBytesExact(1536)).toBe('1.5 KB');
    expect(formatBytesExact(3 * 1024 * 1024)).toBe('3.0 MB');
    expect(formatBytesExact(2 * 1024 * 1024 * 1024)).toBe('2.0 GB');
  });

  it('非法值与非正数给 0 B，不给 NaN MB / NaN B', () => {
    expect(formatBytesExact(0)).toBe('0 B');
    expect(formatBytesExact(-8)).toBe('0 B');
    expect(formatBytesExact(Number.NaN)).toBe('0 B');
    expect(formatBytesExact(null)).toBe('0 B');
    expect(formatBytesExact(undefined)).toBe('0 B');
  });

  it('两把尺的分歧是有意的：同一 512 B，媒体侧说 1 KB，产物侧说 512 B', () => {
    expect(formatBytes(512)).toBe('1 KB');
    expect(formatBytesExact(512)).toBe('512 B');
  });
});
