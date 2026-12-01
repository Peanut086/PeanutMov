import { describe, expect, it } from 'vitest';

import { healthOfError } from '@/sources/base/BaseAdapter';
import { AppError } from '@/shared/errors';
import { JAR_CONFLICT_MESSAGE, SPIDER_MISMATCH_MESSAGE } from '@/shared/sourceFailure';
import type { ErrorCode } from '@/types';

/**
 * 错误 → 源健康（AC-15 / AC-16 / A3）
 *
 * 两张表都要守住：
 * - A3 新增档：`E_NETDISK_LOGIN_REQUIRED` 与凭据失效同为「改凭据才能修」，必须进 auth_failed，
 *   否则落 unknown，被 `libraryService` 的候选过滤与首页文案一起漏掉；
 * - 既有档不得被 kind 主键化改动：`E_PARSE` / `E_UNSUPPORTED_FORMAT` / `E_INVALID_INPUT`
 *   在 `classifySourceFailure` 里分别归 source_dead / 格式四档 / unknown，
 *   若把 healthOfError 整体换成按 kind 映射，这三档的健康结论会被静默挪走。
 */

type Extra = ConstructorParameters<typeof AppError>[2];

function shape(code: ErrorCode, message?: string, extra?: Extra): AppError {
  return new AppError(code, message, extra);
}

describe('healthOfError · A3 新增档', () => {
  it('E_NETDISK_LOGIN_REQUIRED → auth_failed（此前落 unknown）', () => {
    expect(healthOfError(shape('E_NETDISK_LOGIN_REQUIRED'))).toBe('auth_failed');
  });

  it('httpStatus 401/403 即使错误码不是鉴权码也归 auth_failed', () => {
    expect(healthOfError(shape('E_NETWORK', undefined, { httpStatus: 401 }))).toBe('auth_failed');
    expect(healthOfError(shape('E_NETWORK', undefined, { httpStatus: 403 }))).toBe('auth_failed');
  });

  it('蜘蛛类名与 jar 不匹配 → bad_config（订阅配置过期，重试无效）', () => {
    // 用 E_NOT_FOUND 起头：错误码 switch 会落 unknown，只有 kind 短路才救得回来
    expect(healthOfError(shape('E_NOT_FOUND', SPIDER_MISMATCH_MESSAGE))).toBe('bad_config');
  });

  it('jar 依赖冲突仍归 bad_config（F9 零回归）', () => {
    const error = shape(
      'E_PARSE',
      'IncompatibleClassChangeError: org.slf4j.impl.AndroidLoggerFactory does not implement com.github.catvod.spider.merge.Pu',
    );
    expect(healthOfError(error)).toBe('bad_config');
    // 文案收敛后的形态同样要认（sanitizeSourceMessage 之后进 UI 的是这句）
    expect(healthOfError(shape('E_PARSE', JAR_CONFLICT_MESSAGE))).toBe('bad_config');
  });
});

describe('healthOfError · 既有档零回归', () => {
  const cases: Array<[ErrorCode, 'auth_failed' | 'timeout' | 'unreachable' | 'bad_config' | 'unknown']> = [
    ['E_AUTH', 'auth_failed'],
    ['E_HTTP_401', 'auth_failed'],
    ['E_HTTP_403', 'auth_failed'],
    ['E_TIMEOUT', 'timeout'],
    ['E_NETWORK', 'unreachable'],
    ['E_HTTP_5XX', 'unreachable'],
    ['E_SOURCE_UNAVAILABLE', 'unreachable'],
    ['E_HTTP_404', 'unreachable'],
    ['E_INVALID_INPUT', 'bad_config'],
    ['E_UNSUPPORTED_FORMAT', 'bad_config'],
    ['E_PARSE', 'bad_config'],
    ['E_NOT_FOUND', 'unknown'],
  ];

  it.each(cases)('%s → %s', (code, expected) => {
    expect(healthOfError(shape(code))).toBe(expected);
  });
});
