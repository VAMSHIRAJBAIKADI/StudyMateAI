import fs from 'fs/promises';
import mammoth from 'mammoth';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { SupportedFileType } from './security.ts';

export interface PageText {
  pageNumber: number;
  text: string;
}

export interface PdfExtractionResult {
  totalPages: number;
  pages: PageText[];
}

export interface TextChunk {
  pageNumber: number;
  chunkIndex: number;
  content: string;
}

export const CHUNK_SIZE = 800;
export const CHUNK_OVERLAP = 100;
const LOGICAL_PAGE_CHARS = 2200;

function sanitizeExtractedText(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function splitPlainTextIntoPages(rawText: string): PdfExtractionResult {
  const normalizedRaw = rawText.replace(/\r\n/g, '\n');

  // Respect explicit form-feed page breaks if present
  if (normalizedRaw.includes('\f')) {
    const rawPages = normalizedRaw.split('\f');
    const pages: PageText[] = [];
    rawPages.forEach((segment, idx) => {
      const cleaned = sanitizeExtractedText(segment);
      if (cleaned.length > 0) {
        pages.push({ pageNumber: idx + 1, text: cleaned });
      }
    });
    return {
      totalPages: Math.max(1, rawPages.length),
      pages,
    };
  }

  const cleaned = sanitizeExtractedText(normalizedRaw);
  if (!cleaned) {
    return { totalPages: 1, pages: [] };
  }

  if (cleaned.length <= LOGICAL_PAGE_CHARS) {
    return {
      totalPages: 1,
      pages: [{ pageNumber: 1, text: cleaned }],
    };
  }

  const paragraphs = cleaned.split(/\n{2,}/);
  const pages: PageText[] = [];
  let currentParts: string[] = [];
  let currentLen = 0;

  const flushPage = () => {
    const joined = currentParts.join('\n\n').trim();
    if (joined) {
      pages.push({
        pageNumber: pages.length + 1,
        text: joined,
      });
    }
    currentParts = [];
    currentLen = 0;
  };

  for (const para of paragraphs) {
    const p = para.trim();
    if (!p) continue;

    if (p.length > LOGICAL_PAGE_CHARS) {
      if (currentParts.length > 0) flushPage();
      let offset = 0;
      while (offset < p.length) {
        let end = Math.min(offset + LOGICAL_PAGE_CHARS, p.length);
        if (end < p.length) {
          const spaceIdx = p.lastIndexOf(' ', end);
          if (spaceIdx > offset + Math.floor(LOGICAL_PAGE_CHARS * 0.6)) {
            end = spaceIdx;
          }
        }
        const slice = p.slice(offset, end).trim();
        if (slice) {
          pages.push({ pageNumber: pages.length + 1, text: slice });
        }
        offset = end;
      }
      continue;
    }

    if (currentLen > 0 && currentLen + p.length + 2 > LOGICAL_PAGE_CHARS) {
      flushPage();
    }
    currentParts.push(p);
    currentLen += p.length + 2;
  }

  if (currentParts.length > 0) {
    flushPage();
  }

  return {
    totalPages: Math.max(1, pages.length),
    pages,
  };
}

export async function extractPdfPagesWithStats(buffer: Buffer): Promise<PdfExtractionResult> {
  const uint8 = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const loadingTask = pdfjsLib.getDocument({
    data: uint8,
    useWorkerFetch: false,
    useSystemFonts: true,
    disableAutoFetch: true,
    verbosity: 0,
  });

  let pdfDoc: Awaited<typeof loadingTask.promise> | null = null;
  try {
    pdfDoc = await loadingTask.promise;
    const totalPages = pdfDoc.numPages;
    const pages: PageText[] = [];

    for (let pageNum = 1; pageNum <= totalPages; pageNum++) {
      const page = await pdfDoc.getPage(pageNum);
      try {
        const textContent = await page.getTextContent();
        const parts: string[] = [];

        for (const item of textContent.items) {
          if ('str' in item && typeof item.str === 'string') {
            parts.push(item.str);
            if ('hasEOL' in item && item.hasEOL) {
              parts.push('\n');
            } else {
              parts.push(' ');
            }
          }
        }

        const cleaned = sanitizeExtractedText(parts.join(''));
        if (cleaned.length > 0) {
          pages.push({
            pageNumber: pageNum,
            text: cleaned,
          });
        }
      } finally {
        page.cleanup();
      }
    }

    return { totalPages, pages };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.toLowerCase().includes('password')) {
      throw new Error('This PDF is password-protected and cannot be processed.');
    }
    if (
      message.toLowerCase().includes('invalid pdf') ||
      message.toLowerCase().includes('formaterror')
    ) {
      throw new Error('The uploaded file is corrupted or not a valid PDF document.');
    }
    throw err;
  } finally {
    if (pdfDoc) {
      await pdfDoc.cleanup().catch(() => undefined);
    }
    await loadingTask.destroy().catch(() => undefined);
  }
}

