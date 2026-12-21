/* ---------- 弹幕（CHG-22，只读不发） ---------- */

/** 网络源按「版权覆盖 + 接口稳定性」排序：B 站/腾讯之后是芒果、爱奇艺、优酷、咪咕、搜狐、乐视，再走两个需配置的聚合源 */
export type DanmakuProviderId =
  | 'bilibili'
  | 'tencent'
  | 'mgtv'
  | 'iqiyi'
  | 'youku'
  | 'migu'
  | 'sohu'
  | 'leshi'
  | 'danmu-api'
  | 'dandanplay'
  | 'local-xml';

export interface DanmakuComment {
  /** 相对视频起点的秒数 */
  time: number;
  mode: 'scroll' | 'top' | 'bottom';
  /** RGB 整数值（B 站 xml 惯例） */
  color: number;
  text: string;
}

export interface DanmakuMatch {
  provider: DanmakuProviderId;
  matchedTitle: string | null;
  /** 时间轴偏移（秒），播放时加到弹幕 time 上 */
  offsetSec: number;
  comments: DanmakuComment[];
}

/**
 * 弹幕屏蔽词条目（X1/X2 同一张表）：exact = 整条相同才拦（点按「屏蔽」写入完整原文），
 * contains = 子串包含即拦（关键词表）。
 */
export interface DanmakuBlockRule {
  text: string;
  mode: 'exact' | 'contains';
}

export interface DanmakuSettings {
  enabled: boolean;
  fontSize: number;
  /** 0.1 ~ 1 */
  opacity: number;
  /** 滚动时长倍率：越大越慢，1 为基准 */
  speed: number;
  /** 弹幕占屏幕高度百分比（10~100） */
  areaPercent: number;
  merge: boolean;
  /** 底部安全区百分比（默认 15，字幕区禁显） */
  safeBottomPercent: number;
  /** 弹幕加粗 */
  bold: boolean;
  /** 描边风格：none=无 / shadow=阴影 / outline=描边 */
  strokeStyle: 'none' | 'shadow' | 'outline';
  /** 密度：sparse/normal/dense，影响同屏上限系数 */
  density: 'sparse' | 'normal' | 'dense';
  /** 过滤顶部固定弹幕 */
  filterTop: boolean;
  /** 过滤底部固定弹幕 */
  filterBottom: boolean;
  /** 单击可命中弹幕（停住该条并出点赞/定位/复制），关闭时点击行为与现状一致 */
  interactive: boolean;
  /**
   * 智能配色（11-17，默认开）：按弹幕身后的画面亮度改颜色，只在原色看不清时接管。
   * 取不到帧（源站未开放跨域 / 老安装包原生无取样）时逐条退回原色 + 深色描边。
   */
  autoContrast?: boolean;
  /**
   * 进度条「镜头节奏」带（G-C05，默认开）：把取样到的相邻帧差铺成 60 格换镜密度，
   * 换镜点可当作跳转落点。它没有第二条取样路——关掉智能配色就没有数据，带子跟着空。
   */
  rhythmBand?: boolean;
  /** 屏蔽词表（X1/X2）：命中即不上屏；缺省/空表 = 不拦，与旧行为逐条一致 */
  blocklist?: DanmakuBlockRule[];
}

/**
 * 逐层可选的补丁形状。
 *
 * `NonNullable` 不能省：可选属性在 TS 里是 `T | undefined`，
 * `DanmakuSettings | undefined extends object` 判定为 false，
 * 于是 `danmaku` / `netdisk` / `webdav` / `backup` 这些可选嵌套对象
 * 会被当成整体类型，调用方只能先读全量再整对象写回 —— 既啰嗦又是
 * 并发覆盖的源头（见 settingsService 的写队列）。
 */
export type DeepPartial<T> = {
  [K in keyof T]?: NonNullable<T[K]> extends object ? DeepPartial<NonNullable<T[K]>> : T[K];
};
