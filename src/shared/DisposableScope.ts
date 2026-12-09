/**
 * 资源作用域（PL-04 批次 A）
 *
 * 播放器一次进页会登记十几类资源：定时器、RAF、事件监听、Observer、AbortController、
 * `blob:` 地址，以及各自的异步收尾。此前它们散在各模块的字段里，靠销毁函数逐条 `clear`——
 * 漏一条没人发现，销毁链上任意一步抛错还会把后面的释放全部带停（PL-04 G4）。
 *
 * 本类把「申请」和「释放」收在一个地方：登记即成对，销毁由作用域统一负责，规则是
 *
 * - **逆序释放**：后申请的后释放，和栈式生命周期一致（先摘监听再撤容器）；
 * - **单项隔离**：一条抛错不影响其余条目，错误只记 `logger.warn`，销毁链不中断、不抛出；
 * - **幂等**：`dispose()` 之后再登记会立刻释放（覆盖异步竞态——回调在页面销毁后才抵达）；
 * - **异步可等**：`disposeAsync()` 等全部条目落地，供确实需要「释放完再继续」的调用方。
 *
 * 不依赖 Vue，纯 TS：视图层、控制器、服务层都能用，测试可直接构造。
 */
import { logger } from '@/shared/logger';

type MaybeAsync = void | Promise<void>;

interface Entry {
  label: string;
  run: () => MaybeAsync;
}

/** 事件宿主：只声明 `addEventListener`/`removeEventListener`，DOM 节点与 window 都满足 */
interface EventTargetLike {
  addEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: unknown): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: unknown): void;
}

/** 可中止句柄（`AbortController` 及同形替身） */
interface Abortable {
  abort(reason?: unknown): void;
}

/** 可断开观察器（`ResizeObserver` / `IntersectionObserver` / `MutationObserver`） */
interface Observable {
  disconnect(): void;
}

let seq = 0;

function nextLabel(prefix: string): string {
  seq += 1;
  return `${prefix}#${seq}`;
}

export class DisposableScope {
  private entries: Entry[] = [];
  private children = new Set<DisposableScope>();
  private detach: (() => void) | null = null;
  private finished = false;
  private readonly name: string;

  constructor(label = 'scope') {
    this.name = label;
  }

  /** 是否已销毁（异步回调据此判断「回来时页面还在不在」） */
  get disposed(): boolean {
    return this.finished;
  }

  /** 待释放条目数（含子作用域的条目）：泄漏断言用 */
  get size(): number {
    let total = this.entries.length;
    for (const child of this.children) total += child.size;
    return total;
  }

  /**
   * 登记一条释放动作。已销毁则立即执行（仍做单项隔离），不保留条目。
   *
   * @param run 释放动作；返回 Promise 时由 `disposeAsync` 等待，`dispose` 只挂 `catch`
   * @param label 出错日志用的可读名
   */
  add(run: () => MaybeAsync, label?: string): void {
    const entry: Entry = { label: label ?? nextLabel(this.name), run };
    if (this.finished) {
      this.releaseOne(entry);
      return;
    }
    this.entries.push(entry);
  }

  /** 起一个自动取消的延时器，返回原始句柄（需要中途 `clearTimeout` 时可自行再清） */
  after(ms: number, callback: () => void, label?: string): ReturnType<typeof setTimeout> {
    const handle = setTimeout(callback, ms);
    this.timeout(handle, label);
    return handle;
  }

  /** 起一个自动停止的周期器；句柄可直接传给 `clearInterval` 提前停 */
  every(ms: number, callback: () => void, label?: string): ReturnType<typeof setInterval> {
    const handle = setInterval(callback, ms);
    this.add(() => clearInterval(handle), label ?? nextLabel(`${this.name}:interval`));
    return handle;
  }

  /** 起一个自动取消的帧回调，返回句柄。已跑完的帧再 `cancelAnimationFrame` 是空操作，不必特判 */
  frame(callback: FrameRequestCallback, label?: string): number {
    const handle = requestAnimationFrame(callback);
    this.raf(handle, label);
    return handle;
  }

  /** `setTimeout` 句柄登记（已由别处创建的定时器） */
  timeout(handle: ReturnType<typeof setTimeout> | null | undefined, label?: string): void {
    if (handle === null || handle === undefined) return;
    this.add(() => clearTimeout(handle), label ?? nextLabel(`${this.name}:timeout`));
  }

  /** `setInterval` 句柄登记 */
  interval(handle: ReturnType<typeof setInterval> | null | undefined, label?: string): void {
    if (handle === null || handle === undefined) return;
    this.add(() => clearInterval(handle), label ?? nextLabel(`${this.name}:interval`));
  }

