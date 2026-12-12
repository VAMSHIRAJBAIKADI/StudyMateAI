import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type CSSProperties,
} from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import workerSrc from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import {
  AlertCircle,
  BookOpen,
  ChevronDown,
  ChevronUp,
  FileText,
  Loader2,
  MessageSquarePlus,
  RotateCcw,
  UploadCloud,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { Fragment } from 'react';
import { fetchDocumentPages } from '../api';
import type { DocumentPageText, SourceCitation } from '../types';
import { applyTextLayerHighlights, clearTextLayerHighlights } from '../utils/pdfHighlight';
import { loadPdfFile, savePdfFile } from '../utils/pdfStorage';

pdfjsLib.GlobalWorkerOptions.workerSrc = workerSrc;

export interface ActiveCitationState {
  messageId: string;
  documentId: string;
  documentTitle: string;
  selectedPage: number;
  sources: SourceCitation[];
}

interface SourcePanelProps {
  citation: ActiveCitationState | null;
  documentId?: string;
  documentTitle?: string;
  documentFileType?: 'pdf' | 'docx' | 'txt';
  onSelectPage: (pageNumber: number) => void;
  onAskAboutPage?: (pageNumber: number) => void;
  onClose: () => void;
  variant?: 'desktop' | 'mobile';
}

interface PdfPageCanvasProps {
  pdfDoc: pdfjsLib.PDFDocumentProxy;
  pageNumber: number;
  scale: number;
  baseWidth: number;
  baseHeight: number;
  scrollRoot: HTMLDivElement | null;
  excerpts: string[];
  highlightKey: string;
  isTargetPage: boolean;
  onPageRef: (pageNumber: number, el: HTMLDivElement | null) => void;
}

function PdfPageCanvas({
  pdfDoc,
  pageNumber,
  scale,
  baseWidth,
  baseHeight,
  scrollRoot,
  excerpts,
  highlightKey,
  isTargetPage,
  onPageRef,
}: PdfPageCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement | null>(null);

  const [isVisible, setIsVisible] = useState(isTargetPage);
  const [rendered, setRendered] = useState(false);
  const [isScannedPage, setIsScannedPage] = useState(false);

  const textDivsRef = useRef<HTMLElement[]>([]);
  const textItemsRef = useRef<string[]>([]);

  const setCombinedRef = useCallback(
    (el: HTMLDivElement | null) => {
      containerRef.current = el;
      onPageRef(pageNumber, el);
    },
    [onPageRef, pageNumber]
  );

  useEffect(() => {
    if (isTargetPage || excerpts.length > 0) {
      setIsVisible(true);
    }
  }, [isTargetPage, excerpts.length]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || !scrollRoot) return;

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            setIsVisible(true);
          }
        }
      },
      {
        root: scrollRoot,
        rootMargin: '500px 0px',
        threshold: 0.01,
      }
    );

    observer.observe(el);
    return () => observer.disconnect();
  }, [scrollRoot]);

  // Render canvas + TextLayer when visible or scale changes
  useEffect(() => {
    if (!isVisible) return;

    let cancelled = false;
    let renderTask: pdfjsLib.RenderTask | null = null;
    let textLayerInstance: pdfjsLib.TextLayer | null = null;
    let loadedPage: pdfjsLib.PDFPageProxy | null = null;

    setRendered(false);

    const renderPage = async () => {
      try {
        const page = await pdfDoc.getPage(pageNumber);
        if (cancelled) {
          page.cleanup();
          return;
        }
        loadedPage = page;

        const viewport = page.getViewport({ scale });
        const canvas = canvasRef.current;
        const textLayerEl = textLayerRef.current;
        if (!canvas || !textLayerEl) return;

        const outputScale = window.devicePixelRatio || 1;
        canvas.width = Math.max(1, Math.floor(viewport.width * outputScale));
        canvas.height = Math.max(1, Math.floor(viewport.height * outputScale));
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;

        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        const transform =
          outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : undefined;

        renderTask = page.render({
          canvas,
          canvasContext: ctx,
          transform,
          viewport,
        });

        await renderTask.promise;
        if (cancelled) return;

        textLayerEl.innerHTML = '';
        textLayerEl.style.setProperty('--total-scale-factor', String(viewport.scale));
        textLayerEl.style.setProperty('--scale-round-x', '1px');
        textLayerEl.style.setProperty('--scale-round-y', '1px');

        const textContent = await page.getTextContent();
        if (cancelled) return;

        textLayerInstance = new pdfjsLib.TextLayer({
          textContentSource: textContent,
          container: textLayerEl,
          viewport,
        });

        await textLayerInstance.render();
        if (cancelled) return;

        textDivsRef.current = textLayerInstance.textDivs;
        textItemsRef.current = textLayerInstance.textContentItemsStr;
        setIsScannedPage(textLayerInstance.textDivs.length === 0);
        setRendered(true);
      } catch (err) {
        if (
          err instanceof Error &&
          (err.name === 'RenderingCancelledException' ||
            err.message.includes('Rendering cancelled'))
        ) {
          return;
        }
      }
    };

    void renderPage();

    return () => {
      cancelled = true;
      renderTask?.cancel();
      textLayerInstance?.cancel();
      loadedPage?.cleanup();
      textDivsRef.current = [];
      textItemsRef.current = [];
    };
  }, [pdfDoc, pageNumber, scale, isVisible]);

  // Apply or clear yellow source highlights whenever citations or page render update
  useEffect(() => {
    if (!rendered) return;
    const divs = textDivsRef.current;
    const items = textItemsRef.current;
    if (divs.length === 0) return;

    if (excerpts.length === 0) {
      clearTextLayerHighlights(divs, items);
      return;
    }

    const count = applyTextLayerHighlights({
      textDivs: divs,
      textItems: items,
      excerpts,
    });

    if (isTargetPage && count > 0 && textLayerRef.current) {
      const firstMark = textLayerRef.current.querySelector('.pdf-source-highlight');
      if (firstMark instanceof HTMLElement) {
        firstMark.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }
  }, [rendered, excerpts, highlightKey, isTargetPage]);

  const displayWidth = Math.max(120, Math.floor(baseWidth * scale));
  const displayHeight = Math.max(160, Math.floor(baseHeight * scale));

  return (
    <div
      ref={setCombinedRef}
      data-page-number={pageNumber}
      style={{ width: displayWidth, height: displayHeight }}
      className="relative mx-auto rounded-lg bg-white shadow-md ring-1 ring-slate-200 dark:ring-slate-700 overflow-hidden shrink-0"
    >
      <canvas ref={canvasRef} className="block" />
      <div
        ref={textLayerRef}
        style={
          {
            '--total-scale-factor': String(scale),
            '--scale-round-x': '1px',
            '--scale-round-y': '1px',
          } as CSSProperties
        }
        className="pdf-text-layer"
      />
      {!rendered && (
        <div className="absolute inset-0 flex items-center justify-center bg-white/80 text-xs text-slate-400 tabular-nums">
          Loading page {pageNumber}...
        </div>
      )}
      {rendered && isScannedPage && excerpts.length > 0 && (
        <div className="absolute bottom-8 left-3 right-3 z-20 max-h-36 overflow-y-auto rounded-lg border border-yellow-400/80 bg-white/95 p-2.5 shadow-md">
          <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-amber-800">
            OCR Source Match
          </div>
          <p className="text-[11px] leading-relaxed text-slate-950">
            <mark className="rounded bg-yellow-300/90 px-1 py-0.5 text-slate-950">
              {excerpts[0]}
            </mark>
          </p>
        </div>
      )}
      <div className="pointer-events-none absolute bottom-2 right-2 z-10 rounded bg-slate-900/70 px-2 py-0.5 font-mono text-[10px] font-medium text-white tabular-nums">
        {pageNumber}
      </div>
    </div>
  );
}

