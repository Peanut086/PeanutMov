import { beforeEach, describe, expect, it } from 'vitest';

import { withTx } from '@/db/index';
import { historyRepo } from '@/db/repositories/historyRepo';
import { kvRepo } from '@/db/repositories/kvRepo';
import { playbackProgressRepo } from '@/db/repositories/playbackProgressRepo';
import { KV_KEY_PL_PROGRESS_PROJECTED } from '@/db/kvKeys';
import {
  downloadProgressKeyOf,
  listEpisodeProgressMarks,
  localFileVersionKeyOf,
  lookupVersionProgress,
  markAvailability,
  projectFromHistory,
  recordProgress,
  resolveVersionProgress,
  resolveVersionResume,
  showKeyOf,
  versionKeyOf,
  webProgressKeyOf,
  type PlaybackIdentity,
} from '@/services/playbackProgressService';
import { EPISODE_ANY } from '@/services/skipProjection';

import { resetAll } from '../unit/helpers';

/**
 * 逐版本进度服务（PL-02 批次 B/D/E/F）
 *
 * 这里锁的是「键算得对不对」和「读该不该命中」——界面只吃这两件的结论。
 * 键算错会把两个版本并成一行（丢进度），命中判错会把 A 集的位置安到 B 集，
 * 两者都不会报错，所以只能靠断言钉。
 */

const NOW = 1_700_000_000_000;

const WEB: PlaybackIdentity = {
  origin: 'web',
  sourceId: 'src-a',
  mediaId: 'src-a:m1',
  episodeId: 'src-a:m1:0:3',
  episodeNumber: 3,
  lineId: 'src-a:m1:0',
  title: '士兵突击',
};

const DOWNLOAD: PlaybackIdentity = {
  origin: 'download',
  sourceId: 'src-a',
  mediaId: 'src-a:m1',
  episodeId: 'src-a:m1:0:3',
  episodeNumber: 3,
  taskId: 'task-1',
  title: '士兵突击',
};

describe('版本键与作品键（决策 U1/U2/U5）', () => {
  it('三族各一个键，互不相同且稳定', () => {
    expect(localFileVersionKeyOf('file-1')).toBe(versionKeyOf({ origin: 'local', fileId: 'file-1' }));
    expect(downloadProgressKeyOf('task-1')).toBe(versionKeyOf(DOWNLOAD));
    expect(webProgressKeyOf('src-a', 'src-a:m1', 'src-a:m1:0:3')).toBe(versionKeyOf(WEB));
    expect(new Set([localFileVersionKeyOf('x'), downloadProgressKeyOf('x'), webProgressKeyOf('s', 'm', 'x')].values()).size).toBe(3);
  });

  it('缺必需格 → 算不出键（不硬造一个假身份）', () => {
    expect(versionKeyOf({ origin: 'local' })).toBeNull();
    expect(versionKeyOf({ origin: 'download' })).toBeNull();
    expect(versionKeyOf({ origin: 'web', sourceId: 's', mediaId: 'm' })).toBeNull();
  });

  it('决策 U5：本地键不含 revision，同一文件换了修订仍是同一行', async () => {
    await resetAll();
    const base = { origin: 'local' as const, fileId: 'file-1', rootId: 'root-1', title: '同一片' };
    expect(await recordProgress({ ...base, positionSec: 100, durationSec: 600, finished: false, fileRevision: 1 })).toBe('created');
    expect(await recordProgress({ ...base, positionSec: 300, durationSec: 600, finished: false, fileRevision: 2 })).toBe('updated');
    expect(await playbackProgressRepo.count()).toBe(1);
    const row = await playbackProgressRepo.get(localFileVersionKeyOf('file-1'));
    expect(row?.fileRevision).toBe(2);
    expect(row?.positionSec).toBe(300);
  });

  it('作品键只认标题：同源与异源的同名剧集落在同一个 showKey', () => {
    expect(showKeyOf({ ...WEB, sourceId: 'src-b', mediaId: 'src-b:m9' })).toBe(showKeyOf(WEB));
    // 标题解析不出作品时退成 m:<mediaId>，跨源认不了亲（本批接受的范围）
    expect(showKeyOf({ origin: 'web', mediaId: 'src-a:raw', title: '  ' })).toBe('m:src-a:raw');
    expect(showKeyOf({ ...WEB, title: '士兵突击 第二季' })).not.toBe(showKeyOf(WEB));
  });
});

