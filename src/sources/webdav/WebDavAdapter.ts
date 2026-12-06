/**
 * WebDAV 适配器（API-01）
 *
 * 实现：
 * - 目录浏览走 `PROPFIND Depth:1`（XML 见 `xmlParser.ts`）；
 * - 视频文件 → 条目；目录 → 条目（目录内的视频作为剧集）；
 * - 目录内的 `tvshow.nfo` / `movie.nfo` 提供片名/简介/年份/分集名与海报优先级（B4）；
 * - 播放地址为该文件的 WebDAV 直链（Basic Auth 头随 PlaybackSource 返回，由播放器注入）；
 * - 分类为根目录（`ext.root` / `pathPrefix` / `/`）下的子目录。
 */
import { AppError } from '@/shared/errors';
import { episodeIdOf, lineIdOf, mediaIdOf } from '@/shared/id';
import { isValidHttpUrl, joinUrl, normalizeBaseUrl } from '@/shared/url';
import { BaseAdapter, type ProbeResult } from '@/sources/base/BaseAdapter';
import { basicAuthHeader, httpClient } from '@/sources/base/httpClient';
import {
  categoryIdFor,
  fallbackPoster,
  inferMediaType,
  normalizeFormat,
  normalizeTitle,
  parseCategoryValue,
} from '@/sources/base/normalize';
import {
  episodeTitleFromMeta,
  findNfoFileName,
  orderVideoEntries,
  parseLocalNfo,
  pickPosterEntry,
  shouldReadNfo,
  type LocalShowMeta,
} from '@/sources/mapping/localMetadata';
import { isSelfEntry, parseWebDavXml, type WebDavResource } from '@/sources/webdav/xmlParser';
import type {
  BrowseParams,
  Category,
  Episode,
  GetDetailParams,
  MediaDetail,
  MediaItem,
  PageResult,
  PlaybackSource,
  PlayLine,
  ResolvePlayParams,
  SearchParams,
  Source,
  SourceType,
  SubtitleTrack,
} from '@/types';

const VIDEO_EXT = /\.(mp4|m4v|webm|ts|mov|mkv|avi|flv|m3u8|wmv)$/i;
const IMAGE_EXT = /\.(jpg|jpeg|png|webp|avif|bmp)$/i;
const SUBTITLE_EXT = /\.(vtt|srt)$/i;

/** B4：NFO 只有几 KB，短窗口读取；超时/报错一律降级为「没有本地元数据」 */
const NFO_TIMEOUT_MS = 4000;
/**
 * B8：列目录（PROPFIND Depth 1）单独给 30s。
 *
 * 千集剧集目录 NAS 首扫（要 stat 每个文件）常超 `httpClient` 的 10s 默认，一超就把整个源
 * 判成 `timeout`/可能被自动禁用——而服务端其实活着，只是这一页列得慢。
 * 覆盖浏览/分类/详情/搜索（`walk`）这四条用户等结果的链路（#87 把搜索接进来）；
 * **探活不调用它**，否则 30s 会吃掉 AC-15 的探测窗口（`sourceService` 在窗口内把默认超时收到 8s）。
 */
const LIST_TIMEOUT_MS = 30_000;

const PROPFIND_BODY = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:">
  <d:prop>
    <d:displayname/>
    <d:resourcetype/>
    <d:getcontentlength/>
    <d:getcontenttype/>
    <d:getlastmodified/>
    <d:getetag/>
  </d:prop>
</d:propfind>`;

interface WebDavExt {
  root?: string | null;
  username?: string | null;
  password?: string | null;
}

function extOf(source: Source): WebDavExt {
  return (source.ext ?? {}) as WebDavExt;
}

function rootPathOf(source: Source): string {
  const raw = extOf(source).root ?? source.pathPrefix ?? '/';
  const normalized = `/${raw}`.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  return normalized.length === 0 ? '/' : normalized;
}

function baseName(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

/**
 * PROPFIND 请求路径：目录必须带且只带一个结尾斜杠（RFC 4918），且不含空段。
 *
 * `sourceItemId` 可能已经以 `/` 结尾（来自服务端 href），直接 `${path}/` 会拼出
 * `/TV//`。真机实测：nginx 默认 `merge_slashes on` 会折叠掉空段所以看不出来，
 * 严格服务端直接 404，详情页整条链路（分集、nfo、海报）随之归零。
 */
function collectionPathOf(path: string): string {
  const collapsed = path.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  return collapsed.length === 0 ? '/' : `${collapsed}/`;
}

