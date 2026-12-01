/**
 * 片头/片尾标记存储（B-06 / DB v8）
 *
 * 标记是「标一次、整季各版本复用」的数据，标错会一路跳到不该跳的地方，所以最要紧的五条：
 * 1. 不合理的位置根本不入库；
 * 2. 两侧边界互相吃掉时宁可丢一侧，也不留一段永远跳不对的标记；
 * 3. 清一侧不能顺手清掉另一侧，也不能把别的集一起清掉；
 * 4. 换源/换线路的同一季集要复用，且片尾按时长投影而不是硬套绝对秒；
 * 5. v7 的 kv 老数据搬表幂等，且不覆盖用户后来标的记录。
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { kvRepo } from '@/db/repositories/kvRepo';
import { mediaRepo } from '@/db/repositories/mediaRepo';
import { skipMarkRepo } from '@/db/repositories/skipMarkRepo';
import { getCalibration, listCalibrations, putCalibration } from '@/services/skipCalibration';
import { biasOf, recordBiasSample, type SkipBiasRow } from '@/services/skipBias';
import { skipMarkService, type SkipMarkTarget } from '@/services/skipMarkService';
import { EPISODE_ANY, resolveMarksFor, showRefOf, skipMarkIdOf, skipTierOf } from '@/services/skipProjection';
import type { MediaItem, SkipCalibration, SkipMarkRecord, SkipMarks } from '@/types';

import { readKv, resetAll } from './helpers';

const DURATION = 600;
const SHOW = '破刃之剑 第二季';

let seq = 0;
function nextMediaId(): string {
  seq += 1;
  return `src-${seq}:item-${seq}`;
}

function target(mediaId: string, episodeNumber: number | null = 1, title: string | null = SHOW): SkipMarkTarget {
  return { mediaId, episodeNumber, title };
}

function mediaItem(id: string, title: string): MediaItem {
  return {
    id,
    sourceId: id.split(':')[0],
    sourceItemId: id,
    title,
    titleLower: title.toLowerCase(),
    originalTitle: null,
    type: 'series',
    year: 2024,
    area: null,
    genres: [],
    tags: [],
    rating: null,
    description: '',
    posterUrl: null,
    backdropUrl: null,
    durationSec: DURATION,
    episodeCount: 12,
    updatedAt: 1_700_000_000_000,
    cachedAt: 1_700_000_000_000,
    isDemo: false,
  };
}

async function rowsOf(title = SHOW, mediaId = 'probe'): Promise<SkipMarkRecord[]> {
  return skipMarkRepo.listByShow(showRefOf(title, mediaId).showKey);
}

beforeEach(async () => {
  await resetAll();
  skipMarkService.resetCache();
});

describe('skipMarkService · 校验', () => {
  it('合法片头：落库并立刻可读，秒数与分母都取整', async () => {
    const id = nextMediaId();
    expect(await skipMarkService.markIntroEnd(target(id, 3), 85.4, 600.7)).toBe(true);

    expect(skipMarkService.marksRef(id).value?.introEndSec).toBe(85);
    const rows = await rowsOf();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ episodeNumber: 3, introEndSec: 85, refDurationSec: 601, source: 'manual' });
  });

  it('片头太短 / 落在片尾之后 / 非有限数 / 时长未知：一律拒绝，且不写任何数据', async () => {
    const id = nextMediaId();
    expect(await skipMarkService.markIntroEnd(target(id), 2, DURATION)).toBe(false);
    expect(await skipMarkService.markIntroEnd(target(id), 597, DURATION)).toBe(false);
    expect(await skipMarkService.markIntroEnd(target(id), Number.NaN, DURATION)).toBe(false);
    // 投影要有分母，时长都没报出来时不接这笔标记
    expect(await skipMarkService.markIntroEnd(target(id), 90, 0)).toBe(false);

    expect(skipMarkService.marksRef(id).value).toBeNull();
    expect(await rowsOf()).toEqual([]);
  });

  it('片尾太靠近两头：同样拒绝', async () => {
    const id = nextMediaId();
    expect(await skipMarkService.markCreditsStart(target(id), 3, DURATION)).toBe(false);
    expect(await skipMarkService.markCreditsStart(target(id), 598, DURATION)).toBe(false);
    expect(await skipMarkService.markCreditsStart(target(id), 540, DURATION)).toBe(true);
  });

  it('没有标题时也存得下：键退回 mediaId，跨源不冒充通用', async () => {
    const id = nextMediaId();
    await skipMarkService.markIntroEnd(target(id, 1, null), 90, DURATION);
    const rows = await skipMarkRepo.list();
    expect(rows[0].showKey).toBe(`m:${id}`);
    expect(rows[0].season).toBeNull();
    // 另一部无标题的条目读不到它的标记
    expect(await skipMarkService.resolve(target(nextMediaId(), 1, null), DURATION)).toBeNull();
  });
});

describe('skipMarkService · 两侧互斥', () => {
  it('新片头越过旧片尾时丢掉片尾，只留能跳的一侧', async () => {
    const id = nextMediaId();
    await skipMarkService.markCreditsStart(target(id), 540, DURATION);
    await skipMarkService.markIntroEnd(target(id), 560, DURATION);

    const marks = skipMarkService.marksRef(id).value;
    expect(marks?.introEndSec).toBe(560);
    expect(marks?.creditsStartSec).toBeNull();
    expect((await rowsOf())[0].creditsStartSec).toBeNull();
  });

  it('新片尾早于旧片头时丢掉旧片头', async () => {
    const id = nextMediaId();
    await skipMarkService.markIntroEnd(target(id), 540, DURATION);
    await skipMarkService.markCreditsStart(target(id), 500, DURATION);

    const marks = skipMarkService.marksRef(id).value;
    expect(marks?.introEndSec).toBeNull();
    expect(marks?.creditsStartSec).toBe(500);
  });

  it('两侧都标过则各自保留，重复标记只有一条记录', async () => {
    const id = nextMediaId();
    await skipMarkService.markIntroEnd(target(id), 90, DURATION);
    await skipMarkService.markCreditsStart(target(id), 540, DURATION);

    expect(skipMarkService.marksRef(id).value).toMatchObject({ introEndSec: 90, creditsStartSec: 540 });
    const rows = await rowsOf();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ introEndSec: 90, creditsStartSec: 540, verified: true });
  });
});

describe('skipMarkService · 跨版本复用', () => {
  it('换源后的同一季集直接复用：片头搬绝对秒，片尾按尾部锚点投影', async () => {
    const first = nextMediaId();
    await mediaRepo.save(mediaItem(first, SHOW));
    await skipMarkService.markIntroEnd(target(first, 2), 90, DURATION);
    await skipMarkService.markCreditsStart(target(first, 2), 540, DURATION);

    // 另一条线路/另一个源：mediaId 必然不同，但仍是「第二季第 2 集」
    const second = nextMediaId();
    const marks = await skipMarkService.resolve(target(second, 2), 540);
    expect(marks).toMatchObject({ introEndSec: 90, creditsStartSec: 480 });
    // 标记记录仍只有一条，不会为新版另开一行
    expect(await rowsOf()).toHaveLength(1);
  });

  it('各集时长不同不再被算歪：第 3 集沿用第 2 集的尾部偏移', async () => {
    const id = nextMediaId();
    await skipMarkService.markCreditsStart(target(id, 2), 540, DURATION);

    // 第 3 集没有自己的记录 → 继承第 2 集锚点，按 480s 那版的结尾倒推
    expect(await skipMarkService.resolve(target(id, 3), 480)).toMatchObject({ creditsStartSec: 420 });
  });

  it('结构不同的版本：宁可这一侧不跳，也不把片尾放到正片中间', async () => {
    const id = nextMediaId();
    // 600s 那版标在 180s 的"片尾"——多半是长片/合集冒充单季标记
    await skipMarkService.markCreditsStart(target(id, 2), 180, DURATION);

    // 本集只有这一条继承来的片尾，被判结构不同后两侧都不可用 → 整集退回不跳
    expect(await skipMarkService.resolve(target(id, 3), 500)).toBeNull();
    // 用回原来那一版仍然生效（用户标的事实）
    expect(await skipMarkService.resolve(target(id, 2), 600)).toMatchObject({ creditsStartSec: 180 });
  });

  it('本集重标片头不会丢掉继承来的片尾', async () => {
    const id = nextMediaId();
    await skipMarkService.markIntroEnd(target(id, 2), 88, DURATION);
    await skipMarkService.markCreditsStart(target(id, 2), 540, DURATION);
    // 第 3 集换了个新 OP，只重标片头
    await skipMarkService.markIntroEnd(target(id, 3), 40, 540);

    const marks = skipMarkService.marksRef(id).value;
    expect(marks).toMatchObject({ introEndSec: 40, creditsStartSec: 480 });
    const ep3 = (await rowsOf()).find((row) => row.episodeNumber === 3);
    expect(ep3).toMatchObject({ introEndSec: 40, creditsStartSec: 480, refDurationSec: 540 });
  });
});

describe('skipMarkService · 清除', () => {
  it('只清一侧：另一侧保留，且本集记录成为权威（不再继承整季锚点）', async () => {
    const id = nextMediaId();
    // 整季那条是"兜底锚点"：88 / 540
    await skipMarkService.markIntroEnd(target(id, EPISODE_ANY), 88, DURATION);
    await skipMarkService.markCreditsStart(target(id, EPISODE_ANY), 540, DURATION);
    // 第 1 集自己标过两侧
    await skipMarkService.markIntroEnd(target(id, 1), 90, DURATION);
    await skipMarkService.markCreditsStart(target(id, 1), 540, DURATION);

    await skipMarkService.clearSide(target(id, 1), 'intro', DURATION);
    // 片尾留着，片头退回 null 而不是继承整季那条 88
    expect(skipMarkService.marksRef(id).value).toMatchObject({ introEndSec: null, creditsStartSec: 540 });

    await skipMarkService.clearSide(target(id, 1), 'credits', DURATION);
    // 两侧都空 = 墓碑记录：本集明确不跳，整季锚点被挡住（所以这里不是 88/540）
    expect(skipMarkService.marksRef(id).value).toBeNull();
    const rows = await rowsOf();
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.episodeNumber === 1)).toMatchObject({
      introEndSec: null,
      creditsStartSec: null,
    });
    // 别的集不受影响，仍沿用整季锚点
    expect(await skipMarkService.resolve(target(id, 4), DURATION)).toMatchObject({
      introEndSec: 88,
      creditsStartSec: 540,
    });
  });

  it('clearMarks 删掉本集记录后，整季锚点重新生效', async () => {
    const id = nextMediaId();
    // 整季通用那条（集号 -1）当锚点
    await skipMarkService.markIntroEnd(target(id, EPISODE_ANY), 88, DURATION);
    await skipMarkService.markCreditsStart(target(id, EPISODE_ANY), 540, DURATION);
    // 第 2 集只清片头 → 本集成为权威，片尾沿用当时的解析值
    await skipMarkService.clearSide(target(id, 2), 'intro', DURATION);
    expect(await skipMarkService.resolve(target(id, 2), DURATION)).toMatchObject({
      introEndSec: null,
      creditsStartSec: 540,
    });

    await skipMarkService.clearMarks(target(id, 2), DURATION);
    expect(await rowsOf()).toHaveLength(1);
    expect(await skipMarkService.resolve(target(id, 2), DURATION)).toMatchObject({
      introEndSec: 88,
      creditsStartSec: 540,
    });
  });

  it('每个作品一份标记：换剧不会残留上一部的区间', async () => {
    const a = nextMediaId();
    const b = nextMediaId();
    await skipMarkService.markIntroEnd(target(a), 90, DURATION);

    expect(skipMarkService.marksRef(b).value).toBeNull();
    expect(await skipMarkService.resolve(target(b, 1, '另一个作品'), DURATION)).toBeNull();
    expect(skipMarkService.marksRef(a).value?.introEndSec).toBe(90);
  });
});

describe('skipMarkService · v7 kv 老数据搬表', () => {
  async function seedLegacy(mediaId: string, marks: SkipMarks): Promise<void> {
    await kvRepo.set(`skipmark:${mediaId}`, marks);
  }

  it('搬进新表：整季通用条、无分母、原 kv 行保留', async () => {
    const id = nextMediaId();
    await mediaRepo.save(mediaItem(id, SHOW));
    await seedLegacy(id, { introEndSec: 90, creditsStartSec: 540, updatedAt: 1_600_000_000_000 });

    expect(await skipMarkService.migrateLegacyKvMarks()).toEqual({ migrated: 1 });

    const rows = await rowsOf();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      episodeNumber: EPISODE_ANY,
      introEndSec: 90,
      creditsStartSec: 540,
      refDurationSec: 0,
      source: 'kv_legacy',
      originMediaId: id,
    });
    expect(rows[0].createdAt).toBe(1_600_000_000_000);
    // 降级回 v7 还要读它，所以原行不能删
    expect(await readKv<SkipMarks>(`skipmark:${id}`)).not.toBeNull();
    // 老标记在新口径下仍然生效
    expect(await skipMarkService.resolve(target(nextMediaId(), 5), DURATION)).toMatchObject({
      introEndSec: 90,
      creditsStartSec: 540,
    });
  });

  it('幂等：重复搬表不新增、也不覆盖用户后来标的记录', async () => {
    const id = nextMediaId();
    await mediaRepo.save(mediaItem(id, SHOW));
    await seedLegacy(id, { introEndSec: 90, creditsStartSec: 540, updatedAt: 1 });

    await skipMarkService.migrateLegacyKvMarks();
    await skipMarkService.markIntroEnd(target(id, 1), 120, DURATION);
    skipMarkService.resetCache();
    await skipMarkService.migrateLegacyKvMarks();

    const rows = await rowsOf();
    expect(rows).toHaveLength(2);
    const exact = rows.find((row) => row.episodeNumber === 1);
    expect(exact).toMatchObject({ introEndSec: 120, source: 'manual' });
  });

  it('空 kv / 两侧都没标：不产生记录', async () => {
    const id = nextMediaId();
    await kvRepo.set(`skipmark:${id}`, { introEndSec: null, creditsStartSec: null, updatedAt: 1 });
    await kvRepo.set('danmakuLikes:some', { a: 1 });

    expect(await skipMarkService.migrateLegacyKvMarks()).toEqual({ migrated: 0 });
    expect(await skipMarkRepo.list()).toEqual([]);
  });
});

/**
 * P1：人工校正入口。
 *
 * 面板上那三个动作（微调 / 套用整季 / 锁定）都必须落回「本集这一版」的记录，
 * 因为投影链上唯一不可覆盖的就是本集事实——微调若写成整季锚，改一集就把别集带歪了。
 */
