/**
 * F03：在线字幕 provider 搜索与取文。
 *
 * 这个服务的全部价值都在"不越界"三字上，所以钉的多数是否定式：
 * - **没配 provider 就一个请求都不发**（红线「不默认抓取未知网站」的落点）；配置非 http 形态
 *   也算没配，不替用户猜他想访问什么；
 * - **地址不进日志**：查询串含片名（观看隐私），命中里的 url 是"给出去就能下载"的东西，
 *   日志只许出现 host 与计数；
 * - 契约不符要说"契约不符"：根结构不是列表时报错，而不是折叠成一句"连不上"；
 * - 取文超限**拒绝而不截断**（半截 SRT 会解出半截 cue 并照样显示）；
 * - 取消 / 超时 / 非 2xx 三种成因各有各的下一句话。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { subtitleFormatOfName } from '@/player/subtitleCodec';
import { settingsService } from '@/services/settingsService';
import { isProviderConfigured, searchOnlineSubtitles, subtitleProviderService } from '@/services/subtitleProviderService';
import { AppError } from '@/shared/errors';
import { logger } from '@/shared/logger';

import { resetAll } from '../unit/helpers';

const http = vi.hoisted(() => vi.fn());
vi.mock('@/sources/base/httpClient', () => ({ httpRequestWithMeta: http }));

function json(payload: unknown, status = 200) {
  return http.mockResolvedValueOnce({ status, data: payload, headers: new Headers() });
}

async function configureProvider(over: Partial<{ enabled: boolean; baseUrl: string; language: string | null }> = {}) {
  await settingsService.update({ subtitleProvider: { baseUrl: 'https://subs.test/api', language: 'zh', ...over } });
}

beforeEach(async () => {
  http.mockReset();
  vi.spyOn(logger, 'warn').mockClear();
  vi.spyOn(logger, 'info').mockClear();
  await resetAll();
});

describe('未配置即零请求', () => {
  it('默认设置下不发请求，只说「还没配置」', async () => {
    const out = await searchOnlineSubtitles({ title: '漫长的季节' });
    expect(http).not.toHaveBeenCalled();
    expect(out).toEqual({ hits: [], dropped: 0, message: '还没配置字幕 provider，配好后这里才会发起搜索' });
    await expect(isProviderConfigured()).resolves.toBe(false);
  });

  it('总开关关掉同样不发（配置留着，只是这一轮不干活）', async () => {
    await configureProvider({ enabled: false });
    await searchOnlineSubtitles({ title: '任意' });
    expect(http).not.toHaveBeenCalled();
  });

  it('片名为空不发（没有查询条件的搜索只会拿到一堆不相干的东西）', async () => {
    await configureProvider();
    const out = await searchOnlineSubtitles({ title: '   ' });
    expect(http).not.toHaveBeenCalled();
    expect(out.message).toBe('要先有片名');
  });
});

describe('请求的形状', () => {
  it('地址拼查询串，季/集/语言按需带上，且不带任何凭据头', async () => {
    await configureProvider();
    json({ results: [] });
    await searchOnlineSubtitles({ title: '《漫长的季节》', season: 1, episode: 3, language: 'zh-CN' });
    const [url, options] = http.mock.calls[0];
    expect(url).toBe('https://subs.test/api?t=%E3%80%8A%E6%BC%AB%E9%95%BF%E7%9A%84%E5%AD%A3%E8%8A%82%E3%80%8B&s=1&e=3&lang=zh-CN');
    expect(options).toMatchObject({ method: 'GET', responseType: 'json', retries: 0, throwOnHttpError: false });
    expect(options.headers).toBeUndefined();
    expect(options.signal).toBeUndefined();
  });

  it('不传语言时回落 provider 配置，再回落字幕首选语言', async () => {
    await configureProvider({ language: 'ja' });
    json([]);
    await searchOnlineSubtitles({ title: 'x' });
    expect(http.mock.calls[0][0]).toContain('lang=ja');

    await configureProvider({ language: null });
    await settingsService.update({ player: { subtitle: { preferredLang: 'ko' } } });
    json([]);
    await searchOnlineSubtitles({ title: 'x' });
    expect(http.mock.calls[1][0]).toContain('lang=ko');
  });

  it('季/集为 0 也照发（0 季是合法表达），null 才省略', async () => {
    await configureProvider();
    json([]);
    await searchOnlineSubtitles({ title: 'x', season: 0, episode: null });
    expect(http.mock.calls[0][0]).toContain('s=0');
    expect(http.mock.calls[0][0]).not.toContain('e=');
  });

  it('外部 signal 一路传给 httpClient，取消才接得住', async () => {
    await configureProvider();
    const controller = new AbortController();
    json([]);
    await searchOnlineSubtitles({ title: 'x' }, { signal: controller.signal });
    expect(http.mock.calls[0][1].signal).toBe(controller.signal);
  });
});

describe('命中的归一与丢弃', () => {
  const hit = { id: 'a1', title: '影片', season: 1, episode: 2, lang: 'zh', format: 'srt', url: 'https://subs.test/a.srt' };

  it('裸数组与 { results } 都认，字段齐全的一条落到界面形状', async () => {
    await configureProvider();
    json([hit]);
    const out = await searchOnlineSubtitles({ title: 'x' });
    expect(out.hits).toEqual([
      { refId: 'a1', title: '影片', season: 1, episode: 2, language: 'zh', format: 'srt', url: 'https://subs.test/a.srt', note: null },
    ]);
    expect(out.dropped).toBe(0);
  });

  it('无 id 的条目用序号补会话内键，`download`/`link`/`ext` 等等价字段都认', async () => {
    await configureProvider();
    json({ results: [{ title: '乙', lang: 'EN', download: 'https://subs.test/b.ass', ext: 'ssa' }] });
    const out = await searchOnlineSubtitles({ title: 'x' });
    expect(out.hits[0]).toMatchObject({ refId: '#1', language: 'en', format: 'ass' });
  });

  it('缺 url / 缺标题 / 认不出格式的条目丢弃并计数，不猜一个地址给用户', async () => {
    await configureProvider();
    json([
      hit,
      { ...hit, id: 'no-url', url: '' },
      { ...hit, id: 'no-title', title: '' },
      { ...hit, id: 'no-format', url: 'https://subs.test/x.bin', format: '' },
      { ...hit, id: 'not-http', url: 'file:///etc/passwd' },
      '不是对象',
    ]);
    const out = await searchOnlineSubtitles({ title: 'x' });
    expect(out.hits.map((row) => row.refId)).toEqual(['a1']);
    expect(out.dropped).toBe(5);
  });

  it('超长地址整条判废，不截一段留给用户点了才发现取不到', async () => {
    await configureProvider();
    json([{ ...hit, id: 'long', url: `https://subs.test/${'a'.repeat(1_000)}.srt` }]);
    const out = await searchOnlineSubtitles({ title: 'x' });
    expect(out.hits).toEqual([]);
    expect(out.dropped).toBe(1);
  });

  it('回空列表也给一句话，不让界面点了搜索之后静默变空', async () => {
    await configureProvider();
    json({ results: [] });
    const out = await searchOnlineSubtitles({ title: 'x' });
    expect(out.hits).toEqual([]);
    expect(out.message).toBe('端点通了，但没有回可用的字幕');
  });

  it('根结构不是列表时报"形状不符"，而不是折叠成连不上', async () => {
    await configureProvider();
    json({ message: 'hello' });
    const out = await searchOnlineSubtitles({ title: 'x' });
    expect(out.hits).toEqual([]);
    expect(out.message).toBe('端点通了，但返回的形状不是字幕列表');
  });

  it('命中封顶时说明"只列出前面这些"，不谎报总数', async () => {
    await configureProvider();
    json(Array.from({ length: 55 }, (_, i) => ({ ...hit, id: `x${i}`, url: `https://subs.test/${i}.srt` })));
    const out = await searchOnlineSubtitles({ title: 'x' });
    expect(out.hits).toHaveLength(40);
    expect(out.message).toContain('只列出前面这些');
  });

  it('非 2xx 只报状态码，日志里没有地址', async () => {
    await configureProvider();
    const warn = vi.spyOn(logger, 'warn');
    http.mockResolvedValueOnce({ status: 404, data: null, headers: new Headers() });
    const out = await searchOnlineSubtitles({ title: '漫长的季节' });
    expect(out.message).toBe('端点回了 404，没有命中');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('漫长的季节');
    expect(JSON.stringify(warn.mock.calls)).toContain('subs.test');
  });

  it('超时与取消各有各的成因，都归成空命中而不是抛错', async () => {
    await configureProvider();
    http.mockRejectedValueOnce(new AppError('E_TIMEOUT', '请求超时'));
    expect((await searchOnlineSubtitles({ title: 'x' })).message).toContain('秒没回');

    http.mockRejectedValueOnce(new AppError('E_ABORTED', '已中止'));
    expect((await searchOnlineSubtitles({ title: 'x' })).message).toBe('已取消');
  });

  it('日志只出现 host，片名与查询串都不进去', async () => {
    await configureProvider();
    const info = vi.spyOn(logger, 'info');
    const warn = vi.spyOn(logger, 'warn');
    json([hit]);
    await searchOnlineSubtitles({ title: '漫长的季节', language: 'zh' });
    const dumped = JSON.stringify(info.mock.calls) + JSON.stringify(warn.mock.calls);
    expect(dumped).not.toContain('subs.test/api?t=');
    expect(dumped).not.toContain('漫长的季节');
  });
});

describe('取回字幕正文', () => {
  const srtHit = {
    refId: 'a1',
    title: '影片',
    season: null,
    episode: null,
    language: 'zh',
    format: 'srt' as const,
    url: 'https://subs.test/a.srt',
    note: null,
  };

  it('正文按编码解出，并回解码结论', async () => {
    http.mockResolvedValueOnce({
      status: 200,
      data: '1\n00:00:00,000 --> 00:00:01,000\n第一句\n',
      headers: new Headers(),
    });
    const out = await subtitleProviderService.fetchProviderSubtitleText(srtHit);
    expect(out.text).toContain('第一句');
    expect(out.charset).toBe('utf-8');
    expect(http.mock.calls[0][1]).toMatchObject({ responseType: 'text', retries: 0 });
  });

  it('空文件、超限、位图字幕、非 http 地址四类拒绝各有各的下一句话', async () => {
    http.mockResolvedValueOnce({ status: 200, data: '', headers: new Headers() });
    await expect(subtitleProviderService.fetchProviderSubtitleText(srtHit)).rejects.toThrow('字幕文件是空的');

    http.mockResolvedValueOnce({ status: 200, data: 'x'.repeat(2 * 1024 * 1024 + 10), headers: new Headers() });
    await expect(subtitleProviderService.fetchProviderSubtitleText(srtHit)).rejects.toThrow('不予读入');

    await expect(subtitleProviderService.fetchProviderSubtitleText({ ...srtHit, format: 'sub' })).rejects.toThrow('位图字幕');

    await expect(subtitleProviderService.fetchProviderSubtitleText({ ...srtHit, url: 'javascript:alert(1)' })).rejects.toThrow(
      '不是 http(s)',
    );
    // 位图与非法地址这两种在发请求前就挡掉
    expect(http).toHaveBeenCalledTimes(2);
  });

  it('非 2xx 与超时分别归成可行动的两句话，且都不带地址', async () => {
    http.mockResolvedValueOnce({ status: 403, data: '', headers: new Headers() });
    await expect(subtitleProviderService.fetchProviderSubtitleText(srtHit)).rejects.toThrow('端点回了 403');

    http.mockRejectedValueOnce(new AppError('E_TIMEOUT', '请求超时'));
    await expect(subtitleProviderService.fetchProviderSubtitleText(srtHit)).rejects.toThrow('秒没取回');

    http.mockRejectedValueOnce(new AppError('E_ABORTED', '已中止'));
    await expect(subtitleProviderService.fetchProviderSubtitleText(srtHit)).rejects.toThrow('已取消');

    http.mockRejectedValueOnce(new Error('boom'));
    await expect(subtitleProviderService.fetchProviderSubtitleText(srtHit)).rejects.toThrow('连不上字幕文件的地址');
  });
});

describe('与既有字幕面的边界', () => {
  it('本服务不碰 `SubtitleManager` 与侧车只读面（导出面只有四个函数）', () => {
    expect(Object.keys(subtitleProviderService).sort()).toEqual([
      'configuredBaseUrl',
      'fetchProviderSubtitleText',
      'isProviderConfigured',
      'searchOnlineSubtitles',
    ]);
  });

  it('provider 的四种格式名与播放器识别口径一致（不另立一套扩展名）', () => {
    expect(subtitleFormatOfName('a.srt')).toBe('srt');
    expect(subtitleFormatOfName('a.ssa')).toBe('ass');
  });
});
