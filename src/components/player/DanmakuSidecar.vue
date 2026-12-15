<script setup lang="ts">
/**
 * 弹幕旁听席（P-F）
 *
 * 「想认真看画面、又不想错过讨论」：整批弹幕搬出画面，在右列按时间顺序读。
 * 只读——没有输入框，也不往任何源站回写；列表直接吃 `danmakuComments`（渲染层那一份，
 * 已含 offset、已按 `merge` 去重），所以「画面里飘的」与「右列念的」不可能对不上号。
 *
 * 窗口化不是优化而是必需：一集抽稀后最多 `DANMAKU_MAX_PER_EPISODE`＝10000 条，整份进 DOM
 * 在验收机（API 32）上是白给的掉帧。设计稿 `.side__l{overflow:hidden}` 说的就是「列只放得下
 * 十来行、内容跟着时间走」——这里把它落成"以当前秒那条为锚取前后一小窗"，播到哪一秒窗跟到哪。
 */
import { computed, useTemplateRef, ref, watch, nextTick } from 'vue';

import type { DanmakuComment } from '@/types';
import { likeKey, type LikeBook } from '@/services/danmakuLikeService';
import { prefersReducedMotion } from '@/composables/useSpring';
import { formatClock } from '@/shared/time';

const props = defineProps<{
  comments: DanmakuComment[];
  /** 播放时钟（秒）：高亮行与窗口起点都跟着它走 */
  currentSec: number;
  /** 本集点赞表；键算法与画面内互动层同源（`likeKey`） */
  likes: LikeBook;
}>();

const emit = defineEmits<{
  (e: 'seek', sec: number): void;
  (e: 'copy', text: string): void;
  (e: 'like', comment: DanmakuComment): void;
  /** 「弹幕移回画面」 */
  (e: 'back'): void;
  (e: 'open-style'): void;
  (e: 'open-settings'): void;
}>();

/** 锚点前的余量：往回看一眼刚过去的那几条，不至于整屏都是未来 */
const WINDOW_BEFORE = 4;
/** 一屏之内的行数上限（列宽只放得下十来行，多出来的是可滚的余量） */
const WINDOW_ROWS = 26;

const listEl = useTemplateRef<HTMLUListElement>('list');

/** 时间升序：源站不保证到达顺序，右列必须自己排（不动原数组，渲染层那份是引用） */
const ordered = computed(() =>
  [...props.comments].sort((a, b) => a.time - b.time),
);

/**
 * 二分找「最后一条已出场的弹幕」。
 *
 * 不用线性扫：`currentTime` 在纯 Web 引擎上是逐帧推进的，一万条每秒扫一遍纯属白给。
 * 这一秒没有新弹幕时锚点仍是上一条——右列总得有个「现在说到这儿了」的基准。
 */
const cursor = computed(() => {
  const list = ordered.value;
  let lo = 0;
  let hi = list.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((list[mid] as DanmakuComment).time <= props.currentSec) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
});

const windowStart = computed(() => {
  const c = cursor.value;
  if (c < 0) return 0;
  return Math.max(
    0,
    Math.min(c - WINDOW_BEFORE, ordered.value.length - WINDOW_ROWS),
  );
});

/** 带原索引的窗口行：`time` 会重复，键只能用序号 */
const rows = computed(() => {
  const start = windowStart.value;
  return ordered.value
    .slice(start, start + WINDOW_ROWS)
    .map((comment, i) => ({ comment, index: start + i }));
});

/** 「关闭」只压当前这一条：换到下一条重新给一次操作组，不然按过一次就再也出不来 */
const actionsHidden = ref(false);

function likedOf(comment: DanmakuComment): boolean {
  return (props.likes[likeKey(comment)] ?? 0) > 0;
}

function likeCountOf(comment: DanmakuComment): number {
  return props.likes[likeKey(comment)] ?? 0;
}

/** 点非锚点行＝跳到那个时间点；点锚点行＝把刚关掉的操作组再唤回来 */
function onRowTap(index: number): void {
  if (index === cursor.value) {
    actionsHidden.value = !actionsHidden.value;
    return;
  }
  const comment = ordered.value[index];
  if (comment) emit('seek', comment.time);
}

/** 高亮行换人就把窗口带回可视区；平滑滚动只在该档位允许时用 */
watch(
  [cursor, windowStart],
  async () => {
    actionsHidden.value = false;
    await nextTick();
    const box = listEl.value;
    // v-for 里的字符串 ref 会收成数组，取锚点行直接查
    const row = box?.querySelector<HTMLElement>('.is-hi') ?? null;
    if (box === null || row === null) return;
    const top = row.offsetTop - box.clientHeight * 0.34;
    box.scrollTo({
      top: Math.max(0, top),
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    });
  },
  { immediate: true },
);
</script>

