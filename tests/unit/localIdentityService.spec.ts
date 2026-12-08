import { describe, expect, it } from 'vitest';

import {
  buildReviewItems,
  createIdentityAccumulator,
  feedVideo,
  identityOfVideos,
  resolveIdentity,
} from '@/services/localIdentityService';
import type { LocalFileEntry, LocalParseOverride } from '@/types';

/**
 * 目录级身份聚合（MD-01 批次 B + 批次 C 的确认优先）。
 *
 * 这里钉的是「什么时候才敢开口」而不是「算得准不准」：每一例都在问
 * **证据够不够把这一格写成事实**。认不出而留 `null` 永远是对的，
 * 认不出却填了个像样的值才是缺陷，所以反例（`toBeNull`）比正例多。
 *
 * 批次 C 那一段还钉一件事：**徽标上的数字与面板里要过目的行数必须来自同一条规则**
 * （`identityOfVideos().needsReviewCount` 对比 `buildReviewItems()` 的非 `ok` 行）。
 * 两处差一个数，用户就有理由怀疑其中一处在猜。
 */

/** 只关心 `relativePath`：其余字段给足形状即可，聚合不读它们 */
function video(relativePath: string): LocalFileEntry {
  return {
    id: `f:${relativePath}`,
    rootId: 'r1',
    relativePath,
    name: relativePath.slice(relativePath.lastIndexOf('/') + 1),
    ext: 'mkv',
    kind: 'video',
    documentId: `doc:${relativePath}`,
    mimeType: 'video/x-matroska',
    size: 1,
    mtimeMs: 1,
    firstSeenAt: 1,
    lastSeenAt: 1,
    lastScanId: 'run-1',
  };
}

const identityOf = (...paths: string[]) => identityOfVideos(paths.map(video));

describe('剧集判定', () => {
  it('≥2 个不同集号才算剧集，并给出集数', () => {
    const r = identityOf('士兵突击/S01E01.mkv', '士兵突击/S01E02.mkv', '士兵突击/S01E03.mkv');
    expect(r).toMatchObject({ mediaKind: 'series', episodeCount: 3, parseConfidence: 'high' });
  });

  it('纯数字命名算得出集数，但把握度只到 medium（是「数出来像」不是「写了第几集」）', () => {
    const r = identityOf('老友记/01.mkv', '老友记/02.mkv', '老友记/03.mkv');
    expect(r).toMatchObject({ mediaKind: 'series', episodeCount: 3, parseConfidence: 'medium' });
  });

  it('同一集的两个版本算 1 集，不重复计数', () => {
    const r = identityOf('狂飙/S01E01.1080p.mkv', '狂飙/S01E01.720p.mkv');
    expect(r).toMatchObject({ mediaKind: 'series', episodeCount: 1 });
  });

  it('PL-01：版本数按单集最多文件数算，判不出集号时留 null 而不是 1', () => {
    const r = identityOf('狂飙/S01E01.1080p.mkv', '狂飙/S01E01.720p.mkv', '狂飙/S01E02.mkv');
    expect(r).toMatchObject({
      episodeCount: 2,
      multiVersionEpisodes: 1,
      maxVersionsPerEpisode: 2,
      versionCount: 2,
    });
    const unknown = identityOf('随手拍/a.mkv', '随手拍/b.mkv');
    expect(unknown).toMatchObject({
      episodeCount: null,
      multiVersionEpisodes: null,
      versionCount: null,
    });
  });

  it('只有一个文件且它写了集号时算剧集：`S01E02` 是文件名自证的', () => {
    const r = identityOf('某剧/S01E02.mkv');
    expect(r).toMatchObject({ mediaKind: 'series', episodeCount: 1, parseConfidence: 'high' });
  });

  it('裸数字的单文件不定类型：`01.mkv` 可能是单集也可能是一集', () => {
    const r = identityOf('某剧/01.mkv');
    expect(r.mediaKind).toBeNull();
    expect(r).toMatchObject({ episodeCount: 1, parseConfidence: 'medium' });
  });

  it('任一文件认不出集号时，集数交回 null（把认不出的算成不存在是假话）', () => {
    const r = identityOf('士兵突击/S01E01.mkv', '士兵突击/S01E02.mkv', '士兵突击/花絮.mp4');
    expect(r.episodeCount).toBeNull();
    expect(r.mediaKind).toBe('series');
    expect(r.needsReviewCount).toBe(1);
  });
});

