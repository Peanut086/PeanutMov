import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SubtitleTrack } from '@/types';
import { SubtitleManager } from '@/player/SubtitleManager';
import { charsetSupported } from '@/player/subtitleCodec';

/**
 * MD-04 批次 D：编码修正、单条偏移与本地挂载。
 *
 * 钉住的实况：
 * - 手选字符集**优先于 BOM 与一切探测**，且改档等于重解重载（旧 cues 是拿别的字符集解出来的）；
 * - 结论要分档交给界面：自动命中 / 你指定的 / 没把握三种说法不同，`encoding` 只在结论站得住时
 *   才有值——把未知说成 UTF-8 比不显示更糟；
 * - 单条偏移优先于全局，置 `null` 回落；同 id 换地址（切集）后手选编码与偏移都不跨集继承；
 * - 解出 0 条时分档报错：编码没把握要说「手动指定编码」，不能把用户的好文件判死。
 */
const VTT = 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\n第一句\n';

function track(id: string, url = `https://cdn.example.com/${id}.vtt`): SubtitleTrack {
  return { id, label: id, lang: 'zh', url, format: 'vtt', source: 'remote' };
}

function bytesOf(...parts: Array<number[] | string>): Uint8Array {
  const out: number[] = [];
  for (const part of parts) {
    if (typeof part === 'string') out.push(...new TextEncoder().encode(part));
    else out.push(...part);
  }
  return new Uint8Array(out);
}

/** 「中文台词」的 GBK 码（D6D0 CEC4 CCA8 B4CA）：UTF-8 严格解码必失败 */
const GBK_LINE = bytesOf('WEBVTT\n\n00:00:01.000 --> 00:00:03.000\n', [
  0xd6, 0xd0, 0xce, 0xc4, 0xcc, 0xa8, 0xb4, 0xca,
]);

function toBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function stubFetchBytes(bytes: Uint8Array): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () => ({
    ok: true,
    status: 200,
    arrayBuffer: async () => toBuffer(bytes),
  }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

/** UTF-16LE（含 BOM）：ASCII 段一半是 NUL，批次 A 的判据就是为它加的 */
function utf16LEBytes(text: string): Uint8Array {
  const out = new Uint8Array(2 + text.length * 2);
  out[0] = 0xff;
  out[1] = 0xfe;
  for (let i = 0; i < text.length; i += 1) {
    out[2 + i * 2] = text.charCodeAt(i) & 0xff;
    out[3 + i * 2] = text.charCodeAt(i) >> 8;
  }
  return out;
}

const AUTO_GBK = charsetSupported('gb18030') ? 'gb18030' : 'gbk';

describe('SubtitleManager 编码修正（MD-04 批次 D）', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('GBK 字节自动判出中文档并解出对白，结论标为自动判定', async () => {
    stubFetchBytes(GBK_LINE);
    const manager = new SubtitleManager();
    manager.setTracks([track('zh')]);
    await manager.setActive('zh');

    const state = manager.getCharsetState('zh');
    expect(state).not.toBeNull();
    expect(state?.confident).toBe(true);
    expect(state?.manual).toBe(false);
    // gb18030 是 GBK 的超集，运行时不支持时才退到 gbk（探测档位与面板档位同一口径）
    expect(state?.charset).toBe(AUTO_GBK);
    expect(state?.evidence).toBe('strict');
    expect(manager.textAt(2)).toBe('中文台词');
    expect(manager.getTracks()[0]?.encoding).toBe(state?.charset);
  });

  it('UTF-16LE 不再被当成合法 UTF-8 读成「0 条字幕」', async () => {
    stubFetchBytes(utf16LEBytes(VTT));
    const manager = new SubtitleManager();
    manager.setTracks([track('zh')]);
    await manager.setActive('zh');

    expect(manager.getCharsetState('zh')?.charset).toBe('utf-16le');
    expect(manager.textAt(2)).toBe('第一句');
  });

  it('手选编码优先于探测结论，并重解重载（旧 cues 不留在缓存里）', async () => {
    const fetchMock = stubFetchBytes(GBK_LINE);
    const manager = new SubtitleManager();
    manager.setTracks([track('zh')]);
    await manager.setActive('zh');
    expect(manager.textAt(2)).toBe('中文台词');

    await manager.setCharset('zh', 'utf-8');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const state = manager.getCharsetState('zh');
    expect(state?.charset).toBe('utf-8');
    expect(state?.manual).toBe(true);
    expect(state?.evidence).toBe('user');
    // 按 UTF-8 解 GBK 字节必然乱码：这条钉的是「真的重解了」，不是只改了个标签
    expect(manager.textAt(2)).not.toBe('中文台词');
    expect(manager.getCharsetOverride('zh')).toBe('utf-8');
  });

  it('撤销手选（null）回到自动探测结论，文本恢复', async () => {
    stubFetchBytes(GBK_LINE);
    const manager = new SubtitleManager();
    manager.setTracks([track('zh')]);
    await manager.setActive('zh');
    await manager.setCharset('zh', 'utf-8');
    expect(manager.textAt(2)).not.toBe('中文台词');

    await manager.setCharset('zh', null);

    expect(manager.getCharsetOverride('zh')).toBeNull();
    expect(manager.getCharsetState('zh')?.manual).toBe(false);
    expect(manager.textAt(2)).toBe('中文台词');
  });

  it('手选档解不动 → 撤掉这一档、自动档重载回来，字幕不被一次试错带走', async () => {
    // UTF-16LE 正文按 BIG5 手选解：双字节配对出来的怪字里时间轴行不再露出 `-->`
    stubFetchBytes(utf16LEBytes(VTT));
    const manager = new SubtitleManager();
    manager.setTracks([track('zh')]);
    await manager.setActive('zh');
    expect(manager.textAt(2)).toBe('第一句');

    const err = await manager.setCharset('zh', 'big5').catch((e) => e);

    expect(err?.code).toBe('E_PARSE');
    // 判词要说清「你选的那档不行，但字幕已经回来了」，否则用户以为是自己弄坏了文件
    expect(String(err?.message ?? '')).toContain('已回到自动探测');

    // 留着 big5 就是死循环：点这条=重试=又失败，而改档的入口只在「有激活轨」时才存在
    expect(manager.getCharsetOverride('zh')).toBeNull();
    expect(manager.getFailedIds()).toEqual([]);
    expect(manager.getActiveId()).toBe('zh');
    expect(manager.textAt(2)).toBe('第一句');
    expect(manager.getCharsetState('zh')).toMatchObject({ manual: false, confident: true });
  });

  it('撤档后自动档也解不动（地址这时挂了）→ 保留失败标记，不谎称已回自动', async () => {
    // 前两次取回 UTF-16LE 正文（自动档解得动、big5 解不动），第三次重载时地址挂了
    let hits = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      hits += 1;
      if (hits >= 3) throw new Error('404');
      return { ok: true, status: 200, arrayBuffer: async () => toBuffer(utf16LEBytes(VTT)) };
    }));
    const manager = new SubtitleManager();
    manager.setTracks([track('zh')]);
    await manager.setActive('zh');
    expect(manager.textAt(2)).toBe('第一句');

    const err = await manager.setCharset('zh', 'big5').catch((e) => e);

    // 判词停在用户那一次点错上（E_PARSE），不能被随后重载的网络失败顶掉
    expect(err?.code).toBe('E_PARSE');
    expect(String(err?.message ?? '')).not.toContain('已回到自动探测');
    expect(manager.getCharsetOverride('zh')).toBeNull();
    expect(manager.getFailedIds()).toEqual(['zh']);
    expect(manager.getActiveId()).toBeNull();
  });

  it('解不出结构锚点时按兜底解码报错，不编一个编码结论给面板', async () => {
    // 只有二进制头部像字幕、正文全是非文本字节：探测给不出结论，只能承认「没把握」
    stubFetchBytes(bytesOf([0x00, 0x01, 0x02, 0x03, 0xff, 0xfe, 0x00, 0x00]));
    const manager = new SubtitleManager();
    manager.setTracks([track('zh')]);

    const err = await manager.setActive('zh').catch((e) => e);

    expect(err?.code).toBe('E_PARSE');
    expect(String(err?.message ?? '')).toContain('手动指定编码');
    // 没解析成功的轨不编结论：面板要说「还没读」，而不是顶着一个 UTF-8
    expect(manager.getCharsetState('zh')).toBeNull();
    expect(manager.getTracks()[0]?.encoding).toBeUndefined();
    expect(manager.getTracks()[0]?.charsetState).toBeUndefined();
    expect(manager.isFailed('zh')).toBe(true);
  });

  it('兜底解出对白时结论是「没把握」：文本能播，但界面不许声称编码是 UTF-8', async () => {
    // 0xFF 让四档严格解码全灭（UTF-8 与 GB18030 都不认这个字节），ASCII 结构锚点在宽容兜底里保住
    stubFetchBytes(bytesOf('WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nA', [0xff], 'B\n'));
    const manager = new SubtitleManager();
    manager.setTracks([track('zh')]);
    await manager.setActive('zh');

    const state = manager.getCharsetState('zh');
    expect(state).toMatchObject({ confident: false, evidence: 'fallback', manual: false });
    // 兜底文本含替换符：字幕照播，但界面只能说「未能确认」
    expect(manager.textAt(2)).toBe('A\uFFFDB');
    const projected = manager.getTracks()[0];
    expect(projected?.encoding).toBeUndefined();
    expect(projected?.charsetState?.confident).toBe(false);
  });

  it('切集后手选编码与独立偏移都不跨地址存活（同 id 换 url 一起作废）', async () => {
    stubFetchBytes(GBK_LINE);
    const manager = new SubtitleManager();
    manager.setTracks([track('remote:0', 'https://cdn.example.com/ep1.vtt')]);
    await manager.setActive('remote:0');
    await manager.setCharset('remote:0', 'gbk');
    manager.setTrackOffset('remote:0', 12);
    expect(manager.getCharsetOverride('remote:0')).toBe('gbk');

    manager.setTracks([track('remote:0', 'https://cdn.example.com/ep2.vtt')]);

    expect(manager.getCharsetOverride('remote:0')).toBeNull();
    expect(manager.getCharsetState('remote:0')).toBeNull();
    const projected = manager.getTracks()[0];
    expect(projected?.trackOffsetSec).toBeUndefined();
    expect(projected?.offsetSec).toBe(0);
  });
});

