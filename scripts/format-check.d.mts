/**
 * scripts/format-check.mjs 的类型声明。
 *
 * 为什么单独写一份：本仓 tsconfig 没开 allowJs，测试文件（tests 在 include 里）直接
 * import 一个 .mjs 脚本会报「找不到模块」。给脚本配一份同名的 .d.mts，TypeScript 按
 * .mjs 到 .d.mts 的配对规则解析，测试就能拿到真实类型，脚本本身仍是零依赖纯 JS。
 *
 * 改脚本的导出时记得同步这里——不同步会在 typecheck 阶段就红，不会静默失真。
 */

export type FormatRule =
  | 'MERGED_COMMENT'
  | 'MERGED_STMT'
  | 'MERGED_BLOCK'
  | 'TRAILING_WS'
  | 'TAB_INDENT'
  | 'MISSING_EOF'
  | 'MULTI_BLANK';

export interface FormatFinding {
  rule: FormatRule;
  detail: string;
  /** 触发所在行号；checkLine 单行判定时不带 */
  line?: number;
  /** 相对仓库根的路径；只有 scanFile 会补 */
  file?: string;
  /** 命中行的原文（已 trim、截断），供报告展示 */
  lineText: string;
}

/** scanLine 的跨行上下文（块注释、模板串、正则等状态在行间延续） */
export interface ScanState {
  inBlock: boolean;
  inLine: boolean;
  inString: string;
  inTemplate: boolean;
  inRegex: boolean;
  inRegexClass: boolean;
  /** 本行内每个块注释闭合处（星号下标）的列表 */
  blockEnds: number[];
}

export declare const ROOT: string;
export declare const DEFAULT_TARGETS: string[];
export declare const EXTENSIONS: Set<string>;
export declare const BLOCKING_RULES: Set<string>;
export declare const WHITESPACE_RULES: Set<string>;

export declare function walk(dir: string, out?: string[]): string[];
export declare function newState(): ScanState;
/** 单行判定：state 会被就地推进（跨行状态），返回本行 finding */
export declare function checkLine(raw: string, state: ScanState): FormatFinding[];
export declare function scanText(text: string): FormatFinding[];
export declare function scanFile(path: string): FormatFinding[];
