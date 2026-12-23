/**
 * F02：AI 客户端（OpenAI 兼容 `/chat/completions` 的最小调用面）
 *
 * 这一层只干三件事：拼端点、带 Key、把网络结果归成有限几种成因。它**不理解业务**——
 * 提示词由 `aiAssistantService` 组装，返回内容也原样以字符串交出，JSON 校验与回退在那一层。
 *
 * 三条硬口径：
 * 1. **Key 只在本模块露面**。它从 KV 直接读，拼进 `Authorization` 头，既不返回给调用方，
 *    也不进任何日志参数、错误 `detail`、异常消息（备份侧同理：本键不在 KV 备份白名单）。
 * 2. **一次就撤**。`retries: 0`——用户等的是一个答案，不是一条悄悄重跑三次的请求；
 *    失败立刻按成因退回规则解析，界面当场说明这一轮没用到 AI。
 * 3. **不发出去的东西比发出去的更重要**：本层没有能力带上播放 URL、Cookie、路径，
 *    因为调用方只能塞 `system` / `user` 两段文本，长度在上游已被 `AI_MAX_PROMPT_CHARS` 卡死。
 *
 * 超时与取消共用 `httpClient` 的同一个截止窗口（OPT-08 语义：整请求 N 秒，含读响应体）。
 */
import { AI_REQUEST_TIMEOUT_MS } from '@/shared/constants';
import { logger } from '@/shared/logger';
import { httpRequestWithMeta } from '@/sources/base/httpClient';
import { AppError } from '@/shared/errors';
import { kvRepo } from '@/db/repositories/kvRepo';
import { KV_KEY_AI_ASSISTANT_API_KEY } from '@/db/kvKeys';
import { settingsService } from './settingsService';

/** 一次调用的结局。失败带成人话（`message`），调用方只据此决定回退路径与界面文案 */
export type AiCallOutcome =
  | { ok: true; content: string; model: string; latencyMs: number }
  | { ok: false; kind: AiFailureKind; message: string };

export type AiFailureKind =
  | 'unconfigured'
  | 'canceled'
  | 'timeout'
  | 'rate_limited'
  | 'unauthorized'
  | 'http'
  | 'network'
  | 'empty';

export interface AiStatus {
  /** 端点与模型合法（不代表已联通，也不代表能出答案） */
  configured: boolean;
  /** 总开关（关掉即零上行） */
  enabled: boolean;
  /** 本机是否已存有 API Key（只回答有没有，不外泄内容） */
  hasKey: boolean;
  baseUrl: string;
  model: string;
}

/**
 * Key 的合法形状：可打印、无空白、限长。
 *
 * 收这一道是因为 Key 常被整段从控制台连着换行一起复制——带 `\n` 的 Key 会让 HTTP 头拼装
 * 直接报错（`Invalid header value`），而那个错误在 `logger` 里长得像端点坏了，很难归因。
 */
function normalizeKey(raw: string): string {
  return raw.trim().replace(/[\s]/g, '').slice(0, 400);
}

export async function getApiKey(): Promise<string> {
  const stored = await kvRepo.get<unknown>(KV_KEY_AI_ASSISTANT_API_KEY);
  return typeof stored === 'string' ? stored : '';
}

/** 写入 / 清空（传空串即删除）。返回「现在有没有 Key」，不回显内容 */
export async function setApiKey(raw: string): Promise<boolean> {
  const key = normalizeKey(raw);
  if (key === '') {
    await kvRepo.delete(KV_KEY_AI_ASSISTANT_API_KEY);
    return false;
  }
  await kvRepo.set(KV_KEY_AI_ASSISTANT_API_KEY, key);
  return true;
}

/**
 * 基址 → 完整的 chat 端点。
 *
 * 接受用户填 `https://api.xxx.com`、`.../v1`、甚至整条 `/chat/completions` 三种写法，
 * 因为这三家文档都这么教；不合法（非 http/https 或压根解析不了）返回 null 让上层报「未配置」。
 * 返回值里绝不含 Key——它走 header，不进 URL（AC：Key 不出现在请求 URL）。
 */
