/**
 * 快捷键表落库（X4）：kv 里只该出现「用户真的改过的那几格」
 *
 * 这条链路只有两处能出错，都得钉：
 * 1. **清洗**（`sanitizeShortcuts`）——写满表等于在库里抄一份出厂副本，将来改出厂键位会被
 *    这份副本冻住；脏形状（保留键、非法形状、表外科目）逐格丢弃，绝不带进派发链；
 * 2. **深合并**（`update` 走 player 档）——改一格不许顺手把倍速、步长这些邻居格子重置成默认。
 *
 * 最后一条把「存」和「用」接起来：读回来的稀疏表喂给 `resolveShortcuts` 必须还能派发出新键，
 * 否则清洗正确但界面拿到的是半成品，一样是坏功能。
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { DEFAULT_SHORTCUTS, resolveKeyAction, resolveShortcuts } from '@/player/keyboardActions';
import { settingsService } from '@/services/settingsService';

import { resetAll } from './helpers';

beforeEach(async () => {
  await resetAll();
});

describe('快捷键表规整（settingsService）', () => {
  it('默认没有这一格：没改过键位的用户，设置里不许躺一份满表副本', async () => {
    const settings = await settingsService.get();
    expect(settings.player.shortcuts).toBeUndefined();
  });

  it('改一格只留那一格，其余槽位不落库', async () => {
    await settingsService.update({ player: { shortcuts: { ...DEFAULT_SHORTCUTS, fullscreen: 'g' } } });
    expect((await settingsService.get()).player.shortcuts).toEqual({ fullscreen: 'g' });
  });

  it('整表写回出厂值即删键（面板上的「恢复出厂键位」走的就是这条路）', async () => {
    await settingsService.update({ player: { shortcuts: { fullscreen: 'g' } } });
    await settingsService.update({ player: { shortcuts: { ...DEFAULT_SHORTCUTS } } });
    expect((await settingsService.get()).player.shortcuts).toBeUndefined();
  });

  it('脏形状逐格丢弃：保留键、带修饰、非字符串、表外科目都进不来', async () => {
    await settingsService.update({
      player: {
        shortcuts: {
          fullscreen: 'escape',
          subtitle: 'shift+s',
          play: 42,
          mute: '   ',
          notASlot: 'z',
          danmaku: 'v',
        } as never,
      },
    });
    expect((await settingsService.get()).player.shortcuts).toEqual({ danmaku: 'v' });
  });

  it('深合并口径：改键位不动倍速与步长，改倍速也不动键位', async () => {
    await settingsService.update({ player: { seekStepSec: 20, shortcuts: { fullscreen: 'g' } } });
    await settingsService.update({ player: { defaultRate: 1.5 } });
    const settings = await settingsService.get();
    expect(settings.player.seekStepSec).toBe(20);
    expect(settings.player.defaultRate).toBe(1.5);
    expect(settings.player.shortcuts).toEqual({ fullscreen: 'g' });

    await settingsService.update({ player: { shortcuts: { subtitle: 'v' } } });
    const merged = (await settingsService.get()).player;
    expect(merged.shortcuts).toEqual({ fullscreen: 'g', subtitle: 'v' });
    expect(merged.seekStepSec).toBe(20);
  });

  it('存进去的稀疏表读回来还能派发：新键出动作、旧键失效', async () => {
    await settingsService.update({ player: { shortcuts: { fullscreen: 'g', lock: 'u' } } });
    const stored = (await settingsService.get()).player.shortcuts;
    expect(resolveShortcuts(stored).fullscreen).toBe('g');
    const opts = { seekStep: 10, locked: false, shortcuts: stored };
    expect(resolveKeyAction({ key: 'g', shiftKey: false }, opts)).toEqual({ kind: 'fullscreen' });
    expect(resolveKeyAction({ key: 'f', shiftKey: false }, opts)).toBeNull();
    expect(
      resolveKeyAction({ key: 'u', shiftKey: false }, { ...opts, locked: true }),
    ).toEqual({ kind: 'lock' });
  });
});
