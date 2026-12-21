// Shared Supabase PostgreSQL table row interfaces.
// SQLite has been completely removed; all persistence uses Supabase PostgreSQL + pgvector
// via server/supabase.ts.

export interface UserRow {
  id: string;
  name: string;
  email: string;
  password_hash: string;
  created_at: string;
}

export interface DocumentRow {
  id: string;
  user_id: string;
  title: string;
  filename: string;
  file_type: string;
  file_size: number;
  page_count: number;
  chunk_count: number;
  created_at: string;
}

export interface ChunkRow {
  id: string;
  user_id: string;
  document_id: string;
  document_title?: string | null;
  filename?: string | null;
  page_number: number;
  chunk_index: number;
  chunk_text: string;
  embedding?: string;
}

export interface ChatSessionRow {
  id: string;
  user_id: string;
  document_id: string | null;
  search_all: boolean | number;
  title: string;
  created_at: string;
  updated_at: string;
}

export interface ChatMessageRow {
  id: string;
  session_id: string;
  user_id: string;
  role: string;
  content: string;
  sources_json: string | null;
  created_at: string;
}

export interface QuizRow {
  id: string;
  user_id: string;
  document_id: string;
  document_title: string;
  difficulty: string;
  quiz_mode: string;
  question_count: number;
  questions_json: string;
  answers_json: string | null;
  score: number | null;
  completed_at: string | null;
  created_at: string;
}

export interface DocumentSummaryRow {
  document_id: string;
  user_id: string;
  document_title: string;
  summary: string;
  key_points_json: string;
  created_at: string;
  updated_at: string;
}

export interface EvaluationRunRow {
  id: string;
  user_id: string;
  document_id: string;
  document_title: string;
  label: string;
  total_questions: number;
  correct_count: number;
  partly_correct_count: number;
  wrong_count: number;
  accuracy_percent: number;
  results_json: string;
  created_at: string;
}

export interface UsageEventRow {
  id: string;
  user_id: string;
  event_type: 'question' | 'upload';
  created_at_ms: number;
}
