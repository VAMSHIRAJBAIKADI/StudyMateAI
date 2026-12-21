import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export const EMBEDDING_DIMENSIONS = 3072; // Verified output dimension of gemini-embedding-2

export class SupabaseVectorError extends Error {
  statusCode: number;
  code?: string;

  constructor(message: string, options?: { statusCode?: number; code?: string; cause?: unknown }) {
    super(message, options?.cause ? { cause: options.cause } : undefined);
    this.name = 'SupabaseVectorError';
    this.statusCode = options?.statusCode ?? 503;
    this.code = options?.code;
  }
}

let cachedClient: SupabaseClient | null = null;
let cachedConfigKey = '';

function getSupabaseEnv(): { url: string; serviceRoleKey: string } | null {
  const url = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const serviceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!url || !serviceRoleKey) {
    return null;
  }
  return { url, serviceRoleKey };
}

export function isSupabaseConfigured(): boolean {
  const env = getSupabaseEnv();
  if (!env) return false;
  try {
    const parsed = new URL(env.url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function getSupabaseAdmin(): SupabaseClient | null {
  const env = getSupabaseEnv();
  if (!env) return null;

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(env.url);
  } catch {
    throw new SupabaseVectorError(
      'Vector database configuration is invalid (SUPABASE_URL must be a valid URL).',
      { statusCode: 500, code: 'INVALID_SUPABASE_URL' }
    );
  }

  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    throw new SupabaseVectorError(
      'Vector database configuration is invalid (SUPABASE_URL must use http or https).',
      { statusCode: 500, code: 'INVALID_SUPABASE_URL' }
    );
  }

  const nextKey = `${parsedUrl.origin}|${env.serviceRoleKey.length}`;
  if (!cachedClient || cachedConfigKey !== nextKey) {
    cachedClient = createClient(parsedUrl.origin, env.serviceRoleKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });
    cachedConfigKey = nextKey;
  }

  return cachedClient;
}

export function requireSupabaseAdmin(): SupabaseClient {
  const client = getSupabaseAdmin();
  if (!client) {
    throw new SupabaseVectorError(
      'Database is not configured on the server. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in environment variables.',
      { statusCode: 503, code: 'SUPABASE_NOT_CONFIGURED' }
    );
  }
  return client;
}

export function formatPgvectorLiteral(embedding: number[]): string {
  if (!Array.isArray(embedding) || embedding.length !== EMBEDDING_DIMENSIONS) {
    throw new SupabaseVectorError(
      `Invalid embedding vector dimensions: expected ${EMBEDDING_DIMENSIONS}, got ${Array.isArray(embedding) ? embedding.length : 0}.`,
      { statusCode: 400, code: 'INVALID_VECTOR_DIMENSIONS' }
    );
  }
  for (let i = 0; i < embedding.length; i++) {
    if (!Number.isFinite(embedding[i])) {
      throw new SupabaseVectorError(
        `Invalid non-finite float value in embedding vector at index ${i}.`,
        { statusCode: 400, code: 'INVALID_VECTOR_VALUE' }
      );
    }
  }
  return `[${embedding.join(',')}]`;
}

export function classifySupabaseError(
  error: unknown,
  operation: string
): SupabaseVectorError {
  if (error instanceof SupabaseVectorError) {
    return error;
  }

  const errObj =
    error && typeof error === 'object' ? (error as { code?: unknown; message?: unknown; status?: unknown }) : null;
  const code = typeof errObj?.code === 'string' ? errObj.code : undefined;
  const rawMessage =
    typeof errObj?.message === 'string'
      ? errObj.message
      : error instanceof Error
      ? error.message
      : String(error);
  const lower = rawMessage.toLowerCase();

  if (code === '23505' || lower.includes('duplicate key value')) {
    return new SupabaseVectorError(
      `A record with this unique value already exists (${operation}).`,
      { statusCode: 409, code: code || 'UNIQUE_VIOLATION', cause: error }
    );
  }

  if (code === '23503' || lower.includes('violates foreign key constraint')) {
    return new SupabaseVectorError(
      `Referenced record was not found (${operation}).`,
      { statusCode: 400, code: code || 'FOREIGN_KEY_VIOLATION', cause: error }
    );
  }

  if (
    code === '42P01' ||
    code === '42883' ||
    code === 'PGRST202' ||
    code === 'PGRST205' ||
    lower.includes('could not find the function') ||
    lower.includes('could not find the table') ||
    lower.includes('does not exist')
  ) {
    return new SupabaseVectorError(
      'Supabase database schema is not initialized. Run supabase/migrations/002_full_supabase_schema.sql in your Supabase SQL Editor first.',
      { statusCode: 503, code: code || 'SCHEMA_MISSING', cause: error }
    );
  }

  if (
    lower.includes('invalid api key') ||
    lower.includes('jwt') ||
    errObj?.status === 401 ||
    errObj?.status === 403
  ) {
    return new SupabaseVectorError(
      'Supabase authentication failed. Verify SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY on the server.',
      { statusCode: 503, code: code || 'SUPABASE_AUTH_FAILED', cause: error }
    );
  }

  if (lower.includes('dimensions') || code === '22000') {
    return new SupabaseVectorError(
      `Vector dimensions mismatch in Supabase (${operation}). Expected ${EMBEDDING_DIMENSIONS}-dimensional embeddings.`,
      { statusCode: 400, code: code || 'VECTOR_DIMENSION_MISMATCH', cause: error }
    );
  }

  return new SupabaseVectorError(
    `Database ${operation} failed. Please try again shortly.`,
    { statusCode: 503, code, cause: error }
  );
}
