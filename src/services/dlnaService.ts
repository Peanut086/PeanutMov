/**
 * F08 客厅投屏服务：把「这一次观看」推到局域网里的 DLNA 渲染器，并在投出之后继续接管。
 *
 * 与 `castService`（系统 Intent 分享）的关系是并列而非替代：那条把内容交给别的 App，
 * 这一条把手机变成控制器。两条通道的能力判定各自一个出处（`isCastShareAvailable` /
 * `isDlnaAvailable`），界面按各自的结果决定禁用哪一项，互不覆写（MX-01）。
 *
 * 三条硬口径，代码里都有对应位置：
 * 1. **交出去的只有三种东西**：本机下载产物、可直连的远端地址、需要带头中转的上游地址。
 *    前两者由原生决定，第三者只在「源站要求带请求头」时才走手机中转（`chooseDelivery`）。
 * 2. **本机中转的分片流不投**：电视够不着 `127.0.0.1`，清单里的分片地址是回环的，
 *    硬投只会得到一个能连上却放不出的电视——所以直接拒绝，并说明换线路或先下载。
 * 3. **会话只活在这一页**：token、局域网地址、上游地址都不落库、不进备份、不进日志
 *    （日志只记模式、计数与设备的 `hostLabel`，那是界面本来就显示给用户的那一段）。
 *    停止投屏、退出播放页、组件卸载都会收口。
 */
import {
  closeSession as bridgeCloseSession,
  control as bridgeControl,
  discover as bridgeDiscover,
  isDlnaAvailable,
  openMedia as bridgeOpenMedia,
  position as bridgePosition,
  revoke as bridgeRevoke,
  stopDiscover,
  type DlnaAction,
  type DlnaDevice,
  type DlnaPositionResult,
} from '@/native/dlnaPlugin';
import { needsHeaderProxy } from '@/native/localProxy';
import { logger } from '@/shared/logger';
import type { PlaybackSource } from '@/types';

export type CastMode = 'file' | 'direct' | 'upstream';

export type CastRefusal =
  | 'no-playback'
  | 'blob-source'
  | 'content-source'
  | 'local-loop-hls'
  | 'no-url'
  | 'no-device'
  | 'bridge-failed';

export interface Delivery {
  mode: CastMode;
  /** file → 相对私有目录的产物路径；direct → 可直连地址；upstream → 需带头中转的上游地址 */
  target: string;
  headers?: Record<string, string>;
  mime?: string;
}

export interface CastSession {
  device: DlnaDevice;
  mode: CastMode;
  /** 电视实际拿到的地址：直连时是源地址，中转时是带 token 的局域网地址 */
  uri: string;
  /** 只有走局域网服务时才有；随会话结束作废 */
  token: string | null;
  title: string;
  durationSec: number;
  startedAt: number;
}

export type CastStartResult =
  | { ok: true; mode: CastMode }
  | { ok: false; reason: CastRefusal; message: string };

export interface CastInput {
  device: DlnaDevice;
  playback: PlaybackSource | null;
  title: string;
  durationSec?: number;
}

export interface DlnaServiceDeps {
  isSupported(): Promise<boolean>;
  discover(timeoutMs: number): Promise<{ devices: DlnaDevice[]; notice?: string; error?: string }>;
  stopDiscover(): Promise<void>;
  openMedia(request: {
    kind: 'file' | 'upstream';
    path?: string;
    url?: string;
    headers?: Record<string, string>;
    mime?: string;
  }): Promise<{ url?: string; token?: string; error?: string }>;
  revoke(token: string): Promise<boolean>;
  closeSession(): Promise<void>;
  control(options: {
    controlUrl: string;
    action: DlnaAction;
    uri?: string;
    title?: string;
    durationSec?: number;
    unit?: string;
    target?: string;
  }): Promise<{ ok: boolean; status: number; error?: string }>;
  position(controlUrl: string): Promise<DlnaPositionResult>;
  now(): number;
}

const DEFAULT_DEPS: DlnaServiceDeps = {
  isSupported: isDlnaAvailable,
  discover: bridgeDiscover,
  stopDiscover,
  openMedia: bridgeOpenMedia,
  revoke: bridgeRevoke,
  closeSession: bridgeCloseSession,
  control: bridgeControl,
  position: bridgePosition,
  now: () => Date.now(),
};

/** 拒绝文案：只说「为什么投不了 + 下一步做什么」，不复述地址 */
export const CAST_REFUSAL_TEXT: Record<CastRefusal, string> = {
  'no-playback': '还没有可投的内容，先等这一集解析出线路',
  'blob-source': '这一集用的是内存里的临时流，投不出去；改投已下载的成品或换一条线路',
  'content-source': '这个存储位置的产物暂时不能投屏，改用默认存储下载后可投',
  'local-loop-hls': '这条线路要经手机本机中转且是分片流，电视接不上；换一条直连线路，或先下载再投',
  'no-url': '这条线路没有可用地址，换一条线路再试',
  'no-device': '还没选中电视',
  'bridge-failed': '投屏通道没起来，重试一次或改用系统分享',
};

