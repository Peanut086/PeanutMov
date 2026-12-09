/**
 * 播放能力矩阵（PL-03 / 方案 §5.5）。
 *
 * 三态纪律：**只有拿到头部字节证据、且该组合在这个位置确定没有解封装器/解码器时**才给
 * `unplayable`。设备相关的（HEVC 硬解、HDR、DTS/AC3、Matroska 在 Chromium 里的支持面）
 * 一律 `unknown`，文件名里的压制标记更只当提示——「不知道」在界面上必须表现成照常起播，
 * 不能表现成「不行」。这条纪律是 PL-03 与 A8② 那批误报的分水岭。
 *
 * 分工：本模块只做**判定**，不产文案（文案归 `shared/sourceFailure` 与错误面板，避免一句话
 * 两处维护），也不做 IO（读字节由调用方走 `LocalFsProvider.readSample`，见批次 B）。
 * 字幕轨不参与判定：能不能渲染是 MD-04 那一族的事，与「这个文件播得起来吗」无关。
 */
import { extensionOfName } from '@/shared/mediaMime';
import type {
  ContainerEvidence,
  PlaybackAudioCodec,
  PlaybackCapabilityAction,
  PlaybackCapabilityAssessment,
  PlaybackCapabilityReason,
  PlaybackCapabilityVerdict,
  PlaybackCodecHints,
  PlaybackContainer,
  PlaybackContainerGuess,
  PlaybackPlatform,
  PlaybackVideoCodec,
  PlaybackSource,
} from '@/types';

/** 嗅探只需要容器头，4KB 覆盖 ftyp box、EBML 头、TS 前两包与 ASF 引导 GUID */
export const CAPABILITY_SNIFF_BYTES = 4096;

export type VideoCodecKind = PlaybackVideoCodec;
export type AudioCodecKind = PlaybackAudioCodec;

export type CodecNameHints = PlaybackCodecHints;

/* ---------- ① 容器判定轴 ---------- */

type VerdictAxis = Record<PlaybackPlatform, PlaybackCapabilityVerdict>;

/**
 * 行 = 容器，列 = 位置。表里没有的容器按 `other`（unknown）处理。
 *
 * 两处刻意的保守：`mkv` 在 Chromium 系 `<video>` 上不判死（Firefox/Chrome 对 Matroska 的
 * 支持面随版本变，判死会把能播的片子说成不能播）；`flv` 在原生侧可用（Media3 有 FlvExtractor）。
 * `avi` / `wmv` 三端都没有解封装器——ExoPlayer 无 AVI/ASF extractor，浏览器同样不认。
 */
const CONTAINER_VERDICT: Record<PlaybackContainer, VerdictAxis> = {
  mp4: { android_native: 'playable', android_webview: 'playable', web: 'playable' },
  mkv: { android_native: 'playable', android_webview: 'unknown', web: 'unknown' },
  webm: { android_native: 'playable', android_webview: 'playable', web: 'playable' },
  ts: { android_native: 'playable', android_webview: 'unplayable', web: 'unplayable' },
  flv: { android_native: 'playable', android_webview: 'unplayable', web: 'unplayable' },
  avi: { android_native: 'unplayable', android_webview: 'unplayable', web: 'unplayable' },
  wmv: { android_native: 'unplayable', android_webview: 'unplayable', web: 'unplayable' },
  hls: { android_native: 'unknown', android_webview: 'unknown', web: 'unknown' },
  html: { android_native: 'unplayable', android_webview: 'unplayable', web: 'unplayable' },
  other: { android_native: 'unknown', android_webview: 'unknown', web: 'unknown' },
};

const CONTAINER_BY_EXT: Record<string, PlaybackContainer> = {
  mp4: 'mp4', m4v: 'mp4', m4a: 'mp4', mov: 'mp4',
  mkv: 'mkv', mka: 'mkv',
  webm: 'webm',
  ts: 'ts', m2ts: 'ts', mts: 'ts',
  flv: 'flv', f4v: 'flv',
  avi: 'avi',
  wmv: 'wmv', asf: 'wmv', wma: 'wmv',
  m3u8: 'hls',
};

