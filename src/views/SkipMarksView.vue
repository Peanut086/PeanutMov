<script setup lang="ts">
/**
 * 片头 / 片尾标记管理页（B-06 / P2-P3）
 *
 * 这一页存在的理由：投影与校准都是「看不见的手」，看不见就会不信任。所以每一条都要能回答
 * 「这个数是哪来的、有多可信、我能不能清掉重来」，四态徽标就是为这个：
 * - 已标：这条就是用户在这一版上亲手标的（锁定过）；
 * - 复用：整季通用锚 / 老数据搬来的，别的集靠它投影；
 * - 待确认：未锁定的（校准写进来的、或迁移来没核对过的），跳得不准就来这儿改；
 * - 冲突：同一份素材的校准行与人工记录对不上（差 ≥5s），以人工为准但摆出来给人看。
 *
 * 批量口径：删除只删人工记录（机器那层删了会自己长回来）；「重算整季」反过来只清机器那层，
 * 人工记录一条不动。两种操作都是可逆的（重算 = 再推一遍），所以不给二次确认之外的阻拦。
 */
import { computed, onMounted, ref } from 'vue';

import {
  clearBias,
  listBias,
  MIN_BIAS_SAMPLES,
  type SkipBiasEntry,
} from '@/services/skipBias';
import {
  deleteCalibrations,
  listCalibrations,
} from '@/services/skipCalibration';
import { recalibrateShow } from '@/services/skipRecalibrate';
import { skipMarkService } from '@/services/skipMarkService';
import { EPISODE_ANY, skipTierOf } from '@/services/skipProjection';
import { exportOwnJson, importerLabels, planImport } from '@/services/skipInterop';
import { useToast } from '@/composables/useToast';
import { useUiStore } from '@/stores/uiStore';
import { toErrorShape } from '@/shared/errors';
import { isNative } from '@/shared/platform';
import { formatRelativeTime } from '@/shared/time';
import type { SkipCalibration, SkipMarkRecord } from '@/types';

import AppHeader from '@/components/layout/AppHeader.vue';
import BottomSheet from '@/components/common/BottomSheet.vue';
import EmptyState from '@/components/common/EmptyState.vue';
import LoadingSpinner from '@/components/common/LoadingSpinner.vue';

const toast = useToast();
const ui = useUiStore();

/** 校准行与人工记录差这么多秒才算「冲突」：几秒的抖动是匹配误差，不是两台车走两条路 */
const CONFLICT_TOLERANCE_SEC = 5;

const loading = ref(true);
const records = ref<SkipMarkRecord[]>([]);
const calibrations = ref<SkipCalibration[]>([]);
const biasEntries = ref<SkipBiasEntry[]>([]);
const selected = ref<Set<string>>(new Set());
const busy = ref(false);
const importOpen = ref(false);
const importText = ref('');

async function reload(): Promise<void> {
  loading.value = true;
  try {
    const [rows, cals, biases] = await Promise.all([
      skipMarkService.listRecords(),
      listCalibrations(),
      listBias(),
    ]);
    records.value = rows;
    calibrations.value = cals;
    biasEntries.value = biases;
    const alive = new Set(rows.map((row) => row.id));
    selected.value = new Set([...selected.value].filter((id) => alive.has(id)));
  } catch (e) {
    toast.error(`读取标记失败：${toErrorShape(e).message}`);
  } finally {
    loading.value = false;
  }
}

onMounted(reload);

/** `s:root#season` / `x:root` / `m:mediaId` → 人话标题 */
function showLabelOf(showKey: string): string {
  if (showKey.startsWith('s:')) {
    const body = showKey.slice(2);
    const split = body.lastIndexOf('#');
    const root = split > 0 ? body.slice(0, split) : body;
    const season = split > 0 ? Number(body.slice(split + 1)) : 0;
    return season > 0 ? `${root} 第${season}季` : root || '未知作品';
  }
  if (showKey.startsWith('x:')) return `${showKey.slice(2) || '未知作品'}（跨季打包）`;
  if (showKey.startsWith('m:')) return '未识别标题的条目';
  return showKey;
}

type MarkState = 'marked' | 'shared' | 'pending' | 'conflict';

