/**
 * 片单域的可移植快照（HI-02 批次 C，备份 v8）
 *
 * 与 `backupLocalLibrary` 同分工：本模块只管**文档形状**——把两张片单表折成一份不含本机身份的
 * 快照、再把那份快照读回来（校验）。把线索真正接回本机文件的是 `backupRelinkService`。
 *
 * 三条口径，都写在类型注释里但值得在这里串一遍：
 *
 * 1. **片单结构本来就跨机成立**。条目绑的是作品根标题（决策 D2），不是 `localWorks.workId`，
 *    所以「恢复后片单完整」这件事不依赖任何重关联：单名、条目、备注、手动序、加入时间照搬。
 * 2. **会失效的只有 `nav` 那几格**。在线族（`origin === 'web'`）的 `sourceId` / `mediaId` 由订阅
 *    与源派生，源本身就随备份走，于是照搬有效；本地族的 `workId` / `fileId` 与下载族的 `taskId`
 *    都由本机生成（决策 U1 列过的那批），搬到别的设备必然指到别的内容上——**导出时剥掉**，
 *    宁可少一个起播按钮，不能给一个会播错片的按钮。
 * 3. **本地族留便携锚点**。剥掉线索时顺手记下「备份那个根里的哪条相对路径」（`localRef`），
 *    导入侧据此摊一条 `collectionItem` 暂存行；用户授权目录并重关联后，线索由文件行现算回来。
 *    下载族没有锚点可留（下载任务本来就不随备份恢复，见 `BackupFile.downloads`），直接放弃线索。
 */
import { collectionItemRepo } from '@/db/repositories/collectionItemRepo';
import { collectionRepo } from '@/db/repositories/collectionRepo';
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localRootRepo } from '@/db/repositories/localRootRepo';
import { backupFileKeyOf } from '@/services/backupLocalLibrary';
import { COLLECTION_ITEMS_MAX, COLLECTIONS_MAX } from '@/shared/constants';
import { logger } from '@/shared/logger';
import type {
  BackupCollectionItemNode,
  BackupCollectionLocalRef,
  BackupCollectionNode,
  BackupCollections,
  CollectionItemRecord,
  MediaType,
  WorkHistoryNav,
} from '@/types';

