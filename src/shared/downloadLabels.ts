/**
 * 下载任务状态的界面标签（UI-D-A）
 *
 * 状态中文表原先有两份出处：详情弹层写「排队中」、任务行写「等待中 / 等待网络 / 转封装中」，
 * 同一个 `queued` 在同一屏里念成两种话。合并成一张表后，`offline` 与 `remuxing` 作为修饰
 * 分支进同一个函数，`pausedBy` 负责「谁按的暂停」——汇总卡、筛选页签、组内小节、详情弹层
 * 与任务行一律从这里取词，不再各写一份（R1 一个数一个口径 / R2 一个参数一个主人）。
 */
import type { DownloadPausedBy, DownloadTask } from '@/types';

export const DOWNLOAD_STATUS_LABELS: Record<DownloadTask['status'], string> = {
  downloading: '下载中',
  queued: '等待中',
  paused: '已暂停',
  failed: '失败',
  completed: '已完成',
  canceled: '已取消',
};

/** 「已暂停」的后缀：谁按的暂停决定用户该等什么、以及它会不会自己恢复 */
export const DOWNLOAD_PAUSED_BY_LABELS: Record<DownloadPausedBy, string> = {
  user: '你手动暂停',
  network: '网络中断',
  background: '切到后台',
};

export interface DownloadStatusLabelOptions {
  /** 离线：等待与暂停统一念「等待网络」，比「等待中」说得出该做什么 */
  offline?: boolean;
  /** 转封装后处理进行中（只有 `downloading` 会被它改写） */
  remuxing?: boolean;
}

export function downloadStatusLabel(
  task: DownloadTask,
  options: DownloadStatusLabelOptions = {},
): string {
  const { offline = false, remuxing = false } = options;
  switch (task.status) {
    case 'queued':
      return offline ? '等待网络' : DOWNLOAD_STATUS_LABELS.queued;
    case 'downloading':
      return remuxing ? '转封装中' : DOWNLOAD_STATUS_LABELS.downloading;
    case 'paused': {
      if (offline) return '等待网络';
      const reason = task.pausedBy ? DOWNLOAD_PAUSED_BY_LABELS[task.pausedBy] : '';
      return reason
        ? `${DOWNLOAD_STATUS_LABELS.paused} · ${reason}`
        : DOWNLOAD_STATUS_LABELS.paused;
    }
    default:
      return DOWNLOAD_STATUS_LABELS[task.status] ?? '';
  }
}
