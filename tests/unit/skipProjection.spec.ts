/**
 * 片头/片尾标记的身份键与投影（纯函数）
 *
 * 这一层是「同一季集的多版本复用」的全部风险所在，五条最要紧的口径：
 * 1. 作品身份由标题解析，换源/换线路必须落到同一个键（否则标记跟着 mediaId 一起丢）；
 * 2. 片头按开头锚定（绝对秒），片尾按结尾锚定（离结尾多远），不能两边都套绝对秒；
 * 3. 结构闸门只在跨时长投影时生效——用户标在自己那一版上的事实不能被闸门吃掉；
 * 4. 本集记录是权威：一侧为 null 就是明确清过，不许回退去继承整季锚点；
 * 5. 投影要带出可信度，差得多就降级成「疑似」交给人点，而不是静默套用。
 */
import { describe, expect, it } from 'vitest';

import {
  CONFIDENCE_AUTO,
  CONFIDENCE_CALIBRATED_MAX,
  EPISODE_ANY,
  MIN_CREDITS_TAIL_SEC,
  MIN_INTRO_SEC,
  applyOverlay,
  confidenceFromMatch,
  confidenceOf,
  digestHitOf,
  introAutoSkippable,
  introTooLong,
  pickSide,
  projectCreditsSec,
  projectIntroSec,
  resolveMarksFor,
  showRefOf,
  skipMarkIdOf,
  skipTierOf,
  sortAnchors,
  type ShowRef,
} from '@/services/skipProjection';
import type { SkipCalibration, SkipMarkRecord } from '@/types';

const MEDIA_A = 'src1:item-a';
const MEDIA_B = 'src2:item-b';

function refOf(title: string | null, mediaId = MEDIA_A): ShowRef {
  return showRefOf(title, mediaId);
}

function record(patch: Partial<SkipMarkRecord> & { showKey?: string } = {}): SkipMarkRecord {
  const showKey = patch.showKey ?? 's:破刃之剑#1';
  const episodeNumber = patch.episodeNumber ?? 1;
  return {
    id: skipMarkIdOf(showKey, episodeNumber),
    showKey,
    season: 1,
    episodeNumber,
    introEndSec: 90,
    creditsStartSec: 540,
    refDurationSec: 600,
    originMediaId: MEDIA_A,
    source: 'manual',
    verified: true,
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  } as SkipMarkRecord;
}

describe('skipProjection · 作品身份键', () => {
  it('同一季的不同源条目共享一个键：季号写法互认', () => {
    const cn = refOf('破刃之剑 第二季');
    const en = refOf('破刃之剑 Season 2');
    const short = refOf('破刃之剑 S02');
    expect(cn.showKey).toBe(en.showKey);
    expect(cn.showKey).toBe(short.showKey);
    expect(cn.season).toBe(2);
    expect(en.season).toBe(2);
  });

  it('不同季分开：第二季的标记不会投到第一季', () => {
    expect(refOf('破刃之剑 第一季').showKey).not.toBe(refOf('破刃之剑 第二季').showKey);
  });

  it('跨季打包条目（1-5季）单独成键，与单季条目不可比', () => {
    const box = refOf('破刃之剑 1-5季');
    expect(box.showKey.startsWith('x:')).toBe(true);
    expect(box.season).toBeNull();
    expect(box.showKey).not.toBe(refOf('破刃之剑 第一季').showKey);
  });

  it('没有标题时退回 mediaId 键（等价升级前行为），且不冒充跨源通用', () => {
    expect(refOf('', MEDIA_A).showKey).toBe(`m:${MEDIA_A}`);
    expect(refOf(null, MEDIA_A).showKey).toBe(`m:${MEDIA_A}`);
    expect(refOf('', MEDIA_B).showKey).not.toBe(refOf('', MEDIA_A).showKey);
  });

  it('无季号写法落在季号 0 上，同一键可复用', () => {
    const a = refOf('某些不标季的作品', MEDIA_A);
    const b = refOf('某些不标季的作品', MEDIA_B);
    expect(a.showKey).toBe(b.showKey);
    expect(a.showKey.endsWith('#0')).toBe(true);
    expect(a.season).toBeNull();
  });

  it('主键只由 showKey + 集号决定，与 mediaId 无关', () => {
    expect(skipMarkIdOf('s:x#1', 3)).toBe(skipMarkIdOf('s:x#1', 3));
    expect(skipMarkIdOf('s:x#1', 3)).not.toBe(skipMarkIdOf('s:x#1', 4));
  });
});

