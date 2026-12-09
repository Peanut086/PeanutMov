/**
 * PL-04 批次 A：DisposableScope 的释放语义
 *
 * 这个类是后续批次的承重墙，所以用例只盯它的四条契约，而不是各方法的表面行为：
 * 逆序、幂等、单项抛错不阻断其余（同步与异步都要吞住，销毁链绝不向外抛）、
 * 销毁后登记立即释放。最后一条是 G1/G4 的真正解药——异步回调在页面销毁之后才抵达时，
 * 它造出来的资源必须当场回收，而不是留在没人引用的列表里。
 *
 * RAF 在 happy-dom 里不保证存在，且真实 RAF 会让取消语义没法确定断言，
 * 所以本用例自带可控桩：手动触发，`cancel` 后不再回调。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DisposableScope, createDisposableScope } from '@/shared/DisposableScope';
import { logger } from '@/shared/logger';

import { liveBlobUrls } from './helpers';

interface RafHandle {
  run: () => void;
}

let pending: Map<number, RafHandle> = new Map();
let rafSeq = 0;

beforeEach(() => {
  pending = new Map();
  rafSeq = 0;
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback): number => {
    rafSeq += 1;
    pending.set(rafSeq, { run: () => cb(performance.now()) });
    return rafSeq;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number): void => {
    pending.delete(id);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** 手动跑掉所有在飞的帧回调 */
function flushFrames(): void {
  for (const handle of [...pending.values()]) handle.run();
  pending.clear();
}

/** 最小事件宿主桩：只数绑定与解绑的次数 */
function fakeTarget() {
  const state = { added: 0, removed: 0 };
  return {
    state,
    addEventListener: () => {
      state.added += 1;
    },
    removeEventListener: () => {
      state.removed += 1;
    },
  };
}

