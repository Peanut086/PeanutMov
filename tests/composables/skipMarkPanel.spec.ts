/**
 * B1 第六批：`useSkipMarkPanel` 从 `PlayerView.vue` 搬出来的四条口径
 *
 * 这块从前只能靠读 3,000 行 setup 来核，搬进组合式函数后可以真跑：
 * 1. **标记归属由播放身份决定**，不是路由参数也不是详情列表——本地优先起播时详情还没到，
 *    标题与指纹都取下载任务那份快照；条目还没到位时偏置键留空（不拿「不知道是哪条线」去学经验）；
 * 2. **跳过条右侧那个数字两侧语义不同**：片头念结束时刻，片尾念片尾长度；
 * 3. **续播起播不当自动跳的触发条件**（`resumeStartSec > 0` 闸门由本模块喂给 `useSkipIntro`），
 *    否则「继续上次播放」会被片头边界抹掉，落库还会覆盖成边界后的秒数；
 * 4. **面板只发意图**：写库口径全在 `skipMarkService`，失败只给一条 toast，且开关自动跳时
 *    其余播放器字段原样带着走（不能把用户的字幕/氛围光设置一起写没了）。
 *
 * 胶囊那台时序机（倒计时、只提示一次）由 `useSkipIntro.spec.ts` 钉，这里把 service 的槽位
 * 桩成可控读数，只验面板喂进去的东西。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { defineComponent, h, nextTick, reactive, ref, type Ref } from 'vue';

const stub = vi.hoisted(() => ({
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
  resolve: vi.fn(async () => {}),
  markIntroEnd: vi.fn(async () => true),
  markCreditsStart: vi.fn(async () => true),
  clearSide: vi.fn(async () => {}),
  nudgeSide: vi.fn(async () => true),
  applyToSeason: vi.fn(async () => true),
  setLock: vi.fn(async () => true),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({
    success: stub.toastSuccess,
    error: stub.toastError,
    info: stub.toastInfo,
  }),
}));
// 槽位是一个与 mediaId 无关的共享 ref：测试里写它，等价于真服务「解析完成重发一次」
vi.mock('@/services/skipMarkService', async () => {
  const { ref: vueRef } = await import('vue');
  const slot = vueRef(null);
  return {
    skipMarkService: { ...stub, marksRef: () => slot },
  };
});

import { useSettingsStore } from '@/stores/settingsStore';
import { skipMarkService } from '@/services/skipMarkService';
import { useSkipMarkPanel, type SkipMarkPanel } from '@/composables/useSkipMarkPanel';
import { CONFIDENCE_AUTO } from '@/services/skipProjection';
import type { DownloadTask, MediaItem, PlayLine, PlayerSettings, SkipMarks } from '@/types';

const DURATION = 600;
const ITEM = {
  id: 'm1',
  sourceId: 'src-a',
  sourceItemId: 'si-1',
  title: '测试剧 第一季',
} as unknown as MediaItem;

function boundaryMarks(sec: number): SkipMarks['intro'] {
  return {
    sec,
    episodeNumber: 7,
    source: 'manual',
    confidence: CONFIDENCE_AUTO,
    verified: true,
    inherited: false,
  };
}

function marks(overrides: Partial<SkipMarks> = {}): SkipMarks {
  return {
    introEndSec: 90,
    creditsStartSec: 540,
    updatedAt: 1_700_000_000_000,
    intro: boundaryMarks(90),
    credits: boundaryMarks(540),
    ...overrides,
  };
}

const SETTINGS: PlayerSettings = {
  defaultRate: 1,
  autoPlayNext: true,
  seekStepSec: 10,
  longPressRate: 2,
  subtitle: {
    size: 'medium',
    color: 'white',
    background: 'black',
    offsetSec: 0,
    preferredLang: null,
  },
  lastVolume: 100,
  resizeMode: 'contain',
  autoSkipIntro: true,
  seekDetent: 60,
  ambilight: true,
  ambilightIntensity: 85,
};

/** 面板读的那一份槽位：桩服务对所有 mediaId 返回同一个 ref */
const slot = skipMarkService.marksRef('any') as Ref<SkipMarks | null>;

