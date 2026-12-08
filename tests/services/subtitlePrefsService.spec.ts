import { beforeEach, describe, expect, it, vi } from 'vitest';

import { kvRepo } from '@/db/repositories/kvRepo';
import { subtitleCharsetKeyOf, subtitleOffsetKeyOf } from '@/db/kvKeys';
import {
  SUBTITLE_OFFSET_LIMIT_SEC,
  SUBTITLE_PREFERENCE_CHARSETS,
  availableCharsets,
  clearSubtitlePrefs,
  ensureSubtitlePrefsLoaded,
  isPersistable,
  prefsOf,
  setSubtitleCharsetPref,
  setSubtitleOffsetPref,
  __resetSubtitlePrefs,
} from '@/services/subtitlePrefsService';
import { charsetSupported } from '@/player/subtitleCodec';
import { logger } from '@/shared/logger';

import { resetAll } from '../unit/helpers';

/**
 * MD-04 批次 D：字幕修正记忆（编码 + 单条偏移）。
 *
 * 钉住的实况：
 * - 落盘主键是 `bindingKey` 而不是 `track.id`（手动外挂的 id 每次重进都变）；
 *   没有稳定身份的轨道**一律不落盘**，这是如实缺不是漏实现；
 * - 读侧防御式归一：老库/手改库可能给出任意形状，认不出的编码档与越界/非数字偏移
 *   要么丢弃要么钳位，不许原样流进面板；
 * - 写库失败回滚内存——界面说「已记住」而库里没有，比不记更糟；
 * - 读库失败按「没有修正」继续（不能因它锁死字幕面板），但必须告警一次；
 * - `null` 撤销走删键，不留 null 占位；
 * - 面板可选项以运行环境真解得动为准（`availableCharsets` 过 `charsetSupported`）。
 */
async function rawKeys(): Promise<string[]> {
  return (await kvRepo.keys()).sort();
}

beforeEach(async () => {
  __resetSubtitlePrefs();
  await resetAll();
});

describe('字幕修正的读取与归一', () => {
  it('库里没有记录时是全空档（编码自动 + 跟随全局偏移）', async () => {
    await ensureSubtitlePrefsLoaded();
    expect(prefsOf('anything')).toEqual({ charset: null, offsetSec: null });
  });

  it('同一 bindingKey 的编码与偏移合并成一条，不同 key 互不干扰', async () => {
    await kvRepo.set(subtitleCharsetKeyOf('a'), 'gb18030');
    await kvRepo.set(subtitleOffsetKeyOf('a'), -12.5);
    await kvRepo.set(subtitleCharsetKeyOf('b'), 'big5');
    __resetSubtitlePrefs();
    await ensureSubtitlePrefsLoaded();

    expect(prefsOf('a')).toEqual({ charset: 'gb18030', offsetSec: -12.5 });
    expect(prefsOf('b')).toEqual({ charset: 'big5', offsetSec: null });
  });

  it('认不出的编码档与非数字偏移直接丢弃，不原样流进界面', async () => {
    await kvRepo.set(subtitleCharsetKeyOf('a'), 'shift-jis');
    await kvRepo.set(subtitleCharsetKeyOf('b'), 42);
    await kvRepo.set(subtitleCharsetKeyOf('c'), null);
    await kvRepo.set(subtitleOffsetKeyOf('a'), '3');
    await kvRepo.set(subtitleOffsetKeyOf('b'), Number.NaN);
    await kvRepo.set(subtitleOffsetKeyOf('c'), { v: 1 });
    __resetSubtitlePrefs();
    await ensureSubtitlePrefsLoaded();

    for (const key of ['a', 'b', 'c']) {
      expect(prefsOf(key), key).toEqual({ charset: null, offsetSec: null });
    }
  });

  it('越界偏移读回时钳到上下限（老档可能存过更大的值）', async () => {
    await kvRepo.set(subtitleOffsetKeyOf('a'), 9999);
    await kvRepo.set(subtitleOffsetKeyOf('b'), -9999);
    __resetSubtitlePrefs();
    await ensureSubtitlePrefsLoaded();

    expect(prefsOf('a').offsetSec).toBe(SUBTITLE_OFFSET_LIMIT_SEC);
    expect(prefsOf('b').offsetSec).toBe(-SUBTITLE_OFFSET_LIMIT_SEC);
  });

  it('只吃自己前缀族的键，别的键位不串进来', async () => {
    await kvRepo.set('media.overlay.x', 'gb18030');
    await kvRepo.set('danmakuLikes:x#1', 30);
    __resetSubtitlePrefs();
    await ensureSubtitlePrefsLoaded();

    expect(prefsOf('x')).toEqual({ charset: null, offsetSec: null });
    expect(prefsOf('x#1')).toEqual({ charset: null, offsetSec: null });
  });

  it('读库失败按「没有修正」继续并告警一次（不锁死面板，也不静默丢记忆）', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const keys = vi.spyOn(kvRepo, 'keys').mockRejectedValueOnce(new Error('配额爆了'));

    await expect(ensureSubtitlePrefsLoaded()).resolves.toBeUndefined();
    expect(prefsOf('a')).toEqual({ charset: null, offsetSec: null });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('读取字幕修正记录失败');

    keys.mockRestore();
    warn.mockRestore();
  });

  it('并发调用共享同一份读取，读完后下次还能重读', async () => {
    await kvRepo.set(subtitleCharsetKeyOf('a'), 'gbk');
    __resetSubtitlePrefs();
    const keys = vi.spyOn(kvRepo, 'keys');

    await Promise.all([ensureSubtitlePrefsLoaded(), ensureSubtitlePrefsLoaded()]);
    const afterFirst = keys.mock.calls.length;
    expect(prefsOf('a').charset).toBe('gbk');

    await ensureSubtitlePrefsLoaded();
    expect(keys.mock.calls.length).toBeGreaterThan(afterFirst);
    keys.mockRestore();
  });
});

