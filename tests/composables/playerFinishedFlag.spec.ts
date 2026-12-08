/**
 * 完播结论的中间一跳不许丢（12-03 真机定案的 P1）
 *
 * `ProgressReporter` 判完播时按 AC-51 把 `positionSec` 归零，快照里带着 `finished: true`；
 * `historyService` 又只按 `position/duration` 反推完播。夹在中间的 `usePlayerController`
 * 若只转位置不转结论，这一集就会被写成「进度 0%、未完播」——真机上 15 条历史 0 条完播、
 * B6 的逐集台账永远记不上，断的就是这一跳。
 *
 * `PlayerController` 整体打桩：这里核的是组合式函数往下传的载荷，不碰引擎实现。
 */
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h } from 'vue';

type Snapshot = { positionSec: number; durationSec: number; progress: number; finished: boolean };
/** 与 `ProgressSampleMeta` 同形：采样时刻 + 绑定的身份令牌（本用例只核历史那一跳，令牌留空） */
type SampleMeta = { takenAt: number; identity: unknown };

const stub = vi.hoisted(() => {
  const created: Array<{ deps: { onProgress?: (snapshot: unknown, opts: unknown, meta: unknown) => unknown } }> = [];
  class FakePlayerController {
    constructor(deps: { onProgress?: (snapshot: unknown, opts: unknown, meta: unknown) => unknown }) {
      created.push({ deps });
    }

    on(): () => void {
      return () => {};
    }

    mount(): void {}

    destroy(): void {}

    setRate(): void {}

    setVolume(): void {}

    setResizeMode(): void {}

    setSubtitleOffset(): void {}

    setBackgroundPlayback(): void {}

    flushProgress(): Promise<void> {
      return Promise.resolve();
    }
  }
  return { created, FakePlayerController };
});

vi.mock('@/player/PlayerController', () => ({ PlayerController: stub.FakePlayerController }));

import { usePlayerController } from '@/composables/usePlayerController';

const LAST_DEPS = () => stub.created[stub.created.length - 1]!.deps;

const wrappers: ReturnType<typeof mount>[] = [];

function setup(saveProgress = vi.fn().mockResolvedValue(undefined)) {
  const api = mount(
    defineComponent({
      setup() {
        const ctl = usePlayerController({
          saveProgress,
          describe: () => ({
            sourceId: 'src-1',
            mediaId: 'src-1:m1',
            episodeId: 'src-1:m1:e3',
            episodeNumber: 3,
            title: '士兵突击',
            posterUrl: null,
            totalEpisodes: 30,
          }),
          subtitle: { size: 'medium', color: 'white', background: 'black', offsetSec: 0, preferredLang: null },
          defaultRate: 1 as never,
          autoPlayNext: false,
          backgroundPlayback: false,
          resizeMode: 'contain',
          longPressRate: 2 as never,
        });
        ctl.createController(document.createElement('div'));
        return () => h('div');
      },
    }),
  );
  wrappers.push(api);
  return { api, saveProgress };
}

/** 播放器 → 历史层的真实一跳：把快照喂给控制器注入的 `save` 回调 */
async function report(snapshot: Snapshot, meta: SampleMeta = { takenAt: 0, identity: null }): Promise<void> {
  await LAST_DEPS().onProgress?.(snapshot, {}, meta);
}

beforeEach(() => {
  setActivePinia(createPinia());
  stub.created.length = 0;
});

afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount());
});

describe('完播标记的透传', () => {
  it('AC-51 的归零快照：位置是 0，完播结论仍要原样落到历史层', async () => {
    const { saveProgress } = setup();

    await report({ positionSec: 0, durationSec: 1000, progress: 1, finished: true });

    expect(saveProgress).toHaveBeenCalledTimes(1);
    const input = saveProgress.mock.calls[0]![0] as Record<string, unknown>;
    expect(input.finished).toBe(true);
    // 归零是播放器定的口径，不能被"顺手改成末尾位置"替掉：历史条目下次从头播
    expect(input.positionSec).toBe(0);
    expect(input.episodeNumber).toBe(3);
  });

  it('没看完的快照传 false，不会把中途退出说成看完', async () => {
    const { saveProgress } = setup();

    await report({ positionSec: 400, durationSec: 1000, progress: 0.4, finished: false });

    const input = saveProgress.mock.calls[0]![0] as Record<string, unknown>;
    expect(input.finished).toBe(false);
    expect(input.positionSec).toBe(400);
  });
});
