/**
 * A-B 复读的会话状态（X9）
 *
 * 面板只管两个点，判据全在 `@/player/abLoop`；这一层负责三件事：
 * 1. 把两个点 + 时长过一遍判据，**通过了才交给控制器**（控制器是唯一真实施加点）；
 * 2. 时长后到 / 换线路改时长时重算，不合格就撤掉循环并把原因说出来；
 * 3. 只有一处在飞：`enabled` 表示「正在循环」，A/B 表示「点位还留着」——
 *    暂停循环不等于丢掉区间，用户回来还能接着复读。
 *
 * 刻意不写 IndexedDB、不写设置：复读是一次观看动作，不是偏好。
 */
import { computed, ref, watch, type ComputedRef, type Ref } from 'vue';

import type { PlayerController } from '@/player/PlayerController';
import {
  AB_REJECT_TEXT,
  abCeilingSec,
  abSpanText,
  abPointOf,
  checkAbRange,
  type AbRange,
  type AbReject,
} from '@/player/abLoop';
import { formatPlayerClock } from '@/shared/time';

export interface AbLoopApi {
  a: Ref<number | null>;
  b: Ref<number | null>;
  /** 正在循环（控制器那边真的挂着区间） */
  active: ComputedRef<boolean>;
  /** 生效中的区间；未生效为 null，进度条据此决定画不画那段 */
  range: Ref<AbRange | null>;
  /** 面板脚注：优先说拒因，没拒因时说清最晚能到哪儿 */
  hint: ComputedRef<string>;
  spanText: ComputedRef<string>;
  /** 两个点都在且判据通过——「开始 / 停止循环」才准点 */
  ready: ComputedRef<boolean>;
  markA: (sec?: number) => void;
  markB: (sec?: number) => void;
  clear: () => void;
  toggle: () => void;
}

export function useAbLoop(input: {
  /** 当前播放头：打点取「此刻」 */
  currentTime: Ref<number>;
  duration: Ref<number>;
  /** `player.seekReliable`：不可靠时循环没有落地保证 */
  seekReliable: Ref<boolean>;
  controller: () => PlayerController | null;
  /** 拒因要说出来（面板也会显示，但改动发生在别处时只有 toast 能被看到） */
  notify: (text: string) => void;
}): AbLoopApi {
  const a = ref<number | null>(null);
  const b = ref<number | null>(null);
  const range = ref<AbRange | null>(null);
  const reject = ref<AbReject | null>(null);

  const ready = computed(() => a.value !== null && b.value !== null && reject.value === null);
  const active = computed(() => range.value !== null);
  const spanText = computed(() => (range.value ? abSpanText(range.value) : ''));
  const hint = computed(() => {
    if (!input.seekReliable.value) return '当前文件定位不可靠，复读循环用不了';
    if (reject.value) return AB_REJECT_TEXT[reject.value];
    const ceiling = abCeilingSec(input.duration.value);
    if (ceiling <= 0) return AB_REJECT_TEXT['no-duration'];
    if (a.value === null) return AB_REJECT_TEXT['no-a'];
    if (b.value === null) return AB_REJECT_TEXT['no-b'];
    return `复读区间最晚收在 ${formatPlayerClock(ceiling)}，越过完播线会被记成看完`;
  });

  /** 唯一写控制器的地方：判据不过就撤，撤了要说为什么 */
  function sync(silent = false): void {
    const c = input.controller();
    const check = checkAbRange(a.value, b.value, input.duration.value);
    if (!check.ok) {
      reject.value = check.reject;
      if (range.value !== null) {
        range.value = null;
        c?.setAbLoop(null);
        if (!silent) input.notify(AB_REJECT_TEXT[check.reject]);
      }
      return;
    }
    reject.value = null;
    if (!input.seekReliable.value) {
      range.value = null;
      return;
    }
    if (c?.setAbLoop(check.range)) range.value = check.range;
    else range.value = null;
  }

  /** 默认取播放头当这一点；从台词列表点「设为 A/B」时传那句的开始时刻 */
  function markA(sec: number = input.currentTime.value): void {
    a.value = abPointOf(sec);
    sync();
  }

  function markB(sec: number = input.currentTime.value): void {
    b.value = abPointOf(sec);
    sync();
  }

  function clear(): void {
    a.value = null;
    b.value = null;
    reject.value = null;
    range.value = null;
    input.controller()?.setAbLoop(null);
  }

  /** 停止循环但留住两个点：接着看别处，回来还能一键接上 */
  function toggle(): void {
    if (range.value !== null) {
      range.value = null;
      input.controller()?.setAbLoop(null);
      return;
    }
    sync();
  }

  // 时长是后到的（起播后才报），换线路/换版本还会改它——两种情况都得重算
  watch(
    () => [input.duration.value, input.seekReliable.value],
    () => sync(true),
  );

  return { a, b, active, range, hint, spanText, ready, markA, markB, clear, toggle };
}
