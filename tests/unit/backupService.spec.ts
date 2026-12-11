import { beforeEach, describe, expect, it } from 'vitest';

import { backupService, summarizeBackup } from '@/services/backupService';
import { normalizeBackupFile } from '@/services/backupParse';
import { collectionItemRepo } from '@/db/repositories/collectionItemRepo';
import { collectionRepo } from '@/db/repositories/collectionRepo';
import { downloadRepo } from '@/db/repositories/downloadRepo';
import { favoriteRepo } from '@/db/repositories/favoriteRepo';
import { historyRepo } from '@/db/repositories/historyRepo';
import { sourceService } from '@/services/sourceService';
import type { BackupFile, DownloadTask, FavoriteRecord, HistoryRecord } from '@/types';

import { resetAll } from './helpers';

/**
 * 备份契约（API-13 / FR-40 / CHG-04）
 *
 * FR-40：「导出：源配置（默认不含密码/Token，可选包含）、设置、收藏、历史、
 * **下载任务元数据**，生成 JSON 文件；不含视频文件与 Blob。」
 * 因此 `collectBackup` 必须真实导出下载任务，但只能是元数据：
 * 不含 `sink`/`filePath`/`blobKey`，不读 `blobs` 表。
 */

function sampleTask(overrides: Partial<DownloadTask> = {}): DownloadTask {
  const now = 1_700_000_000_000;
  return {
    id: 'task-1',
    sourceId: 'src-1',
    mediaId: 'src-1:m1',
    episodeId: 'src-1:m1:e1',
    episodeNumber: 1,
    title: '测试影片',
    episodeTitle: '第 1 集',
    posterUrl: 'https://img.example.com/p.jpg',
    url: 'https://cdn.example.com/a.mp4?token=SECRET-TOKEN',
    headers: { Authorization: 'Bearer SECRET', 'User-Agent': 'PeanutMov' },
    format: 'mp4',
    quality: '1080p',
    status: 'completed',
    priority: now,
    totalBytes: 10_000,
    downloadedBytes: 10_000,
    speedBps: 0,
    retries: 0,
    maxRetries: 2,
    resumable: true,
    sink: 'idb-blob',
    filePath: null,
    blobKey: 'blob-abc',
    errorCode: null,
    errorMessage: null,
    createdAt: now,
    updatedAt: now,
    completedAt: now,
    ...overrides,
  };
}