/** 整段主机名都得是回环形态：`127.0.0.1.x.example.com` 只是长得像，它是公网地址 */
const LOOPBACK_HOST = /^(?:127(?:\.\d{1,3}){3}|localhost|\[?::1\]?)$/i;

export function isLoopbackUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return LOOPBACK_HOST.test(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * 决定「拿什么交给电视」。顺序即优先级：已下载的成品最稳（电视能自由拖动进度），
 * 其次是能直连的远端地址，最后才是手机中转；中转只救「必须带请求头」的直链，
 * 分片流经中转必崩，所以宁可拒绝。
 */
export function chooseDelivery(playback: PlaybackSource | null): Delivery | { refusal: CastRefusal } {
  if (!playback) return { refusal: 'no-playback' };
  if (playback.isLocal && playback.localPath) {
    return { mode: 'file', target: playback.localPath, mime: mimeFor(playback, playback.localPath) };
  }
  if (playback.localScheme === 'content') return { refusal: 'content-source' };
  if (playback.localScheme === 'blob' || playback.url.startsWith('blob:')) return { refusal: 'blob-source' };

  const isHttp = playback.url.startsWith('http://') || playback.url.startsWith('https://');
  if (!isHttp) return { refusal: 'no-url' };
  if (isLoopbackUrl(playback.url)) {
    // 本机代理出来的分片流：清单里的分片地址也是回环的，电视够不着
    if (playback.format === 'hls') return { refusal: 'local-loop-hls' };
    return { mode: 'upstream', target: playback.url, mime: mimeFor(playback, playback.url) };
  }
  if (needsHeaderProxy(playback)) {
    return {
      mode: 'upstream',
      target: playback.url,
      headers: playback.headers,
      mime: mimeFor(playback, playback.url),
    };
  }
  return { mode: 'direct', target: playback.url, mime: mimeFor(playback, playback.url) };
}

/** 下载产物的扩展名 → 具体类型：局域网响应的 Content-Type 与 DIDL 的 protocolInfo 都用它 */
const EXT_MIME: Record<string, string> = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  webm: 'video/webm',
  ts: 'video/mp2t',
  m2ts: 'video/mp2t',
};

function formatMime(format: PlaybackSource['format']): string {
  if (format === 'hls') return 'application/x-mpegURL';
  if (format === 'mp4') return 'video/mp4';
  if (format === 'webm') return 'video/webm';
  if (format === 'ts') return 'video/mp2t';
  return 'video/*';
}

/** 认不出的容器保留 `video/*` 通配：宁可让电视按内容嗅，也不冒充成某个具体封装 */
function mimeFor(playback: PlaybackSource, target: string): string {
  if (!playback.isLocal) return formatMime(playback.format);
  const ext = /\.([A-Za-z0-9]+)$/.exec(target)?.[1]?.toLowerCase();
  return (ext ? EXT_MIME[ext] : undefined) ?? formatMime(playback.format);
}

/** `00:12:34` 形态的 REL_TIME 目标；负数与非法值按 0 处理，不猜 */
export function clockOf(seconds: number): string {
  const whole = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  return [h, m, s].map((v) => String(v).padStart(2, '0')).join(':');
}

export interface DlnaService {
  isSupported(): Promise<boolean>;
  /** 一次 SSDP 发现，只回有 AVTransport 控制地址的设备 */
  scan(timeoutMs?: number): Promise<{ devices: DlnaDevice[]; notice?: string; error?: string }>;
  cancelScan(): Promise<void>;
  start(input: CastInput): Promise<CastStartResult>;
  send(action: Exclude<DlnaAction, 'SetAVTransportURI'>): Promise<{ ok: boolean; error?: string }>;
  seekTo(seconds: number): Promise<{ ok: boolean; error?: string }>;
  nudge(deltaSec: number): Promise<{ ok: boolean; error?: string }>;
  readPosition(): Promise<DlnaPositionResult | null>;
  /** 结束投屏：发 Stop，作废 token，关掉局域网服务 */
  finish(): Promise<{ handedBackSec: number }>;
  current(): CastSession | null;
}

