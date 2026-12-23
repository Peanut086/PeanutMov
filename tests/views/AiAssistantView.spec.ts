/**
 * AI 助手页装配单测（F02）
 *
 * 服务层整体替身，这一层只钉页面上的规矩：
 * 1. **本机再过一遍硬条件**：AI/规则给出的年份与类型档由 `matchHardFilters`（真函数）过滤搜索结果，
 *    不是把源站返回的条数原样摆出来；
 * 2. **同一时刻只许一轮在飞**：换问题先断上一轮，旧结果不许盖到新结果上面；离开页面同样断掉；
 * 3. **只跳详情，不起播不下载**：点海报唯一的外发动作是 `/detail/:id`；
 * 4. **点推荐片名不再问一次 AI**：那是一条纯本机的关键词搜索，成本与上行都为零；
 * 5. **Key 的界面承诺**：读出来只有「已保存 / 尚未保存」，输入框是 password，
 *    留空即不改动，清空必须过一次危险确认——否则改个模型名就把密钥抹了。
 */
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  push: vi.fn(),
  confirm: vi.fn<(input: unknown) => Promise<boolean>>(async () => true),
  toastError: vi.fn(),
  readStatus: vi.fn(),
  setApiKey: vi.fn(),
  ask: vi.fn(),
  listTurns: vi.fn(),
  clearTurns: vi.fn(),
  search: vi.fn(),
  load: vi.fn(),
  updateAi: vi.fn(),
}));

const aiSettings = vi.hoisted(() => ({ enabled: true, baseUrl: 'https://api.test/v1', model: 'm1' }));

vi.mock('vue-router', () => ({
  useRoute: () => ({ params: {}, query: {} }),
  useRouter: () => ({ push: h.push, replace: vi.fn(), back: vi.fn() }),
}));
vi.mock('@/stores/uiStore', () => ({ useUiStore: () => ({ confirm: h.confirm }) }));
vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ success: vi.fn(), error: h.toastError, info: vi.fn(), action: vi.fn() }),
}));
vi.mock('@/stores/settingsStore', () => ({
  useSettingsStore: () => ({ ai: aiSettings, load: h.load, updateAi: h.updateAi }),
}));
vi.mock('@/services/aiClientService', () => ({
  readStatus: h.readStatus,
  setApiKey: h.setApiKey,
}));
vi.mock('@/services/libraryService', () => ({ libraryService: { search: h.search } }));
vi.mock('@/services/aiAssistantService', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/services/aiAssistantService');
  const service = { ask: h.ask, listTurns: h.listTurns, clearTurns: h.clearTurns };
  return { matchHardFilters: actual.matchHardFilters, aiAssistantService: service, ...service };
});

import AiAssistantView from '@/views/AiAssistantView.vue';
import AssistantResultList from '@/components/ai/AssistantResultList.vue';
import BottomSheet from '@/components/common/BottomSheet.vue';
import EmptyState from '@/components/common/EmptyState.vue';
import ErrorState from '@/components/common/ErrorState.vue';
import PosterGrid from '@/components/media/PosterGrid.vue';
import ToggleSwitch from '@/components/common/ToggleSwitch.vue';
import { setApiKey } from '@/services/aiClientService';
import { AppError } from '@/shared/errors';

import type { AssistantAnswer, AssistantTurn, MediaItem } from '@/types';

function itemOf(index: number, over: Partial<MediaItem> = {}): MediaItem {
  return {
    id: `mock:item-${index}~x`,
    sourceId: 'mock',
    sourceItemId: `item-${index}`,
    title: `影片 ${index}`,
    originalTitle: null,
    type: 'series',
    year: 2023,
    area: null,
    genres: [],
    tags: [],
    rating: null,
    posterUrl: null,
    backdropUrl: null,
    description: null,
    durationSec: null,
    episodeCount: null,
    titleLower: `影片 ${index}`,
    isDemo: false,
    cachedAt: 0,
    updatedAt: 0,
    ...over,
  };
}

function searchAnswer(query = '漫长的季节', filters: AssistantAnswer['filters'] = { year: null, yearAfter: 2020, kind: 'series' }): AssistantAnswer {
  return {
    action: { type: 'search', query, reason: null, year: filters.year, yearAfter: filters.yearAfter, kind: filters.kind },
    via: 'ai',
    note: null,
    filters,
  };
}

