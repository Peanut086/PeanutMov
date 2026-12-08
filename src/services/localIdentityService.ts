/**
 * 本地作品的身份聚合（MD-01 批次 B/C）
 *
 * 输入是「一个目录里每个视频文件的解析候选」，输出是目录级（= 作品级，决策 U1）的
 * `year / mediaKind / episodeCount / parsedTitle / parseConfidence / needsReviewCount`。
 * 聚合单独成模块而不是塞进解析器，因为两件事看的对象不同：解析器只看**一个名字**，
 * 聚合要的是一目录名字之间的**关系**——有没有反证、是不是每个文件都说话。
 *
 * 五条纪律，都是为了让界面上那个数字经得起追问：
 *
 * 1. **矛盾就交回 `null`，不投票、不取第一个**。同目录出现 2019 与 2021 两个年份时，
 *    取第一个等于蒙一次；票多数同理——片库卡片上只有一个位置，用户无从发现那是几条
 *    弱线索的平均值。宁可显示「未知」，也不能显示一个说不出依据的值。
 *    （只有一方说话、没有反证时另说：那一年份照采，见「一致 = 没有反证」。）
 * 2. **`episodeCount` 只在每个视频都拿到集号时才给数**。否则这个数字会把「认不出来的」
 *    算成「不存在的」：12 个文件认出 9 个就说「共 9 集」，是对用户的一片库下结论。
 * 3. **`parsedTitle` 要至少两个文件一致**才成立。一个游离文件名（`花絮.mp4`）不该替整部作品改名，
 *    而单样本本来也谈不上「一致」。凑不足就交回 `null`，由调用方继续用目录名（决策 U1 不变）。
 * 4. **`parseConfidence` 说的是这里给出的结论有多硬**，不是目录里最差那个文件有多差：
 *    命名整齐的剧集混一个认不出的花絮，类型仍站得住（`medium`），欠的那一条由
 *    `needsReviewCount` 说。只有「名字把集号写明了、且每个文件都数得出集」才给 `high`——
 *    那时「共 N 集」是抄来的，不是推出来的。电影到不了 `high`：单文件 = 一部电影本身是启发式。
 * 5. **用户确认过的那几格优先于推断，但只在内容没变时优先**（批次 C / 决策 X4）。
 *    确认按 `fileId` 存、按 `revision` 判活：改名照样生效，换内容就作废重新进待确认队列，
 *    但**行留着**——一次内容变化不该把用户说过的话抹掉。`'user'` 这一档因此永远说得出来源。
 *
 * 性能口径：`feedVideo` 与 `resolveIdentity` 都必须是同步纯函数——投影走 IDB 游标，
 * 回调里 await 非 IDB 的 promise 会让事务自动提交、游标作废。
 */
import { parseLocalFileName } from '@/sources/mapping/localFileNameParser';
import type { LocalFileNameParse } from '@/sources/mapping/localFileNameParser';
import { dirOfPath, nameOfPath } from '@/shared/localPaths';
import type {
  LocalFileEntry,
  LocalParseConfidence,
  LocalParseOverride,
  LocalParseOverridePatch,
  MediaType,
} from '@/types';