describe('DisposableScope 释放次序与幂等', () => {
  it('按登记的逆序释放', () => {
    const order: string[] = [];
    const scope = createDisposableScope('test');
    scope.add(() => { order.push('first'); }, 'first');
    scope.add(() => { order.push('second'); }, 'second');
    scope.add(() => { order.push('third'); }, 'third');
    scope.dispose();
    expect(order).toEqual(['third', 'second', 'first']);
  });

  it('dispose 两次只释放一次', () => {
    const run = vi.fn();
    const scope = new DisposableScope('test');
    scope.add(run);
    scope.dispose();
    scope.dispose();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('disposeAsync 两次同样只释放一次，且不会漏掉异步条目', async () => {
    const run = vi.fn(async () => {});
    const scope = new DisposableScope('test');
    scope.add(run);
    await scope.disposeAsync();
    await scope.disposeAsync();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('drain 清空条目但作用域还能继续用，且不置终态', () => {
    const order: string[] = [];
    const scope = new DisposableScope('test');
    scope.add(() => { order.push('a'); });
    expect(scope.disposed).toBe(false);
    expect(scope.size).toBe(1);
    scope.drain();
    expect(order).toEqual(['a']);
    expect(scope.disposed).toBe(false);
    expect(scope.size).toBe(0);
    scope.add(() => { order.push('b'); });
    scope.dispose();
    expect(order).toEqual(['a', 'b']);
    expect(scope.disposed).toBe(true);
  });
});

describe('DisposableScope 错误隔离', () => {
  it('同步条目抛错：其余条目照常释放，dispose 不抛', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const after = vi.fn();
    const before = vi.fn();
    const scope = new DisposableScope('test');
    scope.add(before, 'before');
    scope.add(() => {
      throw new Error('boom');
    }, 'boom');
    scope.add(after, 'after');
    expect(() => scope.dispose()).not.toThrow();
    // 逆序：boom 在中间，先于 before 执行；它抛错不能挡住 before
    expect(after).toHaveBeenCalledTimes(1);
    expect(before).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('boom');
  });

  it('异步条目 reject：dispose 不抛，只记一次日志', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const scope = new DisposableScope('test');
    scope.add(async () => {
      throw new Error('async boom');
    }, 'async');
    expect(() => scope.dispose()).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('异步条目 reject：disposeAsync 也不 reject，只记日志', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const scope = new DisposableScope('test');
    scope.add(async () => {
      throw new Error('async boom');
    }, 'async');
    await expect(scope.disposeAsync()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('disposeAsync 会等异步条目落地后再返回', async () => {
    let released = false;
    const scope = new DisposableScope('test');
    scope.add(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      released = true;
    }, 'slow');
    expect(released).toBe(false);
    await scope.disposeAsync();
    expect(released).toBe(true);
  });
});

describe('DisposableScope 销毁后登记', () => {
  it('已销毁时再登记会立即释放，且不留条目', () => {
    const scope = new DisposableScope('test');
    scope.dispose();
    const run = vi.fn();
    scope.add(run);
    expect(run).toHaveBeenCalledTimes(1);
    expect(scope.size).toBe(0);
  });

  it('已销毁时登记的异步条目同样立即执行且不抛出', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const scope = new DisposableScope('test');
    scope.dispose();
    scope.add(async () => {
      throw new Error('late boom');
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('父已销毁时 child() 返回「登记即释放」的空壳', () => {
    const parent = new DisposableScope('page');
    parent.dispose();
    const child = parent.child('load');
    const run = vi.fn();
    child.add(run);
    expect(child.disposed).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('DisposableScope 各类资源登记', () => {
  it('定时器：销毁后不再触发', () => {
    vi.useFakeTimers();
    try {
      const scope = new DisposableScope('test');
      const late = vi.fn();
      const interval = vi.fn();
      scope.after(5, late, 'late');
      scope.every(5, interval, 'tick');
      scope.dispose();
      vi.advanceTimersByTime(100);
      expect(late).not.toHaveBeenCalled();
      expect(interval).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('every 的句柄可以先于销毁停掉，销毁时重复清理不报错', () => {
    vi.useFakeTimers();
    try {
      const scope = new DisposableScope('test');
      const tick = vi.fn();
      const handle = scope.every(5, tick);
      scope.every(5, vi.fn());
      clearInterval(handle);
      vi.advanceTimersByTime(50);
      expect(tick).not.toHaveBeenCalled();
      expect(() => scope.dispose()).not.toThrow();
    } finally {
      vi.useRealTimers();
    }
  });

  it('帧回调：未跑就销毁则取消，跑过之后再销毁是空操作', () => {
    const scope = new DisposableScope('test');
    const cb = vi.fn();
    scope.frame(cb);
    scope.dispose();
    flushFrames();
    expect(cb).not.toHaveBeenCalled();

    const scope2 = new DisposableScope('test');
    const cb2 = vi.fn();
    scope2.frame(cb2);
    flushFrames();
    expect(cb2).toHaveBeenCalledTimes(1);
    expect(scope2.size).toBe(1); // 条目仍在表里，但取消已无副作用
    scope2.dispose();
    expect(cb2).toHaveBeenCalledTimes(1);
  });

  it('raf/timeout/interval 接受 null/undefined，不产生条目', () => {
    const scope = new DisposableScope('test');
    scope.raf(null);
    scope.raf(undefined);
    scope.timeout(null);
    scope.interval(undefined);
    expect(scope.size).toBe(0);
  });

  it('on 绑定即成对：销毁后解绑次数与绑定次数一致', () => {
    const target = fakeTarget();
    const scope = new DisposableScope('test');
    const handler = () => {};
    scope.on(target, 'click', handler);
    scope.on(target, 'keydown', handler, { capture: true });
    expect(target.state.added).toBe(2);
    expect(scope.size).toBe(2);
    scope.dispose();
    expect(target.state.removed).toBe(2);
  });

  it('abortable 与 observer 各自调用 abort/disconnect', () => {
    const scope = new DisposableScope('test');
    const controller = { abort: vi.fn() };
    const observer = { disconnect: vi.fn() };
    scope.abortable(controller);
    scope.observer(observer);
    expect(scope.size).toBe(2);
    scope.dispose();
    expect(controller.abort).toHaveBeenCalledTimes(1);
    expect(observer.disconnect).toHaveBeenCalledTimes(1);
  });

  it('blobUrl 真的撤销地址：台账收支平衡', () => {
    const scope = new DisposableScope('test');
    const url = URL.createObjectURL(new Blob(['x'], { type: 'text/plain' }));
    expect(liveBlobUrls()).toContain(url);
    scope.blobUrl(url);
    scope.dispose();
    expect(liveBlobUrls()).not.toContain(url);
  });

  it('子作用域随父销毁，自己先销毁时会从父摘除', () => {
    const parent = new DisposableScope('page');
    const child = parent.child('load');
    const parentRun = vi.fn();
    const childRun = vi.fn();
    const second = parent.child('load2');
    const secondRun = vi.fn();
    parent.add(parentRun);
    child.add(childRun);
    second.add(secondRun);
    expect(parent.size).toBe(3); // 本体 1 条 + 两个子作用域各 1 条
    child.dispose();
    expect(childRun).toHaveBeenCalledTimes(1);
    expect(parent.size).toBe(2); // 子自毁即从父的名单摘除，不留死引用
    parent.dispose();
    expect(parentRun).toHaveBeenCalledTimes(1);
    expect(secondRun).toHaveBeenCalledTimes(1);
    expect(parent.size).toBe(0);
  });

  it('子作用域里的异步释放由父的 disposeAsync 等到', async () => {
    let released = false;
    const parent = new DisposableScope('page');
    const child = parent.child('load');
    child.add(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      released = true;
    });
    await parent.disposeAsync();
    expect(released).toBe(true);
  });
});
