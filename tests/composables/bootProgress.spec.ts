/**
 * B1 第五批：`useBootProgress` 的分级进度与三段卡
 *
 * 这块从前只能靠 `tests/arch/bootStageLadder.spec.ts` 扫源码形态，因为阶段机住在
 * 从不挂载的 `PlayerView.vue` 里。搬进组合式函数后它可以真跑，于是把当初设计稿
 * note 06 + P-D 定下的口径钉成行为断言：
 *
 * 1. 阶段权重只准前进不准回退，`done` 直接钉 100；
 * 2. `buffering` 与首帧只认真事件（引擎报 loading/waiting、报在播），`load()` 返回不算首帧；
 * 3. 段界耗时只在两端戳齐了才写，缺下端给「…」/「待出」，一个戳都没有就交空数组；
 * 4. `play:stage: retrying` 把总时钟与取址戳一起挪到「本轮」，不把首轮白等并进第一段；
 * 5. 卸载既停 rAF 也退订事件——留着就是常驻循环 + 给已销毁页面改文案。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { defineComponent, h, reactive, ref } from 'vue';

const stub = vi.hoisted(() => ({
  stageHandlers: new Set<(payload: { stage: string }) => void>(),
  mediaToolAvailable: true,
}));

vi.mock('@/services/events', () => ({
  appEvents: {
    on: (_channel: string, fn: (payload: { stage: string }) => void) => {
      stub.stageHandlers.add(fn);
      return () => {
        stub.stageHandlers.delete(fn);
      };
    },
  },
}));
vi.mock('@/native/mediaToolPlugin', () => ({
  isMediaToolAvailable: () => stub.mediaToolAvailable,
}));

import { useBootProgress } from '@/composables/useBootProgress';
import type { PlaybackSource } from '@/types';

let frames: FrameRequestCallback[] = [];
let cancelCount = 0;
let now = 1_700_000_000_000;
let unmountCount = 0;

interface Harness {
  engine: { loading: boolean; waiting: boolean; playing: boolean };
  playback: { value: PlaybackSource | null };
  boot: ReturnType<typeof useBootProgress>;
  /** 手动跑一拍 rAF（真机上每帧一次，这里按测试需要推进） */
  tick: () => void;
  advance: (ms: number) => void;
  unmount: () => void;
}

function setup(): Harness {
  const engine = reactive({ loading: false, waiting: false, playing: false });
  const playbackRef = ref<PlaybackSource | null>(null);
  let boot!: ReturnType<typeof useBootProgress>;
  const wrapper = mount(
    defineComponent({
      setup() {
        boot = useBootProgress({ engine, playback: () => playbackRef.value });
        return () => h('div');
      },
    }),
  );
  return {
    engine,
    playback: playbackRef,
    boot,
    tick: () => {
      const cb = frames.shift();
      cb?.(now);
    },
    advance: (ms: number) => {
      now += ms;
    },
    unmount: () => {
      unmountCount += 1;
      wrapper.unmount();
    },
  };
}

