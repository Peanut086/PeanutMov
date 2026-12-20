/**
 * 通用展示工具（组件内复用的小函数，非业务逻辑）
 *
 * 仅做"数据 → 中文展示文案"的映射；不访问 Store/Service。
 */
import type { MediaFormat, MediaItem, MediaType } from '@/types';
import type { LibrarySortKey } from '@/types/libraryQuery';

export const MEDIA_TYPE_LABELS: Record<MediaType, string> = {
  movie: '电影',
  series: '剧集',
  anime: '动漫',
  variety: '综艺',
  other: '其它',
};

/**
 * 本地片库排序键的读法。筛选弹层的档位、库页的已选 chip、以及「同分按 X」那句说明都取这一份：
 * 同一个键在三个地方念出三个名字，用户会数出三个功能。
 */
export const LIBRARY_SORT_LABELS: Record<LibrarySortKey, string> = {
  lastScannedAt: '最近扫描',
  title: '名称',
  year: '年代',
  fileCount: '文件数',
  versionCount: '版本数',
  totalSize: '文件大小',
  addedAt: '最近添加',
  lastWatchedAt: '最近观看',
};

export const MEDIA_FORMAT_LABELS: Record<MediaFormat, string> = {
  mp4: 'MP4',
  hls: 'HLS',
  webm: 'WebM',
  ts: 'TS',
  other: '其它',
};

export function mediaTypeLabel(type: MediaType | null | undefined): string {
  return type ? MEDIA_TYPE_LABELS[type] : '未知';
}

/** 列表副标题：`2021 · 剧集`（缺年份时只显示类型） */
export function mediaSubtitle(item: Pick<MediaItem, 'year' | 'type'>): string {
  const parts: string[] = [];
  if (item.year !== null) parts.push(String(item.year));
  parts.push(mediaTypeLabel(item.type));
  return parts.join(' · ');
}

/** 体积文案：`128.4 MB` / `2.4 GB`（设计规范 §11） */
export function formatBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  if (mb < 1) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${mb.toFixed(1)} MB`;
}

/**
 * 产物体积文案：从字节起跳（`512 B` / `1.5 KB` / `3.0 MB` / `1.2 GB`），非法值 `0 B`。
 *
 * 刻意与上面的 `formatBytes` 分口径：媒体/下载体积按设计规范 §11 用 MB/GB 一把尺，而备份文件、
 * 日志文件、导入诊断是「小到你想知道到底几字节」的产物——`formatBytes` 会把 512 B 说成 1 KB。
 * 收敛前这四条各自在页面里抄了一份梯子（备份页还抄了两遍），行为只差在非法值和大数。
 */
export function formatBytesExact(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(1)} GB`;
}

/** 速度文案：`12.3 MB/s` */
export function formatSpeed(bps: number | null | undefined): string {
  if (typeof bps !== 'number' || !Number.isFinite(bps) || bps <= 0) return '0 B/s';
  const mb = bps / (1024 * 1024);
  if (mb >= 1) return `${mb.toFixed(1)} MB/s`;
  return `${Math.max(1, Math.round(bps / 1024))} KB/s`;
}

/** 0~1 → 整数百分比（不带 % 号） */
export function toPercent(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.round(Math.min(1, Math.max(0, value)) * 100);
}

/** 剩余时间估算：`2 分 30 秒` / `1 小时 5 分`；无法估算返回空串 */
export function formatEta(remainBytes: number, bps: number): string {
  if (!Number.isFinite(remainBytes) || remainBytes <= 0 || !Number.isFinite(bps) || bps <= 0) return '';
  const sec = Math.round(remainBytes / bps);
  if (sec < 60) return `${sec} 秒`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m < 60) return s > 0 ? `${m} 分 ${s} 秒` : `${m} 分`;
  const h = Math.floor(m / 60);
  return `${h} 小时 ${m % 60} 分`;
}
