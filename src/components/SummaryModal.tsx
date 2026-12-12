import { useEffect, useState } from 'react';
import {
  AlertCircle,
  Download,
  FileText,
  Loader2,
  RefreshCw,
  Sparkles,
  X,
} from 'lucide-react';
import { fetchDocumentSummary, generateDocumentSummaryApi } from '../api';
import {
  loadDocumentSummaryFromFirestore,
  saveDocumentSummaryToFirestore,
} from '../firebase';
import type { DocumentItem, DocumentSummaryItem } from '../types';
import { exportSummaryToPdf } from '../utils/pdfExport';

interface SummaryModalProps {
  document: DocumentItem;
  onClose: () => void;
  onNotify: (toast: {
    type: 'success' | 'error' | 'info';
    title: string;
    description?: string;
  }) => void;
}

export function SummaryModal({ document, onClose, onNotify }: SummaryModalProps) {
  const [summary, setSummary] = useState<DocumentSummaryItem | null>(null);
  const [loading, setLoading] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setSummary(null);

    const load = async () => {
      try {
        const fromFirestore = await loadDocumentSummaryFromFirestore(document.id).catch(
          () => null
        );
        if (cancelled) return;
        if (fromFirestore && fromFirestore.summary) {
          setSummary(fromFirestore);
          setLoading(false);
          return;
        }

        const fromApi = await fetchDocumentSummary(document.id);
        if (cancelled) return;
        if (fromApi) {
          setSummary(fromApi);
          void saveDocumentSummaryToFirestore(fromApi).catch(() => undefined);
          setLoading(false);
          return;
        }

        // First open: automatically generate summary for this document
        setLoading(false);
        setGenerating(true);
        const generated = await generateDocumentSummaryApi(document.id);
        if (cancelled) return;
        setSummary(generated);
        void saveDocumentSummaryToFirestore(generated).catch(() => undefined);
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof Error ? err.message : 'Unable to generate document summary.'
          );
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
          setGenerating(false);
        }
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [document.id]);

  const handleRegenerate = async () => {
    if (generating) return;
    setGenerating(true);
    setError(null);
    try {
      const generated = await generateDocumentSummaryApi(document.id);
      setSummary(generated);
      void saveDocumentSummaryToFirestore(generated).catch(() => undefined);
      onNotify({
        type: 'success',
        title: 'Summary updated',
        description: `Saved summary for "${document.title}".`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to regenerate summary.';
      setError(msg);
      onNotify({ type: 'error', title: 'Summary failed', description: msg });
    } finally {
      setGenerating(false);
    }
  };

  const handleExportPdf = () => {
    if (!summary) return;
    exportSummaryToPdf(summary);
    onNotify({ type: 'success', title: 'Exported summary to PDF' });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 backdrop-blur-[2px] px-4 py-6"
      role="dialog"
      aria-modal="true"
      aria-labelledby="summary-modal-title"
    >
      <div className="w-full max-w-2xl max-h-[85vh] flex flex-col rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-xl overflow-hidden">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 px-6 py-4 border-b border-slate-200 dark:border-slate-800 shrink-0">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-xs font-medium text-indigo-600 dark:text-indigo-400">
              <Sparkles className="h-3.5 w-3.5 shrink-0" />
              <span>Document Summary</span>
            </div>
            <h2
              id="summary-modal-title"
              className="mt-0.5 font-display text-base font-semibold text-slate-900 dark:text-slate-100 truncate"
            >
              {document.title}
            </h2>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close summary dialog"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200 cursor-pointer shrink-0"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-5">
          {loading || (generating && !summary) ? (
            <div className="py-12 flex flex-col items-center justify-center text-center space-y-3">
              <Loader2 className="h-6 w-6 animate-spin text-indigo-600 dark:text-indigo-400" />
              <div className="text-sm font-medium text-slate-700 dark:text-slate-200">
                {generating ? 'Synthesizing summary & key points...' : 'Loading saved summary...'}
              </div>
              <p className="text-xs text-slate-400 dark:text-slate-500 max-w-sm">
                Reading passages across your document to extract core takeaways.
              </p>
            </div>
          ) : error && !summary ? (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 px-4 py-3 text-sm text-red-800 dark:text-red-200"
            >
              <div className="flex items-start gap-2.5 min-w-0">
                <AlertCircle className="h-4 w-4 text-red-600 dark:text-red-400 mt-0.5 shrink-0" />
                <span>{error}</span>
              </div>
              <button
                type="button"
                onClick={() => void handleRegenerate()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-red-300 dark:border-red-800 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-medium text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/60 cursor-pointer"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>Retry</span>
              </button>
            </div>
          ) : summary ? (
            <>
              {error && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-xl border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 px-3.5 py-2.5 text-xs text-red-800 dark:text-red-200"
                >
                  <AlertCircle className="h-4 w-4 text-red-600 dark:text-red-400 mt-0.5 shrink-0" />
                  <span>{error}</span>
                </div>
              )}

              <div>
                <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2">
                  <FileText className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
                  <span>Overview</span>
                </h3>
                <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 p-4 text-sm text-slate-700 dark:text-slate-200 leading-relaxed whitespace-pre-wrap">
                  {summary.summary}
                </div>
              </div>

              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2.5">
                  Key Points
                </h3>
                <ul className="space-y-2">
                  {summary.keyPoints.map((point, idx) => (
                    <li
                      key={idx}
                      className="flex items-start gap-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950/40 px-4 py-3 text-sm text-slate-700 dark:text-slate-200 leading-relaxed"
                    >
                      <span className="font-mono text-xs font-semibold text-indigo-600 dark:text-indigo-400 mt-0.5 tabular-nums shrink-0">
                        {String(idx + 1).padStart(2, '0')}
                      </span>
                      <span>{point}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </>
          ) : null}
        </div>

        {/* Footer actions */}
        {summary && (
          <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-3.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 shrink-0">
            <span className="text-[11px] text-slate-400 dark:text-slate-500 tabular-nums">
              Saved · Updated {new Date(summary.updatedAt).toLocaleDateString()}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={generating}
                onClick={() => void handleRegenerate()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 transition-colors cursor-pointer"
              >
                {generating ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-600 dark:text-indigo-400" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5" />
                )}
                <span>{generating ? 'Refreshing...' : 'Regenerate'}</span>
              </button>

              <button
                type="button"
                onClick={handleExportPdf}
                className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white shadow-xs hover:bg-indigo-700 transition-colors cursor-pointer"
              >
                <Download className="h-3.5 w-3.5" />
                <span>Export PDF</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