beforeEach(() => {
  frames = [];
  cancelCount = 0;
  unmountCount = 0;
  now = 1_700_000_000_000;
  stub.stageHandlers.clear();
  stub.mediaToolAvailable = true;
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    frames.push(cb);
    return frames.length;
  });
  vi.stubGlobal('cancelAnimationFrame', () => {
    cancelCount += 1;
  });
  vi.spyOn(Date, 'now').mockImplementation(() => now);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('useBootProgress · 阶段权重与文案', () => {
  it('每轮起播把读数清零，从「正在解析播放地址…」起算', () => {
    const s = setup();
    s.boot.loadingProgress.value = 77;
    s.boot.loadingStageText.value = '脏值';
    s.boot.startLoadingProgress();
    s.tick();

    expect(s.boot.loadingProgress.value).toBe(0);
    expect(s.boot.loadingElapsed.value).toBe(0);
    expect(s.boot.loadingStageText.value).toBe('正在解析播放地址…');
    s.unmount();
  });

  it('阶段内按对数渐进，且只准前进不准回退', () => {
    const s = setup();
    s.boot.startLoadingProgress();
    s.advance(2_500); // sqrt(2.5s / 10s) = 0.5 → 45 * 0.5 * 0.9 ≈ 20.25
    s.tick();
    const after = s.boot.loadingProgress.value;
    expect(after).toBeGreaterThan(15);
    expect(after).toBeLessThan(45);

    s.boot.setStage('connecting');
    expect(s.boot.loadingProgress.value).toBe(52); // 拉到区间起点，不回退

    s.advance(1_000);
    s.tick();
    expect(s.boot.loadingProgress.value).toBeGreaterThanOrEqual(52);
    s.unmount();
  });

  it('取址段 6 秒后升级成「源响应较慢」，别的段不抢这句', () => {
    const s = setup();
    s.boot.startLoadingProgress();
    s.advance(6_500);
    s.tick();
    expect(s.boot.loadingStageText.value).toBe('源响应较慢，仍在连接…');

    s.boot.startLoadingProgress();
    s.boot.setStage('connecting');
    s.advance(7_000);
    s.tick();
    expect(s.boot.loadingStageText.value).toBe('正在连接播放器…');
    s.unmount();
  });

  it('done 钉满进度与文案；带 detail 的同阶段再报一次也换文案', () => {
    const s = setup();
    s.boot.startLoadingProgress();
    s.boot.setStage('done');
    expect(s.boot.loadingProgress.value).toBe(100);
    expect(s.boot.loadingStageText.value).toBe('即将播放');

    s.boot.setStage('resolving');
    const before = s.boot.loadingStageText.value;
    s.boot.setStage('resolving', '线路二');
    expect(s.boot.loadingStageText.value).toBe('正在解析播放地址…（线路二）');
    expect(before).toBe('正在解析播放地址…');
    s.unmount();
  });
});

describe('useBootProgress · buffering 与首帧只认真事件', () => {
  it('connecting 段里引擎说没画面才进缓冲段；没报 loading/waiting 就停在握手', () => {
    const s = setup();
    s.boot.startLoadingProgress();
    s.boot.setStage('connecting');
    s.tick();
    expect(s.boot.loadingStageText.value).toBe('正在连接播放器…');

    s.engine.loading = true;
    s.tick();
    expect(s.boot.loadingStageText.value).toBe('正在缓冲首帧…');
    s.unmount();
  });

  it('首帧只认引擎报「在播」：缓冲段里 playing 到了才盖戳，段界耗时按戳差算', () => {
    const s = setup();
    s.boot.startLoadingProgress();
    s.advance(400);
    s.boot.setStage('preparing');
    s.advance(600);
    s.boot.setStage('connecting');
    s.engine.loading = true;
    s.tick(); // connecting → buffering
    expect(s.boot.loadingStageText.value).toBe('正在缓冲首帧…');

    s.advance(1_000);
    s.engine.playing = true;
    s.tick();

    const lanes = s.boot.bootLanes.value;
    expect(lanes.map((l) => l.key)).toEqual(['resolve', 'handshake', 'firstFrame']);
    expect(lanes[0]!.value).toBe('0.4s');
    expect(lanes[1]!.value).toBe('0.6s');
    expect(lanes[2]).toMatchObject({ state: 'done', value: '1.0s' });
    s.unmount();
  });

  it('引擎只报接单（done）时最后一段仍是占位：不把「load() 返回」写成出画', () => {
    const s = setup();
    s.boot.startLoadingProgress();
    s.advance(400);
    s.boot.setStage('preparing');
    s.advance(600);
    s.boot.setStage('connecting');
    s.engine.loading = true;
    s.tick();
    s.advance(1_000);
    s.boot.setStage('done'); // 地址交给引擎，playing 还没报回来
    s.tick();

    expect(s.boot.bootLanes.value[2]).toMatchObject({ state: 'now', value: '…' });
    s.unmount();
  });

  it('亚秒与十秒档的读数规则：<0.1s 不冒充 0.0s，十秒以上取整', () => {
    const s = setup();
    s.boot.startLoadingProgress();
    s.advance(50);
    s.boot.setStage('preparing');
    s.advance(20_000);
    s.boot.setStage('connecting');
    s.tick();

    const lanes = s.boot.bootLanes.value;
    expect(lanes[0]!.value).toBe('<0.1s');
    expect(lanes[1]!.value).toBe('20s');
    s.unmount();
  });
});

