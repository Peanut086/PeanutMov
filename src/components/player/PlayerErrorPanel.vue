<script setup lang="ts">
/**
 * 播放错误面板（AC-59 + P-E 失败态重画）
 *
 * 覆盖画面：状态词（P-E kicker）+ 错误标题（ERROR_MESSAGES）+ 可能原因 + 技术码一行 + 可执行出口。
 * 压暗底、卡片、CTA 与显隐都在 player-chrome.css 的 ⑦ `.pl-err` / `.pl-cta` 上，
 * 由 `.pl-shell[data-state="error"]` 统一驱动，本组件只管内容与动作。
 * `retryable === false` 时隐藏「重试」，保留「换一条线路/返回」。
 * v1.8/CHG-26：新增「换一个源」（同名同年跨源手动兜底）与「源体检」（源疑似失效时跳源管理）。
 *
 * P-E 从设计稿只搬三件事，动作集合一个没动（稿 note 14 的口径是「出口全量搬进来」）：
 * 状态词先行、技术码独立一行、实心主出口只留一颗。页级错误层（PlayerView ⑦）共用同一套
 * `.pl-err*` 版式，两块卡互斥（红线 2），所以这三件事在两边是同一份判据。
 * 卡面指路用词与按钮字面同源（「换一条线路 / 换一个源」）；错误目录 `ERROR_MESSAGES` 与引擎
 * 报出来的原文里仍写「切换线路」，那是跨页面、toast 与日志的既有口径，本批不动。
 */
import { computed } from "vue";

import type { AppErrorShape } from "@/types";
import { useBusyRetryGate } from "@/composables/useBusyRetryGate";
import { ERROR_MESSAGES } from "@/shared/errors";
import {
  guidanceOf,
  magnetUrlOf,
  technicalLineOf,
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
    /**
     * P-E（稿 note 14 的 kicker）｜本轮引擎有没有真出过画面。
     *
     * 决定卡上那一个词：出过画再断是「播放中断」，压根没起来是「播放失败」——两者的出口
     * 不同（中断常常是流断了/地址过期，失败多半还在取址那一段）。判据在宿主：
     * 只认 `PlayerController.hasSeenFirstFrame()`（P1-5 的首帧位，与「无画面检测」同一位），
     * 不认播放页分级卡上那个 rAF 抽样戳——抽样会漏，漏了会把「看了一半」说成「没起来过」。
     * 音频模式没有帧，落在「播放失败」，这是已知边界。
     */
    started?: boolean;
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
    started: false,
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

/**
 * 标题行说的是「哪一步失败」，不是「失败了」——后者已经由上面的状态词说过一遍，
 * 同一块卡上念两遍同一个词，只会把真正的原因挤下去。
 */
const title = computed(() => {
  if (!props.error) return "没取到具体原因";
  return props.error.message || ERROR_MESSAGES[props.error.code];
});

/**
 * P-E（稿 `err__k`）｜卡面第一行只回答一件事：断在播放里，还是压根没起来。
 * 这是一个词，不是分档——分类口径在 `sourceFailure.ts`，这里只拿「出过画没有」这一个事实。
 */
const kicker = computed(() => (props.started ? "播放中断" : "播放失败"));

/**
 * P-E（稿 `err__code`）｜技术码单独一行小字，不挡正文，也不冒充散文。
 * 拼法与页级错误层共用 `technicalLineOf`，同一个错误码在两块卡上必须长一样。
 */
const techLine = computed(() => technicalLineOf(props.error));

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
      return "可能原因：网络已断开或源站不可达。请检查网络，或换一条线路。";
    case "E_TIMEOUT":
      return "可能原因：源站响应超时。可重试，或换一条线路。";
    case "E_HTTP_403":
    case "E_HTTP_401":
    case "E_AUTH":
      return "可能原因：播放地址鉴权失效。可换一条线路，或回到详情页重新解析。";
    case "E_HTTP_404":
      return "可能原因：播放地址已失效。可换一条线路，或重新进入本集。";
    case "E_DECODE":
    case "E_UNSUPPORTED_FORMAT":
    case "E_DRM_PROTECTED":
      // PL-03 批次 C：同一句「编码不受支持」在本地文件上不能再劝「切换线路」——
      // 本地没有线路概念（线路按钮本来也不显示），有效的出路是换版本 / 重下 / 外部播放器。
      return props.local
        ? "可能原因：本机播放器接不住这个文件的编码或封装。同一集换一个版本最直接；这一集若是下载来的，重新下载能排掉「下坏了」，用外部播放器则可绕开本机能力。本地文件没有线路可换。"
        : "可能原因：当前编码或封装不受支持。请换一条线路或换一个清晰度。";
    case "E_NO_PLAY_URL":
      return "可能原因：该集暂无可用地址。请在详情页换一条线路后重试。";
    case "E_LOCAL_STALL":
    case "E_LOCAL_CORRUPT":
      return "可能原因：离线文件本身损坏（时间轴或分片数据异常）。重新下载这一集通常可解决；本地文件没有线路可换。";
    default:
      return "可能原因：播放过程中出现异常。可重试；若持续失败请返回详情页。";
  }
});

