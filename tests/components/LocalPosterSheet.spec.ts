/**
 * 换封面面板的界面接线（MD-03 批次 C）：`LocalPosterSheet.vue`。
 *
 * 候选口径与落库在 `tests/unit/localPosterService.spec.ts`（真 IndexedDB），盖过推断与搬家跟文件
 * 在 `tests/unit/localWorksProjection.spec.ts`。这里只钉面板那四条界面纪律有没有真落到界面上：
 *
 * 1. **只列可用的图，但要说有几张取不到**——不列进来是对的，悄悄少列是骗人；
 * 2. **「当前使用」按生效结果标**（`currentFileId`），不按「指定表里有没有行」标；
 * 3. **两种空态要分开说**：目录里没图 vs 有图但都取不到，用户的下一步动作完全不同；
 * 4. **换图与恢复自动都等收起才落到卡片**，所以选完当场说「收起后生效」，收起时才请一次整根重建，
 *    没写过一次都不请。
 *
 * 缩略图故意走**真的** `useLocalPosterUrls`，只把 `localPosterCache` 换成桩：面板与列表共用同一份
 * 地址缓存这件事是这批的设计要点，用假 composable 就测不到了。
 */
import { flushPromises, mount, type DOMWrapper, type VueWrapper } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listChoices: vi.fn(),
  pick: vi.fn(),
  reset: vi.fn(),
  requestRefresh: vi.fn(),
}));

vi.mock('@/services/localPosterService', () => ({ localPosterService: mocks }));

const cacheMock = vi.hoisted(() => ({
  urlOf: vi.fn(),
  clearMemory: vi.fn(),
  cachedCount: vi.fn(() => 0),
  stats: vi.fn(() => ({ loads: 0, bytes: 0, failures: 0, missingFile: 0 })),
}));

vi.mock('@/services/localPosterCache', () => ({ localPosterCache: cacheMock }));

import LocalPosterSheet from '@/components/library/LocalPosterSheet.vue';
import type { LocalPosterCandidate } from '@/services/localPosterResolver';
import type { LocalPosterChoices } from '@/services/localPosterService';
import type { LocalPosterTarget } from '@/types/libraryQuery';

const TARGET: LocalPosterTarget = { rootId: 'lr:a', dirPath: '沙丘', title: '沙丘' };

function candidate(name: string, over: Partial<LocalPosterCandidate> = {}): LocalPosterCandidate {
  const relativePath = `沙丘/${name}`;
  return {
    fileId: `f:${relativePath}`,
    revision: 1,
    name,
    relativePath,
    ...over,
  };
}

function choicesOf(over: Partial<LocalPosterChoices> = {}): LocalPosterChoices {
  return {
    candidates: [],
    imageCount: 0,
    unusableCount: 0,
    truncated: false,
    currentFileId: null,
    ...over,
  };
}

const X = candidate('x.jpg');
const Y = candidate('y.jpg', { revision: 3 });
const Z = candidate('z.jpg');

function mountSheet(rootName: string | null = '影视库'): VueWrapper {
  return mount(LocalPosterSheet, {
    props: { modelValue: false, target: TARGET, rootName },
    global: {
      stubs: {
        BottomSheet: {
          props: ['modelValue', 'title'],
          template: '<div class="sheet"><slot /><slot name="footer" /></div>',
        },
        LoadingSpinner: true,
      },
    },
  });
}

/** 生产路径永远是「关着挂载 → 打开」：`load()` 挂在那个 `watch` 上，两步都走一遍才测得到 */
async function open(wrapper: VueWrapper): Promise<void> {
  await wrapper.setProps({ modelValue: true });
  await flushPromises();
}

function cellOf(wrapper: VueWrapper, name: string): DOMWrapper<Element> {
  const cell = wrapper.findAll('.ps-cell').find((c) => c.find('.ps-name').text() === name);
  if (!cell) throw new Error(`面板里没有「${name}」这一格`);
  return cell;
}

async function clickCell(wrapper: VueWrapper, name: string): Promise<void> {
  await cellOf(wrapper, name).find('.ps-pick').trigger('click');
  await flushPromises();
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listChoices.mockResolvedValue(choicesOf({ candidates: [X, Y], imageCount: 2 }));
  mocks.pick.mockResolvedValue(true);
  mocks.reset.mockResolvedValue(undefined);
  cacheMock.urlOf.mockImplementation(async (ref: { fileId: string }) => `blob:${ref.fileId}`);
});

