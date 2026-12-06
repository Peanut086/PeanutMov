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
 *
 * #86 补的是**另一半**：`authedUrl` 在字节还在飞的时候也是 `null`，调用方那句
 * `authedUrl ?? 原地址` 于是会在鉴权源上先把裸地址绑进 `<img>`，等 blob 到手再换——
 * 换是换不过来了，请求已经发出去并吃了 401（真机 12-04 `dav-access-1.log`：带头 200 与
 * 裸地址 401 只差 2 ms，同一个 `poster.png`）。`pending` 就是为了让调用方区分
 * 「还在路上」与「路上没有东西」：前者留空，后者才允许退回原地址。
 */
import { ref, watch, type Ref } from 'vue';

import { authedPosterService } from '@/services/authedPosterService';

export function useAuthedPoster(
  sourceId: Ref<string | null | undefined>,
  url: Ref<string | null | undefined>,
): { authedUrl: Ref<string | null>; pending: Ref<boolean> } {
  const authedUrl = ref<string | null>(null);
  /** 正在「带头取字节」：这期间调用方不得绑裸地址 */
  const pending = ref(false);
  /** 同一张图可能被源 / 地址改动连续触发，只认最后一次 */
  let seq = 0;

  watch(
    [url, sourceId],
    ([nextUrl, nextSourceId]) => {
      const current = (seq += 1);
      authedUrl.value = null;
      if (!nextUrl || !authedPosterService.needsHeaders(nextSourceId)) {
        pending.value = false;
        return;
      }
      pending.value = true;
      void authedPosterService.objectUrlOf(nextSourceId, nextUrl).then((objectUrl) => {
        if (current !== seq) return;
        pending.value = false;
        authedUrl.value = objectUrl;
      });
    },
    { immediate: true },
  );

  return { authedUrl, pending };
}
