import crypto from 'crypto';
import path from 'path';
import { classifySupabaseError, requireSupabaseAdmin } from './supabase.ts';

export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB
export const QUESTIONS_LIMIT_PER_HOUR = 30;
export const QUESTIONS_WINDOW_MS = 60 * 60 * 1000; // 1 hour
export const UPLOADS_LIMIT_PER_DAY = 10;
export const UPLOADS_WINDOW_MS = 24 * 60 * 60 * 1000; // 24 hours

export type SupportedFileType = 'pdf' | 'docx' | 'txt';
export type UsageEventType = 'question' | 'upload';

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

export function isSafeId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_ID_REGEX.test(value);
}

/**
 * Strips ASCII control characters (except newlines/tabs when preserveNewlines is true),
 * strips zero-width invisible spoofing characters, normalizes Unicode NFC, and enforces max length.
 */
export function sanitizeTextInput(
  value: unknown,
  maxLength = 4000,
  preserveNewlines = true
): string {
  if (typeof value !== 'string') return '';
  const withoutControls = preserveNewlines
    ? value
        .replace(/\r\n/g, '\n')
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, ' ')
    : value.replace(/[\x00-\x1F\x7F]/g, ' ');

  return withoutControls
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .normalize('NFC')
    .trim()
    .slice(0, maxLength);
}

export function sanitizeSingleLine(value: unknown, maxLength = 200): string {
  return sanitizeTextInput(value, maxLength, false).replace(/\s+/g, ' ').trim();
}

export function sanitizeFilename(value: unknown, fallback = 'document.pdf'): string {
  if (typeof value !== 'string') return fallback;
  const base = path.basename(value.trim());
  const cleaned = base
    .replace(/[\x00-\x1F\x7F]/g, '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/\.{2,}/g, '.')
    .trim()
    .slice(0, 180);
  return cleaned || fallback;
}

const PDF_MIMES = new Set(['application/pdf', 'application/x-pdf']);
const DOCX_MIMES = new Set([
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/zip',
  'application/x-zip-compressed',
]);
const TXT_MIMES = new Set(['text/plain']);
const GENERIC_MIMES = new Set(['', 'application/octet-stream']);

export function detectSupportedFileType(
  filename: string,
  mimeType?: string
): SupportedFileType | null {
  const lowerName = path.basename(filename || '').toLowerCase();
  const ext = path.extname(lowerName);
  const normalizedMime = (mimeType || '').split(';')[0].trim().toLowerCase();

  if (ext === '.pdf') {
    if (GENERIC_MIMES.has(normalizedMime) || PDF_MIMES.has(normalizedMime)) {
      return 'pdf';
    }
    return null;
  }

  if (ext === '.docx') {
    if (GENERIC_MIMES.has(normalizedMime) || DOCX_MIMES.has(normalizedMime)) {
      return 'docx';
    }
    return null;
  }

  if (ext === '.txt') {
    if (GENERIC_MIMES.has(normalizedMime) || TXT_MIMES.has(normalizedMime)) {
      return 'txt';
    }
    return null;
  }

  // Reject any unrecognized or missing extension (or mismatched MIME/extension)
  return null;
}

export function validateUploadedFileBuffer(
  buffer: Buffer,
  fileType: SupportedFileType
): { valid: boolean; error?: string } {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { valid: false, error: 'Uploaded file is empty.' };
  }

  if (buffer.length > MAX_UPLOAD_BYTES) {
    return { valid: false, error: 'Maximum file size allowed is 50 MB.' };
  }

  if (fileType === 'pdf') {
    const magic = buffer.subarray(0, 5).toString('ascii');
    if (magic !== '%PDF-') {
      return { valid: false, error: 'Uploaded file does not appear to be a valid PDF.' };
    }
    return { valid: true };
  }

  if (fileType === 'docx') {
    const hasZipSignature =
      buffer.length >= 4 &&
      buffer[0] === 0x50 &&
      buffer[1] === 0x4b &&
      (buffer[2] === 0x03 || buffer[2] === 0x05 || buffer[2] === 0x07);
    if (!hasZipSignature) {
      return { valid: false, error: 'Uploaded file does not appear to be a valid DOCX document.' };
    }
    return { valid: true };
  }

  // TXT: Reject binary files containing NUL bytes and verify valid UTF-8 encoding
  if (buffer.includes(0)) {
    return { valid: false, error: 'Uploaded TXT file appears to contain binary data.' };
  }

  try {
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    if (!decoded.trim()) {
      return { valid: false, error: 'Uploaded TXT file is empty.' };
    }
    return { valid: true };
  } catch {
    return { valid: false, error: 'Uploaded TXT file must be valid UTF-8 plain text.' };
  }
}