export function createDlnaService(deps: DlnaServiceDeps = DEFAULT_DEPS): DlnaService {
  let session: CastSession | null = null;

  async function sendSoap(
    action: DlnaAction,
    extra?: { uri?: string; title?: string; durationSec?: number; unit?: string; target?: string },
  ): Promise<{ ok: boolean; error?: string }> {
    if (!session) return { ok: false, error: CAST_REFUSAL_TEXT['no-device'] };
    const result = await deps.control({
      controlUrl: session.device.controlUrl,
      action,
      ...extra,
    });
    return { ok: result.ok, error: result.ok ? undefined : result.error ?? `设备返回 ${result.status}` };
  }

  return {
    isSupported: () => deps.isSupported(),

    async scan(timeoutMs = 3000) {
      if (!(await deps.isSupported())) return { devices: [], error: CAST_REFUSAL_TEXT['bridge-failed'] };
      const result = await deps.discover(timeoutMs);
      const devices = (result.devices ?? []).filter((d) => !!d.controlUrl);
      // 只记数量与设备名的哈希长度，绝不记 controlUrl / LOCATION
      logger.info('DLNA 发现完成', { found: devices.length, notice: result.notice ?? null });
      return { devices, notice: result.notice, error: result.error };
    },

    async cancelScan() {
      await deps.stopDiscover();
    },

    async start(input) {
      const delivery = chooseDelivery(input.playback);
      if ('refusal' in delivery) {
        return { ok: false, reason: delivery.refusal, message: CAST_REFUSAL_TEXT[delivery.refusal] };
      }
      if (!input.device.controlUrl) {
        return { ok: false, reason: 'no-device', message: CAST_REFUSAL_TEXT['no-device'] };
      }

      let uri = delivery.target;
      let token: string | null = null;
      if (delivery.mode === 'file' || delivery.mode === 'upstream') {
        const opened = await deps.openMedia({
          kind: delivery.mode,
          ...(delivery.mode === 'file' ? { path: delivery.target } : { url: delivery.target }),
          ...(delivery.headers ? { headers: delivery.headers } : {}),
          mime: delivery.mime,
        });
        if (!opened.url) {
          logger.warn('DLNA 媒体服务登记失败', { mode: delivery.mode, error: opened.error ?? null });
          return { ok: false, reason: 'bridge-failed', message: opened.error ?? CAST_REFUSAL_TEXT['bridge-failed'] };
        }
        uri = opened.url;
        token = opened.token ?? null;
      }

      const durationSec = Math.max(0, Math.floor(input.durationSec ?? 0));
      const set = await deps.control({
        controlUrl: input.device.controlUrl,
        action: 'SetAVTransportURI',
        uri,
        title: input.title,
        durationSec,
      });
      if (!set.ok) {
        // 电视没接住：立刻作废刚登记的 token，别留一条能放别人内容的局域网地址
        if (token) await deps.revoke(token);
        return {
          ok: false,
          reason: 'bridge-failed',
          message: set.error ?? `电视拒绝了这次投屏（${set.status || '无响应'}）`,
        };
      }
      const played = await deps.control({ controlUrl: input.device.controlUrl, action: 'Play' });
      if (!played.ok) {
        if (token) await deps.revoke(token);
        return {
          ok: false,
          reason: 'bridge-failed',
          message: played.error ?? '电视接住了但没开始放，换一条线路再试',
        };
      }

      session = {
        device: input.device,
        mode: delivery.mode,
        uri,
        token,
        title: input.title,
        durationSec,
        startedAt: deps.now(),
      };
      logger.info('DLNA 投屏已起播', { mode: delivery.mode, device: input.device.hostLabel || '未知' });
      return { ok: true, mode: delivery.mode };
    },

    async send(action) {
      return await sendSoap(action);
    },

    async seekTo(seconds) {
      return await sendSoap('Seek', { unit: 'REL_TIME', target: clockOf(seconds) });
    },

    async nudge(deltaSec) {
      if (!session) return { ok: false, error: CAST_REFUSAL_TEXT['no-device'] };
      const here = await deps.position(session.device.controlUrl);
      // 基准只看「位置读没读到」，不看传输态：`CurrentTransportState` 走的是另一个动作，
      // 个别渲染器只回 RelTime 不回传输态，拿 state 当门禁会把电视从片头重新算，越点越倒回去。
      // 位置也读不到时才按 0 起算——宁可少跳也不假装知道。
      const base = here.error || !(here.relTimeSec > 0) ? 0 : here.relTimeSec;
      const cap = session.durationSec > 0 ? session.durationSec : Number.MAX_SAFE_INTEGER;
      const target = Math.min(cap, Math.max(0, base + deltaSec));
      return await sendSoap('Seek', { unit: 'REL_TIME', target: clockOf(target) });
    },

    async readPosition() {
      if (!session) return null;
      return await deps.position(session.device.controlUrl);
    },

    async finish() {
      if (!session) return { handedBackSec: 0 };
      const active = session;
      // 先取回位置再停：停完之后多数渲染器会把 RelTime 归零，就换不回手机侧续播点了
      const here = await deps.position(active.device.controlUrl);
      const handedBackSec = here.relTimeSec > 0 ? here.relTimeSec : 0;
      await sendSoap('Stop');
      if (active.token) await deps.revoke(active.token);
      await deps.closeSession();
      session = null;
      logger.info('DLNA 投屏已收口', { mode: active.mode, handedBackSec });
      return { handedBackSec };
    },

    current: () => session,
  };
}

export const dlnaService = createDlnaService();
