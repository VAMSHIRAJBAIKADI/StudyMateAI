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
  documentId?: string;
  documentTitle?: string;
  filename?: string;
}

export interface ChatSessionSummary {
  id: string;
  document_id: string;
  document_title: string;
  search_all?: number;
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
  quiz_mode?: 'standard' | 'weak_areas';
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

export interface DocumentSummaryItem {
  documentId: string;
  documentTitle: string;
  summary: string;
  keyPoints: string[];
  createdAt: string;
  updatedAt: string;
}

export type FlashcardRating = 'none' | 'again' | 'good' | 'easy';

export interface FlashcardItem {
  id: string;
  documentId: string;
  documentTitle?: string;
  front: string;
  back: string;
  sourcePage?: number;
  sourceType?: 'generated' | 'custom' | 'quiz';
  status: 'learning' | 'mastered';
  lastRating?: FlashcardRating;
  easeFactor?: number;
  intervalDays?: number;
  repetitions?: number;
  nextReviewAt?: string;
  createdAt: string;
}

export type EvaluationVerdict = 'correct' | 'partly_correct' | 'wrong';

export interface EvaluationItemInput {
  question: string;
  expectedAnswer: string;
}

export interface EvaluationItemResult {
  index: number;
  question: string;
  expectedAnswer: string;
  generatedAnswer: string;
  verdict: EvaluationVerdict;
  score: 1 | 0.5 | 0;
  reason: string;
  sources: SourceCitation[];
}

export interface EvaluationRun {
  id: string;
  documentId: string;
  documentTitle: string;
  label: string;
  totalQuestions: number;
  correctCount: number;
  partlyCorrectCount: number;
  wrongCount: number;
  accuracyPercent: number;
  results: EvaluationItemResult[];
  createdAt: string;
}

export interface ToastMessage {
  id: string;
  type: 'success' | 'error' | 'info';
  title: string;
  description?: string;
}

export type NavTab = 'chat' | 'quizzes' | 'flashcards' | 'history' | 'settings';