function turnOf(text: string, at: number): AssistantTurn {
  return { at, question: `问${text}`, summary: `答${text}` };
}

async function mountView(): Promise<VueWrapper> {
  const wrapper = mount(AiAssistantView, {
    global: {
      stubs: {
        AppHeader: { template: '<div class="header"><slot name="actions" /></div>' },
        BottomSheet: { template: '<div class="sheet"><slot /></div>' },
      },
    },
  });
  await flushPromises();
  return wrapper;
}

function buttonOf(wrapper: VueWrapper, label: string) {
  const found = wrapper.findAll('button').find((node) => node.text().trim() === label);
  if (!found) throw new Error(`找不到按钮：${label}`);
  return found;
}

/** 在飞期间「问一问」会改字成「解析中…」，按位置取才拿得到同一个按钮 */
function askButton(wrapper: VueWrapper) {
  return wrapper.find('.ai-ask__actions .btn--primary');
}

/** Key 的真实形状：一个本机存着的东西，写进去就有、清掉就没有，界面只看得见这两态 */
let keyStored = '';

beforeEach(() => {
  vi.clearAllMocks();
  keyStored = '';
  aiSettings.enabled = true;
  aiSettings.baseUrl = 'https://api.test/v1';
  aiSettings.model = 'm1';
  h.confirm.mockResolvedValue(true);
  h.readStatus.mockImplementation(async () => ({
    configured: aiSettings.enabled && aiSettings.baseUrl.length > 0 && aiSettings.model.length > 0,
    enabled: aiSettings.enabled,
    hasKey: keyStored.length > 0,
    baseUrl: aiSettings.baseUrl,
    model: aiSettings.model,
  }));
  h.setApiKey.mockImplementation(async (raw: string) => {
    keyStored = raw.trim();
    return keyStored.length > 0;
  });
  h.ask.mockResolvedValue(searchAnswer());
  h.listTurns.mockResolvedValue([]);
  h.search.mockResolvedValue({ items: [itemOf(1), itemOf(2)], total: 2, truncated: false });
});

describe('起手式', () => {
  it('挂载即拉设置与状态，历史一次读完倒序摆出（最近的在最上面）', async () => {
    h.listTurns.mockResolvedValue([turnOf('旧', 1_000), turnOf('新', 2_000)]);
    const wrapper = await mountView();
    expect(h.load).toHaveBeenCalled();
    expect(wrapper.text()).toContain('问新');
    expect(wrapper.text().indexOf('问新')).toBeLessThan(wrapper.text().indexOf('问旧'));
  });

  it('没问题时两个动作按钮都禁用，免得空跑一轮', async () => {
    const wrapper = await mountView();
    expect(buttonOf(wrapper, '问一问').attributes('disabled')).not.toBeUndefined();
    expect(buttonOf(wrapper, '只用本地规则').attributes('disabled')).not.toBeUndefined();
    await wrapper.find('textarea').setValue('   ');
    expect(buttonOf(wrapper, '问一问').attributes('disabled')).not.toBeUndefined();
  });
});

