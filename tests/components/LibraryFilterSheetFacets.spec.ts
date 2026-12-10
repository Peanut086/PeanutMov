/**
 * SE-02 批次 G：筛选弹层里的四维（题材 / 地区 / 演员 / 导演）。
 *
 * 服务层的比对口径在 `tests/unit/queryLocalLibraryFacets.spec.ts`、清单聚合在
 * `tests/unit/listLocalFacets.spec.ts`；这里只管表现层那三件会错的事：
 * 候选清单接没接上（含按根重取）、点了之后 `apply` 带不带那几个字段、
 * 以及两条截断与「一维都没采到」是不是各念各的句子。
 */
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  facets: {
    genre: [{ value: '剧情', count: 12 }],
    country: [{ value: '中国 大陆', count: 5 }],
    actor: [{ value: '张三', count: 3 }],
    director: [{ value: '李四', count: 2 }],
    metaTruncated: false,
    listTruncated: false,
  } as Record<string, unknown>,
  loadError: false,
}));

const libraryMocks = vi.hoisted(() => ({
  listLocalFacets: vi.fn(async () => {
    if (state.loadError) throw new Error('元数据读不到');
    return state.facets;
  }),
}));

vi.mock('@/services/libraryService', () => ({ libraryService: libraryMocks }));
vi.mock('@/services/localRootService', () => ({
  localRootService: { roots: { value: [] }, list: vi.fn(async () => []) },
}));

import LibraryFilterSheet from '@/components/library/LibraryFilterSheet.vue';
import { createDefaultLibraryQuery, type LibraryQuery } from '@/types/libraryQuery';

function query(patch: Partial<LibraryQuery> = {}): LibraryQuery {
  return { ...createDefaultLibraryQuery(), ...patch };
}

async function mountSheet(patch: Partial<LibraryQuery> = {}): Promise<VueWrapper> {
  const wrapper = mount(LibraryFilterSheet, {
    props: { modelValue: false, query: query(patch) },
    global: {
      stubs: {
        // 底部那两个按钮在 `#footer` 具名插槽里，替身得把它也渲染出来，否则点不到「应用」
        BottomSheet: {
          props: ['modelValue', 'title'],
          template: '<div class="sheet"><slot /><slot name="footer" /></div>',
        },
      },
    },
  });
  // 弹层的状态注入挂在 `modelValue` 的 watch 上（不是 `immediate`），照真实开法走一遍
  await wrapper.setProps({ modelValue: true });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  vi.clearAllMocks();
  state.loadError = false;
  state.facets = {
    genre: [{ value: '剧情', count: 12 }],
    country: [{ value: '中国 大陆', count: 5 }],
    actor: [{ value: '张三', count: 3 }],
    director: [{ value: '李四', count: 2 }],
    metaTruncated: false,
    listTruncated: false,
  };
});

/** 四维那一组的四个输入框，顺序与 `FACET_DIMS` 一致：题材 / 地区 / 演员 / 导演 */
function facetInputs(wrapper: VueWrapper): HTMLInputElement[] {
  return wrapper.findAll<HTMLInputElement>('.filter-facet__input').map((node) => node.element);
}

function facetRows(wrapper: VueWrapper) {
  return wrapper.findAll('.filter-facet');
}

describe('候选清单', () => {
  it('打开时取一次，并按根把结果铺成四行', async () => {
    const wrapper = await mountSheet({ rootId: 'lr:a' });

    expect(libraryMocks.listLocalFacets).toHaveBeenCalledWith('lr:a');
    const rows = facetRows(wrapper);
    expect(rows).toHaveLength(4);
    expect(rows[0].text()).toContain('剧情');
    expect(rows[0].text()).toContain('12');
    expect(rows[1].text()).toContain('中国 大陆');
    expect(rows[2].text()).toContain('张三');
    expect(rows[3].text()).toContain('李四');
  });

  it('改「本地目录」那一格时按新根重取：候选值域得跟着筛选范围走', async () => {
    const wrapper = await mountSheet({ rootId: 'lr:a' });

    await wrapper.findAll('.filter-chip').find((chip) => chip.text() === '全部目录')?.trigger('click');
    await flushPromises();

    expect(libraryMocks.listLocalFacets).toHaveBeenLastCalledWith(null);
  });

  it('取清单失败时说明原因，但输入框照样能用（不把筛选器变成死面板）', async () => {
    state.loadError = true;
    const wrapper = await mountSheet();

    expect(wrapper.text()).toContain('候选清单这次没取到');
    expect(facetInputs(wrapper)).toHaveLength(4);
  });

  it('四维一个都没采到时念「本库还没采到」，而不是留一排空白让人以为功能坏了', async () => {
    state.facets = { genre: [], country: [], actor: [], director: [], metaTruncated: false, listTruncated: false };
    const wrapper = await mountSheet();

    expect(wrapper.text()).toContain('本库还没采到这四维的任何标签');
  });

  it('两条截断各念各的句子，不合并成一句', async () => {
    state.facets = {
      genre: [{ value: '剧情', count: 1 }],
      country: [],
      actor: [],
      director: [],
      metaTruncated: true,
      listTruncated: true,
    };
    const hints = (await mountSheet()).findAll('.filter-hint').map((node) => node.text());

    expect(hints.some((text) => text.includes('这份候选清单没读全所有作品的元数据'))).toBe(true);
    expect(hints.some((text) => text.includes('每维只列最常见的若干项'))).toBe(true);
  });
});

describe('选中与提交', () => {
  it('点候选 chip 后 apply 带上那一项，再点一次回「不限」', async () => {
    const wrapper = await mountSheet();
    const chip = wrapper
      .findAll('.filter-facet')[0]
      .findAll('.filter-chip')
      .find((node) => node.text().startsWith('剧情'))!;

    await chip.trigger('click');
    await wrapper.find('.filter-actions__apply').trigger('click');
    expect(wrapper.emitted('apply')![0][0]).toMatchObject({ genre: '剧情' });

    await chip.trigger('click');
    await wrapper.find('.filter-actions__apply').trigger('click');
    expect(wrapper.emitted('apply')![1][0]).toMatchObject({ genre: null });
  });

  it('手输的值原样提交（只去首尾空白），与 chip 选中互不冲突', async () => {
    const wrapper = await mountSheet();
    const actorRow = facetRows(wrapper)[2];

    await actorRow.find('input').setValue('  王五  ');
    await wrapper.find('.filter-actions__apply').trigger('click');

    expect(wrapper.emitted('apply')![0][0]).toMatchObject({ actor: '王五' });
  });

  it('深链带来的值即使不在清单里也看得见：输入框镜像它，chip 计数也把它算进「应用（N）」', async () => {
    const wrapper = await mountSheet({ genre: '冷门题材' });

    expect(facetInputs(wrapper)[0].value).toBe('冷门题材');
    expect(wrapper.find('.filter-actions__apply').text()).toContain('应用（1）');
  });

  it('超长值不静默吃掉：那一维下面明说应用时不会按它筛', async () => {
    const wrapper = await mountSheet();

    await facetRows(wrapper)[0].find('input').setValue('剧'.repeat(41));
    await flushPromises();

    expect(wrapper.text()).toContain('应用时不会按它筛');
  });

  it('重置把四维的输入镜像一起清掉，别留半截字冒充已选', async () => {
    const wrapper = await mountSheet({ genre: '剧情' });

    await wrapper.find('.filter-actions .btn--secondary').trigger('click');

    expect(facetInputs(wrapper)[0].value).toBe('');
  });
});
