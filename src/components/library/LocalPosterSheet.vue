<script setup lang="ts">
/**
 * 换封面面板（MD-03 批次 C）
 *
 * 一个目录（= 一个作品行）里的图片摆成一排，用户点一张就是「这部作品用这张」。
 * 判定不在这层（投影按 `fileId` 命中当前行），这里只做三件事：读候选、写指定、
 * 收起时请投影重算一次——否则卡片上还是推断挑中的那张。
 *
 * 四条界面纪律：
 *
 * 1. **只列可用的图**。取不到的那张（文件缺失 / 需补充授权）点了就得到一张永远加载不出来
 *    的封面，比不给选更糟——界面已经答应了他。这类图不列进来，但**要说有几张**，
 *    否则用户会以为目录里压根没那些图。
 * 2. **「当前使用」按生效结果标，不按指定表标**。指定行可能落在一张现在取不到的图上，
 *    那时卡片用的仍是推断结果，面板不能还写着「正在用这张」。
 * 3. **换图与恢复自动都要等收起才落到卡片上**（整根折叠的代价），所以选完在面板里就说清
 *    「收起后生效」，不给一个「点了但什么都没变」的悬空反馈。
 * 4. **触顶要说**：候选读的是目录条目前若干张，没列出的图也可能更合适（口径同待确认面板）。
 */
import { computed, ref, watch } from 'vue';

import BottomSheet from '@/components/common/BottomSheet.vue';
import LoadingSpinner from '@/components/common/LoadingSpinner.vue';
import PosterImage from '@/components/common/PosterImage.vue';
import { useLocalPosterUrls } from '@/composables/useLocalPosters';
import { posterRefOf, type LocalPosterCandidate } from '@/services/localPosterResolver';
import { localPosterService, type LocalPosterChoices } from '@/services/localPosterService';
import { logger } from '@/shared/logger';
import { toErrorShape } from '@/shared/errors';
import type { LocalPosterTarget } from '@/types/libraryQuery';

const props = withDefaults(
  defineProps<{
    modelValue: boolean;
    /** 要给哪个根下的哪个目录换封面；`null` 时面板是空的（调用方不该在这种状态下打开它） */
    target: LocalPosterTarget | null;
    /** 归属目录的显示名，只在标题下念一句「哪个目录」；取不到就不念，不用 id 凑数 */
    rootName?: string | null;
  }>(),
  { rootName: null },
);

const emit = defineEmits<{
  (e: 'update:modelValue', v: boolean): void;
}>();

const choices = ref<LocalPosterChoices>({
  candidates: [],
  imageCount: 0,
  unusableCount: 0,
  truncated: false,
  currentFileId: null,
});
const loading = ref(false);
const saving = ref(false);
const notice = ref<string | null>(null);
/** 本轮会话里有没有写过指定——有，收起时才值得请一次整根重建 */
let dirty = false;

/** 缩略图走与列表同一份地址缓存：面板里看过的图，收起后卡片不该重新读一遍字节 */
const carriers = computed(() =>
  choices.value.candidates.map((candidate: LocalPosterCandidate) => ({
    candidate,
    poster: posterRefOf(candidate, 'dir-image'),
  })),
);
const localPosters = useLocalPosterUrls(carriers);

const currentName = computed(
  () =>
    choices.value.candidates.find((c) => c.fileId === choices.value.currentFileId)?.name ?? null,
);

async function load(): Promise<void> {
  if (!props.target) return;
  loading.value = true;
  try {
    choices.value = await localPosterService.listChoices(
      props.target.rootId,
      props.target.dirPath,
    );
  } finally {
    loading.value = false;
  }
}

async function pick(candidate: LocalPosterCandidate): Promise<void> {
  if (!props.target || saving.value) return;
  if (candidate.fileId === choices.value.currentFileId) return;
  saving.value = true;
  notice.value = null;
  try {
    const ok = await localPosterService.pick(props.target.rootId, props.target.dirPath, candidate.fileId);
    // 条目已经不在了（根被移除 / 下轮扫描前被清账）：指定钉不到任何文件上，照实说，不报「已选好」
    if (!ok) {
      notice.value = '这张图已经不在索引里了，指定没有保存';
      return;
    }
    dirty = true;
    notice.value = `已选「${candidate.name}」，收起面板后这部作品的封面就是它`;
    await load();
  } catch (e) {
    notice.value = '指定没有保存，可以再试一次';
    logger.warn('封面指定写入失败', { fileId: candidate.fileId, error: toErrorShape(e).message });
  } finally {
    saving.value = false;
  }
}

async function reset(): Promise<void> {
  if (!props.target || saving.value) return;
  saving.value = true;
  notice.value = null;
  try {
    await localPosterService.reset(props.target.rootId, props.target.dirPath);
    dirty = true;
    notice.value = '已恢复自动挑选，收起面板后卡片跟着变';
    await load();
  } catch (e) {
    notice.value = '恢复没有生效，可以再试一次';
    logger.warn('封面指定撤销失败', {
      rootId: props.target.rootId,
      dirPath: props.target.dirPath,
      error: toErrorShape(e).message,
    });
  } finally {
    saving.value = false;
  }
}

function close(): void {
  emit('update:modelValue', false);
}

watch(
  () => props.modelValue,
  (open) => {
    if (open) {
      choices.value = {
        candidates: [],
        imageCount: 0,
        unusableCount: 0,
        truncated: false,
        currentFileId: null,
      };
      notice.value = null;
      void load();
      return;
    }
    // 只在收起时请重建：换三张不该变成三次整根折叠（排队会合流，但没必要排三次）
    if (dirty && props.target) localPosterService.requestRefresh(props.target.rootId);
    dirty = false;
  },
);
</script>

