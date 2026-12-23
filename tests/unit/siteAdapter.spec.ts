import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SiteAdapter } from '@/sources/site/SiteAdapter';
import { AppError } from '@/shared/errors';
import type { Source } from '@/types';

/**
 * CHG-05 / AC-111：站点源（TVBox JSON）响应分类
 *
 * 只验证"非 JSON / 认证 / 404 / 网络"四类的归类与文案，
 * 不断言 httpClient 内部实现（那是 httpClient.spec.ts 的职责）。
 */
const HTML_BODY = '<!doctype html><html><head><title>拦截</title></head><body>blocked</body></html>';
const IMAGE_BODY = '\u0089PNG\r\n\u001a\n';
const PLAIN_BODY = 'hello, this is not json';
const TVBOX_BODY = JSON.stringify({
  code: 1,
  list: [{ vod_id: 1, vod_name: '示例影片', vod_play_from: '线路1', vod_play_url: '第1集$https://cdn.example.com/a.m3u8' }],
});

function makeSource(overrides: Partial<Source> = {}): Source {
  return {
    id: 'src-site',
    key: 'src-site',
    name: '站点源',
    type: 'site',
    enabled: true,
    builtin: false,
    sort: 1,
    baseUrl: 'https://site.example.com/api.php/provide/vod/',
    pathPrefix: null,
    auth: { mode: 'none', username: null, password: null, token: null },
    headers: {},
    ext: null,
    subscriptionId: null,
    warning: null,
    health: 'unknown',
    healthCheckedAt: null,
    lastErrorCode: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function respond(body: string, init: { status?: number; contentType?: string } = {}): Response {
  return new Response(body, {
    status: init.status ?? 200,
    headers: init.contentType ? { 'content-type': init.contentType } : {},
  });
}

describe('SiteAdapter 响应分类（AC-111）', () => {
  const adapter = new SiteAdapter();

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('200 + text/html + TVBox JSON → ok，接受 Cloudflare 代理的特征（CHG-06）', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(respond(TVBOX_BODY, { contentType: 'text/html; charset=utf-8' }));
    const result = await adapter.testConnection(makeSource());

    expect(result.ok).toBe(true);
    expect(result.health).toBe('ok');
    expect(result.itemCount).toBe(1);
  });

  it('200 + 真正的 HTML 落地页 → 仍在 JSON 解析阶段被拒（文案"不是订阅 JSON"）', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(respond(HTML_BODY, { contentType: 'text/html; charset=utf-8' }));
    const result = await adapter.testConnection(makeSource());

    expect(result.ok).toBe(false);
    expect(result.health).toBe('bad_config');
    expect(result.error?.code).toBe('E_UNSUPPORTED_FORMAT');
    expect(result.error?.message).toContain('不是订阅 JSON');
    expect(result.error?.detail).toContain('不是合法 JSON');
  });

  it('200 + image/png → E_UNSUPPORTED_FORMAT（图片被当订阅的典型场景）', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(respond(IMAGE_BODY, { contentType: 'image/png' }));
    const result = await adapter.testConnection(makeSource());

    expect(result.error?.code).toBe('E_UNSUPPORTED_FORMAT');
    expect(result.health).toBe('bad_config');
    expect(result.error?.detail).toContain('图片');
  });

  it('200 + 非 JSON 文本 → E_UNSUPPORTED_FORMAT 且 detail 含响应片段', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(respond(PLAIN_BODY, { contentType: 'text/plain' }));
    const result = await adapter.testConnection(makeSource());

    expect(result.error?.code).toBe('E_UNSUPPORTED_FORMAT');
    expect(result.error?.detail).toContain('不是合法 JSON');
    expect(result.error?.detail).toContain('hello');
  });

  it('200 + JSON 但缺 list/class → E_UNSUPPORTED_FORMAT（NOT_TVBOX 文案）', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      respond(JSON.stringify({ code: 1, data: [] }), { contentType: 'application/json' }),
    );
    const result = await adapter.testConnection(makeSource());

    expect(result.error?.code).toBe('E_UNSUPPORTED_FORMAT');
    expect(result.error?.message).toContain('TVBox');
    expect(result.health).toBe('bad_config');
  });

  it('401 → E_AUTH，health=auth_failed', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(respond('', { status: 401 }));
    const result = await adapter.testConnection(makeSource());

    expect(result.error?.code).toBe('E_AUTH');
    expect(result.health).toBe('auth_failed');
  });

  it('403 → E_HTTP_403，health=auth_failed（不合并成 E_AUTH）', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(respond('', { status: 403 }));
    const result = await adapter.testConnection(makeSource());

    expect(result.error?.code).toBe('E_HTTP_403');
    expect(result.health).toBe('auth_failed');
  });

  it('404 → E_HTTP_404，health=unreachable', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(respond('', { status: 404 }));
    const result = await adapter.testConnection(makeSource());

    expect(result.error?.code).toBe('E_HTTP_404');
    expect(result.health).toBe('unreachable');
  });

  it('网络失败（DNS/连接）→ E_NETWORK，health=unreachable', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));
    const result = await adapter.testConnection(makeSource());

    expect(result.error?.code).toBe('E_NETWORK');
    expect(result.health).toBe('unreachable');
  });

  it('合法 TVBox JSON → ok，并带回条目数', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(respond(TVBOX_BODY, { contentType: 'application/json' }));
    const result = await adapter.testConnection(makeSource());

    expect(result.ok).toBe(true);
    expect(result.health).toBe('ok');
    expect(result.itemCount).toBe(1);
  });

  it('JSON 数组响应（少数站点）→ ok', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      respond(JSON.stringify([{ vod_id: 1, vod_name: 'A' }]), { contentType: 'application/json' }),
    );
    const result = await adapter.testConnection(makeSource());

    expect(result.ok).toBe(true);
    expect(result.itemCount).toBe(1);
  });

  it('非 JSON 类错误不会新增 ErrorCode（沿用既有枚举）', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(respond(PLAIN_BODY, { contentType: 'text/plain' }));
    const result = await adapter.testConnection(makeSource());

    expect(result.error?.code).toBe('E_UNSUPPORTED_FORMAT');
    expect(result.health).toBe('bad_config');
    const { ERROR_MESSAGES } = await import('@/shared/errors');
    expect(Object.keys(ERROR_MESSAGES)).toContain(result.error?.code);
  });
});

