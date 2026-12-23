/**
 * 接力包服务单测（F06）
 *
 * 钉四条纪律，每条都是这份功能真正会伤到人的地方：
 * 1. **本机身份不出门**：草稿与导出文本里没有 `sourceId`/`mediaId`/`posterUrl`/播放地址；
 * 2. **别人的文件不冒充**：解析后按本机表重建候选，认不出的条目留在待匹配而不是丢弃；
 * 3. **默认不动本机**：片单只新建、位置默认不写、写了只补空，覆盖要用户显式勾选；
 * 4. **密码错误说人话**：加密包缺密码与密码错是两个明确提示，且都不写库。
 *
 * 原生文件系统与分享面板用桩（同成就卡那套），断言只看调用参数与落库结果。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  ensureDir: vi.fn(),
  writeTextFile: vi.fn(),
  fsAvailable: { value: true },
  shareAvailable: { value: true },
  shareFile: vi.fn(),
}));

vi.mock('@/native/fs', () => ({
  isFsAvailable: () => h.fsAvailable.value,
  ensureDir: h.ensureDir,
  writeTextFile: h.writeTextFile,
}));

vi.mock('@/native/castPlugin', () => ({
  isCastShareAvailable: async () => h.shareAvailable.value,
  shareFile: h.shareFile,
}));

vi.mock('@/shared/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

import { historyRepo } from '@/db/repositories/historyRepo';
import { kvRepo } from '@/db/repositories/kvRepo';
import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { encryptBackupText } from '@/services/backupEncryption';
import { collectionService } from '@/services/collectionService';
import { encodeShareCode } from '@/services/shareCodeService';
import { favoriteService } from '@/services/favoriteService';
import { settingsService } from '@/services/settingsService';
import { normalizeTitleKey } from '@/sources/mapping/TitleNormalizer';
import {
  applyRelayImport,
  buildRelayCandidatePool,
  collectRelayDraft,
  exportRelayPack,
  planRelayPack,
  relayApplyText,
  resolveRelayText,
  type RelayApplyOptions,
} from '@/services/relayPackService';
import { KV_KEY_SEARCH_ALIASES } from '@/shared/constants';
import { buildRelayPack, encodeRelayCode, serializeRelayPack } from '@/shared/relayPack';
import { historyIdOf } from '@/shared/id';
import type { HistoryRecord, LocalWorkRecord } from '@/types';

import { resetAll } from '../unit/helpers';

const NOW = 1_700_000_000_000;

function historyRecord(overrides: Partial<HistoryRecord> = {}): HistoryRecord {
  const sourceId = overrides.sourceId ?? 'src-a';
  const mediaId = overrides.mediaId ?? 'A:m1';
  return {
    id: historyIdOf(sourceId, mediaId),
    sourceId,
    mediaId,
    episodeId: `${mediaId}:e5`,
    episodeNumber: 5,
    title: '庆余年 第二季',
    posterUrl: 'https://img.example.com/p.jpg',
    positionSec: 312,
    durationSec: 2700,
    progress: 0.12,
    finished: false,
    totalEpisodes: 36,
    createdAt: NOW - 5_000,
    updatedAt: NOW - 1_000,
    mediaSnapshot: {
      sourceItemId: mediaId,
      type: 'series',
      year: 2024,
      episodeCount: 36,
      originalTitle: null,
    },
    ...overrides,
  };
}

function localWork(title: string): LocalWorkRecord {
  return {
    workId: `root-a/${title}`,
    rootId: 'root-a',
    dirPath: title,
    title,
    fileCount: 1,
    subtitleCount: 0,
    hasSubtitle: false,
    hasMissing: false,
    hasPermissionIssue: false,
    availableCount: 1,
    lastScannedAt: NOW,
    sourceRunId: 'run-1',
    scanGeneration: 1,
    builtAt: NOW,
  };
}

async function seedHistory(overrides: Partial<HistoryRecord> = {}): Promise<HistoryRecord> {
  const record = historyRecord(overrides);
  await historyRepo.save(record);
  return record;
}

async function seedFavorite(title: string, sourceId = 'src-a', mediaId = 'A:m1'): Promise<void> {
  await favoriteService.add({ sourceId, mediaId, title, posterUrl: null, type: 'series', year: 2024 });
}

async function seedCollection(name: string, titles: string[]): Promise<string> {
  const collection = await collectionService.create({ name, note: null });
  for (const title of titles) {
    await collectionService.addItem(collection.id, {
      title,
      posterUrl: null,
      type: 'series',
      year: null,
      note: null,
      nav: null,
      sourceIds: [],
    });
  }
  return collection.id;
}

function options(overrides: Partial<RelayApplyOptions> = {}): RelayApplyOptions {
  return {
    addFavorites: false,
    itemCollection: { mode: 'new', name: '朋友的片单' },
    recreateCollections: false,
    writeProgress: false,
    overwriteProgress: false,
    ...overrides,
  };
}

beforeEach(async () => {
  await resetAll();
  settingsService.__resetCache();
  h.ensureDir.mockReset();
  h.writeTextFile.mockReset();
  h.shareFile.mockReset();
  h.fsAvailable.value = true;
  h.shareAvailable.value = true;
});

describe('collectRelayDraft', () => {
  it('收藏与历史里同一部作品只出一格，且合并出集号与位置', async () => {
    await seedFavorite('庆余年 第二季');
    await seedHistory();
    const { pack } = await collectRelayDraft({
      includeFavorites: true,
      includeHistory: true,
      collectionIds: [],
    });
    expect(pack.items).toHaveLength(1);
    expect(pack.items[0]).toMatchObject({
      title: '庆余年 第二季',
      year: 2024,
      season: 2,
      episodeNumber: 5,
      positionSec: 312,
      durationSec: 2700,
      finished: false,
    });
  });

  it('文档里不存在本机身份与链接字段', async () => {
    await seedHistory();
    const { pack } = await collectRelayDraft({
      includeFavorites: true,
      includeHistory: true,
      collectionIds: [],
    });
    const text = JSON.stringify(pack);
    for (const leak of ['sourceId', 'mediaId', 'episodeId', 'posterUrl', 'src-a', 'A:m1', 'example.com']) {
      expect(text).not.toContain(leak);
    }
  });

  it('完播的那条不带位置，只写 finished', async () => {
    await seedHistory({ finished: true, positionSec: 0, progress: 1 });
    const { pack } = await collectRelayDraft({ includeFavorites: false, includeHistory: true, collectionIds: [] });
    expect(pack.items[0]).toMatchObject({ finished: true, positionSec: null, durationSec: null });
  });

  it('历史按最近观看截断，收藏不受该上限影响', async () => {
    await seedHistory({ sourceId: 's1', mediaId: 'm1', title: '旧片', updatedAt: NOW - 9_000 });
    await seedHistory({ sourceId: 's2', mediaId: 'm2', title: '新片', updatedAt: NOW });
    const { pack } = await collectRelayDraft({
      includeFavorites: false,
      includeHistory: true,
      historyLimit: 1,
      collectionIds: [],
    });
    expect(pack.items.map((item) => item.title)).toEqual(['新片']);
  });

  it('片单按选中的 id 整张快照，未选中的不进包', async () => {
    const picked = await seedCollection('在看', ['A 片', 'B 片']);
    await seedCollection('不带走', ['C 片']);
    const { pack } = await collectRelayDraft({
      includeFavorites: false,
      includeHistory: false,
      collectionIds: [picked],
    });
    expect(pack.collections).toHaveLength(1);
    expect(pack.collections[0].name).toBe('在看');
    expect(pack.collections[0].items.map((entry) => entry.title)).toEqual(['A 片', 'B 片']);
  });

  it('片源说明里的订阅地址与 Cookie 在成文时被打掉，纯链接的说明整条丢弃', async () => {
    const { pack, dropped } = await collectRelayDraft({
      includeFavorites: false,
      includeHistory: false,
      collectionIds: [],
      sourceHints: [
        { name: '老友记常用采集站', type: 'collect', note: '订阅 http://sub.example.com/1.json 记得 cookie: a=b' },
        { name: 'http://only.example.com', type: 'netdisk', note: null },
      ],
    });
    expect(pack.sourceHints).toHaveLength(1);
    expect(pack.sourceHints[0].note).toBe('订阅 记得');
    expect(dropped.sourceHints).toBe(1);
  });
});

describe('exportRelayPack', () => {
  it('原生侧写 relay/ 目录并交给分享面板，路径是应用私有相对路径', async () => {
    const { pack } = buildRelayPack({ createdAt: NOW, items: [{ title: 'A 片' }] });
    const outcome = await exportRelayPack(pack, {});
    expect(outcome.ok).toBe(true);
    expect(outcome.path).toMatch(/^relay\/peanutmov-relay-.+\.json$/);
    expect(h.ensureDir).toHaveBeenCalledWith('relay');
    const [writtenPath, writtenText] = h.writeTextFile.mock.calls[0];
    expect(writtenPath).toBe(outcome.path);
    expect(writtenText).toContain('"format": "PeanutRelay"');
    expect(h.shareFile).toHaveBeenCalledWith({ path: outcome.path, mime: 'application/json', title: 'PeanutMov 接力包' });
  });

  it('设了密码就落 .enc 外壳，正文里看不见片名', async () => {
    const { pack } = buildRelayPack({ createdAt: NOW, items: [{ title: '庆余年 第二季' }] });
    const outcome = await exportRelayPack(pack, { password: 'correct-horse-8', share: false });
    expect(outcome.fileName).toMatch(/\.enc\.json$/);
    expect(outcome.text).not.toContain('庆余年');
    const envelope = JSON.parse(outcome.text);
    expect(typeof envelope.salt).toBe('string');
    expect(typeof envelope.iv).toBe('string');
    expect(typeof envelope.data).toBe('string');
  });

  it('密码不合规格时不返回任何正文，避免把明文当成品交出去', async () => {
    const { pack } = buildRelayPack({ createdAt: NOW, items: [{ title: 'A 片' }] });
    const outcome = await exportRelayPack(pack, { password: '123' });
    expect(outcome.ok).toBe(false);
    expect(outcome.text).toBe('');
    expect(outcome.message).toContain('没能加密');
    expect(h.writeTextFile).not.toHaveBeenCalled();
  });

  it('分享面板缺席时如实说明文件已在本地', async () => {
    h.shareAvailable.value = false;
    const { pack } = buildRelayPack({ createdAt: NOW, items: [{ title: 'A 片' }] });
    const outcome = await exportRelayPack(pack, {});
    expect(outcome.ok).toBe(false);
    expect(outcome.path).toMatch(/^relay\//);
    expect(outcome.message).toContain('没有分享面板');
  });
});

describe('resolveRelayText', () => {
  it('明文文件与接力码两种形态都能读', async () => {
    const { pack } = buildRelayPack({ createdAt: NOW, items: [{ title: 'A 片' }] });
    const fromFile = await resolveRelayText(serializeRelayPack(pack));
    expect(fromFile.ok && fromFile.form).toBe('file');
    const fromCode = await resolveRelayText(`朋友发的：${encodeRelayCode(pack)}`);
    expect(fromCode.ok && fromCode.form).toBe('code');
    expect(fromCode.ok && fromCode.pack.items[0].title).toBe('A 片');
  });

  it('加密包缺密码与密码错是两个明确提示，都读不出内容', async () => {
    const { pack } = buildRelayPack({ createdAt: NOW, items: [{ title: '庆余年 第二季' }] });
    const enc = await encryptBackupText(serializeRelayPack(pack), { password: 'correct-horse-8', iterations: 1_000 });
    const noPassword = await resolveRelayText(enc);
    expect(!noPassword.ok && noPassword.reason).toBe('encrypted');
    expect(!noPassword.ok && noPassword.message).toContain('请输入密码');

    const wrong = await resolveRelayText(enc, 'wrong-horse-8');
    expect(wrong.ok).toBe(false);
    if (wrong.ok) return;
    expect(wrong.reason).toBe('encrypted');
    expect(wrong.message.length).toBeGreaterThan(0);

    const right = await resolveRelayText(enc, 'correct-horse-8');
    expect(right.ok).toBe(true);
    if (!right.ok) return;
    expect(right.pack.items[0].title).toBe('庆余年 第二季');
  });

  it('旧版观影口令仍可导入，标成 legacy 且只有一格条目', async () => {
    const code = encodeShareCode({ title: '流浪地球2', year: 2023, episodeNumber: null, positionSec: 1500 });
    const result = await resolveRelayText(code);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.legacy).toBe(true);
    expect(result.pack.items).toHaveLength(1);
    expect(result.pack.items[0]).toMatchObject({ title: '流浪地球2', year: 2023, positionSec: 1500 });
    expect(result.pack.items[0].note).toBe('来自观影口令');
  });

  it('垃圾输入不抛异常，只给结论', async () => {
    for (const text of ['', '普通一段话', '{坏掉的 JSON', '#PeanutRelay9.YWJj#', '[]']) {
      const result = await resolveRelayText(text);
      expect(result.ok).toBe(false);
    }
  });
});

describe('候选池与匹配', () => {
  it('四档来源都能进池，并优先认「本机看过」那条', async () => {
    await seedHistory();
    await seedFavorite('庆余年 第二季', 'src-b', 'B:m1');
    await seedCollection('在看', ['庆余年 第二季']);
    await localWorksRepo.replaceRoot('root-a', [localWork('庆余年 第二季')]);
    const pool = await buildRelayCandidatePool();
    const kinds = new Set(pool.candidates.map((candidate) => candidate.kind));
    expect(kinds).toEqual(new Set(['history', 'favorite', 'collection-item', 'local-work']));

    const { pack } = buildRelayPack({ createdAt: NOW, items: [{ title: '庆余年 第二季', year: 2024, season: 2, type: 'series', episodeNumber: 5, positionSec: 312, durationSec: 2700 }] });
    const plan = await planRelayPack(pack, pool);
    expect(plan.entries).toHaveLength(1);
    expect(plan.entries[0].candidate?.kind).toBe('history');
    expect(plan.entries[0].candidate).toMatchObject({ sourceId: 'src-a', mediaId: 'A:m1', episodeId: 'A:m1:e5' });
    expect(plan.entries[0].alternates).toBe(pool.candidates.length - 1);
    expect(plan.unmatched).toHaveLength(0);
  });

  it('候选池按「链路 + 本机身份」去重，同名不同源留着当备选', async () => {
    await seedHistory();
    await seedHistory({ sourceId: 'src-c', mediaId: 'C:m1', episodeId: 'C:m1:e5' });
    await seedHistory({ sourceId: 'src-c', mediaId: 'C:m1', episodeId: 'C:m1:e6', episodeNumber: 6 });
    const pool = await buildRelayCandidatePool();
    expect(pool.candidates.filter((candidate) => candidate.kind === 'history')).toHaveLength(2);
  });

  it('季号不同不算同一部，条目落到待匹配', async () => {
    await seedHistory({ title: '庆余年' });
    const pool = await buildRelayCandidatePool();
    const { pack } = buildRelayPack({ createdAt: NOW, items: [{ title: '庆余年 第二季', season: 2 }] });
    const plan = await planRelayPack(pack, pool);
    expect(plan.entries[0].candidate).toBeNull();
    expect(plan.unmatched.map((item) => item.title)).toEqual(['庆余年 第二季']);
  });

  it('双方都写了年份且不一致时不认', async () => {
    await seedHistory({ title: '庆余年 第二季', mediaSnapshot: { sourceItemId: 'A:m1', type: 'series', year: 2020, episodeCount: 36, originalTitle: null } });
    const pool = await buildRelayCandidatePool();
    const { pack } = buildRelayPack({ createdAt: NOW, items: [{ title: '庆余年 第二季', year: 2024, season: 2 }] });
    const plan = await planRelayPack(pack, pool);
    expect(plan.entries[0].candidate).toBeNull();
  });

  it('别名表里的另一种写法能认出来', async () => {
    await seedHistory({ title: '绝命毒师 第三季' });
    // 直接写表而不是 learnPair：中英异名的编辑距离过不了学习侧的防呆围栏（< 0.3 不学），
    // 这里要钉的是「接力匹配吃别名表」，不是学习信号本身。
    await kvRepo.set(KV_KEY_SEARCH_ALIASES, {
      [normalizeTitleKey('绝命毒师')]: {
        canonical: '绝命毒师',
        titles: ['Breaking Bad'],
        updatedAt: NOW,
      },
    });
    const pool = await buildRelayCandidatePool();
    const { pack } = buildRelayPack({ createdAt: NOW, items: [{ title: 'Breaking Bad', season: 3 }] });
    const plan = await planRelayPack(pack, pool);
    expect(plan.entries[0].candidate?.title).toBe('绝命毒师 第三季');
  });

  it('跨季打包写法（1-5季）不参与匹配，免得把位置安错集', async () => {
    await seedHistory({ title: '绝命毒师 第三季' });
    const pool = await buildRelayCandidatePool();
    const { pack } = buildRelayPack({ createdAt: NOW, items: [{ title: '绝命毒师 1-5季' }] });
    const plan = await planRelayPack(pack, pool);
    expect(plan.entries[0].candidate).toBeNull();
  });

  it('本地片库扫不动时只少一档，不挡整池', async () => {
    await seedHistory();
    const spy = vi.spyOn(localWorksRepo, 'scanWorks').mockRejectedValueOnce(new Error('投影未就绪'));
    const pool = await buildRelayCandidatePool();
    expect(pool.candidates.map((candidate) => candidate.kind)).toEqual(['history']);
    expect(pool.localScanTruncated).toBe(false);
    spy.mockRestore();
  });
});

describe('applyRelayImport', () => {
  async function packOf(...titles: string[]) {
    return buildRelayPack({
      createdAt: NOW,
      items: titles.map((title) => ({ title, positionSec: 600, durationSec: 2400, type: 'series' })),
    }).pack;
  }

  it('默认只新建片单：条目全进新单，本机历史一行都不动', async () => {
    await seedHistory();
    const pack = await packOf('庆余年 第二季', '陌生片');
    const plan = await planRelayPack(pack, await buildRelayCandidatePool());
    const before = (await historyRepo.listAllRaw()).length;

    const result = await applyRelayImport(pack, plan, options());
    expect(result.collectionId).not.toBeNull();
    expect(result.collectionItemsAdded).toBe(2);
    expect(result.progressWritten).toBe(0);
    expect(result.favoritesAdded).toBe(0);
    expect(result.unmatched).toHaveLength(1);
    expect(result.errors).toEqual([]);
    expect((await historyRepo.listAllRaw()).length).toBe(before);

    const items = await collectionService.itemsOf(result.collectionId as string);
    expect(items.map((row) => row.title).sort()).toEqual(['庆余年 第二季', '陌生片']);
  });

  it('重名片单自动加后缀，不会改写本机已有那张', async () => {
    const existingId = await seedCollection('朋友的片单', ['本机原有']);
    const pack = await packOf('庆余年 第二季');
    const plan = await planRelayPack(pack, await buildRelayCandidatePool());
    const result = await applyRelayImport(pack, plan, options());

    expect(result.collectionId).not.toBe(existingId);
    const created = await collectionService.get('');
    expect(created).toBeNull();
    const names = (await collectionService.list()).map((row) => row.name);
    expect(names).toContain('朋友的片单');
    expect(names.some((name) => name !== '朋友的片单' && name.startsWith('朋友的片单'))).toBe(true);
    expect((await collectionService.itemsOf(existingId)).map((row) => row.title)).toEqual(['本机原有']);
  });

  it('并入已有片单时不新建单，条目落在选中的那张', async () => {
    const existingId = await seedCollection('本机单', ['本机原有']);
    const pack = await packOf('庆余年 第二季');
    const plan = await planRelayPack(pack, await buildRelayCandidatePool());
    const result = await applyRelayImport(pack, plan, options({ itemCollection: { mode: 'existing', id: existingId } }));
    expect(result.collectionId).toBe(existingId);
    expect((await collectionService.list()).filter((row) => row.name.startsWith('庆余年')).length).toBe(0);
    expect((await collectionService.itemsOf(existingId)).map((row) => row.title).sort()).toEqual([
      '庆余年 第二季',
      '本机原有',
    ]);
  });

  it('对方的片单另建新单，条目按对方的顺序落进去', async () => {
    const pack = buildRelayPack({
      createdAt: NOW,
      items: [{ title: '散条' }],
      collections: [{ name: '对方的追更单', note: '每周更新', items: [{ title: 'A 片', year: 2020, note: null }] }],
    }).pack;
    const plan = await planRelayPack(pack, await buildRelayCandidatePool());
    const result = await applyRelayImport(pack, plan, options({ recreateCollections: true }));
    expect(result.createdCollections).toBe(1);
    const created = (await collectionService.list()).find((row) => row.name === '对方的追更单');
    expect(created).toBeTruthy();
    expect((await collectionService.itemsOf(created?.id as string)).map((row) => row.title)).toEqual(['A 片']);
  });

  it('收藏只对认得出在线身份的条目生效，已在收藏的算「本来就在」', async () => {
    await seedHistory();
    const pack = await packOf('庆余年 第二季', '陌生片');
    const plan = await planRelayPack(pack, await buildRelayCandidatePool());
    const result = await applyRelayImport(pack, plan, options({ addFavorites: true, itemCollection: null }));
    expect(result.favoritesAdded).toBe(1);
    expect(result.favoritesExisting).toBe(0);
    expect(result.favoritesSkipped).toBe(1);
    expect((await favoriteService.list()).map((row) => row.title)).toEqual(['庆余年 第二季']);
  });

  it('本机已经看得更多时默认不覆盖，勾选覆盖才动', async () => {
    await seedHistory({ positionSec: 1800 });
    const pack = await packOf('庆余年 第二季');
    const plan = await planRelayPack(pack, await buildRelayCandidatePool());

    const first = await applyRelayImport(pack, plan, options({ itemCollection: null, writeProgress: true }));
    expect(first.progressWritten).toBe(0);
    expect(first.progressSkipped).toBe(1);
    expect((await historyRepo.get(historyIdOf('src-a', 'A:m1')))?.positionSec).toBe(1800);

    const second = await applyRelayImport(
      pack,
      plan,
      options({ itemCollection: null, writeProgress: true, overwriteProgress: true }),
    );
    expect(second.progressWritten).toBe(1);
    expect((await historyRepo.get(historyIdOf('src-a', 'A:m1')))?.positionSec).toBe(600);
  });

  it('位置太短或没带时长时不写，免得造出一条第 0 秒的历史', async () => {
    await seedHistory();
    const pack = buildRelayPack({
      createdAt: NOW,
      items: [
        { title: '庆余年 第二季', positionSec: 12, durationSec: 2400 },
        { title: '只有位置没有时长', positionSec: 900, durationSec: null },
      ],
    }).pack;
    const plan = await planRelayPack(pack, await buildRelayCandidatePool());
    const result = await applyRelayImport(pack, plan, options({ itemCollection: null, writeProgress: true }));
    expect(result.progressWritten).toBe(0);
    expect(result.progressSkipped).toBe(2);
  });

  it('隐私模式开启时一处都不写，并单独说出来', async () => {
    await seedHistory({ positionSec: 0 });
    await settingsService.update({ pauseHistoryRecording: true });
    const pack = await packOf('庆余年 第二季');
    const plan = await planRelayPack(pack, await buildRelayCandidatePool());
    const result = await applyRelayImport(pack, plan, options({ writeProgress: true }));
    expect(result.privacyPaused).toBe(true);
    expect(result.progressWritten).toBe(0);
    expect(result.progressSkipped).toBe(1);
    expect(relayApplyText(result)).toContain('隐私模式开启');
    expect((await historyRepo.get(historyIdOf('src-a', 'A:m1')))?.positionSec).toBe(0);
  });

  it('认不出的条目留在片单里，结论一句话念完', async () => {
    const pack = await packOf('本机没有的片');
    const plan = await planRelayPack(pack, await buildRelayCandidatePool());
    const result = await applyRelayImport(pack, plan, options());
    expect(result.unmatched).toHaveLength(1);
    expect(relayApplyText(result)).toBe('已导入：1 条进了片单；1 部没在本机找到，已留在片单里待匹配');
    expect(relayApplyText(await applyRelayImport(buildRelayPack({ items: [] }).pack, { entries: [], unmatched: [] }, options()))).toBe(
      '没有可写入的内容',
    );
  });

  it('片单建不出来时逐条记账，已成功的写入不回滚', async () => {
    await seedHistory();
    const pack = await packOf('庆余年 第二季');
    const plan = await planRelayPack(pack, await buildRelayCandidatePool());
    const spy = vi.spyOn(collectionService, 'create').mockRejectedValueOnce(new Error('片单最多 20 张'));
    const result = await applyRelayImport(pack, plan, options({ writeProgress: true }));
    expect(result.collectionId).toBeNull();
    expect(result.collectionItemsAdded).toBe(0);
    expect(result.errors).toEqual(['新建片单失败：片单最多 20 张']);
    expect(result.progressWritten).toBe(1);
    expect((await historyRepo.get(historyIdOf('src-a', 'A:m1')))?.positionSec).toBe(600);
    spy.mockRestore();
  });
});