describe('recordProgress 写入语义（决策 U4/U7，验收 1/9）', () => {
  beforeEach(async () => {
    await resetAll();
  });

  it('位置或时长不可信 → 不写，返回 skipped_no_key', async () => {
    const bad = [
      { positionSec: Number.NaN, durationSec: 600 },
      { positionSec: -5, durationSec: 600 },
      { positionSec: 100, durationSec: 0 },
      { positionSec: 100, durationSec: Number.NaN },
    ];
    for (const snap of bad) {
      expect(await recordProgress({ ...WEB, ...snap, finished: false })).toBe('skipped_no_key');
    }
    expect(await playbackProgressRepo.count()).toBe(0);
  });

  it('同一集两个版本各记各的，互不覆盖（验收 1）', async () => {
    await recordProgress({ ...DOWNLOAD, taskId: 'task-1', positionSec: 120, durationSec: 600, finished: false });
    await recordProgress({ ...DOWNLOAD, taskId: 'task-2', positionSec: 480, durationSec: 600, finished: false });
    expect(await playbackProgressRepo.count()).toBe(2);
    expect((await playbackProgressRepo.get(downloadProgressKeyOf('task-1')))?.positionSec).toBe(120);
    expect((await playbackProgressRepo.get(downloadProgressKeyOf('task-2')))?.positionSec).toBe(480);
  });

  it('哨兵补齐：电影/未知集号写 -1，非本地链路的 rootId 写空串（验收 9）', async () => {
    await recordProgress({ origin: 'web', sourceId: 's', mediaId: 's:m', episodeId: 's:m:e', title: '某电影', positionSec: 10, durationSec: 600, finished: false });
    await recordProgress({ ...DOWNLOAD, positionSec: 10, durationSec: 600, finished: false });
    const movie = await playbackProgressRepo.get(versionKeyOf({ origin: 'web', sourceId: 's', mediaId: 's:m', episodeId: 's:m:e' })!);
    const dl = await playbackProgressRepo.get(downloadProgressKeyOf('task-1'));
    expect(movie?.episodeNumber).toBe(EPISODE_ANY);
    expect(dl?.rootId).toBe('');
    expect(dl?.episodeNumber).toBe(3);
    // 两行的索引格都不是 null，否则整行会静默漏出 by-show-episode / by-root
    expect([movie?.rootId, dl?.rootId, movie?.episodeNumber, dl?.episodeNumber].every((v) => v !== null)).toBe(true);
  });

  it('完播结论原样入库，不从位置反推（AC-51 口径）', async () => {
    await recordProgress({ ...WEB, positionSec: 0, durationSec: 600, finished: true });
    const row = await playbackProgressRepo.get(webProgressKeyOf(WEB.sourceId!, WEB.mediaId!, WEB.episodeId!));
    expect(row).toMatchObject({ finished: true, positionSec: 0 });
  });
});

describe('读优先级与闸门（决策 U8，批次 D）', () => {
  beforeEach(async () => {
    await resetAll();
  });

  it('① 同版本命中优先于同集兄弟版本', async () => {
    await recordProgress({ ...DOWNLOAD, taskId: 'task-1', positionSec: 300, durationSec: 600, finished: false });
    await recordProgress({ ...DOWNLOAD, taskId: 'task-2', positionSec: 100, durationSec: 600, finished: false });
    const hit = await resolveVersionProgress({ ...DOWNLOAD, taskId: 'task-2' }, 600);
    expect(hit).toMatchObject({ matchedBy: 'version', positionSec: 100, origin: 'download' });
  });

  it('② 换任务时借同集其他版本，时长可比才借', async () => {
    await recordProgress({ ...DOWNLOAD, taskId: 'task-1', positionSec: 300, durationSec: 600, finished: false });
    const borrowed = await resolveVersionProgress({ ...DOWNLOAD, taskId: 'task-new' }, 600);
    expect(borrowed).toMatchObject({ matchedBy: 'sibling', positionSec: 300 });

    // 时长差 >5%：秒位直传就是猜，本批不换算（决策 U8）→ 不借
    expect(await resolveVersionProgress({ ...DOWNLOAD, taskId: 'task-new' }, 900)).toBeNull();
    // 当前时长未知 → 分母都没有，同样不借
    expect(await resolveVersionProgress({ ...DOWNLOAD, taskId: 'task-new' }, null)).toBeNull();
  });

  it('集号未知（电影/未知集）不做兄弟借用：同一作品里互相冒充就是错', async () => {
    await recordProgress({ origin: 'web', sourceId: 'a', mediaId: 'a:m1', episodeId: 'a:m1:e1', title: '第一部', positionSec: 400, durationSec: 600, finished: false });
    const hit = await resolveVersionProgress({ origin: 'web', sourceId: 'b', mediaId: 'b:m2', episodeId: 'b:m2:e9', title: '第一部' }, 600);
    expect(hit).toBeNull();
  });

  it('resolveVersionResume 沿用 5%~95% 闸门，但命中过判定就不再回退历史', async () => {
    await recordProgress({ ...WEB, positionSec: 300, durationSec: 600, finished: false });
    expect(await resolveVersionResume(WEB, 600)).toEqual({ startSec: 300, matchedBy: 'version' });

    // 刚开头：位置不该续播，但 matchedBy 照实给出——调用方据此别再拿更旧的 history 覆盖
    await recordProgress({ ...WEB, positionSec: 20, durationSec: 600, finished: false });
    expect(await resolveVersionResume(WEB, 600)).toEqual({ startSec: 0, matchedBy: 'version' });

    await recordProgress({ ...WEB, positionSec: 0, durationSec: 600, finished: true });
    expect(await resolveVersionResume(WEB, 600)).toEqual({ startSec: 0, matchedBy: 'version' });
  });

  it('版本表全空时两级都未命中，调用方按老口径续跑', async () => {
    expect(await resolveVersionProgress(WEB, 600)).toBeNull();
    expect(await resolveVersionResume(WEB, 600)).toEqual({ startSec: 0, matchedBy: null });
  });
});

