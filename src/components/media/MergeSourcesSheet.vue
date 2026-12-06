<script setup lang="ts">
/**
 * 手动合并 / 拆分弹层（B9①，详情页「更多操作」入口）
 *
 * 纯视图：不碰服务、不写 kv，动作全以事件抛给父级（与 `SourceSwitchSheet` 同一分工）。
 *
 * 两类入口语义不同，分开列：
 * - **并入别处**（候选列表 / 手输片名）→ 写一条 `from → into` 边；
 * - **拆出这一写法** / **取消整组合并** → 删边。前者只让当前作品回到独立成组，
 *   后者拆开整个等价类——用户看到的是「这一组」，只删自己那条边会出现
 *   「点了取消，其它写法还并过来」的错觉。
 *
 * 目标分 `root` 与 `label` 两个字段，因为归组认的是源侧原名洗出来的根，而卡片可能显示
 * 的是自定义片名（overlay 在归组**之后**投影）：拿 label 去写边会指向一个没有任何条目
 * 匹配得上的根，合并静默不生效。提示用 label，落库用 root。
 *
 * 候选来自当前搜索结果分组，所以「搜到两张卡 → 并成一张」这条主路径不需要联网；
 * 从历史/收藏进来的（没有搜索结果）时列表为空，靠「按片名合并」兜底，文案里也这么写。
 *
 * #88 补的第三类行（`sameRootSiblings`）与上面两类都不同：它**没有动作**，只是把「同根但被季/年
 * 分层拆开的卡片」显式说明掉。合并发生在根层（`media.merge.<root>`），根相同就没有边可写，
 * 而卡片是季/年层的产物——所以那种写法既不能进候选（点了只给提示不变化），也不能不提
 * （卡就在眼前，弹层里查不到用户只会去手输，撞同一个坑）。
 */
import { computed, ref, watch } from 'vue';

import BottomSheet from '@/components/common/BottomSheet.vue';

/** 一次「并入」动作的目标 */
interface MergeTarget {
  /** 落合并边用的写法：组内**未投影**的原名 */
  root: string;
  /** 卡片上给用户看的名字 */
  label: string;
  year: number | null;
  /** 该组已有多少条目（来源数）——排在前面，用户通常要并到内容更全的那张卡 */
  itemCount: number;
}

const props = defineProps<{
  modelValue: boolean;
  /** 当前作品片名（投影后的显示名），用于手输区说明「你在改哪一部」 */
  currentTitle: string;
  candidates: MergeTarget[];
  /**
   * #88：同一部作品、只是被季/年分层切成另一张卡的写法。
   *
   * 它们**不能**进 `candidates`（根层已同，写边会被 `merge` 拒掉），但也不能不提——用户看得见那些卡，
   * 弹层里查不到就会去手输，正撞进「给了提示、什么都没变」那个坑。这里只读展示，不给按钮。
   */
  sameRootSiblings: Array<{ label: string; year: number | null }>;
  /** 已并进这部作品的其它写法（根标题口径） */
  members: string[];
  /** 这部作品自己被并进了谁（null 表示没并过） */
  foldedInto: string | null;
  busy?: boolean;
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void;
  (e: 'merge', target: MergeTarget): void;
  (e: 'split', root: string): void;
  (e: 'unsplit'): void;
  (e: 'split-class'): void;
}>();

const manualTitle = ref('');
const showManual = ref(false);

// 打开时重置手输区，避免上一次的输入变成下一次的合并目标
watch(
  () => props.modelValue,
  (open) => {
    if (!open) return;
    manualTitle.value = '';
    showManual.value = false;
  },
);

const sortedCandidates = computed(() =>
  [...props.candidates].sort(
    (a, b) => b.itemCount - a.itemCount || a.label.localeCompare(b.label, 'zh-CN'),
  ),
);

function submitManual(): void {
  const title = manualTitle.value.trim();
  if (!title) return;
  // 手输没有「组」可参照，label 与 root 同值；服务侧会再洗一次根标题
  emit('merge', { root: title, label: title, year: null, itemCount: 0 });
  manualTitle.value = '';
  showManual.value = false;
}
</script>

