-- StudyMate AI — Supabase PostgreSQL + pgvector Migration
-- Verified embedding model: gemini-embedding-2 (3072 dimensions)
-- Note: pgvector caps standard `vector` indexes at 2,000 dimensions, so we store
-- full 32-bit `vector(3072)` and build an HNSW expression index on `halfvec(3072)`
-- (supported up to 4,000 dimensions in pgvector >= 0.7.0).

-- 1. Enable pgvector extension
CREATE EXTENSION IF NOT EXISTS vector;

-- 2. Create document_chunks table scoped by Firebase user_id and document_id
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

-- 3. Indexes for per-user ownership queries, full-text search, and pgvector similarity
CREATE INDEX IF NOT EXISTS idx_document_chunks_user_doc
  ON public.document_chunks (user_id, document_id, page_number, chunk_index);

CREATE INDEX IF NOT EXISTS idx_document_chunks_fts
  ON public.document_chunks
  USING gin (to_tsvector('english', chunk_text));

CREATE INDEX IF NOT EXISTS idx_document_chunks_embedding_hnsw
  ON public.document_chunks
  USING hnsw ((embedding::halfvec(3072)) halfvec_cosine_ops);

-- 4. Enable Row Level Security (blocks anon/public client access; Express backend
-- accesses via SUPABASE_SERVICE_ROLE_KEY after verifying Firebase ID tokens).
ALTER TABLE public.document_chunks ENABLE ROW LEVEL SECURITY;

-- 5. Vector similarity search RPC scoped strictly to p_user_id (and optional p_document_id).
-- Defaults to returning the top 4 most relevant chunks ordered by cosine distance.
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

-- Restrict direct public execution; service_role retains full access.
REVOKE ALL ON FUNCTION public.match_document_chunks(text, vector, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.match_document_chunks(text, vector, text, integer) TO service_role;
