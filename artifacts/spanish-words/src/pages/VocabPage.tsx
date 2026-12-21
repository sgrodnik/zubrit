import { lazy, Suspense, useState, useCallback, useRef, useEffect, useLayoutEffect, useMemo } from "react";
import changelogMarkdown from "../../../../CHANGELOG.md?raw";
import type { Lesson, LessonState, Word } from "../features/lessons/types";
import { getLineSeparator, isInverted, normalizeStudySeconds, parseWords, setInverted, setLineComplexity, setLineWords } from "../features/lessons/model";
import { loadLessonState, saveLessonState } from "../features/lessons/localStorage";
import { BackupDiff } from "../features/lessons/BackupDiff";
import { BackupSummary } from "../features/lessons/BackupSummary";
import { useDeploymentInfo } from "../components/DeploymentStatus";
const FirebaseSyncPanel = lazy(() => import("../features/lessons/FirebaseSyncPanel").then(module => ({ default: module.FirebaseSyncPanel })));
import { GITHUB_BACKUP_REPOSITORY_KEY, GITHUB_BACKUP_SHA_KEY, GITHUB_BACKUP_TOKEN_KEY, listGitHubBackupRepositories, readGitHubBackup, readGitHubBackupCommitDate, type GitHubBackupRepository, writeGitHubBackup } from "../features/lessons/githubBackup";

const CHANGELOG_ENTRIES = changelogMarkdown.split("\n").flatMap(line => {
  const match = line.match(/^- \*\*(v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*))?)\*\* · \*\*(\d{4}-\d{2}-\d{2})\*\* — (.+)$/);
  return match ? [{ version: match[1], date: match[2], description: match[3] }] : [];
});

const SETTINGS_KEY = "spanish-vocab-settings-v2";
const COMPLEX_LESSON_ID = "__complex-words__";
const COMPLEX_STUDY_KEY = "spanish-vocab-complex-study-v1";
const COMPLEX_LAST_STUDIED_KEY = "spanish-vocab-complex-last-studied-v1";
const FIREBASE_SYNC_OPEN_KEY = "spanish-vocab-firebase-sync-open-v1";
const REVEAL_BUTTON_POSITION_KEY = "spanish-vocab-reveal-button-position-v1";
const DEFAULT_REVEAL_BUTTON_SIZE = 104;
const MIN_REVEAL_BUTTON_SIZE = 48;
const MAX_REVEAL_BUTTON_SIZE = 200;
const SCROLL_TO_TOP_DURATION_MS = 700;
const BACKUP_FORMAT = "spanish-words-backup";
const BACKUP_VERSION = 2;
const IDLE_TIMEOUT_MS = 10_000;
const MIN_STUDY_SESSION_MS = 10_000;
const MIN_VISIBLE_STUDY_SECONDS = 30;
const REVEAL_TRANSITION_MS = 180;

function backupDiffText(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return JSON.stringify(value ?? {}, null, 2);
  const { exportedAt: _exportedAt, ...data } = value as Record<string, unknown>;
  const lessons = Array.isArray(data.lessons) ? data.lessons.map((item: any) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    const { wordsText, wordLines, ...lesson } = item;
    const lines = Array.isArray(wordLines) && wordLines.every((line: unknown) => typeof line === "string")
      ? wordLines
      : typeof wordsText === "string" ? wordsText.split("\n") : [];
    return { ...lesson, wordLines: lines };
  }) : data.lessons;
  return JSON.stringify({ ...data, version: BACKUP_VERSION, lessons }, null, 2);
}

function cardContentSignature(text: string): string {
  return JSON.stringify(parseWords(text).map(({ russian, spanish, group, joinWithPrevious, singleSided }) => ({ russian, spanish, group, joinWithPrevious: !!joinWithPrevious, singleSided: !!singleSided })));
}

function mergeFirebaseBackups(localValue: unknown, remoteValue: unknown, baseValue: unknown = null): unknown {
  if (!localValue || typeof localValue !== "object" || !remoteValue || typeof remoteValue !== "object") return remoteValue;
  const local = localValue as any;
  const remote = remoteValue as any;
  const linesOf = (lesson: any): string[] => Array.isArray(lesson.wordLines) ? lesson.wordLines : typeof lesson.wordsText === "string" ? lesson.wordsText.split("\n") : [];
  const normalizeLesson = (lesson: any) => {
    const { wordsText: _wordsText, ...rest } = lesson;
    return { ...rest, syncUpdatedAt: lesson.syncUpdatedAt ?? lesson.updatedAt ?? 0, wordLines: linesOf(lesson) };
  };
  const identityOf = (lesson: any) => JSON.stringify({ name: String(lesson.name ?? "").trim().toLocaleLowerCase(), cards: cardContentSignature(linesOf(lesson).join("\n")) });
  const syncTime = (lesson: any) => lesson.syncUpdatedAt ?? lesson.updatedAt ?? 0;
  const mergeDates = (a: Record<string, number> = {}, b: Record<string, number> = {}) => Object.fromEntries(
    [...new Set([...Object.keys(a), ...Object.keys(b)])].map(date => [date, Math.max(a[date] ?? 0, b[date] ?? 0)]),
  );
  const localLessons = Array.isArray(local.lessons) ? local.lessons : [];
  const remoteLessons = Array.isArray(remote.lessons) ? remote.lessons : [];
  const remoteById = new Map(remoteLessons.map((lesson: any) => [lesson.id, lesson]));
  const baseLessons = Array.isArray((baseValue as any)?.lessons) ? (baseValue as any).lessons : [];
  const baseById = new Map(baseLessons.map((lesson: any) => [lesson.id, lesson]));
  const merged = new Map<string, any>();
  for (const remoteLesson of remoteLessons) merged.set(remoteLesson.id, normalizeLesson(remoteLesson));
  const conflicts: any[] = [];
  for (const localLesson of localLessons) {
    const remoteLesson = remoteById.get(localLesson.id) as any;
    if (!remoteLesson) { merged.set(localLesson.id, normalizeLesson(localLesson)); continue; }
    const contentDiffers = identityOf(localLesson) !== identityOf(remoteLesson);
    const localTime = syncTime(localLesson);
    const remoteTime = syncTime(remoteLesson);
    const winner = localTime > remoteTime ? localLesson : remoteLesson;
    const loser = winner === localLesson ? remoteLesson : localLesson;
    const combined = normalizeLesson(winner);
    combined.studySecondsByDate = mergeDates(localLesson.studySecondsByDate, remoteLesson.studySecondsByDate);
    combined.lastStudiedAt = Math.max(localLesson.lastStudiedAt ?? 0, remoteLesson.lastStudiedAt ?? 0) || undefined;
    combined.syncUpdatedAt = Math.max(localTime, remoteTime);
    const baseLesson = baseById.get(localLesson.id) as any;
    const hasTrueConcurrentEdit = contentDiffers && (baseLesson
      ? identityOf(localLesson) !== identityOf(baseLesson) && identityOf(remoteLesson) !== identityOf(baseLesson)
      : localTime === remoteTime);
    if (hasTrueConcurrentEdit) {
      const conflict = normalizeLesson(loser);
      conflict.id = `${localLesson.id}-conflict-${syncTime(loser)}`;
      conflict.name = `${loser.name} (conflict)`;
      if (!merged.has(conflict.id)) conflicts.push(conflict);
    }
    merged.set(localLesson.id, combined);
  }
  const candidates = [...merged.values(), ...conflicts];
  const staleConflictIds = new Set<string>();
  for (const lesson of candidates) {
    const match = String(lesson.id).match(/^(.*)-conflict-(\d+)$/);
    if (!match) continue;
    const original = merged.get(match[1]);
    if (original && syncTime(original) > Number(match[2]) && syncTime(lesson) <= Number(match[2])) staleConflictIds.add(lesson.id);
  }
  const bySignature = new Map<string, any>();
  const idAliases = new Map<string, string>();
  for (const lesson of candidates) {
    if (staleConflictIds.has(lesson.id)) continue;
    const signature = identityOf(lesson);
    const existing = bySignature.get(signature);
    if (!existing) { bySignature.set(signature, lesson); continue; }
    const winner = syncTime(lesson) > syncTime(existing) ? lesson : existing;
    winner.studySecondsByDate = mergeDates(existing.studySecondsByDate, lesson.studySecondsByDate);
    winner.createdAt = Math.min(existing.createdAt ?? Infinity, lesson.createdAt ?? Infinity);
    winner.updatedAt = Math.max(existing.updatedAt ?? 0, lesson.updatedAt ?? 0);
    winner.syncUpdatedAt = Math.max(syncTime(existing), syncTime(lesson));
    winner.lastStudiedAt = Math.max(existing.lastStudiedAt ?? 0, lesson.lastStudiedAt ?? 0) || undefined;
    bySignature.set(signature, winner);
    idAliases.set(winner === lesson ? existing.id : lesson.id, winner.id);
  }
  const lessons = [...bySignature.values()];
  const remoteActiveId = idAliases.get(remote.activeLessonId) ?? remote.activeLessonId;
  const localActiveId = idAliases.get(local.activeLessonId) ?? local.activeLessonId;
  const activeLessonId = lessons.some((lesson: any) => lesson.id === remoteActiveId) ? remoteActiveId : localActiveId;
  return {
    ...remote,
    version: BACKUP_VERSION,
    lessons,
    activeLessonId,
    complexStudySecondsByDate: mergeDates(local.complexStudySecondsByDate, remote.complexStudySecondsByDate),
    complexLastStudiedAt: Math.max(local.complexLastStudiedAt ?? 0, remote.complexLastStudiedAt ?? 0) || undefined,
  };
}

function studyDateKey(timestamp: number): string {
  const date = new Date(timestamp);
  if (date.getHours() < 4) date.setDate(date.getDate() - 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function splitStudyInterval(start: number, end: number): Array<{ date: string; milliseconds: number }> {
  const intervals: Array<{ date: string; milliseconds: number }> = [];
  let cursor = start;
  while (cursor < end) {
    const nextBoundary = new Date(cursor);
    nextBoundary.setHours(4, 0, 0, 0);
    if (nextBoundary.getTime() <= cursor) nextBoundary.setDate(nextBoundary.getDate() + 1);
    const segmentEnd = Math.min(end, nextBoundary.getTime());
    intervals.push({ date: studyDateKey(cursor), milliseconds: segmentEnd - cursor });
    cursor = segmentEnd;
  }
  return intervals;
}

function loadComplexStudySeconds(): Record<string, number> {
  try { return normalizeStudySeconds(JSON.parse(localStorage.getItem(COMPLEX_STUDY_KEY) ?? "{}")); }
  catch { return {}; }
}

function loadComplexLastStudiedAt(): number | undefined {
  try {
    const timestamp = JSON.parse(localStorage.getItem(COMPLEX_LAST_STUDIED_KEY) ?? "null");
    return Number.isFinite(timestamp) ? timestamp : undefined;
  } catch { return undefined; }
}

function wordIdentity(word: Word): string {
  return word.key ?? String(word.id);
}

function promptText(word: Word, inverted: boolean): string {
  if (word.singleSided) return word.russian || word.spanish;
  return inverted ? word.spanish : word.russian;
}

function answerText(word: Word, inverted: boolean): string {
  if (word.singleSided) return "";
  return inverted ? word.russian : word.spanish;
}

function isWordFullyRevealed(word: Word, revealed: Set<string>, inverted: boolean): boolean {
  const key = wordIdentity(word);
  if (word.singleSided) return revealed.has(answerRevealKey(key, 0));
  return answerLines(answerText(word, inverted)).every((line, lineIndex) =>
    !line.trim() || revealed.has(answerRevealKey(key, lineIndex))
  );
}

function answerLines(value: string): string[] {
  return value.split(/<br\s*\/?\s*>/i);
}

function answerRevealKey(wordKey: string, lineIndex: number): string {
  return `${wordKey}\u0000${lineIndex}`;
}

function partialRevealParts(text: string, revealedLetters: number): { visible: string; hidden: string } {
  const characters = Array.from(text);
  let letters = 0;
  let end = 0;
  for (let index = 0; index < characters.length; index++) {
    const character = characters[index];
    if (/\p{L}/u.test(character)) {
      if (letters >= revealedLetters) break;
      letters++;
      end = index + 1;
    } else if (letters < revealedLetters || (letters === revealedLetters && !/\s/u.test(character))) {
      end = index + 1;
    }
  }
  return { visible: characters.slice(0, end).join(""), hidden: characters.slice(end).join("") };
}

function revealTargetIsVisible(row: HTMLElement | null, line: HTMLElement | null): boolean {
  if (!row) return false;
  const viewportTop = 56;
  const viewportBottom = window.innerHeight - 16;
  const rowRect = row.getBoundingClientRect();
  if (rowRect.height <= viewportBottom - viewportTop) {
    return rowRect.top >= viewportTop && rowRect.bottom <= viewportBottom;
  }
  const lineRect = line?.getBoundingClientRect();
  return Boolean(lineRect && lineRect.top >= viewportTop && lineRect.bottom <= viewportBottom);
}

function formatTimerDuration(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainingSeconds = seconds % 60;
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, "0")}:${String(remainingSeconds).padStart(2, "0")}`;
  if (minutes > 0) return `${minutes}:${String(remainingSeconds).padStart(2, "0")}`;
  return String(remainingSeconds);
}

function formatStudyDate(dateKey: string, locale: string): string {
  const [year, month, day] = dateKey.split("-").map(Number);
  return new Date(year, month - 1, day, 12).toLocaleDateString(locale);
}

function formatStudyDateWithWeekday(dateKey: string, locale: string): string {
  const [year, month, day] = dateKey.split("-").map(Number);
  const date = new Date(year, month - 1, day, 12);
  const weekday = date.toLocaleDateString(locale, { weekday: "short" }).replace(/\.$/, "");
  const monthName = date.toLocaleDateString(locale, { month: "short" }).replace(/\.$/, "");
  return `${weekday} ${String(day).padStart(2, "0")} ${monthName}`;
}

function formatDateTime(timestamp: number, locale: string): string {
  return new Date(timestamp).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });
}

function daysBetweenDateKeys(earlier: string, later: string): number {
  const parse = (key: string) => key.split("-").map(Number);
  const [ey, em, ed] = parse(earlier);
  const [ly, lm, ld] = parse(later);
  return Math.max(0, Math.round((Date.UTC(ly, lm - 1, ld) - Date.UTC(ey, em - 1, ed)) / 86_400_000));
}

function formatRelativeStudyTime(timestamp: number, now: number, t: { justNow: string; minutesAgo: string; hoursAgo: string; yesterday: string; daysAgo: string }): string {
  const elapsedMinutes = Math.floor(Math.max(0, now - timestamp) / 60_000);
  if (elapsedMinutes < 1) return t.justNow;
  if (elapsedMinutes < 60) return `${elapsedMinutes} ${t.minutesAgo}`;
  const elapsedHours = Math.floor(elapsedMinutes / 60);
  if (elapsedHours < 24) return `${elapsedHours} ${t.hoursAgo}`;
  const elapsedDays = Math.floor(elapsedHours / 24);
  return elapsedDays === 1 ? t.yesterday : `${elapsedDays} ${t.daysAgo}`;
}

function formatRelativeGitHubTime(timestamp: number, now: number, t: { justNow: string; minutesAgo: string; hoursAgo: string; yesterday: string; daysAgo: string }, locale: string): string {
  const relative = formatRelativeStudyTime(timestamp, now, t);
  if (now - timestamp < 86_400_000) return relative;
  const time = new Date(timestamp).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  return `${relative}, ${time}`;
}

function lessonStudySummary(lesson: Lesson, today: string, now: number, t: { minutesShort: string; today: string; yesterday: string; daysAgo: string; justNow: string; minutesAgo: string; hoursAgo: string }): string {
  const entries = Object.entries(lesson.studySecondsByDate ?? {}).filter(([, seconds]) => seconds > MIN_VISIBLE_STUDY_SECONDS);
  const totalSeconds = entries.reduce((total, [, seconds]) => total + seconds, 0);
  if (entries.length === 0 && lesson.lastStudiedAt === undefined) return `0 ${t.minutesShort}`;
  const dates = entries.map(([date]) => date).sort();
  const lastDate = dates[dates.length - 1];
  const days = lastDate ? daysBetweenDateKeys(lastDate, today) : 0;
  const recency = lesson.lastStudiedAt !== undefined
    ? formatRelativeStudyTime(lesson.lastStudiedAt, now, t)
    : days === 0 ? t.today : days === 1 ? t.yesterday : `${days} ${t.daysAgo}`;
  return `${Math.round(totalSeconds / 60)} ${t.minutesShort} · ${recency}`;
}

function lessonIdFromPath(pathname = window.location.hash.slice(1) || "/"): string | null {
  const match = pathname.match(/^\/lesson\/([^/]+)\/?$/);
  if (!match) return null;
  try { return decodeURIComponent(match[1]); }
  catch { return null; }
}

function homePath(): string {
  return "/";
}

function lessonPath(id: string): string {
  return `/lesson/${encodeURIComponent(id)}`;
}

function navigateTo(path: string, replace = false): void {
  const basePath = import.meta.env.BASE_URL;
  const hash = path === "/" ? "" : `#${path}`;
  const oldURL = window.location.href;
  const newURL = new URL(`${basePath}${window.location.search}${hash}`, window.location.origin).href;
  window.history[replace ? "replaceState" : "pushState"](null, "", newURL);
  const event = typeof HashChangeEvent !== "undefined"
    ? new HashChangeEvent("hashchange", { oldURL, newURL })
    : new Event("hashchange");
  window.dispatchEvent(event);
}

function recentStudyDateKeys(today: string, count: number): string[] {
  const [year, month, day] = today.split("-").map(Number);
  const lastDate = new Date(year, month - 1, day, 12);
  return Array.from({ length: count }, (_, index) => {
    const date = new Date(lastDate);
    date.setDate(lastDate.getDate() - (count - index - 1));
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  });
}

function ActivityHistogram({ studySecondsByDate, today, label, minutesShort, color, mutedColor }: {
  studySecondsByDate: Record<string, number>;
  today: string;
  label: string;
  minutesShort: string;
  color: string;
  mutedColor: string;
}) {
  const containerRef = useRef<HTMLSpanElement>(null);
  const [dayCount, setDayCount] = useState(0);
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const updateCount = () => setDayCount(Math.max(1, Math.floor((container.clientWidth + 2) / 5)));
    updateCount();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", updateCount);
      return () => window.removeEventListener("resize", updateCount);
    }
    const observer = new ResizeObserver(updateCount);
    observer.observe(container);
    return () => observer.disconnect();
  }, []);
  const days = recentStudyDateKeys(today, dayCount);
  const secondsByDay = days.map(date => {
    const seconds = studySecondsByDate[date] ?? 0;
    return seconds > MIN_VISIBLE_STUDY_SECONDS ? seconds : 0;
  });
  const maxSeconds = Math.max(0, ...secondsByDay);
  return (
    <span ref={containerRef} role="img" aria-label={label} style={{ display: "flex", alignItems: "end", gap: 2, height: 24, width: "100%", marginTop: 2, overflow: "hidden" }}>
      {secondsByDay.map((seconds, index) => {
        const date = new Date(`${days[index]}T12:00:00`);
        const weekday = date.getDay();
        const isWeekend = weekday === 0 || weekday === 6;
        const isLastDayOfMonth = date.getDate() === new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
        return (
          <span key={days[index]} title={`${days[index]} · ${Math.round(seconds / 60)} ${minutesShort}`} style={{ position: "relative", flex: "0 0 3px", height: 24 }}>
            <span style={{ position: "absolute", top: `${isLastDayOfMonth ? 20 : 0}%`, right: 0, bottom: `${isWeekend ? 20 : 0}%`, left: 0, background: mutedColor, opacity: 0.15 }} />
            {seconds > 0 && <span style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: Math.max(3, Math.round((seconds / maxSeconds) * 22)), background: color, opacity: 0.5 }} />}
          </span>
        );
      })}
    </span>
  );
}