describe('backupService 导出下载任务元数据（FR-40 / CHG-04）', () => {
  beforeEach(async () => {
    await resetAll();
  });

  it('包含下载任务，且剔除 sink / filePath / blobKey', async () => {
    await downloadRepo.save(sampleTask());
    await downloadRepo.save(
      sampleTask({ id: 'task-2', mediaId: 'src-1:m2', episodeId: 'src-1:m2:e1', sink: 'filesystem', filePath: 'downloads/x.mp4', blobKey: null }),
    );

    const blob = await backupService.exportData({ includeCredentials: false });
    const json = JSON.parse(await blob.text()) as BackupFile;

    expect(json.downloads).toHaveLength(2);
    for (const meta of json.downloads) {
      expect(meta).not.toHaveProperty('sink');
      expect(meta).not.toHaveProperty('filePath');
      expect(meta).not.toHaveProperty('blobKey');
    }
    // 元数据字段保留（供"曾下载过什么"查看/对账）
    expect(json.downloads[0]).toMatchObject({
      id: 'task-1',
      mediaId: 'src-1:m1',
      episodeId: 'src-1:m1:e1',
      title: '测试影片',
      status: 'completed',
      downloadedBytes: 10_000,
      speedBps: 0,
    });
    expect(json.downloads.map((d) => d.id).sort()).toEqual(['task-1', 'task-2']);
  });

  it('不含视频文件/Blob 内容：产物中无 blob 字段与 base64 大字段', async () => {
    await downloadRepo.save(sampleTask());
    const text = await (await backupService.exportData({ includeCredentials: true })).text();

    expect(text).not.toContain('data:video');
    expect(text).not.toContain('"blob":');
    expect(text).not.toContain('"blobKey"');
  });

  it('默认脱敏：下载元数据里的凭据 header 与 URL token 被剔除', async () => {
    await downloadRepo.save(sampleTask());

    const redacted = JSON.parse(
      await (await backupService.exportData({ includeCredentials: false })).text(),
    ) as BackupFile;
    const meta = redacted.downloads[0];
    expect(meta?.headers['Authorization']).toBeUndefined();
    expect(meta?.headers['User-Agent']).toBe('PeanutMov');
    expect(meta?.url).not.toContain('SECRET-TOKEN');

    // 显式包含凭据时才保留（与源配置 auth 的开关语义一致）
    const full = JSON.parse(
      await (await backupService.exportData({ includeCredentials: true })).text(),
    ) as BackupFile;
    expect(full.downloads[0]?.headers['Authorization']).toBe('Bearer SECRET');
    expect(full.downloads[0]?.url).toContain('SECRET-TOKEN');
  });

  it('无下载任务时 downloads 为 []（而不是缺字段）', async () => {
    const json = JSON.parse(
      await (await backupService.exportData({ includeCredentials: false })).text(),
    ) as BackupFile;
    expect(json.downloads).toEqual([]);
  });

  it('summarizeBackup 的 downloads 计数与真实任务数一致（备份页"下载 N"）', async () => {
    await downloadRepo.save(sampleTask());
    await downloadRepo.save(sampleTask({ id: 'task-2', mediaId: 'src-1:m2' }));

    const json = JSON.parse(
      await (await backupService.exportData({ includeCredentials: false })).text(),
    ) as BackupFile;

    expect(summarizeBackup(json).downloads).toBe(2);
  });
});

describe('backupService 导入：下载元数据不恢复、不污染现有数据', () => {
  beforeEach(async () => {
    await resetAll();
  });

  it('importData 不重新创建下载任务（元数据脱离文件无法续传）', async () => {
    await downloadRepo.save(sampleTask());
    const backup = JSON.parse(
      await (await backupService.exportData({ includeCredentials: false })).text(),
    ) as BackupFile;
    expect(backup.downloads).toHaveLength(1);

    // 模拟换机：清空下载表后再导入
    await downloadRepo.clear();
    const report = await backupService.importData(backup, 'merge');

    expect(report.downloads).toBe(1); // 报告"备份中携带的任务数"
    expect(await downloadRepo.listAll()).toHaveLength(0); // 但不落库
  });

  it('normalizeBackupFile 丢弃伪造的 sink/filePath/blobKey 与不可用条目', async () => {
    const normalized = normalizeBackupFile({
      schemaVersion: 1,
      sources: [],
      downloads: [
        { ...sampleTask(), sink: 'hacked', filePath: '/etc/passwd', blobKey: 'stolen' },
        { id: 'no-url' }, // 缺少 url/mediaId/episodeId → 丢弃
        'not-an-object',
      ],
    });

    expect(normalized.downloads).toHaveLength(1);
    const meta = normalized.downloads[0] as Record<string, unknown>;
    expect(meta['sink']).toBeUndefined();
    expect(meta['filePath']).toBeUndefined();
    expect(meta['blobKey']).toBeUndefined();
    expect(meta['id']).toBe('task-1');
  });

  it('round-trip：导出 → 再解析，下载条数与关键字段一致', async () => {
    await downloadRepo.save(sampleTask());
    const exported = await (await backupService.exportData({ includeCredentials: true })).text();
    const normalized = normalizeBackupFile(JSON.parse(exported));

    expect(normalized.downloads).toHaveLength(1);
    expect(normalized.downloads[0]).toMatchObject({
      id: 'task-1',
      mediaId: 'src-1:m1',
      episodeId: 'src-1:m1:e1',
      status: 'completed',
      format: 'mp4',
      quality: '1080p',
    });
  });
});

