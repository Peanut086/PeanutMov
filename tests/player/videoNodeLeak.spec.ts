/**
 * 重复切集后的 DOM 视频节点观察（PL-04 验收标准第 1 条）
 *
 * 方案文档要的是「重复切集后 DOM 视频节点不增长」。销毁链的**步骤隔离**由
 * `controllerDestroyOrder.spec.ts` 管，这里只管外部可见的结果：连着换几集，
 * 页面里 `<video>` 的数量必须稳定，退出后必须归零——多出来的一台解码器在真机上
 * 就是「看到画面但不出声」那一类故障的源头。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PlaybackSource } from '@/types';
import { PlayerController } from '@/player/PlayerController';
import type { PlayerLoadOptions } from '@/player/types';

function makeSource(): PlaybackSource {
  return {
    url: 'https://a.com/video.mp4',
    format: 'mp4',
    headers: {},
    subtitles: [],
    lineId: 'line-1',
    quality: null,
    expiresAt: null,
    isLocal: false,
  };
}

function makeOptions(episodeId: string): PlayerLoadOptions {
  return {
    mediaId: 'media-1',
    episodeId,
    lineId: 'line-1',
    title: '测试影片',
    posterUrl: null,
    playback: makeSource(),
    startPositionSec: 0,
    totalEpisodes: 6,
    episodes: Array.from({ length: 6 }, (_, i) => ({
      episodeId: `episode-${i + 1}`,
      number: i + 1,
      title: `第 ${i + 1} 集`,
    })),
    preferLocal: false,
  };
}

/**
 * jsdom 不会自己派发 loadedmetadata：手动派发把这一次加载结算掉（与既有路由用例同法）。
 *
 * 必须派发在**这一轮新建**的那个 `<video>` 上——切集时上一代的节点还在文档里，
 * 对着旧节点派发只会让 `load()` 永远等不到元数据。
 */
async function settleLoad(ctl: PlayerController, episodeId: string): Promise<void> {
  const before = new Set<HTMLVideoElement>(Array.from(document.querySelectorAll('video')));
  const loadPromise = ctl.load(makeOptions(episodeId));
  let fresh: HTMLVideoElement | null = null;
  await vi.waitFor(() => {
    const candidate = Array.from(document.querySelectorAll<HTMLVideoElement>('video'))
      .find((node) => !before.has(node));
    if (!candidate) throw new Error('这一轮的 video 还没创建');
    fresh = candidate;
  });
  fresh!.dispatchEvent(new Event('loadedmetadata'));
  await loadPromise;
}

describe('重复切集不累积 <video> 节点（PL-04）', () => {
  let container: HTMLElement | null = null;

  afterEach(() => {
    container?.remove();
    container = null;
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  it('六次加载后节点数不再变化', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    const ctl = new PlayerController({ onProgress: () => {} });
    ctl.mount(container);

    const counts: number[] = [];
    for (let i = 1; i <= 6; i += 1) {
      await settleLoad(ctl, `episode-${i}`);
      counts.push(document.querySelectorAll('video').length);
    }

    // 每轮都重建引擎，节点数若随轮次上升就是上一代没摘掉
    expect(counts).toEqual([counts[0], counts[0], counts[0], counts[0], counts[0], counts[0]]);
    await ctl.destroy();
  });

  it('destroy 之后容器与文档里都不留视频节点', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    const ctl = new PlayerController({ onProgress: () => {} });
    ctl.mount(container);
    await settleLoad(ctl, 'episode-1');
    expect(document.querySelectorAll('video').length).toBeGreaterThan(0);

    await ctl.destroy();

    expect(document.querySelectorAll('video')).toHaveLength(0);
    expect(container.querySelector('video')).toBeNull();
  });

  it('重复 destroy 不会把已释放的节点再挂回来', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    const ctl = new PlayerController({ onProgress: () => {} });
    ctl.mount(container);
    await settleLoad(ctl, 'episode-1');
    await ctl.destroy();
    const afterFirst = document.querySelectorAll('video').length;

    await ctl.destroy();
    await ctl.destroy();

    expect(document.querySelectorAll('video')).toHaveLength(afterFirst);
    expect(ctl.getPlayerState()).toBe('idle');
  });
});
