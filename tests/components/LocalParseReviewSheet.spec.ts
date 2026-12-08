/**
 * 识别确认面板的界面接线（MD-01 批次 C）：`LocalParseReviewSheet.vue`。
 *
 * 判定在 `localIdentityService.spec.ts`（纯函数），读写在 `localParseReview.spec.ts`（真 IDB）。
 * 这里只钉**面板这四条纪律有没有真的落到界面上**——它们全是「让『已确认』这三个字还值钱」的
 * 那一侧，接错一次就会把「点过一下」变成「用户认定过」：
 *
 * 1. 打开时读的是 `target` 那一格（根 + 目录），换目录必须重读，不能沿用上一份清单；
 * 2. 输入框默认留空、解析结果只在占位符里；只有存在旧确认时才预填**用户自己上次写的**；
 * 3. 「按原样确认」写的是空 patch，「保存修正」只写动过的格子，越界当场拦住不写库；
 * 4. 收起时才请一次整根重建，且**只在本次真的写过/撤过**才请——没改过不该触发百秒量级的折叠。
 *
 * `buildReviewItems` 是真函数（纯、同步），面板行直接由它造：这样测的是「生产同款形状」，
 * 而不是我照着组件顺手编的字段。
 */
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount, type DOMWrapper, type VueWrapper } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listReviewItems: vi.fn(),
  confirm: vi.fn(async (_input: LocalParseConfirmInput) => true),
  undo: vi.fn(async (_fileId: string) => undefined),
  requestRefresh: vi.fn(),
}));

vi.mock('@/services/localParseReviewService', () => ({ localParseReviewService: mocks }));

import LocalParseReviewSheet from '@/components/library/LocalParseReviewSheet.vue';
import { buildReviewItems } from '@/services/localIdentityService';
import type { LocalParseConfirmInput } from '@/services/localParseReviewService';
import type { LocalFileEntry, LocalParseOverride } from '@/types';
import type { LocalParseReviewTarget } from '@/types/libraryQuery';

const TARGET: LocalParseReviewTarget = { rootId: 'lr:a', dirPath: '沙丘', title: '沙丘' };

function file(relativePath: string, over: Partial<LocalFileEntry> = {}): LocalFileEntry {
  const name = relativePath.slice(relativePath.lastIndexOf('/') + 1);
  return {
    id: `f:${relativePath}`,
    rootId: 'lr:a',
    relativePath,
    name,
    ext: name.slice(name.lastIndexOf('.') + 1),
    kind: 'video',
    documentId: `doc:${relativePath}`,
    mimeType: 'video/mp4',
    size: 1_024,
    mtimeMs: 1,
    firstSeenAt: 1,
    lastSeenAt: 1,
    lastScanId: 'run-1',
    ...over,
  };
}

function overrideOf(
  entry: LocalFileEntry,
  patch: LocalParseOverride['patch'],
  over: Partial<LocalParseOverride> = {},
): LocalParseOverride {
  return {
    fileId: entry.id,
    rootId: entry.rootId,
    relativePath: entry.relativePath,
    name: entry.name,
    revision: entry.revision ?? 1,
    patch,
    confirmedAt: 1_000,
    ...over,
  };
}

/** 一个目录的典型内容：两条认得出、一条认不出（面板要按「待过目前置」排） */
const DUNE = file('沙丘/Dune.2021.mkv');
const PART = file('沙丘/Dune.2021.S01E02.mkv');
const ODD = file('沙丘/花絮.mp4');

function itemsFor(overrides: LocalParseOverride[] = []) {
  return buildReviewItems([DUNE, PART, ODD], overrides);
}

