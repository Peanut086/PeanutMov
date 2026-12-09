/**
 * B3②：播放诊断链（决策链读数 + 一键导出 + 错误详情复制）。
 *
 * 从 `PlayerView.vue` 拆出来的动机：这三件事都是「把现场写成人能读的文本」，
 * 不参与起播状态机，改文案与加读数不该每次都惊动 4000 行的视图。
 *
 * 读数在这一层组装仍是刻意的：引擎状态、地址年龄、寿命学习结果只有播放页同时拿得到，
 * 而决策链里已经记下了每一步的判断依据，这里只补「此刻的现场」。
 */
import { ref, watch, type Ref } from 'vue';

import type { PlaybackCapabilityAssessment, PlaybackContainerGuess, PlaybackSource } from '@/types';
import type { PlayerController } from '@/player/PlayerController';
import { toErrorShape } from '@/shared/errors';
import { usePlayerStore } from '@/stores/playerStore';
import { useToast } from '@/composables/useToast';
import {
  formatPlayTraceText,
  playTraceService,
  sharePlayTraceText,
  type TraceValue,
} from '@/services/playTraceService';
import { playUrlLifetimeService } from '@/services/playUrlLifetimeService';
import { sessionCacheStats } from '@/services/libraryService';

/** 地址在诊断包里只留 host：换 CDN 与换源一样是常见成因，token 不能跟着包走出去 */
export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '无法解析';
  }
}

export function secondsOf(ms: number | null): number | null {
  return ms === null ? null : Math.round(ms / 1000);
}

/** PL-03 批次 E：空链要说得出「一个引擎都没创建」，与「终点是哪个引擎」区分开 */
function formatEngineChain(chain: readonly string[] | null): string {
  if (!chain || chain.length === 0) return '未创建引擎（预检拦下或尚未走到）';
  return chain.join('→');
}