function naturalCompare(a: string, b: string): number {
  return a.localeCompare(b, 'zh-CN', { numeric: true, sensitivity: 'base' });
}

export class WebDavAdapter extends BaseAdapter {
  readonly type: SourceType = 'webdav';
  /**
   * #87：WebDAV 的「搜索」就是「列目录」，所以它必须自报与 `LIST_TIMEOUT_MS` 同档的搜索预算。
   *
   * 此前不报 ⇒ `libraryService.searchOneSource` 取 `TIMEOUT_SEARCH_MS`（5s，`constants.ts:130`）
   * 经 `resolveSearchTimeoutMs` 掐在 5s：真机 12-04 把每次 PROPFIND 延迟 15s 的夹具目录
   * （`/SlowBulk/`）在 **4,982 / 4,999 ms** 就 abort 掉，服务端 15.0 s 才写出的 207 + 371,400 B
   * 永远收不到（`slow6/7/8.txt` + `dav-access-1204-slow.log`）。`withDetailBudget` 读同一个字段，
   * 所以这一行同时把详情侧那条同形链从 5s 抬到 30s。
   * 钳制上限仍是 `SEARCH_BUDGET_MAX_MS = 30_000`，「耐心」档也不会超过它；`source.ext.timeout`
   * 仍然优先（SO-05），用户可显式收紧。
   */
  override readonly searchTimeoutMs: number = LIST_TIMEOUT_MS;

  protected async probe(source: Source, signal?: AbortSignal): Promise<ProbeResult> {
    this.assertEnabled(source);
    // B8：透传探测窗口的取消信号，否则「离开页面 / 重新测试」之后这次 PROPFIND 仍在跑
    const resources = await this.propfind(source, rootPathOf(source), 1, signal);
    return { itemCount: resources.length };
  }

  async listCategories(source: Source, signal?: AbortSignal): Promise<Category[]> {
    this.assertEnabled(source);
    const root = rootPathOf(source);
    const resources = await this.propfind(source, root, 1, signal, LIST_TIMEOUT_MS);
    const dirs = resources
      .filter((resource) => resource.isDir && !isSelfEntry(resource, root))
      .sort((a, b) => naturalCompare(a.name, b.name));
    if (dirs.length === 0) {
      return [{ id: categoryIdFor(source.id, root), sourceId: source.id, name: '全部', value: root, order: 0 }];
    }
    return dirs.map((dir, index) => ({
      id: categoryIdFor(source.id, dir.path),
      sourceId: source.id,
      name: dir.name,
      value: dir.path,
      order: index,
    }));
  }

  async browse(params: BrowseParams): Promise<PageResult<MediaItem>> {
    const { source, categoryId, page, pageSize, filters } = params;
    this.assertEnabled(source);
    const dirPath = parseCategoryValue(source.id, categoryId) ?? rootPathOf(source);
    const resources = await this.propfind(source, dirPath, 1, params.signal, LIST_TIMEOUT_MS);

    const entries = resources
      .filter((resource) => !isSelfEntry(resource, dirPath))
      .filter((resource) => resource.isDir || VIDEO_EXT.test(resource.name))
      .filter((resource) => filters.type === null || inferMediaType(null, resource.name) === filters.type)
      .sort((a, b) => naturalCompare(a.name, b.name));

    const start = (page - 1) * pageSize;
    const slice = entries.slice(start, start + pageSize);
    return {
      items: slice.map((entry) => this.entryToItem(source, entry)),
      page,
      pageSize,
      total: entries.length,
      hasMore: start + pageSize < entries.length,
    };
  }

  async search(params: SearchParams): Promise<MediaItem[]> {
    const { source, keyword } = params;
    this.assertEnabled(source);
    const kw = keyword.trim().toLowerCase();
    if (kw.length === 0) return [];
    const all = await this.walk(source, rootPathOf(source), params.signal, 3);
    return all
      .filter((resource) => resource.name.toLowerCase().includes(kw))
      .slice(0, params.pageSize)
      .map((resource) => this.entryToItem(source, resource));
  }

