import { isWeb } from '@/shared/platform';

/**
 * 是否有 hover 能力（UiTooltip 等悬浮增强 UI 的挂载闸门）。
 *
 * Web 端还要求设备真有鼠标/触控板（`(hover: hover)`），触屏 Web 与安卓端一律 false：
 * 组件退回普通插槽，零原语开销。不做模块级缓存——一次 matchMedia 查询是微秒级，
 * 换来的是测试与设备形态切换（触屏外接鼠标）都能按挂载时刻重新判定。
 */
export function canHover(): boolean {
  if (!isWeb()) return false;
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(hover: hover)').matches
  );
}
