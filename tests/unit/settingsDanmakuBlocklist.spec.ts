/**
 * 屏蔽词表的设置链路（X1/X2）：`settingsService` 规整是唯一落库口径。
 *
 * 词表跟着 `danmaku` 设置走备份，手改备份是真实入口，所以清洗要钉死三件事：
 * 脏形状逐条丢弃（宁缺毋滥）、去空去重、封顶；超长文本丢弃而不是截断——
 * 截断会把 `exact` 条目改成匹配另一串文本，静默改变屏蔽语义。
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { settingsService } from '@/services/settingsService';
import type { DanmakuBlockRule } from '@/types';

import { resetAll } from './helpers';

beforeEach(async () => {
  await resetAll();
});

describe('屏蔽词表规整（settingsService）', () => {
  it('默认是空表：老设置没有这一格，读出来不许是 undefined', async () => {
    const settings = await settingsService.get();
    expect(settings.danmaku?.blocklist).toEqual([]);
  });

  it('写入后逐条读回，exact 与 contains 两档共存互不吞并', async () => {
    const rules: DanmakuBlockRule[] = [
      { text: '666', mode: 'exact' },
      { text: '广告', mode: 'contains' },
      { text: '666', mode: 'contains' },
    ];
    await settingsService.update({ danmaku: { blocklist: rules } });
    expect((await settingsService.get()).danmaku?.blocklist).toEqual(rules);
  });

  it('脏形状逐条丢弃：非数组整体清空，非法条目（空文本/坏 mode/非对象）只丢那一条', async () => {
    await settingsService.update({
      danmaku: { blocklist: 'not-an-array' as unknown as DanmakuBlockRule[] },
    });
    expect((await settingsService.get()).danmaku?.blocklist).toEqual([]);

    await settingsService.update({
      danmaku: {
        blocklist: [
          { text: '  广告  ', mode: 'contains' },
          { text: '', mode: 'contains' },
          { text: '   ', mode: 'exact' },
          { text: 'x', mode: 'regex' as unknown as 'exact' },
          null as unknown as DanmakuBlockRule,
          { text: '好', mode: 'exact' },
        ],
      },
    });
    expect((await settingsService.get()).danmaku?.blocklist).toEqual([
      { text: '广告', mode: 'contains' },
      { text: '好', mode: 'exact' },
    ]);
  });

  it('同 text+mode 去重、不同档保留；超长文本整条丢弃不截断', async () => {
    await settingsService.update({
      danmaku: {
        blocklist: [
          { text: 'a', mode: 'exact' },
          { text: 'a', mode: 'exact' },
          { text: 'a', mode: 'contains' },
          { text: 'x'.repeat(201), mode: 'exact' },
          { text: 'x'.repeat(200), mode: 'contains' },
        ],
      },
    });
    expect((await settingsService.get()).danmaku?.blocklist).toEqual([
      { text: 'a', mode: 'exact' },
      { text: 'a', mode: 'contains' },
      { text: 'x'.repeat(200), mode: 'contains' },
    ]);
  });

  it('条目封顶 200：手改备份塞千行表也不许把设置撑爆', async () => {
    const rules: DanmakuBlockRule[] = Array.from({ length: 260 }, (_, i) => ({
      text: `w${i}`,
      mode: 'contains' as const,
    }));
    await settingsService.update({ danmaku: { blocklist: rules } });
    const saved = (await settingsService.get()).danmaku?.blocklist ?? [];
    expect(saved).toHaveLength(200);
    expect(saved[0]).toEqual({ text: 'w0', mode: 'contains' });
    expect(saved[199]).toEqual({ text: 'w199', mode: 'contains' });
  });
});
