/**
 * 源体检（F05）
 *
 * 与「健康检查」的分工：`sourceService.checkHealth` 只答「接口答不答话」（testConnection 一档），
 * 本服务在那一层之下继续走用户真正会踩的断层——列不列得出条目、解不解得出集、
 * 解析出的地址取不取得到字节、本机引擎认不认这个格式——一次跑完给一份分层结论。
 *
 * 三条硬口径全部来自既有教训，不是新发明：
 * - **超时 / 探不出只记 `warn`，不记 `fail`**：P1-4 定案「判不出 ≠ 挂了」，把网络抖动写成死源
 *   会让搜索候选（`libraryService.searchCandidate`）误剔除一个其实能用的源；
 * - **全程按后台活动让路**：`resolvePlay` 走 `demand:false`，不冒充点播计数、不顶开预热闸门；
 * - **结论只进 KV 短期缓存**（`source-preflight-v1`，10 分钟）：不新建表、不占 DB 版本位，
 *   也不进备份白名单——它是可重算的探测缓存，换机重跑即可。
 *
 * 隐私：报告里没有播放 URL、没有 cookie、没有 token，只有数量、档位与耗时。
 */
import { KV_KEY_SOURCE_PREFLIGHT } from '@/db/kvKeys';
import { kvRepo } from '@/db/repositories/kvRepo';
import { sourceRepo } from '@/db/repositories/sourceRepo';
import { detectUnsupportedSource, isM3u8Url, preflightManifest } from '@/player/sourceGuard';
import { libraryService } from '@/services/libraryService';
import { sourceService } from '@/services/sourceService';
import { probeUrlLiveness } from '@/services/urlLivenessProbe';
import { isOnline } from '@/native/network';
import { AppError, toErrorShape } from '@/shared/errors';
import { FAILURE_REASON_META } from '@/services/healthCenterService';
import { logger } from '@/shared/logger';
import type { LibraryFilters } from '@/types/listQuery';
import type { ErrorCode, MediaItem, Source, SourceHealth } from '@/types';

/** 体检档位 */
export type PreflightLevel = 'connect' | 'browse' | 'detail' | 'line' | 'format';

export type PreflightStatus = 'pass' | 'warn' | 'fail' | 'skip';

export type PreflightVerdict = 'usable' | 'degraded' | 'unusable' | 'unknown';

export interface PreflightStep {
  level: PreflightLevel;
  status: PreflightStatus;
  /** 一句话实况。不含地址、不含凭据 */
  message: string;
  latencyMs: number;
  /** 关键读数（条目数 / 线路数 / 集数 / 状态码），只放数字 */
  counts: Record<string, number>;
}

export interface SourcePreflightReport {
  sourceId: string;
  sourceName: string;
  verdict: PreflightVerdict;
  /** 结论摘要，供列表右侧一行念完 */
  summary: string;
  steps: PreflightStep[];
  /** 取样片名：体检吃的是「一次真实查询」，必须披露取的是哪条 */
  sampleTitle: string | null;
  checkedAt: number;
  totalMs: number;
}

export const PREFLIGHT_LEVEL_META: Record<PreflightLevel, { label: string; hint: string }> = {
  connect: { label: '接口连通', hint: '源站接口是否答话' },
  browse: { label: '片库列表', hint: '能否列得出条目' },
  detail: { label: '详情选集', hint: '能否解析出线路与集数' },
  line: { label: '线路取字节', hint: '解析出的地址能否真取到数据' },
  format: { label: '格式合规', hint: '本机引擎能否解这个地址' },
};

export const PREFLIGHT_STATUS_META: Record<PreflightStatus, { label: string; mark: string }> = {
  pass: { label: '通过', mark: '✓' },
  warn: { label: '待复检', mark: '!' },
  fail: { label: '不通过', mark: '✕' },
  skip: { label: '未测', mark: '–' },
};

export const PREFLIGHT_VERDICT_META: Record<PreflightVerdict, { label: string; tone: string }> = {
  usable: { label: '可用', tone: 'ok' },
  degraded: { label: '需处理', tone: 'warn' },
  unusable: { label: '不可用', tone: 'bad' },
  unknown: { label: '未出结论', tone: 'idle' },
};

