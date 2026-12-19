/**
 * 观影里程碑「成就卡」（X5）的版式几何与导出通路。
 *
 * 三条验收口径各钉一条硬断言：
 * 1. **与票根同规格**——尺寸直接取 `TICKET_W / TICKET_H`，测试再独立核一次画布，防止有人
 *    顺手改成别的尺寸而把「同规格」变成一句空话；
 * 2. **不联网**——整张卡不调 `loadPosterImage`、不出现一次 `drawImage`，导出也不取任何远端图；
 * 3. **估算与未达成都不许糊**——时长族卡面直接印「观影时长为估算」，未达成印「未达成」而不是
 *    一张看起来已完成的图。
 *
 * 版式几何仍用记账型假画布核对：坐标 NaN 在真画布上只是静默不画。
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
  ACHIEVEMENT_H,
  ACHIEVEMENT_W,
  achievementReadout,
  composeAchievementCard,
  renderAchievementCard,
  shareAchievementCard,
  type AchievementCardContent,
} from '@/services/achievementCardService';
import { TICKET_H, TICKET_W } from '@/services/ticketCardService';

function card(overrides: Partial<AchievementCardContent> = {}): AchievementCardContent {
  return {
    label: '百集俱乐部',
    caption: '累计看完一百集',
    valueText: '127',
    unitText: '集',
    targetText: '100 集',
    ratio: 1,
    reached: true,
    earnedAt: new Date(2026, 11, 19, 10, 30).getTime(),
    metric: 'episodes',
    earnedCount: 5,
    totalCount: 8,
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
    canvas: { width: ACHIEVEMENT_W, height: ACHIEVEMENT_H },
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

describe('achievementReadout', () => {
  it('达成与未达成是两句话', () => {
    expect(achievementReadout(card())).toBe('达成于 127 集');
    expect(
      achievementReadout(card({ reached: false, valueText: '9.9', unitText: '小时', targetText: '10 小时' })),
    ).toBe('当前 9.9 小时 · 达标 10 小时');
  });
});

describe('composeAchievementCard 版式几何', () => {
  it('达成的卡画完，写进画布的每个数字都是有限数', () => {
    const { ctx, calls } = fakeCtx();
    composeAchievementCard(ctx, card());
    expect(nonFiniteOps(calls)).toEqual([]);
  });

  it('非法比例与空称号也不会污染坐标', () => {
    const { ctx, calls } = fakeCtx();
    composeAchievementCard(
      ctx,
      card({ label: '', ratio: Number.NaN, valueText: '', earnedAt: null, reached: false }),
    );
    expect(nonFiniteOps(calls)).toEqual([]);
    // 空称号不能画成一片空白：卡上得有名字
    expect(texts(calls)).toContain('未命名成就');
  });

  it('卡上印称号、达成读数、日期与成就枚数', () => {
    const { ctx, calls } = fakeCtx();
    composeAchievementCard(ctx, card());
    const all = texts(calls);
    expect(all).toContain('百集俱乐部');
    expect(all).toContain('累计看完一百集');
    expect(all).toContain('达成于 127 集');
    expect(all).toContain('已达成');
    expect(all).toContain('观影成就');
    expect(all.some((t) => t.startsWith('2026-12-19 · 成就 5 / 8'))).toBe(true);
  });

  it('未达成：只描边的印章 + 「未达成」+「成就进度」，不画成已完成的样子', () => {
    const done = fakeCtx();
    composeAchievementCard(done.ctx, card());
    const pending = fakeCtx();
    composeAchievementCard(
      pending.ctx,
      card({ reached: false, earnedAt: null, ratio: 0.62, valueText: '62', label: '五十集同好', targetText: '50 集' }),
    );

    expect(texts(pending.calls)).toContain('未达成');
    expect(texts(pending.calls)).toContain('成就进度');
    expect(texts(pending.calls)).toContain('当前 62 集 · 达标 50 集');
    // 未达成没有日期可印，脚只剩枚数
    expect(texts(pending.calls)).toContain('成就 5 / 8');
    // 印章：达成态填了底色（多一次 fill），未达成只描边
    const fills = (calls: Recorded[]) => calls.filter((c) => c.op === 'fill').length;
    expect(fills(pending.calls)).toBeLessThan(fills(done.calls));
  });

  it('时长那档在卡面上直说「观影时长为估算」，别的量族不跟这句沾边', () => {
    const hours = fakeCtx();
    composeAchievementCard(
      hours.ctx,
      card({ metric: 'hours', label: '百小时影史', unitText: '小时', valueText: '103', targetText: '100 小时' }),
    );
    expect(texts(hours.calls)).toContain('观影时长为估算，非精确统计');

    const episodes = fakeCtx();
    composeAchievementCard(episodes.ctx, card());
    expect(texts(episodes.calls)).not.toContain('观影时长为估算，非精确统计');
  });

  it('读数条按比例走，满格与空各有边界值（画不出 120% 或 −10%）', () => {
    // `traceRoundRect` 的上边线在 `y = 286`，横坐标 = x + w − r（r = 4），反推就是条宽
    const meterWidths = (ratio: number): number[] => {
      const { ctx, calls } = fakeCtx();
      composeAchievementCard(ctx, card({ reached: false, ratio }));
      return calls
        .filter((c) => c.op === 'lineTo' && Number(c.args[1]) === 286)
        .map((c) => Number(c.args[0]) - 64 + 4);
    };
    expect(meterWidths(Number.NaN)).toEqual([604]);
    expect(meterWidths(-5)).toEqual([604]);
    expect(meterWidths(0.5)).toEqual([604, 302]);
    expect(meterWidths(2)).toEqual([604, 604]);
  });

  it('全程零外部图：不取海报、不 drawImage', () => {
    const { ctx, calls } = fakeCtx();
    composeAchievementCard(ctx, card());
    expect(calls.filter((c) => c.op === 'drawImage')).toHaveLength(0);
    expect(h.loadPoster).not.toHaveBeenCalled();
  });
});

describe('renderAchievementCard / shareAchievementCard', () => {
  it('画布尺寸与票根卡同规格，导出就是一张 PNG', async () => {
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

    const blob = await renderAchievementCard(card());

    expect(canvas).not.toBeNull();
    expect(canvas!.width).toBe(TICKET_W);
    expect(canvas!.height).toBe(TICKET_H);
    expect(blob.type).toBe('image/png');
    expect(ACHIEVEMENT_W).toBe(TICKET_W);
    expect(ACHIEVEMENT_H).toBe(TICKET_H);
    expect(h.loadPoster).not.toHaveBeenCalled();
  });

  it('原生：落盘到 achievements/，不覆盖票根也不覆盖明信片', async () => {
    h.shareFile.mockResolvedValue(true);
    const result = await shareAchievementCard(new Blob(['png'], { type: 'image/png' }), '百集俱乐部');

    expect(result.ok).toBe(true);
    expect(h.ensureDir).toHaveBeenCalledWith('achievements');
    expect(h.writeBase64).toHaveBeenCalledWith('achievements/achievement.png', 'AA==');
    expect(h.shareFile).toHaveBeenCalledWith({
      path: 'achievements/achievement.png',
      mime: 'image/png',
      title: '百集俱乐部',
    });
  });

  it('没有分享面板：说清没走通，而不是静默', async () => {
    h.shareAvailable.value = false;
    const result = await shareAchievementCard(new Blob(['png']), 't');
    expect(result).toEqual({ ok: false, reason: 'no-target', message: '本机没有分享面板' });
  });

  it('Web 环境退回浏览器下载，文件名是成就卡不是票根', async () => {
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

    const result = await shareAchievementCard(new Blob(['png']), 't');

    expect(result.ok).toBe(true);
    expect(anchor.download).toBe('achievement.png');
    expect(h.writeBase64).not.toHaveBeenCalled();
    vi.useRealTimers();
  });
});