describe('skipMarkService · 微调与整季套用（P1）', () => {
  it('微调写成本集事实：置信升满，别的集跟着改但仍算沿用', async () => {
    const id = nextMediaId();
    expect(await skipMarkService.markIntroEnd(target(id, 1), 90, DURATION)).toBe(true);
    expect(await skipMarkService.nudgeSide(target(id, 1), 'intro', 5, DURATION)).toBe(true);

    const self = await skipMarkService.resolve(target(id, 1), DURATION);
    expect(self?.introEndSec).toBe(95);
    expect(self?.intro).toMatchObject({ confidence: 1, inherited: false });

    // 同季别的集拿到的是改后的 95（头部锚定搬绝对秒），但来历仍是「沿用」
    const sibling = await skipMarkService.resolve(target(nextMediaId(), 2), DURATION);
    expect(sibling?.introEndSec).toBe(95);
    expect(sibling?.intro?.inherited).toBe(true);
  });

  it('在投影值上微调 = 固化本集：只影响这一集，源集不动', async () => {
    const id = nextMediaId();
    await skipMarkService.markIntroEnd(target(id, 1), 90, DURATION);
    // 第 2 集是另一版（660s），片头投影仍是 90，片尾按尾部锚点走
    const twin = target(nextMediaId(), 2);
    expect(await skipMarkService.nudgeSide(twin, 'intro', -10, 660)).toBe(true);

    const own = await skipMarkService.resolve(twin, 660);
    expect(own?.introEndSec).toBe(80);
    expect(own?.intro).toMatchObject({ confidence: 1, episodeNumber: 2 });
    expect((await skipMarkService.resolve(target(id, 1), DURATION))?.introEndSec).toBe(90);
  });

  it('没标过的一侧不给微调，0 秒与非法增量直接拒绝', async () => {
    const id = nextMediaId();
    await skipMarkService.markIntroEnd(target(id, 1), 90, DURATION);

    expect(await skipMarkService.nudgeSide(target(id, 1), 'credits', 5, DURATION)).toBe(false);
    expect(await skipMarkService.nudgeSide(target(id, 1), 'intro', 0, DURATION)).toBe(false);
    expect(await skipMarkService.nudgeSide(target(id, 1), 'intro', Number.NaN, DURATION)).toBe(false);
    expect(await rowsOf()).toHaveLength(1);
  });

  it('套用整季：写成整季默认锚，别的集按时长各自对齐', async () => {
    const id = nextMediaId();
    await skipMarkService.markIntroEnd(target(id, 3), 80, DURATION);
    await skipMarkService.markCreditsStart(target(id, 3), 520, DURATION);
    expect(await skipMarkService.applyToSeason(target(id, 3), DURATION)).toBe(true);

    const seasonRow = (await rowsOf()).find((row) => row.episodeNumber === EPISODE_ANY);
    expect(seasonRow).toMatchObject({ introEndSec: 80, creditsStartSec: 520, refDurationSec: DURATION });

    // 第 7 集只有 500s：片头照搬 80，片尾搬「离结尾多远」= 500 − (600 − 520)
    const other = await skipMarkService.resolve(target(nextMediaId(), 7), 500);
    expect(other?.introEndSec).toBe(80);
    expect(other?.creditsStartSec).toBe(420);
  });

  it('没有任何边界时套不进整季，也不会凭空写一条空记录', async () => {
    expect(await skipMarkService.applyToSeason(target(nextMediaId(), 1), DURATION)).toBe(false);
    expect(await skipMarkService.setLock(target(nextMediaId(), 1), true, DURATION)).toBe(false);
    expect(await rowsOf()).toEqual([]);
  });

  it('锁定与解锁只动 verified：边界秒数不变，置信随之升降一档', async () => {
    const id = nextMediaId();
    await skipMarkService.markIntroEnd(target(id, 1), 90, DURATION);
    expect((await skipMarkService.resolve(target(id, 1), DURATION))?.intro?.verified).toBe(true);

    expect(await skipMarkService.setLock(target(id, 1), false, DURATION)).toBe(true);
    const unlocked = await skipMarkService.resolve(target(id, 1), DURATION);
    expect(unlocked?.introEndSec).toBe(90);
    expect(unlocked?.intro).toMatchObject({ verified: false, confidence: 0.9 });

    await skipMarkService.setLock(target(id, 1), true, DURATION);
    expect((await skipMarkService.resolve(target(id, 1), DURATION))?.intro?.verified).toBe(true);
  });
});

