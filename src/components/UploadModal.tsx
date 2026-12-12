import { useRef, useState, type DragEvent } from 'react';
import {
  AlertCircle,
  FileText,
  Loader2,
  RefreshCw,
  UploadCloud,
  X,
} from 'lucide-react';
import * as pdfjsLib from 'pdfjs-dist';
import workerSrc from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { ocrPdfPage, uploadPdfDocument, type OcrPagePayload } from '../api';
import type { DocumentItem, UsageSummary } from '../types';
import { savePdfFile } from '../utils/pdfStorage';

pdfjsLib.GlobalWorkerOptions.workerSrc = workerSrc;

interface UploadModalProps {
  usage?: UsageSummary | null;
  onClose: () => void;
  onUploaded: (doc: DocumentItem, usage?: UsageSummary) => Promise<void>;
  onNotify: (toast: {
    type: 'success' | 'error' | 'info';
    title: string;
    description?: string;
  }) => void;
}

const MAX_SIZE_BYTES = 50 * 1024 * 1024;
const ALLOWED_EXTENSIONS = ['.pdf', '.docx', '.txt'] as const;
const ALLOWED_MIME_TYPES = new Set([
  'application/pdf',
  'application/x-pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
]);

function isSupportedDocumentFile(file: File): boolean {
  const lower = file.name.toLowerCase();
  const hasAllowedExt = ALLOWED_EXTENSIONS.some((ext) => lower.endsWith(ext));
  if (!hasAllowedExt) return false;
  if (!file.type) return true;
  if (ALLOWED_MIME_TYPES.has(file.type.toLowerCase())) return true;
  if (lower.endsWith('.txt') && file.type.toLowerCase().startsWith('text/')) return true;
  return false;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function detectAndOcrScannedPdf(
  file: File,
  onProgress: (status: string, progressPct: number) => void
): Promise<OcrPagePayload[] | undefined> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const loadingTask = pdfjsLib.getDocument({ data: bytes });
  let pdfDoc: pdfjsLib.PDFDocumentProxy | null = null;

  try {
    pdfDoc = await loadingTask.promise;
    const totalPages = pdfDoc.numPages;
    if (totalPages === 0) return undefined;

    let extractedChars = 0;
    const checkPages = Math.min(totalPages, 12);
    for (let p = 1; p <= checkPages; p++) {
      const page = await pdfDoc.getPage(p);
      try {
        const textContent = await page.getTextContent();
        for (const item of textContent.items) {
          if ('str' in item && typeof item.str === 'string') {
            extractedChars += item.str.trim().length;
          }
        }
      } finally {
        page.cleanup();
      }
      if (extractedChars >= 25) {
        return undefined; // Normal text-based PDF
      }
    }

    // Scanned PDF detected (no extractable embedded text): OCR page by page using Gemini Vision
    const scanLimit = Math.min(totalPages, 40);
    const ocrPages: OcrPagePayload[] = [];
    let failedPages = 0;
    let lastOcrError: string | null = null;

    for (let pageNum = 1; pageNum <= scanLimit; pageNum++) {
      const pct = Math.min(68, Math.max(8, Math.round(8 + (pageNum / scanLimit) * 58)));
      onProgress(`Scanning pages (${pageNum} of ${scanLimit})...`, pct);

      const page = await pdfDoc.getPage(pageNum);
      try {
        const baseViewport = page.getViewport({ scale: 1 });
        const targetWidth = Math.min(1600, Math.max(1000, Math.floor(baseViewport.width * 1.6)));
        const renderScale = targetWidth / Math.max(1, baseViewport.width);
        const viewport = page.getViewport({ scale: renderScale });

        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.floor(viewport.width));
        canvas.height = Math.max(1, Math.floor(viewport.height));
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          throw new Error('Could not initialize canvas for scanned PDF OCR.');
        }

        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        await page.render({ canvas, canvasContext: ctx, viewport }).promise;
        const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
        canvas.width = 0;
        canvas.height = 0;

        try {
          const ocrResult = await ocrPdfPage({
            imageBase64: dataUrl,
            mimeType: 'image/jpeg',
            pageNumber: pageNum,
            totalPages: scanLimit,
          });
          if (ocrResult.text.trim().length > 0) {
            ocrPages.push({ pageNumber: pageNum, text: ocrResult.text.trim() });
          }
        } catch (err) {
          failedPages += 1;
          lastOcrError = err instanceof Error ? err.message : 'OCR request failed.';
        }
      } finally {
        page.cleanup();
      }
    }

    if (ocrPages.length === 0) {
      throw new Error(
        lastOcrError ||
          `OCR failed across ${failedPages || scanLimit} scanned page(s). Please verify the PDF is legible and try again.`
      );
    }

    return ocrPages;
  } finally {
    if (pdfDoc) {
      await pdfDoc.cleanup().catch(() => undefined);
    }
    await loadingTask.destroy().catch(() => undefined);
  }
}

