import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { NextFunction, Request, Response } from 'express';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import { classifySupabaseError, requireSupabaseAdmin, SupabaseVectorError } from './supabase.ts';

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

async function ensureSupabaseUser(user: {
  id: string;
  name: string;
  email: string;
}): Promise<void> {
  const supabase = requireSupabaseAdmin();

  const { data: existingById, error: byIdError } = await supabase
    .from('users')
    .select('id, name, email')
    .eq('id', user.id)
    .maybeSingle();

  if (byIdError) {
    throw classifySupabaseError(byIdError, 'user lookup');
  }

  if (existingById) {
    if (existingById.name !== user.name || existingById.email !== user.email) {
      const { error: updateError } = await supabase
        .from('users')
        .update({ name: user.name, email: user.email })
        .eq('id', user.id);

      if (updateError) {
        throw classifySupabaseError(updateError, 'user update');
      }
    }
    return;
  }

  const { data: existingByEmail, error: byEmailError } = await supabase
    .from('users')
    .select('id')
    .eq('email', user.email)
    .maybeSingle();

  if (byEmailError) {
    throw classifySupabaseError(byEmailError, 'user email lookup');
  }

  if (existingByEmail && existingByEmail.id !== user.id) {
    // Atomically reconcile pre-existing email row with Firebase UID in PostgreSQL.
    const { error: rpcError } = await supabase.rpc('reconcile_user_uid', {
      p_old_id: existingByEmail.id,
      p_new_id: user.id,
      p_name: user.name,
      p_email: user.email,
    });

    if (rpcError) {
      throw classifySupabaseError(rpcError, 'user UID reconciliation');
    }
    return;
  }

  const { error: insertError } = await supabase.from('users').insert({
    id: user.id,
    name: user.name,
    email: user.email,
    password_hash: 'firebase-auth',
    created_at: new Date().toISOString(),
  });

  if (insertError && insertError.code !== '23505') {
    throw classifySupabaseError(insertError, 'user insert');
  }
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
    let firebaseUser: AuthUser | null = null;
    try {
      const decoded = await getAdminAuth(adminApp).verifyIdToken(token);
      const email = (decoded.email || '').trim().toLowerCase();
      const name =
        (typeof decoded.name === 'string' && decoded.name.trim()) ||
        email.split('@')[0] ||
        'Student';
      firebaseUser = {
        id: decoded.uid,
        name: name.slice(0, 80),
        email,
        emailVerified: Boolean(decoded.email_verified),
      };
    } catch {
      // Fall through to legacy HMAC check if token is not a Firebase ID token
    }

    if (firebaseUser) {
      try {
        await ensureSupabaseUser(firebaseUser);
      } catch (err) {
        const status = err instanceof SupabaseVectorError ? err.statusCode : 503;
        const message =
          err instanceof Error
            ? err.message
            : 'Database is temporarily unavailable. Please try again shortly.';
        console.error('[Auth] Failed to sync Firebase user to Supabase:', err);
        res.status(status).json({ error: message });
        return;
      }
      req.user = firebaseUser;
      next();
      return;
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