describe('skipProjection · 片头投影（开头锚定）', () => {
  it('绝对秒直接搬：片头前的前情提要随版本变，但片头本身长度不变', () => {
    const anchor = record();
    expect(projectIntroSec(anchor, 600)).toBe(90);
    expect(projectIntroSec(anchor, 540)).toBe(90);
    expect(projectIntroSec(anchor, 3_600)).toBe(90);
  });

  it('太靠近开头（<3s）与超出目标时长：这一侧不跳', () => {
    expect(projectIntroSec(record({ introEndSec: MIN_INTRO_SEC - 1 }), 600)).toBeNull();
    expect(projectIntroSec(record({ introEndSec: 600 - MIN_CREDITS_TAIL_SEC + 1 }), 600)).toBeNull();
    expect(projectIntroSec(record({ introEndSec: 200 }), 100)).toBeNull();
    expect(projectIntroSec(record(), 0)).toBeNull();
  });

  it('结构闸门只在跨时长时生效：投到明显更短的版本上判为结构不同', () => {
    const anchor = record({ introEndSec: 260, refDurationSec: 600 });
    // 用在自己那一版：是用户标的事实，必须原样生效
    expect(projectIntroSec(anchor, 600)).toBe(260);
    // 投到 400s 的版本：260 > 400×0.5，落在正片过半——宁可不跳
    expect(projectIntroSec(anchor, 400)).toBeNull();
  });

  it('时长差 1s 以内按同一版处理：浮点时长不该触发闸门', () => {
    const anchor = record({ introEndSec: 300, refDurationSec: 600 });
    expect(projectIntroSec(anchor, 599.5)).toBe(300);
  });

  it('没有分母（v7 迁移来的老数据）时闸门关闭，只能按绝对秒直取', () => {
    const anchor = record({ introEndSec: 260, refDurationSec: 0 });
    expect(projectIntroSec(anchor, 400)).toBe(260);
  });
});

describe('skipProjection · 片尾投影（结尾锚定）', () => {
  it('搬「离结尾多远」：多出来的中插广告在开头，片尾偏移不该被算歪', () => {
    const anchor = record({ creditsStartSec: 540, refDurationSec: 600 });
    expect(projectCreditsSec(anchor, 600)).toBe(540);
    expect(projectCreditsSec(anchor, 540)).toBe(480);
    expect(projectCreditsSec(anchor, 660)).toBe(600);
  });

  it('没有分母时退回绝对秒（等价升级前）：目标更短就落在结尾之外，直接不跳', () => {
    const anchor = record({ creditsStartSec: 540, refDurationSec: 0 });
    expect(projectCreditsSec(anchor, 600)).toBe(540);
    expect(projectCreditsSec(anchor, 620)).toBe(540);
    // 540 已是 600s 那版的片尾，投到 540s 的版本上等于"最后一帧才开始跳"——没有可跳的内容
    expect(projectCreditsSec(anchor, 540)).toBeNull();
  });

  it('投到极短版本上落进正片开头，或片尾只剩几秒：都不跳', () => {
    const anchor = record({ creditsStartSec: 540, refDurationSec: 600 });
    // 尾部偏移 60s：投到 120s 的版本上是 60s = 恰好半集，闸门边界上仍算"结构可疑"之外
    expect(projectCreditsSec(anchor, 120)).toBe(60);
    // 再短一档就落到半集之前——长片/合集冒充单季标记的典型形状
    expect(projectCreditsSec(anchor, 100)).toBeNull();
    expect(projectCreditsSec(anchor, 40)).toBeNull();
    // 片尾离结尾 3s：已经没有可跳的内容
    expect(projectCreditsSec(record({ creditsStartSec: 37, refDurationSec: 40 }), 4_000)).toBeNull();
  });

  it('结构闸门：投出去落在半集之前 = 两版结构根本不同，宁可不跳', () => {
    // 600s 那版标在 180s 的"片尾"（尾部偏移 420s）：多半是长片/合集冒充单季标记
    const odd = record({ introEndSec: null, creditsStartSec: 180, refDurationSec: 600 });
    // 用在自己那一版是用户标的事实，闸门不生效
    expect(projectCreditsSec(odd, 600)).toBe(180);
    // 投到 500s 上是 80s——正片刚开始；投到 720s 上是 300s，片尾要吃掉 58% 的时长
    expect(projectCreditsSec(odd, 500)).toBeNull();
    expect(projectCreditsSec(odd, 720)).toBeNull();
    // 投到 900s 上是 480s（后半集），结构上讲得通，照跳
    expect(projectCreditsSec(odd, 900)).toBe(480);
  });

  it('正常加长/缩短版照常投影：尾部偏移是搬过去的量，不随时长缩放', () => {
    const anchor = record({ introEndSec: null, creditsStartSec: 540, refDurationSec: 600 });
    expect(projectCreditsSec(anchor, 720)).toBe(660);
    expect(projectCreditsSec(anchor, 500)).toBe(440);
  });
});