describe('问一句话之后', () => {
  it('把搜索词投进本机各源，并按硬条件再过一遍（不符的年份不许留下）', async () => {
    h.search.mockResolvedValue({
      items: [itemOf(1, { year: 2023 }), itemOf(2, { year: 2019 }), itemOf(3, { year: null })],
      total: 3,
      truncated: false,
    });
    const wrapper = await mountView();
    await wrapper.find('textarea').setValue('找一部像《漫长的季节》的悬疑剧，2020 年以后');
    await buttonOf(wrapper, '问一问').trigger('click');
    await flushPromises();

    expect(h.ask.mock.calls[0][0]).toBe('找一部像《漫长的季节》的悬疑剧，2020 年以后');
    expect(h.search).toHaveBeenCalledWith(expect.objectContaining({ keyword: '漫长的季节' }));
    const grid = wrapper.findComponent(PosterGrid);
    expect(grid.exists()).toBe(true);
    expect((grid.props('items') as MediaItem[]).map((item) => item.id)).toEqual(['mock:item-1~x']);
  });

  it('退回规则时界面写的是本地规则解析 + 成因，不冒充 AI', async () => {
    h.ask.mockResolvedValue({ ...searchAnswer('科幻'), via: 'rules', note: '还没配置可用的 AI 端点，这一轮走本地规则' });
    const wrapper = await mountView();
    await wrapper.find('textarea').setValue('推荐几部科幻');
    await buttonOf(wrapper, '问一问').trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain('本地规则解析');
    expect(wrapper.text()).toContain('还没配置可用的 AI 端点');
  });

  it('「只用本地规则」把 localOnly 传下去，其余流程一致', async () => {
    const wrapper = await mountView();
    await wrapper.find('textarea').setValue('随便来一部');
    await buttonOf(wrapper, '只用本地规则').trigger('click');
    await flushPromises();
    expect(h.ask.mock.calls[0][1]).toMatchObject({ localOnly: true });
    expect(h.search).toHaveBeenCalled();
  });

  it('clarify 这类不搜的动作就只有一句话，不发一次搜索', async () => {
    h.ask.mockResolvedValue({
      action: { type: 'clarify', question: '想看国产还是日韩？' },
      via: 'ai',
      note: null,
      filters: { year: null, yearAfter: null, kind: null },
    });
    const wrapper = await mountView();
    await wrapper.find('textarea').setValue('推荐一部剧');
    await buttonOf(wrapper, '问一问').trigger('click');
    await flushPromises();
    expect(wrapper.find('.assistant-result__speech').text()).toBe('想看国产还是日韩？');
    expect(h.search).not.toHaveBeenCalled();
    const list = wrapper.findComponent(AssistantResultList);
    expect(list.props('answer')).toMatchObject({ via: 'ai', action: { type: 'clarify' } });
    expect(list.props('items')).toEqual([]);
    expect(list.props('searching')).toBe(false);
  });
});

describe('一轮只许一个人在飞', () => {
  it('没落地前按钮是禁用的；换下一个动作会把上一轮的取消信号断掉', async () => {
    const askSignals: AbortSignal[] = [];
    const searchSignals: AbortSignal[] = [];
    h.ask.mockImplementation(async (_question: string, opts: { signal: AbortSignal }) => {
      askSignals.push(opts.signal);
      await new Promise((resolve) => setTimeout(resolve, 20));
      return {
        action: { type: 'recommend', items: [{ title: '白夜追凶', year: 2017, reason: '', hittable: null }] },
        via: 'ai',
        note: null,
        filters: { year: null, yearAfter: null, kind: null },
      };
    });
    h.search.mockImplementation(async (params: { signal: AbortSignal }) => {
      searchSignals.push(params.signal);
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { items: [], total: 0, truncated: false };
    });

    const wrapper = await mountView();
    await wrapper.find('textarea').setValue('推荐几部');
    await askButton(wrapper).trigger('click');
    expect(askButton(wrapper).attributes('disabled')).not.toBeUndefined();

    await new Promise((resolve) => setTimeout(resolve, 40));
    await flushPromises();
    expect(wrapper.find('.assistant-recommend__title').exists()).toBe(true);

    await wrapper.find('.assistant-recommend__title').trigger('click');
    expect(askSignals[0].aborted).toBe(true);
    expect(searchSignals).toHaveLength(1);
    wrapper.unmount();
    expect(searchSignals[0].aborted).toBe(true);
  });

  it('离开页面时把在飞的那一轮断掉，不留下后台请求', async () => {
    let captured: AbortSignal | null = null;
    h.ask.mockImplementation((_q: string, opts: { signal: AbortSignal }) => {
      captured = opts.signal;
      return new Promise(() => undefined);
    });
    const wrapper = await mountView();
    await wrapper.find('textarea').setValue('吊着的问句');
    await askButton(wrapper).trigger('click');
    await flushPromises();
    expect((captured as unknown as AbortSignal).aborted).toBe(false);
    wrapper.unmount();
    expect((captured as unknown as AbortSignal).aborted).toBe(true);
  });
});

