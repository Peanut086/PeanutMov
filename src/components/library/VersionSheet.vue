<script setup lang="ts">
/**
 * 本地作品的「选集 + 选版本」面板（PL-01 批次 D）
 *
 * 目录不是可播通道，这里把投影中的目录降维成「哪一集的哪一个文件」。分辨率/编码只认文件名里
 * 明写的标记，读不到就写「未知」；缺失与需授权的文件照实列出但不可选——把不可播的东西做成
 * 一个能点的按钮，用户点开只会撞一个报错的播放器。
 *
 * PL-03 批次 D 另加一枚容器判死角标（`capabilityBadgeOf`）：它只在服务层真读了头部字节并给出
 * `unplayable` 时出现，说的是「这台设备解不开这一层封装」，不是「这个文件有问题」。
 */
import { ref, watch } from 'vue';

import BottomSheet from '@/components/common/BottomSheet.vue';
import { formatBytes } from '@/components/common/format';
import { playbackLocatorService } from '@/services/playbackLocatorService';
import { capabilityBadgeOf } from '@/shared/sourceFailure';
import { formatClock } from '@/shared/time';
import { toErrorShape } from '@/shared/errors';
import type { WorkEpisodeVersions } from '@/types/playbackLocator';

const props = defineProps<{
  modelValue: boolean;
  workId: string | null;
  title: string;
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', value: boolean): void;
  (e: 'select', target: { workId: string; episodeKey: string; versionId: string }): void;
}>();

const rows = ref<WorkEpisodeVersions[]>([]);
const loading = ref(false);
const error = ref<string | null>(null);
const expanded = ref<string | null>(null);

function close(): void {
  emit('update:modelValue', false);
}

async function load(): Promise<void> {
  if (!props.workId) return;
  loading.value = true;
  error.value = null;
  try {
    rows.value = await playbackLocatorService.listWorkVersions(props.workId);
    // 单集单版本时没有必要再让用户多点一次——直接展开，省掉一层无效选择
    if (rows.value.length === 1) expanded.value = rows.value[0]!.episodeKey;
  } catch (e) {
    rows.value = [];
    error.value = toErrorShape(e).message;
  } finally {
    loading.value = false;
  }
}

watch(
  () => [props.modelValue, props.workId] as const,
  ([open, workId]) => {
    if (!open || !workId) return;
    expanded.value = null;
    void load();
  },
  { immediate: true },
);

function choose(episodeKey: string, versionId: string): void {
  if (!props.workId) return;
  emit('select', { workId: props.workId, episodeKey, versionId });
  close();
}
</script>

<template>
  <BottomSheet
    :model-value="modelValue"
    :title="`选择版本 · ${title}`"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="version-sheet">
      <p v-if="loading" class="version-sheet__hint">正在读取目录里的文件…</p>
      <p v-else-if="error" class="version-sheet__hint version-sheet__hint--error">{{ error }}</p>
      <p v-else-if="rows.length === 0" class="version-sheet__hint">这个目录里没有可播的视频文件。</p>

      <div v-for="row in rows" :key="row.episodeKey" class="version-sheet__episode">
        <button
          class="version-sheet__episode-head"
          type="button"
          :aria-expanded="expanded === row.episodeKey"
          @click="expanded = expanded === row.episodeKey ? null : row.episodeKey"
        >
          <span>{{ row.label }}</span>
          <span class="version-sheet__count">{{ row.versions.length }} 个文件</span>
        </button>

        <ul v-if="expanded === row.episodeKey" class="version-sheet__versions">
          <li v-for="version in row.versions" :key="version.versionId">
            <button
              class="version-sheet__version"
              type="button"
              :disabled="version.availability !== 'available'"
              :aria-label="`播放 ${version.label}`"
              @click="choose(row.episodeKey, version.versionId)"
            >
              <span class="version-sheet__name">{{ version.label }}</span>
              <span class="version-sheet__facts">
                <span>{{ version.resolution ?? '画质未知' }}</span>
                <span v-if="version.codec">{{ version.codec }}</span>
                <!-- MuMu 验收 D5：小于 1 MB 的文件此前整除成「0 MB」；统一走 formatBytes
                     （KB 档 + 一位小数），与下载列表的体积口径一致 -->
                <span v-if="version.size !== null">{{ formatBytes(version.size) }}</span>
                <span v-if="version.hasSidecar">含字幕</span>
                <span v-if="version.preferred" class="version-sheet__preferred">你上次选的</span>
                <!-- PL-03 批次 D / 决策 V1：只有嗅到头部字节并且判死才挂角标，未判定留空。
                     与下面「文件已缺失 / 需重新授权」不同，这一档**不禁用按钮**：缺失是确定性
                     IO 失败，点了只会报错；容器判死只有 8 个文件的嗅探预算且可能误判，让人点一次
                     拿到一句准确结论（起播前闸门，不创建引擎、不等元数据超时）比封死更诚实。 -->
                <span v-if="capabilityBadgeOf(version.capability)" class="version-sheet__bad">
                  {{ capabilityBadgeOf(version.capability) }}
                </span>
                <span v-if="version.availability === 'missing'" class="version-sheet__bad">文件已缺失</span>
                <span v-else-if="version.availability === 'permission_required'" class="version-sheet__bad">需重新授权</span>
                <!-- BK-02 批次 E：上面那两句只说了「文件不在」，这一格补后半句「位置还在」。
                     缺了它，用户会把「删了文件」读成「这集白看了」，从而不敢重扫或干脆重看 -->
                <span v-if="version.progressKept" class="version-sheet__kept">
                  进度还在 · 看到 {{ formatClock(version.progressKept.positionSec) }}
                </span>
              </span>
            </button>
          </li>
        </ul>
      </div>

      <button class="btn btn--secondary version-sheet__close" type="button" @click="close">关闭</button>
    </div>
  </BottomSheet>
</template>

<style scoped>
.version-sheet {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding-bottom: var(--space-2);
}
.version-sheet__hint {
  margin: 0;
  font: var(--text-body);
  color: var(--color-text-secondary);
}
.version-sheet__hint--error {
  color: var(--color-danger);
}
.version-sheet__episode {
  border: 1px solid var(--border-default);
  border-radius: var(--radius-lg);
  overflow: hidden;
}
.version-sheet__episode-head {
  display: flex;
  justify-content: space-between;
  gap: var(--space-2);
  width: 100%;
  padding: var(--space-3);
  border: 0;
  background: var(--color-bg-surface);
  color: var(--color-text-primary);
  font: var(--text-body-strong);
  text-align: left;
  cursor: pointer;
}
.version-sheet__count {
  flex: none;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}
.version-sheet__versions {
  margin: 0;
  padding: 0;
  list-style: none;
  border-top: 1px solid var(--border-default);
}
.version-sheet__version {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  width: 100%;
  padding: var(--space-3);
  border: 0;
  border-bottom: 1px solid var(--border-default);
  background: var(--color-bg-base);
  color: var(--color-text-primary);
  text-align: left;
  cursor: pointer;
}
.version-sheet__version:last-child {
  border-bottom: 0;
}
.version-sheet__version:disabled {
  cursor: not-allowed;
  opacity: 0.6;
}
.version-sheet__name {
  font: var(--text-body);
  overflow-wrap: anywhere;
}
.version-sheet__facts {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  font: var(--text-caption);
  color: var(--color-text-secondary);
}
.version-sheet__preferred {
  color: var(--color-accent);
}
.version-sheet__bad {
  color: var(--color-danger);
}
.version-sheet__kept {
  color: var(--color-warning);
}
.version-sheet__close {
  align-self: flex-end;
}
</style>
