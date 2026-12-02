/**
 * 片头/片尾标记的身份键与投影（纯函数，零 IO）
 *
 * 四条口径决定了这套数据能不能跨版本用：
 *
 * 1. **作品身份键**用 `showIdentityOf`（根标题 + 季号），不用 mediaId。
 *    `mediaIdOf(sourceId, sourceItemId)` 把源编进了哈希，换源/换线路必定是新 mediaId，
 *    旧口径下「同一季集的第二版本」等于一部新片，标记只能重标。
 * 2. **片头锚定在开头，片尾锚定在结尾**。同一集的不同版本，多出来的内容几乎都在两头：
 *    片头之前是前情提要/台标/中插广告，正片之后是花絮/下集预告。所以片头直接搬绝对秒，
 *    片尾搬「离结尾多远」这个偏移量——`duration − (refDurationSec − creditsStartSec)`。
 *    没有 `refDurationSec` 就当没有分母，退回绝对秒（v7 迁移来的老数据正是这种）。
 * 3. **同指纹（L1）优先于投影**：`originDigest === 正在播的 digest` 就是同一份素材，秒数直传。
 * 4. **线路偏置（P2 反馈闭环）在投影之上平移**：同一作品同一线路上反复被人工改出的固定差值
 *    由调用方算好传进来（本模块不读 kv），并在 `SkipBoundary.biasSec` 里留痕。
 *    锚点自己就是在这条线路上标的（`originLine === lineKey`）时不平移——差值已经在那条秒数里了。
 *
 * 帧率不参与建模：边界一律存秒，23.976 / 25 / 29.97 的差异只在导入导出边界换算毫秒时出现。
 */
import { showIdentityOf } from '@/services/searchAggregate';
import { stableId } from '@/shared/id';
import type {
  SkipBoundary,
  SkipCalibration,
  SkipMarkRecord,
  SkipMarks,
  SkipTier,
} from '@/types';

/** 集号哨兵：整季通用（v7 迁移来的老数据、以及解析不出集号的条目） */
export const EPISODE_ANY = -1;

/** 边界离片头/片尾太近没有跳的意义，也会让胶囊一闪而过（v7 起同一口径） */
export const MIN_INTRO_SEC = 3;
export const MIN_CREDITS_TAIL_SEC = 5;

/**
 * 结构闸门：真正的片头不会长过半集，片尾不会早于半集。
 *
 * 只在**跨时长投影**时生效。一条 180s 的片尾标记用在自己那一版（600s）是用户标的事实，
 * 必须原样生效；但同一条按尾部锚点投到 500s 的版本上是 500−(600−180)=80s——落在正片刚开始，
 * 那是"两版结构根本不同"的信号（多半是长片/合集冒充了单季标记），此时宁可不跳也不能乱跳。
 */
export const MAX_INTRO_RATIO = 0.5;
export const MIN_CREDITS_RATIO = 0.5;

/**
 * 片头长度的合理性上限（P3）。
 *
 * 上面的结构闸门只管跨时长投影，本集自己标的那条按「用户事实」原样生效——可拖错一格就是
 * 一条 24 分钟的「片头」（真机 2026-12-01：`introEndSec: 1449 / 时长 2795`）。续播点落在它里面
 * 会被自动跳顶掉，落库再盖一层，用户看到的就是「进度从没记住」。超过上限不再当片头看：
 * 边界留着（胶囊照出、手点照跳），只是不替用户跳。
 */
export const MAX_AUTO_INTRO_SEC = 600;
export const MAX_AUTO_INTRO_RATIO = 0.25;

/** 这条片头长到不像片头（只管片头侧：片尾落点在结尾，跳错也跳不出正片） */
export function introTooLong(sec: number, durationSec: number): boolean {
  if (!(durationSec > 0)) return false;
  return sec > Math.min(MAX_AUTO_INTRO_SEC, durationSec * MAX_AUTO_INTRO_RATIO);
}

/** 时长差在这一秒数以内按「同一版」处理：浮点时长与取整误差不该触发结构闸门 */
const SAME_SPACE_TOLERANCE_SEC = 1;

/**
 * 置信度闸门（P1）。
 *
 * - `>= CONFIDENCE_CONFIRMED`：等同用户自己标的事实，进度条画实线、按设置自动跳；
 * - `>= CONFIDENCE_AUTO`：跨版本沿用，仍然自动跳，但界面要写出「沿用自哪一集」；
 * - 更低：只出「疑似片头 · 点击采用」，**不自动跳**——跳错比不跳难受得多，这档必须交给人。
 */