const showRetry = computed(() => props.error?.retryable !== false);

/**
 * P-E（稿 `abtn--go`）｜卡上只留一颗实心主出口，其余降级为描边。
 *
 * 三颗实心 pill 挤在坏消息下面，等于让用户再猜一次「哪个才是答案」；顺序沿用原有的渲染序
 * （外部应用 → 重新下载 → 重试），只挑第一颗真能改变结果的，不改 DOM 顺序，行为一模一样。
 * 一颗可执行动作都没有时返回 `null`：「返回」是退路不是出路，不给它涂品牌色。
 */
const lead = computed<"external" | "redownload" | "retry" | null>(() => {
  if (magnetUrl.value) return "external";
  if (props.canRedownload) return "redownload";
  if (showRetry.value) return "retry";
  return null;
});

/** 主出口实心、其余描边：谁是主出口只在这一处判，模板不重复写条件 */
function ctaClass(action: "external" | "redownload" | "retry"): string {
  return lead.value === action ? "pl-cta" : "pl-cta pl-cta--ghost";
}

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
      <!-- P-E（稿 err__k）｜状态先行：一枚红点加一个词，先说断在哪一段，再说为什么 -->
      <p class="pl-err__k" data-test="err-kicker">
        <i aria-hidden="true" />{{ kicker }}
      </p>
      <h2 class="pl-err__title">{{ title }}</h2>
      <p class="pl-err__desc">{{ hint }}</p>
      <!-- P-E（稿 err__code）｜技术码单独一行等宽小字：给人读证据，不冒充正文 -->
      <p v-if="techLine" class="pl-err__code" data-test="err-code">{{ techLine }}</p>

      <div class="pl-err__acts">
        <!-- P1-4：磁力链接只能用外部应用打开，这是唯一有效动作，放最前 -->
        <button
          v-if="magnetUrl"
          :class="ctaClass('external')"
          type="button"
          @click="emit('open-external', magnetUrl)"
        >
          用外部应用打开
        </button>
        <button
          v-if="canRedownload"
          :class="ctaClass('redownload')"
          type="button"
          @click="emit('redownload')"
        >
          重新下载本集
        </button>
        <button
          v-if="showRetry"
          :class="ctaClass('retry')"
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
        <!-- P-E｜措辞拆开：这两个按钮换的是两级东西（同一源的另一条线路 / 整换一个站点来源），
             以前「切换线路」「换源重播」都带一个「换」字，点错的人是在赌。用词跟着指引文案走。 -->
        <button
          v-if="canSwitchLine"
          class="pl-cta pl-cta--ghost"
          type="button"
          data-test="switch-line-cta"
          @click="emit('switch-line')"
        >
          换一条线路
        </button>
        <!-- v1.8/CHG-26：自动兜底只各试一次，手动换源让用户再推一把 -->
        <button
          v-if="canSwitchSource"
          class="pl-cta pl-cta--ghost"
          type="button"
          data-test="switch-source-cta"
          @click="emit('switch-source')"
        >
          换一个源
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

        <!-- P-E（稿 err__links 末尾那句 tip）｜禁用态的理由上屏：触屏没有 title，
             光一颗变灰的按钮读不出「它自己会动」，用户就会去戳别的。 -->
        <span v-if="gateRemainMs > 0" class="pl-err__tip" data-test="err-gate-tip">
          归零后自动重试一次，不用盯着这颗按钮
        </span>
      </div>
    </div>
  </div>
</template>