<template>
  <aside class="pl-side" aria-label="当前弹幕" data-test="danmaku-sidecar">
    <p class="pl-side__h">旁听席<b class="pl-side__n">{{ comments.length }}</b></p>

    <ul ref="list" class="pl-side__l">
      <li
        v-for="row in rows"
        :key="row.index"
        :class="{ 'pl-side__i': true, 'is-hi': row.index === cursor }"
      >
        <button
          class="pl-side__t"
          type="button"
          :aria-label="`跳到 ${formatClock(row.comment.time)}：${row.comment.text}`"
          @click="onRowTap(row.index)"
        >
          <span class="pl-side__x">{{ row.comment.text }}</span
          ><span class="pl-side__m num">{{ formatClock(row.comment.time) }}</span>
        </button>
        <div
          v-if="row.index === cursor && !actionsHidden"
          class="pl-side__a"
          role="group"
          aria-label="弹幕操作"
        >
          <button
            class="pl-side__ab pl-side__ab--like"
            :class="{ 'is-on': likedOf(row.comment) }"
            type="button"
            :aria-pressed="likedOf(row.comment)"
            aria-label="点赞这条弹幕"
            @click="emit('like', row.comment)"
          >
            <svg class="pl-side__svg" viewBox="0 0 20 20" aria-hidden="true">
              <path
                d="M10 17.2 8.6 15.9C4.2 11.8 1.6 9.4 1.6 6.5 1.6 4.1 3.5 2.2 5.9 2.2c1.4 0 2.7.6 3.5 1.7.8-1.1 2.1-1.7 3.5-1.7 2.4 0 4.3 1.9 4.3 4.3 0 2.9-2.6 5.3-7 9.4L10 17.2Z"
                :fill="likedOf(row.comment) ? 'currentColor' : 'none'"
                stroke="currentColor"
                stroke-width="1.4"
              />
            </svg>
            <span :key="likeCountOf(row.comment)" class="pl-side__mn num">{{
              likeCountOf(row.comment)
            }}</span>
          </button>
          <button class="pl-side__ab" type="button" @click="emit('copy', row.comment.text)">
            复制
          </button>
          <button class="pl-side__ab" type="button" @click="emit('seek', row.comment.time)">
            定位 <span class="pl-side__mn num">{{ formatClock(row.comment.time) }}</span>
          </button>
          <button
            class="pl-side__ab pl-side__ab--x"
            type="button"
            aria-label="关闭"
            @click="actionsHidden = true"
          >
            ✕
          </button>
        </div>
      </li>
    </ul>

    <div class="pl-side__f">
      <button class="pl-side__fx" type="button" @click="emit('back')">弹幕移回画面</button>
      <button
        class="pl-side__fx pl-side__fx--n"
        type="button"
        title="实时样式侧栏：加粗/描边/智能配色/密度/过滤顶底/点击互动"
        @click="emit('open-style')"
      >
        样式
      </button>
      <button
        class="pl-side__fx pl-side__fx--n"
        type="button"
        title="弹幕设置：导入 XML、重新匹配、忽略年份重试、聚合服务地址、弹弹play 凭据"
        @click="emit('open-settings')"
      >
        设置
      </button>
    </div>
  </aside>
</template>

<style scoped>
/* 外壳定位、宽度、让位与进出场位移都在 `player-chrome.css` 的 P-F 段（与 `.pl-drawer` 同一处分层），
   这里只管列内的三行内容：抬头 / 时间列 / 底部三键。 */
.pl-side__h {
  display: flex;
  align-items: baseline;
  gap: var(--s2);
  font: var(--t-13);
  color: var(--tx-1);
}

.pl-side__n {
  font: var(--t-13n);
  color: var(--brand-strong);
}

.pl-side__l {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 0.34em;
  min-height: 0;
  overflow: hidden auto;
  -webkit-overflow-scrolling: touch;
  overscroll-behavior: contain;
  list-style: none;
}

.pl-side__i {
  flex: 0 0 auto;
}

.pl-side__i.is-hi .pl-side__t {
  box-shadow: inset 0 0 0 1px var(--brand-line);
  color: var(--brand-strong);
}

/* 行本身就是一枚可点按钮（跳时间点）：热区即行本身，不再另撑伪元素，
   否则在滚动列表里会与邻行抢命中 */
.pl-side__t {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 0.5em;
  width: 100%;
  padding: 0.44em 0.6em;
  border-radius: var(--r-sm);
  font: var(--t-12);
  line-height: var(--line-height-14);
  text-align: left;
  color: var(--tx-2);
  background: var(--ov-hair);
  transition: var(--transition-color);
}

.pl-side__t:active {
  background: var(--ov-press);
}

.pl-side__x {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pl-side__m {
  flex: none;
  font: var(--t-12n);
  color: var(--tx-3);
}

.pl-side__a {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.3em;
  width: 100%;
  margin-top: 0.3em;
  padding: 0.26em 0.3em;
  border-radius: var(--r-pill);
  background: var(--bg-elevated);
  box-shadow: inset 0 0 0 1px var(--ov-line);
}

.pl-side__ab {
  display: inline-flex;
  align-items: center;
  gap: 0.26em;
  padding: 0.34em 0.5em;
  min-height: 28px;
  border-radius: var(--r-pill);
  font: var(--font-weight-medium) var(--font-size-12) / 1 var(--ff);
  color: var(--tx-2);
  background: var(--ov-hair);
}

.pl-side__ab.is-on {
  color: var(--danger);
}

.pl-side__svg {
  width: 0.95em;
  height: 0.95em;
}

.pl-side__mn {
  font-size: 0.72em;
  color: var(--tx-3);
}

.pl-side__f {
  display: flex;
  gap: 0.35em;
}

.pl-side__fx {
  flex: 1 1 auto;
  min-height: 2.6em;
  border-radius: var(--r-md);
  font: var(--font-weight-medium) var(--font-size-12) / 1 var(--ff);
  color: var(--tx-1);
  background: var(--ov-line);
}

.pl-side__fx--n {
  flex: 0 0 auto;
  padding: 0 0.7em;
  color: var(--tx-2);
  background: var(--ov-hair);
}
</style>