export const CONFIDENCE_CONFIRMED = 0.85;
export const CONFIDENCE_AUTO = 0.55;
export type { SkipTier };

export function skipTierOf(confidence: number): SkipTier {
  if (confidence >= CONFIDENCE_CONFIRMED) return 'confirmed';
  if (confidence >= CONFIDENCE_AUTO) return 'inherited';
  return 'suspect';
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/**
 * 这条锚点用在目标时长上的可信度。
 *
 * 方案里给的是「投影起点 0.6、时长差每 1% 扣 0.02」，照抄会让最常见的换源场景（同集两版差
 * 10%）直接掉进「疑似」档，等于自动复用白做。这里改成：**用户标在自己那一版上的事实不扣分**，
 * 只有真的发生跨时长投影才按差值扣（1% 扣 0.015，扣满 0.3 封底），继承与未确认各再扣 0.1。
 * 效果：差 5% ≈ 0.68（沿用、自动跳）、差 20% ≈ 0.45（疑似、要点）、本集原样 = 1.0。
 *
 * L1 走的是另一条路：指纹相同就是同一份素材，没有"偏移"可言，直接给满分，不进入这套扣分模型。
 */
export function confidenceOf(
  anchor: SkipMarkRecord,
  episodeNumber: number,
  durationSec: number,
  digestHit = false,
): number {
  if (digestHit) return 1;
  const exact = anchor.episodeNumber === episodeNumber && anchor.episodeNumber !== EPISODE_ANY;
  const hasDenominator = finiteOrNull(anchor.refDurationSec) && anchor.refDurationSec > 0;
  if (!hasDenominator) {
    // v7 迁移来的老数据没有分母，只能绝对秒直取：同版本时长下没问题，跨版本无从判断
    return exact ? 0.9 : 0.55;
  }
  const diffRatio = Math.abs(durationSec - anchor.refDurationSec) / anchor.refDurationSec;
  if (exact && diffRatio * durationSec <= SAME_SPACE_TOLERANCE_SEC) return anchor.verified ? 1 : 0.9;
  let score = 0.75 - Math.min(0.3, diffRatio * 1.5);
  if (!exact) score -= 0.1;
  if (!anchor.verified) score -= 0.1;
  return clamp01(Math.round(score * 100) / 100);
}

/** 作品身份（标记归属键 + 季号，季号只是给管理页与将来对接媒体服务器留着的数据） */
export interface ShowRef {
  showKey: string;
  season: number | null;
}

/**
 * 作品身份键。
 *
 * 标题解析不出来（本地无条目、详情页没带标题）时退回 mediaId 键——等价于升级前的行为，
 * 只是不会再冒充「跨源通用」。跨季打包写法（`1-5季`）单独成键：它的集号与单季条目不可比。
 */
export function showRefOf(title: string | null | undefined, mediaId: string): ShowRef {
  const raw = title?.trim() ?? '';
  if (!raw) return { showKey: `m:${mediaId}`, season: null };
  const identity = showIdentityOf(raw);
  const root = identity.root || raw;
  if (identity.crossSeason) return { showKey: `x:${root}`, season: null };
  return { showKey: `s:${root}#${identity.season ?? 0}`, season: identity.season };
}

/** 标记主键：`showKey + 集号`，唯一口径，别处不要再自己拼 */
export function skipMarkIdOf(showKey: string, episodeNumber: number): string {
  return stableId('skip', showKey, episodeNumber);
}

function finiteOrNull(sec: number | null): sec is number {
  return typeof sec === 'number' && Number.isFinite(sec);
}

/** 有分母且目标时长与采集时长明显不同，才需要结构闸门 */
function needsStructureGuard(anchor: SkipMarkRecord, durationSec: number): boolean {
  const hasDenominator = finiteOrNull(anchor.refDurationSec) && anchor.refDurationSec > 0;
  if (!hasDenominator) return false;
  return Math.abs(durationSec - anchor.refDurationSec) > SAME_SPACE_TOLERANCE_SEC;
}

/**
 * L1（P2）：这条锚点是不是标在"手上这一份素材"上的。
 *
 * 判据是下载侧算出来的整集内容指纹（`DownloadTask.contentDigest`）：指纹相同 = 逐字节同一份
 * 视频，片头片尾当然在同一秒。所以两侧秒数原样直传，既不做尾部锚定，也不看时长差闸门——
 * 闸门在这种情形下只会因为浮点时长差异把一条确定无疑的标记误杀。
 * 在线播放与老记录没有指纹，恒为 false，行为与升级前一致。
 */
export function digestHitOf(anchor: SkipMarkRecord, digest?: string | null): boolean {
  return !!digest && !!anchor.originDigest && anchor.originDigest === digest;
}

/** 片头结束点投影到目标时长；不可用时返回 null（这一侧不跳） */
export function projectIntroSec(
  anchor: SkipMarkRecord,
  durationSec: number,
  digest?: string | null,
): number | null {
  if (!finiteOrNull(anchor.introEndSec) || durationSec <= 0) return null;
  const value = Math.round(anchor.introEndSec);
  if (value < MIN_INTRO_SEC) return null;
  if (value > durationSec - MIN_CREDITS_TAIL_SEC) return null;
  if (digestHitOf(anchor, digest)) return value;
  if (needsStructureGuard(anchor, durationSec) && value > durationSec * MAX_INTRO_RATIO) return null;
  return value;
}

/** 片尾开始点投影到目标时长（尾部锚定）；不可用时返回 null */
export function projectCreditsSec(
  anchor: SkipMarkRecord,
  durationSec: number,
  digest?: string | null,
): number | null {
  if (!finiteOrNull(anchor.creditsStartSec) || durationSec <= 0) return null;
  const direct = digestHitOf(anchor, digest);
  const hasDenominator = finiteOrNull(anchor.refDurationSec) && anchor.refDurationSec > 0;
  const value = direct || !hasDenominator
    ? Math.round(anchor.creditsStartSec)
    : Math.round(durationSec - (anchor.refDurationSec - anchor.creditsStartSec));
  if (value < MIN_CREDITS_TAIL_SEC) return null;
  if (value > durationSec - MIN_CREDITS_TAIL_SEC) return null;
  if (!direct && needsStructureGuard(anchor, durationSec) && value < durationSec * MIN_CREDITS_RATIO) {
    return null;
  }
  return value;
}

/**
 * 同一作品下的候选标记排序：本集的 > 其它集（人工确认优先、其次最新）> 整季通用。
 *
 * 通用条排在最后是有意的：v7 迁移来的记录没有分母（只能直取绝对秒），
 * 而任何一条带 `refDurationSec` 的本集/它集标记都能做尾部锚定投影，证据更硬。
 *
 * `lineKey` 只用来打破「更新时间同毫秒」这一档并列：同源线路量出来的锚点已经含这条线的
 * 系统性偏移，跨线路那条还要再叠一次偏置。同毫秒时按集号升序会让跨线路那条胜出，等于
 * 把边界继承到错误的集上并且重复计费偏置——`updatedAt` 是毫秒精度，两次连续写完全撞得进来。
 */
export function sortAnchors(
  records: SkipMarkRecord[],
  episodeNumber: number,
  lineKey?: string | null,
): SkipMarkRecord[] {
  const rank = (record: SkipMarkRecord): number => {
    if (record.episodeNumber === episodeNumber) return 0;
    if (record.episodeNumber === EPISODE_ANY) return 2;
    return 1;
  };
  const sameLine = (record: SkipMarkRecord): number =>
    !!lineKey && record.originLine === lineKey ? 0 : 1;
  return [...records].sort((a, b) => {
    const byRank = rank(a) - rank(b);
    if (byRank !== 0) return byRank;
    if (a.verified !== b.verified) return a.verified ? -1 : 1;
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
    const byLine = sameLine(a) - sameLine(b);
    if (byLine !== 0) return byLine;
    return a.episodeNumber - b.episodeNumber;
  });
}

/**
 * 按侧挑锚点：片头与片尾各自取第一条能投影出数值的候选。
 *
 * 分侧是有意的——用户可能在第 4 集只重标了片头（换了个新 OP），片尾仍该沿用整季那一条；
 * 合成一条记录就会把另一侧一起覆盖掉。
 */
export function pickSide(
  sorted: SkipMarkRecord[],
  durationSec: number,
  project: (anchor: SkipMarkRecord, durationSec: number, digest?: string | null) => number | null,
  digest?: string | null,
): { sec: number; anchor: SkipMarkRecord } | null {
  for (const anchor of sorted) {
    const sec = project(anchor, durationSec, digest);
    if (sec !== null) return { sec, anchor };
  }
  return null;
}

/** 解析时可以带上的外部证据（都由调用方从各自的存储里读好，本模块仍然零 IO） */
export interface ResolveOptions {
  /** 正在播的这份产物的内容指纹（L1 直传判据） */
  digest?: string | null;
  /** 按侧的线路偏置秒数（P2 反馈闭环学来的，0/省略 = 不平移） */
  bias?: Partial<Record<SkipSideKey, number>>;
  /** 正在播的这条线路（P2）：锚点本来就出自这条线路时不再叠加偏置，见 `SkipMarkRecord.originLine` */
  lineKey?: string | null;
}

export type SkipSideKey = 'intro' | 'credits';

/**
 * 偏置平移后的落点：越界（贴着两头、没有跳的意义）就放弃平移，宁可不平移也不能把边界推出正片。
 */
function applyBias(sec: number, bias: number, durationSec: number): { sec: number; biasSec: number } {
  if (!bias || !Number.isFinite(bias)) return { sec, biasSec: 0 };
  const next = Math.round(sec + bias);
  if (next < MIN_INTRO_SEC || next > durationSec - MIN_CREDITS_TAIL_SEC) return { sec, biasSec: 0 };
  return { sec: next, biasSec: Math.round(bias) };
}

/** 校准行能给出的最高置信：机器量出来的永远差人工一档（进度条虚线 + 胶囊写「沿用」） */
export const CONFIDENCE_CALIBRATED_MAX = CONFIDENCE_CONFIRMED - 0.01;

/**
 * 帧匹配相似度折算成置信度。
 *
 * `MIN_SCORE`（0.75）刚够下笔，给到自动跳门槛；每高 1% 加 0.014，满分也就压在
 * `CONFIDENCE_CALIBRATED_MAX` 之下——校准再准也不冒充"用户亲手标的"，
 * 那一档只能由人工标记或「锁定」换来。
 */
export function confidenceFromMatch(score: number): number {
  const raw = CONFIDENCE_AUTO + (score - 0.75) * 1.4;
  return Math.round(clamp01(Math.min(CONFIDENCE_CALIBRATED_MAX, raw)) * 100) / 100;
}

/**
 * 把"按指纹校准出的这一版边界"并到解析结果上（P2）。
 *
 * 更可信者胜：本集人工值 / 同指纹直传（置信 1）压过校准行；投影差得远的（疑似档）让位给校准行。
 * 校准行的秒数量的是**这一份素材**，所以不再叠加线路偏置，也不按尾部锚点二次投影。
 * 两侧合并后若出现片头压过片尾，丢可信度低的那一侧。
 */
export function applyOverlay(
  marks: SkipMarks | null,
  cal: SkipCalibration | null,
  episodeNumber: number,
): SkipMarks | null {
  if (!cal) return marks;
  const sideOf = (side: SkipSideKey): SkipBoundary | null => {
    const sec = side === 'intro' ? cal.introEndSec : cal.creditsStartSec;
    if (sec === null || !Number.isFinite(sec)) return null;
    return {
      sec: Math.round(sec),
      episodeNumber: cal.episodeNumber,
      source: 'frame_match',
      confidence: Math.min(CONFIDENCE_CALIBRATED_MAX, cal.confidence),
      verified: false,
      inherited: cal.episodeNumber !== episodeNumber,
    };
  };
  const pick = (side: SkipSideKey): SkipBoundary | null => {
    const overlay = sideOf(side);
    if (!overlay) return marks?.[side] ?? null;
    const own = marks?.[side] ?? null;
    return own && own.confidence >= overlay.confidence ? own : overlay;
  };
  let intro = pick('intro');
  let credits = pick('credits');
  if (intro === null && credits === null) return marks;
  if (intro !== null && credits !== null && intro.sec >= credits.sec) {
    if (credits.confidence >= intro.confidence) intro = null;
    else credits = null;
  }
  return {
    introEndSec: intro?.sec ?? null,
    creditsStartSec: credits?.sec ?? null,
    updatedAt: Math.max(marks?.updatedAt ?? 0, cal.updatedAt),
    intro,
    credits,
  };
}

/**
 * 这一侧的片头该不该替用户跳（P3）。
 *
 * 放在覆盖层合并之后统一判：指纹直传给满分、线路偏置把置信抬到自动档，这两条路都可能把一条
 * 拖错的长片头送进「自动跳」——合理性上限只认秒数与时长，谁抬上来的都照样压回疑似档。
 * 只动置信不动秒数，所以进度条上的区间、胶囊文案与「点一下即采用」全都保持原样。
 */
export function introAutoSkippable(marks: SkipMarks | null, durationSec: number): SkipMarks | null {
  if (!marks?.intro || !introTooLong(marks.intro.sec, durationSec)) return marks;
  const confidence = Math.min(marks.intro.confidence, CONFIDENCE_AUTO - 0.01);
  if (confidence === marks.intro.confidence) return marks;
  return { ...marks, intro: { ...marks.intro, confidence } };
}

/**
 * 解析「正在播的这一集」该用哪些区间。
 *
 * 本集有自己的记录时只信本集的：一侧为 null 就是用户明确清过，不再回退去继承整季锚点。
 * 这不会把继承链弄断——写侧每次落笔都会把另一侧当时解析出的值一并投影进这条记录。
 * 本集没有记录才按侧继承（片头、片尾可以来自不同集的两条锚点）。
 *
 * `options.digest`（L1）命中时该侧秒数原样直传且置信满分；`options.bias`（P2 反馈闭环）
 * 在投影结果之上做线路系统性平移，并把置信抬到"可自动跳"档——这条偏置本来就是用户在
 * 这条线路上改出来的，继续按未校准的疑似档只出胶囊，等于学习白学。
 */
export function resolveMarksFor(
  records: SkipMarkRecord[],
  episodeNumber: number,
  durationSec: number,
  options: ResolveOptions = {},
): SkipMarks | null {
  const digest = options.digest ?? null;
  const sorted = sortAnchors(records, episodeNumber, options.lineKey ?? null);
  const exact = sorted.find((record) => record.episodeNumber === episodeNumber) ?? null;
  const pool = exact ? [exact] : sorted;
  type Picked = { sec: number; anchor: SkipMarkRecord; biasSec: number };
  const shift = (
    picked: { sec: number; anchor: SkipMarkRecord } | null,
    side: SkipSideKey,
  ): Picked | null => {
    if (!picked) return null;
    // 锚点本来就在这条线路上量出来（`originLine` 对得上）：偏置已经在这条值里了，再加一次就过头
    const native = !!options.lineKey && picked.anchor.originLine === options.lineKey;
    const moved = native
      ? { sec: picked.sec, biasSec: 0 }
      : applyBias(picked.sec, options.bias?.[side] ?? 0, durationSec);
    return { sec: moved.sec, anchor: picked.anchor, biasSec: moved.biasSec };
  };
  let intro: Picked | null = shift(pickSide(pool, durationSec, projectIntroSec, digest), 'intro');
  let credits: Picked | null = shift(
    pickSide(pool, durationSec, projectCreditsSec, digest),
    'credits',
  );
  if (intro === null && credits === null) return null;
  // 继承来的两侧可能颠倒（片头来自整季、片尾投影后跑到片头前面）：丢排序靠后的那一侧
  if (intro !== null && credits !== null && intro.sec >= credits.sec) {
    if (pool.indexOf(credits.anchor) >= pool.indexOf(intro.anchor)) credits = null;
    else intro = null;
  }
  const boundary = (picked: Picked | null): SkipBoundary | null => {
    if (!picked) return null;
    const { sec, anchor, biasSec } = picked;
    const direct = digestHitOf(anchor, digest);
    const confidence = confidenceOf(anchor, episodeNumber, durationSec, direct);
    return {
      sec,
      episodeNumber: anchor.episodeNumber,
      source: anchor.source,
      verified: anchor.verified,
      inherited: anchor.episodeNumber !== episodeNumber,
      confidence: biasSec === 0 ? confidence : Math.max(confidence, CONFIDENCE_AUTO),
      ...(biasSec === 0 ? {} : { biasSec }),
    };
  };
  return {
    introEndSec: intro?.sec ?? null,
    creditsStartSec: credits?.sec ?? null,
    updatedAt: Math.max(intro?.anchor.updatedAt ?? 0, credits?.anchor.updatedAt ?? 0),
    intro: boundary(intro),
    credits: boundary(credits),
  };
}
