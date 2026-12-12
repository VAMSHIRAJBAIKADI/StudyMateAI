import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { NextFunction, Request, Response } from 'express';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import { db } from './db.ts';

function getFirebaseProjectId(): string | null {
  const fromEnv = process.env.FIREBASE_PROJECT_ID?.trim();
  if (fromEnv && fromEnv !== 'remixed-project-id') {
    return fromEnv;
  }
  try {
    const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (!fs.existsSync(configPath)) return null;
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8')) as { projectId?: string };
    if (raw.projectId && raw.projectId !== 'remixed-project-id') {
      return raw.projectId;
    }
  } catch {
    return null;
  }
  return null;
}

const firebaseProjectId = getFirebaseProjectId();
const adminApp = firebaseProjectId
  ? getApps().length
    ? getApp()
    : initializeApp({ projectId: firebaseProjectId })
  : null;

export function isFirebaseAuthConfigured(): boolean {
  return Boolean(adminApp);
}

function ensureSqliteUser(user: { id: string; name: string; email: string }): void {
  const existingById = db
    .prepare('SELECT id, name, email FROM users WHERE id = ?')
    .get(user.id) as { id: string; name: string; email: string } | undefined;

  if (existingById) {
    if (existingById.name !== user.name || existingById.email !== user.email) {
      db.prepare('UPDATE users SET name = ?, email = ? WHERE id = ?').run(
        user.name,
        user.email,
        user.id
      );
    }
    return;
  }

  const existingByEmail = db
    .prepare('SELECT id FROM users WHERE email = ?')
    .get(user.email) as { id: string } | undefined;

  if (existingByEmail) {
    // Reconcile pre-existing email row with Firebase UID
    const tx = db.transaction(() => {
      db.prepare('UPDATE users SET email = ? WHERE id = ?').run(
        `migrated-${existingByEmail.id}-${user.email}`,
        existingByEmail.id
      );
      db.prepare(
        'INSERT INTO users (id, name, email, password_hash, created_at) VALUES (?, ?, ?, ?, ?)'
      ).run(user.id, user.name, user.email, 'firebase-auth', new Date().toISOString());
      db.prepare('UPDATE documents SET user_id = ? WHERE user_id = ?').run(
        user.id,
        existingByEmail.id
      );
      db.prepare('UPDATE document_chunks SET user_id = ? WHERE user_id = ?').run(
        user.id,
        existingByEmail.id
      );
      db.prepare('UPDATE chat_sessions SET user_id = ? WHERE user_id = ?').run(
        user.id,
        existingByEmail.id
      );
      db.prepare('UPDATE chat_messages SET user_id = ? WHERE user_id = ?').run(
        user.id,
        existingByEmail.id
      );
      db.prepare('UPDATE quizzes SET user_id = ? WHERE user_id = ?').run(
        user.id,
        existingByEmail.id
      );
      db.prepare('UPDATE usage_events SET user_id = ? WHERE user_id = ?').run(
        user.id,
        existingByEmail.id
      );
      db.prepare('UPDATE document_summaries SET user_id = ? WHERE user_id = ?').run(
        user.id,
        existingByEmail.id
      );
      db.prepare('UPDATE evaluation_runs SET user_id = ? WHERE user_id = ?').run(
        user.id,
        existingByEmail.id
      );
      db.prepare('DELETE FROM users WHERE id = ?').run(existingByEmail.id);
    });
    tx();
    return;
  }

  db.prepare(
    'INSERT INTO users (id, name, email, password_hash, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run(user.id, user.name, user.email, 'firebase-auth', new Date().toISOString());
}

const SESSION_SECRET =
  process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 16
    ? process.env.SESSION_SECRET
    : crypto.randomBytes(32).toString('hex');

export const SESSION_COOKIE_NAME = 'studymate_session';
const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  emailVerified?: boolean;
}

export interface AuthenticatedRequest extends Request {
  user?: AuthUser;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  if (!salt || !keyHex) return false;
  const keyBuffer = Buffer.from(keyHex, 'hex');
  const derivedBuffer = crypto.scryptSync(password, salt, 64);
  if (keyBuffer.length !== derivedBuffer.length) return false;
  return crypto.timingSafeEqual(keyBuffer, derivedBuffer);
}

interface TokenPayload {
  sub: string;
  name: string;
  email: string;
  exp: number;
}

