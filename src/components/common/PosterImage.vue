<script setup lang="ts">
/**
 * 海报图（懒加载 + 失败占位）
 *
 * - `loading="lazy"` + `decoding="async"`，首屏外不请求（NFR-P02）
 * - 加载完成前显示骨架；失败切成占位图标（不显示破图）
 * - 传 `fallbackTitle` 时，地址缺失或加载失败先用片名生成一张兜底海报，兜底图也渲染不出来才切占位
 * - 容器固定 2:3 比例，CLS = 0
 * - `widthPx`（设备像素）决定向源站要多大的图：只有对象存储主机才会真的被缩放，
 *   其余主机原样请求，所以传与不传都不会让图裂（详见 `@/shared/imageSize`）
 * - `coverKey` 把卡片身份写进 DOM：共享元素转场返程时不持有元素引用，
 *   按媒体 id 重新查询当前 rect（虚拟列表会回收 DOM，引用必然是过期的）
 * - `sourceId` 让带鉴权的源（WebDAV / AList）走「带头取字节 → blob」：`<img>` 注不进
 *   Authorization 头，这类封面直连恒 401（D2）
 * - 网络地址**加载失败**时才去问离线缓存（E6/C3）：命中就换成本地字节流出的 `blob:`，
 *   飞行模式下媒体库不再是一片片名兜底图；加载**成功**时顺带回补一份字节进缓存，
 *   下次离线就有。两条都不改变首帧渲染时机，也就不会因为多一次异步读而闪骨架。
 */
import { computed, ref, watch } from 'vue';

import { authedPosterService } from '@/services/authedPosterService';
import { posterCacheService } from '@/services/posterCacheService';
import { sizedImage } from '@/shared/imageSize';
import { titlePoster } from '@/shared/posterFallback';

const props = withDefaults(
  defineProps<{
    src: string | null | undefined;
    alt: string;
    /** 是否显示圆角（卡片外单独使用时可关） */
    rounded?: boolean;
    /** 骨架/占位时的高宽由父级容器决定 */
    eager?: boolean;
    /** 转场身份标识，通常是 mediaId */
    coverKey?: string | null;
    /**
     * 条目所属源。给了它，`http(s)` 封面才会走「带鉴权头取字节 → blob」（D2）；
     * 不给（豆瓣聚合、下载分组等没有源身份的入口）行为与既有完全一致。
     */
    sourceId?: string | null;
    /** 目标显示宽度（设备像素）；0 = 不协商尺寸，直接请求原图 */
    widthPx?: number;
    /**
     * 地址缺失或加载失败时用片名生成一张兜底海报，而不是退回「无封面」。
     *
     * 真机实测：设备缓存里 947 条条目的 `posterUrl` 没有一条为空（890 条 http + 57 条生成图），
     * 但下载列表仍是「无封面」——抽样 6 个主机（gimg0.baidu.com / fffgood.com / i1.hdslb.com 等）
     * 3 个加载不出来（超时或 error）。采集站图片要么防盗链要么域名已死，字段有值不等于渲染得出来。
     */
    fallbackTitle?: string | null;
  }>(),
  { rounded: true, eager: false, coverKey: null, sourceId: null, widthPx: 0, fallbackTitle: null },
);

const failed = ref(false);
const loaded = ref(false);
/** 连兜底图都渲染不出来（正常不会发生）才允许退回「无封面」占位 */
const fallbackFailed = ref(false);
/** 带头取到的 `blob:` 地址（仅带鉴权的源会有） */
const authedSrc = ref<string | null>(null);
/** 该封面正在「带头取字节」：这期间显示骨架，不能先闪一帧兜底图 */
const authPending = ref(false);
/** 同一条地址可能被源 / 尺寸改动连续触发，只认最后一次的结果 */
let authSeq = 0;
/** 离线缓存里取回的本地图（E6/C3）：只在网络那一趟失败后才可能有值 */
const cachedSrc = ref<string | null>(null);
/** 缓存查询是在飞的：期间先退兜底图，查到再换（不为了等它而空一帧骨架） */
let cacheSeq = 0;

const networkSrc = computed(() => sizedImage(props.src, props.widthPx));

watch(
  [networkSrc, () => props.sourceId, () => props.fallbackTitle],
  ([url, sourceId]) => {
    failed.value = false;
    loaded.value = false;
    fallbackFailed.value = false;
    authedSrc.value = null;
    cachedSrc.value = null;
    cacheSeq += 1;
    const seq = (authSeq += 1);
    // 只有「适配器会出头」的源（WebDAV / AList）才走 blob；其余保持同步渲染，不多一个 promise
    if (!url || !authedPosterService.needsHeaders(sourceId)) {
      authPending.value = false;
      return;
    }
    authPending.value = true;
    void authedPosterService.objectUrlOf(sourceId, url).then((objectUrl) => {
      if (seq !== authSeq) return;
      authPending.value = false;
      authedSrc.value = objectUrl;
    });
  },
  { immediate: true },
);