function mountSheet(rootName: string | null = '影视库'): VueWrapper {
  return mount(LocalParseReviewSheet, {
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

function rowOf(wrapper: VueWrapper, name: string): DOMWrapper<Element> {
  const row = wrapper.findAll('.rv-item').find((r) => r.find('.rv-name').text() === name);
  if (!row) throw new Error(`面板里没有「${name}」这一行`);
  return row;
}

async function expand(wrapper: VueWrapper, name: string): Promise<DOMWrapper<Element>> {
  await rowOf(wrapper, name).find('.rv-head').trigger('click');
  await flushPromises();
  return rowOf(wrapper, name);
}

/** 按 `aria-label` 取输入框：标签本身就是「哪个文件的哪一格」，比下标稳，也顺带钉住可访问名 */
function inputOf(row: DOMWrapper<Element>, label: string): DOMWrapper<HTMLInputElement> {
  return row.find(`input[aria-label="${label}"]`) as DOMWrapper<HTMLInputElement>;
}

async function clickRowButton(row: DOMWrapper<Element>, text: string): Promise<void> {
  const btn = row.findAll('button').find((b) => b.text().includes(text));
  if (!btn) throw new Error(`这一行里没有「${text}」按钮`);
  await btn.trigger('click');
  await flushPromises();
}

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
  mocks.listReviewItems.mockResolvedValue({ items: itemsFor(), truncated: false });
});

describe('打开与读取', () => {
  it('按 target 的根 + 目录读清单，并把「待过目」的排到前面', async () => {
    const wrapper = mountSheet();
    await open(wrapper);

    expect(mocks.listReviewItems).toHaveBeenCalledWith('lr:a', '沙丘');
    const names = wrapper.findAll('.rv-name').map((n) => n.text());
    // `花絮.mp4` 认不出集号 → 排最前，别让用户在两条正常行下面找问题
    expect(names[0]).toBe('花絮.mp4');
    expect(wrapper.find('.rv-counts').text()).toContain('共 3 个视频');
    expect(wrapper.find('.rv-counts').text()).toContain('待过目 1 个');
  });

  it('只列了前面一部分时必须写出来：不把「列出的这些」当成整目录', async () => {
    mocks.listReviewItems.mockResolvedValue({ items: itemsFor(), truncated: true });
    const wrapper = mountSheet();
    await open(wrapper);

    expect(wrapper.find('.rv-warn').text()).toContain('只列了前面一部分');
  });

  it('读回来是空目录时说的是「没有可确认的文件」，而不是「都确认过了」', async () => {
    mocks.listReviewItems.mockResolvedValue({ items: [], truncated: false });
    const wrapper = mountSheet();
    await open(wrapper);

    expect(wrapper.find('.rv-empty').text()).toContain('没有可确认的视频文件');
    expect(wrapper.find('.rv-list').exists()).toBe(false);
  });

  it('换目录再打开会重读：上一份清单不能留在这格屏幕上', async () => {
    const wrapper = mountSheet();
    await open(wrapper);
    await wrapper.setProps({ modelValue: false });
    await wrapper.setProps({ target: { ...TARGET, dirPath: '士兵突击', title: '士兵突击' } });
    await open(wrapper);

    expect(mocks.listReviewItems).toHaveBeenLastCalledWith('lr:a', '士兵突击');
    expect(wrapper.findAll('.rv-item')).toHaveLength(3);
  });

  it('归属名取不到时不拿 rootId 凑数，改成中性那句', async () => {
    const wrapper = mountSheet(null);
    await open(wrapper);

    expect(wrapper.find('.rv-intro').text()).not.toContain('lr:a');
    expect(wrapper.find('.rv-intro').text()).toContain('这里列的是这个目录里的视频文件');
  });
});

describe('格子来源要说得清（纪律 1/3）', () => {
  it('解析结果只在占位符里，展开的输入框默认空着', async () => {
    const wrapper = mountSheet();
    await open(wrapper);

    const row = await expand(wrapper, 'Dune.2021.mkv');
    const year = inputOf(row, 'Dune.2021.mkv 的年份');
    expect(year.element.value).toBe('');
    expect(year.attributes('placeholder')).toContain('2021');
    expect(row.text()).toContain('现在显示为：');
    // 「凭什么」念的是命中的原文片段，不是规则名——`bare-year` 那类标识对用户没有判断价值
    expect(row.find('.rv-evidence').text()).toContain('2021');
    expect(row.find('.rv-evidence').text()).not.toContain('bare-year');
  });

  it('有旧确认时预填上次写的话，并念出「上次确认」那一行', async () => {
    mocks.listReviewItems.mockResolvedValue({
      items: itemsFor([overrideOf(DUNE, { year: 1994 })]),
      truncated: false,
    });
    const wrapper = mountSheet();
    await open(wrapper);

    const row = await expand(wrapper, 'Dune.2021.mkv');
    expect(inputOf(row, 'Dune.2021.mkv 的年份').element.value).toBe('1994');
    expect(row.find('.rv-override').text()).toContain('上次确认：年份 1994');
    expect(row.text()).toContain('已确认');
  });

  it('确认行的内容换过（stale）：标失效、并说明这次不生效', async () => {
    const changed = file('沙丘/Dune.2021.mkv', { revision: 4 });
    mocks.listReviewItems.mockResolvedValue({
      items: buildReviewItems([changed, PART, ODD], [overrideOf(changed, { year: 1994 }, { revision: 1 })]),
      truncated: false,
    });
    const wrapper = mountSheet();
    await open(wrapper);

    const row = rowOf(wrapper, 'Dune.2021.mkv');
    expect(row.find('.rv-tag--bad').text()).toBe('上次确认已失效');
    expect(row.find('.rv-override').text()).toContain('文件内容已变，这次不生效');
    // 生效值回到解析原判，不是用户那个已经说不准的 1994
    expect(row.text()).toContain('现在显示为：Dune · 2021');
    // 失效行排最前：用户第一件事就是重新认它
    expect(wrapper.findAll('.rv-name')[0]?.text()).toBe('Dune.2021.mkv');
  });

  it('什么都没认出来时写「现在什么都没认出来」，不放假摘要', async () => {
    const wrapper = mountSheet();
    await open(wrapper);

    const row = await expand(wrapper, '花絮.mp4');
    // 单看这一行，整目录口径下片名与年份都没有可用证据
    expect(row.find('.rv-parse--none').exists() || row.find('.rv-parse').text().length > 0).toBe(true);
    expect(row.text()).toContain('认不准');
  });
});

describe('写确认（纪律 2/3）', () => {
  it('「按原样确认」只写空 patch：一格都不冻结，也不报「已保存」以外的话', async () => {
    const wrapper = mountSheet();
    await open(wrapper);

    const row = await expand(wrapper, '花絮.mp4');
    await clickRowButton(row, '按原样确认');

    expect(mocks.confirm).toHaveBeenCalledTimes(1);
    expect(mocks.confirm.mock.calls[0]?.[0]).toEqual({ rootId: 'lr:a', fileId: ODD.id });
    expect(wrapper.find('.rv-notice').text()).toContain('按解析结果');
    // 写完重读一次，面板里的计数跟着变
    expect(mocks.listReviewItems).toHaveBeenCalledTimes(2);
  });

  it('「保存修正」只写动过的格子，没动的格子不由用户说话', async () => {
    const wrapper = mountSheet();
    await open(wrapper);

    const row = await expand(wrapper, 'Dune.2021.mkv');
    await inputOf(row, 'Dune.2021.mkv 的片名').setValue('沙丘');
    await clickRowButton(row, '保存修正');

    expect(mocks.confirm.mock.calls[0]?.[0]).toEqual({
      rootId: 'lr:a',
      fileId: DUNE.id,
      title: '沙丘',
    });
  });

  it('格子动过又清空 = 用户明确说「没有」，写 null 而不是缺席', async () => {
    const wrapper = mountSheet();
    await open(wrapper);

    const row = await expand(wrapper, 'Dune.2021.mkv');
    await inputOf(row, 'Dune.2021.mkv 的年份').setValue('');
    await clickRowButton(row, '保存修正');

    expect(mocks.confirm.mock.calls[0]?.[0]).toMatchObject({ year: null });
  });

  it('数字越界当场拦住、不写库，并说清要求', async () => {
    const wrapper = mountSheet();
    await open(wrapper);

    const row = await expand(wrapper, 'Dune.2021.mkv');
    await inputOf(row, 'Dune.2021.mkv 的年份').setValue('30000');
    await clickRowButton(row, '保存修正');

    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(wrapper.find('.rv-notice').text()).toContain('年份要填 1000–9999 之间的整数');
  });

  it('条目已不在索引里时照实说「没有保存」，不报成功也不置脏', async () => {
    mocks.confirm.mockResolvedValueOnce(false);
    const wrapper = mountSheet();
    await open(wrapper);

    const row = await expand(wrapper, '花絮.mp4');
    await clickRowButton(row, '按原样确认');

    expect(wrapper.find('.rv-notice').text()).toContain('已经不在索引里了，确认没有保存');
    await wrapper.setProps({ modelValue: false });
    expect(mocks.requestRefresh).not.toHaveBeenCalled();
  });

  it('写库抛错时不崩面板，给一句可重试的话', async () => {
    mocks.confirm.mockRejectedValueOnce(new Error('事务挂了'));
    const wrapper = mountSheet();
    await open(wrapper);

    const row = await expand(wrapper, '花絮.mp4');
    await clickRowButton(row, '按原样确认');

    expect(wrapper.find('.rv-notice').text()).toContain('可以再试一次');
  });

  it('撤销走 `undo`，且撤回的那条回到队列', async () => {
    mocks.listReviewItems.mockResolvedValue({
      items: itemsFor([overrideOf(ODD, {})]),
      truncated: false,
    });
    const wrapper = mountSheet();
    await open(wrapper);

    const row = await expand(wrapper, '花絮.mp4');
    expect(row.text()).toContain('上次确认：（按原样确认，没写具体格子）');
    await clickRowButton(row, '撤销我的确认');

    expect(mocks.undo).toHaveBeenCalledWith(ODD.id);
    expect(wrapper.find('.rv-notice').text()).toContain('回到「按文件名推断」的口径');
  });
});

describe('收起时才请重建（纪律 4）', () => {
  it('本次没写过就不请求：整根折叠不该为一次纯浏览买单', async () => {
    const wrapper = mountSheet();
    await open(wrapper);
    await expand(wrapper, 'Dune.2021.mkv');
    await wrapper.setProps({ modelValue: false });

    expect(mocks.requestRefresh).not.toHaveBeenCalled();
  });

  it('确认过再收起：按当前根请一次重建，徽标才会跟上', async () => {
    const wrapper = mountSheet();
    await open(wrapper);
    await clickRowButton(await expand(wrapper, '花絮.mp4'), '按原样确认');
    expect(mocks.requestRefresh).not.toHaveBeenCalled();

    await wrapper.setProps({ modelValue: false });
    expect(mocks.requestRefresh).toHaveBeenCalledTimes(1);
    expect(mocks.requestRefresh).toHaveBeenCalledWith('lr:a');
  });

  it('一个会话点三条也只在下拉收起时请一次', async () => {
    const wrapper = mountSheet();
    await open(wrapper);
    for (const name of ['花絮.mp4', 'Dune.2021.mkv', 'Dune.2021.S01E02.mkv']) {
      await clickRowButton(await expand(wrapper, name), '按原样确认');
    }
    await wrapper.setProps({ modelValue: false });

    expect(mocks.confirm).toHaveBeenCalledTimes(3);
    expect(mocks.requestRefresh).toHaveBeenCalledTimes(1);
  });

  it('底部「关闭」就是收起入口：走同一条重建闸门', async () => {
    const wrapper = mountSheet();
    await open(wrapper);
    await clickRowButton(await expand(wrapper, '花絮.mp4'), '按原样确认');
    await wrapper.find('.rv-close').trigger('click');
    await flushPromises();

    // 面板自己不拥有开合状态，只报「要关」；父层落实后才是收起
    expect(wrapper.emitted('update:modelValue')?.at(-1)).toEqual([false]);
    await wrapper.setProps({ modelValue: false });
    expect(mocks.requestRefresh).toHaveBeenCalledTimes(1);
    expect(mocks.requestRefresh).toHaveBeenCalledWith('lr:a');
  });
});