describe('skipProjection · 候选排序', () => {
  it('本集 > 其它集 > 整季通用；同级内人工确认优先，其次最新', () => {
    const rows = [
      record({ episodeNumber: EPISODE_ANY, verified: true, updatedAt: 100 }),
      record({ episodeNumber: 3, verified: false, updatedAt: 90 }),
      record({ episodeNumber: 2, verified: true, updatedAt: 50 }),
      record({ episodeNumber: 2, verified: true, updatedAt: 80 }),
      record({ episodeNumber: 1, verified: false, updatedAt: 1 }),
    ];
    const sorted = sortAnchors(rows, 1).map((r) => [r.episodeNumber, r.updatedAt]);
    expect(sorted).toEqual([
      [1, 1],
      [2, 80],
      [2, 50],
      [3, 90],
      [EPISODE_ANY, 100],
    ]);
  });

  it('更新时间撞同一毫秒时优先同源线路的锚点，跨线路那条还要再叠偏置', () => {
    const lineA = 'src1|item-a|资源线路A';
    const lineB = 'src1|item-a|备用线路B';
    const rows = [
      record({ episodeNumber: 1, updatedAt: 7, originLine: lineB }),
      record({ episodeNumber: 2, updatedAt: 7, originLine: lineA }),
    ];
    // 两次连续写完全可能落在同一毫秒：只按集号升序会把跨线路那条顶到前面，
    // 于是边界继承到错误的集上，学到的线路偏置还被重复计一次
    expect(sortAnchors(rows, 3, lineA).map((r) => r.episodeNumber)).toEqual([2, 1]);
    // 没有线路键（本地文件、解析不出线路）就没有同源可言，退回原来的集号口径
    expect(sortAnchors(rows, 3, null).map((r) => r.episodeNumber)).toEqual([1, 2]);
    // 只打破并列，不越过时间：更新的跨线路锚点仍然赢
    const newer = record({ episodeNumber: 1, updatedAt: 8, originLine: lineB });
    expect(sortAnchors([rows[1], newer], 3, lineA)[0].episodeNumber).toBe(1);
  });

  it('pickSide 取第一条能投影出数值的候选，全不可用返回 null', () => {
    const rows = [record({ introEndSec: 2 }), record({ introEndSec: 80 })];
    const picked = pickSide(rows, 600, projectIntroSec);
    expect(picked?.sec).toBe(80);
    expect(pickSide([record({ introEndSec: 2 })], 600, projectIntroSec)).toBeNull();
  });
});

describe('skipProjection · 按侧解析', () => {
  const season = record({ episodeNumber: EPISODE_ANY, introEndSec: 88, creditsStartSec: 540 });

  it('本集没有记录时按侧继承，片头片尾可以来自两条锚点', () => {
    // 第 2 集换了个新 OP，只重标了片头；片尾仍该沿用整季那一条
    const introOnly = record({ episodeNumber: 2, introEndSec: 40, creditsStartSec: null, updatedAt: 9 });
    const marks = resolveMarksFor([season, introOnly], 5, 600);
    expect(marks?.introEndSec).toBe(40);
    expect(marks?.creditsStartSec).toBe(540);
  });

  it('本集有记录即为权威：一侧 null 表示明确清过，不再继承整季锚点', () => {
    const exact = record({ episodeNumber: 4, introEndSec: 45, creditsStartSec: null });
    const marks = resolveMarksFor([season, exact], 4, 600);
    expect(marks?.introEndSec).toBe(45);
    expect(marks?.creditsStartSec).toBeNull();
  });

  it('继承来的两侧颠倒时丢排序靠后的那一侧，不留一段永远跳不对的区间', () => {
    // 整季那条是无分母的老数据（绝对秒 30），投到 600s 的版本上跑到片头前面
    const other = record({ episodeNumber: 2, introEndSec: 90, creditsStartSec: null });
    const legacy = record({ episodeNumber: EPISODE_ANY, introEndSec: null, creditsStartSec: 30, refDurationSec: 0 });
    const marks = resolveMarksFor([legacy, other], 5, 600);
    expect(marks?.introEndSec).toBe(90);
    expect(marks?.creditsStartSec).toBeNull();
  });

  it('两侧都投影不出来时返回 null（进度条据此退回原样）', () => {
    expect(resolveMarksFor([record({ introEndSec: 2, creditsStartSec: 3 })], 1, 600)).toBeNull();
    expect(resolveMarksFor([], 1, 600)).toBeNull();
  });

  it('updatedAt 取两侧锚点里较新的一条', () => {
    const season = record({ episodeNumber: EPISODE_ANY, updatedAt: 7 });
    const exact = record({ episodeNumber: 2, updatedAt: 99, creditsStartSec: null });
    expect(resolveMarksFor([season, exact], 2, 600)?.updatedAt).toBe(99);
  });
});

