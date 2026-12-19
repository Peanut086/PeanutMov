<script setup lang="ts">
/**
 * 弹幕设置面板（v1.7 / CHG-22）
 *
 * 设置项：开关 / 字号 / 透明度 / 速度 / 显示区域 / 合并程度 / 底部安全区，
 * 外加自建聚合服务基址、弹弹play凭据配置与（播放页调用时）本地弹幕 XML 导入。
 * 写回 `settingsStore.update({ danmaku })`；关闭开关后渲染层即时清空。
 * 播放页调用时观感那六项走 `appearanceReadOnly`：主人是弹幕样式面板，这里只回显加直达。
 */
import { computed, ref, watch } from 'vue';

import BottomSheet from '@/components/common/BottomSheet.vue';
import ToggleSwitch from '@/components/common/ToggleSwitch.vue';
import UiSlider from '@/components/ui/UiSlider.vue';
import {
  getDandanplayCredentials,
  getDanmuApiBaseUrl,
  normalizeDanmuApiBaseUrl,
  setDandanplayCredentials,
  setDanmuApiBaseUrl,
} from '@/services/danmaku/provider';
import { useSettingsStore } from '@/stores/settingsStore';
import type { DanmakuBlockRule, DanmakuSettings } from '@/types';

/** `importXml` 由播放页传入（有当前这一集才有意义）；设置页里不传即不渲染导入入口 */
const props = withDefaults(defineProps<{
  open: boolean;
  importXml?: ((file: File) => void | Promise<void>) | null;
  /** 「重新匹配本集弹幕」由播放页传入（它才知道当前是哪一集，也才知道要清哪一条缓存） */
  rematch?: (() => void | Promise<void>) | null;
  /** 仅在源站年份可疑且本轮未命中时出现，由播放页决定是否可放宽年份。 */
  rematchIgnoreYear?: (() => void | Promise<void>) | null;
  /** 源站年份被拦且候选年份唯一时不自动放宽，改为让用户按候选年份重试（空数组 = 不展示） */
  candidateYears?: number[];
  rematchWithYear?: ((year: number) => void | Promise<void>) | null;
  /**
   * P-J：播放页里观感参数（字号/透明度/速度/区域/安全区/合并）的主人是弹幕样式面板，
   * 两处都能写就会互相顶掉，所以这里退成回显 + 直达。设置页没有样式面板，保持可写。
   */
  appearanceReadOnly?: boolean;
}>(), {
  importXml: null,
  rematch: null,
  rematchIgnoreYear: null,
  candidateYears: () => [],
  rematchWithYear: null,
  appearanceReadOnly: false,
});
const emit = defineEmits<{
  (e: 'update:open', value: boolean): void;
  (e: 'open-style'): void;
}>();

const settings = useSettingsStore();

const danmaku = computed<DanmakuSettings>(
  () =>
    settings.settings?.danmaku ?? {
      enabled: false,
      fontSize: 16,
      opacity: 0.8,
      speed: 1,
      areaPercent: 50,
      merge: true,
      safeBottomPercent: 15,
      bold: false,
      strokeStyle: 'shadow',
      density: 'normal',
      filterTop: false,
      filterBottom: false,
      interactive: true,
    },
);

function patch(part: Partial<DanmakuSettings>): void {
  settings.updateNonBlocking({ danmaku: { ...danmaku.value, ...part } });
}

/* 拖动期间只动本地回显，松手 commit 才写 store——与迁移前 @change 的写次口径一致 */
const sliderDraft = ref({
  fontSize: danmaku.value.fontSize,
  opacity: danmaku.value.opacity,
  speed: danmaku.value.speed,
  areaPercent: danmaku.value.areaPercent,
  safeBottomPercent: danmaku.value.safeBottomPercent,
});

watch(
  danmaku,
  (next) => {
    sliderDraft.value = {
      fontSize: next.fontSize,
      opacity: next.opacity,
      speed: next.speed,
      areaPercent: next.areaPercent,
      safeBottomPercent: next.safeBottomPercent,
    };
  },
  { immediate: true },
);

/* ---------- 弹弹play开放弹幕网络凭据（localStorage，不进备份） ---------- */

const ddp = ref(getDandanplayCredentials() ?? { appId: '', secret: '' });
const ddpSaved = ref(false);

function saveDandanplay(): void {
  setDandanplayCredentials(ddp.value.appId, ddp.value.secret);
  // 任一项留空会被清掉，回显跟真实状态对齐，免得显示成「已配置」
  ddp.value = getDandanplayCredentials() ?? { appId: '', secret: '' };
  ddpSaved.value = true;
}

/* ---------- danmu_api 自建聚合服务基址（localStorage，不进备份） ---------- */

const danmuApiBase = ref(getDanmuApiBaseUrl() ?? '');
const danmuApiSaved = ref(false);
const danmuApiInvalid = ref(false);