describe('SubtitleManager 单条偏移（MD-04 批次 D）', () => {
  it('独立偏移优先于全局；置 null 回落全局档', async () => {
    const manager = new SubtitleManager({ fetchText: async () => ({ text: VTT, format: 'vtt' }) });
    manager.setTracks([track('zh'), track('en')]);
    manager.setOffset(2);
    await manager.setActive('zh');
    // cue 窗口 1~3s，全局 +2 让第 0 秒就落进窗口
    expect(manager.effectiveOffset('zh')).toBe(2);
    expect(manager.textAt(0)).toBe('第一句');

    manager.setTrackOffset('zh', -3);
    expect(manager.effectiveOffset('zh')).toBe(-3);
    expect(manager.effectiveOffset('en')).toBe(2);
    expect(manager.textAt(0)).toBe('');
    expect(manager.textAt(4.5)).toBe('第一句');

    manager.setTrackOffset('zh', null);
    expect(manager.effectiveOffset('zh')).toBe(2);
    expect(manager.textAt(0)).toBe('第一句');
  });

  it('投影把生效值与「这条有没有独立档」分开给出', () => {
    const manager = new SubtitleManager({ fetchText: async () => ({ text: VTT, format: 'vtt' }) });
    manager.setTracks([track('zh'), track('en')]);
    manager.setOffset(2);
    manager.setTrackOffset('zh', -3);

    const [zh, en] = manager.getTracks();
    expect(zh?.offsetSec).toBe(-3);
    expect(zh?.trackOffsetSec).toBe(-3);
    expect(en?.offsetSec).toBe(2);
    expect(en?.trackOffsetSec).toBeUndefined();
  });

  it('非有限数的偏移请求按「跟随全局」处理，不把 NaN 带进查找基准', async () => {
    const manager = new SubtitleManager({ fetchText: async () => ({ text: VTT, format: 'vtt' }) });
    manager.setTracks([track('zh')]);
    await manager.setActive('zh');
    manager.setOffset(1);
    manager.setTrackOffset('zh', Number.NaN);

    expect(manager.effectiveOffset('zh')).toBe(1);
    expect(manager.getTracks()[0]?.trackOffsetSec).toBeUndefined();
    expect(manager.textAt(1.5)).toBe('第一句');
  });

  it('clear() 连手选编码与独立偏移一起清掉（销毁后不留会话残留）', async () => {
    const manager = new SubtitleManager({ fetchText: async () => ({ text: VTT, format: 'vtt' }) });
    manager.setTracks([track('zh')]);
    await manager.setActive('zh');
    await manager.setCharset('zh', 'utf-8');
    manager.setTrackOffset('zh', 30);

    manager.clear();

    expect(manager.getTracks()).toEqual([]);
    expect(manager.getCharsetOverride('zh')).toBeNull();
    expect(manager.effectiveOffset('zh')).toBe(0);
  });
});

