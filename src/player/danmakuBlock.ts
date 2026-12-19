/**
 * 弹幕屏蔽词命中判定（X1/X2 共用一张表，一处谓词）
 *
 * - `exact`：整条文本相同才拦——点按「屏蔽」写入的是完整弹幕原文，
 *   自包含保证「同文本 0 条上屏」，又不误伤把该文本当子串的其它弹幕；
 * - `contains`：子串包含即拦——设置面板的关键词表用。
 *
 * 空表/缺表 = 不拦：过滤前后的输出必须逐条一致（回归口径）。
 */
import type { DanmakuBlockRule } from '@/types';

export function isDanmakuBlocked(
  text: string,
  rules: readonly DanmakuBlockRule[] | undefined,
): boolean {
  if (rules === undefined || rules.length === 0) return false;
  return rules.some((rule) =>
    rule.mode === 'exact' ? text === rule.text : text.includes(rule.text),
  );
}