function DailyTotalsHistogram({ studySecondsByDate, lessonCreatedOnDates, today, label, minutesShort, lessonCreatedLabel, locale, color, mutedColor, dotColor, backgroundColor }: {
  studySecondsByDate: Record<string, number>;
  lessonCreatedOnDates: ReadonlySet<string>;
  today: string;
  label: string;
  minutesShort: string;
  lessonCreatedLabel: string;
  locale: string;
  color: string;
  mutedColor: string;
  dotColor: string;
  backgroundColor: string;
}) {
  const days = recentStudyDateKeys(today, 30);
  const [selectedDate, setSelectedDate] = useState(today);
  useEffect(() => setSelectedDate(today), [today]);
  const secondsByDay = days.map(date => studySecondsByDate[date] ?? 0);
  const maxSeconds = Math.max(0, ...secondsByDay);
  const selectedSeconds = studySecondsByDate[selectedDate] ?? 0;
  const selectedDateLabel = formatStudyDateWithWeekday(selectedDate, locale);

  return (
    <>
      <div role="group" aria-label={label} style={{ display: "flex", alignItems: "end", gap: 2, height: 52, width: "100%", marginTop: 7 }}>
        {days.map((date, index) => {
          const seconds = secondsByDay[index];
          const dateObject = new Date(`${date}T12:00:00`);
          const weekday = dateObject.getDay();
          const isWeekend = weekday === 0 || weekday === 6;
          const isLastDayOfMonth = dateObject.getDate() === new Date(dateObject.getFullYear(), dateObject.getMonth() + 1, 0).getDate();
          const isSelected = date === selectedDate;
          const hasCreatedLesson = lessonCreatedOnDates.has(date);
          const dateLabel = formatStudyDateWithWeekday(date, locale);
          const minutes = Math.round(seconds / 60);
          const accessibleLabel = `${dateLabel} · ${minutes} ${minutesShort}${hasCreatedLesson ? ` · ${lessonCreatedLabel}` : ""}`;
          return (
            <button key={date} type="button" aria-label={accessibleLabel} aria-pressed={isSelected}
              title={accessibleLabel} onClick={() => setSelectedDate(date)}
              style={{ position: "relative", flex: "1 1 0", minWidth: 0, height: 52, padding: 0, border: 0, borderRadius: 2, overflow: "hidden", background: "transparent", outline: isSelected ? `1px solid ${color}` : "none", cursor: "pointer" }}>
              <span aria-hidden="true" style={{ position: "absolute", top: `${isLastDayOfMonth ? 20 : 0}%`, right: 0, bottom: `${isWeekend ? 20 : 0}%`, left: 0, background: mutedColor, opacity: 0.15 }} />
              {seconds > MIN_VISIBLE_STUDY_SECONDS && <span aria-hidden="true" style={{ position: "absolute", right: 0, bottom: 0, left: 0, height: `${Math.max(6, (seconds / maxSeconds) * 46)}px`, background: color, opacity: isSelected ? 0.85 : 0.55 }} />}
              {hasCreatedLesson && <span aria-hidden="true" style={{ position: "absolute", zIndex: 1, top: "50%", left: "50%", width: 4, height: 4, borderRadius: "50%", background: dotColor, boxShadow: `0 0 0 1px ${backgroundColor}`, transform: "translate(-50%, -50%)" }} />}
            </button>
          );
        })}
      </div>
      <div aria-live="polite" style={{ marginTop: 6, minHeight: 18, color: color, fontSize: 12, fontVariantNumeric: "tabular-nums" }}>
        {selectedDateLabel} · {Math.round(selectedSeconds / 60)} {minutesShort}{lessonCreatedOnDates.has(selectedDate) && ` · ${lessonCreatedLabel}`}
      </div>
    </>
  );
}

function suggestedLessonName(previousName: string): string {
  const now = new Date();
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  return `${date} ${previousName}`;
}

const LANGUAGES = {
  ru: {
    settings: "Настройки",
    viewMode: "Режим просмотра",
    autoViewMode: "Авто по ширине экрана",
    tableView: "Таблица",
    chatView: "Чат",
    detailedSettings: "Подробные настройки",
    hideAll: "скрыть все",
    showAll: "показать все",
    wordListHint: "Список слов — пара на строку, разделитель Tab или « — »; сложность третьим полем через Tab. #br связывает соседние строки при рандоме, сохраняя порядок; #lang задаёт заголовки, #i меняет направление",
    theme: "Тема",
    themeDay: "День",
    themeNight: "Ночь",
    themeAuto: "Авто",
    soft: "мягкая",
    fontSize: "Размер шрифта",
    rowSpacing: "Интервал строк",
    width: "Ширина",
    randomOrder: "Случайный порядок",
    complexSort: "Порядок слов",
    sortOriginal: "Оригинал",
    sortEasy: "Сначала лёгкие",
    sortHard: "Сначала сложные",
    reverseTranslation: "Обратный перевод",
    complexityFilter: "Сложность ≥",
    russian: "Русский",
    complexity: "Сложность",
    spanish: "Испанский",
    resetThis: "Обнулить это",
    edit: "Редактировать",
    copyLine: "Скопировать в буфер",
    sure: "Точно?",
    yes: "да",
    no: "нет",
    resetAll: "Сбросить все",
    exportData: "Экспорт данных",
    importData: "Импорт данных",
    exportShort: "Экспорт",
    importShort: "Импорт",
    githubBackup: "GitHub",
    firebaseSync: "Синхронизация",
    firebaseEmail: "Почта",
    firebasePassword: "Пароль",
    firebaseSignIn: "Войти",
    firebaseCreate: "Создать аккаунт",
    firebaseGoogle: "Войти через Google",
    firebaseSignOut: "Выйти",
    firebaseSyncStatus: "Синхронизация включена",
    firebaseSyncHint: "Используй один аккаунт на всех устройствах; данные синхронизируются автоматически.",
    firebaseSyncError: "Ошибка синхронизации",
    firebaseSyncDetails: "Подробности",
    firebaseReceived: "Получено",
    firebaseSent: "Отправлено",
    firebaseMerged: "Копии сведены",
    firebaseMatched: "Сверено",
    firebaseConflict: "Конфликтов",
    firebaseNoChanges: "Изменений нет",
    firebaseLessonForms: ["урок", "урока", "уроков"] as [string, string, string],
    firebaseCardForms: ["карточка", "карточки", "карточек"] as [string, string, string],
    firebaseReplaceCloud: "Заменить облачную копию этими данными",
    firebaseReplaceConfirm: "Заменить облачную копию данными этого устройства? Другие устройства получат эту версию; их несинхронизированные изменения могут быть потеряны.",
    firebaseReplaced: "Облачная копия заменена",
    firebaseViewDiff: "Показать диф",
    firebaseOf: "из",
    firebaseUnchanged: "строк без изменений",
    githubToken: "Токен GitHub",
    githubTokenHint: "Токену нужны Contents: Read and write; выберите доступный репозиторий",
    githubTokenLink: "Создать токен",
    githubLoad: "Загрузить из GitHub",
    githubSave: "Сохранить в GitHub",
    githubTokenSaved: "Токен сохранён в этом браузере",
    githubClear: "Очистить всё",
    githubClearConfirm: "Удалить токен GitHub и сохранённый выбор репозитория из этого браузера?",
    githubLoadSuccess: "Данные загружены из GitHub",
    githubSaveSuccess: "Резервная копия сохранена в GitHub",
    githubFailure: "Ошибка GitHub: {message}",
    githubNoChanges: "Изменений нет",
    githubChecking: "Проверяю GitHub…",
    githubNoRemote: "Резервной копии в GitHub пока нет",
    githubNoRepository: "Не найден репозиторий с правом записи",
    githubChooseRepository: "Выберите репозиторий",
    githubRepoLabel: "Репозиторий",
    githubSummaryLocal: "Локально",
    githubSummaryTime: "Учебное время",
    githubSummaryLessons: "Уроки",
    githubSummaryRecords: "Записи",
    hoursShort: "ч",
    githubMatches: "Данные совпадают с GitHub",
    githubDiffers: "Локальные данные отличаются от GitHub",
    githubDiffPreview: "Локально → GitHub · красное — только локально, зелёное — только в GitHub",
    githubWritten: "Записано в GitHub",
    githubTokenMissing: "Сначала сохраните токен",
    githubDiffLoad: "Перед загрузкой из GitHub",
    githubDiffSave: "Перед сохранением в GitHub",
    githubApplyLoad: "Заменить локальные данные",
    githubApplySave: "Сохранить в GitHub",
    lessonDetails: "Детали урока",
    details: "Детали",
    deleteLesson: "Удалить",
    lessonName: "Название",
    created: "Создан",
    updated: "Изменён",
    date: "Дата",
    duration: "Время сегодня",
    sinceReveal: "С последнего раскрытия",
    noStudyTime: "Пока нет учтённого времени",
    minutesShort: "мин",
    save: "Сохранить",
    close: "Закрыть",
    ok: "ОК",
    today: "сегодня",
    yesterday: "вчера",
    daysAgo: "дн. назад",
    noActivity: "нет активности",
    justNow: "только что",
    minutesAgo: "мин. назад",
    hoursAgo: "ч назад",
    revealNextHint: "Пробел: открыть следующую строку ответа",
    revealNext: "Открыть следующую строку ответа",
    scrollToCard: "Прокрутить к карточке",
    isolateClosed: "Изолировать закрытые",
    unrevealed: "Не раскрыто",
    autoScroll: "Автоматическая прокрутка",
    previousLesson: "Предыдущий урок",
    home: "Главная",
    returnHome: "Вернуться на главную",
    nextLesson: "Следующий урок",
    showRevealButton: "Показывать плавающую кнопку",
    forcePortrait: "Форсировать портретный режим",
    portraitModeHint: "Зависит от поддержки браузера и режима установленного PWA.",
    portraitModeUnavailable: "Браузер не поддерживает блокировку ориентации в этом режиме.",
    revealButtonSize: "Размер кнопки (px)",
    scrollToTop: "Прокрутить наверх",
    restartReveals: "Закрыть все строки и начать заново",
    dragToMove: "Перетащите, чтобы переместить",
    lesson: "Уроки",
    complexLesson: "Сложные слова",
    size: "Объём",
    difficult: "сложных",
    total: "Общее",
    activity: "Активность",
    last30Days: "Последние 30 дней",
    lessonCreated: "создан урок",
    newLesson: "Новый урок",
    lessonNamePlaceholder: "Название урока",
    copyLesson: "Скопировать слова и сложность текущего урока",
    cancel: "Отмена",
    create: "Создать",
    deleteConfirm: "Удалить урок «{name}»?",
    unsupportedBackup: "Неподдерживаемый формат файла или нет уроков",
    invalidLessonData: "Некорректные данные урока №{index}",
    importConfirm: "Импорт заменит все текущие уроки и настройки. Продолжить?",
    importSuccess: "Данные импортированы",
    importFailure: "Не удалось импортировать файл: {message}",
    importFailureUnknown: "Не удалось импортировать файл",
  },
  en: {
    settings: "Settings",
    viewMode: "View mode",
    autoViewMode: "Auto by screen width",
    tableView: "Table",
    chatView: "Chat",
    detailedSettings: "Detailed settings",
    hideAll: "hide all",
    showAll: "show all",
    wordListHint: "Word list — one pair per line; complexity is an optional third Tab-separated field. #br keeps adjacent lines together and in order when randomized; #lang sets headers, #i reverses direction",
    theme: "Theme",
    themeDay: "Day",
    themeNight: "Night",
    themeAuto: "Auto",
    soft: "soft",
    fontSize: "Font size",
    rowSpacing: "Row spacing",
    width: "Width",
    randomOrder: "Random order",
    complexSort: "Word order",
    sortOriginal: "Original",
    sortEasy: "Easiest first",
    sortHard: "Hardest first",
    reverseTranslation: "Reverse translation",
    complexityFilter: "Complexity ≥",
    russian: "Russian",
    complexity: "Complexity",
    spanish: "Spanish",
    resetThis: "Reset this",
    edit: "Edit",
    copyLine: "Copy to clipboard",
    sure: "Are you sure?",
    yes: "yes",
    no: "no",
    resetAll: "Reset all",
    exportData: "Export data",
    importData: "Import data",
    exportShort: "Export",
    importShort: "Import",
    githubBackup: "GitHub",
    firebaseSync: "Sync",
    firebaseEmail: "Email",
    firebasePassword: "Password",
    firebaseSignIn: "Sign in",
    firebaseCreate: "Create account",
    firebaseGoogle: "Continue with Google",
    firebaseSignOut: "Sign out",
    firebaseSyncStatus: "Sync is on",
    firebaseSyncHint: "Use the same account on each device; data syncs automatically.",
    firebaseSyncError: "Sync error",
    firebaseSyncDetails: "Details",
    firebaseReceived: "Received",
    firebaseSent: "Sent",
    firebaseMerged: "Copies consolidated",
    firebaseMatched: "Matched",
    firebaseConflict: "Conflicts",
    firebaseNoChanges: "No changes",
    firebaseLessonForms: ["lesson", "lessons", "lessons"] as [string, string, string],
    firebaseCardForms: ["card", "cards", "cards"] as [string, string, string],
    firebaseReplaceCloud: "Replace cloud copy with this data",
    firebaseReplaceConfirm: "Replace the cloud copy with this device's data? Other devices will receive this version; their unsynced changes may be lost.",
    firebaseReplaced: "Cloud copy replaced",
    firebaseViewDiff: "Show diff",
    firebaseOf: "of",
    firebaseUnchanged: "unchanged lines",
    githubToken: "GitHub token",
    githubTokenHint: "Grant Contents: Read and write, then select an accessible repository",
    githubTokenLink: "Create token",
    githubLoad: "Load from GitHub",
    githubSave: "Save to GitHub",
    githubTokenSaved: "Token saved in this browser",
    githubClear: "Clear all",
    githubClearConfirm: "Remove the GitHub token and saved repository selection from this browser?",
    githubLoadSuccess: "Loaded backup from GitHub",
    githubSaveSuccess: "Backup saved to GitHub",
    githubFailure: "GitHub error: {message}",
    githubNoChanges: "No changes",
    githubChecking: "Checking GitHub…",
    githubNoRemote: "No backup in GitHub yet",
    githubNoRepository: "No repository with write access found",
    githubChooseRepository: "Choose a repository",
    githubRepoLabel: "Repository",
    githubSummaryLocal: "Local",
    githubSummaryTime: "Study time",
    githubSummaryLessons: "Lessons",
    githubSummaryRecords: "Entries",
    hoursShort: "h",
    githubMatches: "Data matches GitHub",
    githubDiffers: "Local data differs from GitHub",
    githubDiffPreview: "Local → GitHub · red is local-only, green is GitHub-only",
    githubWritten: "Written to GitHub",
    githubTokenMissing: "Save the token first",
    githubDiffLoad: "Before loading from GitHub",
    githubDiffSave: "Before saving to GitHub",
    githubApplyLoad: "Replace local data",
    githubApplySave: "Save to GitHub",
    lessonDetails: "Lesson details",
    details: "Details",
    deleteLesson: "Delete",
    lessonName: "Name",
    created: "Created",
    updated: "Edited",
    date: "Date",
    duration: "Time today",
    sinceReveal: "Since last reveal",
    noStudyTime: "No study time recorded yet",
    minutesShort: "min",
    save: "Save",
    close: "Close",
    ok: "OK",
    today: "today",
    yesterday: "yesterday",
    daysAgo: "d ago",
    noActivity: "no activity",
    justNow: "just now",
    minutesAgo: "min ago",
    hoursAgo: "h ago",
    revealNextHint: "Space: reveal the next answer line",
    revealNext: "Reveal the next answer line",
    scrollToCard: "Scroll to card",
    isolateClosed: "Isolate closed",
    unrevealed: "Unrevealed",
    autoScroll: "Automatic scrolling",
    previousLesson: "Previous lesson",
    home: "Home",
    returnHome: "Back to home",
    nextLesson: "Next lesson",
    showRevealButton: "Show floating button",
    forcePortrait: "Force portrait orientation",
    portraitModeHint: "Depends on browser support and installed PWA mode.",
    portraitModeUnavailable: "This browser cannot lock orientation in the current mode.",
    revealButtonSize: "Button size (px)",
    scrollToTop: "Scroll to top",
    restartReveals: "Hide all answers and start again",
    dragToMove: "Drag to move",
    lesson: "Lessons",
    complexLesson: "Difficult words",
    size: "Size",
    difficult: "difficult",
    total: "Total",
    activity: "Activity",
    last30Days: "Last 30 days",
    lessonCreated: "lesson created",
    newLesson: "New lesson",
    lessonNamePlaceholder: "Lesson name",
    copyLesson: "Copy words and complexity from the current lesson",
    cancel: "Cancel",
    create: "Create",
    deleteConfirm: "Delete lesson “{name}”?",
    unsupportedBackup: "Unsupported file format or no lessons found",
    invalidLessonData: "Invalid data for lesson #{index}",
    importConfirm: "Importing will replace all current lessons and settings. Continue?",
    importSuccess: "Data imported",
    importFailure: "Could not import file: {message}",
    importFailureUnknown: "Could not import file",
  }
};

const getLang = () => (typeof navigator !== "undefined" && navigator.language.startsWith("ru")) ? "ru" : "en";

type Theme = "day" | "night" | "auto";
type ComplexSort = "original" | "easy" | "hard";
type ViewMode = "auto" | "table" | "chat";
interface Settings { viewModePreference: ViewMode; fontSize: number; rowSpacing: number; complexRandomize: boolean; complexSort: ComplexSort; theme: Theme; soft: boolean; maxWidth: number; autoScroll: boolean; showRevealButton: boolean; forcePortrait: boolean; revealButtonSize: number; }

function normalizeSettings(value: any): Settings {
  const p = value && typeof value === "object" ? value : {};
  const raw = p.theme;
  const theme: Theme = raw === "day" || raw === "night" || raw === "auto" ? raw : "auto";
  return {
    viewModePreference: p.viewModePreference === "chat" || p.viewModePreference === "table" ? p.viewModePreference : "auto",
    fontSize: Number.isFinite(p.fontSize) ? p.fontSize : 14,
    rowSpacing: Number.isFinite(p.rowSpacing) ? p.rowSpacing : 8,
    complexRandomize: typeof p.complexRandomize === "boolean" ? p.complexRandomize : false,
    complexSort: p.complexSort === "easy" || p.complexSort === "hard" ? p.complexSort : "original",
    theme,
    soft: typeof p.soft === "boolean" ? p.soft : true,
    maxWidth: Number.isFinite(p.maxWidth) ? p.maxWidth : 680,
    autoScroll: typeof p.autoScroll === "boolean" ? p.autoScroll : true,
    showRevealButton: typeof p.showRevealButton === "boolean" ? p.showRevealButton : true,
    forcePortrait: typeof p.forcePortrait === "boolean" ? p.forcePortrait : false,
    revealButtonSize: Number.isFinite(p.revealButtonSize) ? Math.round(Math.min(MAX_REVEAL_BUTTON_SIZE, Math.max(MIN_REVEAL_BUTTON_SIZE, p.revealButtonSize))) : DEFAULT_REVEAL_BUTTON_SIZE,
  };
}

