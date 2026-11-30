/**
 * 网盘平台登录态读取（EXT 批次 24：静默失败收口）
 *
 * 原生 `readCookieFile` 被拒（存储权限缺失、/sdcard/TVBox 不可访问）时，旧实现把状态
 * 一律写成 `saved:false / verified:false`，页面显示「未登录」——用户只能得出"我得重新
 * 登录"的错误结论，而真正的问题是根本没读成功。现在区分三态：检测中 / 读取失败 / 未登录。
 */
import { createPinia, setActivePinia } from 'pinia';
import { mount, type VueWrapper } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const routerBack = vi.fn();
const toastMocks = vi.hoisted(() => ({
  success: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
}));

vi.mock('vue-router', () => ({
  useRouter: () => ({ back: routerBack }),
}));

vi.mock('@/composables/useToast', () => ({ useToast: () => toastMocks }));

vi.mock('@/services/netdiskConfig', () => ({
  writeNetdiskConfig: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/native/netdiskPlugin', () => ({
  Netdisk: {
    hasAllFilesAccess: vi.fn(),
    requestAllFilesAccess: vi.fn().mockResolvedValue(undefined),
    writeCookieFile: vi.fn().mockResolvedValue({ success: true, path: '' }),
    readCookieFile: vi.fn(),
    loginWebView: vi.fn(),
    backupCookieFile: vi.fn().mockResolvedValue({ success: true }),
    restoreCookieFile: vi.fn().mockResolvedValue({ success: true }),
  },
  loginWebView: vi.fn(),
  backupCookieFile: vi.fn().mockResolvedValue(true),
  restoreCookieFile: vi.fn().mockResolvedValue(true),
  writeCookieFile: vi.fn().mockResolvedValue('/sdcard/TVBox/quark_cookie.txt'),
}));

import NetdiskSettingsView from '@/views/NetdiskSettingsView.vue';
import { Netdisk, writeCookieFile } from '@/native/netdiskPlugin';
import { getAllPlatforms } from '@/services/netdiskPlatforms';

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

async function settle(times = 8): Promise<void> {
  for (let i = 0; i < times; i += 1) await flush();
}

function statusTexts(wrapper: VueWrapper): string[] {
  return wrapper.findAll('.platform-status').map((node) => node.text());
}

async function mountView(): Promise<VueWrapper> {
  const wrapper = mount(NetdiskSettingsView);
  await settle();
  return wrapper;
}

async function mountPasteView(): Promise<VueWrapper> {
  const wrapper = mount(NetdiskSettingsView, {
    global: {
      stubs: {
        BottomSheet: {
          props: ['modelValue', 'title'],
          template: '<div v-if="modelValue"><slot /></div>',
        },
      },
    },
  });
  await settle();
  return wrapper;
}

async function pasteCredential(wrapper: VueWrapper, key: string, value: string): Promise<void> {
  const index = getAllPlatforms().findIndex(platform => platform.key === key);
  await wrapper.findAll('.paste-cookie-link')[index].trigger('click');
  await wrapper.find('textarea').setValue(value);
  await wrapper.find('.paste-btn--confirm').trigger('click');
  await settle();
}

beforeEach(() => {
  setActivePinia(createPinia());
  routerBack.mockClear();
  toastMocks.success.mockClear();
  toastMocks.info.mockClear();
  toastMocks.error.mockClear();
  vi.mocked(Netdisk.hasAllFilesAccess).mockResolvedValue({ granted: true });
  vi.mocked(Netdisk.readCookieFile).mockReset();
  vi.mocked(writeCookieFile).mockReset().mockResolvedValue('/sdcard/TVBox/test.txt');
});

