import { beforeEach, describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({
  hasAccess: vi.fn(),
  readCookieFile: vi.fn(),
}));

vi.mock('@/native/netdiskPlugin', () => ({
  hasAllFilesAccess: native.hasAccess,
  Netdisk: { readCookieFile: native.readCookieFile },
}));

import {
  diagnoseNetdiskLogin,
  describeNetdiskLoginFailure,
  type NetdiskLoginDiagnosis,
} from '@/services/netdiskLoginGuard';
import {
  beginNetdiskLoginRetry,
  clearNetdiskLoginRetry,
  markNetdiskLoginSaved,
  peekNetdiskLoginRetry,
} from '@/services/netdiskLoginRetry';

function target() {
  return {
    mediaId: 'M1',
    sourceId: 'S1',
    lineName: '夸克线路',
    episodeId: 'S1-e3',
    episodeNumber: 3,
    platformKey: 'quark',
  };
}

beforeEach(() => {
  native.hasAccess.mockReset();
  native.readCookieFile.mockReset();
  clearNetdiskLoginRetry();
});

describe('诊断网盘登录失败（N1）', () => {
  it('缺少所有文件访问权限：优先于平台和凭据检查，不读文件', async () => {
    native.hasAccess.mockResolvedValue(false);
    const diagnosis = await diagnoseNetdiskLogin('quark');
    expect(diagnosis).toEqual({ status: 'no-access', platformKey: 'quark', platformName: '夸克网盘' });
    expect(native.readCookieFile).not.toHaveBeenCalled();
    const prompt = describeNetdiskLoginFailure(diagnosis);
    expect(prompt.title).toBe('存储权限缺失');
    expect(prompt.confirmText).toBe('去授权');
  });

  it('有权限但无法确认平台：返回 unknown-platform，不拿任何平台凭据下结论', async () => {
    native.hasAccess.mockResolvedValue(true);
    const diagnosis = await diagnoseNetdiskLogin(null);
    expect(diagnosis).toEqual({ status: 'unknown-platform', platformKey: null, platformName: null });
    expect(native.readCookieFile).not.toHaveBeenCalled();
    const prompt = describeNetdiskLoginFailure(diagnosis);
    expect(prompt.title).toBe('无法确认该线路使用的网盘');
    expect(prompt.confirmText).toBe('去网盘设置');
  });

  it('凭据文件不存在或内容为空 → not-saved', async () => {
    native.hasAccess.mockResolvedValue(true);
    native.readCookieFile.mockResolvedValueOnce({ success: true, exists: false });
    expect((await diagnoseNetdiskLogin('ali')).status).toBe('not-saved');
    native.readCookieFile.mockResolvedValueOnce({ success: true, exists: true, content: '' });
    const diagnosis = await diagnoseNetdiskLogin('ali');
    expect(diagnosis.status).toBe('not-saved');
    const prompt = describeNetdiskLoginFailure(diagnosis);
    expect(prompt.title).toBe('阿里云盘未登录');
    expect(prompt.confirmText).toBe('去登录');
  });

  it('原生读取成功=false 或抛错 → read-error（不冒充未登录）', async () => {
    native.hasAccess.mockResolvedValue(true);
    native.readCookieFile.mockResolvedValueOnce({ success: false, exists: false });
    const failed = await diagnoseNetdiskLogin('quark');
    expect(failed.status).toBe('read-error');
    expect(describeNetdiskLoginFailure(failed).title).toBe('网盘登录信息读取失败');

    native.readCookieFile.mockRejectedValueOnce(new Error('存储不可用'));
    expect((await diagnoseNetdiskLogin('quark')).status).toBe('read-error');
  });

  it('凭据已保存：只说已有本地凭据，提示可能是登录态失效', async () => {
    native.hasAccess.mockResolvedValue(true);
    native.readCookieFile.mockResolvedValueOnce({ success: true, exists: true, content: 'cookie=1' });
    const diagnosis = await diagnoseNetdiskLogin('quark');
    expect(diagnosis).toEqual({ status: 'saved', platformKey: 'quark', platformName: '夸克网盘' });
    const prompt = describeNetdiskLoginFailure(diagnosis);
    expect(prompt.title).toBe('夸克网盘登录态可能已失效');
    expect(prompt.message).toContain('可能是登录态已过期');
    expect(prompt.confirmText).toBe('去登录');
  });

  it('五态提示都有可行动主按钮，且文案互不相同', () => {
    const statuses: NetdiskLoginDiagnosis['status'][] = [
      'no-access',
      'unknown-platform',
      'not-saved',
      'read-error',
      'saved',
    ];
    const prompts = statuses.map((status) =>
      describeNetdiskLoginFailure({ status, platformKey: 'quark', platformName: '夸克网盘' }),
    );
    for (const prompt of prompts) {
      expect(prompt.title.length).toBeGreaterThan(0);
      expect(prompt.message.length).toBeGreaterThan(0);
      expect(prompt.confirmText.length).toBeGreaterThan(0);
    }
    expect(new Set(prompts.map((p) => p.title)).size).toBe(statuses.length);
  });
});

describe('跨页网盘登录重试会话（N1）', () => {
  it('登记后处于 awaiting-login，可读回完整目标', () => {
    beginNetdiskLoginRetry(target());
    expect(peekNetdiskLoginRetry()).toEqual({ ...target(), phase: 'awaiting-login' });
  });

  it('保存的是另一个平台：不置为 ready，也不返回目标（避免回错页）', () => {
    beginNetdiskLoginRetry(target());
    expect(markNetdiskLoginSaved('ali')).toBeNull();
    expect(peekNetdiskLoginRetry()?.phase).toBe('awaiting-login');
  });

  it('保存平台一致：置为 ready 并返回目标供设置页跳回详情', () => {
    beginNetdiskLoginRetry(target());
    const retry = markNetdiskLoginSaved('quark');
    expect(retry).toMatchObject({ mediaId: 'M1', sourceId: 'S1', episodeNumber: 3, phase: 'ready' });
    expect(peekNetdiskLoginRetry()?.phase).toBe('ready');
  });

  it('发起时无法确认平台：保存任意平台都可置为 ready 并记录实际平台', () => {
    beginNetdiskLoginRetry({ ...target(), platformKey: null });
    const retry = markNetdiskLoginSaved('baidu');
    expect(retry?.phase).toBe('ready');
    expect(retry?.platformKey).toBe('baidu');
  });

  it('没有会话时保存不产生目标；clear 后会话彻底消失', () => {
    expect(markNetdiskLoginSaved('quark')).toBeNull();
    beginNetdiskLoginRetry(target());
    markNetdiskLoginSaved('quark');
    clearNetdiskLoginRetry();
    expect(peekNetdiskLoginRetry()).toBeNull();
  });
});