const CONTAINER_BY_MIME: Record<string, PlaybackContainer> = {
  'video/mp4': 'mp4',
  'video/quicktime': 'mp4',
  'video/x-matroska': 'mkv',
  'video/matroska': 'mkv',
  'video/webm': 'webm',
  'video/mp2t': 'ts',
  'video/x-flv': 'flv',
  'video/x-msvideo': 'avi',
  'video/x-ms-wmv': 'wmv',
  'video/x-ms-asf': 'wmv',
  'application/vnd.apple.mpegurl': 'hls',
  'application/x-mpegurl': 'hls',
  'audio/x-mpegurl': 'hls',
  'text/html': 'html',
};

const ASF_GUID = [0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11, 0xa6, 0xd9, 0x00, 0xaa, 0x00, 0x62, 0xce, 0x6c];

/** HTML 开头的宽容形态：允许前置空白与 BOM（真机见过的假片都带缩进或 `<!DOCTYPE` 大小写混写） */
const HTML_HEAD = /^<(?:!doctype\s+html|html|head|script|body|meta|iframe|div|p\b)/i;

function asciiAt(head: Uint8Array, offset: number, length: number): string {
  if (head.length < offset + length) return '';
  let text = '';
  for (let i = 0; i < length; i += 1) text += String.fromCharCode(head[offset + i]);
  return text;
}

function startsWithBytes(head: Uint8Array, bytes: readonly number[], offset = 0): boolean {
  if (head.length < offset + bytes.length) return false;
  return bytes.every((b, i) => head[offset + i] === b);
}

/** MPEG-TS / M2TS：188 或 192 字节包长，要求连续两个 0x47 同步字节（单字节撞不上假阳性） */
function looksLikeTransportStream(head: Uint8Array): boolean {
  if (head[0] !== 0x47) return false;
  return head.length > 188 && head[188] === 0x47
    || head.length > 192 && head[192] === 0x47;
}

/**
 * 只读头部字节认容器，认不出回 `null`（**不是** `other`）。
 *
 * `null` 与 `other` 的差别在于调用方还要不要用 MIME/扩展名继续推：嗅探没结论时当然要用，
 * 嗅探出「这是一段 HTML」时名字再像 `.mp4` 也已经作废。
 */
export function sniffContainer(head: Uint8Array | null | undefined): PlaybackContainer | null {
  if (!head || head.length < 4) return null;
  if (startsWithBytes(head, [0x1a, 0x45, 0xdf, 0xa3])) {
    // EBML：DocType 紧随头部，值决定是 WebM 还是 Matroska 家族
    const text = asciiAt(head, 0, Math.min(head.length, 128)).toLowerCase();
    return text.includes('webm') ? 'webm' : 'mkv';
  }
  if (asciiAt(head, 4, 4) === 'ftyp') return 'mp4';
  if (startsWithBytes(head, [0x52, 0x49, 0x46, 0x46]) && asciiAt(head, 8, 4) === 'AVI ') return 'avi';
  if (startsWithBytes(head, [0x46, 0x4c, 0x56]) && head[3] === 0x01) return 'flv';
  if (startsWithBytes(head, ASF_GUID)) return 'wmv';
  if (looksLikeTransportStream(head)) return 'ts';
  let start = 0;
  while (start < head.length && (head[start] <= 0x20 || head[start] === 0xef)) start += 1;
  if (start < head.length && head[start] === 0x3c) {
    const probe = asciiAt(head, start, Math.min(head.length - start, 32));
    if (HTML_HEAD.test(probe)) return 'html';
  }
  return null;
}

/**
 * 综合头部字节、MIME 与名字给出容器结论。
 *
 * 优先级是「字节 > MIME > 扩展名」：改名与假扩展名是本地库里真实存在的形态（A8② 在在线侧
 * 见过同样的招数），名字只能证明「它声称自己是什么」。
 */
