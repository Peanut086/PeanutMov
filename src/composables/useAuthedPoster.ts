/**
 * 带鉴权源的封面地址（D2 的两条旁路径）
 *
 * `PosterImage` 早在 `a7d2eaf` 走过「带头取字节 → `blob:`」，但装饰用的 `<img>` 位是手写的
 * `sizedImage(...)` 直接进 `src`——WebDAV / AList 的封面在 `<img>` 通路上没有注头入口，
 * 于是详情页顶部背景与播放页音频底色恒 401（真机 12-03：`naturalWidth 0`）。
 *
 * 这里只承担「异步解析地址 + 只认最后一次结果」这一层：哪些源需要它、`blob:` 的复用与撤销
 * 都在 `authedPosterService`。非鉴权源不产生 promise，`authedUrl` 恒为 `null`，
 * 调用方拿到的渲染时机与改动前逐帧一致。
 */
import { ref, watch, type Ref } from 'vue';

import { authedPosterService } from '@/services/authedPosterService';

export function useAuthedPoster(
  sourceId: Ref<string | null | undefined>,
  url: Ref<string | null | undefined>,
): { authedUrl: Ref<string | null> } {
  const authedUrl = ref<string | null>(null);
  /** 同一张图可能被源 / 地址改动连续触发，只认最后一次 */
  let seq = 0;

  watch(
    [url, sourceId],
    ([nextUrl, nextSourceId]) => {
      const current = (seq += 1);
      authedUrl.value = null;
      if (!nextUrl || !authedPosterService.needsHeaders(nextSourceId)) return;
      void authedPosterService.objectUrlOf(nextSourceId, nextUrl).then((objectUrl) => {
        if (current !== seq) return;
        authedUrl.value = objectUrl;
      });
    },
    { immediate: true },
  );

  return { authedUrl };
}