describe('读取与披露', () => {
  it('打开时读的是 target 那一格（根 + 目录），格子按候选顺序排', async () => {
    const wrapper = mountSheet();
    await open(wrapper);

    expect(mocks.listChoices).toHaveBeenCalledWith('lr:a', '沙丘');
    expect(wrapper.findAll('.ps-name').map((n) => n.text())).toEqual(['x.jpg', 'y.jpg']);
    // 有地址就出图，不留那块破折号占位
    expect(wrapper.findAll('.ps-thumb img').map((i) => i.attributes('src'))).toEqual([
      `blob:${X.fileId}`,
      `blob:${Y.fileId}`,
    ]);
  });

  it('取不到的图不列进来，但要说有几张：悄悄少列等于骗人', async () => {
    mocks.listChoices.mockResolvedValue(
      choicesOf({ candidates: [X], imageCount: 4, unusableCount: 3 }),
    );
    const wrapper = mountSheet();
    await open(wrapper);

    expect(wrapper.findAll('.ps-cell')).toHaveLength(1);
    expect(wrapper.text()).toContain('另有 3 张现在取不到');
  });

  it('触顶时说明只列了前面一部分', async () => {
    mocks.listChoices.mockResolvedValue(choicesOf({ candidates: [X, Y], truncated: true }));
    const wrapper = mountSheet();
    await open(wrapper);

    expect(wrapper.find('.ps-warn').text()).toContain('只列了前面一部分');
  });

  it('地址读回来的那张才出图：定论取不到的仍是破折号占位', async () => {
    cacheMock.urlOf.mockImplementation(async (ref: { fileId: string }) =>
      ref.fileId === Y.fileId ? null : `blob:${ref.fileId}`,
    );
    const wrapper = mountSheet();
    await open(wrapper);

    expect(cellOf(wrapper, 'x.jpg').find('.ps-thumb img').exists()).toBe(true);
    expect(cellOf(wrapper, 'y.jpg').find('.ps-thumb img').exists()).toBe(false);
    expect(cellOf(wrapper, 'y.jpg').find('.ps-thumb-mark').text()).toBe('—');
  });

  it('归属名取不到时不拿 rootId 凑数，改成中性那句', async () => {
    const wrapper = mountSheet(null);
    await open(wrapper);

    expect(wrapper.find('.ps-intro').text()).not.toContain('lr:a');
    expect(wrapper.find('.ps-intro').text()).toContain('这里列的是这个目录里的图片');
  });

  it('换目录再打开会重读，且上一份候选不留在这格屏幕上', async () => {
    const wrapper = mountSheet();
    await open(wrapper);
    expect(wrapper.findAll('.ps-cell')).toHaveLength(2);

    await wrapper.setProps({ modelValue: false });
    mocks.listChoices.mockResolvedValue(choicesOf({ candidates: [Z], imageCount: 1 }));
    await wrapper.setProps({ target: { ...TARGET, dirPath: '士兵突击', title: '士兵突击' } });
    // 重读还没结算前必须是空态而不是旧图：留着一排上一目录的封面会让人挑错作品
    await wrapper.setProps({ modelValue: true });
    expect(wrapper.findAll('.ps-cell')).toHaveLength(0);
    await flushPromises();

    expect(mocks.listChoices).toHaveBeenLastCalledWith('lr:a', '士兵突击');
    expect(wrapper.findAll('.ps-name').map((n) => n.text())).toEqual(['z.jpg']);
  });

  it('目录里没图与有图但都取不到，说的是两句话', async () => {
    const none = mountSheet();
    mocks.listChoices.mockResolvedValue(choicesOf());
    await open(none);
    expect(none.find('.ps-empty').text()).toContain('这个目录里还没有图片');
    expect(none.find('.ps-grid').exists()).toBe(false);

    mocks.listChoices.mockResolvedValue(choicesOf({ imageCount: 3 }));
    const blocked = mountSheet();
    await open(blocked);
    expect(blocked.find('.ps-empty').text()).toContain('现在都取不到');
  });
});

describe('「当前使用」按生效结果标', () => {
  it('标在命中 currentFileId 的那一格，不是第一格', async () => {
    mocks.listChoices.mockResolvedValue(
      choicesOf({ candidates: [X, Y], imageCount: 2, currentFileId: Y.fileId }),
    );
    const wrapper = mountSheet();
    await open(wrapper);

    expect(cellOf(wrapper, 'y.jpg').find('.ps-pick').attributes('aria-pressed')).toBe('true');
    expect(cellOf(wrapper, 'x.jpg').find('.ps-pick').attributes('aria-pressed')).toBe('false');
    expect(cellOf(wrapper, 'y.jpg').find('.ps-tag--ok').text()).toBe('当前使用');
    expect(wrapper.find('.ps-current').text()).toContain('y.jpg');
  });

  it('还没指定过时说明「自动挑的那张」，且不给恢复入口', async () => {
    const wrapper = mountSheet();
    await open(wrapper);

    expect(wrapper.find('.ps-current--auto').text()).toContain('还没手动指定过');
    expect(wrapper.text()).not.toContain('恢复自动挑选');
  });

  it('指定落在一张现在取不到的图上：不把「当前使用」挂到候选里，只说这张已不在候选', async () => {
    mocks.listChoices.mockResolvedValue(
      choicesOf({ candidates: [X, Y], imageCount: 2, currentFileId: 'f:沙丘/已删.jpg' }),
    );
    const wrapper = mountSheet();
    await open(wrapper);

    expect(wrapper.findAll('.ps-tag--ok')).toHaveLength(0);
    expect(wrapper.find('.ps-current').text()).toContain('这张图已不在候选里');
    // 恢复入口仍然给：那张指定得撤掉，否则卡片永远停在「你指定过」
    expect(wrapper.find('.ps-actions').text()).toContain('恢复自动挑选');
  });
});