export function containerOf(input: {
  name?: string | null;
  mimeType?: string | null;
  url?: string | null;
  head?: Uint8Array | null;
}): PlaybackContainerGuess {
  const fromHead = sniffContainer(input.head);
  const mime = (input.mimeType ?? '').split(';')[0].trim().toLowerCase();
  const fromMime = mime ? CONTAINER_BY_MIME[mime] ?? null : null;
  const name = input.name || input.url || '';
  const fromExt = name ? CONTAINER_BY_EXT[extensionOfName(name)] ?? null : null;
  const named = fromMime ?? fromExt;
  const container = fromHead ?? named ?? 'other';
  return {
    container,
    evidence: fromHead ? 'head' : named ? (fromMime ? 'mime' : 'extension') : 'none',
    mismatch: fromHead && named && named !== fromHead ? named : null,
  };
}

/* ---------- ② 编码判定轴 ---------- */

const VIDEO_CODEC_VERDICT: Record<VideoCodecKind, VerdictAxis> = {
  h264: { android_native: 'playable', android_webview: 'playable', web: 'playable' },
  vp8: { android_native: 'playable', android_webview: 'playable', web: 'playable' },
  vp9: { android_native: 'playable', android_webview: 'playable', web: 'playable' },
  av1: { android_native: 'unknown', android_webview: 'playable', web: 'playable' },
  hevc: { android_native: 'unknown', android_webview: 'unknown', web: 'unknown' },
  // 这三类浏览器一律不认（MDN 的「不支持」清单原文包含 MPEG-2 Part 2 / VC-1 / DivX、Xvid），
  // 原生侧则取决于设备是否带对应 MediaCodec，所以只判 web 侧。
  mpeg2: { android_native: 'unknown', android_webview: 'unplayable', web: 'unplayable' },
  mpeg4asp: { android_native: 'unknown', android_webview: 'unplayable', web: 'unplayable' },
  vc1: { android_native: 'unknown', android_webview: 'unplayable', web: 'unplayable' },
  other: { android_native: 'unknown', android_webview: 'unknown', web: 'unknown' },
};

const AUDIO_CODEC_VERDICT: Record<AudioCodecKind, VerdictAxis> = {
  aac: { android_native: 'playable', android_webview: 'playable', web: 'playable' },
  mp3: { android_native: 'playable', android_webview: 'playable', web: 'playable' },
  flac: { android_native: 'playable', android_webview: 'playable', web: 'playable' },
  opus: { android_native: 'playable', android_webview: 'playable', web: 'playable' },
  vorbis: { android_native: 'playable', android_webview: 'playable', web: 'playable' },
  pcm: { android_native: 'playable', android_webview: 'playable', web: 'playable' },
  // AC3 / E-AC3 / DTS / TrueHD 的支持面同时取决于内核与系统解码器，没有任何一档能确定判死。
  ac3: { android_native: 'unknown', android_webview: 'unknown', web: 'unknown' },
  eac3: { android_native: 'unknown', android_webview: 'unknown', web: 'unknown' },
  dts: { android_native: 'unknown', android_webview: 'unknown', web: 'unknown' },
  truehd: { android_native: 'unknown', android_webview: 'unknown', web: 'unknown' },
  atmos: { android_native: 'unknown', android_webview: 'unknown', web: 'unknown' },
  other: { android_native: 'unknown', android_webview: 'unknown', web: 'unknown' },
};

/** 需要设备硬件配合的标记：出现即取消「确定能播」的承诺，但不判死 */
const DEVICE_DEPENDENT_VIDEO: readonly VideoCodecKind[] = ['hevc', 'mpeg2', 'mpeg4asp', 'vc1'];
const DEVICE_DEPENDENT_AUDIO: readonly AudioCodecKind[] = ['ac3', 'eac3', 'dts', 'truehd', 'atmos'];

/**
 * 文件名压制标记 → 编码线索。
 *
 * 入参是 `readReleaseMarks().codec` 的原文（`x265`、`hevc`、`dts-hd`、`hdr10+` 这种），
 * 不在本模块重做一遍正则：标记词表归解析器所有，这里只负责把它翻译成矩阵认识的档位。
 */
