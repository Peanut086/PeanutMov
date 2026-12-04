/**
 * B7③：源管理页对「公网明文」源的提示
 *
 * 平台侧网段白名单写不出来（见 `tests/unit/cleartextRisk.spec.ts`），风险告知落在界面上。
 * 这里钉两个落点：
 * 1. 源列表行——公网 http 才有角标，局域网 http 与 https 都没有（349 条源里
 *    大半是局域网/回环地址，误报等于把提示刷成噪音）；
 * 2. 源表单——填公网 http 地址时出说明行，地址本身非法时不出（报错优先，别叠两条）。
 */
import { createPinia, setActivePinia } from 'pinia';
import { mount, type VueWrapper } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ success: vi.fn(), info: vi.fn(), error: vi.fn(), warn: vi.fn() }),
}));

import SourceManageSection from '@/components/source/SourceManageSection.vue';
import SourceForm from '@/components/source/SourceForm.vue';
import { sourceRepo } from '@/db/repositories/sourceRepo';
import { useSourceStore } from '@/stores/sourceStore';
import type { Source } from '@/types';

import { resetAll } from '../unit/helpers';

function makeSource(id: string, baseUrl: string): Source {
  const now = Date.now();
  return {
    id,
    key: id,
    name: id,
    type: 'site',
    enabled: true,
    builtin: false,
    sort: 0,
    baseUrl,
    pathPrefix: null,
    auth: { mode: 'none', username: null, password: null, token: null },
    headers: {},
    ext: null,
    subscriptionId: null,
    warning: null,
    health: 'unknown',
    healthCheckedAt: null,
    lastErrorCode: null,
    autoDisabledAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

async function mountSection(...sources: Source[]): Promise<VueWrapper> {
  setActivePinia(createPinia());
  for (const source of sources) await sourceRepo.save(source);
  const wrapper = mount(SourceManageSection);
  await useSourceStore().load();
  await settle();
  return wrapper;
}

beforeEach(async () => {
  vi.clearAllMocks();
  await resetAll();
});

describe('源列表的公网明文角标（B7③）', () => {
  it('公网 http 源有角标，局域网 http 与 https 源都没有', async () => {
    const wrapper = await mountSection(
      makeSource('public-http', 'http://cms.example.com/api.php/provide/vod'),
      makeSource('lan-http', 'http://192.168.31.20:8096'),
      makeSource('public-https', 'https://cms.example.com/api.php/provide/vod'),
    );
    const chips = wrapper.findAll('.source-manage__http');
    expect(chips).toHaveLength(1);
    expect(chips[0]!.text().replace(/\s+/g, '')).toBe('公网明文');
    expect(chips[0]!.attributes('title')).toContain('https');
  });

  it('正控制：同网段相邻地址一起进列表，也只有公网那条带角标', async () => {
    const wrapper = await mountSection(
      makeSource('cgnat-public', 'http://100.128.0.1/vod.json'),
      makeSource('cgnat-private', 'http://100.64.0.1/vod.json'),
    );
    const rows = wrapper.findAll('.source-manage__row');
    expect(rows).toHaveLength(2);
    const marked = rows.filter((row) => row.find('.source-manage__http').exists());
    expect(marked).toHaveLength(1);
    expect(marked[0]!.text()).toContain('100.128.0.1');
  });
});

describe('源表单的公网明文说明（B7③）', () => {
  function mountForm(): VueWrapper {
    setActivePinia(createPinia());
    return mount(SourceForm, { props: { source: null } });
  }

  it('填公网 http 地址出说明，改成 https 或局域网地址即消失', async () => {
    const wrapper = mountForm();
    const input = wrapper.get('#source-url');
    await input.setValue('http://cms.example.com/api.php/provide/vod');
    const warn = wrapper.find('.field__warn');
    expect(warn.exists(), '公网 http 必须有明文说明').toBe(true);
    expect(warn.text()).toContain('明文');
    await input.setValue('https://cms.example.com/api.php/provide/vod');
    expect(wrapper.find('.field__warn').exists()).toBe(false);
    await input.setValue('http://nas:8096');
    expect(wrapper.find('.field__warn').exists()).toBe(false);
  });

  it('地址非法时只报错，不叠一条明文提示', async () => {
    const wrapper = mountForm();
    await wrapper.get('#source-url').setValue('http//broken');
    await wrapper.get('#source-url').trigger('blur');
    expect(wrapper.find('.field__error').exists()).toBe(true);
    expect(wrapper.find('.field__warn').exists()).toBe(false);
  });
});
