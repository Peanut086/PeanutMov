/**
 * 「台词卡片」（X6）的版式几何与导出通路。
 *
 * 三条验收口径各钉一条硬断言：
 * 1. **三要素齐全**——片名、台词原文、时间码都要落到画布上，缺一要素就不是台词卡；
 * 2. **不联网**——整张卡零 `drawImage`、不取海报，所以导出天然离线，没有跨域与抽帧降级分支；
 * 3. **排不下不许压**——长台词降档后正文仍要收在片名那一栏之上。
 *
 * 版式几何用记账型假画布核对：坐标 NaN 在真画布上只是静默不画，肉眼看不出来。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  loadPoster: vi.fn(),
  ensureDir: vi.fn(),
  writeBase64: vi.fn(),
  fsAvailable: { value: true },
  base64: { value: 'AA==' },
  shareAvailable: { value: true },
  shareFile: vi.fn(),
}));

vi.mock('@/native/fs', () => ({
  isFsAvailable: () => h.fsAvailable.value,
  ensureDir: h.ensureDir,
  writeBase64: h.writeBase64,
  blobToArrayBuffer: (blob: Blob) => blob.arrayBuffer(),
  arrayBufferToBase64: (buffer: ArrayBuffer) => (buffer.byteLength > 0 ? h.base64.value : ''),
}));

vi.mock('@/native/castPlugin', () => ({
  isCastShareAvailable: async () => h.shareAvailable.value,
  shareFile: h.shareFile,
}));

vi.mock('@/services/paletteService', () => ({
  loadPosterImage: h.loadPoster,
}));

vi.mock('@/shared/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn() } }));

import {
  LINE_H,
  LINE_W,
  composeLineCard,
  exportLineCard,
  lineTimecode,
  renderLineCard,
  shareLineCard,
  type LineCardContent,
} from '@/services/lineCardService';
import { POSTCARD_H, POSTCARD_W } from '@/services/postcardService';

function content(overrides: Partial<LineCardContent> = {}): LineCardContent {
  return {
    title: '霸王别姬',
    meta: '1993 · 中国大陆 · 剧情',
    episodeLabel: null,
    line: '不疯魔不成活',
    positionSec: 254,
    durationSec: 9240,
    ...overrides,
  };
}

interface Recorded {
  op: string;
  args: unknown[];
}

function fakeCtx() {
  const calls: Recorded[] = [];
  const track = (op: string) => (...args: unknown[]) => {
    calls.push({ op, args });
  };
  const state = { font: '' };
  const ctx = {
    canvas: { width: LINE_W, height: LINE_H },
    get font(): string {
      return state.font;
    },
    set font(value: string) {
      state.font = value;
    },
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    textBaseline: '',
    textAlign: '',
    globalAlpha: 1,
    save: track('save'),
    restore: track('restore'),
    clearRect: track('clearRect'),
    fillRect: track('fillRect'),
    beginPath: track('beginPath'),
    closePath: track('closePath'),
    moveTo: track('moveTo'),
    lineTo: track('lineTo'),
    quadraticCurveTo: track('quadraticCurveTo'),
    arc: track('arc'),
    fill: track('fill'),
    stroke: track('stroke'),
    createLinearGradient: () => ({ addColorStop: () => undefined }),
    measureText: (text: string) => {
      const size = Number(/(\d+(?:\.\d+)?)px/.exec(state.font)?.[1] ?? 0);
      let width = 0;
      for (const ch of String(text)) width += ch.charCodeAt(0) <= 0xff ? size * 0.55 : size;
      return { width };
    },
    fillText: track('fillText'),
    drawImage: track('drawImage'),
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, calls };
}

function nonFiniteOps(calls: Recorded[]): Recorded[] {
  return calls.filter((c) => c.args.some((a) => typeof a === 'number' && !Number.isFinite(a)));
}

function texts(calls: Recorded[]): string[] {
  return calls.filter((c) => c.op === 'fillText').map((c) => String(c.args[0]));
}

/** 某一行的基线 y：按写进去的文字找，不去猜常量坐标 */
function baselineOf(calls: Recorded[], text: string): number {
  const hit = calls.find((c) => c.op === 'fillText' && String(c.args[0]) === text);
  return hit ? Number(hit.args[2]) : -1;
}