export function codecHintsFromMarks(codecMark: string | null | undefined, fileName?: string): CodecNameHints {
  const mark = (codecMark ?? '').replace(/[\s.]/g, '').toLowerCase();
  const name = (fileName ?? '').toLowerCase();
  const video: VideoCodecKind | null = /^(x265|h265|hevc)/.test(mark) ? 'hevc'
    : /^(x264|h264|avc)/.test(mark) ? 'h264'
      : /^av1/.test(mark) ? 'av1'
        : mark === 'vp9' ? 'vp9'
          : mark === 'vp8' ? 'vp8'
            : /^(xvid|divx)/.test(mark) ? 'mpeg4asp' : null;
  const audio = /^e ?ac ?3/.test(mark) ? 'eac3'
    : /^ac ?3/.test(mark) ? 'ac3'
      : /^dts/.test(mark) ? 'dts'
        : mark === 'truehd' ? 'truehd'
          : mark === 'atmos' ? 'atmos'
            : /^(aac|mp3|flac|opus|vorbis)/.test(mark) ? (/^aac/.test(mark) ? 'aac'
              : /^mp3/.test(mark) ? 'mp3'
                : /^flac/.test(mark) ? 'flac' : /^opus/.test(mark) ? 'opus' : 'vorbis') : null;
  return {
    videoCodec: video,
    audioCodec: audio,
    hdr: /hdr ?10\+?|\bhdr\b|dolby ?vision|dovi|10 ?bit/.test(mark)
      || /\bhdr ?10\+?\b|\bdolby ?vision\b|\bdovi\b|\b10 ?bit\b/.test(name),
  };
}

/* ---------- ③ 合成判定 ---------- */

export interface CapabilityInput {
  container: PlaybackContainer;
  evidence: ContainerEvidence;
  platform: PlaybackPlatform;
  /** 探针证据（轨道信息）才有判废资格；本批次由原生轨道探针之外提供，故通常为空 */
  videoCodec?: VideoCodecKind | null;
  audioCodec?: AudioCodecKind | null;
  hdr?: boolean | null;
  drm?: boolean | null;
  /** 文件名线索：只能取消承诺，不能判废 */
  nameHints?: CodecNameHints | null;
  /** 原生引擎此刻是否可用（决定「换个内核就好」还是「本机真不行」） */
  nativeAvailable?: boolean;
}

function containerReason(container: PlaybackContainer, verdict: PlaybackCapabilityVerdict): PlaybackCapabilityReason {
  if (container === 'hls') return 'playlist_engine_decides';
  if (container === 'html') return 'not_video_content';
  if (container === 'other') return 'container_unrecognized';
  if (verdict === 'unplayable') return 'container_unsupported';
  if (verdict === 'unknown') return 'device_capability_unknown';
  return 'container_supported';
}

function actionFor(verdict: PlaybackCapabilityVerdict, reason: PlaybackCapabilityReason, input: CapabilityInput): PlaybackCapabilityAction {
  if (verdict === 'playable') return 'play';
  if (verdict === 'unknown') return 'try';
  if (reason === 'not_video_content' || reason === 'drm_protected') return 'switch_version';
  if (input.platform === 'android_webview' && input.nativeAvailable) return 'switch_engine';
  if (input.platform === 'web') return 'remux';
  return 'external_player';
}

/**
 * 本地库文件的起播前判定。三种情况一律回 `null`（未判定）——既不当成「能播」也不当成「不能播」：
 *
 * - 没有容器结论（读头失败、该端没有读字节能力）；
 * - 走清单/字节索引链路（`format === 'hls'`）：那里被嗅探的字节是清单文本，不是容器；
 * - 结论只来自扩展名时由 `assessPlayback` 内部降级为 `unknown`，这里不再重复一道。
 */
