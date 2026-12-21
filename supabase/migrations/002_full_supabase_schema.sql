-- StudyMate AI — Complete Supabase PostgreSQL + pgvector Schema Migration
-- Safe & idempotent: works on BOTH a fresh Supabase project AND a project where
-- 001_pgvector_document_chunks.sql has already been executed.
--
-- Verified embedding model: gemini-embedding-2 (3072 dimensions)
-- Note: pgvector caps standard `vector` indexes at 2,000 dimensions, so we store
-- full 32-bit `vector(3072)` and build an HNSW expression index on `halfvec(3072)`
-- (supported up to 4,000 dimensions in pgvector >= 0.7.0).

-- 1. Enable pgvector extension
CREATE EXTENSION IF NOT EXISTS vector;

-- 2. Users table (TEXT id supports both Firebase UIDs and UUID strings)
CREATE TABLE IF NOT EXISTS public.users (
  id text PRIMARY KEY,
  name text NOT NULL,
  email text UNIQUE NOT NULL,
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_users_email
  ON public.users (email);

-- 3. Documents metadata table
CREATE TABLE IF NOT EXISTS public.documents (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  title text NOT NULL,
  filename text NOT NULL,
  file_type text NOT NULL DEFAULT 'pdf',
  file_size integer NOT NULL CHECK (file_size >= 0),
  page_count integer NOT NULL CHECK (page_count >= 0),
  chunk_count integer NOT NULL CHECK (chunk_count >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_documents_user_created
  ON public.documents (user_id, created_at DESC);

-- 4. Usage events table (rate limiting: 30 questions/hour, 10 uploads/day)
CREATE TABLE IF NOT EXISTS public.usage_events (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  event_type text NOT NULL CHECK (event_type IN ('question', 'upload')),
  created_at_ms bigint NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_usage_events_user_type_time
  ON public.usage_events (user_id, event_type, created_at_ms);

-- 5. Document chunks + pgvector embeddings table
-- Compatible with 001_pgvector_document_chunks.sql (uuid PK, vector(3072)).
-- Ownership and cascading deletes are enforced by the Express backend and
-- reconcile_user_uid RPC so existing chunks from 001 migrate without errors.
CREATE TABLE IF NOT EXISTS public.document_chunks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL,
  document_id text NOT NULL,
  document_title text,
  filename text,
  page_number integer NOT NULL CHECK (page_number >= 1),
  chunk_index integer NOT NULL DEFAULT 0 CHECK (chunk_index >= 0),
  chunk_text text NOT NULL,
  embedding vector(3072) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_document_chunks_user_doc
  ON public.document_chunks (user_id, document_id, page_number, chunk_index);

CREATE INDEX IF NOT EXISTS idx_document_chunks_fts
  ON public.document_chunks
  USING gin (to_tsvector('english', chunk_text));

CREATE INDEX IF NOT EXISTS idx_document_chunks_embedding_hnsw
  ON public.document_chunks
  USING hnsw ((embedding::halfvec(3072)) halfvec_cosine_ops);

-- 6. Chat sessions table (document_id is NULL when search_all = true)
CREATE TABLE IF NOT EXISTS public.chat_sessions (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  document_id text REFERENCES public.documents(id) ON DELETE CASCADE,
  search_all boolean NOT NULL DEFAULT false,
  title text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_chat_sessions_user_updated
  ON public.chat_sessions (user_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_chat_sessions_document
  ON public.chat_sessions (document_id);

-- 7. Chat messages table
CREATE TABLE IF NOT EXISTS public.chat_messages (
  id text PRIMARY KEY,
  session_id text NOT NULL REFERENCES public.chat_sessions(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('user', 'assistant')),
  content text NOT NULL,
  sources_json text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_chat_messages_session_created
  ON public.chat_messages (session_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_chat_messages_user_session
  ON public.chat_messages (user_id, session_id);

-- 8. Quizzes table
CREATE TABLE IF NOT EXISTS public.quizzes (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  document_id text NOT NULL REFERENCES public.documents(id) ON DELETE CASCADE,
  document_title text NOT NULL,
  difficulty text NOT NULL DEFAULT 'medium' CHECK (difficulty IN ('easy', 'medium', 'hard')),
  quiz_mode text NOT NULL DEFAULT 'standard' CHECK (quiz_mode IN ('standard', 'weak_areas')),
  question_count integer NOT NULL CHECK (question_count >= 1),
  questions_json text NOT NULL,
  answers_json text,
  score integer,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_quizzes_user_created
  ON public.quizzes (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_quizzes_user_doc_completed
  ON public.quizzes (user_id, document_id, completed_at DESC);

-- 9. Document summaries table
CREATE TABLE IF NOT EXISTS public.document_summaries (
  document_id text NOT NULL REFERENCES public.documents(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  document_title text NOT NULL,
  summary text NOT NULL,
  key_points_json text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, document_id)
);

CREATE INDEX IF NOT EXISTS idx_document_summaries_document
  ON public.document_summaries (document_id);

-- 10. RAG Evaluation runs table
CREATE TABLE IF NOT EXISTS public.evaluation_runs (
  id text PRIMARY KEY,
  user_id text NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  document_id text NOT NULL REFERENCES public.documents(id) ON DELETE CASCADE,
  document_title text NOT NULL,
  label text NOT NULL,
  total_questions integer NOT NULL CHECK (total_questions >= 1),
  correct_count integer NOT NULL DEFAULT 0,
  partly_correct_count integer NOT NULL DEFAULT 0,
  wrong_count integer NOT NULL DEFAULT 0,
  accuracy_percent integer NOT NULL DEFAULT 0,
  results_json text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_evaluation_runs_user_created
  ON public.evaluation_runs (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_evaluation_runs_user_doc_created
  ON public.evaluation_runs (user_id, document_id, created_at DESC);

-- 11. Enable Row Level Security on ALL tables (blocks anon/public client access;
-- Express backend uses SUPABASE_SERVICE_ROLE_KEY after verifying Firebase ID tokens
-- or HMAC session tokens and scopes every query strictly by user_id).
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.usage_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.document_chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quizzes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.document_summaries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.evaluation_runs ENABLE ROW LEVEL SECURITY;

-- 12. Vector similarity search RPC scoped strictly to p_user_id (and optional p_document_id).
-- Uses halfvec(3072) HNSW cosine distance index.
CREATE OR REPLACE FUNCTION public.match_document_chunks(
  p_user_id text,
  p_query_embedding vector(3072),
  p_document_id text DEFAULT NULL,
  p_match_count integer DEFAULT 4
)
RETURNS TABLE (
  id uuid,
  user_id text,
  document_id text,
  document_title text,
  filename text,
  page_number integer,
  chunk_index integer,
  chunk_text text,
  similarity double precision
)
LANGUAGE sql
STABLE
SET search_path = public, extensions
AS $$
  SELECT
    dc.id,
    dc.user_id,
    dc.document_id,
    dc.document_title,
    dc.filename,
    dc.page_number,
    dc.chunk_index,
    dc.chunk_text,
    1.0 - (dc.embedding::halfvec(3072) <=> p_query_embedding::halfvec(3072)) AS similarity
  FROM public.document_chunks dc
  WHERE dc.user_id = p_user_id
    AND (p_document_id IS NULL OR dc.document_id = p_document_id)
  ORDER BY dc.embedding::halfvec(3072) <=> p_query_embedding::halfvec(3072)
  LIMIT LEAST(GREATEST(COALESCE(p_match_count, 4), 1), 50);
$$;

REVOKE ALL ON FUNCTION public.match_document_chunks(text, vector, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.match_document_chunks(text, vector, text, integer) TO service_role;

-- 13. Atomic user UID reconciliation RPC (re-links all user-owned rows when a
-- pre-existing email account signs in with Firebase Authentication).
CREATE OR REPLACE FUNCTION public.reconcile_user_uid(
  p_old_id text,
  p_new_id text,
  p_name text,
  p_email text
)
RETURNS void
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF p_old_id IS NULL OR p_new_id IS NULL OR p_old_id = p_new_id THEN
    RETURN;
  END IF;

  -- Free the unique email slot on the legacy row before inserting the Firebase UID row.
  UPDATE public.users
    SET email = 'migrated-' || p_old_id || '-' || p_email
    WHERE id = p_old_id;

  INSERT INTO public.users (id, name, email, password_hash, created_at)
    VALUES (p_new_id, p_name, p_email, 'firebase-auth', now())
    ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, email = EXCLUDED.email;

  UPDATE public.documents SET user_id = p_new_id WHERE user_id = p_old_id;
  UPDATE public.document_chunks SET user_id = p_new_id WHERE user_id = p_old_id;
  UPDATE public.chat_sessions SET user_id = p_new_id WHERE user_id = p_old_id;
  UPDATE public.chat_messages SET user_id = p_new_id WHERE user_id = p_old_id;
  UPDATE public.quizzes SET user_id = p_new_id WHERE user_id = p_old_id;
  UPDATE public.usage_events SET user_id = p_new_id WHERE user_id = p_old_id;
  UPDATE public.document_summaries SET user_id = p_new_id WHERE user_id = p_old_id;
  UPDATE public.evaluation_runs SET user_id = p_new_id WHERE user_id = p_old_id;

  DELETE FROM public.users WHERE id = p_old_id;
END;
$$;

REVOKE ALL ON FUNCTION public.reconcile_user_uid(text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.reconcile_user_uid(text, text, text, text) TO service_role;
