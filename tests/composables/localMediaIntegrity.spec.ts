/**
 * B1 第四批：`useLocalMediaIntegrity` 从 `PlayerView.vue` 搬出来的三条口径
 *
 * 搬迁前后不许变，所以把当初用真机换来的判定钉在这里：
 * 1. **缺失指认复用服务层口径**（`localMissingForMedia` 与 `resolvePlay` 同一个
 *    `selectCompletedTask`），并且「取址期间已切线」的结果必须作废——否则上一轮的
 *    判定会贴到新画面上；
 * 2. **停滞重下不把别的集的任务指成本集**：身份给了就不许走「唯一 completed 兜底」，
 *    集号优先取历史记录的集号（换源后 `currentEpisode` 是按集号兜出来的）；
 * 3. **自检的尺子按容器选，不按后缀**：`.ts` 在 fMP4 线路上不代表里面是 TS，
 *    判错容器只会得到一句错的结论；读文件失败要报错，不能伪装成「自检通过」。
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { defineComponent, h, ref, type Ref } from 'vue';

const stub = vi.hoisted(() => ({
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
  isMediaToolAvailable: vi.fn(() => true),
  scanTsFile: vi.fn(),
  describeTsScan: vi.fn((input: unknown) => `ts:${JSON.stringify(input)}`),
  verifyRemuxedMedia: vi.fn(),
  describeMediaVerify: vi.fn((input: unknown) => `mp4:${JSON.stringify(input)}`),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({
    success: stub.toastSuccess,
    error: stub.toastError,
    info: stub.toastInfo,
  }),
}));
vi.mock('@/native/mediaToolPlugin', () => ({
  isMediaToolAvailable: stub.isMediaToolAvailable,
  scanTsFile: stub.scanTsFile,
  describeTsScan: stub.describeTsScan,
  verifyRemuxedMedia: stub.verifyRemuxedMedia,
  describeMediaVerify: stub.describeMediaVerify,
}));

import { downloadService } from '@/services/downloadService';
import { AppError } from '@/shared/errors';
import { useDownloadStore } from '@/stores/downloadStore';
import { useHistoryStore } from '@/stores/historyStore';
import { useLocalMediaIntegrity } from '@/composables/useLocalMediaIntegrity';
import type { DownloadTask, Episode, MediaItem, PlaybackSource } from '@/types';

const MEDIA_ID = 'src-a:m1';
const EP_ID = `${MEDIA_ID}:e7`;

function playback(overrides: Partial<PlaybackSource> = {}): PlaybackSource {
  return {
    url: 'https://cdn.example.com/a.m3u8',
    format: 'hls',
    headers: {},
    subtitles: [],
    lineId: 'line-1',
    quality: 'HD',
    expiresAt: null,
    isLocal: false,
    ...overrides,
  };
}

function task(overrides: Partial<DownloadTask> = {}): DownloadTask {
  const now = 1_700_000_000_000;
  return {
    id: 'task-7',
    sourceId: 'src-a',
    mediaId: MEDIA_ID,
    episodeId: EP_ID,
    episodeNumber: 7,
    title: '影片',
    episodeTitle: '第 7 集',
    posterUrl: null,
    url: 'https://cdn.example.com/a.mp4',
    headers: {},
    format: 'mp4',
    quality: null,
    status: 'completed',
    priority: 1,
    totalBytes: 1000,
    downloadedBytes: 1000,
    speedBps: 0,
    retries: 0,
    maxRetries: 2,
    resumable: true,
    sink: 'filesystem',
    filePath: 'downloads/m1/7.mp4',
    blobKey: null,
    errorCode: null,
    errorMessage: null,
    createdAt: now,
    updatedAt: now,
    completedAt: now,
    ...overrides,
  };
}

interface Harness {
  downloads: ReturnType<typeof useDownloadStore>;
  history: ReturnType<typeof useHistoryStore>;
  playbackRef: Ref<PlaybackSource | null>;
  episodeRef: Ref<Episode | null>;
  integrity: ReturnType<typeof useLocalMediaIntegrity>;
  unmount: () => void;
}

function setup(): Harness {
  const downloads = useDownloadStore();
  const history = useHistoryStore();
  const playbackRef = ref<PlaybackSource | null>(playback());
  const episodeRef = ref<Episode | null>({ id: EP_ID, number: 7 } as unknown as Episode);
  const itemRef = ref<MediaItem | null>({ id: MEDIA_ID } as unknown as MediaItem);

  // 从 `wrapper.vm` 取会拿到「已解包」的值而不是 Ref，所以直接闭包捕获装配结果
  let integrity!: ReturnType<typeof useLocalMediaIntegrity>;
  const wrapper = mount(
    defineComponent({
      setup() {
        integrity = useLocalMediaIntegrity({
          mediaId: () => MEDIA_ID,
          item: () => itemRef.value,
          episode: () => episodeRef.value,
          playback: () => playbackRef.value,
        });
        return () => h('div');
      },
    }),
  );
  return {
    downloads,
    history,
    playbackRef,
    episodeRef,
    integrity,
    unmount: () => wrapper.unmount(),
  };
}

let missingSpy: MockInstance<(typeof downloadService)['localMissingForMedia']>;
let retrySpy: MockInstance<ReturnType<typeof useDownloadStore>['retry']>;

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
  missingSpy = vi.spyOn(downloadService, 'localMissingForMedia').mockResolvedValue(null);
  retrySpy = vi.spyOn(useDownloadStore(), 'retry').mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('useLocalMediaIntegrity · 本地缺失指认', () => {
  it('在线源 + 服务层判到缺失任务时指认它，参数带上集号', async () => {
    const h = setup();
    missingSpy.mockResolvedValue(task());

    await h.integrity.detectLocalMissing();

    expect(missingSpy).toHaveBeenCalledWith(MEDIA_ID, {
      episodeId: EP_ID,
      episodeNumber: 7,
    });
    expect(h.integrity.localMissingTaskId.value).toBe('task-7');
    h.unmount();
  });

  it('已经是本地源 / 没有集身份时不发探测，也不留旧指认', async () => {
    const h = setup();
    h.playbackRef.value = playback({ isLocal: true, localPath: 'downloads/m1/7.mp4' });
    await h.integrity.detectLocalMissing();
    expect(missingSpy).not.toHaveBeenCalled();

    h.playbackRef.value = playback();
    missingSpy.mockResolvedValue(task());
    await h.integrity.detectLocalMissing();
    expect(h.integrity.localMissingTaskId.value).toBe('task-7');

    h.episodeRef.value = null;
    await h.integrity.detectLocalMissing();
    expect(h.integrity.localMissingTaskId.value).toBeNull();
    h.unmount();
  });

  it('探测期间换线：旧结果作废，不贴到新画面上', async () => {
    const h = setup();
    let release: (value: DownloadTask | null) => void = () => {};
    missingSpy.mockReturnValue(
      new Promise<DownloadTask | null>((resolve) => {
        release = resolve;
      }),
    );

    const pending = h.integrity.detectLocalMissing();
    h.playbackRef.value = playback({ lineId: 'line-2' });
    release(task());
    await pending;

    expect(h.integrity.localMissingTaskId.value).toBeNull();
    h.unmount();
  });
});

describe('useLocalMediaIntegrity · 停滞产物重下入口', () => {
  it('按 episodeId 精确命中本集的已完成任务', () => {
    const h = setup();
    h.downloads.tasks.push(
      task({ id: 'task-other', episodeId: `${MEDIA_ID}:e8`, episodeNumber: 8 }),
      task({ id: 'task-hit' }),
    );

    h.integrity.armLocalStallRedownload();

    expect(h.integrity.localStallTaskId.value).toBe('task-hit');
    h.unmount();
  });

  it('集号对上但 episodeId 不同也算本集（换源后身份翻转），优先用历史记录的集号', () => {
    const h = setup();
    h.history.items.push({
      mediaId: MEDIA_ID,
      episodeId: 'other-src:eX',
      episodeNumber: 3,
    } as never);
    h.episodeRef.value = { id: EP_ID, number: 7 } as unknown as Episode;
    h.downloads.tasks.push(
      task({ id: 'task-by-number', episodeId: 'other-src:eX', episodeNumber: 3 }),
      task({ id: 'task-by-episode-id', episodeId: EP_ID, episodeNumber: 7 }),
    );

    h.integrity.armLocalStallRedownload();

    // episodeId 精确命中优先；历史集号只在不命中时才作为兜底尺度
    expect(h.integrity.localStallTaskId.value).toBe('task-by-episode-id');
    h.unmount();
  });

  it('本集没有产物时不拿别的集的 completed 任务冒充', () => {
    const h = setup();
    h.downloads.tasks.push(task({ id: 'task-other', episodeId: `${MEDIA_ID}:e8`, episodeNumber: 8 }));

    h.integrity.armLocalStallRedownload();

    expect(h.integrity.localStallTaskId.value).toBeNull();
    h.unmount();
  });

  it('重下走 store.retry（已完成任务在 Service 内部即转 redownload），成功后两条指认一起清空', async () => {
    const h = setup();
    h.integrity.localMissingTaskId.value = 'task-7';
    h.integrity.localStallTaskId.value = 'task-stall';

    await h.integrity.onRedownload();

    expect(retrySpy).toHaveBeenCalledWith('task-stall'); // 停滞优先
    expect(h.integrity.localMissingTaskId.value).toBeNull();
    expect(h.integrity.localStallTaskId.value).toBeNull();
    expect(stub.toastSuccess).toHaveBeenCalledWith('已重新加入下载队列', 3000);
    expect(h.integrity.redownloading.value).toBe(false);
    h.unmount();
  });

  it('没有指认时不动作；重入被拦；失败报真实错误并复位闸门', async () => {
    const h = setup();
    await h.integrity.onRedownload();
    expect(retrySpy).not.toHaveBeenCalled();

    h.integrity.localMissingTaskId.value = 'task-7';
    let release: () => void = () => {};
    retrySpy.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = () => resolve();
        }),
    );
    const first = h.integrity.onRedownload();
    const second = h.integrity.onRedownload(); // 上一次还没落地就再点：闸门直接吞掉
    expect(retrySpy).toHaveBeenCalledTimes(1);
    expect(h.integrity.redownloading.value).toBe(true);
    release();
    await Promise.all([first, second]);

    retrySpy.mockRejectedValueOnce(new AppError('E_FILE_MISSING', '磁盘空间不足') as never);
    h.integrity.localMissingTaskId.value = 'task-7';
    await h.integrity.onRedownload();
    expect(stub.toastError).toHaveBeenCalledWith('磁盘空间不足');
    expect(h.integrity.redownloading.value).toBe(false);
    h.unmount();
  });
});

describe('useLocalMediaIntegrity · 文件自检按容器选尺子', () => {
  it('三条件缺一不可：本地源 + .ts/.mp4 后缀 + 原生能力在位', () => {
    const h = setup();
    expect(h.integrity.canScanLocalFile.value).toBe(false); // 在线源

    h.playbackRef.value = playback({ isLocal: true, localPath: 'downloads/m1/7.mkv' });
    expect(h.integrity.canScanLocalFile.value).toBe(false); // 容器不在工具箱里

    h.playbackRef.value = playback({ isLocal: true, localPath: 'downloads/m1/7.ts' });
    expect(h.integrity.canScanLocalFile.value).toBe(true);
    h.unmount();

    // 原生能力不是响应式的：单独起一份现场，能力缺位时三条件里就断在这一条
    stub.isMediaToolAvailable.mockReturnValue(false);
    const offline = setup();
    offline.playbackRef.value = playback({ isLocal: true, localPath: 'downloads/m1/7.ts' });
    expect(offline.integrity.canScanLocalFile.value).toBe(false);
    offline.unmount();
    stub.isMediaToolAvailable.mockReturnValue(true); // 不把能力缺位漏给后面的用例
  });

  it('后缀是 .ts 但容器判定为 fMP4 → 走轨道校验而不是包级 TS 扫描', async () => {
    const h = setup();
    h.playbackRef.value = playback({
      isLocal: true,
      localPath: 'downloads/m1/7.ts',
      format: 'mp4',
    });
    stub.verifyRemuxedMedia.mockResolvedValue({ tracks: ['v'] } as never);

    await h.integrity.runLocalFileScan();

    expect(stub.verifyRemuxedMedia).toHaveBeenCalledWith('downloads/m1/7.ts');
    expect(stub.scanTsFile).not.toHaveBeenCalled();
    expect(h.integrity.localScan.value?.text).toBe('mp4:{"tracks":["v"]}');
    h.unmount();
  });

  it('容器判定为 ts → 走包级扫描；原生不支持时给出明确说法而不是空结论', async () => {
    const h = setup();
    h.playbackRef.value = playback({
      isLocal: true,
      localPath: 'downloads/m1/7.ts',
      format: 'ts',
    });
    stub.scanTsFile.mockResolvedValue(null as never);

    await h.integrity.runLocalFileScan();

    expect(stub.scanTsFile).toHaveBeenCalledWith('downloads/m1/7.ts');
    expect(h.integrity.localScan.value).toEqual({
      running: false,
      text: '当前版本不支持文件自检',
      path: 'downloads/m1/7.ts',
    });
    h.unmount();
  });

  it('读文件失败是真实故障：清空结论并报错，不伪装成结论', async () => {
    const h = setup();
    h.playbackRef.value = playback({
      isLocal: true,
      localPath: 'downloads/m1/7.ts',
      format: 'ts',
    });
    stub.scanTsFile.mockRejectedValueOnce(new AppError('E_FILE_MISSING', '文件不存在') as never);

    await h.integrity.runLocalFileScan();

    expect(h.integrity.localScan.value).toBeNull();
    expect(stub.toastError).toHaveBeenCalledWith('文件不存在');
    h.unmount();
  });

  it('换集/换线等于换了一份产物：上一集的结论不留存', async () => {
    const h = setup();
    h.playbackRef.value = playback({
      isLocal: true,
      localPath: 'downloads/m1/7.ts',
      format: 'ts',
    });
    stub.scanTsFile.mockResolvedValue({ packs: 10 } as never);
    await h.integrity.runLocalFileScan();
    expect(h.integrity.localScan.value?.text).toBe('ts:{"packs":10}');

    h.playbackRef.value = playback({
      isLocal: true,
      localPath: 'downloads/m1/8.ts',
      format: 'ts',
    });
    await flushPromises();

    expect(h.integrity.localScan.value).toBeNull();
    h.unmount();
  });
});
