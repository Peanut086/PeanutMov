<script setup lang="ts">
/**
 * 播放错误面板（AC-59）
 *
 * 覆盖画面：错误标题（ERROR_MESSAGES）+ 可能原因 + 技术细节 + 可执行出口。
 * 压暗底、卡片、CTA 与显隐都在 player-chrome.css 的 ⑦ `.pl-err` / `.pl-cta` 上，
 * 由 `.pl-shell[data-state="error"]` 统一驱动，本组件只管内容与动作。
 * `retryable === false` 时隐藏「重试」，保留「切换线路/返回」。
 * v1.8/CHG-26：新增「换源重播」（同名同年跨源手动兜底）与「源体检」（源疑似失效时跳源管理）。
 */
import { computed } from "vue";

import type { AppErrorShape } from "@/types";
import { useBusyRetryGate } from "@/composables/useBusyRetryGate";
import { ERROR_MESSAGES } from "@/shared/errors";
import {
  guidanceOf,
  magnetUrlOf,
  sanitizeSourceMessage,
} from "@/shared/sourceFailure";

const props = withDefaults(
  defineProps<{
    error: AppErrorShape | null;
    /** 是否可切换线路 */
    canSwitchLine?: boolean;
    /** v1.8/CHG-26：是否显示「换源重播」（同名同年跨源） */
    canSwitchSource?: boolean;
    /** v1.8/CHG-26：是否显示「源体检」入口（错误码指向源健康问题时为真） */
    canHealthCheck?: boolean;
    /** FIX-PLAY-C1：离线文件损坏时显示「重新下载本集」（本地播放没有可切的线路） */
    canRedownload?: boolean;
    /**
     * OPT-26（P1-②-3）：显示「用原生引擎重试」。
     *
     * 由 View 判定（它才知道这一轮到底走过哪个引擎）：原生可用、本轮没强制走过原生、
     * 且不是本地文件（本地一律原生）时为真。两个引擎都失败的归属在 `PlayerController`。
     */
    canRetryNative?: boolean;
    /**
     * PL-03 批次 C（决策 U5）：当前播的是本地/离线文件。
     *
     * 只影响措辞：这一族失败的第一出路从「换线路」变成「换版本」——本地文件根本没有线路，
     * 把「请切换其他线路」念给用户等于指一个不存在的按钮。动作集合仍由上面那些 `can*` 决定。
     */
    local?: boolean;
    /** 复制错误信息回调 */
    copyText?: string;
  }>(),
  {
    canSwitchLine: true,
    canSwitchSource: false,
    canHealthCheck: false,
    canRedownload: false,
    canRetryNative: false,
    local: false,
    copyText: "",
  },
);

const emit = defineEmits<{
  (e: "retry"): void;
  /** OPT-26（P1-②-3）：本轮没用过原生引擎时，用它再试一次 */
  (e: "retry-native"): void;
  (e: "switch-line"): void;
  (e: "switch-source"): void;
  (e: "health-check"): void;
  (e: "back"): void;
  (e: "copy"): void;
  /** FIX-PLAY-C1：对当前集发起重新下载 */
  (e: "redownload"): void;
  /** P1-4：磁力等外部 scheme 交给系统 Intent 打开 */
  (e: "open-external", url: string): void;
}>();

const title = computed(() => {
  if (!props.error) return "播放失败";
  return props.error.message || ERROR_MESSAGES[props.error.code];
});

/** P1-5：脚本内部异常不进 UI（服务层已收敛，这里兜底） */
const detail = computed(() => sanitizeSourceMessage(props.error?.detail) || "");

/** P1-4：磁力地址（有值时渲染「用外部应用打开」） */
const magnetUrl = computed(() => magnetUrlOf(props.error));

