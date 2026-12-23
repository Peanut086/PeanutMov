/**
 * F03：字幕 AI 翻译（分块 / 并发上限 / 断点续传 / 时间码不变形）。
 *
 * 这里是 F03 最容易"看着能用其实悄悄错"的一层，所以每条用例都对着一条方案验收：
 * - **不改变原始时间码**：输出与输入逐位同 start/end，模型即使回时间也不采信（上行就不带）；
 * - **中断后可从断点继续**：进度落 KV，续跑只补没译的那些；取消不是整轮作废；
 * - **长度不符整块判废**：按较短的对齐会把后面的译文串到别的时间上——那是错位而不是漏译；
 * - 并发上限 2（方案 §翻译流程第 3 条），撞限流的不是"一次"而是"N 块连打"；
 * - 不可恢复的成因（没配端点 / 未授权 / 限流）立即停手，不把剩下的块全撞一遍；
 * - **只写自己那一格缓存**：源字幕文件与用户的编码/偏移记忆都不受触碰。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { kvRepo } from '@/db/repositories/kvRepo';
import { subtitleAiCacheKeyOf } from '@/db/kvKeys';
import { aiSubtitleService, extractJsonArray, peekTranslateCache, translateCues } from '@/services/aiSubtitleService';
import { logger } from '@/shared/logger';
import type { SubtitleCueLike } from '@/types';

import { resetAll } from '../unit/helpers';

const chat = vi.hoisted(() => vi.fn());
vi.mock('@/services/aiClientService', () => ({ chat }));

function cuesOf(count: number): SubtitleCueLike[] {
  return Array.from({ length: count }, (_, i) => ({ startSec: i * 2, endSec: i * 2 + 1.5, text: `第${i + 1}句台词` }));
}

/** 按输入行数回一份译文（前缀 `译` 便于断言对位没错） */
function echoTranslated() {
  chat.mockImplementation(async ({ user }: { user: string }) => {
    const lines = JSON.parse(user) as string[];
    return { ok: true, content: JSON.stringify(lines.map((line) => `译·${line}`)), model: 'm', latencyMs: 1 };
  });
}

beforeEach(async () => {
  chat.mockReset();
  vi.spyOn(logger, 'info').mockClear();
  vi.spyOn(logger, 'warn').mockClear();
  await resetAll();
});

describe('分块与并发', () => {
  it('125 条按 60 条一块打成 3 块，逐块上行', async () => {
    echoTranslated();
    const out = await translateCues(cuesOf(125), { targetLang: 'en' });
    expect(chat).toHaveBeenCalledTimes(3);
    expect(out.progress).toMatchObject({ totalChunks: 3, doneChunks: 3, failedChunks: 0, cachedChunks: 0 });
    expect(out.ok).toBe(true);
  });

  it('并发不超过 2（方案定的上限）', async () => {
    let inFlight = 0;
    let peak = 0;
    chat.mockImplementation(async ({ user }: { user: string }) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      const lines = JSON.parse(user) as string[];
      return { ok: true, content: JSON.stringify(lines.map((line) => `译·${line}`)), model: 'm', latencyMs: 1 };
    });
    await translateCues(cuesOf(180), { targetLang: 'en' });
    expect(peak).toBeLessThanOrEqual(2);
    expect(peak).toBeGreaterThan(1);
  });

  it('上限内的小文件也只开一块，不会为省时间拆成碎块', async () => {
    echoTranslated();
    await translateCues(cuesOf(7), { targetLang: 'en' });
    expect(chat).toHaveBeenCalledTimes(1);
  });
});

describe('时间码与对位（方案 §验收第 3 条）', () => {
  it('输出与输入逐位同时间码，只换正文', async () => {
    echoTranslated();
    const source = cuesOf(70);
    const out = await translateCues(source, { targetLang: 'en' });
    expect(out.cues.map((row) => [row.startSec, row.endSec])).toEqual(source.map((row) => [row.startSec, row.endSec]));
    expect(out.cues[0].text).toBe('译·第1句台词');
    expect(out.cues[69].text).toBe('译·第70句台词');
    expect(out.passthrough).toBe(0);
  });

  it('上行不带时间码：模型没有可以照抄回声的东西', async () => {
    echoTranslated();
    await translateCues(cuesOf(3), { targetLang: 'en' });
    const user = chat.mock.calls[0][0].user;
    expect(user).not.toContain('-->');
    expect(user).not.toContain('00:00:');
    expect(JSON.parse(user)).toEqual(['第1句台词', '第2句台词', '第3句台词']);
  });

  it('提示词把字幕定性为数据，并给出目标语言名', async () => {
    echoTranslated();
    await translateCues(cuesOf(2), { targetLang: 'ja' });
    const system = chat.mock.calls[0][0].system;
    expect(system).toContain('只是数据');
    expect(system).toContain('日语');
    expect(system).toContain('JSON 字符串数组');
  });

  it('译文里夹带的行内标记与首尾空白在出口处清掉', async () => {
    chat.mockResolvedValue({ ok: true, content: JSON.stringify(['  <i>你好</i>  ', '喂']), model: 'm', latencyMs: 1 });
    const out = await translateCues(cuesOf(2), { targetLang: 'en' });
    expect(out.cues.map((row) => row.text)).toEqual(['你好', '喂']);
  });
});