function loadSettings(): Settings {
  try { return normalizeSettings(JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}")); }
  catch { return normalizeSettings(null); }
}
function saveSettings(s: Settings) { localStorage.setItem(SETTINGS_KEY, JSON.stringify(s)); }

type OrientationLockApi = { lock?: (orientation: "portrait") => Promise<void>; unlock?: () => void };

function requestPortraitOrientation(): Promise<void> {
  const orientation = (typeof window !== "undefined" ? window.screen.orientation : undefined) as OrientationLockApi | undefined;
  if (!orientation || typeof orientation.lock !== "function") return Promise.reject(new Error("unsupported"));
  return orientation.lock("portrait");
}

function releaseOrientationLock() {
  const orientation = (typeof window !== "undefined" ? window.screen.orientation : undefined) as OrientationLockApi | undefined;
  if (orientation && typeof orientation.unlock === "function") orientation.unlock();
}

function shuffle<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function shuffleGroupsAndWords(words: Word[]): Word[] {
  const groups = new Map<number, Word[]>();
  for (const word of words) {
    const group = groups.get(word.group) ?? [];
    group.push(word);
    groups.set(word.group, group);
  }
  return shuffle([...groups.values()]).flatMap(group => {
    const units: Word[][] = [];
    for (const word of group) {
      const previousUnit = units[units.length - 1];
      if (word.joinWithPrevious && previousUnit) previousUnit.push(word);
      else units.push([word]);
    }
    return shuffle(units).flat();
  });
}

// ── Theme colours ─────────────────────────────────────────────────────────────
interface Palette {
  bg: string; fg: string; fgMuted: string; fgVeryMuted: string;
  divider: string; placeholder: string;
  menuBg: string; menuBorder: string;
  settingsBg: string; warningBg: string; warningBorder: string;
  counterColor: (n: number) => string;
}

const LIGHT: Palette = {
  bg: "#fff", fg: "#000", fgMuted: "#555", fgVeryMuted: "#bbb",
  divider: "#f2f2f2", placeholder: "#e0e0e0",
  menuBg: "#fff", menuBorder: "#000",
  settingsBg: "#fff", warningBg: "#fffbe6", warningBorder: "#e08000",
  counterColor: (n) => n === 0 ? "#e8e8e8" : n <= 2 ? "#b8b8b8" : n === 3 ? "#000" : "#c0392b",
};

const DARK: Palette = {
  bg: "#111", fg: "#ddd", fgMuted: "#888", fgVeryMuted: "#444",
  divider: "#1e1e1e", placeholder: "#333",
  menuBg: "#1c1c1c", menuBorder: "#555",
  settingsBg: "#1c1c1c", warningBg: "#2a2000", warningBorder: "#a06000",
  counterColor: (n) => n === 0 ? "#2a2a2a" : n <= 2 ? "#555" : n === 3 ? "#ddd" : "#e05040",
};

function softenPalette(base: Palette, dark: boolean): Palette {
  return dark ? {
    ...base,
    bg: "#1e1a14", fg: "#988e7a", fgMuted: "#635c50", fgVeryMuted: "#38332a",
    divider: "#272218", placeholder: "#312c22",
    menuBg: "#1e1a14", menuBorder: "#504840",
    settingsBg: "#1e1a14", warningBg: "#25200e", warningBorder: "#706030",
    counterColor: (n) => n === 0 ? "#312c22" : n <= 2 ? "#504840" : n === 3 ? "#988e7a" : "#b84832",
  } : {
    ...base,
    bg: "#ede5d4", fg: "#443e38", fgMuted: "#8a7e70", fgVeryMuted: "#bdb4a8",
    divider: "#dfd6c4", placeholder: "#cbc0b0",
    menuBg: "#ede5d4", menuBorder: "#908070",
    settingsBg: "#ede5d4", warningBg: "#f8eecc", warningBorder: "#a07820",
    counterColor: (n) => n === 0 ? "#cbc0b0" : n <= 2 ? "#9c9080" : n === 3 ? "#443e38" : "#a02820",
  };
}

// ── Numbered textarea ─────────────────────────────────────────────────────────
function NumberedTextarea({ value, onChange, onBlur, onReveal, sourceRevealed, p, maxHeight }: {
  value: string; onChange: (v: string) => void; onBlur: (v: string) => void; onReveal: () => void; sourceRevealed: boolean; p: Palette; maxHeight?: number;
}) {
  const taRef = useRef<HTMLTextAreaElement>(null);
  const numRef = useRef<HTMLDivElement>(null);
  const lines = value.split("\n").length;
  const syncScroll = () => {
    if (taRef.current && numRef.current) numRef.current.scrollTop = taRef.current.scrollTop;
  };
  return (
    <div style={{ display: "flex", border: `1px solid ${p.fgVeryMuted}`, fontFamily: "monospace", fontSize: 12, lineHeight: "1.5", background: p.bg, maxHeight: maxHeight ?? undefined, overflow: "hidden" }}>
      <div ref={numRef} className="source-blur-transition" style={{ padding: "4px 6px", color: p.fgVeryMuted, textAlign: "right", userSelect: "none", overflow: "hidden", minWidth: 28, background: p.divider, borderRight: `1px solid ${p.divider}`, whiteSpace: "pre", filter: sourceRevealed ? undefined : "blur(5px)" }}>
        {Array.from({ length: lines }, (_, i) => i + 1).join("\n")}
      </div>
      <textarea
        ref={taRef}
        className="source-blur-transition"
        data-testid="input-words"
        value={value}
        onChange={e => onChange(e.target.value)}
        onFocus={onReveal}
        onBlur={e => onBlur(e.target.value)}
        onScroll={syncScroll}
        style={{ flex: 1, padding: "4px 6px", fontSize: 12, fontFamily: "monospace", lineHeight: "1.5", border: "none", outline: "none", resize: "none", boxSizing: "border-box", background: p.bg, color: p.fg, height: maxHeight ?? "auto", overflowY: "auto", filter: sourceRevealed ? undefined : "blur(5px)" }}
      />
    </div>
  );
}

function LessonCard({ lesson, rank, today, now, t, p, onClick, padding = "10px 0" }: {
  lesson: Lesson; rank: number; today: string; now: number; t: typeof LANGUAGES.ru; p: Palette; onClick: () => void; padding?: string;
}) {
  const lessonWords = parseWords(lesson.wordsText);
  const complexCount = lessonWords.filter(word => word.complexity > 0).length;
  const studyEntries = Object.entries(lesson.studySecondsByDate ?? {}).filter(([, seconds]) => seconds > MIN_VISIBLE_STUDY_SECONDS);
  const totalMinutes = Math.round(studyEntries.reduce((sum, [, seconds]) => sum + seconds, 0) / 60);
  const lastDate = studyEntries.map(([date]) => date).sort().at(-1);
  const lastDayMinutes = lastDate ? Math.round((lesson.studySecondsByDate?.[lastDate] ?? 0) / 60) : 0;
  const recency = lesson.lastStudiedAt !== undefined
    ? formatRelativeStudyTime(lesson.lastStudiedAt, now, t)
    : lastDate
      ? (() => { const days = daysBetweenDateKeys(lastDate, today); return days === 0 ? t.today : days === 1 ? t.yesterday : `${days} ${t.daysAgo}`; })()
      : "";

  return (
    <button type="button" onClick={onClick} aria-label={`${lesson.name}. ${t.size} ${lessonWords.length} (${complexCount})`}
      style={{ display: "block", width: "100%", textAlign: "left", padding, color: p.fg, background: "none", border: "none", cursor: "pointer" }}>
      <span style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 12, fontSize: 14 }}>
        <span style={{ minWidth: 0, flex: "1 1 auto", lineHeight: 1.2, marginBottom: "-1.2em", position: "relative", zIndex: 1, overflowWrap: "anywhere" }}>{rank}. {lesson.name}</span>
        <span style={{ color: p.fgMuted, fontSize: 12, whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
          {t.size} {lessonWords.length} ({complexCount}) · {t.total} {totalMinutes} {t.minutesShort}
          {recency && <> · {lastDayMinutes} {t.minutesShort} {recency}</>}
        </span>
      </span>
      <ActivityHistogram studySecondsByDate={lesson.studySecondsByDate ?? {}} today={today} label={t.activity} minutesShort={t.minutesShort} color={p.fgMuted} mutedColor={p.fgVeryMuted} />
    </button>
  );
}

// ── Counter cell ──────────────────────────────────────────────────────────────
function CounterCell({ rk, count, onInc, onDec, onReset, onResetAll, onEdit, editText, editSeparator, rowPadding, fontSize, p, touchTarget = false }: {
  rk: string; count: number;
  onInc: (k: string) => void; onDec: (k: string) => void;
  onReset: (k: string) => void; onResetAll: () => void;
  onEdit: (k: string, line: string, separator: string) => boolean;
  editText: string; editSeparator: string;
  rowPadding: number; fontSize: number; p: Palette; touchTarget?: boolean;
}) {
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [menuPosition, setMenuPosition] = useState<{ left: number; top: number } | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);
  const [editDraft, setEditDraft] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wasLong = useRef(false);

  const onPointerDown = (e: React.PointerEvent) => {
    wasLong.current = false;
    timer.current = setTimeout(() => { wasLong.current = true; setMenu({ x: e.clientX, y: e.clientY }); }, 500);
  };
  const onPointerUp = () => { if (timer.current) clearTimeout(timer.current); };
  const onClick = () => { if (!wasLong.current) onInc(rk); };
  const close = () => { setMenu(null); setMenuPosition(null); setConfirmAll(false); setEditDraft(null); };
  const copyLine = async () => {
    try {
      await navigator.clipboard.writeText(editText);
      close();
    } catch {
      const area = document.createElement("textarea");
      area.value = editText;
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      const copied = document.execCommand("copy");
      area.remove();
      if (copied) close();
    }
  };
  const editing = editDraft !== null;

  useLayoutEffect(() => {
    if (!menu) return;
    const updatePosition = () => {
      if (!menuRef.current) return;
      const rect = menuRef.current.getBoundingClientRect();
      const gutter = 8;
      setMenuPosition({
        left: Math.max(gutter, Math.min(menu.x, window.innerWidth - rect.width - gutter)),
        top: Math.max(gutter, Math.min(menu.y, window.innerHeight - rect.height - gutter)),
      });
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    return () => window.removeEventListener("resize", updatePosition);
  }, [menu, confirmAll, editing]);

  const t = LANGUAGES[getLang()];
  const mi: React.CSSProperties = { display: "block", width: "100%", textAlign: "left", padding: "12px 20px", background: "none", border: "none", cursor: "pointer", fontSize: 16, color: p.fg };

  return (
    <>
      <button
        aria-label={`${t.complexity} ${rk}: ${count}`}
        data-testid={`counter-${rk}`}
        onPointerDown={onPointerDown} onPointerUp={onPointerUp} onPointerCancel={onPointerUp} onClick={onClick}
        style={{ color: count === 0 && touchTarget ? p.fgVeryMuted : p.counterColor(count), opacity: count === 0 && touchTarget ? 0.3 : 1, fontVariantNumeric: "tabular-nums", background: "none", border: "none", cursor: "pointer", padding: `${rowPadding}px 8px`, fontSize, lineHeight: 1, display: "block", width: "100%", minWidth: touchTarget ? 44 : undefined, textAlign: "center", userSelect: "none", WebkitUserSelect: "none" }}
      >
        {count > 0 ? count : touchTarget ? "0" : ""}
      </button>
      {menu && (
        <>
          <div style={{ position: "fixed", inset: 0, zIndex: 40 }} onClick={close} />
          <div ref={menuRef} style={{ position: "fixed", zIndex: 50, background: p.menuBg, border: `1px solid ${p.menuBorder}`, left: menuPosition?.left ?? menu.x, top: menuPosition?.top ?? menu.y, fontSize: 13, minWidth: 150, width: editing ? "min(320px, calc(100vw - 16px))" : undefined, maxWidth: "calc(100vw - 16px)", maxHeight: "calc(100vh - 16px)", overflowY: "auto", color: p.fg }}>
            {editDraft !== null ? <form onSubmit={event => {
              event.preventDefault();
              const line = editDraft.trim();
              if (line && onEdit(rk, line, editSeparator)) close();
            }} style={{ padding: 12, display: "flex", flexDirection: "column", gap: 10 }}>
              <textarea autoFocus rows={3} required value={editDraft} onChange={event => setEditDraft(event.target.value)}
                style={{ boxSizing: "border-box", width: "100%", padding: 8, resize: "vertical", color: p.fg, background: p.bg, border: `1px solid ${p.fgVeryMuted}`, font: "inherit" }} />
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                <button type="button" onClick={close} style={{ ...mi, width: "auto", padding: "8px 12px" }}>{t.cancel}</button>
                <button type="submit" style={{ ...mi, width: "auto", padding: "8px 12px" }}>{t.ok}</button>
              </div>
            </form> : <>
              <button onClick={() => setEditDraft(editText)} style={mi}>{t.edit}</button>
              <button onClick={() => { void copyLine(); }} style={mi}>{t.copyLine}</button>
              <div style={{ borderTop: `1px solid ${p.divider}` }} />
              <button onClick={() => { onDec(rk); close(); }} style={mi}>−1</button>
              <button onClick={() => { onReset(rk); close(); }} style={mi}>{t.resetThis}</button>
              <div style={{ borderTop: `1px solid ${p.divider}` }} />
              {confirmAll
                ? <div style={{ padding: "6px 16px", display: "flex", gap: 8, alignItems: "center" }}>
                    <span style={{ color: p.fgMuted }}>{t.sure}</span>
                    <button onClick={() => { onResetAll(); close(); }} style={{ ...mi, padding: 0, color: "#c0392b" }}>{t.yes}</button>
                    <button onClick={() => setConfirmAll(false)} style={{ ...mi, padding: 0 }}>{t.no}</button>
                  </div>
                : <button onClick={() => setConfirmAll(true)} style={{ ...mi, color: "#c0392b" }}>{t.resetAll}</button>
              }
            </>}
          </div>
        </>
      )}
    </>
  );
}

// ── Main ──────────────────────────────────────────────────────────────────────
export default function VocabPage() {
  const deploymentInfo = useDeploymentInfo();
  const requestedLessonId = lessonIdFromPath();
  const [lessonState, setLessonState] = useState<LessonState>(() => {
    const state = loadLessonState();
    if (requestedLessonId && requestedLessonId !== COMPLEX_LESSON_ID && state.lessons.some(lesson => lesson.id === requestedLessonId)) state.activeId = requestedLessonId;
    return state;
  });
  const requestedLessonExists = requestedLessonId === COMPLEX_LESSON_ID || Boolean(requestedLessonId && lessonState.lessons.some(lesson => lesson.id === requestedLessonId));
  const [isComplexLesson, setIsComplexLesson] = useState(requestedLessonId === COMPLEX_LESSON_ID);
  const [showHome, setShowHome] = useState(() => !requestedLessonExists);
  const lessonStateRef = useRef(lessonState);
  lessonStateRef.current = lessonState;
  const showHomeRef = useRef(showHome);
  showHomeRef.current = showHome;
  const activeLesson = lessonState.lessons.find(lesson => lesson.id === lessonState.activeId) ?? lessonState.lessons[0];
  const [complexStudySecondsByDate, setComplexStudySecondsByDate] = useState<Record<string, number>>(loadComplexStudySeconds);
  const [complexLastStudiedAt, setComplexLastStudiedAt] = useState<number | undefined>(loadComplexLastStudiedAt);
  const t = LANGUAGES[getLang()];
  const changePortraitPreference = (enabled: boolean) => {
    setSettings(current => ({ ...current, forcePortrait: enabled }));
    if (!enabled) {
      releaseOrientationLock();
      setPortraitModeStatus("");
      return;
    }
    void requestPortraitOrientation().then(() => setPortraitModeStatus("")).catch(() => setPortraitModeStatus(t.portraitModeUnavailable));
  };
  const wordsText = activeLesson.wordsText;
  const inverted = isInverted(wordsText);
  const lessonWordsSignature = lessonState.lessons.map(lesson => `${lesson.id}\u0000${lesson.wordsText}`).join("\u0001");
  const words = useMemo(() => {
    if (!isComplexLesson) return parseWords(wordsText);
    let nextId = 0;
    let groupOffset = 0;
    return [...lessonState.lessons].sort((a, b) => b.createdAt - a.createdAt).flatMap(lesson => {
      const sourceWords = parseWords(lesson.wordsText);
      const swapDirection = isInverted(lesson.wordsText) !== inverted;
      const mapped = sourceWords.map(word => ({
        ...word,
        id: ++nextId,
        russian: swapDirection ? word.spanish : word.russian,
        spanish: swapDirection ? word.russian : word.spanish,
        group: word.group + groupOffset,
        key: `${lesson.id}:${word.id}`,
        sourceLessonId: lesson.id,
        sourceLineId: word.id,
      }));
      groupOffset += Math.max(0, ...sourceWords.map(word => word.group)) + 1;
      return mapped;
    });
  }, [isComplexLesson, wordsText, inverted, lessonWordsSignature]);
  const [settings, setSettings] = useState<Settings>(loadSettings);
  const [portraitModeStatus, setPortraitModeStatus] = useState("");
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const [revealButtonSizeDraft, setRevealButtonSizeDraft] = useState(String(settings.revealButtonSize));
  const revealButtonSize = Math.min(MAX_REVEAL_BUTTON_SIZE, Math.max(MIN_REVEAL_BUTTON_SIZE, settings.revealButtonSize));
  const [createLessonOpen, setCreateLessonOpen] = useState(false);
  const [lessonDetailsOpen, setLessonDetailsOpen] = useState(false);
  const [changelogOpen, setChangelogOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [githubSyncOpen, setGithubSyncOpen] = useState(false);
  const [firebaseSyncOpen, setFirebaseSyncOpen] = useState(() => sessionStorage.getItem(FIREBASE_SYNC_OPEN_KEY) === "1");
  const [githubPendingDiff, setGithubPendingDiff] = useState<null | { action: "load" | "save"; backup: unknown; sha: string | null; repository: GitHubBackupRepository }>(null);
  const [githubTokenDraft, setGithubTokenDraft] = useState(() => localStorage.getItem(GITHUB_BACKUP_TOKEN_KEY) ?? "");
  const [githubSyncBusy, setGithubSyncBusy] = useState(false);
  const [githubSyncStatus, setGithubSyncStatus] = useState("");
  const [githubStatusRefresh, setGithubStatusRefresh] = useState(0);
  const [githubStatus, setGithubStatus] = useState<{ kind: "checking" | "missing-token" | "missing-repository" | "choose-repository" | "missing-backup" | "same" | "different" | "error"; date?: string; message?: string; remoteBackup?: unknown; repository?: GitHubBackupRepository }>({ kind: "checking" });
  const [githubRepositoryOptions, setGithubRepositoryOptions] = useState<GitHubBackupRepository[]>([]);
  const [githubRepository, setGithubRepository] = useState<GitHubBackupRepository | null>(null);
  const [sourceRevealed, setSourceRevealed] = useState(false);
  const [clockNow, setClockNow] = useState(() => Date.now());
  const [timerNow, setTimerNow] = useState(() => Date.now());
  const [lastRevealAt, setLastRevealAt] = useState<number | null>(null);
  const shufflePositionsRef = useRef<Map<string, number> | null>(null);
  const lastAutoRevealedKeyRef = useRef<string | null>(null);
  const [copyLesson, setCopyLesson] = useState(false);
  const [newLessonName, setNewLessonName] = useState("");
  const importInputRef = useRef<HTMLInputElement>(null);
  const studyRemaindersRef = useRef<Record<string, number>>({});
  const studySessionRef = useRef<{ lessonId: string; activeMilliseconds: number } | null>(null);
  const activityRef = useRef({
    lessonId: lessonState.activeId,
    lastActivityAt: 0,
    accountedUntil: Date.now(),
    visible: typeof document === "undefined" || document.visibilityState === "visible",
  });
  const randomize = isComplexLesson ? settings.complexRandomize : activeLesson.randomize;
  const randomOrderContext = isComplexLesson ? COMPLEX_LESSON_ID : activeLesson.id;
  const [shuffledWords, setShuffledWords] = useState<Word[]>(() =>
    randomize ? shuffleGroupsAndWords(words) : []
  );
  const [revealed, setRevealed] = useState<Set<string>>(new Set());
  const [partialReveals, setPartialReveals] = useState<Map<string, number>>(new Map());
  const [allRevealed, setAllRevealed] = useState(false);
  const [nextRevealTargetVisible, setNextRevealTargetVisible] = useState(false);
  const [scrollingRevealToken, setScrollingRevealToken] = useState<string | null>(null);
  const [excludeRevealed, setExcludeRevealed] = useState(false);
  const [excludeRevealedSnapshot, setExcludeRevealedSnapshot] = useState<Set<string>>(new Set());
  const [revealButtonPosition, setRevealButtonPosition] = useState<{ left: number; top: number } | null>(() => {
    try {
      const position = JSON.parse(localStorage.getItem(REVEAL_BUTTON_POSITION_KEY) ?? "null");
      return Number.isFinite(position?.left) && Number.isFinite(position?.top) ? position : null;
    } catch { return null; }
  });
  const revealButtonDragRef = useRef<{ pointerId: number; startX: number; startY: number; left: number; top: number; moved: boolean } | null>(null);
  const suppressRevealButtonClickRef = useRef(false);
  const revealScrollFrameRef = useRef<number | null>(null);
  const revealScrollTargetRef = useRef<number | null>(null);
  const revealScrollCancelRef = useRef<(() => void) | null>(null);
  const revealScrollInterruptedRef = useRef(false);
  const revealControlActionRef = useRef<() => void>(() => {});
  const scrollYRef = useRef(typeof window === "undefined" ? 0 : window.scrollY);
  const [isAtTop, setIsAtTop] = useState(() => typeof window === "undefined" || window.scrollY <= 1);

  const accrueStudyTime = useCallback((now: number) => {
    const tracker = activityRef.current;
    const lessonId = tracker.lessonId;
    const additions: Record<string, number> = {};
    let activeMilliseconds = 0;
    let lastActiveUntil = 0;
    if (tracker.visible && tracker.lastActivityAt > 0) {
      const from = Math.max(tracker.accountedUntil, tracker.lastActivityAt);
      const until = Math.min(now, tracker.lastActivityAt + IDLE_TIMEOUT_MS);
      if (until > from) {
        activeMilliseconds = until - from;
        lastActiveUntil = until;
        for (const segment of splitStudyInterval(from, until)) {
          const remainderKey = `${lessonId}|${segment.date}`;
          const totalMs = (studyRemaindersRef.current[remainderKey] ?? 0) + segment.milliseconds;
          const seconds = Math.floor(totalMs / 1000);
          studyRemaindersRef.current[remainderKey] = totalMs - seconds * 1000;
          if (seconds > 0) additions[segment.date] = (additions[segment.date] ?? 0) + seconds;
        }
      }
    }
    tracker.accountedUntil = Math.max(tracker.accountedUntil, now);
    const session = studySessionRef.current;
    let updateLastStudiedAt = false;
    if (activeMilliseconds > 0 && session?.lessonId === lessonId) {
      session.activeMilliseconds += activeMilliseconds;
      updateLastStudiedAt = session.activeMilliseconds >= MIN_STUDY_SESSION_MS;
    }
    if (Object.keys(additions).length > 0 || updateLastStudiedAt) {
      if (lessonId === COMPLEX_LESSON_ID) {
        if (Object.keys(additions).length > 0) {
          setComplexStudySecondsByDate(current => ({
            ...current,
            ...Object.fromEntries(Object.entries(additions).map(([date, seconds]) => [date, (current[date] ?? 0) + seconds])),
          }));
        }
        if (updateLastStudiedAt) setComplexLastStudiedAt(lastActiveUntil);
      } else {
        setLessonState(state => ({
          ...state,
          lessons: state.lessons.map(lesson => lesson.id === lessonId
            ? {
              ...lesson,
              ...(updateLastStudiedAt ? { lastStudiedAt: lastActiveUntil } : {}),
              ...(Object.keys(additions).length > 0 ? { studySecondsByDate: { ...(lesson.studySecondsByDate ?? {}), ...Object.fromEntries(Object.entries(additions).map(([date, seconds]) => [date, (lesson.studySecondsByDate?.[date] ?? 0) + seconds])) } } : {}),
            }
            : lesson),
        }));
      }
    }
  }, []);

  const recordActivity = useCallback(() => {
    const tracker = activityRef.current;
    if (showHomeRef.current || !tracker.visible || document.visibilityState !== "visible") return;
    const now = Date.now();
    const sameStudySession = tracker.lastActivityAt > 0
      && now - tracker.lastActivityAt <= IDLE_TIMEOUT_MS
      && studySessionRef.current?.lessonId === tracker.lessonId;
    accrueStudyTime(now);
    if (!sameStudySession) studySessionRef.current = { lessonId: tracker.lessonId, activeMilliseconds: 0 };
    tracker.lastActivityAt = now;
    tracker.accountedUntil = now;
  }, [accrueStudyTime]);

  useEffect(() => {
    const interval = window.setInterval(() => setClockNow(Date.now()), 60_000);
    return () => window.clearInterval(interval);
  }, []);
  useEffect(() => {
    const interval = window.setInterval(() => setTimerNow(Date.now()), 1000);
    return () => window.clearInterval(interval);
  }, []);
  useEffect(() => { setRevealButtonSizeDraft(String(settings.revealButtonSize)); }, [settings.revealButtonSize]);
  useEffect(() => { saveLessonState({ ...lessonState, activeId: activeLesson.id }); }, [lessonState, activeLesson.id]);
  useEffect(() => {
    localStorage.setItem(COMPLEX_STUDY_KEY, JSON.stringify(complexStudySecondsByDate));
  }, [complexStudySecondsByDate]);
  useEffect(() => {
    if (complexLastStudiedAt === undefined) localStorage.removeItem(COMPLEX_LAST_STUDIED_KEY);
    else localStorage.setItem(COMPLEX_LAST_STUDIED_KEY, JSON.stringify(complexLastStudiedAt));
  }, [complexLastStudiedAt]);

  useEffect(() => {
    const resetLessonScroll = () => {
      revealScrollInterruptedRef.current = true;
      if (revealScrollFrameRef.current !== null) cancelAnimationFrame(revealScrollFrameRef.current);
      revealScrollFrameRef.current = null;
      revealScrollTargetRef.current = null;
      revealScrollCancelRef.current = null;
      window.scrollTo(0, 0);
    };
    const syncRoute = () => {
      const lessonId = lessonIdFromPath();
      if (!lessonId) {
        setIsComplexLesson(false);
        setShowHome(true);
      } else if (lessonId === COMPLEX_LESSON_ID) {
        resetLessonScroll();
        setIsComplexLesson(true);
        setShowHome(false);
      } else if (lessonStateRef.current.lessons.some(lesson => lesson.id === lessonId)) {
        resetLessonScroll();
        setLessonState(state => ({ ...state, activeId: lessonId }));
        setIsComplexLesson(false);
        setShowHome(false);
      } else {
        navigateTo(homePath(), true);
        setIsComplexLesson(false);
        setShowHome(true);
      }
      cancelRevealScroll();
      setScrollingRevealToken(null);
      lastAutoRevealedKeyRef.current = null;
      setSettingsOpen(false);
      setSourceRevealed(false);
      setRevealed(new Set());
      setPartialReveals(new Map());
      setAllRevealed(false);
      setExcludeRevealed(false);
      setExcludeRevealedSnapshot(new Set());
      setFilterLevel(lessonIdFromPath() === COMPLEX_LESSON_ID ? 1 : 0);
    };
    window.addEventListener("hashchange", syncRoute);
    if (requestedLessonExists) syncRoute();
    return () => window.removeEventListener("hashchange", syncRoute);
  }, []);
  useEffect(() => { saveSettings(settings); }, [settings]);
  useEffect(() => {
    let active = true;
    const lock = () => {
      if (!settingsRef.current.forcePortrait) return;
      void requestPortraitOrientation().then(() => { if (active) setPortraitModeStatus(""); }).catch(() => { if (active) setPortraitModeStatus(t.portraitModeUnavailable); });
    };
    lock();
    window.addEventListener("pageshow", lock);
    return () => { active = false; window.removeEventListener("pageshow", lock); };
  }, []);

  useEffect(() => {
    const tick = () => accrueStudyTime(Date.now());
    const onVisibilityChange = () => {
      const tracker = activityRef.current;
      const now = Date.now();
      if (document.visibilityState === "hidden") {
        accrueStudyTime(now);
        tracker.visible = false;
        tracker.lastActivityAt = 0;
        tracker.accountedUntil = now;
        studySessionRef.current = null;
      } else {
        tracker.visible = true;
        tracker.lastActivityAt = 0;
        tracker.accountedUntil = now;
        studySessionRef.current = null;
      }
    };
    const onPageHide = () => {
      const tracker = activityRef.current;
      accrueStudyTime(Date.now());
      tracker.visible = false;
      tracker.lastActivityAt = 0;
      studySessionRef.current = null;
    };
    const onPageShow = () => {
      const tracker = activityRef.current;
      tracker.visible = document.visibilityState === "visible";
      tracker.lastActivityAt = 0;
      tracker.accountedUntil = Date.now();
      studySessionRef.current = null;
    };
    document.addEventListener("pointermove", recordActivity, { passive: true });
    document.addEventListener("pointerdown", recordActivity, { passive: true });
    document.addEventListener("scroll", recordActivity, { passive: true, capture: true });
    document.addEventListener("keydown", recordActivity);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    const interval = window.setInterval(tick, 1000);
    return () => {
      accrueStudyTime(Date.now());
      studySessionRef.current = null;
      window.clearInterval(interval);
      document.removeEventListener("pointermove", recordActivity);
      document.removeEventListener("pointerdown", recordActivity);
      document.removeEventListener("scroll", recordActivity, true);
      document.removeEventListener("keydown", recordActivity);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
    };
  }, [accrueStudyTime, recordActivity]);

  useEffect(() => {
    if (!showHome) return;
    const tracker = activityRef.current;
    const now = Date.now();
    accrueStudyTime(now);
    tracker.lastActivityAt = 0;
    tracker.accountedUntil = now;
    studySessionRef.current = null;
  }, [showHome, accrueStudyTime]);

  const activeStudyId = isComplexLesson ? COMPLEX_LESSON_ID : activeLesson.id;
  useEffect(() => {
    const tracker = activityRef.current;
    if (tracker.lessonId === activeStudyId) return;
    const now = Date.now();
    const wasActive = tracker.visible && tracker.lastActivityAt > 0 && now - tracker.lastActivityAt <= IDLE_TIMEOUT_MS;
    accrueStudyTime(now);
    tracker.lessonId = activeStudyId;
    tracker.accountedUntil = now;
    tracker.lastActivityAt = wasActive ? now : 0;
    studySessionRef.current = wasActive
      ? { lessonId: activeStudyId, activeMilliseconds: 0 }
      : null;
  }, [activeStudyId, accrueStudyTime]);

  // Resolve active theme
  const [systemDark, setSystemDark] = useState(() =>
    typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches
  );
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const handler = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, []);
  const [isNarrowScreen, setIsNarrowScreen] = useState(() => window.matchMedia("(max-width: 600px)").matches);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 600px)");
    const handler = (e: MediaQueryListEvent) => setIsNarrowScreen(e.matches);
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, []);

  const viewMode = settings.viewModePreference === "auto" ? (isNarrowScreen ? "chat" : "table") : settings.viewModePreference;
  const isDark = settings.theme === "night" || (settings.theme === "auto" && systemDark);
  const baseP = isDark ? DARK : LIGHT;
  const p = settings.soft ? softenPalette(baseP, isDark) : baseP;

  const wordOrderSignature = JSON.stringify(words.map(word => [word.key ?? word.id, word.russian, word.spanish, word.group, word.joinWithPrevious]));

  const captureShufflePositions = () => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      shufflePositionsRef.current = null;
      return;
    }
    const positions = new Map<string, number>();
    document.querySelectorAll<HTMLElement>('[data-testid^="row-word-"]').forEach(row => {
      const id = row.getAttribute("data-testid");
      if (id) positions.set(id, row.getBoundingClientRect().top);
    });
    shufflePositionsRef.current = positions;
  };

  const handleRandomize = (val: boolean) => {
    lastAutoRevealedKeyRef.current = null;
    captureShufflePositions();
    if (val) setShuffledWords(shuffleGroupsAndWords(words));
    if (isComplexLesson) setSettings(s => ({ ...s, complexRandomize: val }));
    else updateActiveLesson(lesson => ({ ...lesson, randomize: val }));
  };

  const baseWords = useMemo(() => {
    if (!randomize) return words;
    const wordsByOrderKey = new Map(words.map(word => [word.key ?? word.id, word]));
    return shuffledWords
      .map(word => wordsByOrderKey.get(word.key ?? word.id))
      .filter((word): word is Word => word !== undefined);
  }, [randomize, shuffledWords, words]);

  useEffect(() => {
    lastAutoRevealedKeyRef.current = null;
    if (randomize) setShuffledWords(shuffleGroupsAndWords(words));
  }, [wordOrderSignature, randomize, randomOrderContext]);

  // Filter — not persisted, resets on page reload
  const [filterLevel, setFilterLevel] = useState(isComplexLesson ? 1 : 0);
  const maxComplexity = useMemo(
    () => Math.max(isComplexLesson ? 1 : 0, ...baseWords.map(word => word.complexity)),
    [baseWords]
  );
  const activeFilterLevel = Math.min(filterLevel, maxComplexity);
  useEffect(() => {
    if (filterLevel > maxComplexity) setFilterLevel(maxComplexity);
  }, [filterLevel, maxComplexity]);
  const orderedWords = useMemo(() => {
    if (!isComplexLesson || randomize || settings.complexSort === "original") return baseWords;
    const direction = settings.complexSort === "easy" ? 1 : -1;
    return baseWords
      .map((word, index) => ({ word, index }))
      .sort((a, b) => direction * (a.word.complexity - b.word.complexity) || a.index - b.index)
      .map(({ word }) => word);
  }, [baseWords, isComplexLesson, randomize, settings.complexSort]);
  const lessonDisplayWords = useMemo(
    () => activeFilterLevel === 0 ? orderedWords : orderedWords.filter(word => word.complexity >= activeFilterLevel),
    [orderedWords, activeFilterLevel]
  );
  const displayWords = useMemo(
    () => excludeRevealed
      ? lessonDisplayWords.filter(word => !excludeRevealedSnapshot.has(wordIdentity(word)))
      : lessonDisplayWords,
    [lessonDisplayWords, excludeRevealed, excludeRevealedSnapshot]
  );

  useLayoutEffect(() => {
    const previousPositions = shufflePositionsRef.current;
    if (!previousPositions) return;
    shufflePositionsRef.current = null;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    document.querySelectorAll<HTMLElement>('[data-testid^="row-word-"]').forEach(row => {
      const id = row.getAttribute("data-testid");
      const previousTop = id ? previousPositions.get(id) : undefined;
      if (previousTop === undefined) return;
      const offset = previousTop - row.getBoundingClientRect().top;
      if (Math.abs(offset) < 1) return;
      row.getAnimations().forEach(animation => animation.cancel());
      row.animate(
        [{ transform: `translateY(${offset}px)` }, { transform: "translateY(0)" }],
        { duration: 360, easing: "cubic-bezier(0.2, 0.7, 0.2, 1)" },
      );
    });
  }, [displayWords]);

  const revealTargets = displayWords.flatMap(word => {
    const key = wordIdentity(word);
    if (word.singleSided) return [{ word, key, lineIndex: 0, token: answerRevealKey(key, 0) }];
    return answerLines(answerText(word, inverted)).flatMap((line, lineIndex) => line.trim() ? [{ word, key, lineIndex, token: answerRevealKey(key, lineIndex) }] : []);
  });
  let nextRevealTarget: (typeof revealTargets)[number] | undefined;
  if (revealTargets.length > 0) {
    const cursorIndex = revealTargets.findIndex(target => target.token === lastAutoRevealedKeyRef.current);
    for (let step = 1; step <= revealTargets.length; step++) {
      const candidate = revealTargets[(cursorIndex + step) % revealTargets.length];
      if (!revealed.has(candidate.token)) {
        nextRevealTarget = candidate;
        break;
      }
    }
  }
  const revealNext = useCallback(() => {
    if (!nextRevealTarget) return false;
    lastAutoRevealedKeyRef.current = nextRevealTarget.token;
    const next = new Set(revealed);
    if (nextRevealTarget.word.singleSided) next.add(nextRevealTarget.token);
    else answerLines(answerText(nextRevealTarget.word, inverted)).forEach((line, lineIndex) => {
      if (lineIndex <= nextRevealTarget.lineIndex && line.trim()) {
        next.add(answerRevealKey(nextRevealTarget.key, lineIndex));
      }
    });
    setRevealed(next);
    setPartialReveals(current => {
      const remaining = new Map(current);
      answerLines(answerText(nextRevealTarget.word, inverted))
        .forEach((_, lineIndex) => remaining.delete(answerRevealKey(nextRevealTarget.key, lineIndex)));
      return remaining;
    });
    setAllRevealed(revealTargets.every(target => next.has(target.token)));
    setLastRevealAt(Date.now());
    return true;
  }, [inverted, nextRevealTarget, revealTargets, revealed]);

  const animateScrollTo = (targetY: number, durationMs = 2000, onComplete?: () => void, onCancel?: () => void) => {
    if (revealScrollFrameRef.current !== null) cancelAnimationFrame(revealScrollFrameRef.current);
    revealScrollCancelRef.current = null;
    const startY = window.scrollY;
    revealScrollTargetRef.current = targetY;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      window.scrollTo(0, targetY);
      revealScrollFrameRef.current = null;
      revealScrollTargetRef.current = null;
      if (onComplete) requestAnimationFrame(onComplete);
      return;
    }
    revealScrollCancelRef.current = onCancel ?? null;
    const startTime = performance.now();
    const duration = durationMs;
    const animate = (now: number) => {
      const progress = Math.min(1, (now - startTime) / duration);
      const eased = progress < 0.5 ? 4 * progress ** 3 : 1 - ((-2 * progress + 2) ** 3) / 2;
      window.scrollTo(0, startY + (targetY - startY) * eased);
      if (progress < 1) revealScrollFrameRef.current = requestAnimationFrame(animate);
      else {
        revealScrollFrameRef.current = null;
        revealScrollTargetRef.current = null;
        revealScrollCancelRef.current = null;
        onComplete?.();
      }
    };
    revealScrollFrameRef.current = requestAnimationFrame(animate);
  };

  const cancelRevealScroll = useCallback(() => {
    revealScrollInterruptedRef.current = true;
    if (revealScrollFrameRef.current === null) return;
    cancelAnimationFrame(revealScrollFrameRef.current);
    revealScrollFrameRef.current = null;
    revealScrollTargetRef.current = null;
    const onCancel = revealScrollCancelRef.current;
    revealScrollCancelRef.current = null;
    onCancel?.();
  }, []);

  const scrollByRevealHeight = (height: number) => {
    const currentTarget = revealScrollFrameRef.current !== null ? revealScrollTargetRef.current ?? window.scrollY : window.scrollY;
    animateScrollTo(currentTarget + height);
  };

  const revealNextFromButton = () => {
    const target = nextRevealTarget;
    if (!target || scrollingRevealToken === target.token) return;
    revealScrollInterruptedRef.current = false;
    const { word } = target;
    const row = document.querySelector<HTMLElement>(`[data-testid="row-word-${word.id}"]`);
    const wordIndex = displayWords.findIndex(item => item.id === word.id);
    const previousWord = wordIndex > 0 ? displayWords[wordIndex - 1] : undefined;
    const previousRow = previousWord
      ? document.querySelector<HTMLElement>(`[data-testid="row-word-${previousWord.id}"]`)
      : null;
    const limitScrollToKeepPreviousVisible = (delta: number) => {
      if (!previousRow) return Math.max(0, delta);
      const rect = previousRow.getBoundingClientRect();
      const viewportTop = 56;
      const viewportBottom = window.innerHeight - 16;
      const availableHeight = viewportBottom - viewportTop;
      if (rect.height > availableHeight) return Math.max(0, rect.top - viewportTop);
      const minDelta = rect.bottom - viewportBottom;
      const maxDelta = rect.top - viewportTop;
      return Math.max(0, Math.min(maxDelta, Math.max(minDelta, delta)));
    };
    const lineIndex = target.lineIndex;
    const line = row?.querySelector<HTMLElement>(`[data-reveal-line="${lineIndex}"]`);
    const revealSelectedLine = (scrollAfterReveal: boolean) => {
      if (!revealNext() || !scrollAfterReveal || !settings.autoScroll || !row || !line) return;
      let finished = false;
      let fallbackTimer = 0;
      const finish = () => {
        if (finished) return;
        finished = true;
        window.clearTimeout(fallbackTimer);
        line.removeEventListener("transitionend", onTransitionEnd);
        requestAnimationFrame(() => {
          if (!settingsRef.current.autoScroll || revealScrollInterruptedRef.current) return;
          if (!previousRow) return;
          const rect = line.getBoundingClientRect();
          const viewportBottom = window.innerHeight - 16;
          const overflow = rect.bottom > viewportBottom ? rect.bottom - viewportBottom : 0;
          const desiredDelta = Math.max(row.getBoundingClientRect().height, overflow);
          const delta = limitScrollToKeepPreviousVisible(desiredDelta);
          if (Math.abs(delta) > 1) scrollByRevealHeight(delta);
        });
      };
      const onTransitionEnd = (event: TransitionEvent) => {
        if (event.target === line && event.propertyName === "grid-template-rows") finish();
      };
      line.addEventListener("transitionend", onTransitionEnd);
      if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) requestAnimationFrame(finish);
      else fallbackTimer = window.setTimeout(finish, REVEAL_TRANSITION_MS + 50);
    };
    if (settings.autoScroll && row && line && !revealTargetIsVisible(row, line)) {
      const viewportTop = 56;
      const viewportBottom = window.innerHeight - 16;
      const rowRect = row.getBoundingClientRect();
      const scrollRect = rowRect.height <= viewportBottom - viewportTop
        ? rowRect
        : line.getBoundingClientRect();
      const desiredDelta = scrollRect.top < viewportTop
        ? scrollRect.top - viewportTop
        : scrollRect.bottom - viewportBottom;
      setScrollingRevealToken(target.token);
      animateScrollTo(window.scrollY + desiredDelta, 2000,
        () => setScrollingRevealToken(null),
        () => setScrollingRevealToken(null));
      return;
    }
    setScrollingRevealToken(null);
    revealSelectedLine(settings.autoScroll && Boolean(row && line));
  };

  const hasHiddenWords = nextRevealTarget !== undefined;
  const handleRevealControlAction = () => {
    if (hasHiddenWords) {
      revealNextFromButton();
    } else if (settings.autoScroll && scrollYRef.current > 1) {
      animateScrollTo(0, SCROLL_TO_TOP_DURATION_MS);
    } else {
      if (randomize) {
        captureShufflePositions();
        setShuffledWords(shuffleGroupsAndWords(words));
      }
      lastAutoRevealedKeyRef.current = null;
      setRevealed(new Set());
      setPartialReveals(new Map());
      setAllRevealed(false);
    }
  };
  revealControlActionRef.current = handleRevealControlAction;

  useEffect(() => () => {
    if (revealScrollFrameRef.current !== null) cancelAnimationFrame(revealScrollFrameRef.current);
    revealScrollCancelRef.current = null;
  }, []);

  useEffect(() => {
    const onWheel = () => cancelRevealScroll();
    const onTouchMove = () => cancelRevealScroll();
    const onKeyDown = (event: KeyboardEvent) => {
      if (!["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) return;
      const target = event.target;
      if (target instanceof HTMLElement && target.closest("input, textarea, select, button, [contenteditable='true']")) return;
      cancelRevealScroll();
    };
    const onPointerDown = (event: PointerEvent) => {
      const root = document.documentElement;
      const isScrollbar = event.pointerType === "mouse" && (event.clientX >= root.clientWidth || event.clientY >= root.clientHeight);
      if (isScrollbar) cancelRevealScroll();
    };
    window.addEventListener("wheel", onWheel, { passive: true });
    window.addEventListener("touchmove", onTouchMove, { passive: true });
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("wheel", onWheel);
      window.removeEventListener("touchmove", onTouchMove);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [cancelRevealScroll]);

  useEffect(() => {
    const onScroll = () => {
      const scrollY = window.scrollY;
      scrollYRef.current = scrollY;
      setIsAtTop(current => current === (scrollY <= 1) ? current : scrollY <= 1);
      const row = nextRevealTarget
        ? document.querySelector<HTMLElement>(`[data-testid="row-word-${nextRevealTarget.word.id}"]`)
        : null;
      const line = row?.querySelector<HTMLElement>(`[data-reveal-line="${nextRevealTarget?.lineIndex}"]`) ?? null;
      const isVisible = revealTargetIsVisible(row, line);
      setNextRevealTargetVisible(current => current === isVisible ? current : isVisible);
    };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
    };
  }, [nextRevealTarget?.token, displayWords, revealed, partialReveals]);

  useEffect(() => {
    if (scrollingRevealToken && scrollingRevealToken !== nextRevealTarget?.token) {
      cancelRevealScroll();
      setScrollingRevealToken(null);
    }
  }, [scrollingRevealToken, nextRevealTarget?.token, cancelRevealScroll]);

  useEffect(() => {
    const clampPosition = () => setRevealButtonPosition(position => position ? {
      left: Math.max(0, Math.min(position.left, window.innerWidth - revealButtonSize)),
      top: Math.max(0, Math.min(position.top, window.innerHeight - revealButtonSize)),
    } : null);
    clampPosition();
    window.addEventListener("resize", clampPosition);
    return () => window.removeEventListener("resize", clampPosition);
  }, [revealButtonSize]);

  const startRevealButtonDrag = (event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    revealButtonDragRef.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, left: rect.left, top: rect.top, moved: false };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const moveRevealButton = (event: React.PointerEvent<HTMLButtonElement>) => {
    const drag = revealButtonDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const deltaX = event.clientX - drag.startX;
    const deltaY = event.clientY - drag.startY;
    if (!drag.moved && Math.hypot(deltaX, deltaY) < 5) return;
    drag.moved = true;
    setRevealButtonPosition({
      left: Math.max(0, Math.min(drag.left + deltaX, window.innerWidth - event.currentTarget.offsetWidth)),
      top: Math.max(0, Math.min(drag.top + deltaY, window.innerHeight - event.currentTarget.offsetHeight)),
    });
  };

  const finishRevealButtonDrag = (event: React.PointerEvent<HTMLButtonElement>) => {
    const drag = revealButtonDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    if (drag.moved) {
      if (event.type === "pointerup") {
        suppressRevealButtonClickRef.current = true;
        window.setTimeout(() => { suppressRevealButtonClickRef.current = false; }, 500);
      }
      const position = {
        left: Math.max(0, Math.min(drag.left + event.clientX - drag.startX, window.innerWidth - event.currentTarget.offsetWidth)),
        top: Math.max(0, Math.min(drag.top + event.clientY - drag.startY, window.innerHeight - event.currentTarget.offsetHeight)),
      };
      setRevealButtonPosition(position);
      try { localStorage.setItem(REVEAL_BUTTON_POSITION_KEY, JSON.stringify(position)); } catch { /* position is still available for this session */ }
    }
    revealButtonDragRef.current = null;
  };

  useEffect(() => {
    const onShortcut = (event: KeyboardEvent) => {
      if (event.code !== "Space" || event.repeat || createLessonOpen || lessonDetailsOpen) return;
      const target = event.target;
      if (target instanceof HTMLElement && target.closest("input, textarea, select, button, summary, a, [contenteditable='true'], [role='button']")) return;
      event.preventDefault();
      revealControlActionRef.current();
    };
    document.addEventListener("keydown", onShortcut);
    return () => document.removeEventListener("keydown", onShortcut);
  }, [createLessonOpen, lessonDetailsOpen]);

  const openLesson = (lessonId: string, replace = false) => {
    cancelRevealScroll();
    setScrollingRevealToken(null);
    lastAutoRevealedKeyRef.current = null;
    setSettingsOpen(false);
    setSourceRevealed(false);
    navigateTo(lessonPath(lessonId), replace);
    if (lessonId !== COMPLEX_LESSON_ID) setLessonState(state => ({ ...state, activeId: lessonId }));
    setIsComplexLesson(lessonId === COMPLEX_LESSON_ID);
    setRevealed(new Set());
    setPartialReveals(new Map());
    setAllRevealed(false);
    setExcludeRevealed(false);
    setExcludeRevealedSnapshot(new Set());
    setFilterLevel(lessonId === COMPLEX_LESSON_ID ? 1 : 0);
    setShowHome(false);
  };

  const openLessonFromHome = (lessonId: string) => {
    openLesson(lessonId);
    const now = Date.now();
    const tracker = activityRef.current;
    tracker.lessonId = lessonId;
    tracker.lastActivityAt = now;
    tracker.accountedUntil = now;
    tracker.visible = document.visibilityState === "visible";
    studySessionRef.current = tracker.visible ? { lessonId, activeMilliseconds: 0 } : null;
  };

  const openHome = () => {
    cancelRevealScroll();
    setScrollingRevealToken(null);
    lastAutoRevealedKeyRef.current = null;
    setSettingsOpen(false);
    setSourceRevealed(false);
    setExcludeRevealed(false);
    setExcludeRevealedSnapshot(new Set());
    navigateTo(homePath());
    setIsComplexLesson(false);
    setShowHome(true);
  };

  const updateActiveLesson = (update: (lesson: Lesson) => Lesson) => {
    setLessonState(state => ({
      ...state,
      lessons: state.lessons.map(lesson => {
        if (lesson.id !== state.activeId) return lesson;
        const next = update(lesson);
        if (next.name === lesson.name && next.randomize === lesson.randomize && next.wordsText === lesson.wordsText) return lesson;
        const now = Date.now();
        const cardContentChanged = cardContentSignature(next.wordsText) !== cardContentSignature(lesson.wordsText);
        return { ...next, updatedAt: cardContentChanged ? now : lesson.updatedAt, syncUpdatedAt: now };
      }),
    }));
  };

  const createLesson = () => {
    const name = newLessonName.trim();
    if (!name) return;
    const now = Date.now();
    const lesson: Lesson = {
      id: `lesson-${now}-${Math.random().toString(36).slice(2, 8)}`,
      name,
      wordsText: copyLesson ? activeLesson.wordsText : "",
      randomize: copyLesson ? activeLesson.randomize : false,
      createdAt: now,
      updatedAt: now,
      syncUpdatedAt: now,
      studySecondsByDate: {},
    };
    setLessonState(state => ({ lessons: [...state.lessons, lesson], activeId: lesson.id }));
    openLesson(lesson.id);
    setNewLessonName("");
    setCreateLessonOpen(false);
    setRevealed(new Set());
    setPartialReveals(new Map());
    setFilterLevel(0);
    setSettingsOpen(true);
    setSourceRevealed(true);
  };

  const saveLessonName = () => {
    const name = newLessonName.trim();
    if (!name) return;
    if (name !== activeLesson.name) {
      setLessonState(state => ({
        ...state,
        lessons: state.lessons.map(lesson => lesson.id === state.activeId ? { ...lesson, name, syncUpdatedAt: Date.now() } : lesson),
      }));
    }
    setNewLessonName(name);
    setLessonDetailsOpen(false);
  };

  const cancelLessonName = () => {
    setNewLessonName(activeLesson.name);
    setLessonDetailsOpen(false);
  };

  const deleteCurrentLesson = () => {
    if (lessonState.lessons.length <= 1 || !window.confirm(t.deleteConfirm.replace("{name}", activeLesson.name))) return;
    lastAutoRevealedKeyRef.current = null;
    const index = lessonState.lessons.findIndex(lesson => lesson.id === activeLesson.id);
    const remaining = lessonState.lessons.filter(lesson => lesson.id !== activeLesson.id);
    setLessonState({ lessons: remaining, activeId: remaining[Math.max(0, index - 1)].id });
    setLessonDetailsOpen(false);
    setRevealed(new Set());
    setPartialReveals(new Map());
    setAllRevealed(false);
    setExcludeRevealed(false);
    setExcludeRevealedSnapshot(new Set());
    setFilterLevel(0);
  };

  const toggleReveal = (key: string, lineIndex: number) => {
    const word = displayWords.find(candidate => wordIdentity(candidate) === key);
    if (!word) return;
    const lines = answerLines(answerText(word, inverted));
    const clickedToken = answerRevealKey(key, lineIndex);
    const next = new Set(revealed);
    if (word.singleSided) {
      if (!next.has(clickedToken)) {
        next.add(clickedToken);
        setLastRevealAt(Date.now());
      }
    } else if (next.has(clickedToken)) {
      lines.forEach((_, index) => next.delete(answerRevealKey(key, index)));
    } else {
      lines.forEach((line, index) => {
        if (index <= lineIndex && line.trim()) next.add(answerRevealKey(key, index));
      });
      setLastRevealAt(Date.now());
    }
    setPartialReveals(current => {
      const remaining = new Map(current);
      lines.forEach((_, index) => remaining.delete(answerRevealKey(key, index)));
      return remaining;
    });
    setRevealed(next);
    setAllRevealed(revealTargets.every(target => next.has(target.token)));
  };

  const revealOneLetter = (word: Word, lineIndex: number) => {
    const key = wordIdentity(word);
    const token = answerRevealKey(key, lineIndex);
    if (revealed.has(token)) return;
    const line = answerLines(answerText(word, inverted))[lineIndex];
    if (line === undefined || !line.trim()) return;
    setLastRevealAt(Date.now());
    const totalLetters = Array.from(line).filter(character => /\p{L}/u.test(character)).length;
    if (totalLetters === 0) {
      const next = new Set(revealed);
      next.add(token);
      setRevealed(next);
      setPartialReveals(current => { const remaining = new Map(current); remaining.delete(token); return remaining; });
      setAllRevealed(revealTargets.every(target => next.has(target.token)));
    } else {
      const visibleLetters = partialReveals.get(token) ?? 0;
      if (visibleLetters >= totalLetters) return;
      const nextCount = visibleLetters + 1;
      if (nextCount >= totalLetters) {
        const next = new Set(revealed);
        next.add(token);
        setRevealed(next);
        setPartialReveals(current => { const remaining = new Map(current); remaining.delete(token); return remaining; });
        setAllRevealed(revealTargets.every(target => next.has(target.token)));
      } else {
        setPartialReveals(current => new Map(current).set(token, nextCount));
      }
    }
  };

  const toggleAll = () => {
    setPartialReveals(new Map());
    if (allRevealed) {
      lastAutoRevealedKeyRef.current = null;
      setRevealed(new Set());
      setAllRevealed(false);
    } else {
      if (revealTargets.some(target => !revealed.has(target.token))) setLastRevealAt(Date.now());
      setRevealed(new Set(revealTargets.map(target => target.token)));
      setAllRevealed(true);
    }
  };

  const changeTap = (lineId: string, change: (value: number) => number) => {
    if (isComplexLesson) {
      const sourceWord = words.find(word => wordIdentity(word) === lineId);
      if (!sourceWord?.sourceLessonId || !sourceWord.sourceLineId) return;
      setLessonState(state => ({
        ...state,
        lessons: state.lessons.map(lesson => {
          if (lesson.id !== sourceWord.sourceLessonId) return lesson;
          const currentWord = parseWords(lesson.wordsText).find(word => word.id === sourceWord.sourceLineId);
          if (!currentWord) return lesson;
          const wordsText = setLineComplexity(lesson.wordsText, sourceWord.sourceLineId!, Math.max(0, change(currentWord.complexity)));
          return wordsText === lesson.wordsText ? lesson : { ...lesson, syncUpdatedAt: Date.now(), wordsText };
        }),
      }));
      return;
    }
    const id = Number(lineId);
    updateActiveLesson(lesson => {
      const word = parseWords(lesson.wordsText).find(item => item.id === id);
      if (!word) return lesson;
      return { ...lesson, wordsText: setLineComplexity(lesson.wordsText, id, Math.max(0, change(word.complexity))) };
    });
  };
  const editWord = (lineKey: string, editedLine: string, separator: string): boolean => {
    const word = words.find(candidate => (candidate.key ?? String(candidate.id)) === lineKey);
    if (!word) return false;
    let displayedFirst: string;
    let displayedSecond: string;
    if (word.singleSided && !separator) {
      displayedFirst = editedLine.trim().replace(/\r?\n/g, "<br>");
      displayedSecond = "";
    } else {
      const separatorIndex = editedLine.indexOf(separator);
      if (!separator || separatorIndex <= 0) return false;
      displayedFirst = editedLine.slice(0, separatorIndex).trim().replace(/\r?\n/g, "<br>");
      displayedSecond = editedLine.slice(separatorIndex + separator.length).trim().replace(/\r?\n/g, "<br>");
    }
    if (!displayedFirst || (!word.singleSided && !displayedSecond)) return false;
    const canonicalFirst = word.singleSided ? displayedFirst : inverted ? displayedSecond : displayedFirst;
    const canonicalSecond = word.singleSided ? "" : inverted ? displayedFirst : displayedSecond;
    let targetLessonId = activeLesson.id;
    let targetLineId = word.id;
    let sourceFirst = canonicalFirst;
    let sourceSecond = canonicalSecond;
    if (isComplexLesson) {
      if (!word.sourceLessonId || word.sourceLineId === undefined) return false;
      const sourceLesson = lessonState.lessons.find(lesson => lesson.id === word.sourceLessonId);
      if (!sourceLesson) return false;
      targetLessonId = sourceLesson.id;
      targetLineId = word.sourceLineId;
      if (!word.singleSided && isInverted(sourceLesson.wordsText) !== inverted) {
        sourceFirst = canonicalSecond;
        sourceSecond = canonicalFirst;
      }
    }
    const oldKey = wordIdentity(word);
    const oldAnswer = answerText(word, inverted);
    const lineCount = Math.max(answerLines(oldAnswer).length, answerLines(displayedSecond).length);
    setRevealed(current => {
      const next = new Set(current);
      for (let lineIndex = 0; lineIndex < lineCount; lineIndex++) next.delete(answerRevealKey(oldKey, lineIndex));
      return next;
    });
    setPartialReveals(current => {
      const next = new Map(current);
      for (let lineIndex = 0; lineIndex < lineCount; lineIndex++) next.delete(answerRevealKey(oldKey, lineIndex));
      return next;
    });
    setAllRevealed(false);
    lastAutoRevealedKeyRef.current = null;
    const syncUpdatedAt = Date.now();
    setLessonState(state => ({
      ...state,
      lessons: state.lessons.map(lesson => {
        if (lesson.id !== targetLessonId) return lesson;
        const wordsText = setLineWords(lesson.wordsText, targetLineId, sourceFirst, sourceSecond);
        if (wordsText === lesson.wordsText) return lesson;
        const cardContentChanged = cardContentSignature(wordsText) !== cardContentSignature(lesson.wordsText);
        return { ...lesson, wordsText, syncUpdatedAt, updatedAt: cardContentChanged ? syncUpdatedAt : lesson.updatedAt };
      }),
    }));
    return true;
  };
  const editInfoForWord = (word: Word) => {
    const sourceLesson = isComplexLesson
      ? lessonState.lessons.find(lesson => lesson.id === word.sourceLessonId)
      : activeLesson;
    const sourceLineId = isComplexLesson ? word.sourceLineId : word.id;
    const separator = sourceLesson && sourceLineId !== undefined
      ? getLineSeparator(sourceLesson.wordsText, sourceLineId)
      : "\t";
    if (word.singleSided) return { text: promptText(word, inverted), separator: "" };
    const first = promptText(word, inverted);
    const second = answerText(word, inverted);
    return { text: `${first}${separator}${second}`, separator };
  };
  const inc = (key: string) => changeTap(key, value => value + 1);
  const dec = (key: string) => changeTap(key, value => value - 1);
  const reset = (key: string) => changeTap(key, () => 0);
  const resetAll = () => {
    if (isComplexLesson) {
      const syncUpdatedAt = Date.now();
      setLessonState(state => ({
        ...state,
        lessons: state.lessons.map(lesson => {
          const wordsText = parseWords(lesson.wordsText).reduce((text, word) => setLineComplexity(text, word.id, 0), lesson.wordsText);
          return wordsText === lesson.wordsText ? lesson : { ...lesson, syncUpdatedAt, wordsText };
        }),
      }));
      return;
    }
    updateActiveLesson(lesson => ({
      ...lesson,
      wordsText: parseWords(lesson.wordsText).reduce((text, word) => setLineComplexity(text, word.id, 0), lesson.wordsText),
    }));
  };

  const createBackup = () => ({
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    lessons: lessonState.lessons.map(({ wordsText, ...lesson }) => ({ ...lesson, wordLines: wordsText.split("\n") })),
    activeLessonId: activeLesson.id,
    complexStudySecondsByDate,
    complexLastStudiedAt,
    settings,
  });

  const exportData = () => {
    const backup = createBackup();
    const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `zubrit-backup-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const importData = async (file: File, confirmBefore = true, silent = false): Promise<boolean> => {
    try {
      const backup = JSON.parse(await file.text());
      if (backup?.format !== BACKUP_FORMAT || ![1, BACKUP_VERSION].includes(backup?.version) || !Array.isArray(backup.lessons) || backup.lessons.length === 0) {
        throw new Error(t.unsupportedBackup);
      }
      const now = Date.now();
      const ids = new Set<string>();
      const lessons: Lesson[] = backup.lessons.map((item: any, index: number) => {
        const wordsText = typeof item?.wordsText === "string"
          ? item.wordsText
          : Array.isArray(item?.wordLines) && item.wordLines.every((line: unknown) => typeof line === "string")
            ? item.wordLines.join("\n")
            : null;
        if (!item || typeof item.name !== "string" || !item.name.trim() || wordsText === null) {
          throw new Error(t.invalidLessonData.replace("{index}", String(index + 1)));
        }
        let id = typeof item.id === "string" && item.id ? item.id : `import-${now}-${index}`;
        while (ids.has(id)) id = `${id}-${index + 1}`;
        ids.add(id);
        return {
          id,
          name: item.name,
          wordsText,
          randomize: item.randomize === true,
          createdAt: Number.isFinite(item.createdAt) ? item.createdAt : now,
          updatedAt: Number.isFinite(item.updatedAt) ? item.updatedAt : now,
          syncUpdatedAt: Number.isFinite(item.syncUpdatedAt) ? item.syncUpdatedAt : Number.isFinite(item.updatedAt) ? item.updatedAt : now,
          lastStudiedAt: Number.isFinite(item.lastStudiedAt) ? item.lastStudiedAt : undefined,
          studySecondsByDate: normalizeStudySeconds(item.studySecondsByDate),
        };
      });
      if (confirmBefore && !window.confirm(t.importConfirm)) return false;
      const activeId = lessons.some(lesson => lesson.id === backup.activeLessonId) ? backup.activeLessonId : lessons[0].id;
      setLessonState({ lessons, activeId });
      setComplexStudySecondsByDate(normalizeStudySeconds(backup.complexStudySecondsByDate));
      setComplexLastStudiedAt(Number.isFinite(backup.complexLastStudiedAt) ? backup.complexLastStudiedAt : undefined);
      setSettings(normalizeSettings(backup.settings));
      lastAutoRevealedKeyRef.current = null;
      setRevealed(new Set());
      setPartialReveals(new Map());
      setAllRevealed(false);
      setExcludeRevealed(false);
      setExcludeRevealedSnapshot(new Set());
      setFilterLevel(0);
      if (!silent) window.alert(t.importSuccess);
      return true;
    } catch (error) {
      if (!silent) window.alert(error instanceof Error ? t.importFailure.replace("{message}", error.message) : t.importFailureUnknown);
      return false;
    }
  };

  const saveGitHubToken = () => {
    const token = githubTokenDraft.trim();
    if (token) localStorage.setItem(GITHUB_BACKUP_TOKEN_KEY, token);
    else localStorage.removeItem(GITHUB_BACKUP_TOKEN_KEY);
    setGithubTokenDraft(token);
    setGithubSyncStatus(t.githubTokenSaved);
    setGithubStatusRefresh(value => value + 1);
  };

  const clearGitHubSettings = () => {
    if (!window.confirm(t.githubClearConfirm)) return;
    localStorage.removeItem(GITHUB_BACKUP_TOKEN_KEY);
    localStorage.removeItem(GITHUB_BACKUP_REPOSITORY_KEY);
    localStorage.removeItem(GITHUB_BACKUP_SHA_KEY);
    setGithubTokenDraft("");
    setGithubRepository(null);
    setGithubRepositoryOptions([]);
    setGithubPendingDiff(null);
    setGithubSyncStatus("");
    setGithubStatusRefresh(value => value + 1);
  };

  const loadFromGitHub = async () => {
    const token = githubTokenDraft.trim();
    if (!token) { setGithubSyncStatus(t.githubFailure.replace("{message}", "Enter the token first.")); return; }
    setGithubSyncBusy(true);
    setGithubSyncStatus("");
    try {
      const repository = githubRepository;
      if (!repository) throw new Error("Choose a GitHub repository first.");
      const remote = await readGitHubBackup(token, repository);
      if (!remote) throw new Error("No backup found in GitHub.");
      const localBackup = createBackup();
      const before = backupDiffText(localBackup);
      const after = backupDiffText(remote.backup);
      if (before === after) { setGithubSyncStatus(t.githubNoChanges); return; }
      setGithubPendingDiff({ action: "load", backup: remote.backup, sha: remote.sha, repository });
    } catch (error) {
      setGithubSyncStatus(t.githubFailure.replace("{message}", error instanceof Error ? error.message : String(error)));
    } finally {
      setGithubSyncBusy(false);
    }
  };

  const saveToGitHub = async () => {
    const token = githubTokenDraft.trim();
    if (!token) { setGithubSyncStatus(t.githubFailure.replace("{message}", "Enter the token first.")); return; }
    setGithubSyncBusy(true);
    setGithubSyncStatus("");
    try {
      const repository = githubRepository;
      if (!repository) throw new Error("Choose a GitHub repository first.");
      const backup = createBackup();
      const remote = await readGitHubBackup(token, repository, true);
      const remoteBackup = remote?.backup ?? {};
      const before = remote ? backupDiffText(remoteBackup) : "";
      const after = backupDiffText(backup);
      if (before === after) { setGithubSyncStatus(t.githubNoChanges); return; }
      setGithubPendingDiff({ action: "save", backup, sha: remote?.sha ?? null, repository });
    } catch (error) {
      setGithubSyncStatus(t.githubFailure.replace("{message}", error instanceof Error ? error.message : String(error)));
    } finally {
      setGithubSyncBusy(false);
    }
  };

  const applyGitHubDiff = async () => {
    const pending = githubPendingDiff;
    const token = githubTokenDraft.trim();
    if (!pending || !token) return;
    setGithubSyncBusy(true);
    setGithubSyncStatus("");
    try {
      if (pending.action === "load") {
        const file = new File([JSON.stringify(pending.backup)], "zubrit-backup.json", { type: "application/json" });
        if (await importData(file, false)) {
          localStorage.setItem(GITHUB_BACKUP_TOKEN_KEY, token);
          if (pending.sha) localStorage.setItem(GITHUB_BACKUP_SHA_KEY, pending.sha);
          setGithubSyncStatus(t.githubLoadSuccess);
        }
      } else {
        const result = await writeGitHubBackup(token, pending.repository, pending.backup, pending.sha);
        localStorage.setItem(GITHUB_BACKUP_TOKEN_KEY, token);
        if (!result.cancelled) {
          localStorage.setItem(GITHUB_BACKUP_SHA_KEY, result.sha);
          setGithubSyncStatus(t.githubSaveSuccess);
        }
      }
      setGithubPendingDiff(null);
      setGithubStatusRefresh(value => value + 1);
    } catch (error) {
      setGithubSyncStatus(t.githubFailure.replace("{message}", error instanceof Error ? error.message : String(error)));
    } finally {
      setGithubSyncBusy(false);
    }
  };

  useEffect(() => {
    if (!githubSyncOpen) return;
    const token = githubTokenDraft.trim();
    if (!token) { setGithubRepository(null); setGithubRepositoryOptions([]); setGithubStatus({ kind: "missing-token" }); return; }
    let cancelled = false;
    setGithubRepository(null);
    setGithubRepositoryOptions([]);
    setGithubStatus({ kind: "checking" });
    void listGitHubBackupRepositories(token).then(async repositories => {
      if (cancelled) return;
      setGithubRepositoryOptions(repositories);
      const savedName = localStorage.getItem(GITHUB_BACKUP_REPOSITORY_KEY);
      let repository = repositories.find(item => item.fullName === savedName) ?? null;
      if (!repository && repositories.length === 1) {
        repository = repositories[0];
        localStorage.setItem(GITHUB_BACKUP_REPOSITORY_KEY, repository.fullName);
      }
      if (!repository) {
        setGithubRepository(null);
        setGithubStatus({ kind: repositories.length ? "choose-repository" : "missing-repository" });
        return;
      }
      setGithubRepository(repository);
      const [remote, date] = await Promise.all([
        readGitHubBackup(token, repository, true),
        readGitHubBackupCommitDate(token, repository),
      ]);
      if (cancelled) return;
      if (!remote) { setGithubStatus({ kind: "missing-backup", repository }); return; }
      const same = backupDiffText(createBackup()) === backupDiffText(remote.backup);
      setGithubStatus({ kind: same ? "same" : "different", date: date ?? undefined, remoteBackup: remote.backup, repository });
    }).catch(error => {
      if (!cancelled) setGithubStatus({ kind: "error", message: error instanceof Error ? error.message : String(error) });
    });
    return () => { cancelled = true; };
  }, [githubSyncOpen, githubStatusRefresh]);

  const brLineGap = settings.rowSpacing * 0.25;
  const cell: React.CSSProperties = {
    padding: `${settings.rowSpacing}px 0`,
    verticalAlign: "middle",
    lineHeight: 1,
    borderTop: `1px solid ${p.divider}`,
    userSelect: "none",
    WebkitUserSelect: "none",
  };
  const renderPrompt = (word: Word) => {
    const key = wordIdentity(word);
    const answer = answerLines(answerText(word, inverted));
    return answerLines(promptText(word, inverted)).map((line, lineIndex, lines) => {
      const canRevealLetter = Boolean(answer[lineIndex]?.trim()) && !revealed.has(answerRevealKey(key, lineIndex));
      return <span key={lineIndex} role={canRevealLetter ? "button" : undefined} tabIndex={canRevealLetter ? 0 : undefined}
        onClick={canRevealLetter ? () => revealOneLetter(word, lineIndex) : undefined}
        onKeyDown={canRevealLetter ? event => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            revealOneLetter(word, lineIndex);
          }
        } : undefined}
        style={{ display: "block", minHeight: "1em", marginBottom: lineIndex < lines.length - 1 ? brLineGap : 0, cursor: canRevealLetter ? "pointer" : "default" }}>
        {line}
      </span>;
    });
  };
  const renderAnswer = (word: Word) => {
    const key = wordIdentity(word);
    const lines = word.singleSided ? [""] : answerLines(answerText(word, inverted));
    return <div className="answer-reveal" style={{ display: "flex", flexDirection: "column", gap: brLineGap }}>
      {lines.map((line, lineIndex) => {
        const lineToken = answerRevealKey(key, lineIndex);
        const isLineRevealed = revealed.has(lineToken);
        const partialCount = partialReveals.get(lineToken) ?? 0;
        const isPartiallyRevealed = !isLineRevealed && partialCount > 0;
        const isLineOpen = isLineRevealed || isPartiallyRevealed;
        const partial = isPartiallyRevealed ? partialRevealParts(line, partialCount) : null;
        const hasText = Boolean(line.trim()) || word.singleSided === true;
        const canClick = hasText && (!word.singleSided || !isLineOpen);
        return <div key={lineIndex} data-reveal-line={lineIndex}
          className={`answer-reveal__line${isLineOpen ? " is-open" : ""}`}
          onClick={canClick ? () => toggleReveal(key, lineIndex) : undefined}
          style={{ cursor: canClick ? "pointer" : "default" }}>
          {hasText && !isLineOpen && <span className="answer-reveal__placeholder" aria-hidden="true" style={word.singleSided
            ? { background: "none", borderBottom: `1px dashed ${p.fgVeryMuted}`, borderRadius: 0, height: "0.6em" }
            : { background: p.placeholder, borderRadius: 2 }} />}
          <span className="answer-reveal__content" aria-hidden={!isLineOpen}>
            {isLineRevealed ? line : partial ? <>{partial.visible}{partial.hidden && <span aria-hidden="true" style={{ color: "transparent", background: p.placeholder, borderRadius: 2 }}>{partial.hidden}</span>}</> : line}
          </span>
        </div>;
      })}
    </div>;
  };

  const lnk: React.CSSProperties = { background: "none", border: "none", cursor: "pointer", textDecoration: "underline", padding: 0, fontSize: 13, color: p.fg };
  const lbl: React.CSSProperties = { display: "flex", alignItems: "center", gap: "0.75rem", color: p.fg };

  const revealedCount = displayWords.filter(word => isWordFullyRevealed(word, revealed, inverted)).length;
  const totalCount = displayWords.length;
  const pct = totalCount > 0 ? Math.round((revealedCount / totalCount) * 100) : 0;
  const isolateClosedCount = excludeRevealed
    ? lessonDisplayWords.filter(word => !excludeRevealedSnapshot.has(wordIdentity(word))).length
    : lessonDisplayWords.filter(word => !isWordFullyRevealed(word, revealed, inverted)).length;
  const updateExcludeRevealed = (checked: boolean) => {
    setExcludeRevealed(checked);
    setExcludeRevealedSnapshot(checked
      ? new Set(orderedWords.filter(word => isWordFullyRevealed(word, revealed, inverted)).map(wordIdentity))
      : new Set());
  };
  const todayStudyDate = studyDateKey(clockNow);
  const lessonStudySeconds = isComplexLesson
    ? complexStudySecondsByDate[todayStudyDate] ?? 0
    : activeLesson.studySecondsByDate?.[todayStudyDate] ?? 0;
  const sinceRevealSeconds = lastRevealAt === null ? null : Math.floor(Math.max(0, timerNow - lastRevealAt) / 1000);

  const languagePair = wordsText.match(/^\s*#lang\s+(\S+)\s+(.+?)\s*$/m);
  const firstLanguage = languagePair?.[1] ?? t.russian;
  const secondLanguage = languagePair?.[2] ?? t.spanish;
  const allStudySecondsByDate = useMemo(() => {
    const totals = { ...complexStudySecondsByDate };
    for (const lesson of lessonState.lessons) {
      for (const [date, seconds] of Object.entries(lesson.studySecondsByDate ?? {})) {
        totals[date] = (totals[date] ?? 0) + seconds;
      }
    }
    return totals;
  }, [lessonState.lessons, complexStudySecondsByDate]);
  const lessonCreatedOnDates = useMemo(() => new Set(lessonState.lessons.map(lesson => studyDateKey(lesson.createdAt))), [lessonState.lessons]);
  const sortedLessons = [...lessonState.lessons].sort((a, b) => b.createdAt - a.createdAt);
  const currentLessonIndex = sortedLessons.findIndex(lesson => lesson.id === activeLesson.id);
  const buttonOffersTop = settings.autoScroll && !isAtTop;
  const unrevealedCount = Math.max(0, totalCount - revealedCount);
  const isScrollingToReveal = scrollingRevealToken === nextRevealTarget?.token;
  const shouldScrollToReveal = hasHiddenWords && settings.autoScroll && !nextRevealTargetVisible;
  const revealButtonActionLabel = hasHiddenWords
    ? isScrollingToReveal || shouldScrollToReveal ? t.scrollToCard : t.revealNext
    : buttonOffersTop ? t.scrollToTop : t.restartReveals;
  const revealButtonLabel = `${revealButtonActionLabel} · ${t.unrevealed}: ${unrevealedCount}`;
  const revealButtonIcon = hasHiddenWords
    ? isScrollingToReveal || shouldScrollToReveal ? "↑" : "↓"
    : buttonOffersTop ? "↑" : "↻";
  const revealButtonTitle = `${revealButtonLabel}${hasHiddenWords && !isScrollingToReveal && !shouldScrollToReveal ? ` · ${t.revealNextHint}` : ""} · ${t.dragToMove}`;

  const firebaseSyncPanel =           <Suspense fallback={null}><FirebaseSyncPanel open={firebaseSyncOpen} onClose={() => { sessionStorage.removeItem(FIREBASE_SYNC_OPEN_KEY); setFirebaseSyncOpen(false); }} backup={createBackup()} onRemoteBackup={(remote, replace, base) => {
            const local = createBackup();
            const merged = replace ? remote : mergeFirebaseBackups(local, remote, base);
            if (backupDiffText(merged) === backupDiffText(local)) return;
            const file = new File([JSON.stringify(merged)], "firebase-sync.json", { type: "application/json" });
            void importData(file, false, true);
          }} palette={p} deploymentStatus={deploymentInfo} labels={{ title: t.firebaseSync, email: t.firebaseEmail, password: t.firebasePassword, signIn: t.firebaseSignIn, create: t.firebaseCreate, google: t.firebaseGoogle, signOut: t.firebaseSignOut, close: t.close, status: t.firebaseSyncStatus, hint: t.firebaseSyncHint, error: t.firebaseSyncError, details: t.firebaseSyncDetails, received: t.firebaseReceived, sent: t.firebaseSent, merged: t.firebaseMerged, matched: t.firebaseMatched, noChanges: t.firebaseNoChanges, conflict: t.firebaseConflict, lessonForms: t.firebaseLessonForms, cardForms: t.firebaseCardForms, replaceCloud: t.firebaseReplaceCloud, replaceConfirm: t.firebaseReplaceConfirm, replaced: t.firebaseReplaced, viewDiff: t.firebaseViewDiff, of: t.firebaseOf, unchanged: t.firebaseUnchanged, difficulty: getLang() === "ru" ? "сложность" : "difficulty", locale: getLang() === "ru" ? "ru-RU" : "en-US", studyTime: getLang() === "ru" ? "учёба" : "study", log: getLang() === "ru" ? "Журнал синхронизации" : "Sync log", content: getLang() === "ru" ? "карточки" : "cards", history: getLang() === "ru" ? "История синхронизаций" : "Sync history", back: getLang() === "ru" ? "Назад" : "Back", devicePrompt: getLang() === "ru" ? "Как назвать это устройство?" : "Name this device", saveDevice: getLang() === "ru" ? "Сохранить" : "Save", historyEmpty: getLang() === "ru" ? "Событий пока нет" : "No sync events yet", eventForms: getLang() === "ru" ? ["синхронизация", "синхронизации", "синхронизаций"] : ["sync", "syncs", "syncs"] }} /></Suspense>;

  if (showHome) {
    const allHomeWords = lessonState.lessons.flatMap(lesson => parseWords(lesson.wordsText));
    const complexWordCount = allHomeWords.filter(word => word.complexity > 0).length;
    const complexStudyEntries = Object.entries(complexStudySecondsByDate).filter(([, seconds]) => seconds > MIN_VISIBLE_STUDY_SECONDS);
    const complexTotalMinutes = Math.round(complexStudyEntries.reduce((sum, [, seconds]) => sum + seconds, 0) / 60);
    const complexLastDate = complexStudyEntries.map(([date]) => date).sort().at(-1);
    const complexLastDayMinutes = complexLastDate ? Math.round((complexStudySecondsByDate[complexLastDate] ?? 0) / 60) : 0;
    const complexRecency = complexLastStudiedAt !== undefined
      ? formatRelativeStudyTime(complexLastStudiedAt, clockNow, t)
      : complexLastDate
        ? (() => { const days = daysBetweenDateKeys(complexLastDate, todayStudyDate); return days === 0 ? t.today : days === 1 ? t.yesterday : `${days} ${t.daysAgo}`; })()
        : "";
    return (
      <>
        {firebaseSyncPanel}
        <style>{`body { background: ${p.bg}; color: ${p.fg}; } .zc { padding: 1.5rem; padding-bottom: calc(56px + env(safe-area-inset-bottom)); max-width: ${settings.maxWidth}px; margin: 0 auto; } @media (max-width: 600px) { .zc { padding: 1.5rem 0.75rem; padding-bottom: calc(56px + env(safe-area-inset-bottom)); } } .changelog-bar { transition: opacity 180ms ease, transform 180ms ease; } @media (prefers-reduced-motion: reduce) { .changelog-bar { transition: none; } }`}</style>
        <main className="zc">
          <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, marginBottom: "1rem" }}>
            <span style={{ fontSize: 13, color: p.fgMuted }}>{t.lesson}</span>
            <div style={{ display: "flex", alignItems: "center", gap: 12, whiteSpace: "nowrap" }}>
              <button type="button" onClick={() => { setNewLessonName(suggestedLessonName(activeLesson.name)); setCreateLessonOpen(true); }} style={lnk}>+ {t.newLesson}</button>
              <button type="button" onClick={() => { setGithubSyncStatus(""); setGithubSyncOpen(true); }} style={lnk}>{t.githubBackup}</button>
              <button type="button" onClick={() => { sessionStorage.setItem(FIREBASE_SYNC_OPEN_KEY, "1"); setFirebaseSyncOpen(true); }} style={lnk}>{t.firebaseSync}</button>
              <button type="button" onClick={() => importInputRef.current?.click()} style={lnk}>{t.importShort}</button>
              <button type="button" onClick={exportData} style={lnk}>{t.exportShort}</button>
            </div>
          </header>
          <input ref={importInputRef} type="file" accept=".json,application/json" hidden onChange={event => {
            const input = event.currentTarget;
            const file = input.files?.[0];
            input.value = "";
            if (file) void importData(file);
          }} />

          {githubSyncOpen && <div role="presentation" onMouseDown={event => { if (event.target === event.currentTarget && !githubSyncBusy) setGithubSyncOpen(false); }} style={{ position: "fixed", inset: 0, zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 16, background: "rgba(0,0,0,.48)" }}>
            <section role="dialog" aria-modal="true" aria-labelledby="github-backup-title" style={{ width: "100%", maxWidth: 420, maxHeight: "calc(100dvh - 32px)", overflowY: "auto", padding: 16, background: p.bg, color: p.fg, border: `1px solid ${p.divider}`, borderRadius: 10, boxShadow: "0 8px 32px rgba(0,0,0,.25)" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, marginBottom: 12 }}>
                <strong id="github-backup-title">{githubPendingDiff ? githubPendingDiff.action === "load" ? t.githubDiffLoad : t.githubDiffSave : t.githubBackup}</strong>
                <button type="button" onClick={() => { setGithubSyncOpen(false); setGithubPendingDiff(null); }} disabled={githubSyncBusy} style={lnk}>{t.close}</button>
              </div>
              {githubPendingDiff ? <>
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 12, marginTop: 14 }}>
                  <button type="button" onClick={() => setGithubPendingDiff(null)} disabled={githubSyncBusy} style={lnk}>{t.cancel}</button>
                  <button type="button" onClick={() => void applyGitHubDiff()} disabled={githubSyncBusy} style={lnk}>{githubPendingDiff.action === "load" ? t.githubApplyLoad : t.githubApplySave}</button>
                </div>
              </> : <>
                <div role="status" style={{ marginBottom: 12, fontSize: 13, color: p.fgMuted }}>
                  {githubStatus.kind === "checking" ? t.githubChecking
                    : githubStatus.kind === "missing-token" ? t.githubTokenMissing
                      : githubStatus.kind === "missing-repository" ? t.githubNoRepository
                        : githubStatus.kind === "choose-repository" ? t.githubChooseRepository
                          : githubStatus.kind === "missing-backup" ? t.githubNoRemote
                        : githubStatus.kind === "same" ? t.githubMatches
                          : githubStatus.kind === "different" ? t.githubDiffers
                            : githubStatus.kind === "error" ? t.githubFailure.replace("{message}", githubStatus.message ?? "") : ""}
                  {githubStatus.repository && <div style={{ marginTop: 3 }}><a href={githubStatus.repository.url} target="_blank" rel="noreferrer" style={{ color: p.fg }}>{githubStatus.repository.fullName}</a></div>}
                  {githubStatus.date && <div style={{ marginTop: 3 }}>{t.githubWritten}: {formatRelativeGitHubTime(new Date(githubStatus.date).getTime(), clockNow, t, getLang() === "ru" ? "ru-RU" : "en-US")}</div>}
                </div>
                {githubStatus.kind === "different" && githubStatus.remoteBackup !== undefined && <div style={{ marginBottom: 12 }}>
                  <div style={{ marginBottom: 6, fontSize: 12, color: p.fgMuted }}>{t.githubDiffPreview}</div>
                  <BackupSummary localBackup={createBackup()} remoteBackup={githubStatus.remoteBackup} palette={p} labels={{ local: t.githubSummaryLocal, github: "GitHub", studyTime: t.githubSummaryTime, lessons: t.githubSummaryLessons, records: t.githubSummaryRecords, hours: t.hoursShort, minutes: t.minutesShort }} />
                  <BackupDiff before={backupDiffText(createBackup())} after={backupDiffText(githubStatus.remoteBackup)} palette={p} maxHeight="30vh" />
                </div>}
                {githubRepositoryOptions.length > 1 && <label style={{ display: "block", marginBottom: 10, fontSize: 13 }}>
                  <span style={{ display: "block", marginBottom: 5 }}>{t.githubRepoLabel}</span>
                  <select value={githubRepository?.fullName ?? ""} onChange={event => {
                    const selected = githubRepositoryOptions.find(item => item.fullName === event.target.value) ?? null;
                    setGithubRepository(selected);
                    if (selected) localStorage.setItem(GITHUB_BACKUP_REPOSITORY_KEY, selected.fullName);
                    setGithubStatusRefresh(value => value + 1);
                  }} style={{ boxSizing: "border-box", width: "100%", padding: "8px 10px", color: p.fg, background: p.bg, border: `1px solid ${p.divider}`, borderRadius: 6 }}>
                    <option value="">{t.githubChooseRepository}</option>
                    {githubRepositoryOptions.map(repository => <option key={repository.fullName} value={repository.fullName}>{repository.fullName}</option>)}
                  </select>
                </label>}
                <label htmlFor="github-backup-token" style={{ display: "block", marginBottom: 6, fontSize: 13 }}>{t.githubToken}</label>
                <input id="github-backup-token" type="password" autoComplete="off" value={githubTokenDraft} onChange={event => { setGithubTokenDraft(event.target.value); setGithubRepository(null); setGithubRepositoryOptions([]); setGithubStatus({ kind: "missing-token" }); }} placeholder="github_pat_…" style={{ boxSizing: "border-box", width: "100%", padding: "9px 10px", color: p.fg, background: p.bg, border: `1px solid ${p.divider}`, borderRadius: 6 }} />
                <div style={{ marginTop: 6, fontSize: 12, color: p.fgMuted }}>{t.githubTokenHint} · <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noreferrer" style={{ color: p.fg }}>{t.githubTokenLink}</a></div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 14 }}>
                  {githubTokenDraft.trim() && githubTokenDraft.trim() !== (localStorage.getItem(GITHUB_BACKUP_TOKEN_KEY) ?? "") && <button type="button" onClick={saveGitHubToken} disabled={githubSyncBusy} style={lnk}>{t.save}</button>}
                  <button type="button" onClick={clearGitHubSettings} disabled={githubSyncBusy} style={lnk}>{t.githubClear}</button>
                  <button type="button" onClick={() => void loadFromGitHub()} disabled={githubSyncBusy || !githubRepository} style={lnk}>{t.githubLoad}</button>
                  <button type="button" onClick={() => void saveToGitHub()} disabled={githubSyncBusy || !githubRepository} style={lnk}>{t.githubSave}</button>
                </div>
              </>}
              {githubSyncBusy && <div role="status" style={{ marginTop: 10, fontSize: 12, color: p.fgMuted }}>…</div>}
              {githubSyncStatus && <div role="status" style={{ marginTop: 10, fontSize: 12, color: p.fgMuted, overflowWrap: "anywhere" }}>{githubSyncStatus}</div>}
            </section>
          </div>}
          <section style={{ marginBottom: 18 }}>
            <div style={{ color: p.fgMuted, fontSize: 12 }}>{t.activity} · {t.last30Days}</div>
            <DailyTotalsHistogram studySecondsByDate={allStudySecondsByDate} lessonCreatedOnDates={lessonCreatedOnDates} today={todayStudyDate} label={`${t.activity} · ${t.last30Days}`} minutesShort={t.minutesShort} lessonCreatedLabel={t.lessonCreated} locale={getLang() === "ru" ? "ru-RU" : "en-US"} color={p.fgMuted} mutedColor={p.fgVeryMuted} dotColor={p.fg} backgroundColor={p.bg} />
          </section>
          <div>
            {allHomeWords.length > 0 && <button type="button" onClick={() => openLessonFromHome(COMPLEX_LESSON_ID)}
              aria-label={`${t.complexLesson}. ${t.size} ${allHomeWords.length} (${complexWordCount})`}
              style={{ display: "block", width: "100%", textAlign: "left", padding: "10px 0", color: p.fg, background: "none", border: "none", cursor: "pointer" }}>
              <span style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 12, fontSize: 14 }}>
                <span>{t.complexLesson}</span>
                <span style={{ color: p.fgMuted, fontSize: 12, whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
                  {t.size} {allHomeWords.length} ({complexWordCount}) · {t.total} {complexTotalMinutes} {t.minutesShort}
                  {complexRecency && <> · {complexLastDayMinutes} {t.minutesShort} {complexRecency}</>}
                </span>
              </span>
              <ActivityHistogram studySecondsByDate={complexStudySecondsByDate} today={todayStudyDate} label={t.activity} minutesShort={t.minutesShort} color={p.fgMuted} mutedColor={p.fgVeryMuted} />
            </button>}
            {sortedLessons.map((lesson, index) => <LessonCard key={lesson.id} lesson={lesson} rank={sortedLessons.length - index} today={todayStudyDate} now={clockNow} t={t} p={p} onClick={() => openLessonFromHome(lesson.id)} />)}
          </div>
        </main>
        {CHANGELOG_ENTRIES.length > 0 && <div className="changelog-bar" aria-hidden={!isAtTop} style={{ position: "fixed", zIndex: 50, right: 0, bottom: 0, left: 0, paddingBottom: "env(safe-area-inset-bottom)", background: p.bg, borderTop: `1px solid ${p.fgVeryMuted}`, opacity: isAtTop ? 1 : 0, transform: isAtTop ? "translateY(0)" : "translateY(100%)", pointerEvents: isAtTop ? "auto" : "none" }}>
          <div style={{ maxWidth: settings.maxWidth, margin: "0 auto", padding: "1px 0.5rem" }}>
            <button type="button" disabled={!isAtTop} onClick={() => setChangelogOpen(true)} title={`${CHANGELOG_ENTRIES[0].version} · ${CHANGELOG_ENTRIES[0].date} — ${CHANGELOG_ENTRIES[0].description}`}
              aria-label={`Open changelog. Latest version ${CHANGELOG_ENTRIES[0].version}, ${CHANGELOG_ENTRIES[0].date}: ${CHANGELOG_ENTRIES[0].description}`}
              style={{ display: "flex", alignItems: "center", gap: 8, width: "100%", minHeight: 22, padding: 0, border: 0, background: "transparent", color: p.fg, textAlign: "left", cursor: "pointer", fontSize: 14 }}>
              <span style={{ flex: "0 0 auto", color: p.fgMuted, fontVariantNumeric: "tabular-nums" }}>{CHANGELOG_ENTRIES[0].version}</span>
              <time dateTime={CHANGELOG_ENTRIES[0].date} style={{ flex: "0 0 auto", color: p.fgMuted, fontVariantNumeric: "tabular-nums" }}>{CHANGELOG_ENTRIES[0].date}</time>
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{CHANGELOG_ENTRIES[0].description}</span>
            </button>
          </div>
        </div>}
        {changelogOpen && <div role="dialog" aria-modal="true" aria-labelledby="changelog-title" onClick={event => { if (event.target === event.currentTarget) setChangelogOpen(false); }} onKeyDown={event => { if (event.key === "Escape") setChangelogOpen(false); }}
          style={{ position: "fixed", inset: 0, zIndex: 100, overflowY: "auto", background: p.bg, color: p.fg, padding: "24px 16px" }}>
          <section style={{ width: "min(640px, 100%)", margin: "0 auto" }}>
            <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 16, marginBottom: 24 }}>
              <h2 id="changelog-title" style={{ margin: 0, fontSize: 18, fontWeight: 500 }}>Changelog</h2>
              <button type="button" autoFocus onClick={() => setChangelogOpen(false)} style={{ ...lnk, color: p.fgMuted }}>Close</button>
            </header>
            <ol style={{ display: "grid", gap: 16, margin: 0, padding: 0, listStyle: "none" }}>
              {CHANGELOG_ENTRIES.map(entry => <li key={entry.version} style={{ display: "grid", gridTemplateColumns: "max-content max-content 1fr", gap: "4px 12px", fontSize: 14, lineHeight: 1.5 }}>
                <span style={{ color: p.fgMuted, fontVariantNumeric: "tabular-nums" }}>{entry.version}</span>
                <time dateTime={entry.date} style={{ color: p.fgMuted, fontVariantNumeric: "tabular-nums" }}>{entry.date}</time>
                <span>{entry.description}</span>
              </li>)}
            </ol>
          </section>
        </div>}
        {createLessonOpen && <div role="dialog" aria-modal="true" aria-label={t.newLesson} style={{ position: "fixed", inset: 0, zIndex: 100, background: "#0008", display: "grid", placeItems: "center", padding: 16 }}>
          <form onSubmit={event => { event.preventDefault(); createLesson(); }} style={{ width: "min(360px, 100%)", padding: 20, background: p.settingsBg, border: `1px solid ${p.menuBorder}`, color: p.fg, display: "flex", flexDirection: "column", gap: 12 }}>
            <strong>{t.newLesson}</strong>
            <input autoFocus value={newLessonName} onChange={event => setNewLessonName(event.target.value)} placeholder={t.lessonNamePlaceholder} required style={{ padding: 8, color: p.fg, background: p.bg, border: `1px solid ${p.fgVeryMuted}` }} />
            <label style={{ display: "flex", gap: 8, alignItems: "center" }}><input type="checkbox" checked={copyLesson} onChange={event => setCopyLesson(event.target.checked)} />{t.copyLesson}</label>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 12 }}>
              <button type="button" onClick={() => setCreateLessonOpen(false)} style={lnk}>{t.cancel}</button>
              <button type="submit" style={lnk}>{t.create}</button>
            </div>
          </form>
        </div>}
      </>
    );
  }

  return (
    <>
      {firebaseSyncPanel}
      <style>{`
        body { background: ${p.bg}; color: ${p.fg}; }
        .zc { padding: 1.5rem; padding-bottom: 100vh; max-width: ${settings.maxWidth}px; margin: 0 auto; }
        @media (max-width: 600px) { .zc { padding: 1.5rem 0.75rem; padding-bottom: 100vh; } }
        details.zs { interpolate-size: allow-keywords; }
        details.zs > summary { list-style: none; display: flex; align-items: center; justify-content: space-between; }
        details.zs > summary::-webkit-details-marker { display: none; }
        details.zs::details-content {
          height: 0; opacity: 0; overflow: clip;
          transition: height 240ms ease, opacity 180ms ease, content-visibility 240ms allow-discrete;
        }
        details.zs[open]::details-content { height: auto; opacity: 1; }
        .vocab-settings-panel { display: grid; overflow: hidden; transition: grid-template-rows 240ms ease, opacity 180ms ease, margin-bottom 240ms ease; }
        .vocab-settings-panel__content { min-height: 0; overflow: hidden; }
        @media (prefers-reduced-motion: reduce) { details.zs::details-content, .vocab-settings-panel, .source-blur-transition { transition: none; } }
        .zw { display: flex; }
        .source-blur-transition { transition: filter 160ms ease; }
        .answer-reveal { position: relative; }
        .answer-reveal__line { position: relative; display: grid; grid-template-rows: 0fr; min-height: 1em; transition: grid-template-rows ${REVEAL_TRANSITION_MS}ms ease; }
        .answer-reveal__line.is-open { grid-template-rows: 1fr; }
        .answer-reveal__content { display: block; min-height: 0; overflow: hidden; opacity: 0; transform: translateY(-2px); transition: opacity 150ms ease, transform ${REVEAL_TRANSITION_MS}ms ease; }
        .answer-reveal__line.is-open .answer-reveal__content { opacity: 1; transform: translateY(0); }
        .answer-reveal__placeholder { position: absolute; left: 0; top: 50%; width: 4em; height: 0.6em; transform: translateY(-50%); transition: opacity 120ms ease; }
        .answer-reveal__line.is-open .answer-reveal__placeholder { opacity: 0; }
        @media (prefers-reduced-motion: reduce) { .answer-reveal__line, .answer-reveal__content, .answer-reveal__placeholder { transition: none; } }
        @media (max-width: 600px) { .zw { display: none; } }
      `}</style>

      <div className="zc">
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, marginBottom: "1rem" }}>
          <select aria-label={t.lesson} value={isComplexLesson ? COMPLEX_LESSON_ID : activeLesson.id} onChange={event => {
            if (event.target.value === "__home__") {
              openHome();
              return;
            }
            openLesson(event.target.value, true);
          }} style={{ maxWidth: "70%", padding: "6px 8px", color: p.fg, background: p.bg, border: `1px solid ${p.fgVeryMuted}` }}>
            <option value="__home__">{t.lesson}</option>
            <option value={COMPLEX_LESSON_ID}>{t.complexLesson}</option>
            {sortedLessons.map((lesson, index) => <option key={lesson.id} value={lesson.id}>{sortedLessons.length - index}. {lesson.name} — {lessonStudySummary(lesson, todayStudyDate, clockNow, t)}</option>)}
          </select>
          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <button type="button" onClick={() => { sessionStorage.setItem(FIREBASE_SYNC_OPEN_KEY, "1"); setFirebaseSyncOpen(true); }} style={lnk}>{t.firebaseSync}</button>
            {!isComplexLesson && <button type="button" onClick={() => { setNewLessonName(activeLesson.name); setLessonDetailsOpen(true); }} style={lnk}>{t.details}</button>}
          </div>
        </div>

        {lessonDetailsOpen && <div role="dialog" aria-modal="true" aria-label={t.lessonDetails} onClick={event => { if (event.target === event.currentTarget) cancelLessonName(); }} style={{ position: "fixed", inset: 0, zIndex: 100, background: "#0008", display: "grid", placeItems: "center", padding: 16 }}>
          <form onSubmit={event => { event.preventDefault(); saveLessonName(); }} style={{ width: "min(480px, 100%)", maxHeight: "85vh", overflowY: "auto", padding: 20, background: p.settingsBg, border: `1px solid ${p.menuBorder}`, color: p.fg, display: "flex", flexDirection: "column", gap: 14 }}>
            <strong>{t.lessonDetails}</strong>
            <label style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <span style={{ color: p.fgMuted }}>{t.lessonName}</span>
              <input value={newLessonName} onChange={event => setNewLessonName(event.target.value)} required style={{ padding: 8, color: p.fg, background: p.bg, border: `1px solid ${p.fgVeryMuted}` }} />
            </label>
            <div style={{ display: "grid", gridTemplateColumns: "auto 1fr", gap: "6px 12px", fontSize: 13 }}>
              <span style={{ color: p.fgMuted }}>{t.created}:</span><span>{formatDateTime(activeLesson.createdAt, getLang() === "ru" ? "ru-RU" : "en-US")}</span>
              <span style={{ color: p.fgMuted }}>{t.updated}:</span><span>{formatDateTime(activeLesson.updatedAt, getLang() === "ru" ? "ru-RU" : "en-US")}</span>
            </div>
            <div>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
                <thead><tr style={{ color: p.fgMuted, textAlign: "left" }}>
                  <th style={{ padding: "6px 8px 6px 0", fontWeight: "normal" }}>{t.date}</th>
                  <th style={{ padding: "6px 0", fontWeight: "normal", textAlign: "right" }}>{t.duration}</th>
                </tr></thead>
                <tbody>
                  {Object.entries(activeLesson.studySecondsByDate ?? {}).filter(([, seconds]) => seconds > MIN_VISIBLE_STUDY_SECONDS).sort(([dateA], [dateB]) => dateB.localeCompare(dateA)).map(([date, seconds]) => (
                    <tr key={date} style={{ borderTop: `1px solid ${p.divider}` }}>
                      <td style={{ padding: "7px 8px 7px 0" }}>{formatStudyDate(date, getLang() === "ru" ? "ru-RU" : "en-US")}</td>
                      <td style={{ padding: "7px 0", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{Math.round(seconds / 60)} {t.minutesShort}</td>
                    </tr>
                  ))}
                  {Object.values(activeLesson.studySecondsByDate ?? {}).every(seconds => seconds <= MIN_VISIBLE_STUDY_SECONDS) && <tr><td colSpan={2} style={{ padding: "8px 0", color: p.fgMuted }}>{t.noStudyTime}</td></tr>}
                </tbody>
              </table>
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", gap: 12 }}>
              <button type="button" disabled={lessonState.lessons.length <= 1} onClick={deleteCurrentLesson}
                style={{ ...lnk, color: "#c0392b", opacity: lessonState.lessons.length <= 1 ? 0.4 : 1 }}>{t.deleteLesson}</button>
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 12 }}>
                <button type="button" onClick={cancelLessonName} style={lnk}>{t.cancel}</button>
                <button type="submit" style={lnk}>{t.ok}</button>
              </div>
            </div>
          </form>
        </div>}

        {createLessonOpen && <div role="dialog" aria-modal="true" aria-label={t.newLesson} style={{ position: "fixed", inset: 0, zIndex: 100, background: "#0008", display: "grid", placeItems: "center", padding: 16 }}>
          <form onSubmit={event => { event.preventDefault(); createLesson(); }} style={{ width: "min(360px, 100%)", padding: 20, background: p.settingsBg, border: `1px solid ${p.menuBorder}`, color: p.fg, display: "flex", flexDirection: "column", gap: 12 }}>
            <strong>{t.newLesson}</strong>
            <input autoFocus value={newLessonName} onChange={event => setNewLessonName(event.target.value)} placeholder={t.lessonNamePlaceholder} required style={{ padding: 8, color: p.fg, background: p.bg, border: `1px solid ${p.fgVeryMuted}` }} />
            <label style={{ display: "flex", gap: 8, alignItems: "center" }}><input type="checkbox" checked={copyLesson} onChange={event => setCopyLesson(event.target.checked)} />{t.copyLesson}</label>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 12 }}>
              <button type="button" onClick={() => setCreateLessonOpen(false)} style={lnk}>{t.cancel}</button>
              <button type="submit" style={lnk}>{t.create}</button>
            </div>
          </form>
        </div>}

        {/* Sticky settings / progress header */}
        <div style={{ position: "sticky", top: 0, zIndex: 20, display: "grid", gridTemplateColumns: "repeat(5, minmax(0, 1fr))", alignItems: "center", gap: 8, padding: "8px 0", marginBottom: settingsOpen ? "0.5rem" : "1.25rem", background: p.bg, borderBottom: `1px solid ${p.divider}` }}>
          <button type="button" aria-expanded={settingsOpen} aria-controls="vocab-settings-panel" onClick={() => {
            if (!settingsOpen && window.scrollY > 1) animateScrollTo(0, SCROLL_TO_TOP_DURATION_MS);
            setSettingsOpen(open => !open);
          }}
            style={{ background: "none", border: "none", padding: 0, justifySelf: "start", cursor: "pointer", color: p.fgMuted, fontSize: 13, textAlign: "left" }}>{t.settings}</button>
          <div style={{ display: "contents", color: p.fg, fontSize: 12, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>
            <span role="timer" aria-live="off" data-testid="vocab-lesson-duration" title={t.duration} aria-label={`${t.duration}: ${formatTimerDuration(lessonStudySeconds)}`} style={{ justifySelf: "center" }}>
              {formatTimerDuration(lessonStudySeconds)}
            </span>
            <div role="status" aria-live="polite" aria-label={`${revealedCount}/${totalCount} · ${pct}%`} style={{ display: "flex", gap: 10, justifySelf: "center" }}>
              <span data-testid="vocab-progress-count">{revealedCount}/{totalCount}</span>
              <span data-testid="vocab-progress-percent">{pct}%</span>
            </div>
            <span role="timer" aria-live="off" data-testid="vocab-since-reveal" title={t.sinceReveal} aria-label={`${t.sinceReveal}: ${sinceRevealSeconds === null ? "—" : formatTimerDuration(sinceRevealSeconds)}`} style={{ justifySelf: "center" }}>
              {sinceRevealSeconds === null ? "—" : formatTimerDuration(sinceRevealSeconds)}
            </span>
          </div>
          <button type="button" data-testid="button-toggle-all" title={t.revealNextHint} onClick={toggleAll}
            style={{ ...lnk, justifySelf: "end", textDecoration: "none", color: p.fgMuted, fontSize: 13 }}>
            {allRevealed ? t.hideAll : t.showAll}
          </button>
        </div>

        <div id="vocab-settings-panel" className="vocab-settings-panel" aria-hidden={!settingsOpen} inert={!settingsOpen}
          style={{ gridTemplateRows: settingsOpen ? "1fr" : "0fr", opacity: settingsOpen ? 1 : 0, marginBottom: settingsOpen ? "1.25rem" : 0, pointerEvents: settingsOpen ? "auto" : "none" }}>
          <div className="vocab-settings-panel__content" style={{ paddingTop: "0.4rem", display: "flex", flexDirection: "column", gap: "0.7rem", fontSize: 13 }}>
            {/* Frequently used controls */}
            <label style={lbl}>
              <span style={{ width: 120 }}>{t.randomOrder}</span>
              <input data-testid="input-randomize" type="checkbox" checked={randomize}
                onChange={e => handleRandomize(e.target.checked)} />
            </label>

            {isComplexLesson && <div style={{ ...lbl, alignItems: "flex-start" }}>
              <span style={{ width: 120 }}>{t.complexSort}</span>
              <div role="radiogroup" aria-label={t.complexSort} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {([
                  ["original", t.sortOriginal],
                  ["easy", t.sortEasy],
                  ["hard", t.sortHard],
                ] as [ComplexSort, string][]).map(([sort, label]) => (
                  <label key={sort} style={{ display: "flex", alignItems: "center", gap: 4, cursor: randomize ? "default" : "pointer", color: randomize ? p.fgVeryMuted : p.fg }}>
                    <input type="radio" name="complex-sort" value={sort} checked={settings.complexSort === sort}
                      disabled={randomize} onChange={() => setSettings(current => ({ ...current, complexSort: sort }))} />
                    {label}
                  </label>
                ))}
              </div>
            </div>}

            {!isComplexLesson && <label style={lbl}>
              <span style={{ width: 120 }}>{t.reverseTranslation}</span>
              <input type="checkbox" checked={isInverted(wordsText)}
                onChange={event => {
                  updateActiveLesson(lesson => ({ ...lesson, wordsText: setInverted(lesson.wordsText, event.target.checked) }));
                  lastAutoRevealedKeyRef.current = null;
                  setRevealed(new Set());
                  setPartialReveals(new Map());
                  setAllRevealed(false);
                }} />
            </label>}

            <label style={lbl}>
              <span style={{ width: 120 }}>{t.complexityFilter}</span>
              <input data-testid="input-filter" type="range" min={0} max={Math.max(1, maxComplexity)} step={1} value={activeFilterLevel}
                disabled={maxComplexity === 0}
                onChange={e => setFilterLevel(+e.target.value)} style={{ flex: 1 }} />
              <span style={{ width: 36, color: activeFilterLevel > 0 ? p.fg : p.fgVeryMuted }}>{activeFilterLevel}</span>
            </label>

            {!isComplexLesson && <>
              {/* Source data */}
              <div>
                <div style={{ marginBottom: "0.4rem", color: p.fgMuted }}>{t.wordListHint}</div>
                <NumberedTextarea value={wordsText} onChange={text => updateActiveLesson(lesson => ({ ...lesson, wordsText: text }))} onBlur={() => {}} onReveal={() => setSourceRevealed(true)} sourceRevealed={sourceRevealed} p={p} maxHeight={220} />
              </div>
            </>}

            <details className="zs">
              <summary style={{ cursor: "pointer", userSelect: "none", color: p.fgMuted }}>{t.detailedSettings}</summary>
              <div style={{ paddingTop: "0.7rem", display: "flex", flexDirection: "column", gap: "0.7rem" }}>
                <div role="radiogroup" aria-label={t.viewMode} style={lbl}>
                  <span style={{ width: 120 }}>{t.viewMode}</span>
                  {([ ["auto", t.autoViewMode], ["table", t.tableView], ["chat", t.chatView] ] as [ViewMode, string][]).map(([mode, label]) => (
                    <label key={mode} style={{ display: "flex", alignItems: "center", gap: 4 }}>
                      <input type="radio" name="view-mode" value={mode} checked={settings.viewModePreference === mode}
                        onChange={() => setSettings(current => ({ ...current, viewModePreference: mode }))} />
                      {label}
                    </label>
                  ))}
                </div>

                <label style={lbl}>
                  <span style={{ width: 120 }}>{t.theme}</span>
                  <span style={{ display: "flex", gap: "1rem", alignItems: "center", flexWrap: "wrap" }}>
                    {(["day", "night", "auto"] as Theme[]).map(themeKey => (
                      <label key={themeKey} style={{ display: "flex", alignItems: "center", gap: 4, cursor: "pointer", color: p.fg }}>
                        <input type="radio" name="theme" value={themeKey} checked={settings.theme === themeKey}
                          onChange={() => setSettings(s => ({ ...s, theme: themeKey }))} />
                        {{ day: t.themeDay, night: t.themeNight, auto: t.themeAuto }[themeKey]}
                      </label>
                    ))}
                    <label style={{ display: "flex", alignItems: "center", gap: 4, cursor: "pointer", color: p.fgMuted, borderLeft: `1px solid ${p.fgVeryMuted}`, paddingLeft: "1rem", marginLeft: "0.25rem" }}>
                      <input type="checkbox" checked={settings.soft}
                        onChange={e => setSettings(s => ({ ...s, soft: e.target.checked }))} />
                      {t.soft}
                    </label>
                  </span>
                </label>

                <label style={lbl}>
                  <span style={{ width: 120 }}>{t.forcePortrait}</span>
                  <input type="checkbox" checked={settings.forcePortrait} onChange={event => changePortraitPreference(event.target.checked)} />
                </label>
                <div style={{ marginTop: -6, color: portraitModeStatus ? p.fgMuted : p.fgVeryMuted, fontSize: 12 }} role={portraitModeStatus ? "status" : undefined}>{portraitModeStatus || t.portraitModeHint}</div>

                <label style={lbl}>
                  <span style={{ width: 120 }}>{t.fontSize}</span>
                  <input data-testid="input-font-size" type="range" min={8} max={32} value={settings.fontSize}
                    onChange={e => setSettings(s => ({ ...s, fontSize: +e.target.value }))} style={{ flex: 1 }} />
                  <span style={{ width: 36, color: p.fgMuted }}>{settings.fontSize}px</span>
                </label>

                <label style={lbl}>
                  <span style={{ width: 120 }}>{t.rowSpacing}</span>
                  <input data-testid="input-row-spacing" type="range" min={1} max={32} value={settings.rowSpacing}
                    onChange={e => setSettings(s => ({ ...s, rowSpacing: +e.target.value }))} style={{ flex: 1 }} />
                  <span style={{ width: 36, color: p.fgMuted }}>{settings.rowSpacing}px</span>
                </label>

                <label style={lbl}>
                  <span style={{ width: 120 }}>{t.autoScroll}</span>
                  <input type="checkbox" checked={settings.autoScroll} onChange={event => {
                    if (!event.target.checked && revealScrollFrameRef.current !== null) {
                      cancelAnimationFrame(revealScrollFrameRef.current);
                      revealScrollFrameRef.current = null;
                      revealScrollTargetRef.current = null;
                    }
                    setSettings(s => ({ ...s, autoScroll: event.target.checked }));
                  }} />
                </label>

                <label style={lbl}>
                  <span style={{ width: 120 }}>{t.showRevealButton}</span>
                  <input type="checkbox" checked={settings.showRevealButton}
                    onChange={event => setSettings(s => ({ ...s, showRevealButton: event.target.checked }))} />
                </label>

                <label style={lbl}>
                  <span style={{ width: 120 }}>{t.revealButtonSize}</span>
                  <input type="number" min={MIN_REVEAL_BUTTON_SIZE} max={MAX_REVEAL_BUTTON_SIZE} value={revealButtonSizeDraft}
                    onChange={event => setRevealButtonSizeDraft(event.target.value)}
                    onBlur={() => {
                      const value = Number(revealButtonSizeDraft);
                      const size = revealButtonSizeDraft.trim() && Number.isFinite(value)
                        ? Math.round(Math.min(MAX_REVEAL_BUTTON_SIZE, Math.max(MIN_REVEAL_BUTTON_SIZE, value)))
                        : settings.revealButtonSize;
                      setRevealButtonSizeDraft(String(size));
                      setSettings(s => ({ ...s, revealButtonSize: size }));
                    }}
                    style={{ width: 76, padding: "4px 6px", color: p.fg, background: p.bg, border: `1px solid ${p.fgVeryMuted}` }} />
                </label>

                <label className="zw" style={lbl}>
                  <span style={{ width: 120 }}>{t.width}</span>
                  <input type="range" min={400} max={1400} step={20} value={settings.maxWidth}
                    onChange={e => setSettings(s => ({ ...s, maxWidth: +e.target.value }))} style={{ flex: 1 }} />
                  <span style={{ width: 36, color: p.fgMuted }}>{settings.maxWidth}</span>
                </label>


              </div>
            </details>
          </div>
        </div>

        {viewMode === "table" ? <table style={{ width: "100%", tableLayout: "fixed", borderCollapse: "collapse", fontSize: settings.fontSize }}>
          <thead>
            <tr style={{ fontSize: 11, textTransform: "uppercase", letterSpacing: "0.1em", color: p.fg }}>
              <th style={{ textAlign: "left", fontWeight: "normal", paddingBottom: "0.5em", paddingRight: "1em", lineHeight: 1 }}>{inverted ? secondLanguage : firstLanguage}</th>
              <th title={t.complexity} aria-label={t.complexity} style={{ width: Math.max(32, settings.fontSize * 1.4), textAlign: "center", fontWeight: "normal", paddingBottom: "0.5em", lineHeight: 1 }}>#</th>
              <th style={{ textAlign: "left", fontWeight: "normal", paddingBottom: "0.5em", paddingLeft: "1em", lineHeight: 1 }}>{inverted ? firstLanguage : secondLanguage}</th>
            </tr>
          </thead>
          <tbody>
            {displayWords.map((word, index) => {
              const previousWord = displayWords[index - 1];
              const nextWord = displayWords[index + 1];
              const startsNewGroup = Boolean(previousWord && previousWord.group !== word.group);
              const startsLinkedGroup = Boolean(nextWord?.joinWithPrevious && !word.joinWithPrevious);
              const endsLinkedGroup = Boolean(word.joinWithPrevious && !nextWord?.joinWithPrevious);
              const borderTop = startsNewGroup || startsLinkedGroup ? `1px solid ${p.fgMuted}` : cell.borderTop;
              const borderBottom = endsLinkedGroup ? `1px solid ${p.fgMuted}` : undefined;
              const editInfo = editInfoForWord(word);
              return <tr key={word.key ?? word.id} data-testid={`row-word-${word.id}`}>
                <td style={{ ...cell, borderTop, borderBottom, paddingRight: "1em", color: p.fg, overflowWrap: "anywhere" }}>{renderPrompt(word)}</td>
                <td style={{ ...cell, borderTop, borderBottom, textAlign: "center", padding: 0 }}>
                  <CounterCell rk={word.key ?? String(word.id)} count={word.complexity} onInc={inc} onDec={dec} onReset={reset} onResetAll={resetAll} onEdit={editWord} editText={editInfo.text} editSeparator={editInfo.separator} rowPadding={settings.rowSpacing} fontSize={settings.fontSize} p={p} />
                </td>
                <td data-testid={`cell-spanish-${word.id}`} style={{ ...cell, borderTop, borderBottom, paddingLeft: "1em", color: p.fg, overflowWrap: "anywhere" }}>{renderAnswer(word)}</td>
              </tr>;
            })}
          </tbody>
        </table> : <div role="list" style={{ fontSize: settings.fontSize }}>
          {displayWords.map((word, index) => {
            const previousWord = displayWords[index - 1];
            const nextWord = displayWords[index + 1];
            const startsNewGroup = Boolean(previousWord && previousWord.group !== word.group);
            const startsLinkedGroup = Boolean(nextWord?.joinWithPrevious && !word.joinWithPrevious);
            const endsLinkedGroup = Boolean(word.joinWithPrevious && !nextWord?.joinWithPrevious);
            const borderTop = startsNewGroup || startsLinkedGroup ? `1px solid ${p.fgMuted}` : cell.borderTop;
            const borderBottom = endsLinkedGroup ? `1px solid ${p.fgMuted}` : undefined;
            const editInfo = editInfoForWord(word);
            return <div key={word.key ?? word.id} role="listitem" data-testid={`row-word-${word.id}`}
              style={{ padding: `${settings.rowSpacing / 2}px 0`, lineHeight: 1, borderTop, borderBottom, userSelect: "none", WebkitUserSelect: "none" }}>
              <div style={{ display: "flex", alignItems: "flex-start", gap: 8 }}>
                <div style={{ minWidth: 0, flex: "1 1 auto", color: p.fg, overflowWrap: "anywhere" }}>{renderPrompt(word)}</div>
                <div style={{ flex: `0 0 ${Math.max(44, settings.fontSize * 1.4)}px` }}>
                  <CounterCell rk={word.key ?? String(word.id)} count={word.complexity} onInc={inc} onDec={dec} onReset={reset} onResetAll={resetAll} onEdit={editWord} editText={editInfo.text} editSeparator={editInfo.separator} rowPadding={0} fontSize={settings.fontSize} p={p} touchTarget />
                </div>
              </div>
              <div data-testid={`cell-spanish-${word.id}`} style={{ marginTop: brLineGap, marginLeft: "1em", color: p.fg, overflowWrap: "anywhere" }}>{renderAnswer(word)}</div>
            </div>;
          })}
        </div>}
        <label data-testid="exclude-revealed-filter" style={{ display: "inline-flex", alignItems: "center", gap: 8, marginTop: 16, color: p.fgMuted, cursor: "pointer" }}>
          <input type="checkbox" checked={excludeRevealed} onChange={event => {
            updateExcludeRevealed(event.target.checked);
            window.scrollTo({ top: 0, behavior: "smooth" });
          }} />
          {t.isolateClosed} ({isolateClosedCount})
        </label>
        {!isComplexLesson && currentLessonIndex >= 0 && sortedLessons.length > 1 && <nav aria-label={`${t.nextLesson} / ${t.home} / ${t.previousLesson}`} style={{ display: "flex", flexDirection: "column", gap: 32, marginTop: 40 }}>
          {currentLessonIndex < sortedLessons.length - 1 && <section>
            <div style={{ color: p.fgMuted, fontSize: 12 }}>{t.nextLesson}</div>
            <LessonCard key={sortedLessons[currentLessonIndex + 1].id} lesson={sortedLessons[currentLessonIndex + 1]} rank={sortedLessons.length - currentLessonIndex - 1} today={todayStudyDate} now={clockNow} t={t} p={p} padding="0 0 16px" onClick={() => {
              openLesson(sortedLessons[currentLessonIndex + 1].id);
            }} />
          </section>}
          <section>
            <div style={{ color: p.fgMuted, fontSize: 12 }}>{t.home}</div>
            <button type="button" onClick={() => {
              openHome();
              animateScrollTo(0, SCROLL_TO_TOP_DURATION_MS);
            }} style={{ display: "block", width: "100%", textAlign: "left", padding: "0 0 16px", color: p.fg, background: "none", border: "none", cursor: "pointer" }}>
              <span style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 12, fontSize: 14, lineHeight: 1.2 }}>
                <span>{t.returnHome}</span>
              </span>
            </button>
          </section>
          {currentLessonIndex > 0 && <section>
            <div style={{ color: p.fgMuted, fontSize: 12 }}>{t.previousLesson}</div>
            <LessonCard key={sortedLessons[currentLessonIndex - 1].id} lesson={sortedLessons[currentLessonIndex - 1]} rank={sortedLessons.length - currentLessonIndex + 1} today={todayStudyDate} now={clockNow} t={t} p={p} padding="0 0 16px" onClick={() => {
              openLesson(sortedLessons[currentLessonIndex - 1].id);
            }} />
          </section>}
        </nav>}
      </div>
      {settings.showRevealButton && displayWords.length > 0 && !createLessonOpen && !lessonDetailsOpen && <button
        type="button"
        aria-label={revealButtonLabel}
        data-reveal-control
        title={revealButtonTitle}
        onClick={event => {
          if (suppressRevealButtonClickRef.current) {
            suppressRevealButtonClickRef.current = false;
            event.preventDefault();
            return;
          }
          handleRevealControlAction();
        }}
        onPointerDown={startRevealButtonDrag}
        onPointerMove={moveRevealButton}
        onPointerUp={finishRevealButtonDrag}
        onPointerCancel={finishRevealButtonDrag}
        style={{ position: "fixed", left: revealButtonPosition ? `${revealButtonPosition.left}px` : undefined, top: revealButtonPosition ? `${revealButtonPosition.top}px` : undefined, right: revealButtonPosition ? "auto" : "max(16px, env(safe-area-inset-right, 0px))", bottom: revealButtonPosition ? "auto" : "max(16px, env(safe-area-inset-bottom, 0px))", zIndex: 50, width: revealButtonSize, height: revealButtonSize, border: `1px solid ${p.fgMuted}`, borderRadius: "50%", background: p.fg, color: p.bg, boxShadow: "0 2px 10px #0003", display: "flex", alignItems: "center", justifyContent: "center", gap: Math.max(2, revealButtonSize * 0.02), lineHeight: 1, cursor: "grab", touchAction: "none", userSelect: "none", transition: "transform 150ms ease" }}
      ><span aria-hidden="true" style={{ display: "inline-flex", alignItems: "center", lineHeight: 1, fontSize: revealButtonSize * 0.38 }}>{revealButtonIcon}</span><span aria-hidden="true" style={{ display: "inline-flex", alignItems: "center", lineHeight: 1, fontSize: Math.max(10, revealButtonSize * 0.18), fontVariantNumeric: "tabular-nums", transform: `translateY(${revealButtonSize * 0.02}px)` }}>{unrevealedCount}</span></button>}
    </>
  );
}
