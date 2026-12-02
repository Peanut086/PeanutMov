/**
 * 播放页键盘快捷键的目标过滤（REV-18）
 *
 * 独立成模块而非写在 `PlayerView` 里，一是可被单测直接覆盖，
 * 二是把"哪些区域该让出键盘"这条规则与 Vue 组件生命周期解耦。
 */

/** 面板类容器：抽屉/弹层内的空格、方向键该给控件，不该同时驱动播放器 */
const OVERLAY_SELECTOR = '[role="dialog"]';

/** 文本输入区：任何键（含 Escape）都先让给正在打字的控件 */
const TEXT_ENTRY_SELECTOR = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

/** 模态弹层选择器：打开时无论焦点在哪都让出键盘（REV-18 残项） */
const MODAL_DIALOG_SELECTOR = '[role="dialog"][aria-modal="true"]';

/**
 * 焦点落在输入区或弹层内时应让出键盘控制。
 *
 * 典型冲突：面板（`BottomSheet` / `PlayerDrawer` 都是 `role="dialog"`）打开时焦点在其内部
 * 按钮上，若仍按空格，会同时触发"播放/暂停"与"激活按钮"两个动作。
 * 残项修复：焦点仍在 body（弹层未捕获焦点）时，靠"页面里存在打开的模态弹层"兜底——
 * 项目内的模态弹层（BottomSheet/ConfirmDialog 等）都是 v-if 渲染，不在 DOM 即已关闭。
 *
 * **Escape 是唯一的例外，且只对非模态面板例外**（真机 12-02 翻出的缺陷）：
 * `PlayerDrawer` 是 `role="dialog" aria-modal="false"` 且常驻 DOM（关闭靠 `inert`），
 * 打开时又把焦点移进自己的关闭按钮，于是一般规则把它整段吞掉——而抽屉自己不吃键，
 * 结果抽屉打开时 `Escape` 既关不掉抽屉，也退不出全屏。模态弹层维持让位，但两家机制不同：
 * `BottomSheet` 在 document 捕获阶段就吃掉 Escape（`BottomSheet.vue:99` + `:199` 的
 * `stopPropagation`），键根本到不了 window；`ConfirmDialog` 的处理绑在弹层节点上
 * （`ConfirmDialog.vue:47`、挂在 `:57` 的 `@keydown`），只有焦点不在它内部时才会冒到这里——
 * 那时再关一层就是叠层误伤，Escape 该由弹层自己的入口处理。
 *
 * @param key 本次按键的 `KeyboardEvent.key`；传空串表示「与键无关的通用让位判定」（滚轮用）
 * @returns `true` = 本次按键不应被播放快捷键消费
 */
export function shouldIgnoreShortcut(target: EventTarget | null, key = ''): boolean {
  if (target instanceof Element && target.closest(TEXT_ENTRY_SELECTOR) !== null) return true;
  if (key === 'Escape') return document.querySelector(MODAL_DIALOG_SELECTOR) !== null;
  if (target instanceof Element && target.closest(OVERLAY_SELECTOR) !== null) return true;
  if (target instanceof Node && !target.isConnected) return false;
  return document.querySelector(MODAL_DIALOG_SELECTOR) !== null;
}