export async function extractDocxPagesWithStats(buffer: Buffer): Promise<PdfExtractionResult> {
  try {
    const result = await mammoth.extractRawText({ buffer });
    return splitPlainTextIntoPages(result.value || '');
  } catch {
    throw new Error('The uploaded file is corrupted or not a valid DOCX document.');
  }
}

export function extractTxtPagesWithStats(buffer: Buffer): PdfExtractionResult {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    return splitPlainTextIntoPages(text);
  } catch {
    throw new Error('The uploaded TXT file must be valid UTF-8 plain text.');
  }
}

export async function extractDocumentPagesWithStats(
  buffer: Buffer,
  fileType: SupportedFileType
): Promise<PdfExtractionResult> {
  if (fileType === 'pdf') return extractPdfPagesWithStats(buffer);
  if (fileType === 'docx') return extractDocxPagesWithStats(buffer);
  return extractTxtPagesWithStats(buffer);
}

export async function extractDocumentPagesFromFile(
  filePath: string,
  fileType: SupportedFileType
): Promise<PdfExtractionResult> {
  const buffer = await fs.readFile(filePath);
  return extractDocumentPagesWithStats(buffer, fileType);
}

export async function extractPdfPagesFromFile(filePath: string): Promise<PdfExtractionResult> {
  const buffer = await fs.readFile(filePath);
  return extractPdfPagesWithStats(buffer);
}

export async function extractPdfPages(buffer: Buffer): Promise<PageText[]> {
  const { pages } = await extractPdfPagesWithStats(buffer);
  return pages;
}

export function chunkPages(pages: PageText[]): TextChunk[] {
  const chunks: TextChunk[] = [];
  let globalIndex = 0;

  for (const page of pages) {
    const text = page.text.trim();
    if (!text) continue;

    if (text.length <= CHUNK_SIZE) {
      chunks.push({
        pageNumber: page.pageNumber,
        chunkIndex: globalIndex++,
        content: text,
      });
      continue;
    }

    let start = 0;
    while (start < text.length) {
      let end = Math.min(start + CHUNK_SIZE, text.length);

      if (end < text.length) {
        // Prefer breaking near a sentence or whitespace boundary
        const windowStart = Math.max(start + Math.floor(CHUNK_SIZE * 0.65), start);
        const slice = text.slice(windowStart, end);
        const lastPeriod = slice.lastIndexOf('. ');
        const lastNewline = slice.lastIndexOf('\n');
        const lastSpace = slice.lastIndexOf(' ');

        const breakOffset =
          lastPeriod !== -1
            ? windowStart + lastPeriod + 1
            : lastNewline !== -1
              ? windowStart + lastNewline
              : lastSpace !== -1
                ? windowStart + lastSpace
                : end;

        if (breakOffset > start + 200) {
          end = breakOffset;
        }
      }

      const chunkText = text.slice(start, end).trim();
      if (chunkText.length > 0) {
        chunks.push({
          pageNumber: page.pageNumber,
          chunkIndex: globalIndex++,
          content: chunkText,
        });
      }

      if (end >= text.length) break;
      const nextStart = Math.max(end - CHUNK_OVERLAP, start + 1);
      start = nextStart;
    }
  }

  return chunks;
}