describe('skipMarkService · 同指纹直传与校准叠加（P2）', () => {
  const V1 = 'sha256:v1';
  const V2 = 'sha256:v2';

  function cal(showKey: string, patch: Partial<SkipCalibration> = {}): SkipCalibration {
    return {
      digest: V2,
      showKey,
      episodeNumber: 3,
      introEndSec: 130,
      creditsStartSec: null,
      refDurationSec: 720,
      score: 0.9,
      pairs: 5,
      confidence: 0.84,
      createdAt: 1,
      updatedAt: 2,
      ...patch,
    };
  }

  it('逐字节同一份素材换个源条目播：秒数原样直传，不按尾部锚点重投影', async () => {
    const id = nextMediaId();
    const marked = { ...target(id, 3), contentDigest: V1 };
    await skipMarkService.markIntroEnd(marked, 90, DURATION);
    await skipMarkService.markCreditsStart(marked, 540, DURATION);

    const twin = { ...target(nextMediaId(), 3, SHOW), contentDigest: V1 };
    const marks = await skipMarkService.resolve(twin, 700);
    expect(marks?.introEndSec).toBe(90);
    // 有分母又要跨时长的话片尾会算成 700 − (600 − 540) = 640；同一份文件不该挪
    expect(marks?.creditsStartSec).toBe(540);
    expect(marks?.intro).toMatchObject({ confidence: 1, inherited: false });
  });

  it('在线播放没有指纹：回到投影口径，疑似档就交给人点', async () => {
    const id = nextMediaId();
    await skipMarkService.markIntroEnd({ ...target(id, 3), contentDigest: V1 }, 90, DURATION);
    const marks = await skipMarkService.resolve(target(nextMediaId(), 3, SHOW), 630);
    expect(marks?.intro).toMatchObject({ confidence: 0.68, verified: true });
    expect(skipTierOf(marks!.intro!.confidence)).toBe('inherited');
  });

  it('记录里的指纹是"标在哪一版上"：换版本落笔就跟着换', async () => {
    const id = nextMediaId();
    await skipMarkService.markIntroEnd({ ...target(id, 3), contentDigest: V1 }, 90, DURATION);
    expect((await rowsOf())[0].originDigest).toBe(V1);
    await skipMarkService.markIntroEnd({ ...target(id, 3), contentDigest: V2 }, 110, 660);
    const row = (await rowsOf())[0];
    expect(row).toMatchObject({ originDigest: V2, introEndSec: 110, refDurationSec: 660 });
  });

  it('校准行写进来后不必重进播放页：invalidate 立刻把胶囊换成量出来的秒数', async () => {
    const id = nextMediaId();
    await skipMarkService.markIntroEnd(target(id, 3), 90, DURATION);
    const other = { ...target(nextMediaId(), 3, SHOW), contentDigest: V2 };
    const showKey = showRefOf(SHOW, other.mediaId).showKey;
    // 投影差 20%，落在疑似档（不自动跳），正好是校准该接手的形状
    expect((await skipMarkService.resolve(other, 720))?.intro?.confidence).toBe(0.45);
    await putCalibration(cal(showKey));
    // 首轮读取已把"这一版没校准过"记进缓存，不该让用户白等一次 kv 点查
    expect((await skipMarkService.resolve(other, 720))?.intro?.source).toBe('manual');
    await skipMarkService.invalidateCalibration(V2);
    expect(skipMarkService.marksRef(other.mediaId).value?.intro).toMatchObject({
      sec: 130,
      source: 'frame_match',
      confidence: 0.84,
    });
  });

  it('批量重算只清机器那层：人工记录一条不少，投影值重新长回来', async () => {
    const id = nextMediaId();
    await skipMarkService.markIntroEnd(target(id, 3), 90, DURATION);
    const other = { ...target(nextMediaId(), 3, SHOW), contentDigest: V2 };
    await putCalibration(cal(showRefOf(SHOW, other.mediaId).showKey));
    await skipMarkService.invalidateCalibration(V2);
    expect((await skipMarkService.resolve(other, 720))?.intro?.source).toBe('frame_match');

    expect(await skipMarkService.resetDerivedMarks(showRefOf(SHOW, other.mediaId).showKey)).toBe(1);
    const back = await skipMarkService.resolve(other, 720);
    expect(back?.intro).toMatchObject({ sec: 90, source: 'manual' });
    expect(await getCalibration(V2)).toBeNull();
    expect(await rowsOf()).toHaveLength(1);
  });

  it('批量重算按作品清：别的剧的校准行还在', async () => {
    await putCalibration(cal('s:别的剧#1', { digest: 'sha256:keep' }));
    await putCalibration(cal(showRefOf(SHOW, 'probe').showKey, { digest: 'sha256:v9' }));
    expect(await skipMarkService.resetDerivedMarks(showRefOf(SHOW, 'probe').showKey)).toBe(1);
    expect((await listCalibrations()).map((row) => row.digest)).toEqual(['sha256:keep']);
  });

  it('批量删除同步内存槽位：库删了胶囊不能还挂着', async () => {
    const id = nextMediaId();
    await skipMarkService.markIntroEnd(target(id, 3), 90, DURATION);
    await skipMarkService.resolve(target(id, 3), DURATION);
    expect(skipMarkService.marksRef(id).value?.introEndSec).toBe(90);

    const rows = await rowsOf();
    expect(await skipMarkService.deleteRecords(rows)).toBe(1);
    expect(await rowsOf()).toEqual([]);
    expect(skipMarkService.marksRef(id).value).toBeNull();
  });
});