const STATE_LABEL: Record<MarkState, string> = {
  marked: '已标',
  shared: '复用',
  pending: '待确认',
  conflict: '冲突',
};

function stateOf(record: SkipMarkRecord): MarkState {
  const rows = calibrations.value.filter(
    (row) => row.showKey === record.showKey && row.digest === record.originDigest,
  );
  const clashes = rows.some((row) =>
    (['introEndSec', 'creditsStartSec'] as const).some((side) => {
      const mine = record[side];
      return mine !== null && row[side] !== null && Math.abs(mine - row[side]!) >= CONFLICT_TOLERANCE_SEC;
    }),
  );
  if (clashes) return 'conflict';
  if (!record.verified) return 'pending';
  if (record.episodeNumber === EPISODE_ANY || record.source === 'kv_legacy') return 'shared';
  return 'marked';
}

interface ShowGroup {
  showKey: string;
  label: string;
  rows: SkipMarkRecord[];
  /** 这一季靠机器校准回来的版本数 */
  calibrated: number;
  /** 这一季学到的线路偏置条数 */
  biased: number;
}

const groups = computed<ShowGroup[]>(() => {
  const byShow = new Map<string, SkipMarkRecord[]>();
  for (const row of records.value) {
    const list = byShow.get(row.showKey) ?? [];
    list.push(row);
    byShow.set(row.showKey, list);
  }
  return [...byShow.entries()]
    .map(([showKey, rows]) => ({
      showKey,
      label: showLabelOf(showKey),
      rows: rows.sort((a, b) => a.episodeNumber - b.episodeNumber || b.updatedAt - a.updatedAt),
      calibrated: calibrations.value.filter((row) => row.showKey === showKey).length,
      biased: biasEntries.value.filter((entry) => entry.showKey === showKey).length,
    }))
    .sort((a, b) => b.rows[0]!.updatedAt - a.rows[0]!.updatedAt);
});

const totalCount = computed(() => records.value.length);
const selectedRecords = computed(() =>
  records.value.filter((row) => selected.value.has(row.id)),
);

