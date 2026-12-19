/**
 * 屏蔽词命中判定（X1/X2 同表两档）：exact=整条相同、contains=子串包含。
 * 空表/缺表不拦是回归口径——旧数据没有这一格时输出必须与现行为逐条一致。
 */
import { describe, expect, it } from 'vitest';

import { isDanmakuBlocked } from '@/player/danmakuBlock';
import type { DanmakuBlockRule } from '@/types';

describe('isDanmakuBlocked', () => {
  it('空表与缺表都不拦', () => {
    expect(isDanmakuBlocked('666', [])).toBe(false);
    expect(isDanmakuBlocked('666', undefined)).toBe(false);
  });

  it('exact 只拦整条相同：同文本自包含，子串不误伤', () => {
    const rules: DanmakuBlockRule[] = [{ text: '666', mode: 'exact' }];
    expect(isDanmakuBlocked('666', rules)).toBe(true);
    expect(isDanmakuBlocked('666666', rules)).toBe(false);
    expect(isDanmakuBlocked('x666x', rules)).toBe(false);
  });

  it('contains 子串包含即拦', () => {
    const rules: DanmakuBlockRule[] = [{ text: '广告', mode: 'contains' }];
    expect(isDanmakuBlocked('广告', rules)).toBe(true);
    expect(isDanmakuBlocked('这是广告啊', rules)).toBe(true);
    expect(isDanmakuBlocked('正经弹幕', rules)).toBe(false);
  });

  it('同文本两档并存时各自生效（整条档不吞含词档）', () => {
    const rules: DanmakuBlockRule[] = [
      { text: '666', mode: 'exact' },
      { text: '666', mode: 'contains' },
    ];
    expect(isDanmakuBlocked('666', rules)).toBe(true);
    expect(isDanmakuBlocked('666666', rules)).toBe(true);
    expect(isDanmakuBlocked('233', rules)).toBe(false);
  });
});