describe('skipMarkService · 线路偏置闭环（P2）', () => {
  const LINE_A = 'src1|item-a|资源线路A';
  const LINE_B = 'src1|item-a|备用线路B';

  it('改继承来的位置才采样本：改自己标过的值是个人习惯，不是线路规律', async () => {
    const id = nextMediaId();
    const showKey = showRefOf(SHOW, id).showKey;
    await skipMarkService.markIntroEnd({ ...target(id, 1), biasKey: LINE_A }, 90, DURATION);
    // 本集已有人工值（90），再挪到 100 不该进样本池
    await skipMarkService.markIntroEnd({ ...target(id, 1), biasKey: LINE_A }, 100, DURATION);
    expect(await biasOf(showKey, LINE_A)).toBeNull();
    expect((await kvRepo.keys()).filter((key) => key.startsWith('skipbias:'))).toEqual([]);

    // 换一集：继承来的 100 挪到 130 —— 这才是这条线路的系统性差值
    const ep2 = { ...target(nextMediaId(), 2, SHOW), biasKey: LINE_A };
    expect(await skipMarkService.markIntroEnd(ep2, 130, DURATION)).toBe(true);
    const row = await readKv<SkipBiasRow>(`skipbias:${showKey}|${LINE_A}`);
    expect(row?.intro).toEqual([30]);
  });

  it('攒够样本后同线路的继承值自动平移，并抬到可自动跳那档', async () => {
    const id = nextMediaId();
    const showKey = showRefOf(SHOW, id).showKey;
    await skipMarkService.markIntroEnd({ ...target(id, 1), biasKey: LINE_B }, 90, DURATION);
    for (const delta of [20, 22, 19]) {
      expect(await recordBiasSample(showKey, LINE_A, 'intro', delta)).toBe(true);
    }
    const marks = await skipMarkService.resolve(
      { ...target(nextMediaId(), 2, SHOW), biasKey: LINE_A },
      DURATION,
    );
    expect(marks?.intro).toMatchObject({ sec: 110, biasSec: 20, inherited: true });
    expect(skipTierOf(marks!.intro!.confidence)).toBe('inherited');
  });

  it('锚点本来就出自这条线路：不再叠加偏置，否则越学越偏', async () => {
    const id = nextMediaId();
    const showKey = showRefOf(SHOW, id).showKey;
    // 参照系标在 B 线上（90s 片头），A 线同一季集开头多塞 20s，学出来的偏置是 +20
    await skipMarkService.markIntroEnd({ ...target(id, 1), biasKey: LINE_B }, 90, DURATION);
    for (let i = 0; i < 3; i += 1) {
      expect(await recordBiasSample(showKey, LINE_A, 'intro', 20)).toBe(true);
    }
    // 第 2 集这条 110 就是在 A 线上量的，已经含了这条线路的偏移
    const native = { ...target(nextMediaId(), 2, SHOW), biasKey: LINE_A };
    await skipMarkService.markIntroEnd(native, 110, DURATION);
    expect((await skipMarkRepo.get(skipMarkIdOf(showKey, 2)))?.originLine).toBe(LINE_A);

    // 第 3 集继承的是这条 A 线原生锚点（更新时间最新），再平移一次就成了 130 —— 重复计费
    const sameLine = await skipMarkService.resolve(
      { ...target(nextMediaId(), 3, SHOW), biasKey: LINE_A },
      DURATION,
    );
    expect(sameLine?.intro).toMatchObject({ sec: 110, episodeNumber: 2 });
    expect(sameLine?.intro?.biasSec).toBeUndefined();

    // 只剩跨线路锚点可用时（本集/它集都没在 A 线标过），学到的 +20 才该补上
    const crossLine = resolveMarksFor((await rowsOf()).filter((r) => r.episodeNumber === 1), 7, DURATION, {
      bias: { intro: 20 },
      lineKey: LINE_A,
    });
    expect(crossLine?.intro).toMatchObject({ sec: 110, biasSec: 20 });
  });

  it('没有线路键（本地文件、解析不出线路）不参与偏置', async () => {
    const id = nextMediaId();
    await skipMarkService.markIntroEnd(target(id, 1), 90, DURATION);
    await skipMarkService.markIntroEnd(target(nextMediaId(), 2, SHOW), 110, DURATION);
    expect(await skipMarkRepo.count()).toBe(2);
    expect((await kvRepo.keys()).filter((key) => key.startsWith('skipbias:'))).toEqual([]);
    expect((await rowsOf()).every((row) => row.originLine === null)).toBe(true);
  });
});