describe('SubtitleManager 本地文件挂载（MD-04 批次 D）', () => {
  const ASS = [
    '[Script Info]',
    'Title: demo',
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    'Dialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,{\\pos(100,200)}第二句',
    '',
  ].join('\n');

  it('接受 .ass/.ssa：结构化渲染接管后不再自称「样式未还原」（决策 Y4）', async () => {
    const manager = new SubtitleManager();

    const added = await manager.addLocal(new File([ASS], '士兵突击.S01E01.ssa'));

    expect(added.format).toBe('ass');
    // `\pos` 从前属于「还原不了的样式」，现在它真会落到画面上。此时再念「样式未还原」
    // 就是界面在说自己没做过的事——这一格必须跟着实际走的通道走。
    expect(added.styleLost).toBe(false);
    expect(added.source).toBe('local');
    expect(added.label).toBe('士兵突击.S01E01');
    expect(added.lang).toBe('und');
    // 交回的是投影后的那条：面板拿到的与列表里看到的是同一份
    expect(manager.getTracks()[0]).toEqual(added);
    // 纯文本通道照旧工作：aria 播报与字幕偏移面板读的是它，不是结构化层
    expect(manager.getCues(added.id).map((c) => c.text)).toEqual(['第二句']);
    // 结构化通道：整份文档交出去，定位信息在 cue 上（渲染层按帧自己求值）
    expect(manager.getActiveAssDoc()?.cues[0]?.pos).toEqual({ x: 100, y: 200 });
  });

  it('纯文本轨没有结构化文档；关闭字幕后也不会留着上一轨的', async () => {
    const manager = new SubtitleManager({ fetchText: async () => ({ text: VTT, format: 'vtt' }) });
    manager.setTracks([track('zh')]);
    await manager.setActive('zh');
    expect(manager.getActiveAssDoc()).toBeNull();

    await manager.addLocal(new File([ASS], 'a.ass'));
    expect(manager.getActiveAssDoc()).not.toBeNull();

    await manager.setActive('zh');
    expect(manager.getActiveAssDoc()).toBeNull();

    await manager.setActive(null);
    expect(manager.getActiveAssDoc()).toBeNull();
  });

  it('结构化层读不出事件时退回降级挂载：样式丢失照实说，不挂一条空白层', async () => {
    // 未闭合的覆盖块：`parseAss` 按 libass 口径吞到行尾 → 0 个事件。此时必须有退路，
    // 否则整条字幕会因为多了一条"更严格"的读法而消失。
    const broken = [
      '[Script Info]',
      'PlayResX: 1920',
      '[Events]',
      'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
      'Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\c&H0000FF& 忘了闭合',
    ].join('\n');
    const manager = new SubtitleManager();

    const added = await manager.addLocal(new File([broken], 'b.ass'));

    expect(manager.getActiveAssDoc()).toBeNull();
    expect(added.styleLost).toBe(true);
    expect(manager.getCues(added.id).map((c) => c.text)).toEqual(['{&H0000FF& 忘了闭合']);
  });

  it('.sub 位图字幕如实拒绝并说明原因（不是「文件坏了」）', async () => {
    const manager = new SubtitleManager();

    await expect(
      manager.addLocal(new File(['VobSub 原行'], 'movie.sub')),
    ).rejects.toMatchObject({ code: 'E_PARSE', message: expect.stringContaining('位图字幕') });

    expect(manager.getTracks()).toEqual([]);
  });

  it('认不出的扩展名只给支持清单，不硬当文本解出 0 条', async () => {
    const manager = new SubtitleManager();

    await expect(
      manager.addLocal(new File(['00:00:01,000 --> 00:00:02,000 hi'], 'notes.txt')),
    ).rejects.toMatchObject({ message: expect.stringContaining('.srt') });
  });

  it('GBK 正文的本地文件自动解出中文', async () => {
    const manager = new SubtitleManager();
    const added = await manager.addLocal(new File([toBuffer(GBK_LINE)], 'ep01.vtt'));

    expect(added.encoding).toBe(AUTO_GBK);
    expect(manager.getCues(added.id).map((c) => c.text)).toEqual(['中文台词']);
  });

  it('按用户手选的字符集解本地文件，且结论记为手选', async () => {
    const manager = new SubtitleManager();
    const added = await manager.addLocal(new File([toBuffer(GBK_LINE)], 'ep01.vtt'), '外挂', 'gbk');

    expect(added.charsetState).toMatchObject({ charset: 'gbk', confident: true, manual: true });
    expect(manager.getCues(added.id).map((c) => c.text)).toEqual(['中文台词']);
  });

  it('投影字段不污染上游元数据（列表里的轨仍是那条的身份）', async () => {
    const manager = new SubtitleManager({ fetchText: async () => ({ text: VTT, format: 'vtt' }) });
    const source: SubtitleTrack = {
      id: 'downloaded:t1:zh',
      label: '中文（已下载）',
      lang: 'zh',
      url: 'blob:x',
      format: 'vtt',
      source: 'downloaded',
      bindingKey: 'downloaded:t1:zh',
    };
    manager.setTracks([source]);
    await manager.setActive(source.id);

    const [projected] = manager.getTracks();
    expect(projected).toMatchObject({ id: source.id, bindingKey: source.id, source: 'downloaded' });
    expect(source.offsetSec).toBeUndefined();
    expect(source.charsetState).toBeUndefined();
  });
});
