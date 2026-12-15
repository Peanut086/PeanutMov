/**
 * 入队前可用空间闸门（B2③ / O3）
 *
 * `downloadPreflight.summarizeStorage` 里已有「所需 = 估算 ×1.1」的相对判定，但那条链
 * 只在预检面板里用（面板 `DownloadPreflightSheet` 已随 U7 删除，`downloadStore.preflight` 无视图调用），
 * 详情页/播放页的「下载全部」直连 `downloadService.createMany`，绝对水位此前无人守。
 * 这里补最低可用空间闸门：低于阈值拒绝新建任务，取不到可用空间时放行
 * （与预检同一条「探测失败不误伤用户」口径，Android 原生查不到 / Web 无 estimate 都会回 null）。
 */
import { getStorageInfo } from '@/native/mediaToolPlugin';
import { DOWNLOAD_MIN_FREE_BYTES, STORAGE_HEADROOM_PROBE_TTL_MS } from '@/shared/constants';
import { AppError } from '@/shared/errors';
import { logger } from '@/shared/logger';

export interface HeadroomView {
  /** 是否拿到了可用的读数（false = 探测不可用，按放行处理） */
  measured: boolean;
  freeBytes: number;
  minFreeBytes: number;
  /** 够不够入队；探测不可用时恒为 true */
  enough: boolean;
  checkedAt: number;
}

let cached: HeadroomView | null = null;
let inFlight: Promise<HeadroomView> | null = null;

function megabytes(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(0)} MB`;
}

async function probe(minFreeBytes: number): Promise<HeadroomView> {
  const info = await getStorageInfo();
  if (!info) {
    logger.debug('可用空间探测不可用，入队闸门放行');
    return {
      measured: false,
      freeBytes: 0,
      minFreeBytes,
      enough: true,
      checkedAt: Date.now(),
    };
  }
  const view: HeadroomView = {
    measured: true,
    freeBytes: info.freeBytes,
    minFreeBytes,
    enough: info.freeBytes >= minFreeBytes,
    checkedAt: Date.now(),
  };
  logger.info('入队空间闸门', {
    freeBytes: view.freeBytes,
    minFreeBytes,
    enough: view.enough,
  });
  if (!view.enough) {
    logger.warn('存储空间低于入队阈值', {
      freeBytes: view.freeBytes,
      minFreeBytes,
    });
  }
  return view;
}

/**
 * 读当前可用空间。`PROBE_TTL` 内的重复调用复用上一次读数——
 * 批量入队 50 集会走到这里 50 次，不该打 50 次原生磁盘查询。
 */
export function readHeadroom(opts?: {
  force?: boolean;
  minFreeBytes?: number;
}): Promise<HeadroomView> {
  const minFreeBytes = opts?.minFreeBytes ?? DOWNLOAD_MIN_FREE_BYTES;
  if (
    !opts?.force &&
    cached &&
    cached.minFreeBytes === minFreeBytes &&
    Date.now() - cached.checkedAt < STORAGE_HEADROOM_PROBE_TTL_MS
  ) {
    return Promise.resolve(cached);
  }
  if (!inFlight) {
    inFlight = probe(minFreeBytes)
      .then((view) => {
        cached = view;
        return view;
      })
      .finally(() => {
        inFlight = null;
      });
  }
  return inFlight;
}

/** 上一次读数（下载页提示条用，不触发探测） */
export function peekHeadroom(): HeadroomView | null {
  return cached;
}

/**
 * 入队闸门：不够就抛 `E_STORAGE_QUOTA`，由调用方已有的
 * `catch → toast.error(toErrorShape(e).message)` 呈现（详情页/播放页均如此）。
 */
export async function assertEnqueueHeadroom(minFreeBytes?: number): Promise<HeadroomView> {
  const view = await readHeadroom({ minFreeBytes });
  if (!view.enough) {
    // 数字进 message：调用方的 toast 只取 message（`toErrorShape(e).message`），
    // 光说「空间不足」用户不知道该清多少才够（与「队列已满(n)」同一口径）
    throw new AppError(
      'E_STORAGE_QUOTA',
      `存储空间不足（剩余 ${megabytes(view.freeBytes)}），已暂停加入下载`,
      { detail: `需保留 ${megabytes(view.minFreeBytes)} 以上，清理后重试`, retryable: true },
    );
  }
  return view;
}

/** 单测复位缓存 */
export function __resetHeadroom(): void {
  cached = null;
  inFlight = null;
}