export interface DirIdentity {
  /** 目录内**唯一一致**的年份证据；多个不同年份 = 矛盾 → `null`；用户确认过则直接采用确认值 */
  year: number | null;
  /**
   * 类型：≥2 个不同集号或任一文件写了明确季集标记 = 剧集；
   * 只有一个视频、全无季集证据、且它自己读得出片名或年份 = 电影；其余 `null`
   * （多版本、未命名分集、`a.mp4` 这类素材都落在 `null`，不冒充 `'other'`）。
   */
  mediaKind: MediaType | null;
  /** 每个视频都拿到集号时给「已识别的集数」，否则 `null`（见文件头纪律 2） */
  episodeCount: number | null;
  /**
   * PL-01：有 ≥2 个文件指向同一 (季, 集) 的集数——`episodeBearing` 与 `episodeKeys.size` 的差额
   * 就是多出来的版本。只有集号判得齐才给数，否则 `null`：拿不出的证据不写成 0。
   */
  multiVersionEpisodes: number | null;
  /** PL-01：单集最多版本数；判不出集号时 `null` */
  maxVersionsPerEpisode: number | null;
  /** PL-01：作品级版本数（= 单集最多版本数），供片库「单版本 / 多版本」筛选；判不出为 null */
  versionCount: number | null;
  /** 文件名里一致的那段片名；不成立时 `null`，由调用方回落目录名 */
  parsedTitle: string | null;
  parseConfidence: LocalParseConfidence;
  /** 需要用户过目的**文件**条数：把握度 low 的、确认过但内容已换的、以及年份矛盾里各执一词的那些 */
  needsReviewCount: number;
}

/** 滚动累加器：只存计数与集合，不存文件名——一个大目录平铺几万个文件时也不能把整目录名字留在手里 */
export interface IdentityAccumulator {
  videos: number;
  /** 已识别的 (季, 集) 组合。按对去重而不是只按集号：两季各 12 集是 24 集，不是 12 集 */
  episodeKeys: Set<string>;
  /** PL-01：每个集号下的视频文件条数（同一集两个版本 = 2 条、1 个集号） */
  episodeFileCounts: Map<string, number>;
  /** 拿到集号的视频条数（与 `episodeKeys.size` 不同：同一集的两个版本是 2 条、1 个集号） */
  episodeBearing: number;
  /** 带明确季集标记（② 层）的文件条数，`high` 的门槛。只数文件名，用户确认走 `'user'` 那一档 */
  explicitMarks: number;
  yearCounts: Map<number, number>;
  /** 带**推断**年份证据的文件条数（年份矛盾时要把它们全部送去确认） */
  yearBearing: number;
  /** 文件名里读得出片名的文件条数（`movie` 的门槛之一：`a.mp4` 这种不算个作品名） */
  namedFiles: number;
  /** 片名候选的归一化键 → 出现次数与原样写法 */
  titleHits: Map<string, number>;
  titleSample: Map<string, string>;
  /** 需要过目的文件条数（把握度 low 或确认过期），以及其中同时带推断年份证据的条数（并集要减交集） */
  flaggedFiles: number;
  flaggedAndYearFiles: number;
  /* ---- 批次 C：用户确认 ---- */
  /** 本轮**生效**的确认条数（>0 即整行结论带上 `'user'`） */
  appliedOverrides: number;
  /** 用户写过的片名，`at` = 那次确认的时刻（同目录内多次改口时以最后一次为准） */
  userTitle: { value: string; at: number } | null;
  /** 用户写过的年份，同上；多条不一致时不能靠文件顺序决定谁赢 */
  userYear: { value: number; at: number } | null;
  /** 用户确认过一个像样片名的文件条数——单文件目录靠它才敢从「素材」升格成「一部电影」 */
  userNamed: number;
  /** 有确认但内容代次已变的条数：确认不生效，但行保留，文件重新进待确认队列 */
  staleOverrides: number;
}

export function createIdentityAccumulator(): IdentityAccumulator {
  return {
    videos: 0,
    episodeKeys: new Set(),
    episodeFileCounts: new Map(),
    episodeBearing: 0,
    explicitMarks: 0,
    yearCounts: new Map(),
    yearBearing: 0,
    namedFiles: 0,
    titleHits: new Map(),
    titleSample: new Map(),
    flaggedFiles: 0,
    flaggedAndYearFiles: 0,
    appliedOverrides: 0,
    userTitle: null,
    userYear: null,
    userNamed: 0,
    staleOverrides: 0,
  };
}

/** patch 里写了这一格（含明确写「没有」的 `null`）才算用户说过；没写的由解析器说话 */
function asserted(patch: LocalParseOverridePatch | null, key: keyof LocalParseOverridePatch) {
  return patch !== null && Object.prototype.hasOwnProperty.call(patch, key);
}

