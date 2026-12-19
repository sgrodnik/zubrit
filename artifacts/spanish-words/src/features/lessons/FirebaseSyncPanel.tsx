import { useEffect, useRef, useState } from "react";
import type { User } from "firebase/auth";
import { diffArrays } from "diff";
import { BackupDiff } from "./BackupDiff";
import { parseWords } from "./model";
import { createFirebaseAccount, observeFirebaseBackup, observeFirebaseUser, saveFirebaseBackup, signInFirebaseAccount, signInFirebaseGoogle, signOutFirebaseAccount } from "./firebaseSync";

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

type SyncDetail = { direction: "received" | "sent" | "merged" | "matched" | "conflict"; name: string; cards: number; totalCards: number };

function backupLessons(value: unknown): any[] {
  return value && typeof value === "object" && Array.isArray((value as any).lessons) ? (value as any).lessons : [];
}

function lessonText(lesson: any): string {
  return Array.isArray(lesson.wordLines) ? lesson.wordLines.join("\n") : lesson.wordsText ?? "";
}

function diffSnapshot(value: unknown): string {
  return value == null ? "" : JSON.stringify(stableValue(value), null, 2);
}

function lessonCards(lesson: any): number {
  return parseWords(lessonText(lesson)).length;
}

function changedCardCount(before: string, after: string): number {
  const signature = (text: string) => parseWords(text).map(word => JSON.stringify({ russian: word.russian, spanish: word.spanish, complexity: word.complexity, group: word.group, joinWithPrevious: !!word.joinWithPrevious, singleSided: !!word.singleSided }));
  const parts = diffArrays(signature(before), signature(after));
  let changed = 0;
  for (let index = 0; index < parts.length;) {
    if (!parts[index].added && !parts[index].removed) { index++; continue; }
    let removed = 0;
    let added = 0;
    while (index < parts.length && (parts[index].added || parts[index].removed)) {
      if (parts[index].removed) removed += parts[index].value.length;
      if (parts[index].added) added += parts[index].value.length;
      index++;
    }
    changed += Math.max(removed, added);
  }
  return changed;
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
      details.push({ direction: "sent", name: lesson.name, cards, totalCards: cards });
      continue;
    }
    remainingRemote.delete(cloud.id);
    if (lessonIdentity(lesson) !== lessonIdentity(cloud)) {
      const localTime = lesson.updatedAt ?? 0;
      const cloudTime = cloud.updatedAt ?? 0;
      const baseLesson = baseById.get(lesson.id);
      const bothChanged = baseLesson
        ? lessonIdentity(lesson) !== lessonIdentity(baseLesson) && lessonIdentity(cloud) !== lessonIdentity(baseLesson)
        : localTime === cloudTime;
      const direction = bothChanged ? "conflict" : localTime >= cloudTime ? "sent" : "received";
      const beforeText = direction === "received" ? lessonText(lesson) : lessonText(cloud);
      const afterText = direction === "received" ? lessonText(cloud) : lessonText(lesson);
      details.push({ direction, name: lesson.name, cards: changedCardCount(beforeText, afterText), totalCards: lessonCards(direction === "received" ? cloud : lesson) });
    } else if (cloud.id !== lesson.id) {
      const cards = Math.max(lessonCards(lesson), lessonCards(cloud));
      details.push({ direction: "merged", name: lesson.name, cards, totalCards: cards });
    } else if (fingerprint(lesson) !== fingerprint(cloud)) {
      const localTime = lesson.updatedAt ?? 0;
      const cloudTime = cloud.updatedAt ?? 0;
      const direction = localTime === cloudTime ? "matched" : localTime > cloudTime ? "sent" : "received";
      const beforeText = direction === "received" ? lessonText(lesson) : lessonText(cloud);
      const afterText = direction === "received" ? lessonText(cloud) : lessonText(lesson);
      const cards = changedCardCount(beforeText, afterText);
      if (fingerprint(lesson) !== fingerprint(cloud)) details.push({ direction, name: lesson.name, cards, totalCards: lessonCards(localTime >= cloudTime ? lesson : cloud) });
    }
  }
  for (const lesson of remoteLessons) if (remainingRemote.has(lesson.id)) {
    const text = lessonText(lesson);
    const cards = lessonCards(lesson);
    details.push({ direction: "received", name: lesson.name, cards, totalCards: cards });
  }
  return details;
}