interface Harness {
  panel: SkipMarkPanel;
  item: { value: MediaItem | null };
  currentLineId: { value: string | null };
  playingLocalTask: { value: DownloadTask | null };
  player: { currentTime: number; duration: number; resumeStartSec: number };
  seeked: number[];
}

function setup(overrides: { autoSkipIntro?: boolean } = {}): Harness {
  const item = ref<MediaItem | null>(ITEM);
  const lines = ref<PlayLine[]>(
    [{ id: 'L1', name: '线路一' }, { id: 'L2', name: '线路二' }] as unknown as PlayLine[],
  );
  const currentLineId = ref<string | null>('L2');
  const playingLocalTask = ref<DownloadTask | null>(null);
  const player = reactive({ currentTime: 0, duration: DURATION, resumeStartSec: 0 });
  const seeked: number[] = [];
  let panel!: SkipMarkPanel;

  mount(
    defineComponent({
      setup() {
        panel = useSkipMarkPanel({
          item: () => item.value,
          lines: () => lines.value,
          mediaId: () => 'src-a:m1',
          currentLineId: () => currentLineId.value,
          playingLocalTask: () => playingLocalTask.value,
          playingIdentity: () => ({ episodeId: 'src-a:m1:e7', episodeNumber: 7 }),
          episodeIdParam: () => 'src-a:m1:e9',
          playerSettings: () => ({ ...SETTINGS, autoSkipIntro: overrides.autoSkipIntro ?? true }),
          player,
          seek: (sec) => seeked.push(sec),
        });
        return () => h('div');
      },
    }),
  );

  return { panel, item, currentLineId, playingLocalTask, player, seeked };
}

/** watcher 默认 pre flush：一拍 nextTick 足够把 zone 算出来 */
async function flush(): Promise<void> {
  await nextTick();
  await nextTick();
}

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
  slot.value = null;
});

describe('useSkipMarkPanel · 标记归属', () => {
  it('集号取播放身份，不用路由里的 episodeId', () => {
    const s = setup();
    // 路由里是 e9，播放身份是第 7 集——标记要落在真正在播的那一集
    expect(s.panel.skipTarget.value).toEqual({
      mediaId: 'src-a:m1',
      episodeNumber: 7,
      title: '测试剧 第一季',
      contentDigest: null,
      biasKey: 'src-a|si-1|线路二',
    });
    expect(s.panel.skipTarget.value.episodeNumber).not.toBe(9);
  });

  it('详情没到位时用下载任务的标题与指纹；条目缺席就不学偏置', () => {
    const s = setup();
    s.item.value = null;
    s.playingLocalTask.value = {
      title: '快照片名',
      contentDigest: 'digest-7',
    } as unknown as DownloadTask;
    expect(s.panel.skipTarget.value).toMatchObject({
      title: '快照片名',
      contentDigest: 'digest-7',
      biasKey: null,
    });

    s.item.value = ITEM;
    expect(s.panel.skipTarget.value.biasKey).toBe('src-a|si-1|线路二');
    s.currentLineId.value = 'L1';
    expect(s.panel.skipTarget.value.biasKey).toBe('src-a|si-1|线路一');
    s.currentLineId.value = null;
    expect(s.panel.skipTarget.value.biasKey).toBeNull();
  });
});