describe('历史补建 projectFromHistory（决策 V3，批次 E）', () => {
  const history = (overrides: Partial<import('@/types').HistoryRecord> = {}): import('@/types').HistoryRecord => ({
    id: 'src-a:m1',
    sourceId: 'src-a',
    mediaId: 'src-a:m1',
    episodeId: 'src-a:m1:0:3',
    episodeNumber: 3,
    title: '士兵突击',
    posterUrl: null,
    positionSec: 240,
    durationSec: 600,
    progress: 0.4,
    finished: false,
    totalEpisodes: 30,
    createdAt: NOW - 86_400_000,
    updatedAt: NOW - 86_400_000,
    ...overrides,
  });

  beforeEach(async () => {
    await resetAll();
  });

  it('一条带集号的历史补出一行 web 进度，时刻沿用历史行（不然昨天的看会被当成刚看过）', async () => {
    await historyRepo.save(history());
    const report = await projectFromHistory({ force: true });
    expect(report).toMatchObject({ scanned: 1, written: 1, rejected: 0, skipped: 0 });

    const key = webProgressKeyOf('src-a', 'src-a:m1', 'src-a:m1:0:3');
    const row = await playbackProgressRepo.get(key);
    expect(row).toMatchObject({ origin: 'web', positionSec: 240, durationSec: 600, updatedAt: NOW - 86_400_000 });
    expect(row?.episodeNumber).toBe(3);
  });

  it('没有 episodeId 的行跳过（补不出可信版本键，硬造只会互相冒充）', async () => {
    await historyRepo.save(history({ episodeId: null, episodeNumber: null }));
    await historyRepo.save(history({ id: 'src-a:m2', mediaId: 'src-a:m2', episodeId: 'src-a:m2:e1' }));
    const report = await projectFromHistory({ force: true });
    expect(report).toMatchObject({ scanned: 2, written: 1, skipped: 1 });
    expect(await playbackProgressRepo.count()).toBe(1);
  });

  it('只补不覆盖：实际播放写过的值不被历史推翻（验收 4）', async () => {
    await historyRepo.save(history({ positionSec: 240 }));
    await recordProgress({ ...WEB, positionSec: 500, durationSec: 600, finished: false, takenAt: NOW });
    const report = await projectFromHistory({ force: true });
    expect(report.written).toBe(0);
    expect(report.rejected + report.skipped).toBe(1);
    expect((await playbackProgressRepo.get(webProgressKeyOf('src-a', 'src-a:m1', 'src-a:m1:0:3')))?.positionSec).toBe(500);
  });

  it('重跑不新增行；kv 戳让第二轮整批跳过（幂等）', async () => {
    await historyRepo.save(history());
    await historyRepo.save(history({ id: 'src-a:m2', mediaId: 'src-a:m2', episodeId: 'src-a:m2:e1' }));
    const first = await projectFromHistory({ force: true });
    expect(first.written).toBe(2);
    expect(await playbackProgressRepo.count()).toBe(2);

    const second = await projectFromHistory();
    expect(second).toMatchObject({ scanned: 2, written: 0, rejected: 0, skipped: 2 });
    expect(await playbackProgressRepo.count()).toBe(2);
  });

  it('标记键不属于备份白名单，但补建完成后确实落 kv（决策 V3）', async () => {
    await historyRepo.save(history());
    expect(await kvRepo.get<number>(KV_KEY_PL_PROGRESS_PROJECTED)).toBeNull();
    await projectFromHistory({ force: true });
    expect(await kvRepo.get<number>(KV_KEY_PL_PROGRESS_PROJECTED)).toBe(NOW - 86_400_000);
  });
});