<template>
  <BottomSheet :model-value="modelValue" title="合并作品" @update:model-value="emit('update:modelValue', $event)">
    <div class="merge-block">
      <p class="merge-hint">合并只改「算不算同一部」，不删任何源的条目，随时可以拆回去。</p>
      <!-- #88：手输目标时需要知道"起点"是哪一部——旧写法把当前片名放在 placeholder 的"例如"位置，
           等于举了个必然不生效的目标当示例（填自己的片名 → 根层相同 → `merge` 拒写边） -->
      <p class="merge-hint">当前作品：{{ currentTitle }}</p>

      <div v-if="foldedInto" class="merge-block">
        <h3 class="merge-block__title">已并入</h3>
        <div class="merge-row">
          <span class="merge-row__name">{{ foldedInto }}</span>
          <button class="btn btn--secondary btn--sm" type="button" :disabled="busy" @click="emit('unsplit')">
            拆回独立
          </button>
        </div>
      </div>

      <div v-if="members.length" class="merge-block">
        <h3 class="merge-block__title">并进来的写法</h3>
        <div v-for="member in members" :key="member" class="merge-row">
          <span class="merge-row__name">{{ member }}</span>
          <button class="btn btn--secondary btn--sm" type="button" :disabled="busy" @click="emit('split', member)">
            拆出
          </button>
        </div>
        <button class="btn btn--ghost btn--sm merge-block__wide" type="button" :disabled="busy" @click="emit('split-class')">
          取消整组合并
        </button>
      </div>

      <div v-if="sameRootSiblings.length" class="merge-block">
        <h3 class="merge-block__title">同一部作品的其它卡片</h3>
        <div v-for="sib in sameRootSiblings" :key="`${sib.label}:${sib.year ?? 'na'}`" class="merge-row">
          <span class="merge-row__name">
            {{ sib.label }}
            <span class="merge-row__meta">{{ sib.year ?? '未知年' }}</span>
          </span>
          <span class="merge-row__tag">已算同一作品</span>
        </div>
        <p class="merge-hint">这些卡片已经是同一部作品，只是按年份/季度分层各占一张。这层分组是刻意的（不同季是不同内容），合并改不了它。</p>
      </div>

      <div class="merge-block">
        <h3 class="merge-block__title">并入到</h3>
        <template v-if="sortedCandidates.length">
          <div v-for="cand in sortedCandidates" :key="`${cand.root}:${cand.year ?? 'na'}`" class="merge-row">
            <span class="merge-row__name">
              {{ cand.label }}
              <span class="merge-row__meta">{{ cand.year ?? '未知年' }} · {{ cand.itemCount }} 条来源</span>
            </span>
            <button class="btn btn--primary btn--sm" type="button" :disabled="busy" @click="emit('merge', cand)">
              并入
            </button>
          </div>
        </template>
        <p v-else class="merge-hint">当前结果里没有其它作品可并，可以先搜一次，或直接按片名合并。</p>

        <button v-if="!showManual" class="btn btn--secondary btn--sm merge-block__wide" type="button" @click="showManual = true">
          按片名合并…
        </button>
        <div v-else class="merge-manual">
          <input
            v-model="manualTitle"
            class="merge-manual__input"
            type="text"
            placeholder="另一部作品的片名"
            aria-label="目标作品片名"
            @keyup.enter="submitManual"
          />
          <button class="btn btn--primary btn--sm" type="button" :disabled="busy || !manualTitle.trim()" @click="submitManual">
            并入
          </button>
        </div>
      </div>
    </div>
  </BottomSheet>
</template>

<style scoped>
.merge-block + .merge-block {
  margin-top: var(--space-5);
}

.merge-hint {
  margin: 0;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.merge-block__title {
  margin-bottom: var(--space-2);
  font: var(--text-label-strong);
  color: var(--color-text-secondary);
}

.merge-block__wide {
  width: 100%;
  margin-top: var(--space-2);
}

.merge-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  min-height: 44px;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-elevated);
}

.merge-row + .merge-row {
  margin-top: var(--space-2);
}

.merge-row__name {
  min-width: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  font: var(--text-label-strong);
  color: var(--color-text-primary);
}

.merge-row__meta {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

/* 只读行的右侧标记：与「并入 / 拆出」按钮同宽同位，但不接受点击 */
.merge-row__tag {
  flex: none;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.merge-manual {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-top: var(--space-3);
}

.merge-manual__input {
  flex: 1;
  min-width: 0;
  min-height: 44px;
  padding: 0 var(--space-3);
  border-radius: var(--radius-md);
  border: 1px solid var(--color-divider);
  background-color: var(--color-bg-elevated);
  color: var(--color-text-primary);
  font: var(--text-body);
}
</style>
