/**
 * 动态取色（详情页 / 播放页作用域染色，以及 X8 的全局强调色）
 *
 * 海报是跨域资源，把 `<img>` 直接画进 canvas 会污染位图（`getImageData` 抛 SecurityError），
 * 所以统一走 `requestBytes` 拿字节流，再用 blob URL 解码后取样。
 *
 * 只缓存「海报主色」这一事实（HSL），角色色（填充 / 文字 / 描边阴影）在应用时按当前主题
 * 与页面底色现算——同一份缓存深浅色两套主题都能用。「看过这张、判定它没有主色」同样落库
 * （负记录），灰调海报不会被反复重新解码。
 *
 * 消费方分两条路：`paletteForPoster` 会补齐缓存（可能要拉海报字节），`peekPalette` 只读缓存
 * ——整墙浏览要用后者，否则首屏会变成几十张大图请求。
 *
 * 落点也分两条路：`applyPalette` 只管页面子树那十格，`applyGlobalAccent` 多覆盖一条主 CTA
 * 渐变并挂到 `<html>`——同一套色彩数学，两种作用域，不会各算各的。
 */
import { KV_PREFIX_PALETTE } from '@/db/kvKeys';
import { kvRepo } from '@/db/repositories/kvRepo';
import { authedPosterService } from '@/services/authedPosterService';
import { requestBytes } from '@/services/danmaku/nativeHttp';
import { logger } from '@/shared/logger';
import { getHost } from '@/shared/url';

/** 海报主色（HSL，h 0-360，s/l 0-1） */
export interface PaletteSeed {
  h: number;
  s: number;
  l: number;
}

type Rgb = [number, number, number];

const MEM_LIMIT = 50;
const FETCH_TIMEOUT_MS = 6000;
/** 取样画布尺寸：够统计主色，又不至于在低端机上产生可感知开销 */
const SAMPLE_W = 36;
const SAMPLE_H = 54;
/** 主色门槛：达不到就不染色（灰调海报染出来与默认琥珀无差别，反而丢品牌识别） */
const MIN_BUCKET_SHARE = 0.08;
const MIN_SEED_SATURATION = 0.18;
/** 文字级用途的 WCAG 下限（与设计规范 §9 的 AA 口径一致） */
const MIN_TEXT_CONTRAST = 4.5;
/** 填充色上的反白/反黑文字下限；达不到则换另一个方向 */
const MIN_INK_CONTRAST = 4.5;

const PALETTE_VARS = [
  '--color-brand',
  '--color-brand-strong',
  '--color-brand-press',
  '--color-brand-text',
  '--color-brand-ink',
  '--color-text-on-brand',
  '--color-brand-soft',
  '--gradient-brand',
  '--shadow-brand',
  '--shadow-focus',
] as const;

/**
 * 全局强调色（X8）额外覆盖的一条：主 CTA 渐变。
 *
 * 深色主题里它本来就是 `var(--gradient-brand)` 的别名，跟着品牌色走是白拿的；浅色主题
 * 它是独立的一段深琥珀（P2-04 为了白字在全段都够 AA 才单开的）。所以只提升上面十格的话，
 * 浅色主题最重那颗按钮会留在琥珀金——全站换个色却漏掉转化位，比不换更刺眼。
 */
const GLOBAL_EXTRA_VARS = ['--gradient-brand-cta'] as const;

/** 全局染色真正落到 DOM 上的变量集合（作用域十格 + CTA） */
export const GLOBAL_ACCENT_VARS = [...PALETTE_VARS, ...GLOBAL_EXTRA_VARS] as const;

const memCache = new Map<string, PaletteSeed | null>();
const inflight = new Map<string, Promise<PaletteSeed | null>>();
/**
 * 取色失败按主机累计的次数（P3-9）。
 *
 * 失败 memoize 只按**海报 URL** 收口，而一家图床挂了是几十张海报同时失败，按 URL 各记一条
 * 仍然铺满告警面。真机 12-07 荣耀抓取里有三条连打的同主机同文案记录（16:51:43 / 16:52:40 /
 * 16:55:39，均为 `Unable to resolve host "dbzy5.com"`），按主机计数才能把「一家图床挂了」压成
 * 一条可数的记录。华为当天「11 条」那份读数没留下原始文件，此处只按同形状处理，不当已证实。
 */