  /** RAF 句柄登记 */
  raf(handle: number | null | undefined, label?: string): void {
    if (!handle) return;
    this.add(() => cancelAnimationFrame(handle), label ?? nextLabel(`${this.name}:frame`));
  }

  /** 绑定并登记解绑：事件监听的「申请即成对」，销毁由本作用域负责 */
  on<K extends string>(
    target: EventTargetLike,
    type: K,
    handler: EventListenerOrEventListenerObject,
    options?: AddEventListenerOptions | boolean,
    label?: string,
  ): typeof handler {
    target.addEventListener(type, handler, options);
    this.add(() => target.removeEventListener(type, handler, options), label ?? nextLabel(`${this.name}:on:${type}`));
    return handler;
  }

  /** 登记中止控制器（已 abort 的也安全：`abort` 幂等） */
  abortable(controller: Abortable, label?: string): void {
    this.add(() => controller.abort(), label ?? nextLabel(`${this.name}:abort`));
  }

  /** 登记观察器断开 */
  observer(observer: Observable, label?: string): void {
    this.add(() => observer.disconnect(), label ?? nextLabel(`${this.name}:observer`));
  }

  /** 登记 `blob:` 地址撤销——只有真的拿到地址才调用，别登记可能为 null 的值 */
  blobUrl(url: string, label?: string): void {
    this.add(() => {
      if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url);
    }, label ?? nextLabel(`${this.name}:blob`));
  }

  /**
   * 派生子作用域：随父销毁，也能自己先销毁。
   * 用于「一次加载一套资源」的粒度（换集只销毁上一集的句柄，不动页面级监听）。
   */
  child(label?: string): DisposableScope {
    const scope = new DisposableScope(label ?? `${this.name}:child`);
    if (this.finished) {
      // 父已销毁：子作用域没有存在的意义，直接结束，调用方拿到的是「登记即释放」的空壳
      scope.dispose();
      return scope;
    }
    this.children.add(scope);
    const owner = this;
    scope.detach = () => owner.children.delete(scope);
    return scope;
  }

  /**
   * 丢弃当前全部条目并释放（子作用域一并销毁），随后作用域可继续使用。
   * 与 `dispose()` 的区别只在是否置 `disposed` 终态——换集要「清空但没死」。
   */
  drain(): void {
    this.releaseAll();
  }

  /** 同步销毁：异步条目发出后只挂 `catch`，不等待。等结果请用 `disposeAsync()` */
  dispose(): void {
    this.finished = true;
    this.detachFromParent();
    this.releaseAll();
  }

  /** 销毁并等全部条目（含异步）落地；单项失败仍被隔离，绝不抛出 */
  async disposeAsync(): Promise<void> {
    this.finished = true;
    this.detachFromParent();
    const entries = this.take();
    const children = [...this.children];
    this.children.clear();
    const waits: Promise<void>[] = [];
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const wait = this.runEntry(entries[i]!);
      if (wait) waits.push(wait);
    }
    for (let i = children.length - 1; i >= 0; i -= 1) {
      waits.push(children[i]!.disposeAsync());
    }
    await Promise.all(waits);
  }

  /** 自己先销毁时从父的名单里摘掉，避免父白占着一个死作用域 */
  private detachFromParent(): void {
    const detach = this.detach;
    this.detach = null;
    detach?.();
  }

  private take(): Entry[] {
    const taken = this.entries;
    this.entries = [];
    return taken;
  }

  private releaseAll(): void {
    const entries = this.take();
    const children = [...this.children];
    this.children.clear();
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      this.releaseOne(entries[i]!);
    }
    for (let i = children.length - 1; i >= 0; i -= 1) {
      children[i]!.dispose();
    }
  }

  private releaseOne(entry: Entry): void {
    const pending = this.runEntry(entry);
    pending?.catch(() => {
      /* 已在 runEntry 里记过日志 */
    });
  }

  /** 执行一条并隔离错误；返回 Promise 时交给调用方决定是否等待 */
  private runEntry(entry: Entry): Promise<void> | null {
    try {
      const result = entry.run();
      if (isPromise(result)) {
        return result.catch((error: unknown) => {
          this.warn(entry, error);
        });
      }
    } catch (error) {
      this.warn(entry, error);
    }
    return null;
  }

  private warn(entry: Entry, error: unknown): void {
    logger.warn(`DisposableScope[${this.name}] 释放失败：${entry.label}`, error);
  }
}

function isPromise(value: unknown): value is Promise<void> {
  return typeof value === 'object' && value !== null && typeof (value as Promise<void>).then === 'function';
}

/** 便于视图层写 `const scope = disposableScope('player')`，也方便测试里直接 `new` */
export function createDisposableScope(label?: string): DisposableScope {
  return new DisposableScope(label);
}
