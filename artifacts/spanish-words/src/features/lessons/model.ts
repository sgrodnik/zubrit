import type { Word } from "./types";

const WORD_SEPARATOR_PATTERN = /(\t| — | - )/g;
const COMPLEXITY_SUFFIX_PATTERN = /(\t| — | - )[ ]*(\d+)\s*$/;

function splitWordLine(value: string): { parts: string[]; separators: string[] } {
  const parts: string[] = [];
  const separators: string[] = [];
  let start = 0;
  for (const match of value.matchAll(WORD_SEPARATOR_PATTERN)) {
    const separator = match[0];
    const index = match.index ?? 0;
    parts.push(value.slice(start, index));
    separators.push(separator);
    start = index + separator.length;
  }
  parts.push(value.slice(start));
  return { parts, separators };
}

function complexitySuffix(line: string): RegExpExecArray | null {
  const match = COMPLEXITY_SUFFIX_PATTERN.exec(line);
  if (!match) return null;
  const prefix = line.slice(0, match.index);
  const { parts } = splitWordLine(prefix);
  const singleCardMarker = parts.length === 2 && !parts[1].trim() && match[1] === "\t";
  return parts.length >= 2 || singleCardMarker ? match : null;
}

function withoutComplexitySuffix(line: string): string {
  const match = complexitySuffix(line);
  return match ? line.slice(0, match.index) : line;
}

export function setLineComplexity(text: string, lineId: number, complexity: number): string {
  const lines = text.split("\n");
  const index = lineId - 1;
  if (index < 0 || index >= lines.length) return text;
  const rawLine = lines[index];
  const lineEnding = rawLine.endsWith("\r") ? "\r" : "";
  const line = lineEnding ? rawLine.slice(0, -1) : rawLine;
  const content = withoutComplexitySuffix(line);
  const { parts } = splitWordLine(content);
  const isSingleCard = parts.length === 1 || (parts.length === 2 && !parts[1].trim());
  const baseContent = parts.length === 2 && !parts[1].trim() ? parts[0] : content;
  const separator = getLineSeparator(text, lineId);
  const suffix = complexity > 0 ? `${isSingleCard ? "\t\t" : separator}${complexity}` : "";
  lines[index] = `${baseContent}${suffix}${lineEnding}`;
  return lines.join("\n");
}

export function getLineSeparator(text: string, lineId: number): string {
  const rawLine = text.split("\n")[lineId - 1] ?? "";
  const line = withoutComplexitySuffix(rawLine.replace(/\r$/, ""));
  return splitWordLine(line).separators[0] ?? "\t";
}

export function setLineWords(text: string, lineId: number, first: string, second: string): string {
  const lines = text.split("\n");
  const index = lineId - 1;
  if (index < 0 || index >= lines.length) return text;
  const rawLine = lines[index];
  const lineEnding = rawLine.endsWith("\r") ? "\r" : "";
  const line = lineEnding ? rawLine.slice(0, -1) : rawLine;
  const complexityMatch = complexitySuffix(line);
  const complexity = complexityMatch ? line.slice(complexityMatch.index) : "";
  const content = complexity ? line.slice(0, complexityMatch!.index) : line;
  const { parts, separators } = splitWordLine(withoutComplexitySuffix(content));
  const isSingleCardMarker = Boolean(complexity && parts.length === 2 && !parts[1].trim());
  const separator = separators[0] ?? "\t";
  const trimmedFirst = first.trim();
  const trimmedSecond = second.trim();
  const secondField = trimmedSecond ? `${separator}${trimmedSecond}` : isSingleCardMarker ? "\t" : "";
  lines[index] = `${trimmedFirst}${secondField}${complexity}${lineEnding}`;
  return lines.join("\n");
}

export function isInverted(text: string): boolean {
  return /^\s*#i\s*$/m.test(text);
}

export function setInverted(text: string, inverted: boolean): string {
  const lines = text.split(/\r?\n/).filter(line => !/^\s*#i\s*$/.test(line));
  if (inverted) {
    const languageDirective = lines.findIndex(line => /^\s*#lang\b/i.test(line));
    lines.splice(languageDirective >= 0 ? languageDirective + 1 : 0, 0, "#i");
  }
  return lines.join("\n");
}

export function withoutLessonFlags(text: string): string {
  return text.split(/\r?\n/).filter(line => !/^\s*#/.test(line)).join("\n");
}

export function normalizeStudySeconds(value: unknown): Record<string, number> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([date, seconds]) =>
    /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(seconds) && (seconds as number) > 0
  )) as Record<string, number>;
}

export function parseWords(text: string): Word[] {
  const words: Word[] = [];
  let group = 0;
  let separatorPending = false;
  let joinNext = false;
  for (const [index, rawLine] of text.split("\n").entries()) {
    const line = rawLine.trim();
    if (!line) {
      if (words.length > 0) separatorPending = true;
      continue;
    }
    if (/^#br$/i.test(line)) {
      joinNext = words.length > 0;
      continue;
    }
    if (/^#/.test(line)) continue;
    const suffix = complexitySuffix(line);
    const complexity = suffix ? Number(suffix[2]) : 0;
    const content = withoutComplexitySuffix(line);
    const { parts, separators } = splitWordLine(content);
    const russian = parts[0]?.trim();
    const spanish = parts.length > 1
      ? parts.slice(2).reduce((answer, part, partIndex) => `${answer}${separators[partIndex + 1]}${part.trim()}`, parts[1].trim())
      : "";
    const singleSidedMarker = Boolean(suffix && parts.length === 2 && !parts[1].trim());
    if (!russian || (parts.length > 1 && !spanish && !singleSidedMarker)) continue;
    const singleSided = parts.length === 1 || singleSidedMarker;
    const joinWithPrevious = joinNext && words.length > 0;
    if (joinWithPrevious) group = words[words.length - 1].group;
    else if (separatorPending) group++;
    separatorPending = false;
    joinNext = false;
    words.push({ id: index + 1, russian, spanish, complexity, group, ...(singleSided ? { singleSided: true } : {}), ...(joinWithPrevious ? { joinWithPrevious: true } : {}) });
  }
  return words;
}

export function mergeLegacyTaps(text: string, taps: Record<string, number>): string {
  return parseWords(text).reduce((result, word) => {
    const score = taps[word.russian] ?? 0;
    return score > 0 && word.complexity === 0 ? setLineComplexity(result, word.id, score) : result;
  }, text);
}