/** 字节估值只到 MB 一档：诊断包要的是「有没有顶到上限」，不是精确体积 */
function mbOf(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

/**
 * HM-03 批次 1：会话缓存的现场读数（条数/上限 · 淘汰数）。
 *
 * 换源候选与播放地址这两份缓存就服务这条链路，「越用越卡」「换源不再重试」这类现象需要
 * 一眼看清它们有没有顶到上限。只出计数——缓存键与片名一概不带出诊断包。
 */
export function formatSessionCacheReading(): string {
  const s = sessionCacheStats();
  return (
    `聚合 ${s.aggregate.entries}/${s.aggregate.entryCap} 键 · ${mbOf(s.aggregate.bytes)}/${mbOf(s.aggregate.byteCap)}` +
    ` · 淘汰 ${s.aggregate.evictions}` +
    `｜候选 ${s.candidate.entries}/${s.candidate.entryCap} · 淘汰 ${s.candidate.evictions}` +
    `｜地址 ${s.resolvedPlay.entries}/${s.resolvedPlay.entryCap} · 淘汰 ${s.resolvedPlay.evictions}`
  );
}

function formatCapabilityReading(capability: PlaybackCapabilityAssessment | null | undefined): string {
  if (!capability) return '未判定';
  return `${capability.verdict}/${capability.reason}/${capability.platform}`;
}

/** 容器读数带上证据强度：只有 `head` 才撑得起判废，`extension` 那档界面上不该有结论 */
function formatContainerReading(guess: PlaybackContainerGuess | null | undefined): string {
  if (!guess) return '未嗅探';
  return (
    `${guess.container}/${guess.evidence}` +
    (guess.mismatch ? `（名字侧是 ${guess.mismatch}）` : '')
  );
}

export interface PlayerDiagnosticsDeps {
  /** 本轮解析出的播放源（未起播为 null） */
  playbackOf: () => PlaybackSource | null;
  /** 当前线路，诊断包里只出现名字 */
  lineOf: () => { name: string } | null;
  /** 本轮是否偏好原生引擎（设置里的实验开关 + 会话内黑屏兜底强制） */
  nativePreferred: () => boolean;
  /** 弹幕芯片读数：诊断包「弹幕」那一行的现成文案 */
  danmakuReading: () => TraceValue;
  /** 播放器实例（未创建为 null），只取状态字符串 */
  controllerOf: () => PlayerController | null;
}

export interface PlayerDiagnostics {
  /** 导出进行中的闸门（按钮禁用 + 文案切换） */
  exporting: Ref<boolean>;
  exportPlayTrace(): Promise<void>;
  copyError(): Promise<void>;
}

export function usePlayerDiagnostics(deps: PlayerDiagnosticsDeps): PlayerDiagnostics {
  const player = usePlayerStore();
  const toast = useToast();
  const exporting = ref(false);

  /** 引擎选定/回退是决策链上最容易「悄悄换了」的一环，切换必须留痕 */
  watch(
    () => player.engineKind,
    (kind, prev) => {
      if (kind === null) return;
      const playback = deps.playbackOf();
      playTraceService.note(
        'engine',
        prev === null || prev === undefined ? `引擎选定：${kind}` : `引擎切换：${prev} → ${kind}`,
        {
          preferNative: deps.nativePreferred(),
          host: playback ? hostOf(playback.url) : null,
        },
      );
    },
  );

  async function exportPlayTrace(): Promise<void> {
    if (exporting.value) return;
    exporting.value = true;
    try {
      const playback = deps.playbackOf();
      const controller = deps.controllerOf();
      const lifetime = playback ? playUrlLifetimeService.entryOf(playback.url) : null;
      const report = playTraceService.buildReport({
        readings: {
          引擎: player.engineKind ?? '未起播',
          /*
           * PL-03 批次 E（方案 §5.5 具体修改⑤）：`引擎链` 记的是「本轮经过了谁」，`引擎` 记的是
           * 「终点是谁」——只有后者时，「原生试过又回退内置」和「压根没碰过原生」在导出里长得一样。
           * 容器与能力判定排在闸门之后，所以判死那一轮能同时给出「容器=avi/头字节」与「没创建引擎」。
           */
          引擎链: formatEngineChain(controller?.getEngineChain() ?? null),
          容器: formatContainerReading(playback?.containerGuess ?? null),
          能力判定: formatCapabilityReading(
            controller?.getCapabilityAssessment() ?? playback?.capability ?? null,
          ),
          控制器状态: controller?.getPlayerState() ?? null,
          位置: `${Math.round(player.currentTime)}s / ${Math.round(player.duration)}s`,
          线路: deps.lineOf()?.name ?? null,
          原生引擎偏好: deps.nativePreferred() ? '开' : '关',
          地址: playback ? `${hostOf(playback.url)}（${playback.format}）` : '本轮未取到',
          地址已发出: playback
            ? `${Math.round((playUrlLifetimeService.addressAgeMs(playback.url) ?? 0) / 1000)}s`
            : 'N/A',
          '该 host 的地址寿命': lifetime
            ? `样本 ${lifetime.staleSamples} 次，最短 ${Math.round(lifetime.staleAgeMs / 1000)}s 失效`
            : '样本不足，未参与判定',
          学到的缓存下界: secondsOf(playback ? playUrlLifetimeService.ttlOf(playback.url) : null),
          弹幕: deps.danmakuReading(),
          会话缓存: formatSessionCacheReading(),
        },
      });
      const result = await sharePlayTraceText(formatPlayTraceText(report));
      if (result === 'shared') toast.success('诊断包已生成，可直接发送');
      else if (result === 'copied') toast.success('诊断包已复制到剪贴板');
      else toast.error('诊断包生成失败：分享与剪贴板都不可用');
    } catch (e) {
      // 组装失败是真实故障（读数取用炸了），不能伪装成"已导出"
      toast.error(toErrorShape(e).message || '诊断包生成失败');
    } finally {
      exporting.value = false;
    }
  }

  async function copyError(): Promise<void> {
    const err = player.error;
    if (!err) return;
    // 带上解析出的地址与格式：区分"返回的是网页页/403 页面"还是"编码不受支持"全靠这两项
    const playback = deps.playbackOf();
    const lines = [
      `code=${err.code}`,
      `message=${err.message}`,
      `detail=${err.detail ?? ''}`,
      `http=${err.httpStatus ?? ''}`,
      `format=${playback?.format ?? ''}`,
      `url=${playback?.url ?? ''}`,
    ];
    const text = lines.join('\n');
    // 非安全上下文里 `clipboard` 是 undefined：`?.` 会把表达式短路成 undefined 而不抛错，
    // 于是走进 success 分支报「已复制」却什么都没写。缺剪贴板要和写入被拒一样退到可见文案。
    const clipboard = navigator.clipboard;
    if (!clipboard) {
      toast.info(text);
      return;
    }
    try {
      await clipboard.writeText(text);
      toast.success('已复制错误信息');
    } catch {
      toast.info(text);
    }
  }

  return { exporting, exportPlayTrace, copyError };
}