describe('字幕修正的写入与撤销', () => {
  it('写库成功后内存与库里同一份值（UI 立刻可见）', async () => {
    await ensureSubtitlePrefsLoaded();
    await setSubtitleCharsetPref('a', 'gb18030');
    await setSubtitleOffsetPref('a', 5);

    expect(prefsOf('a')).toEqual({ charset: 'gb18030', offsetSec: 5 });
    expect(await kvRepo.get(subtitleCharsetKeyOf('a'))).toBe('gb18030');
    expect(await kvRepo.get(subtitleOffsetKeyOf('a'))).toBe(5);
  });

  it('写入即钳位：越界值不以原始形态落库', async () => {
    await ensureSubtitlePrefsLoaded();
    await setSubtitleOffsetPref('a', 5000);

    expect(prefsOf('a').offsetSec).toBe(SUBTITLE_OFFSET_LIMIT_SEC);
    expect(await kvRepo.get(subtitleOffsetKeyOf('a'))).toBe(SUBTITLE_OFFSET_LIMIT_SEC);
  });

  it('撤销走删键，不留 null 占位', async () => {
    await ensureSubtitlePrefsLoaded();
    await setSubtitleCharsetPref('a', 'big5');
    await setSubtitleOffsetPref('a', -3);
    await setSubtitleCharsetPref('a', null);
    await setSubtitleOffsetPref('a', null);

    expect(prefsOf('a')).toEqual({ charset: null, offsetSec: null });
    expect(await rawKeys()).toEqual([]);
  });

  it('clearSubtitlePrefs 两个字段一起回空档', async () => {
    await ensureSubtitlePrefsLoaded();
    await setSubtitleCharsetPref('a', 'gbk');
    await setSubtitleOffsetPref('a', 8);

    await clearSubtitlePrefs('a');

    expect(prefsOf('a')).toEqual({ charset: null, offsetSec: null });
    expect(await rawKeys()).toEqual([]);
  });

  it('写库失败回滚内存并抛出原错误（界面不能说自己记住了）', async () => {
    await ensureSubtitlePrefsLoaded();
    await setSubtitleOffsetPref('a', 7);
    const set = vi.spyOn(kvRepo, 'set').mockRejectedValueOnce(new Error('IDB 事务失败'));
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

    await expect(setSubtitleOffsetPref('a', -2)).rejects.toThrow();
    expect(prefsOf('a')).toEqual({ charset: null, offsetSec: 7 });
    expect(warn.mock.calls.some((c) => String(c[0]).includes('字幕修正未能保存'))).toBe(true);

    set.mockRestore();
    warn.mockRestore();
  });

  it('删除失败同样回滚（否则内存与库分叉到下次开机）', async () => {
    await ensureSubtitlePrefsLoaded();
    await setSubtitleCharsetPref('a', 'gbk');
    const del = vi.spyOn(kvRepo, 'delete').mockRejectedValueOnce(new Error('删不动'));
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

    await expect(setSubtitleCharsetPref('a', null)).rejects.toThrow();
    expect(prefsOf('a').charset).toBe('gbk');

    del.mockRestore();
    vi.restoreAllMocks();
  });
});

describe('可持久化身份与可选档位', () => {
  it('没有 bindingKey（undefined / 空串）的轨道一律不落盘', async () => {
    await ensureSubtitlePrefsLoaded();

    await expect(setSubtitleCharsetPref(undefined, 'gbk')).resolves.toBeUndefined();
    await expect(setSubtitleOffsetPref('', 5)).resolves.toBeUndefined();
    await expect(setSubtitleCharsetPref(null, 'gbk')).resolves.toBeUndefined();
    await expect(clearSubtitlePrefs(undefined)).resolves.toBeUndefined();

    expect(await rawKeys()).toEqual([]);
    expect(isPersistable(undefined)).toBe(false);
    expect(isPersistable('a')).toBe(true);
    expect(prefsOf(undefined)).toEqual({ charset: null, offsetSec: null });
  });

  it('面板档位只给本环境真解得动的（选了照样乱码的选项不给）', () => {
    const list = availableCharsets();
    expect(list.length).toBeGreaterThan(0);
    expect(list.every((c) => SUBTITLE_PREFERENCE_CHARSETS.includes(c))).toBe(true);
    expect(list.every((c) => charsetSupported(c))).toBe(true);
    expect(list).toContain('utf-8');
  });
});