const hint = computed(() => {
  if (!props.error)
    return "可能原因：播放过程中出现异常。可重试；若持续失败请返回详情页。";
  // P0-1：源失败四分类优先（源站真死 / 解析超时 / 协议不支持 / 规则脚本异常）
  const guidance = guidanceOf(props.error, { local: props.local });
  if (guidance.kind !== "unknown") return `可能原因：${guidance.hint}`;
  switch (props.error.code) {
    case "E_NETWORK":
      return "可能原因：网络已断开或源站不可达。请检查网络，或切换线路。";
    case "E_TIMEOUT":
      return "可能原因：源站响应超时。可重试，或切换其他线路。";
    case "E_HTTP_403":
    case "E_HTTP_401":
    case "E_AUTH":
      return "可能原因：播放地址鉴权失效。可切换线路，或回到详情页重新解析。";
    case "E_HTTP_404":
      return "可能原因：播放地址已失效。可切换线路，或重新进入本集。";
    case "E_DECODE":
    case "E_UNSUPPORTED_FORMAT":
    case "E_DRM_PROTECTED":
      // PL-03 批次 C：同一句「编码不受支持」在本地文件上不能再劝「切换线路」——
      // 本地没有线路概念（线路按钮本来也不显示），有效的出路是换版本 / 重下 / 外部播放器。
      return props.local
        ? "可能原因：本机播放器接不住这个文件的编码或封装。同一集换一个版本最直接；这一集若是下载来的，重新下载能排掉「下坏了」，用外部播放器则可绕开本机能力。切换线路对本地文件无效。"
        : "可能原因：当前编码或封装不受支持。请切换其他线路或清晰度。";
    case "E_NO_PLAY_URL":
      return "可能原因：该集暂无可用地址。请在详情页切换线路后重试。";
    case "E_LOCAL_STALL":
    case "E_LOCAL_CORRUPT":
      return "可能原因：离线文件本身损坏（时间轴或分片数据异常）。重新下载这一集通常可解决，切换线路无效。";
    default:
      return "可能原因：播放过程中出现异常。可重试；若持续失败请返回详情页。";
  }
});

const showRetry = computed(() => props.error?.retryable !== false);

/*
 * OPT-26（P0-③-2）：源忙的放行倒计时决定「重试」按钮（口径见 `useBusyRetryGate`）。
 * 面板上那句「稍后会自动重试」由这里的到点自动重试兑现，一次为限。
 */
const { remainMs: gateRemainMs, retryLabel } = useBusyRetryGate(
  () => props.error,
  () => emit("retry"),
);
</script>

<template>
  <div class="pl-err" role="alert">
    <div class="pl-err__card">
      <h2 class="pl-err__title">{{ title }}</h2>
      <p class="pl-err__desc">{{ hint }}</p>
      <!-- 技术细节单列一行并套 code：等宽＋警示色，与散文一眼分得开 -->
      <p v-if="detail" class="pl-err__desc">
        <code>{{ detail }}</code>
      </p>

      <div class="pl-err__acts">
        <!-- P1-4：磁力链接只能用外部应用打开，这是唯一有效动作，放最前 -->
        <button
          v-if="magnetUrl"
          class="pl-cta"
          type="button"
          @click="emit('open-external', magnetUrl)"
        >
          用外部应用打开
        </button>
        <button
          v-if="canRedownload"
          class="pl-cta"
          type="button"
          @click="emit('redownload')"
        >
          重新下载本集
        </button>
        <button
          v-if="showRetry"
          class="pl-cta"
          type="button"
          :disabled="gateRemainMs > 0"
          data-test="retry-cta"
          @click="emit('retry')"
        >
          {{ retryLabel }}
        </button>
        <!-- OPT-26（P1-②-3）：本轮只用内置内核试过时代，原生引擎是最便宜的一条出路 -->
        <button
          v-if="canRetryNative"
          class="pl-cta pl-cta--ghost"
          type="button"
          data-test="retry-native-cta"
          @click="emit('retry-native')"
        >
          用原生引擎重试
        </button>
        <button
          v-if="canSwitchLine"
          class="pl-cta pl-cta--ghost"
          type="button"
          @click="emit('switch-line')"
        >
          切换线路
        </button>
        <!-- v1.8/CHG-26：自动兜底只各试一次，手动换源让用户再推一把 -->
        <button
          v-if="canSwitchSource"
          class="pl-cta pl-cta--ghost"
          type="button"
          @click="emit('switch-source')"
        >
          换源重播
        </button>
        <button
          class="pl-cta pl-cta--ghost"
          type="button"
          @click="emit('back')"
        >
          返回
        </button>
      </div>

      <div class="pl-err__links">
        <!-- v1.8/CHG-26：错误码指向源健康问题时给去体检的路径 -->
        <button
          v-if="canHealthCheck"
          class="pl-err__link"
          type="button"
          @click="emit('health-check')"
        >
          去源体检
        </button>

        <button class="pl-err__link" type="button" @click="emit('copy')">
          复制错误信息
        </button>
      </div>
    </div>
  </div>
</template>