/** 一条确认本轮是否生效：`fileId` 对上（由调用方保证）且内容代次没变（决策 W5 的 `revision`） */
export function isOverrideLive(override: LocalParseOverride, entry: LocalFileEntry): boolean {
  return override.revision === (entry.revision ?? 1);
}

/**
 * 一个视频文件进账。字幕、nfo、海报**不喂进来**：它们是侧车，
 * 一条 `士兵突击.S01E02.zh.srt` 的命名规律属于视频那一侧，算两次只会把计数搞脏。
 *
 * `override` 是这条文件的用户确认：生效时**替换**解析结果里被写过的格子（用户的话优先），
 * 代次对不上时不替换、只把这条文件重新送回待确认队列（推断不该冒充他确认过的东西）。
 */
export function feedVideo(
  acc: IdentityAccumulator,
  entry: LocalFileEntry,
  override?: LocalParseOverride | null,
): void {
  const dirPath = dirOfPath(entry.relativePath);
  const parsed = parseLocalFileName({ fileName: nameOfPath(entry.relativePath), dirPath });
  const live = !!override && isOverrideLive(override, entry);
  const patch = live && override ? override.patch : null;
  if (override && !live) acc.staleOverrides += 1;
  if (patch) acc.appliedOverrides += 1;
  const at = override?.confirmedAt ?? 0;

  acc.videos += 1;
  if (parsed.explicitMark) acc.explicitMarks += 1;

  const episode = asserted(patch, 'episode') ? (patch?.episode ?? null) : parsed.episode;
  if (episode !== null) {
    const season = asserted(patch, 'season') ? (patch?.season ?? null) : parsed.season;
    // 季号未知时按「无季」归并：`第3集` 与 `S01第3集` 指同一集，但两季各第 3 集不是
    acc.episodeKeys.add(`${season ?? '-'}|${episode}`);
    acc.episodeFileCounts.set(
      `${season ?? '-'}|${episode}`,
      (acc.episodeFileCounts.get(`${season ?? '-'}|${episode}`) ?? 0) + 1,
    );
    acc.episodeBearing += 1;
  }

  // 用户写过这一格 → 推断就不再参与年份的「一致 / 矛盾」判定：他的数是事实，不是票
  if (asserted(patch, 'year')) {
    const value = patch?.year ?? null;
    if (value !== null && at >= (acc.userYear?.at ?? -1)) acc.userYear = { value, at };
  } else if (parsed.year !== null) {
    acc.yearCounts.set(parsed.year, (acc.yearCounts.get(parsed.year) ?? 0) + 1);
    acc.yearBearing += 1;
  }

  if (asserted(patch, 'title')) {
    const value = patch?.title ?? null;
    if (value) {
      if (at >= (acc.userTitle?.at ?? -1)) acc.userTitle = { value, at };
      acc.userNamed += 1;
    }
  } else if (parsed.titleSource === 'filename' && parsed.title !== null) {
    // 只有**从文件名读出来**的片名才算候选：目录名是调用方的兜底，不能自己给自己投票
    acc.namedFiles += 1;
    const key = parsed.title.toLowerCase();
    acc.titleHits.set(key, (acc.titleHits.get(key) ?? 0) + 1);
    if (!acc.titleSample.has(key)) acc.titleSample.set(key, parsed.title);
  }

  // 确认生效的文件已经有人替它说过话了，不再进待确认队列；确认过期则一定要再问一次
  if (!patch && (parsed.confidence === 'low' || (!!override && !live))) {
    acc.flaggedFiles += 1;
    if (parsed.year !== null) acc.flaggedAndYearFiles += 1;
  }
}