export interface RateLimitWindowStatus {
  allowed: boolean;
  used: number;
  limit: number;
  remaining: number;
  resetAt: string | null;
  retryAfterSeconds: number;
  message?: string;
}

export interface UserUsageSummary {
  questions: {
    used: number;
    limit: number;
    remaining: number;
    windowLabel: string;
    resetAt: string | null;
  };
  uploads: {
    used: number;
    limit: number;
    remaining: number;
    windowLabel: string;
    resetAt: string | null;
  };
}

function formatWaitDuration(ms: number): string {
  const totalMinutes = Math.max(1, Math.ceil(ms / 60_000));
  if (totalMinutes < 60) {
    return `${totalMinutes} minute${totalMinutes === 1 ? '' : 's'}`;
  }
  const hours = Math.ceil(totalMinutes / 60);
  return `${hours} hour${hours === 1 ? '' : 's'}`;
}

export async function pruneExpiredUsageEvents(
  userId: string,
  nowMs = Date.now()
): Promise<void> {
  const supabase = requireSupabaseAdmin();
  const oldestRetainedMs = nowMs - UPLOADS_WINDOW_MS;
  const { error } = await supabase
    .from('usage_events')
    .delete()
    .eq('user_id', userId)
    .lt('created_at_ms', oldestRetainedMs);

  if (error) {
    throw classifySupabaseError(error, 'usage event cleanup');
  }
}

export async function checkRateLimit(
  userId: string,
  eventType: UsageEventType,
  nowMs = Date.now()
): Promise<RateLimitWindowStatus> {
  const supabase = requireSupabaseAdmin();
  const limit = eventType === 'question' ? QUESTIONS_LIMIT_PER_HOUR : UPLOADS_LIMIT_PER_DAY;
  const windowMs = eventType === 'question' ? QUESTIONS_WINDOW_MS : UPLOADS_WINDOW_MS;
  const windowStart = nowMs - windowMs;

  const { data, error } = await supabase
    .from('usage_events')
    .select('created_at_ms')
    .eq('user_id', userId)
    .eq('event_type', eventType)
    .gte('created_at_ms', windowStart)
    .order('created_at_ms', { ascending: true });

  if (error) {
    throw classifySupabaseError(error, 'rate limit check');
  }

  const rows = (data ?? []) as Array<{ created_at_ms: number | string }>;
  const used = rows.length;
  const remaining = Math.max(0, limit - used);
  const rawOldest = rows[0]?.created_at_ms;
  const oldestMs =
    rawOldest !== undefined && rawOldest !== null ? Number(rawOldest) : NaN;
  const resetMs = Number.isFinite(oldestMs) ? oldestMs + windowMs : null;
  const resetAt = resetMs !== null ? new Date(resetMs).toISOString() : null;

  if (used >= limit && resetMs !== null) {
    const waitMs = Math.max(1000, resetMs - nowMs);
    const waitText = formatWaitDuration(waitMs);
    const message =
      eventType === 'question'
        ? `You've reached the limit of ${QUESTIONS_LIMIT_PER_HOUR} questions per hour. Please try again in ${waitText}.`
        : `You've reached the daily limit of ${UPLOADS_LIMIT_PER_DAY} document uploads. Please try again in ${waitText}.`;

    return {
      allowed: false,
      used,
      limit,
      remaining: 0,
      resetAt,
      retryAfterSeconds: Math.ceil(waitMs / 1000),
      message,
    };
  }

  return {
    allowed: true,
    used,
    limit,
    remaining,
    resetAt,
    retryAfterSeconds: 0,
  };
}

export async function recordUsageEvent(
  userId: string,
  eventType: UsageEventType,
  nowMs = Date.now()
): Promise<void> {
  const supabase = requireSupabaseAdmin();
  await pruneExpiredUsageEvents(userId, nowMs);

  const { error } = await supabase.from('usage_events').insert({
    id: crypto.randomUUID(),
    user_id: userId,
    event_type: eventType,
    created_at_ms: nowMs,
  });

  if (error) {
    throw classifySupabaseError(error, 'usage event insert');
  }
}

export async function getUserUsageSummary(
  userId: string,
  nowMs = Date.now()
): Promise<UserUsageSummary> {
  await pruneExpiredUsageEvents(userId, nowMs);
  const [qStatus, uStatus] = await Promise.all([
    checkRateLimit(userId, 'question', nowMs),
    checkRateLimit(userId, 'upload', nowMs),
  ]);

  return {
    questions: {
      used: qStatus.used,
      limit: qStatus.limit,
      remaining: qStatus.remaining,
      windowLabel: 'per hour',
      resetAt: qStatus.resetAt,
    },
    uploads: {
      used: uStatus.used,
      limit: uStatus.limit,
      remaining: uStatus.remaining,
      windowLabel: 'per day',
      resetAt: uStatus.resetAt,
    },
  };
}
