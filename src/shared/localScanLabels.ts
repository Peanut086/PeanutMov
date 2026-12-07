/**
 * 本地扫描状态的界面标签（HM-01 批次 D）
 *
 * 只放「状态 → 一句人话」这一层：底色令牌由各界面自己的类名决定（扫描页是徽章、
 * 首页卡是行内文字），但标签必须只有一处出处。原先 `ScanView` 与首页卡各写一份，
 * 同一个 `interrupted` 在两页可能念成两种话——与 `LOCAL_FS_CAPABILITY_HINT`
 * 从面板上移到桥层是同一个理由。
 */
import type { LocalScanState } from '@/types';

export type ScanStateTone = 'ok' | 'warn' | 'bad' | 'busy' | 'idle';

export const SCAN_STATE_META: Record<LocalScanState, { label: string; tone: ScanStateTone }> = {
  queued: { label: '排队中', tone: 'busy' },
  running: { label: '扫描中', tone: 'busy' },
  paused: { label: '已暂停', tone: 'idle' },
  completed: { label: '已完成', tone: 'ok' },
  failed: { label: '失败', tone: 'bad' },
  canceled: { label: '已取消', tone: 'idle' },
  interrupted: { label: '已中断', tone: 'warn' },
};

export function scanStateLabel(state: LocalScanState): string {
  return SCAN_STATE_META[state]?.label ?? state;
}

export function scanStateTone(state: LocalScanState): ScanStateTone {
  return SCAN_STATE_META[state]?.tone ?? 'idle';
}
