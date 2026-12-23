/**
 * F02：AI 观影助手（自然语言找片）
 *
 * 两条口径决定整个形态：
 * 1. **AI 只出意图，不出内容**：它能返回「该搜什么词、该看哪部」，永远拿不到播放地址、
 *    条目 id、文件路径，也不得被要求执行任何动作——搜索由本机自己发，AI 只是查询改写器。
 * 2. **没有 AI 也要能用**：端点未配置、超时、429、返回非法 JSON，一律退回本地规则解析，
 *    界面如实说明这一轮有没有用到 AI（`via` + `note`），不假装智能。
 *
 * 隐私：候选元数据只带片名/年份/类型；会话历史只存人话摘要不存模型原文；API Key 不在
 * `AppSettings` 里（设置整份随备份出门），它单独躺在 KV 且不在 KV 备份白名单内。
 */
import type { MediaType } from './media';

/** 助手能返回的全部动作。模型越界（别的 type、多字段、类型不对）一律判非法并回退规则搜索 */
export type AssistantAction =
  | {
      type: 'search';
      /** 真正投给搜索的关键词（已去掉年份/季号等硬条件） */
      query: string;
      /** AI 自述为什么这么找（界面展示，规则路径为 null） */
      reason: string | null;
      /** 硬性上映年份（本机侧再过滤一次，AI 说了不算） */
      year: number | null;
      /** 「X 年以后」 */
      yearAfter: number | null;
      /** 类型档位，取值受 `MediaType` 约束 */
      kind: MediaType | null;
    }
  | { type: 'recommend'; items: AssistantRecommendItem[] }
  | { type: 'clarify'; question: string }
  | { type: 'unsupported'; reason: string };

export interface AssistantRecommendItem {
  title: string;
  year: number | null;
  reason: string;
  /**
   * 本机片库里有没有这部：`null` = 没验（超出验证条数上限、用户中途取消、本地查询失败）。
   * 这是「推荐结果必须能映射回本机可搜索的标题」那条验收的落点——验不到就明说验不到。
   * 口径只覆盖**已入库的本地片库**：`false` 不等于「在线搜不到」，界面得把这两件事分开说。
   */
  hittable: boolean | null;
}

/** 一轮会话的历史条目：只存问题与一句话结论，模型原文与候选元数据一律不落库 */
export interface AssistantTurn {
  at: number;
  question: string;
  summary: string;
}

/** `AppSettings.ai`：端点与模型随备份出门（换机可复用），Key 不在这里——见文件头的隐私口径 */
export interface AiSettings {
  /** 总开关：关掉即零上行请求，助手只做本地规则解析 */
  enabled: boolean;
  /** OpenAI 兼容基址（填到 `/v1` 即可，不含 `/chat/completions`）；空 = 未配置 */
  baseUrl: string;
  /** 模型名；空 = 未配置 */
  model: string;
}

/** 随请求上行的唯一上下文（本机观看痕迹的精简投影），绝不含 id / 地址 / 路径 */
export interface AssistantCandidate {
  title: string;
  year: number | null;
  kind: MediaType | null;
}

/** `ask` 的对外结果：动作 + 这一轮是怎么来的 */
export interface AssistantAnswer {
  action: AssistantAction;
  via: 'ai' | 'rules';
  /** `via === 'rules'` 时的成因（未配置 / 超时 / 太频繁 / 响应不可信），界面念人话 */
  note: string | null;
  /** 规则解析出的硬条件，供界面把「本机又过滤了一遍」说清楚 */
  filters: { year: number | null; yearAfter: number | null; kind: MediaType | null };
}