<template>
  <BottomSheet
    :model-value="modelValue"
    :title="`换封面 · ${target?.title ?? '本地作品'}`"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <p class="ps-intro">
      {{
        rootName
          ? `这里列的是「${rootName}」下这个目录里的图片。挑一张后，这部作品就一直用它当封面。`
          : '这里列的是这个目录里的图片。挑一张后，这部作品就一直用它当封面。'
      }}
    </p>
    <p v-if="choices.truncated" class="ps-warn">图片较多，这里只列了前面一部分——没列出的也可能更合适。</p>
    <p v-if="choices.unusableCount > 0" class="ps-warn">
      另有 {{ choices.unusableCount }} 张现在取不到（文件缺失或需要补充授权），没有列进来。
    </p>

    <div v-if="loading" class="ps-loading" role="status">
      <LoadingSpinner :size="20" label="正在读取目录里的图片" />
      <span>正在读取…</span>
    </div>

    <template v-else>
      <p v-if="choices.currentFileId" class="ps-current">
        当前用的是你指定的那张：{{ currentName || '（这张图已不在候选里）' }}
      </p>
      <p v-else-if="choices.candidates.length > 0" class="ps-current ps-current--auto">
        当前用的是自动挑的那张，还没手动指定过。
      </p>

      <p v-if="notice" class="ps-notice" role="status">{{ notice }}</p>

      <p v-if="!loading && choices.candidates.length === 0" class="ps-empty">
        {{
          choices.imageCount > 0
            ? '这个目录里的图片现在都取不到，补充授权或把文件放回来以后再来挑。'
            : '这个目录里还没有图片。放一张 jpg / png 进来（或用「导入封面」），扫描完就能挑。'
        }}
      </p>

      <ul v-else class="ps-grid">
        <li v-for="row in carriers" :key="row.candidate.fileId" class="ps-cell">
          <button
            class="ps-pick"
            type="button"
            :aria-pressed="row.candidate.fileId === choices.currentFileId"
            :disabled="saving"
            :aria-label="`用 ${row.candidate.name} 作为封面`"
            @click="pick(row.candidate)"
          >
            <span class="ps-thumb">
              <PosterImage
                v-if="localPosters.posterUrlOf(row)"
                :src="localPosters.posterUrlOf(row)"
                :alt="row.candidate.name"
                :rounded="false"
                eager
              />
              <span v-else class="ps-thumb-mark">{{ localPosters.posterPending(row) ? '' : '—' }}</span>
            </span>
            <span class="ps-name">{{ row.candidate.name }}</span>
            <span
              v-if="row.candidate.fileId === choices.currentFileId"
              class="ps-tag ps-tag--ok"
            >
              当前使用
            </span>
          </button>
        </li>
      </ul>
    </template>

    <template #footer>
      <div class="ps-actions">
        <button
          v-if="choices.currentFileId"
          class="btn btn--ghost btn--md"
          type="button"
          :disabled="saving"
          @click="reset"
        >
          恢复自动挑选
        </button>
        <button class="btn btn--secondary btn--md ps-close" type="button" @click="close">关闭</button>
      </div>
    </template>
  </BottomSheet>
</template>

<style scoped>
.ps-intro {
  font: var(--text-caption);
  color: var(--color-text-secondary);
  line-height: var(--line-height-relaxed);
}

.ps-warn {
  margin-top: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-warning-soft);
  color: var(--color-warning);
  font: var(--text-caption);
}

.ps-loading {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-5) 0;
  color: var(--color-text-secondary);
  font: var(--text-caption);
}

.ps-current {
  margin-top: var(--space-3);
  font: var(--text-label);
  color: var(--color-brand-text);
  overflow-wrap: anywhere;
}

.ps-current--auto {
  color: var(--color-text-tertiary);
}

.ps-notice {
  margin-top: var(--space-2);
  font: var(--text-caption);
  color: var(--color-brand-text);
}

.ps-empty {
  margin-top: var(--space-4);
  font: var(--text-body);
  color: var(--color-text-secondary);
}

.ps-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(88px, 1fr));
  gap: var(--space-2);
  margin-top: var(--space-3);
}

.ps-cell {
  min-width: 0;
}

.ps-pick {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  width: 100%;
  padding: var(--space-1);
  border: 1px solid var(--border-default);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-surface);
  text-align: left;
}

.ps-pick[aria-pressed='true'] {
  border-color: var(--color-brand);
  box-shadow: 0 0 0 1px var(--color-brand) inset;
}

.ps-pick:active {
  background-color: var(--color-bg-elevated);
}

.ps-pick:focus-visible {
  outline: 2px solid var(--color-brand);
  outline-offset: 1px;
}

/* 与列表封面位同一比例（2:3），容器定高所以加载前后不跳版 */
.ps-thumb {
  position: relative;
  display: block;
  width: 100%;
  aspect-ratio: 2 / 3;
  overflow: hidden;
  border-radius: var(--radius-sm);
  background-color: var(--color-bg-elevated);
}

.ps-thumb-mark {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--color-text-disabled);
  font: var(--text-body-strong);
}

.ps-name {
  font: var(--text-caption);
  color: var(--color-text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ps-tag {
  align-self: flex-start;
  padding: 2px var(--space-2);
  border-radius: var(--radius-full);
  font: var(--text-caption);
}

.ps-tag--ok {
  background-color: var(--color-success-soft);
  color: var(--color-success);
}

.ps-actions {
  display: flex;
  gap: var(--space-2);
}

.ps-close {
  flex: 1;
}
</style>
