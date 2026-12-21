import { useEffect, useRef, useState } from "react";
import type { User } from "firebase/auth";
import { diffArrays } from "diff";
import { BackupDiff } from "./BackupDiff";
import { DeploymentStatus, type DeploymentInfo } from "../../components/DeploymentStatus";
import { parseWords } from "./model";
import { createFirebaseAccount, getFirebaseDevice, getFirebaseDeviceNames, observeFirebaseBackup, observeFirebaseSyncEvents, observeFirebaseUser, recordFirebaseSyncEvent, saveFirebaseBackup, saveFirebaseDevice, signInFirebaseAccount, signInFirebaseGoogle, signOutFirebaseAccount, type FirebaseDevice, type FirebaseSyncEvent } from "./firebaseSync";

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue((value as Record<string, unknown>)[key])]));
  return value;
}

function fingerprint(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return JSON.stringify(value ?? {});
  const { exportedAt: _exportedAt, ...data } = value as Record<string, unknown>;
  return JSON.stringify(stableValue(data));
}

function withoutStudyStats(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  const source = value as Record<string, any>;
  return {
    ...source,
    lessons: backupLessons(value).map(lesson => {
      const { studySecondsByDate: _study, lastStudiedAt: _last, ...rest } = lesson;
      return rest;
    }),
    complexStudySecondsByDate: undefined,
    complexLastStudiedAt: undefined,
  };
}

type SyncDetail = { direction: "received" | "sent" | "merged" | "matched" | "conflict"; name: string; cards: number; difficultyCards: number; totalCards: number };
function backupLessons(value: unknown): any[] {
  return value && typeof value === "object" && Array.isArray((value as any).lessons) ? (value as any).lessons : [];
}

function lessonText(lesson: any): string {
  return Array.isArray(lesson.wordLines) ? lesson.wordLines.join("\n") : lesson.wordsText ?? "";
}

function lessonCards(lesson: any): number {
  return parseWords(lessonText(lesson)).length;
}

function diffSnapshot(value: unknown): string {
  return value == null ? "" : JSON.stringify(stableValue(value), null, 2);
}

function plural(count: number, forms: [string, string, string]): string {
  const value = Math.abs(count);
  const mod100 = value % 100;
  if (mod100 >= 11 && mod100 <= 14) return forms[2];
  const mod10 = value % 10;
  if (mod10 === 1) return forms[0];
  if (mod10 >= 2 && mod10 <= 4) return forms[1];
  return forms[2];
}

function lessonSyncTime(lesson: any): number {
  return lesson.syncUpdatedAt ?? lesson.updatedAt ?? 0;
}

function cardChangeCounts(before: string, after: string): { cards: number; difficultyCards: number } {
  const cardsBefore = parseWords(before);
  const cardsAfter = parseWords(after);
  const contentKey = (word: typeof cardsBefore[number]) => JSON.stringify({ russian: word.russian, spanish: word.spanish, group: word.group, joinWithPrevious: !!word.joinWithPrevious, singleSided: !!word.singleSided });
  const parts = diffArrays(cardsBefore.map(contentKey), cardsAfter.map(contentKey));
  let oldIndex = 0;
  let newIndex = 0;
  let cards = 0;
  let difficultyCards = 0;
  for (let index = 0; index < parts.length;) {
    if (!parts[index].added && !parts[index].removed) {
      for (let offset = 0; offset < parts[index].value.length; offset++) {
        if (cardsBefore[oldIndex + offset]?.complexity !== cardsAfter[newIndex + offset]?.complexity) difficultyCards++;
      }
      oldIndex += parts[index].value.length;
      newIndex += parts[index].value.length;
      index++;
      continue;
    }
    let removed = 0;
    let added = 0;
    while (index < parts.length && (parts[index].added || parts[index].removed)) {
      if (parts[index].removed) removed += parts[index].value.length;
      if (parts[index].added) added += parts[index].value.length;
      index++;
    }
    cards += Math.max(removed, added);
    for (let offset = 0; offset < Math.min(removed, added); offset++) {
      if (cardsBefore[oldIndex + offset]?.complexity !== cardsAfter[newIndex + offset]?.complexity) difficultyCards++;
    }
    oldIndex += removed;
    newIndex += added;
  }
  return { cards, difficultyCards };
}