const failHits = new Map<string, number>();

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

/** FNV-1a：海报 URL 可能很长且带签名参数，压成短键再落库 */
function cacheKey(url: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < url.length; i += 1) {
    hash ^= url.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${KV_PREFIX_PALETTE}${(hash >>> 0).toString(36)}`;
}

/* ---------- 色彩换算 ---------- */

function hslToRgb(h: number, s: number, l: number): Rgb {
  const a = s * Math.min(l, 1 - l);
  const channel = (n: number): number => {
    const k = (n + h / 30) % 12;
    return l - a * Math.max(-1, Math.min(k - 3, Math.min(9 - k, 1)));
  };
  return [channel(0) * 255, channel(8) * 255, channel(4) * 255];
}

export function rgbToHsl(r: number, g: number, b: number): { h: number; s: number; l: number } {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return { h: 0, s: 0, l };
  const s = d / (1 - Math.abs(2 * l - 1));
  let h: number;
  if (max === rn) h = ((gn - bn) / d) % 6;
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return { h: (h * 60 + 360) % 360, s, l };
}

function toHex(rgb: Rgb): string {
  return `#${rgb
    .map((c) => Math.round(clamp(c, 0, 255)).toString(16).padStart(2, '0'))
    .join('')}`;
}

function toRgba(rgb: Rgb, alpha: number): string {
  return `rgba(${Math.round(rgb[0])}, ${Math.round(rgb[1])}, ${Math.round(rgb[2])}, ${alpha})`;
}

function channelLuminance(c255: number): number {
  const v = c255 / 255;
  return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

function luminance(rgb: Rgb): number {
  return 0.2126 * channelLuminance(rgb[0]) + 0.7152 * channelLuminance(rgb[1]) + 0.0722 * channelLuminance(rgb[2]);
}

function contrast(a: Rgb, b: Rgb): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/**
 * 把明度推到满足对比度的位置。方向按底色自动判定：
 * 浅底往暗推、深底往亮推，避免在浅底上把主色越推越亮反而更看不清。
 */
function fitLightness(h: number, s: number, start: number, bg: Rgb, min: number): number {
  const dir = luminance(bg) > 0.35 ? -1 : 1;
  let l = clamp(start, 0, 1);
  for (let i = 0; i < 50; i += 1) {
    if (contrast(hslToRgb(h, s, l), bg) >= min) return l;
    const next = clamp(l + dir * 0.02, 0, 1);
    if (next === l) break;
    l = next;
  }
  return l;
}

/* ---------- 主色取样 ---------- */

function mimeOf(url: string): string | undefined {
  const clean = url.split(/[?#]/)[0] ?? url;
  const ext = clean.slice(clean.lastIndexOf('.') + 1).toLowerCase();
  const map: Record<string, string> = {
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
    avif: 'image/avif',
    gif: 'image/gif',
    bmp: 'image/bmp',
  };
  return map[ext];
}

async function decode(bytes: Uint8Array, url: string): Promise<ImageBitmap | null> {
  const mime = mimeOf(url);
  try {
    return await createImageBitmap(new Blob([bytes], mime ? { type: mime } : undefined));
  } catch {
    // 源站扩展名与实际编码不符（爬虫源常见）：交给浏览器的内容嗅探再试一次
    try {
      return await createImageBitmap(new Blob([bytes]));
    } catch {
      return null;
    }
  }
}

/**
 * `data:` / `blob:` 海报（演示条目、本地缓存封面）直接解码，不取字节流。
 * 这两类 URL 同源，不会污染画布。
 */
async function decodeInline(url: string): Promise<HTMLImageElement | null> {
  const img = new Image();
  img.decoding = 'async';
  img.src = url;
  try {
    await img.decode();
  } catch {
    return null;
  }
  return img.naturalWidth > 0 ? img : null;
}

/** 24 个色相桶做加权统计；权重偏向高饱和与画面中部（封面主体通常在中间） */
function dominantOf(source: CanvasImageSource & { close?: () => void }): PaletteSeed | null {
  const canvas = document.createElement('canvas');
  canvas.width = SAMPLE_W;
  canvas.height = SAMPLE_H;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(source, 0, 0, SAMPLE_W, SAMPLE_H);
  source.close?.();

  let data: ImageData;
  try {
    data = ctx.getImageData(0, 0, SAMPLE_W, SAMPLE_H);
  } catch {
    return null;
  }

  interface Bucket {
    weight: number;
    sat: number;
    light: number;
    hx: number;
    hy: number;
  }
  const buckets = new Map<number, Bucket>();
  let total = 0;
  const pixels = data.data;

  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] < 128) continue;
    const { h, s, l } = rgbToHsl(pixels[i] ?? 0, pixels[i + 1] ?? 0, pixels[i + 2] ?? 0);
    if (s < 0.12 || l < 0.1 || l > 0.92) continue;

    const px = (i / 4) % SAMPLE_W;
    const py = Math.floor(i / 4 / SAMPLE_W);
    const centerBias = clamp(1 - (Math.abs(px / SAMPLE_W - 0.5) + Math.abs(py / SAMPLE_H - 0.5)) * 0.6, 0.4, 1);
    const weight = s * s * centerBias;
    if (weight <= 0) continue;

    const key = Math.round(h / 15) % 24;
    const bucket = buckets.get(key) ?? { weight: 0, sat: 0, light: 0, hx: 0, hy: 0 };
    const rad = (h * Math.PI) / 180;
    bucket.weight += weight;
    bucket.sat += weight * s;
    bucket.light += weight * l;
    bucket.hx += weight * Math.cos(rad);
    bucket.hy += weight * Math.sin(rad);
    buckets.set(key, bucket);
    total += weight;
  }

  let best: { key: number; bucket: Bucket } | null = null;
  for (const [key, bucket] of buckets) {
    if (!best || bucket.weight > best.bucket.weight) best = { key, bucket };
  }
  if (!best || total <= 0) return null;
  if (best.bucket.weight / total < MIN_BUCKET_SHARE) return null;

  const mean = (value: number): number => value / best.bucket.weight;
  const s = mean(best.bucket.sat);
  if (s < MIN_SEED_SATURATION) return null;

  return {
    h: ((Math.atan2(mean(best.bucket.hy), mean(best.bucket.hx)) * 180) / Math.PI + 360) % 360,
    s,
    l: clamp(mean(best.bucket.light), 0.12, 0.88),
  };
}

/** `null` 也进缓存：判定过不可染色的海报不该每次进详情页都重试一遍网络 */
function memoize(key: string, seed: PaletteSeed | null): void {
  if (memCache.has(key)) memCache.delete(key);
  memCache.set(key, seed);
  while (memCache.size > MEM_LIMIT) {
    const oldest = memCache.keys().next();
    if (oldest.done) break;
    memCache.delete(oldest.value);
  }
}

const REMOTE_URL = /^https?:\/\//i;
const INLINE_URL = /^(data:image|blob:)/i;

/** 200 空响应在原生通路是空 Uint8Array（base64 缺省），先拦掉再解码，别走异常通道 */
async function decodeRemote(url: string, sourceId?: string | null): Promise<ImageBitmap | null> {
  /**
   * 带鉴权的源（WebDAV / AList）在裸 URL 上必 401：真机 12-03 读到取色通路的请求
   * 是 Dalvik UA 且 `auth:"absent"`。出头只改**取字节**这一步，缓存键仍是原地址
   * ——换成 `blob:` 当键的话，每条记录的键都是会话级随机的，落库等于写垃圾。
   */
  const headers = await authedPosterService.headersFor(sourceId);
  const bytes = await requestBytes(url, {
    timeoutMs: FETCH_TIMEOUT_MS,
    retries: 0,
    ...(headers ? { headers } : {}),
  });
  if (bytes.byteLength === 0) return null;
  return decode(bytes, url);
}

/** 落库形态：主色本身，或「判定过无主色」的负记录 */
export type CachedSeed = PaletteSeed | { none: true };

/**
 * 读缓存，并把「查过但是灰调」与「根本没查过」分开——`kvRepo.get` 对两者都返回 null，
 * 所以负结论要落成 `{none:true}`。色相墙靠这个区分决定要不要补取色，
 * 详情页靠它决定要不要重新解码。
 */
async function readCached(key: string): Promise<{ state: 'cold' } | { state: 'known'; seed: PaletteSeed | null }> {
  try {
    const stored = await kvRepo.get<CachedSeed>(key);
    if (!stored) return { state: 'cold' };
    if ('none' in stored) return { state: 'known', seed: null };
    if (typeof stored.h !== 'number') return { state: 'cold' };
    const seed: PaletteSeed = { h: stored.h, s: stored.s, l: stored.l };
    memoize(key, seed);
    return { state: 'known', seed };
  } catch (e) {
    logger.warn('读取取色缓存失败', e);
    return { state: 'cold' };
  }
}

async function extract(url: string, sourceId?: string | null): Promise<PaletteSeed | null> {
  const key = cacheKey(url);
  const remote = REMOTE_URL.test(url);
  if (remote) {
    const cached = await readCached(key);
    if (cached.state === 'known') return cached.seed;
  }

  const source = remote ? await decodeRemote(url, sourceId) : await decodeInline(url);
  if (!source) return null;
  const seed = dominantOf(source);
  memoize(key, seed);
  if (remote) void kvRepo.set(key, seed ?? { none: true }).catch(() => undefined);
  return seed;
}

/**
 * 取海报主色：内存 → IndexedDB → 取样。
 * 任何一步失败都返回 `null`，调用方保持默认品牌色（不阻塞、不提示）。
 *
 * @param sourceId 海报所属源。带鉴权的源（WebDAV / AList）只有它知道该怎么出头，
 *                 省略或传未登记的源都等于「按裸地址取」，与改动前逐字节一致。
 */
export function paletteForPoster(
  url: string | null | undefined,
  sourceId?: string | null,
): Promise<PaletteSeed | null> {
  if (!url || !(REMOTE_URL.test(url) || INLINE_URL.test(url))) return Promise.resolve(null);
  const key = cacheKey(url);
  if (memCache.has(key)) return Promise.resolve(memCache.get(key) ?? null);

  const running = inflight.get(key);
  if (running) return running;

  const task = extract(url, sourceId)
    .catch((e: unknown) => {
      // P3-9：取色失败没有任何用户可见后果（调用方保持默认品牌色），却按 W 记一条网络错——
      // 身份只在底层异常文案里（`Unable to resolve host "dbzy5.com"`），报告读数里的
      // `操作失败，请重试` 连是谁家的海报都看不出，处置动作一个也没有。改两件事：降到 D + 显式
      // 带上主机并按主机指数去重（第 1/2/4/8… 次各记一条，同 logBus 的 CSP 口径）。
      // D 在 `logger` 里受级别闸门约束（`setLogLevel` 只在「详细日志」开关打开时放到 debug），
      // 所以开关关着的日常运行里这条干脆不落盘——代价是取色失败不再有任何痕迹，换掉的是告警面
      // 被死图床刷屏；开开关排障时主机和累计次数都在。
      const host = getHost(url) || 'unknown';
      const hits = (failHits.get(host) ?? 0) + 1;
      failHits.set(host, hits);
      if ((hits & (hits - 1)) === 0) {
        logger.debug('海报取色失败', { host, hits, reason: e instanceof Error ? e.message : String(e) });
      }
      memoize(key, null);
      return null;
    })
    .finally(() => {
      inflight.delete(key);
    });
  inflight.set(key, task);
  return task;
}

/** `peekPalette` 的结果：`known=false` 表示缓存里还没有这条海报的任何结论 */
export interface PalettePeek {
  known: boolean;
  seed: PaletteSeed | null;
}

/**
 * 只读缓存的取色（色相墙用）：内存 → IndexedDB，**绝不解码、绝不联网**。
 *
 * 与 `paletteForPoster` 的唯一区别就是这条边界——整墙浏览时不该为了排版去拉几十张海报字节。
 * `known: false` 时才值得回头调 `paletteForPoster` 补取；`known: true, seed: null` 是
 * 「已经判定过这是灰调海报」，再取也不会有结果。
 */
export async function peekPalette(url: string | null | undefined): Promise<PalettePeek> {
  if (!url || !REMOTE_URL.test(url)) return { known: false, seed: null };
  const key = cacheKey(url);
  if (memCache.has(key)) return { known: true, seed: memCache.get(key) ?? null };
  const cached = await readCached(key);
  return cached.state === 'known' ? { known: true, seed: cached.seed } : { known: false, seed: null };
}

/**
 * 取海报的可绘制图：与 `paletteForPoster` 共用同一条解码通路（那边只要主色，这边要整张图）。
 *
 * 跨源海报仍然走字节流——直接把远程 URL 挂到 `img` 上再画进画布会污染画布，
 * 之后连 `toBlob` 都调不动（明信片正是要导出，所以必须复用这条通路）。
 * 任何一步失败都返回 null：调用方自己留空位并说明原因，不画假图。
 */
export async function loadPosterImage(
  url: string | null | undefined,
): Promise<ImageBitmap | HTMLImageElement | null> {
  if (!url || !(REMOTE_URL.test(url) || INLINE_URL.test(url))) return null;
  try {
    return REMOTE_URL.test(url) ? await decodeRemote(url) : await decodeInline(url);
  } catch (e) {
    logger.debug('海报解码失败', { error: (e as Error)?.message ?? String(e) });
    return null;
  }
}

/* ---------- 角色色派生 ---------- */

const DARK_FALLBACK_BG: Rgb = [0, 0, 0];
const LIGHT_FALLBACK_BG: Rgb = [237, 239, 243];

function parseRgb(raw: string): Rgb | null {
  const match = raw.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)/);
  if (!match) return null;
  const alpha = match[4] === undefined ? 1 : Number(match[4]);
  if (alpha < 0.95) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** 页面实际底色：拿元素自身的背景色，取不到时按主题兜底 */
export function pageBackground(el: HTMLElement): Rgb {
  const computed = parseRgb(window.getComputedStyle(el).backgroundColor);
  if (computed) return computed;
  const parent = el.parentElement;
  if (parent && parent !== document.body) return pageBackground(parent);
  return document.documentElement.getAttribute('data-theme') === 'light' ? LIGHT_FALLBACK_BG : DARK_FALLBACK_BG;
}

/**
 * 派生品牌色变量组（作用域与全局两条路共用这一份数学）。
 * 只覆盖品牌族 + 由品牌族组成的渐变/阴影，中性色（背景、文字、分割线）一律不动；
 * 谁落到 DOM 上由 `PALETTE_VARS` / `GLOBAL_ACCENT_VARS` 决定，不靠这里裁剪。
 */
export function deriveVars(seed: PaletteSeed, bg: Rgb): Record<string, string> {
  const h = seed.h;
  const s = clamp(Math.max(seed.s, 0.4), 0, 0.92);
  const dark = luminance(bg) < 0.35;

  // 填充色：保留海报明度倾向，但锁在「有色相又不刺眼」的区间
  const fillL = clamp(dark ? clamp(seed.l, 0.4, 0.58) : clamp(seed.l, 0.3, 0.46), 0, 1);
  const fillRgb = hslToRgb(h, s, fillL);
  const whiteInk = contrast([255, 255, 255], fillRgb);
  const darkInk = contrast([23, 15, 0], fillRgb);
  const inkOnFill =
    whiteInk >= MIN_INK_CONTRAST
      ? '#FFFFFF'
      : darkInk >= MIN_INK_CONTRAST
        ? '#170F00'
        : whiteInk >= darkInk
          ? '#FFFFFF'
          : '#170F00';
  /** CTA 分段按「按钮上的字」反推，参照物是墨色而不是页面底色，所以留一份 RGB */
  const inkRgb: Rgb = inkOnFill === '#FFFFFF' ? [255, 255, 255] : [23, 15, 0];

  const textL = fitLightness(h, s, dark ? 0.66 : 0.36, bg, MIN_TEXT_CONTRAST);
  const textRgb = hslToRgb(h, s, textL);
  const strongS = Math.min(s + 0.06, 0.95);
  const strongL = fitLightness(h, strongS, textL, bg, MIN_TEXT_CONTRAST);
  const strongRgb = hslToRgb(h, strongS, strongL);
  const pressL = clamp(fillL + (dark ? -0.08 : -0.06), 0.06, 0.94);
  const pressRgb = hslToRgb(h, s, pressL);
  // 主 CTA：与品牌渐变同取「亮 / 主 / 压」三段，但每一段都按墨色反推到 AA 才停。
  // 多数海报反推不动（品牌渐变本身够读），于是这段就地等于 `--gradient-brand`——
  // 与深色主题出厂值 `--gradient-brand-cta: var(--gradient-brand)` 同一取向。
  const ctaStrong = hslToRgb(h, strongS, fitLightness(h, strongS, strongL, inkRgb, MIN_INK_CONTRAST));
  const ctaFill = hslToRgb(h, s, fitLightness(h, s, fillL, inkRgb, MIN_INK_CONTRAST));
  const ctaPress = hslToRgb(h, s, fitLightness(h, s, pressL, inkRgb, MIN_INK_CONTRAST));

  return {
    '--color-brand': toHex(fillRgb),
    '--color-brand-strong': toHex(strongRgb),
    '--color-brand-press': toHex(pressRgb),
    '--color-brand-text': toHex(textRgb),
    '--color-brand-ink': inkOnFill,
    '--color-text-on-brand': inkOnFill,
    '--color-brand-soft': toRgba(textRgb, dark ? 0.14 : 0.12),
    '--gradient-brand': `linear-gradient(135deg, ${toHex(strongRgb)} 0%, ${toHex(fillRgb)} 55%, ${toHex(pressRgb)} 100%)`,
    '--gradient-brand-cta': `linear-gradient(135deg, ${toHex(ctaStrong)} 0%, ${toHex(ctaFill)} 55%, ${toHex(ctaPress)} 100%)`,
    '--shadow-brand': `0 6px 22px ${toRgba(fillRgb, 0.26)}`,
    '--shadow-focus': `0 0 0 3px ${toRgba(textRgb, 0.35)}`,
  };
}

/** 应用染色；返回 false 表示海报不适合染色（保持默认品牌色） */
export function applyPalette(el: HTMLElement, seed: PaletteSeed | null): boolean {
  if (!seed) return false;
  const vars = deriveVars(seed, pageBackground(el));
  // 只落作用域那十格：多算出来的 CTA 段是全局档（X8）专用的，页面染色保持改动前形态
  for (const name of PALETTE_VARS) el.style.setProperty(name, vars[name]);
  el.dataset.palette = 'on';
  return true;
}

export function clearPalette(el: HTMLElement): void {
  for (const name of PALETTE_VARS) el.style.removeProperty(name);
  delete el.dataset.palette;
}

/**
 * 应用全局强调色（X8）：同一份派生结果挂到 `<html>`，比作用域染色多出主 CTA 渐变那一格。
 * 返回 false 表示这张海报不适合染色（灰调 / 取不到），调用方保持出厂品牌色。
 */
export function applyGlobalAccent(el: HTMLElement, seed: PaletteSeed | null): boolean {
  if (!seed) return false;
  const vars = deriveVars(seed, pageBackground(el));
  for (const name of GLOBAL_ACCENT_VARS) el.style.setProperty(name, vars[name]);
  // 用 `data-accent` 而非复用 `data-palette`：页面子树那层染色仍打着 data-palette，
  // 两个作用域得能分别看出来，装机取证时「全局有没有生效」才不必靠肉眼比色
  el.dataset.accent = 'poster';
  return true;
}

/** 摘掉全局强调色：整站回到 tokens.css 的出厂品牌色 */
export function clearGlobalAccent(el: HTMLElement): void {
  for (const name of GLOBAL_ACCENT_VARS) el.style.removeProperty(name);
  delete el.dataset.accent;
}

/** 单测辅助：清空进程内缓存，避免用例互相串色 */
export function __resetPaletteCache(): void {
  memCache.clear();
  inflight.clear();
  failHits.clear();
}

/**
 * 在海报主色上偏移色相，派生一个「文字级可读」的强调色（详情页分段主色切换用）。
 * 明度沿用 `deriveVars` 里文字色的同一套对比度拟合，所以不会滚到某段就出现看不清的标题。
 */
export function accentFor(seed: PaletteSeed, hueShift: number, bg: Rgb): string {
  const h = (seed.h + hueShift + 360) % 360;
  const s = Math.max(seed.s, 0.4);
  const dark = luminance(bg) < 0.35;
  return toHex(hslToRgb(h, s, fitLightness(h, s, dark ? 0.66 : 0.36, bg, MIN_TEXT_CONTRAST)));
}
