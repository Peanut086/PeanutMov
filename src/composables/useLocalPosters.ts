/**
 * 一批本地作品行 → 封面地址（MD-03 批次 B）
 *
 * 列表一次给 20~100 行，每行的 `item.poster` 只是身份（`fileId + revision`）。这里把那批
 * 身份交给 `localPosterCache` 换地址，结果记在组件实例里：同一页翻回来不该再读一遍图，
 * 换筛选条件也不该让已经到手的图闪一下。
 *
 * 三种状态要分得开，否则界面只能猜：
 * - 没有封面身份（目录里就没图 / 图都不可用）→ 直接占位，不产生 promise；
 * - 有身份但还没读回来 → **等**（这一期间也是同一个占位方块，但不算「确认没有」）；
 * - 读回来了（成功给地址，失败给 `null`）→ 定论，本实例内不再重试。
 *
 * `blob:` 的生命归 `localPosterCache`（LRU 淘汰即撤销），这里只持有字符串；卸载时不撤销——
 * 同一张图可能正被别处用着。
 */
import { ref, watch, type Ref } from 'vue';

import { localFileCacheKey } from '@/services/localFingerprint';
import { localPosterCache } from '@/services/localPosterCache';
import type { LocalPosterRef } from '@/types';

export interface LocalPosterCarrier {
  poster: LocalPosterRef | null;
}

export function useLocalPosterUrls<T extends LocalPosterCarrier>(items: Ref<T[]>) {
  /**
   * 已结算的封面：键在表里就是定论（值为地址或 `null`），不在表里就是还在等。
   *
   * 结算时逐键就地写，不做 `{ ...resolved.value, [key]: url }`：整表重建会把读过的每一键依赖
   * 全部作废（换的是 ref 的 `.value`，不是某格），N 张图结算完就是 O(N²) 次拷贝加 N 个临时对象，
   * 而列表那一侧每张图结算都要重算全部行。就地赋值只让「读这一格」的行失效。
   */
  const resolved = ref<Record<string, string | null>>({});
  /** 已经派过活的键（含在途的）：翻页与筛选反复触发 watch 时不重复排队 */
  const dispatched = new Set<string>();

  watch(
    items,
    (rows) => {
      for (const row of rows) {
        const poster = row.poster;
        if (!poster) continue;
        const key = localFileCacheKey(poster.fileId, poster.revision);
        if (dispatched.has(key)) continue;
        dispatched.add(key);
        void localPosterCache.urlOf(poster).then((url) => {
          resolved.value[key] = url;
        });
      }
    },
    { immediate: true },
  );

  /** 这一行的封面地址；`null` = 没有可用封面，或还没读回来（要看 {@link posterPending}） */
  function posterUrlOf(carrier: T): string | null {
    const poster = carrier.poster;
    if (!poster) return null;
    return resolved.value[localFileCacheKey(poster.fileId, poster.revision)] ?? null;
  }

  /** 有封面身份但还没读回来：这期间界面保持占位方块，不要闪一张生成的片名海报 */
  function posterPending(carrier: T): boolean {
    const poster = carrier.poster;
    if (!poster) return false;
    return resolved.value[localFileCacheKey(poster.fileId, poster.revision)] === undefined;
  }

  /** 已定论的键数（测试用：证明「同一批行换筛选后不会重复取图」） */
  function resolvedCount(): number {
    return Object.keys(resolved.value).length;
  }

  return { resolved, posterUrlOf, posterPending, resolvedCount };
}
