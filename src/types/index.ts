/* =========================================================
 * 全局类型契约 —— 冻结版本 v1.0
 * 约定：所有时间戳为毫秒 Date.now()；可空字段显式 null
 *
 * B5（2026-12-21）：本体按域拆到同目录的 `./<domain>.ts`，这里只做汇总再导出。
 * 消费面照旧 `import type { X } from '@/types'`，一行都不用改；跨域引用在域文件里
 * 显式 `import type`（全仓类型都是 type-only，运行时不存在环）。
 * =======================================================*/

export * from './primitives';
export * from './error';
export * from './source';
export * from './media';
export * from './listQuery';
export * from './history';
export * from './collection';
export * from './download';
export * from './offlinePlan';
export * from './updateRadar';
export * from './aiAssistant';
export * from './subtitleWorkbench';
export * from './metadataScrape';
export * from './versionDetective';
export * from './settings';
export * from './localRoot';
export * from './localScan';
export * from './scanIssue';
export * from './backup';
export * from './subscription';
export * from './danmaku';
export * from './live';
export * from './relink';
export * from './ui';
export * from './adapter';
export * from './liveEpg';
