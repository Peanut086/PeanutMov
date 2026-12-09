/**
 * 自定义投屏插件 `CastShare` 的 JS 代理（技术方案 10.4）
 *
 * Android 端由 PKG-A 实现 `CastSharePlugin.java`（FileProvider + ACTION_SEND）。
 * Web / 插件缺失时，`registerPlugin` 会返回一个"调用即抛错"的代理，
 * 本模块把错误转换为 `{ started:false, reason }`，调用方无需 try/catch。
 */
import { registerPlugin } from '@capacitor/core';

import { logger } from '@/shared/logger';
import { isNative } from '@/shared/platform';

export interface ShareFileOptions {
  /** 应用私有目录相对路径，如 `downloads/{mediaId}/{episodeId}.mp4` */
  path: string;
  mime: string;
  title: string;
  /** 可选文本（分享附带文案） */
  text?: string;
}

export interface ShareUrlOptions {
  url: string;
  title: string;
  mime?: string;
}

export interface CastSharePlugin {
  shareFile(options: ShareFileOptions): Promise<{ started: boolean }>;
  shareUrl(options: ShareUrlOptions): Promise<{ started: boolean }>;
  /** 用系统 ACTION_VIEW 打开任意 scheme（磁力链接交给外部下载器） */
  openExternal(options: { url: string }): Promise<{ started: boolean }>;
  isSupported(): Promise<{ supported: boolean }>;
}

export const CastShare = registerPlugin<CastSharePlugin>('CastShare');

/**
 * 系统投屏/分享通道是否可用（MX-01：这条判定只有此处一个出处）。
 *
 * Web 直接 false，不等桥抛 `not implemented` 再捕获：AC-82/AC-84 的产品口径是「浏览器里的
 * `navigator.share` 不等于系统投屏」。规则放在探针里，服务层（`castService` / 明信片 /
 * 影票）就不必各自再判一次平台——那正是「把容器当成能力」的第二套真相。
 */
export async function isCastShareAvailable(): Promise<boolean> {
  if (!isNative()) return false;
  try {
    const result = await CastShare.isSupported();
    return result.supported === true;
  } catch (e) {
    logger.debug('CastShare 插件不可用', e);
    return false;
  }
}

/** 分享本地文件；失败抛出（调用方 castService 负责转成 CastResult） */
export async function shareFile(options: ShareFileOptions): Promise<boolean> {
  const result = await CastShare.shareFile(options);
  return result.started !== false;
}

/** 分享远程链接 */
export async function shareUrl(options: ShareUrlOptions): Promise<boolean> {
  const result = await CastShare.shareUrl(options);
  return result.started !== false;
}

/**
 * 用系统 Intent 打开任意 scheme（P1-4：磁力链接 → 外部下载器/播放器）。
 * 调用方（castService）负责把异常转成 CastResult，这里保持「成功即 true」。
 */
export async function openExternal(url: string): Promise<boolean> {
  const result = await CastShare.openExternal({ url });
  return result.started !== false;
}
