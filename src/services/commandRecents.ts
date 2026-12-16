/**
 * B6 · 命令面板「最近使用」的本地持久化
 *
 * 只存能安全重放的两种命令：路由跳转（存路由名 + 展示名）与本地片库命中（存 workId + 标题）。
 * 键进 localStorage 而非 IndexedDB——按 SE-03/计划硬约束「最近使用不占 DB 版本位」，且它只是
 * 锦上添花的排序提示，丢了不影响功能，没必要进备份。
 *
 * localStorage 在隐私模式 / 配额满时会抛，全部 try/catch 兜住：取不到就当没有历史，写失败就静默。
 */

export type CommandRecent =
  | { kind: 'route'; name: string; label: string }
  | { kind: 'work'; workId: string; label: string };

const STORAGE_KEY = 'peanutmov.commandPalette.recents';
const MAX_RECENTS = 6;

function identityOf(entry: CommandRecent): string {
  return entry.kind === 'route' ? `route:${entry.name}` : `work:${entry.workId}`;
}

function isRecent(value: unknown): value is CommandRecent {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  if (typeof v.label !== 'string') return false;
  if (v.kind === 'route') return typeof v.name === 'string';
  if (v.kind === 'work') return typeof v.workId === 'string';
  return false;
}

export function loadCommandRecents(): CommandRecent[] {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isRecent).slice(0, MAX_RECENTS);
  } catch {
    return [];
  }
}

/** 记一次使用：去重后置顶，裁到上限，返回新的列表（调用方据此刷新展示，无需再读盘） */
export function pushCommandRecent(entry: CommandRecent): CommandRecent[] {
  const next = [entry, ...loadCommandRecents().filter((r) => identityOf(r) !== identityOf(entry))].slice(
    0,
    MAX_RECENTS,
  );
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 写不进去不影响本次使用，只是下次没有这条历史
  }
  return next;
}

export function clearCommandRecents(): void {
  try {
    globalThis.localStorage?.removeItem(STORAGE_KEY);
  } catch {
    // 忽略
  }
}
