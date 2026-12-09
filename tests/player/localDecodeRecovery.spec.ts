/**
 * FIX-PLAY-C1/C2：播放错误归因与本地解码容错
 *
 * 断言：
 * - `toPlayError` 优先用原生 `errorCodeName` 精确分类，缺席时回退 message 正则；
 *   detail 带上 code/cause/pos 归因字段（「复制错误信息」直接可用）
 * - 本地播放的解码类错误：第一次走「跳过坏段复位重播」（prepare 带 +10s 续播位），
 *   第二次收口成 E_LOCAL_CORRUPT（指引重新下载，而不是误导性的「切换线路」）
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PlaybackSource } from '@/types';
import { toPlayError } from '@/player/NativeEngine';
import { PlayerController } from '@/player/PlayerController';
import type { PlayerLoadOptions } from '@/player/types';
import { LOCAL_DECODE_SKIP_SEC } from '@/player/constants';

const h = vi.hoisted(() => {
  const stateListeners = new Set<(data: Record<string, unknown>) => void>();
  const fakes = {
    prepare: vi.fn(async (_opts: unknown) => undefined),
    setRect: vi.fn(async () => undefined),
    play: vi.fn(async () => undefined),
    pause: vi.fn(async () => undefined),
    seek: vi.fn(async () => undefined),
    setRate: vi.fn(async () => undefined),
    setVolume: vi.fn(async () => undefined),
    setResizeMode: vi.fn(async () => undefined),
    release: vi.fn(async () => undefined),
    progress: vi.fn(async () => ({ positionMs: 0, durationMs: 60000, droppedFrames: 0 })),
  };
  return { stateListeners, fakes };
});

vi.mock('@/native/exoPlayerPlugin', () => ({
  ExoPlayer: {
    ...h.fakes,
    addListener: vi.fn(async (_event: string, cb: (d: Record<string, unknown>) => void) => {
      h.stateListeners.add(cb);
      // 与真实 Capacitor 同形：句柄必须带 remove()，否则复位重备后旧监听器不会被摘掉
      return { remove: async () => h.stateListeners.delete(cb) };
    }),
  },
  exoHeadersOf: (headers: Record<string, string>) =>
    Object.entries(headers).map(([key, value]) => ({ key, value })),
  isExoPlayerAvailable: vi.fn(async () => true),
  getExoPlayerStatus: vi.fn(async () => ({
    available: true,
    supported: true,
    safeMode: false,
    reason: null,
  })),
}));

function emitState(data: Record<string, unknown>): void {
  for (const cb of [...h.stateListeners]) cb(data);
}

function makeLocalSource(format: PlaybackSource['format'] = 'mp4'): PlaybackSource {
  return {
    url: `file:///data/user/0/com.qoder.cinema/files/downloads/media-1/ep-1.${format}`,
    localPath: `downloads/media-1/ep-1.${format}`,
    format,
    headers: {},
    subtitles: [],
    lineId: 'local',
    quality: null,
    expiresAt: null,
    isLocal: true,
  };
}

function makeOptions(playback: PlaybackSource): PlayerLoadOptions {
  return {
    mediaId: 'media-1',
    episodeId: 'episode-1',
    lineId: 'local',
    title: '测试影片',
    posterUrl: null,
    playback,
    startPositionSec: 0,
    totalEpisodes: 1,
    episodes: [{ episodeId: 'episode-1', number: 1, title: '第 1 集' }],
    preferLocal: true,
    preferNativeEngine: true,
  };
}

const DECODE_ERROR = {
  state: 'error',
  message: 'MediaCodecVideoRenderer error (index=0, reason=android.media.MediaCodec$CodecException)',
  errorCodeName: 'ERROR_CODE_DECODING_FAILED',
  causeChain: 'DecoderException: mediaCode 0x2',
  positionMs: 2_401_000,
};

describe('toPlayError 结构化归因（FIX-PLAY-C1）', () => {
  it('errorCodeName 为 IO 类且带 503 → E_HTTP_5XX，保留状态码', () => {
    const e = toPlayError({
      state: 'error',
      message: 'Server returned HTTP 503',
      errorCodeName: 'ERROR_CODE_IO_BAD_HTTP_STATUS',
    });
    expect(e.code).toBe('E_HTTP_5XX');
    expect(e.httpStatus).toBe(503);
    expect(e.detail).toContain('code=ERROR_CODE_IO_BAD_HTTP_STATUS');
  });

  it('BAD_HTTP_STATUS 402 → 源地址失败，不冒充网络或格式问题', () => {
    const e = toPlayError({
      state: 'error',
      message: 'Source error',
      errorCodeName: 'ERROR_CODE_IO_BAD_HTTP_STATUS',
      causeChain: 'InvalidResponseCodeException: Response code: 402',
      positionMs: 1_842_300,
    });
    expect(e.code).toBe('E_SOURCE_UNAVAILABLE');
    expect(e.httpStatus).toBe(402);
    expect(e.retryable).toBe(true);
    expect(e.detail).toContain('Response code: 402');
    expect(e.detail).toContain('pos=1842.3s');
  });

  it('errorCodeName 为解码类 → E_DECODE，detail 带 cause 链与位置', () => {
    const e = toPlayError(DECODE_ERROR);
    expect(e.code).toBe('E_DECODE');
    expect(e.detail).toContain('cause=DecoderException: mediaCode 0x2');
    expect(e.detail).toContain('pos=2401.0s');
  });

  it('旧插件没有 errorCodeName：回退 message 正则（网络词 → E_NETWORK）', () => {
    const e = toPlayError({ state: 'error', message: 'connection timeout while reading source' });
    expect(e.code).toBe('E_NETWORK');
    const d = toPlayError({ state: 'error', message: 'MediaCodecVideoRenderer error' });
    expect(d.code).toBe('E_DECODE');
  });

  /**
   * A8② 真机（PC 侧 mock 注入 `/garbage.m3u8` 与 `/empty.m3u8`）：HTTP 200 但正文不是清单。
   * 原生这句是确定性的内容结论，不许折成 E_DECODE——折了就在 `DETERMINISTIC_NATIVE_CODES` 之外，
   * 引擎链尾让内置那句 code 4 冒领结论，面板成了「格式不支持：」。
   */
  it('MANIFEST_MALFORMED → 线路假内容，不再冒充本机解不动', () => {
    const e = toPlayError({
      state: 'error',
      message: '',
      errorCodeName: 'ERROR_CODE_PARSING_MANIFEST_MALFORMED',
      causeChain: 'ParsingException: {contentIsMalformed=true, dataType=4}',
      positionMs: 0,
    });
    expect(e.code).toBe('E_FAKE_SOURCE_CONTENT');
    expect(e.message).toBe('该线路返回的正文不是有效播放清单，请更换线路或源');
    expect(e.retryable).toBe(false);
    expect(e.httpStatus).toBeNull();
    // 原文照旧留在 detail：换线之外还要能事后对上是哪个清单
    expect(e.detail).toContain('code=ERROR_CODE_PARSING_MANIFEST_MALFORMED');
    expect(e.detail).toContain('contentIsMalformed=true');
  });

  /** 闸门要窄：容器字节损坏（离线文件损坏那一族）处置是重下，不是换线 */
  it('CONTAINER_MALFORMED 仍按解码类归：不并入线路假内容', () => {
    const e = toPlayError({
      state: 'error',
      message: '',
      errorCodeName: 'ERROR_CODE_PARSING_CONTAINER_MALFORMED',
      causeChain: 'ExtractorException: Unexpected EOF',
    });
    expect(e.code).toBe('E_DECODE');
  });

  /*
   * PL-03 批次 C：原生点名的「能力档」不再冒充一次普通解码失败。
   *
   * 旧口径下 `ERROR_CODE_DECODER_INIT_FAILED` 折进 E_DECODE + `retryable: true`，于是界面说
   * 「请尝试切换线路」而线路换多少条都没用——本机根本没有那个解码组件。
   */
  it('解码器初始化失败 → 编码档结论，点名编码且不劝重试', () => {
    const e = toPlayError({
      state: 'error',
      message: 'MediaCodecVideoRenderer error (index=0, reasons=decoder init failed)',
      errorCodeName: 'ERROR_CODE_DECODER_INIT_FAILED',
      causeChain: 'MediaCodec$CodecException: Decoder init failed: c2.android.hevc.decoder for video/hevc',
      positionMs: 0,
    });
    expect(e.code).toBe('E_UNSUPPORTED_FORMAT');
    expect(e.reason).toBe('codec_unsupported');
    expect(e.retryable).toBe(false);
    expect(e.message).toContain('HEVC');
    expect(e.detail).toContain('code=ERROR_CODE_DECODER_INIT_FAILED');
  });

  it('音频轨初始化失败说「可能没声音」，认不出编码时不猜名字', () => {
    const audio = toPlayError({
      state: 'error',
      message: '',
      errorCodeName: 'ERROR_CODE_AUDIO_TRACK_INIT_FAILED',
      causeChain: 'AudioTrack: unsupported audio format (audio/dts)',
    });
    expect(audio.reason).toBe('codec_unsupported');
    expect(audio.message).toContain('音频');
    expect(audio.message).toContain('没有声音');
    expect(audio.message).toContain('DTS');

    const unnamed = toPlayError({
      state: 'error',
      message: 'MediaCodec: MediaCodec codec implementation denied permission',
      errorCodeName: 'ERROR_CODE_DECODER_INIT_FAILED',
    });
    expect(unnamed.message).toBe('本机不支持这路视频编码');
  });

  it('容器无解封装器 → 容器档结论（与编码档分家，动作不同）', () => {
    const e = toPlayError({
      state: 'error',
      message: '',
      errorCodeName: 'ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED',
      causeChain: 'ParserException: Cannot find supported extractor',
    });
    expect(e.code).toBe('E_UNSUPPORTED_FORMAT');
    expect(e.reason).toBe('container_unsupported');
    expect(e.retryable).toBe(false);
  });

  /** 能力结论不许盖过更硬的事实：原生同时报出 HTTP 状态时，那是地址给不出来，不是本机不行 */
  it('解码器失败原文里带 HTTP 状态时仍按状态归因', () => {
    const e = toPlayError({
      state: 'error',
      message: 'Server returned HTTP 503',
      errorCodeName: 'ERROR_CODE_DECODER_INIT_FAILED',
      causeChain: 'InvalidResponseCodeException: Response code: 503',
    });
    expect(e.code).toBe('E_HTTP_5XX');
    expect(e.reason).toBeUndefined();
  });

  /** 反向护栏：真的解码中断（可能是下坏了）不能被能力档接走，否则坏分片恢复链就断了 */
  it('DECODING_FAILED 留在 E_DECODE：不把内容损坏说成设备能力', () => {
    const e = toPlayError(DECODE_ERROR);
    expect(e.code).toBe('E_DECODE');
    expect(e.retryable).toBe(true);
    expect(e.reason).toBeUndefined();
  });
});

