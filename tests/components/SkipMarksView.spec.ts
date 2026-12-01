import { createPinia, setActivePinia } from 'pinia';
import { mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * P2/P3：片头片尾标记管理页
 *
 * 这一页是「看不见的手」唯一能被看见的地方，所以钉的不是像素，是四条口径：
 * 状态徽标说得清来历、批量删除只碰人工层、重算只碰机器层且顺序不能反、
 * 导入撞键时本机人工标记赢。服务全部替换成可编程的假实现，页面只管呈现与派发。
 */
// 工厂会被提到模块初始化之前执行，共享的假实现必须放在 vi.hoisted 里
const { confirmMock, toastMock, services, calibrationService, biasService, recalibrateShow } =
  vi.hoisted(() => ({
    confirmMock: vi.fn(),
    toastMock: { success: vi.fn(), info: vi.fn(), error: vi.fn() },
    services: {
      listRecords: vi.fn(),
      deleteRecords: vi.fn(),
      resetDerivedMarks: vi.fn(),
      invalidateCalibration: vi.fn(),
      resetCache: vi.fn(),
      importRecords: vi.fn(),
    },
    calibrationService: { listCalibrations: vi.fn(), deleteCalibrations: vi.fn() },
    biasService: { listBias: vi.fn(), clearBias: vi.fn() },
    recalibrateShow: vi.fn(),
  }));

vi.mock('vue-router', () => ({
  useRouter: () => ({ back: vi.fn(), push: vi.fn() }),
}));
vi.mock('@/stores/uiStore', () => ({ useUiStore: () => ({ confirm: confirmMock }) }));
vi.mock('@/composables/useToast', () => ({ useToast: () => toastMock }));
vi.mock('@/shared/platform', () => ({ isNative: () => false }));
vi.mock('@/services/skipMarkService', () => ({ skipMarkService: services }));
vi.mock('@/services/skipCalibration', () => calibrationService);
vi.mock('@/services/skipBias', () => ({
  MIN_BIAS_SAMPLES: 3,
  listBias: biasService.listBias,
  clearBias: biasService.clearBias,
}));
vi.mock('@/services/skipRecalibrate', () => ({ recalibrateShow }));

import SkipMarksView from '@/views/SkipMarksView.vue';
import { skipMarkIdOf } from '@/services/skipProjection';
import type { SkipBiasEntry } from '@/services/skipBias';
import type { SkipCalibration, SkipMarkRecord } from '@/types';

const SHOW = 's:破刃之剑#1';
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function record(patch: Partial<SkipMarkRecord> = {}): SkipMarkRecord {
  const episodeNumber = patch.episodeNumber ?? 3;
  return {
    id: skipMarkIdOf(SHOW, episodeNumber),
    showKey: SHOW,
    season: 1,
    episodeNumber,
    introEndSec: 90,
    creditsStartSec: 540,
    refDurationSec: 600,
    originMediaId: 'media-a',
    originDigest: null,
    originLine: null,
    source: 'manual',
    verified: true,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...patch,
  };
}

function cal(patch: Partial<SkipCalibration> = {}): SkipCalibration {
  return {
    digest: 'sha256:v2',
    showKey: SHOW,
    episodeNumber: 3,
    introEndSec: 95,
    creditsStartSec: 545,
    refDurationSec: 600,
    score: 0.91,
    pairs: 6,
    confidence: 0.8,
    createdAt: 1_700_000_900_000,
    updatedAt: 1_700_000_900_000,
    ...patch,
  };
}

function bias(patch: Partial<SkipBiasEntry> = {}): SkipBiasEntry {
  return {
    key: 'skipbias:s:破刃之剑#1|src1|item-a|线路A',
    showKey: SHOW,
    lineKey: 'src1|item-a|线路A',
    intro: 20,
    credits: 0,
    samples: { intro: [20, 22, 19], credits: [], updatedAt: 1_700_000_500_000 },
    ...patch,
  };
}

async function mountView(): Promise<ReturnType<typeof mount>> {
  const pinia = createPinia();
  setActivePinia(pinia);
  const wrapper = mount(SkipMarksView, { global: { plugins: [pinia] } });
  await flush();
  await wrapper.vm.$nextTick();
  return wrapper;
}

describe('SkipMarksView · 状态徽标', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    confirmMock.mockResolvedValue(true);
    services.listRecords.mockResolvedValue([]);
    calibrationService.listCalibrations.mockResolvedValue([]);
    biasService.listBias.mockResolvedValue([]);
    services.deleteRecords.mockImplementation(async (rows: SkipMarkRecord[]) => rows.length);
    services.resetDerivedMarks.mockResolvedValue(1);
    services.importRecords.mockImplementation(async (rows: SkipMarkRecord[]) => rows.length);
    recalibrateShow.mockResolvedValue(2);
    biasService.clearBias.mockResolvedValue(1);
  });

  it('人工锁定/整季通用/未确认/与校准打架，四种状态各归各位', async () => {
    services.listRecords.mockResolvedValue([
      record({ episodeNumber: 1 }),
      record({ episodeNumber: 2, source: 'kv_legacy' }),
      record({ id: 'pending', episodeNumber: 4, verified: false }),
      record({ id: 'clash', episodeNumber: 5, originDigest: 'sha256:v2', introEndSec: 60 }),
    ]);
    calibrationService.listCalibrations.mockResolvedValue([cal({ episodeNumber: 5 })]);

    const wrapper = await mountView();
    // 只取标记分组里的状态徽标：校准/偏置卡片复用同一套徽章样式放集号
    const badges = wrapper.findAll('.skip-marks__group .skip-marks__badge').map((node) => node.text());
    expect(badges).toEqual(['已标', '复用', '待确认', '冲突']);
  });

  it('按作品分组、组内按集号排序，季号写法翻成人话', async () => {
    services.listRecords.mockResolvedValue([
      record({ episodeNumber: 7 }),
      record({ episodeNumber: 2 }),
      record({ showKey: 's:绝命毒师#2', id: 'other', episodeNumber: 1 }),
    ]);
    const wrapper = await mountView();
    const titles = wrapper.findAll('.skip-marks__show').map((node) => node.text());
    expect(titles).toContain('绝命毒师 第2季');
    const episodes = wrapper
      .findAll('.skip-marks__group')
      .map((group) => group.findAll('.skip-marks__episode').map((node) => node.text()));
    expect(episodes.some((list) => list[0] === '第 2 集' && list[1] === '第 7 集')).toBe(true);
  });

  it('没有标记时给引导文案，而不是一个空壳', async () => {
    const wrapper = await mountView();
    expect(wrapper.text()).toContain('还没有片头/片尾标记');
  });
});

