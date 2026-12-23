/**
 * F08 客厅投屏插件 `Dlna` 的 JS 代理。
 *
 * 原生侧（`android/app/src/main/java/com/qoder/cinema/DlnaPlugin.java`）做三件事：
 * SSDP 发现、AVTransport 控制、以及手机侧的局域网只读媒体服务。本模块只做**桥面转换**：
 * 把「插件不存在 / 桥抛错」变成结果对象，调用方（`dlnaService`）不需要 try/catch。
 *
 * 一条纪律：这里的任何返回值都**不进日志**。设备 `controlUrl`、LAN token URL、上游播放地址
 * 都是能直接放到别人电视上的东西，一旦进了日志就跟着备份与反馈走。日志由服务层只记状态与计数。
 */
import { registerPlugin } from '@capacitor/core';

import { isNative } from '@/shared/platform';

export interface DlnaDevice {
  udn: string;
  name: string;
  controlUrl: string;
  rcControlUrl: string;
  hostLabel: string;
}

export type DlnaAction = 'SetAVTransportURI' | 'Play' | 'Pause' | 'Stop' | 'Seek';

export interface DlnaOpenFileRequest {
  kind: 'file';
  /** 相对应用私有目录的路径（下载产物即此形态），或该目录下的绝对路径 */
  path: string;
  mime?: string;
}

export interface DlnaOpenUpstreamRequest {
  kind: 'upstream';
  url: string;
  headers?: Record<string, string>;
  mime?: string;
}

export type DlnaOpenRequest = DlnaOpenFileRequest | DlnaOpenUpstreamRequest;

export interface DlnaOpenResult {
  url?: string;
  token?: string;
  port?: number;
  error?: string;
}

export interface DlnaControlResult {
  ok: boolean;
  status: number;
  error?: string;
}

export interface DlnaPositionResult {
  state: string;
  relTimeSec: number;
  durationSec: number;
  error?: string;
}

export interface DlnaDiscoverResult {
  devices: DlnaDevice[];
  notice?: string;
  error?: string;
}

interface RawDlnaPlugin {
  isSupported(): Promise<{ supported: boolean }>;
  discover(options: { timeoutMs: number }): Promise<{ devices?: DlnaDevice[]; notice?: string }>;
  stopDiscover(): Promise<Record<string, never>>;
  openMedia(options: DlnaOpenRequest): Promise<{ url: string; token: string; port: number }>;
  revoke(options: { token: string }): Promise<{ revoked?: boolean }>;
  closeSession(): Promise<Record<string, never>>;
  control(options: {
    controlUrl: string;
    action: DlnaAction;
    uri?: string;
    metadata?: string;
    title?: string;
    durationSec?: number;
    unit?: string;
    target?: string;
  }): Promise<DlnaControlResult>;
  position(options: { controlUrl: string }): Promise<DlnaPositionResult>;
  transportState(options: { controlUrl: string }): Promise<{ state: string; error?: string }>;
  lanAddress(): Promise<{ address?: string }>;
}

const Dlna = registerPlugin<RawDlnaPlugin>('Dlna');

/**
 * DLNA 投屏是否可用（本仓库唯一出处，与系统分享 `isCastShareAvailable` 互不覆盖）。
 *
 * Web 直接 false：浏览器既不能发组播也听不到 SSDP 回包，`window` 上没有等价能力，
 * 把「网页能放视频」当成「能投电视」是第二类容器误判（同 REV-08 口径）。
 */
export async function isDlnaAvailable(): Promise<boolean> {
  if (!isNative()) return false;
  try {
    const result = await Dlna.isSupported();
    return result.supported === true;
  } catch {
    return false;
  }
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e ?? '未知错误');
}

export async function discover(timeoutMs = 3000): Promise<DlnaDiscoverResult> {
  try {
    const result = await Dlna.discover({ timeoutMs });
    return { devices: result.devices ?? [], notice: result.notice };
  } catch (e) {
    return { devices: [], error: messageOf(e) };
  }
}

export async function stopDiscover(): Promise<void> {
  try {
    await Dlna.stopDiscover();
  } catch {
    // 停不掉也无妨：原生侧的发现循环有自身超时
  }
}

/** 登记一次投屏内容，换回电视可达的局域网地址；失败以 `error` 返回 */
export async function openMedia(request: DlnaOpenRequest): Promise<DlnaOpenResult> {
  try {
    return await Dlna.openMedia(request);
  } catch (e) {
    return { error: messageOf(e) };
  }
}

export async function revoke(token: string): Promise<boolean> {
  try {
    const result = await Dlna.revoke({ token });
    return result.revoked === true;
  } catch {
    return false;
  }
}

export async function closeSession(): Promise<void> {
  try {
    await Dlna.closeSession();
  } catch {
    // 关不掉只能等原生随页面销毁回收
  }
}

export async function control(options: {
  controlUrl: string;
  action: DlnaAction;
  uri?: string;
  title?: string;
  durationSec?: number;
  unit?: string;
  target?: string;
}): Promise<DlnaControlResult> {
  try {
    return await Dlna.control(options);
  } catch (e) {
    return { ok: false, status: 0, error: messageOf(e) };
  }
}

export async function position(controlUrl: string): Promise<DlnaPositionResult> {
  try {
    return await Dlna.position({ controlUrl });
  } catch (e) {
    return { state: 'unknown', relTimeSec: 0, durationSec: 0, error: messageOf(e) };
  }
}

export async function transportState(controlUrl: string): Promise<DlnaPositionResult> {
  try {
    const result = await Dlna.transportState({ controlUrl });
    return { state: result.state ?? 'unknown', relTimeSec: 0, durationSec: 0, error: result.error };
  } catch (e) {
    return { state: 'unknown', relTimeSec: 0, durationSec: 0, error: messageOf(e) };
  }
}

export async function lanAddress(): Promise<string | null> {
  try {
    const result = await Dlna.lanAddress();
    return result.address ?? null;
  } catch {
    return null;
  }
}