describe('点结果只做「看一眼」', () => {
  it('点海报进详情，唯一的外发导航就是 /detail', async () => {
    const wrapper = await mountView();
    await wrapper.find('textarea').setValue('漫长的季节');
    await buttonOf(wrapper, '问一问').trigger('click');
    await flushPromises();
    const grid = wrapper.findComponent(PosterGrid);
    await grid.vm.$emit('select', itemOf(7, { title: '某部' }));
    expect(h.push).toHaveBeenCalledTimes(1);
    expect(h.push).toHaveBeenCalledWith('/detail/mock%3Aitem-7~x');
  });

  it('点推荐片名是纯本机搜索：不再问 AI，也不带任何硬条件', async () => {
    h.ask.mockResolvedValue({
      action: {
        type: 'recommend',
        items: [{ title: '白夜追凶', year: 2017, reason: '同类硬核悬疑', hittable: null }],
      },
      via: 'ai',
      note: null,
      filters: { year: null, yearAfter: null, kind: null },
    });
    const wrapper = await mountView();
    await wrapper.find('textarea').setValue('推荐几部');
    await buttonOf(wrapper, '问一问').trigger('click');
    await flushPromises();
    expect(h.ask).toHaveBeenCalledTimes(1);

    h.search.mockClear();
    await wrapper.find('.assistant-recommend__title').trigger('click');
    await flushPromises();
    expect(h.ask).toHaveBeenCalledTimes(1);
    expect(h.search).toHaveBeenCalledWith(expect.objectContaining({ keyword: '白夜追凶' }));
    expect(wrapper.text()).toContain('直接按这个片名搜本机各源');
  });

  it('空态里的「去搜索页」把同一个词再走一遍本机搜索，不再麻烦 AI', async () => {
    h.search.mockResolvedValue({ items: [], total: 0, truncated: false });
    const wrapper = await mountView();
    await wrapper.find('textarea').setValue('查无此片');
    await buttonOf(wrapper, '问一问').trigger('click');
    await flushPromises();
    expect(wrapper.findComponent(EmptyState).exists()).toBe(true);

    await wrapper.findComponent(EmptyState).vm.$emit('action');
    await flushPromises();
    expect(h.ask).toHaveBeenCalledTimes(1);
    expect(h.search).toHaveBeenCalledTimes(2);
    expect(h.search).toHaveBeenLastCalledWith(expect.objectContaining({ keyword: '漫长的季节' }));
    expect(wrapper.text()).toContain('直接按这个片名搜本机各源');
  });

  it('搜索报错给重试，重试沿用同一份意图与硬条件再搜一次', async () => {
    const wrapper = await mountView();
    await wrapper.find('textarea').setValue('漫长的季节');
    await buttonOf(wrapper, '问一问').trigger('click');
    await flushPromises();
    // 先成功一轮，再把搜索打成失败，专注重试链路
    h.search.mockRejectedValueOnce(new Error('源站全挂'));
    await wrapper.find('textarea').setValue('再问一次');
    await buttonOf(wrapper, '问一问').trigger('click');
    await flushPromises();

    const state = wrapper.findComponent(ErrorState);
    expect(state.exists()).toBe(true);
    h.search.mockClear();
    h.ask.mockClear();
    await state.vm.$emit('retry');
    await flushPromises();
    expect(h.ask).not.toHaveBeenCalled();
    expect(h.search).toHaveBeenCalledTimes(1);
    expect(h.search).toHaveBeenCalledWith(expect.objectContaining({ keyword: '漫长的季节' }));
  });
});

