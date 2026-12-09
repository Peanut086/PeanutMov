/**
 * PL-03 批次 A：播放能力矩阵（对应方案 §5.5 PL-03 具体修改①「能力矩阵」与②「必要的媒体探测」）。
 *
 * 断言的重心不是「认出了多少格式」，而是**判废边界**：哪些组合可以说不行，
 * 哪些只能不知道。设备相关档（HEVC / HDR / DTS / AC3）在所有位置都不许出现
 * `unplayable`——那是本矩阵最容易越界的地方，也是历史上误报「格式不支持」的来源。
 */
import { describe, expect, it } from 'vitest';

import {
  assessLocalPlayback,
  assessPlayback,
  codecHintsFromMarks,
  containerOf,
  playbackPlatformOf,
  sniffContainer,
} from '@/player/playbackCapability';
import type { PlaybackCapabilityVerdict, PlaybackPlatform } from '@/types';

const PLATFORMS: PlaybackPlatform[] = ['android_native', 'android_webview', 'web'];

function ascii(text: string): Uint8Array {
  return Uint8Array.from([...text].map((c) => c.charCodeAt(0)));
}

function pad(head: number[], total: number): Uint8Array {
  const bytes = new Uint8Array(total);
  bytes.set(head);
  return bytes;
}

/** 一个 188 字节包 + 下一个包的同步字节 */
function tsHead(stride = 188): Uint8Array {
  const bytes = pad([0x47], stride + 1);
  bytes[stride] = 0x47;
  return bytes;
}

const MP4 = pad([0x00, 0x00, 0x00, 0x18, ...ascii('ftyp'), ...ascii('isom')], 32);
const WEBM = pad([0x1a, 0x45, 0xdf, 0xa3, ...ascii('EBsg\x01\x02\x03webm')], 32);
const MKV = pad([0x1a, 0x45, 0xdf, 0xa3, ...ascii('EBsg\x01\x02\x03matroska')], 32);
const AVI = pad([...ascii('RIFF'), 0x10, 0x00, 0x00, 0x00, ...ascii('AVI LIST')], 32);
const FLV = pad([...ascii('FLV'), 0x01, 0x05, 0x00, 0x00, 0x00, 0x09], 32);
const WMV = pad([0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11, 0xa6, 0xd9, 0x00, 0xaa, 0x00, 0x62, 0xce, 0x6c], 32);
const HTML = pad([...ascii('\n<!DOCTYPE html>\n<html><body>404</body></html>')], 64);

describe('sniffContainer 按字节认容器', () => {
  it('每种主流容器都由 magic bytes 认定，不看文件名', () => {
    expect(sniffContainer(MP4)).toBe('mp4');
    expect(sniffContainer(WEBM)).toBe('webm');
    expect(sniffContainer(MKV)).toBe('mkv');
    expect(sniffContainer(AVI)).toBe('avi');
    expect(sniffContainer(FLV)).toBe('flv');
    expect(sniffContainer(WMV)).toBe('wmv');
    expect(sniffContainer(tsHead())).toBe('ts');
    expect(sniffContainer(tsHead(192))).toBe('ts');
  });

  it('HTML 伪装成视频文件时认得出来（含前置空白）', () => {
    expect(sniffContainer(HTML)).toBe('html');
  });

  it('认不出、太短、没有字节都回 null，不冒充「某种容器」', () => {
    expect(sniffContainer(ascii('ID3\x03\x00\x00\x00\x00\x00hello world'))).toBeNull();
    expect(sniffContainer(ascii('ab'))).toBeNull();
    expect(sniffContainer(null)).toBeNull();
    expect(sniffContainer(new Uint8Array(0))).toBeNull();
  });

  it('单个 0x47 开头不算 TS（要求连续两个同步字节）', () => {
    expect(sniffContainer(pad([0x47], 4096))).toBeNull();
  });
});

