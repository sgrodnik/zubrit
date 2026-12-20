import { initializeApp } from "firebase/app";
import { createUserWithEmailAndPassword, getAuth, GoogleAuthProvider, onAuthStateChanged, signInWithEmailAndPassword, signInWithPopup, signOut, type User } from "firebase/auth";
import { addDoc, collection, doc, getDoc, getDocs, getFirestore, limit, onSnapshot, orderBy, query, serverTimestamp, setDoc, Timestamp, type Unsubscribe, writeBatch } from "firebase/firestore";

const app = initializeApp({
  apiKey: "AIzaSyBbP32bc2D1G_F1aCgMBKyVa29NclZ5wSI",
  authDomain: "zubrit-vocab.firebaseapp.com",
  projectId: "zubrit-vocab",
  appId: "1:190503642649:web:a01b5750491c857893ec88",
  messagingSenderId: "190503642649",
  storageBucket: "zubrit-vocab.firebasestorage.app",
});

export const firebaseAuth = getAuth(app);
const db = getFirestore(app);

export function observeFirebaseUser(callback: (user: User | null) => void): Unsubscribe {
  return onAuthStateChanged(firebaseAuth, callback);
}

export function createFirebaseAccount(email: string, password: string): Promise<User> {
  return createUserWithEmailAndPassword(firebaseAuth, email, password).then(result => result.user);
}

export function signInFirebaseAccount(email: string, password: string): Promise<User> {
  return signInWithEmailAndPassword(firebaseAuth, email, password).then(result => result.user);
}

export function signInFirebaseGoogle(): Promise<User> {
  return signInWithPopup(firebaseAuth, new GoogleAuthProvider()).then(result => result.user);
}

export function signOutFirebaseAccount(): Promise<void> {
  return signOut(firebaseAuth);
}

export function observeFirebaseBackup(uid: string, callback: (backup: unknown | null, generation: string, writerId: string | null) => void, onError: (error: Error) => void): Unsubscribe {
  return onSnapshot(doc(db, "users", uid, "sync", "backup"), snapshot => {
    const data = snapshot.exists() ? snapshot.data() : null;
    callback(data?.backup ?? null, data?.generation ?? "legacy", data?.writerId ?? null);
  }, error => onError(error));
}

export async function saveFirebaseBackup(uid: string, backup: unknown, generation: string, writerId: string): Promise<void> {
  const cleanBackup = JSON.parse(JSON.stringify(backup));
  await setDoc(doc(db, "users", uid, "sync", "backup"), { backup: cleanBackup, generation, writerId, updatedAt: serverTimestamp() });
}

export type FirebaseDevice = { id: string; name: string };
export type FirebaseSyncEvent = { id: string; deviceId: string; deviceName: string; at: number };

function userCollection(uid: string, name: string) {
  return collection(db, "users", uid, name);
}

export async function getFirebaseDevice(uid: string, deviceId: string): Promise<FirebaseDevice | null> {
  const snapshot = await getDoc(doc(userCollection(uid, "devices"), deviceId));
  return snapshot.exists() ? { id: deviceId, name: String(snapshot.data().name ?? "") } : null;
}

export async function getFirebaseDeviceNames(uid: string): Promise<string[]> {
  const snapshot = await getDocs(userCollection(uid, "devices"));
  return snapshot.docs.map(item => String(item.data().name ?? ""));
}

export async function saveFirebaseDevice(uid: string, device: FirebaseDevice): Promise<void> {
  await setDoc(doc(userCollection(uid, "devices"), device.id), { name: device.name, updatedAt: serverTimestamp() });
}

export async function recordFirebaseSyncEvent(uid: string, device: FirebaseDevice): Promise<void> {
  await addDoc(userCollection(uid, "syncEvents"), { deviceId: device.id, deviceName: device.name, at: serverTimestamp() });
  const snapshot = await getDocs(query(userCollection(uid, "syncEvents"), orderBy("at", "desc"), limit(501)));
  if (snapshot.docs.length <= 500) return;
  const batch = writeBatch(db);
  for (const oldEvent of snapshot.docs.slice(500)) batch.delete(oldEvent.ref);
  await batch.commit();
}

export function observeFirebaseSyncEvents(uid: string, callback: (events: FirebaseSyncEvent[]) => void, onError: (error: Error) => void): Unsubscribe {
  return onSnapshot(query(userCollection(uid, "syncEvents"), orderBy("at", "desc"), limit(500)), snapshot => {
    callback(snapshot.docs.flatMap(item => {
      const at = item.data().at;
      return at instanceof Timestamp ? [{ id: item.id, deviceId: String(item.data().deviceId ?? ""), deviceName: String(item.data().deviceName ?? ""), at: at.toMillis() }] : [];
    }));
  }, error => onError(error));
}
