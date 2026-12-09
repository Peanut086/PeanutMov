/**
 * PL-04 批次 C：本地 blob 句柄账本与「下一集预载」的资源代价
 *
 * 两处真机可复现的形状：
 * 1. 播放页原来用两个变量记撤销句柄，第二次装配把第一次那份挤掉——挤掉的那份没人再能撤销，
 *    整片 Blob 就一直挂在进程上；页面卸载后 `resolveEpisode` 才回来时，句柄写进的是死变量。
 * 2. 「预载下一集」在本地链上等于提前造一个 `blob:`，而 Web 端那个地址就是可播地址本身，
 *    没有「只解析不取流」的中间形态——预载只会多造一个大对象，且没有消费者。
 *
 * 断言用 `tests/setup.ts` 的 Blob URL 台账：造一个记一个、销一个减一个。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createLocalPlayResources } from '@/player/localPlayResources';
import { PlayerController } from '@/player/PlayerController';
import type { PlayerLoadOptions } from '@/player/types';
import type { PlaybackSource } from '@/types';

import { liveBlobUrls } from '../unit/helpers';

function adoptBlobUrl(handles: ReturnType<typeof createLocalPlayResources>): string {
  const url = URL.createObjectURL(new Blob(['payload'], { type: 'video/mp4' }));
  handles.adopt(() => URL.revokeObjectURL(url));
  return url;
}

beforeEach(() => {
  expect(liveBlobUrls()).toEqual([]);
});

describe('createLocalPlayResources', () => {
  it('登记只追加，不顶掉先前那份（G3）', () => {
    const handles = createLocalPlayResources();
    const first = adoptBlobUrl(handles);
    const second = adoptBlobUrl(handles);
    const third = adoptBlobUrl(handles);

    expect(handles.live).toBe(3);
    expect(liveBlobUrls()).toEqual([first, second, third]);

    handles.releaseAll();
    expect(handles.live).toBe(0);
    expect(liveBlobUrls()).toEqual([]);
  });

  it('页面销毁后到达的登记当场撤销，且不入账（G1）', () => {
    const handles = createLocalPlayResources();
    const playing = adoptBlobUrl(handles);
    expect(handles.alive).toBe(true);

    handles.dispose();
    // 画面已经不要了，但撤销链还活着：这一份进来即被收回
    expect(handles.alive).toBe(false);
    const late = URL.createObjectURL(new Blob(['late'], { type: 'video/mp4' }));
    let revoked = false;
    const accepted = handles.adopt(() => {
      revoked = true;
      URL.revokeObjectURL(late);
    });

    expect(accepted).toBe(false);
    expect(revoked).toBe(true);
    expect(handles.live).toBe(0);
    // 销毁那一刻在账的那份也已收回，台账里不该剩任何活地址
    expect(liveBlobUrls()).toEqual([]);
    expect(liveBlobUrls()).not.toContain(playing);
  });

  it('releaseAll 之后账本还能继续用（换集不清死页面）', () => {
    const handles = createLocalPlayResources();
    const old = adoptBlobUrl(handles);
    handles.releaseAll();
    expect(liveBlobUrls()).not.toContain(old);

    const next = adoptBlobUrl(handles);
    expect(handles.live).toBe(1);
    expect(liveBlobUrls()).toEqual([next]);
    handles.dispose();
    expect(liveBlobUrls()).toEqual([]);
  });

  it('null/undefined 不入账；撤销抛错不挡住其余句柄', () => {
    const handles = createLocalPlayResources();
    expect(handles.adopt(null)).toBe(false);
    expect(handles.adopt(undefined)).toBe(false);
    expect(handles.live).toBe(0);

    const bad = URL.createObjectURL(new Blob(['a'], { type: 'video/mp4' }));
    const good = URL.createObjectURL(new Blob(['b'], { type: 'video/mp4' }));
    handles.adopt(() => {
      throw new Error('撤销炸了');
    });
    handles.adopt(() => URL.revokeObjectURL(good));
    expect(handles.live).toBe(2); // 炸掉的那条也在账上，账目不骗人
    handles.releaseAll();
    expect(handles.live).toBe(0);
    // 失败的释放不阻断下一条：good 已收回；bad 那条本身没接上撤销，手工清掉免得污染后续用例
    expect(liveBlobUrls()).toEqual([bad]);
    URL.revokeObjectURL(bad);
    expect(liveBlobUrls()).toEqual([]);
  });
});

describe('下一集预载的资源代价（D3）', () => {
  function makeOptions(overrides: Partial<PlayerLoadOptions> = {}): PlayerLoadOptions {
    const playback: PlaybackSource = {
      url: 'https://a.com/video.mp4',
      format: 'mp4',
      headers: {},
      subtitles: [],
      lineId: 'line-1',
      quality: null,
      expiresAt: null,
      isLocal: false,
    };
    return {
      mediaId: 'media-1',
      episodeId: 'ep-1',
      lineId: 'line-1',
      title: '测试影片',
      posterUrl: null,
      playback,
      startPositionSec: 0,
      totalEpisodes: 2,
      episodes: [
        { episodeId: 'ep-1', number: 1, title: '第 1 集' },
        { episodeId: 'ep-2', number: 2, title: '第 2 集' },
      ],
      preferLocal: false,
      ...overrides,
    };
  }

  /** 只装 options，不走完整 load 链路：这里核的是预载那一步发不发生 */
  function controllerWith(opts: PlayerLoadOptions): { ctl: PlayerController; resolveEpisode: () => void } {
    const resolveEpisode = vi.fn();
    const ctl = new PlayerController({ onProgress: () => {} });
    const el = document.createElement('div');
    document.body.appendChild(el);
    ctl.mount(el);
    (ctl as unknown as { options: PlayerLoadOptions }).options = {
      ...opts,
      resolveEpisode: async () => {
        resolveEpisode();
        return opts;
      },
    };
    return { ctl, resolveEpisode: resolveEpisode as never };
  }

  it('默认仍然预载下一集（CHG-21 行为不变）', () => {
    const { ctl, resolveEpisode } = controllerWith(makeOptions());
    ctl.preloadNext();
    expect(resolveEpisode).toHaveBeenCalledTimes(1);
    // 同集幂等：重复调用不再解析第二次
    ctl.preloadNext();
    expect(resolveEpisode).toHaveBeenCalledTimes(1);
  });

  it('disablePreload：一次都不装配下一集（本地 Web handle 那一支）', () => {
    const { ctl, resolveEpisode } = controllerWith(makeOptions({ disablePreload: true }));
    ctl.preloadNext();
    ctl.preloadNext();
    expect(resolveEpisode).not.toHaveBeenCalled();
  });

  it('预载装配抛错时静默清账：不留下一集状态，去重放开可再试', async () => {
    const ctl = new PlayerController({ onProgress: () => {} });
    const el = document.createElement('div');
    document.body.appendChild(el);
    ctl.mount(el);
    let calls = 0;
    (ctl as unknown as { options: PlayerLoadOptions }).options = makeOptions({
      resolveEpisode: async () => {
        calls += 1;
        throw new Error('装配失败');
      },
    });
    ctl.preloadNext();
    await Promise.resolve();
    await Promise.resolve();
    const internals = ctl as unknown as { preloadOpts?: unknown; preloadEpisodeId: string | null };
    // 曾经这里留着整份 `PlayerLoadOptions`（切集改走路由后再无人读），现在连字段都不存在
    expect(internals.preloadOpts).toBeUndefined();
    expect(internals.preloadEpisodeId).toBeNull();
    // 去重已放开：同一集还能再预载一次（失败不该把这轮的预热机会一起烧掉）
    ctl.preloadNext();
    await Promise.resolve();
    expect(calls).toBe(2);
  });
});
