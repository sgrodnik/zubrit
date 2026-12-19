import { initializeApp } from "firebase/app";
import { createUserWithEmailAndPassword, getAuth, GoogleAuthProvider, onAuthStateChanged, signInWithEmailAndPassword, signInWithPopup, signOut, type User } from "firebase/auth";
import { doc, getFirestore, onSnapshot, serverTimestamp, setDoc, type Unsubscribe } from "firebase/firestore";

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