describe('NetdiskSettingsView 登录态三态（批次 24）', () => {
  it('读取被拒 → 显示「状态读取失败」，不再冒充「未登录」', async () => {
    vi.mocked(Netdisk.readCookieFile).mockRejectedValue(new Error('无法访问外部存储'));

    const wrapper = await mountView();
    const texts = statusTexts(wrapper);
    expect(texts).toHaveLength(8);
    for (const text of texts) {
      expect(text).toBe('状态读取失败');
    }
    expect(wrapper.findAll('.platform-status.error')).toHaveLength(8);
    // 未登录字样一次都不该出现
    expect(wrapper.text()).not.toContain('未登录');
  });

  it('文件确实不存在 → 仍显示「未登录」（不被误判成读取失败）', async () => {
    vi.mocked(Netdisk.readCookieFile).mockResolvedValue({ success: false, exists: false });

    const wrapper = await mountView();
    expect(statusTexts(wrapper)).toEqual([
      '未登录',
      '未登录',
      '未登录',
      '未登录',
      '未登录',
      '未登录',
      '未登录',
      '未登录',
    ]);
    expect(wrapper.findAll('.platform-status.error')).toHaveLength(0);
  });

  it('读取挂起时是「检测中…」，不预设任何结论', async () => {
    vi.mocked(Netdisk.readCookieFile).mockImplementation(() => new Promise(() => undefined));

    const wrapper = mount(NetdiskSettingsView);
    await settle(2);
    expect(statusTexts(wrapper)).toEqual([
      '检测中…',
      '检测中…',
      '检测中…',
      '检测中…',
      '检测中…',
      '检测中…',
      '检测中…',
      '检测中…',
    ]);
    wrapper.unmount();
  });

  it('夸克读到昵称 → 「已登录（昵称）」，其余平台只说已保存', async () => {
    vi.mocked(Netdisk.readCookieFile).mockImplementation(async ({ platform }) =>
      platform === 'quark'
        ? {
            success: true,
            exists: true,
            content: JSON.stringify({ nickname: '小明', member_type: 'VIP', cookie: 'cookie=1' }),
          }
        : { success: true, exists: true, content: 'cookie=1' },
    );

    const wrapper = await mountView();
    expect(statusTexts(wrapper)).toEqual([
      '已登录（小明）',
      'Cookie 已保存',
      'Cookie 已保存',
      'Cookie 已保存',
      'Cookie 已保存',
      'Cookie 已保存',
      'Cookie 已保存',
      'Cookie 已保存',
    ]);
    expect(wrapper.findAll('.platform-status.logged')).toHaveLength(1);
  });

  it('旧版 a/b cookie 文件仍可识别账号', async () => {
    vi.mocked(Netdisk.readCookieFile).mockImplementation(async ({ platform }) =>
      platform === 'quark'
        ? { success: true, exists: true, content: JSON.stringify({ a: '小明', b: 'VIP' }) }
        : { success: true, exists: false },
    );

    const wrapper = await mountView();
    expect(statusTexts(wrapper)[0]).toBe('已登录（小明）');
    expect(wrapper.findAll('.platform-status.logged')).toHaveLength(1);
  });

  it('手动粘贴夸克 Cookie 写入未知账号占位，仍保持账号未验证', async () => {
    let savedContent: string | undefined;
    vi.mocked(Netdisk.readCookieFile).mockImplementation(async ({ platform }) =>
      platform === 'quark' && savedContent
        ? { success: true, exists: true, content: savedContent }
        : { success: true, exists: false },
    );
    vi.mocked(writeCookieFile).mockImplementation(async (_platform, content) => {
      savedContent = content;
      return '/sdcard/TVBox/quark_cookie.txt';
    });
    const wrapper = mount(NetdiskSettingsView, {
      global: {
        stubs: {
          BottomSheet: {
            props: ['modelValue', 'title'],
            template: '<div v-if="modelValue"><slot /></div>',
          },
        },
      },
    });
    await settle();

    await wrapper.find('.paste-cookie-link').trigger('click');
    await wrapper.find('textarea').setValue('cookie=abc; token=redacted');
    await wrapper.find('.paste-btn--confirm').trigger('click');
    await settle();

    expect(writeCookieFile).toHaveBeenCalledWith(
      'quark',
      JSON.stringify({
        nickname: '未知账号',
        member_type: '0',
        cookie: 'cookie=abc; token=redacted',
        a: '未知账号',
        b: '0',
        c: 'cookie=abc; token=redacted',
      }),
    );
    expect(statusTexts(wrapper)[0]).toBe('已保存，账号未验证');
    expect(wrapper.findAll('.platform-status.logged')).toHaveLength(0);
    wrapper.unmount();
  });

  it('单个平台读失败只影响该卡片，其它平台状态照常', async () => {
    vi.mocked(Netdisk.readCookieFile).mockImplementation(async ({ platform }) => {
      if (platform === 'uc') throw new Error('读取挂了');
      return { success: true, exists: false };
    });

    const wrapper = await mountView();
    expect(statusTexts(wrapper)).toEqual([
      '未登录',
      '状态读取失败',
      '未登录',
      '未登录',
      '未登录',
      '未登录',
      '未登录',
      '未登录',
    ]);
    expect(wrapper.findAll('.platform-status.error')).toHaveLength(1);
  });
});

describe('NetdiskSettingsView 手动登录态兜底', () => {
  const jsonPlatforms = ['123', 'tianyi', 'ali', 'baidu', 'xunlei', 'guangya'] as const;

  beforeEach(() => {
    vi.mocked(Netdisk.readCookieFile).mockResolvedValue({ success: true, exists: false });
  });

  it.each(jsonPlatforms)('%s 拒绝把原始 Cookie 当成登录态 JSON', async key => {
    const wrapper = await mountPasteView();
    await pasteCredential(wrapper, key, 'cookie=abc; token=redacted');

    expect(writeCookieFile).not.toHaveBeenCalled();
    expect(toastMocks.error).toHaveBeenCalledWith(expect.stringContaining('JSON'));
    wrapper.unmount();
  });

  it.each([
    ['123', { AccessToken: 'token-123' }],
    ['tianyi', { accessToken: 'token-189' }],
    ['ali', { user: { access_token: 'token-ali' }, drive: { default_drive_id: 'drive-ali' } }],
    ['baidu', { cookie: 'cookie=baidu' }],
    ['xunlei', { token_resp: { access_token: 'token-xunlei' } }],
    ['guangya', { token_resp: { access_token: 'token-guangya' } }],
  ] as const)('%s 接受符合契约的登录态 JSON', async (key, payload) => {
    const wrapper = await mountPasteView();
    await pasteCredential(wrapper, key, JSON.stringify(payload));

    expect(writeCookieFile).toHaveBeenCalledWith(key, JSON.stringify(payload));
    expect(toastMocks.error).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it.each([
    ['ali', { user: { access_token: 'token-ali' } }],
    ['xunlei', { token_resp: {} }],
    ['guangya', { token_resp: { refresh_token: 'refresh-only' } }],
  ] as const)('%s 缺少必需字段时拒绝保存', async (key, payload) => {
    const wrapper = await mountPasteView();
    await pasteCredential(wrapper, key, JSON.stringify(payload));

    expect(writeCookieFile).not.toHaveBeenCalled();
    expect(toastMocks.error).toHaveBeenCalledWith('登录态 JSON 缺少该平台必需字段，请检查后重试');
    wrapper.unmount();
  });
});