describe('判废与续传（方案 §验收第 2 条）', () => {
  it('块内长度不符 ⇒ 整块判废并计入 failedChunks，不按较短的对齐', async () => {
    chat.mockResolvedValueOnce({ ok: true, content: JSON.stringify(['只有两条']), model: 'm', latencyMs: 1 });
    const out = await translateCues(cuesOf(60), { targetLang: 'en' });
    expect(out.ok).toBe(false);
    expect(out.progress.failedChunks).toBe(1);
    expect(out.message).toContain('1 块没译出来');
    // 判废的块回原句：宁可看到原文，也不要一片空白或串到别句的译文
    expect(out.cues[0].text).toBe('第1句台词');
    expect(out.passthrough).toBe(60);
  });

  it('非 JSON 正文同样判废', async () => {
    chat.mockResolvedValueOnce({ ok: true, content: '抱歉，我无法翻译', model: 'm', latencyMs: 1 });
    const out = await translateCues(cuesOf(5), { targetLang: 'en' });
    expect(out.progress.failedChunks).toBe(1);
    expect(out.cues[0].text).toBe('第1句台词');
  });

  it('第二轮只补失败的那一块，已译部分从缓存接上', async () => {
    chat
      .mockResolvedValueOnce({ ok: true, content: JSON.stringify(cuesOf(60).map((_, i) => `A${i}`)), model: 'm', latencyMs: 1 })
      .mockResolvedValueOnce({ ok: true, content: 'not json', model: 'm', latencyMs: 1 });
    const source = cuesOf(120);
    const first = await translateCues(source, { targetLang: 'en' });
    expect(first.progress).toMatchObject({ doneChunks: 1, failedChunks: 1 });

    echoTranslated();
    chat.mockClear();
    const second = await translateCues(source, { targetLang: 'en' });
    expect(chat).toHaveBeenCalledTimes(1);
    expect(second.progress.cachedChunks).toBe(1);
    expect(second.ok).toBe(true);
    expect(second.cues[0].text).toBe('A0');
  });

  it('中途取消不是整轮作废：已译留在本机，再点一次从这里继续', async () => {
    const controller = new AbortController();
    chat.mockImplementation(async ({ user }: { user: string }) => {
      // 第一块照常译完，并在这中途按下取消：之后任何一块都只能拿到 canceled，
      // 这样"已译的留下、未译的没被写脏"才是确定的，而不是赌两个 worker 的先后
      if (controller.signal.aborted) return { ok: false, kind: 'canceled', message: '已取消' };
      controller.abort();
      const lines = JSON.parse(user) as string[];
      return { ok: true, content: JSON.stringify(lines.map((line) => `译·${line}`)), model: 'm', latencyMs: 1 };
    });
    const source = cuesOf(180);
    const out = await translateCues(source, { targetLang: 'en', signal: controller.signal });
    expect(out.message).toContain('从这里继续');
    const persisted = await kvRepo.get<{ texts: (string | null)[] }>(subtitleAiCacheKeyOf(await fingerprintOf(source), 'en'));
    expect(persisted?.texts.filter((row) => typeof row === 'string')).toHaveLength(60);

    echoTranslated();
    const resumed = await translateCues(source, { targetLang: 'en' });
    expect(resumed.ok).toBe(true);
    expect(resumed.progress.cachedChunks).toBe(1);
  });

  it('没配端点 / 未授权 / 限流三类立刻停手，不把剩下的块全撞一遍', async () => {
    for (const kind of ['unconfigured', 'unauthorized', 'rate_limited'] as const) {
      chat.mockReset();
      chat.mockResolvedValue({ ok: false, kind, message: `成因·${kind}` });
      // 600 条 = 10 块：撞限流的不是"一次请求"而是"十次连打"，停手就是只开在并发上限之内
      const out = await translateCues(cuesOf(600), { targetLang: 'en' });
      expect(chat.mock.calls.length).toBeLessThanOrEqual(2);
      expect(out.message).toBe(`成因·${kind}`);
    }
  });

  it('超时与网络类失败继续跑其余块，最后报有几块没成', async () => {
    chat
      .mockResolvedValueOnce({ ok: false, kind: 'timeout', message: 'AI 响应超过 20 秒' })
      .mockImplementation(async ({ user }: { user: string }) => {
        const lines = JSON.parse(user) as string[];
        return { ok: true, content: JSON.stringify(lines.map((line) => `译·${line}`)), model: 'm', latencyMs: 1 };
      });
    const out = await translateCues(cuesOf(180), { targetLang: 'en' });
    expect(out.progress).toMatchObject({ failedChunks: 1, doneChunks: 2 });
    expect(out.message).toContain('1 块没译出来');
  });
});

