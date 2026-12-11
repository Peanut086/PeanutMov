/**
 * 本地片库的可移植快照（BK-02 批次 B/C）
 *
 * 本模块只管**文档形状**：把本机那五张本地域表折成一份不含任何本机身份的快照、把那份快照
 * 读回来（校验），再摊成暂存行。真正的匹配与写正式表在 `backupRelinkService`。
 *
 * 三条设计约束，都是这条链路上「错了就静默丢数据」的地方：
 *
 * 1. **便携键可重算，不随机发**。`fileKey = stableId('bk-file', rootIndex, relativePath)`、
 *    `workKey = stableId('bk-work', rootIndex, dirPath)`：同一份文档在任何设备算出同一个值，
 *    于是用户数据指向的是「哪个根、哪条相对路径」，而不是本机那个随机 `fileId`（决策 U1——
 *    `rootId` 由 uri 派生、Web 端每次重挑目录都换 nonce，`fileId` 由 `newId()` 生成，
 *    两者搬到新机都指不到东西）。
 * 2. **绝不导出绝对定位**。`uri` / SAF `documentId` / 目录句柄 / 本机 `rootId`、`fileId`、
 *    `workId` 一律不出门：换机后必然失效，带过去只会造成假命中，而路径本身是隐私面
 *    （口径同 `toDownloadMeta` 的结构剥离——不靠记得打码，而是构造时就没有那些字段）。
 *    根只留 `djb2(uri)` 的单向摘要，仅用于「这台机器上它曾经在这儿」的提示，不参与匹配判定。
 * 3. **默认只带被用户数据引用的文件**（决策 U2）。`localFiles` 可达 20 万条，而备份是
 *    `JSON.stringify` 一次性成串、导入侧 `JSON.parse` 一次性展开——没有这个默认值，导出一次
 *    全量索引就是把内存事故写进文件。全量要显式开，且受上限截断并如实记 `truncated`。
 */
import { kvRepo } from '@/db/repositories/kvRepo';
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localParseOverrideRepo } from '@/db/repositories/localParseOverrideRepo';
import { localPosterOverrideRepo } from '@/db/repositories/localPosterOverrideRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { localWorksRepo } from '@/db/repositories/localWorksRepo';
import { playbackProgressRepo } from '@/db/repositories/playbackProgressRepo';
import { workMetadataRepo } from '@/db/repositories/workMetadataRepo';
import {
  KV_PREFIX_LOCAL_PROGRESS,
  KV_PREFIX_LOCAL_VERSION_PREFERENCE,
  KV_PREFIX_SUBTITLE_CHARSET,
  KV_PREFIX_SUBTITLE_OFFSET,
} from '@/db/kvKeys';
import { BACKUP_LOCAL_INDEX_MAX_FILES, RELINK_MAX_ITEMS } from '@/shared/constants';
import { djb2, stableId } from '@/shared/id';
import type {
  BackupCollectionItemNode,
  BackupCollections,
  BackupLocalExcludedRoot,
  BackupLocalFileNode,
  BackupLocalKvFamily,
  BackupLocalKvNode,
  BackupLocalLibrary,
  BackupLocalParseOverrideNode,
  BackupLocalPosterOverrideNode,
  BackupLocalProgressNode,
  BackupLocalRootNode,
  BackupLocalWorkMetadataNode,
  BackupLocalWorkNode,
  LocalEntryKind,
  LocalFileAvailability,
  LocalFileEntry,
  LocalFileHashTier,
  LocalParseOverride,
  LocalParseOverridePatch,
  LocalPosterOverride,
  LocalRootPlatform,
  LocalRootState,
  LocalWorkMetadata,
  LocalWorkRecord,
  MetadataField,
  MetadataFieldProvenance,
  MetadataFieldSource,
  MediaType,
  PlaybackProgressAvailability,
  PlaybackProgressRecord,
  RelinkItem,
  RelinkKind,
} from '@/types';
import type { LocalProgressRecord } from '@/types/playbackLocator';

/** 便携文件键：`rootIndex` 用 1 基序号，0 留给「未知」（见文件头约束 1） */
export function backupFileKeyOf(rootIndex: number, relativePath: string): string {
  return stableId('bk-file', rootIndex, relativePath);
}

/** 便携作品键（一个作品 = 一个目录，口径同 `localWorkIdOf`，键料换成目录路径） */
export function backupWorkKeyOf(rootIndex: number, dirPath: string): string {
  return stableId('bk-work', rootIndex, dirPath);
}

/** 封面挂账指向的那条文件路径（`LocalPosterOverride` 存的是 `dirPath + name`，不落整路径） */
export function posterPathOf(dirPath: string, name: string): string {
  return dirPath ? `${dirPath}/${name}` : name;
}