export function signSessionToken(user: AuthUser): string {
  const payload: TokenPayload = {
    sub: user.id,
    name: user.name,
    email: user.email,
    exp: Date.now() + TOKEN_TTL_MS,
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifySessionToken(token: string): AuthUser | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [encoded, sig] = parts;
    if (!encoded || !sig) return null;

    const expectedSig = crypto
      .createHmac('sha256', SESSION_SECRET)
      .update(encoded)
      .digest('base64url');

    const sigBuf = Buffer.from(sig, 'utf8');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      return null;
    }

    const payload = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8')
    ) as TokenPayload;

    if (!payload.sub || !payload.email || !payload.exp || Date.now() > payload.exp) {
      return null;
    }

    return {
      id: payload.sub,
      name: payload.name,
      email: payload.email,
    };
  } catch {
    return null;
  }
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const idx = pair.indexOf('=');
    if (idx === -1) continue;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    if (key) {
      out[key] = decodeURIComponent(val);
    }
  }
  return out;
}

export function setSessionCookie(req: Request, res: Response, token: string): void {
  const isHttps =
    req.secure ||
    req.headers['x-forwarded-proto'] === 'https' ||
    (req.headers.origin && req.headers.origin.startsWith('https://'));

  const attributes = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'Path=/',
    `Max-Age=${Math.floor(TOKEN_TTL_MS / 1000)}`,
  ];

  if (isHttps) {
    attributes.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    attributes.push('SameSite=Lax');
  }

  res.setHeader('Set-Cookie', attributes.join('; '));
}

export function clearSessionCookie(req: Request, res: Response): void {
  const isHttps =
    req.secure ||
    req.headers['x-forwarded-proto'] === 'https' ||
    (req.headers.origin && req.headers.origin.startsWith('https://'));

  const attributes = [
    `${SESSION_COOKIE_NAME}=`,
    'HttpOnly',
    'Path=/',
    'Max-Age=0',
  ];

  if (isHttps) {
    attributes.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    attributes.push('SameSite=Lax');
  }

  res.setHeader('Set-Cookie', attributes.join('; '));
}

function isMutatingMethod(method: string): boolean {
  return ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method.toUpperCase());
}

function verifyCsrfForCookieAuth(req: Request): boolean {
  const requestedWith = req.headers['x-requested-with'];
  if (requestedWith === 'StudyMateAI') {
    return true;
  }
  const origin = req.headers.origin;
  const rawHost = (req.headers['x-forwarded-host'] || req.headers.host) as string | undefined;
  const host = rawHost ? rawHost.split(',')[0].trim().toLowerCase() : undefined;
  if (origin && host) {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      if (originHost === host) return true;
    } catch {
      return false;
    }
  }
  return false;
}

export async function requireAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  const authHeader = req.headers.authorization;
  let token: string | undefined;
  let usedCookie = false;

  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7).trim();
  } else {
    const cookies = parseCookies(req.headers.cookie);
    if (cookies[SESSION_COOKIE_NAME]) {
      token = cookies[SESSION_COOKIE_NAME];
      usedCookie = true;
    }
  }

  if (!token) {
    res.status(401).json({ error: 'Authentication required. Please log in.' });
    return;
  }

  if (usedCookie && isMutatingMethod(req.method) && !verifyCsrfForCookieAuth(req)) {
    res.status(403).json({ error: 'Request origin verification failed.' });
    return;
  }

  if (adminApp && !usedCookie) {
    try {
      const decoded = await getAdminAuth(adminApp).verifyIdToken(token);
      const email = (decoded.email || '').trim().toLowerCase();
      const name =
        (typeof decoded.name === 'string' && decoded.name.trim()) ||
        email.split('@')[0] ||
        'Student';
      const user: AuthUser = {
        id: decoded.uid,
        name: name.slice(0, 80),
        email,
        emailVerified: Boolean(decoded.email_verified),
      };
      ensureSqliteUser(user);
      req.user = user;
      next();
      return;
    } catch {
      // Fall through to legacy HMAC check if token is not a Firebase ID token
    }
  }

  const user = verifySessionToken(token);
  if (!user) {
    res.status(401).json({ error: 'Session expired or invalid. Please log in again.' });
    return;
  }

  req.user = user;
  next();
}
