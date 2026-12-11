/**
 * 作品键（HI-01 决策 W1 的口径，HI-02 起被片单共用）
 *
 * 从 `workHistoryService` 抽出来只有一个原因：**片单要按同一个键认作品**。留在投影服务里
 * 让 `collectionService` 反向 import 过去，就把「片单 → 观看投影」这条本来不存在的依赖
 * 焊进了静态图（投影是派生数据，用户数据不该依赖它，方向反了）。
 *
 * 本模块因此保持**纯函数**：不读 store、不读 `mediaMergeService` 的表，合并边表由调用方传入。
 * 谁传表、什么时候刷新，是使用方自己的事（投影走重建，片单走读取时折叠）。
 */
import { resolveMergeRoot } from '@/services/searchAggregate';

/** 认不出根标题的作品键（`m:<mediaId>` 那族）自成一卡时用的命名空间前缀 */
export const ORPHAN_PREFIX = '~';

/**
 * 从作品键取出用于聚合的根标题。
 *
 * `showRefOf` 的键形如 `s:<根>#<季号>` / `x:<根>` / `m:<mediaId>`。季号在最后一个 `#` 之后
 * 而不是第一个：根标题本身带 `#` 的片子存在（少数源会写「片名 #1」），按第一个切会把两部并成一部。
 */
export function rootOfShowKey(showKey: string): string | null {
  if (showKey.startsWith('s:')) {
    const at = showKey.lastIndexOf('#');
    return at > 2 ? showKey.slice(2, at) : showKey.slice(2);
  }
  if (showKey.startsWith('x:')) return showKey.slice(2) || null;
  return null;
}

/** 作品主键（决策 W1）：折叠手动合并后的根标题；认不出根就自成一张卡 */
export function workKeyOf(showKey: string, mergeTable: Record<string, string> = {}): string {
  const root = rootOfShowKey(showKey);
  if (!root) return `${ORPHAN_PREFIX}${showKey}`;
  return resolveMergeRoot(root, mergeTable);
}