/** 一个目录结算完：把累加器换成能对外的结论 */
export function resolveIdentity(acc: IdentityAccumulator): DirIdentity {
  const hasEpisodeEvidence = acc.episodeKeys.size > 0 || acc.explicitMarks > 0;
  const allEpisodes = acc.videos > 0 && acc.episodeBearing === acc.videos;

  // 类型：两个以上不同集号，或名字里写了明确季集标记（`S01E02` 就是自证是剧集的一集），都算剧集；
  // 只有一个文件时还要它**自己长得像个作品名**（文件名里读得出片名或年份，或用户确认过）才敢说是电影——
  // `随手拍/a.mp4` 那种单文件目录既可能是电影也可能是一段没命名的素材，宁可乐观地留白
  let mediaKind: MediaType | null = null;
  if (acc.episodeKeys.size >= 2 || acc.explicitMarks > 0) mediaKind = 'series';
  else if (
    acc.videos === 1 &&
    !hasEpisodeEvidence &&
    (acc.namedFiles > 0 || acc.yearBearing > 0 || acc.userNamed > 0)
  ) {
    mediaKind = 'movie';
  }

  // 年份：用户写过就以他为准（同目录里改过几次口时，最后写的那次算，面板上念得出时刻）；
  // 否则只有一个取值才算「一致」，两个以上说明这目录里混了别的东西，交给用户判
  let year: number | null;
  if (acc.userYear !== null) year = acc.userYear.value;
  else year = acc.yearCounts.size === 1 ? ([...acc.yearCounts.keys()][0] ?? null) : null;
  const yearConflict = acc.userYear === null && acc.yearCounts.size >= 2;

  // 片名：用户写过就算；否则要唯一取值 **且** 至少两个文件说过同样的话
  const only = acc.titleHits.size === 1 ? [...acc.titleHits.entries()][0] : undefined;
  const parsedTitle =
    acc.userTitle?.value ??
    (only !== undefined && only[1] >= 2 ? (acc.titleSample.get(only[0]) ?? null) : null);

  const episodeCount = allEpisodes ? acc.episodeKeys.size : null;
  const versionCounts = [...acc.episodeFileCounts.values()];
  const maxVersionsPerEpisode = versionCounts.length > 0 ? Math.max(...versionCounts) : null;
  const multiVersionEpisodes = allEpisodes
    ? versionCounts.filter((count) => count >= 2).length
    : null;
  const versionCount = allEpisodes ? maxVersionsPerEpisode : null;
  const hasConclusion =
    mediaKind !== null || episodeCount !== null || year !== null || parsedTitle !== null;
  // `'user'` 排在 `'high'` 之上：确认是事实，不是推断。
  // `high` 只留给「名字把集号写明了，且目录里每个视频都数得出集」这一种情形：
  // 那时片库上的「共 N 集」不是推断出来的，是抄来的。电影走不到这一档，
  // 因为「一个视频文件 = 一部电影」本身是启发式，不是文件名告诉我们的。
  const parseConfidence: LocalParseConfidence =
    acc.appliedOverrides > 0 && hasConclusion
      ? 'user'
      : mediaKind === 'series' && episodeCount !== null && acc.explicitMarks > 0
        ? 'high'
        : hasConclusion
          ? 'medium'
          : 'low';

  const needsReviewCount =
    acc.flaggedFiles + (yearConflict ? acc.yearBearing - acc.flaggedAndYearFiles : 0);

  return {
    year,
    mediaKind,
    episodeCount,
    multiVersionEpisodes,
    maxVersionsPerEpisode,
    versionCount,
    parsedTitle,
    parseConfidence,
    needsReviewCount,
  };
}

/**
 * 一步到位的版本（单测与非流式场合用）：给一个目录的视频条目，要结论。
 * 投影重建走的是累加器那条滚动路径，不要用这个——它要求把整目录条目一次握在手里。
 */
export function identityOfVideos(
  videos: readonly LocalFileEntry[],
  overrides?: readonly LocalParseOverride[],
): DirIdentity {
  const acc = createIdentityAccumulator();
  const byId = new Map((overrides ?? []).map((row) => [row.fileId, row]));
  for (const entry of videos) feedVideo(acc, entry, byId.get(entry.id) ?? null);
  return resolveIdentity(acc);
}