function toggle(id: string): void {
  const next = new Set(selected.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  selected.value = next;
}

function toggleGroup(group: ShowGroup): void {
  const next = new Set(selected.value);
  const ids = group.rows.map((row) => row.id);
  const allOn = ids.every((id) => next.has(id));
  for (const id of ids) {
    if (allOn) next.delete(id);
    else next.add(id);
  }
  selected.value = next;
}

function episodeLabel(record: SkipMarkRecord): string {
  return record.episodeNumber === EPISODE_ANY ? '整季通用' : `第 ${record.episodeNumber} 集`;
}

function secLabel(value: number | null): string {
  return value === null ? '—' : `${value}s`;
}

/** 一条记录还差什么：把「为什么这条没自动跳」写在行上，省掉一轮猜 */
function hintOf(record: SkipMarkRecord): string {
  const bits: string[] = [];
  if (!record.refDurationSec) bits.push('无分母（只按绝对秒沿用）');
  if (record.source === 'frame_match') bits.push('画面比对得出');
  if (record.originDigest) bits.push('绑定已下载版本');
  if (record.originLine) bits.push(`线路经验 · ${record.originLine.split('|').pop()}`);
  if (record.episodeNumber !== EPISODE_ANY) {
    const tier = skipTierOf(record.verified ? 1 : 0.55);
    if (tier === 'suspect') bits.push('可信度低');
  }
  return bits.join(' · ');
}

async function removeSelected(): Promise<void> {
  const rows = selectedRecords.value;
  if (!rows.length) return;
  const ok = await ui.confirm({
    title: `删除 ${rows.length} 条标记？`,
    message: '删除后这些季集要重新标（同作品的机器校准不受影响，起播或下次下载会再推一遍）。',
    confirmText: '删除',
    danger: true,
  });
  if (!ok) return;
  busy.value = true;
  try {
    const n = await skipMarkService.deleteRecords(rows);
    toast.success(`已删除 ${n} 条标记`);
    selected.value = new Set();
    await reload();
  } catch (e) {
    toast.error(toErrorShape(e).message);
  } finally {
    busy.value = false;
  }
}

async function recalibrate(group: ShowGroup): Promise<void> {
  busy.value = true;
  try {
    // 先清旧的再排队：反过来做会让刚算出的行被清掉，白解一轮码
    const purged = await skipMarkService.resetDerivedMarks(group.showKey);
    const queued = await recalibrateShow(group.showKey);
    toast.success(
      queued > 0
        ? `已清 ${purged} 条旧校准，排队重算 ${queued} 个版本`
        : `已清 ${purged} 条旧校准；本机没有可比对的旧版本，等下次下载或多版本共存时自动算`,
    );
    await reload();
  } catch (e) {
    toast.error(toErrorShape(e).message);
  } finally {
    busy.value = false;
  }
}

async function dropBias(showKey?: string): Promise<void> {
  const ok = await ui.confirm({
    title: showKey ? '清除这一季的线路偏置？' : '清除全部线路偏置？',
    message: '只删「这条线路学出来的平移量」，人工标记不受影响；之后要重新攒样本才会再生效。',
    confirmText: '清除',
  });
  if (!ok) return;
  try {
    const n = await clearBias(showKey);
    skipMarkService.resetCache();
    toast.success(`已清除 ${n} 条线路偏置`);
    await reload();
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

async function dropCalibration(row: SkipCalibration): Promise<void> {
  try {
    await deleteCalibrations([row.digest]);
    await skipMarkService.invalidateCalibration(row.digest);
    toast.success('已删除该版本的校准结果');
    await reload();
  } catch (e) {
    toast.error(toErrorShape(e).message);
  }
}

/** 把文本交出去：原生用分享面板，取消或失败退到剪贴板；非原生直接复制 */
async function handOff(text: string, title: string): Promise<void> {
  if (isNative()) {
    try {
      const { Share } = await import('@capacitor/share');
      await Share.share({ title, text, dialogTitle: title });
      toast.success('已打开分享面板');
      return;
    } catch {
      // 在分享面板按「取消」不算故障：至少让用户拿到可粘贴的文本
    }
  }
  try {
    await navigator.clipboard.writeText(text);
    toast.success('已复制到剪贴板');
  } catch {
    toast.error('分享与复制都不可用');
  }
}

function exportScope(rows: SkipMarkRecord[], title: string): void {
  if (!rows.length) {
    toast.info('没有可导出的标记');
    return;
  }
  void handOff(exportOwnJson(rows), title);
}

async function runImport(): Promise<void> {
  const text = importText.value.trim();
  if (!text) {
    toast.info('先粘贴或选择要导入的文件');
    return;
  }
  busy.value = true;
  try {
    const plan = planImport(text, records.value);
    if (plan.format === 'unknown') {
      toast.error(`无法识别格式（支持：${importerLabels().map((item) => item.label).join('、')}）`);
      return;
    }
    if (!plan.records.length) {
      toast.info(
        plan.conflicts
          ? `读到了标记，但 ${plan.conflicts} 条与本地人工记录撞键，按本地为准没导入`
          : '没解析出可用的标记',
      );
      return;
    }
    const saved = await skipMarkService.importRecords(plan.records);
    skipMarkService.resetCache();
    importOpen.value = false;
    importText.value = '';
    await reload();
    const tail = [
      plan.conflicts ? `${plan.conflicts} 条按本地为准跳过` : '',
      plan.skipped ? `${plan.skipped} 条无法归属` : '',
    ]
      .filter(Boolean)
      .join('，');
    toast.success(`已导入 ${saved} 条标记${tail ? `（${tail}）` : ''}`);
  } catch (e) {
    toast.error(`导入失败：${toErrorShape(e).message}`);
  } finally {
    busy.value = false;
  }
}

const fileInput = ref<HTMLInputElement | null>(null);

async function onPickFile(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  try {
    importText.value = await file.text();
    toast.success(`已读取 ${file.name}`);
  } catch {
    toast.error('读取文件失败');
  }
}

function biasActive(entry: SkipBiasEntry): boolean {
  return Math.max(entry.samples.intro.length, entry.samples.credits.length) >= MIN_BIAS_SAMPLES;
}

function lineLabel(lineKey: string): string {
  const parts = lineKey.split('|');
  return parts[parts.length - 1] || lineKey;
}

function digestLabel(digest: string): string {
  return digest.replace(/^sha256:/, '').slice(0, 10);
}
</script>

<template>
  <div class="skip-marks">
    <AppHeader title="片头 / 片尾标记" back>
      <template #actions>
        <button class="skip-marks__head-btn" type="button" @click="importOpen = true">导入</button>
      </template>
    </AppHeader>

    <div v-if="loading" class="skip-marks__loading">
      <LoadingSpinner :size="24" />
      <span>加载中…</span>
    </div>

    <EmptyState
      v-else-if="!totalCount"
      variant="aperture"
      title="还没有片头/片尾标记"
      description="在播放页的控制条里停在片头最后一帧点「此刻」，整季各版本就会自动沿用；标完再回来看这一页。"
    />

    <template v-else>
      <div class="skip-marks__summary">
        <span>{{ totalCount }} 条标记 · {{ groups.length }} 部作品</span>
        <span v-if="calibrations.length">校准 {{ calibrations.length }} 个版本</span>
        <span v-if="biasEntries.length">线路经验 {{ biasEntries.length }} 条</span>
      </div>

      <div v-if="selected.size" class="skip-marks__batch">
        <span>已选 {{ selected.size }} 条</span>
        <div class="skip-marks__batch-actions">
          <button class="btn btn--ghost btn--sm" type="button" @click="exportScope(selectedRecords, 'PeanutMov 片头片尾标记')">
            导出所选
          </button>
          <button class="btn btn--danger btn--sm" type="button" :disabled="busy" @click="removeSelected">
            删除
          </button>
          <button class="btn btn--ghost btn--sm" type="button" @click="selected = new Set()">
            取消
          </button>
        </div>
      </div>

      <article v-for="group in groups" :key="group.showKey" class="skip-marks__group card">
        <header class="skip-marks__group-head">
          <div class="skip-marks__group-title">
            <span class="skip-marks__show">{{ group.label }}</span>
            <span class="skip-marks__group-meta">
              {{ group.rows.length }} 条<template v-if="group.calibrated"> · 校准 {{ group.calibrated }}</template
              ><template v-if="group.biased"> · 线路 {{ group.biased }}</template>
            </span>
          </div>
          <button
            class="skip-marks__check"
            :class="{ 'skip-marks__check--on': group.rows.every((r) => selected.has(r.id)) }"
            type="button"
            :aria-label="`全选 ${group.label}`"
            @click="toggleGroup(group)"
          >
            全选
          </button>
        </header>

        <ul class="skip-marks__rows">
          <li v-for="row in group.rows" :key="row.id" class="skip-marks__row">
            <button
              class="skip-marks__check"
              :class="{ 'skip-marks__check--on': selected.has(row.id) }"
              type="button"
              :aria-label="`选中 ${episodeLabel(row)}`"
              @click="toggle(row.id)"
            >
              {{ selected.has(row.id) ? '✓' : '' }}
            </button>
            <div class="skip-marks__info">
              <div class="skip-marks__line">
                <span class="skip-marks__episode">{{ episodeLabel(row) }}</span>
                <span class="skip-marks__badge" :data-state="stateOf(row)">{{ STATE_LABEL[stateOf(row)] }}</span>
              </div>
              <div class="skip-marks__secs">
                片头 {{ secLabel(row.introEndSec) }} · 片尾 {{ secLabel(row.creditsStartSec) }}
                <span v-if="row.refDurationSec" class="skip-marks__dim">/ {{ row.refDurationSec }}s</span>
              </div>
              <p v-if="hintOf(row)" class="skip-marks__hint">{{ hintOf(row) }}</p>
            </div>
            <div class="skip-marks__side">
              <button class="skip-marks__link" type="button" @click="exportScope([row], 'PeanutMov 片头片尾标记')">
                导出
              </button>
            </div>
          </li>
        </ul>

        <footer class="skip-marks__group-foot">
          <button class="btn btn--secondary btn--sm" type="button" :disabled="busy" @click="recalibrate(group)">
            重算整季
          </button>
          <button
            v-if="group.biased"
            class="btn btn--ghost btn--sm"
            type="button"
            @click="dropBias(group.showKey)"
          >
            清线路经验
          </button>
          <button class="btn btn--ghost btn--sm" type="button" @click="exportScope(group.rows, group.label)">
            导出本作
          </button>
        </footer>
      </article>

      <section v-if="biasEntries.length" class="skip-marks__panel card">
        <h3 class="skip-marks__panel-title">线路系统性偏移</h3>
        <p class="skip-marks__panel-desc">
          同一作品同一条线路上反复被人工挪出来的差值（取中位数）。样本不足 {{ MIN_BIAS_SAMPLES }} 条时只攒不用。
        </p>
        <ul class="skip-marks__rows">
          <li v-for="entry in biasEntries" :key="entry.key" class="skip-marks__row">
            <div class="skip-marks__info">
              <div class="skip-marks__line">
                <span class="skip-marks__episode">{{ showLabelOf(entry.showKey) }}</span>
                <span class="skip-marks__badge" :data-state="biasActive(entry) ? 'marked' : 'pending'">
                  {{ biasActive(entry) ? '已生效' : '攒样本中' }}
                </span>
              </div>
              <div class="skip-marks__secs">
                {{ lineLabel(entry.lineKey) }} · 片头 {{ entry.intro > 0 ? '+' : '' }}{{ entry.intro }}s /
                片尾 {{ entry.credits > 0 ? '+' : '' }}{{ entry.credits }}s
              </div>
              <p class="skip-marks__hint">
                样本 片头 {{ entry.samples.intro.length }} 条 · 片尾 {{ entry.samples.credits.length }} 条
              </p>
            </div>
          </li>
        </ul>
        <footer class="skip-marks__group-foot">
          <button class="btn btn--ghost btn--sm" type="button" @click="dropBias()">清空全部</button>
        </footer>
      </section>

      <section v-if="calibrations.length" class="skip-marks__panel card">
        <h3 class="skip-marks__panel-title">按版本校准的画面比对结果</h3>
        <p class="skip-marks__panel-desc">
          机器量出来的，永远压在人工标记之下；删掉最多让人等一轮重新校准，不进备份。
        </p>
        <ul class="skip-marks__rows">
          <li v-for="row in calibrations" :key="row.digest" class="skip-marks__row">
            <div class="skip-marks__info">
              <div class="skip-marks__line">
                <span class="skip-marks__episode">{{ showLabelOf(row.showKey) }}</span>
                <span class="skip-marks__badge" data-state="pending">{{ row.episodeNumber === EPISODE_ANY ? '整季' : `第 ${row.episodeNumber} 集` }}</span>
              </div>
              <div class="skip-marks__secs">
                片头 {{ secLabel(row.introEndSec) }} · 片尾 {{ secLabel(row.creditsStartSec) }} · 置信
                {{ row.confidence.toFixed(2) }}
              </div>
              <p class="skip-marks__hint">
                相似度 {{ row.score.toFixed(2) }} · {{ row.pairs }} 对帧 · 指纹 {{ digestLabel(row.digest) }} ·
                {{ formatRelativeTime(row.updatedAt) }}
              </p>
            </div>
            <div class="skip-marks__side">
              <button class="skip-marks__link" type="button" @click="dropCalibration(row)">删除</button>
            </div>
          </li>
        </ul>
      </section>

      <div class="skip-marks__foot">
        <button class="btn btn--secondary btn--md" type="button" @click="exportScope(records, 'PeanutMov 片头片尾标记')">
          导出全部标记
        </button>
        <button class="btn btn--ghost btn--md" type="button" @click="importOpen = true">导入标记</button>
      </div>
    </template>

    <BottomSheet v-model="importOpen" title="导入片头 / 片尾标记">
      <p class="skip-marks__panel-desc">
        粘贴内容或选择文件，当前可读的格式：{{ importerLabels().map((item) => item.label).join('、') }}。
        同键的本地人工标记不会被外部数据盖掉，撞键的条数会在结果里写出来。
      </p>
      <textarea
        v-model="importText"
        class="skip-marks__textarea"
        placeholder='{"format":"peanutmov-skipmarks","version":1,"marks":[…]}'
        rows="7"
        spellcheck="false"
        autocomplete="off"
      />
      <div class="skip-marks__import-actions">
        <button class="btn btn--ghost btn--sm" type="button" @click="fileInput?.click()">选择文件</button>
        <input ref="fileInput" class="skip-marks__file" type="file" accept=".json,.xml,application/json,text/plain" @change="onPickFile" />
        <button class="btn btn--primary btn--sm" type="button" :disabled="busy" @click="runImport">导入</button>
      </div>
    </BottomSheet>
  </div>
</template>

<style scoped>
.skip-marks {
  min-height: 100vh;
  padding-bottom: var(--space-6);
  background-color: var(--color-bg-base);
}

.skip-marks__head-btn,
.skip-marks__link {
  font: var(--text-body);
  color: var(--color-brand-text);
  background: none;
  border: none;
}

.skip-marks__loading {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-6) var(--space-4);
  font: var(--text-body);
  color: var(--color-text-secondary);
}

.skip-marks__summary {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3);
  padding: var(--space-3) var(--space-4);
  font: var(--text-caption);
  color: var(--color-text-secondary);
}

.skip-marks__batch {
  position: sticky;
  top: 0;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  margin: 0 var(--space-4) var(--space-3);
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-bg-elevated);
  border: var(--border-default);
  font: var(--text-caption);
  color: var(--color-text-primary);
}

