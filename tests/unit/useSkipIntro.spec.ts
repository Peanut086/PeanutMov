/**
 * 跳过片头/片尾胶囊（B-06）
 *
 * 验收四条全部落在这个 composable 上：
 * - 进区间立刻出胶囊、离区间立刻收起（倒计时靠 setInterval，用伪时钟跑）
 * - 倒计时走完自动跳；设置里关掉就只等用户点
 * - 同一集同一区段只提示一次——手动拖回片头不该再弹一遍
 * - 没有标记数据时全程静默，播放器行为与现状一致
 * - P1 起自动跳还要过置信度闸门：「疑似」档只出胶囊不自动跳，点一下既是跳也是采用
 *
 * 伪时钟会卡住 fake-indexeddb 的任务队列，所以所有要读库的标记都在装伪时钟前解析完。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computed, nextTick, ref, type ComputedRef, type Ref } from 'vue';

import { useSkipIntro, type SkipIntroApi } from '@/composables/useSkipIntro';
import { skipMarkService, type SkipMarkTarget } from '@/services/skipMarkService';

import { resetAll } from './helpers';

const DURATION = 600;

let seq = 0;
function nextMediaId(): string {
  seq += 1;
  return `tb:skipintro-${seq}`;
}

interface Harness {
  api: SkipIntroApi;
  /** 正在播的条目；换剧/换集就是改它 */
  target: Ref<SkipMarkTarget>;
  /** 另一部没有任何标记的剧 */
  otherTarget: SkipMarkTarget;
  episodeId: Ref<string>;
  currentTime: Ref<number>;
  duration: Ref<number>;
  autoSkip: Ref<boolean>;
  /** 本次起播是续播（起播点 > 0）；P3 起它单独是一道闸门 */
  resumed: Ref<boolean>;
  seeked: number[];
}

async function setup(
  marks: Partial<{ intro: number; credits: number | null }>,
  opts: {
    markEpisode?: number;
    playEpisode?: number;
    markDuration?: number;
    duration?: number;
    /** 起播点：非 0 就是「继续上次播放」进来的 */
    startSec?: number;
  } = {},
): Promise<Harness> {
  // 标记打在 which 集、正在播哪一集、两版时长各是多少——P1 的三态全靠这三者错开
  const playEpisode = opts.playEpisode ?? 1;
  const markDuration = opts.markDuration ?? DURATION;
  const target = ref<SkipMarkTarget>({
    mediaId: nextMediaId(),
    episodeNumber: playEpisode,
    title: '胶囊测试剧 第一季',
  });
  const otherTarget: SkipMarkTarget = { mediaId: nextMediaId(), episodeNumber: 1, title: '另一部剧 第一季' };
  const episodeId = ref(`s01e${playEpisode}`);
  const markTarget: SkipMarkTarget = { ...target.value, episodeNumber: opts.markEpisode ?? playEpisode };

  if (marks.intro !== undefined) await skipMarkService.markIntroEnd(markTarget, marks.intro, markDuration);
  if (marks.credits !== undefined) {
    await skipMarkService.markCreditsStart(markTarget, marks.credits ?? 540, markDuration);
  }
  await skipMarkService.resolve(target.value, opts.duration ?? DURATION);
  await skipMarkService.resolve(otherTarget, DURATION);

  vi.useFakeTimers();

  const currentTime = ref(0);
  const duration = ref(opts.duration ?? DURATION);
  const autoSkip = ref(true);
  // 续播起播：起播点就摆在正在播的这一秒上，胶囊闸门要看它
  const resumed = ref((opts.startSec ?? 0) > 0);
  const seeked: number[] = [];
  const targetComputed: ComputedRef<SkipMarkTarget> = computed(() => target.value);
  const api = useSkipIntro({
    target: targetComputed,
    episodeId,
    currentTime,
    duration,
    autoSkip,
    resumed,
    seek: (sec) => {
      seeked.push(sec);
      currentTime.value = sec;
    },
  });

  await nextTick();
  return { api, target, otherTarget, episodeId, currentTime, duration, autoSkip, resumed, seeked };
}