export function UploadModal({ usage, onClose, onUploaded, onNotify }: UploadModalProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadStatus, setUploadStatus] = useState<string | null>(null);
  const [progressPct, setProgressPct] = useState(0);
  const [activeFileName, setActiveFileName] = useState<string | null>(null);
  const [activeFileSize, setActiveFileSize] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [failedFile, setFailedFile] = useState<File | null>(null);

  const handleFile = async (file: File) => {
    setError(null);
    setFailedFile(null);

    if (!isSupportedDocumentFile(file)) {
      const msg = 'Only PDF, DOCX, and TXT files are supported.';
      setError(msg);
      onNotify({ type: 'error', title: 'Unsupported file type', description: msg });
      return;
    }

    if (file.size <= 0) {
      const msg = 'Selected file is empty.';
      setError(msg);
      onNotify({ type: 'error', title: 'Empty file', description: msg });
      return;
    }

    if (file.size > MAX_SIZE_BYTES) {
      const msg = 'Maximum file size allowed is 50 MB.';
      setError(msg);
      onNotify({ type: 'error', title: 'File too large', description: msg });
      return;
    }

    setUploading(true);
    setActiveFileName(file.name);
    setActiveFileSize(file.size);
    setProgressPct(5);
    setUploadStatus(`Preparing "${file.name}"...`);

    try {
      const isPdf =
        file.name.toLowerCase().endsWith('.pdf') || file.type === 'application/pdf';

      let ocrPages: OcrPagePayload[] | undefined;
      if (isPdf) {
        ocrPages = await detectAndOcrScannedPdf(file, (status, pct) => {
          setUploadStatus(status);
          setProgressPct(pct);
        });
      }

      const result = await uploadPdfDocument(
        file,
        undefined,
        (status, pct) => {
          setUploadStatus(status);
          if (typeof pct === 'number') {
            const mappedPct = ocrPages ? Math.round(70 + pct * 0.3) : pct;
            setProgressPct(Math.min(100, mappedPct));
          }
        },
        ocrPages
      );
      if (isPdf) {
        await savePdfFile(result.document.id, file);
      }
      await onUploaded(result.document, result.usage);
      onNotify({
        type: 'success',
        title: `Indexed "${result.document.title}"`,
        description: `${result.document.page_count} pages · ${result.document.chunk_count} searchable chunks ready.`,
      });
      onClose();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to upload and index document.';
      setFailedFile(file);
      setError(msg);
      onNotify({
        type: 'error',
        title: 'Document upload failed',
        description: msg,
      });
    } finally {
      setUploading(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file && !uploading) {
      void handleFile(file);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 backdrop-blur-[2px] px-4 py-6"
      role="dialog"
      aria-modal="true"
      aria-labelledby="upload-modal-title"
    >
      <div className="w-full max-w-lg rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-xl overflow-hidden">
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 dark:border-slate-800">
          <div>
            <h2
              id="upload-modal-title"
              className="font-display text-base font-semibold text-slate-900 dark:text-slate-100"
            >
              Add study document
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
              PDF, DOCX, or TXT up to 50 MB
              {usage
                ? ` · ${usage.uploads.used}/${usage.uploads.limit} uploads today`
                : ''}
            </p>
          </div>
          <button
            type="button"
            disabled={uploading}
            onClick={onClose}
            aria-label="Close upload dialog"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200 disabled:opacity-40 cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="p-6 space-y-4">
          <div
            onDragOver={(e) => {
              e.preventDefault();
              if (!uploading) setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
            className={`rounded-xl border-2 border-dashed p-7 text-center transition-colors ${
              dragging
                ? 'border-indigo-500 bg-indigo-50/70 dark:bg-indigo-950/30'
                : 'border-slate-300 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-950/50 hover:border-indigo-400 dark:hover:border-indigo-500'
            }`}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept=".pdf,.docx,.txt,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain"
              className="sr-only"
              disabled={uploading}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handleFile(file);
              }}
            />

            <div className="mx-auto flex max-w-sm flex-col items-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400">
                {uploading ? (
                  <Loader2 className="h-5 w-5 animate-spin" />
                ) : (
                  <UploadCloud className="h-5 w-5" />
                )}
              </div>

              <h3 className="mt-4 text-sm font-semibold text-slate-900 dark:text-slate-100">
                {uploading ? 'Processing document...' : 'Drop your PDF, DOCX, or TXT here'}
              </h3>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                {uploading
                  ? uploadStatus || 'Indexing pages...'
                  : 'Text is indexed page-by-page so answers link directly to exact citations.'}
              </p>

              {!uploading && (
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="mt-4 inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white shadow-xs hover:bg-indigo-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-slate-900 transition-colors cursor-pointer whitespace-nowrap"
                >
                  <UploadCloud className="h-3.5 w-3.5" />
                  <span>Select file</span>
                </button>
              )}
            </div>
          </div>

          {uploading && (
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 p-4 space-y-2.5">
              <div className="flex items-center justify-between gap-3 text-xs">
                <div className="flex items-center gap-2 min-w-0">
                  <FileText className="h-4 w-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
                  <span className="font-medium text-slate-800 dark:text-slate-200 truncate">
                    {activeFileName}
                  </span>
                  {activeFileSize !== null && (
                    <span className="text-slate-400 dark:text-slate-500 tabular-nums shrink-0">
                      ({formatBytes(activeFileSize)})
                    </span>
                  )}
                </div>
                <span className="font-mono font-semibold text-indigo-600 dark:text-indigo-400 tabular-nums shrink-0">
                  {progressPct}%
                </span>
              </div>

              <div
                role="progressbar"
                aria-valuenow={progressPct}
                aria-valuemin={0}
                aria-valuemax={100}
                className="h-2 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800"
              >
                <div
                  className="h-full rounded-full bg-indigo-600 dark:bg-indigo-500 transition-all duration-300"
                  style={{ width: `${Math.max(4, progressPct)}%` }}
                />
              </div>

              <p className="text-xs text-slate-500 dark:text-slate-400">
                {uploadStatus}
              </p>
            </div>
          )}

          {error && (
            <div
              role="alert"
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-200 dark:border-red-900/70 bg-red-50 dark:bg-red-950/40 px-4 py-3 text-xs text-red-800 dark:text-red-200"
            >
              <div className="flex items-start gap-2.5 min-w-0">
                <AlertCircle className="h-4 w-4 text-red-600 dark:text-red-400 mt-0.5 shrink-0" />
                <span>{error}</span>
              </div>
              {failedFile && !uploading && (
                <button
                  type="button"
                  onClick={() => void handleFile(failedFile)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-red-300 dark:border-red-800 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-medium text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/60 transition-colors cursor-pointer whitespace-nowrap shrink-0"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  <span>Retry</span>
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