describe('本地解码错误一次性容错（FIX-PLAY-C2）', () => {
  afterEach(() => {
    h.stateListeners.clear();
    document.body.innerHTML = '';
    h.fakes.prepare.mockClear();
    h.fakes.play.mockClear();
  });

  async function mountLocal(format: PlaybackSource['format'] = 'mp4'): Promise<PlayerController> {
    const ctl = new PlayerController({ onProgress: () => {} });
    const el = document.createElement('div');
    document.body.appendChild(el);
    ctl.mount(el);
    const loadPromise = ctl.load(makeOptions(makeLocalSource(format)));
    await vi.waitFor(() => expect(h.fakes.prepare).toHaveBeenCalledTimes(1));
    emitState({ state: 'ready', duration: 60000 });
    emitState({ state: 'firstframe', positionMs: 0 });
    await loadPromise;
    return ctl;
  }

  it('首次解码错误 → 跳过坏段复位重播（+10s 续播位），不发 error', async () => {
    const ctl = await mountLocal();
    const notices: string[] = [];
    const errors: string[] = [];
    ctl.on('notice', ({ message }) => notices.push(message));
    ctl.on('error', (e) => errors.push(e.code));

    emitState(DECODE_ERROR);

    await vi.waitFor(() => expect(h.fakes.prepare).toHaveBeenCalledTimes(2));
    const second = h.fakes.prepare.mock.calls[1]![0] as { startPositionMs: number };
    expect(second.startPositionMs).toBe(LOCAL_DECODE_SKIP_SEC * 1000);
    emitState({ state: 'ready', duration: 60000 });
    emitState({ state: 'firstframe', positionMs: 0 });
    await vi.waitFor(() => expect(h.fakes.play).toHaveBeenCalled());

    expect(notices).toEqual(['离线解码异常，正在跳过损坏片段']);
    expect(errors).toEqual([]);
    await ctl.destroy();
  });

  it('裸 TS 首次解码错误 → 从头复位，不再跳到不可靠位置', async () => {
    const ctl = await mountLocal('ts');
    const notices: string[] = [];
    const errors: string[] = [];
    ctl.on('notice', ({ message }) => notices.push(message));
    ctl.on('error', (e) => errors.push(e.code));

    emitState(DECODE_ERROR);

    await vi.waitFor(() => expect(h.fakes.prepare).toHaveBeenCalledTimes(2));
    const second = h.fakes.prepare.mock.calls[1]![0] as { startPositionMs: number };
    expect(second.startPositionMs).toBe(0);
    emitState({ state: 'ready', duration: 60000 });
    emitState({ state: 'firstframe', positionMs: 0 });
    await vi.waitFor(() => expect(h.fakes.play).toHaveBeenCalledTimes(1));

    expect(notices).toEqual(['离线播放异常，正在从头重试']);
    expect(errors).toEqual([]);
    await ctl.destroy();
  });

  it('跳过一次仍解码失败 → 收口 E_LOCAL_CORRUPT，不再复位', async () => {
    const ctl = await mountLocal();
    const errors: string[] = [];
    ctl.on('error', (e) => errors.push(e.code));

    emitState(DECODE_ERROR);
    await vi.waitFor(() => expect(h.fakes.prepare).toHaveBeenCalledTimes(2));
    emitState({ state: 'ready', duration: 60000 });
    emitState({ state: 'firstframe', positionMs: 0 });
    await vi.waitFor(() => expect(h.fakes.play).toHaveBeenCalledTimes(1));

    emitState(DECODE_ERROR);

    await vi.waitFor(() => expect(errors).toEqual(['E_LOCAL_CORRUPT']));
    expect(h.fakes.prepare).toHaveBeenCalledTimes(2);
    await ctl.destroy();
  });

  it('在线播放的解码错误不受本地容错分支影响（维持 E_DECODE 原样上报）', async () => {
    const ctl = new PlayerController({ onProgress: () => {} });
    const el = document.createElement('div');
    document.body.appendChild(el);
    ctl.mount(el);
    const remote: PlaybackSource = { ...makeLocalSource(), url: 'https://a.com/v.m3u8', isLocal: false };
    const loadPromise = ctl.load(makeOptions(remote));
    await vi.waitFor(() => expect(h.fakes.prepare).toHaveBeenCalled());
    emitState({ state: 'ready', duration: 60000 });
    emitState({ state: 'firstframe', positionMs: 0 });
    await loadPromise;
    const errors: string[] = [];
    ctl.on('error', (e) => errors.push(e.code));

    emitState(DECODE_ERROR);

    await vi.waitFor(() => expect(errors).toEqual(['E_DECODE']));
    await ctl.destroy();
  });
});
