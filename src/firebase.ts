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
  deleteDoc,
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
import type {
  ChatMessage,
  DocumentSummaryItem,
  EvaluationItemResult,
  EvaluationRun,
  FlashcardItem,
  FlashcardRating,
  QuizItem,
  SourceCitation,
} from './types';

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
  return sources.slice(0, 10).map((src) => {
    const clean: SourceCitation = {
      pageNumber: Math.max(1, Math.floor(Number(src.pageNumber) || 1)),
      score: Number.isFinite(Number(src.score)) ? Number(src.score) : 0,
      excerpt: String(src.excerpt ?? '').trim().slice(0, 500),
    };
    if (isValidFirestoreId(src.documentId)) {
      clean.documentId = src.documentId;
    }
    if (typeof src.documentTitle === 'string' && src.documentTitle.trim().length > 0) {
      clean.documentTitle = src.documentTitle.trim().slice(0, 200);
    }
    if (typeof src.filename === 'string' && src.filename.trim().length > 0) {
      clean.filename = src.filename.trim().slice(0, 200);
    }
    return clean;
  });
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

function timestampToIso(ts: unknown): string {
  if (ts && typeof ts === 'object' && 'toMillis' in ts && typeof (ts as { toMillis: () => number }).toMillis === 'function') {
    return new Date(Number((ts as { toMillis: () => number }).toMillis())).toISOString();
  }
  return new Date().toISOString();
}