/* ---------- 待确认清单（批次 C 的确认面板） ---------- */

/** 面板里一行：一个视频文件的「解析原判 + 用户确认 + 生效值」 */
export interface LocalIdentityReviewItem {
  fileId: string;
  relativePath: string;
  name: string;
  /** 解析器原判，`evidence` 就是面板上那句「凭什么这么说」 */
  parsed: LocalFileNameParse;
  /** 用户确认过什么；没确认过为 `null` */
  override: LocalParseOverride | null;
  /** 有确认但内容代次已变：本轮不生效，需要重新确认（确认行仍保留） */
  stale: boolean;
  /** 生效值：确认写了的格子替掉解析结果 */
  effective: {
    title: string | null;
    year: number | null;
    season: number | null;
    episode: number | null;
    episodeTitle: string | null;
  };
  /** 为什么还需要（或不再需要）用户过目 */
  reason: 'ok' | 'low' | 'stale' | 'year-conflict';
}

export interface LocalIdentityReviewResult {
  items: LocalIdentityReviewItem[];
  /** 触顶收工：面板要照实说「可能还有未列出的文件」，口径同片库查询的 `scanTruncated` */
  truncated: boolean;
}

/**
 * 一个目录的待确认清单（纯函数：条目 + 确认 → 面板行）。
 *
 * 每行的 `reason` 与目录级 `needsReviewCount` 是**同一条规则**（把握度 low / 确认过期 /
 * 年份各执一词），所以徽标上的数字和面板里要过目的行数对得上——差一个数，用户就有理由
 * 怀疑两处都在猜。取条目与写确认归 `localParseReviewService`：这里一旦掺进 IO，
 * 投影游标回调里就更可能有人顺手写个 `await`，把整个事务交出去。
 */
export function buildReviewItems(
  videos: readonly LocalFileEntry[],
  overrides: readonly LocalParseOverride[] = [],
): LocalIdentityReviewItem[] {
  const acc = createIdentityAccumulator();
  const byId = new Map(overrides.map((row) => [row.fileId, row]));
  for (const entry of videos) feedVideo(acc, entry, byId.get(entry.id) ?? null);
  const yearConflict = acc.userYear === null && acc.yearCounts.size >= 2;

  return videos.map<LocalIdentityReviewItem>((entry) => {
    const dirPath = dirOfPath(entry.relativePath);
    const parsed = parseLocalFileName({ fileName: nameOfPath(entry.relativePath), dirPath });
    const override = byId.get(entry.id) ?? null;
    const live = !!override && isOverrideLive(override, entry);
    const patch = live && override ? override.patch : null;
    const has = (key: keyof LocalParseOverridePatch) => asserted(patch, key);
    return {
      fileId: entry.id,
      relativePath: entry.relativePath,
      name: entry.name,
      parsed,
      override,
      stale: !!override && !live,
      effective: {
        title: has('title') ? (patch?.title ?? null) : parsed.title,
        year: has('year') ? (patch?.year ?? null) : parsed.year,
        season: has('season') ? (patch?.season ?? null) : parsed.season,
        episode: has('episode') ? (patch?.episode ?? null) : parsed.episode,
        episodeTitle: has('episodeTitle') ? (patch?.episodeTitle ?? null) : parsed.episodeTitle,
      },
      reason: reviewReasonOf(parsed, !!patch, !!override && !live, yearConflict),
    };
  });
}

/** 与 `feedVideo` 里那句 `flagged` 同一套判定，抽出来只为让「行数 = 徽标数」这件事说得出口 */
function reviewReasonOf(
  parsed: LocalFileNameParse,
  applied: boolean,
  stale: boolean,
  yearConflict: boolean,
): LocalIdentityReviewItem['reason'] {
  if (applied) return 'ok';
  if (stale) return 'stale';
  if (parsed.confidence === 'low') return 'low';
  if (yearConflict && parsed.year !== null) return 'year-conflict';
  return 'ok';
}