describe('backupService 既有契约回归（sources / favorites / history）', () => {
  beforeEach(async () => {
    await resetAll();
  });

  it('源默认脱敏 password/token，勾选后保留明文', async () => {
    await sourceService.create({
      key: 'alist-a',
      name: '家里 AList',
      type: 'alist',
      baseUrl: 'https://alist.example.com',
      auth: { mode: 'basic', username: 'u', password: 'p', token: 't' },
    });

    const redacted = JSON.parse(
      await (await backupService.exportData({ includeCredentials: false })).text(),
    ) as BackupFile;
    expect(redacted.sources[0]?.auth.password).toBeNull();
    expect(redacted.sources[0]?.auth.token).toBeNull();
    expect(redacted.sources[0]?.auth.username).toBe('u');

    const full = JSON.parse(
      await (await backupService.exportData({ includeCredentials: true })).text(),
    ) as BackupFile;
    expect(full.sources[0]?.auth.password).toBe('p');
  });

  it('导入还原源/收藏/历史，且不修改下载表', async () => {
    const source = await sourceService.create({
      key: 'alist-a',
      name: '家里 AList',
      type: 'alist',
      baseUrl: 'https://alist.example.com',
    });
    const favorite: FavoriteRecord = {
      id: `${source.id}:m1`,
      sourceId: source.id,
      mediaId: 'm1',
      title: '收藏影片',
      posterUrl: null,
      type: 'movie',
      year: 2024,
      sourceRemoved: false,
      createdAt: Date.now(),
    };
    const history: HistoryRecord = {
      id: `${source.id}:m1`,
      sourceId: source.id,
      mediaId: 'm1',
      episodeId: 'm1:e1',
      episodeNumber: 1,
      title: '历史影片',
      posterUrl: null,
      positionSec: 30,
      durationSec: 100,
      progress: 0.3,
      finished: false,
      totalEpisodes: 1,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    await favoriteRepo.save(favorite);
    await historyRepo.save(history);
    await downloadRepo.save(sampleTask({ id: 'keep-me' }));

    const backup = JSON.parse(
      await (await backupService.exportData({ includeCredentials: false })).text(),
    ) as BackupFile;
    await resetAll();

    const report = await backupService.importData(backup, 'overwrite');

    expect(report.sources).toBe(1);
    expect(report.favorites).toBe(1);
    expect(report.history).toBe(1);
    expect(report.settingsRestored).toBe(true);
    expect(await downloadRepo.listAll()).toHaveLength(0);
  });

  it('导入版本过高 / 缺版本抛 E_VERSION_UNSUPPORTED，不改数据', async () => {
    await sourceService.create({ key: 'k', name: '源', type: 'alist', baseUrl: 'https://a.example.com' });

    await expect(
      backupService.importData({ schemaVersion: 99 } as BackupFile, 'overwrite'),
    ).rejects.toMatchObject({ code: 'E_VERSION_UNSUPPORTED' });
    await expect(
      backupService.importData({} as BackupFile, 'overwrite'),
    ).rejects.toMatchObject({ code: 'E_VERSION_UNSUPPORTED' });

    expect(await sourceService.list()).toHaveLength(1);
  });
});

/**
 * A4（2026-12-01）：默认备份不得带出网盘/站点凭据。
 *
 * 脱敏按键名命中（`SENSITIVE_META_KEY`），覆盖 `auth` / `headers` / `ext` 顶层。
 */
describe('backupService · 源凭据脱敏（A4）', () => {
  beforeEach(async () => {
    await resetAll();
  });

  async function createNetdiskSource() {
    return sourceService.create({
      key: 'quark-spider',
      name: '夸克网盘源',
      type: 'spider',
      baseUrl: 'https://example.com/jar',
      headers: { Authorization: 'Bearer SECRET-HDR', Cookie: 'SECRET-COOKIE', 'X-Trace': 'keep-me' },
      ext: { initExt: 'https://example.com/jar;md5;abc', cookie: 'SECRET-EXT-COOKIE', token: 'SECRET-EXT-TOKEN', quality: '1080P' },
    });
  }

  it('默认导出剔除 headers 与 ext 里的凭据键，保留非敏感字段', async () => {
    await createNetdiskSource();

    const json = JSON.parse(
      await (await backupService.exportData({ includeCredentials: false })).text(),
    ) as BackupFile;
    const source = json.sources[0];

    expect(source?.headers).toEqual({ 'X-Trace': 'keep-me' });
    expect(source?.ext).toEqual({ initExt: 'https://example.com/jar;md5;abc', quality: '1080P' });

    const text = JSON.stringify(json);
    for (const secret of ['SECRET-HDR', 'SECRET-COOKIE', 'SECRET-EXT-COOKIE', 'SECRET-EXT-TOKEN']) {
      expect(text).not.toContain(secret);
    }
  });

  it('勾选「包含凭据」时 headers 与 ext 原样保留', async () => {
    await createNetdiskSource();

    const json = JSON.parse(
      await (await backupService.exportData({ includeCredentials: true })).text(),
    ) as BackupFile;
    const source = json.sources[0];

    expect(source?.headers['Cookie']).toBe('SECRET-COOKIE');
    expect(source?.ext?.cookie).toBe('SECRET-EXT-COOKIE');
  });

  it('受管理备份不显式传 includeCredentials 时同样脱敏（默认即安全）', async () => {
    await createNetdiskSource();

    const result = await backupService.runBackup({ source: 'scheduled', local: true, webdav: false });
    expect(result.records).toHaveLength(1);

    const text = await backupService.readBackupText(result.records[0]);
    expect(text).toContain('夸克网盘源');
    expect(text).not.toContain('SECRET-HDR');
    expect(text).not.toContain('SECRET-COOKIE');
    expect(text).not.toContain('SECRET-EXT-COOKIE');
  });

  it('已知边界：initExt 字符串内部的 cookie 不重写（爬虫载荷按原样下发）', async () => {
    await sourceService.create({
      key: 'in-ext',
      name: '内嵌 cookie 的源',
      type: 'spider',
      baseUrl: 'https://example.com/jar',
      ext: { initExt: '{"api":"csp_Quark","cookie":"SECRET-INSIDE"}' },
    });

    const json = JSON.parse(
      await (await backupService.exportData({ includeCredentials: false })).text(),
    ) as BackupFile;
    // 锁定现状而非宣称已脱敏：改写该串等于改爬虫初始化载荷
    expect(JSON.stringify(json.sources[0]?.ext)).toContain('SECRET-INSIDE');
  });
});

/**
 * 海报直链脱敏（BK-03 批次 A 补充收口，口径同决策 D2）
 *
 * 收藏 / 历史 / 片单条目的 `posterUrl` 是源给出的 CDN 图地址，签名参数与播放直链同一形态，
 * 但「不含凭据」这句承诺此前只覆盖了源、直播、下载与订阅——海报是三域一起漏掉的那一格。
 * 这里钉的是**三域都过一遍**：漏掉任何一域，界面都看不出差别，只有分享出去的备份在替用户带 token。
 */
describe('backupService · 海报直链脱敏（BK-03 批次 A 补充收口）', () => {
  const SIGNED = 'https://img.example.com/p.jpg?token=SECRET-POSTER&quality=80';
  const STRIPPED = 'https://img.example.com/p.jpg?quality=80';
  const T0 = 1_700_000_000_000;

  beforeEach(async () => {
    await resetAll();
  });

  async function seedSignedPosters(nullPoster = false): Promise<void> {
    const poster = nullPoster ? null : SIGNED;
    await favoriteRepo.save({
      id: 'src-1:m1',
      sourceId: 'src-1',
      mediaId: 'm1',
      title: '收藏影片',
      posterUrl: poster,
      type: 'movie',
      year: 2024,
      sourceRemoved: false,
      createdAt: T0,
    });
    await historyRepo.save({
      id: 'src-1:m1',
      sourceId: 'src-1',
      mediaId: 'm1',
      episodeId: 'm1:e1',
      episodeNumber: 1,
      title: '历史影片',
      posterUrl: poster,
      positionSec: 30,
      durationSec: 100,
      progress: 0.3,
      finished: false,
      totalEpisodes: 1,
      createdAt: T0,
      updatedAt: T0,
    });
    await collectionRepo.save({
      id: 'col-1',
      name: '想看',
      note: null,
      createdAt: T0,
      updatedAt: T0,
    });
    await collectionItemRepo.save({
      id: 'ci-1',
      collectionId: 'col-1',
      root: '士兵突击',
      fallbackKey: null,
      title: '士兵突击',
      posterUrl: poster,
      type: 'series',
      year: 2006,
      note: null,
      nav: null,
      sourceIds: ['src-1'],
      pendingRelink: false,
      sortOrder: 1024,
      addedAt: T0,
      updatedAt: T0,
    });
  }

  async function exportJson(includeCredentials: boolean): Promise<BackupFile> {
    return JSON.parse(
      await (await backupService.exportData({ includeCredentials })).text(),
    ) as BackupFile;
  }

  it('默认导出把三域海报的凭据参数剔掉，非敏感参数保留', async () => {
    await seedSignedPosters();
    const json = await exportJson(false);

    expect(json.favorites[0]?.posterUrl).toBe(STRIPPED);
    expect(json.history[0]?.posterUrl).toBe(STRIPPED);
    expect(json.collections?.items[0]?.posterUrl).toBe(STRIPPED);
    // 片单本体不含 URL，条目数与片单数不因脱敏而变
    expect(json.collections?.collections).toHaveLength(1);
    expect(JSON.stringify(json)).not.toContain('SECRET-POSTER');
  });

  it('勾选「包含凭据」时三域原样保留', async () => {
    await seedSignedPosters();
    const json = await exportJson(true);

    expect(json.favorites[0]?.posterUrl).toBe(SIGNED);
    expect(json.history[0]?.posterUrl).toBe(SIGNED);
    expect(json.collections?.items[0]?.posterUrl).toBe(SIGNED);
  });

  it('没有海报的条目不受影响（不把 null 写成空串或相对路径）', async () => {
    await seedSignedPosters(true);
    const json = await exportJson(false);

    expect(json.favorites[0]?.posterUrl).toBeNull();
    expect(json.history[0]?.posterUrl).toBeNull();
    expect(json.collections?.items[0]?.posterUrl).toBeNull();
  });

  it('导出 → 导入落库的是脱敏后的地址（摘要仍过校验，round-trip 不返工）', async () => {
    await seedSignedPosters();
    const backup = await exportJson(false);
    await resetAll();

    await backupService.importData(backup, 'overwrite');

    expect((await favoriteRepo.listAll())[0]?.posterUrl).toBe(STRIPPED);
    expect((await historyRepo.listAll())[0]?.posterUrl).toBe(STRIPPED);
    expect((await collectionItemRepo.listAll())[0]?.posterUrl).toBe(STRIPPED);
  });

  it('签名类参数一起剔除（扩名单后），残余边界只剩 `key=` 这类非凭据形态', async () => {
    const signed = 'https://img.example.com/p.jpg?sign=SECRET-SIGN&auth_key=SECRET-AUTH&token=SECRET-TOKEN&key=KEEP&quality=80';
    await favoriteRepo.save({
      id: 'src-1:m1',
      sourceId: 'src-1',
      mediaId: 'm1',
      title: '收藏影片',
      posterUrl: signed,
      type: 'movie',
      year: 2024,
      sourceRemoved: false,
      createdAt: T0,
    });

    const json = await exportJson(false);
    const poster = json.favorites[0]?.posterUrl ?? '';

    // 凭据本身与「凭据的签名」都掉：`sign` / `auth_key` 拿到即可访问资源，与 `token` 同性质
    for (const secret of ['SECRET-SIGN', 'SECRET-AUTH', 'SECRET-TOKEN']) {
      expect(poster, secret).not.toContain(secret);
    }
    // 已知残余边界：`key=` 在网盘与站点里既可能是凭据也可能是内容标识，剔了只会让恢复出来的源取不到图
    expect(poster).toContain('key=KEEP');
    expect(poster).toContain('quality=80');
  });
});