describe('containerOf 证据优先级', () => {
  it('头部字节压过扩展名，并把冲突留痕', () => {
    const guess = containerOf({ name: '第3集.mp4', head: MKV });
    expect(guess.container).toBe('mkv');
    expect(guess.evidence).toBe('head');
    expect(guess.mismatch).toBe('mp4');
  });

  it('只改了扩展名时按 MIME 落档，MIME 也没有就按扩展名', () => {
    expect(containerOf({ name: 'x.dat', mimeType: 'video/mp2t' })).toMatchObject({ container: 'ts', evidence: 'mime' });
    expect(containerOf({ name: 'a.mkv' })).toMatchObject({ container: 'mkv', evidence: 'extension' });
    expect(containerOf({ url: 'blob:http://localhost/8f31' })).toMatchObject({ container: 'other', evidence: 'none' });
  });

  it('清单文件不套容器结论', () => {
    expect(containerOf({ name: 'index.m3u8' }).container).toBe('hls');
  });
});

describe('assessPlayback 判废边界', () => {
  it('网页端裸 TS / FLV 判死，本地库不再白等', () => {
    const ts = assessPlayback({ container: 'ts', evidence: 'head', platform: 'web' });
    expect(ts).toMatchObject({ verdict: 'unplayable', reason: 'container_unsupported', action: 'remux' });
    expect(assessPlayback({ container: 'flv', evidence: 'head', platform: 'web' }).verdict).toBe('unplayable');
  });

  it('AVI / WMV 三端都没有解封装器', () => {
    for (const platform of PLATFORMS) {
      expect(assessPlayback({ container: 'avi', evidence: 'head', platform }).verdict, platform).toBe('unplayable');
      expect(assessPlayback({ container: 'wmv', evidence: 'head', platform }).verdict, platform).toBe('unplayable');
    }
  });

  it('TS 与 FLV 在原生引擎上是能播的，在 WebView 上判死并优先建议换内核', () => {
    expect(assessPlayback({ container: 'ts', evidence: 'head', platform: 'android_native' })).toMatchObject({
      verdict: 'playable', action: 'play',
    });
    expect(assessPlayback({ container: 'ts', evidence: 'head', platform: 'android_webview', nativeAvailable: true })).toMatchObject({
      verdict: 'unplayable', action: 'switch_engine',
    });
    expect(assessPlayback({ container: 'ts', evidence: 'head', platform: 'android_webview', nativeAvailable: false }).action)
      .toBe('external_player');
  });

  it('MKV 在网页端与 WebView 只判「不知道」，不判死', () => {
    for (const platform of PLATFORMS) {
      const result = assessPlayback({ container: 'mkv', evidence: 'head', platform });
      expect(result.verdict, platform).not.toBe('unplayable');
    }
    expect(assessPlayback({ container: 'mkv', evidence: 'head', platform: 'web' })).toMatchObject({ action: 'try' });
  });

  it('头部字节证明是 HTML 时按「不是视频内容」处置，动作是换版本', () => {
    expect(assessPlayback({ container: 'html', evidence: 'head', platform: 'android_native' })).toMatchObject({
      verdict: 'unplayable', reason: 'not_video_content', action: 'switch_version',
    });
  });

  it('结论自带位置轴：同一个容器在原生判活、在网页端判死（批次 D 的角标与诊断靠这一列分档）', () => {
    expect(assessPlayback({ container: 'ts', evidence: 'head', platform: 'android_native' })).toMatchObject({
      verdict: 'playable', platform: 'android_native',
    });
    expect(assessPlayback({ container: 'ts', evidence: 'head', platform: 'web' })).toMatchObject({
      verdict: 'unplayable', platform: 'web',
    });
    expect(assessPlayback({ container: 'avi', evidence: 'head', platform: 'android_webview' })).toMatchObject({
      verdict: 'unplayable', platform: 'android_webview',
    });
  });

  it('没有头部字节就不判死：改名与假扩展名不能变成死刑', () => {
    expect(assessPlayback({ container: 'ts', evidence: 'extension', platform: 'web' })).toMatchObject({
      verdict: 'unknown', reason: 'container_unrecognized',
    });
    expect(assessPlayback({ container: 'avi', evidence: 'mime', platform: 'android_native' }).verdict).toBe('unknown');
  });

  it('设备相关档位在任何位置都不判死（HEVC / HDR / DTS / AC3 / TrueHD）', () => {
    const cases: Array<{ videoCodec?: 'hevc' | null; audioCodec?: 'dts' | 'ac3' | 'truehd' | null; hdr?: boolean }> = [
      { videoCodec: 'hevc' }, { audioCodec: 'dts' }, { audioCodec: 'ac3' }, { audioCodec: 'truehd' }, { hdr: true },
    ];
    for (const platform of PLATFORMS) {
      for (const testCase of cases) {
        const result: PlaybackCapabilityVerdict = assessPlayback({
          container: 'mkv', evidence: 'head', platform, ...testCase,
        }).verdict;
        expect(result, `${platform} ${JSON.stringify(testCase)}`).not.toBe('unplayable');
      }
    }
  });

  it('只有探针编码证据才能因编码判死；浏览器不认 MPEG-2', () => {
    expect(assessPlayback({ container: 'mkv', evidence: 'head', platform: 'web', videoCodec: 'mpeg2' })).toMatchObject({
      verdict: 'unplayable', reason: 'video_codec_unsupported',
    });
    expect(assessPlayback({ container: 'mp4', evidence: 'head', platform: 'android_native', videoCodec: 'mpeg2' }).verdict)
      .toBe('unknown');
  });

  it('文件名标记只取消承诺，不判废（决策 U4）', () => {
    expect(codecHintsFromMarks('hevc')).toMatchObject({ videoCodec: 'hevc', audioCodec: null, hdr: false });
    expect(codecHintsFromMarks('dts-hd')).toMatchObject({ audioCodec: 'dts' });
    const result = assessPlayback({
      container: 'mkv', evidence: 'head', platform: 'android_native',
      nameHints: codecHintsFromMarks('hevc'),
    });
    expect(result).toMatchObject({ verdict: 'unknown', reason: 'name_hint_only', action: 'try' });
    // 同一份标记即使指向浏览器确定不认的编码，也不许越过「探针才判废」这条线
    expect(assessPlayback({
      container: 'mkv', evidence: 'head', platform: 'web', nameHints: codecHintsFromMarks('divx'),
    }).verdict).not.toBe('unplayable');
  });

  it('HDR 与杜比视界标记让「确定能播」变成「不知道」', () => {
    const hints = codecHintsFromMarks('hdr10+', 'Movie.2160p.HDR10+.x265.mkv');
    expect(hints.hdr).toBe(true);
    expect(assessPlayback({
      container: 'mp4', evidence: 'head', platform: 'android_native', nameHints: hints,
    }).verdict).toBe('unknown');
  });

  it('DRM 证据直接判死（与 sourceGuard 同一立场）', () => {
    expect(assessPlayback({ container: 'mp4', evidence: 'head', platform: 'web', drm: true })).toMatchObject({
      verdict: 'unplayable', reason: 'drm_protected', action: 'switch_version',
    });
  });

  it('清单交给 HLS 引擎决定；未知编码取消承诺但不判死', () => {
    expect(assessPlayback({ container: 'hls', evidence: 'extension', platform: 'web' })).toMatchObject({
      verdict: 'unknown', reason: 'playlist_engine_decides', action: 'try',
    });
    expect(assessPlayback({ container: 'mp4', evidence: 'head', platform: 'web', videoCodec: 'h264', audioCodec: 'aac' }))
      .toMatchObject({ verdict: 'playable', reason: 'container_supported' });
    expect(assessPlayback({ container: 'mp4', evidence: 'head', platform: 'web', videoCodec: 'other' })).toMatchObject({
      verdict: 'unknown', reason: 'device_capability_unknown',
    });
  });
});