function renderHighlightedTextBlock(text: string, excerpts: string[]) {
  if (!excerpts || excerpts.length === 0) {
    return <>{text}</>;
  }

  // Try matching clean 45+ char excerpt fragments first, then closest matching sentences by keyword overlap
  const ranges: Array<{ start: number; end: number }> = [];
  const lowerText = text.toLowerCase();

  for (const rawExcerpt of excerpts) {
    const cleaned = rawExcerpt.replace(/\.\.\.$/, '').trim();
    if (!cleaned) continue;

    const probe = cleaned.slice(0, Math.min(120, cleaned.length)).toLowerCase();
    let idx = lowerText.indexOf(probe);
    if (idx === -1 && cleaned.length > 48) {
      const midProbe = cleaned.slice(12, 60).toLowerCase();
      idx = lowerText.indexOf(midProbe);
      if (idx !== -1) idx = Math.max(0, idx - 12);
    }

    if (idx !== -1) {
      ranges.push({ start: idx, end: Math.min(text.length, idx + cleaned.length) });
    } else {
      // Closest sentence fallback on this page
      const words = new Set(
        cleaned
          .toLowerCase()
          .replace(/[^a-z0-9\s]/g, ' ')
          .split(/\s+/)
          .filter((w) => w.length >= 4)
      );
      if (words.size > 0) {
        let bestScore = 0;
        let bestRange: { start: number; end: number } | null = null;
        const sentenceRegex = /[^.!?\n]+[.!?]?/g;
        let match: RegExpExecArray | null;
        while ((match = sentenceRegex.exec(text)) !== null) {
          const sentence = match[0].trim();
          if (sentence.length < 18) continue;
          const sWords = sentence.toLowerCase().split(/\s+/);
          let hits = 0;
          for (const w of sWords) {
            if (words.has(w.replace(/[^a-z0-9]/g, ''))) hits += 1;
          }
          if (hits > bestScore) {
            bestScore = hits;
            bestRange = { start: match.index, end: match.index + match[0].length };
          }
        }
        if (bestRange && bestScore >= 2) {
          ranges.push(bestRange);
        }
      }
    }
  }

  if (ranges.length === 0) {
    return <>{text}</>;
  }

  ranges.sort((a, b) => a.start - b.start);
  const merged: Array<{ start: number; end: number }> = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r.start <= last.end) {
      last.end = Math.max(last.end, r.end);
    } else {
      merged.push({ ...r });
    }
  }

  const parts: Array<{ text: string; highlighted: boolean }> = [];
  let cursor = 0;
  for (const r of merged) {
    if (r.start > cursor) {
      parts.push({ text: text.slice(cursor, r.start), highlighted: false });
    }
    parts.push({ text: text.slice(r.start, r.end), highlighted: true });
    cursor = r.end;
  }
  if (cursor < text.length) {
    parts.push({ text: text.slice(cursor), highlighted: false });
  }

  return (
    <>
      {parts.map((part, i) =>
        part.highlighted ? (
          <mark
            key={i}
            className="rounded bg-yellow-300/85 dark:bg-yellow-300/90 px-0.5 text-slate-950"
          >
            {part.text}
          </mark>
        ) : (
          <Fragment key={i}>{part.text}</Fragment>
        )
      )}
    </>
  );
}