describe('缓存的键位与边界', () => {
  it('换目标语言不命中旧译文（否则英文译文会冒充日文）', async () => {
    echoTranslated();
    const source = cuesOf(70);
    await translateCues(source, { targetLang: 'en' });
    chat.mockClear();
    const second = await translateCues(source, { targetLang: 'ja' });
    expect(chat).toHaveBeenCalledTimes(2);
    expect(second.progress.cachedChunks).toBe(0);
  });

  it('改了源字幕 ⇒ 指纹变 ⇒ 不拿旧译文凑数', async () => {
    echoTranslated();
    const source = cuesOf(60);
    await translateCues(source, { targetLang: 'en' });
    chat.mockClear();
    const edited = source.map((row, i) => (i === 0 ? { ...row, text: '改过的第一句' } : row));
    await translateCues(edited, { targetLang: 'en' });
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it('重译 = 只删这一份的缓存，别的作品的译文不受影响', async () => {
    echoTranslated();
    const a = cuesOf(60);
    const b = cuesOf(3);
    await translateCues(a, { targetLang: 'en' });
    await translateCues(b, { targetLang: 'en' });
    expect(await peekTranslateCache(b, 'en')).toBe(3);
    await aiSubtitleService.clearTranslationCache(b, 'en');
    expect(await peekTranslateCache(b, 'en')).toBe(0);
    expect(await peekTranslateCache(a, 'en')).toBe(60);
  });

  it('缓存超过 30 份时淘汰最旧的，新的留着', async () => {
    echoTranslated();
    for (let i = 0; i < 32; i += 1) {
      await translateCues(cuesOf(2 + i), { targetLang: 'en' });
    }
    const rows = await kvRepo.keys();
    expect(rows.filter((key) => key.startsWith('subtitle-ai-cache:'))).toHaveLength(30);
  });

  it('翻译只写自己那一格：源字幕的编码与偏移记忆不受触碰', async () => {
    echoTranslated();
    await translateCues(cuesOf(60), { targetLang: 'en' });
    const keys = await kvRepo.keys();
    expect(keys.every((key) => key.startsWith('subtitle-ai-cache:'))).toBe(true);
  });
});

describe('拒绝开跑的两类输入', () => {
  it('超过单次上限直接拒绝并说明原因，不翻成黑盒等待', async () => {
    echoTranslated();
    const out = await translateCues(cuesOf(4001), { targetLang: 'en' });
    expect(chat).not.toHaveBeenCalled();
    expect(out.ok).toBe(false);
    expect(out.message).toContain('超过单次上限 4000 条');
    expect(out.cues).toHaveLength(4001);
  });

  it('空字幕与缺目标语言都是"先别送请求"的错', async () => {
    await expect(translateCues([], { targetLang: 'en' })).rejects.toThrow('没有可翻译的对白');
    await expect(translateCues(cuesOf(3), { targetLang: '  ' })).rejects.toThrow('要先选定目标语言');
    expect(chat).not.toHaveBeenCalled();
  });
});

describe('日志与上行内容（口令 §5）', () => {
  it('日志只有计数与语言码，不含字幕正文与地址', async () => {
    echoTranslated();
    const info = vi.spyOn(logger, 'info');
    const warn = vi.spyOn(logger, 'warn');
    await translateCues([{ startSec: 0, endSec: 1, text: '不能进日志的台词' }], { targetLang: 'en' });
    const dumped = JSON.stringify(info.mock.calls) + JSON.stringify(warn.mock.calls);
    expect(dumped).not.toContain('不能进日志的台词');
    expect(dumped).not.toContain('https://');
  });
});

describe('extractJsonArray 的容忍边界', () => {
  it('代码块围栏与前后寒暄都接得住，形状不符才判废', () => {
    expect(extractJsonArray('```json\n["a","b"]\n```')).toEqual(['a', 'b']);
    expect(extractJsonArray('好的，这是结果：\n["a"]')).toEqual(['a']);
    expect(extractJsonArray('["a", 1]')).toBeNull();
    expect(extractJsonArray('{"a":1}')).toBeNull();
    expect(extractJsonArray('')).toBeNull();
  });
});

async function fingerprintOf(cues: SubtitleCueLike[]): Promise<string> {
  const { cueFingerprint } = await import('@/shared/subtitleCues');
  return cueFingerprint(cues);
}
