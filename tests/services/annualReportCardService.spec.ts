/**
 * 年度报告卡的版式几何与导出通路（F07A）。
 *
 * 三条验收口径：与票根同规格、零外部请求、年度统计与估算说明都落在卡面上。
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
  ANNUAL_REPORT_H,
  ANNUAL_REPORT_W,
  composeAnnualReportCard,
  renderAnnualReportCard,
  shareAnnualReportCard,
} from '@/services/annualReportCardService';
import { TICKET_H, TICKET_W } from '@/services/ticketCardService';
import type { AnnualReportCardContent } from '@/shared/annualReportCard';

function card(overrides: Partial<AnnualReportCardContent> = {}): AnnualReportCardContent {
  return {
    year: 2026,
    hoursText: '128',
    titleCount: 42,
    finishedCount: 30,
    activeDays: 180,
    streakDays: 14,
    topTitle: '士兵突击',
    tasteSummary: '最常看 剧集 · 偏好题材 战争',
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
    canvas: { width: ANNUAL_REPORT_W, height: ANNUAL_REPORT_H },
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
  return calls.filter((call) => call.args.some((arg) => typeof arg === 'number' && !Number.isFinite(arg)));
}

function texts(calls: Recorded[]): string[] {
  return calls.filter((call) => call.op === 'fillText').map((call) => String(call.args[0]));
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

describe('composeAnnualReportCard', () => {
  it('完整年度读数都会画上，包括估算口径', () => {
    const { ctx, calls } = fakeCtx();
    composeAnnualReportCard(ctx, card());
    const all = texts(calls);

    expect(all).toContain('年度观影报告');
    expect(all).toContain('2026 年');
    expect(all).toContain('128');
    expect(all).toContain('小时');
    expect(all).toContain('投入最多 《士兵突击》');
    expect(all).toContain('最常看 剧集 · 偏好题材 战争');
    expect(all).toContain('时长为估算，月份按最后观看归月');
    expect(all).toContain('42 部');
    expect(all).toContain('30 部');
    expect(all).toContain('180 天');
    expect(all).toContain('14 天');
    expect(nonFiniteOps(calls)).toEqual([]);
  });

  it('缺片名与口味时仍画完，不会用空字符串造成非法坐标', () => {
    const { ctx, calls } = fakeCtx();
    composeAnnualReportCard(
      ctx,
      card({
        hoursText: '',
        titleCount: 0,
        finishedCount: 0,
        activeDays: 0,
        streakDays: 0,
        topTitle: null,
        tasteSummary: null,
      }),
    );

    expect(texts(calls)).toContain('0 部');
    expect(nonFiniteOps(calls)).toEqual([]);
  });

  it('全程零外部图：不取海报、不 drawImage', () => {
    const { ctx, calls } = fakeCtx();
    composeAnnualReportCard(ctx, card());

    expect(calls.filter((call) => call.op === 'drawImage')).toHaveLength(0);
    expect(h.loadPoster).not.toHaveBeenCalled();
  });
});

describe('renderAnnualReportCard / shareAnnualReportCard', () => {
  it('画布尺寸与票根卡同规格', async () => {
    const ctx = fakeCtx();
    let canvas: { width: number; height: number } | null = null;
    const realCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
      if (tag !== 'canvas') return realCreate(tag);
      const stub = {
        width: 0,
        height: 0,
        getContext: () => ctx.ctx,
        toBlob: (cb: (blob: Blob | null) => void) => cb(new Blob(['png'], { type: 'image/png' })),
      };
      canvas = stub;
      return stub as unknown as HTMLCanvasElement;
    });

    const blob = await renderAnnualReportCard(card());

    expect(canvas).not.toBeNull();
    expect(canvas!.width).toBe(TICKET_W);
    expect(canvas!.height).toBe(TICKET_H);
    expect(ANNUAL_REPORT_W).toBe(TICKET_W);
    expect(ANNUAL_REPORT_H).toBe(TICKET_H);
    expect(blob.type).toBe('image/png');
    expect(h.loadPoster).not.toHaveBeenCalled();
  });

  it('原生导出写入 reports，不覆盖成就卡或明信片', async () => {
    h.shareFile.mockResolvedValue(true);
    const result = await shareAnnualReportCard(new Blob(['png'], { type: 'image/png' }), '2026 年度观影报告');

    expect(result.ok).toBe(true);
    expect(h.ensureDir).toHaveBeenCalledWith('reports');
    expect(h.writeBase64).toHaveBeenCalledWith('reports/annual-report.png', 'AA==');
    expect(h.shareFile).toHaveBeenCalledWith({
      path: 'reports/annual-report.png',
      mime: 'image/png',
      title: '2026 年度观影报告',
    });
  });

  it('Web 环境退回浏览器下载，文件名仍是年度报告卡', async () => {
    vi.useFakeTimers();
    h.fsAvailable.value = false;
    const realCreate = document.createElement.bind(document);
    let anchor!: HTMLAnchorElement;
    vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
      const element = realCreate(tag) as HTMLElement;
      if (tag === 'a') {
        anchor = element as HTMLAnchorElement;
        element.click = () => undefined;
      }
      return element;
    });

    const result = await shareAnnualReportCard(new Blob(['png']), '2026 年度观影报告');

    expect(result.ok).toBe(true);
    expect(anchor.download).toBe('annual-report.png');
    expect(h.writeBase64).not.toHaveBeenCalled();
    vi.useRealTimers();
  });
});