  async getDetail(params: GetDetailParams): Promise<MediaDetail> {
    const { source, sourceItemId } = params;
    this.assertEnabled(source);
    const isFile = VIDEO_EXT.test(sourceItemId);
    const segment = sourceItemId.slice(sourceItemId.lastIndexOf('/') + 1);
    const title = normalizeTitle(baseName(segment));
    const folderName = normalizeTitle(segment);

    let videos: WebDavResource[];
    let posterUrl: string | null = null;
    let meta: LocalShowMeta | null = null;
    if (isFile) {
      videos = [
        {
          href: sourceItemId,
          path: sourceItemId,
          name: title,
          isDir: false,
          size: 0,
          lastModified: null,
          contentType: null,
          etag: null,
        },
      ];
    } else {
      const resources = await this.propfind(source, sourceItemId, 1, params.signal, LIST_TIMEOUT_MS);
      videos = orderVideoEntries(
        resources
          .filter((resource) => !resource.isDir && VIDEO_EXT.test(resource.name))
          .sort((a, b) => naturalCompare(a.name, b.name)),
      );
      meta = await this.readNfoMeta(source, resources, params.signal);
      const images = resources.filter((resource) => !resource.isDir && IMAGE_EXT.test(resource.name));
      const picked = pickPosterEntry(images, [meta?.title ?? null, folderName, title]);
      posterUrl = picked ? this.fileUrl(source, picked.path) : null;
    }

    if (videos.length === 0) {
      throw new AppError('E_NOT_FOUND', '该目录下没有可播放的视频文件');
    }

    const now = Date.now();
    const item = this.makeItem(source, {
      sourceItemId,
      title: isFile ? title : (meta?.title ?? folderName),
      type: inferMediaType(null, sourceItemId),
      year: meta?.year ?? null,
      description: meta?.plot ?? null,
      posterUrl: posterUrl ?? fallbackPoster(title),
      episodeCount: videos.length,
      now,
    });

    const lineId = lineIdOf(item.id, 0);
    const line: PlayLine = {
      id: lineId,
      mediaId: item.id,
      sourceId: source.id,
      name: 'WebDAV',
      quality: null,
      format: normalizeFormat(videos[0]?.name ?? '', 'mp4'),
      index: 0,
    };
    const episodes: Episode[] = videos.map((resource, index) => ({
      id: episodeIdOf(item.id, lineId, index + 1),
      mediaId: item.id,
      sourceId: source.id,
      lineId,
      number: index + 1,
      title: episodeTitleFromMeta(meta, { fileName: resource.name, position: index }) ?? baseName(resource.name),
      durationSec: null,
      subtitles: [],
      updatedAt: now,
    }));

    return { item, lines: [line], episodes };
  }

  async resolvePlayUrl(params: ResolvePlayParams): Promise<PlaybackSource> {
    const { source, sourceItemId, lineId, episodeId } = params;
    this.assertEnabled(source);

    let videos: WebDavResource[];
    let subtitles: WebDavResource[] = [];
    if (VIDEO_EXT.test(sourceItemId)) {
      videos = [
        {
          href: sourceItemId,
          path: sourceItemId,
          name: sourceItemId,
          isDir: false,
          size: 0,
          lastModified: null,
          contentType: null,
          etag: null,
        },
      ];
    } else {
      const resources = await this.propfind(source, sourceItemId, 1, params.signal, LIST_TIMEOUT_MS);
      // 与 getDetail 用同一个排序函数：集 ID 由 `index + 1` 推导，两边顺序不一致就会错集
      videos = orderVideoEntries(
        resources
          .filter((resource) => !resource.isDir && VIDEO_EXT.test(resource.name))
          .sort((a, b) => naturalCompare(a.name, b.name)),
      );
      subtitles = resources.filter((resource) => !resource.isDir && SUBTITLE_EXT.test(resource.name));
    }

    const mediaId = mediaIdOf(source.id, sourceItemId);
    const index = videos.findIndex((_, i) => episodeIdOf(mediaId, lineId, i + 1) === episodeId);
    const picked = videos[index >= 0 ? index : 0];
    if (!picked) throw new AppError('E_NO_PLAY_URL');

    const tracks: SubtitleTrack[] = subtitles
      .filter((resource) => baseName(resource.name) === baseName(picked.name))
      .slice(0, 2)
      .map((resource, i) => ({
        id: `remote:${i}`,
        label: resource.name,
        lang: /chs|zh|中/i.test(resource.name) ? 'zh' : 'und',
        url: this.fileUrl(source, resource.path),
        format: resource.name.toLowerCase().endsWith('.srt') ? 'srt' : 'vtt',
        source: 'remote',
      }));

    return {
      url: this.fileUrl(source, picked.path),
      format: normalizeFormat(picked.name, 'mp4'),
      headers: this.playbackHeaders(source),
      subtitles: tracks,
      lineId,
      quality: null,
      expiresAt: null,
      isLocal: false,
    };
  }

