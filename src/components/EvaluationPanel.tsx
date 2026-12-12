import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  ClipboardPaste,
  FileText,
  FlaskConical,
  GitCompare,
  Loader2,
  MinusCircle,
  Play,
  Plus,
  Trash2,
  TrendingDown,
  TrendingUp,
  UploadCloud,
  X,
  XCircle,
} from 'lucide-react';
import { deleteEvaluationApi, fetchEvaluations, runEvaluationApi } from '../api';
import {
  deleteEvaluationRunFromFirestore,
  loadEvaluationsFromFirestore,
  saveEvaluationRunToFirestore,
} from '../firebase';
import type {
  DocumentItem,
  EvaluationItemInput,
  EvaluationItemResult,
  EvaluationRun,
  EvaluationVerdict,
} from '../types';

interface EvaluationPanelProps {
  documents: DocumentItem[];
  onOpenUploadModal: () => void;
  onNotify: (toast: {
    type: 'success' | 'error' | 'info';
    title: string;
    description?: string;
  }) => void;
}

const MAX_QUESTIONS = 20;

function createEmptyRows(count = 3): EvaluationItemInput[] {
  return Array.from({ length: count }, () => ({ question: '', expectedAnswer: '' }));
}

function formatDateCompact(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function VerdictBadge({ verdict }: { verdict: EvaluationVerdict }) {
  if (verdict === 'correct') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-400 whitespace-nowrap">
        <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
        <span>Correct</span>
      </span>
    );
  }
  if (verdict === 'partly_correct') {
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-700 dark:text-amber-400 whitespace-nowrap">
        <MinusCircle className="h-3.5 w-3.5 shrink-0" />
        <span>Partly Correct</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-red-700 dark:text-red-400 whitespace-nowrap">
      <XCircle className="h-3.5 w-3.5 shrink-0" />
      <span>Wrong</span>
    </span>
  );
}