describe('SiteAdapter ac=videolist 回退', () => {
  const adapter = new SiteAdapter();
  const categoryId = 'src-site:1';

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('ac=detail 列表为空 → 回退 ac=videolist 并返回其条目', async () => {
    const urls: string[] = [];
    const emptyDetail = JSON.stringify({ code: 1, list: [], total: 0 });
    const videoList = JSON.stringify({
      code: 1,
      list: [{ vod_id: 7, vod_name: '回退影片', vod_play_from: '线路1', vod_play_url: '正片$https://cdn.example.com/a.mp4' }],
      total: 1,
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      urls.push(url);
      return respond(url.includes('ac=videolist') ? videoList : emptyDetail, {
        contentType: 'application/json',
      });
    });

    const page = await adapter.browse({
      source: makeSource(),
      categoryId,
      page: 1,
      pageSize: 20,
      filters: { type: null, yearFrom: null, yearTo: null, area: null },
    });

    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain('ac=detail');
    expect(urls[1]).toContain('ac=videolist');
    expect(page.items.map((item) => item.title)).toEqual(['回退影片']);
  });

  /**
   * 批次 D：探活窗口是按「一次请求」配的（AC-15 的 3s）——首请求要么在窗口内出结论，
   * 要么已经把窗口用光，此时再撞一次 ac=videolist 只会给死源多加一次空请求，
   * 所以 `probe` 显式关掉回退。用户浏览路径（上面几例 browse）不受影响。
   */
  it('探活不回退：ac=detail 空列表即出结论，不再撞 ac=videolist', async () => {
    const urls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      urls.push(String(input));
      return respond(JSON.stringify({ code: 1, list: [] }), { contentType: 'application/json' });
    });

    await adapter.testConnection(makeSource());

    expect(urls, '探测窗口内只发一次请求').toHaveLength(1);
    expect(urls[0]).toContain('ac=detail');
    expect(urls.join(), 'browse 会回退，probe 不会').not.toContain('ac=videolist');
  });

  it('ac=detail 有数据 → 不回退（只发一次请求）', async () => {
    const urls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      urls.push(String(input));
      return respond(TVBOX_BODY, { contentType: 'application/json' });
    });

    const page = await adapter.browse({
      source: makeSource(),
      categoryId,
      page: 1,
      pageSize: 20,
      filters: { type: null, yearFrom: null, yearTo: null, area: null },
    });

    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('ac=detail');
    expect(page.items).toHaveLength(1);
  });

  it('回退也拿不到数据 → 返回首次结果，不抛错', async () => {
    const urls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      urls.push(String(input));
      return respond(JSON.stringify({ code: 1, list: [] }), { contentType: 'application/json' });
    });

    const page = await adapter.browse({
      source: makeSource(),
      categoryId,
      page: 1,
      pageSize: 20,
      filters: { type: null, yearFrom: null, yearTo: null, area: null },
    });

    expect(urls).toHaveLength(2);
    expect(page.items).toHaveLength(0);
    expect(page.hasMore).toBe(false);
  });

  it('ac=detail 详情为空 → 回退 ac=videolist&ids= 拿回剧集', async () => {
    const urls: string[] = [];
    const emptyDetail = JSON.stringify({ code: 1, list: [] });
    const withDetail = JSON.stringify({
      code: 1,
      list: [
        {
          vod_id: 'demo-101',
          vod_name: '示例剧集',
          vod_play_from: '线路1',
          vod_play_url: '第1集$https://cdn.example.com/1.mp4#第2集$https://cdn.example.com/2.mp4',
        },
      ],
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      urls.push(url);
      return respond(url.includes('ac=videolist') ? withDetail : emptyDetail, {
        contentType: 'application/json',
      });
    });

    const detail = await adapter.getDetail({ source: makeSource(), sourceItemId: 'demo-101' });

    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain('ac=detail');
    expect(urls[0]).toContain('ids=demo-101');
    expect(urls[1]).toContain('ac=videolist');
    expect(detail.episodes).toHaveLength(2);
  });

  it('ext.listPath 自定义路径时不回退', async () => {
    const urls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      urls.push(String(input));
      return respond(JSON.stringify({ list: [] }), { contentType: 'application/json' });
    });

    await adapter.browse({
      source: makeSource({ ext: { listPath: '?ac=custom&t={type}&pg={page}' } }),
      categoryId,
      page: 1,
      pageSize: 20,
      filters: { type: null, yearFrom: null, yearTo: null, area: null },
    });

    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('ac=custom');
  });

  it('ac=detail 超时 → 回退 ac=videolist 并返回其条目', async () => {
    const urls: string[] = [];
    const videoList = JSON.stringify({
      code: 1,
      list: [{ vod_id: 8, vod_name: '回退超时影片', vod_play_from: '线路1', vod_play_url: '正片$https://cdn.example.com/a.mp4' }],
      total: 1,
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('ac=detail')) throw new AppError('E_TIMEOUT', '测试超时');
      return respond(videoList, { contentType: 'application/json' });
    });

    const page = await adapter.browse({
      source: makeSource(),
      categoryId,
      page: 1,
      pageSize: 20,
      filters: { type: null, yearFrom: null, yearTo: null, area: null },
    });

    expect(urls[0]).toContain('ac=detail');
    expect(urls.some((url) => url.includes('ac=videolist'))).toBe(true);
    expect(page.items.map((item) => item.title)).toEqual(['回退超时影片']);
  });

  it('ac=detail 返回 HTML → 回退 ac=videolist 并恢复内容', async () => {
    const urls: string[] = [];
    const videoList = JSON.stringify({
      code: 1,
      list: [{ vod_id: 9, vod_name: '回退 HTML 影片', vod_play_from: '线路1', vod_play_url: '正片$https://cdn.example.com/a.mp4' }],
      total: 1,
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      urls.push(url);
      return respond(url.includes('ac=videolist') ? videoList : HTML_BODY, {
        contentType: url.includes('ac=videolist') ? 'application/json' : 'text/html',
      });
    });

    const page = await adapter.browse({
      source: makeSource(),
      categoryId,
      page: 1,
      pageSize: 20,
      filters: { type: null, yearFrom: null, yearTo: null, area: null },
    });

    expect(urls[0]).toContain('ac=detail');
    expect(urls.some((url) => url.includes('ac=videolist'))).toBe(true);
    expect(page.items.map((item) => item.title)).toEqual(['回退 HTML 影片']);
  });

  it('ac=detail 服务器错误 → 回退 ac=videolist', async () => {
    const urls: string[] = [];
    const videoList = JSON.stringify({
      code: 1,
      list: [{ vod_id: 10, vod_name: '回退服务器错误影片', vod_play_from: '线路1', vod_play_url: '正片$https://cdn.example.com/a.mp4' }],
      total: 1,
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('ac=detail')) return respond('', { status: 500 });
      return respond(videoList, { contentType: 'application/json' });
    });

    const page = await adapter.browse({
      source: makeSource(),
      categoryId,
      page: 1,
      pageSize: 20,
      filters: { type: null, yearFrom: null, yearTo: null, area: null },
    });

    expect(urls.some((url) => url.includes('ac=videolist'))).toBe(true);
    expect(page.items.map((item) => item.title)).toEqual(['回退服务器错误影片']);
  });

  it('ac=detail 认证失败 → 不回退 ac=videolist', async () => {
    const urls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      urls.push(String(input));
      return respond('', { status: 401 });
    });

    await expect(
      adapter.browse({
        source: makeSource(),
        categoryId,
        page: 1,
        pageSize: 20,
        filters: { type: null, yearFrom: null, yearTo: null, area: null },
      }),
    ).rejects.toMatchObject({ code: 'E_AUTH' });

    expect(urls.some((url) => url.includes('ac=videolist'))).toBe(false);
  });

  it('ac=detail 被取消 → 不回退 ac=videolist', async () => {
    const urls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      urls.push(String(input));
      throw new AppError('E_ABORTED', '已取消');
    });

    await expect(
      adapter.browse({
        source: makeSource(),
        categoryId,
        page: 1,
        pageSize: 20,
        filters: { type: null, yearFrom: null, yearTo: null, area: null },
      }),
    ).rejects.toMatchObject({ code: 'E_ABORTED' });

    expect(urls.some((url) => url.includes('ac=videolist'))).toBe(false);
  });

  it('ac=detail 与 ac=videolist 都失败 → 保留首次错误并附带回退错误', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('ac=detail')) throw new AppError('E_TIMEOUT', '测试超时');
      return respond('', { status: 500 });
    });

    await expect(
      adapter.browse({
        source: makeSource(),
        categoryId,
        page: 1,
        pageSize: 20,
        filters: { type: null, yearFrom: null, yearTo: null, area: null },
      }),
    ).rejects.toMatchObject({
      code: 'E_TIMEOUT',
      detail: expect.stringContaining('E_HTTP_5XX'),
    });
  });
});

