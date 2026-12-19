/**
 * 屏蔽词收窄 `prune`（X1/X2 渲染层侧）
 *
 * 全部靠几何与绘制调用核对（假 ctx 记 drawImage 的位图宽度，宽度=文本长度可当身份）：
 * 1. 摘条目只摘命中那条：在屏的照常滚、未入场的照常进场（游标不重不漏）；
 * 2. 摘的是在屏轨道时连冻结状态一起收，别让操作条悬空；
 * 3. `keep` 全放行 = 无操作（任何弹幕设置改动不该扰动画面）。
 *
 * 时钟沿用 danmakuPick.spec 那套假 rAF + 假 performance.now()。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DanmakuOverlay } from '@/player/DanmakuOverlay';
import type { DanmakuComment, DanmakuSettings } from '@/types';

const STAGE_W = 720;
const STAGE_H = 405;
/** 假字号下每字符 8px：位图宽度 = 文本长度 * 8 + 2 * pad（pad=3），可当条目身份 */
const CHAR_W = 8;
const PAD = 3;
const bitmapWidth = (text: string): number => text.length * CHAR_W + PAD * 2;

const SETTINGS: DanmakuSettings = {
  enabled: true,
  fontSize: 16,
  opacity: 0.8,
  speed: 1,
  areaPercent: 50,
  merge: true,
  safeBottomPercent: 15,
  bold: false,
  strokeStyle: 'shadow',
  density: 'normal',
  filterTop: false,
  filterBottom: false,
  interactive: true,
};

/** 最近一帧所有 drawImage 的位图宽度（按轨道顺序）= 该帧在屏条目身份 */
let frameWidths: number[] = [];
let clockMs = 0;
let mediaSec = 0;
let queue: Array<(t: number) => void> = [];

function rectStub(): DOMRect {
  return {
    left: 0,
    top: 0,
    right: STAGE_W,
    bottom: STAGE_H,
    width: STAGE_W,
    height: STAGE_H,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect;
}

function scrollComment(text: string, time: number, mode: DanmakuComment['mode'] = 'scroll'): DanmakuComment {
  return { text, time, mode, color: 0xffffff };
}

interface Rig {
  overlay: DanmakuOverlay;
  /** 走到某个媒体时间并画一帧，返回该帧在屏条目的位图宽度 */
  step: (to: number) => number[];
}

function mount(comments: DanmakuComment[]): Rig {
  mediaSec = 0;
  clockMs = 0;
  const overlay = new DanmakuOverlay({
    settings: SETTINGS,
    getTime: () => mediaSec,
    // 暂停态：绘制时间就是 getTime()，不引入外插误差
    isPlaying: () => false,
    getRate: () => 1,
  });
  const stage = document.createElement('div');
  document.body.appendChild(stage);
  overlay.attach(stage);
  overlay.load(comments);

  function frame(): number[] {
    overlay.tick(mediaSec);
    frameWidths = [];
    const pending = queue.splice(0, queue.length);
    pending.forEach((cb) => cb(clockMs));
    // 返回副本：prune/clear 这类直接 redraw 会往 frameWidths 里追加，共享引用会污染已取的断言值
    return [...frameWidths];
  }

  // 每次最多推进 1s：跨太久外推锚点会把它当成 seek 大跳，轨道被清空
  function step(to: number): number[] {
    let last: number[] = [];
    do {
      const next = Math.min(to, mediaSec + 1);
      clockMs += (next - mediaSec) * 1000;
      mediaSec = next;
      last = frame();
    } while (mediaSec < to);
    return last;
  }

  return { overlay, step };
}

beforeEach(() => {
  frameWidths = [];
  queue = [];
  vi.stubGlobal('requestAnimationFrame', (cb: (t: number) => void) => {
    queue.push(cb);
    return queue.length;
  });
  vi.stubGlobal('cancelAnimationFrame', () => {
    queue.length = 0;
  });
  vi.spyOn(performance, 'now').mockImplementation(() => clockMs);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(rectStub);
  const ctx = {
    setTransform: () => {},
    clearRect: () => {},
    measureText: (text: string) => ({ width: text.length * CHAR_W }),
    drawImage: (img: unknown) => {
      frameWidths.push((img as HTMLCanvasElement).width);
    },
    fillText: () => {},
    strokeText: () => {},
    font: '',
    globalAlpha: 1,
  };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    () => ctx as unknown as CanvasRenderingContext2D,
  );
});

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('DanmakuOverlay · prune 收窄', () => {
  it('摘掉已入场那条：其余在屏条目照常滚，后续条目照常进场（游标不重不漏）', () => {
    // AAAA(4) BBBB(4) 同宽不行——身份要靠宽度区分，遂用不同长度
    const { overlay, step } = mount([
      scrollComment('AAAA', 0.5),
      scrollComment('BB', 1.5),
      scrollComment('CCCCCC', 2.5),
      scrollComment('DDDDDDDD', 3.5),
    ]);
    // t=2：AAAA/BB 已入场（cursor=2），CCCCCC 未到
    expect(step(2).sort((a, b) => a - b)).toEqual(
      [bitmapWidth('AAAA'), bitmapWidth('BB')].sort((a, b) => a - b),
    );

    // 摘掉 BB（已入场）：AAAA 与游标都不该被扰动
    overlay.prune((comment) => comment.text !== 'BB');
    expect(step(2.2).sort((a, b) => a - b)).toEqual([bitmapWidth('AAAA')]);

    // 后续 CCCCCC/DDDDDDDD 依次进场，游标没有因摘条目而重播或跳条
    expect(step(3)).toContain(bitmapWidth('CCCCCC'));
    const at4 = step(4).sort((a, b) => a - b);
    expect(at4).toContain(bitmapWidth('DDDDDDDD'));
    expect(at4).toContain(bitmapWidth('CCCCCC'));
  });

  it('摘掉未入场那条：只影响后续进场，已在屏的一条不动', () => {
    const { overlay, step } = mount([
      scrollComment('AAAA', 0.5),
      scrollComment('BB', 1.5),
      scrollComment('CCCCCC', 2.5),
    ]);
    step(2);

    overlay.prune((comment) => comment.text !== 'CCCCCC');
    const at3 = step(3).sort((a, b) => a - b);
    expect(at3).toContain(bitmapWidth('AAAA'));
    expect(at3).not.toContain(bitmapWidth('CCCCCC'));
  });

  it('摘掉被点中冻结的那条：冻结状态跟着收，pickedComment 归 null', () => {
    const { overlay, step } = mount([scrollComment('AAAA', 0.5), scrollComment('BB', 0.6)]);
    // t=1 入场（bornAt=1），t=6 走到中点：AAAA 的 x = 720 - 0.5 * (720 + 32) = 344，基线 y = 28
    step(1);
    step(6);
    const hit = overlay.pick(360, 28);
    expect(hit?.comment.text).toBe('AAAA');

    overlay.prune((comment) => comment.text !== 'AAAA');
    expect(overlay.pickedComment).toBeNull();
  });

  it('keep 全放行 = 无操作：在屏与后续进场逐条不变', () => {
    const { overlay, step } = mount([
      scrollComment('AAAA', 0.5),
      scrollComment('BB', 1.5),
      scrollComment('CCCCCC', 2.5),
    ]);
    const before = step(2).sort((a, b) => a - b);
    overlay.prune(() => true);
    expect(step(2.2).sort((a, b) => a - b)).toEqual(before);
    expect(step(3)).toContain(bitmapWidth('CCCCCC'));
  });
});