/** `relativePath` 的父目录段（口径同 `localPaths.dirOfPath`，此处不复用以免跨层依赖） */
export function dirOfRelativePath(relativePath: string): string {
  const at = relativePath.lastIndexOf('/');
  return at <= 0 ? '' : relativePath.slice(0, at);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function numOr(value: unknown, fallback: number | null): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function strOr(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

/** 扩展名推断条目类别，只用于「文件行已不在、只剩路径」的兜底节点（口径同扫描白名单） */
function kindOfPath(relativePath: string): LocalEntryKind {
  const leaf = relativePath.split('/').pop() ?? relativePath;
  const dot = leaf.lastIndexOf('.');
  const ext = dot < 0 ? '' : leaf.slice(dot + 1).toLowerCase();
  if (['srt', 'ass', 'ssa', 'vtt', 'sub'].includes(ext)) return 'subtitle';
  if (ext === 'nfo') return 'nfo';
  if (['jpg', 'jpeg', 'png', 'webp', 'avif', 'gif', 'bmp'].includes(ext)) return 'image';
  return 'video';
}

/* ---------- 导出 ---------- */

/** 一条用户数据对某个本机文件的引用，`fallbackPath` 是「文件行已没了」时的便携键依据 */
interface FileRef {
  fileId: string;
  rootIndex: number;
  fallbackPath: string | null;
}

/**
 * 组装本地片库快照。
 *
 * 顺序是「先收用户数据引用的本机 id，再一次事务点查那些 id」——默认口径（`referenced`）的
 * 代价因此与片库总条数无关：20 万条索引里可能只有几十条被人改过识别结果。全量口径额外
 * 流式扫一遍 `localFiles` / `localWorks`，带上限与截断标记。
 *
 * `excludedRootIds`（BK-03 批次 B，决策 D3/D4）在**入口**就把根摘掉：下面每一趟用户数据都是
 * 按 `roots` 遍历、或按 `rootIndexById` 反查根序号，查不到就自然落不进文档——进度、确认、
 * 封面、元数据、kv 五类连带排除，不靠每处各写一个 `if`。
 */
export async function collectLocalLibrary(options: {
  fullIndex: boolean;
  /** 整根排除（决策 D3 只做整根，目录前缀留后续）；本机根 id 只在这里比对，不进文档 */
  excludedRootIds?: string[];
}): Promise<BackupLocalLibrary | null> {
  const allRoots = (await localRootRepo.list()).sort((a, b) => a.addedAt - b.addedAt);
  if (allRoots.length === 0) return null;
  // 根序号按**全部根**算：`fileKey = stableId('bk-file', rootIndex, path)`，重编号会让同一个
  // 目录在「排除了别的根的备份」和「全量备份」里算出两套键，等于把排除做成了改身份
  const ordinalByRootId = new Map(allRoots.map((root, i) => [root.id, i + 1]));
  const excludedIds = new Set(options.excludedRootIds ?? []);
  const roots = allRoots.filter((root) => !excludedIds.has(root.id));
  const rootIndexById = new Map(
    roots.map((root) => [root.id, ordinalByRootId.get(root.id) as number]),
  );

  const rootNodes: BackupLocalRootNode[] = [];
  for (const root of roots) {
    rootNodes.push({
      rootIndex: rootIndexById.get(root.id) as number,
      displayName: root.displayName,
      platform: root.platform,
      // 只留单向摘要：绝对 uri 换机必然失效，且它本身是隐私面（决策 U1）
      pathDigest: root.uri ? djb2(root.uri) : null,
      fileCount: await localFileRepo.countByRoot(root.id),
      state: root.state,
    });
  }
  // 留痕（决策 D5）：备份里要能说清「这几个目录是我排的」，只带名称与条数，不带 id 与路径
  const excludedRoots: BackupLocalExcludedRoot[] = [];
  for (const root of allRoots) {
    if (!excludedIds.has(root.id)) continue;
    excludedRoots.push({ displayName: root.displayName, fileCount: await localFileRepo.countByRoot(root.id) });
  }
  // 一个根都没留下时不再往下读：剩下的事只有一件，就是把排除清单写进文档
  if (roots.length === 0) {
    return {
      scope: options.fullIndex ? 'full' : 'referenced',
      truncated: false,
      exportedAt: Date.now(),
      roots: [],
      files: [],
      works: [],
      parseOverrides: [],
      posterOverrides: [],
      workMetadata: [],
      progress: [],
      kv: [],
      excludedRoots,
    };
  }

  /* ---------- 第一趟：用户数据行（量级 = 用户动过多少次） ---------- */
  const parseRows: Array<{ rootIndex: number; row: LocalParseOverride }> = [];
  const posterRows: Array<{ rootIndex: number; row: LocalPosterOverride }> = [];
  const metadataRows: Array<{ rootIndex: number; row: LocalWorkMetadata }> = [];
  for (const root of roots) {
    const rootIndex = rootIndexById.get(root.id) as number;
    for (const row of await localParseOverrideRepo.listByRoot(root.id)) {
      parseRows.push({ rootIndex, row });
    }
    for (const row of await localPosterOverrideRepo.listByRoot(root.id)) {
      posterRows.push({ rootIndex, row });
    }
    for (const row of await workMetadataRepo.listByRoot(root.id)) {
      metadataRows.push({ rootIndex, row });
    }
  }
  // HI-03 决策 U4 之后，整根移除的进度行会以 `availability='missing'` 留着——那正是
  // 「进度还在、文件不在」的场景，本节点要把它带过去，所以按 origin 收而不是按可用性筛。
  const progressRows = (await playbackProgressRepo.listExportable()).filter(
    (row) => row.origin === 'local' && !!row.fileId,
  );
  const kvRaw = await collectKvRaw();

  const refs: FileRef[] = [];
  for (const { rootIndex, row } of parseRows) {
    refs.push({ fileId: row.fileId, rootIndex, fallbackPath: row.relativePath });
  }
  for (const { rootIndex, row } of posterRows) {
    refs.push({ fileId: row.fileId, rootIndex, fallbackPath: posterPathOf(row.dirPath, row.name) });
  }
  for (const { rootIndex, row } of metadataRows) {
    refs.push({ fileId: row.nfoFileId, rootIndex, fallbackPath: row.nfoPath });
  }
  for (const row of progressRows) {
    refs.push({
      fileId: row.fileId as string,
      rootIndex: rootIndexById.get(row.rootId) ?? 0,
      fallbackPath: null,
    });
  }
  for (const item of kvRaw) {
    if (!item.fileId) continue;
    refs.push({ fileId: item.fileId, rootIndex: 0, fallbackPath: null });
  }
  const entryById = await localFileRepo.getMany(refs.map((ref) => ref.fileId));

  /** `fileId` → 便携键；文件行在就用真实路径，文件行没了就用用户数据自带的路径兜底 */
  const fileKeyById = new Map<string, string>();
  const rootIndexByFileKey = new Map<string, number>();
  const orphanNodes = new Map<string, BackupLocalFileNode>();
  const fileNodes = new Map<string, BackupLocalFileNode>();
  const register = (node: BackupLocalFileNode): void => {
    if (fileNodes.has(node.fileKey)) return;
    fileNodes.set(node.fileKey, node);
    rootIndexByFileKey.set(node.fileKey, node.rootIndex);
  };
  for (const ref of refs) {
    if (fileKeyById.has(ref.fileId)) continue;
    const entry = entryById.get(ref.fileId);
    const entryRootIndex = entry ? rootIndexById.get(entry.rootId) ?? 0 : 0;
    if (entry && entryRootIndex) {
      const node = toFileNode(entry, entryRootIndex);
      fileKeyById.set(ref.fileId, node.fileKey);
      register(node);
      continue;
    }
    const rootIndex = entryRootIndex || ref.rootIndex;
    if (!ref.fallbackPath || !rootIndex) continue;
    // 文件行已经不在了（整根清账、重扫描换 id）：用户数据自带的那条路径仍可作为便携键，
    // 恢复端会把「本机没有这条路径」如实报成 `missing`，而不是把这条用户数据悄悄丢掉
    const fileKey = backupFileKeyOf(rootIndex, ref.fallbackPath);
    fileKeyById.set(ref.fileId, fileKey);
    if (!orphanNodes.has(fileKey)) {
      orphanNodes.set(fileKey, toOrphanFileNode(fileKey, rootIndex, ref.fallbackPath));
    }
  }
  for (const node of orphanNodes.values()) register(node);

  /* ---------- 作品节点 ---------- */
  const workNodes = new Map<string, BackupLocalWorkNode>();
  const workKeyById = new Map<string, string>();
  const registerWork = (row: LocalWorkRecord): string | null => {
    const rootIndex = rootIndexById.get(row.rootId);
    if (!rootIndex) return null;
    const node = toWorkNode(row, rootIndex);
    workKeyById.set(row.workId, node.workKey);
    if (!workNodes.has(node.workKey)) workNodes.set(node.workKey, node);
    return node.workKey;
  };
  const referencedWorkIds = [
    ...new Set([
      ...metadataRows.map((item) => item.row.workId),
      ...kvRaw.map((item) => item.workId).filter((id): id is string => !!id),
    ]),
  ];
  const workById = await localWorksRepo.getMany(referencedWorkIds);
  for (const workId of referencedWorkIds) {
    const row = workById.get(workId);
    if (row) registerWork(row);
  }
  // 确认/封面/进度也各自带着目录，作品键要能覆盖它们，否则恢复端无从重建 kv 键位
  for (const { rootIndex, row } of parseRows) {
    const dirPath = dirOfRelativePath(row.relativePath);
    rememberWork(workNodes, backupWorkKeyOf(rootIndex, dirPath), rootIndex, dirPath, titleOfDir(dirPath, ''));
  }
  for (const { rootIndex, row } of posterRows) {
    rememberWork(workNodes, backupWorkKeyOf(rootIndex, row.dirPath), rootIndex, row.dirPath, titleOfDir(row.dirPath, ''));
  }

  /* ---------- 全量索引口径 ---------- */
  let truncated = false;
  if (options.fullIndex) {
    let budget = BACKUP_LOCAL_INDEX_MAX_FILES;
    for (const root of roots) {
      if (budget <= 0) {
        truncated = true;
        break;
      }
      const rootIndex = rootIndexById.get(root.id) as number;
      const { stoppedEarly } = await localFileRepo.scanEntries(root.id, (batch) => {
        for (const entry of batch) {
          if (budget <= 0) break;
          const node = toFileNode(entry, rootIndex);
          if (fileNodes.has(node.fileKey)) continue;
          register(node);
          budget -= 1;
        }
        return budget > 0;
      });
      if (stoppedEarly) truncated = true;
    }
    for (const root of roots) {
      const rootIndex = rootIndexById.get(root.id) as number;
      await localWorksRepo.scanWorks(root.id, (batch) => {
        for (const row of batch) {
          const node = toWorkNode(row, rootIndex);
          workKeyById.set(row.workId, node.workKey);
          workNodes.set(node.workKey, node);
        }
        return true;
      });
    }
  }

  /* ---------- 用户数据节点 ---------- */
  const parseNodes: BackupLocalParseOverrideNode[] = [];
  for (const { rootIndex, row } of parseRows) {
    const fileKey = fileKeyById.get(row.fileId);
    if (!fileKey) continue;
    parseNodes.push({
      fileKey,
      rootIndex,
      relativePath: row.relativePath,
      name: row.name,
      revision: row.revision,
      patch: { ...row.patch },
      confirmedAt: row.confirmedAt,
    });
  }
  const posterNodes: BackupLocalPosterOverrideNode[] = [];
  for (const { rootIndex, row } of posterRows) {
    const fileKey = fileKeyById.get(row.fileId);
    if (!fileKey) continue;
    posterNodes.push({
      fileKey,
      rootIndex,
      dirPath: row.dirPath,
      name: row.name,
      revision: row.revision,
      pickedAt: row.pickedAt,
    });
  }
  const metadataNodes: BackupLocalWorkMetadataNode[] = [];
  for (const { rootIndex, row } of metadataRows) {
    const workKey = workKeyById.get(row.workId);
    if (!workKey) continue;
    metadataNodes.push({
      workKey,
      rootIndex,
      dirPath: row.dirPath,
      ...(row.year === undefined ? {} : { year: row.year }),
      ...(row.mediaKind === undefined ? {} : { mediaKind: row.mediaKind }),
      ...(row.episodeCount === undefined ? {} : { episodeCount: row.episodeCount }),
      provenance: row.provenance,
      nfoPath: row.nfoPath,
      nfoFileKey: fileKeyById.get(row.nfoFileId) ?? null,
      nfoRevision: row.nfoRevision,
      builtAt: row.builtAt,
    });
  }
  const progressNodes: BackupLocalProgressNode[] = [];
  for (const row of progressRows) {
    const rootIndex = rootIndexById.get(row.rootId);
    if (!rootIndex) continue;
    progressNodes.push(toProgressNode(row, fileKeyById.get(row.fileId as string) ?? null, rootIndex));
  }
  const kvNodes: BackupLocalKvNode[] = [];
  for (const item of kvRaw) {
    if (item.family === 'subtitle-charset' || item.family === 'subtitle-offset') {
      // 下载轨的 `bindingKey` 是 `<taskId>:<lang>`，taskId 同为机密 id → 自然拿不到 fileKey，跳过
      const fileKey = item.fileId ? fileKeyById.get(item.fileId) ?? null : null;
      if (!fileKey) continue;
      kvNodes.push({
        family: item.family,
        workKey: null,
        episodeKey: null,
        fileKey,
        rootIndex: rootIndexByFileKey.get(fileKey) ?? 0,
        value: item.value,
      });
      continue;
    }
    const workKey = item.workId ? workKeyById.get(item.workId) ?? null : null;
    if (!workKey || !item.episodeKey) continue;
    kvNodes.push({
      family: item.family,
      workKey,
      episodeKey: item.episodeKey,
      fileKey: item.fileId ? fileKeyById.get(item.fileId) ?? null : null,
      rootIndex: workNodes.get(workKey)?.rootIndex ?? 0,
      value: portableKvValue(item.family, item.value),
    });
  }

  const total =
    rootNodes.length + fileNodes.size + workNodes.size + parseNodes.length + posterNodes.length +
    metadataNodes.length + progressNodes.length + kvNodes.length;
  if (total > RELINK_MAX_ITEMS) truncated = true;

  return {
    scope: options.fullIndex ? 'full' : 'referenced',
    truncated,
    exportedAt: Date.now(),
    roots: rootNodes,
    files: [...fileNodes.values()],
    works: [...workNodes.values()],
    parseOverrides: parseNodes,
    posterOverrides: posterNodes,
    workMetadata: metadataNodes,
    progress: progressNodes,
    kv: kvNodes,
    excludedRoots,
  };
}

function toFileNode(entry: LocalFileEntry, rootIndex: number): BackupLocalFileNode {
  const tier: LocalFileHashTier = entry.hashTier ?? 'none';
  return {
    fileKey: backupFileKeyOf(rootIndex, entry.relativePath),
    rootIndex,
    relativePath: entry.relativePath,
    name: entry.name,
    kind: entry.kind,
    size: entry.size ?? null,
    mtimeMs: entry.mtimeMs ?? null,
    // 决策 U3：导出侧不为此预哈希。`hashTier` 不是 `sample`/`full` 时那格是**过期基线**，
    // 带过去会把「stat 已变」的条目判成内容一致——宁可少带，不可错带（IM-03 决策 W6 同口径）
    contentHash: tier === 'sample' || tier === 'full' ? entry.contentHash ?? null : null,
    hashTier: tier,
    availability: entry.availability ?? 'available',
  };
}

function toOrphanFileNode(fileKey: string, rootIndex: number, relativePath: string): BackupLocalFileNode {
  return {
    fileKey,
    rootIndex,
    relativePath,
    name: relativePath.split('/').pop() ?? relativePath,
    kind: kindOfPath(relativePath),
    size: null,
    mtimeMs: null,
    contentHash: null,
    hashTier: 'none',
    // 导出那一刻就没有文件行，可用性只能如实写 `missing`：报「文件都丢了」才是说谎
    availability: 'missing',
  };
}

function toWorkNode(row: LocalWorkRecord, rootIndex: number): BackupLocalWorkNode {
  return { workKey: backupWorkKeyOf(rootIndex, row.dirPath), rootIndex, dirPath: row.dirPath, title: row.title };
}

/** 没有投影行时（只有确认/封面挂账）也要能出一个作品节点，标题取目录末段 */
function rememberWork(
  workNodes: Map<string, BackupLocalWorkNode>,
  workKey: string,
  rootIndex: number,
  dirPath: string,
  title: string,
): void {
  if (workNodes.has(workKey)) return;
  workNodes.set(workKey, { workKey, rootIndex, dirPath, title });
}

function titleOfDir(dirPath: string, fallback: string): string {
  const leaf = dirPath.split('/').filter(Boolean).pop();
  return leaf || fallback;
}

function toProgressNode(
  row: PlaybackProgressRecord,
  fileKey: string | null,
  rootIndex: number,
): BackupLocalProgressNode {
  return {
    fileKey,
    rootIndex,
    showKey: row.showKey,
    season: row.season,
    episodeNumber: row.episodeNumber,
    episodeId: row.episodeId,
    positionSec: row.positionSec,
    durationSec: row.durationSec,
    finished: row.finished,
    availability: row.availability === 'missing' ? 'missing' : 'available',
    title: row.title,
    rev: row.rev,
    updatedAt: row.updatedAt,
  };
}

/* ---------- kv 四族的原始收集（决策 U5：不进备份白名单，随本节点走） ---------- */

interface KvRawItem {
  family: BackupLocalKvFamily;
  /** 键里带的本机 workId（作品两族才有） */
  workId: string | null;
  episodeKey: string | null;
  /** 值里/键里指向的本机 fileId */
  fileId: string | null;
  value: unknown;
}

async function collectKvRaw(): Promise<KvRawItem[]> {
  const keys = await kvRepo.keys();
  const out: KvRawItem[] = [];
  for (const key of keys) {
    const family: BackupLocalKvFamily | null = key.startsWith(KV_PREFIX_LOCAL_PROGRESS)
      ? 'local-progress'
      : key.startsWith(KV_PREFIX_LOCAL_VERSION_PREFERENCE)
        ? 'local-version-pref'
        : key.startsWith(KV_PREFIX_SUBTITLE_CHARSET)
          ? 'subtitle-charset'
          : key.startsWith(KV_PREFIX_SUBTITLE_OFFSET)
            ? 'subtitle-offset'
            : null;
    if (!family) continue;
    const suffix = key.slice(prefixLengthOf(family));
    const value = await kvRepo.get<unknown>(key);
    if (value === null || value === undefined) continue;
    if (family === 'local-progress' || family === 'local-version-pref') {
      const at = suffix.lastIndexOf('|');
      if (at <= 0 || at === suffix.length - 1) continue;
      const workId = suffix.slice(0, at);
      const episodeKey = suffix.slice(at + 1);
      // `local-progress` 的值里另有一格 fileId（PL-01 决策 D4），`local-version-pref` 的值就是 fileId
      const fileId =
        family === 'local-version-pref'
          ? typeof value === 'string'
            ? value
            : null
          : ((value as LocalProgressRecord | null)?.fileId ?? null);
      out.push({ family, workId, episodeKey, fileId, value });
      continue;
    }
    // 字幕两族的键后缀就是 `SubtitleTrack.bindingKey`（侧车轨 = 本地 fileId，下载轨 = `<taskId>:<lang>`）
    out.push({ family, workId: null, episodeKey: null, fileId: suffix, value });
  }
  return out;
}

function prefixLengthOf(family: BackupLocalKvFamily): number {
  switch (family) {
    case 'local-progress':
      return KV_PREFIX_LOCAL_PROGRESS.length;
    case 'local-version-pref':
      return KV_PREFIX_LOCAL_VERSION_PREFERENCE.length;
    case 'subtitle-charset':
      return KV_PREFIX_SUBTITLE_CHARSET.length;
    case 'subtitle-offset':
      return KV_PREFIX_SUBTITLE_OFFSET.length;
    default:
      return 0;
  }
}

/**
 * 作品两族的值里那格本机 `fileId` 必须在出这台机器前剥掉（模块纪律 2）。
 *
 * 落地的 fileId 用的是匹配出来的本机 id，不是备份里那个——原样带出来没有任何读者，
 * 只是把机器私有标识写进备份文件。`local-version-pref` 更直接：它的值**就是** fileId，
 * 关联已经由 `fileKey` 承担，值留 null。字幕两族的值是编码名/偏移秒，原样保留。
 */
function portableKvValue(family: BackupLocalKvFamily, value: unknown): unknown {
  if (family === 'local-version-pref') return null;
  if (family !== 'local-progress') return value;
  if (!isRecord(value)) return null;
  return {
    positionSec: numOr(value['positionSec'], 0) ?? 0,
    durationSec: numOr(value['durationSec'], 0) ?? 0,
    updatedAt: numOr(value['updatedAt'], 0) ?? 0,
  };
}

/* ---------- 导入侧：校验与归一化 ---------- */

const LOCAL_HASH_TIERS: readonly LocalFileHashTier[] = ['none', 'sample', 'full'];
const LOCAL_KINDS: readonly LocalEntryKind[] = ['video', 'subtitle', 'nfo', 'image'];
const LOCAL_AVAILABILITY: readonly LocalFileAvailability[] = ['available', 'missing', 'permission_required'];
const ROOT_STATES: readonly LocalRootState[] = [
  'checking', 'granted', 'revoked', 'missing', 'needs_action', 'unsupported',
];
const MEDIA_KINDS: readonly MediaType[] = ['movie', 'series', 'anime', 'variety', 'other'];
const PROVENANCE_SOURCES: readonly MetadataFieldSource[] = ['user', 'accepted', 'nfo'];
/** 字幕两族之外的 kv 才带作品定位，取值域在此钉死，免得手改的备份塞进陌生族名 */
const KV_FAMILIES: readonly BackupLocalKvFamily[] = [
  'local-progress',
  'local-version-pref',
  'subtitle-charset',
  'subtitle-offset',
];

function asTier(value: unknown): LocalFileHashTier {
  return LOCAL_HASH_TIERS.includes(value as LocalFileHashTier) ? (value as LocalFileHashTier) : 'none';
}

function asKind(value: unknown): LocalEntryKind {
  return LOCAL_KINDS.includes(value as LocalEntryKind) ? (value as LocalEntryKind) : 'video';
}

function asAvailability(value: unknown): LocalFileAvailability {
  return LOCAL_AVAILABILITY.includes(value as LocalFileAvailability)
    ? (value as LocalFileAvailability)
    : 'available';
}

function asRootState(value: unknown): LocalRootState {
  // 非法值不猜「授权还在」——恢复流程本来就要用户重新授权，`needs_action` 是唯一不说谎的缺省
  return ROOT_STATES.includes(value as LocalRootState) ? (value as LocalRootState) : 'needs_action';
}

function asMediaKind(value: unknown): MediaType | undefined {
  return MEDIA_KINDS.includes(value as MediaType) ? (value as MediaType) : undefined;
}

function asPlatform(value: unknown): LocalRootPlatform {
  return value === 'android' ? 'android' : 'web';
}

function asProgressAvailability(value: unknown): PlaybackProgressAvailability {
  return value === 'missing' ? 'missing' : 'available';
}

/**
 * 校验并归一化 `localLibrary` 节点。
 *
 * 备份 JSON 是**外部输入**：每个字段都要过类型，非法行整行丢弃（口径同 `validateSource` 那批）。
 * 只接受 `rootIndex` / `fileKey` / `workKey` 三类便携键——就算手改的备份塞了 `uri` / `fileId`
 * 进来，归一化后它们也不存在，`buildRelinkItems` 更不可能把它们写进正式表。
 * 节点缺失或结构不对一律回 `null`（「这份备份没带本地数据」，不是错误）。
 */
export function normalizeLocalLibrary(raw: unknown): BackupLocalLibrary | null {
  if (!isRecord(raw)) return null;
  const roots = asArray<unknown>(raw['roots'])
    .map((item): BackupLocalRootNode | null => {
      if (!isRecord(item)) return null;
      const rootIndex = numOr(item['rootIndex'], 0) ?? 0;
      if (rootIndex <= 0) return null;
      return {
        rootIndex,
        displayName: strOr(item['displayName'], '未命名目录'),
        platform: asPlatform(item['platform']),
        pathDigest: typeof item['pathDigest'] === 'string' ? item['pathDigest'] : null,
        fileCount: Math.max(0, numOr(item['fileCount'], 0) ?? 0),
        state: asRootState(item['state']),
      };
    })
    .filter((item): item is BackupLocalRootNode => item !== null)
    .slice(0, RELINK_MAX_ITEMS);
  const files = asArray<unknown>(raw['files'])
    .map((item): BackupLocalFileNode | null => {
      if (!isRecord(item)) return null;
      const fileKey = strOr(item['fileKey'], '');
      const relativePath = strOr(item['relativePath'], '');
      const rootIndex = numOr(item['rootIndex'], 0) ?? 0;
      if (!fileKey || !relativePath || rootIndex <= 0) return null;
      return {
        fileKey,
        rootIndex,
        relativePath,
        name: strOr(item['name'], relativePath.split('/').pop() ?? relativePath),
        kind: asKind(item['kind']),
        size: numOr(item['size'], null),
        mtimeMs: numOr(item['mtimeMs'], null),
        contentHash: typeof item['contentHash'] === 'string' ? item['contentHash'] : null,
        hashTier: asTier(item['hashTier']),
        availability: asAvailability(item['availability']),
      };
    })
    .filter((item): item is BackupLocalFileNode => item !== null)
    .slice(0, RELINK_MAX_ITEMS);
  const works = asArray<unknown>(raw['works'])
    .map((item): BackupLocalWorkNode | null => {
      if (!isRecord(item)) return null;
      const workKey = strOr(item['workKey'], '');
      const rootIndex = numOr(item['rootIndex'], 0) ?? 0;
      const dirPath = strOr(item['dirPath'], '');
      if (!workKey || rootIndex <= 0) return null;
      return { workKey, rootIndex, dirPath, title: strOr(item['title'], titleOfDir(dirPath, '未命名作品')) };
    })
    .filter((item): item is BackupLocalWorkNode => item !== null)
    .slice(0, RELINK_MAX_ITEMS);
  const parseOverrides = asArray<unknown>(raw['parseOverrides'])
    .map((item): BackupLocalParseOverrideNode | null => {
      if (!isRecord(item)) return null;
      const fileKey = strOr(item['fileKey'], '');
      const relativePath = strOr(item['relativePath'], '');
      const rootIndex = numOr(item['rootIndex'], 0) ?? 0;
      if (!fileKey || !relativePath || rootIndex <= 0) return null;
      return {
        fileKey,
        rootIndex,
        relativePath,
        name: strOr(item['name'], ''),
        revision: Math.max(1, numOr(item['revision'], 1) ?? 1),
        patch: asPatch(item['patch']),
        confirmedAt: numOr(item['confirmedAt'], Date.now()) ?? Date.now(),
      };
    })
    .filter((item): item is BackupLocalParseOverrideNode => item !== null)
    .slice(0, RELINK_MAX_ITEMS);
  const posterOverrides = asArray<unknown>(raw['posterOverrides'])
    .map((item): BackupLocalPosterOverrideNode | null => {
      if (!isRecord(item)) return null;
      const fileKey = strOr(item['fileKey'], '');
      const rootIndex = numOr(item['rootIndex'], 0) ?? 0;
      if (!fileKey || rootIndex <= 0) return null;
      return {
        fileKey,
        rootIndex,
        dirPath: strOr(item['dirPath'], ''),
        name: strOr(item['name'], ''),
        revision: Math.max(1, numOr(item['revision'], 1) ?? 1),
        pickedAt: numOr(item['pickedAt'], Date.now()) ?? Date.now(),
      };
    })
    .filter((item): item is BackupLocalPosterOverrideNode => item !== null)
    .slice(0, RELINK_MAX_ITEMS);
  const workMetadata = asArray<unknown>(raw['workMetadata'])
    .map((item): BackupLocalWorkMetadataNode | null => {
      if (!isRecord(item)) return null;
      const workKey = strOr(item['workKey'], '');
      const rootIndex = numOr(item['rootIndex'], 0) ?? 0;
      if (!workKey || rootIndex <= 0) return null;
      return {
        workKey,
        rootIndex,
        dirPath: strOr(item['dirPath'], ''),
        ...(numOr(item['year'], null) === null ? {} : { year: numOr(item['year'], null) as number }),
        // 五个取值都收（`MediaType` 全集），只认 `movie | series` 会把番剧/综艺的归类判成「没读到」
        ...(asMediaKind(item['mediaKind']) === undefined
          ? {}
          : { mediaKind: asMediaKind(item['mediaKind']) as MediaType }),
        ...(numOr(item['episodeCount'], null) === null ? {} : { episodeCount: numOr(item['episodeCount'], null) as number }),
        provenance: asProvenance(item['provenance']),
        nfoPath: strOr(item['nfoPath'], ''),
        nfoFileKey: typeof item['nfoFileKey'] === 'string' ? item['nfoFileKey'] : null,
        nfoRevision: Math.max(1, numOr(item['nfoRevision'], 1) ?? 1),
        builtAt: numOr(item['builtAt'], Date.now()) ?? Date.now(),
      };
    })
    .filter((item): item is BackupLocalWorkMetadataNode => item !== null)
    .slice(0, RELINK_MAX_ITEMS);
  const progress = asArray<unknown>(raw['progress'])
    .map((item): BackupLocalProgressNode | null => {
      if (!isRecord(item)) return null;
      const rootIndex = numOr(item['rootIndex'], 0) ?? 0;
      const showKey = strOr(item['showKey'], '');
      if (!showKey || rootIndex <= 0) return null;
      return {
        fileKey: typeof item['fileKey'] === 'string' ? item['fileKey'] : null,
        rootIndex,
        showKey,
        season: numOr(item['season'], null),
        // 决策 U4 的两格哨兵值原样保留：未知与电影是 `-1`，不许归 0 冒充「第 0 集」
        episodeNumber: numOr(item['episodeNumber'], -1) ?? -1,
        episodeId: typeof item['episodeId'] === 'string' ? item['episodeId'] : null,
        positionSec: Math.max(0, numOr(item['positionSec'], 0) ?? 0),
        durationSec: Math.max(0, numOr(item['durationSec'], 0) ?? 0),
        finished: item['finished'] === true,
        availability: asProgressAvailability(item['availability']),
        title: typeof item['title'] === 'string' ? item['title'] : null,
        rev: Math.max(0, numOr(item['rev'], 0) ?? 0),
        updatedAt: numOr(item['updatedAt'], Date.now()) ?? Date.now(),
      };
    })
    .filter((item): item is BackupLocalProgressNode => item !== null)
    .slice(0, RELINK_MAX_ITEMS);
  const kv = asArray<unknown>(raw['kv'])
    .map((item): BackupLocalKvNode | null => {
      if (!isRecord(item)) return null;
      const family = KV_FAMILIES.includes(item['family'] as BackupLocalKvFamily)
        ? (item['family'] as BackupLocalKvFamily)
        : null;
      if (!family) return null;
      const rootIndex = numOr(item['rootIndex'], 0) ?? 0;
      const workKey = typeof item['workKey'] === 'string' ? item['workKey'] : null;
      const fileKey = typeof item['fileKey'] === 'string' ? item['fileKey'] : null;
      const episodeKey = typeof item['episodeKey'] === 'string' ? item['episodeKey'] : null;
      if (family === 'local-progress' || family === 'local-version-pref') {
        if (!workKey || !episodeKey) return null;
      } else if (!fileKey) return null;
      return { family, workKey, episodeKey, fileKey, rootIndex, value: portableKvValue(family, item['value']) };
    })
    .filter((item): item is BackupLocalKvNode => item !== null)
    .slice(0, RELINK_MAX_ITEMS);
  // 排除留痕（BK-03 决策 D5）：v7 及更早的备份没有这一格，读成空数组而不是「排了 0 个」以外的含义
  const excludedRoots = asArray<unknown>(raw['excludedRoots'])
    .map((item): BackupLocalExcludedRoot | null => {
      if (!isRecord(item)) return null;
      const displayName = strOr(item['displayName'], '');
      if (!displayName) return null;
      return { displayName, fileCount: Math.max(0, numOr(item['fileCount'], 0) ?? 0) };
    })
    .filter((item): item is BackupLocalExcludedRoot => item !== null)
    .slice(0, RELINK_MAX_ITEMS);

  if (
    roots.length + files.length + works.length + parseOverrides.length + posterOverrides.length +
    workMetadata.length + progress.length + kv.length === 0 && excludedRoots.length === 0
  ) {
    return null;
  }
  return {
    scope: raw['scope'] === 'full' ? 'full' : 'referenced',
    truncated: raw['truncated'] === true,
    exportedAt: numOr(raw['exportedAt'], 0) ?? 0,
    roots,
    files,
    works,
    parseOverrides,
    posterOverrides,
    workMetadata,
    progress,
    kv,
    excludedRoots,
  };
}

function asPatch(value: unknown): LocalParseOverridePatch {
  if (!isRecord(value)) return {};
  const out: LocalParseOverridePatch = {};
  for (const key of ['title', 'year', 'season', 'episode', 'episodeTitle'] as const) {
    if (!(key in value)) continue;
    const cell = value[key];
    if (cell === null) {
      (out as Record<string, unknown>)[key] = null;
    } else if (key === 'year' || key === 'season' || key === 'episode') {
      if (typeof cell === 'number' && Number.isFinite(cell)) (out as Record<string, unknown>)[key] = cell;
    } else if (typeof cell === 'string') {
      (out as Record<string, unknown>)[key] = cell;
    }
  }
  return out;
}

function asProvenance(value: unknown): Partial<Record<MetadataField, MetadataFieldProvenance>> {
  if (!isRecord(value)) return {};
  const out: Partial<Record<MetadataField, MetadataFieldProvenance>> = {};
  for (const field of ['year', 'mediaKind', 'episodeCount'] as const) {
    const entry = value[field];
    if (!isRecord(entry)) continue;
    out[field] = {
      source: PROVENANCE_SOURCES.includes(entry['source'] as MetadataFieldSource)
        ? (entry['source'] as MetadataFieldSource)
        : 'nfo',
      confidence: Math.min(1, Math.max(0, numOr(entry['confidence'], 1) ?? 1)),
      updatedAt: numOr(entry['updatedAt'], 0) ?? 0,
    };
  }
  return out;
}

/* ---------- 暂存行 ---------- */

/** 一个便携对象 → 一行暂存记录（`relinkItems`，DB v17） */
function toRelinkItem(
  sessionId: string,
  kind: RelinkKind,
  rootIndex: number,
  portableKey: string,
  rootName: string,
  payload: unknown,
  now: number,
): RelinkItem {
  return {
    id: stableId('ri', sessionId, kind, portableKey),
    sessionId,
    kind,
    rootIndex,
    portableKey,
    rootName,
    // 本机身份一律留空：未匹配前写进去就是「把猜的当已确认」
    rootId: '',
    fileId: null,
    workId: null,
    match: 'pending',
    matchLevel: null,
    payload,
    note: null,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * 把快照摊成暂存行。
 *
 * 一次导入的全部行共享 `sessionId`：报告页按会话聚合，下一次导入只清上一会话的行
 * （决策 U6——覆盖模式清的是暂存表，本地域正式表一条都不动）。超 `RELINK_MAX_ITEMS`
 * 截断并在**最后一行的 `note`** 上留痕，界面据此念「另有 N 条未带入」而不是「全在这」。
 *
 * `collections` 是 HI-02 批次 C 带进来的第二份快照：片单条目的**线索**依赖本地文件行，
 * 与 `parseOverride` 同一种「依附某个文件」的关系，因此也摊暂存行——但它不落正式表，
 * 正式行在恢复片单那一步就写好了，这一行的作用只是「等文件配上后把 nav 拼回来」。
 */
export function buildRelinkItems(
  lib: BackupLocalLibrary,
  sessionId: string,
  now = Date.now(),
  collections?: BackupCollections | null,
): { items: RelinkItem[]; dropped: number } {
  const rootNameByIndex = new Map(lib.roots.map((root) => [root.rootIndex, root.displayName]));
  const items: RelinkItem[] = [];
  const push = (
    kind: RelinkKind,
    rootIndex: number,
    portableKey: string,
    payload: unknown,
  ): void => {
    if (items.length >= RELINK_MAX_ITEMS) return;
    items.push(toRelinkItem(sessionId, kind, rootIndex, portableKey, rootNameByIndex.get(rootIndex) ?? '未知目录', payload, now));
  };
  for (const root of lib.roots) push('root', root.rootIndex, `root:${root.rootIndex}`, root);
  for (const file of lib.files) push('file', file.rootIndex, file.fileKey, file);
  for (const work of lib.works) push('work', work.rootIndex, work.workKey, work);
  for (const row of lib.parseOverrides) push('parseOverride', row.rootIndex, row.fileKey, row);
  for (const row of lib.posterOverrides) push('posterOverride', row.rootIndex, row.fileKey, row);
  for (const row of lib.workMetadata) push('workMetadata', row.rootIndex, row.workKey, row);
  for (const row of lib.progress) {
    // 进度行的便携键要能容纳「没有文件身份」那批（整根移除后只留位置的行）
    const key = row.fileKey ?? `nofile:${row.rootIndex}|${row.showKey}|${row.episodeNumber}`;
    push('progress', row.rootIndex, key, row);
  }
  for (const row of lib.kv) {
    const kind: RelinkKind =
      row.family === 'local-progress'
        ? 'localProgress'
        : row.family === 'local-version-pref'
          ? 'versionPref'
          : 'subtitleBinding';
    const key = `${row.family}|${row.workKey ?? ''}|${row.episodeKey ?? ''}|${row.fileKey ?? ''}`;
    push(kind, row.rootIndex, key, row);
  }
  const relinkableItems = (collections?.items ?? []).filter((node) => collectionItemRelinkable(node, lib));
  for (const node of relinkableItems) {
    const key = `${node.collectionId}|${node.root || node.fallbackKey || node.title}|${node.localRef?.fileKey ?? ''}`;
    push('collectionItem', node.localRef?.rootIndex ?? 0, key, node);
  }
  const total =
    lib.roots.length + lib.files.length + lib.works.length + lib.parseOverrides.length +
    lib.posterOverrides.length + lib.workMetadata.length + lib.progress.length + lib.kv.length +
    relinkableItems.length;
  return { items, dropped: Math.max(0, total - items.length) };
}

/**
 * 一条片单条目的锚点在这份快照里到底接不接得回来。
 *
 * 判据只有「它依赖的那个根在不在快照里」：锚点指向 `rootIndex` 不存在，重关联永远配不上，
 * 于是导入侧就不该把这条标成待重关联——那会在报告页挂一条消不掉的黄色提示，
 * 用户点进去只有一句「请先选择这个目录备份自本机哪个片库」，而那个目录根本没有记录。
 */
export function collectionItemRelinkable(
  node: BackupCollectionItemNode,
  lib: BackupLocalLibrary | null | undefined,
): boolean {
  if (!node.localRef) return false;
  const index = node.localRef.rootIndex;
  return lib?.roots.some((root) => root.rootIndex === index) ?? false;
}

/** 备份预览/摘要用的计数（不含任何本机身份，纯条数） */
export function summarizeLocalLibrary(lib: BackupLocalLibrary | null | undefined): {
  roots: number;
  files: number;
  works: number;
  parseOverrides: number;
  posterOverrides: number;
  workMetadata: number;
  progress: number;
  kv: number;
  scope: 'referenced' | 'full';
  truncated: boolean;
  excluded: number;
} {
  return {
    roots: lib?.roots.length ?? 0,
    files: lib?.files.length ?? 0,
    works: lib?.works.length ?? 0,
    parseOverrides: lib?.parseOverrides.length ?? 0,
    posterOverrides: lib?.posterOverrides.length ?? 0,
    workMetadata: lib?.workMetadata.length ?? 0,
    progress: lib?.progress.length ?? 0,
    kv: lib?.kv.length ?? 0,
    scope: lib?.scope ?? 'referenced',
    truncated: lib?.truncated ?? false,
    // `?? []`：v7 及更早的文档没这一格，摘要拿的是**原始**节点而不是归一化结果
    excluded: (lib?.excludedRoots ?? []).length,
  };
}