describe('端点设置', () => {
  it('Key 输入框是 password，屏上只有「尚未保存 / 已保存」这一格布尔，永不出明文', async () => {
    const wrapper = await mountView();
    await buttonOf(wrapper, '端点设置').trigger('click');
    const key = wrapper.find('input[type="password"]');
    expect(key.exists()).toBe(true);
    expect(key.attributes('placeholder')).toBe('粘贴你的 Key');
    expect(wrapper.text()).toContain('尚未保存。');

    await setApiKey('sk-screen-never-shows');
    const second = await mountView();
    await buttonOf(second, '端点设置').trigger('click');
    await flushPromises();
    expect(second.find('input[type="password"]').attributes('placeholder')).toContain('已保存（留空即不改动）');
    expect(second.text()).toContain('已在本机保存。');
    expect(second.text()).not.toContain('sk-screen-never-shows');
    expect((second.find('input[type="password"]').element as HTMLInputElement).value).toBe('');
  });

  it('只改模型名不会碰 Key：留空即不改动', async () => {
    await setApiKey('sk-keep-me');
    h.setApiKey.mockClear();
    const wrapper = await mountView();
    await buttonOf(wrapper, '端点设置').trigger('click');
    const inputs = wrapper.findAll('.ai-config__input');
    await inputs[1].setValue('deepseek-chat');
    await buttonOf(wrapper, '保存').trigger('click');
    await flushPromises();

    expect(h.updateAi).toHaveBeenCalledWith({ enabled: true, baseUrl: 'https://api.test/v1', model: 'deepseek-chat' });
    expect(h.setApiKey).not.toHaveBeenCalled();
    expect(buttonOf(wrapper, '保存').exists()).toBe(true);
  });

  it('填了 Key 才写入，写成功后清空输入框并刷新「已保存」', async () => {
    const wrapper = await mountView();
    await buttonOf(wrapper, '端点设置').trigger('click');
    const key = wrapper.find('input[type="password"]');
    await key.setValue('  sk-secret-value  ');
    await buttonOf(wrapper, '保存').trigger('click');
    await flushPromises();

    expect(h.setApiKey).toHaveBeenCalledWith('  sk-secret-value  ');
    expect((wrapper.find('input[type="password"]').element as HTMLInputElement).value).toBe('');
    expect(wrapper.text()).toContain('已在本机保存。');
  });

  it('保存抛错时念一句人话，弹层不静默关闭', async () => {
    h.updateAi.mockRejectedValueOnce(new AppError('E_DB', '写库失败'));
    const wrapper = await mountView();
    await buttonOf(wrapper, '端点设置').trigger('click');
    await buttonOf(wrapper, '保存').trigger('click');
    await flushPromises();
    expect(h.toastError).toHaveBeenCalledWith('写库失败');
    expect(wrapper.findComponent(BottomSheet).exists()).toBe(true);
  });

  it('关掉总开关立刻落库，并且说明「一个请求都不发」', async () => {
    const wrapper = await mountView();
    await buttonOf(wrapper, '端点设置').trigger('click');
    expect(wrapper.text()).toContain('关掉后一个请求都不发');
    await wrapper.findComponent(ToggleSwitch).vm.$emit('update:model-value', false);
    expect(h.updateAi).toHaveBeenCalledWith({ enabled: false });
  });

  it('清除 Key 必须过确认；确认后写空串，取消则原样保留', async () => {
    await setApiKey('sk-to-be-cleared');
    h.setApiKey.mockClear();
    const wrapper = await mountView();
    await buttonOf(wrapper, '端点设置').trigger('click');
    expect(wrapper.text()).toContain('清除已存的 Key');
    h.confirm.mockResolvedValueOnce(false);
    await buttonOf(wrapper, '清除已存的 Key').trigger('click');
    await flushPromises();
    expect(h.confirm).toHaveBeenCalledWith(expect.objectContaining({ danger: true }));
    expect(h.setApiKey).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain('已在本机保存。');

    await buttonOf(wrapper, '清除已存的 Key').trigger('click');
    await flushPromises();
    expect(h.setApiKey).toHaveBeenCalledWith('');
    expect(wrapper.text()).toContain('尚未保存。');
  });
});

describe('问答摘要的清除', () => {
  it('确认后才清，清完列表消失；取消时一个字都不动', async () => {
    h.listTurns.mockResolvedValue([turnOf('一', 1_000)]);
    const wrapper = await mountView();
    expect(wrapper.text()).toContain('最近的问答');

    h.confirm.mockResolvedValueOnce(false);
    await buttonOf(wrapper, '清空').trigger('click');
    await flushPromises();
    expect(h.clearTurns).not.toHaveBeenCalled();
    expect(wrapper.text()).toContain('问一');

    h.listTurns.mockResolvedValue([]);
    await buttonOf(wrapper, '清空').trigger('click');
    await flushPromises();
    expect(h.clearTurns).toHaveBeenCalledTimes(1);
    expect(wrapper.text()).not.toContain('最近的问答');
  });
});