export function assessLocalPlayback(
  playback: Pick<PlaybackSource, 'format' | 'containerGuess'>,
  context: { platform: PlaybackPlatform; nativeAvailable?: boolean },
): PlaybackCapabilityAssessment | null {
  const guess = playback.containerGuess;
  if (!guess || playback.format === 'hls') return null;
  return assessPlayback({
    container: guess.container,
    evidence: guess.evidence,
    platform: context.platform,
    nativeAvailable: context.nativeAvailable,
  });
}

/**
 * 值不值得为一个文件名读头部字节（版本面板的 IO 闸门）。
 *
 * 判据是「这个结论有没有可能变成判死」：`playable` 档读不读都一样，`unknown` 档读了也不会判死，
 * 只有名字落在判死候选（AVI/WMV/HTML）或压根认不出时，读头才有信息量——省掉开面板时的一串
 * `openInputStream`，代价是不识别的扩展名不会有角标（宁可没有角标，不要误判）。
 */
export function shouldSniffContainer(name: string): boolean {
  const guess = containerOf({ name });
  return guess.container === 'avi' || guess.container === 'wmv' || guess.container === 'other';
}
/**
 * 位置轴：原生引擎在跑 = `android_native`；原生壳里走 WebView = `android_webview`；其余 = `web`。
 * 由调用方供两个布尔量，本模块不碰 `@/shared/platform`，保持纯函数可单测。
 */
export function playbackPlatformOf(useNativeEngine: boolean, androidHost: boolean): PlaybackPlatform {
  if (useNativeEngine) return 'android_native';
  return androidHost ? 'android_webview' : 'web';
}

/**
 * 起播前判定。结论优先级：DRM > 容器 > 探针编码 > HDR > 文件名线索。
 *
 * `unplayable` 的两道硬约束：`evidence === 'head'`（只凭名字不判死）与证据来自探针而非文件名标记。
 * 其余情形一律 `unknown`，交给引擎链，失败后再由批次 C 的错误归因补结论。
 */
export function assessPlayback(input: CapabilityInput): PlaybackCapabilityAssessment {
  const container = input.container;
  const axis = CONTAINER_VERDICT[container] ?? CONTAINER_VERDICT.other;
  let verdict = axis[input.platform];
  let reason = containerReason(container, verdict);

  if (verdict !== 'unplayable' && (input.videoCodec || input.audioCodec)) {
    const video = input.videoCodec ? VIDEO_CODEC_VERDICT[input.videoCodec][input.platform] : 'playable';
    const audio = input.audioCodec ? AUDIO_CODEC_VERDICT[input.audioCodec][input.platform] : 'playable';
    if (video === 'unplayable') {
      verdict = 'unplayable';
      reason = 'video_codec_unsupported';
    } else if (audio === 'unplayable') {
      verdict = 'unplayable';
      reason = 'audio_codec_unsupported';
    } else if (video === 'unknown' || audio === 'unknown') {
      verdict = 'unknown';
      reason = 'device_capability_unknown';
    }
  }

  // 没有头部字节时，容器那一行给出的 unplayable 只是「名字像」，收回结论：
  // 把改名的 mp4 判死，代价是用户根本播不动一个本来能播的文件。
  if (verdict === 'unplayable' && input.evidence !== 'head' && reason === 'container_unsupported') {
    verdict = 'unknown';
    reason = 'container_unrecognized';
  }

  if (input.drm === true && verdict !== 'unplayable') {
    verdict = 'unplayable';
    reason = 'drm_protected';
  }

  if (verdict === 'playable') {
    const hints = input.nameHints;
    const uncertain = input.hdr === true
      || (hints?.hdr ?? false)
      || (hints?.videoCodec ? DEVICE_DEPENDENT_VIDEO.includes(hints.videoCodec) : false)
      || (hints?.audioCodec ? DEVICE_DEPENDENT_AUDIO.includes(hints.audioCodec) : false);
    if (uncertain) {
      verdict = 'unknown';
      reason = 'name_hint_only';
    }
  }
  if (verdict === 'unknown' && reason === 'container_supported') reason = 'codec_unknown';

  return {
    verdict,
    reason,
    action: actionFor(verdict, reason, input),
    container,
    evidence: input.evidence,
    platform: input.platform,
  };
}