describe('写指定与恢复自动', () => {
  it('点一张：按 target 的根 + 目录 + 那张的 fileId 写，并当场说「收起后生效」', async () => {
    const wrapper = mountSheet();
    await open(wrapper);
    await clickCell(wrapper, 'x.jpg');

    expect(mocks.pick).toHaveBeenCalledWith('lr:a', '沙丘', X.fileId);
    expect(wrapper.find('.ps-notice').text()).toContain('已选「x.jpg」');
    expect(wrapper.find('.ps-notice').text()).toContain('收起面板后');
    // 写完重读一次，让「当前使用」跟着挪
    expect(mocks.listChoices).toHaveBeenCalledTimes(2);
  });

  it('点的就是当前那张：不重复写库', async () => {
    mocks.listChoices.mockResolvedValue(
      choicesOf({ candidates: [X, Y], imageCount: 2, currentFileId: X.fileId }),
    );
    const wrapper = mountSheet();
    await open(wrapper);
    await clickCell(wrapper, 'x.jpg');

    expect(mocks.pick).not.toHaveBeenCalled();
    expect(wrapper.find('.ps-notice').exists()).toBe(false);
  });

  it('那张已不在索引里时照实说「没有保存」，不算脏', async () => {
    mocks.pick.mockResolvedValueOnce(false);
    const wrapper = mountSheet();
    await open(wrapper);
    await clickCell(wrapper, 'x.jpg');

    expect(wrapper.find('.ps-notice').text()).toContain('已经不在索引里了，指定没有保存');
    await wrapper.setProps({ modelValue: false });
    expect(mocks.requestRefresh).not.toHaveBeenCalled();
  });

  it('写库抛错时不崩面板，给一句可重试的话', async () => {
    mocks.pick.mockRejectedValueOnce(new Error('事务挂了'));
    const wrapper = mountSheet();
    await open(wrapper);
    await clickCell(wrapper, 'x.jpg');

    expect(wrapper.find('.ps-notice').text()).toContain('可以再试一次');
  });

  it('「恢复自动挑选」按当前那张撤指定，并说明收起后卡片跟着变', async () => {
    mocks.listChoices.mockResolvedValue(
      choicesOf({ candidates: [X, Y], imageCount: 2, currentFileId: Y.fileId }),
    );
    const wrapper = mountSheet();
    await open(wrapper);
    await wrapper.find('.ps-actions button:not(.ps-close)').trigger('click');
    await flushPromises();

    expect(mocks.reset).toHaveBeenCalledWith('lr:a', '沙丘');
    expect(wrapper.find('.ps-notice').text()).toContain('已恢复自动挑选');
  });
});

describe('收起时才请一次整根重建', () => {
  it('只开只看：一次都不请，卡片那次折叠省下', async () => {
    const wrapper = mountSheet();
    await open(wrapper);
    await wrapper.find('.ps-close').trigger('click');
    await wrapper.setProps({ modelValue: false });

    // 面板自己不拥有开合状态，只报「要关」
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([false]);
    expect(mocks.requestRefresh).not.toHaveBeenCalled();
  });

  it('一个会话换三张也只在下拉收起时请一次', async () => {
    const wrapper = mountSheet();
    await open(wrapper);
    for (const c of [X, Y, Z]) {
      mocks.listChoices.mockResolvedValue(
        choicesOf({ candidates: [X, Y, Z], imageCount: 3, currentFileId: c.fileId }),
      );
      await clickCell(wrapper, `${c.name}`);
    }
    expect(mocks.pick).toHaveBeenCalledTimes(3);
    expect(mocks.requestRefresh).not.toHaveBeenCalled();

    await wrapper.setProps({ modelValue: false });
    expect(mocks.requestRefresh).toHaveBeenCalledTimes(1);
    expect(mocks.requestRefresh).toHaveBeenCalledWith('lr:a');
  });

  it('面板与列表共用同一份地址缓存：同一张图重读不重新派活', async () => {
    const wrapper = mountSheet();
    await open(wrapper);
    await clickCell(wrapper, 'x.jpg');

    expect(cacheMock.urlOf).toHaveBeenCalledTimes(2);
    expect(cacheMock.urlOf.mock.calls.map((c) => c[0]?.fileId)).toEqual([X.fileId, Y.fileId]);
  });
});