/**
 * P1：置信度与来历。
 *
 * 分数只是「这条边界有多像本集的事实」，真正要紧的是它落在哪一档——
 * 沿用档照旧自动跳，疑似档必须经人点一下，两者之间的界线（CONFIDENCE_AUTO）
 * 得钉在「同集差 5%」这一侧，否则换源复用等于白做。
 */
describe('skipProjection · 置信度与来历（P1）', () => {
  it('本集标的且时长一致：置信 1.0、confirmed 档、不算继承', () => {
    const marks = resolveMarksFor([record({ episodeNumber: 3 })], 3, 600);
    expect(marks?.intro?.confidence).toBe(1);
    expect(marks?.intro?.inherited).toBe(false);
    expect(skipTierOf(marks!.intro!.confidence)).toBe('confirmed');
  });

  it('浮点时长与取整误差在同一空间内：1s 以内的差不扣分', () => {
    expect(confidenceOf(record({ episodeNumber: 3, refDurationSec: 600 }), 3, 600.8)).toBe(1);
  });

  it('本集标过但没确认：扣一档到 0.9，仍在 confirmed 档', () => {
    const anchor = record({ episodeNumber: 3, verified: false });
    expect(confidenceOf(anchor, 3, 600)).toBe(0.9);
    expect(skipTierOf(0.9)).toBe('confirmed');
  });

  it('同集换版本差 5% 仍是沿用档，差 20% 掉进疑似档交给人', () => {
    const anchor = record({ episodeNumber: 3 });
    expect(confidenceOf(anchor, 3, 630)).toBe(0.68);
    expect(skipTierOf(0.68)).toBe('inherited');
    expect(confidenceOf(anchor, 3, 720)).toBe(0.45);
    expect(skipTierOf(0.45)).toBe('suspect');
  });

  it('跨集继承与未确认各再扣 0.1：整季默认投到同长 = 0.65', () => {
    expect(confidenceOf(record({ episodeNumber: EPISODE_ANY }), 4, 600)).toBe(0.65);
    expect(confidenceOf(record({ episodeNumber: 1, verified: false }), 4, 600)).toBe(0.55);
    // 0.55 正好压着自动跳的下限，再低就只出「点击采用」
    expect(skipTierOf(0.55)).toBe('inherited');
    expect(skipTierOf(0.54)).toBe('suspect');
  });

  it('没有分母的老数据不猜：本集 0.9，继承 0.55', () => {
    const legacy = record({ episodeNumber: 3, refDurationSec: 0 });
    expect(confidenceOf(legacy, 3, 600)).toBe(0.9);
    expect(confidenceOf(record({ episodeNumber: 1, refDurationSec: 0 }), 5, 600)).toBe(0.55);
  });

  it('resolveMarksFor 带出两侧来历：集号、来源、是否继承与置信度', () => {
    const season = record({ episodeNumber: EPISODE_ANY, source: 'kv_legacy', verified: false });
    const marks = resolveMarksFor([season], 4, 600);

    expect(marks?.intro).toMatchObject({
      sec: 90,
      episodeNumber: EPISODE_ANY,
      source: 'kv_legacy',
      verified: false,
      inherited: true,
    });
    expect(marks?.intro?.confidence).toBe(0.55);
    expect(marks?.credits?.sec).toBe(540);
  });

  it('某一侧没投出来时那一侧的来历为 null，不拿另一侧的来源冒充', () => {
    const onlyIntro = record({ episodeNumber: 3, creditsStartSec: null });
    const marks = resolveMarksFor([onlyIntro], 3, 600);
    expect(marks?.intro).not.toBeNull();
    expect(marks?.credits).toBeNull();
  });
});