// 改过内容就收起红描边：无效提示只对「上一次保存尝试」有意义，否则改对了边框还挂着
watch(danmuApiBase, () => {
  danmuApiInvalid.value = false;
});

function saveDanmuApiBase(): void {
  // 先校验再落库：填错只提示，不能让一次手滑把原本可用的源清掉
  if (normalizeDanmuApiBaseUrl(danmuApiBase.value) === null && danmuApiBase.value.trim().length > 0) {
    danmuApiInvalid.value = true;
    danmuApiSaved.value = false;
    return;
  }
  danmuApiInvalid.value = false;
  // 回显归一化结果：末尾斜杠与 `/api/v2` 尾巴会被摘掉，显示成用户填的样子反而误导
  danmuApiBase.value = setDanmuApiBaseUrl(danmuApiBase.value) ?? '';
  danmuApiSaved.value = true;
}

/* ---------- 屏蔽词表（X1/X2 同一张表）：这里手动加的走含词档，点按屏蔽写入的是整条档 ---------- */

const blockRules = computed(() => danmaku.value.blocklist ?? []);
const newBlockText = ref('');

function addBlockRule(): void {
  const text = newBlockText.value.trim();
  if (text === '') return;
  const rules = [...blockRules.value];
  if (rules.some((rule) => rule.text === text && rule.mode === 'contains')) {
    newBlockText.value = '';
    return;
  }
  rules.push({ text, mode: 'contains' });
  patch({ blocklist: rules });
  newBlockText.value = '';
}

function removeBlockRule(rule: DanmakuBlockRule): void {
  patch({
    blocklist: blockRules.value.filter((r) => !(r.text === rule.text && r.mode === rule.mode)),
  });
}

/* ---------- 本地弹幕 XML（B 站格式，只作用于当前这一集） ---------- */

const xmlInput = ref<HTMLInputElement | null>(null);

/** 与外挂字幕同一套交互：按钮唤起隐藏的 file input，读取与解析交回播放页 */
function openXmlPicker(): void {
  xmlInput.value?.click();
}

function onPickXml(event: Event): void {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0] ?? null;
  // 清空 value：第二次导入同一个文件也要触发 change
  input.value = '';
  if (file !== null) void props.importXml?.(file);
}

/* ---------- 重新匹配本集（结果由播放页用提示语回答，这里只管按钮别被连点） ---------- */

const rematching = ref(false);

async function onRematch(ignoreYear = false): Promise<void> {
  if (rematching.value) return;
  rematching.value = true;
  try {
    if (ignoreYear) await props.rematchIgnoreYear?.();
    else await props.rematch?.();
  } finally {
    rematching.value = false;
  }
}

async function onRematchWithYear(year: number): Promise<void> {
  if (rematching.value) return;
  rematching.value = true;
  try {
    await props.rematchWithYear?.(year);
  } finally {
    rematching.value = false;
  }
}
</script>

