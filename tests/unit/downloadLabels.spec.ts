import { describe, expect, it } from 'vitest';

import type { DownloadPausedBy, DownloadTask } from '@/types';

import {
  DOWNLOAD_PAUSED_BY_LABELS,
  DOWNLOAD_STATUS_LABELS,
  downloadStatusLabel,
} from '@/shared/downloadLabels';

function task(overrides: Partial<DownloadTask> = {}): DownloadTask {
  return { status: 'completed', ...overrides } as unknown as DownloadTask;
}

describe('downloadStatusLabel · 状态中文表单源（UI-D-A）', () => {
  it('六个状态各有一词，排队念「等待中」而不是「排队中」', () => {
    expect(DOWNLOAD_STATUS_LABELS).toMatchObject({
      downloading: '下载中',
      queued: '等待中',
      paused: '已暂停',
      failed: '失败',
      completed: '已完成',
      canceled: '已取消',
    });
    expect(downloadStatusLabel(task({ status: 'queued' }))).toBe('等待中');
  });

  it('离线分支：等待中与已暂停统一念「等待网络」', () => {
    const offline = { offline: true };
    expect(downloadStatusLabel(task({ status: 'queued' }), offline)).toBe('等待网络');
    expect(downloadStatusLabel(task({ status: 'paused' }), offline)).toBe('等待网络');
    // 离线不改写已在跑与已落地的状态
    expect(downloadStatusLabel(task({ status: 'downloading' }), offline)).toBe('下载中');
    expect(downloadStatusLabel(task({ status: 'completed' }), offline)).toBe('已完成');
  });

  it('转封装分支只改写「下载中」', () => {
    expect(downloadStatusLabel(task({ status: 'downloading' }), { remuxing: true })).toBe('转封装中');
    expect(downloadStatusLabel(task({ status: 'queued' }), { remuxing: true })).toBe('等待中');
  });

  it('暂停要说得出谁按的（R4），老任务无 pausedBy 时不留空后缀', () => {
    (Object.keys(DOWNLOAD_PAUSED_BY_LABELS) as DownloadPausedBy[]).forEach((reason) => {
      expect(downloadStatusLabel(task({ status: 'paused', pausedBy: reason }))).toBe(
        `已暂停 · ${DOWNLOAD_PAUSED_BY_LABELS[reason]}`,
      );
    });
    expect(downloadStatusLabel(task({ status: 'paused' }))).toBe('已暂停');
    expect(downloadStatusLabel(task({ status: 'paused', pausedBy: 'user' }), { offline: true })).toBe('等待网络');
  });

  it('未知状态原样回显，不念成空串', () => {
    expect(downloadStatusLabel(task({ status: 'future-state' as DownloadTask['status'] }))).toBe('');
  });
});