describe('skipProjection · 同指纹直传（P2 / L1）', () => {
  const D = 'sha256:one';

  it('指纹判据要两边都有且相等：老记录与在线播放一律不算命中', () => {
    const withDigest = record({ originDigest: D });
    expect(digestHitOf(withDigest, D)).toBe(true);
    expect(digestHitOf(withDigest, 'sha256:two')).toBe(false);
    expect(digestHitOf(withDigest, null)).toBe(false);
    expect(digestHitOf(withDigest, undefined)).toBe(false);
    expect(digestHitOf(record({}), D)).toBe(false);
  });

  it('逐字节同一份素材：片尾取原秒数，不再按尾部锚点二次投影', () => {
    const anchor = record({ episodeNumber: 3, originDigest: D });
    expect(projectCreditsSec(anchor, 700)).toBe(640);
    expect(projectCreditsSec(anchor, 700, D)).toBe(540);
    expect(projectIntroSec(anchor, 700, D)).toBe(90);
  });

  it('命中指纹时结构闸门不误杀：片头占到一半以上照样直传', () => {
    const long = record({ episodeNumber: 3, originDigest: D, introEndSec: 400, creditsStartSec: 470 });
    expect(projectIntroSec(long, 700)).toBeNull();
    expect(projectIntroSec(long, 700, D)).toBe(400);
  });

  it('命中即满分可信：同一份文件没有"疑似"可言', () => {
    const anchor = record({ episodeNumber: 3, originDigest: D, verified: false });
    const marks = resolveMarksFor([anchor], 3, 700, { digest: D });
    expect(marks?.intro?.confidence).toBe(1);
    expect(marks?.credits?.sec).toBe(540);
    expect(skipTierOf(marks!.credits!.confidence)).toBe('confirmed');
  });

  it('换了指纹就回到投影口径（差 5% 仍是沿用档）', () => {
    const anchor = record({ episodeNumber: 3, originDigest: D });
    const marks = resolveMarksFor([anchor], 3, 630, { digest: 'sha256:other' });
    expect(marks?.intro?.confidence).toBe(0.68);
    expect(marks?.credits?.sec).toBe(570);
  });
});

describe('skipProjection · 线路偏置平移（P2 反馈闭环）', () => {
  it('学到的平移量作用在投影结果上，并标出这一侧挪了多少', () => {
    const marks = resolveMarksFor([record({ episodeNumber: 3 })], 3, 600, {
      bias: { intro: 20, credits: -35 },
    });
    expect(marks?.intro?.sec).toBe(110);
    expect(marks?.intro?.biasSec).toBe(20);
    expect(marks?.credits?.sec).toBe(505);
    expect(marks?.credits?.biasSec).toBe(-35);
  });

  it('平移把疑似档抬到可自动跳：不然学了等于没学', () => {
    const anchor = record({ episodeNumber: 3 });
    expect(resolveMarksFor([anchor], 3, 720)?.intro?.confidence).toBe(0.45);
    const marks = resolveMarksFor([anchor], 3, 720, { bias: { intro: 20 } });
    expect(marks?.intro?.confidence).toBe(0.55);
    expect(skipTierOf(marks!.intro!.confidence)).toBe('inherited');
  });

  it('平移会把边界推出正片时放弃平移：宁可原样也不能卡在两头', () => {
    const marks = resolveMarksFor([record({ episodeNumber: 3 })], 3, 600, {
      bias: { intro: -200, credits: 200 },
    });
    expect(marks?.intro?.sec).toBe(90);
    expect(marks?.intro?.biasSec).toBeUndefined();
    expect(marks?.credits?.sec).toBe(540);
    expect(marks?.credits?.biasSec).toBeUndefined();
  });

  it('锚点出自当前线路时不再叠加偏置：那条秒数里已经含这个偏移', () => {
    const line = 'src1|item-a|资源线路A';
    const anchor = record({ episodeNumber: 3, originLine: line });
    const native = resolveMarksFor([anchor], 3, 600, { bias: { intro: 20 }, lineKey: line });
    expect(native?.intro?.sec).toBe(90);
    expect(native?.intro?.biasSec).toBeUndefined();
    // 同一条锚点用在别的线路上（那条线没学过）才是跨线投影
    const cross = resolveMarksFor([anchor], 3, 600, { bias: { intro: 20 }, lineKey: 'src1|item-b|备用线路' });
    expect(cross?.intro).toMatchObject({ sec: 110, biasSec: 20 });
    // 不给线路键（本地文件）时按跨线处理，维持原行为
    expect(resolveMarksFor([anchor], 3, 600, { bias: { intro: 20 } })?.intro?.sec).toBe(110);
  });

  it('0 与非法偏置等价于不平移，也不改动置信', () => {
    const plain = resolveMarksFor([record({ episodeNumber: 3 })], 3, 600);
    const zeroed = resolveMarksFor([record({ episodeNumber: 3 })], 3, 600, {
      bias: { intro: 0, credits: Number.NaN },
    });
    expect(zeroed?.intro).toEqual(plain?.intro);
    expect(zeroed?.credits).toEqual(plain?.credits);
  });
});