describe('SkipMarksView · 批量操作各管一层', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    confirmMock.mockResolvedValue(true);
    services.listRecords.mockResolvedValue([record({ episodeNumber: 1 }), record({ episodeNumber: 2 })]);
    calibrationService.listCalibrations.mockResolvedValue([]);
    biasService.listBias.mockResolvedValue([bias()]);
    services.deleteRecords.mockImplementation(async (rows: SkipMarkRecord[]) => rows.length);
    services.resetDerivedMarks.mockResolvedValue(1);
    recalibrateShow.mockResolvedValue(2);
    biasService.clearBias.mockResolvedValue(1);
  });

  it('删除只走人工记录层，且先问一次', async () => {
    const wrapper = await mountView();
    await wrapper.findAll('.skip-marks__check')[1]!.trigger('click');
    expect(wrapper.text()).toContain('已选 1 条');

    await wrapper.findAll('.skip-marks__batch-actions button')[1]!.trigger('click');
    await flush();
    expect(confirmMock).toHaveBeenCalled();
    expect(services.deleteRecords).toHaveBeenCalledTimes(1);
    expect(services.deleteRecords.mock.calls[0]![0]).toHaveLength(1);
    expect(services.resetDerivedMarks).not.toHaveBeenCalled();
  });

  it('确认框取消时一条都不删', async () => {
    confirmMock.mockResolvedValue(false);
    const wrapper = await mountView();
    await wrapper.findAll('.skip-marks__check')[1]!.trigger('click');
    await wrapper.findAll('.skip-marks__batch-actions button')[1]!.trigger('click');
    await flush();
    expect(services.deleteRecords).not.toHaveBeenCalled();
  });

  it('重算整季 = 先清机器层再排队，人工记录不碰', async () => {
    const wrapper = await mountView();
    await wrapper.findAll('.skip-marks__group-foot button')[0]!.trigger('click');
    await flush();
    expect(services.resetDerivedMarks).toHaveBeenCalledWith(SHOW);
    expect(recalibrateShow).toHaveBeenCalledWith(SHOW);
    expect(services.deleteRecords).not.toHaveBeenCalled();
    // 顺序钉住：反过来做会把刚算出的校准行清掉，白解一轮码
    expect(services.resetDerivedMarks.mock.invocationCallOrder[0]).toBeLessThan(
      recalibrateShow.mock.invocationCallOrder[0]!,
    );
  });

  it('清线路经验要二次确认，清完让缓存失效', async () => {
    const wrapper = await mountView();
    const buttons = wrapper.findAll('.skip-marks__group-foot button');
    await buttons[1]!.trigger('click');
    await flush();
    expect(biasService.clearBias).toHaveBeenCalledWith(SHOW);
    expect(services.resetCache).toHaveBeenCalled();
  });
});

