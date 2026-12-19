import { diffArrays, diffChars } from "diff";

type InlinePart = { value: string; added?: boolean; removed?: boolean };
type DiffLine = { type: "context" | "added" | "removed"; value: string; inline?: InlinePart[] };
type DisplayLine = DiffLine | { type: "omitted"; count: number };

const ESCAPED_NEWLINE_TOKEN = "\uE000";

function protectEscapedNewlines(value: string): string {
  return value.replace(/(^|[^\\])\\n/g, `$1${ESCAPED_NEWLINE_TOKEN}`);
}

function visualizeEscapedNewlines(value: string): string {
  return protectEscapedNewlines(value).replaceAll(ESCAPED_NEWLINE_TOKEN, "\n");
}

function lineDiff(before: string, after: string): DiffLine[] {
  const parts = diffArrays(before ? before.split("\n") : [], after ? after.split("\n") : []);
  const lines: DiffLine[] = [];
  for (let index = 0; index < parts.length;) {
    const part = parts[index];
    if (!part.added && !part.removed) {
      lines.push(...part.value.map(value => ({ type: "context" as const, value })));
      index++;
      continue;
    }
    const removed: string[] = [];
    const added: string[] = [];
    while (index < parts.length && (parts[index].added || parts[index].removed)) {
      const changed = parts[index++];
      (changed.removed ? removed : added).push(...changed.value);
    }
    const paired = Math.min(removed.length, added.length);
    for (let line = 0; line < paired; line++) {
      const inline = diffChars(protectEscapedNewlines(removed[line]), protectEscapedNewlines(added[line])).map(part => ({
        value: part.value,
        added: !!part.added,
        removed: !!part.removed,
      }));
      lines.push({ type: "removed", value: removed[line], inline }, { type: "added", value: added[line], inline });
    }
    for (let line = paired; line < removed.length; line++) lines.push({ type: "removed", value: removed[line] });
    for (let line = paired; line < added.length; line++) lines.push({ type: "added", value: added[line] });
  }
  return lines;
}

function hunks(lines: DiffLine[], context = 3): DisplayLine[] {
  const changed = lines.flatMap((line, index) => line.type === "context" ? [] : [index]);
  if (!changed.length) return [];
  const ranges: Array<{ start: number; end: number }> = [];
  for (const index of changed) {
    const start = Math.max(0, index - context);
    const end = Math.min(lines.length, index + context + 1);
    const last = ranges.at(-1);
    if (last && start <= last.end) last.end = end;
    else ranges.push({ start, end });
  }
  const result: DisplayLine[] = [];
  if (ranges[0].start) result.push({ type: "omitted", count: ranges[0].start });
  for (const [index, range] of ranges.entries()) {
    if (index) {
      const count = range.start - ranges[index - 1].end;
      if (count) result.push({ type: "omitted", count });
    }
    result.push(...lines.slice(range.start, range.end));
  }
  const trailing = lines.length - ranges.at(-1)!.end;
  if (trailing) result.push({ type: "omitted", count: trailing });
  return result;
}

export function BackupDiff({ before, after, palette, maxHeight = "55vh", unchangedLabel = "unchanged lines", noChangesLabel = "No changes" }: {
  before: string;
  after: string;
  palette: { fg: string; fgMuted: string; divider: string };
  maxHeight?: string;
  unchangedLabel?: string;
  noChangesLabel?: string;
}) {
  const rows = hunks(lineDiff(before, after));
  if (!rows.length) return <div style={{ padding: 12, color: palette.fgMuted }}>{noChangesLabel}</div>;
  let oldNumber = 1;
  let newNumber = 1;
  return <div style={{ maxHeight, overflow: "auto", border: `1px solid ${palette.divider}`, borderRadius: 6, font: "12px/1.5 ui-monospace, SFMono-Regular, Consolas, monospace" }}>
    {rows.map((line, index) => {
      if (line.type === "omitted") {
        oldNumber += line.count;
        newNumber += line.count;
        return <div key={`o${index}`} style={{ padding: "2px 8px", color: palette.fgMuted, textAlign: "center" }}>⋯ {line.count} {unchangedLabel} ⋯</div>;
      }
      const current = line.type === "removed" ? oldNumber++ : line.type === "added" ? newNumber++ : (oldNumber++, newNumber++);
      const background = line.type === "added" ? "rgba(34, 160, 70, .14)" : line.type === "removed" ? "rgba(210, 55, 50, .14)" : "transparent";
      const marker = line.type === "added" ? "+ " : line.type === "removed" ? "− " : "  ";
      const parts = line.inline?.filter(part => line.type === "added" ? !part.removed : !part.added);
      return <div key={`l${index}`} style={{ display: "grid", gridTemplateColumns: "4ch 2ch minmax(0, 1fr)", padding: "0 6px", whiteSpace: "pre", color: palette.fg, background }}>
        <span style={{ color: palette.fgMuted, textAlign: "right", userSelect: "none" }}>{current}</span>
        <span style={{ userSelect: "none" }}>{marker}</span>
        <span>{parts ? parts.map((part, partIndex) => <span key={partIndex} style={{ background: part.added ? "rgba(34, 160, 70, .32)" : part.removed ? "rgba(210, 55, 50, .32)" : undefined, fontWeight: part.added || part.removed ? 600 : undefined }}>{visualizeEscapedNewlines(part.value)}</span>) : visualizeEscapedNewlines(line.value)}</span>
      </div>;
    })}
  </div>;
}
