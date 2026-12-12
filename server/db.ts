import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';

export const DATA_DIR = process.env.DATA_DIR?.trim()
  ? path.resolve(process.env.DATA_DIR.trim())
  : path.resolve(process.cwd(), 'data');

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const dbPath = path.join(DATA_DIR, 'studymate.db');
export const db = new Database(dbPath);

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS documents (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    title TEXT NOT NULL,
    filename TEXT NOT NULL,
    file_type TEXT NOT NULL DEFAULT 'pdf',
    file_size INTEGER NOT NULL,
    page_count INTEGER NOT NULL,
    chunk_count INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS usage_events (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_usage_user_type_time
    ON usage_events (user_id, event_type, created_at_ms);

  CREATE TABLE IF NOT EXISTS document_chunks (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    document_id TEXT NOT NULL,
    page_number INTEGER NOT NULL,
    chunk_index INTEGER NOT NULL,
    content TEXT NOT NULL,
    embedding TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_chunks_user_doc
    ON document_chunks (user_id, document_id);

  CREATE TABLE IF NOT EXISTS chat_sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    document_id TEXT,
    search_all INTEGER NOT NULL DEFAULT 0,
    title TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS chat_messages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    sources_json TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (session_id) REFERENCES chat_sessions(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS quizzes (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    document_id TEXT NOT NULL,
    document_title TEXT NOT NULL,
    difficulty TEXT NOT NULL,
    quiz_mode TEXT NOT NULL DEFAULT 'standard',
    question_count INTEGER NOT NULL,
    questions_json TEXT NOT NULL,
    answers_json TEXT,
    score INTEGER,
    completed_at TEXT,
    created_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS document_summaries (
    document_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    document_title TEXT NOT NULL,
    summary TEXT NOT NULL,
    key_points_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (user_id, document_id),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS evaluation_runs (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    document_id TEXT NOT NULL,
    document_title TEXT NOT NULL,
    label TEXT NOT NULL,
    total_questions INTEGER NOT NULL,
    correct_count INTEGER NOT NULL,
    partly_correct_count INTEGER NOT NULL,
    wrong_count INTEGER NOT NULL,
    accuracy_percent INTEGER NOT NULL,
    results_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_eval_user_created
    ON evaluation_runs (user_id, created_at DESC);
`);

// Safe migration for existing databases lacking file_type on documents
const docColumns = db.prepare(`PRAGMA table_info(documents)`).all() as Array<{ name: string }>;
if (!docColumns.some((c) => c.name === 'file_type')) {
  db.exec(`ALTER TABLE documents ADD COLUMN file_type TEXT NOT NULL DEFAULT 'pdf'`);
}

// Safe migration for existing databases lacking quiz_mode on quizzes
const quizColumns = db.prepare(`PRAGMA table_info(quizzes)`).all() as Array<{ name: string }>;
if (!quizColumns.some((c) => c.name === 'quiz_mode')) {
  db.exec(`ALTER TABLE quizzes ADD COLUMN quiz_mode TEXT NOT NULL DEFAULT 'standard'`);
}

// Safe migration for existing databases where chat_sessions.document_id was NOT NULL
const chatSessionColumns = db.prepare(`PRAGMA table_info(chat_sessions)`).all() as Array<{
  name: string;
  notnull: number;
}>;
const hasSearchAll = chatSessionColumns.some((c) => c.name === 'search_all');
const docIdNotNull = chatSessionColumns.some((c) => c.name === 'document_id' && c.notnull === 1);
if (!hasSearchAll || docIdNotNull) {
  db.pragma('foreign_keys = OFF');
  const migrateChatSessions = db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS chat_sessions_new (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        document_id TEXT,
        search_all INTEGER NOT NULL DEFAULT 0,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
        FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE CASCADE
      );
      INSERT INTO chat_sessions_new (id, user_id, document_id, search_all, title, created_at, updated_at)
      SELECT id, user_id, document_id, 0, title, created_at, updated_at FROM chat_sessions;
      DROP TABLE chat_sessions;
      ALTER TABLE chat_sessions_new RENAME TO chat_sessions;
    `);
  });
  migrateChatSessions();
  db.pragma('foreign_keys = ON');
}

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
  page_number: number;
  chunk_index: number;
  content: string;
  embedding: string;
}

export interface ChatSessionRow {
  id: string;
  user_id: string;
  document_id: string | null;
  search_all: number;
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
