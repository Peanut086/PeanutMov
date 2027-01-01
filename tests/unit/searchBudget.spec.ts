/**
 * OPT-04：可配置的搜索超时预算
 *
 * 覆盖：
 * - `resolveSearchTimeoutMs`：档位倍率、上下限钳制、非法入参回落（任何输入都返回可用毫秒数）
 * - `settings`：默认档位 = standard（既有行为不变）、非法档位回落 standard
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { settingsService } from '@/services/settingsService';
import { kvRepo } from '@/db/repositories/kvRepo';
import {
  KV_KEY_SETTINGS,
  SEARCH_GLOBAL_DEADLINE_MS,
  TIMEOUT_SEARCH_MS,
  TIMEOUT_SEARCH_SITE_MS,
  TIMEOUT_SEARCH_SPIDER_MS,
} from '@/shared/constants';
import {
  SEARCH_BUDGET_DEFAULT,
  SEARCH_BUDGET_LABELS,
  SEARCH_BUDGET_MAX_MS,
  SEARCH_BUDGET_MIN_MS,
  SEARCH_BUDGET_PRESETS,
  SEARCH_BUDGET_SCALE,
  emptyResultNote,
  isSearchBudgetPreset,
  resolveGlobalDeadlineMs,
  resolveSearchTimeoutMs,
  skippedSourcesNote,
  SEARCH_GLOBAL_DEADLINE_MIN_MS,
} from '@/shared/searchBudget';
import { resetAll } from './helpers';

describe('isSearchBudgetPreset', () => {
  it('三档合法值', () => {
    for (const preset of SEARCH_BUDGET_PRESETS) expect(isSearchBudgetPreset(preset)).toBe(true);
  });

  it('非法值（含 undefined / 数字 / 大小写错误）一律 false', () => {
    for (const value of [undefined, null, '', 'Standard', 'slow', 1, {}, []]) {
      expect(isSearchBudgetPreset(value)).toBe(false);
    }
  });
});

describe('resolveSearchTimeoutMs（OPT-04 预算可配置）', () => {
  it('standard 倍率 1：站点/爬虫/其它与既有硬编码逐字等价（向后兼容）', () => {
    expect(resolveSearchTimeoutMs(TIMEOUT_SEARCH_SITE_MS, 'standard')).toBe(TIMEOUT_SEARCH_SITE_MS);
    expect(resolveSearchTimeoutMs(TIMEOUT_SEARCH_SPIDER_MS, 'standard')).toBe(TIMEOUT_SEARCH_SPIDER_MS);
    expect(resolveSearchTimeoutMs(TIMEOUT_SEARCH_MS, 'standard')).toBe(TIMEOUT_SEARCH_MS);
    // 不传档位 = 不给用户设置过，行为必须与旧版一致
    expect(resolveSearchTimeoutMs(TIMEOUT_SEARCH_SPIDER_MS)).toBe(TIMEOUT_SEARCH_SPIDER_MS);
  });

  it('fast 收紧、patient 放宽（倍率来自 SEARCH_BUDGET_SCALE）', () => {
    expect(resolveSearchTimeoutMs(TIMEOUT_SEARCH_SPIDER_MS, 'fast')).toBe(
      Math.round(TIMEOUT_SEARCH_SPIDER_MS * SEARCH_BUDGET_SCALE.fast),
    );
    expect(resolveSearchTimeoutMs(TIMEOUT_SEARCH_SPIDER_MS, 'patient')).toBe(
      Math.round(TIMEOUT_SEARCH_SPIDER_MS * SEARCH_BUDGET_SCALE.patient),
    );
    expect(resolveSearchTimeoutMs(TIMEOUT_SEARCH_SPIDER_MS, 'fast')).toBeLessThan(TIMEOUT_SEARCH_SPIDER_MS);
    expect(resolveSearchTimeoutMs(TIMEOUT_SEARCH_SPIDER_MS, 'patient')).toBeGreaterThan(TIMEOUT_SEARCH_MS);
  });

  it('下限 3s：快速档也不会把站点源压到模板请求都跑不完', () => {
    expect(resolveSearchTimeoutMs(1000, 'fast')).toBe(SEARCH_BUDGET_MIN_MS);
    expect(resolveSearchTimeoutMs(TIMEOUT_SEARCH_MS, 'fast')).toBe(SEARCH_BUDGET_MIN_MS);
  });

  it('上限 30s：耐心档不会让长尾源拖住整轮聚合', () => {
    expect(resolveSearchTimeoutMs(TIMEOUT_SEARCH_SPIDER_MS, 'patient')).toBe(SEARCH_BUDGET_MAX_MS);
    expect(resolveSearchTimeoutMs(60000, 'patient')).toBe(SEARCH_BUDGET_MAX_MS);
  });

  it('非法入参回落：base 非正/非数 → 默认 5s；未知档位 → 倍率 1；均不抛错', () => {
    for (const base of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(resolveSearchTimeoutMs(base, 'standard')).toBe(TIMEOUT_SEARCH_MS);
    }
    expect(resolveSearchTimeoutMs(TIMEOUT_SEARCH_SITE_MS, 'bogus' as never)).toBe(TIMEOUT_SEARCH_SITE_MS);
  });

  it('返回整数毫秒（setTimeout 不接受小数）', () => {
    for (const preset of SEARCH_BUDGET_PRESETS) {
      const ms = resolveSearchTimeoutMs(7777, preset);
      expect(Number.isInteger(ms)).toBe(true);
    }
  });

  it('三档文案齐全且互不相同（设置页直接消费）', () => {
    const labels = SEARCH_BUDGET_PRESETS.map((preset) => SEARCH_BUDGET_LABELS[preset]);
    expect(labels.every((label) => label.trim().length > 0)).toBe(true);
    expect(new Set(labels).size).toBe(labels.length);
  });
});

describe('settings.searchBudget（OPT-04 持久化）', () => {
  beforeEach(async () => {
    await resetAll();
  });

  afterEach(() => {
    settingsService.__resetCache();
  });

  it('默认设置带 standard 档（首装行为与旧版一致）', async () => {
    const settings = await settingsService.get();
    expect(settings.searchBudget).toBe(SEARCH_BUDGET_DEFAULT);
    expect(SEARCH_BUDGET_DEFAULT).toBe('standard');
  });

  it('update 可落盘档位，重启后读回', async () => {
    await settingsService.update({ searchBudget: 'patient' });
    settingsService.__resetCache();
    const settings = await settingsService.get();
    expect(settings.searchBudget).toBe('patient');
  });

  it('库里被手改成非法档位时回落 standard（不让搜索卡在非法预算上）', async () => {
    const base = await settingsService.get();
    await kvRepo.set(KV_KEY_SETTINGS, { ...base, searchBudget: 'ultra' });
    settingsService.__resetCache();
    const settings = await settingsService.get();
    expect(settings.searchBudget).toBe('standard');
  });

  it('旧版本设置（没有 searchBudget 字段）补齐为 standard', async () => {
    const base = await settingsService.get();
    const legacy = { ...base } as Record<string, unknown>;
    delete legacy.searchBudget;
    await kvRepo.set(KV_KEY_SETTINGS, legacy);
    settingsService.__resetCache();
    const settings = await settingsService.get();
    expect(settings.searchBudget).toBe('standard');
  });
});

describe('resolveGlobalDeadlineMs（OPT-03：全局截止随档位缩放）', () => {
  it('standard 与既有 28s 逐字等价', () => {
    expect(resolveGlobalDeadlineMs('standard')).toBe(SEARCH_GLOBAL_DEADLINE_MS);
    expect(resolveGlobalDeadlineMs()).toBe(SEARCH_GLOBAL_DEADLINE_MS);
  });

  it('快速收紧 / 耐心放宽，按同一倍率', () => {
    expect(resolveGlobalDeadlineMs('fast')).toBe(Math.round(SEARCH_GLOBAL_DEADLINE_MS * SEARCH_BUDGET_SCALE.fast));
    expect(resolveGlobalDeadlineMs('patient')).toBe(
      Math.round(SEARCH_GLOBAL_DEADLINE_MS * SEARCH_BUDGET_SCALE.patient),
    );
  });

  it('非法档位回落缺省，任何输入都返回可用毫秒数', () => {
    for (const bad of [undefined, '', 'STANDARD', 42, null] as never[]) {
      expect(resolveGlobalDeadlineMs(bad)).toBe(SEARCH_GLOBAL_DEADLINE_MS);
    }
  });

  it('下限保护：不让全局截止低于一轮模板请求的收口时间', () => {
    expect(resolveGlobalDeadlineMs('fast')).toBeGreaterThan(SEARCH_GLOBAL_DEADLINE_MIN_MS);
  });
});

describe('emptyResultNote 空结果说明（S1）', () => {
  const base = { candidates: 10, filteredOut: 0, keywordIgnored: 0, skippedCount: 0 };

  it('0 个源参与且被体检/类型筛掉：说明原因并提示可强制重试', () => {
    expect(emptyResultNote({ ...base, candidates: 0, filteredOut: 4 })).toBe(
      '4 个启用源因体检失效或类型不支持被跳过，可强制重试或检查源',
    );
  });

  it('返回内容与关键词无关且其它源都搜完：说明被过滤 + 其余源未命中', () => {
    expect(emptyResultNote({ ...base, keywordIgnored: 3 })).toBe(
      '3 个源返回的内容与关键词无关（已过滤），其余源未命中',
    );
  });

  it('无关结果 + 未搜完：按自动补搜 / 用户停止 / 超时未搜索分别归因', () => {
    expect(
      emptyResultNote({ ...base, keywordIgnored: 3, skippedCount: 4, autoRunning: true }),
    ).toBe('3 个源返回的内容与关键词无关（已过滤）；剩余 4 个源正在自动补搜（已出结果 6 / 10 个）');
    expect(
      emptyResultNote({ ...base, keywordIgnored: 3, skippedCount: 4, stopped: true }),
    ).toBe('已停止搜索：3 个源返回的内容与关键词无关（已过滤），还有 4 个源没搜');
    expect(emptyResultNote({ ...base, keywordIgnored: 3, skippedCount: 4 })).toBe(
      '3 个源返回的内容与关键词无关（已过滤），还有 4 个源未搜索',
    );
  });

  it('没有无关结果但有未搜源：与披露卡共用 skippedSourcesNote，不另写一套文案', () => {
    const opts = { ...base, skippedCount: 4, stopped: true };
    expect(emptyResultNote(opts)).toBe(skippedSourcesNote(opts));
    expect(emptyResultNote({ ...base, skippedCount: 4, autoRunning: true })).toBe(
      skippedSourcesNote({ ...base, skippedCount: 4, autoRunning: true }),
    );
  });

  it('本地扫描被截断与默认回落', () => {
    expect(emptyResultNote({ ...base, localScanTruncated: true })).toContain('本地缓存只扫描了前面一部分记录');
    expect(emptyResultNote(base)).toBe('换个关键词，或检查源是否启用');
  });
});
