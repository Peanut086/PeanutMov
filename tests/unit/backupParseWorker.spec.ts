import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { backupService } from '@/services/backupService';
import { parseBackupText } from '@/services/backupParse';
import {
  acquireBackupParseWorker,
  resetBackupParseWorkerFactory,
  setBackupParseWorkerFactory,
  type BackupParseOutcome,
  type BackupParseWorkerClient,
} from '@/services/backupParseWorkerClient';
import { BACKUP_SCHEMA_VERSION } from '@/shared/constants';
import { AppError } from '@/shared/errors';

import { resetAll } from './helpers';

/**
 * BK-03 批次 E（决策 D8 档 1）：备份解析卸载到 Worker 后的接线契约。
 *
 * Worker 是**加速件不是必需件**，所以这里钉的全是降级行为：
 * Worker 给的结论要原样采信（含它判定的文档错误，回主线程重跑只是把同一个错再算一遍）、
 * Worker 起不来或半路断了要安静回落、用完必须 `terminate`（一次导入一个 Worker，不留常驻）。
 */

function fakeClient(outcome: BackupParseOutcome | (() => Promise<BackupParseOutcome>)) {
  const parse = vi.fn(async () =>
    typeof outcome === 'function' ? await outcome() : outcome,
  );
  const dispose = vi.fn();
  const client: BackupParseWorkerClient = { parse, dispose };
  setBackupParseWorkerFactory(() => client);
  return { client, parse, dispose };
}

/** 一份真实的导出正文：绕开手搓结构，测的就是「同一条链的两个入口」 */
async function exportedText(): Promise<string> {
  const blob = await backupService.exportData({ includeCredentials: false });
  return blob.text();
}

function fileOf(text: string) {
  const textFn = vi.fn(async () => text);
  const file = { size: text.length, text: textFn, name: 'backup.json' } as unknown as File;
  return { file, textFn };
}

describe('备份解析 Worker 卸载（BK-03 批次 E）', () => {
  beforeEach(async () => {
    await resetAll();
    resetBackupParseWorkerFactory();
  });

  afterEach(() => {
    resetBackupParseWorkerFactory();
    vi.restoreAllMocks();
  });

  it('默认工厂拿不到 Worker 时返回 null（主线程兜底始终在）', () => {
    // happy-dom 没有 Worker；真机上构造被 CSP 挡下也是同一条路
    expect(acquireBackupParseWorker()).toBeNull();
  });

  it('Worker 可用时采信它的结果，并且用完即散', async () => {
    const text = await exportedText();
    const { file } = fileOf(text);
    const workerFile = await parseBackupText(text);
    const fake = { ...workerFile, appVersion: '来自 Worker' };
    const { parse, dispose } = fakeClient({ status: 'parsed', file: fake });

    const got = await backupService.parseBackup(file);

    expect(got.appVersion).toBe('来自 Worker');
    expect(parse).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('Worker 判定的文档错误原样抛出，不回主线程重读文件', async () => {
    const { file, textFn } = fileOf('{"schemaVersion":8}');
    const error = new AppError('E_PARSE', '备份内容摘要不符，文件可能已损坏或被改动，已拒绝导入', {
      detail: '期望 deadbeef…，实得 1234567890ab…',
    });
    const { parse, dispose } = fakeClient({ status: 'rejected', error });

    await expect(backupService.parseBackup(file)).rejects.toThrow(/摘要不符/);
    await expect(backupService.parseBackup(file)).rejects.toMatchObject({
      code: 'E_PARSE',
      detail: '期望 deadbeef…，实得 1234567890ab…',
    });
    expect(parse).toHaveBeenCalledTimes(2);
    expect(textFn).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledTimes(2);
  });

  it('Worker 报「不可用」时回落主线程，结果与 Worker 路径一致', async () => {
    const text = await exportedText();
    const { file, textFn } = fileOf(text);
    fakeClient({ status: 'unavailable', reason: new Error('backup parse worker unavailable') });

    const got = await backupService.parseBackup(file);

    expect(textFn).toHaveBeenCalledTimes(1);
    expect(got).toEqual(await parseBackupText(text));
  });

  it('Worker 自身抛异常（脚本载入失败）也回落主线程，不把导入打断', async () => {
    const text = await exportedText();
    const { file } = fileOf(text);
    setBackupParseWorkerFactory(() => ({
      parse: async () => {
        throw new Error('worker died');
      },
      dispose: () => undefined,
    }));

    await expect(backupService.parseBackup(file)).resolves.toMatchObject({
      schemaVersion: BACKUP_SCHEMA_VERSION,
    });
  });

  it('空文件仍在派发前挡下，不浪费一个 Worker', async () => {
    const { file, textFn } = fileOf('');
    const { parse } = fakeClient({ status: 'parsed', file: await parseBackupText(await exportedText()) });

    await expect(backupService.parseBackup(file)).rejects.toThrow(/备份文件为空/);
    expect(parse).not.toHaveBeenCalled();
    expect(textFn).not.toHaveBeenCalled();
  });

  it('主线程回落同样过摘要校验（A6② 不因卸载而松动）', async () => {
    const raw = JSON.parse(await exportedText()) as { digest?: string; exportedAt: number };
    expect(raw.digest).toMatch(/^[0-9a-f]{64}$/);
    // 只改正文、留着原摘要：等价于「文件被改动过一格」
    const tampered = JSON.stringify({ ...raw, exportedAt: raw.exportedAt + 1000 });
    const { file } = fileOf(tampered);
    fakeClient({ status: 'unavailable', reason: new Error('down') });

    await expect(backupService.parseBackup(file)).rejects.toThrow(/摘要不符/);
  });
});