const MEDIA_TYPES = ['movie', 'series', 'anime', 'variety', 'other'] as const;
const NAV_ORIGINS = ['local', 'download', 'web'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** 备份里的作品类型：认不出的值退成 `other`，而不是丢掉整条条目（片单少一条比类型错一档严重） */
function mediaTypeOf(value: unknown): MediaType {
  return (MEDIA_TYPES as readonly string[]).includes(String(value)) ? (value as MediaType) : 'other';
}

/**
 * 根 id → 备份文档里的根序号（1 基）。
 *
 * 排序口径必须与 `collectLocalLibrary` 完全一致（同一批根、同一个 `addedAt` 升序），
 * 否则片单节点里的 `rootIndex` 指向的是片库快照里的**另一个根**，重关联会把线索钉错目录。
 */
async function rootIndexById(): Promise<Map<string, number>> {
  const roots = (await localRootRepo.list()).sort((a, b) => a.addedAt - b.addedAt);
  return new Map(roots.map((root, i) => [root.id, i + 1]));
}

/** 一条库内条目 → 文档节点（含线索的剥离与便携锚点的换算） */
async function toItemNode(
  row: CollectionItemRecord,
  rootIndex: Map<string, number>,
): Promise<BackupCollectionItemNode> {
  const nav = row.nav;
  let keptNav: WorkHistoryNav | null = null;
  let localRef: BackupCollectionLocalRef | null = null;
  if (nav?.origin === 'web') {
    keptNav = nav;
  } else if (nav?.origin === 'local' && nav.fileId) {
    const entry = await localFileRepo.get(nav.fileId);
    const index = entry ? rootIndex.get(entry.rootId) : undefined;
    if (entry && index) {
      localRef = {
        rootIndex: index,
        fileKey: backupFileKeyOf(index, entry.relativePath),
        relativePath: entry.relativePath,
      };
    }
  }
  return {
    collectionId: row.collectionId,
    root: row.root,
    fallbackKey: row.fallbackKey,
    title: row.title,
    posterUrl: row.posterUrl,
    type: row.type,
    year: row.year,
    note: row.note,
    sourceIds: [...row.sourceIds],
    sortOrder: row.sortOrder,
    addedAt: row.addedAt,
    updatedAt: row.updatedAt,
    nav: keptNav,
    localRef,
  };
}

/**
 * 收集片单域快照。两张表都空 → 返回 `null`（这台机器没用过片单），
 * 而不是写一个空壳让预览念「片单 0 张」——那与「这份备份不带片单」是两回事。
 */
export async function collectCollections(): Promise<BackupCollections | null> {
  const [collections, rows] = await Promise.all([collectionRepo.list(), collectionItemRepo.listAll()]);
  if (collections.length === 0 && rows.length === 0) return null;
  const rootIndex = await rootIndexById();
  const ids = new Set(collections.map((row) => row.id));
  const items: BackupCollectionItemNode[] = [];
  // 孤儿条目（所属片单已被删却没清干净）不进备份：备份是「片单 + 它的条目」，
  // 带着一批恢复后无处安放的行，等于把库里的脏状态固化进文件
  for (const row of rows) {
    if (!ids.has(row.collectionId)) continue;
    items.push(await toItemNode(row, rootIndex));
  }
  const dropped = rows.length - items.length;
  if (dropped > 0) logger.warn('片单备份跳过了无归属的孤儿条目', { dropped });
  const nodes: BackupCollectionNode[] = collections.map((row) => ({ ...row }));
  return { exportedAt: Date.now(), collections: nodes, items };
}

/** 在线索可用面里挑得出「能直接起播」的那一档：只认在线族与重关联写回的本地族 */
function normalizeNav(value: unknown): WorkHistoryNav | null {
  if (!isRecord(value)) return null;
  const origin = value['origin'];
  if (!(NAV_ORIGINS as readonly string[]).includes(String(origin))) return null;
  const text = (key: string): string | null => {
    const raw = value[key];
    return typeof raw === 'string' && raw ? raw : null;
  };
  return {
    origin: origin as WorkHistoryNav['origin'],
    sourceId: text('sourceId'),
    mediaId: text('mediaId'),
    episodeId: text('episodeId'),
    lineId: text('lineId'),
    taskId: text('taskId'),
    // 归一化侧强制为 null：库内那条 `fileId` 是导出机器的身份，带不进来（见文件头口径 2）
    fileId: null,
  };
}

function toItemNodeFromRaw(value: unknown): BackupCollectionItemNode | null {
  if (!isRecord(value)) return null;
  const collectionId = str(value['collectionId']);
  const title = str(value['title']);
  if (!collectionId || !title) return null;
  const sourceIds = Array.isArray(value['sourceIds'])
    ? [...new Set(value['sourceIds'].filter((id): id is string => typeof id === 'string' && !!id))].sort()
    : [];
  const ref = isRecord(value['localRef']) ? value['localRef'] : null;
  const relativePath = ref ? str(ref['relativePath']) : null;
  const rootIndex = ref ? num(ref['rootIndex']) : null;
  return {
    collectionId,
    root: str(value['root']) ?? '',
    fallbackKey: str(value['fallbackKey']),
    title,
    posterUrl: str(value['posterUrl']),
    type: mediaTypeOf(value['type']),
    year: num(value['year']),
    note: str(value['note']),
    sourceIds,
    sortOrder: num(value['sortOrder']) ?? 0,
    addedAt: num(value['addedAt']) ?? Date.now(),
    updatedAt: num(value['updatedAt']) ?? Date.now(),
    // 在线族才留：`origin` 不是 web 的（含被手改进来的本地/下载线索）一律当没有线索
    nav: normalizeNav(value['nav'])?.origin === 'web' ? normalizeNav(value['nav']) : null,
    localRef: relativePath && rootIndex && rootIndex >= 1
      ? {
        rootIndex,
        // 键一律重算，不信文档里那格：手改的 fileKey 会让暂存行镜像到别的文件上
        fileKey: backupFileKeyOf(rootIndex, relativePath),
        relativePath,
      }
      : null,
  };
}

/**
 * 校验并规范化 `BackupFile.collections`。
 *
 * 返回 `null` = 这份备份没带片单（v7 及更早），下游一律「不动本机片单」；
 * 带了但是空的节点则如实返回空数组，覆盖模式下就是「把本机片单清空」。
 * 上限沿用写侧那一套（`COLLECTIONS_MAX` / `COLLECTION_ITEMS_MAX`）：超出的条数由调用方按
 * 「输入条数 − 落库条数」报出来，不静默丢。
 */
export function normalizeCollections(raw: unknown): BackupCollections | null {
  if (raw === undefined || raw === null) return null;
  if (!isRecord(raw)) return { exportedAt: Date.now(), collections: [], items: [] };
  const collections: BackupCollectionNode[] = [];
  const seen = new Set<string>();
  for (const value of Array.isArray(raw['collections']) ? raw['collections'] : []) {
    if (!isRecord(value)) continue;
    const id = str(value['id']);
    const name = str(value['name']);
    // 同 id 重复：保留第一条。主键冲突在 IDB 侧是后写覆盖前写，先留哪条都比「凭数组顺序覆盖」清楚
    if (!id || !name || seen.has(id)) continue;
    if (collections.length >= COLLECTIONS_MAX) break;
    seen.add(id);
    collections.push({
      id,
      name,
      note: str(value['note']),
      createdAt: num(value['createdAt']) ?? Date.now(),
      updatedAt: num(value['updatedAt']) ?? Date.now(),
    });
  }
  const items: BackupCollectionItemNode[] = [];
  const itemKeys = new Set<string>();
  for (const value of Array.isArray(raw['items']) ? raw['items'] : []) {
    const node = toItemNodeFromRaw(value);
    if (!node) continue;
    // 条目要挂得住：所属片单不在这份文档里，落库就是一条无处安放的孤儿行（导出侧已剔除，
    // 这里是防手改）
    if (!seen.has(node.collectionId)) continue;
    const key = `${node.collectionId}\u0000${node.root || node.fallbackKey || node.title}`;
    if (itemKeys.has(key)) continue;
    if (items.length >= COLLECTION_ITEMS_MAX) break;
    itemKeys.add(key);
    items.push(node);
  }
  return {
    exportedAt: num(raw['exportedAt']) ?? Date.now(),
    collections,
    items,
  };
}

/** 预览/报告用的纯计数 */
export function summarizeCollections(collections: BackupCollections | null | undefined): {
  collections: number;
  items: number;
  pendingRelink: number;
} {
  return {
    collections: collections?.collections.length ?? 0,
    items: collections?.items.length ?? 0,
    pendingRelink: collections?.items.filter((item) => item.localRef !== null).length ?? 0,
  };
}
