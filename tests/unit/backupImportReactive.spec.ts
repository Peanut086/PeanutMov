import { beforeEach, describe, expect, it } from 'vitest';
import { isReactive, ref } from 'vue';

import { historyRepo } from '@/db/repositories/historyRepo';
import { sourceRepo } from '@/db/repositories/sourceRepo';
import { backupService } from '@/services/backupService';
import { historyService } from '@/services/historyService';
import type { BackupFile, Source } from '@/types';

import { resetAll } from './helpers';

/**
 * 备份页「从文件导入」的代理脱壳（12-03 真机定案的 P1）
 *
 * 真机现象：选完备份文件点导入，必定弹「导入失败，未导入任何数据：Failed to execute 'put' on
 * 'IDBObjectStore' … DataCloneError」。根因不在解析、不在事务，而在页面把备份存进了深 `ref`——
 * `parsed.value` 是 reactive 代理，`normalizeBackupFile` 只做一层浅拷贝，嵌套的 `auth`/`headers`
 * 仍是代理，`sources.put` 因此在真机 IndexedDB 上必炸。
 *
 * `ref` 这一层是单测抓不到的（服务层历来只收普通对象），所以这里显式造出页面上的那个形态。
 */

const NOW = 1_700_000_000_000;

function makeSource(id: string): Source {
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
    auth: { mode: 'basic', username: 'admin', password: 'plain-pw', token: 'plain-tk' },
    headers: { 'X-Trace': '1' },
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

/** 导出一份带嵌套对象（auth/headers）与历史记录的备份，等同于页面上 parsed.value 的内容 */
async function exportBackup(): Promise<BackupFile> {
  await sourceRepo.save(makeSource('src-1'));
  await historyService.saveProgress({
    sourceId: 'src-1',
    mediaId: 'src-1:m1',
    episodeId: 'src-1:m1:e1',
    episodeNumber: 1,
    title: '测试影片',
    posterUrl: null,
    positionSec: 120,
    durationSec: 1000,
    totalEpisodes: 20,
    mediaSnapshot: {
      sourceItemId: 'm1',
      type: 'series',
      year: 2024,
      episodeCount: 20,
      originalTitle: null,
    },
  });

  const blob = await backupService.exportData({ includeCredentials: true });
  return JSON.parse(await blob.text()) as BackupFile;
}

describe('备份导入 · 调用方传入 reactive 代理', () => {
  beforeEach(async () => {
    await resetAll();
  });

  it('深 ref 包过的备份照样能导入（真机上这一步必炸 DataCloneError）', async () => {
    const file = await exportBackup();
    await sourceRepo.clear();
    await historyRepo.clear();
    expect(await sourceRepo.get('src-1')).toBeNull();

    const box = ref<BackupFile | null>(file);
    const parsed = box.value as BackupFile;
    // 前提成立才谈得上守卫：这就是 BackupView 里 parsed.value 的形态
    expect(isReactive(parsed)).toBe(true);

    const report = await backupService.importData(parsed, 'merge');

    expect(report.sources).toBe(1);
    expect(report.history).toBe(1);
  });

  it('脱壳后嵌套字段是完整落库的，不是被浅拷贝抹成代理残渣', async () => {
    const file = await exportBackup();
    await sourceRepo.clear();
    await historyRepo.clear();

    await backupService.importData(ref<BackupFile | null>(file).value as BackupFile, 'overwrite');

    const source = await sourceRepo.get('src-1');
    expect(source?.auth).toEqual({ mode: 'basic', username: 'admin', password: 'plain-pw', token: 'plain-tk' });
    expect(source?.headers).toEqual({ 'X-Trace': '1' });

    const history = (await historyRepo.listAll())[0];
    expect(history?.title).toBe('测试影片');
    expect(history?.mediaSnapshot?.sourceItemId).toBe('m1');
    // 落库值必须是纯数据：读到内存再克隆一次仍可用，才算真的没把代理塞进库里
    expect(() => structuredClone(source)).not.toThrow();
  });
});