function lessonIdentity(lesson: any): string {
  if (typeof lesson.syncIdentity === "string") return lesson.syncIdentity;
  const text = Array.isArray(lesson.wordLines) ? lesson.wordLines.join("\n") : lesson.wordsText ?? "";
  return JSON.stringify({
    name: String(lesson.name ?? "").trim().toLocaleLowerCase(),
    cards: parseWords(text).map(({ russian, spanish, group, joinWithPrevious, singleSided }) => ({ russian, spanish, group, joinWithPrevious: !!joinWithPrevious, singleSided: !!singleSided })),
  });
}

function syncBase(value: unknown): { lessons: Array<{ id: string; syncIdentity: string }> } {
  return { lessons: backupLessons(value).map(lesson => ({ id: lesson.id, syncIdentity: lessonIdentity(lesson) })) };
}

function readSyncBase(key: string): unknown | null {
  try { return JSON.parse(localStorage.getItem(key) ?? "null"); } catch { return null; }
}

function compareBackups(local: unknown, remote: unknown, base: unknown = null): SyncDetail[] {
  const localLessons = backupLessons(local);
  const remoteLessons = backupLessons(remote);
  const remoteById = new Map(remoteLessons.map(lesson => [lesson.id, lesson]));
  const baseById = new Map(backupLessons(base).map(lesson => [lesson.id, lesson]));
  const remainingRemote = new Set(remoteLessons.map(lesson => lesson.id));
  const details: SyncDetail[] = [];
  for (const lesson of localLessons) {
    let cloud = remoteById.get(lesson.id);
    if (!cloud) cloud = remoteLessons.find(candidate => remainingRemote.has(candidate.id) && lessonIdentity(candidate) === lessonIdentity(lesson));
    if (!cloud) {
      const text = lessonText(lesson);
      const cards = lessonCards(lesson);
      details.push({ direction: "sent", name: lesson.name, cards, difficultyCards: 0, totalCards: cards });
      continue;
    }
    remainingRemote.delete(cloud.id);
    if (lessonIdentity(lesson) !== lessonIdentity(cloud)) {
      const localTime = lessonSyncTime(lesson);
      const cloudTime = lessonSyncTime(cloud);
      const baseLesson = baseById.get(lesson.id);
      const bothChanged = baseLesson
        ? lessonIdentity(lesson) !== lessonIdentity(baseLesson) && lessonIdentity(cloud) !== lessonIdentity(baseLesson)
        : localTime === cloudTime;
      const direction = bothChanged ? "conflict" : localTime >= cloudTime ? "sent" : "received";
      const beforeText = direction === "received" ? lessonText(lesson) : lessonText(cloud);
      const afterText = direction === "received" ? lessonText(cloud) : lessonText(lesson);
      const counts = cardChangeCounts(beforeText, afterText);
      details.push({ direction, ...counts, name: lesson.name, totalCards: lessonCards(direction === "received" ? cloud : lesson) });
    } else if (cloud.id !== lesson.id) {
      const cards = Math.max(lessonCards(lesson), lessonCards(cloud));
      details.push({ direction: "merged", name: lesson.name, cards, difficultyCards: 0, totalCards: cards });
    } else if (fingerprint(lesson) !== fingerprint(cloud)) {
      const localTime = lessonSyncTime(lesson);
      const cloudTime = lessonSyncTime(cloud);
      const direction = localTime === cloudTime ? "matched" : localTime > cloudTime ? "sent" : "received";
      const beforeText = direction === "received" ? lessonText(lesson) : lessonText(cloud);
      const afterText = direction === "received" ? lessonText(cloud) : lessonText(lesson);
      const counts = cardChangeCounts(beforeText, afterText);
      if (fingerprint(lesson) !== fingerprint(cloud)) details.push({ direction, ...counts, name: lesson.name, totalCards: lessonCards(localTime >= cloudTime ? lesson : cloud) });
    }
  }
  for (const lesson of remoteLessons) if (remainingRemote.has(lesson.id)) {
    const text = lessonText(lesson);
    const cards = lessonCards(lesson);
    details.push({ direction: "received", name: lesson.name, cards, difficultyCards: 0, totalCards: cards });
  }
  return details;
}