const fallbackSrc = computed(() => {
  const title = props.fallbackTitle?.trim();
  return title ? titlePoster(title) : null;
});
/** 鉴权源先等 blob；其余仍是「网络地址 → 离线缓存 → 生成图 → 空」 */
const shownSrc = computed(() => {
  if (authPending.value) return null;
  if (authedSrc.value) return authedSrc.value;
  if (cachedSrc.value) return cachedSrc.value;
  const direct = networkSrc.value && !failed.value ? networkSrc.value : null;
  return direct ?? fallbackSrc.value;
});
const showPlaceholder = computed(() => !authPending.value && (!shownSrc.value || fallbackFailed.value));
const loadingAttr = computed(() => (props.eager ? 'eager' : 'lazy'));

/**
 * 网络那趟没成之后问一句离线缓存（E6/C3）。
 *
 * 放在失败分支而不是失败之前：缓存命中与否都不该改变首帧时机——在线时网络地址本来就是
 * 最快的那条路，多等一次 IndexedDB 读只会让海报墙闪骨架。失败后才查，代价正好落在
 * 「没有缓存就必然退兜底图」那批位子上。
 */
function tryOfflineCache(url: string): void {
  const seq = (cacheSeq += 1);
  void posterCacheService.objectUrlFor(url).then((objectUrl) => {
    if (seq !== cacheSeq || url !== networkSrc.value) return;
    if (!objectUrl) return;
    cachedSrc.value = objectUrl;
    // 查缓存这几毫秒里界面可能已经落到「无封面」占位，图回来了要把占位收掉
    fallbackFailed.value = false;
  });
}

/**
 * 图已经显示出来了，顺手把这批字节存一份到离线缓存。
 *
 * 同 URL 的第二次 fetch 通常直接命中浏览器自己的 HTTP 缓存，不走网络；服务层另有
 * 「同键一会话一次 + 并发闸门 + origin 熔断」三道闸，一屏海报不会变成一屏后台请求。
 */
function warmOfflineCache(url: string): void {
  if (!authedPosterService.needsHeaders(props.sourceId)) {
    void posterCacheService.warm(url);
    return;
  }
  void authedPosterService
    .headersFor(props.sourceId)
    .then((headers) => posterCacheService.warm(url, headers ?? undefined))
    .catch(() => undefined);
}

function onImgLoad(): void {
  loaded.value = true;
  const url = shownSrc.value;
  // blob: / data: 都是本地字节，回补等于把已经有的东西再存一遍
  if (!url || url.startsWith('blob:') || url.startsWith('data:')) return;
  warmOfflineCache(url);
}

function onImgError(): void {
  if (shownSrc.value === fallbackSrc.value) fallbackFailed.value = true;
  else if (authedSrc.value) {
    // 字节拿到了却解不开：原地址同样解不开（还多半会 401），直接退兜底而不是再试一次
    authedSrc.value = null;
    failed.value = true;
  } else if (cachedSrc.value) {
    // 缓存里那份字节也解不开（原图本身就坏了）：丢掉这条，退兜底，不再回查——
    // 回查会命中同一个坏字节，变成 error → 换 src → error 的死循环
    cachedSrc.value = null;
    failed.value = true;
  } else {
    failed.value = true;
    // 网络那一趟没成（离线 / 防盗链 / 域名已死）：先问离线缓存，再退兜底图
    if (networkSrc.value) tryOfflineCache(networkSrc.value);
  }
}
</script>

<template>
  <div class="poster-image" :class="{ 'poster-image--rounded': rounded }" :data-cover-key="coverKey || undefined">
    <div v-if="!loaded && !showPlaceholder" class="skeleton poster-image__skeleton" aria-hidden="true" />

    <img
      v-if="shownSrc && !showPlaceholder"
      class="poster-image__img"
      :class="{ 'poster-image__img--loaded': loaded }"
      :src="shownSrc"
      :alt="alt"
      :loading="loadingAttr"
      decoding="async"
      @load="onImgLoad"
      @error="onImgError"
    />

    <div v-if="showPlaceholder" class="poster-image__placeholder" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round">
        <rect x="4" y="4" width="16" height="16" rx="2.4" />
        <path d="m4.8 16.4 4.4-4.4 3.2 3.2 2.4-2.4 4.4 4.4" />
        <circle cx="9" cy="9" r="1.4" />
      </svg>
      <span class="poster-image__placeholder-text">无封面</span>
    </div>
  </div>
</template>

<style scoped>
.poster-image {
  position: relative;
  width: 100%;
  aspect-ratio: 2 / 3;
  overflow: hidden;
  background-color: var(--color-bg-skeleton);
}

.poster-image--rounded {
  border-radius: var(--radius-card);
}

.poster-image__skeleton {
  position: absolute;
  inset: 0;
  border-radius: inherit;
}

.poster-image__img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  opacity: 0;
  transition: opacity var(--duration-base) var(--ease-standard);
}

.poster-image__img--loaded {
  opacity: 1;
}

.poster-image__placeholder {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  color: var(--color-text-tertiary);
  background-color: var(--color-bg-skeleton);
}

.poster-image__placeholder svg {
  width: 32px;
  height: 32px;
}

.poster-image__placeholder-text {
  font: var(--text-caption);
}

@media (prefers-reduced-motion: reduce) {
  .poster-image__img {
    transition: none;
  }
}
</style>
