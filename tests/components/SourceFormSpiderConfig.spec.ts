/**
 * 源表单编辑爬虫源时不得清掉爬虫配置（批次 D）
 *
 * 用户报的原始症状是「编辑一个 .jar 源改个名字，测试连接就说没有 jar 文件」——
 * 成因在两处叠在一起：`buildInput()` 对非 CMS 源一律返回 `ext: null`，而
 * `sourceService.update()` 对显式 null 是真覆盖（只有不带这个键才保留旧值）。
 * 于是「改名」=「把 jar 地址、类名、初始化参数整格抹掉」，源就此调不起来。
 *
 * 这里锁三件事：
 * ① 提交与测试连接的载荷都把 `ext` 原样带回（含 initExt，网盘 cookie 也在这格里）；
 * ② 只读配置卡把 jar 地址 / 类名摆出来给人看，但**不渲染 initExt 内容**——
 *    它常裹着网盘凭据，备份侧已把这列为已知边界 A4，界面不该把它抄出来；
 * ③ 把类型卡改走时给出明确告警（改类型等于让爬虫引擎接管不了这个源），
 *    但 ext 仍然保留，避免"试了一下别的类型"就把源弄坏。
 */
import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';

import SourceForm from '@/components/source/SourceForm.vue';
import type { Source, SourceInput } from '@/types';

const JAR_URL = 'https://example.com/live/2024.jar;md5;bb155c3f0133bbce4756ad52003f5968';
const INIT_EXT = 'http://127.0.0.1:8801|cookie|quark_token=SECRET_VALUE';

function makeSpiderSource(): Source {
  const now = Date.now();
  return {
    id: 'src-spider',
    key: 'csp_XBPQ',
    name: '4K 爬虫源',
    type: 'spider',
    enabled: true,
    builtin: false,
    sort: 1,
    baseUrl: 'https://example.com/live/2024.jar',
    pathPrefix: null,
    auth: { mode: 'none', username: null, password: null, token: null },
    headers: {},
    ext: {
      kind: 'jar',
      api: 'csp_XBPQ',
      jarUrl: JAR_URL,
      initExt: INIT_EXT,
      searchable: true,
    },
    subscriptionId: 'sub-1',
    warning: null,
    health: 'ok',
    healthCheckedAt: null,
    lastErrorCode: null,
    createdAt: now,
    updatedAt: now,
  };
}

function mountForm(source: Source | null) {
  return mount(SourceForm, { props: { source } });
}

describe('SourceForm 编辑爬虫源', () => {
  it('只读配置卡显示 jar 地址与类名，但不显示初始化参数内容', async () => {
    const wrapper = mountForm(makeSpiderSource());
    const card = wrapper.get('.spider-config');
    expect(card.text()).toContain('Jar');
    expect(card.text()).toContain(JAR_URL);
    expect(card.text()).toContain('csp_XBPQ');
    expect(card.text()).toContain('已配置');
    expect(wrapper.text(), 'initExt 里常是网盘凭据，不能抄到界面上').not.toContain('SECRET_VALUE');
    expect(wrapper.text()).not.toContain('quark_token');
  });

  it('爬虫源在类型卡里回显为「爬虫源」并摆在首位', () => {
    const wrapper = mountForm(makeSpiderSource());
    const first = wrapper.findAll('.type-card')[0];
    expect(first.text()).toContain('爬虫源');
    expect(first.classes()).toContain('type-card--active');
  });

  it('只改名字就提交：ext 整格原样带回，不被清空', async () => {
    const wrapper = mountForm(makeSpiderSource());
    await wrapper.get('#source-name').setValue('4K 爬虫源（改名）');
    await wrapper.get('form').trigger('submit');

    const input = wrapper.emitted('submit')?.[0]?.[0] as SourceInput;
    expect(input.name).toBe('4K 爬虫源（改名）');
    expect(input.type).toBe('spider');
    expect(input.ext).toMatchObject({ kind: 'jar', api: 'csp_XBPQ', jarUrl: JAR_URL, initExt: INIT_EXT });
  });

  it('测试连接也带上爬虫配置（否则探活必然报缺 jar）', async () => {
    const wrapper = mountForm(makeSpiderSource());
    await wrapper.findAll('button').find((b) => b.text().includes('测试连接'))!.trigger('click');

    const input = wrapper.emitted('test')?.[0]?.[0] as SourceInput;
    expect(input.ext?.jarUrl).toBe(JAR_URL);
    expect(input.ext?.api).toBe('csp_XBPQ');
  });

  it('换到别的类型：给出告警，但配置仍保留，源没被弄坏', async () => {
    const wrapper = mountForm(makeSpiderSource());
    const siteCard = wrapper
      .findAll('.type-card')
      .find((card) => card.text().includes('站点'))!;
    await siteCard.trigger('click');

    expect(wrapper.get('.field__warn').text()).toContain('爬虫引擎');
    await wrapper.get('form').trigger('submit');
    const input = wrapper.emitted('submit')?.[0]?.[0] as SourceInput;
    expect(input.type).toBe('site');
    expect(input.ext?.jarUrl, '类型换走了也不该顺手清掉 jar 配置').toBe(JAR_URL);
  });

  it('非爬虫源不受影响：仍然不带 ext', async () => {
    const site: Source = { ...makeSpiderSource(), type: 'site', ext: null };
    const wrapper = mountForm(site);
    expect(wrapper.find('.spider-config').exists()).toBe(false);

    await wrapper.get('form').trigger('submit');
    const input = wrapper.emitted('submit')?.[0]?.[0] as SourceInput;
    expect(input.ext).toBeNull();
  });
});
