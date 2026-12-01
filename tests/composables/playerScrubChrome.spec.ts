/**
 * 拖动进度条期间控制条常驻（12-01 缺陷口子）
 *
 * 真机症状：按住进度条选位置，超过 3 秒后控制条连同进度条一起收走，手指还在屏上但目标没了。
 * 只在视图层「按下时清一次计时器」补不住：拖动过程中 seek 会让引擎报 waiting/playing，
 * `statechange` 又调一次 scheduleHide，计时器被补回来照样收。所以断言重点在第二条。
 *
 * `PlayerController` 整体打桩：这里核的是组合式函数的显隐口径，不碰引擎实现。
 */
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h } from 'vue';

const stub = vi.hoisted(() => {
  const created: unknown[] = [];
  class FakePlayerController {
    private handlers = new Map<string, Set<(payload: never) => void>>();

    constructor() {
      created.push(this);
    }

    on(event: string, cb: (payload: never) => void): () => void {
      if (!this.handlers.has(event)) this.handlers.set(event, new Set());
      this.handlers.get(event)!.add(cb);
      return () => this.handlers.get(event)?.delete(cb);
    }

    emit(event: string, payload: unknown): void {
      this.handlers.get(event)?.forEach((cb) => (cb as (p: unknown) => void)(payload));
    }

    mount(): void {}

    destroy(): void {}

    setRate(): void {}

    setVolume(): void {}

    setResizeMode(): void {}

    setSubtitleOffset(): void {}

    setBackgroundPlayback(): void {}

    pause(): void {}

    flushProgress(): Promise<void> {
      return Promise.resolve();
    }
  }
  return { created, FakePlayerController };
});

vi.mock('@/player/PlayerController', () => ({ PlayerController: stub.FakePlayerController }));

import { usePlayerController } from '@/composables/usePlayerController';
import { CONTROLS_HIDE_DELAY_MS } from '@/player/constants';

type FakeEngine = { emit: (event: string, payload: unknown) => void };

const LAST_ENGINE = () => stub.created[stub.created.length - 1] as FakeEngine;

const mounted: ReturnType<typeof mount>[] = [];

function setup() {
  let api!: ReturnType<typeof usePlayerController>;
  const wrapper = mount(
    defineComponent({
      setup() {
        api = usePlayerController({
          saveProgress: vi.fn().mockResolvedValue(undefined),
          describe: () => ({
            sourceId: 'src-1',
            mediaId: 'media-1',
            episodeId: 'ep-1',
            episodeNumber: 1,
            title: '测试片',
            posterUrl: null,
            totalEpisodes: 2,
          }),
          subtitle: { size: 'medium', color: 'white', background: 'black', offsetSec: 0, preferredLang: null },
          defaultRate: 1 as never,
          autoPlayNext: false,
          backgroundPlayback: false,
          resizeMode: 'contain',
          longPressRate: 2 as never,
        });
        return () => h('div');
      },
    }),
  );
  api.createController(document.createElement('div'));
  // 隐藏计时只在「在播且不缓冲」时生效，先把引擎态摆成正常播放
  LAST_ENGINE().emit('statechange', { playing: true, waiting: false });
  mounted.push(wrapper);
  return { api, engine: LAST_ENGINE() };
}

beforeEach(() => {
  setActivePinia(createPinia());
  stub.created.length = 0;
  vi.useFakeTimers();
});

afterEach(() => {
  mounted.splice(0).forEach((wrapper) => wrapper.unmount());
  vi.useRealTimers();
});

describe('拖动进度条 · 控制条显隐', () => {
  it('按住超过隐藏延时也不收走', async () => {
    const { api } = setup();

    api.setScrubbing(true);
    await vi.advanceTimersByTimeAsync(CONTROLS_HIDE_DELAY_MS + 500);

    expect(api.controlsVisible.value).toBe(true);
  });

  it('拖动期间 seek 引起的状态变更重新调度隐藏，到点仍然常驻', async () => {
    const { api, engine } = setup();

    api.setScrubbing(true);
    // 这正是视图层清计时器补不住的那一发：先缓冲再恢复，scheduleHide 被重新登记
    engine.emit('statechange', { playing: true, waiting: true });
    engine.emit('statechange', { playing: true, waiting: false });
    await vi.advanceTimersByTimeAsync(CONTROLS_HIDE_DELAY_MS + 500);

    expect(api.controlsVisible.value).toBe(true);
  });

  it('松手后恢复自动隐藏，不会让控制条永久挂在屏上', async () => {
    const { api } = setup();

    api.setScrubbing(true);
    api.setScrubbing(false);
    await vi.advanceTimersByTimeAsync(CONTROLS_HIDE_DELAY_MS);

    expect(api.controlsVisible.value).toBe(false);
  });

  it('松手时仍在缓冲则保持常驻，与 statechange 的判定一致', async () => {
    const { api, engine } = setup();

    api.setScrubbing(true);
    engine.emit('statechange', { playing: true, waiting: true });
    api.setScrubbing(false);
    await vi.advanceTimersByTimeAsync(CONTROLS_HIDE_DELAY_MS + 500);

    expect(api.controlsVisible.value).toBe(true);
  });
});
