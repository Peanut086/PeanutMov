import { createPinia, setActivePinia } from 'pinia';
import { mount, type VueWrapper } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  routeQuery: {} as Record<string, string>,
  toast: { success: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: mocks.push, replace: mocks.replace, back: mocks.back }),
  useRoute: () => ({ query: mocks.routeQuery }),
}));
vi.mock('@/composables/useToast', () => ({ useToast: () => mocks.toast }));

import ImportSubscriptionView from '@/views/ImportSubscriptionView.vue';
import { useImportStore } from '@/stores/importStore';
import {
  createShareImportSession,
  discardShareImportSession,
  peekShareImportSession,
} from '@/services/shareImportSession';
import type { ImportPreview, ImportPreviewEntry, ImportResult } from '@/types';
import { resetAll } from '../unit/helpers';

function makeEntry(key: string): ImportPreviewEntry {
  return {
    key,
    name: `源 ${key}`,
    type: 'site',
    baseUrl: `https://${key}.example.com`,
    enabled: true,
    selected: true,
    valid: true,
    duplicateOf: null,
    warning: null,
    issues: [],
    normalized: {
      name: `源 ${key}`,
      type: 'site',
      baseUrl: `https://${key}.example.com`,
      pathPrefix: null,
      auth: { mode: 'none', username: null, password: null, token: null },
      headers: {},
      ext: null,
      enabled: true,
      sort: 0,
    },
  };
}

const PREVIEW: ImportPreview = {
  origin: 'url',
  sourceUrl: 'https://sub.example.com/a.json',
  fileName: null,
  fetchedAt: Date.now(),
  name: '我的订阅',
  total: 1,
  entries: [makeEntry('k1')],
  globalIssues: [],
  repos: [],
  lives: [],
};

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * ?url= 预填在 onMounted 里真实取网（happy-dom 下恒 DNS 失败），失败回调落在
 * openResult 手工注入 preview 之后就会把预览清空、「导入」按钮消失——红不红纯看时机。
 * 本组用例测的是导入结果面板，预取网直接断掉。
 */
function stubPrefillFetch(): void {
  vi.spyOn(useImportStore(), 'previewFromUrl').mockResolvedValue(undefined);
}

async function openResult(wrapper: VueWrapper, result: ImportResult): Promise<void> {
  vi.spyOn(useImportStore(), 'commit').mockResolvedValue(result);
  useImportStore().preview = PREVIEW;
  await settle();
  const button = wrapper.findAll('button').find((node) => node.text().replace(/\s+/g, '').startsWith('导入'));
  expect(button).toBeTruthy();
  await button!.trigger('click');
  await settle();
}

beforeEach(async () => {
  vi.clearAllMocks();
  discardShareImportSession();
  mocks.routeQuery = {};
  await resetAll();
});

describe('导入结果 · 口令入口继续查找', () => {
  it('口令入口导入成功：主按钮回搜索，并标记继续', async () => {
    const session = createShareImportSession('#code#', '三体', 'https://sub.example.com/a.json');
    mocks.routeQuery = { url: session.sourceUrl, shareImport: String(session.id) };
    setActivePinia(createPinia());
    stubPrefillFetch();
    const wrapper = mount(ImportSubscriptionView);
    await settle();
    await openResult(wrapper, { success: 1, skipped: 0, failed: 0, sourceIds: ['s1'], issues: [] });

    const primary = wrapper.find('.import-result__btn.btn--primary');
    expect(primary.text()).toContain('继续查找《三体》');
    await primary.trigger('click');
    await settle();

    expect(peekShareImportSession(session.id)?.continueToSearch).toBe(true);
    expect(mocks.back.mock.calls.length + mocks.replace.mock.calls.length).toBeGreaterThan(0);
  });

  it('没有实际导入：不显示继续查找', async () => {
    const session = createShareImportSession('#code#', '三体', 'https://sub.example.com/a.json');
    mocks.routeQuery = { url: session.sourceUrl, shareImport: String(session.id) };
    setActivePinia(createPinia());
    stubPrefillFetch();
    const wrapper = mount(ImportSubscriptionView);
    await settle();
    await openResult(wrapper, { success: 0, skipped: 1, failed: 0, sourceIds: [], issues: [] });

    expect(wrapper.find('.import-result__btn.btn--primary').text()).toBe('知道了');
    expect(wrapper.find('.import-result').text()).not.toContain('继续查找');
  });

  it('普通订阅入口：保持原来的「完成」按钮', async () => {
    setActivePinia(createPinia());
    const wrapper = mount(ImportSubscriptionView);
    await settle();
    await openResult(wrapper, { success: 1, skipped: 0, failed: 0, sourceIds: ['s1'], issues: [] });

    expect(wrapper.find('.import-result__btn.btn--primary').text()).toBe('完成');
    expect(wrapper.find('.import-result').text()).not.toContain('继续查找');
  });
});