export async function saveDocumentSummaryToFirestore(summary: DocumentSummaryItem): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (!uid || !isValidFirestoreId(uid) || !isValidFirestoreId(summary.documentId)) {
    return;
  }

  const safeTitle = (summary.documentTitle || 'Study Document').trim().slice(0, 200) || 'Study Document';
  const safeSummary = summary.summary.trim().slice(0, 15000);
  const safeKeyPoints = (summary.keyPoints ?? [])
    .map((pt) => pt.trim().slice(0, 1000))
    .filter((pt) => pt.length > 0)
    .slice(0, 30);

  if (!safeSummary || safeKeyPoints.length === 0) return;

  const path = `users/${uid}/summaries/${summary.documentId}`;
  const ref = doc(db, 'users', uid, 'summaries', summary.documentId);
  try {
    const snap = await getDoc(ref);
    if (snap.exists()) {
      await updateDoc(ref, {
        documentTitle: safeTitle,
        summary: safeSummary,
        keyPoints: safeKeyPoints,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(ref, {
        userId: uid,
        documentId: summary.documentId,
        documentTitle: safeTitle,
        summary: safeSummary,
        keyPoints: safeKeyPoints,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function loadDocumentSummaryFromFirestore(
  documentId: string
): Promise<DocumentSummaryItem | null> {
  const uid = auth.currentUser?.uid;
  if (!uid || !isValidFirestoreId(uid) || !isValidFirestoreId(documentId)) {
    return null;
  }

  const path = `users/${uid}/summaries/${documentId}`;
  const ref = doc(db, 'users', uid, 'summaries', documentId);
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) return null;
    const data = snap.data();
    return {
      documentId: String(data.documentId || documentId),
      documentTitle: String(data.documentTitle || 'Study Document'),
      summary: String(data.summary || ''),
      keyPoints: Array.isArray(data.keyPoints)
        ? data.keyPoints.map((p: unknown) => String(p)).filter(Boolean)
        : [],
      createdAt: timestampToIso(data.createdAt),
      updatedAt: timestampToIso(data.updatedAt),
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function deleteDocumentSummaryFromFirestore(documentId: string): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (!uid || !isValidFirestoreId(uid) || !isValidFirestoreId(documentId)) {
    return;
  }

  const path = `users/${uid}/summaries/${documentId}`;
  const ref = doc(db, 'users', uid, 'summaries', documentId);
  try {
    const snap = await getDoc(ref);
    if (!snap.exists()) return;
    await deleteDoc(ref);
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

function buildFlashcardPayload(uid: string, card: FlashcardItem) {
  const safeTitle = (card.documentTitle || 'Study Document').trim().slice(0, 200) || 'Study Document';
  const safeFront = card.front.trim().slice(0, 2000);
  const safeBack = card.back.trim().slice(0, 5000);
  const sourcePage =
    typeof card.sourcePage === 'number' && Number.isInteger(card.sourcePage) && card.sourcePage >= 0
      ? Math.min(10000, card.sourcePage)
      : 0;
  const sourceType: 'generated' | 'custom' | 'quiz' =
    card.sourceType === 'generated' || card.sourceType === 'quiz' ? card.sourceType : 'custom';
  const status: 'learning' | 'mastered' = card.status === 'mastered' ? 'mastered' : 'learning';
  const lastRating: FlashcardRating =
    card.lastRating === 'again' || card.lastRating === 'good' || card.lastRating === 'easy'
      ? card.lastRating
      : 'none';
  const easeFactor =
    typeof card.easeFactor === 'number' && Number.isFinite(card.easeFactor)
      ? Math.min(5, Math.max(1, Number(card.easeFactor.toFixed(2))))
      : 2.5;
  const intervalDays =
    typeof card.intervalDays === 'number' && Number.isFinite(card.intervalDays)
      ? Math.min(3650, Math.max(0, Number(card.intervalDays.toFixed(2))))
      : 0;
  const repetitions =
    typeof card.repetitions === 'number' && Number.isInteger(card.repetitions)
      ? Math.min(1000, Math.max(0, card.repetitions))
      : 0;
  const nextReviewAt = (card.nextReviewAt || new Date().toISOString()).slice(0, 64);

  return {
    id: card.id,
    userId: uid,
    documentId: card.documentId,
    documentTitle: safeTitle,
    front: safeFront,
    back: safeBack,
    sourcePage,
    sourceType,
    status,
    lastRating,
    easeFactor,
    intervalDays,
    repetitions,
    nextReviewAt,
  };
}

export async function saveFlashcardsBatchToFirestore(cards: FlashcardItem[]): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (!uid || !isValidFirestoreId(uid) || cards.length === 0) return;

  const validCards = cards.filter(
    (c) =>
      isValidFirestoreId(c.id) &&
      isValidFirestoreId(c.documentId) &&
      c.front.trim().length > 0 &&
      c.back.trim().length > 0
  );
  if (validCards.length === 0) return;

  const basePath = `users/${uid}/flashcards`;
  try {
    const batch = writeBatch(db);
    for (const card of validCards.slice(0, 200)) {
      const ref = doc(db, 'users', uid, 'flashcards', card.id);
      const payload = buildFlashcardPayload(uid, card);
      batch.set(ref, {
        ...payload,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, basePath);
  }
}

export async function updateFlashcardReviewInFirestore(card: FlashcardItem): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (!uid || !isValidFirestoreId(uid) || !isValidFirestoreId(card.id) || !isValidFirestoreId(card.documentId)) {
    return;
  }

  const path = `users/${uid}/flashcards/${card.id}`;
  const ref = doc(db, 'users', uid, 'flashcards', card.id);
  const payload = buildFlashcardPayload(uid, card);
  if (!payload.front || !payload.back) return;

  try {
    const snap = await getDoc(ref);
    if (snap.exists()) {
      await updateDoc(ref, {
        status: payload.status,
        lastRating: payload.lastRating,
        easeFactor: payload.easeFactor,
        intervalDays: payload.intervalDays,
        repetitions: payload.repetitions,
        nextReviewAt: payload.nextReviewAt,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(ref, {
        ...payload,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function loadDocumentFlashcardsFromFirestore(
  documentId: string
): Promise<FlashcardItem[]> {
  const uid = auth.currentUser?.uid;
  if (!uid || !isValidFirestoreId(uid) || !isValidFirestoreId(documentId)) {
    return [];
  }

  const path = `users/${uid}/flashcards`;
  try {
    const q = query(
      collection(db, 'users', uid, 'flashcards'),
      where('userId', '==', uid),
      where('documentId', '==', documentId),
      limit(200)
    );
    const snap = await getDocs(q);
    return snap.docs.map((docSnap) => {
      const data = docSnap.data();
      const sourcePageNum = Number(data.sourcePage);
      return {
        id: String(data.id || docSnap.id),
        documentId: String(data.documentId || documentId),
        documentTitle: typeof data.documentTitle === 'string' ? data.documentTitle : undefined,
        front: String(data.front || ''),
        back: String(data.back || ''),
        sourcePage: Number.isInteger(sourcePageNum) && sourcePageNum > 0 ? sourcePageNum : undefined,
        sourceType:
          data.sourceType === 'generated' || data.sourceType === 'quiz' ? data.sourceType : 'custom',
        status: data.status === 'mastered' ? 'mastered' : 'learning',
        lastRating:
          data.lastRating === 'again' || data.lastRating === 'good' || data.lastRating === 'easy'
            ? data.lastRating
            : 'none',
        easeFactor: typeof data.easeFactor === 'number' ? data.easeFactor : 2.5,
        intervalDays: typeof data.intervalDays === 'number' ? data.intervalDays : 0,
        repetitions: typeof data.repetitions === 'number' ? data.repetitions : 0,
        nextReviewAt: typeof data.nextReviewAt === 'string' ? data.nextReviewAt : undefined,
        createdAt: timestampToIso(data.createdAt),
      } satisfies FlashcardItem;
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function deleteFlashcardFromFirestore(cardId: string): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (!uid || !isValidFirestoreId(uid) || !isValidFirestoreId(cardId)) return;

  const path = `users/${uid}/flashcards/${cardId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'flashcards', cardId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function deleteDocumentFlashcardsFromFirestore(documentId: string): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (!uid || !isValidFirestoreId(uid) || !isValidFirestoreId(documentId)) return;

  const path = `users/${uid}/flashcards`;
  try {
    const q = query(
      collection(db, 'users', uid, 'flashcards'),
      where('userId', '==', uid),
      where('documentId', '==', documentId),
      limit(400)
    );
    const snap = await getDocs(q);
    if (snap.empty) return;
    const batch = writeBatch(db);
    for (const d of snap.docs) {
      batch.delete(d.ref);
    }
    await batch.commit();
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function saveQuizResultToFirestore(
  quiz: QuizItem,
  weakTopics: string[] = []
): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (
    !uid ||
    !isValidFirestoreId(uid) ||
    !isValidFirestoreId(quiz.id) ||
    !isValidFirestoreId(quiz.document_id) ||
    quiz.score === null
  ) {
    return;
  }

  const safeQuestions = quiz.questions.slice(0, 20).map((q) => {
    const opts = (Array.isArray(q.options) ? q.options : [])
      .map((o) => String(o).slice(0, 500))
      .slice(0, 4);
    while (opts.length < 4) {
      opts.push('');
    }
    return {
      question: (q.question || 'Question').trim().slice(0, 1000) || 'Question',
      options: opts,
      correctAnswer: String(q.correctAnswer ?? opts[0] ?? '').slice(0, 500),
      explanation: String(q.explanation ?? '').slice(0, 2000),
      sourcePage:
        typeof q.sourcePage === 'number' && Number.isInteger(q.sourcePage) && q.sourcePage >= 0
          ? q.sourcePage
          : 0,
    };
  });

  if (safeQuestions.length === 0) return;

  const safeAnswers = safeQuestions.map((_, idx) =>
    String(quiz.answers?.[idx] ?? '').slice(0, 500)
  );
  const safeWeakTopics = weakTopics
    .map((t) => t.trim().slice(0, 500))
    .filter((t) => t.length > 0)
    .slice(0, 20);
  const questionCount = safeQuestions.length;
  const score = Math.min(questionCount, Math.max(0, Math.floor(quiz.score)));
  const completedAt = (quiz.completed_at || new Date().toISOString()).slice(0, 64);
  const safeTitle = (quiz.document_title || 'Study Document').trim().slice(0, 200) || 'Study Document';
  const mode = quiz.quiz_mode === 'weak_areas' ? 'weak_areas' : 'standard';

  const path = `users/${uid}/quizzes/${quiz.id}`;
  const ref = doc(db, 'users', uid, 'quizzes', quiz.id);
  try {
    const snap = await getDoc(ref);
    if (snap.exists()) {
      await updateDoc(ref, {
        score,
        answers: safeAnswers,
        weakTopics: safeWeakTopics,
        completedAt,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(ref, {
        id: quiz.id,
        userId: uid,
        documentId: quiz.document_id,
        documentTitle: safeTitle,
        difficulty: quiz.difficulty,
        mode,
        questionCount,
        score,
        questions: safeQuestions,
        answers: safeAnswers,
        weakTopics: safeWeakTopics,
        completedAt,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function deleteQuizResultFromFirestore(quizId: string): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (!uid || !isValidFirestoreId(uid) || !isValidFirestoreId(quizId)) return;

  const path = `users/${uid}/quizzes/${quizId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'quizzes', quizId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function saveEvaluationRunToFirestore(run: EvaluationRun): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (
    !uid ||
    !isValidFirestoreId(uid) ||
    !isValidFirestoreId(run.id) ||
    !isValidFirestoreId(run.documentId)
  ) {
    return;
  }

  const safeResults = run.results.slice(0, 20).map((item, idx) => {
    const verdict =
      item.verdict === 'correct' || item.verdict === 'partly_correct'
        ? item.verdict
        : 'wrong';
    const score = verdict === 'correct' ? 1 : verdict === 'partly_correct' ? 0.5 : 0;
    return {
      index: Math.min(20, Math.max(1, Math.floor(Number(item.index) || idx + 1))),
      question: (item.question || 'Question').trim().slice(0, 1000) || 'Question',
      expectedAnswer: (item.expectedAnswer || 'Expected').trim().slice(0, 2000) || 'Expected',
      generatedAnswer: String(item.generatedAnswer ?? '').slice(0, 4000),
      verdict,
      score,
      reason: String(item.reason ?? '').slice(0, 1000),
      sources: clampFirestoreSources(item.sources).slice(0, 6),
    };
  });

  if (safeResults.length === 0) return;

  const totalQuestions = safeResults.length;
  const correctCount = Math.min(totalQuestions, Math.max(0, Math.floor(run.correctCount)));
  const partlyCorrectCount = Math.min(
    totalQuestions,
    Math.max(0, Math.floor(run.partlyCorrectCount))
  );
  const wrongCount = Math.min(totalQuestions, Math.max(0, Math.floor(run.wrongCount)));
  const accuracyPercent = Math.min(100, Math.max(0, Math.round(run.accuracyPercent)));
  const safeTitle =
    (run.documentTitle || 'Study Document').trim().slice(0, 200) || 'Study Document';
  const safeLabel = (run.label || 'Run').trim().slice(0, 100) || 'Run';

  const path = `users/${uid}/evaluations/${run.id}`;
  const ref = doc(db, 'users', uid, 'evaluations', run.id);
  try {
    const snap = await getDoc(ref);
    if (snap.exists()) return;
    await setDoc(ref, {
      id: run.id,
      userId: uid,
      documentId: run.documentId,
      documentTitle: safeTitle,
      label: safeLabel,
      totalQuestions,
      correctCount,
      partlyCorrectCount,
      wrongCount,
      accuracyPercent,
      results: safeResults,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function loadEvaluationsFromFirestore(
  documentId?: string
): Promise<EvaluationRun[]> {
  const uid = auth.currentUser?.uid;
  if (!uid || !isValidFirestoreId(uid)) return [];
  if (documentId && !isValidFirestoreId(documentId)) return [];

  const path = `users/${uid}/evaluations`;
  try {
    const q = documentId
      ? query(
          collection(db, 'users', uid, 'evaluations'),
          where('userId', '==', uid),
          where('documentId', '==', documentId),
          limit(50)
        )
      : query(
          collection(db, 'users', uid, 'evaluations'),
          where('userId', '==', uid),
          limit(50)
        );
    const snap = await getDocs(q);
    const runs = snap.docs.map((docSnap) => {
      const data = docSnap.data();
      const rawResults = Array.isArray(data.results)
        ? (data.results as EvaluationItemResult[])
        : [];
      return {
        id: String(data.id || docSnap.id),
        documentId: String(data.documentId || ''),
        documentTitle: String(data.documentTitle || 'Study Document'),
        label: String(data.label || 'Run'),
        totalQuestions: Number(data.totalQuestions) || rawResults.length,
        correctCount: Number(data.correctCount) || 0,
        partlyCorrectCount: Number(data.partlyCorrectCount) || 0,
        wrongCount: Number(data.wrongCount) || 0,
        accuracyPercent: Number(data.accuracyPercent) || 0,
        results: rawResults,
        createdAt: timestampToIso(data.createdAt),
      } satisfies EvaluationRun;
    });
    runs.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    return runs;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function deleteEvaluationRunFromFirestore(runId: string): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (!uid || !isValidFirestoreId(uid) || !isValidFirestoreId(runId)) return;

  const path = `users/${uid}/evaluations/${runId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'evaluations', runId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}
