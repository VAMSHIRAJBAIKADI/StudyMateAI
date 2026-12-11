import { initializeApp } from 'firebase/app';
import {
  createUserWithEmailAndPassword,
  deleteUser,
  EmailAuthProvider,
  getAuth,
  reauthenticateWithCredential,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signOut,
  updatePassword,
  updateProfile,
  type User as FirebaseUser,
} from 'firebase/auth';
import {
  collection,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getFirestore,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';
import type { ChatMessage, SourceCitation } from './types';

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);

// Validate Firestore connectivity on startup
async function testConnection(): Promise<void> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}
void testConnection();

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

// Validation constants synchronized with firebase-blueprint.json
export const DISPLAY_NAME_MIN = 2;
export const DISPLAY_NAME_MAX = 80;
export const EMAIL_MAX = 254;
const UID_PATTERN = /^[a-zA-Z0-9_-]+$/;

function sanitizeDisplayName(rawName: string | null | undefined, email: string): string {
  const fallback = email.split('@')[0] || 'Student';
  const candidate = (rawName || fallback).trim().slice(0, DISPLAY_NAME_MAX);
  return candidate.length >= DISPLAY_NAME_MIN ? candidate : 'Student';
}

export async function syncUserProfileToFirestore(firebaseUser: FirebaseUser): Promise<void> {
  // Security rules require email_verified == true for Firestore writes/reads.
  if (!firebaseUser.emailVerified || !firebaseUser.email) {
    return;
  }

  const uid = firebaseUser.uid;
  if (!UID_PATTERN.test(uid) || uid.length > 128) {
    return;
  }

  const email = firebaseUser.email.trim().slice(0, EMAIL_MAX);
  const displayName = sanitizeDisplayName(firebaseUser.displayName, email);

  const publicPath = `users/${uid}/public/profile`;
  const publicRef = doc(db, 'users', uid, 'public', 'profile');

  try {
    const publicSnap = await getDoc(publicRef);
    if (!publicSnap.exists()) {
      await setDoc(publicRef, {
        uid,
        displayName,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else if (publicSnap.data().displayName !== displayName) {
      await updateDoc(publicRef, {
        displayName,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(
      error,
      OperationType.WRITE,
      publicPath
    );
  }

  const privatePath = `users/${uid}/private/account`;
  const privateRef = doc(db, 'users', uid, 'private', 'account');

  try {
    const privateSnap = await getDoc(privateRef);
    if (!privateSnap.exists()) {
      await setDoc(privateRef, {
        uid,
        email,
        displayName,
        authProvider: 'password',
        emailVerified: true,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      const data = privateSnap.data();
      if (
        data.displayName !== displayName ||
        data.email !== email ||
        data.emailVerified !== true
      ) {
        await updateDoc(privateRef, {
          displayName,
          email,
          emailVerified: true,
          updatedAt: serverTimestamp(),
        });
      }
    }
  } catch (error) {
    handleFirestoreError(
      error,
      OperationType.WRITE,
      privatePath
    );
  }
}

export function formatFirebaseAuthError(error: unknown): string {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code)
      : '';

  switch (code) {
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return 'Invalid email or password. Please check your credentials and try again.';
    case 'auth/email-already-in-use':
      return 'An account with this email address already exists. Try logging in instead.';
    case 'auth/invalid-email':
      return 'Please enter a valid email address.';
    case 'auth/weak-password':
      return 'Password is too weak. Please choose at least 8 characters.';
    case 'auth/too-many-requests':
      return 'Too many attempts. Please wait a few minutes before trying again.';
    case 'auth/user-disabled':
      return 'This account has been disabled. Contact support for assistance.';
    case 'auth/requires-recent-login':
      return 'For your security, please verify your current password or sign in again before making this change.';
    case 'auth/operation-not-allowed':
      return 'Email/Password sign-in is not enabled yet in Firebase Console. Enable Email/Password under Authentication > Sign-in method.';
    case 'auth/network-request-failed':
      return 'Network error while reaching authentication service. Check your connection and try again.';
    default:
      if (error instanceof Error && error.message) {
        return error.message;
      }
      return 'Authentication failed. Please try again.';
  }
}

export async function signInWithEmail(email: string, password: string): Promise<FirebaseUser> {
  const cred = await signInWithEmailAndPassword(auth, email.trim(), password);
  return cred.user;
}

export async function signUpWithEmail(params: {
  name: string;
  email: string;
  password: string;
}): Promise<{ user: FirebaseUser; verificationSent: boolean }> {
  const cleanName = params.name.trim().slice(0, DISPLAY_NAME_MAX);
  const cred = await createUserWithEmailAndPassword(auth, params.email.trim(), params.password);
  if (cleanName.length >= DISPLAY_NAME_MIN) {
    await updateProfile(cred.user, { displayName: cleanName });
  }
  let verificationSent = false;
  try {
    await sendEmailVerification(cred.user);
    verificationSent = true;
  } catch {
    verificationSent = false;
  }
  return { user: cred.user, verificationSent };
}

export async function requestPasswordReset(email: string): Promise<void> {
  await sendPasswordResetEmail(auth, email.trim());
}

export async function resendVerificationEmail(): Promise<void> {
  if (!auth.currentUser) {
    throw new Error('You must be signed in to verify your email.');
  }
  await sendEmailVerification(auth.currentUser);
}

export async function refreshCurrentUser(): Promise<FirebaseUser | null> {
  if (!auth.currentUser) return null;
  await auth.currentUser.reload();
  await auth.currentUser.getIdToken(true);
  if (auth.currentUser.emailVerified) {
    await syncUserProfileToFirestore(auth.currentUser);
  }
  return auth.currentUser;
}

export async function updateAccountDisplayName(name: string): Promise<FirebaseUser> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('You must be signed in to update your profile.');
  }
  const cleanName = name.trim();
  if (cleanName.length < DISPLAY_NAME_MIN || cleanName.length > DISPLAY_NAME_MAX) {
    throw new Error(`Name must be between ${DISPLAY_NAME_MIN} and ${DISPLAY_NAME_MAX} characters.`);
  }
  await updateProfile(user, { displayName: cleanName });
  await user.getIdToken(true);
  if (user.emailVerified) {
    await syncUserProfileToFirestore(user);
  }
  return user;
}

export async function changeAccountPassword(
  currentPassword: string,
  newPassword: string
): Promise<void> {
  const user = auth.currentUser;
  if (!user || !user.email) {
    throw new Error('You must be signed in with an email account to change your password.');
  }
  if (newPassword.length < 8 || newPassword.length > 128) {
    throw new Error('New password must be between 8 and 128 characters.');
  }
  const credential = EmailAuthProvider.credential(user.email, currentPassword);
  await reauthenticateWithCredential(user, credential);
  await updatePassword(user, newPassword);
}

export async function signOutUser(): Promise<void> {
  await signOut(auth);
}

export async function deleteCurrentAccount(currentPassword: string): Promise<void> {
  const user = auth.currentUser;
  if (!user || !user.email) {
    throw new Error('You must be signed in to delete your account.');
  }
  if (!currentPassword) {
    throw new Error('Please enter your current password to confirm account deletion.');
  }
  const credential = EmailAuthProvider.credential(user.email, currentPassword);
  await reauthenticateWithCredential(user, credential);
  await deleteUser(user);
}

const GLOBAL_THEME_KEY = 'studymate_theme';

export function loadThemePreference(uid?: string | null): boolean {
  try {
    if (uid) {
      const perUser = localStorage.getItem(`${GLOBAL_THEME_KEY}_${uid}`);
      if (perUser === 'dark') return true;
      if (perUser === 'light') return false;
    }
    return localStorage.getItem(GLOBAL_THEME_KEY) === 'dark';
  } catch {
    return false;
  }
}

export function saveThemePreference(isDark: boolean, uid?: string | null): void {
  const value = isDark ? 'dark' : 'light';
  try {
    localStorage.setItem(GLOBAL_THEME_KEY, value);
    if (uid) {
      localStorage.setItem(`${GLOBAL_THEME_KEY}_${uid}`, value);
    }
  } catch {
    // Ignore storage quota errors
  }
}

const VALID_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

function isValidFirestoreId(value: string | null | undefined): value is string {
  return typeof value === 'string' && VALID_ID_REGEX.test(value);
}

function clampFirestoreSources(sources: SourceCitation[] | undefined): SourceCitation[] {
  if (!Array.isArray(sources)) return [];
  return sources
    .slice(0, 10)
    .map((src) => ({
      pageNumber: Math.max(1, Math.floor(Number(src.pageNumber) || 1)),
      score: Number.isFinite(Number(src.score)) ? Number(src.score) : 0,
      excerpt: String(src.excerpt ?? '').trim().slice(0, 500),
    }));
}

export async function saveDocumentChatTurnToFirestore(params: {
  documentId: string;
  documentTitle: string;
  activeSessionId: string;
  userMessage: { id: string; content: string };
  assistantMessage: { id: string; content: string; sources?: SourceCitation[] };
  totalMessageCount: number;
}): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (!uid) return;
  if (
    !isValidFirestoreId(uid) ||
    !isValidFirestoreId(params.documentId) ||
    !isValidFirestoreId(params.activeSessionId) ||
    !isValidFirestoreId(params.userMessage.id) ||
    !isValidFirestoreId(params.assistantMessage.id)
  ) {
    return;
  }

  const chatPath = `users/${uid}/chats/${params.documentId}`;
  const chatRef = doc(db, 'users', uid, 'chats', params.documentId);
  const userMsgRef = doc(
    db,
    'users',
    uid,
    'chats',
    params.documentId,
    'messages',
    params.userMessage.id
  );
  const assistantMsgRef = doc(
    db,
    'users',
    uid,
    'chats',
    params.documentId,
    'messages',
    params.assistantMessage.id
  );

  const safeTitle = (params.documentTitle || 'Study Document').trim().slice(0, 200) || 'Study Document';
  const safeCount = Math.min(5000, Math.max(0, Math.floor(params.totalMessageCount)));
  const safeUserContent = params.userMessage.content.trim().slice(0, 20000);
  const safeAssistantContent = params.assistantMessage.content.trim().slice(0, 20000);
  if (!safeUserContent || !safeAssistantContent) return;

  try {
    const existingChatSnap = await getDoc(chatRef);
    const batch = writeBatch(db);

    if (!existingChatSnap.exists()) {
      batch.set(chatRef, {
        userId: uid,
        documentId: params.documentId,
        documentTitle: safeTitle,
        activeSessionId: params.activeSessionId,
        messageCount: safeCount,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      batch.update(chatRef, {
        documentTitle: safeTitle,
        activeSessionId: params.activeSessionId,
        messageCount: safeCount,
        updatedAt: serverTimestamp(),
      });
    }

    batch.set(userMsgRef, {
      id: params.userMessage.id,
      userId: uid,
      documentId: params.documentId,
      sessionId: params.activeSessionId,
      role: 'user',
      content: safeUserContent,
      sources: [],
      createdAt: serverTimestamp(),
    });

    batch.set(assistantMsgRef, {
      id: params.assistantMessage.id,
      userId: uid,
      documentId: params.documentId,
      sessionId: params.activeSessionId,
      role: 'assistant',
      content: safeAssistantContent,
      sources: clampFirestoreSources(params.assistantMessage.sources),
      createdAt: serverTimestamp(),
    });

    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, chatPath);
  }
}

export async function loadDocumentChatFromFirestore(documentId: string): Promise<{
  activeSessionId: string | null;
  messages: ChatMessage[];
}> {
  const uid = auth.currentUser?.uid;
  if (!uid || !isValidFirestoreId(uid) || !isValidFirestoreId(documentId)) {
    return { activeSessionId: null, messages: [] };
  }

  const chatPath = `users/${uid}/chats/${documentId}`;
  const messagesPath = `${chatPath}/messages`;
  const chatRef = doc(db, 'users', uid, 'chats', documentId);

  let activeSessionId: string | null = null;
  try {
    const chatSnap = await getDoc(chatRef);
    if (!chatSnap.exists()) {
      return { activeSessionId: null, messages: [] };
    }
    const chatData = chatSnap.data();
    activeSessionId =
      typeof chatData.activeSessionId === 'string' && isValidFirestoreId(chatData.activeSessionId)
        ? chatData.activeSessionId
        : null;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, chatPath);
  }

  try {
    const msgQuery = query(
      collection(db, 'users', uid, 'chats', documentId, 'messages'),
      where('userId', '==', uid),
      where('documentId', '==', documentId),
      limit(200)
    );
    const snap = await getDocs(msgQuery);
    const records = snap.docs.map((docSnap) => {
      const data = docSnap.data();
      const ts = data.createdAt;
      const ms =
        ts && typeof ts === 'object' && 'toMillis' in ts && typeof ts.toMillis === 'function'
          ? Number(ts.toMillis())
          : 0;
      const iso = ms > 0 ? new Date(ms).toISOString() : new Date().toISOString();
      return {
        ms,
        roleOrder: data.role === 'user' ? 0 : 1,
        message: {
          id: String(data.id || docSnap.id),
          role: (data.role === 'user' ? 'user' : 'assistant') as 'user' | 'assistant',
          content: String(data.content || ''),
          sources: Array.isArray(data.sources) ? (data.sources as SourceCitation[]) : [],
          created_at: iso,
        },
      };
    });

    records.sort((a, b) => (a.ms !== b.ms ? a.ms - b.ms : a.roleOrder - b.roleOrder));
    return {
      activeSessionId,
      messages: records.map((r) => r.message),
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, messagesPath);
  }
}

export async function deleteDocumentChatFromFirestore(documentId: string): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (!uid || !isValidFirestoreId(uid) || !isValidFirestoreId(documentId)) {
    return;
  }

  const chatPath = `users/${uid}/chats/${documentId}`;
  try {
    const chatRef = doc(db, 'users', uid, 'chats', documentId);
    const chatSnap = await getDoc(chatRef);
    if (!chatSnap.exists()) return;

    const msgQuery = query(
      collection(db, 'users', uid, 'chats', documentId, 'messages'),
      where('userId', '==', uid),
      where('documentId', '==', documentId),
      limit(400)
    );
    const msgSnap = await getDocs(msgQuery);

    const batch = writeBatch(db);
    for (const msgDoc of msgSnap.docs) {
      batch.delete(msgDoc.ref);
    }
    batch.delete(chatRef);
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, chatPath);
  }
}