describe('playbackPlatformOf', () => {
  it('原生引擎在跑就按原生档，否则按宿主区分', () => {
    expect(playbackPlatformOf(true, true)).toBe('android_native');
    expect(playbackPlatformOf(false, true)).toBe('android_webview');
    expect(playbackPlatformOf(false, false)).toBe('web');
  });
});

/**
 * PL-03 批次 D：特殊容器的处置口径（方案 §5.5 PL-03 具体修改④）。
 *
 * 「按平台选择原生、hls.js 或提示转封装」这条要落到**入口函数**上，因为闸门吃的是
 * `assessLocalPlayback` 而不是矩阵本身：清单链路必须整条绕开容器判定——被嗅探的字节是
 * m3u8 文本，判它「容器 unknown」毫无意义，判它「死」更是直接把 hls.js 能放的片子拦在门外。
 */
describe('assessLocalPlayback 的容器处置口径', () => {
  it('本地 HLS 不参与容器判定：清单交给 hls.js，不替它下结论', () => {
    const hls = { format: 'hls' as const, containerGuess: { container: 'hls' as const, evidence: 'mime' as const, mismatch: null } };
    for (const platform of PLATFORMS) {
      expect(assessLocalPlayback(hls, { platform })).toBeNull();
    }
    // 即使头部字节认成了别的（把 mp4 的字节喂进 hls 分支是不可能事件，这里只钉"绕开"本身）
    expect(assessLocalPlayback({ ...hls, containerGuess: { container: 'avi', evidence: 'head', mismatch: null } }, { platform: 'web' }))
      .toBeNull();
  });

  it('没有容器结论 = 未判定，不是「不能播」', () => {
    expect(assessLocalPlayback({ format: 'other', containerGuess: undefined }, { platform: 'web' })).toBeNull();
    expect(assessLocalPlayback({ format: 'other', containerGuess: null }, { platform: 'android_native' })).toBeNull();
  });

  it('TS 按位置分档：原生放行、WebView 与网页端各自判死', () => {
    const ts = { format: 'other' as const, containerGuess: { container: 'ts' as const, evidence: 'head' as const, mismatch: null } };
    expect(assessLocalPlayback(ts, { platform: 'android_native', nativeAvailable: true })).toMatchObject({
      verdict: 'playable', platform: 'android_native', action: 'play',
    });
    expect(assessLocalPlayback(ts, { platform: 'android_webview', nativeAvailable: true })).toMatchObject({
      verdict: 'unplayable', action: 'switch_engine',
    });
    expect(assessLocalPlayback(ts, { platform: 'web' })).toMatchObject({
      verdict: 'unplayable', action: 'remux', platform: 'web',
    });
  });

  it('MKV / WebM 不在预检里判死：能播的片子不能被猜成不能播', () => {
    for (const container of ['mkv', 'webm'] as const) {
      for (const platform of PLATFORMS) {
        expect(assessLocalPlayback(
          { format: 'other', containerGuess: { container, evidence: 'head', mismatch: null } },
          { platform },
        )!.verdict, `${container}/${platform}`).not.toBe('unplayable');
      }
    }
  });

  it('AVI / WMV 三端一致判死，且动作按位置分档（换外部播放器 / 转封装）', () => {
    for (const container of ['avi', 'wmv'] as const) {
      for (const platform of PLATFORMS) {
        expect(assessLocalPlayback(
          { format: 'other', containerGuess: { container, evidence: 'head', mismatch: null } },
          { platform },
        )!.verdict, `${container}/${platform}`).toBe('unplayable');
      }
      expect(assessLocalPlayback(
        { format: 'other', containerGuess: { container, evidence: 'head', mismatch: null } },
        { platform: 'web' },
      )!.action).toBe('remux');
      expect(assessLocalPlayback(
        { format: 'other', containerGuess: { container, evidence: 'head', mismatch: null } },
        { platform: 'android_native' },
      )!.action).toBe('external_player');
    }
  });
});