/** 结论新鲜度：与 `healthService.HEALTH_CACHE_TTL_MS` 同口径，过期即重跑 */
export const PREFLIGHT_TTL_MS = 10 * 60 * 1000;
/** 缓存条目上限（按 `checkedAt` 淘汰最旧），防止几百个源把 kv 撑大 */
const PREFLIGHT_MAX_ENTRIES = 60;
/** 单源整轮预算：超出后剩余档位记 `warn` 而不是继续干等 */
const PREFLIGHT_BUDGET_MS = 45_000;
/** 批量体检并发数：爬虫源并发高了会被上游限流，与线路探测同档偏保守 */
const PREFLIGHT_CONCURRENCY = 2;
const PREFLIGHT_PAGE_SIZE = 5;

const EMPTY_FILTERS: LibraryFilters = { type: null, yearFrom: null, yearTo: null, area: null };

type PreflightCache = Record<string, SourcePreflightReport>;

/** 防御式读 kv：老数据或半截写入都不能让页面炸掉 */
function normalizeReport(raw: unknown): SourcePreflightReport | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const sourceId = typeof row.sourceId === 'string' ? row.sourceId : null;
  const checkedAt = typeof row.checkedAt === 'number' && Number.isFinite(row.checkedAt) ? row.checkedAt : null;
  if (!sourceId || checkedAt === null) return null;
  const steps = Array.isArray(row.steps)
    ? row.steps.filter((step): step is PreflightStep => {
        if (typeof step !== 'object' || step === null) return false;
        const s = step as Record<string, unknown>;
        return (
          typeof s.level === 'string' &&
          s.level in PREFLIGHT_LEVEL_META &&
          typeof s.status === 'string' &&
          s.status in PREFLIGHT_STATUS_META &&
          typeof s.message === 'string'
        );
      })
    : [];
  const verdict = typeof row.verdict === 'string' && row.verdict in PREFLIGHT_VERDICT_META ? row.verdict : 'unknown';
  return {
    sourceId,
    sourceName: typeof row.sourceName === 'string' ? row.sourceName : '',
    verdict: verdict as PreflightVerdict,
    summary: typeof row.summary === 'string' ? row.summary : '',
    steps,
    sampleTitle: typeof row.sampleTitle === 'string' ? row.sampleTitle : null,
    checkedAt,
    totalMs: typeof row.totalMs === 'number' && Number.isFinite(row.totalMs) ? row.totalMs : 0,
  };
}

async function readCache(): Promise<PreflightCache> {
  try {
    const raw = await kvRepo.get<unknown>(KV_KEY_SOURCE_PREFLIGHT);
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
    const out: PreflightCache = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      const report = normalizeReport(value);
      if (report && Date.now() - report.checkedAt <= PREFLIGHT_TTL_MS) out[key] = report;
    }
    return out;
  } catch (error) {
    logger.debug('读取源体检缓存失败', error);
    return {};
  }
}

/**
 * 缓存写入串行化。
 *
 * `source-preflight-v1` 是单键存整表，读-改-写之间必须排队：批量体检有两个 worker，
 * 各自 `readCache()` 后写回，不串行就会互相覆盖掉对方的结论（丢的是刚跑完的那次体检）。
 * 这里只串顺序、不缓存内容，删库重跑不需要额外复位点。
 */
let writeChain: Promise<void> = Promise.resolve();

function queueWrite(task: () => Promise<void>): Promise<void> {
  const next = writeChain.then(task, task);
  writeChain = next.catch(() => undefined);
  return next;
}

async function writeCache(report: SourcePreflightReport): Promise<void> {
  return queueWrite(async () => {
    try {
      const cache = await readCache();
      cache[report.sourceId] = report;
      const ordered = Object.values(cache).sort((a, b) => b.checkedAt - a.checkedAt);
      const next: PreflightCache = {};
      for (const row of ordered.slice(0, PREFLIGHT_MAX_ENTRIES)) next[row.sourceId] = row;
      await kvRepo.set(KV_KEY_SOURCE_PREFLIGHT, next);
    } catch (error) {
      // 缓存写飞（配额 / 隐私模式）不该让一次已经跑完的体检白跑
      logger.debug('写入源体检缓存失败', error);
    }
  });
}

