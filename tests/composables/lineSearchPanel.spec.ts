/**
 * B1 第六批：`useLineSearchPanel` 从 `PlayerView.vue` 搬出来的三条口径
 *
 * 1. **台词读数刻意先摸一遍 `player.subtitles`**：cue 是异步解析出来的，解析完成时控制器
 *    对象没换、数组内容也没换，只有字幕状态重发了一次。不挂这个依赖，面板会一直拿着
 *    解析前的空读数——用户看到的就是「明明有字幕却搜不到」。这里用「只动控制器返回值
 *    不算数、字幕状态重发才算数」把这个依赖钉死。
 * 2. **无字幕 / 内嵌轨没有文本时入口整颗不出现**（`canSearchLines` 为假），不是禁用。
 * 3. **复读的两个点按集、按片作废**（`clearAbLoop`），导卡防连点：一次画布导出没落地前
 *    第二次的结果会盖掉第一次。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { defineComponent, h, reactive } from 'vue';

import { useLineSearchPanel, type LineSearchPanel } from '@/composables/useLineSearchPanel';
import type { SubtitleTrack } from '@/types';

const stub = vi.hoisted(() => ({
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastInfo: vi.fn(),
  exportLineCard: vi.fn(),
}));

vi.mock('@/composables/useToast', () => ({
  useToast: () => ({
    success: stub.toastSuccess,
    error: stub.toastError,
    info: stub.toastInfo,
  }),
}));
vi.mock('@/services/lineCardService', () => ({
  exportLineCard: stub.exportLineCard,
}));

const CUES = [
  { start: 12, end: 15, text: '好好活就是做有意义的事' },
  { start: 20, end: 24, text: '做有意义的事情就是好好活' },
];

interface Harness {
  panel: LineSearchPanel;
  player: {
    currentTime: number;
    duration: number;
    seekReliable: boolean;
    subtitles: SubtitleTrack[];
    activeSubtitleId: string | null;
  };
  setAbLoop: ReturnType<typeof vi.fn>;
  cues: ReturnType<typeof vi.fn>;
  seeked: number[];
}

function setup(opts: { cueList?: unknown[] | null; seekReliable?: boolean } = {}): Harness {
  const cues = vi.fn(() => (opts.cueList === null ? [] : CUES));
  const setAbLoop = vi.fn(() => true);
  const controller = { getSubtitleCues: cues, setAbLoop };
  const player = reactive({
    currentTime: 100,
    duration: 600,
    seekReliable: opts.seekReliable ?? true,
    subtitles: [] as SubtitleTrack[],
    activeSubtitleId: null as string | null,
  });
  const seeked: number[] = [];
  let panel!: LineSearchPanel;

  mount(
    defineComponent({
      setup() {
        panel = useLineSearchPanel({
          player,
          controller: () => controller as never,
          seek: (sec) => seeked.push(sec),
        });
        return () => h('div');
      },
    }),
  );

  return { panel, player, setAbLoop, cues, seeked };
}

beforeEach(() => {
  setActivePinia(createPinia());
  vi.clearAllMocks();
});

describe('useLineSearchPanel · 台词轨', () => {
  it('没有激活轨时不取 cue，入口整颗收起', () => {
    const s = setup();
    expect(s.panel.subtitleCues.value).toEqual([]);
    expect(s.panel.canSearchLines.value).toBe(false);
    expect(s.panel.activeSubtitleLabel.value).toBeNull();
    expect(s.cues).not.toHaveBeenCalled();
  });

  it('有 cue 才准入；标签念轨名', () => {
    const s = setup();
    s.player.subtitles = [{ id: 'remote:0', label: '简体中文' } as SubtitleTrack];
    s.player.activeSubtitleId = 'remote:0';
    expect(s.panel.subtitleCues.value).toEqual(CUES);
    expect(s.panel.canSearchLines.value).toBe(true);
    expect(s.panel.activeSubtitleLabel.value).toBe('简体中文');
  });

  it('只动控制器返回值不会重算；字幕状态重发一次才会（依赖挂在 subtitles 上）', () => {
    const s = setup();
    s.player.subtitles = [{ id: 'remote:0', label: '简体中文' } as SubtitleTrack];
    s.player.activeSubtitleId = 'remote:0';
    expect(s.panel.subtitleCues.value).toHaveLength(2);

    // 解析完成的形状：cue 换了一批，但 `subtitles` 与 `activeSubtitleId` 都没动
    const late = [{ start: 30, end: 33, text: '刚解析出来的那句' }];
    s.cues.mockReturnValue(late);
    expect(s.panel.subtitleCues.value).toHaveLength(2);

    s.player.subtitles = [{ id: 'remote:0', label: '简体中文' } as SubtitleTrack];
    expect(s.panel.subtitleCues.value).toEqual(late);
  });

  it('轨切到没文本的一条（内嵌轨）→ 入口再消失', () => {
    const s = setup({ cueList: null });
    s.player.subtitles = [{ id: 'embedded:1', label: '内嵌' } as SubtitleTrack];
    s.player.activeSubtitleId = 'embedded:1';
    expect(s.panel.canSearchLines.value).toBe(false);
  });
});

describe('useLineSearchPanel · 点与跳转', () => {
  it('点命中项只 seek，面板不关', () => {
    const s = setup();
    s.panel.lineSearchOpen.value = true;
    s.panel.onLineJump(42);
    expect(s.seeked).toEqual([42]);
    expect(s.panel.lineSearchOpen.value).toBe(true);
  });

  it('从台词行设 A/B 点：把那句的时刻打上去并念出来', () => {
    const s = setup();
    s.panel.onLineSetPoint('a', 12);
    s.panel.onLineSetPoint('b', 60);
    expect(s.panel.abA.value).toBe(12);
    expect(s.panel.abB.value).toBe(60);
    expect(s.panel.abActive.value).toBe(true);
    expect(s.panel.abSpan.value).toBe('48.0 秒');
    expect(stub.toastInfo.mock.calls.map((c) => c[0])).toEqual([
      'A 点 = 00:12',
      'B 点 = 01:00',
    ]);
  });

  it('不设点直接打「此刻」：取播放头当这一点', () => {
    const s = setup();
    s.panel.abMarkA();
    expect(s.panel.abA.value).toBe(100);
  });

  it('清两个点时把循环从控制器撤掉（面板上的点与真实施加点同源）', () => {
    const s = setup();
    s.panel.onLineSetPoint('a', 120);
    s.panel.onLineSetPoint('b', 180);
    s.panel.clearAbLoop();
    expect(s.panel.abA.value).toBeNull();
    expect(s.panel.abActive.value).toBe(false);
    expect(s.setAbLoop).toHaveBeenLastCalledWith(null);
  });

  it('定位不可靠时点位留着但循环不落地，脚注说清原因', () => {
    const s = setup({ seekReliable: false });
    s.panel.onLineSetPoint('a', 120);
    s.panel.onLineSetPoint('b', 180);
    expect(s.panel.abReady.value).toBe(true);
    expect(s.panel.abActive.value).toBe(false);
    expect(s.setAbLoop).not.toHaveBeenCalled();
    expect(s.panel.abHint.value).toContain('定位不可靠');
  });
});

describe('useLineSearchPanel · 导卡防连点', () => {
  it('上一次导出没落地时第二次直接吞掉', async () => {
    let release: (v: { ok: boolean; message: string }) => void = () => {};
    stub.exportLineCard.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const s = setup();
    const first = s.panel.onLineExport({ title: 't' } as never);
    const second = s.panel.onLineExport({ title: 't' } as never);
    await Promise.resolve();
    expect(stub.exportLineCard).toHaveBeenCalledTimes(1);

    release({ ok: true, message: '已保存' });
    await Promise.all([first, second]);
    expect(stub.toastSuccess).toHaveBeenCalledWith('已保存', 2200);

    // 落地之后可以再点一次（不是永久禁用）
    stub.exportLineCard.mockResolvedValue({ ok: false, message: '存储不可用' });
    await s.panel.onLineExport({ title: 't' } as never);
    expect(stub.exportLineCard).toHaveBeenCalledTimes(2);
    expect(stub.toastError).toHaveBeenCalledWith('存储不可用', 2600);
  });
});
