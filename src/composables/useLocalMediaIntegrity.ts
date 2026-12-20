/**
 * B1 第四批：本地产物完整性（缺失指认 / 停滞重下 / 文件自检）。
 *
 * 从 `PlayerView.vue` 搬出来的动机：这三件事共用同一个判断——「这一集的本地产物到底能不能用」，
 * 却都不参与起播状态机。改一句提示文案或给自检换一把尺子，不该每次都要在 3,300 行的 setup
 * 里翻位置。
 *
 * 两条判定口径原样保留，它们是实测换来的：
 * - 缺失指认直接复用服务层的 `localMissingForMedia`，它与 `resolvePlay` 用同一个匹配口径
 *   （`selectCompletedTask`）；页面里再抄一份「唯一完成任务兜底」会把别的集误指认为本集。
 * - 自检工具按**判定出来的容器**选，不按后缀：`.ts` 这个名字在传输期与容器无关
 *   （fMP4 线路的合并产物也叫 `.ts`），拿包级 TS 扫描去查一份 fMP4 只会得到错的结论。
 */
import { computed, ref, watch, type ComputedRef, type Ref } from 'vue';

import type { Episode, MediaItem, PlaybackSource } from '@/types';
import { toErrorShape } from '@/shared/errors';
import { useDownloadStore } from '@/stores/downloadStore';
import { useHistoryStore } from '@/stores/historyStore';
import { useToast } from '@/composables/useToast';
import { downloadService, selectCompletedTask } from '@/services/downloadService';
import {
  describeMediaVerify,
  describeTsScan,
  isMediaToolAvailable,
  scanTsFile,
  verifyRemuxedMedia,
} from '@/native/mediaToolPlugin';

/** 自检结论的呈现形态：`running` 期间 `text` 是空的，模板据此分开渲染进度与结论 */
export interface LocalFileScanState {
  running: boolean;
  text: string;
  path: string;
}

export interface LocalMediaIntegrityOptions {
  mediaId: () => string | null;
  item: () => MediaItem | null;
  /** 当前集（含换源后按集号兜出来的那一集） */
  episode: () => Episode | null;
  /** 当前播放源：`isLocal` 决定「是不是本机产物」，`format` 决定自检用哪把尺子 */
  playback: () => PlaybackSource | null;
}

export interface LocalMediaIntegrity {
  /**
   * 「本地文件不可用」任务（AC-78 / REV-23）。
   *
   * `resolvePlay` 优先本地播放；若该集已有 `completed` 任务但解析结果仍是网络源，
   * 说明本地文件/Blob 已丢失（服务层同时发出 `local:missing` 事件弹全局 Toast）。
   * 这里记下 taskId，在页面上常驻一条提示条并给出「重新下载」按钮。
   */
  localMissingTaskId: Ref<string | null>;
  /** 时间轴异常（`E_LOCAL_STALL`）的本地产物任务 */
  localStallTaskId: Ref<string | null>;
  redownloading: Ref<boolean>;
  localScan: Ref<LocalFileScanState | null>;
  canScanLocalFile: ComputedRef<boolean>;
  localScanIsTs: ComputedRef<boolean>;
  detectLocalMissing: () => Promise<void>;
  armLocalStallRedownload: () => void;
  onRedownload: () => Promise<void>;
  runLocalFileScan: () => Promise<void>;
}