beforeEach(() => {
  h.loadPoster.mockReset();
  h.ensureDir.mockReset();
  h.writeBase64.mockReset();
  h.shareFile.mockReset();
  h.fsAvailable.value = true;
  h.base64.value = 'AA==';
  h.shareAvailable.value = true;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('lineTimecode', () => {
  it('时长未知只印当前位置，不编一个「/ 00:00」', () => {
    expect(lineTimecode(content({ durationSec: 0 }))).toBe('04:14');
    expect(lineTimecode(content({ durationSec: Number.NaN }))).toBe('04:14');
  });

  it('有时长就是「位置 / 时长」，与进度条同一把尺', () => {
    expect(lineTimecode(content())).toBe('04:14 / 2:34:00');
  });
});

describe('composeLineCard 版式几何', () => {
  it('画完，写进画布的每个数字都是有限数', () => {
    const { ctx, calls } = fakeCtx();
    composeLineCard(ctx, content());
    expect(nonFiniteOps(calls)).toEqual([]);
  });

  it('空台词、负位置、空片名都不许画成一片空白', () => {
    const { ctx, calls } = fakeCtx();
    composeLineCard(
      ctx,
      content({ title: '', line: '   ', positionSec: -3, durationSec: 0, meta: null, episodeLabel: null }),
    );
    expect(nonFiniteOps(calls)).toEqual([]);
    expect(texts(calls)).toContain('未命名');
    expect(texts(calls)).toContain('（这条没有文本）');
  });

  it('卡上三要素齐：片名、台词原文、时间码，另有「台词」标签', () => {
    const { ctx, calls } = fakeCtx();
    composeLineCard(ctx, content());
    const all = texts(calls);
    expect(all).toContain('霸王别姬');
    expect(all).toContain('不疯魔不成活');
    expect(all).toContain('04:14 / 2:34:00');
    expect(all).toContain('台词');
    expect(all).toContain('1993 · 中国大陆 · 剧情');
  });

  it('剧集条目才印集号，电影不留空槽', () => {
    const printed = (overrides: Partial<LineCardContent>): string[] => {
      const { ctx, calls } = fakeCtx();
      composeLineCard(ctx, content(overrides));
      return texts(calls);
    };
    const movie = printed({});
    expect(movie.some((t) => t.includes('第 3 集'))).toBe(false);
    // 集号与年代/地区并成一行署名，不占第二个槽
    expect(movie).toContain('1993 · 中国大陆 · 剧情');

    const series = printed({ episodeLabel: '第 3 集' });
    expect(series.some((t) => t.includes('第 3 集'))).toBe(true);
  });

  it('长台词降档后正文仍在片名之上（不许压到署名那一栏）', () => {
    const long = '人间假别真方真 人间真别假方假 说是下世重逢 谁见过头也不回的 从此不再回来';
    const { ctx, calls } = fakeCtx();
    composeLineCard(ctx, content({ line: long }));
    const titleY = baselineOf(calls, '霸王别姬');
    const body = calls
      .filter((c) => c.op === 'fillText' && Number(c.args[2]) < titleY && Number(c.args[2]) > 160)
      .map((c) => Number(c.args[2]));
    expect(body.length).toBeGreaterThan(2);
    expect(Math.max(...body)).toBeLessThan(titleY);
  });

  it('位置刻度按 ratio 走：越界夹到端点，时长未知只留底槽', () => {
    // `traceRoundRect` 的上边线在 y = 1240，横坐标 = x + w − r（r = 3），反推就是槽宽
    const meter = (positionSec: number, durationSec: number): number[] => {
      const { ctx, calls } = fakeCtx();
      composeLineCard(ctx, content({ positionSec, durationSec }));
      return calls
        .filter((c) => c.op === 'lineTo' && Number(c.args[1]) === 1240)
        .map((c) => Number(c.args[0]));
    };
    const base = 84 + 912 - 3;
    expect(meter(0, 9240)).toEqual([base]);
    expect(meter(-100, 9240)).toEqual([base]);
    expect(meter(254, 0)).toEqual([base]);
    expect(meter(4620, 9240)).toEqual([base, 84 + 456 - 3]);
    expect(meter(9999, 9240)).toEqual([base, base]);
  });

  it('全程零外部图：不取海报、不 drawImage', () => {
    const { ctx, calls } = fakeCtx();
    composeLineCard(ctx, content());
    expect(calls.filter((c) => c.op === 'drawImage')).toHaveLength(0);
    expect(h.loadPoster).not.toHaveBeenCalled();
  });
});

describe('renderLineCard / shareLineCard / exportLineCard', () => {
  it('与明信片同规格（1080×1350 竖版），导出就是一张 PNG', async () => {
    const ctx = fakeCtx();
    let canvas: { width: number; height: number } | null = null;
    const realCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
      if (tag !== 'canvas') return realCreate(tag);
      const stub = {
        width: 0,
        height: 0,
        getContext: () => ctx.ctx,
        toBlob: (cb: (b: Blob | null) => void) => cb(new Blob(['png'], { type: 'image/png' })),
      };
      canvas = stub;
      return stub as unknown as HTMLCanvasElement;
    });

    const blob = await renderLineCard(content());

    expect(canvas).not.toBeNull();
    expect(canvas!.width).toBe(POSTCARD_W);
    expect(canvas!.height).toBe(POSTCARD_H);
    expect(blob.type).toBe('image/png');
    expect(LINE_W).toBe(POSTCARD_W);
    expect(LINE_H).toBe(POSTCARD_H);
    expect(h.loadPoster).not.toHaveBeenCalled();
  });

  it('原生：落盘到 lines/，不覆盖票根也不覆盖明信片', async () => {
    h.shareFile.mockResolvedValue(true);
    const result = await shareLineCard(new Blob(['png'], { type: 'image/png' }), '霸王别姬');

    expect(result.ok).toBe(true);
    expect(h.ensureDir).toHaveBeenCalledWith('lines');
    expect(h.writeBase64).toHaveBeenCalledWith('lines/line.png', 'AA==');
    expect(h.shareFile).toHaveBeenCalledWith({
      path: 'lines/line.png',
      mime: 'image/png',
      title: '霸王别姬',
    });
  });

  it('没有分享面板：说清没走通，而不是静默', async () => {
    h.shareAvailable.value = false;
    const result = await shareLineCard(new Blob(['png']), 't');
    expect(result).toEqual({ ok: false, reason: 'no-target', message: '本机没有分享面板' });
  });

  it('Web 环境退回浏览器下载，文件名是台词卡不是明信片', async () => {
    vi.useFakeTimers();
    h.fsAvailable.value = false;
    const realCreate = document.createElement.bind(document);
    let anchor!: HTMLAnchorElement;
    vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
      const el = realCreate(tag) as HTMLElement;
      if (tag === 'a') {
        anchor = el as HTMLAnchorElement;
        el.click = () => undefined;
      }
      return el;
    });

    const result = await shareLineCard(new Blob(['png']), 't');

    expect(result.ok).toBe(true);
    expect(anchor.download).toBe('line.png');
    expect(h.writeBase64).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('画得出来就报成功，话术只说「交给分享面板」，不许诺落相册', async () => {
    const ctx = fakeCtx();
    const realCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
      if (tag !== 'canvas') return realCreate(tag);
      return {
        width: 0,
        height: 0,
        getContext: () => ctx.ctx,
        toBlob: (cb: (b: Blob | null) => void) => cb(new Blob(['png'], { type: 'image/png' })),
      } as unknown as HTMLCanvasElement;
    });
    h.shareFile.mockResolvedValue(true);

    const result = await exportLineCard(content());
    expect(result).toEqual({ ok: true, message: '台词卡已交给分享面板' });
  });

  it('没有画布：换成一句人话，不抛出去', async () => {
    const realCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
      if (tag !== 'canvas') return realCreate(tag);
      return { width: 0, height: 0, getContext: () => null } as unknown as HTMLCanvasElement;
    });

    const result = await exportLineCard(content());
    expect(result.ok).toBe(false);
    expect(result.message).toBe('没能画出台词卡：这台机器没能给出画布');
    expect(h.shareFile).not.toHaveBeenCalled();
  });

  it('分享没走通时把原因念出来，而不是「失败」', async () => {
    const ctx = fakeCtx();
    const realCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
      if (tag !== 'canvas') return realCreate(tag);
      return {
        width: 0,
        height: 0,
        getContext: () => ctx.ctx,
        toBlob: (cb: (b: Blob | null) => void) => cb(new Blob(['png'], { type: 'image/png' })),
      } as unknown as HTMLCanvasElement;
    });
    h.shareAvailable.value = false;

    const result = await exportLineCard(content());
    expect(result).toEqual({ ok: false, message: '本机没有分享面板' });
  });
});
