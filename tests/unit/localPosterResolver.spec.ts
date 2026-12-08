import { describe, expect, it } from 'vitest';

import {
  createPosterAccumulator,
  feedImage,
  posterCandidatesTruncated,
  posterRefOf,
  resolveDirPoster,
} from '@/services/localPosterResolver';
import { LOCAL_POSTER_MAX_CANDIDATES } from '@/shared/constants';
import type { LocalFileEntry } from '@/types';

/**
 * 本地目录的封面选取（MD-03 批次 A）。
 *
 * 这里只测**规则**：给一批图片行，选出哪一张、给不给身份。落库那一层（投影是否带上
 * `poster`）在 `localWorksProjection.spec.ts`，地址与缓存那一层在批次 B。
 *
 * 选图本身复用远端目录的 `pickPosterEntry`，所以这些用例钉的是两件事：
 * 一是「本地这条路径喂给它的参数对不对」（同名候选只给作品名、不给集号；不可用的图不进候选），
 * 二是「同一份目录在两次重建里选出同一张」（确定性，不靠 IDB 返回顺序）。
 */

function image(path: string, over: Partial<LocalFileEntry> = {}): LocalFileEntry {
  return {
    id: `f:${path}`,
    rootId: 'lr:a',
    relativePath: path,
    name: path.split('/').pop() ?? path,
    ext: (path.split('.').pop() ?? '').toLowerCase(),
    kind: 'image',
    documentId: `doc:${path}`,
    mimeType: 'image/jpeg',
    size: 4_096,
    mtimeMs: 1_700_000_000_000,
    firstSeenAt: 100,
    lastSeenAt: 100,
    lastScanId: 'run-1',
    ...over,
  };
}

function resolve(paths: Array<[string, Partial<LocalFileEntry>?]>, names: readonly (string | null)[]) {
  const acc = createPosterAccumulator();
  for (const [path, over] of paths) feedImage(acc, image(path, over ?? {}));
  return { acc, ref: resolveDirPoster(acc, names) };
}

describe('同名图与提示名（复用远端口径的入参）', () => {
  it('与作品同名的图优先于 poster', () => {
    const { ref } = resolve(
      [
        ['士兵突击/poster.jpg'],
        ['士兵突击/士兵突击.jpg'],
      ],
      ['士兵突击'],
    );
    expect(ref).toMatchObject({ source: 'dir-image' });
    // 身份只到 fileId 粒度，靠它回查即可，所以这里比的是「选中的是哪一条」
    expect(ref?.fileId).toBe('f:士兵突击/士兵突击.jpg');
  });

  it('文件名里认出来的片名也算同名（目录名常是分辨率或发行组）', () => {
    const { ref } = resolve(
      [
        ['1080p-WEB/poster.jpg'],
        ['1080p-WEB/飞行日记.jpg'],
      ],
      ['1080p-WEB', '飞行日记'],
    );
    expect(ref?.fileId).toBe('f:1080p-WEB/飞行日记.jpg');
  });

  it('某一集的剧照不会变成整部作品的封面：候选名里不含集号', () => {
    const { ref } = resolve(
      [
        ['士兵突击/士兵突击.S01E03.jpg'],
        ['士兵突击/poster.jpg'],
      ],
      ['士兵突击'],
    );
    expect(ref?.fileId).toBe('f:士兵突击/poster.jpg');
  });

  it('提示名按 poster → folder → cover → banner → fanart 取（fanart 是横版背景，只作兜底）', () => {
    expect(resolve([['a/fanart.jpg'], ['a/banner.jpg']], ['a']).ref?.fileId).toBe('f:a/banner.jpg');
    expect(resolve([['a/fanart.jpg']], ['a']).ref?.fileId).toBe('f:a/fanart.jpg');
    expect(
      resolve([['a/cover.jpg'], ['a/folder.jpg']], ['a']).ref?.fileId,
    ).toBe('f:a/folder.jpg');
  });

  it('没有同名也没有提示名时取进入候选的第一张（扫描按路径字典序产出）', () => {
    const { ref } = resolve([['x/zz.jpg'], ['x/mm.jpg'], ['x/aa.jpg']], ['x']);
    expect(ref?.fileId).toBe('f:x/zz.jpg');
  });

  it('一张可用图都没有就是 null，不返回猜出来的占位', () => {
    expect(resolve([], ['空目录']).ref).toBeNull();
  });

  it('候选名为空串或空白时不参与同名比对', () => {
    const { ref } = resolve(
      [
        ['a/poster.jpg'],
        ['a/ .jpg'],
      ],
      ['', '   ', null],
    );
    expect(ref?.fileId).toBe('f:a/poster.jpg');
  });
});

describe('可用性与代次', () => {
  it('缺失 / 需授权的图片不进候选，只累计 unusable', () => {
    const acc = createPosterAccumulator();
    feedImage(acc, image('a/poster.jpg', { availability: 'missing' }));
    feedImage(acc, image('a/folder.jpg', { availability: 'permission_required' }));
    expect(resolveDirPoster(acc, ['a'])).toBeNull();
    expect(acc.available).toBe(0);
    expect(acc.unusable).toBe(2);
  });

  it('缺省可用性按可用读，不可用的图不会挤掉可用那张', () => {
    const { ref } = resolve(
      [
        ['a/poster.jpg', { availability: 'missing' }],
        ['a/folder.jpg'],
      ],
      ['a'],
    );
    expect(ref?.fileId).toBe('f:a/folder.jpg');
  });

  it('revision 缺省按 1 读（v10 存量行没这一格），给了就照原值带出', () => {
    const missing = resolve([['a/poster.jpg']], ['a']).ref;
    const given = resolve([['b/poster.jpg', { revision: 7 }]], ['b']).ref;
    expect(missing?.revision).toBe(1);
    expect(given?.revision).toBe(7);
  });

  it('缓存键要的两段都齐：fileId 只随内容走，revision 只在内容变时 +1', () => {
    const { ref } = resolve([['a/poster.jpg', { revision: 3 }]], ['a']);
    expect(ref).toEqual({ fileId: 'f:a/poster.jpg', revision: 3, source: 'dir-image' });
  });
});

describe('候选上限', () => {
  it('超过上限只留前若干张，并如实标出被截断', () => {
    const paths = Array.from({ length: LOCAL_POSTER_MAX_CANDIDATES + 30 }, (_, i) => [
      `相册/${String(i).padStart(3, '0')}.jpg`,
    ]) as Array<[string]>;
    const { acc, ref } = resolve(paths, ['相册']);
    expect(acc.candidates).toHaveLength(LOCAL_POSTER_MAX_CANDIDATES);
    expect(acc.available).toBe(LOCAL_POSTER_MAX_CANDIDATES + 30);
    expect(posterCandidatesTruncated(acc)).toBe(true);
    expect(ref?.fileId).toBe('f:相册/000.jpg');
  });

  it('没触顶时不说「截断」（面板那句话不能白念）', () => {
    const { acc } = resolve([['a/poster.jpg'], ['a/folder.jpg']], ['a']);
    expect(posterCandidatesTruncated(acc)).toBe(false);
  });
});

describe('身份的来源档位', () => {
  it('用户挑的那一张标 user，与目录自动选出的分得开', () => {
    const candidate = {
      fileId: 'f:a/folder.jpg',
      revision: 2,
      name: 'folder.jpg',
      relativePath: 'a/folder.jpg',
    };
    expect(posterRefOf(candidate, 'user')).toEqual({
      fileId: 'f:a/folder.jpg',
      revision: 2,
      source: 'user',
    });
  });
});