function groupSyncEvents(events: FirebaseSyncEvent[]): Array<{ deviceName: string; start: number; end: number; count: number }> {
  const byDevice = new Map<string, FirebaseSyncEvent[]>();
  for (const event of events) byDevice.set(event.deviceId, [...(byDevice.get(event.deviceId) ?? []), event]);
  const groups: Array<{ deviceName: string; start: number; end: number; count: number }> = [];
  for (const deviceEvents of byDevice.values()) {
    const sorted = [...deviceEvents].sort((a, b) => a.at - b.at);
    let group: { deviceName: string; start: number; end: number; count: number } | null = null;
    for (const event of sorted) {
      if (!group || event.at - group.end >= 10 * 60_000) {
        group = { deviceName: event.deviceName, start: event.at, end: event.at, count: 1 };
        groups.push(group);
      } else {
        group.end = event.at;
        group.count++;
      }
    }
  }
  return groups.sort((a, b) => b.end - a.end);
}

export function FirebaseSyncPanel({ open, onClose, backup, onRemoteBackup, palette, labels, deploymentStatus }: {
  open: boolean;
  onClose: () => void;
  backup: unknown;
  onRemoteBackup: (backup: unknown, replace?: boolean, base?: unknown) => void;
  deploymentStatus: DeploymentInfo;
  palette: { fg: string; fgMuted: string; fgVeryMuted: string; bg: string; divider: string };
  labels: { title: string; email: string; password: string; signIn: string; create: string; google: string; signOut: string; close: string; status: string; hint: string; error: string; details: string; received: string; sent: string; merged: string; matched: string; noChanges: string; conflict: string; lessonForms: [string, string, string]; cardForms: [string, string, string]; replaceCloud: string; replaceConfirm: string; replaced: string; viewDiff: string; of: string; unchanged: string; difficulty: string; locale: string; studyTime: string; log: string; content: string; history: string; back: string; devicePrompt: string; saveDevice: string; historyEmpty: string; eventForms: [string, string, string] };
}) {
  const [user, setUser] = useState<User | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [syncDetails, setSyncDetails] = useState<SyncDetail[]>([]);
  const [syncDiff, setSyncDiff] = useState<{ before: string; after: string } | null>(null);
  const [deviceId] = useState(() => {
    const key = "zubrit-firebase-device-id-v1";
    const saved = localStorage.getItem(key);
    if (saved) return saved;
    const id = crypto.randomUUID();
    localStorage.setItem(key, id);
    return id;
  });
  const [device, setDevice] = useState<FirebaseDevice | null>(null);
  const [deviceNameDraft, setDeviceNameDraft] = useState("");
  const [suggestedDeviceName, setSuggestedDeviceName] = useState("");
  const [deviceLookupComplete, setDeviceLookupComplete] = useState(false);
  const deviceNameEditedRef = useRef(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyEvents, setHistoryEvents] = useState<FirebaseSyncEvent[]>([]);
  const [historyNow, setHistoryNow] = useState(Date.now());
  useEffect(() => {
    const interval = window.setInterval(() => setHistoryNow(Date.now()), 30_000);
    return () => window.clearInterval(interval);
  }, []);
  const recordSync = () => {
    if (user && device) void recordFirebaseSyncEvent(user.uid, device).then(() => setMessage(labels.status)).catch(error => setMessage(`${labels.error}: ${String(error)}`));
  };
  const backupRef = useRef(backup);
  backupRef.current = backup;
  const applyRemoteRef = useRef(onRemoteBackup);
  applyRemoteRef.current = onRemoteBackup;
  const readyRef = useRef(false);
  const remoteFingerprintRef = useRef("");
  const remoteBackupRef = useRef<unknown | null>(null);
  const generationRef = useRef("");
  const clientIdRef = useRef("");
  const generationKeyRef = useRef("");
  const baseSnapshotRef = useRef<unknown | null>(null);
  const baseKeyRef = useRef("");
  const lastStudySyncAtRef = useRef(0);

  useEffect(() => observeFirebaseUser(setUser), []);

  useEffect(() => {
    setDevice(null);
    setDeviceLookupComplete(false);
    deviceNameEditedRef.current = false;
    const prefix = labels.locale.startsWith("ru") ? "Девайс" : "Device";
    const initialSuggestion = `${prefix} 1`;
    setSuggestedDeviceName(user ? initialSuggestion : "");
    setDeviceNameDraft(user ? initialSuggestion : "");
    if (!user) return;
    let cancelled = false;
    void getFirebaseDevice(user.uid, deviceId).then(async saved => {
      if (cancelled) return;
      if (saved) { setDevice(saved); setDeviceLookupComplete(true); return; }
      const names = await getFirebaseDeviceNames(user.uid);
      if (cancelled) return;
      const number = names.reduce((max, name) => Math.max(max, Number(name.match(/^(?:девайс|device)\s*(\d+)$/i)?.[1] ?? 0)), 0) + 1;
      const suggestion = `${prefix} ${number}`;
      setSuggestedDeviceName(suggestion);
      if (!deviceNameEditedRef.current) setDeviceNameDraft(suggestion);
      setDeviceLookupComplete(true);
    }).catch(error => { if (!cancelled) { setDeviceLookupComplete(true); setMessage(`${labels.error}: ${String(error)}`); } });
    return () => { cancelled = true; };
  }, [user, deviceId, labels.locale, labels.error]);

  useEffect(() => {
    if (!user || !device || !historyOpen) { setHistoryEvents([]); return; }
    return observeFirebaseSyncEvents(user.uid, setHistoryEvents, error => setMessage(`${labels.error}: ${error.message}`));
  }, [user, device, historyOpen, labels.error]);

  const registerDevice = async () => {
    if (!user || !deviceNameDraft.trim()) return;
    setBusy(true);
    try {
      const saved = { id: deviceId, name: deviceNameDraft.trim() };
      await saveFirebaseDevice(user.uid, saved);
      setDevice(saved);
      setSuggestedDeviceName("");
    } catch (error) { setMessage(`${labels.error}: ${String(error)}`); }
    finally { setBusy(false); }
  };

  useEffect(() => {
    if (!user || !device) return;
    readyRef.current = false;
    remoteFingerprintRef.current = "";
    remoteBackupRef.current = null;
    generationRef.current = "";
    generationKeyRef.current = user ? `zubrit-sync-generation-v1-${user.uid}` : "";
    baseKeyRef.current = user ? `zubrit-sync-base-v1-${user.uid}` : "";
    baseSnapshotRef.current = user ? readSyncBase(baseKeyRef.current) : null;
    if (!user) return;
    if (!clientIdRef.current) clientIdRef.current = crypto.randomUUID();
    const savedGeneration = localStorage.getItem(generationKeyRef.current);
    return observeFirebaseBackup(user.uid, (remote, generation, writerId) => {
      const remoteFingerprint = remote === null ? "" : fingerprint(remote);
      if (!remote) {
        const local = backupRef.current;
        generationRef.current = savedGeneration || crypto.randomUUID();
        localStorage.setItem(generationKeyRef.current, generationRef.current);
        remoteBackupRef.current = null;
        setSyncDetails(compareBackups(local, null));
        setSyncDiff({ before: diffSnapshot(null), after: diffSnapshot(local) });
        baseSnapshotRef.current = syncBase(local);
        localStorage.setItem(baseKeyRef.current, JSON.stringify(baseSnapshotRef.current));
        remoteFingerprintRef.current = fingerprint(local);
        readyRef.current = true;
        void saveFirebaseBackup(user.uid, local, generationRef.current, clientIdRef.current).then(() => { recordSync(); setMessage(""); }).catch(error => setMessage(`${labels.error}: ${String(error)}`));
        return;
      }
      if (writerId === clientIdRef.current) {
        generationRef.current = generation;
        localStorage.setItem(generationKeyRef.current, generation);
        remoteFingerprintRef.current = remoteFingerprint;
        remoteBackupRef.current = remote;
        baseSnapshotRef.current = syncBase(remote);
        localStorage.setItem(baseKeyRef.current, JSON.stringify(baseSnapshotRef.current));
        readyRef.current = true;
        return;
      }
      if (!readyRef.current) {
        const shouldReplace = Boolean(savedGeneration && savedGeneration !== generation);
        const base = shouldReplace ? null : baseSnapshotRef.current;
        generationRef.current = generation;
        localStorage.setItem(generationKeyRef.current, generation);
        remoteFingerprintRef.current = remoteFingerprint;
        remoteBackupRef.current = remote;
        readyRef.current = true;
        const details = compareBackups(backupRef.current, remote, base);
        setSyncDetails(details);
        setSyncDiff({ before: diffSnapshot(backupRef.current), after: diffSnapshot(remote) });
        recordSync();
        applyRemoteRef.current(remote, shouldReplace, base);
        baseSnapshotRef.current = syncBase(remote);
        localStorage.setItem(baseKeyRef.current, JSON.stringify(baseSnapshotRef.current));
        setMessage("");
        return;
      }
      if (generation !== generationRef.current) {
        generationRef.current = generation;
        localStorage.setItem(generationKeyRef.current, generation);
        remoteFingerprintRef.current = remoteFingerprint;
        remoteBackupRef.current = remote;
        const details = compareBackups(backupRef.current, remote, baseSnapshotRef.current);
        setSyncDetails(details);
        setSyncDiff({ before: diffSnapshot(backupRef.current), after: diffSnapshot(remote) });
        recordSync();
        applyRemoteRef.current(remote, true, null);
        baseSnapshotRef.current = syncBase(remote);
        localStorage.setItem(baseKeyRef.current, JSON.stringify(baseSnapshotRef.current));
        setMessage("");
        return;
      }
      if (remoteFingerprint !== remoteFingerprintRef.current) {
        const base = baseSnapshotRef.current ?? (remoteBackupRef.current ? syncBase(remoteBackupRef.current) : null);
        const previousRemote = remoteBackupRef.current;
        remoteFingerprintRef.current = remoteFingerprint;
        remoteBackupRef.current = remote;
        const details = compareBackups(backupRef.current, remote, base);
        setSyncDetails(details);
        setSyncDiff({ before: diffSnapshot(previousRemote), after: diffSnapshot(remote) });
        recordSync();
        if (remoteFingerprint !== fingerprint(backupRef.current)) applyRemoteRef.current(remote, false, base);
        baseSnapshotRef.current = syncBase(remote);
        localStorage.setItem(baseKeyRef.current, JSON.stringify(baseSnapshotRef.current));
      }
    }, error => setMessage(`${labels.error}: ${error.message}`));
  }, [user, device, labels.status, labels.error]);

  useEffect(() => {
    if (!user || !device || !readyRef.current) return;
    const localFingerprint = fingerprint(backup);
    if (localFingerprint === remoteFingerprintRef.current) return;
    const studyOnly = fingerprint(withoutStudyStats(backup)) === fingerprint(withoutStudyStats(remoteBackupRef.current));
    const delay = studyOnly && lastStudySyncAtRef.current > 0 ? Math.max(0, 15_000 - (Date.now() - lastStudySyncAtRef.current)) : studyOnly ? 0 : 700;
    const timeout = window.setTimeout(() => {
      const previousRemote = remoteBackupRef.current;
      const details = compareBackups(backup, previousRemote, baseSnapshotRef.current);
      setSyncDetails(details);
      setSyncDiff({ before: diffSnapshot(previousRemote), after: diffSnapshot(backup) });
      remoteFingerprintRef.current = localFingerprint;
      lastStudySyncAtRef.current = Date.now();
      void saveFirebaseBackup(user.uid, backup, generationRef.current, clientIdRef.current).then(() => {
        recordSync();
        remoteBackupRef.current = backup;
        baseSnapshotRef.current = syncBase(backup);
        localStorage.setItem(baseKeyRef.current, JSON.stringify(baseSnapshotRef.current));
        setMessage("");
      }).catch(error => setMessage(`${labels.error}: ${String(error)}`));
    }, delay);
    return () => window.clearTimeout(timeout);
  }, [backup, user, device, labels.status, labels.error]);

  const syncSummary = message || labels.status;
  const relativeSyncTime = (timestamp: number) => {
    const minutes = Math.max(0, Math.floor((historyNow - timestamp) / 60_000));
    const relative = minutes < 60 ? `${minutes}m` : minutes < 1440 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1440)}d`;
    const time = new Intl.DateTimeFormat(labels.locale, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(timestamp);
    return `${relative}, ${time}`;
  };
  const mustRegisterDevice = Boolean(user && deviceLookupComplete && !device && suggestedDeviceName);

  const runAuth = async (action: "sign-in" | "create") => {
    setBusy(true);
    setMessage("");
    try {
      if (action === "create") await createFirebaseAccount(email.trim(), password);
      else await signInFirebaseAccount(email.trim(), password);
      setPassword("");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally { setBusy(false); }
  };

  const replaceCloud = async () => {
    if (!user || !window.confirm(labels.replaceConfirm)) return;
    setBusy(true);
    const generation = crypto.randomUUID();
    const local = backupRef.current;
    const previousRemote = remoteBackupRef.current;
    generationRef.current = generation;
    localStorage.setItem(generationKeyRef.current, generation);
    remoteFingerprintRef.current = fingerprint(local);
    remoteBackupRef.current = local;
    try {
      await saveFirebaseBackup(user.uid, local, generation, clientIdRef.current);
      recordSync();
      remoteBackupRef.current = local;
      setSyncDetails(compareBackups(local, previousRemote));
      setSyncDiff({ before: diffSnapshot(previousRemote), after: diffSnapshot(local) });
      baseSnapshotRef.current = syncBase(local);
      localStorage.setItem(baseKeyRef.current, JSON.stringify(baseSnapshotRef.current));
      setMessage(labels.replaced);
    } catch (error) {
      setMessage(`${labels.error}: ${String(error)}`);
    } finally { setBusy(false); }
  };

  if (!open && !mustRegisterDevice) return null;
  return <div role="presentation" onMouseDown={event => { if (event.target === event.currentTarget && !busy && !mustRegisterDevice) onClose(); }} style={{ position: "fixed", inset: 0, zIndex: 1100, display: "flex", alignItems: "center", justifyContent: "center", padding: 16, background: "rgba(0,0,0,.48)" }}>
    <section role="dialog" aria-modal="true" aria-label={labels.title} style={{ width: "100%", maxWidth: historyOpen ? 560 : 380, padding: 16, background: palette.bg, color: palette.fg, border: `1px solid ${palette.divider}`, borderRadius: 10 }}>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 12, marginBottom: 14 }}><strong>{labels.title}</strong>{!mustRegisterDevice && <button type="button" onClick={onClose} style={{ color: palette.fg, background: "none", border: 0 }}>{labels.close}</button>}</div>
      <div style={{ marginBottom: 12, fontSize: 12, color: palette.fgMuted }}>{labels.hint}</div>
      <DeploymentStatus palette={palette} locale={labels.locale} status={deploymentStatus} />
      {user ? !device ? <form onSubmit={event => { event.preventDefault(); void registerDevice(); }}>
        <div style={{ marginBottom: 12, fontSize: 13, color: palette.fgMuted }}>{labels.devicePrompt}</div>
        <input autoFocus value={deviceNameDraft} onChange={event => { deviceNameEditedRef.current = true; setDeviceNameDraft(event.target.value); }} aria-label={labels.devicePrompt} style={{ boxSizing: "border-box", width: "100%", padding: 9, color: palette.fg, background: palette.bg, border: `1px solid ${palette.divider}`, borderRadius: 6 }} />
        {message && <div role="alert" style={{ marginTop: 8, fontSize: 12, color: "#c0392b" }}>{message}</div>}
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 12, marginTop: 12 }}><button type="button" onClick={() => void signOutFirebaseAccount()} style={{ color: palette.fg, background: "none", border: 0 }}>{labels.signOut}</button><button type="submit" disabled={busy || !deviceNameDraft.trim()} style={{ color: palette.fg, background: "none", border: 0 }}>{labels.saveDevice}</button></div>
      </form> : historyOpen ? <>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}><button type="button" onClick={() => setHistoryOpen(false)} style={{ color: palette.fg, background: "none", border: 0 }}>← {labels.back}</button><strong>{labels.history}</strong></div>
        <div style={{ maxHeight: "68vh", overflowY: "auto", fontSize: 13 }}>{groupSyncEvents(historyEvents).length ? groupSyncEvents(historyEvents).map((group, index) => <div key={`${group.deviceName}-${group.start}-${index}`} style={{ padding: "8px 0", borderBottom: `1px solid ${palette.divider}` }}><div>{group.deviceName}</div><div style={{ color: palette.fgMuted }}>{relativeSyncTime(group.start)}{group.count > 1 ? ` — ${relativeSyncTime(group.end)}` : ""} · {group.count} {plural(group.count, labels.eventForms)}</div></div>) : <div style={{ color: palette.fgMuted }}>{labels.historyEmpty}</div>}</div>
      </> : <>
        <div style={{ marginBottom: 12, fontSize: 13, color: palette.fgMuted }}>{user.email} · {device.name}</div>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}><span role="status" style={{ fontSize: 12, color: message && message !== labels.status ? "#c0392b" : palette.fgMuted }}>{syncSummary}</span><button type="button" onClick={() => void signOutFirebaseAccount()} style={{ color: palette.fg, background: "none", border: 0 }}>{labels.signOut}</button></div>
        {(syncDetails.length > 0 || syncDiff) && <div style={{ marginTop: 10, fontSize: 12, color: palette.fgMuted }}>{syncDetails.length > 0 && <ul style={{ maxHeight: "22vh", overflowY: "auto", margin: "6px 0 0", paddingLeft: 18 }}>{syncDetails.map((item, index) => <li key={`${item.name}-${index}`} style={{ marginBottom: 4 }}>{labels[item.direction]} · {item.name}{item.cards ? ` · ${labels.content}: ${item.cards}` : ""}{item.difficultyCards ? ` · ${labels.difficulty}: ${item.difficultyCards}` : ""}</li>)}</ul>}{syncDiff && <details style={{ marginTop: 8 }}><summary style={{ cursor: "pointer" }}>{labels.viewDiff}</summary><BackupDiff before={syncDiff.before} after={syncDiff.after} palette={palette} maxHeight="38vh" unchangedLabel={labels.unchanged} noChangesLabel={labels.noChanges} /></details>}</div>}
        <button type="button" onClick={() => setHistoryOpen(true)} style={{ marginTop: 12, color: palette.fg, background: "none", border: `1px solid ${palette.divider}`, borderRadius: 6, padding: "7px 9px" }}>{labels.history}</button>
        <button type="button" disabled={busy} onClick={() => void replaceCloud()} style={{ marginLeft: 8, color: palette.fg, background: "none", border: `1px solid ${palette.divider}`, borderRadius: 6, padding: "7px 9px" }}>{labels.replaceCloud}</button>
      </> : <>
        <button type="button" disabled={busy} onClick={() => {
          sessionStorage.setItem("spanish-vocab-firebase-sync-open-v1", "1");
          setBusy(true);
          setMessage("");
          void signInFirebaseGoogle().then(setUser).catch(error => { setMessage(error instanceof Error ? error.message : String(error)); setBusy(false); });
        }} style={{ display: "block", width: "100%", marginBottom: 14, padding: 9, color: palette.fg, background: palette.bg, border: `1px solid ${palette.divider}`, borderRadius: 6 }}>{labels.google}</button>
        <label style={{ display: "block", marginBottom: 10, fontSize: 13 }}>{labels.email}<input type="email" autoComplete="email" value={email} onChange={event => setEmail(event.target.value)} style={{ boxSizing: "border-box", display: "block", width: "100%", marginTop: 4, padding: 9, color: palette.fg, background: palette.bg, border: `1px solid ${palette.divider}`, borderRadius: 6 }} /></label>
        <label style={{ display: "block", marginBottom: 12, fontSize: 13 }}>{labels.password}<input type="password" autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)} style={{ boxSizing: "border-box", display: "block", width: "100%", marginTop: 4, padding: 9, color: palette.fg, background: palette.bg, border: `1px solid ${palette.divider}`, borderRadius: 6 }} /></label>
        {message && <div role="alert" style={{ marginBottom: 10, fontSize: 12, color: "#c0392b" }}>{message}</div>}
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 12 }}><button type="button" disabled={busy || !email.trim() || !password} onClick={() => void runAuth("sign-in")} style={{ color: palette.fg, background: "none", border: 0 }}>{labels.signIn}</button><button type="button" disabled={busy || !email.trim() || !password} onClick={() => void runAuth("create")} style={{ color: palette.fg, background: "none", border: 0 }}>{labels.create}</button></div>
      </>}
    </section>
  </div>;
}
