import type { ReportSlice, WatchReport } from '@/shared/watchReport';

export interface AnnualReportCardContent {
  year: number;
  hoursText: string;
  titleCount: number;
  finishedCount: number;
  activeDays: number;
  streakDays: number;
  topTitle: string | null;
  tasteSummary: string | null;
}

function finiteCount(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
}

export function annualHoursText(seconds: number): string {
  const hours = Number.isFinite(seconds) ? Math.max(0, seconds / 3600) : 0;
  return hours >= 10 ? String(Math.round(hours)) : hours.toFixed(1);
}

function topTasteSlice(slices: ReportSlice[]): ReportSlice | null {
  return slices
    .filter((slice) => !slice.key.startsWith('__') && (slice.seconds > 0 || slice.count > 0))
    .sort((a, b) => b.seconds - a.seconds || b.count - a.count)[0] ?? null;
}

export function buildAnnualReportCardContent(
  report: WatchReport,
  typeLabel: (key: string) => string,
): AnnualReportCardContent | null {
  if (report.year === null || report.totalRecords === 0) return null;

  const topType = topTasteSlice(report.taste.type);
  const topGenre = topTasteSlice(report.taste.genre);
  const tasteParts: string[] = [];
  if (topType) tasteParts.push(`最常看 ${typeLabel(topType.key)}`);
  if (topGenre) tasteParts.push(`偏好题材 ${topGenre.label}`);

  const topTitle = report.topTitle?.title.trim();
  return {
    year: report.year,
    hoursText: annualHoursText(report.estimatedSeconds),
    titleCount: finiteCount(report.totalRecords),
    finishedCount: finiteCount(report.finishedCount),
    activeDays: finiteCount(report.activeDays),
    streakDays: finiteCount(report.bestStreakDays),
    topTitle: topTitle || null,
    tasteSummary: tasteParts.length > 0 ? tasteParts.join(' · ') : null,
  };
}