  /** D2：海报与播放直链共用同一份鉴权头（Basic / token 都已经在 `playbackHeaders` 里） */
  async resourceHeaders(source: Source): Promise<Record<string, string>> {
    return this.playbackHeaders(source);
  }

  /* ---------------- 内部 ---------------- */

  private playbackHeaders(source: Source): Record<string, string> {
    const username = source.auth.username ?? extOf(source).username ?? null;
    const password = source.auth.password ?? extOf(source).password ?? null;
    const headers = this.headersWith(source);
    if (source.auth.mode === 'token' && source.auth.token) {
      headers.Authorization = source.auth.token;
    } else if (username !== null && password !== null) {
      headers.Authorization = basicAuthHeader(username, password);
    }
    return headers;
  }

  /** WebDAV 文件直链：baseUrl + （已编码的）path */
  private fileUrl(source: Source, path: string): string {
    const encoded = path
      .split('/')
      .map((segment) => (segment.length === 0 ? '' : encodeURIComponent(segment)))
      .join('/');
    return joinUrl(source.baseUrl, encoded);
  }

  private async propfind(
    source: Source,
    path: string,
    depth: 0 | 1,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<WebDavResource[]> {
    if (!isValidHttpUrl(source.baseUrl)) {
      throw new AppError('E_INVALID_INPUT', 'WebDAV 地址不合法');
    }
    const url = joinUrl(source.baseUrl, collectionPathOf(path));
    const xml = await httpClient.request<string>(url, {
      method: 'PROPFIND',
      headers: this.headersWith(source, {
        ...this.playbackHeaders(source),
        Depth: String(depth),
        'Content-Type': 'application/xml; charset=utf-8',
      }),
      body: PROPFIND_BODY,
      responseType: 'text',
      signal,
      // B8：undefined 时 `httpClient` 按「未显式传值」处理，探测窗口照样收窄（见 LIST_TIMEOUT_MS 注释）
      timeoutMs,
    });
    return parseWebDavXml(xml);
  }

  /** B4：读目录内的 tvshow.nfo / movie.nfo；列表里没有该文件名时零额外请求 */
  private async readNfoMeta(
    source: Source,
    resources: WebDavResource[],
    signal?: AbortSignal,
  ): Promise<LocalShowMeta | null> {
    const name = findNfoFileName(resources.map((resource) => resource.name));
    const hit = resources.find((resource) => resource.name === name && !resource.isDir);
    if (!hit || !shouldReadNfo(hit.name, hit.size)) return null;
    try {
      const text = await httpClient.request<string>(this.fileUrl(source, hit.path), {
        method: 'GET',
        headers: this.playbackHeaders(source),
        responseType: 'text',
        timeoutMs: NFO_TIMEOUT_MS,
        retries: 0,
        signal,
      });
      return parseLocalNfo(text);
    } catch {
      // 无权限读取 / 服务端不支持 GET：详情照旧出，只是少这一项元数据
      return null;
    }
  }

  private async walk(
    source: Source,
    path: string,
    signal: AbortSignal | undefined,
    depthLeft: number,
  ): Promise<WebDavResource[]> {
    // #87：搜索链的列目录同样要显式 30s，否则落回 `httpClient` 的 10s 默认——
    // 外层预算抬到 30s 也白抬，内层先到点（真机读数见类上 `searchTimeoutMs` 注释）。
    const resources = await this.propfind(source, path, 1, signal, LIST_TIMEOUT_MS);
    const out = resources.filter((resource) => !isSelfEntry(resource, path));
    if (depthLeft <= 0) return out;
    for (const dir of out.filter((resource) => resource.isDir)) {
      try {
        const children = await this.walk(source, dir.path, signal, depthLeft - 1);
        out.push(...children.filter((child) => !child.isDir || VIDEO_EXT.test(child.name)));
      } catch {
        // 单个目录失败不影响整体搜索
      }
    }
    return out;
  }

  private entryToItem(source: Source, entry: WebDavResource): MediaItem {
    const title = entry.isDir ? entry.name : baseName(entry.name);
    return this.makeItem(source, {
      sourceItemId: entry.path,
      title,
      type: inferMediaType(entry.contentType, entry.name),
      posterUrl: fallbackPoster(title),
      episodeCount: entry.isDir ? null : 1,
      now: Date.now(),
    });
  }
}

/** 归一化 WebDAV 根地址（暴露给 SourceService 校验用） */
export function normalizeWebDavBaseUrl(baseUrl: string): string {
  return normalizeBaseUrl(baseUrl);
}


