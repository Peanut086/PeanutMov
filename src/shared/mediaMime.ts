/**
 * 扩展名到播放格式的映射（PL-01）。
 *
 * 本地 SAF document URI 没有扩展名可推断，起播前必须把格式显式交给 ExoPlayer；
 * 这张表只做「按名字能说什么就说什么」，拿不准落 `other`，不替文件编格式。
 */
import type { MediaFormat } from '@/types';

const MIME_BY_EXT: Record<string, string> = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  webm: 'video/webm',
  ts: 'video/mp2t',
  m3u8: 'application/vnd.apple.mpegurl',
  avi: 'video/x-msvideo',
  flv: 'video/x-flv',
  wmv: 'video/x-ms-wmv',
};

const FORMAT_BY_EXT: Record<string, MediaFormat> = {
  mp4: 'mp4',
  m4v: 'mp4',
  mov: 'mp4',
  mkv: 'other',
  webm: 'webm',
  ts: 'ts',
  m3u8: 'hls',
};

export function extensionOfName(name: string): string {
  const leaf = name.split(/[\\/]/).pop() ?? name;
  const dot = leaf.lastIndexOf('.');
  return dot > 0 ? leaf.slice(dot + 1).toLowerCase() : '';
}

export function mimeOfName(name: string): string | null {
  return MIME_BY_EXT[extensionOfName(name)] ?? null;
}

export function mediaFormatOfName(name: string): MediaFormat {
  return FORMAT_BY_EXT[extensionOfName(name)] ?? 'other';
}