describe('skipProjection · 校准结果合并（P2）', () => {
  function cal(patch: Partial<SkipCalibration> = {}): SkipCalibration {
    return {
      digest: 'sha256:new',
      showKey: 's:破刃之剑#1',
      episodeNumber: 3,
      introEndSec: 120,
      creditsStartSec: 570,
      refDurationSec: 700,
      score: 0.93,
      pairs: 6,
      confidence: 0.84,
      createdAt: 1,
      updatedAt: 5,
      ...patch,
    } as SkipCalibration;
  }

  it('相似度折算置信：刚够下笔给到自动跳下限，满分也压在人工档之下', () => {
    expect(confidenceFromMatch(0.75)).toBe(0.55);
    expect(confidenceFromMatch(0.85)).toBe(0.69);
    expect(confidenceFromMatch(1)).toBe(CONFIDENCE_CALIBRATED_MAX);
    expect(CONFIDENCE_CALIBRATED_MAX).toBeLessThan(0.85);
    // 校准再准也只是"沿用"档：进度条画虚线，用户点一下才升人工档
    expect(skipTierOf(confidenceFromMatch(1))).toBe('inherited');
  });

  it('没有标记记录时校准行独立成立，来历写 frame_match', () => {
    const marks = applyOverlay(null, cal(), 3);
    expect(marks?.intro).toMatchObject({ sec: 120, source: 'frame_match', verified: false, confidence: 0.84 });
    expect(marks?.intro?.inherited).toBe(false);
    expect(marks?.creditsStartSec).toBe(570);
  });

  it('跨集校准行仍算继承（整季默认那版量出来的）', () => {
    const marks = applyOverlay(null, cal({ episodeNumber: EPISODE_ANY }), 3);
    expect(marks?.intro?.inherited).toBe(true);
    expect(marks?.intro?.episodeNumber).toBe(EPISODE_ANY);
  });

  it('更可信者胜：人工确认过的位置盖不掉', () => {
    const own = resolveMarksFor([record({ episodeNumber: 3 })], 3, 600);
    expect(own?.intro?.confidence).toBe(1);
    const marks = applyOverlay(own, cal({ introEndSec: 200, creditsStartSec: 300 }), 3);
    expect(marks?.intro?.sec).toBe(90);
    expect(marks?.credits?.sec).toBe(540);
    expect(marks?.intro?.source).toBe('manual');
  });

  it('投影投到疑似档时让位给校准行，但只让位对得上的那一侧', () => {
    const suspect = resolveMarksFor([record({ episodeNumber: 3 })], 3, 720);
    expect(suspect?.intro?.confidence).toBe(0.45);
    const marks = applyOverlay(suspect, cal({ introEndSec: 130, creditsStartSec: null }), 3);
    expect(marks?.intro).toMatchObject({ sec: 130, source: 'frame_match' });
    expect(marks?.credits?.sec).toBe(660);
    expect(marks?.credits?.source).toBe('manual');
  });

  it('脏行按没校准处理：两侧都没数时不改解析结果', () => {
    const own = resolveMarksFor([record({ episodeNumber: 3 })], 3, 600);
    expect(applyOverlay(own, cal({ introEndSec: null, creditsStartSec: null, updatedAt: 0 }), 3)).toEqual(own);
    expect(applyOverlay(own, null, 3)).toEqual(own);
  });

  it('只有对得上的那一侧参与合并，另一侧保持投影值', () => {
    // 片头那一侧画面没对上（校准行没数），就仍用投影值；片尾对上的是这一版自己的秒数，用它
    const own = resolveMarksFor([record({ episodeNumber: 3 })], 3, 720);
    expect(own?.credits?.confidence).toBeLessThan(CONFIDENCE_CALIBRATED_MAX);
    const marks = applyOverlay(own, cal({ introEndSec: null }), 3);
    expect(marks?.intro?.sec).toBe(90);
    expect(marks?.intro?.source).toBe('manual');
    expect(marks?.credits?.sec).toBe(570);
    expect(marks?.credits?.source).toBe('frame_match');
  });

  it('合并后片头压过片尾：丢可信度低的那一侧，不留一段永远跳不对的区间', () => {
    // 人工片头（1.0）+ 只有校准行提供的片尾：保住人工那侧，丢掉会颠倒的那侧
    const strong = resolveMarksFor(
      [record({ episodeNumber: 3, introEndSec: 300, creditsStartSec: null })],
      3,
      600,
    );
    const beaten = applyOverlay(strong, cal({ introEndSec: 100, creditsStartSec: 200 }), 3);
    expect(beaten?.intro?.sec).toBe(300);
    expect(beaten?.credits).toBeNull();

    // 两侧都是疑似档时按校准行来，谁低丢谁（相等丢片头）
    const weak = resolveMarksFor([record({ episodeNumber: 3, verified: false })], 3, 720);
    const flipped = applyOverlay(weak, cal({ introEndSec: 300, creditsStartSec: 200 }), 3);
    expect(flipped?.intro).toBeNull();
    expect(flipped?.credits?.sec).toBe(200);
  });
});