describe('电影判定', () => {
  it('目录里只有一个视频且全无季集证据时算电影', () => {
    const r = identityOf('盗梦空间/Inception.2010.1080p.x264.mkv');
    expect(r).toMatchObject({ mediaKind: 'movie', year: 2010, episodeCount: null });
  });

  it('多个视频但都没有集号时不定类型：多版本与未命名剧集分不清', () => {
    const r = identityOf('片库/正片.mkv', '片库/导演剪辑版.mkv');
    expect(r.mediaKind).toBeNull();
    expect(r.episodeCount).toBeNull();
  });

  it('单文件但名字读不出片名也不读得出年份时不算电影（`a.mp4` 是一段素材，不是一部电影）', () => {
    const r = identityOf('随手拍/a.mp4');
    expect(r).toMatchObject({ mediaKind: null, year: null, parseConfidence: 'low' });
  });
});

describe('年份一致', () => {
  it('全部文件指向同一年才写年份', () => {
    const r = identityOf('Round 6/Round.6.2021.S01E01.mkv', 'Round 6/Round.6.2021.S01E02.mkv');
    expect(r.year).toBe(2021);
  });

  it('两个不同年份 = 矛盾 → null，并把带年份的文件全部送去确认', () => {
    const r = identityOf('混库/A.2019.1080p.mkv', '混库/B.2021.1080p.mkv');
    expect(r.year).toBeNull();
    expect(r.needsReviewCount).toBe(2);
  });

  it('只有一个文件有年份时照样采用（一致不要求多样本，只要没有反证）', () => {
    const r = identityOf('某片/正片 1997.mkv', '某片/评论音轨.mp4');
    expect(r.year).toBe(1997);
  });

  it('没有任何年份证据就是 null，不用 0 冒充', () => {
    expect(identityOf('某剧/第2集.mp4').year).toBeNull();
  });
});

describe('文件名片名一致', () => {
  it('≥2 个文件给出同样的片名才采纳，且保留原样大小写', () => {
    const r = identityOf('破事/The.Exorcist.1973.S01E01.mkv', '破事/The.Exorcist.1973.S01E02.mkv');
    expect(r.parsedTitle).toBe('The Exorcist');
  });

  it('大小写不同算同一个片名，显示取第一次出现的写法', () => {
    const r = identityOf('破事/Foo.Bar 2010 S01E01.mkv', '破事/FOO.BAR 2010 S01E02.mkv');
    expect(r.parsedTitle).toBe('Foo Bar');
  });

  it('只有一个文件说得出片名时不采纳（单样本谈不上一致）', () => {
    const r = identityOf('某剧/某某剧.S01E01.mkv', '某剧/S01E02.mkv');
    expect(r.parsedTitle).toBeNull();
  });

  it('片名互相矛盾时交回 null，不取第一个', () => {
    const r = identityOf('某剧/A片.S01E01.mkv', '某剧/B片.S01E02.mkv');
    expect(r.parsedTitle).toBeNull();
  });
});

describe('把握度与待确认数', () => {
  it('整目录都没有可用证据时是 low，且每个文件都要确认', () => {
    const r = identityOf('未命名/录像1.mp4', '未命名/录像2.mp4');
    expect(r).toMatchObject({
      year: null, mediaKind: null, episodeCount: null, parsedTitle: null, parseConfidence: 'low',
    });
    // 裸中文名的片名候选各写各的 → 矛盾；`录像1` 这种带数字的名也不算集号证据
    expect(r.needsReviewCount).toBe(2);
  });

  it('一部命名整齐的剧集里混一个花絮：类型站得住，但集数与把握度让位给待确认数', () => {
    const acc = createIdentityAccumulator();
    for (const p of ['士兵突击/S01E01.mkv', '士兵突击/S01E02.mkv', '士兵突击/extra.mkv']) {
      feedVideo(acc, video(p));
    }
    const r = resolveIdentity(acc);
    expect(r.mediaKind).toBe('series');
    // 集数说不准（有一个文件没认出集号），所以 `high` 的门槛不满足——但不会被压成 `low`
    expect(r.episodeCount).toBeNull();
    expect(r.parseConfidence).toBe('medium');
    expect(r.needsReviewCount).toBe(1);
  });

  it('空目录（没有视频）不给出任何结论', () => {
    expect(resolveIdentity(createIdentityAccumulator())).toEqual({
      year: null, mediaKind: null, episodeCount: null, parsedTitle: null,
      parseConfidence: 'low', needsReviewCount: 0,
      multiVersionEpisodes: null, maxVersionsPerEpisode: null, versionCount: null,
    });
  });

  it('根目录下的散文件同样能聚合（dirPath 为空串不影响解析）', () => {
    const r = identityOf('电影 A 2000.mkv');
    expect(r).toMatchObject({ mediaKind: 'movie', year: 2000 });
  });
});

