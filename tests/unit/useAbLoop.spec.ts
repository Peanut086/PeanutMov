/**
 * A-B 复读的面板状态（X9）
 *
 * 这一层不做定位，只管「两个点能不能成为一个区间、区间还挂着吗」。钉五条：
 * 1. 判据通过的区间才交给控制器（控制器是唯一真实施加点）；
 * 2. 时长后到 / 换线路改时长要重算——**只清区间不吵人**，因为越线那一刻控制器自己会说；
 * 3. 暂停循环不等于丢掉区间：`toggle` 之后 A/B 还在，回来一键接上；
 * 4. 定位不可靠时面板给的是那句解释，区间不会写进控制器；
 * 5. 用户自己改点改坏了（B 在 A 之前）要当场说出来。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick, ref, type Ref } from 'vue';

import { useAbLoop, type AbLoopApi } from '@/composables/useAbLoop';
import type { PlayerController } from '@/player/PlayerController';

interface Harness {
  api: AbLoopApi;
  currentTime: Ref<number>;
  duration: Ref<number>;
  seekReliable: Ref<boolean>;
  setAbLoop: ReturnType<typeof vi.fn>;
  notify: ReturnType<typeof vi.fn>;
}

function setup(opts: { currentTime?: number; duration?: number; seekReliable?: boolean } = {}): Harness {
  const currentTime = ref(opts.currentTime ?? 15);
  const duration = ref(opts.duration ?? 600);
  const seekReliable = ref(opts.seekReliable ?? true);
  const setAbLoop = vi.fn(() => true);
  const notify = vi.fn();
  const api = useAbLoop({
    currentTime,
    duration,
    seekReliable,
    controller: () => ({ setAbLoop } as unknown as PlayerController),
    notify,
  });
  return { api, currentTime, duration, seekReliable, setAbLoop, notify };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('useAbLoop 打点与判据', () => {
  it('只定了一个点时不算就绪，脚注说清缺哪一个', () => {
    const { api } = setup();
    expect(api.ready.value).toBe(false);
    expect(api.hint.value).toBe('先定 A 点');

    api.markA();
    expect(api.a.value).toBe(15);
    expect(api.ready.value).toBe(false);
    expect(api.hint.value).toBe('再定 B 点');
    expect(api.active.value).toBe(false);
  });

  it('时长没到之前不给区间（没有分母，B 点毫无意义）', () => {
    const { api, setAbLoop } = setup({ duration: 0 });
    api.markA(10);
    api.markB(20);
    expect(api.ready.value).toBe(false);
    expect(api.hint.value).toBe('时长还没出来，先等画面跑起来');
    expect(setAbLoop).not.toHaveBeenCalled();
  });

  it('两个点齐且合格才写进控制器，落点留在 0.1s 精度', () => {
    const { api, setAbLoop } = setup({ currentTime: 12.34 });
    api.markA();
    api.markB(20.06);
    expect(api.a.value).toBe(12.3);
    expect(api.b.value).toBe(20.1);
    expect(api.ready.value).toBe(true);
    expect(api.active.value).toBe(true);
    expect(api.range.value).toEqual({ startSec: 12.3, endSec: 20.1 });
    expect(api.spanText.value).toBe('7.8 秒');
    expect(setAbLoop).toHaveBeenLastCalledWith({ startSec: 12.3, endSec: 20.1 });
  });

  it('B 改到 A 之前：当场撤循环并说原因', () => {
    const { api, setAbLoop, notify } = setup();
    api.markA(30);
    api.markB(40);
    setAbLoop.mockClear();
    notify.mockClear();

    api.markB(20);
    expect(api.ready.value).toBe(false);
    expect(api.active.value).toBe(false);
    expect(api.hint.value).toBe('B 点要在 A 点之后');
    expect(setAbLoop).toHaveBeenLastCalledWith(null);
    expect(notify).toHaveBeenCalledWith('B 点要在 A 点之后');
  });

  it('区间太窄（不足 2 秒）直接拒，因为那种定位会被引擎丢掉', () => {
    const { api } = setup();
    api.markA(10);
    api.markB(11.5);
    expect(api.ready.value).toBe(false);
    expect(api.hint.value).toContain('区间不足 2 秒');
    expect(api.active.value).toBe(false);
  });
});

describe('useAbLoop 与时长/可靠性联动', () => {
  it('时长后到把区间顶过完播线：清掉区间，但不重复播报', async () => {
    const { api, duration, setAbLoop, notify } = setup({ duration: 600 });
    api.markA(500);
    api.markB(560);
    expect(api.active.value).toBe(true);
    setAbLoop.mockClear();
    notify.mockClear();

    // 换线路：同一集只剩 400s，560 早就压过完播线了
    duration.value = 400;
    await nextTick();
    expect(api.active.value).toBe(false);
    expect(api.range.value).toBeNull();
    expect(api.hint.value).toBe('B 点越过完播线，循环会被记成看完这一集');
    expect(setAbLoop).toHaveBeenCalledWith(null);
    // 越线那帧控制器自己会 toast，这里再播一次就是重复吵人
    expect(notify).not.toHaveBeenCalled();
  });

  it('定位不可靠：面板只说这一句，不碰控制器', async () => {
    const { api, seekReliable, setAbLoop } = setup();
    api.markA(10);
    api.markB(20);
    expect(api.active.value).toBe(true);
    setAbLoop.mockClear();

    seekReliable.value = false;
    await nextTick();
    expect(api.active.value).toBe(false);
    expect(api.hint.value).toBe('当前文件定位不可靠，复读循环用不了');
    expect(setAbLoop).not.toHaveBeenCalled();

    seekReliable.value = true;
    await nextTick();
    expect(api.active.value).toBe(true);
    expect(setAbLoop).toHaveBeenLastCalledWith({ startSec: 10, endSec: 20 });
  });

  it('控制器拒收时区间不算生效（面板不许自己亮）', () => {
    const { api, setAbLoop } = setup();
    setAbLoop.mockImplementationOnce(() => false);
    api.markA(10);
    api.markB(20);
    expect(api.active.value).toBe(false);
    expect(api.range.value).toBeNull();
    expect(api.ready.value).toBe(true);
  });

  it('两个点齐且没越线时，脚注说清最晚能定到哪儿', () => {
    const { api } = setup({ duration: 600 });
    api.markA(10);
    api.markB(20);
    expect(api.hint.value).toContain('09:29');
    expect(api.hint.value).toContain('完播');
  });
});

describe('useAbLoop 停止 / 清除', () => {
  it('暂停循环留住两个点，再按一次接上', () => {
    const { api, setAbLoop } = setup();
    api.markA(10);
    api.markB(20);
    setAbLoop.mockClear();

    api.toggle();
    expect(api.active.value).toBe(false);
    expect(api.ready.value).toBe(true);
    expect(api.a.value).toBe(10);
    expect(api.b.value).toBe(20);
    expect(setAbLoop).toHaveBeenLastCalledWith(null);

    api.toggle();
    expect(api.active.value).toBe(true);
    expect(setAbLoop).toHaveBeenLastCalledWith({ startSec: 10, endSec: 20 });
  });

  it('清除两点连区间一起撤，脚注回到「先定 A 点」', () => {
    const { api, setAbLoop } = setup();
    api.markA(10);
    api.markB(20);
    setAbLoop.mockClear();

    api.clear();
    expect(api.a.value).toBeNull();
    expect(api.b.value).toBeNull();
    expect(api.range.value).toBeNull();
    expect(api.active.value).toBe(false);
    expect(api.spanText.value).toBe('');
    expect(api.hint.value).toBe('先定 A 点');
    expect(setAbLoop).toHaveBeenCalledWith(null);
  });

  it('没有控制器时也不炸（还没起播就打开面板）', () => {
    const api = useAbLoop({
      currentTime: ref(15),
      duration: ref(600),
      seekReliable: ref(true),
      controller: () => null,
      notify: vi.fn(),
    });
    api.markA(10);
    api.markB(20);
    expect(api.ready.value).toBe(true);
    expect(api.active.value).toBe(false);
    api.clear();
    expect(api.a.value).toBeNull();
  });
});