/**
 * 上游报错原文常整段带地址（jar 源的下载地址、取址失败的签名串都可能被原样写进 message），
 * 而这份报告要落 KV 缓存、要显示到界面上——按「不写地址」的口径，落笔前统一抹掉。
 */
function scrubMessage(text: string): string {
  return text
    .replace(/\b(?:https?|ftp|ws|wss|file):\/\/\S+/gi, '（地址已隐去）')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

/**
 * 「这轮跑不出结果」而非「源挂了」的失败码：超时与源正忙。
 *
 * 写成 fail 会把慢源当成死源——搜索候选（`libraryService.searchCandidate`）据此剔源，
 * 用户看到的就成了「源没了」。与 P1-4 同口径：判不出 ≠ 挂了。
 */
function transientOf(code: ErrorCode): boolean {
  return code === 'E_TIMEOUT' || code === 'E_SOURCE_BUSY';
}

function step(
  level: PreflightLevel,
  status: PreflightStatus,
  message: string,
  latencyMs = 0,
  counts: Record<string, number> = {},
): PreflightStep {
  return { level, status, message: scrubMessage(message), latencyMs: Math.max(0, Math.round(latencyMs)), counts };
}

/** 探不出（超时 / 被挡 / 取消前的一拍）一律降级为警告，措辞沿用失败分布的处置建议 */
function warnText(level: PreflightLevel, detail: string): string {
  const hint = level === 'connect' ? FAILURE_REASON_META.timeout.hint : '建议稍后复检';
  return `${detail}（${hint}）`;
}

function verdictOf(steps: PreflightStep[]): PreflightVerdict {
  if (steps.length === 0 || steps.every((s) => s.status === 'skip')) return 'unknown';
  const fatalLevels: PreflightLevel[] = ['connect', 'browse', 'detail'];
  if (steps.some((s) => s.status === 'fail' && fatalLevels.includes(s.level))) return 'unusable';
  if (steps.some((s) => s.status === 'fail' || s.status === 'warn')) return 'degraded';
  return 'usable';
}

function summaryOf(verdict: PreflightVerdict, steps: PreflightStep[]): string {
  const firstBad = steps.find((s) => s.status === 'fail') ?? steps.find((s) => s.status === 'warn');
  if (verdict === 'usable') return `${PREFLIGHT_LEVEL_META.connect.label}到${PREFLIGHT_LEVEL_META.format.label}全部通过`;
  if (!firstBad) return '未取得可用结论';
  return `${PREFLIGHT_LEVEL_META[firstBad.level].label}：${firstBad.message}`;
}

function healthStep(result: { health: SourceHealth; latencyMs: number; error: { message?: string } | null } | undefined): PreflightStep {
  if (!result) return step('connect', 'skip', '这一轮没跑到该源（可能已禁用）');
  if (result.health === 'ok') return step('connect', 'pass', `接口答话，${result.latencyMs}ms`, result.latencyMs);
  if (result.health === 'timeout') {
    return step('connect', 'warn', warnText('connect', `探活超时 ${result.latencyMs}ms`), result.latencyMs);
  }
  if (result.health === 'unknown') return step('connect', 'warn', '还没探过，本轮未定论');
  const reason = result.error?.message ?? '';
  return step('connect', 'fail', reason || PREFLIGHT_LEVEL_META.connect.label + '不通过', result.latencyMs);
}

/** 剩余档位统一记警告：预算耗尽或前置断层时不再发请求，但要把「没测」说清楚 */
function skippedTail(reached: PreflightLevel, reason: string): PreflightStep[] {
  const order: PreflightLevel[] = ['connect', 'browse', 'detail', 'line', 'format'];
  return order.slice(order.indexOf(reached) + 1).map((level) => step(level, 'skip', reason));
}

async function runOne(source: Source, signal?: AbortSignal): Promise<SourcePreflightReport> {
  const startedAt = Date.now();
  const guard = (): boolean => Date.now() - startedAt > PREFLIGHT_BUDGET_MS;
  // 取消由被复用的服务抛出 `E_ABORTED`，但它们只在真正发请求的那一层查信号；
  // 层与层之间这一拍必须自己查，否则用户点了取消还要把剩下四层跑完。
  const aborted = (): void => {
    if (signal?.aborted) throw new AppError('E_ABORTED');
  };
  const steps: PreflightStep[] = [];
  let sampleTitle: string | null = null;

  if (!isOnline()) {
    return {
      sourceId: source.id,
      sourceName: source.name,
      verdict: 'unknown',
      summary: '当前离线，未发起任何请求',
      steps: [step('connect', 'skip', '当前离线，未发起任何请求')],
      sampleTitle: null,
      checkedAt: startedAt,
      totalMs: Date.now() - startedAt,
    };
  }

  /* ① 接口连通 —— 复用批量健康检查的探测窗口与错误映射（顺带回写源健康态） */
  let healthMap: Awaited<ReturnType<typeof sourceService.checkHealth>> = {};
  try {
    healthMap = await sourceService.checkHealth([source.id], signal);
  } catch (error) {
    if (error instanceof AppError && error.code === 'E_ABORTED') throw error;
    const shape = toErrorShape(error);
    steps.push(step('connect', 'warn', warnText('connect', shape.message), 0));
  }
  if (Object.keys(healthMap).length > 0) steps.push(healthStep(healthMap[source.id]));
  aborted();

  if (steps.some((s) => s.level === 'connect' && s.status === 'fail')) {
    steps.push(...skippedTail('connect', '接口没答话，后续档位不再尝试'));
    return finish(source, steps, sampleTitle, startedAt);
  }
  if (guard()) {
    steps.push(...skippedTail('connect', '超出单源体检预算'));
    return finish(source, steps, sampleTitle, startedAt);
  }

  /* ② 片库列表 —— 复用 browse 的强制回源（`refresh:true`），不吃本机缓存 */
  let items: MediaItem[] = [];
  const browseStartedAt = Date.now();
  try {
    const page = await libraryService.browse({
      sourceId: source.id,
      categoryId: null,
      filters: EMPTY_FILTERS,
      page: 1,
      pageSize: PREFLIGHT_PAGE_SIZE,
      refresh: true,
      signal,
    });
    items = page.items;
    if (items.length === 0) {
      steps.push(step('browse', 'warn', '列表能连上但一条都没有，可能是空壳源', Date.now() - browseStartedAt, { items: 0 }));
    } else {
      steps.push(
        step('browse', 'pass', `列出 ${items.length} 条`, Date.now() - browseStartedAt, { items: items.length }),
      );
    }
  } catch (error) {
    if (error instanceof AppError && error.code === 'E_ABORTED') throw error;
    const shape = toErrorShape(error);
    const transient = transientOf(shape.code);
    steps.push(
      step(
        'browse',
        transient ? 'warn' : 'fail',
        transient ? warnText('browse', shape.message) : shape.message,
        Date.now() - browseStartedAt,
        { items: 0 },
      ),
    );
    steps.push(...skippedTail('browse', transient ? '列表这轮跑不出结果，后续档位未试' : '列表取不到，后续档位不再尝试'));
    return finish(source, steps, sampleTitle, startedAt);
  }

  aborted();
  const sample = items[0];
  if (!sample) {
    steps.push(...skippedTail('browse', '没有可取样的条目'));
    return finish(source, steps, sampleTitle, startedAt);
  }
  sampleTitle = sample.title;
  if (guard()) {
    steps.push(...skippedTail('browse', '超出单源体检预算'));
    return finish(source, steps, sampleTitle, startedAt);
  }

  /* ③ 详情选集 —— 复用详情页同一条 getDetail 通路 */
  let lineCount = 0;
  let episodeCount = 0;
  const detailStartedAt = Date.now();
  let detail: Awaited<ReturnType<typeof libraryService.getDetail>> | null = null;
  try {
    detail = await libraryService.getDetail(sample.id, { item: sample, refresh: true });
    lineCount = detail.lines.length;
    episodeCount = detail.episodes.length;
    if (lineCount === 0 || episodeCount === 0) {
      steps.push(
        step(
          'detail',
          'fail',
          `认得出片子但解析不出可播内容（线路 ${lineCount}、集 ${episodeCount}）`,
          Date.now() - detailStartedAt,
          { lines: lineCount, episodes: episodeCount },
        ),
      );
    } else {
      steps.push(
        step(
          'detail',
          'pass',
          `${lineCount} 条线路 / ${episodeCount} 集`,
          Date.now() - detailStartedAt,
          { lines: lineCount, episodes: episodeCount },
        ),
      );
    }
  } catch (error) {
    if (error instanceof AppError && error.code === 'E_ABORTED') throw error;
    const shape = toErrorShape(error);
    const transient = transientOf(shape.code);
    steps.push(
      step(
        'detail',
        transient ? 'warn' : 'fail',
        transient ? warnText('detail', shape.message) : shape.message,
        Date.now() - detailStartedAt,
      ),
    );
    steps.push(...skippedTail('detail', transient ? '详情这轮跑不出结果，后续档位未试' : '详情取不到，后续档位不再尝试'));
    return finish(source, steps, sampleTitle, startedAt);
  }

  aborted();
  if (!detail || lineCount === 0 || episodeCount === 0) {
    steps.push(...skippedTail('detail', '没有可取样的线路'));
    return finish(source, steps, sampleTitle, startedAt);
  }
  if (guard()) {
    steps.push(...skippedTail('detail', '超出单源体检预算'));
    return finish(source, steps, sampleTitle, startedAt);
  }

  /* ④ 线路取址 + 首字节 —— 复用 resolvePlay（`demand:false`，不占点播闸门）与地址空读 */
  const line = detail.lines[0];
  const episode = detail.episodes.find((row) => row.lineId === line.id) ?? detail.episodes[0];
  let play: Awaited<ReturnType<typeof libraryService.resolvePlay>> | null = null;
  const lineStartedAt = Date.now();
  try {
    play = await libraryService.resolvePlay({
      mediaId: sample.id,
      episodeId: episode.id,
      lineId: line.id,
      prefer: 'network',
      demand: false,
      signal,
    });
  } catch (error) {
    if (error instanceof AppError && error.code === 'E_ABORTED') throw error;
    const shape = toErrorShape(error);
    const transient = transientOf(shape.code);
    steps.push(
      step(
        'line',
        transient ? 'warn' : 'fail',
        transient ? warnText('line', `取址：${shape.message}`) : `取址失败：${shape.message}`,
        Date.now() - lineStartedAt,
      ),
    );
    steps.push(step('format', 'skip', '没有地址可判格式'));
    return finish(source, steps, sampleTitle, startedAt);
  }

  if (play.isLocal) {
    steps.push(step('line', 'skip', '取到的是本机已下载文件，不参与线上体检', Date.now() - lineStartedAt));
    steps.push(step('format', 'skip', '本地产物不判在线格式'));
    return finish(source, steps, sampleTitle, startedAt);
  }

  aborted();
  const liveness = await probeUrlLiveness(play.url, play.headers);
  const lineLatency = Date.now() - lineStartedAt;
  if (liveness.verdict === 'alive') {
    steps.push(step('line', 'pass', `首字节取到了${liveness.status ? `（HTTP ${liveness.status}）` : ''}`, lineLatency, { status: liveness.status ?? 0 }));
  } else if (liveness.verdict === 'dead') {
    steps.push(step('line', 'fail', `地址答了 ${liveness.status ?? '无状态码'}，取不到内容`, lineLatency, { status: liveness.status ?? 0 }));
  } else {
    steps.push(step('line', 'warn', warnText('line', '这条地址探不出结果（可能被 CORS 挡住）'), lineLatency));
  }
  if (guard()) {
    steps.push(step('format', 'skip', '超出单源体检预算'));
    return finish(source, steps, sampleTitle, startedAt);
  }

  /* ⑤ 格式合规 —— 复用播放器守卫：DASH 直接判死，m3u8 取回正文再判 DRM，取不到正文不判死 */
  const blocked = detectUnsupportedSource(play.url, null);
  if (blocked) {
    steps.push(step('format', 'fail', blocked.message ?? '本机播不了这个格式'));
    return finish(source, steps, sampleTitle, startedAt);
  }
  if (!isM3u8Url(play.url)) {
    steps.push(step('format', 'pass', `地址形态可解（${play.format}）`, 0, { lines: lineCount }));
    return finish(source, steps, sampleTitle, startedAt);
  }
  const manifest = await preflightManifest(play.url, { signal, headers: play.headers });
  if (manifest === null) {
    steps.push(step('format', 'warn', warnText('format', '清单正文没取回，不当成 DRM')));
    return finish(source, steps, sampleTitle, startedAt);
  }
  const drm = detectUnsupportedSource(play.url, manifest);
  if (drm) {
    steps.push(step('format', 'fail', drm.message ?? '清单里是受保护内容'));
  } else {
    steps.push(step('format', 'pass', '清单可解，未见受保护内容', 0, { bytes: manifest.length }));
  }
  return finish(source, steps, sampleTitle, startedAt);
}

function finish(source: Source, steps: PreflightStep[], sampleTitle: string | null, startedAt: number): SourcePreflightReport {
  const verdict = verdictOf(steps);
  return {
    sourceId: source.id,
    sourceName: source.name,
    verdict,
    summary: summaryOf(verdict, steps),
    steps,
    sampleTitle,
    checkedAt: Date.now(),
    totalMs: Date.now() - startedAt,
  };
}

export interface PreflightManyOptions {
  /** 缺省 = 全部启用源 */
  sourceIds?: string[];
  signal?: AbortSignal;
  onProgress?: (done: number, total: number, report: SourcePreflightReport | null) => void;
}

export class SourcePreflightService {
  /**
   * 单源体检。永远真跑一遍——用户点「重测」要的是当下的实况，
   * 缓存只用于界面回填（`listCached`）与只读展示，不参与这里的判定。
   */
  async run(sourceId: string, opts: { signal?: AbortSignal } = {}): Promise<SourcePreflightReport> {
    if (opts.signal?.aborted) throw new AppError('E_ABORTED');
    const source = await sourceRepo.get(sourceId);
    if (!source) throw new AppError('E_SOURCE_UNAVAILABLE', '该源已被移除');
    const report = await runOne(source, opts.signal);
    await writeCache(report);
    return report;
  }

  /**
   * 批量体检：并发上限 `PREFLIGHT_CONCURRENCY`（爬虫源并发高了会被上游限流）。
   * 单个源出错不影响其余——失败也产出一份报告，只有整体取消才抛 `E_ABORTED`。
   */
  async runMany(opts: PreflightManyOptions = {}): Promise<SourcePreflightReport[]> {
    if (opts.signal?.aborted) throw new AppError('E_ABORTED');
    const all = await sourceRepo.list();
    const targets = all.filter(
      (source) => source.enabled && (opts.sourceIds === undefined || opts.sourceIds.includes(source.id)),
    );
    const total = targets.length;
    if (total === 0) return [];

    const reports: SourcePreflightReport[] = [];
    let done = 0;
    let cursor = 0;
    const workers = Array.from({ length: Math.min(PREFLIGHT_CONCURRENCY, total) }, async () => {
      while (cursor < targets.length) {
        if (opts.signal?.aborted) throw new AppError('E_ABORTED');
        const source = targets[cursor];
        cursor += 1;
        let report: SourcePreflightReport;
        try {
          report = await runOne(source, opts.signal);
        } catch (error) {
          if (error instanceof AppError && error.code === 'E_ABORTED') throw error;
          // 单个源整体跑飞（含 DB 读不到）也要有一条结论，否则界面上它就永久缺席
          report = finish(source, [step('connect', 'warn', warnText('connect', toErrorShape(error).message))], null, Date.now());
        }
        reports.push(report);
        await writeCache(report);
        done += 1;
        opts.onProgress?.(done, total, report);
      }
    });
    await Promise.all(workers);
    if (opts.signal?.aborted) throw new AppError('E_ABORTED');
    return reports;
  }

  /** 当前仍新鲜的报告（页面首屏读缓存用，不触发任何请求） */
  async listCached(): Promise<SourcePreflightReport[]> {
    const cache = await readCache();
    return Object.values(cache).sort((a, b) => b.checkedAt - a.checkedAt);
  }

  /** 丢弃指定源的缓存结论（源配置改动后调用，避免旧结论继续顶在新界面上） */
  async invalidate(sourceIds?: string[]): Promise<void> {
    if (!sourceIds) {
      await kvRepo.delete(KV_KEY_SOURCE_PREFLIGHT);
      return;
    }
    const cache = await readCache();
    for (const id of sourceIds) delete cache[id];
    await kvRepo.set(KV_KEY_SOURCE_PREFLIGHT, cache);
  }
}

export const sourcePreflightService = new SourcePreflightService();