export function chatEndpointOf(baseUrl: string): string | null {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^\s]+$/i.test(trimmed)) return null;
  if (/\/chat\/completions$/i.test(trimmed)) return trimmed;
  const withVersion = /\/v\d+[a-z0-9]*$/i.test(trimmed) ? trimmed : `${trimmed}/v1`;
  return `${withVersion}/chat/completions`;
}

export async function readStatus(): Promise<AiStatus> {
  const settings = await settingsService.get();
  const ai = settings.ai;
  const baseUrl = ai?.baseUrl ?? '';
  const model = ai?.model ?? '';
  const key = await getApiKey();
  return {
    configured: Boolean(ai?.enabled) && chatEndpointOf(baseUrl) !== null && model.length > 0,
    enabled: ai?.enabled !== false,
    hasKey: key.length > 0,
    baseUrl,
    model,
  };
}

/** 只声明用到的那一格：兼容端点的响应体五花八门，按 `unknown` 逐层守比整表信任安全 */
interface AiChatBody {
  choices?: { message?: { content?: unknown } }[];
}

/**
 * 发起一轮补全。任何失败都归成 `AiCallOutcome`，不抛错——AI 是增强路径，
 * 抛错会让调用方为了「不阻塞搜索」再包一层 try，成因也就散了。
 */
export async function chat(params: {
  system: string;
  user: string;
  signal?: AbortSignal;
}): Promise<AiCallOutcome> {
  const settings = await settingsService.get();
  const ai = settings.ai;
  if (!ai?.enabled) return { ok: false, kind: 'unconfigured', message: 'AI 助手已关闭' };

  const endpoint = chatEndpointOf(ai.baseUrl);
  if (endpoint === null) return { ok: false, kind: 'unconfigured', message: '还没配置可用端点' };
  if (ai.model.trim() === '') return { ok: false, kind: 'unconfigured', message: '还没填写模型名' };
  if (params.signal?.aborted) return { ok: false, kind: 'canceled', message: '已取消' };

  const key = await getApiKey();
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (key.length > 0) headers.Authorization = `Bearer ${key}`;

  const startedAt = Date.now();
  try {
    const response = await httpRequestWithMeta<AiChatBody>(
      endpoint,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: ai.model.trim(),
          temperature: 0.2,
          stream: false,
          messages: [
            { role: 'system', content: params.system },
            { role: 'user', content: params.user },
          ],
        }),
        timeoutMs: AI_REQUEST_TIMEOUT_MS,
        retries: 0,
        throwOnHttpError: false,
        signal: params.signal,
      },
    );

    const status = response.status;
    if (status === 429) return { ok: false, kind: 'rate_limited', message: '这个端点限流了，稍后再问' };
    if (status === 401 || status === 403) {
      return { ok: false, kind: 'unauthorized', message: '端点拒绝了这次认证，检查 API Key 与模型名' };
    }
    if (status < 200 || status >= 300) {
      logger.warn('AI 端点返回异常状态', { host: hostOf(endpoint), status });
      return { ok: false, kind: 'http', message: `端点返回 ${status}` };
    }

    const content = response.data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || content.trim() === '') {
      return { ok: false, kind: 'empty', message: '端点没返回可用内容' };
    }
    return { ok: true, content, model: ai.model.trim(), latencyMs: Date.now() - startedAt };
  } catch (e) {
    const code = e instanceof AppError ? e.code : '';
    // 取消与超时在 httpClient 里是两个码（E_ABORTED / E_TIMEOUT），这里分开念：
    // 「你按了取消」和「端点 20 秒没回」用户的下一步动作完全不同。
    if (code === 'E_TIMEOUT') {
      return { ok: false, kind: 'timeout', message: `AI 响应超过 ${Math.round(AI_REQUEST_TIMEOUT_MS / 1000)} 秒` };
    }
    if (code === 'E_ABORTED' || code === 'E_CANCELED') {
      return { ok: false, kind: 'canceled', message: '已取消' };
    }
    // 只记错误码与主机名：整条 URL 会带着用户自配路径，异常消息可能夹带响应体片段
    logger.warn('AI 请求失败', { host: hostOf(endpoint), code: code || 'E_NETWORK' });
    return { ok: false, kind: 'network', message: '连不上这个端点，请检查网络或地址' };
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'unknown';
  }
}

export const aiClientService = { getApiKey, setApiKey, readStatus, chat, chatEndpointOf };
