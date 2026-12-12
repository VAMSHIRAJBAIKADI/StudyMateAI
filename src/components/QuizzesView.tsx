import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Download,
  FileText,
  HelpCircle,
  Loader2,
  RefreshCw,
  RotateCcw,
  Target,
  UploadCloud,
  XCircle,
} from 'lucide-react';
import {
  fetchQuizzes,
  generateQuiz,
  generateWeakAreaQuiz,
  submitQuizAnswers,
} from '../api';
import { saveQuizResultToFirestore } from '../firebase';
import type {
  DocumentItem,
  QuizDifficulty,
  QuizItem,
  QuizQuestionCount,
} from '../types';
import { exportQuizResultToPdf } from '../utils/pdfExport';

interface QuizzesViewProps {
  documents: DocumentItem[];
  selectedDocumentId: string;
  initialQuiz: QuizItem | null;
  onSelectDocument: (docId: string) => void;
  onQuizSaved: () => Promise<void>;
  onOpenUploadModal: () => void;
  onNotify: (toast: {
    type: 'success' | 'error' | 'info';
    title: string;
    description?: string;
  }) => void;
}

const QUESTION_COUNTS: QuizQuestionCount[] = [5, 10, 15, 20];
const DIFFICULTIES: Array<{ value: QuizDifficulty; label: string }> = [
  { value: 'easy', label: 'Easy' },
  { value: 'medium', label: 'Medium' },
  { value: 'hard', label: 'Hard' },
];

