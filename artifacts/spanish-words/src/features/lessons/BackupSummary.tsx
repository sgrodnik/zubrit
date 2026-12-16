import { parseWords } from "./model";

type Backup = {
  lessons?: Array<{ wordsText?: string; wordLines?: string[]; studySecondsByDate?: Record<string, number> }>;
  complexStudySecondsByDate?: Record<string, number>;
};

type Summary = { lessons: number; records: number; seconds: number };

function summarize(value: unknown): Summary {
  const backup = value && typeof value === "object" ? value as Backup : {};
  const lessons = Array.isArray(backup.lessons) ? backup.lessons : [];
  const sumSeconds = (values?: Record<string, number>) => Object.values(values ?? {}).reduce(
    (sum, seconds) => sum + (Number.isFinite(seconds) && seconds > 0 ? seconds : 0), 0,
  );
  return {
    lessons: lessons.length,
    records: lessons.reduce((sum, lesson) => sum + parseWords(Array.isArray(lesson.wordLines) ? lesson.wordLines.join("\n") : lesson.wordsText ?? "").length, 0),
    seconds: lessons.reduce((sum, lesson) => sum + sumSeconds(lesson.studySecondsByDate), sumSeconds(backup.complexStudySecondsByDate)),
  };
}

function formatDuration(seconds: number, labels: { hours: string; minutes: string }): string {
  const minutes = Math.round(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  if (!hours) return `${minutes} ${labels.minutes}`;
  if (!remainder) return `${hours} ${labels.hours}`;
  return `${hours} ${labels.hours} ${remainder} ${labels.minutes}`;
}

function formatDelta(value: number, format: (value: number) => string): string {
  return value === 0 ? format(0) : `${value > 0 ? "+" : "−"}${format(Math.abs(value))}`;
}

export function BackupSummary({ localBackup, remoteBackup, palette, labels }: {
  localBackup: unknown;
  remoteBackup: unknown;
  palette: { fg: string; fgMuted: string; divider: string };
  labels: { local: string; github: string; studyTime: string; lessons: string; records: string; hours: string; minutes: string };
}) {
  const local = summarize(localBackup);
  const remote = summarize(remoteBackup);
  const rows = [
    { label: labels.studyTime, local: formatDuration(local.seconds, labels), remote: formatDuration(remote.seconds, labels), delta: formatDelta(local.seconds - remote.seconds, seconds => formatDuration(seconds, labels)) },
    { label: labels.lessons, local: String(local.lessons), remote: String(remote.lessons), delta: formatDelta(local.lessons - remote.lessons, String) },
    { label: labels.records, local: String(local.records), remote: String(remote.records), delta: formatDelta(local.records - remote.records, String) },
  ];
  return <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.4fr) repeat(3, minmax(0, 1fr))", gap: "5px 8px", padding: "8px 0", marginBottom: 10, borderBottom: `1px solid ${palette.divider}`, fontSize: 12, fontVariantNumeric: "tabular-nums" }}>
    <span />
    <span style={{ color: palette.fgMuted, textAlign: "right" }}>{labels.local}</span>
    <span style={{ color: palette.fgMuted, textAlign: "right" }}>{labels.github}</span>
    <span style={{ color: palette.fgMuted, textAlign: "right" }}>Δ</span>
    {rows.map(row => <div key={row.label} style={{ display: "contents" }}>
      <span style={{ color: palette.fg }}>{row.label}</span>
      <span style={{ textAlign: "right" }}>{row.local}</span>
      <span style={{ textAlign: "right" }}>{row.remote}</span>
      <span style={{ textAlign: "right", color: palette.fgMuted }}>{row.delta}</span>
    </div>)}
  </div>;
}
