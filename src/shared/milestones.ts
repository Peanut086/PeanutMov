/**
 * 观影里程碑阶梯（X5）。
 *
 * 和 `watchReport.ts` 一样是纯函数模块：阈值、称号、口径说明只有这一处，界面与徽章都从这里读，
 * 所以「卡上写的」和「判定用的」不会分叉。判定输入来自观影报告那三个既有量（完播集数、
 * 估算时长、最长连续天数），本模块不碰数据库也不碰设置——达成状态由 `achievementStore` 落 kv。
 *
 * 三条口径要钉在数据里而不是散在界面上：
 * 1. **集数只认完播台账**（`watchLedger.mergeFinishedLedger`），不是「点开过」；台账从本版本
 *    起记，老记录只补得出最后那一集，所以早期用户会偏低——这是诚实值而不是待修的 bug。
 * 2. **时长是估算**：一条历史只有一个进度点，`估算` 二字跟着徽章走，不包装成精确统计。
 * 3. **连续天数看的是完播日**，跟报告里「观影节奏」同一把尺子。
 */

export type MilestoneMetric = 'episodes' | 'hours' | 'days';

/** 判定输入：三个都已经由观影报告算好，这里只消费 */
export interface MilestoneStats {
  /** 跨剧跨源去重后的完播集数 */
  episodes: number;
  /** 估算观影小时数（非精确） */
  hours: number;
  /** 最长连续完播天数 */
  days: number;
}

export interface MilestoneDef {
  id: string;
  metric: MilestoneMetric;
  /** 达标线（集 / 小时 / 天） */
  target: number;
  /** 徽章称号：卡上大字，也是界面行名 */
  label: string;
  /** 一句人话说明这枚到底认的是什么 */
  caption: string;
}

/** 出厂阶梯：四档集数 + 三档时长 + 一档连续（阈值批次拍板，改数值即改成就语义） */
export const MILESTONES: readonly MilestoneDef[] = [
  { id: 'episode-1', metric: 'episodes', target: 1, label: '初次完播', caption: '看完第一集，账本翻开' },
  { id: 'episode-10', metric: 'episodes', target: 10, label: '十集小成', caption: '累计看完十集' },
  { id: 'episode-50', metric: 'episodes', target: 50, label: '五十集同好', caption: '累计看完五十集' },
  { id: 'episode-100', metric: 'episodes', target: 100, label: '百集俱乐部', caption: '累计看完一百集' },
  { id: 'hours-10', metric: 'hours', target: 10, label: '十小时沉浸', caption: '估算累计观影十小时' },
  { id: 'hours-50', metric: 'hours', target: 50, label: '五十小时长跑', caption: '估算累计观影五十小时' },
  { id: 'hours-100', metric: 'hours', target: 100, label: '百小时影史', caption: '估算累计观影一百小时' },
  { id: 'days-7', metric: 'days', target: 7, label: '七日不歇', caption: '连续七天都有完播记录' },
];

/** 阶梯 id → 定义（徽章里存的是 id，渲染时回表取称号；表外 id 一律当不认识） */
export function milestoneById(id: unknown): MilestoneDef | null {
  return MILESTONES.find((def) => def.id === id) ?? null;
}

/** 这一个量当前读到多少（非法输入按 0 算，绝不把 NaN 带进比较） */
export function milestoneValue(metric: MilestoneMetric, stats: Partial<MilestoneStats> | null | undefined): number {
  const raw = stats?.[metric];
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 0;
}

export interface MilestoneProgress {
  def: MilestoneDef;
  /** 读到的值（小时带小数，界面上自己定精度） */
  value: number;
  reached: boolean;
  /** 0~1，超过达标线按 1 收，画进度条用 */
  ratio: number;
}

/**
 * 逐档给出「读到多少 / 够不够 / 差多少」。
 *
 * 判定只用 `>=`，不做四舍五入——估到 9.98 小时不算满十小时，宁可少给一枚徽章，
 * 也不能让用户觉得「差一点点」和「到了」是同一句话。
 */
export function evaluateMilestones(stats: Partial<MilestoneStats> | null | undefined): MilestoneProgress[] {
  const source = stats ?? {};
  return MILESTONES.map((def) => {
    const value = milestoneValue(def.metric, source);
    return {
      def,
      value,
      reached: value >= def.target,
      ratio: def.target > 0 ? Math.max(0, Math.min(1, value / def.target)) : 1,
    };
  });
}

/** 达标那几档（顺序即阶梯序）：`achievementStore.syncMilestones` 只看这里 */
export function reachedMilestones(stats: Partial<MilestoneStats> | null | undefined): MilestoneDef[] {
  return evaluateMilestones(stats)
    .filter((item) => item.reached)
    .map((item) => item.def);
}

/** 界面读数：集数/天数取整，小时留一位小数（0.1h 比「0 小时」诚实） */
export function formatMilestoneValue(metric: MilestoneMetric, value: number): string {
  if (metric === 'hours') {
    const tenths = Math.floor(value * 10) / 10;
    return Number.isInteger(tenths) ? String(tenths) : tenths.toFixed(1);
  }
  return String(Math.floor(value));
}

/** 量族单位：进度行、成就卡、toast 都从这里念，避免一处「小时」一处「h」 */
export const MILESTONE_UNIT: Record<MilestoneMetric, string> = {
  episodes: '集',
  hours: '小时',
  days: '天',
};

/** 「100 集」这样的短读法，徽章卡与进度行共用 */
export function formatMilestoneTarget(def: MilestoneDef): string {
  return `${def.target} ${MILESTONE_UNIT[def.metric]}`;
}