/**
 * P3：拖错一格的「片头」能把续播顶飞。
 *
 * 真机 2026-12-01 现场是一条 `introEndSec: 1449 / 时长 2795` 的人工标记——播到 400s 返回再点进来，
 * 3 秒后被自动跳到 1450，随后落库盖成 1450，用户看到的就是「进度从没记住」。
 * 所以这里只压置信、不删边界：区间照画、胶囊照出、手点照跳，只是不再替用户跳。
 */
describe('skipProjection · 片头长度合理性上限（P3）', () => {
  it('上限取「绝对秒」与「四分之一时长」的较小者', () => {
    expect(introTooLong(601, 2400)).toBe(true);
    expect(introTooLong(599, 2400)).toBe(false);
    expect(introTooLong(401, 1600)).toBe(true);
    expect(introTooLong(399, 1600)).toBe(false);
    // 时长还没报出来：这条判据没有分母，不该凭它把功能判死
    expect(introTooLong(1449, 0)).toBe(false);
  });

  it('本集人工标记也照样压：秒数与片尾那一侧都不动', () => {
    const marks = resolveMarksFor(
      [record({ episodeNumber: 1, introEndSec: 1449, creditsStartSec: 2572, refDurationSec: 2795 })],
      1,
      2795,
    );
    // 同集同长的人工事实本来就是满分自动跳档，压点只在长度不合理时才生效
    expect(marks?.intro?.confidence).toBe(1);
    expect(skipTierOf(marks?.intro?.confidence ?? 0)).toBe('confirmed');

    const capped = introAutoSkippable(marks, 2795);
    expect(capped?.introEndSec).toBe(1449);
    expect(skipTierOf(capped?.intro?.confidence ?? 0)).toBe('suspect');
    expect(capped?.credits?.confidence).toBe(marks?.credits?.confidence);
  });

  it('同指纹直传的满分也压得回去：上限只认秒数与时长，不认来历', () => {
    const direct = resolveMarksFor(
      [record({ episodeNumber: 1, originDigest: 'b013e44', introEndSec: 1449, refDurationSec: 2795 })],
      1,
      2795,
      { digest: 'b013e44' },
    );
    expect(direct?.intro?.confidence).toBe(1);
    expect(introAutoSkippable(direct, 2795)?.intro?.confidence).toBeLessThan(CONFIDENCE_AUTO);
  });

  it('长度合理时原样返回同一个对象：不该为没必要的降级触发一次重渲染', () => {
    const marks = resolveMarksFor([record({ introEndSec: 90 })], 1, 600);
    expect(introAutoSkippable(marks, 600)).toBe(marks);
    expect(introAutoSkippable(null, 600)).toBeNull();
  });
});