export function FirebaseSyncPanel({ open, onClose, backup, onRemoteBackup, palette, labels }: {
  open: boolean;
  onClose: () => void;
  backup: unknown;
  onRemoteBackup: (backup: unknown, replace?: boolean, base?: unknown) => void;
  palette: { fg: string; fgMuted: string; bg: string; divider: string };
  labels: { title: string; email: string; password: string; signIn: string; create: string; google: string; signOut: string; close: string; status: string; hint: string; error: string; details: string; received: string; sent: string; merged: string; matched: string; noChanges: string; conflict: string; lessonForms: [string, string, string]; cardForms: [string, string, string]; replaceCloud: string; replaceConfirm: string; replaced: string; viewDiff: string; of: string; unchanged: string };
}) {
  const [user, setUser] = useState<User | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [syncDetails, setSyncDetails] = useState<SyncDetail[]>([]);
  const [syncDiff, setSyncDiff] = useState<{ before: string; after: string } | null>(null);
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

  useEffect(() => observeFirebaseUser(setUser), []);

  useEffect(() => {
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
        baseSnapshotRef.current = syncBase(local);
        localStorage.setItem(baseKeyRef.current, JSON.stringify(baseSnapshotRef.current));
        setSyncDetails(compareBackups(local, null));
        setSyncDiff({ before: diffSnapshot(null), after: diffSnapshot(local) });
        remoteFingerprintRef.current = fingerprint(local);
        readyRef.current = true;
        void saveFirebaseBackup(user.uid, local, generationRef.current, clientIdRef.current).then(() => setMessage("")).catch(error => setMessage(`${labels.error}: ${String(error)}`));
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
        setSyncDetails(compareBackups(backupRef.current, remote, base));
        setSyncDiff({ before: diffSnapshot(backupRef.current), after: diffSnapshot(remote) });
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
        setSyncDetails(compareBackups(backupRef.current, remote, baseSnapshotRef.current));
        setSyncDiff({ before: diffSnapshot(backupRef.current), after: diffSnapshot(remote) });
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
        setSyncDetails(compareBackups(backupRef.current, remote, base));
        setSyncDiff({ before: diffSnapshot(previousRemote), after: diffSnapshot(remote) });
        if (remoteFingerprint !== fingerprint(backupRef.current)) applyRemoteRef.current(remote, false, base);
        baseSnapshotRef.current = syncBase(remote);
        localStorage.setItem(baseKeyRef.current, JSON.stringify(baseSnapshotRef.current));
      }
    }, error => setMessage(`${labels.error}: ${error.message}`));
  }, [user, labels.status, labels.error]);

  useEffect(() => {
    if (!user || !readyRef.current) return;
    const localFingerprint = fingerprint(backup);
    if (localFingerprint === remoteFingerprintRef.current) return;
    const timeout = window.setTimeout(() => {
      const details = compareBackups(backup, remoteBackupRef.current, baseSnapshotRef.current);
      setSyncDetails(details);
      setSyncDiff({ before: diffSnapshot(remoteBackupRef.current), after: diffSnapshot(backup) });
      remoteFingerprintRef.current = localFingerprint;
      void saveFirebaseBackup(user.uid, backup, generationRef.current, clientIdRef.current).then(() => {
        remoteBackupRef.current = backup;
        baseSnapshotRef.current = syncBase(backup);
        localStorage.setItem(baseKeyRef.current, JSON.stringify(baseSnapshotRef.current));
        setMessage("");
      }).catch(error => setMessage(`${labels.error}: ${String(error)}`));
    }, 700);
    return () => window.clearTimeout(timeout);
  }, [backup, user, labels.status, labels.error]);

  const receivedDetails = syncDetails.filter(item => item.direction === "received");
  const sentDetails = syncDetails.filter(item => item.direction === "sent");
  const mergedDetails = syncDetails.filter(item => item.direction === "merged");
  const matchedDetails = syncDetails.filter(item => item.direction === "matched");
  const conflictDetails = syncDetails.filter(item => item.direction === "conflict");
  const receivedCardCount = receivedDetails.reduce((sum, item) => sum + item.cards, 0);
  const sentCardCount = sentDetails.reduce((sum, item) => sum + item.cards, 0);
  const summaryParts = [
    receivedDetails.length ? `${labels.received}: ${receivedDetails.length} ${plural(receivedDetails.length, labels.lessonForms)}${receivedCardCount ? `, ${receivedCardCount} ${plural(receivedCardCount, labels.cardForms)}` : ""}` : "",
    sentDetails.length ? `${labels.sent}: ${sentDetails.length} ${plural(sentDetails.length, labels.lessonForms)}${sentCardCount ? `, ${sentCardCount} ${plural(sentCardCount, labels.cardForms)}` : ""}` : "",
    mergedDetails.length ? `${labels.merged}: ${mergedDetails.length}` : "",
    matchedDetails.length ? `${labels.matched}: ${matchedDetails.length}` : "",
    conflictDetails.length ? `${labels.conflict}: ${conflictDetails.length}` : "",
  ].filter(Boolean);
  const syncSummary = message || (summaryParts.length ? summaryParts.join(" · ") : labels.noChanges);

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
    setSyncDiff({ before: diffSnapshot(previousRemote), after: diffSnapshot(local) });
    try {
      await saveFirebaseBackup(user.uid, local, generation, clientIdRef.current);
      remoteBackupRef.current = local;
      baseSnapshotRef.current = syncBase(local);
      localStorage.setItem(baseKeyRef.current, JSON.stringify(baseSnapshotRef.current));
      setSyncDetails(backupLessons(local).map(lesson => ({ direction: "sent" as const, name: lesson.name, cards: lessonCards(lesson), totalCards: lessonCards(lesson) })));
      setMessage(labels.replaced);
    } catch (error) {
      setMessage(`${labels.error}: ${String(error)}`);
    } finally { setBusy(false); }
  };

  if (!open) return null;
  return <div role="presentation" onMouseDown={event => { if (event.target === event.currentTarget && !busy) onClose(); }} style={{ position: "fixed", inset: 0, zIndex: 1100, display: "flex", alignItems: "center", justifyContent: "center", padding: 16, background: "rgba(0,0,0,.48)" }}>
    <section role="dialog" aria-modal="true" aria-label={labels.title} style={{ width: "100%", maxWidth: 380, padding: 16, background: palette.bg, color: palette.fg, border: `1px solid ${palette.divider}`, borderRadius: 10 }}>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 12, marginBottom: 14 }}><strong>{labels.title}</strong><button type="button" onClick={onClose} style={{ color: palette.fg, background: "none", border: 0 }}>{labels.close}</button></div>
      <div style={{ marginBottom: 12, fontSize: 12, color: palette.fgMuted }}>{labels.hint}</div>
      {user ? <>
        <div style={{ marginBottom: 12, fontSize: 13, color: palette.fgMuted }}>{user.email}</div>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}><span role="status" style={{ fontSize: 12, color: message ? "#c0392b" : palette.fgMuted }}>{syncSummary}</span><button type="button" onClick={() => void signOutFirebaseAccount()} style={{ color: palette.fg, background: "none", border: 0 }}>{labels.signOut}</button></div>
        {(syncDetails.length > 0 || syncDiff) && <details style={{ marginTop: 10, fontSize: 12, color: palette.fgMuted }}><summary style={{ cursor: "pointer" }}>{labels.details}</summary>{syncDetails.length > 0 && <ul style={{ maxHeight: "24vh", overflowY: "auto", margin: "6px 0 0", paddingLeft: 18 }}>{syncDetails.map((item, index) => <li key={`${item.direction}-${item.name}-${index}`} style={{ marginBottom: 4 }}>{labels[item.direction]} · {item.name}{item.cards > 0 ? ` · ${item.cards} ${plural(item.cards, labels.cardForms)}${item.totalCards > item.cards ? ` ${labels.of} ${item.totalCards}` : ""}` : ""}</li>)}</ul>}{syncDiff && <details style={{ marginTop: 8 }}><summary style={{ cursor: "pointer" }}>{labels.viewDiff}</summary><BackupDiff before={syncDiff.before} after={syncDiff.after} palette={palette} maxHeight="42vh" unchangedLabel={labels.unchanged} noChangesLabel={labels.noChanges} /></details>}</details>}
        <button type="button" disabled={busy} onClick={() => void replaceCloud()} style={{ marginTop: 12, color: palette.fg, background: "none", border: `1px solid ${palette.divider}`, borderRadius: 6, padding: "7px 9px" }}>{labels.replaceCloud}</button>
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
