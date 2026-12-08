/**
 * 双写的一跳：版本表用「采样时绑定的身份」，历史表用「现在的身份」（PL-02 批次 B/C，决策 U7）
 *
 * 缺陷形态是真机上出现过的那类：第 8 集看到一半点第 9 集，旧集 5s 定时器在切换窗口里又跑一次，
 * 写库瞬间读的是**当前**条目，于是第 8 集的位置记到了第 9 集。修法是让采样把身份令牌一起带下来，
 * 本文件锁的就是这一跳有没有真的用上令牌——以及两笔写互不阻断（版本表炸了不能变成播放报错）。
 */
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h } from 'vue';

type Snapshot = { positionSec: number; durationSec: number; progress: number; finished: boolean };
type SampleMeta = { takenAt: number; identity: unknown };
type Identity = { origin: string; taskId?: string; episodeNumber?: number; title?: string };

const controllerStub = vi.hoisted(() => {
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

const progress = vi.hoisted(() => ({ record: vi.fn() }));

vi.mock('@/player/PlayerController', () => ({ PlayerController: controllerStub.FakePlayerController }));
vi.mock('@/services/playbackProgressService', () => ({ recordProgress: progress.record }));

import { usePlayerController } from '@/composables/usePlayerController';

const LAST_DEPS = () => controllerStub.created[controllerStub.created.length - 1]!.deps;
const wrappers: ReturnType<typeof mount>[] = [];

/** `describe()` 此刻的身份：详情页已经翻到第 9 集（这正是缺陷要利用的错位） */
const CURRENT = {
  sourceId: 'src-1',
  mediaId: 'src-1:m1',
  episodeId: 'src-1:m1:e9',
  episodeNumber: 9,
  title: '士兵突击',
  posterUrl: null,
  totalEpisodes: 30,
};

function setup(saveProgress = vi.fn().mockResolvedValue(undefined)) {
  const api = mount(
    defineComponent({
      setup() {
        const ctl = usePlayerController({
          saveProgress,
          describe: () => CURRENT,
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

async function report(snapshot: Snapshot, meta: SampleMeta): Promise<void> {
  await LAST_DEPS().onProgress?.(snapshot, {}, meta);
}

const EP8: Identity = { origin: 'download', taskId: 'task-8', episodeNumber: 8, title: '士兵突击' };

beforeEach(() => {
  setActivePinia(createPinia());
  controllerStub.created.length = 0;
  progress.record.mockReset();
  progress.record.mockResolvedValue('updated');
});

afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount());
});

describe('版本表这一跳用绑定的令牌', () => {
  it('采样时是第 8 集、落库时已是第 9 集：版本表仍写第 8 集', async () => {
    const { saveProgress } = setup();

    await report({ positionSec: 400, durationSec: 600, progress: 0.66, finished: false }, { takenAt: 1_000, identity: EP8 });

    expect(progress.record).toHaveBeenCalledTimes(1);
    expect(progress.record.mock.calls[0]![0]).toMatchObject({
      origin: 'download',
      taskId: 'task-8',
      episodeNumber: 8,
      positionSec: 400,
      durationSec: 600,
      finished: false,
      takenAt: 1_000,
    });
    // 历史那一跳保持原口径（它按 describe() 的现值写），本批刻意不动它
    expect(saveProgress.mock.calls[0]![0]).toMatchObject({ episodeId: 'src-1:m1:e9', episodeNumber: 9 });
  });

  it('令牌为空（老入口没带 progressIdentity）→ 只写历史，不碰版本表', async () => {
    const { saveProgress } = setup();

    await report({ positionSec: 400, durationSec: 600, progress: 0.66, finished: false }, { takenAt: 1_000, identity: null });

    expect(progress.record).not.toHaveBeenCalled();
    expect(saveProgress).toHaveBeenCalledTimes(1);
  });

  it('完播结论照传到版本表：位置归零也要说「看完了」', async () => {
    setup();
    await report({ positionSec: 0, durationSec: 600, progress: 1, finished: true }, { takenAt: 2_000, identity: EP8 });
    expect(progress.record.mock.calls[0]![0]).toMatchObject({ finished: true, positionSec: 0, takenAt: 2_000 });
  });
});

describe('两笔写互不阻断（决策 U7）', () => {
  it('版本表写失败：历史照常落，整跳不抛错', async () => {
    progress.record.mockRejectedValueOnce(new Error('db down'));
    const { saveProgress } = setup();

    await expect(
      report({ positionSec: 100, durationSec: 600, progress: 0.16, finished: false }, { takenAt: 1_000, identity: EP8 }),
    ).resolves.toBeUndefined();

    expect(saveProgress).toHaveBeenCalledTimes(1);
    expect(progress.record).toHaveBeenCalledTimes(1);
  });

  it('历史写失败：版本表照常落，错误仍按原口径 Toast 给用户', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { api } = setup(vi.fn().mockRejectedValue(new Error('历史写失败')));
    const ui = await import('@/stores/uiStore');
    const toast = vi.spyOn(ui.useUiStore(), 'toast');

    await report({ positionSec: 100, durationSec: 600, progress: 0.16, finished: false }, { takenAt: 1_000, identity: EP8 });

    expect(progress.record).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(api.exists()).toBe(true);
    toast.mockRestore();
    warn.mockRestore();
  });
});