export function useLocalMediaIntegrity(
  options: LocalMediaIntegrityOptions,
): LocalMediaIntegrity {
  const history = useHistoryStore();
  const downloads = useDownloadStore();
  const toast = useToast();

  const localMissingTaskId = ref<string | null>(null);
  /**
   * P0-2：离线文件时间轴异常（`E_LOCAL_STALL`）的任务。
   *
   * 文件在、能打开、能出首帧，但位置永远不动——这类产物重试/换线都救不回来，
   * 页面上唯一有意义的出口是重新下载（重下会走新的转封装 + 自检链路）。
   */
  const localStallTaskId = ref<string | null>(null);
  const redownloading = ref(false);

  async function detectLocalMissing(): Promise<void> {
    const it = options.item();
    const ep = options.episode();
    const playback = options.playback();
    if (!it || !ep || !playback || playback.isLocal) {
      localMissingTaskId.value = null;
      return;
    }
    const missing = await downloadService.localMissingForMedia(it.id, {
      episodeId: ep.id,
      episodeNumber: ep.number,
    });
    if (options.playback() !== playback) return; // 期间已切集/切线，结果作废
    localMissingTaskId.value = missing?.id ?? null;
  }

  /**
   * P0-2：把停滞的本地产物指回它自己的下载任务（与 `tryPlayLocalFirst` 同一匹配口径）。
   *
   * 只认"已完成"任务：暂停中/失败的任务不该出现在"重新下载"入口里。
   */
  function armLocalStallRedownload(): void {
    const ep = options.episode();
    if (!ep) {
      localStallTaskId.value = null;
      return;
    }
    const record = history.items.find(
      (r) => r.mediaId === options.mediaId() && r.episodeId === ep.id,
    );
    const completed = downloads.tasks.filter(
      (t) => t.mediaId === options.mediaId() && t.status === 'completed',
    );
    const task = selectCompletedTask(completed, {
      episodeId: ep.id,
      episodeNumber: record?.episodeNumber ?? ep.number,
    });
    localStallTaskId.value = task?.id ?? null;
  }

  /**
   * 重新下载（AC-78②）。
   *
   * 不直接 import `@/services/downloadService`（不在 UI 白名单），
   * 走白名单内的 `downloadStore.retry()`——已完成任务在 Service 内部即转入
   * `redownload()`（复用原记录：清空 blobKey/filePath、进度归零、重新入队）。
   */
  async function onRedownload(): Promise<void> {
    const id = localStallTaskId.value ?? localMissingTaskId.value;
    if (!id || redownloading.value) return;
    redownloading.value = true;
    try {
      await downloads.retry(id);
      // 任务已回到 queued（blobKey=null），提示条随状态变化消失
      localMissingTaskId.value = null;
      localStallTaskId.value = null;
      toast.success('已重新加入下载队列', 3000);
    } catch (e) {
      toast.error(toErrorShape(e).message);
    } finally {
      redownloading.value = false;
    }
  }

  /**
   * FIX-PLAY-C3：本地播放「文件自检」——按容器分工具诊断本机产物。
   *
   * 入口放在播放页「更多」菜单而不是下载列表：已完成任务点卡片是直接起播，
   * 详情弹层根本到不了；而怀疑文件坏掉的人本来就站在播放页里。
   *
   * P2-2：转封装交付的 `.mp4` 也进来——它要的正是轨道/时长/定位这三项，
   * 拿包级 TS 扫描去查它只会得到一句错的结论。
   */
  const localScan = ref<LocalFileScanState | null>(null);
  const canScanLocalFile = computed(() => {
    const pb = options.playback();
    return Boolean(
      pb?.isLocal && /\.(ts|mp4)$/i.test(pb.localPath ?? '') && isMediaToolAvailable(),
    );
  });
  /** 容器决定用哪把尺子：`.ts` 这个后缀在 fMP4 线路上不代表里面是 TS */
  const localScanIsTs = computed(() => options.playback()?.format === 'ts');

  async function runLocalFileScan(): Promise<void> {
    const playback = options.playback();
    const path = playback?.localPath;
    if (!path || localScan.value?.running) return;
    localScan.value = { running: true, text: '', path };
    try {
      if (!localScanIsTs.value) {
        const verdict = await verifyRemuxedMedia(path);
        localScan.value = {
          running: false,
          text: verdict ? describeMediaVerify(verdict) : '当前版本不支持文件自检',
          path,
        };
        return;
      }
      const result = await scanTsFile(path);
      localScan.value = {
        running: false,
        text: result ? describeTsScan(result) : '当前版本不支持文件自检',
        path,
      };
    } catch (e) {
      // 读文件/路径类失败是真实故障，不能伪装成结论
      localScan.value = null;
      toast.error(toErrorShape(e).message || '文件自检失败');
    }
  }

  // 换集/换线路等于换了一份产物：上一集的自检结论对新画面没有意义
  watch(
    () => options.playback(),
    () => {
      localScan.value = null;
    },
  );

  return {
    localMissingTaskId,
    localStallTaskId,
    redownloading,
    localScan,
    canScanLocalFile,
    localScanIsTs,
    detectLocalMissing,
    armLocalStallRedownload,
    onRedownload,
    runLocalFileScan,
  };
}
