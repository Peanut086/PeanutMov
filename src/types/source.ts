import type { Timestamp } from './primitives';
import type { AppErrorShape, ErrorCode } from './error';

/* ---------- 源 ---------- */
export type SourceType = 'demo' | 'alist' | 'webdav' | 'jellyfin' | 'site' | 'spider' | 'douban';

export type SourceHealth =
  | 'ok'
  | 'auth_failed'
  | 'timeout'
  | 'unreachable'
  | 'bad_config'
  | 'empty'
  | 'unknown';

export type AuthMode = 'none' | 'basic' | 'token';

export interface SourceAuth {
  mode: AuthMode;
  username: string | null;
  password: string | null;
  token: string | null;
}

export interface Source {
  /** 内部唯一 ID：demo 固定为 'demo'，其余为 uuid */
  id: string;
  /** 订阅/配置中的稳定 key，用于去重与覆盖导入 */
  key: string;
  name: string;
  type: SourceType;
  enabled: boolean;
  /** 内置源（演示源）不可删除，只能禁用 */
  builtin: boolean;
  /** 升序排序；演示源恒为 9999 */
  sort: number;
  /** 归一化后的根地址，无尾斜杠；演示源为空串 */
  baseUrl: string;
  /** 站点/媒体库的子路径，如 '/movies' */
  pathPrefix: string | null;
  auth: SourceAuth;
  /** 附加请求头，键名大小写不敏感 */
  headers: Record<string, string>;
  /** 订阅中的原始 ext 字段（已 JSON.parse）；无则 null */
  ext: Record<string, unknown> | null;
  /** 来源订阅标识（导入时生成），手工新增为 null */
  subscriptionId: string | null;
  /** 合规警示文案（命中敏感关键词时），无则 null */
  warning: string | null;
  /** v1.7/FR-51：因连续体检失败被自动禁用的时间；null/undefined = 非自动禁用 */
  autoDisabledAt?: Timestamp | null;
  health: SourceHealth;
  healthCheckedAt: Timestamp | null;
  lastErrorCode: ErrorCode | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface SourceInput {
  name: string;
  type: SourceType;
  baseUrl: string;
  pathPrefix?: string | null;
  auth?: Partial<SourceAuth> | null;
  headers?: Record<string, string> | null;
  ext?: Record<string, unknown> | null;
  enabled?: boolean;
  sort?: number;
  key?: string;
}

export interface ConnectionResult {
  ok: boolean;
  latencyMs: number;
  health: SourceHealth;
  error: AppErrorShape | null;
  /** 探测到的条目数（能便宜获得时） */
  itemCount: number | null;
}

export interface HealthCheckResult {
  sourceId: string;
  health: SourceHealth;
  checkedAt: Timestamp;
  latencyMs: number;
  error: AppErrorShape | null;
}