describe('逐集标记 listEpisodeProgressMarks（批次 F）', () => {
  beforeEach(async () => {
    await resetAll();
  });

  it('任一版本看完即算看过，比例取各版本最大', async () => {
    await recordProgress({ ...DOWNLOAD, taskId: 't1', episodeNumber: 1, positionSec: 300, durationSec: 600, finished: false });
    await recordProgress({ ...DOWNLOAD, taskId: 't2', episodeNumber: 1, positionSec: 600, durationSec: 600, finished: true });
    await recordProgress({ ...DOWNLOAD, taskId: 't3', episodeNumber: 2, positionSec: 120, durationSec: 600, finished: false });

    expect(await listEpisodeProgressMarks({ origin: 'web', mediaId: 'x', title: '士兵突击' })).toEqual([
      { episodeNumber: 1, finished: true, ratio: 1 },
      { episodeNumber: 2, finished: false, ratio: 0.2 },
    ]);
  });

  it('没有集号的行（哨兵 -1）不产出标记：那一行本来就不属于任何一集', async () => {
    await recordProgress({ origin: 'web', sourceId: 's', mediaId: 's:m', episodeId: 's:e', title: '士兵突击', positionSec: 100, durationSec: 600, finished: false });
    await recordProgress({ ...DOWNLOAD, taskId: 't9', positionSec: 100, durationSec: 600, finished: false });
    const marks = await listEpisodeProgressMarks({ origin: 'web', mediaId: 'x', title: '士兵突击' });
    expect(marks.every((mark) => mark.episodeNumber > 0)).toBe(true);
    expect(marks.map((mark) => mark.episodeNumber)).toEqual([3]);
  });

  it('别的作品的行不会串进来（showKey 是唯一的聚合口径）', async () => {
    await recordProgress({ ...DOWNLOAD, taskId: 't1', title: '别的剧', positionSec: 300, durationSec: 600, finished: false });
    expect(await listEpisodeProgressMarks({ origin: 'web', mediaId: 'x', title: '士兵突击' })).toEqual([]);
  });
});

/**
 * 可用性标记与读取口径（HI-03 批次 C，决策 V1）
 *
 * `missing` 只说明「这个文件目前不在」，不说明「这一集没看过」。所以标记**不许**改变读取结论：
 * 借位、同版本命中、逐集标记全按原样跑——那才是「删文件不删进度、重挂后接着看」。
 */
describe('可用性标记不改读取口径（HI-03 批次 C，决策 V1）', () => {
  const LOCAL: PlaybackIdentity = {
    origin: 'local',
    fileId: 'file-1',
    rootId: 'root-1',
    episodeNumber: 3,
    title: '士兵突击',
  };

  /** 服务层的标记钩子只跑在外层事务内（`purgeRoot` 的跨表事务） */
  const mark = (rootId: string, availability: 'missing' | 'available'): Promise<number> =>
    withTx(['playbackProgress'], 'readwrite', (tx) => markAvailability(rootId, availability, tx));

  beforeEach(async () => {
    await resetAll();
  });

  it('写入即 available，标 missing 后行还在、位置没动', async () => {
    await recordProgress({ ...LOCAL, positionSec: 300, durationSec: 600, finished: false });
    expect(await mark('root-1', 'missing')).toBe(1);
    expect(await playbackProgressRepo.count()).toBe(1);
    expect(await lookupVersionProgress(LOCAL)).toMatchObject({
      availability: 'missing',
      positionSec: 300,
      durationSec: 600,
    });
  });

  it('标了 missing 的行仍被同集别的版本借到（位置这个事实还在）', async () => {
    await recordProgress({ ...LOCAL, positionSec: 300, durationSec: 600, finished: false });
    const before = await resolveVersionProgress({ ...DOWNLOAD, taskId: 'task-new' }, 600);
    await mark('root-1', 'missing');
    const after = await resolveVersionProgress({ ...DOWNLOAD, taskId: 'task-new' }, 600);

    expect(before).toMatchObject({ matchedBy: 'sibling', positionSec: 300 });
    expect(after).toMatchObject({ matchedBy: 'sibling', positionSec: 300 });
  });

  it('重挂后同 fileId 的下一次写自动翻回 available', async () => {
    await recordProgress({ ...LOCAL, positionSec: 300, durationSec: 600, finished: false });
    await mark('root-1', 'missing');
    await recordProgress({ ...LOCAL, positionSec: 430, durationSec: 600, finished: false });
    expect(await lookupVersionProgress(LOCAL)).toMatchObject({ availability: 'available', positionSec: 430 });
  });

  it('标回 available 也走同一个钩子（BK-02 重关联成功后据此清标记）', async () => {
    await recordProgress({ ...LOCAL, positionSec: 300, durationSec: 600, finished: false });
    await mark('root-1', 'missing');
    expect(await mark('root-1', 'available')).toBe(1);
    expect(await lookupVersionProgress(LOCAL)).toMatchObject({ availability: 'available' });
  });
});