.skip-marks__batch-actions {
  display: flex;
  gap: var(--space-2);
}

.skip-marks__group,
.skip-marks__panel {
  margin: 0 var(--space-4) var(--space-4);
  padding: var(--space-3) var(--space-4);
}

.skip-marks__group-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-3);
  padding-bottom: var(--space-2);
}

.skip-marks__group-title {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.skip-marks__show {
  font: var(--text-body-strong);
  color: var(--color-text-primary);
  overflow-wrap: anywhere;
}

.skip-marks__group-meta {
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.skip-marks__rows {
  display: flex;
  flex-direction: column;
}

.skip-marks__row {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  padding: var(--space-2) 0;
  border-bottom: 1px solid var(--color-divider);
}

.skip-marks__row:last-child {
  border-bottom: none;
}

.skip-marks__info {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.skip-marks__line {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.skip-marks__episode {
  font: var(--text-body-strong);
  color: var(--color-text-primary);
}

.skip-marks__badge {
  padding: 1px var(--space-2);
  border-radius: var(--radius-pill);
  font: var(--text-caption);
  color: var(--color-text-primary);
  background-color: var(--color-bg-pressed);
}

.skip-marks__badge[data-state='marked'] {
  color: var(--color-success);
}

.skip-marks__badge[data-state='conflict'] {
  color: var(--color-danger);
}

.skip-marks__secs {
  font: var(--text-caption);
  font-family: var(--font-family-number);
  color: var(--color-brand-text);
}

.skip-marks__dim {
  color: var(--color-text-tertiary);
}

.skip-marks__hint {
  font: var(--text-caption);
  line-height: 1.5;
  color: var(--color-text-tertiary);
  overflow-wrap: anywhere;
}

.skip-marks__side {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: var(--space-2);
}

.skip-marks__check {
  flex: 0 0 auto;
  min-width: 34px;
  padding: var(--space-1) var(--space-2);
  border-radius: var(--radius-sm);
  border: var(--border-default);
  background-color: var(--color-bg-elevated);
  color: var(--color-text-secondary);
  font: var(--text-caption);
}

.skip-marks__check--on {
  border-color: var(--color-brand);
  color: var(--color-brand-text);
  background-color: var(--color-bg-pressed);
}

.skip-marks__group-foot {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  padding-top: var(--space-3);
}

.skip-marks__panel-title {
  margin-bottom: var(--space-1);
  font: var(--text-body-strong);
  color: var(--color-text-primary);
}

.skip-marks__panel-desc {
  margin-bottom: var(--space-2);
  font: var(--text-caption);
  line-height: 1.6;
  color: var(--color-text-secondary);
}

.skip-marks__panel-desc code {
  font-family: var(--font-family-number);
  color: var(--color-brand-text);
}

.skip-marks__textarea {
  width: 100%;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  border: var(--border-default);
  background-color: var(--color-bg-elevated);
  color: var(--color-text-primary);
  font: var(--text-caption);
  font-family: var(--font-family-number);
  resize: vertical;
}

.skip-marks__import-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--space-2);
  padding-top: var(--space-3);
}

.skip-marks__file {
  display: none;
}

.skip-marks__foot {
  display: flex;
  gap: var(--space-3);
  padding: var(--space-2) var(--space-4) 0;
}
</style>