async function move(sec: number, h: Harness): Promise<void> {
  h.currentTime.value = sec;
  await nextTick();
}

beforeEach(async () => {
  await resetAll();
  skipMarkService.resetCache();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('useSkipIntro · 出现与收起', () => {
  it('播放头进入片头区：胶囊立刻出现并开始 3s 倒计时', async () => {
    const h = await setup({ intro: 90 });

    expect(h.api.zone.value).toBe('intro');
    expect(h.api.countdown.value).toBe(3);
    expect(h.seeked).toEqual([]);
  });

  it('片尾区同样出胶囊，跳过片尾落到结尾前 1s', async () => {
    const h = await setup({ credits: 540 });
    expect(h.api.zone.value).toBeNull();

    await move(550, h);
    expect(h.api.zone.value).toBe('credits');
    expect(h.api.countdown.value).toBe(3);

    h.api.skip();
    expect(h.seeked).toEqual([599]);
    expect(h.api.zone.value).toBeNull();
  });

  it('离开片头区：立刻收起，倒计时也停掉', async () => {
    const h = await setup({ intro: 90 });
    await move(120, h);

    expect(h.api.zone.value).toBeNull();
    expect(h.api.countdown.value).toBe(0);

    vi.advanceTimersByTime(3000);
    expect(h.seeked).toEqual([]);
  });

  it('没有标记数据时全程静默，行为与升级前一致', async () => {
    const h = await setup({});

    await move(30, h);
    expect(h.api.zone.value).toBeNull();
    vi.advanceTimersByTime(3000);
    expect(h.seeked).toEqual([]);
  });

  it('时长还没报出来时不出胶囊（投影没有分母）', async () => {
    const h = await setup({ intro: 90 });
    // 引擎还没报出时长：宁可这一集暂时不跳，也不能把片尾算到正片中间
    h.duration.value = 0;
    await nextTick();

    expect(h.api.marks.value).toBeNull();
    expect(h.api.zone.value).toBeNull();
  });

  it('自动跳的落点已在片头之后，不会原地复现胶囊', async () => {
    const h = await setup({ intro: 90 });
    vi.advanceTimersByTime(3000);
    await nextTick();

    expect(h.seeked).toEqual([91]);
    expect(h.currentTime.value).toBe(91);
    expect(h.api.zone.value).toBeNull();
  });
});

describe('useSkipIntro · 自动跳开关', () => {
  it('关掉自动跳：胶囊只等用户点，倒计时不启动也不跳', async () => {
    const h = await setup({ intro: 90 });
    h.autoSkip.value = false;
    await nextTick();

    expect(h.api.zone.value).toBe('intro');
    expect(h.api.countdown.value).toBe(0);

    vi.advanceTimersByTime(5000);
    expect(h.seeked).toEqual([]);

    h.api.skip();
    expect(h.seeked).toEqual([91]);
  });

  it('胶囊显示中改设置：关掉停倒计时，重新打开接着倒数', async () => {
    const h = await setup({ intro: 90 });
    vi.advanceTimersByTime(1000);
    expect(h.api.countdown.value).toBe(2);

    h.autoSkip.value = false;
    await nextTick();
    expect(h.api.countdown.value).toBe(0);
    expect(h.api.zone.value).toBe('intro');

    vi.advanceTimersByTime(5000);
    expect(h.seeked).toEqual([]);

    h.autoSkip.value = true;
    await nextTick();
    expect(h.api.countdown.value).toBe(3);
    vi.advanceTimersByTime(3000);
    await nextTick();
    expect(h.seeked).toEqual([91]);
  });
});

describe('useSkipIntro · 同一集只提示一次', () => {
  it('自动跳之后拖回片头：不再弹第二遍', async () => {
    const h = await setup({ intro: 90 });
    vi.advanceTimersByTime(3000);
    await nextTick();

    await move(20, h);
    expect(h.api.zone.value).toBeNull();
  });

  it('手动拖回片头：已提示过的区段不再弹（不自动跳时也一样）', async () => {
    const h = await setup({ intro: 90 });
    h.autoSkip.value = false;
    await nextTick();
    expect(h.api.zone.value).toBe('intro');

    await move(120, h);
    await move(30, h);
    expect(h.api.zone.value).toBeNull();
  });

  it('点 ✕ 关掉后，本集该区段不再提示', async () => {
    const h = await setup({ intro: 90 });
    h.api.dismiss();
    await nextTick();

    vi.advanceTimersByTime(5000);
    expect(h.seeked).toEqual([]);

    await move(120, h);
    await move(10, h);
    expect(h.api.zone.value).toBeNull();
  });

  it('换集后重新提示：上一集的「已看过」不该压住这一集', async () => {
    const h = await setup({ intro: 90 });
    h.autoSkip.value = false;
    await nextTick();
    h.api.dismiss();

    h.episodeId.value = 's01e02';
    await nextTick();
    await move(30, h);
    expect(h.api.zone.value).toBe('intro');
  });

  it('换剧后旧剧的区间不残留', async () => {
    const h = await setup({ intro: 90 });
    expect(h.api.marks.value?.introEndSec).toBe(90);

    h.target.value = h.otherTarget;
    await nextTick();

    expect(h.api.marks.value).toBeNull();
    expect(h.api.zone.value).toBeNull();
  });
});

/**
 * P1：置信度决定语气，也决定会不会替你跳。
 *
 * 沿用档照旧自动跳（否则跨版本复用等于没做），疑似档必须停在手动手动那一路——
 * 而「点一下」除了跳过去还要把这条边界固化成本集事实，不然下一集还得再疑一遍。
 */
describe('useSkipIntro · 置信度三态（P1）', () => {
  it('本集标的：confirmed 档，倒计时照旧跑', async () => {
    const h = await setup({ intro: 90 });

    expect(h.api.tier.value).toBe('confirmed');
    expect(h.api.auto.value).toBe(true);
    expect(h.api.countdown.value).toBe(3);
  });

  it('沿用别的集（同长）：inherited 档，仍然自动跳', async () => {
    const h = await setup({ intro: 90 }, { markEpisode: 1, playEpisode: 5 });

    expect(h.api.tier.value).toBe('inherited');
    expect(h.api.auto.value).toBe(true);
    expect(h.api.countdown.value).toBe(3);
  });

  it('疑似档不自动跳：只出胶囊、倒计时为 0', async () => {
    // 标记打在 600s 的版本上，正在播的是 480s 的另一版：差 20%，跳错比不跳难受
    const h = await setup({ intro: 90 }, { markEpisode: 1, playEpisode: 5, duration: 480 });

    expect(h.api.zone.value).toBe('intro');
    expect(h.api.tier.value).toBe('suspect');
    expect(h.api.auto.value).toBe(false);
    expect(h.api.countdown.value).toBe(0);

    vi.advanceTimersByTime(5000);
    expect(h.seeked).toEqual([]);
  });

  it('点一次疑似胶囊 = 采用 + 跳过去：写的是本集这一版的秒数', async () => {
    const h = await setup({ intro: 90 }, { markEpisode: 1, playEpisode: 5, duration: 480 });
    // 伪时钟会冻住 fake-indexeddb 的队列，这一笔只验「要写哪一秒」；落库后升格为已确认由服务层用例覆盖
    const adopt = vi.spyOn(skipMarkService, 'markIntroEnd').mockResolvedValue(true);

    h.api.skip();

    expect(h.seeked).toEqual([91]);
    expect(h.api.zone.value).toBeNull();
    expect(adopt).toHaveBeenCalledWith(h.target.value, 90, 480);
    adopt.mockRestore();
  });

  it('片尾那侧采用的是投影后的起点，不是源集的绝对秒', async () => {
    const h = await setup({ credits: 540 }, { markEpisode: 1, playEpisode: 5, duration: 480 });
    await move(430, h);
    expect(h.api.tier.value).toBe('suspect');

    const adopt = vi.spyOn(skipMarkService, 'markCreditsStart').mockResolvedValue(true);
    h.api.skip();

    // 尾部锚点：600s 版上「离结尾 60s」投到 480s 版 = 420s
    expect(adopt).toHaveBeenCalledWith(h.target.value, 420, 480);
    expect(h.seeked).toEqual([479]);
    adopt.mockRestore();
  });

  it('片尾疑似不影响片头自动跳：闸门只看正在展示的那一侧', async () => {
    // 片头打在 600s 版上（第 1 集本集），片尾那条来自差得远的另一版
    const h = await setup({ credits: 540 }, { markEpisode: 1, playEpisode: 1, duration: 480 });
    await move(460, h);

    expect(h.api.zone.value).toBe('credits');
    expect(h.api.tier.value).toBe('suspect');
    expect(h.api.auto.value).toBe(false);
  });

  it('设置里关掉自动跳时，疑似档同样是 false（两条闸门叠加）', async () => {
    const h = await setup({ intro: 90 });
    h.autoSkip.value = false;
    await nextTick();

    expect(h.api.tier.value).toBe('confirmed');
    expect(h.api.auto.value).toBe(false);
  });
});

/**
 * P3：续播点不该被自动跳顶掉（真机 2026-12-01 现场）。
 *
 * 用户从下载记录点进来，历史里存的是 400s——起播 3 秒后被「跳过片头」拉到片头边界，
 * 跳完再落库就把真实进度盖成边界后的秒数，症状看起来就是"进度从没记住"。
 * 所以续播这一趟只出胶囊：跳与不跳交回给人，档位文案与置信都不动。
 */
describe('useSkipIntro · 续播起播（P3）', () => {
  it('续播点落在片头区：只出胶囊、倒计时为 0，跑满 5s 也不跳；点一下照旧跳', async () => {
    const h = await setup({ intro: 90 }, { startSec: 60 });
    await move(60, h);

    expect(h.api.zone.value).toBe('intro');
    expect(h.api.tier.value).toBe('confirmed');
    expect(h.api.auto.value).toBe(false);
    expect(h.api.countdown.value).toBe(0);

    vi.advanceTimersByTime(5000);
    expect(h.seeked).toEqual([]);

    h.api.skip();
    expect(h.seeked).toEqual([91]);
  });

  it('片尾那侧同理：续播点落在片尾区不自动跳到结尾', async () => {
    const h = await setup({ credits: 540 }, { startSec: 550 });
    await move(550, h);

    expect(h.api.zone.value).toBe('credits');
    expect(h.api.auto.value).toBe(false);

    vi.advanceTimersByTime(5000);
    expect(h.seeked).toEqual([]);

    h.api.skip();
    expect(h.seeked).toEqual([599]);
  });

  it('同一份标记从头起播时照旧自动跳：闸门只管续播这一趟', async () => {
    const h = await setup({ intro: 90 }, { startSec: 0 });

    expect(h.api.auto.value).toBe(true);
    vi.advanceTimersByTime(3000);
    await nextTick();
    expect(h.seeked).toEqual([91]);
  });

  it('拖错的长片头：即便从头起播也只出胶囊（合理性上限走服务层接线）', async () => {
    // 真机那条就是 2795s 的片子上标了 1449s「片头」——上限取 min(600, 时长/4)=600
    const h = await setup({ intro: 1449, credits: 2572 }, { markDuration: 2795, duration: 2795 });
    await move(10, h);

    expect(h.api.zone.value).toBe('intro');
    expect(h.api.marks.value?.introEndSec).toBe(1449);
    expect(h.api.tier.value).toBe('suspect');
    expect(h.api.auto.value).toBe(false);

    vi.advanceTimersByTime(5000);
    expect(h.seeked).toEqual([]);

    // 手点仍然按原边界跳：只压置信不删边界
    h.api.skip();
    expect(h.seeked).toEqual([1450]);
  });
});
