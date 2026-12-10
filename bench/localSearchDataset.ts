/**
 * SE-03 批次 D：基准数据集（合成、可复现、不碰真实片库）
 *
 * 为什么合成而不拿用户真库跑：基准要的是**同一份数据在两个版本之间可比**。真库会被别的会话
 * 改、会被扫描增量改，跑出来的差异分不清是代码还是数据；而且 5 万部作品在真机上根本没有。
 *
 * 三条纪律：
 * 1. **同一个 seed 一定得到同一批标题**（`mulberry32`，不用 `Math.random`）——A/B 两轮、
 *    1k/10k/50k 三档之间，唯一变量是被测代码。
 * 2. **词频故意做成偏斜的**：热面孔（`警察`/`战士`/`传奇`…）承担大多数标题，冷面孔铺得很开。
 *    阶梯是被高频词触顶才启动的，均匀随机的标题集测不出降级，只会全线 L0 通过。
 * 3. 只写 `localWorks` / `localFiles` 两张投影表，写完就能查；不动 `localRoots`，
 *    所以基准页不会在用户的片库里留下一个假根。
 */
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { stableId } from '@/shared/id';
import type { LocalFileEntry, LocalWorkRecord } from '@/types';

/** 可复现伪随机（mulberry32）：32 位状态、每次 `next()` 返回 [0,1) */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 高频面孔：约 60% 的标题从这几个里取，专门用来把单 token 推到行上限 */
const HOT_HEAD = ['警察', '战士', '传奇', '爱情', '家庭', '医疗', '少年', '江湖', '密码', '乡村'];
/** 低频面孔：铺得开，负责「一个词就是一条结果」的正常路径 */
const COLD_HEAD = [
  '长安', '山海', '白鹿', '长月', '莲花', '庆年', '雪中', '大道', '天下', '九州',
  '暗算', '潜伏', '伪装', '繁花', '狂飙', '风吹', '星辰', '大海', '雪山', '荒原',
  '热浪', '静月', '秋风', '夏日', '冬夜', '春生', '旧事', '新生', '远方', '附近',
];
const TAIL = [
  '荣耀', '荣誉', '突击', '行动', '故事', '日记', '档案', '纪事', '传说', '之城',
  '时刻', '年华', '岁月', '人生', '世界', '计划', '游戏', '迷局', '风云', '来信',
  '与海', '的山', '之外', '之间', '彼端', '黎明', '黄昏', '午夜', '早春', '深秋',
];
/** 少数标题带英文/数字段：给「分词 run」这一类 token 留样本 */
const LATIN = ['S01', 'S02', 'EP12', 'Movie', 'DC', '4K', '2024', '2025'];

/**
 * 基准关键词集：热单字/热双字（必然触顶）、冷词（单条命中）、整标题（前缀）、
 * 以及一个库里根本没有的词（空结果路径）。顺序固定，A/B 两轮同一把尺。
 */
export const BENCH_KEYWORDS = [
  '警察', '战士', '传奇', '爱情', '警', '突击', '长安', '莲花', '附近',
  '警察荣誉', '战士突击', '狂飙', '少年', '不存在片名zzz',
] as const;

export interface DatasetSpec {
  works: number;
  rootId: string;
  seed: number;
  /** 每部作品铺几条文件行（0 = 不铺 `localFiles`，索引只用片名与解析标题） */
  filesPerWork: number;
}

export interface SeededDataset {
  works: number;
  rows: number;
  fileRows: number;
  ms: number;
}

/** 造一部作品的标题：热/冷面孔 × 尾串 × 少量拉丁段，`parsedTitle` 只给一部分 */
export function titlesOf(rand: () => number): { title: string; parsedTitle: string | null; head: string } {
  const hot = rand() < 0.6;
  const head = hot ? HOT_HEAD[Math.floor(rand() * HOT_HEAD.length)]! : COLD_HEAD[Math.floor(rand() * COLD_HEAD.length)]!;
  const tail = TAIL[Math.floor(rand() * TAIL.length)]!;
  const latin = rand() < 0.15 ? ` ${LATIN[Math.floor(rand() * LATIN.length)]!}` : '';
  const title = `${head}${tail}${latin}`;
  const parsed = rand() < 0.5 ? `${head}${tail}` : null;
  return { title, parsedTitle: parsed, head };
}