export function QuizzesView({
  documents,
  selectedDocumentId,
  initialQuiz,
  onSelectDocument,
  onQuizSaved,
  onOpenUploadModal,
  onNotify,
}: QuizzesViewProps) {
  const [numQuestions, setNumQuestions] = useState<QuizQuestionCount>(5);
  const [difficulty, setDifficulty] = useState<QuizDifficulty>('medium');
  const [generating, setGenerating] = useState(false);
  const [generationMode, setGenerationMode] = useState<'standard' | 'weak_areas'>(
    'standard'
  );
  const [loadingLabel, setLoadingLabel] = useState('Generating quiz...');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeQuiz, setActiveQuiz] = useState<QuizItem | null>(initialQuiz);
  const [pastQuizzes, setPastQuizzes] = useState<QuizItem[]>([]);
  const [loadingQuizzes, setLoadingQuizzes] = useState(true);
  const [selectedAnswers, setSelectedAnswers] = useState<Record<number, string>>({});
  const generatingRef = useRef(false);

  useEffect(() => {
    if (initialQuiz) {
      setActiveQuiz(initialQuiz);
      const map: Record<number, string> = {};
      if (initialQuiz.answers) {
        initialQuiz.answers.forEach((ans, idx) => {
          map[idx] = ans;
        });
      }
      setSelectedAnswers(map);
    }
  }, [initialQuiz]);

  useEffect(() => {
    let cancelled = false;
    setLoadingQuizzes(true);
    fetchQuizzes()
      .then((list) => {
        if (!cancelled) setPastQuizzes(list);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setLoadingQuizzes(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedDocumentId]);

  const missedQuestionsForDoc = useMemo(() => {
    if (!selectedDocumentId) return [];
    const seen = new Set<string>();
    const missed: Array<{
      question: string;
      correctAnswer: string;
      userAnswer: string;
      explanation?: string;
      sourcePage?: number;
    }> = [];

    const allSourceQuizzes = activeQuiz
      ? [activeQuiz, ...pastQuizzes.filter((q) => q.id !== activeQuiz.id)]
      : pastQuizzes;

    for (const quiz of allSourceQuizzes) {
      if (quiz.document_id !== selectedDocumentId || quiz.score === null) continue;
      quiz.questions.forEach((q, idx) => {
        const userAns = quiz.answers?.[idx] ?? '';
        if (q.correctAnswer && userAns !== q.correctAnswer) {
          const key = q.question.trim().toLowerCase();
          if (seen.has(key)) return;
          seen.add(key);
          missed.push({
            question: q.question,
            correctAnswer: q.correctAnswer,
            userAnswer: userAns,
            explanation: q.explanation,
            sourcePage: q.sourcePage,
          });
        }
      });
    }

    return missed;
  }, [activeQuiz, pastQuizzes, selectedDocumentId]);

  if (documents.length === 0) {
    return (
      <div className="h-full flex items-center justify-center p-6">
        <div className="w-full max-w-md rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-6 py-12 text-center shadow-sm">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400">
            <FileText className="h-6 w-6" />
          </div>
          <h2 className="mt-4 font-display text-lg font-semibold text-slate-900 dark:text-slate-100">
            Upload a document to generate quizzes
          </h2>
          <p className="mt-1.5 text-sm text-slate-500 dark:text-slate-400 leading-relaxed">
            Once you upload study material, StudyMate AI builds custom multiple-choice quizzes with instant grading and explanations.
          </p>
          <button
            type="button"
            onClick={onOpenUploadModal}
            className="mt-5 inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-medium text-white shadow-xs hover:bg-indigo-700 transition-colors cursor-pointer whitespace-nowrap"
          >
            <UploadCloud className="h-4 w-4" />
            <span>New document</span>
          </button>
        </div>
      </div>
    );
  }

  const handleGenerate = async () => {
    if (!selectedDocumentId || generating || generatingRef.current) return;
    generatingRef.current = true;
    setError(null);
    setGenerationMode('standard');
    setLoadingLabel('Generating quiz...');
    setGenerating(true);

    try {
      const quiz = await generateQuiz({
        documentId: selectedDocumentId,
        numQuestions,
        difficulty,
        onStatus: (status) => {
          setLoadingLabel(status.message);
        },
      });
      setActiveQuiz(quiz);
      setSelectedAnswers({});
      await onQuizSaved();
      onNotify({
        type: 'success',
        title: `Quiz ready (${quiz.question_count} questions)`,
        description: `${quiz.document_title} · ${quiz.difficulty} difficulty`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to generate quiz.';
      setError(msg);
      onNotify({ type: 'error', title: 'Quiz generation failed', description: msg });
    } finally {
      generatingRef.current = false;
      setGenerating(false);
      setLoadingLabel('Generating quiz...');
    }
  };

  const handleGenerateWeakAreas = async () => {
    if (
      !selectedDocumentId ||
      generating ||
      generatingRef.current ||
      missedQuestionsForDoc.length === 0
    ) {
      return;
    }
    generatingRef.current = true;
    setError(null);
    setGenerationMode('weak_areas');
    setLoadingLabel('Building weak-areas quiz...');
    setGenerating(true);

    try {
      const quiz = await generateWeakAreaQuiz({
        documentId: selectedDocumentId,
        numQuestions,
        difficulty,
        missedQuestions: missedQuestionsForDoc,
        onStatus: (status) => {
          setLoadingLabel(status.message);
        },
      });
      setActiveQuiz(quiz);
      setSelectedAnswers({});
      await onQuizSaved();
      onNotify({
        type: 'success',
        title: `Weak-areas quiz ready (${quiz.question_count} questions)`,
        description: `Focused on ${missedQuestionsForDoc.length} missed topic${
          missedQuestionsForDoc.length === 1 ? '' : 's'
        }.`,
      });
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Failed to generate weak-areas quiz.';
      setError(msg);
      onNotify({
        type: 'error',
        title: 'Weak-areas quiz failed',
        description: msg,
      });
    } finally {
      generatingRef.current = false;
      setGenerating(false);
      setLoadingLabel('Generating quiz...');
    }
  };

  const handleSubmitQuiz = async () => {
    if (!activeQuiz || submitting) return;
    setError(null);
    setSubmitting(true);

    try {
      const answersArray = activeQuiz.questions.map(
        (_q, idx) => selectedAnswers[idx] ?? ''
      );
      const graded = await submitQuizAnswers(activeQuiz.id, answersArray);
      setActiveQuiz(graded);
      setPastQuizzes((prev) => [
        graded,
        ...prev.filter((q) => q.id !== graded.id),
      ]);

      const weakTopics = graded.questions
        .filter((q, idx) => (graded.answers?.[idx] ?? '') !== q.correctAnswer)
        .map((q) => q.question);

      void saveQuizResultToFirestore(graded, weakTopics).catch(() => undefined);

      await onQuizSaved();
      const pct = Math.round(
        ((graded.score ?? 0) / Math.max(1, graded.question_count)) * 100
      );
      onNotify({
        type: 'success',
        title: `Quiz graded: ${graded.score}/${graded.question_count} (${pct}%)`,
        description:
          weakTopics.length > 0
            ? 'Saved results to Firestore. Try "Practice weak areas" to reinforce missed topics.'
            : 'Saved results to Firestore and added to Flashcards.',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to submit quiz.';
      setError(msg);
      onNotify({ type: 'error', title: 'Quiz submission failed', description: msg });
    } finally {
      setSubmitting(false);
    }
  };

  const handleRetake = () => {
    if (!activeQuiz) return;
    setActiveQuiz({
      ...activeQuiz,
      score: null,
      answers: null,
      completed_at: null,
    });
    setSelectedAnswers({});
  };

  const handleExportPdf = () => {
    if (!activeQuiz) return;
    exportQuizResultToPdf(activeQuiz);
    onNotify({ type: 'success', title: 'Exported quiz results to PDF' });
  };

  const answeredCount = Object.values(selectedAnswers).filter(Boolean).length;
  const isCompleted = activeQuiz !== null && activeQuiz.score !== null;

  return (
    <div className="p-4 sm:p-8 max-w-4xl mx-auto space-y-6">
      {/* Generator configuration bar */}
      <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 shadow-xs">
        <div className="flex flex-col gap-5">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label
                htmlFor="quiz-doc-select"
                className="block text-xs font-semibold text-slate-700 dark:text-slate-300"
              >
                Study Document
              </label>
              <select
                id="quiz-doc-select"
                value={selectedDocumentId}
                onChange={(e) => onSelectDocument(e.target.value)}
                disabled={generating}
                className="mt-1.5 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:border-indigo-600 dark:focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-600/20"
              >
                {documents.map((doc) => (
                  <option key={doc.id} value={doc.id}>
                    {doc.title}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <span className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                Questions
              </span>
              <div className="mt-1.5 flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg">
                {QUESTION_COUNTS.map((count) => (
                  <button
                    key={count}
                    type="button"
                    disabled={generating}
                    onClick={() => setNumQuestions(count)}
                    aria-label={`${count} Questions`}
                    title={`${count} Questions`}
                    className={`flex-1 py-1.5 text-xs font-medium rounded-md tabular-nums transition-colors cursor-pointer whitespace-nowrap ${
                      numQuestions === count
                        ? 'bg-white dark:bg-slate-900 text-indigo-700 dark:text-indigo-300 shadow-xs'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                    }`}
                  >
                    {count}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <span className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
                Difficulty
              </span>
              <div className="mt-1.5 flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg">
                {DIFFICULTIES.map((item) => (
                  <button
                    key={item.value}
                    type="button"
                    disabled={generating}
                    onClick={() => setDifficulty(item.value)}
                    className={`flex-1 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                      difficulty === item.value
                        ? 'bg-white dark:bg-slate-900 text-indigo-700 dark:text-indigo-300 shadow-xs'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2.5">
            <button
              type="button"
              disabled={
                generating || !selectedDocumentId || missedQuestionsForDoc.length === 0
              }
              title={
                missedQuestionsForDoc.length === 0
                  ? 'Complete a quiz with missed questions to unlock weak-area practice'
                  : `Build a quiz from ${missedQuestionsForDoc.length} missed question${
                      missedQuestionsForDoc.length === 1 ? '' : 's'
                    }`
              }
              onClick={() => void handleGenerateWeakAreas()}
              className="inline-flex items-center justify-center gap-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-4 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 transition-colors cursor-pointer whitespace-nowrap"
            >
              {generating && generationMode === 'weak_areas' ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-600 dark:text-indigo-400" />
                  <span>{loadingLabel}</span>
                </>
              ) : (
                <>
                  <Target className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                  <span>
                    Practice weak areas
                    {missedQuestionsForDoc.length > 0
                      ? ` (${missedQuestionsForDoc.length})`
                      : ''}
                  </span>
                </>
              )}
            </button>

            <button
              type="button"
              disabled={generating || !selectedDocumentId}
              onClick={() => void handleGenerate()}
              className="inline-flex items-center justify-center gap-2 rounded-lg bg-indigo-600 px-5 py-2 text-xs font-medium text-white shadow-xs hover:bg-indigo-700 disabled:opacity-60 transition-colors cursor-pointer whitespace-nowrap"
            >
              {generating && generationMode === 'standard' ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>{loadingLabel}</span>
                </>
              ) : (
                <>
                  <HelpCircle className="h-3.5 w-3.5" />
                  <span>Generate quiz</span>
                </>
              )}
            </button>
          </div>
        </div>

        {error && (
          <div
            role="alert"
            className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 px-3.5 py-2.5 text-sm text-red-800 dark:text-red-200"
          >
            <div className="flex items-start gap-2.5 min-w-0">
              <AlertCircle className="h-4 w-4 text-red-600 dark:text-red-400 mt-0.5 shrink-0" />
              <span>{error}</span>
            </div>
            <button
              type="button"
              disabled={generating || !selectedDocumentId}
              onClick={() =>
                void (generationMode === 'weak_areas'
                  ? handleGenerateWeakAreas()
                  : handleGenerate())
              }
              className="inline-flex items-center gap-1.5 rounded-lg border border-red-300 dark:border-red-800 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-medium text-red-800 dark:text-red-300 hover:bg-red-100/60 dark:hover:bg-red-950/60 disabled:opacity-60 transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>Retry</span>
            </button>
          </div>
        )}
      </section>

      {/* Generating Skeleton Loader */}
      {generating && !activeQuiz && (
        <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-6 animate-pulse shadow-xs">
          <div className="space-y-2">
            <div className="h-5 w-48 rounded bg-slate-200 dark:bg-slate-800" />
            <div className="h-3 w-36 rounded bg-slate-100 dark:bg-slate-800/70" />
          </div>
          {[1, 2, 3].map((idx) => (
            <div
              key={idx}
              className="space-y-3 pt-4 border-t border-slate-100 dark:border-slate-800"
            >
              <div className="h-4 w-3/4 rounded bg-slate-200 dark:bg-slate-800" />
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div className="h-11 rounded-lg bg-slate-100 dark:bg-slate-800/70" />
                <div className="h-11 rounded-lg bg-slate-100 dark:bg-slate-800/70" />
                <div className="h-11 rounded-lg bg-slate-100 dark:bg-slate-800/70" />
                <div className="h-11 rounded-lg bg-slate-100 dark:bg-slate-800/70" />
              </div>
            </div>
          ))}
        </section>
      )}

      {/* Active or Graded Quiz */}
      {activeQuiz && (
        <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden shadow-xs">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b border-slate-200 dark:border-slate-800 px-6 py-4">
            <div>
              <h3 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
                {activeQuiz.document_title}
              </h3>
              <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400 tabular-nums capitalize">
                {activeQuiz.quiz_mode === 'weak_areas' && (
                  <>
                    <span className="font-medium text-indigo-600 dark:text-indigo-400">
                      Weak Areas Practice
                    </span>
                    <span aria-hidden="true">·</span>
                  </>
                )}
                <span>{activeQuiz.difficulty} difficulty</span>
                <span aria-hidden="true">·</span>
                <span>{activeQuiz.question_count} questions</span>
                {!isCompleted && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>
                      {answeredCount} of {activeQuiz.questions.length} answered
                    </span>
                  </>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              {isCompleted && activeQuiz.score !== null && (
                <div className="text-right mr-1">
                  <div className="font-mono text-lg font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                    {activeQuiz.score} / {activeQuiz.question_count} (
                    {Math.round(
                      (activeQuiz.score / Math.max(1, activeQuiz.question_count)) * 100
                    )}
                    %)
                  </div>
                  <div className="text-xs text-slate-500 dark:text-slate-400">
                    Final Score
                  </div>
                </div>
              )}

              <button
                type="button"
                onClick={handleExportPdf}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap shrink-0"
              >
                <Download className="h-3.5 w-3.5" />
                <span>Export PDF</span>
              </button>

              {isCompleted &&
                activeQuiz.score !== null &&
                activeQuiz.score < activeQuiz.question_count &&
                missedQuestionsForDoc.length > 0 && (
                  <button
                    type="button"
                    disabled={generating}
                    onClick={() => void handleGenerateWeakAreas()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white shadow-xs hover:bg-indigo-700 disabled:opacity-60 cursor-pointer whitespace-nowrap shrink-0"
                  >
                    <Target className="h-3.5 w-3.5" />
                    <span>Practice weak areas</span>
                  </button>
                )}

              {isCompleted && (
                <button
                  type="button"
                  onClick={handleRetake}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap shrink-0"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span>Retake</span>
                </button>
              )}
            </div>
          </div>

          <div className="divide-y divide-slate-200 dark:divide-slate-800">
            {activeQuiz.questions.map((q, qIdx) => {
              const userChoice = isCompleted
                ? activeQuiz.answers?.[qIdx] ?? ''
                : selectedAnswers[qIdx] ?? '';
              const isCorrect = isCompleted && userChoice === q.correctAnswer;

              return (
                <div key={qIdx} className="p-6 space-y-4">
                  <div className="flex items-start justify-between gap-4">
                    <h4 className="text-sm font-semibold text-slate-900 dark:text-slate-100 leading-relaxed">
                      <span className="font-mono text-slate-400 dark:text-slate-500 mr-2 tabular-nums">
                        {String(qIdx + 1).padStart(2, '0')}.
                      </span>
                      {q.question}
                    </h4>

                    {isCompleted && (
                      <span
                        className={`inline-flex items-center gap-1 text-xs font-medium shrink-0 ${
                          isCorrect
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : 'text-red-700 dark:text-red-400'
                        }`}
                      >
                        {isCorrect ? (
                          <>
                            <CheckCircle2 className="h-4 w-4" />
                            <span>Correct</span>
                          </>
                        ) : (
                          <>
                            <XCircle className="h-4 w-4" />
                            <span>Incorrect</span>
                          </>
                        )}
                      </span>
                    )}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    {q.options.map((opt, oIdx) => {
                      const isSelected = userChoice === opt;
                      const isRightAnswer = opt === q.correctAnswer;

                      let cardStyle =
                        'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 text-slate-700 dark:text-slate-200 hover:border-slate-300 dark:hover:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800/60';
                      if (isCompleted) {
                        if (isRightAnswer) {
                          cardStyle =
                            'border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-950 dark:text-emerald-200 font-medium';
                        } else if (isSelected && !isRightAnswer) {
                          cardStyle =
                            'border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/40 text-red-900 dark:text-red-200';
                        } else {
                          cardStyle =
                            'border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-950/40 text-slate-500 dark:text-slate-400';
                        }
                      } else if (isSelected) {
                        cardStyle =
                          'border-indigo-600 dark:border-indigo-500 bg-indigo-50/80 dark:bg-indigo-950/60 text-indigo-950 dark:text-indigo-200 font-medium';
                      }

                      return (
                        <button
                          key={oIdx}
                          type="button"
                          disabled={isCompleted}
                          onClick={() =>
                            setSelectedAnswers((prev) => ({ ...prev, [qIdx]: opt }))
                          }
                          className={`text-left rounded-lg border px-4 py-3 text-sm transition-colors flex items-start gap-2.5 ${
                            isCompleted ? 'cursor-default' : 'cursor-pointer'
                          } ${cardStyle}`}
                        >
                          <span className="font-mono text-xs text-slate-400 dark:text-slate-500 mt-0.5 shrink-0">
                            {String.fromCharCode(65 + oIdx)}.
                          </span>
                          <span className="leading-snug">{opt}</span>
                        </button>
                      );
                    })}
                  </div>

                  {isCompleted && (
                    <div className="rounded-lg bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 px-4 py-3 text-xs text-slate-700 dark:text-slate-300 leading-relaxed">
                      <span className="font-semibold text-slate-900 dark:text-slate-100">
                        Explanation:{' '}
                      </span>
                      {q.explanation}
                      {q.sourcePage ? (
                        <span className="font-mono text-indigo-600 dark:text-indigo-400 ml-1.5">
                          (Page {q.sourcePage})
                        </span>
                      ) : null}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {!isCompleted && (
            <div className="flex items-center justify-between gap-4 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/50 px-6 py-4">
              <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                {answeredCount} of {activeQuiz.questions.length} questions answered
              </span>
              <button
                type="button"
                disabled={
                  submitting || answeredCount < activeQuiz.questions.length
                }
                onClick={() => void handleSubmitQuiz()}
                className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-5 py-2 text-sm font-medium text-white shadow-xs hover:bg-indigo-700 disabled:opacity-50 transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                {submitting ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    <span>Grading...</span>
                  </>
                ) : (
                  <span>Submit quiz</span>
                )}
              </button>
            </div>
          )}
        </section>
      )}

      {/* Idle State: Loading Skeleton, Recent Quizzes, or Empty Prompt */}
      {!activeQuiz && !generating && (() => {
        const docQuizzes = pastQuizzes.filter((q) => q.document_id === selectedDocumentId);

        if (loadingQuizzes) {
          return (
            <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-3 animate-pulse shadow-xs">
              <div className="h-4 w-36 rounded bg-slate-200 dark:bg-slate-800" />
              <div className="h-12 rounded-xl bg-slate-100 dark:bg-slate-800/70" />
              <div className="h-12 rounded-xl bg-slate-100 dark:bg-slate-800/70" />
            </section>
          );
        }

        if (docQuizzes.length === 0) {
          return (
            <section className="rounded-2xl border border-dashed border-slate-200 dark:border-slate-800 bg-white/70 dark:bg-slate-900/60 px-6 py-10 text-center">
              <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-xl bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400">
                <HelpCircle className="h-5 w-5" />
              </div>
              <h3 className="mt-3 font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                No quizzes generated for this document yet
              </h3>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
                Choose a question count and difficulty above, then click Generate quiz to test your knowledge with page-grounded explanations.
              </p>
            </section>
          );
        }

        return (
          <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden shadow-xs">
            <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800">
              <h3 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                Recent Quizzes for This Document
              </h3>
            </div>
            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {docQuizzes.slice(0, 5).map((quiz) => {
                const pct =
                  quiz.score !== null
                    ? Math.round((quiz.score / Math.max(1, quiz.question_count)) * 100)
                    : null;
                return (
                  <div
                    key={quiz.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-6 py-3.5 hover:bg-slate-50/70 dark:hover:bg-slate-800/40"
                  >
                    <div className="text-xs text-slate-600 dark:text-slate-300 tabular-nums capitalize flex flex-wrap items-center gap-2">
                      <span className="font-medium text-slate-900 dark:text-slate-100">
                        {quiz.difficulty}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>{quiz.question_count} questions</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono">
                        {quiz.score !== null
                          ? `${quiz.score}/${quiz.question_count} (${pct}%)`
                          : 'In progress'}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setActiveQuiz(quiz);
                        const map: Record<number, string> = {};
                        if (quiz.answers) {
                          quiz.answers.forEach((ans, idx) => {
                            map[idx] = ans;
                          });
                        }
                        setSelectedAnswers(map);
                      }}
                      className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap"
                    >
                      {quiz.score !== null ? 'Review' : 'Resume'}
                    </button>
                  </div>
                );
              })}
            </div>
          </section>
        );
      })()}
    </div>
  );
}