export function EvaluationPanel({
  documents,
  onOpenUploadModal,
  onNotify,
}: EvaluationPanelProps) {
  const [selectedDocumentId, setSelectedDocumentId] = useState<string>(
    documents[0]?.id ?? ''
  );
  const [runLabel, setRunLabel] = useState('');
  const [rows, setRows] = useState<EvaluationItemInput[]>(() => createEmptyRows(5));

  const [showImport, setShowImport] = useState(false);
  const [importText, setImportText] = useState('');

  const [running, setRunning] = useState(false);
  const [progressMessage, setProgressMessage] = useState('');
  const [progressCurrent, setProgressCurrent] = useState(0);
  const [progressTotal, setProgressTotal] = useState(0);
  const [liveItems, setLiveItems] = useState<EvaluationItemResult[]>([]);

  const [savedRuns, setSavedRuns] = useState<EvaluationRun[]>([]);
  const [loadingRuns, setLoadingRuns] = useState(true);
  const [activeRun, setActiveRun] = useState<EvaluationRun | null>(null);
  const [resultsFilter, setResultsFilter] = useState<'all' | 'failures'>('all');

  const [compareRunAId, setCompareRunAId] = useState<string>('');
  const [compareRunBId, setCompareRunBId] = useState<string>('');
  const [confirmDeleteRunId, setConfirmDeleteRunId] = useState<string | null>(null);
  const [deletingRunId, setDeletingRunId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!selectedDocumentId && documents.length > 0) {
      setSelectedDocumentId(documents[0].id);
    } else if (
      selectedDocumentId &&
      documents.length > 0 &&
      !documents.some((d) => d.id === selectedDocumentId)
    ) {
      setSelectedDocumentId(documents[0].id);
    }
  }, [documents, selectedDocumentId]);

  const loadRuns = useCallback(async () => {
    setLoadingRuns(true);
    try {
      const [apiRuns, firestoreRuns] = await Promise.all([
        fetchEvaluations(),
        loadEvaluationsFromFirestore().catch(() => [] as EvaluationRun[]),
      ]);

      const mergedMap = new Map<string, EvaluationRun>();
      for (const run of firestoreRuns) {
        mergedMap.set(run.id, run);
      }
      for (const run of apiRuns) {
        mergedMap.set(run.id, run);
      }

      const merged = Array.from(mergedMap.values()).sort((a, b) =>
        a.createdAt < b.createdAt ? 1 : -1
      );
      setSavedRuns(merged);
      setActiveRun((prev) => {
        if (prev && merged.some((r) => r.id === prev.id)) return prev;
        return merged[0] ?? null;
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to load evaluation runs.';
      setError(msg);
    } finally {
      setLoadingRuns(false);
    }
  }, []);

  useEffect(() => {
    void loadRuns();
  }, [loadRuns]);

  useEffect(() => {
    const docRuns = savedRuns.filter((r) => r.documentId === selectedDocumentId);
    const pool = docRuns.length >= 2 ? docRuns : savedRuns;
    if (pool.length >= 2) {
      if (!compareRunAId || !savedRuns.some((r) => r.id === compareRunAId)) {
        setCompareRunAId(pool[1].id);
      }
      if (!compareRunBId || !savedRuns.some((r) => r.id === compareRunBId)) {
        setCompareRunBId(pool[0].id);
      }
    } else if (pool.length === 1) {
      setCompareRunAId(pool[0].id);
      setCompareRunBId(pool[0].id);
    } else {
      setCompareRunAId('');
      setCompareRunBId('');
    }
  }, [savedRuns, selectedDocumentId, compareRunAId, compareRunBId]);

  const updateRow = (
    idx: number,
    field: 'question' | 'expectedAnswer',
    value: string
  ) => {
    setRows((prev) =>
      prev.map((row, i) => (i === idx ? { ...row, [field]: value } : row))
    );
  };

  const addRow = () => {
    setRows((prev) => {
      if (prev.length >= MAX_QUESTIONS) return prev;
      return [...prev, { question: '', expectedAnswer: '' }];
    });
  };

  const fillToTwentyRows = () => {
    setRows((prev) => {
      if (prev.length >= MAX_QUESTIONS) return prev;
      return [...prev, ...createEmptyRows(MAX_QUESTIONS - prev.length)];
    });
  };

  const removeRow = (idx: number) => {
    setRows((prev) => {
      if (prev.length <= 1) return prev;
      return prev.filter((_, i) => i !== idx);
    });
  };

  const handleApplyImport = () => {
    setError(null);
    const trimmed = importText.trim();
    if (!trimmed) return;

    let parsed: EvaluationItemInput[] = [];
    if (trimmed.startsWith('[')) {
      try {
        const arr = JSON.parse(trimmed) as Array<{
          question?: unknown;
          expectedAnswer?: unknown;
          expected?: unknown;
          answer?: unknown;
        }>;
        if (Array.isArray(arr)) {
          parsed = arr
            .map((item) => ({
              question: String(item.question ?? '').trim(),
              expectedAnswer: String(
                item.expectedAnswer ?? item.expected ?? item.answer ?? ''
              ).trim(),
            }))
            .filter((item) => item.question && item.expectedAnswer)
            .slice(0, MAX_QUESTIONS);
        }
      } catch {
        setError('Invalid JSON format. Provide an array of { "question", "expectedAnswer" } objects.');
        return;
      }
    } else {
      const lines = trimmed
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      for (const line of lines) {
        const sep = line.includes('\t') ? '\t' : line.includes(' | ') ? ' | ' : null;
        if (!sep) continue;
        const parts = line.split(sep);
        const q = parts[0]?.trim() || '';
        const a = parts.slice(1).join(sep).trim();
        if (q && a) {
          parsed.push({ question: q, expectedAnswer: a });
        }
        if (parsed.length >= MAX_QUESTIONS) break;
      }
    }

    if (parsed.length === 0) {
      setError(
        'No valid pairs detected. Paste JSON objects or lines formatted as "Question [Tab or |] Expected Answer".'
      );
      return;
    }

    setRows(parsed);
    setImportText('');
    setShowImport(false);
    onNotify({
      type: 'success',
      title: `Loaded ${parsed.length} evaluation question${parsed.length === 1 ? '' : 's'}`,
    });
  };

  const filledRows = useMemo(
    () =>
      rows
        .map((r) => ({
          question: r.question.trim(),
          expectedAnswer: r.expectedAnswer.trim(),
        }))
        .filter((r) => r.question.length > 0 || r.expectedAnswer.length > 0),
    [rows]
  );

  const handleRunEvaluation = async () => {
    setError(null);
    if (!selectedDocumentId) {
      setError('Select a study document first.');
      return;
    }

    if (filledRows.length === 0) {
      setError('Enter at least 1 test question and expected answer (up to 20).');
      return;
    }

    const incompleteIdx = filledRows.findIndex(
      (r) => !r.question || !r.expectedAnswer
    );
    if (incompleteIdx !== -1) {
      setError(
        `Pair #${incompleteIdx + 1} is missing either the question or expected answer.`
      );
      return;
    }

    setRunning(true);
    setLiveItems([]);
    setProgressCurrent(0);
    setProgressTotal(filledRows.length);
    setProgressMessage('Starting evaluation run...');

    try {
      const completedRun = await runEvaluationApi({
        documentId: selectedDocumentId,
        label: runLabel.trim() || undefined,
        items: filledRows.slice(0, MAX_QUESTIONS),
        onStatus: (status) => {
          setProgressMessage(status.message);
          setProgressCurrent(status.current);
          setProgressTotal(status.total);
        },
        onItem: (item) => {
          setLiveItems((prev) => [...prev, item]);
        },
      });

      setActiveRun(completedRun);
      setResultsFilter('all');
      setRunLabel('');
      setSavedRuns((prev) => [
        completedRun,
        ...prev.filter((r) => r.id !== completedRun.id),
      ]);

      void saveEvaluationRunToFirestore(completedRun).catch(() => undefined);

      onNotify({
        type: 'success',
        title: `Evaluation complete: ${completedRun.accuracyPercent}% accuracy`,
        description: `${completedRun.correctCount} correct · ${completedRun.partlyCorrectCount} partly correct · ${completedRun.wrongCount} wrong`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Evaluation run failed.';
      setError(msg);
      onNotify({ type: 'error', title: 'Evaluation failed', description: msg });
    } finally {
      setRunning(false);
    }
  };

  const handleDeleteRun = async (runId: string) => {
    setDeletingRunId(runId);
    setError(null);
    try {
      await deleteEvaluationApi(runId).catch(() => undefined);
      await deleteEvaluationRunFromFirestore(runId).catch(() => undefined);
      setSavedRuns((prev) => {
        const next = prev.filter((r) => r.id !== runId);
        if (activeRun?.id === runId) {
          setActiveRun(next[0] ?? null);
        }
        return next;
      });
      setConfirmDeleteRunId(null);
      onNotify({ type: 'info', title: 'Evaluation run deleted' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not delete run.';
      setError(msg);
      onNotify({ type: 'error', title: 'Delete failed', description: msg });
    } finally {
      setDeletingRunId(null);
    }
  };

  const displayedResults = useMemo(() => {
    const items = running ? liveItems : activeRun?.results ?? [];
    if (resultsFilter === 'failures') {
      return items.filter((item) => item.verdict !== 'correct');
    }
    return items;
  }, [running, liveItems, activeRun, resultsFilter]);

  const failureCount = useMemo(() => {
    const items = running ? liveItems : activeRun?.results ?? [];
    return items.filter((item) => item.verdict !== 'correct').length;
  }, [running, liveItems, activeRun]);

  const compareRunA = savedRuns.find((r) => r.id === compareRunAId) ?? null;
  const compareRunB = savedRuns.find((r) => r.id === compareRunBId) ?? null;

  const comparisonRows = useMemo(() => {
    if (!compareRunA || !compareRunB) return [];
    const maxLen = Math.max(compareRunA.results.length, compareRunB.results.length);
    const items: Array<{
      index: number;
      question: string;
      itemA: EvaluationItemResult | null;
      itemB: EvaluationItemResult | null;
      delta: number;
    }> = [];

    for (let i = 0; i < maxLen; i++) {
      const itemA = compareRunA.results[i] ?? null;
      const itemB = compareRunB.results[i] ?? null;
      const scoreA = itemA ? itemA.score : 0;
      const scoreB = itemB ? itemB.score : 0;
      items.push({
        index: i + 1,
        question: itemB?.question || itemA?.question || `Question ${i + 1}`,
        itemA,
        itemB,
        delta: scoreB - scoreA,
      });
    }
    return items;
  }, [compareRunA, compareRunB]);

  if (documents.length === 0) {
    return (
      <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-6 py-12 text-center shadow-xs">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400">
          <FileText className="h-6 w-6" />
        </div>
        <h3 className="mt-4 font-display text-base font-semibold text-slate-900 dark:text-slate-100">
          Upload a document to run RAG evaluations
        </h3>
        <p className="mt-1.5 text-sm text-slate-500 dark:text-slate-400 max-w-md mx-auto">
          Test retrieval quality and answer accuracy across up to 20 question-and-answer pairs once you have an indexed document.
        </p>
        <button
          type="button"
          onClick={onOpenUploadModal}
          className="mt-5 inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white shadow-xs hover:bg-indigo-700 cursor-pointer"
        >
          <UploadCloud className="h-4 w-4" />
          <span>New document</span>
        </button>
      </div>
    );
  }

  const progressPct =
    progressTotal > 0 ? Math.min(100, Math.round((progressCurrent / progressTotal) * 100)) : 8;

  return (
    <div className="space-y-6">
      {error && (
        <div
          role="alert"
          className="flex items-start justify-between gap-3 rounded-xl border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 px-4 py-3 text-sm text-red-800 dark:text-red-200"
        >
          <div className="flex items-start gap-2.5 min-w-0">
            <AlertCircle className="h-4 w-4 text-red-600 dark:text-red-400 mt-0.5 shrink-0" />
            <span>{error}</span>
          </div>
          <button
            type="button"
            onClick={() => setError(null)}
            aria-label="Dismiss error"
            className="text-red-600 dark:text-red-400 hover:opacity-75 cursor-pointer shrink-0"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Evaluation Test Suite Builder */}
      <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 sm:p-6 shadow-xs space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b border-slate-100 dark:border-slate-800 pb-4">
          <div className="flex items-start gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400 shrink-0">
              <FlaskConical className="h-4 w-4" />
            </div>
            <div>
              <h3 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
                RAG Evaluation Benchmark
              </h3>
              <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                Enter up to 20 test questions with expected answers. Each question runs through hybrid retrieval, Gemini reranking, grounded generation, and automated grading.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={running}
              onClick={() => setShowImport((prev) => !prev)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              <ClipboardPaste className="h-3.5 w-3.5" />
              <span>{showImport ? 'Hide import' : 'Paste / Import'}</span>
            </button>

            <button
              type="button"
              disabled={running || rows.length >= MAX_QUESTIONS}
              onClick={fillToTwentyRows}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              <span>Fill to 20 rows</span>
            </button>
          </div>
        </div>

        {/* Document & Run Label Controls */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label
              htmlFor="eval-doc-select"
              className="block text-xs font-semibold text-slate-700 dark:text-slate-300"
            >
              Target Document
            </label>
            <select
              id="eval-doc-select"
              value={selectedDocumentId}
              disabled={running}
              onChange={(e) => setSelectedDocumentId(e.target.value)}
              className="mt-1.5 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 focus:border-indigo-600 dark:focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-600/20"
            >
              {documents.map((doc) => (
                <option key={doc.id} value={doc.id}>
                  {doc.title} ({doc.chunk_count} chunks)
                </option>
              ))}
            </select>
          </div>

          <div>
            <label
              htmlFor="eval-run-label"
              className="block text-xs font-semibold text-slate-700 dark:text-slate-300"
            >
              Version / Run Label (optional)
            </label>
            <input
              id="eval-run-label"
              type="text"
              maxLength={100}
              disabled={running}
              value={runLabel}
              onChange={(e) => setRunLabel(e.target.value)}
              placeholder="e.g. v1 Baseline, v2 After OCR"
              className="mt-1.5 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-indigo-600 dark:focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-600/20"
            />
          </div>
        </div>

        {/* Bulk Import Helper */}
        {showImport && (
          <div className="rounded-xl border border-indigo-200 dark:border-indigo-900/60 bg-indigo-50/50 dark:bg-indigo-950/20 p-4 space-y-3">
            <div className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed">
              Paste up to 20 pairs as <span className="font-mono">Question | Expected Answer</span> (or tab-separated from a spreadsheet), or paste a JSON array of{' '}
              <span className="font-mono">[{`{"question": "...", "expectedAnswer": "..."}`}]</span>.
            </div>
            <textarea
              rows={5}
              value={importText}
              onChange={(e) => setImportText(e.target.value)}
              placeholder={`What is the primary goal of backpropagation? | To compute gradients and update weights by minimizing loss.\nWhich activation prevents vanishing gradients? | ReLU preserves positive gradients cleanly.`}
              className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs font-mono text-slate-900 dark:text-slate-100 focus:border-indigo-600 focus:outline-none focus:ring-2 focus:ring-indigo-600/20"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowImport(false)}
                className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleApplyImport}
                className="rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 cursor-pointer"
              >
                Load pairs into editor
              </button>
            </div>
          </div>
        )}

        {/* Question / Expected Answer Rows */}
        <div className="space-y-3">
          <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
            <span className="font-medium text-slate-700 dark:text-slate-300 tabular-nums">
              Test Cases ({filledRows.length} filled / {rows.length} rows · max {MAX_QUESTIONS})
            </span>
            {rows.length > 1 && (
              <button
                type="button"
                disabled={running}
                onClick={() => setRows(createEmptyRows(5))}
                className="text-xs font-medium text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200 cursor-pointer disabled:opacity-50"
              >
                Reset rows
              </button>
            )}
          </div>

          <div className="space-y-2.5 max-h-[420px] overflow-y-auto pr-1">
            {rows.map((row, idx) => (
              <div
                key={idx}
                className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/50 p-3 flex flex-col sm:flex-row sm:items-start gap-2.5"
              >
                <div className="flex items-center justify-between sm:block shrink-0">
                  <span className="font-mono text-xs font-semibold text-slate-400 dark:text-slate-500 tabular-nums sm:pt-2 inline-block w-6">
                    {String(idx + 1).padStart(2, '0')}
                  </span>
                  {rows.length > 1 && (
                    <button
                      type="button"
                      disabled={running}
                      onClick={() => removeRow(idx)}
                      aria-label={`Remove question ${idx + 1}`}
                      className="sm:hidden rounded p-1 text-slate-400 hover:text-red-600 dark:hover:text-red-400 cursor-pointer disabled:opacity-40"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>

                <div className="flex-1 grid grid-cols-1 md:grid-cols-2 gap-2.5 min-w-0">
                  <input
                    type="text"
                    disabled={running}
                    maxLength={1000}
                    value={row.question}
                    onChange={(e) => updateRow(idx, 'question', e.target.value)}
                    placeholder={`Test question ${idx + 1}`}
                    aria-label={`Test question ${idx + 1}`}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-indigo-600 focus:outline-none focus:ring-2 focus:ring-indigo-600/20"
                  />
                  <input
                    type="text"
                    disabled={running}
                    maxLength={2000}
                    value={row.expectedAnswer}
                    onChange={(e) => updateRow(idx, 'expectedAnswer', e.target.value)}
                    placeholder={`Expected answer ${idx + 1}`}
                    aria-label={`Expected answer ${idx + 1}`}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-indigo-600 focus:outline-none focus:ring-2 focus:ring-indigo-600/20"
                  />
                </div>

                {rows.length > 1 && (
                  <button
                    type="button"
                    disabled={running}
                    onClick={() => removeRow(idx)}
                    aria-label={`Remove question ${idx + 1}`}
                    className="hidden sm:inline-flex rounded-lg p-1.5 mt-1 text-slate-400 hover:bg-red-50 dark:hover:bg-red-950/40 hover:text-red-600 dark:hover:text-red-400 cursor-pointer disabled:opacity-40 shrink-0"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            ))}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
            <button
              type="button"
              disabled={running || rows.length >= MAX_QUESTIONS}
              onClick={addRow}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>Add question ({rows.length}/{MAX_QUESTIONS})</span>
            </button>

            <button
              type="button"
              disabled={running || !selectedDocumentId || filledRows.length === 0}
              onClick={() => void handleRunEvaluation()}
              className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-5 py-2 text-xs font-medium text-white shadow-xs hover:bg-indigo-700 disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              {running ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>Running evaluation...</span>
                </>
              ) : (
                <>
                  <Play className="h-3.5 w-3.5" />
                  <span>Run evaluation ({filledRows.length})</span>
                </>
              )}
            </button>
          </div>
        </div>

        {/* Live Progress Bar */}
        {running && (
          <div className="rounded-xl border border-indigo-200 dark:border-indigo-900/60 bg-indigo-50/70 dark:bg-indigo-950/30 p-4 space-y-2">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-medium text-indigo-950 dark:text-indigo-200">
                {progressMessage || 'Evaluating RAG pipeline...'}
              </span>
              <span className="font-mono text-indigo-700 dark:text-indigo-300 tabular-nums shrink-0">
                {progressCurrent} / {progressTotal}
              </span>
            </div>
            <div className="h-2 w-full rounded-full bg-indigo-100 dark:bg-indigo-900/60 overflow-hidden">
              <div
                className="h-full bg-indigo-600 transition-all duration-300"
                style={{ width: `${progressPct}%` }}
              />
            </div>
          </div>
        )}
      </section>

      {/* Active / Live Evaluation Results Table */}
      {(running || activeRun) && (
        <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden shadow-xs">
          <div className="p-5 sm:p-6 border-b border-slate-200 dark:border-slate-800 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div>
                <h3 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
                  {running
                    ? 'Live Evaluation Results'
                    : `${activeRun!.label} — ${activeRun!.documentTitle}`}
                </h3>
                <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                  {running
                    ? 'Grading RAG answers as each question completes...'
                    : `Saved ${formatDateCompact(activeRun!.createdAt)} · Weighted score (Correct = 1, Partly = 0.5, Wrong = 0)`}
                </p>
              </div>

              <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-lg self-start sm:self-auto">
                <button
                  type="button"
                  onClick={() => setResultsFilter('all')}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md tabular-nums transition-colors cursor-pointer whitespace-nowrap ${
                    resultsFilter === 'all'
                      ? 'bg-white dark:bg-slate-900 text-indigo-700 dark:text-indigo-300 shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                  }`}
                >
                  All ({running ? liveItems.length : activeRun?.results.length ?? 0})
                </button>
                <button
                  type="button"
                  onClick={() => setResultsFilter('failures')}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md tabular-nums transition-colors cursor-pointer whitespace-nowrap ${
                    resultsFilter === 'failures'
                      ? 'bg-white dark:bg-slate-900 text-indigo-700 dark:text-indigo-300 shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                  }`}
                >
                  Failures ({failureCount})
                </button>
              </div>
            </div>

            {!running && activeRun && (
              <div className="grid grid-cols-2 sm:grid-cols-4 border border-slate-200 dark:border-slate-800 rounded-xl divide-y sm:divide-y-0 sm:divide-x divide-slate-200 dark:divide-slate-800 bg-slate-50/50 dark:bg-slate-950/40">
                <div className="p-3.5">
                  <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Accuracy Score
                  </div>
                  <div className="mt-1 font-mono text-xl font-semibold text-indigo-600 dark:text-indigo-400 tabular-nums">
                    {activeRun.accuracyPercent}%
                  </div>
                </div>
                <div className="p-3.5">
                  <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Correct
                  </div>
                  <div className="mt-1 font-mono text-xl font-semibold text-emerald-700 dark:text-emerald-400 tabular-nums">
                    {activeRun.correctCount}
                  </div>
                </div>
                <div className="p-3.5">
                  <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Partly Correct
                  </div>
                  <div className="mt-1 font-mono text-xl font-semibold text-amber-700 dark:text-amber-400 tabular-nums">
                    {activeRun.partlyCorrectCount}
                  </div>
                </div>
                <div className="p-3.5">
                  <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                    Wrong
                  </div>
                  <div className="mt-1 font-mono text-xl font-semibold text-red-700 dark:text-red-400 tabular-nums">
                    {activeRun.wrongCount}
                  </div>
                </div>
              </div>
            )}
          </div>

          {displayedResults.length === 0 ? (
            <div className="px-6 py-10 text-center text-sm text-slate-500 dark:text-slate-400">
              {running
                ? 'Waiting for first evaluation result...'
                : resultsFilter === 'failures'
                ? 'No failures or partial matches in this run.'
                : 'No evaluation results yet.'}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[780px] text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    <th className="py-3 px-4 w-12">#</th>
                    <th className="py-3 px-4">Question &amp; Answers</th>
                    <th className="py-3 px-4 w-36">Verdict</th>
                    <th className="py-3 px-4 w-64">Retrieved Sources</th>
                    <th className="py-3 px-4 w-64">Grade &amp; Failure Notes</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                  {displayedResults.map((item) => (
                    <tr
                      key={item.index}
                      className={`align-top ${
                        item.verdict === 'wrong'
                          ? 'bg-red-50/30 dark:bg-red-950/10'
                          : item.verdict === 'partly_correct'
                          ? 'bg-amber-50/30 dark:bg-amber-950/10'
                          : ''
                      }`}
                    >
                      <td className="py-3.5 px-4 font-mono text-slate-400 dark:text-slate-500 tabular-nums">
                        {String(item.index).padStart(2, '0')}
                      </td>
                      <td className="py-3.5 px-4 space-y-2">
                        <div className="font-semibold text-slate-900 dark:text-slate-100 leading-snug">
                          {item.question}
                        </div>
                        <div className="text-slate-600 dark:text-slate-300 leading-relaxed">
                          <span className="font-medium text-slate-500 dark:text-slate-400">
                            Expected:{' '}
                          </span>
                          {item.expectedAnswer}
                        </div>
                        <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 p-2.5 text-slate-700 dark:text-slate-200 leading-relaxed">
                          <span className="font-medium text-indigo-700 dark:text-indigo-400">
                            RAG Answer:{' '}
                          </span>
                          {item.generatedAnswer || 'No answer returned.'}
                        </div>
                      </td>
                      <td className="py-3.5 px-4">
                        <VerdictBadge verdict={item.verdict} />
                      </td>
                      <td className="py-3.5 px-4 space-y-1.5">
                        {item.sources.length === 0 ? (
                          <span className="text-slate-400 dark:text-slate-500">
                            No chunks retrieved
                          </span>
                        ) : (
                          item.sources.map((src, sIdx) => (
                            <div
                              key={sIdx}
                              className="rounded-md border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 px-2.5 py-1.5"
                            >
                              <div className="font-mono text-[11px] font-medium text-indigo-600 dark:text-indigo-400 tabular-nums">
                                Page {src.pageNumber} · {src.score}
                              </div>
                              <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400 line-clamp-2">
                                {src.excerpt}
                              </div>
                            </div>
                          ))
                        )}
                      </td>
                      <td className="py-3.5 px-4 text-slate-600 dark:text-slate-300 leading-relaxed">
                        {item.reason}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* Saved Runs & Version Comparison */}
      <section className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden shadow-xs">
        <div className="px-5 sm:px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
          <div>
            <h3 className="font-display text-base font-semibold text-slate-900 dark:text-slate-100">
              Saved Evaluation Runs
            </h3>
            <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
              Inspect historical benchmark runs or compare two versions side-by-side.
            </p>
          </div>
          <span className="font-mono text-xs text-slate-400 dark:text-slate-500 tabular-nums">
            {savedRuns.length} saved
          </span>
        </div>

        {loadingRuns ? (
          <div className="p-6 space-y-3 animate-pulse">
            <div className="h-14 rounded-xl bg-slate-100 dark:bg-slate-800/70" />
            <div className="h-14 rounded-xl bg-slate-100 dark:bg-slate-800/70" />
          </div>
        ) : savedRuns.length === 0 ? (
          <div className="px-6 py-10 text-center text-sm text-slate-500 dark:text-slate-400">
            No evaluation runs saved yet. Add questions above and click Run evaluation.
          </div>
        ) : (
          <div className="divide-y divide-slate-100 dark:divide-slate-800">
            {savedRuns.map((run) => {
              const isSelected = activeRun?.id === run.id;
              const isConfirming = confirmDeleteRunId === run.id;
              return (
                <div
                  key={run.id}
                  className={`flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 px-5 sm:px-6 py-3.5 transition-colors ${
                    isSelected
                      ? 'bg-indigo-50/60 dark:bg-indigo-950/30'
                      : 'hover:bg-slate-50/70 dark:hover:bg-slate-800/40'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => {
                      setActiveRun(run);
                      setResultsFilter('all');
                    }}
                    className="flex-1 min-w-0 text-left cursor-pointer"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                        {run.label}
                      </span>
                      <span className="text-xs text-slate-500 dark:text-slate-400 truncate">
                        · {run.documentTitle}
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                      <span className="font-mono font-semibold text-indigo-600 dark:text-indigo-400">
                        {run.accuracyPercent}% accuracy
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>
                        {run.correctCount}/{run.totalQuestions} correct
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>{run.partlyCorrectCount} partial</span>
                      <span aria-hidden="true">·</span>
                      <span>{run.wrongCount} wrong</span>
                      <span aria-hidden="true">·</span>
                      <span>{formatDateCompact(run.createdAt)}</span>
                    </div>
                  </button>

                  <div className="flex items-center gap-2 shrink-0">
                    {isConfirming ? (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={deletingRunId === run.id}
                          onClick={() => void handleDeleteRun(run.id)}
                          className="rounded-lg bg-red-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-red-700 cursor-pointer"
                        >
                          {deletingRunId === run.id ? 'Removing...' : 'Confirm'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteRunId(null)}
                          className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1 text-xs font-medium text-slate-600 dark:text-slate-300 cursor-pointer"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteRunId(run.id)}
                        aria-label={`Delete run ${run.label}`}
                        className="rounded-lg p-1.5 text-slate-400 hover:bg-red-50 dark:hover:bg-red-950/40 hover:text-red-600 dark:hover:text-red-400 cursor-pointer"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Version Comparison Matrix */}
        {savedRuns.length >= 2 && compareRunA && compareRunB && (
          <div className="border-t border-slate-200 dark:border-slate-800 p-5 sm:p-6 bg-slate-50/40 dark:bg-slate-950/30 space-y-4">
            <div className="flex items-center gap-2">
              <GitCompare className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
              <h4 className="font-display text-sm font-semibold text-slate-900 dark:text-slate-100">
                Compare Runs
              </h4>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label
                  htmlFor="compare-run-a"
                  className="block text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400"
                >
                  Baseline (Run A)
                </label>
                <select
                  id="compare-run-a"
                  value={compareRunAId}
                  onChange={(e) => setCompareRunAId(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:border-indigo-600 focus:outline-none"
                >
                  {savedRuns.map((run) => (
                    <option key={run.id} value={run.id}>
                      {run.label} · {run.accuracyPercent}% ({run.documentTitle})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label
                  htmlFor="compare-run-b"
                  className="block text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400"
                >
                  Candidate (Run B)
                </label>
                <select
                  id="compare-run-b"
                  value={compareRunBId}
                  onChange={(e) => setCompareRunBId(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs text-slate-900 dark:text-slate-100 focus:border-indigo-600 focus:outline-none"
                >
                  {savedRuns.map((run) => (
                    <option key={run.id} value={run.id}>
                      {run.label} · {run.accuracyPercent}% ({run.documentTitle})
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {(() => {
              const accDelta = compareRunB.accuracyPercent - compareRunA.accuracyPercent;
              const deltaPrefix = accDelta > 0 ? '+' : '';
              return (
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3">
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      Accuracy Delta
                    </div>
                    <div
                      className={`mt-1 inline-flex items-center gap-1 font-mono text-base font-semibold tabular-nums ${
                        accDelta > 0
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : accDelta < 0
                          ? 'text-red-700 dark:text-red-400'
                          : 'text-slate-700 dark:text-slate-300'
                      }`}
                    >
                      {accDelta > 0 ? (
                        <TrendingUp className="h-4 w-4" />
                      ) : accDelta < 0 ? (
                        <TrendingDown className="h-4 w-4" />
                      ) : null}
                      <span>
                        {deltaPrefix}
                        {accDelta}%
                      </span>
                    </div>
                  </div>
                  <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3">
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      Run A vs Run B
                    </div>
                    <div className="mt-1 font-mono text-sm font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                      {compareRunA.accuracyPercent}% → {compareRunB.accuracyPercent}%
                    </div>
                  </div>
                  <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3">
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      Correct Delta
                    </div>
                    <div className="mt-1 font-mono text-sm font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                      {compareRunB.correctCount - compareRunA.correctCount > 0 ? '+' : ''}
                      {compareRunB.correctCount - compareRunA.correctCount}
                    </div>
                  </div>
                  <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3">
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      Wrong Delta
                    </div>
                    <div className="mt-1 font-mono text-sm font-semibold text-slate-900 dark:text-slate-100 tabular-nums">
                      {compareRunB.wrongCount - compareRunA.wrongCount > 0 ? '+' : ''}
                      {compareRunB.wrongCount - compareRunA.wrongCount}
                    </div>
                  </div>
                </div>
              );
            })()}

            <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
              <table className="w-full min-w-[600px] text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-950/60 text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                    <th className="py-2.5 px-3.5 w-10">#</th>
                    <th className="py-2.5 px-3.5">Question</th>
                    <th className="py-2.5 px-3.5 w-32">Run A</th>
                    <th className="py-2.5 px-3.5 w-8"></th>
                    <th className="py-2.5 px-3.5 w-32">Run B</th>
                    <th className="py-2.5 px-3.5 w-28">Change</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {comparisonRows.map((row) => (
                    <tr key={row.index}>
                      <td className="py-2.5 px-3.5 font-mono text-slate-400 dark:text-slate-500 tabular-nums">
                        {String(row.index).padStart(2, '0')}
                      </td>
                      <td className="py-2.5 px-3.5 text-slate-800 dark:text-slate-200">
                        {row.question}
                      </td>
                      <td className="py-2.5 px-3.5">
                        {row.itemA ? (
                          <VerdictBadge verdict={row.itemA.verdict} />
                        ) : (
                          <span className="text-slate-400">—</span>
                        )}
                      </td>
                      <td className="py-2.5 px-1 text-slate-400">
                        <ArrowRight className="h-3.5 w-3.5" />
                      </td>
                      <td className="py-2.5 px-3.5">
                        {row.itemB ? (
                          <VerdictBadge verdict={row.itemB.verdict} />
                        ) : (
                          <span className="text-slate-400">—</span>
                        )}
                      </td>
                      <td className="py-2.5 px-3.5 font-medium whitespace-nowrap">
                        {row.delta > 0 ? (
                          <span className="text-emerald-700 dark:text-emerald-400">
                            Improved
                          </span>
                        ) : row.delta < 0 ? (
                          <span className="text-red-700 dark:text-red-400">
                            Regressed
                          </span>
                        ) : (
                          <span className="text-slate-500 dark:text-slate-400">
                            Unchanged
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