/** 纯内存造投影行（不写库）：同一 spec 必然得到同一批行 */
export function buildWorks(spec: DatasetSpec): LocalWorkRecord[] {
  const rand = mulberry32(spec.seed);
  const now = 1_700_000_000_000;
  const out: LocalWorkRecord[] = [];
  for (let i = 0; i < spec.works; i += 1) {
    const { title, parsedTitle, head } = titlesOf(rand);
    // 目录名带序号：标题**故意**会重复（热面孔就是要把单个 token 顶过行上限），
    // 但 `workId` 由 `rootId + dirPath` 派生，重名会被 `replaceRoot` 折叠成一条，
    // 于是「10k 档」实际只有几千部——规模就成了谎数。序号保证身份唯一、量级属实。
    const dirPath = `片库/${head}/${String(i).padStart(6, '0')}_${title.replace(/ /g, '_')}`;
    const fileCount = spec.filesPerWork > 0 ? 1 + Math.floor(rand() * spec.filesPerWork) : 1;
    out.push({
      workId: stableId('lw', spec.rootId, dirPath),
      rootId: spec.rootId,
      dirPath,
      title,
      parsedTitle,
      fileCount,
      subtitleCount: 0,
      hasSubtitle: false,
      hasMissing: false,
      hasPermissionIssue: false,
      availableCount: fileCount,
      versionCount: rand() < 0.1 ? 2 : 1,
      // 扫描时间刻意打散：游标按 `lastScannedAt` 排序时不该天然等于插入序
      lastScannedAt: now - i * 1_000 - Math.floor(rand() * 5_000),
      sourceRunId: 'bench-se03',
      scanGeneration: 1,
      builtAt: now,
    });
  }
  return out;
}

/** 配套的文件行（只有 `filesPerWork > 0` 时才有）：文件名也带面孔，供 `fileName` 字段分词 */
function buildFiles(spec: DatasetSpec, works: LocalWorkRecord[]): LocalFileEntry[] {
  if (spec.filesPerWork <= 0) return [];
  const rand = mulberry32(spec.seed + 977);
  const out: LocalFileEntry[] = [];
  for (const work of works) {
    const count = Math.min(work.fileCount, spec.filesPerWork);
    for (let i = 0; i < count; i += 1) {
      const ep = 1 + Math.floor(rand() * 40);
      out.push({
        id: stableId('lf', spec.rootId, `${work.dirPath}/${i}`),
        rootId: spec.rootId,
        relativePath: `${work.dirPath}/第${ep}集.mp4`,
        name: `${work.title} 第${String(ep).padStart(2, '0')}集.mp4`,
        ext: 'mp4',
        kind: 'video',
        documentId: null,
        mimeType: 'video/mp4',
        size: 400_000_000,
        mtimeMs: work.lastScannedAt,
        firstSeenAt: work.lastScannedAt,
        lastSeenAt: work.lastScannedAt,
        lastScanId: 'bench-se03',
      });
    }
  }
  return out;
}

/**
 * 写库：整根替换投影 + 铺文件行。`replaceRoot` 是幂等的，重复调用只留一份。
 *
 * 返回的 `ms` 含写库与建索引之外的全部准备时间，基准报告把它单列，不混进查询耗时。
 */
export async function seedDataset(spec: DatasetSpec): Promise<SeededDataset> {
  const startedAt = performance.now();
  const works = buildWorks(spec);
  const rows = await localWorksRepo.replaceRoot(spec.rootId, works);
  // 先清旧文件行：`--files` 从 3 改回 0 时若不清，上一轮的 5.7 万条还在库里，
  // `collectFileNames` 照样把它们分进倒排，「无 fileName 档」就量出了有 fileName 的结果。
  await localFileRepo.clearByRoot(spec.rootId);
  const files = buildFiles(spec, works);
  for (let i = 0; i < files.length; i += 500) {
    await localFileRepo.putBatch(files.slice(i, i + 500));
  }
  return {
    // 数以库里实际落下的行为准，不以「请求造多少」为准
    works: await localWorksRepo.countByRoot(spec.rootId),
    rows,
    fileRows: files.length,
    ms: Math.round(performance.now() - startedAt),
  };
}

/** 库里现在有多少部（决定要不要重铺，避免同一档跑两轮就重复造五万行） */
export async function seededWorks(rootId: string): Promise<number> {
  return localWorksRepo.countByRoot(rootId);
}

/** 清场：把基准根的两张表抹掉，别让五万行留在浏览器里 */
export async function clearDataset(rootId: string): Promise<void> {
  await localWorksRepo.deleteByRoot(rootId);
  await localFileRepo.clearByRoot(rootId);
}