describe('SkipMarksView · 导入外部标记', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    confirmMock.mockResolvedValue(true);
    services.listRecords.mockResolvedValue([record({ episodeNumber: 5, introEndSec: 100 })]);
    calibrationService.listCalibrations.mockResolvedValue([]);
    biasService.listBias.mockResolvedValue([]);
    services.importRecords.mockImplementation(async (rows: SkipMarkRecord[]) => rows.length);
  });

  // BottomSheet 是 teleport 到 body 的，组件树里找不到，只能从 document 取
  function pasteIntoSheet(payload: string): void {
    const box = document.querySelector<HTMLTextAreaElement>('.skip-marks__textarea');
    if (!box) throw new Error('导入面板没渲染出来');
    box.value = payload;
    box.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function clickSheetImport(): void {
    const buttons = document.querySelectorAll<HTMLButtonElement>('.skip-marks__import-actions button');
    buttons[buttons.length - 1]!.click();
  }

  it('自有格式导入后写库并刷新，本机已锁定的人工标记按本地为准跳过', async () => {
    const wrapper = await mountView();
    await wrapper.findAll('.skip-marks__head-btn')[0]!.trigger('click');
    await wrapper.vm.$nextTick();
    // 同 (作品, 集号) 且本地 verified → 撞键；另一条是干净的新集
    const payload = JSON.stringify({
      format: 'peanutmov-skipmarks',
      version: 1,
      exportedAt: 0,
      marks: [
        {
          showKey: SHOW,
          season: 1,
          episodeNumber: 5,
          introEndSec: 130,
          creditsStartSec: null,
          refDurationSec: 600,
          originMediaId: 'media-a',
          originDigest: null,
          originLine: null,
          source: 'manual',
          verified: true,
          createdAt: 1,
          updatedAt: 9,
        },
        {
          showKey: SHOW,
          season: 1,
          episodeNumber: 6,
          introEndSec: 88,
          creditsStartSec: null,
          refDurationSec: 600,
          originMediaId: 'media-a',
          originDigest: null,
          originLine: null,
          source: 'manual',
          verified: true,
          createdAt: 1,
          updatedAt: 9,
        },
      ],
    });
    pasteIntoSheet(payload);
    clickSheetImport();
    await flush();

    expect(services.importRecords).toHaveBeenCalledTimes(1);
    expect(services.importRecords.mock.calls[0]![0]).toHaveLength(1);
    expect(toastMock.success.mock.calls.some(([text]) => String(text).includes('1 条按本地为准跳过'))).toBe(
      true,
    );
    expect(services.resetCache).toHaveBeenCalled();
  });

  it('认不出的格式只提示，不写库', async () => {
    const wrapper = await mountView();
    await wrapper.findAll('.skip-marks__head-btn')[0]!.trigger('click');
    await wrapper.vm.$nextTick();
    pasteIntoSheet('随便贴点什么');
    clickSheetImport();
    await flush();
    expect(services.importRecords).not.toHaveBeenCalled();
    expect(toastMock.error.mock.calls.some(([text]) => String(text).includes('无法识别格式'))).toBe(true);
  });
});