const MIN_ZOOM = 0.6;
const MAX_ZOOM = 2.4;
const ZOOM_STEP = 0.15;

export function SourcePanel({
  citation,
  documentId,
  documentTitle,
  documentFileType,
  onSelectPage,
  onAskAboutPage,
  onClose,
}: SourcePanelProps) {
  const effectiveDocId = citation?.documentId || documentId || '';
  const effectiveDocTitle = citation?.documentTitle || documentTitle || 'Study Document';
  const targetPage = citation?.selectedPage ?? 1;
  const highlightKey = citation
    ? `${citation.messageId}:${citation.selectedPage}:${citation.sources.length}`
    : 'none';

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const pageElementsRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const localFileInputRef = useRef<HTMLInputElement | null>(null);

  const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null);
  const [containerWidth, setContainerWidth] = useState<number>(360);
  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [textPages, setTextPages] = useState<DocumentPageText[] | null>(null);
  const [numPages, setNumPages] = useState<number>(0);
  const [baseSize, setBaseSize] = useState<{ width: number; height: number }>({
    width: 612,
    height: 792,
  });
  const [loadingPdf, setLoadingPdf] = useState<boolean>(false);
  const [pdfMissing, setPdfMissing] = useState<boolean>(false);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [zoomMultiplier, setZoomMultiplier] = useState<number>(1);
  const [visiblePage, setVisiblePage] = useState<number>(targetPage);
  const [reloadNonce, setReloadNonce] = useState<number>(0);

  const setScrollRef = useCallback((el: HTMLDivElement | null) => {
    scrollContainerRef.current = el;
    setScrollRoot(el);
  }, []);

  // Measure scroll viewport width so fit-to-width scale matches panel cleanly
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;

    const updateWidth = () => {
      const w = el.clientWidth;
      if (w > 120) {
        setContainerWidth(w - 32); // subtract horizontal padding
      }
    };
    updateWidth();

    const ro = new ResizeObserver(updateWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, [pdfDoc, textPages]);

  // Load PDF binary from IndexedDB (or indexed pages for DOCX/TXT) whenever effectiveDocId changes
  useEffect(() => {
    let cancelled = false;
    let activeDoc: pdfjsLib.PDFDocumentProxy | null = null;
    let loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null;

    setPdfDoc(null);
    setTextPages(null);
    setNumPages(0);
    setPdfMissing(false);
    setPdfError(null);
    setZoomMultiplier(1);
    pageElementsRef.current.clear();

    if (!effectiveDocId) {
      setLoadingPdf(false);
      return;
    }

    setLoadingPdf(true);

    const openDocument = async () => {
      try {
        if (documentFileType === 'docx' || documentFileType === 'txt') {
          const data = await fetchDocumentPages(effectiveDocId);
          if (cancelled) return;
          setTextPages(data.pages);
          setNumPages(data.pages.length || data.document.page_count || 1);
          setVisiblePage(
            Math.min(Math.max(1, targetPage), Math.max(1, data.pages.length))
          );
          return;
        }

        const bytes = await loadPdfFile(effectiveDocId);
        if (cancelled) return;

        if (!bytes) {
          if (!documentFileType) {
            // Check backend in case this document is DOCX/TXT
            const data = await fetchDocumentPages(effectiveDocId).catch(() => null);
            if (cancelled) return;
            if (data && data.document.file_type !== 'pdf') {
              setTextPages(data.pages);
              setNumPages(data.pages.length || data.document.page_count || 1);
              setVisiblePage(
                Math.min(Math.max(1, targetPage), Math.max(1, data.pages.length))
              );
              return;
            }
          }
          setPdfMissing(true);
          setLoadingPdf(false);
          return;
        }

        loadingTask = pdfjsLib.getDocument({ data: bytes });
        const doc = await loadingTask.promise;
        if (cancelled) {
          await doc.cleanup().catch(() => undefined);
          return;
        }
        activeDoc = doc;

        const firstPage = await doc.getPage(1);
        const vp = firstPage.getViewport({ scale: 1 });
        firstPage.cleanup();
        if (cancelled) return;

        setBaseSize({ width: vp.width, height: vp.height });
        setNumPages(doc.numPages);
        setPdfDoc(doc);
        setVisiblePage(Math.min(Math.max(1, targetPage), doc.numPages));
      } catch (err) {
        if (!cancelled) {
          setPdfError(
            err instanceof Error ? err.message : 'Unable to render this document.'
          );
        }
      } finally {
        if (!cancelled) {
          setLoadingPdf(false);
        }
      }
    };

    void openDocument();

    return () => {
      cancelled = true;
      void activeDoc?.cleanup().catch(() => undefined);
      void loadingTask?.destroy().catch(() => undefined);
    };
  }, [effectiveDocId, documentFileType, reloadNonce]);

  const handleAttachLocalPdf = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !effectiveDocId) return;
    setPdfError(null);
    setLoadingPdf(true);
    try {
      await savePdfFile(effectiveDocId, file);
      setReloadNonce((n) => n + 1);
    } catch (err) {
      setPdfError(
        err instanceof Error ? err.message : 'Failed to load selected PDF file.'
      );
      setLoadingPdf(false);
    } finally {
      e.target.value = '';
    }
  };

  // Group every retrieved source chunk by page number
  const excerptsByPage = useMemo(() => {
    const map = new Map<number, string[]>();
    if (!citation) return map;
    for (const src of citation.sources) {
      if (!src.excerpt || src.score === 0 && src.excerpt.startsWith('Cited on Page ')) {
        continue;
      }
      const list = map.get(src.pageNumber) ?? [];
      list.push(src.excerpt);
      map.set(src.pageNumber, list);
    }
    return map;
  }, [citation]);

  const uniqueCitedPages = useMemo(() => {
    if (!citation) return [];
    return Array.from(new Set(citation.sources.map((s) => s.pageNumber))).sort(
      (a, b) => a - b
    );
  }, [citation]);

  const registerPageRef = useCallback((pageNum: number, el: HTMLDivElement | null) => {
    if (el) {
      pageElementsRef.current.set(pageNum, el);
    } else {
      pageElementsRef.current.delete(pageNum);
    }
  }, []);

  const hasViewerContent = Boolean(pdfDoc || (textPages && textPages.length > 0));

  const scrollToPage = useCallback(
    (pageNum: number, behavior: ScrollBehavior = 'smooth') => {
      if (!hasViewerContent || numPages === 0) return;
      const clamped = Math.min(Math.max(1, pageNum), numPages);
      setVisiblePage(clamped);
      const targetEl = pageElementsRef.current.get(clamped);
      if (targetEl) {
        targetEl.scrollIntoView({ behavior, block: 'start' });
      }
    },
    [hasViewerContent, numPages]
  );

  // Scroll to cited page whenever citation changes or document finishes loading
  useEffect(() => {
    if (!hasViewerContent || !citation) return;
    const timer = window.setTimeout(() => {
      scrollToPage(citation.selectedPage, 'smooth');
    }, 60);
    return () => window.clearTimeout(timer);
  }, [hasViewerContent, citation?.messageId, citation?.selectedPage, scrollToPage]);

  // Update live page counter while scrolling
  useEffect(() => {
    const root = scrollContainerRef.current;
    if (!root || !hasViewerContent || numPages === 0) return;

    const handleScroll = () => {
      const rootRect = root.getBoundingClientRect();
      const centerY = rootRect.top + rootRect.height * 0.35;
      let closestPage = 1;
      let closestDist = Number.POSITIVE_INFINITY;

      for (const [pageNum, el] of pageElementsRef.current.entries()) {
        const rect = el.getBoundingClientRect();
        const dist =
          centerY >= rect.top && centerY <= rect.bottom
            ? 0
            : Math.min(Math.abs(rect.top - centerY), Math.abs(rect.bottom - centerY));
        if (dist < closestDist) {
          closestDist = dist;
          closestPage = pageNum;
        }
      }
      setVisiblePage(closestPage);
    };

    root.addEventListener('scroll', handleScroll, { passive: true });
    return () => root.removeEventListener('scroll', handleScroll);
  }, [hasViewerContent, numPages]);

  const fitScale = Math.max(0.4, Math.min(1.5, containerWidth / Math.max(1, baseSize.width)));
  const effectiveScale = fitScale * zoomMultiplier;
  const zoomPercent = Math.round(zoomMultiplier * 100);

  const handleJumpPage = (nextPage: number) => {
    const clamped = Math.min(Math.max(1, nextPage), Math.max(1, numPages));
    scrollToPage(clamped, 'smooth');
    if (citation) {
      onSelectPage(clamped);
    }
  };

  if (!effectiveDocId) {
    return (
      <div className="h-full flex flex-col bg-white dark:bg-slate-900">
        <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 px-4 py-3 shrink-0">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-900 dark:text-slate-100">
            <BookOpen className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
            <span>PDF Viewer</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close source panel"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200 cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 flex flex-col items-center justify-center p-8 text-center bg-slate-50/70 dark:bg-slate-950/50">
          <div className="h-11 w-11 rounded-xl bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 shadow-xs flex items-center justify-center text-indigo-600 dark:text-indigo-400">
            <BookOpen className="h-5 w-5" />
          </div>
          <h3 className="mt-4 text-sm font-semibold text-slate-900 dark:text-slate-100">
            No PDF selected
          </h3>
          <p className="mt-1.5 text-xs text-slate-500 dark:text-slate-400 max-w-xs leading-relaxed">
            Upload or select a PDF and click any <span className="font-mono font-medium text-indigo-600 dark:text-indigo-400">Page N</span> citation chip to inspect the highlighted source page.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col bg-white dark:bg-slate-900 overflow-hidden">
      {/* Header with title and Close button */}
      <div className="flex items-start justify-between gap-3 border-b border-slate-200 dark:border-slate-800 px-4 py-3.5 shrink-0">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-xs font-medium text-indigo-600 dark:text-indigo-400">
            <FileText className="h-3.5 w-3.5 shrink-0" />
            <span>
              {citation ? `Cited Source · Page ${citation.selectedPage}` : 'PDF Document'}
            </span>
          </div>
          <h3 className="mt-0.5 text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
            {effectiveDocTitle}
          </h3>
        </div>

        <button
          type="button"
          onClick={onClose}
          aria-label="Close PDF panel"
          title="Close PDF panel"
          className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200 cursor-pointer shrink-0"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Toolbar: Page counter + Zoom controls */}
      {hasViewerContent && (
        <div className="flex items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-950/60 px-3.5 py-2 shrink-0">
          {/* Page navigation & counter */}
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={visiblePage <= 1}
              onClick={() => handleJumpPage(visiblePage - 1)}
              aria-label="Previous page"
              title="Previous page"
              className="rounded-md p-1 text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800 disabled:opacity-40 cursor-pointer"
            >
              <ChevronUp className="h-4 w-4" />
            </button>
            <span className="px-1.5 font-mono text-xs font-medium text-slate-700 dark:text-slate-200 tabular-nums whitespace-nowrap">
              Page {visiblePage} / {numPages}
            </span>
            <button
              type="button"
              disabled={visiblePage >= numPages}
              onClick={() => handleJumpPage(visiblePage + 1)}
              aria-label="Next page"
              title="Next page"
              className="rounded-md p-1 text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800 disabled:opacity-40 cursor-pointer"
            >
              <ChevronDown className="h-4 w-4" />
            </button>
          </div>

          {/* Zoom controls */}
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={zoomMultiplier <= MIN_ZOOM}
              onClick={() =>
                setZoomMultiplier((z) => Math.max(MIN_ZOOM, Number((z - ZOOM_STEP).toFixed(2))))
              }
              aria-label="Zoom out"
              title="Zoom out"
              className="rounded-md p-1 text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800 disabled:opacity-40 cursor-pointer"
            >
              <ZoomOut className="h-4 w-4" />
            </button>
            <span className="min-w-[42px] text-center font-mono text-xs font-medium text-slate-700 dark:text-slate-200 tabular-nums">
              {zoomPercent}%
            </span>
            <button
              type="button"
              disabled={zoomMultiplier >= MAX_ZOOM}
              onClick={() =>
                setZoomMultiplier((z) => Math.min(MAX_ZOOM, Number((z + ZOOM_STEP).toFixed(2))))
              }
              aria-label="Zoom in"
              title="Zoom in"
              className="rounded-md p-1 text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800 disabled:opacity-40 cursor-pointer"
            >
              <ZoomIn className="h-4 w-4" />
            </button>
            {zoomMultiplier !== 1 && (
              <button
                type="button"
                onClick={() => setZoomMultiplier(1)}
                aria-label="Reset zoom"
                title="Fit to width"
                className="rounded-md p-1 text-slate-500 dark:text-slate-400 hover:bg-slate-200/70 dark:hover:bg-slate-800 cursor-pointer"
              >
                <RotateCcw className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>
      )}

      {/* Cited Page Switcher */}
      {citation && uniqueCitedPages.length > 0 && (
        <div className="px-4 py-2.5 border-b border-slate-100 dark:border-slate-800/80 bg-slate-50/50 dark:bg-slate-950/30 shrink-0">
          <div className="flex items-center justify-between gap-2 mb-1.5">
            <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
              Cited pages in this answer
            </span>
            <span className="inline-flex items-center gap-1 text-[11px] text-slate-600 dark:text-slate-300">
              <span className="inline-block h-2.5 w-2.5 rounded-xs bg-yellow-300 border border-yellow-500/60" />
              <span>Highlighted</span>
            </span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {uniqueCitedPages.map((page) => {
              const active = page === citation.selectedPage;
              return (
                <button
                  key={page}
                  type="button"
                  onClick={() => {
                    onSelectPage(page);
                    scrollToPage(page, 'smooth');
                  }}
                  className={`rounded-lg px-2.5 py-1 text-xs font-medium tabular-nums transition-colors cursor-pointer whitespace-nowrap ${
                    active
                      ? 'bg-indigo-600 text-white shadow-xs'
                      : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:border-indigo-300 dark:hover:border-indigo-600 hover:text-indigo-700 dark:hover:text-indigo-300'
                  }`}
                >
                  Page {page}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Main Scrollable PDF Viewport */}
      <div
        ref={setScrollRef}
        className="flex-1 overflow-auto bg-slate-100 dark:bg-slate-950 p-4 space-y-4"
      >
        {loadingPdf ? (
          <div className="h-full flex flex-col items-center justify-center py-16 text-xs text-slate-500 dark:text-slate-400 gap-2.5">
            <Loader2 className="h-5 w-5 animate-spin text-indigo-600 dark:text-indigo-400" />
            <span>Opening PDF document...</span>
          </div>
        ) : pdfError ? (
          <div className="rounded-xl border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 p-4 text-xs text-red-800 dark:text-red-200 flex items-start gap-2.5">
            <AlertCircle className="h-4 w-4 text-red-600 dark:text-red-400 mt-0.5 shrink-0" />
            <span>{pdfError}</span>
          </div>
        ) : pdfDoc ? (
          Array.from({ length: numPages }, (_, idx) => {
            const pageNum = idx + 1;
            const pageExcerpts = excerptsByPage.get(pageNum) ?? [];
            return (
              <PdfPageCanvas
                key={`${effectiveDocId}-p-${pageNum}`}
                pdfDoc={pdfDoc}
                pageNumber={pageNum}
                scale={effectiveScale}
                baseWidth={baseSize.width}
                baseHeight={baseSize.height}
                scrollRoot={scrollRoot}
                excerpts={pageExcerpts}
                highlightKey={highlightKey}
                isTargetPage={Boolean(citation && citation.selectedPage === pageNum)}
                onPageRef={registerPageRef}
              />
            );
          })
        ) : textPages && textPages.length > 0 ? (
          textPages.map((pg) => {
            const pageExcerpts = excerptsByPage.get(pg.pageNumber) ?? [];
            const fontPx = Math.round(13 * zoomMultiplier);
            return (
              <div
                key={`${effectiveDocId}-txt-${pg.pageNumber}`}
                ref={(el) => registerPageRef(pg.pageNumber, el)}
                data-page-number={pg.pageNumber}
                className="relative mx-auto rounded-lg bg-white dark:bg-slate-900 p-5 shadow-md ring-1 ring-slate-200 dark:ring-slate-700"
              >
                <div className="mb-3 flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-2">
                  <span className="font-mono text-[11px] font-semibold text-indigo-600 dark:text-indigo-400 tabular-nums">
                    Page {pg.pageNumber}
                  </span>
                </div>
                <div
                  style={{ fontSize: `${fontPx}px` }}
                  className="leading-relaxed text-slate-800 dark:text-slate-100 whitespace-pre-wrap break-words"
                >
                  {renderHighlightedTextBlock(pg.text, pageExcerpts)}
                </div>
              </div>
            );
          })
        ) : pdfMissing ? (
          <div className="space-y-4">
            {/* Re-link prompt for PDFs uploaded prior to local file caching */}
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 shadow-xs space-y-3">
              <input
                ref={localFileInputRef}
                type="file"
                accept=".pdf,application/pdf"
                className="sr-only"
                onChange={(e) => void handleAttachLocalPdf(e)}
              />
              <div className="text-xs font-medium text-slate-900 dark:text-slate-100">
                Attach PDF file to preview full pages
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                This document was indexed earlier without a cached browser copy. Select the PDF once to view and highlight its full pages here.
              </p>
              <button
                type="button"
                onClick={() => localFileInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white shadow-xs hover:bg-indigo-700 cursor-pointer"
              >
                <UploadCloud className="h-3.5 w-3.5" />
                <span>Load PDF file</span>
              </button>
            </div>

            {/* Fallback retrieved source excerpts with readable yellow highlight in light & dark mode */}
            {citation &&
              (excerptsByPage.get(citation.selectedPage) ?? []).map((excerpt, idx) => (
                <article
                  key={idx}
                  className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 shadow-xs space-y-2"
                >
                  <div className="font-mono text-xs font-semibold text-indigo-600 dark:text-indigo-400 tabular-nums">
                    Page {citation.selectedPage} · Source excerpt {idx + 1}
                  </div>
                  <p className="text-[13px] leading-relaxed whitespace-pre-wrap">
                    <mark className="rounded bg-yellow-300/85 dark:bg-yellow-300/90 px-1 py-0.5 text-slate-950">
                      {excerpt}
                    </mark>
                  </p>
                </article>
              ))}
          </div>
        ) : null}
      </div>

      {/* Footer quick follow-up action */}
      {onAskAboutPage && citation && (
        <div className="border-t border-slate-200 dark:border-slate-800 px-4 py-3 bg-white dark:bg-slate-900 shrink-0">
          <button
            type="button"
            onClick={() => onAskAboutPage(visiblePage)}
            className="w-full inline-flex items-center justify-center gap-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 shadow-xs hover:border-indigo-300 dark:hover:border-indigo-600 hover:text-indigo-700 dark:hover:text-indigo-300 transition-colors cursor-pointer"
          >
            <MessageSquarePlus className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />
            <span>Ask follow-up about Page {visiblePage}</span>
          </button>
        </div>
      )}
    </div>
  );
}