<template>
  <BottomSheet :model-value="props.open" title="弹幕设置" @update:model-value="emit('update:open', $event)">
    <div class="danmaku-sheet">
      <div class="danmaku-sheet__row">
        <span>开启弹幕（只读展示，不发送）</span>
        <ToggleSwitch :model-value="danmaku.enabled" @update:model-value="patch({ enabled: $event })" />
      </div>

      <!-- P-J：观感参数只有一处能写。播放页把主人让给弹幕样式面板，这里报当前值并给直达 -->
      <div v-if="props.appearanceReadOnly" class="danmaku-sheet__field">
        <span class="field__label">观感（在「弹幕样式」里调）</span>
        <p class="danmaku-sheet__hint">
          字号 {{ danmaku.fontSize }}px · 透明度
          {{ Math.round(danmaku.opacity * 100) }}% · 速度
          {{ danmaku.speed.toFixed(1) }}x · 区域 {{ danmaku.areaPercent }}% · 底部安全区
          {{ danmaku.safeBottomPercent }}%（避让字幕）· 合并重复{{ danmaku.merge ? '开' : '关' }}
        </p>
        <button type="button" class="btn btn--secondary btn--sm" @click="emit('open-style')">
          弹幕样式
        </button>
      </div>

      <template v-else>
        <div class="danmaku-sheet__field">
          <span>字号 {{ sliderDraft.fontSize }}px</span>
          <UiSlider
            :model-value="sliderDraft.fontSize"
            :min="10"
            :max="36"
            label="弹幕字号"
            @update:model-value="sliderDraft.fontSize = $event as number"
            @change="patch({ fontSize: $event as number })"
          />
        </div>

        <div class="danmaku-sheet__field">
          <!-- 与样式面板同口径：百分比 + 步 5，避免出现「0.8」和「80%」两套说法 -->
          <span>透明度 {{ Math.round(sliderDraft.opacity * 100) }}%</span>
          <UiSlider
            :model-value="Math.round(sliderDraft.opacity * 100)"
            :min="10"
            :max="100"
            :step="5"
            label="弹幕透明度"
            @update:model-value="sliderDraft.opacity = ($event as number) / 100"
            @change="patch({ opacity: ($event as number) / 100 })"
          />
        </div>

        <div class="danmaku-sheet__field">
          <span>速度 {{ sliderDraft.speed.toFixed(1) }}x（越大越慢）</span>
          <UiSlider
            :model-value="sliderDraft.speed"
            :min="0.5"
            :max="3"
            :step="0.1"
            label="弹幕速度"
            @update:model-value="sliderDraft.speed = $event as number"
            @change="patch({ speed: $event as number })"
          />
        </div>

        <div class="danmaku-sheet__field">
          <span>显示区域 {{ sliderDraft.areaPercent }}%</span>
          <UiSlider
            :model-value="sliderDraft.areaPercent"
            :min="10"
            :max="100"
            :step="5"
            label="弹幕显示区域"
            @update:model-value="sliderDraft.areaPercent = $event as number"
            @change="patch({ areaPercent: $event as number })"
          />
        </div>

        <div class="danmaku-sheet__field">
          <span>底部安全区 {{ sliderDraft.safeBottomPercent }}%（避让字幕）</span>
          <UiSlider
            :model-value="sliderDraft.safeBottomPercent"
            :max="50"
            :step="5"
            label="弹幕底部安全区"
            @update:model-value="sliderDraft.safeBottomPercent = $event as number"
            @change="patch({ safeBottomPercent: $event as number })"
          />
        </div>

        <div class="danmaku-sheet__row">
          <span>合并重复弹幕</span>
          <ToggleSwitch :model-value="danmaku.merge" @update:model-value="patch({ merge: $event })" />
        </div>
      </template>

      <!-- X2 屏蔽词：不属于观感六项，两种上下文都可写（P-J 只锁观感） -->
      <div class="danmaku-sheet__field">
        <span class="field__label">屏蔽词</span>
        <p class="danmaku-sheet__hint">
          含词的弹幕不上屏；点弹幕出操作条选「屏蔽」是整条相同的精确屏蔽。
        </p>
        <div v-if="blockRules.length > 0" class="danmaku-sheet__blocklist">
          <span
            v-for="rule in blockRules"
            :key="`${rule.mode}:${rule.text}`"
            class="danmaku-sheet__chip"
          >
            {{ rule.text }}
            <i class="danmaku-sheet__chip-tag">{{ rule.mode === 'exact' ? '整条' : '含词' }}</i>
            <button
              type="button"
              class="danmaku-sheet__chip-remove"
              :aria-label="`解除屏蔽 ${rule.text}`"
              @click="removeBlockRule(rule)"
            >
              ✕
            </button>
          </span>
        </div>
        <div class="danmaku-sheet__block-add">
          <input
            v-model="newBlockText"
            class="field__input"
            type="text"
            autocomplete="off"
            spellcheck="false"
            placeholder="输入要屏蔽的词"
            @keyup.enter="addBlockRule"
          />
          <button type="button" class="btn btn--secondary btn--sm" @click="addBlockRule">添加</button>
        </div>
      </div>

      <div v-if="props.importXml" class="danmaku-sheet__field">
        <button type="button" class="btn btn--secondary btn--sm" @click="openXmlPicker()">
          导入本地弹幕 XML（当前这一集）
        </button>
        <input
          ref="xmlInput"
          class="danmaku-sheet__file"
          type="file"
          accept=".xml,text/xml,application/xml"
          @change="onPickXml"
        />
      </div>

      <!-- 重新匹配本集：弹幕缓存 30 天有效，不清缓存的话「退出重进」并不等于重试 -->
      <div v-if="props.rematch" class="danmaku-sheet__field">
        <button
          type="button"
          class="btn btn--secondary btn--sm"
          :disabled="rematching"
          @click="onRematch(false)"
        >
          {{ rematching ? "正在重新匹配…" : "重新匹配本集弹幕" }}
        </button>
        <p class="danmaku-sheet__hint">
          作废本集已记住的那一条，重新问一遍所有弹幕源（换了源、拦下串片、当时超时都用它）
        </p>
      </div>

      <div v-if="props.rematchIgnoreYear" class="danmaku-sheet__field">
        <button
          type="button"
          class="btn btn--secondary btn--sm"
          :disabled="rematching"
          @click="onRematch(true)"
        >
          {{ rematching ? "正在重新匹配…" : "源站年份可能不准，忽略年份重试本集" }}
        </button>
        <p class="danmaku-sheet__hint">只放宽年份，仍会校验片名与季号；命中后本集直接记住结果。</p>
      </div>

      <div v-if="props.rematchWithYear && props.candidateYears.length > 0" class="danmaku-sheet__field">
        <p class="danmaku-sheet__hint">
          源站同名条目有多个年份，未自动选择，点一个年份重试本集（命中后会记住这个选择）：
        </p>
        <div class="danmaku-sheet__years">
          <button
            v-for="year in props.candidateYears"
            :key="year"
            type="button"
            class="btn btn--secondary btn--sm"
            :disabled="rematching"
            @click="onRematchWithYear(year)"
          >
            {{ rematching ? "正在重新匹配…" : `按 ${year} 年重试` }}
          </button>
        </div>
      </div>

      <div class="danmaku-sheet__field">
        <label class="field__label" for="danmaku-danmuapi-base">自建弹幕聚合服务地址（可选，danmu_api / LogVar 弹幕 API）</label>
        <input
          id="danmaku-danmuapi-base"
          v-model="danmuApiBase"
          class="field__input"
          :class="{ 'field__input--error': danmuApiInvalid }"
          type="text"
          inputmode="url"
          autocomplete="off"
          spellcheck="false"
          placeholder="http://192.168.1.7:9321 或 https://你的域名/你的TOKEN"
          @keyup.enter="saveDanmuApiBase"
        />
        <button type="button" class="btn btn--secondary btn--sm" @click="saveDanmuApiBase">保存地址</button>
        <p class="field__hint">
          能匹配到哪些平台取决于部署时的 SOURCE_ORDER：上游默认只含豆瓣/360/人人/韩剧。
          咪咕/搜狐已由本应用直连，无需在这里重复开启；
          巴哈等境外源需配 PROXY_URL，B 站完整弹幕需配 BILIBILI_COOKIE。
          本应用不内置公共实例，地址需由你自己部署。
        </p>
        <p v-if="danmuApiInvalid" class="field__error" role="alert">
          地址无效：需以 http:// 或 https:// 开头，且不含账号密码。未保存，原地址仍可用。
        </p>
        <p v-else-if="danmuApiSaved" class="field__hint">已保存；清空后不再向该服务请求弹幕。</p>
      </div>

      <div class="danmaku-sheet__field">
        <label class="field__label" for="danmaku-ddp-appid">弹弹play AppId（可选，配置后启用该弹幕源）</label>
        <input
          id="danmaku-ddp-appid"
          v-model="ddp.appId"
          class="field__input"
          type="text"
          autocomplete="off"
          spellcheck="false"
          placeholder="在 dev.dandanplay.com 申请"
        />
        <label class="field__label" for="danmaku-ddp-secret">弹弹play AppSecret</label>
        <input
          id="danmaku-ddp-secret"
          v-model="ddp.secret"
          class="field__input"
          type="password"
          autocomplete="off"
          spellcheck="false"
          placeholder="两项都填写才会生效"
        />
        <button type="button" class="btn btn--secondary btn--sm" @click="saveDandanplay">保存凭据</button>
        <p v-if="ddpSaved" class="field__hint">已保存；清空任一项即停用该源。</p>
      </div>

      <p class="field__hint">
        弹幕由第三方弹幕库按「片名 + 年份 + 集号」自动匹配；关闭开关后不会发起任何弹幕请求。
        部分弹幕数据来自「弹弹play开放弹幕网络」（www.dandanplay.com）；填写上方地址后，还会向你自己部署的
        LogVar 弹幕 API（danmu_api）请求聚合弹幕——该请求只带片名、年份与集号。
      </p>
    </div>
  </BottomSheet>
</template>

<style scoped>
.danmaku-sheet {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  padding-bottom: var(--space-4);
}

.danmaku-sheet__row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 44px;
  font: var(--text-body);
  color: var(--color-text-primary);
}

.danmaku-sheet__field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  font: var(--text-caption);
  color: var(--color-text-secondary);
}

/* 隐藏的 input 仍能被按钮 click() 唤起系统选择器，不必为了可见性牺牲面板布局 */
.danmaku-sheet__file {
  display: none;
}

.danmaku-sheet__hint {
  margin: 0;
  font: var(--text-caption);
  color: var(--color-text-secondary);
}

.danmaku-sheet__years {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.danmaku-sheet__blocklist {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.danmaku-sheet__chip {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  padding: 2px var(--space-2);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-pill);
  font: var(--text-caption);
  color: var(--color-text-primary);
}

.danmaku-sheet__chip-tag {
  font-style: normal;
  color: var(--color-text-tertiary);
}

.danmaku-sheet__chip-remove {
  padding: 0 2px;
  border: none;
  background: none;
  font: var(--text-caption);
  color: var(--color-text-tertiary);
}

.danmaku-sheet__block-add {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}
</style>
