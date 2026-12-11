export interface User {
  id: string;
  name: string;
  email: string;
  emailVerified?: boolean;
}

export interface DocumentItem {
  id: string;
  title: string;
  filename: string;
  file_type?: 'pdf' | 'docx' | 'txt';
  file_size: number;
  page_count: number;
  chunk_count: number;
  created_at: string;
}

export interface DocumentPageText {
  pageNumber: number;
  text: string;
}

export interface UsageQuotaBucket {
  used: number;
  limit: number;
  remaining: number;
  windowLabel: string;
  resetAt: string | null;
}

export interface UsageSummary {
  questions: UsageQuotaBucket;
  uploads: UsageQuotaBucket;
}

export interface SourceCitation {
  pageNumber: number;
  score: number;
  excerpt: string;
}

export interface ChatSessionSummary {
  id: string;
  document_id: string;
  document_title: string;
  title: string;
  message_count: number;
  created_at: string;
  updated_at: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  sources?: SourceCitation[];
  created_at: string;
}

export interface QuizQuestion {
  question: string;
  options: string[];
  correctAnswer?: string;
  explanation?: string;
  sourcePage?: number;
}

export type QuizDifficulty = 'easy' | 'medium' | 'hard';
export type QuizQuestionCount = 5 | 10 | 15 | 20;

export interface QuizItem {
  id: string;
  document_id: string;
  document_title: string;
  difficulty: QuizDifficulty;
  question_count: number;
  questions: QuizQuestion[];
  answers: string[] | null;
  score: number | null;
  completed_at: string | null;
  created_at: string;
}

export interface ScoreHistoryPoint {
  id: string;
  documentTitle: string;
  difficulty: QuizDifficulty;
  score: number;
  total: number;
  percentage: number;
  completedAt: string;
}

export interface HistoryOverview {
  stats: {
    documentCount: number;
    chatCount: number;
    quizCount: number;
    completedQuizCount: number;
    averageScorePercent: number | null;
  };
  scoreHistory: ScoreHistoryPoint[];
  documents: DocumentItem[];
  chats: ChatSessionSummary[];
  quizzes: QuizItem[];
}

export interface FlashcardItem {
  id: string;
  documentId: string;
  front: string;
  back: string;
  sourcePage?: number;
  status: 'learning' | 'mastered';
  createdAt: string;
}

export interface ToastMessage {
  id: string;
  type: 'success' | 'error' | 'info';
  title: string;
  description?: string;
}

export type NavTab = 'chat' | 'quizzes' | 'flashcards' | 'history' | 'settings';
