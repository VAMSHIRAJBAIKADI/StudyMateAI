import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  BookOpen,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  FileText,
  HelpCircle,
  Layers,
  Plus,
  RotateCcw,
  Shuffle,
  Trash2,
  UploadCloud,
} from 'lucide-react';
import { fetchQuizzes } from '../api';
import type { DocumentItem, FlashcardItem, QuizItem } from '../types';

interface FlashcardsViewProps {
  userId: string;
  documents: DocumentItem[];
  selectedDocumentId: string;
  onSelectDocument: (docId: string) => void;
  onGoToQuizzes: () => void;
  onOpenUploadModal: () => void;
  onNotify: (toast: {
    type: 'success' | 'error' | 'info';
    title: string;
    description?: string;
  }) => void;
}

function getCustomCardsKey(userId: string, docId: string): string {
  return `studymate_flashcards_${userId}_${docId}`;
}

function getMasteryKey(userId: string, docId: string): string {
  return `studymate_flashcard_mastery_${userId}_${docId}`;
}

function loadJsonStorage<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function FlashcardsView({
  userId,
  documents,
  selectedDocumentId,
  onSelectDocument,
  onGoToQuizzes,
  onOpenUploadModal,
  onNotify,
}: FlashcardsViewProps) {
  const [quizzes, setQuizzes] = useState<QuizItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [customCards, setCustomCards] = useState<FlashcardItem[]>([]);
  const [masteryMap, setMasteryMap] = useState<Record<string, 'learning' | 'mastered'>>({});
  const [currentIndex, setCurrentIndex] = useState(0);
  const [flipped, setFlipped] = useState(false);
  const [shuffleSeed, setShuffleSeed] = useState(0);
  const [showAddForm, setShowAddForm] = useState(false);
  const [newFront, setNewFront] = useState('');
  const [newBack, setNewBack] = useState('');
  const [newPage, setNewPage] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    fetchQuizzes()
      .then((list) => {
        if (!cancelled) setQuizzes(list);
      })
      .catch(() => {
        // Non-blocking; custom flashcards still work
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedDocumentId]);

  useEffect(() => {
    if (!selectedDocumentId) {
      setCustomCards([]);
      setMasteryMap({});
      return;
    }
    setCustomCards(
      loadJsonStorage<FlashcardItem[]>(getCustomCardsKey(userId, selectedDocumentId), [])
    );
    setMasteryMap(
      loadJsonStorage<Record<string, 'learning' | 'mastered'>>(
        getMasteryKey(userId, selectedDocumentId),
        {}
      )
    );
    setCurrentIndex(0);
    setFlipped(false);
  }, [userId, selectedDocumentId]);

  const quizDerivedCards = useMemo<FlashcardItem[]>(() => {
    if (!selectedDocumentId) return [];
    const seenQuestions = new Set<string>();
    const cards: FlashcardItem[] = [];

    for (const quiz of quizzes) {
      if (quiz.document_id !== selectedDocumentId || quiz.score === null) continue;
      quiz.questions.forEach((q, qIdx) => {
        if (!q.correctAnswer) return;
        const normalized = q.question.trim().toLowerCase();
        if (seenQuestions.has(normalized)) return;
        seenQuestions.add(normalized);

        const backText = q.explanation
          ? `${q.correctAnswer}\n\n${q.explanation}`
          : q.correctAnswer;

        const id = `quiz-${quiz.id}-${qIdx}`;
        cards.push({
          id,
          documentId: selectedDocumentId,
          front: q.question,
          back: backText,
          sourcePage: q.sourcePage,
          status: masteryMap[id] ?? 'learning',
          createdAt: quiz.completed_at ?? quiz.created_at,
        });
      });
    }
    return cards;
  }, [quizzes, selectedDocumentId, masteryMap]);

  const deck = useMemo(() => {
    const combined = [
      ...customCards.map((c) => ({
        ...c,
        status: masteryMap[c.id] ?? c.status,
      })),
      ...quizDerivedCards,
    ];
    if (shuffleSeed === 0) return combined;
    const copy = [...combined];
    for (let i = copy.length - 1; i > 0; i -= 1) {
      const j = (i * 7 + shuffleSeed * 13) % (i + 1);
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }, [customCards, quizDerivedCards, masteryMap, shuffleSeed]);

  const saveCustomCards = (next: FlashcardItem[]) => {
    setCustomCards(next);
    if (selectedDocumentId) {
      localStorage.setItem(
        getCustomCardsKey(userId, selectedDocumentId),
        JSON.stringify(next)
      );
    }
  };

  const toggleMastery = (cardId: string) => {
    if (!selectedDocumentId) return;
    const nextStatus = masteryMap[cardId] === 'mastered' ? 'learning' : 'mastered';
    const nextMap: Record<string, 'learning' | 'mastered'> = {
      ...masteryMap,
      [cardId]: nextStatus,
    };
    setMasteryMap(nextMap);
    localStorage.setItem(
      getMasteryKey(userId, selectedDocumentId),
      JSON.stringify(nextMap)
    );
    onNotify({
      type: 'info',
      title: nextStatus === 'mastered' ? 'Marked as mastered' : 'Moved back to learning',
    });
  };

  const handleAddCard = (e: FormEvent) => {
    e.preventDefault();
    const front = newFront.trim();
    const back = newBack.trim();
    if (!front || !back || !selectedDocumentId) return;

    const parsedPage = Number(newPage);
    const created: FlashcardItem = {
      id: `custom-${Date.now()}`,
      documentId: selectedDocumentId,
      front,
      back,
      sourcePage: Number.isInteger(parsedPage) && parsedPage > 0 ? parsedPage : undefined,
      status: 'learning',
      createdAt: new Date().toISOString(),
    };
    saveCustomCards([created, ...customCards]);
    setNewFront('');
    setNewBack('');
    setNewPage('');
    setShowAddForm(false);
    setCurrentIndex(0);
    setFlipped(false);
    onNotify({ type: 'success', title: 'Flashcard added to deck' });
  };

  const handleDeleteCustomCard = (cardId: string) => {
    const next = customCards.filter((c) => c.id !== cardId);
    saveCustomCards(next);
    setCurrentIndex((prev) => Math.max(0, Math.min(prev, next.length + quizDerivedCards.length - 1)));
    setFlipped(false);
    onNotify({ type: 'info', title: 'Flashcard removed' });
  };

  if (documents.length === 0) {
    return (
      <div className="h-full flex items-center justify-center p-6">
        <div className="w-full max-w-md rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-6 py-12 text-center shadow-sm">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400">
            <FileText className="h-6 w-6" />
          </div>
          <h2 className="mt-4 font-display text-lg font-semibold text-slate-900 dark:text-slate-100">
            Upload a PDF to build flashcards
          </h2>
          <p className="mt-1.5 text-sm text-slate-500 dark:text-slate-400 leading-relaxed">
            Create custom study cards or automatically turn completed quizzes into active-recall flashcards.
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

  const safeIdx = deck.length > 0 ? Math.min(currentIndex, deck.length - 1) : 0;
  const currentCard = deck[safeIdx] ?? null;
  const masteredCount = deck.filter((c) => c.status === 'mastered').length;
  const isCustom = currentCard?.id.startsWith('custom-') ?? false;

  return (
    <div className="p-4 sm:p-8 max-w-4xl mx-auto space-y-6">
      {/* Header controls */}
      <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 shadow-xs">
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
          <div className="flex-1 min-w-0">
            <label
              htmlFor="flashcard-doc-select"
              className="block text-xs font-semibold text-slate-700 dark:text-slate-300"
            >
              Study Document
            </label>
            <select
              id="flashcard-doc-select"
              value={selectedDocumentId}
              onChange={(e) => onSelectDocument(e.target.value)}
              className="mt-1.5 w-full sm:max-w-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:border-indigo-600 dark:focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-600/20"
            >
              {documents.map((doc) => (
                <option key={doc.id} value={doc.id}>
                  {doc.title}
                </option>
              ))}
            </select>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {deck.length > 1 && (
              <button
                type="button"
                onClick={() => {
                  setShuffleSeed((s) => s + 1);
                  setCurrentIndex(0);
                  setFlipped(false);
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer whitespace-nowrap"
              >
                <Shuffle className="h-3.5 w-3.5 text-slate-500 dark:text-slate-400" />
                <span>Shuffle</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setShowAddForm((prev) => !prev)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-medium text-white shadow-xs hover:bg-indigo-700 transition-colors cursor-pointer whitespace-nowrap"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{showAddForm ? 'Close form' : 'Add flashcard'}</span>
            </button>
          </div>
        </div>

        {showAddForm && (
          <form
            onSubmit={handleAddCard}
            className="mt-5 pt-5 border-t border-slate-200 dark:border-slate-800 space-y-3"
          >
            <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
              <div className="sm:col-span-3">
                <label
                  htmlFor="fc-front"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300"
                >
                  Front (Question or Term)
                </label>
                <input
                  id="fc-front"
                  type="text"
                  required
                  value={newFront}
                  onChange={(e) => setNewFront(e.target.value)}
                  placeholder="e.g., What is gradient descent?"
                  className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:border-indigo-600 focus:outline-none focus:ring-2 focus:ring-indigo-600/20"
                />
              </div>
              <div>
                <label
                  htmlFor="fc-page"
                  className="block text-xs font-medium text-slate-700 dark:text-slate-300"
                >
                  Page # (optional)
                </label>
                <input
                  id="fc-page"
                  type="number"
                  min={1}
                  value={newPage}
                  onChange={(e) => setNewPage(e.target.value)}
                  placeholder="e.g., 4"
                  className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:border-indigo-600 focus:outline-none focus:ring-2 focus:ring-indigo-600/20"
                />
              </div>
            </div>
            <div>
              <label
                htmlFor="fc-back"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300"
              >
                Back (Answer or Definition)
              </label>
              <textarea
                id="fc-back"
                required
                rows={3}
                value={newBack}
                onChange={(e) => setNewBack(e.target.value)}
                placeholder="Write a concise explanation..."
                className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:border-indigo-600 focus:outline-none focus:ring-2 focus:ring-indigo-600/20"
              />
            </div>
            <div className="flex justify-end">
              <button
                type="submit"
                className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white shadow-xs hover:bg-indigo-700 cursor-pointer"
              >
                Save flashcard
              </button>
            </div>
          </form>
        )}
      </section>

      {loading ? (
        <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-8 animate-pulse space-y-5 shadow-xs">
          <div className="flex justify-between">
            <div className="h-4 w-32 rounded bg-slate-200 dark:bg-slate-800" />
            <div className="h-4 w-24 rounded bg-slate-200 dark:bg-slate-800" />
          </div>
          <div className="h-52 rounded-xl bg-slate-100 dark:bg-slate-800/80" />
          <div className="flex justify-between">
            <div className="h-9 w-24 rounded-lg bg-slate-200 dark:bg-slate-800" />
            <div className="h-9 w-28 rounded-lg bg-slate-200 dark:bg-slate-800" />
          </div>
        </div>
      ) : !currentCard ? (
        <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-6 py-14 text-center shadow-xs">
          <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-xl bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400">
            <Layers className="h-5 w-5" />
          </div>
          <h3 className="mt-4 font-display text-base font-semibold text-slate-900 dark:text-slate-100">
            No flashcards for this PDF yet
          </h3>
          <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto leading-relaxed">
            Complete a practice quiz on this document to automatically build active-recall flashcards, or add custom study cards above.
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
            <button
              type="button"
              onClick={onGoToQuizzes}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white shadow-xs hover:bg-indigo-700 transition-colors cursor-pointer"
            >
              <HelpCircle className="h-3.5 w-3.5" />
              <span>Go to Quizzes</span>
            </button>
            <button
              type="button"
              onClick={() => setShowAddForm(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-4 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>Create custom card</span>
            </button>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {/* Progress row */}
          <div className="flex flex-wrap items-center justify-between gap-3 px-1 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
            <span>
              Card <strong className="text-slate-900 dark:text-slate-100">{safeIdx + 1}</strong> of{' '}
              {deck.length}
            </span>
            <span>
              <strong className="text-emerald-600 dark:text-emerald-400">{masteredCount}</strong> /{' '}
              {deck.length} mastered
            </span>
          </div>

          {/* Interactive Flashcard */}
          <div
            role="button"
            tabIndex={0}
            onClick={() => setFlipped((prev) => !prev)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                setFlipped((prev) => !prev);
              }
            }}
            aria-label={flipped ? 'Show question side' : 'Reveal answer side'}
            className="group relative min-h-[280px] rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 sm:p-10 shadow-sm hover:border-indigo-300 dark:hover:border-indigo-700 transition-all cursor-pointer flex flex-col justify-between"
          >
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-mono font-semibold text-indigo-600 dark:text-indigo-400 uppercase tracking-wider">
                {flipped ? 'Answer' : 'Prompt'}
              </span>
              <div className="flex items-center gap-2">
                {currentCard.sourcePage && (
                  <span className="inline-flex items-center gap-1 font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                    <BookOpen className="h-3 w-3 text-indigo-500" />
                    Page {currentCard.sourcePage}
                  </span>
                )}
                <span
                  className={`text-[11px] font-medium ${
                    currentCard.status === 'mastered'
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : 'text-slate-400 dark:text-slate-500'
                  }`}
                >
                  {currentCard.status === 'mastered' ? 'Mastered' : 'Learning'}
                </span>
              </div>
            </div>

            <div className="my-6 text-center max-w-xl mx-auto">
              {flipped ? (
                <p className="text-sm sm:text-base text-slate-800 dark:text-slate-100 leading-relaxed whitespace-pre-wrap">
                  {currentCard.back}
                </p>
              ) : (
                <h3 className="font-display text-lg sm:text-xl font-semibold text-slate-900 dark:text-slate-100 leading-snug">
                  {currentCard.front}
                </h3>
              )}
            </div>

            <div className="flex items-center justify-center gap-1.5 text-xs text-slate-400 dark:text-slate-500 group-hover:text-indigo-600 dark:group-hover:text-indigo-400 transition-colors">
              <RotateCcw className="h-3.5 w-3.5" />
              <span>{flipped ? 'Click card to see prompt' : 'Click card to reveal answer'}</span>
            </div>
          </div>

          {/* Card Navigation & Mastery Controls */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setCurrentIndex((prev) => (prev - 1 + deck.length) % deck.length);
                  setFlipped(false);
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
              >
                <ChevronLeft className="h-4 w-4" />
                <span>Previous</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setCurrentIndex((prev) => (prev + 1) % deck.length);
                  setFlipped(false);
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
              >
                <span>Next</span>
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>

            <div className="flex items-center gap-2">
              {isCustom && (
                <button
                  type="button"
                  onClick={() => handleDeleteCustomCard(currentCard.id)}
                  aria-label="Delete custom flashcard"
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-xs font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 cursor-pointer"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>Delete</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => toggleMastery(currentCard.id)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-medium transition-colors cursor-pointer ${
                  currentCard.status === 'mastered'
                    ? 'border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300'
                    : 'bg-indigo-600 text-white shadow-xs hover:bg-indigo-700'
                }`}
              >
                <CheckCircle2 className="h-3.5 w-3.5" />
                <span>
                  {currentCard.status === 'mastered' ? 'Mastered' : 'Mark mastered'}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