describe('SiteAdapter 网页播放页 → 直链', () => {
  const adapter = new SiteAdapter();
  const source = makeSource();
  const SHARE_URL = 'https://super.ffzy-online6.com/share/f9195e75b0784070189f10f3aa96e026';
  const SHARE_HTML = `<script>
    const url = "/20261003/42433_f9195e75/index.m3u8?sign=4a6a16a50fddffaa71ca9ddc3211fd3f";
  </script>`;
  const DETAIL_BODY = JSON.stringify({
    code: 1,
    list: [{ vod_id: 42, vod_name: '分享页影片', vod_play_from: '线路1', vod_play_url: `正片$${SHARE_URL}` }],
  });

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** 走一次详情拿线路/剧集 id，避免手算 stableId */
  async function idsOf(): Promise<{ lineId: string; episodeId: string }> {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(respond(DETAIL_BODY, { contentType: 'application/json' }));
    const detail = await adapter.getDetail({ source, sourceItemId: '42' });
    vi.restoreAllMocks();
    const line = detail.lines[0]!;
    const episode = detail.episodes[0]!;
    return { lineId: line.id, episodeId: episode.id };
  }

  it('分享页 → 取出页面内 m3u8，format 归一为 hls', async () => {
    const { lineId, episodeId } = await idsOf();
    const urls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      urls.push(url);
      if (url.includes('ac=detail') || url.includes('ac=videolist')) {
        return respond(DETAIL_BODY, { contentType: 'application/json' });
      }
      return respond(SHARE_HTML, { contentType: 'text/html' });
    });

    const play = await adapter.resolvePlayUrl({
      source,
      mediaId: 'ignored',
      sourceItemId: '42',
      episodeId,
      lineId,
    });

    expect(play.url).toBe(
      'https://super.ffzy-online6.com/20261003/42433_f9195e75/index.m3u8?sign=4a6a16a50fddffaa71ca9ddc3211fd3f',
    );
    expect(play.format).toBe('hls');
    expect(urls.some((url) => url === SHARE_URL)).toBe(true);
  });

  it('页面内找不到地址 → E_NO_PLAY_URL（不再报「暂不支持该格式」）', async () => {
    const { lineId, episodeId } = await idsOf();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('ac=detail') || url.includes('ac=videolist')) {
        return respond(DETAIL_BODY, { contentType: 'application/json' });
      }
      return respond('<html><body>该视频已下架</body></html>', { contentType: 'text/html' });
    });

    await expect(
      adapter.resolvePlayUrl({ source, mediaId: 'ignored', sourceItemId: '42', episodeId, lineId }),
    ).rejects.toMatchObject({ code: 'E_NO_PLAY_URL' });
  });

  it('直链 m3u8 不发额外请求（不误判为播放页）', async () => {
    const directUrl = 'https://v14.rstu6.com/202610/22/L5nDV0feCd27/video/index.m3u8';
    const directBody = JSON.stringify({
      code: 1,
      list: [{ vod_id: 43, vod_name: '直链影片', vod_play_from: '线路1', vod_play_url: `正片$${directUrl}` }],
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(respond(directBody, { contentType: 'application/json' }));
    const detail = await adapter.getDetail({ source, sourceItemId: '43' });

    const urls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      urls.push(String(input));
      return respond(directBody, { contentType: 'application/json' });
    });

    const play = await adapter.resolvePlayUrl({
      source,
      mediaId: 'ignored',
      sourceItemId: '43',
      episodeId: detail.episodes[0]!.id,
      lineId: detail.lines[0]!.id,
    });

    expect(play.url).toBe(directUrl);
    expect(play.format).toBe('hls');
    expect(urls.some((url) => url === directUrl)).toBe(false);
  });
});
