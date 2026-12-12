import { useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Download,
  FileText,
  HelpCircle,
  Layers,
  Loader2,
  Plus,
  RotateCcw,
  Shuffle,
  Sparkles,
  Trash2,
  UploadCloud,
} from 'lucide-react';
import { fetchQuizzes, generateFlashcardsApi } from '../api';
import {
  deleteFlashcardFromFirestore,
  loadDocumentFlashcardsFromFirestore,
  saveFlashcardsBatchToFirestore,
  updateFlashcardReviewInFirestore,
} from '../firebase';
import type {
  DocumentItem,
  FlashcardItem,
  FlashcardRating,
  QuizItem,
} from '../types';
import { exportFlashcardsToPdf } from '../utils/pdfExport';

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

function getSavedCardsKey(userId: string, docId: string): string {
  return `studymate_flashcards_${userId}_${docId}`;
}

function getSrsStateKey(userId: string, docId: string): string {
  return `studymate_flashcard_srs_${userId}_${docId}`;
}

function loadJsonStorage<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

interface SrsPatch {
  status: 'learning' | 'mastered';
  lastRating: FlashcardRating;
  easeFactor: number;
  intervalDays: number;
  repetitions: number;
  nextReviewAt: string;
}

function computeNextIntervalDays(
  card: Pick<FlashcardItem, 'easeFactor' | 'intervalDays' | 'repetitions'>,
  rating: 'again' | 'good' | 'easy'
): number {
  const ease = typeof card.easeFactor === 'number' ? card.easeFactor : 2.5;
  const interval = typeof card.intervalDays === 'number' ? card.intervalDays : 0;
  const reps = typeof card.repetitions === 'number' ? card.repetitions : 0;

  if (rating === 'again') return 0;
  if (rating === 'good') {
    if (reps === 0) return 1;
    if (reps === 1) return 6;
    return Math.max(1, Math.round(interval * ease));
  }
  // easy
  if (reps === 0) return 4;
  const base = reps === 1 ? 6 : interval * ease;
  return Math.max(4, Math.round(base * 1.3));
}

function computeSrsUpdate(
  card: FlashcardItem,
  rating: 'again' | 'good' | 'easy'
): SrsPatch {
  const ease = typeof card.easeFactor === 'number' ? card.easeFactor : 2.5;
  const reps = typeof card.repetitions === 'number' ? card.repetitions : 0;
  const intervalDays = computeNextIntervalDays(card, rating);

  let nextEase = ease;
  let nextReps = reps;
  let status: 'learning' | 'mastered' = 'learning';

  if (rating === 'again') {
    nextReps = 0;
    nextEase = Math.max(1.3, Number((ease - 0.2).toFixed(2)));
    status = 'learning';
  } else if (rating === 'good') {
    nextReps = reps + 1;
    status = nextReps >= 2 ? 'mastered' : 'learning';
  } else {
    nextReps = reps + 1;
    nextEase = Math.min(3.5, Number((ease + 0.15).toFixed(2)));
    status = 'mastered';
  }

  const nextReviewDate = new Date();
  if (intervalDays > 0) {
    nextReviewDate.setDate(nextReviewDate.getDate() + intervalDays);
  }

  return {
    status,
    lastRating: rating,
    easeFactor: nextEase,
    intervalDays,
    repetitions: nextReps,
    nextReviewAt: nextReviewDate.toISOString(),
  };
}

