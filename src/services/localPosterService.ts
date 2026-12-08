/**
 * 用户指定封面的读写（MD-03 批次 C）
 *
 * 判定全在投影里（`accept` 拿 `fileId` 命中当前行），这里只做三件事：把一个目录可选的图列出来、
 * 把用户挑中的那张写下去、以及请投影重算一次。分工与 `localParseReviewService` 同一份理由——
 * 折叠跑在 IDB 游标回调里，混进 `await` 事务会自动提交。
 *
 * 四条口径：
 *
 * 1. **「当前用的是哪张」按 `fileId` 命中，不看行里的 `dirPath`**。指定跟着文件走：图被移进别的
 *    目录，老目录自动退回推断、新目录显示这张，与投影完全同口径（见 `LocalPosterOverride`）。
 *    所以面板问「这个目录现在用谁」时，答案 = 本目录这批可用图里有没有被指定的那个。
 * 2. **候选只列可用图，且与投影同一句话**：`missing` / `permission_required` 的那张列出来，
 *    用户点了就得到一张永远加载不出来的封面——比不给选更糟，因为界面已经答应了他。
 * 3. **写入不判代次**。图换了内容（同名文件被替换，`revision` +1）仍是「用这张图」那句话，
 *    与识别确认相反（那边内容变了，用户说的「这是第 3 集」就不成立了）。
 * 4. **一次挑图只写一行，同目录上一行随之撤掉**（不变量在 `replaceForDir` 的事务里）。
 *    「恢复自动」删的是**当前生效那行**的 `fileId`，不是按目录删——按目录删在图搬过家后会删空。
 */
import { localFileRepo } from '@/db/repositories/localFileRepo';
import { localPosterOverrideRepo } from '@/db/repositories/localPosterOverrideRepo';
import { availabilityOf, revisionOf } from '@/services/localFingerprint';
import { localWorkProjectionService } from '@/services/localWorkProjectionService';
import { dirOfPath } from '@/shared/localPaths';
import { logger } from '@/shared/logger';
import { toErrorShape } from '@/shared/errors';
import { LOCAL_PARSE_REVIEW_MAX_FILES } from '@/shared/constants';
import type { LocalPosterCandidate } from '@/services/localPosterResolver';

/** 一个目录的换封面面板所需的全部事实 */
export interface LocalPosterChoices {
  /** 可选的图（可用的那些），按路径字典序——与投影挑图同一份顺序 */
  candidates: LocalPosterCandidate[];
  /** 目录内图片总数，可能大于 `candidates.length` */
  imageCount: number;
  /** 被可用性挡掉的图数：面板照实念「另有 N 张现在取不到」，不让用户以为没那些图 */
  unusableCount: number;
  /** 条目读取触顶：不能让用户把「列出来的这些」当成整目录（口径同片库查询） */
  truncated: boolean;
  /** 当前生效的用户指定；`null` = 用的是推断结果 */
  currentFileId: string | null;
}

function blankChoices(): LocalPosterChoices {
  return {
    candidates: [],
    imageCount: 0,
    unusableCount: 0,
    truncated: false,
    currentFileId: null,
  };
}

/**
 * 列出一个目录能挑的图。
 *
 * 读的是**目录条目**而不是投影行：投影只存挑中的那一张身份，面板要把其余的也摆出来。
 * 顺序由 `listDirEntries` 的 `by-root-path` 字典序给定，与折叠同一份，所以「面板第一张」
 * 与「推断会挑的那张」在退化到第一张时是同一张图。
 */
async function listChoices(rootId: string, dirPath: string): Promise<LocalPosterChoices> {
  const [{ entries, truncated }, overrides] = await Promise.all([
    localFileRepo.listDirEntries(rootId, dirPath, LOCAL_PARSE_REVIEW_MAX_FILES),
    localPosterOverrideRepo.mapByRoot(rootId),
  ]);
  const candidates: LocalPosterCandidate[] = [];
  let imageCount = 0;
  let unusableCount = 0;
  let currentFileId: string | null = null;
  for (const row of entries) {
    if (row.kind !== 'image') continue;
    imageCount += 1;
    // 指定行可能落在取不到的图上：那种情况投影不会认，面板也不该显示成「正在用它」
    if (overrides.has(row.id) && availabilityOf(row) === 'available') currentFileId = row.id;
    if (availabilityOf(row) !== 'available') {
      unusableCount += 1;
      continue;
    }
    candidates.push({
      fileId: row.id,
      revision: revisionOf(row),
      name: row.name,
      relativePath: row.relativePath,
    });
  }
  return { candidates, imageCount, unusableCount, truncated, currentFileId };
}

export const localPosterService = {
  /**
   * 面板打开时读一次。读失败给空清单 + 一句日志：换封面是增强入口，
   * 不该让整页片库因为一次索引读失败而崩（同待确认面板的取舍）。
   */
  async listChoices(rootId: string, dirPath: string): Promise<LocalPosterChoices> {
    try {
      return await listChoices(rootId, dirPath);
    } catch (e) {
      logger.warn('封面候选读取失败', { rootId, dirPath, error: toErrorShape(e).message });
      return blankChoices();
    }
  },

  /**
   * 挑中某张图作为该目录的封面。条目已不在索引里（根被移除、下轮扫描前被清账）就放弃：
   * 指定只能钉在一个真实文件身份上，凭空留一行孤儿只会让下次重扫莫名多出封面。
   */
  async pick(rootId: string, dirPath: string, fileId: string): Promise<boolean> {
    const entry = await localFileRepo.get(fileId);
    if (!entry || entry.rootId !== rootId || entry.kind !== 'image') {
      logger.warn('封面指定被丢弃：条目已不在索引里', { fileId });
      return false;
    }
    await localPosterOverrideRepo.replaceForDir({
      fileId: entry.id,
      rootId: entry.rootId,
      // 目录取条目当时的位置，不取面板传入的：两者正常时相同，不一样时说明条目刚动过，
      // 这一格只给面板念「你在哪挑的」，抄个错的比抄对的更糟
      dirPath: dirOfPath(entry.relativePath) || dirPath,
      name: entry.name,
      revision: revisionOf(entry),
      pickedAt: Date.now(),
    });
    return true;
  },

  /** 撤掉该目录当前的指定，回到推断口径（用户点「恢复自动」） */
  async reset(rootId: string, dirPath: string): Promise<void> {
    const choices = await listChoices(rootId, dirPath);
    if (choices.currentFileId) await localPosterOverrideRepo.remove(choices.currentFileId);
  },

  /**
   * 面板收起时请一次重建，让卡片上的封面跟上刚挑的那张。
   *
   * 只在收起时调、不在每次挑图时调：重建是整根折叠（万级文件百秒量级），
   * 一次会话换三张不该变成三次整根读（排队会合流，但三次排队仍是三次读）。
   */
  requestRefresh(rootId: string): void {
    localWorkProjectionService.requestRebuild(rootId);
  },
};
