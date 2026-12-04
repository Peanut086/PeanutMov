/**
 * 用户自定义元数据（B9②）：片名 / 海报 / 分集名
 *
 * 最重要的一条是最后一个 describe：**订阅刷新后 overlay 仍生效**。刷新走的是
 * `mediaRepo.upsertMany` 的整行 `put`（没有任何读-改-写），所以覆盖内容只要落在 `media`
 * 行里就必然被冲掉。这条用例把「存在 kv 而不是行里」这个设计选择钉成回归护栏：
 * 以后谁把 overlay 改成写行字段，这一例立刻红。
 *
 * 其余要钉住的：无覆盖时投影返回**同一引用**（否则搜索列表每次重算都整列重渲染）、
 * 合并式写入（空串＝删除该项，全空＝删 kv 行）、手输长度上限、坏形状跳过。
 *
 * `overlays` / `loaded` 是模块级缓存，`resetAll()` 清不掉，故 reset 后统一 `refresh()`。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { mediaRepo } from '@/db/repositories/mediaRepo';
import { kvRepo } from '@/db/repositories/kvRepo';
import { mediaOverlayKeyOf } from '@/db/kvKeys';
import { mediaOverlayService, overlayEpisodeKey } from '@/services/mediaOverlay';
import type { Episode, MediaItem } from '@/types';

import { readKv, resetAll } from './helpers';

let seq = 0;
function nextId(): string {
  seq += 1;
  return `tb:overlay-${seq}`;
}

function makeItem(id: string, title = '风起长林'): MediaItem {
  const now = Date.now();
  return {
    id,
    sourceId: 'tb',
    sourceItemId: id,
    title,
    originalTitle: null,
    type: 'series',
    year: 2017,
    area: null,
    genres: [],
    tags: [],
    rating: null,
    posterUrl: 'http://cdn/orig.jpg',
    backdropUrl: null,
    description: null,
    durationSec: null,
    episodeCount: null,
    titleLower: title.toLowerCase(),
    isDemo: false,
    cachedAt: now,
    updatedAt: now,
  };
}

function makeEpisode(mediaId: string, number: number): Episode {
  return {
    id: `${mediaId}:l1:${number}`,
    mediaId,
    sourceId: 'tb',
    lineId: 'l1',
    number,
    title: `第${number}集`,
    durationSec: null,
    subtitles: [],
    updatedAt: Date.now(),
  };
}

beforeEach(async () => {
  await resetAll();
  await mediaOverlayService.refresh();
});

describe('mediaOverlayService · 投影', () => {
  it('没有覆盖时返回同一引用：不会让整列重渲染', async () => {
    const item = makeItem(nextId());
    expect(mediaOverlayService.withOverlay(item)).toBe(item);
    const eps = [makeEpisode(item.id, 1), makeEpisode(item.id, 2)];
    expect(mediaOverlayService.withEpisodeOverlay(eps, item.id)).toBe(eps);
  });

  it('片名与海报覆盖生效，titleLower 跟着改（搜索匹配才不会用旧名）', async () => {
    const item = makeItem(nextId());
    await mediaOverlayService.save(item.id, { title: ' 琅琊榜  ', poster: 'http://cdn/me.png' });
    const out = mediaOverlayService.withOverlay(item);
    expect(out.title).toBe('琅琊榜');
    expect(out.titleLower).toBe('琅琊榜');
    expect(out.posterUrl).toBe('http://cdn/me.png');
    expect(out.overlay).toEqual({ title: '琅琊榜', poster: 'http://cdn/me.png' });
    // 只改这两项，其余字段原样
    expect(out.id).toBe(item.id);
    expect(out.year).toBe(item.year);
  });

  it('分集名按集号投影，没改的集保持原样', async () => {
    const item = makeItem(nextId());
    await mediaOverlayService.save(item.id, { episodeNames: { 3: '祭奠' } });
    const eps = [makeEpisode(item.id, 1), makeEpisode(item.id, 3)];
    const out = mediaOverlayService.withEpisodeOverlay(eps, item.id);
    expect(out.map((e) => e.title)).toEqual(['第1集', '祭奠']);
    // 数字入参和字符串入参同一个键
    expect(mediaOverlayService.episodeNameOf(item.id, 3)).toBe('祭奠');
    expect(overlayEpisodeKey(3)).toBe('3');
    expect(overlayEpisodeKey('3')).toBe('3');
  });

  it('分集名不会跨条目串台', async () => {
    const a = makeItem(nextId());
    const b = makeItem(nextId());
    await mediaOverlayService.save(a.id, { episodeNames: { 1: '甲的第一集' } });
    expect(mediaOverlayService.withEpisodeOverlay([makeEpisode(b.id, 1)], b.id)[0]!.title).toBe('第1集');
  });
});

describe('mediaOverlayService · 写入语义', () => {
  it('合并式保存：只提交片名不会动海报，只提交海报也不会动片名', async () => {
    const item = makeItem(nextId());
    await mediaOverlayService.save(item.id, { title: '甲', poster: 'http://cdn/a.jpg' });
    await mediaOverlayService.save(item.id, { title: '乙' });
    expect(mediaOverlayService.overlayOf(item.id)).toEqual({ title: '乙', poster: 'http://cdn/a.jpg' });
    // 缺键 = 不动，不是抹掉；写成 `title: patch.title` 的那一类改法会在这一步丢片名
    await mediaOverlayService.save(item.id, { poster: 'http://cdn/b.jpg' });
    expect(mediaOverlayService.overlayOf(item.id)).toEqual({ title: '乙', poster: 'http://cdn/b.jpg' });
  });

  it('空串与纯空白都是删除该项，不是忽略', async () => {
    const item = makeItem(nextId());
    await mediaOverlayService.save(item.id, { title: '甲', poster: 'http://cdn/a.jpg' });
    expect(await mediaOverlayService.save(item.id, { title: '  ' })).toEqual({ poster: 'http://cdn/a.jpg' });
    await mediaOverlayService.save(item.id, { title: '丙' });
    expect(await mediaOverlayService.save(item.id, { title: '' })).toEqual({ poster: 'http://cdn/a.jpg' });
    expect(mediaOverlayService.withOverlay(item).title).toBe(item.title);
  });

  it('全部清空时整条 kv 记录被删掉（不留空对象占位）', async () => {
    const item = makeItem(nextId());
    await mediaOverlayService.save(item.id, { title: '甲' });
    await mediaOverlayService.save(item.id, { title: '' });
    expect(await readKv(mediaOverlayKeyOf(item.id))).toBeNull();
    expect(mediaOverlayService.overlayOf(item.id)).toBeUndefined();
  });

  it('分集名单条置空即撤掉该项，其它集保留', async () => {
    const item = makeItem(nextId());
    await mediaOverlayService.save(item.id, { episodeNames: { 1: '甲', 2: '乙' } });
    await mediaOverlayService.save(item.id, { episodeNames: { 1: '' } });
    expect(mediaOverlayService.overlayOf(item.id)).toEqual({ episodeNames: { 2: '乙' } });
  });

  it('手输长度收口：片名与海报截断，分集名超量丢弃', async () => {
    const item = makeItem(nextId());
    const long = '长'.repeat(200);
    const saved = await mediaOverlayService.save(item.id, {
      title: long,
      poster: 'http://cdn/' + 'p'.repeat(5_000),
      episodeNames: Object.fromEntries(Array.from({ length: 600 }, (_v, i) => [i + 1, `第${i + 1}集`])),
    });
    expect(saved.title).toBe('长'.repeat(120));
    expect(saved.poster).toHaveLength(4_096);
    expect(Object.keys(saved.episodeNames ?? {})).toHaveLength(500);
  });

  it('空 mediaId 抛 E_INVALID_INPUT，不会写出 media.overlay. 这样的半截键', async () => {
    await expect(mediaOverlayService.save('  ', { title: '甲' })).rejects.toMatchObject({ code: 'E_INVALID_INPUT' });
    expect(await kvRepo.keys().then((ks) => ks.filter((k) => k.startsWith('media.overlay.')))).toEqual([]);
  });

  it('clear 删行，且对没有覆盖的条目是幂等空操作', async () => {
    const item = makeItem(nextId());
    await mediaOverlayService.save(item.id, { title: '甲' });
    await mediaOverlayService.clear(item.id);
    expect(await readKv(mediaOverlayKeyOf(item.id))).toBeNull();
    await expect(mediaOverlayService.clear(item.id)).resolves.toBeUndefined();
  });
});

describe('mediaOverlayService · 读取侧健壮性', () => {
  it('冷启动读回，坏形状与非本前缀键跳过', async () => {
    const item = makeItem(nextId());
    await mediaOverlayService.save(item.id, { title: '甲' });
    await kvRepo.set(mediaOverlayKeyOf('坏行'), '不是对象' as unknown as never);
    await kvRepo.set(mediaOverlayKeyOf('空行'), {});
    await kvRepo.set('media.merge.串台', { title: '甲' } as unknown as never);
    await mediaOverlayService.refresh();
    expect(Array.from(mediaOverlayService.overlays.value.keys()).filter((k) => k !== item.id)).toEqual([]);
    expect(mediaOverlayService.overlayOf(item.id)).toEqual({ title: '甲' });
  });

  it('已加载后 ensureLoaded 不再扫盘', async () => {
    await mediaOverlayService.refresh();
    const spy = vi.spyOn(kvRepo, 'keys');
    await Promise.all([mediaOverlayService.ensureLoaded(), mediaOverlayService.ensureLoaded()]);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe('mediaOverlayService · 订阅刷新后仍生效（B9② 判据）', () => {
  it('整行 put 覆盖 media 记录后，自定义片名/海报/分集名一样在', async () => {
    const item = makeItem(nextId());
    await mediaRepo.upsertMany([item]);
    await mediaOverlayService.save(item.id, { title: '琅琊榜', poster: 'http://cdn/me.png', episodeNames: { 1: '长林' } });

    // 模拟一次订阅刷新/搜索缓存：源侧原样整行写回，行里必然没有 overlay 字段
    const refreshed: MediaItem = { ...makeItem(item.id, '风起长林'), updatedAt: Date.now() + 1_000 };
    delete (refreshed as { overlay?: unknown }).overlay;
    await mediaRepo.upsertMany([refreshed]);

    const reloaded = (await mediaRepo.get(item.id))!;
    expect(reloaded.overlay).toBeUndefined();
    expect(reloaded.title).toBe('风起长林');

    const projected = mediaOverlayService.withOverlay(reloaded);
    expect(projected.title).toBe('琅琊榜');
    expect(projected.posterUrl).toBe('http://cdn/me.png');
    expect(mediaOverlayService.withEpisodeOverlay([makeEpisode(item.id, 1)], item.id)[0]!.title).toBe('长林');
  });
});
