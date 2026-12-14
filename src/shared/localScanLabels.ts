/**
 * 本地扫描状态的界面标签（HM-01 批次 D / IM-04 批次 A）
 *
 * 只放「状态或类别 → 一句人话」这一层：底色令牌由各界面自己的类名决定（扫描页是徽章、
 * 首页卡是行内文字），但标签必须只有一处出处。原先 `ScanView` 与首页卡各写一份，
 * 同一个 `interrupted` 在两页可能念成两种话——与 `LOCAL_FS_CAPABILITY_HINT`
 * 从面板上移到桥层是同一个理由。IM-04 的修复队列七类同理（首页卡与报告页念同一套名字）。
 */
import type { LocalReportIssueKind, LocalReportSummary, LocalScanState } from '@/types';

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

/**
 * 修复队列七类的标签（IM-04 批次 A，BUG-04 批次 C 起为七类）。
 *
 * 同上一段的理由：首页卡、报告页、将来的推送提醒都要念这些名字，一处出处才不会出现
 * 「权限受限」和「需要重新授权」在两个页面指同一类。`countLabel` 说的是**明细行那个数字**
 * 是什么（目录级明细的 count 在不同类里含义不同，不写出来界面就只能猜）。
 *
 * `source` 标这个数字从哪儿来：`整根现算` = 读索引算出来的，`本轮台账` = 扫描时记下的计数，
 * `未探测` = 今天没有证据。验收标准要求报告念得出出处——把没核实的说成核实过，
 * 是这条队列最不该犯的错（口径同概览的「读不到就说不出来，绝不折算成 0」）。
 *
 * `repair` 是「这类能做什么」的一句话，界面直接摆出来；批次 D 的按钮必须与它一致，
 * 不要在这里之外再写一套说法。
 *
 * `ignoredUnit` 是「已忽略 N ___」里的量词（IM-04 批次 C）：只有台账三类能被忽略
 * （忽略按路径记，只有它们有逐路径证据），其余类没有忽略语义、字段缺省——
 * 单位不一致（条 / 目录）混加成一个总数是假精确，只按类念各自的量词。
 */
export const LOCAL_REPORT_ISSUE_META: Record<
  LocalReportIssueKind,
  { label: string; countLabel: string; source: string; tone: ScanStateTone; repair: string; ignoredUnit?: string }
> = {
  permission: {
    label: '权限受限',
    countLabel: '不可用',
    source: '整根现算',
    tone: 'bad',
    repair: '重新授权这个目录，然后整根重扫一次',
  },
  missing: {
    label: '文件不存在',
    countLabel: '不可用',
    source: '整根现算',
    tone: 'warn',
    repair: '确认文件是否被删除或移动，再整根重扫一次',
  },
  unparsed: {
    // 一个数字盖不住两种来源：`needsReviewCount` 里既有认不出季集的，也有年份各执一词的
    label: '识别待确认（含元数据冲突）',
    countLabel: '待确认',
    source: '整根现算',
    tone: 'warn',
    repair: '打开待确认清单逐条核对季集、片名与年份',
  },
  ext_skipped: {
    label: '不支持的扩展名',
    countLabel: '跳过',
    source: '本轮台账',
    tone: 'idle',
    repair: '这是白名单外的条目，重扫不会改变；需要播放请先转成受支持格式',
    ignoredUnit: '条',
  },
  dir_failed: {
    label: '目录读取失败',
    countLabel: '失败',
    source: '本轮台账',
    tone: 'bad',
    repair: '打开该目录确认能读到，然后整根重扫一次',
    ignoredUnit: '个目录',
  },
  rematch_unmatched: {
    // 与上面两类同为 `本轮台账`；呈现顺序排在 missing 之后，见 `LOCAL_REPORT_ISSUE_ORDER`
    label: '改名/移动未确认',
    countLabel: '未接上',
    source: '本轮台账',
    tone: 'warn',
    repair: '对照这里的文件名与同目录里新出现的文件，确认后手动改一次季集号或直接重命名文件再重扫',
    ignoredUnit: '条',
  },
  subtitle_codec: {
    label: '字幕编码异常',
    countLabel: '可疑',
    source: '未探测',
    tone: 'warn',
    repair: '在报告页按需探测字幕编码，或在播放时手动指定编码',
  },
};

/**
 * 七类的固定呈现顺序。任何界面都按它排，同一份数据在两页念出来的顺序才会一致。
 *
 * `rematch_unmatched` 紧跟 `missing`：先说「东西不见了」，再说「可能是改名/移动后没接上」——
 * 后者常常就是前者的原因，顺序反了用户会先去做重扫这件无用功。
 */
export const LOCAL_REPORT_ISSUE_ORDER: readonly LocalReportIssueKind[] = [
  'permission',
  'missing',
  'rematch_unmatched',
  'unparsed',
  'dir_failed',
  'ext_skipped',
  'subtitle_codec',
];

export function reportIssueLabel(kind: LocalReportIssueKind): string {
  return LOCAL_REPORT_ISSUE_META[kind]?.label ?? kind;
}

/**
 * 修复队列那一行的结论（IM-04 批次 A）。
 *
 * 首页卡的行内文字与修复队列卡的标题用的是**同一句**：两处各写一套的话，
 * 同一个片库会在首页说「无待处理」、在卡里说「已核对的部分没有待处理」。
 * 优先级是固定的：没有 ready 的根时先说「为什么读不出数」，有 ready 才说「有多少」。
 */
export function reportQueueHeadline(summary: LocalReportSummary | null, loading: boolean): string {
  if (!summary) return loading ? '正在核对' : '尚未核对';
  if (!summary.ready) {
    if (summary.anyRunning) return '扫描进行中，本轮不读数';
    if (summary.anyFailed) return '核对失败，读数暂不可用';
    return '还没有扫描记录';
  }
  const unknown = LOCAL_REPORT_ISSUE_ORDER.filter((k) => summary.counts[k] === null).length;
  const pending = summary.pendingKinds.length;
  if (pending === 0) return unknown > 0 ? '已核对的部分没有待处理' : '已核对，没有待处理';
  return `${pending} 类待处理${unknown > 0 ? ` · ${unknown} 类未知` : ''}`;
}

export function reportQueueTone(summary: LocalReportSummary | null): ScanStateTone {
  if (!summary || !summary.ready) return 'idle';
  if (summary.pendingKinds.some((k) => LOCAL_REPORT_ISSUE_META[k].tone === 'bad')) return 'bad';
  if (summary.pendingKinds.length > 0) return 'warn';
  return 'ok';
}