function formatIntervalLabel(days: number): string {
  if (days <= 0) return '< 1m';
  if (days === 1) return '1d';
  return `${days}d`;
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
  const [firestoreCards, setFirestoreCards] = useState<FlashcardItem[]>([]);
  const [localSavedCards, setLocalSavedCards] = useState<FlashcardItem[]>([]);
  const [srsMap, setSrsMap] = useState<Record<string, SrsPatch>>({});
  const [loading, setLoading] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [flipped, setFlipped] = useState(false);
  const [shuffleSeed, setShuffleSeed] = useState(0);
  const [showAddForm, setShowAddForm] = useState(false);
  const [newFront, setNewFront] = useState('');
  const [newBack, setNewBack] = useState('');
  const [newPage, setNewPage] = useState('');

  const selectedDoc = useMemo(
    () => documents.find((d) => d.id === selectedDocumentId) ?? null,
    [documents, selectedDocumentId]
  );

  useEffect(() => {
    let cancelled = false;
    if (!selectedDocumentId) {
      setQuizzes([]);
      setFirestoreCards([]);
      setLocalSavedCards([]);
      setSrsMap({});
      setLoading(false);
      return;
    }

    setLoading(true);
    setError(null);
    setCurrentIndex(0);
    setFlipped(false);
    setLocalSavedCards(
      loadJsonStorage<FlashcardItem[]>(getSavedCardsKey(userId, selectedDocumentId), [])
    );
    setSrsMap(
      loadJsonStorage<Record<string, SrsPatch>>(
        getSrsStateKey(userId, selectedDocumentId),
        {}
      )
    );

    Promise.all([
      fetchQuizzes().catch(() => [] as QuizItem[]),
      loadDocumentFlashcardsFromFirestore(selectedDocumentId).catch(
        () => [] as FlashcardItem[]
      ),
    ])
      .then(([quizList, remoteCards]) => {
        if (cancelled) return;
        setQuizzes(quizList);
        setFirestoreCards(remoteCards);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to load flashcards.');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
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
          documentTitle: quiz.document_title || selectedDoc?.title,
          front: q.question,
          back: backText,
          sourcePage: q.sourcePage,
          sourceType: 'quiz',
          status: 'learning',
          lastRating: 'none',
          easeFactor: 2.5,
          intervalDays: 0,
          repetitions: 0,
          createdAt: quiz.completed_at ?? quiz.created_at,
        });
      });
    }
    return cards;
  }, [quizzes, selectedDocumentId, selectedDoc?.title]);

  const deck = useMemo(() => {
    const byId = new Map<string, FlashcardItem>();

    for (const card of localSavedCards) {
      byId.set(card.id, card);
    }
    for (const card of firestoreCards) {
      const existing = byId.get(card.id);
      byId.set(card.id, existing ? { ...existing, ...card } : card);
    }
    for (const card of quizDerivedCards) {
      if (!byId.has(card.id)) {
        byId.set(card.id, card);
      }
    }

    const combined = Array.from(byId.values()).map((card) => {
      const srs = srsMap[card.id];
      return srs ? { ...card, ...srs } : card;
    });

    if (shuffleSeed === 0) return combined;
    const copy = [...combined];
    for (let i = copy.length - 1; i > 0; i -= 1) {
      const j = (i * 7 + shuffleSeed * 13) % (i + 1);
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy;
  }, [localSavedCards, firestoreCards, quizDerivedCards, srsMap, shuffleSeed]);

  const persistLocalSavedCards = (next: FlashcardItem[]) => {
    setLocalSavedCards(next);
    if (selectedDocumentId) {
      try {
        localStorage.setItem(
          getSavedCardsKey(userId, selectedDocumentId),
          JSON.stringify(next)
        );
      } catch {
        // Ignore storage quota errors
      }
    }
  };

  const persistSrsPatch = (cardId: string, patch: SrsPatch) => {
    const nextMap: Record<string, SrsPatch> = {
      ...srsMap,
      [cardId]: patch,
    };
    setSrsMap(nextMap);
    if (selectedDocumentId) {
      try {
        localStorage.setItem(
          getSrsStateKey(userId, selectedDocumentId),
          JSON.stringify(nextMap)
        );
      } catch {
        // Ignore storage quota errors
      }
    }
  };

  const handleGenerateFlashcards = async () => {
    if (!selectedDocumentId || generating) return;
    setGenerating(true);
    setError(null);
    try {
      const res = await generateFlashcardsApi(selectedDocumentId, 10);
      const nowIso = new Date().toISOString();
      const existingPrompts = new Set(
        deck.map((c) => c.front.trim().toLowerCase())
      );

      const createdCards: FlashcardItem[] = [];
      res.cards.forEach((c, idx) => {
        const normalized = c.front.trim().toLowerCase();
        if (!normalized || existingPrompts.has(normalized)) return;
        existingPrompts.add(normalized);
        createdCards.push({
          id: `gen_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
          documentId: selectedDocumentId,
          documentTitle: res.documentTitle || selectedDoc?.title,
          front: c.front.trim(),
          back: c.back.trim(),
          sourcePage: c.sourcePage > 0 ? c.sourcePage : undefined,
          sourceType: 'generated',
          status: 'learning',
          lastRating: 'none',
          easeFactor: 2.5,
          intervalDays: 0,
          repetitions: 0,
          nextReviewAt: nowIso,
          createdAt: nowIso,
        });
      });

      if (createdCards.length === 0) {
        onNotify({
          type: 'info',
          title: 'Deck is already up to date',
          description: 'No duplicate cards were added.',
        });
        return;
      }

      persistLocalSavedCards([...createdCards, ...localSavedCards]);
      setFirestoreCards((prev) => [...createdCards, ...prev]);
      setCurrentIndex(0);
      setFlipped(false);

      void saveFlashcardsBatchToFirestore(createdCards).catch(() => undefined);

      onNotify({
        type: 'success',
        title: `Generated ${createdCards.length} flashcards`,
        description: `Saved to your deck for "${res.documentTitle}".`,
      });
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Failed to generate flashcards.';
      setError(msg);
      onNotify({ type: 'error', title: 'Flashcard generation failed', description: msg });
    } finally {
      setGenerating(false);
    }
  };

  const handleReviewCard = (rating: 'again' | 'good' | 'easy') => {
    if (!currentCard || !selectedDocumentId) return;
    const patch = computeSrsUpdate(currentCard, rating);
    const updatedCard: FlashcardItem = {
      ...currentCard,
      documentTitle: currentCard.documentTitle || selectedDoc?.title,
      ...patch,
    };

    persistSrsPatch(currentCard.id, patch);
    setFirestoreCards((prev) => {
      const exists = prev.some((c) => c.id === updatedCard.id);
      return exists
        ? prev.map((c) => (c.id === updatedCard.id ? updatedCard : c))
        : [updatedCard, ...prev];
    });
    setLocalSavedCards((prev) => {
      if (!prev.some((c) => c.id === updatedCard.id)) return prev;
      const next = prev.map((c) => (c.id === updatedCard.id ? updatedCard : c));
      try {
        localStorage.setItem(
          getSavedCardsKey(userId, selectedDocumentId),
          JSON.stringify(next)
        );
      } catch {
        // Ignore storage errors
      }
      return next;
    });

    void updateFlashcardReviewInFirestore(updatedCard).catch(() => undefined);

    setFlipped(false);
    if (deck.length > 1) {
      setCurrentIndex((prev) => (prev + 1) % deck.length);
    }
  };

  const handleAddCard = (e: FormEvent) => {
    e.preventDefault();
    const front = newFront.trim();
    const back = newBack.trim();
    if (!front || !back || !selectedDocumentId) return;

    const parsedPage = Number(newPage);
    const nowIso = new Date().toISOString();
    const created: FlashcardItem = {
      id: `custom_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      documentId: selectedDocumentId,
      documentTitle: selectedDoc?.title,
      front,
      back,
      sourcePage: Number.isInteger(parsedPage) && parsedPage > 0 ? parsedPage : undefined,
      sourceType: 'custom',
      status: 'learning',
      lastRating: 'none',
      easeFactor: 2.5,
      intervalDays: 0,
      repetitions: 0,
      nextReviewAt: nowIso,
      createdAt: nowIso,
    };
    persistLocalSavedCards([created, ...localSavedCards]);
    setFirestoreCards((prev) => [created, ...prev]);
    void saveFlashcardsBatchToFirestore([created]).catch(() => undefined);

    setNewFront('');
    setNewBack('');
    setNewPage('');
    setShowAddForm(false);
    setCurrentIndex(0);
    setFlipped(false);
    onNotify({ type: 'success', title: 'Flashcard added to deck' });
  };

  const handleDeleteCard = (cardId: string) => {
    const nextLocal = localSavedCards.filter((c) => c.id !== cardId);
    persistLocalSavedCards(nextLocal);
    setFirestoreCards((prev) => prev.filter((c) => c.id !== cardId));
    void deleteFlashcardFromFirestore(cardId).catch(() => undefined);
    setCurrentIndex((prev) => Math.max(0, Math.min(prev, Math.max(0, deck.length - 2))));
    setFlipped(false);
    onNotify({ type: 'info', title: 'Flashcard removed' });
  };

  const handleExportPdf = () => {
    if (deck.length === 0) return;
    exportFlashcardsToPdf({
      documentTitle: selectedDoc?.title || 'Flashcards',
      cards: deck,
    });
    onNotify({ type: 'success', title: 'Exported flashcards to PDF' });
  };

  if (documents.length === 0) {
    return (
      <div className="h-full flex items-center justify-center p-6">
        <div className="w-full max-w-md rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-6 py-12 text-center shadow-sm">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400">
            <FileText className="h-6 w-6" />
          </div>
          <h2 className="mt-4 font-display text-lg font-semibold text-slate-900 dark:text-slate-100">
            Upload a document to build flashcards
          </h2>
          <p className="mt-1.5 text-sm text-slate-500 dark:text-slate-400 leading-relaxed">
            Generate AI flashcards directly from your uploaded files, add custom cards, or turn completed quizzes into active-recall decks.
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
  const canDeleteCurrent =
    currentCard !== null &&
    (currentCard.sourceType === 'custom' ||
      currentCard.sourceType === 'generated' ||
      currentCard.id.startsWith('custom') ||
      currentCard.id.startsWith('gen_'));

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
              disabled={generating}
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
            <button
              type="button"
              disabled={generating || !selectedDocumentId}
              onClick={() => void handleGenerateFlashcards()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-medium text-white shadow-xs hover:bg-indigo-700 disabled:opacity-60 transition-colors cursor-pointer whitespace-nowrap"
            >
              {generating ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>Generating...</span>
                </>
              ) : (
                <>
                  <Sparkles className="h-3.5 w-3.5" />
                  <span>Generate flashcards</span>
                </>
              )}
            </button>

            {deck.length > 0 && (
              <button
                type="button"
                onClick={handleExportPdf}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer whitespace-nowrap"
              >
                <Download className="h-3.5 w-3.5 text-slate-500 dark:text-slate-400" />
                <span>Export PDF</span>
              </button>
            )}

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
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer whitespace-nowrap"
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

      {error && (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-xl border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 px-4 py-3 text-sm text-red-800 dark:text-red-200"
        >
          <AlertCircle className="h-4 w-4 text-red-600 dark:text-red-400 mt-0.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {loading ? (
        <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-8 animate-pulse space-y-5 shadow-xs">
          <div className="flex justify-between">
            <div className="h-4 w-32 rounded bg-slate-200 dark:bg-slate-800" />
            <div className="h-4 w-24 rounded bg-slate-200 dark:bg-slate-800" />
          </div>
          <div className="h-64 rounded-xl bg-slate-100 dark:bg-slate-800/80" />
          <div className="flex justify-between">
            <div className="h-9 w-24 rounded-lg bg-slate-200 dark:bg-slate-800" />
            <div className="h-9 w-44 rounded-lg bg-slate-200 dark:bg-slate-800" />
          </div>
        </div>
      ) : !currentCard ? (
        <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-6 py-14 text-center shadow-xs">
          <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-xl bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400">
            <Layers className="h-5 w-5" />
          </div>
          <h3 className="mt-4 font-display text-base font-semibold text-slate-900 dark:text-slate-100">
            No flashcards for this document yet
          </h3>
          <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto leading-relaxed">
            Generate active-recall flashcards from your study material, complete a quiz, or create custom cards above.
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
            <button
              type="button"
              disabled={generating || !selectedDocumentId}
              onClick={() => void handleGenerateFlashcards()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white shadow-xs hover:bg-indigo-700 disabled:opacity-60 transition-colors cursor-pointer"
            >
              {generating ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Sparkles className="h-3.5 w-3.5" />
              )}
              <span>{generating ? 'Generating...' : 'Generate flashcards'}</span>
            </button>
            <button
              type="button"
              onClick={onGoToQuizzes}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-4 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer"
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
            <div className="flex items-center gap-3">
              {typeof currentCard.intervalDays === 'number' && currentCard.intervalDays > 0 && (
                <span>
                  Interval: <strong className="text-slate-700 dark:text-slate-200">{currentCard.intervalDays}d</strong>
                </span>
              )}
              <span>
                <strong className="text-emerald-600 dark:text-emerald-400">{masteredCount}</strong> /{' '}
                {deck.length} mastered
              </span>
            </div>
          </div>

          {/* 3D Flip Flashcard */}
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
            className="flashcard-scene group cursor-pointer focus:outline-none"
          >
            <div className={`flashcard-inner min-h-[300px] sm:min-h-[320px] ${flipped ? 'is-flipped' : ''}`}>
              {/* Front Face */}
              <div className="flashcard-face rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 sm:p-10 shadow-sm group-hover:border-indigo-300 dark:group-hover:border-indigo-700 transition-colors flex flex-col justify-between">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-mono font-semibold text-indigo-600 dark:text-indigo-400 uppercase tracking-wider">
                    Prompt
                  </span>
                  <div className="flex items-center gap-2">
                    {currentCard.sourcePage ? (
                      <span className="inline-flex items-center gap-1 font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                        <BookOpen className="h-3 w-3 text-indigo-500" />
                        Page {currentCard.sourcePage}
                      </span>
                    ) : null}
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

                <div className="my-4 text-center max-w-xl mx-auto overflow-y-auto max-h-[200px] px-1">
                  <h3 className="font-display text-lg sm:text-xl font-semibold text-slate-900 dark:text-slate-100 leading-snug">
                    {currentCard.front}
                  </h3>
                </div>

                <div className="flex items-center justify-center gap-1.5 text-xs text-slate-400 dark:text-slate-500 group-hover:text-indigo-600 dark:group-hover:text-indigo-400 transition-colors">
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span>Click card to reveal answer</span>
                </div>
              </div>

              {/* Back Face */}
              <div className="flashcard-face flashcard-face-back rounded-2xl border border-indigo-200 dark:border-indigo-900/70 bg-white dark:bg-slate-900 p-6 sm:p-10 shadow-sm flex flex-col justify-between">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-mono font-semibold text-indigo-600 dark:text-indigo-400 uppercase tracking-wider">
                    Answer
                  </span>
                  <div className="flex items-center gap-2">
                    {currentCard.sourcePage ? (
                      <span className="inline-flex items-center gap-1 font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                        <BookOpen className="h-3 w-3 text-indigo-500" />
                        Page {currentCard.sourcePage}
                      </span>
                    ) : null}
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

                <div className="my-4 text-center max-w-xl mx-auto overflow-y-auto max-h-[200px] px-1">
                  <p className="text-sm sm:text-base text-slate-800 dark:text-slate-100 leading-relaxed whitespace-pre-wrap">
                    {currentCard.back}
                  </p>
                </div>

                <div className="flex items-center justify-center gap-1.5 text-xs text-slate-400 dark:text-slate-500 group-hover:text-indigo-600 dark:group-hover:text-indigo-400 transition-colors">
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span>Click card to see prompt</span>
                </div>
              </div>
            </div>
          </div>

          {/* Card Navigation & Spaced-Repetition Controls */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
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

              {canDeleteCurrent && (
                <button
                  type="button"
                  onClick={() => handleDeleteCard(currentCard.id)}
                  aria-label="Delete flashcard"
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-xs font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 cursor-pointer"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>Delete</span>
                </button>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => handleReviewCard('again')}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-3.5 py-2 text-xs font-medium transition-colors cursor-pointer ${
                  currentCard.lastRating === 'again'
                    ? 'border-red-400 dark:border-red-700 bg-red-50 dark:bg-red-950/50 text-red-700 dark:text-red-300'
                    : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-red-700 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40'
                }`}
              >
                <span>Again</span>
                <span className="font-mono text-[11px] opacity-75">
                  {formatIntervalLabel(computeNextIntervalDays(currentCard, 'again'))}
                </span>
              </button>

              <button
                type="button"
                onClick={() => handleReviewCard('good')}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-3.5 py-2 text-xs font-medium transition-colors cursor-pointer ${
                  currentCard.lastRating === 'good'
                    ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300'
                    : 'border-indigo-200 dark:border-indigo-800 bg-indigo-50/60 dark:bg-indigo-950/30 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100/70 dark:hover:bg-indigo-950/60'
                }`}
              >
                <span>Good</span>
                <span className="font-mono text-[11px] opacity-80">
                  {formatIntervalLabel(computeNextIntervalDays(currentCard, 'good'))}
                </span>
              </button>

              <button
                type="button"
                onClick={() => handleReviewCard('easy')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-medium transition-colors cursor-pointer ${
                  currentCard.lastRating === 'easy'
                    ? 'border border-emerald-400 dark:border-emerald-700 bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300'
                    : 'bg-emerald-600 text-white shadow-xs hover:bg-emerald-700'
                }`}
              >
                <span>Easy</span>
                <span className="font-mono text-[11px] opacity-85">
                  {formatIntervalLabel(computeNextIntervalDays(currentCard, 'easy'))}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
