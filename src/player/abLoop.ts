/**
 * A-B 复读区间的纯逻辑（X9）
 *
 * 放在播放器层而不是组件里，是为了让「这条区间能不能循环」成为可钉死的判据：
 * 复读是无限次 seek，一旦越界，代价不是难看，而是**每轮都往历史里写一条"看完这集"**
 * ——顺带点亮完播台账、触发连播、甚至让自动清理删掉本机成品。所以上界比功能本身更重要。
 *
 * 三条来自运行时的约束：
 * - `AB_MIN_SPAN_SEC`：`VideoEngine.flushPendingSeek` 把「与当前相差 ≤1s 的定位」当已到位直接丢弃，
 *   区间窄于 2s 时会有一轮根本跳不回去；
 * - `AB_FINISH_RATIO`：与 `PROGRESS_FINISHED_THRESHOLD` 同一条线，越过它循环即等于完播；
 * - 时长未知（0/NaN）时不给定区间：没有分母，B 点毫无意义。
 */
import { PROGRESS_FINISHED_THRESHOLD } from '@/shared/constants';

export interface AbRange {
  startSec: number;
  endSec: number;
}

/** 最小跨度（秒）：见文件头关于 1s 定位死区的说明 */
export const AB_MIN_SPAN_SEC = 2;

/** 上界比例，直接取完播阈值——改完播判定不必回来记着改这里 */
export const AB_FINISH_RATIO = PROGRESS_FINISHED_THRESHOLD;

/** 安全余量：引擎回报粗（原生侧 1s 一轮），卡在阈值线上会来回抖 */
export const AB_FINISH_MARGIN_SEC = 1;

/**
 * 打点精度：0.1s。显示按整秒念，落点留住小数，两轮之间不会漂。
 *
 * 播放头是浮点累加来的（`12300 / 1000 + 0.3` 得到 12300.300000000001），所以先归到毫秒再进位：
 * 直接 `Math.round(sec * 10)` 拿到的是 `x.4999999`，会少跳 0.1s——落点就不是用户定的那一秒了。
 */
export function abPointOf(sec: number): number {
  if (!Number.isFinite(sec)) return 0;
  return Math.round(Math.round(sec * 1000) / 100) / 10;
}

/** B 点允许的最晚位置；时长未知时是 0，表示「还定不了」 */
export function abCeilingSec(durationSec: number): number {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return 0;
  return Math.max(0, durationSec * AB_FINISH_RATIO - AB_FINISH_MARGIN_SEC);
}

export type AbReject = 'no-duration' | 'no-a' | 'no-b' | 'reversed' | 'too-short' | 'past-finish';

/** 拒因要说得出人话：面板直接念这句，不再另写一套措辞 */
export const AB_REJECT_TEXT: Record<AbReject, string> = {
  'no-duration': '时长还没出来，先等画面跑起来',
  'no-a': '先定 A 点',
  'no-b': '再定 B 点',
  reversed: 'B 点要在 A 点之后',
  'too-short': `区间不足 ${AB_MIN_SPAN_SEC} 秒，太窄的定位会被丢弃`,
  'past-finish': 'B 点越过完播线，循环会被记成看完这一集',
};

export type AbCheck = { ok: true; range: AbRange } | { ok: false; reject: AbReject };

/**
 * 两个点 + 时长 → 能不能循环。
 * A/B 允许传 null，是为了让面板能把「只定了一个点」也当成一种正常状态显示，而不是自己编文案。
 */
export function checkAbRange(
  startSec: number | null,
  endSec: number | null,
  durationSec: number,
): AbCheck {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return { ok: false, reject: 'no-duration' };
  if (startSec === null || !Number.isFinite(startSec)) return { ok: false, reject: 'no-a' };
  if (endSec === null || !Number.isFinite(endSec)) return { ok: false, reject: 'no-b' };
  if (endSec <= startSec) return { ok: false, reject: 'reversed' };
  if (endSec - startSec < AB_MIN_SPAN_SEC) return { ok: false, reject: 'too-short' };
  const ceiling = abCeilingSec(durationSec);
  if (ceiling <= 0 || endSec > ceiling) return { ok: false, reject: 'past-finish' };
  return { ok: true, range: { startSec, endSec } };
}

/**
 * 已生效的区间是否被"新时长"顶过了完播线——换线路、换版本会走到这里（时长会变）。
 * 控制器每帧问这一句，比例算式不在那边抄第二遍。
 */
export function abBreaksFinishLine(range: AbRange, durationSec: number): boolean {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return false;
  return range.endSec > abCeilingSec(durationSec);
}

/** 区间长度念法：短的用小数秒，长的按时分秒，不给用户算减法 */
export function abSpanText(range: AbRange): string {
  const span = Math.max(0, range.endSec - range.startSec);
  return span < 60 ? `${span.toFixed(1)} 秒` : `${Math.floor(span / 60)} 分 ${Math.round(span % 60)} 秒`;
}
