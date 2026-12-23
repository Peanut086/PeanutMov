/**
 * AI 客户端单测（F02）
 *
 * 这一层钉的是「密钥会不会从这扇门上漏出去」和「失败到底说没说清」：
 * 1. **Key 只在 header**：不进 URL、不进日志、不进 `readStatus()` 的返回值；
 * 2. **备份白名单不含它**：`ai-assistant-api-key` / `ai-assistant-turns` 两键都留在本机，
 *    这条钉子一旦变红就是安全评审事件，不是测试写错了；
 * 3. **Key 的空白被抹平**：整段从控制台复制来的 Key 带换行，HTTP 头会直接拼装失败，
 *    那个报错在日志里长得像端点坏了——所以在这一步就收掉；
 * 4. **一次就撤**：`retries: 0` 与整请求超时窗口是用户感知的一部分；
 * 5. **成因分得开**：429 / 401 / 5xx / 空内容 / 超时 / 取消 / 连不上各有各的话，
 *    超时与取消不能混成一句「失败了」（一个该换端点，一个什么都不用做）；
 * 6. **没配好就零上行**：关掉开关、基址不合法、没填模型名，三种都必须一次请求都不发。
 *
 * 网络层用替身（真发请求的那一层由 `httpClient` 自己的测试覆盖），设置与 KV 走真库——
 * 密钥的落库面与备份白名单就是这层要验的东西，替身掉它们等于没测。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const http = vi.hoisted(() => vi.fn());

vi.mock('@/sources/base/httpClient', () => ({ httpRequestWithMeta: http }));

import { chat, chatEndpointOf, getApiKey, readStatus, setApiKey } from '@/services/aiClientService';
import { settingsService } from '@/services/settingsService';
import { logger } from '@/shared/logger';
import { AppError } from '@/shared/errors';
import { AI_REQUEST_TIMEOUT_MS } from '@/shared/constants';
import {
  BACKUP_KV_EXACT_KEYS,
  BACKUP_KV_PREFIXES,
  KV_KEY_AI_ASSISTANT_API_KEY,
  KV_KEY_AI_ASSISTANT_TURNS,
  isBackupKvKey,
} from '@/db/kvKeys';
import { settingsForBackup } from '@/services/settingsService';
import { resetAll, readKv } from './helpers';

const SECRET = 'sk-test-1234567890-abcdefghijklmnop';

async function configure(ai: Partial<{ enabled: boolean; baseUrl: string; model: string }>): Promise<void> {
  await settingsService.update({ ai: { baseUrl: 'https://api.test/v1', model: 'm1', ...ai } });
}

function okBody(content: unknown = '{"type":"clarify","question":"想看哪一类"}') {
  return { status: 200, data: { choices: [{ message: { content } }] } };
}

beforeEach(async () => {
  await resetAll();
  vi.clearAllMocks();
  http.mockResolvedValue(okBody());
});

describe('端点拼装', () => {
  it('三种用户写法都归一条完整端点，且返回值里不含密钥', () => {
    expect(chatEndpointOf('https://api.x.com')).toBe('https://api.x.com/v1/chat/completions');
    expect(chatEndpointOf('https://api.x.com/v1')).toBe('https://api.x.com/v1/chat/completions');
    expect(chatEndpointOf('https://api.x.com/v1beta')).toBe('https://api.x.com/v1beta/chat/completions');
    expect(chatEndpointOf('https://api.x.com/v1/chat/completions')).toBe('https://api.x.com/v1/chat/completions');
    expect(chatEndpointOf('  https://api.x.com/v1///  ')).toBe('https://api.x.com/v1/chat/completions');
  });

  it('非 http(s) 一律判「不可用」，绝不把 file:// 或本地路径发出去', () => {
    expect(chatEndpointOf('')).toBeNull();
    expect(chatEndpointOf('ftp://api.x.com')).toBeNull();
    expect(chatEndpointOf('file:///sdcard/x')).toBeNull();
    expect(chatEndpointOf('api.x.com/v1')).toBeNull();
    expect(chatEndpointOf('javascript:alert(1)')).toBeNull();
  });
});

describe('密钥的存储面', () => {
  it('写入时抹平空白与换行，读出来是规整的那一份', async () => {
    expect(await setApiKey(`\n  ${SECRET}  \n`)).toBe(true);
    expect(await getApiKey()).toBe(SECRET);
    expect(await readKv<string>(KV_KEY_AI_ASSISTANT_API_KEY)).toBe(SECRET);
  });

  it('传空串即删除，返回「现在还有没有」而不是回显内容', async () => {
    await setApiKey(SECRET);
    expect(await setApiKey('   ')).toBe(false);
    expect(await getApiKey()).toBe('');
    expect(await readKv<unknown>(KV_KEY_AI_ASSISTANT_API_KEY)).toBeNull();
  });

  it('超长输入被截到 400，不把用户粘贴的一大段文本当密钥存下来', async () => {
    await setApiKey('k'.repeat(900));
    expect((await getApiKey()).length).toBe(400);
  });

  it('两把 AI 键都不在备份白名单里（换机需重填 Key，问答摘要也不随备份出门）', () => {
    expect(BACKUP_KV_EXACT_KEYS).not.toContain(KV_KEY_AI_ASSISTANT_API_KEY);
    expect(BACKUP_KV_EXACT_KEYS).not.toContain(KV_KEY_AI_ASSISTANT_TURNS);
    expect(BACKUP_KV_PREFIXES.some((prefix) => KV_KEY_AI_ASSISTANT_API_KEY.startsWith(prefix))).toBe(false);
    expect(BACKUP_KV_PREFIXES.some((prefix) => KV_KEY_AI_ASSISTANT_TURNS.startsWith(prefix))).toBe(false);
    expect(isBackupKvKey(KV_KEY_AI_ASSISTANT_API_KEY)).toBe(false);
    expect(isBackupKvKey(KV_KEY_AI_ASSISTANT_TURNS)).toBe(false);
  });

  it('密钥不在设置对象里，所以整份设置进备份也带不走它', async () => {
    await setApiKey(SECRET);
    const shape = JSON.stringify(settingsForBackup(await settingsService.get()));
    expect(shape).not.toContain(SECRET);
    expect(shape).not.toContain('api-key');
  });
});

describe('readStatus 只回答「有没有」', () => {
  it('配齐且开启才算 configured，关掉总开关立刻不算', async () => {
    await configure({});
    expect((await readStatus()).configured).toBe(true);
    await configure({ enabled: false });
    const off = await readStatus();
    expect(off.configured).toBe(false);
    expect(off.enabled).toBe(false);
  });

  it('基址不合法或模型名为空时 configured=false，但已存的 Key 仍如实报有', async () => {
    await configure({ baseUrl: 'not-a-url', model: '' });
    await setApiKey(SECRET);
    const status = await readStatus();
    expect(status.configured).toBe(false);
    expect(status.hasKey).toBe(true);
    expect(JSON.stringify(status)).not.toContain(SECRET);
  });
});

describe('上行请求的形状', () => {
  it('POST 到拼好的端点，带 Bearer 头与两段消息，且一次都不重试', async () => {
    await configure({});
    await setApiKey(SECRET);
    const outcome = await chat({ system: 'sys', user: 'usr' });
    expect(outcome.ok).toBe(true);
    expect(http).toHaveBeenCalledTimes(1);
    const [url, options] = http.mock.calls[0] as [string, Record<string, unknown>];
    expect(url).toBe('https://api.test/v1/chat/completions');
    expect(url).not.toContain(SECRET);
    expect(options.method).toBe('POST');
    expect(options.retries).toBe(0);
    expect(options.timeoutMs).toBe(AI_REQUEST_TIMEOUT_MS);
    expect(options.headers).toEqual({ 'Content-Type': 'application/json', Authorization: `Bearer ${SECRET}` });
    expect(JSON.parse(options.body as string)).toEqual({
      model: 'm1',
      temperature: 0.2,
      stream: false,
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'usr' },
      ],
    });
  });

  it('没存 Key 时不发 Authorization 头——匿名端点照样能问，也不至于带个空头出去', async () => {
    await configure({});
    await chat({ system: 'sys', user: 'usr' });
    const [, options] = http.mock.calls[0] as [string, Record<string, unknown>];
    expect(Object.keys(options.headers as Record<string, string>)).toEqual(['Content-Type']);
  });

  it('模型名两端空白不参与上行，避免“看着配了其实 404”', async () => {
    await configure({ model: '  gpt-4o-mini  ' });
    const outcome = await chat({ system: 's', user: 'u' });
    expect(outcome.ok === true && outcome.model).toBe('gpt-4o-mini');
    expect(JSON.parse((http.mock.calls[0] as [string, { body: string }])[1].body).model).toBe('gpt-4o-mini');
  });

  it('没配好 / 已关闭 / 起手就取消：三种情况一次请求都不发', async () => {
    const controller = new AbortController();
    controller.abort();
    await configure({ enabled: false });
    expect(await chat({ system: 's', user: 'u' })).toMatchObject({ ok: false, kind: 'unconfigured', message: 'AI 助手已关闭' });
    await configure({ enabled: true, baseUrl: '' });
    expect(await chat({ system: 's', user: 'u' })).toMatchObject({ kind: 'unconfigured', message: '还没配置可用端点' });
    await configure({ model: '' });
    expect(await chat({ system: 's', user: 'u' })).toMatchObject({ kind: 'unconfigured', message: '还没填写模型名' });
    await configure({ model: 'm1' });
    expect(await chat({ system: 's', user: 'u', signal: controller.signal })).toMatchObject({ kind: 'canceled' });
    expect(http).not.toHaveBeenCalled();
  });
});

describe('失败成因的分类', () => {
  it.each([
    [429, 'rate_limited'],
    [401, 'unauthorized'],
    [403, 'unauthorized'],
    [500, 'http'],
    [503, 'http'],
  ])('HTTP %i 归为 %s，不把状态码混成一句「请求失败」', async (status, kind) => {
    http.mockResolvedValue({ status, data: {} });
    await configure({});
    const outcome = await chat({ system: 's', user: 'u' });
    expect(outcome).toMatchObject({ ok: false, kind });
  });

  it('2xx 但结构不对也算失败：没有 choices、content 非字符串、只有空白', async () => {
    await configure({});
    for (const body of [
      { status: 200, data: {} },
      { status: 200, data: { choices: [] } },
      { status: 200, data: { choices: [{ message: { content: 42 } }] } },
      { status: 200, data: { choices: [{ message: { content: '   ' } }] } },
    ]) {
      http.mockResolvedValue(body);
      expect(await chat({ system: 's', user: 'u' })).toMatchObject({ ok: false, kind: 'empty' });
    }
  });

  it('超时与取消分开：E_TIMEOUT 说等了多少秒，E_ABORTED 说已取消', async () => {
    await configure({});
    http.mockRejectedValue(new AppError('E_TIMEOUT', '请求超时，请稍后重试'));
    const timeout = await chat({ system: 's', user: 'u' });
    expect(timeout).toMatchObject({ ok: false, kind: 'timeout' });
    expect(timeout.ok === false && timeout.message).toContain(String(Math.round(AI_REQUEST_TIMEOUT_MS / 1000)));

    http.mockRejectedValue(new AppError('E_ABORTED', '已取消'));
    expect(await chat({ system: 's', user: 'u' })).toMatchObject({ ok: false, kind: 'canceled' });
  });

  it('其余异常归「连不上」，且日志只写主机名与错误码——Key 与整条路径都不出现', async () => {
    await configure({});
    await setApiKey(SECRET);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    http.mockRejectedValue(new AppError('E_NETWORK', '炸了，响应体里有 ' + SECRET));

    const outcome = await chat({ system: 's', user: 'u' });
    expect(outcome).toMatchObject({ ok: false, kind: 'network' });
    expect(warn).toHaveBeenCalled();
    for (const call of warn.mock.calls) expect(JSON.stringify(call)).not.toContain(SECRET);
    warn.mockRestore();
  });

  it('异常不是 AppError 时也归网络失败，不往上抛（AI 是增强路径，抛错就阻塞搜索了）', async () => {
    await configure({});
    http.mockRejectedValue(new Error('突然炸了'));
    expect(await chat({ system: 's', user: 'u' })).toMatchObject({ ok: false, kind: 'network' });
  });
});
