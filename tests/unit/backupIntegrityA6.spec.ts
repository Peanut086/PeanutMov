import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { epgSourceRepo } from '@/db/repositories/epgSourceRepo';
import { favoriteRepo } from '@/db/repositories/favoriteRepo';
import { historyRepo } from '@/db/repositories/historyRepo';
import { kvRepo } from '@/db/repositories/kvRepo';
import { KV_KEY_BACKUP_PRE_IMPORT, KV_KEY_BACKUP_PRE_IMPORT_PREV } from '@/db/kvKeys';
import { sourceRepo } from '@/db/repositories/sourceRepo';
import { subscriptionRepo } from '@/db/repositories/subscriptionRepo';
import {
  BACKUP_PRE_IMPORT_TTL_MS,
  backupService,
  setupBackupEncryption,
} from '@/services/backupService';
import { normalizeBackupFile, verifyBackupDigest } from '@/services/backupParse';
import { isEncryptedBackup } from '@/services/backupEncryption';
import { BACKUP_SCHEMA_VERSION, BUILTIN_EPG_SOURCE_ID } from '@/shared/constants';
import { AppError } from '@/shared/errors';
import type {
  BackupDiff,
  BackupDiffRow,
  BackupFile,
  FavoriteRecord,
  HistoryRecord,
  Source,
  Subscription,
} from '@/types';

import { readKv, resetAll } from './helpers';

/**
 * 备份完整性与可回退性（A6 / schemaVersion 5）
 *
 * 四件事各自对应的真实故障：
 * ① 订阅实体此前完全不在备份里 → 换机后源回来了但订阅没了，下一轮自动刷新会把源再建一遍；
 * ② 备份正文没有摘要 → 传坏/被改动的文件要等到落库甚至起播才暴露，且只剩半套数据；
 * ③ 覆盖导入前看不到"会删掉什么" → 一次误操作把 130 个源压成 15 个；
 * ④ 覆盖导入不可逆 → 预览只能提前告诉你坑有多深，兜不住手滑，所以导入前留一份库。
 */

const NOW = 1_700_000_000_000;
const PW = 'plain-text-password-should-not-leak';
const TOKEN = 'plain-text-token-should-not-leak';
const PASSWORD = 'backup-passphrase-123';