describe('用户确认优先（MD-01 批次 C / 决策 X4）', () => {
  /** 带代次的条目：改名不换 `id` 也不加代次，换内容才加（`revision` 由扫描侧维护） */
  function fileOf(relativePath: string, over: Partial<LocalFileEntry> = {}): LocalFileEntry {
    return { ...video(relativePath), ...over };
  }

  function overrideOf(
    fileId: string,
    patch: LocalParseOverride['patch'],
    over: Partial<LocalParseOverride> = {},
  ): LocalParseOverride {
    return {
      fileId,
      rootId: 'r1',
      relativePath: '',
      name: '',
      revision: 1,
      patch,
      confirmedAt: 1_000,
      ...over,
    };
  }

  it('确认过的那几格盖过推断，把握度记成 `user` 而不是 high', () => {
    // `a.mp4` 本身读不出片名也读不出年份 → 无确认时是 low，且整条都要过目
    const entry = fileOf('随手拍/a.mp4');
    const bare = identityOfVideos([entry]);
    expect(bare).toMatchObject({ mediaKind: null, parseConfidence: 'low', needsReviewCount: 1 });

    const confirmed = identityOfVideos([entry], [overrideOf(entry.id, { year: 1994, title: '活着' })]);
    expect(confirmed).toMatchObject({
      year: 1994,
      parsedTitle: '活着',
      mediaKind: 'movie',
      parseConfidence: 'user',
      needsReviewCount: 0,
    });
  });

  it('重扫（同一条目再算一遍）不会被文件名推断覆盖：确认是事实，不是选票', () => {
    const entry = fileOf('沙丘/Dune.2021.mkv');
    const override = overrideOf(entry.id, { year: 2019 });

    const first = identityOfVideos([entry], [override]);
    const again = identityOfVideos([entry], [override]);

    expect(first.year).toBe(2019);
    expect(again).toEqual(first);
    // 文件名里那个 2021 不再参与「一致/矛盾」判定：只有一方说话时也不许把它重新捡回来
    expect(again.needsReviewCount).toBe(0);
  });

  it('改名后确认照样生效（`fileId` 不变、代次不变）', () => {
    const before = fileOf('沙丘/Dune.2021.1080p.mkv');
    const override = overrideOf(before.id, { title: '沙丘', year: 2021 });
    // 用户重命名文件：条目身份与代次都没动，只有名字换了
    const after = fileOf('沙丘/沙丘.mp4', { id: before.id, name: '沙丘.mp4', ext: 'mp4' });

    expect(identityOfVideos([after], [override])).toMatchObject({
      parsedTitle: '沙丘',
      year: 2021,
      parseConfidence: 'user',
    });
  });

  it('内容换了（代次不一致）→ 确认本轮作废、重新进待确认队列，但行留着', () => {
    const entry = fileOf('沙丘/Dune.2021.mkv', { revision: 3 });
    const stale = overrideOf(entry.id, { year: 1994 }, { revision: 2 });

    const r = identityOfVideos([entry], [stale]);
    // 过期确认不参与判定：把 1994 顶在屏幕上，说的是用户没再说过的话
    expect(r.year).toBe(2021);
    expect(r.parseConfidence).not.toBe('user');
    expect(r.needsReviewCount).toBe(1);

    const [item] = buildReviewItems([entry], [stale]);
    expect(item).toMatchObject({ stale: true, reason: 'stale' });
    // 面板仍看得见上次确认——一次内容变化不该把用户说过的话抹掉
    expect(item?.override).toEqual(stale);
    expect(item?.effective.year).toBe(2021);
  });

  it('明确写「没有」（patch 里是 null）算说过话，与「这格没动」区分得开', () => {
    const entry = fileOf('沙丘/Dune.2021.mkv');
    expect(identityOfVideos([entry], [overrideOf(entry.id, {})]).parseConfidence).toBe('user');
    // 用户说「这目录没年份」：解析出来的 2021 不许再自己冒回来
    expect(identityOfVideos([entry], [overrideOf(entry.id, { year: null })])).toMatchObject({
      year: null,
      parseConfidence: 'user',
      needsReviewCount: 0,
    });
    // 只写了年份这一格，其余仍由解析器说话：面板里那格的生效值等于解析原判
    const [item] = buildReviewItems([entry], [overrideOf(entry.id, { year: null })]);
    expect(item?.effective.title).toBe(item?.parsed.title);
    // 单文件目录的片名要「至少两个文件说过同样的话」才成立，所以整目录的 `parsedTitle` 仍是 null
    expect(item?.parsed.title).toBe('Dune');
    expect(identityOfVideos([entry], [overrideOf(entry.id, { year: null })]).parsedTitle).toBeNull();
  });

  it('同目录里几次确认的时刻不同：最后写的那次算', () => {
    // 确认表里一个 `fileId` 只有一行（重复写就是改口），跨文件的多次确认才需要比时刻
    const early = fileOf('沙丘/Dune.2021.mkv');
    const later = fileOf('沙丘/Dune.2021.1080p.mkv');

    const r = identityOfVideos(
      [early, later],
      [
        overrideOf(early.id, { year: 1994 }, { confirmedAt: 100 }),
        overrideOf(later.id, { year: 2030 }, { confirmedAt: 900 }),
      ],
    );

    expect(r.year).toBe(2030);
    expect(r.needsReviewCount).toBe(0);
    // 反过来排（后写的在前）结果不变：比的是 `confirmedAt`，不是数组顺序
    const flipped = identityOfVideos(
      [early, later],
      [
        overrideOf(later.id, { year: 2030 }, { confirmedAt: 900 }),
        overrideOf(early.id, { year: 1994 }, { confirmedAt: 100 }),
      ],
    );
    expect(flipped.year).toBe(2030);
  });

  it('待确认清单的行数与徽标数用的是同一条规则', () => {
    const entries = [
      fileOf('士兵突击/S01E01.mkv'),
      fileOf('士兵突击/S01E02.mkv'),
      fileOf('士兵突击/花絮.mp4'),
    ];
    const overrides = [overrideOf(entries[2]?.id ?? '', { title: '花絮' })];

    const identity = identityOfVideos(entries, overrides);
    const items = buildReviewItems(entries, overrides);

    expect(items.filter((i) => i.reason !== 'ok')).toHaveLength(identity.needsReviewCount);
    // 认不出的那条（`花絮.mp4` 读不出集号）仍在队列里，整目录的类型却已站得住
    expect(items.map((i) => i.reason)).toEqual(['ok', 'ok', 'ok']);
    expect(identity).toMatchObject({ mediaKind: 'series', parseConfidence: 'user' });
  });

  it('年份各执一词时，带年份的文件全部进队列，读不出的那条本来也在队列里', () => {
    const entries = [
      fileOf('混装/Dune.2021.mkv'),
      fileOf('混装/Blade.2019.mkv'),
      fileOf('混装/无名.mp4'),
    ];

    const identity = identityOfVideos(entries);
    const items = buildReviewItems(entries);

    expect(identity.year).toBeNull();
    // 2 个互相矛盾的证据 + 1 个本来就认不出来的：徽标念 3，面板也列 3 行
    expect(identity.needsReviewCount).toBe(3);
    expect(items.map((i) => i.reason)).toEqual(['year-conflict', 'year-conflict', 'low']);
    expect(items.filter((i) => i.reason !== 'ok')).toHaveLength(identity.needsReviewCount);
  });

  it('字幕/nfo 不喂进聚合：面板只列视频（口径同投影）', () => {
    const sidecar = { ...fileOf('士兵突击/S01E01.zh.srt'), kind: 'subtitle' as const };
    const items = buildReviewItems([sidecar]);
    // 侧车文件即便由调用方误传进来，也只是单独一行，不会替目录定类型
    expect(items).toHaveLength(1);
    expect(items[0]?.reason).toBe('ok');
  });
});
