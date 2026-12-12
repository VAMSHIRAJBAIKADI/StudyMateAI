import { useEffect, useState } from 'react';
import { AlertCircle, Download, ExternalLink, Trash2 } from 'lucide-react';
import {
  deleteChatSession,
  deleteDocument,
  deleteQuiz,
  fetchHistoryOverview,
} from '../api';
import {
  deleteDocumentChatFromFirestore,
  deleteDocumentFlashcardsFromFirestore,
  deleteDocumentSummaryFromFirestore,
  deleteQuizResultFromFirestore,
} from '../firebase';
import type { HistoryOverview, QuizItem } from '../types';
import { exportQuizResultToPdf } from '../utils/pdfExport';
import { deletePdfFile } from '../utils/pdfStorage';

interface HistoryViewProps {
  onOpenChatSession: (sessionId: string, documentId: string) => void;
  onReviewQuiz: (quiz: QuizItem) => void;
  onDataChanged: () => Promise<void>;
  onNotify: (toast: {
    type: 'success' | 'error' | 'info';
    title: string;
    description?: string;
  }) => void;
}

function formatDateShort(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  });
}

function formatDateFull(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function HistoryView({
  onOpenChatSession,
  onReviewQuiz,
  onDataChanged,
  onNotify,
}: HistoryViewProps) {
  const [overview, setOverview] = useState<HistoryOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeSubTab, setActiveSubTab] = useState<'quizzes' | 'chats' | 'documents'>(
    'quizzes'
  );
  const [confirmKey, setConfirmKey] = useState<string | null>(null);
  const [deletingKey, setDeletingKey] = useState<string | null>(null);
  const [hoveredPointIdx, setHoveredPointIdx] = useState<number | null>(null);

  const loadOverview = async () => {
    setError(null);
    try {
      const data = await fetchHistoryOverview();
      setOverview(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load study history.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadOverview();
  }, []);

  const handleDelete = async (
    kind: 'document' | 'chat' | 'quiz',
    id: string
  ) => {
    const key = `${kind}:${id}`;
    setDeletingKey(key);
    setError(null);
    try {
      if (kind === 'document') {
        await deleteDocument(id);
        void deletePdfFile(id);
        void deleteDocumentChatFromFirestore(id).catch(() => undefined);
        void deleteDocumentSummaryFromFirestore(id).catch(() => undefined);
        void deleteDocumentFlashcardsFromFirestore(id).catch(() => undefined);
      }
      if (kind === 'chat') await deleteChatSession(id);
      if (kind === 'quiz') {
        await deleteQuiz(id);
        void deleteQuizResultFromFirestore(id).catch(() => undefined);
      }
      setConfirmKey(null);
      await loadOverview();
      await onDataChanged();
      onNotify({
        type: 'info',
        title: `${kind.charAt(0).toUpperCase() + kind.slice(1)} deleted`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Delete operation failed.';
      setError(msg);
      onNotify({ type: 'error', title: 'Delete failed', description: msg });
    } finally {
      setDeletingKey(null);
    }
  };

  if (loading) {
    return (
      <div className="p-4 sm:p-8 max-w-5xl mx-auto space-y-6 animate-pulse">
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          {[1, 2, 3, 4].map((i) => (
            <div
              key={i}
              className="h-24 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3"
            >
              <div className="h-3 w-24 rounded bg-slate-200 dark:bg-slate-800" />
              <div className="h-7 w-12 rounded bg-slate-200 dark:bg-slate-800" />
            </div>
          ))}
        </div>
        <div className="h-64 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900" />
        <div className="h-56 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900" />
      </div>
    );
  }

  if (!overview) {
    return (
      <div className="p-4 sm:p-8 max-w-5xl mx-auto">
        <div
          role="alert"
          className="rounded-xl border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 p-5 flex flex-wrap items-center justify-between gap-3 text-sm text-red-800 dark:text-red-200"
        >
          <div className="flex items-center gap-2.5">
            <AlertCircle className="h-4 w-4 text-red-600 dark:text-red-400 shrink-0" />
            <span>{error || 'Unable to load history.'}</span>
          </div>
          <button
            type="button"
            onClick={() => {
              setLoading(true);
              void loadOverview();
            }}
            className="rounded-lg border border-red-300 dark:border-red-800 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-medium text-red-800 dark:text-red-200 hover:bg-red-100/60 dark:hover:bg-red-950/60 cursor-pointer"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  const { stats, scoreHistory, documents, chats, quizzes } = overview;

  // Chart dimensions
  const chartW = 720;
  const chartH = 220;
  const padL = 44;
  const padR = 24;
  const padT = 20;
  const padB = 34;
  const plotW = chartW - padL - padR;
  const plotH = chartH - padT - padB;

  const points = scoreHistory.map((item, idx) => {
    const x =
      scoreHistory.length === 1
        ? padL + plotW / 2
        : padL + (idx / (scoreHistory.length - 1)) * plotW;
    const y = padT + ((100 - item.percentage) / 100) * plotH;
    return { ...item, x, y, idx };
  });

  const polylinePoints = points.map((p) => `${p.x},${p.y}`).join(' ');
  const areaPoints =
    points.length > 1
      ? `${points[0].x},${padT + plotH} ${polylinePoints} ${
          points[points.length - 1].x
        },${padT + plotH}`
      : '';

  const hoveredPoint =
    hoveredPointIdx !== null ? points[hoveredPointIdx] ?? null : null;

  return (
    <div className="p-4 sm:p-8 max-w-5xl mx-auto space-y-6">
      {error && (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-xl border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 px-4 py-3 text-sm text-red-800 dark:text-red-200"
        >
          <AlertCircle className="h-4 w-4 text-red-600 dark:text-red-400 mt-0.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* 4-column summary strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 rounded-2xl divide-y lg:divide-y-0 lg:divide-x divide-slate-200 dark:divide-slate-800 shadow-xs">
        <div className="p-5">
          <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
            Documents Indexed
          </div>
          <div className="mt-1.5 font-mono text-2xl font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
            {stats.documentCount}
          </div>
        </div>
        <div className="p-5">
          <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
            Chat Sessions
          </div>
          <div className="mt-1.5 font-mono text-2xl font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
            {stats.chatCount}
          </div>
        </div>
        <div className="p-5">
          <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
            Quizzes Completed
          </div>
          <div className="mt-1.5 font-mono text-2xl font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
            {stats.completedQuizCount}
          </div>
        </div>
        <div className="p-5">
          <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
            Average Quiz Score
          </div>
          <div className="mt-1.5 font-mono text-2xl font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
            {stats.averageScorePercent !== null ? `${stats.averageScorePercent}%` : '—'}
          </div>
        </div>
      </div>

      {/* Quiz scores over time chart */}
      <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 shadow-xs">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 pb-4 border-b border-slate-100 dark:border-slate-800">
          <div>
            <h2 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
              Quiz Scores Over Time
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Chronological percentage scores across completed practice quizzes
            </p>
          </div>
          {hoveredPoint && (
            <div className="text-xs font-mono text-indigo-600 dark:text-indigo-400 tabular-nums">
              {hoveredPoint.documentTitle} · {hoveredPoint.score}/{hoveredPoint.total} (
              {hoveredPoint.percentage}%) · {formatDateShort(hoveredPoint.completedAt)}
            </div>
          )}
        </div>

        {points.length === 0 ? (
          <div className="py-12 text-center text-sm text-slate-500 dark:text-slate-400">
            Complete a quiz to track your score progression over time.
          </div>
        ) : (
          <div className="mt-4 w-full overflow-x-auto">
            <svg
              viewBox={`0 0 ${chartW} ${chartH}`}
              className="w-full min-w-[480px] h-56 overflow-visible"
              role="img"
              aria-label="Line chart of quiz scores over time"
            >
              {[0, 25, 50, 75, 100].map((tick) => {
                const y = padT + ((100 - tick) / 100) * plotH;
                return (
                  <g key={tick}>
                    <line
                      x1={padL}
                      y1={y}
                      x2={chartW - padR}
                      y2={y}
                      className="stroke-slate-200 dark:stroke-slate-800"
                      strokeDasharray="3 3"
                    />
                    <text
                      x={padL - 8}
                      y={y + 4}
                      textAnchor="end"
                      className="fill-slate-400 dark:fill-slate-500 text-[11px] font-mono"
                    >
                      {tick}%
                    </text>
                  </g>
                );
              })}

              {areaPoints && (
                <polygon
                  points={areaPoints}
                  fill="rgba(79, 70, 229, 0.12)"
                />
              )}

              {points.length > 1 && (
                <polyline
                  fill="none"
                  stroke="#4f46e5"
                  strokeWidth="2.25"
                  points={polylinePoints}
                />
              )}

              {points.map((pt) => (
                <g key={pt.id}>
                  <circle
                    cx={pt.x}
                    cy={pt.y}
                    r={hoveredPointIdx === pt.idx ? 6 : 4.5}
                    fill="#4f46e5"
                    className="stroke-white dark:stroke-slate-900 cursor-pointer transition-all"
                    strokeWidth="2"
                    onMouseEnter={() => setHoveredPointIdx(pt.idx)}
                    onMouseLeave={() => setHoveredPointIdx(null)}
                  />
                  <text
                    x={pt.x}
                    y={chartH - 8}
                    textAnchor="middle"
                    className="fill-slate-400 dark:fill-slate-500 text-[10px] font-mono"
                  >
                    {formatDateShort(pt.completedAt)}
                  </text>
                </g>
              ))}
            </svg>
          </div>
        )}
      </section>

      {/* Past Records Tabs */}
      <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden shadow-xs">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b border-slate-200 dark:border-slate-800 px-6 py-4">
          <h3 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
            Saved Activity
          </h3>

          <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg self-start sm:self-auto">
            <button
              type="button"
              onClick={() => setActiveSubTab('quizzes')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0 tabular-nums ${
                activeSubTab === 'quizzes'
                  ? 'bg-white dark:bg-slate-900 text-indigo-700 dark:text-indigo-300 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              Past Quizzes ({quizzes.length})
            </button>
            <button
              type="button"
              onClick={() => setActiveSubTab('chats')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0 tabular-nums ${
                activeSubTab === 'chats'
                  ? 'bg-white dark:bg-slate-900 text-indigo-700 dark:text-indigo-300 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              Past Chats ({chats.length})
            </button>
            <button
              type="button"
              onClick={() => setActiveSubTab('documents')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap shrink-0 tabular-nums ${
                activeSubTab === 'documents'
                  ? 'bg-white dark:bg-slate-900 text-indigo-700 dark:text-indigo-300 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              Past Documents ({documents.length})
            </button>
          </div>
        </div>

        {/* Past Quizzes */}
        {activeSubTab === 'quizzes' && (
          <div className="divide-y divide-slate-100 dark:divide-slate-800">
            {quizzes.length === 0 ? (
              <div className="px-6 py-10 text-center text-sm text-slate-500 dark:text-slate-400">
                No quizzes generated yet.
              </div>
            ) : (
              quizzes.map((quiz) => {
                const key = `quiz:${quiz.id}`;
                const pct =
                  quiz.score !== null
                    ? Math.round((quiz.score / Math.max(1, quiz.question_count)) * 100)
                    : null;

                return (
                  <div
                    key={quiz.id}
                    className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 px-6 py-4 hover:bg-slate-50/70 dark:hover:bg-slate-800/40"
                  >
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">
                        {quiz.document_title}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400 tabular-nums capitalize">
                        {quiz.quiz_mode === 'weak_areas' && (
                          <>
                            <span className="font-medium text-indigo-600 dark:text-indigo-400">
                              Weak Areas
                            </span>
                            <span aria-hidden="true">·</span>
                          </>
                        )}
                        <span>{quiz.difficulty}</span>
                        <span aria-hidden="true">·</span>
                        <span>{quiz.question_count} questions</span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono">
                          {quiz.score !== null
                            ? `Score: ${quiz.score}/${quiz.question_count} (${pct}%)`
                            : 'Not yet submitted'}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>{formatDateFull(quiz.completed_at ?? quiz.created_at)}</span>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          exportQuizResultToPdf(quiz);
                          onNotify({ type: 'success', title: 'Exported quiz results to PDF' });
                        }}
                        aria-label={`Export ${quiz.document_title} quiz results to PDF`}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap shrink-0"
                      >
                        <Download className="h-3.5 w-3.5 text-slate-500 dark:text-slate-400" />
                        <span>PDF</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => onReviewQuiz(quiz)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap shrink-0"
                      >
                        <ExternalLink className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                        <span>{quiz.score !== null ? 'Review' : 'Resume'}</span>
                      </button>

                      {confirmKey === key ? (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={deletingKey === key}
                            onClick={() => void handleDelete('quiz', quiz.id)}
                            className="rounded-lg bg-red-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-red-700 cursor-pointer whitespace-nowrap"
                          >
                            Confirm
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmKey(null)}
                            className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 cursor-pointer whitespace-nowrap"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmKey(key)}
                          aria-label="Delete quiz"
                          className="rounded-lg p-1.5 text-slate-400 hover:bg-red-50 dark:hover:bg-red-950/40 hover:text-red-600 dark:hover:text-red-400 cursor-pointer"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}

        {/* Past Chats */}
        {activeSubTab === 'chats' && (
          <div className="divide-y divide-slate-100 dark:divide-slate-800">
            {chats.length === 0 ? (
              <div className="px-6 py-10 text-center text-sm text-slate-500 dark:text-slate-400">
                No chat sessions recorded yet.
              </div>
            ) : (
              chats.map((chat) => {
                const key = `chat:${chat.id}`;
                return (
                  <div
                    key={chat.id}
                    className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 px-6 py-4 hover:bg-slate-50/70 dark:hover:bg-slate-800/40"
                  >
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">
                        {chat.title}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                        <span>{chat.document_title}</span>
                        <span aria-hidden="true">·</span>
                        <span>{chat.message_count} messages</span>
                        <span aria-hidden="true">·</span>
                        <span>Updated {formatDateFull(chat.updated_at)}</span>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => onOpenChatSession(chat.id, chat.document_id)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap shrink-0"
                      >
                        <ExternalLink className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                        <span>Open chat</span>
                      </button>

                      {confirmKey === key ? (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={deletingKey === key}
                            onClick={() => void handleDelete('chat', chat.id)}
                            className="rounded-lg bg-red-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-red-700 cursor-pointer whitespace-nowrap"
                          >
                            Confirm
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmKey(null)}
                            className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 cursor-pointer whitespace-nowrap"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmKey(key)}
                          aria-label="Delete chat session"
                          className="rounded-lg p-1.5 text-slate-400 hover:bg-red-50 dark:hover:bg-red-950/40 hover:text-red-600 dark:hover:text-red-400 cursor-pointer"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}

        {/* Past Documents */}
        {activeSubTab === 'documents' && (
          <div className="divide-y divide-slate-100 dark:divide-slate-800">
            {documents.length === 0 ? (
              <div className="px-6 py-10 text-center text-sm text-slate-500 dark:text-slate-400">
                No documents uploaded yet.
              </div>
            ) : (
              documents.map((doc) => {
                const key = `document:${doc.id}`;
                return (
                  <div
                    key={doc.id}
                    className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 px-6 py-4 hover:bg-slate-50/70 dark:hover:bg-slate-800/40"
                  >
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-slate-900 dark:text-slate-100 truncate">
                        {doc.title}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                        <span>{doc.page_count} pages</span>
                        <span aria-hidden="true">·</span>
                        <span>{doc.chunk_count} chunks</span>
                        <span aria-hidden="true">·</span>
                        <span>Uploaded {formatDateFull(doc.created_at)}</span>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      {confirmKey === key ? (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={deletingKey === key}
                            onClick={() => void handleDelete('document', doc.id)}
                            className="rounded-lg bg-red-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-red-700 cursor-pointer whitespace-nowrap"
                          >
                            Confirm
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmKey(null)}
                            className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 cursor-pointer whitespace-nowrap"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmKey(key)}
                          aria-label={`Delete ${doc.title}`}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 text-xs font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 hover:border-red-200 dark:hover:border-red-900/60 cursor-pointer whitespace-nowrap shrink-0"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          <span>Delete</span>
                        </button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}
      </section>
    </div>
  );
}
