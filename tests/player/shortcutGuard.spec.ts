import { describe, expect, it } from 'vitest';

import { shouldIgnoreShortcut } from '@/player/shortcutGuard';

/**
 * REV-18：播放快捷键必须让出弹层与文本输入区
 *
 * 冲突场景：抽屉打开时焦点在面板内按钮上，按空格会同时触发
 * "播放/暂停"和"激活按钮"。这里用真实 DOM 结构断言判定结果。
 */
function makeDialog(children: Element[]): HTMLElement {
  const dialog = document.createElement('div');
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  children.forEach((child) => dialog.append(child));
  return dialog;
}

describe('shouldIgnoreShortcut（REV-18）', () => {
  it('弹层内（role="dialog"）的焦点被忽略', () => {
    const okBtn = document.createElement('button');
    makeDialog([okBtn]);
    expect(shouldIgnoreShortcut(okBtn)).toBe(true);
  });

  it('弹层内的列表项同样被忽略（点击后焦点落在 li 上）', () => {
    const row = document.createElement('li');
    const list = document.createElement('ul');
    list.append(row);
    makeDialog([list]);
    expect(shouldIgnoreShortcut(row)).toBe(true);
  });

  it('input / textarea / select 被忽略', () => {
    expect(shouldIgnoreShortcut(document.createElement('input'))).toBe(true);
    expect(shouldIgnoreShortcut(document.createElement('textarea'))).toBe(true);
    expect(shouldIgnoreShortcut(document.createElement('select'))).toBe(true);
  });

  it('contenteditable 被忽略；contenteditable="false" 不忽略', () => {
    const editable = document.createElement('div');
    editable.setAttribute('contenteditable', 'true');
    expect(shouldIgnoreShortcut(editable)).toBe(true);

    const notEditable = document.createElement('div');
    notEditable.setAttribute('contenteditable', 'false');
    expect(shouldIgnoreShortcut(notEditable)).toBe(false);
  });

  it('播放器普通区域不被忽略（快捷键照常生效）', () => {
    const video = document.createElement('video');
    const stage = document.createElement('div');
    stage.className = 'player-stage';
    stage.append(video);
    expect(shouldIgnoreShortcut(video)).toBe(false);
    expect(shouldIgnoreShortcut(stage)).toBe(false);
  });

  it('document.body / 文本节点等非 Element 目标不被忽略', () => {
    expect(shouldIgnoreShortcut(document.body)).toBe(false);
    expect(shouldIgnoreShortcut(null)).toBe(false);
    expect(shouldIgnoreShortcut(document.createTextNode('x'))).toBe(false);
  });

  it('dialog 外的按钮不被忽略', () => {
    const btn = document.createElement('button');
    const wrap = document.createElement('div');
    wrap.append(btn);
    expect(shouldIgnoreShortcut(btn)).toBe(false);
  });

  it('焦点在 body 但页面里有打开的模态弹层 → 忽略（残项：弹层未捕获焦点）', () => {
    const sheet = makeDialog([]);
    document.body.append(sheet);
    try {
      expect(shouldIgnoreShortcut(document.body)).toBe(true);
    } finally {
      sheet.remove();
    }
    expect(shouldIgnoreShortcut(document.body)).toBe(false);
  });
});

/**
 * 真机 12-02 翻出的缺陷：`PlayerDrawer` 是常驻 DOM 的非模态面板（`role="dialog"
 * aria-modal="false"`），打开时焦点落在面板内的关闭按钮上，旧口径把 Escape 一起吞了，
 * 于是抽屉关不掉、全屏也退不出。Escape 只对非模态面板开口；模态弹层维持让位，
 * 因为它们自己的捕获层已经处理了 Escape（BottomSheet.vue:99 / ConfirmDialog.vue:47）。
 */
describe('shouldIgnoreShortcut · Escape 例外', () => {
  it('非模态抽屉内的焦点：空格让位，Escape 不让位', () => {
    const drawer = document.createElement('aside');
    drawer.setAttribute('role', 'dialog');
    drawer.setAttribute('aria-modal', 'false');
    const closeBtn = document.createElement('button');
    drawer.append(closeBtn);
    document.body.append(drawer);

    expect(shouldIgnoreShortcut(closeBtn, ' ')).toBe(true);
    expect(shouldIgnoreShortcut(closeBtn, 'ArrowRight')).toBe(true);
    expect(shouldIgnoreShortcut(closeBtn, 'Escape')).toBe(false);
  });

  it('焦点在文本控件里时 Escape 也让给控件（正在打字不该整层被吞）', () => {
    const input = document.createElement('input');
    document.body.append(input);

    expect(shouldIgnoreShortcut(input, 'Escape')).toBe(true);
  });

  it('有模态弹层时 Escape 维持让位（避免一次按键关掉两层）', () => {
    const sheet = makeDialog([]);
    document.body.append(sheet);
    try {
      expect(shouldIgnoreShortcut(document.body, 'Escape')).toBe(true);
    } finally {
      sheet.remove();
    }
  });
});