describe('useBootProgress · 重试把时钟挪到本轮', () => {
  it('play:stage retrying：文案带重试、进度钳回 20、取址戳跟着挪', () => {
    const s = setup();
    s.boot.startLoadingProgress();
    s.advance(40_000); // 首轮白等 40 秒后首次连接失败
    s.boot.setStage('connecting');
    s.tick();

    s.advance(3_000);
    [...stub.stageHandlers].forEach((fn) => fn({ stage: 'retrying' }));

    expect(s.boot.loadingStageText.value).toBe('正在解析播放地址…（首次连接失败，正在重试…）');
    expect(s.boot.loadingProgress.value).toBe(20);
    s.tick();
    // 新一轮从 retrying 那一刻算起：40 秒的白等不并进第一段
    expect(s.boot.loadingElapsed.value).toBe(0);
    s.unmount();
  });

  it('非 retrying 的阶段事件不动读数', () => {
    const s = setup();
    s.boot.startLoadingProgress();
    const before = s.boot.loadingStageText.value;
    [...stub.stageHandlers].forEach((fn) => fn({ stage: 'fetching' }));
    expect(s.boot.loadingStageText.value).toBe(before);
    s.unmount();
  });
});

describe('useBootProgress · 卡片退化与卸载', () => {
  it('一个戳都没有时交空数组：加载卡退化成单串文案 + 总耗时', () => {
    const s = setup();
    expect(s.boot.bootLanes.value).toEqual([]);
    s.boot.startLoadingProgress();
    s.tick();
    expect(s.boot.bootLanes.value.length).toBe(3);
    s.unmount();
  });

  it('说明位三档各说一件事，与抽帧开关同一个判据', () => {
    const s = setup();
    expect(s.boot.bootNote.value).toBe('');

    s.playback.value = { isLocal: false, localPath: undefined } as unknown as PlaybackSource;
    expect(s.boot.bootNote.value).toBe('在线源无本地容器 · 首帧只能给缓冲进度，不给帧预览');

    s.playback.value = { isLocal: true, localPath: 'downloads/m1/7.ts' } as unknown as PlaybackSource;
    expect(s.boot.bootNote.value).toBe('本地容器已就绪 · 首帧出来后，胶片抽屉即可抽帧');

    stub.mediaToolAvailable = false;
    s.playback.value = { isLocal: true, localPath: 'downloads/m1/7.ts' } as unknown as PlaybackSource;
    expect(s.boot.bootNote.value).toBe('本机取帧能力不可用 · 进度条只给时间，不给帧预览');
    s.unmount();
  });

  it('卸载停掉在飞的 rAF 并退订阶段事件', () => {
    const s = setup();
    s.boot.startLoadingProgress();
    expect(stub.stageHandlers.size).toBe(1);

    s.unmount();

    expect(cancelCount).toBeGreaterThanOrEqual(1);
    expect(stub.stageHandlers.size).toBe(0);
    const textAfterUnmount = s.boot.loadingStageText.value;
    [...stub.stageHandlers].forEach((fn) => fn({ stage: 'retrying' }));
    expect(s.boot.loadingStageText.value).toBe(textAfterUnmount);
  });
});