describe('useSkipMarkPanel · 跳过条读数与自动跳闸门', () => {
  it('没标记时给 0；片头念结束时刻，片尾念片尾长度', async () => {
    const s = setup();
    expect(s.panel.skipTargetSec.value).toBe(0);

    slot.value = marks();
    s.player.currentTime = 30;
    await flush();
    expect(s.panel.skipZone.value).toBe('intro');
    expect(s.panel.skipTargetSec.value).toBe(90);

    s.player.currentTime = 560;
    await flush();
    expect(s.panel.skipZone.value).toBe('credits');
    expect(s.panel.skipTargetSec.value).toBe(DURATION - 540);
  });

  it('续播起播点 > 0 压住自动跳；起播点归零后又跟着设置走', async () => {
    const s = setup();
    slot.value = marks();
    s.player.resumeStartSec = 42;
    s.player.currentTime = 30;
    await flush();
    expect(s.panel.skipZone.value).toBe('intro');
    expect(s.panel.skipAuto.value).toBe(false);

    s.player.resumeStartSec = 0;
    await flush();
    expect(s.panel.skipAuto.value).toBe(true);
  });

  it('反证：闸门不是恒假——设置关掉自动跳时同样为假，但胶囊照样出', async () => {
    const s = setup({ autoSkipIntro: false });
    slot.value = marks();
    s.player.currentTime = 30;
    await flush();
    expect(s.panel.skipZone.value).toBe('intro');
    expect(s.panel.skipAuto.value).toBe(false);
  });

  it('点胶囊跳到边界后 1 秒并收起', async () => {
    const s = setup();
    slot.value = marks();
    s.player.currentTime = 30;
    await flush();
    s.panel.skipNow();
    expect(s.seeked).toEqual([91]);
    expect(s.panel.skipZone.value).toBeNull();
  });
});

describe('useSkipMarkPanel · 意图转发', () => {
  it('标片头成功给一次可读回执，位置太近只报错', async () => {
    const s = setup();
    await s.panel.onSkipMark('intro', 90);
    expect(stub.markIntroEnd).toHaveBeenCalledWith(
      expect.objectContaining({ mediaId: 'src-a:m1', episodeNumber: 7 }),
      90,
      DURATION,
    );
    expect(stub.toastSuccess.mock.calls[0]![0]).toContain('片头结束于 01:30');

    stub.markCreditsStart.mockResolvedValueOnce(false);
    await s.panel.onSkipMark('credits', 599);
    expect(stub.toastError).toHaveBeenCalledWith('这个位置离片头/片尾太近，标了也不会跳');
  });

  it('微调 / 套用整季 / 锁定各自的「没有可操作对象」提示', async () => {
    const s = setup();
    stub.nudgeSide.mockResolvedValueOnce(false);
    await s.panel.onSkipNudge('credits', 5);
    expect(stub.toastError).toHaveBeenCalledWith('这一侧还没有标记，先点「此刻」标一个位置');

    stub.applyToSeason.mockResolvedValueOnce(false);
    await s.panel.onSkipApplySeason();
    expect(stub.toastError).toHaveBeenCalledWith('还没有可套用的边界');

    stub.setLock.mockResolvedValueOnce(false);
    await s.panel.onSkipLock(true);
    expect(stub.toastError).toHaveBeenCalledWith('还没有可锁定的边界');
  });

  it('锁定成功时把锁的状态念出来；清标记只发意图', async () => {
    const s = setup();
    await s.panel.onSkipLock(true);
    expect(stub.toastSuccess).toHaveBeenCalledWith('已锁定：本集边界不再被自动校准覆盖');
    await s.panel.onSkipLock(false);
    expect(stub.toastSuccess).toHaveBeenCalledWith('已解锁：自动校准可覆盖本集边界');

    void s.panel.onSkipClear('intro');
    expect(stub.clearSide).toHaveBeenCalled();
  });

  it('开关自动跳时其余播放器字段原样带着走', () => {
    const s = setup();
    const update = vi
      .spyOn(useSettingsStore(), 'updateNonBlocking')
      .mockImplementation(() => undefined);
    s.panel.onAutoSkipChange(false);
    expect(update).toHaveBeenCalledWith({
      player: { ...SETTINGS, autoSkipIntro: false },
    });
    update.mockRestore();
  });
});