function makeSource(id: string, withCredential = false): Source {
  return {
    id,
    key: id,
    name: `源 ${id}`,
    type: 'alist',
    enabled: true,
    builtin: false,
    sort: 0,
    baseUrl: 'https://alist.example.com',
    pathPrefix: null,
    auth: withCredential
      ? { mode: 'basic', username: 'admin', password: PW, token: TOKEN }
      : { mode: 'none', username: null, password: null, token: null },
    headers: {},
    ext: null,
    subscriptionId: null,
    warning: null,
    health: 'unknown',
    healthCheckedAt: null,
    lastErrorCode: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function makeFavorite(id: string): FavoriteRecord {
  return {
    id,
    sourceId: id.split(':')[0],
    mediaId: id,
    title: `收藏 ${id}`,
    posterUrl: null,
    type: 'movie',
    year: 2024,
    sourceRemoved: false,
    createdAt: NOW,
  };
}

function makeHistory(id: string): HistoryRecord {
  return {
    id,
    sourceId: id.split(':')[0],
    mediaId: id,
    episodeId: `${id}:e1`,
    episodeNumber: 1,
    title: `历史 ${id}`,
    posterUrl: null,
    positionSec: 30,
    durationSec: 100,
    progress: 0.3,
    finished: false,
    totalEpisodes: 1,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function makeSubscription(id: string): Subscription {
  return {
    id,
    key: `https://sub.example.com/${id}.json`,
    url: `https://sub.example.com/${id}.json`,
    fileName: null,
    name: `订阅 ${id}`,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

/** 走一遍真实导出（含摘要），再解析成对象给后续用例改造 */
async function exportBackup(): Promise<{ file: BackupFile; text: string }> {
  const blob = await backupService.exportData({ includeCredentials: false });
  const text = await blob.text();
  return { file: JSON.parse(text) as BackupFile, text };
}

function asFile(text: string): File {
  return new File([text], 'backup.json', { type: 'application/json' });
}

function rowOf(diff: BackupDiff, label: string): BackupDiffRow {
  return diff.rows.find((row) => row.label === label) ?? { label, added: 0, overwritten: 0, removed: 0 };
}

async function sourceIds(): Promise<string[]> {
  return (await sourceRepo.list()).map((row) => row.id).sort();
}

async function subscriptionIds(): Promise<string[]> {
  return (await subscriptionRepo.list()).map((row) => row.id).sort();
}

beforeEach(async () => {
  await resetAll();
});

// 批次 D 的用例会打桩 `kvRepo.set` 模拟写不进去，桩不能漏给下一条
afterEach(() => {
  vi.restoreAllMocks();
});

describe('A6① 订阅实体入备份（schemaVersion 5）', () => {
  it('导出带订阅，清库后导入的源/收藏/历史/订阅条数与导出时一致', async () => {
    await sourceRepo.save(makeSource('s1'));
    await sourceRepo.save(makeSource('s2'));
    await favoriteRepo.save(makeFavorite('s1:m1'));
    await historyRepo.save(makeHistory('s1:m1'));
    await subscriptionRepo.save(makeSubscription('sub-1'));
    await subscriptionRepo.save(makeSubscription('sub-2'));

    const { file } = await exportBackup();
    expect(file.schemaVersion).toBe(BACKUP_SCHEMA_VERSION);
    expect(file.subscriptions.map((s) => s.id).sort()).toEqual(['sub-1', 'sub-2']);

    // 模拟"清库重装"：整库删掉后只剩备份这一份真相
    await resetAll();
    expect(await subscriptionRepo.count()).toBe(0);

    const report = await backupService.importData(file, 'overwrite');
    expect(report).toMatchObject({ sources: 2, favorites: 1, history: 1, subscriptions: 2 });
    expect(await sourceIds()).toEqual(['s1', 's2']);
    expect((await favoriteRepo.listAll()).map((f) => f.id)).toEqual(['s1:m1']);
    expect((await historyRepo.listAllRaw()).map((h) => h.id)).toEqual(['s1:m1']);
    expect(await subscriptionIds()).toEqual(['sub-1', 'sub-2']);
  });

  it('旧备份没有 subscriptions 字段：宽松解析成空数组，导入不报错也不误建', async () => {
    await subscriptionRepo.save(makeSubscription('sub-keep'));
    const legacy = {
      schemaVersion: 4,
      sources: [makeSource('s1')],
      favorites: [],
      history: [],
      settings: null,
      downloads: [],
      lives: [],
      epgSources: [],
      channelPrefs: [],
      reminders: [],
      kvEntries: [],
      skipMarks: [],
    } as unknown as BackupFile;

    const normalized = normalizeBackupFile(legacy);
    expect(normalized.subscriptions).toEqual([]);
    expect(normalized.digest).toBeUndefined();

    const report = await backupService.importData(legacy, 'merge');
    expect(report.subscriptions).toBe(0);
    // 合并模式不会因为"备份里没有订阅"就删本机订阅
    expect(await subscriptionIds()).toEqual(['sub-keep']);
  });
});

describe('A6② 内容摘要', () => {
  it('导出自带 sha256，篡改一个字节即拒绝导入', async () => {
    await sourceRepo.save(makeSource('s1'));
    const { text } = await exportBackup();
    const raw = JSON.parse(text) as BackupFile & { digest: string };
    expect(raw.digest).toMatch(/^[0-9a-f]{64}$/);

    // 只改正文、留着原摘要（等价于"文件被改动过一格"）
    raw.sources[0].name = `${raw.sources[0].name}x`;
    await expect(backupService.parseBackup(asFile(JSON.stringify(raw)))).rejects.toMatchObject({
      code: 'E_PARSE',
    });
  });

  it('摘要按规范化正文算：换缩进/换顶层键序仍通过', async () => {
    await sourceRepo.save(makeSource('s1'));
    const { text } = await exportBackup();
    const obj = JSON.parse(text) as Record<string, unknown>;
    const reordered = Object.fromEntries(
      Object.keys(obj)
        .reverse()
        .map((key) => [key, obj[key]]),
    );

    await expect(backupService.parseBackup(asFile(JSON.stringify(reordered)))).resolves.toMatchObject({
      sources: [{ id: 's1' }],
    });
  });

  it('缺摘要只告警不拒（v4 及更早的备份仍能救回来）', async () => {
    await sourceRepo.save(makeSource('s1'));
    const { file } = await exportBackup();
    const undigested = { ...file } as BackupFile & { digest?: string };
    delete undigested.digest;

    const parsed = await backupService.parseBackup(asFile(JSON.stringify(undigested)));
    expect(parsed.sources.map((s) => s.id)).toEqual(['s1']);
    // 入口级校验同理：没有摘要字段就跳过，不抛
    await expect(verifyBackupDigest(undigested, 'test')).resolves.toBeUndefined();
  });

  it('加密外壳/非备份 JSON 不会被误判成摘要不符', async () => {
    const envelope = { version: 1, kdf: 'PBKDF2-SHA256', salt: 'AA==', iv: 'AA==', data: 'AA==' };
    await expect(verifyBackupDigest(envelope, 'test')).resolves.toBeUndefined();
    await expect(backupService.parseBackup(asFile('{"hello":"world"}'))).rejects.toBeInstanceOf(AppError);
  });
});

describe('A6③ 导入差异预览', () => {
  async function seedSplitLibrary(): Promise<BackupFile> {
    await sourceRepo.save(makeSource('s-keep'));
    await sourceRepo.save(makeSource('s-gone'));
    await favoriteRepo.save(makeFavorite('s-keep:f-keep'));
    await favoriteRepo.save(makeFavorite('s-gone:f-gone'));
    await subscriptionRepo.save(makeSubscription('sub-keep'));
    await epgSourceRepo.save({
      id: 'epg-user',
      name: '用户 EPG',
      endpoint: 'https://epg.example.com/api',
      protocol: 'diyp',
      matchMode: 'auto',
      priority: 2,
      enabled: true,
      builtin: false,
      lastProbeAt: null,
      lastError: null,
      createdAt: NOW,
      updatedAt: NOW,
    });
    const { file } = await exportBackup();
    // 备份里：s-keep 覆盖、s-new 新增、s-gone 不在；订阅 sub-keep 覆盖 + sub-new 新增
    return {
      ...file,
      sources: [makeSource('s-keep'), makeSource('s-new')],
      favorites: [makeFavorite('s-keep:f-keep')],
      subscriptions: [makeSubscription('sub-keep'), makeSubscription('sub-new')],
      epgSources: [],
    };
  }

  it('覆盖模式的三份数字与实际落库结果一致', async () => {
    const backup = await seedSplitLibrary();
    const diff = await backupService.previewImport(backup, 'overwrite');

    expect(rowOf(diff, '媒体源')).toEqual({ label: '媒体源', added: 1, overwritten: 1, removed: 1 });
    expect(rowOf(diff, '收藏')).toEqual({ label: '收藏', added: 0, overwritten: 1, removed: 1 });
    expect(rowOf(diff, '订阅')).toEqual({ label: '订阅', added: 1, overwritten: 1, removed: 0 });
    expect(diff.empty).toBe(false);

    await backupService.importData(backup, 'overwrite', { skipSnapshot: true });
    expect(await sourceIds()).toEqual(['s-keep', 's-new']);
    expect((await favoriteRepo.listAll()).map((f) => f.id)).toEqual(['s-keep:f-keep']);
    expect(await subscriptionIds()).toEqual(['sub-keep', 'sub-new']);
  });

  it('合并模式一条都不删，且预览数字不因此变形', async () => {
    const backup = await seedSplitLibrary();
    const diff = await backupService.previewImport(backup, 'merge');

    expect(diff.removed).toBe(0);
    expect(rowOf(diff, '媒体源')).toEqual({ label: '媒体源', added: 1, overwritten: 1, removed: 0 });
    for (const row of diff.rows) expect(row.removed).toBe(0);

    await backupService.importData(backup, 'merge', { skipSnapshot: true });
    // s-gone 与 s-gone:f-gone 都还在
    expect(await sourceIds()).toEqual(['s-gone', 's-keep', 's-new']);
    expect((await favoriteRepo.listAll()).map((f) => f.id).sort()).toEqual([
      's-gone:f-gone',
      's-keep:f-keep',
    ]);
  });

  it('内置 EPG 源不计入删除；备份全空时覆盖模式也不是"没变化"', async () => {
    const backup = await seedSplitLibrary();
    const totallyEmpty = {
      ...backup,
      sources: [],
      favorites: [],
      history: [],
      subscriptions: [],
      lives: [],
      epgSources: [],
      channelPrefs: [],
      reminders: [],
      skipMarks: [],
    };

    const diff = await backupService.previewImport(totallyEmpty, 'overwrite');
    // 用户 EPG 源会被删，内置那份不会 → 算进"删除"就是虚报
    expect(rowOf(diff, 'EPG 源')).toEqual({ label: 'EPG 源', added: 0, overwritten: 0, removed: 1 });
    expect(diff.empty).toBe(false);
    expect(diff.added + diff.overwritten).toBe(0);

    await backupService.importData(totallyEmpty, 'overwrite', { skipSnapshot: true });
    expect(await sourceIds()).toEqual([]);
    expect((await epgSourceRepo.list()).map((e) => e.id)).toEqual([BUILTIN_EPG_SOURCE_ID]);

    // 全空 + 合并：一条都不动，这才配得上"没变化"
    const noop = await backupService.previewImport(totallyEmpty, 'merge');
    expect(noop.empty).toBe(true);
  });

  it('备份里带着内置 EPG 源时不虚报「新增 1」（每台设备都有它）', async () => {
    const backup = await seedSplitLibrary();
    const builtin = (await epgSourceRepo.list()).find((e) => e.builtin);
    expect(builtin).toBeTruthy();
    const user = (await epgSourceRepo.list()).find((e) => !e.builtin);
    expect(user).toBeTruthy();

    const diff = await backupService.previewImport(
      { ...backup, epgSources: [builtin!, user!] },
      'overwrite',
    );

    // 内置那份既不会被删也不会被新增：它两边都在，且覆盖模式刻意不清它
    expect(rowOf(diff, 'EPG 源')).toEqual({ label: 'EPG 源', added: 0, overwritten: 1, removed: 0 });
  });
});

describe('A6④ 导入前快照', () => {
  it('导入前留一份不含凭据的库，回退后回到原状态且快照不被坏状态盖掉', async () => {
    await sourceRepo.save(makeSource('s-old', true));
    const before = await sourceIds();

    const report = await backupService.importData(
      {
        ...(await exportBackup()).file,
        sources: [makeSource('s-new')],
      } as BackupFile,
      'overwrite',
      { snapshotReason: '手动导入备份' },
    );
    expect(report.snapshotTaken).toBe(true);
    expect(await sourceIds()).toEqual(['s-new']);

    const info = await backupService.getPreImportSnapshot();
    expect(info).toHaveLength(1);
    expect(info[0]).toMatchObject({ slot: 0, reason: '手动导入备份', encrypted: false });
    expect(info[0]?.size).toBeGreaterThan(0);
    // 只导入过一次 → 第二槽不该凭空多出「更早一份」
    expect(await kvRepo.get(KV_KEY_BACKUP_PRE_IMPORT_PREV)).toBeNull();

    // 快照走 collectBackup(false)：备份里可以有源 id，不能有明文口令/Token
    const stored = await readKv<{ createdAt: number; reason: string; text: string }>(KV_KEY_BACKUP_PRE_IMPORT);
    expect(stored?.text).toContain('s-old');
    expect(stored?.text).not.toContain(PW);
    expect(stored?.text).not.toContain(TOKEN);

    const rolled = await backupService.restorePreImportSnapshot();
    expect(rolled.sources).toBe(1);
    expect(await sourceIds()).toEqual(before);
    // 回退不再产生新快照：唯一的救命副本不能被坏状态替换
    const after = await backupService.getPreImportSnapshot();
    expect(after).toHaveLength(1);
    expect(after[0]?.createdAt).toBe(info[0]?.createdAt);

    await backupService.discardPreImportSnapshot();
    expect(await backupService.getPreImportSnapshot()).toEqual([]);
    expect(await kvRepo.get(KV_KEY_BACKUP_PRE_IMPORT)).toBeNull();
  });

  it('skipSnapshot 用于回退自身；超 7 天的快照读到时即清理', async () => {
    await sourceRepo.save(makeSource('s1'));
    const { file } = await exportBackup();

    const skipped = await backupService.importData(file, 'overwrite', { skipSnapshot: true });
    expect(skipped.snapshotTaken).toBe(false);
    expect(await backupService.getPreImportSnapshot()).toEqual([]);

    await kvRepo.set(KV_KEY_BACKUP_PRE_IMPORT, {
      createdAt: Date.now() - BACKUP_PRE_IMPORT_TTL_MS - 60_000,
      reason: '覆盖导入',
      text: JSON.stringify(file),
    });
    expect(await backupService.getPreImportSnapshot()).toEqual([]);
    // 不是"看不见"，是真的删掉了（不留一份回不去的历史占空间）
    expect(await kvRepo.get(KV_KEY_BACKUP_PRE_IMPORT)).toBeNull();
  });

  it('BK-03 批次 D：连续两次导入留两份快照，槽位可指名回退且回退不消耗快照', async () => {
    await sourceRepo.save(makeSource('s-0'));

    const file = (await exportBackup()).file;
    await backupService.importData(
      { ...file, sources: [makeSource('s-1')] } as BackupFile,
      'overwrite',
      { snapshotReason: '第一次导入' },
    );
    await backupService.importData(
      { ...file, sources: [makeSource('s-2')] } as BackupFile,
      'overwrite',
      { snapshotReason: '第二次导入' },
    );

    const list = await backupService.getPreImportSnapshot();
    expect(list.map((row) => row.slot)).toEqual([0, 1]);
    expect(list.map((row) => row.reason)).toEqual(['第二次导入', '第一次导入']);
    // 各槽装的是各自那一刻的库：第二槽是第一次导入**之前**的状态，不是第一次导入之后
    const newest = await readKv<{ text: string }>(KV_KEY_BACKUP_PRE_IMPORT);
    const older = await readKv<{ text: string }>(KV_KEY_BACKUP_PRE_IMPORT_PREV);
    expect(newest?.text).toContain('s-1');
    expect(older?.text).toContain('s-0');

    const rolled = await backupService.restorePreImportSnapshot(1);
    expect(rolled.sources).toBe(1);
    expect(await sourceIds()).toEqual(['s-0']);
    // 两份都留着：退完还能再退，不至于把唯一的另一条退路换成刚退回来的状态
    expect(await backupService.getPreImportSnapshot()).toHaveLength(2);

    // 只丢最新一份 → 另一槽那份还在，界面上仍能回退
    await backupService.discardPreImportSnapshot(0);
    const rest = await backupService.getPreImportSnapshot();
    expect(rest).toHaveLength(1);
    expect(rest[0]?.reason).toBe('第一次导入');
    expect(await kvRepo.get(KV_KEY_BACKUP_PRE_IMPORT)).toBeNull();
    expect(await kvRepo.get(KV_KEY_BACKUP_PRE_IMPORT_PREV)).not.toBeNull();
  });

  it('BK-03 批次 D：TTL 只清过期那一格，剩下那份顶到序号 0 后丢弃也删对键位', async () => {
    await sourceRepo.save(makeSource('s1'));
    const { text } = await exportBackup();
    const stamp = (days: number) => Date.now() - days * 24 * 60 * 60 * 1000;

    await kvRepo.set(KV_KEY_BACKUP_PRE_IMPORT, {
      createdAt: stamp(8),
      reason: '过期的最新一份',
      text,
    });
    await kvRepo.set(KV_KEY_BACKUP_PRE_IMPORT_PREV, {
      createdAt: stamp(3),
      reason: '还没过期的更早一份',
      text,
    });

    const list = await backupService.getPreImportSnapshot();
    expect(list.map((row) => row.reason)).toEqual(['还没过期的更早一份']);
    expect(list[0]?.slot).toBe(0);
    expect(await kvRepo.get(KV_KEY_BACKUP_PRE_IMPORT)).toBeNull();
    expect(await kvRepo.get(KV_KEY_BACKUP_PRE_IMPORT_PREV)).not.toBeNull();

    // 序号 0 现在指的是第二槽那份：按固定键位删就会删错对象（这里删的是空槽，旧行会留着）
    await backupService.discardPreImportSnapshot(0);
    expect(await backupService.getPreImportSnapshot()).toEqual([]);
    expect(await kvRepo.get(KV_KEY_BACKUP_PRE_IMPORT_PREV)).toBeNull();
  });

  it('BK-03 批次 D：覆盖导入留不下快照就阻断，合并导入只记失败不拦人', async () => {
    await sourceRepo.save(makeSource('s-keep'));
    const { file } = await exportBackup();
    const failing = new Error('存储配额用尽');

    vi.spyOn(kvRepo, 'set').mockRejectedValueOnce(failing).mockRejectedValueOnce(failing);

    // 决策 D7：覆盖是唯一不可逆的操作，没有退路就别动手
    await expect(backupService.importData(file, 'overwrite')).rejects.toThrow('存储配额用尽');
    // 阻断发生在写库之前：库里还是原样，不存在"半套状态"
    expect(await sourceIds()).toEqual(['s-keep']);

    // 合并导入可逆（本机更新仍在），快照留不下只把失败写进报告，不把用户挡在门外
    const merged = await backupService.importData(file, 'merge');
    expect(merged.snapshotTaken).toBe(false);
    const step = merged.steps.find((row) => row.key === 'snapshot');
    expect(step).toMatchObject({ ok: false, count: 0 });
    // 失败原因取底层那句：折成"操作失败，请重试"就等于没报
    expect(step?.detail).toContain('存储配额用尽');
    expect(await sourceIds()).toEqual(['s-keep']);
  });

  it('BK-03 批次 D：开了备份加密时快照同样加密，回退仍解得开', async () => {
    await sourceRepo.save(makeSource('s-secret'));
    // 走真实开启链路：`settingsService` 会把缺 salt/校验块的 `encryptionEnabled` 归零，
    // 直接 update 一个裸 flag 等于没开加密
    await setupBackupEncryption(PASSWORD);

    const { file } = await exportBackup();
    await backupService.importData({ ...file, sources: [makeSource('s-after')] } as BackupFile, 'overwrite');

    const stored = await readKv<{ text: string; encrypted?: boolean }>(KV_KEY_BACKUP_PRE_IMPORT);
    expect(stored?.encrypted).toBe(true);
    expect(isEncryptedBackup(stored?.text ?? '')).toBe(true);
    // 密文里读不到源 id：明文快照等于给"已加密"的备份留了个后门
    expect(stored?.text).not.toContain('s-secret');
    expect((await backupService.getPreImportSnapshot())[0]?.encrypted).toBe(true);

    expect(await sourceIds()).toEqual(['s-after']);
    const rolled = await backupService.restorePreImportSnapshot();
    expect(rolled.sources).toBe(1);
    expect(await sourceIds()).toEqual(['s-secret']);
  });
});
