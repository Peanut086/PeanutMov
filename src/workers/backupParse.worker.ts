/**
 * BK-03 批次 E（决策 D8 档 1）：备份解析 Worker。
 *
 * 只做「取正文 → 解析 → 摘要校验 → 归一化」这一段纯 CPU 活，不碰 IndexedDB：
 * 写库永远发生在主线程的事务里（§3.4）。万级条目的备份最重的就是这段，
 * 搬过来之后主线程只剩一次结构化克隆的往返（`File` 按引用克隆，不复制正文）。
 * 取正文走 `parseBackupFile` 的默认臂（一次性 `file.text()` + `JSON.parse`）：BK-03 第 5 条
 * 的分块臂实测既慢又更吃内存，门槛已设为不可达，见 `backupStream.ts` 文件头。
 *
 * 与主线程用的是**同一份** `backupParse` 实现，所以两条路径不会各自漂移；
 * Worker 里抛不出去的 `AppError` 用 `toShape()` 过界，主线程原样重建后再抛——
 * 界面上念到的还是「摘要不符」而不是「操作失败，请重试」。
 */
import { parseBackupFile } from '@/services/backupParse';
import { toAppError } from '@/shared/errors';
import type { AppErrorShape, BackupFile } from '@/types';

interface ParseRequest {
  id: number;
  file: File;
}

type ParseResponse =
  | { id: number; ok: true; file: BackupFile }
  | { id: number; ok: false; error: AppErrorShape };

const ctx = self as unknown as {
  onmessage: ((event: MessageEvent<ParseRequest>) => void) | null;
  postMessage: (message: ParseResponse) => void;
};

ctx.onmessage = (event) => {
  const { id, file } = event.data;
  void (async () => {
    try {
      ctx.postMessage({ id, ok: true, file: await parseBackupFile(file) });
    } catch (e) {
      ctx.postMessage({ id, ok: false, error: toAppError(e, 'E_PARSE').toShape() });
    }
  })();
};
