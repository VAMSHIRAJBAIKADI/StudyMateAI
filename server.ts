import 'dotenv/config';
import crypto from 'crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'fs';
import multer from 'multer';
import path from 'path';
import {
  clearSessionCookie,
  hashPassword,
  isFirebaseAuthConfigured,
  requireAuth,
  setSessionCookie,
  signSessionToken,
  verifyPassword,
  type AuthenticatedRequest,
} from './server/auth.ts';
import {
  DATA_DIR,
  db,
  type ChatMessageRow,
  type ChatSessionRow,
  type DocumentRow,
  type DocumentSummaryRow,
  type EvaluationRunRow,
  type QuizRow,
  type UserRow,
} from './server/db.ts';
import {
  ALLOWED_QUIZ_QUESTION_COUNTS,
  classifyGeminiError,
  embedQuery,
  embedTexts,
  generateDocumentSummary,
  generateFlashcardsFromContext,
  generateQuizFromContext,
  generateRagAnswerOnce,
  generateWeakAreaQuizFromContext,
  gradeEvaluationAnswer,
  ocrPdfBufferWithGemini,
  ocrPdfPageImageWithGemini,
  QuizGenerationError,
  rerankChunksWithGemini,
  rewriteFollowUpQuery,
  streamDocumentAnswer,
  type AllowedQuizQuestionCount,
  type GeneratedQuizQuestion,
  type MissedQuizTopic,
} from './server/gemini.ts';
import {
  CHUNK_OVERLAP,
  CHUNK_SIZE,
  chunkPages,
  extractDocumentPagesWithStats,
  type PdfExtractionResult,
} from './server/pdf.ts';
import {
  checkRateLimit,
  detectSupportedFileType,
  getUserUsageSummary,
  isSafeId,
  MAX_UPLOAD_BYTES,
  recordUsageEvent,
  sanitizeFilename,
  sanitizeSingleLine,
  sanitizeTextInput,
  type SupportedFileType,
  validateUploadedFileBuffer,
} from './server/security.ts';
import {
  deleteDocumentVectors,
  getDocumentChunkCountForUser,
  getDocumentChunksByPagesForUser,
  getDocumentChunksForUser,
  isSupabaseConfigured,
  queryHybridTopChunks,
  queryHybridTopChunksAcrossAllDocuments,
  saveDocumentWithVectors,
  SupabaseVectorError,
} from './server/vectorStore.ts';

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const MAX_CHUNK_BYTES = 6 * 1024 * 1024; // 6 MB per chunk request (safe under proxy limits)
const UPLOAD_TEMP_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_TEMP_DIR, { recursive: true });

app.set('trust proxy', 1);

function normalizeOrigin(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    try {
      return new URL(trimmed).origin;
    } catch {
      return null;
    }
  }
  return `https://${trimmed}`;
}

function getConfiguredCorsOrigins(): Set<string> {
  const origins = new Set<string>();
  const rawList = [
    process.env.CORS_ORIGINS || '',
    process.env.FRONTEND_URL || '',
    process.env.APP_URL || '',
    process.env.VERCEL_URL || '',
    process.env.VERCEL_PROJECT_PRODUCTION_URL || '',
  ]
    .join(',')
    .split(',');

  for (const entry of rawList) {
    const normalized = normalizeOrigin(entry);
    if (normalized) origins.add(normalized);
  }
  return origins;
}

function isAllowedCorsOrigin(origin: string, req: Request): boolean {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }

  // Always allow same-host origin
  const rawHost = (req.headers['x-forwarded-host'] || req.headers.host) as string | undefined;
  const host = rawHost ? rawHost.split(',')[0].trim().toLowerCase() : undefined;
  if (host && parsed.host.toLowerCase() === host) {
    return true;
  }

  // Allow localhost in local non-production runs
  if (
    process.env.NODE_ENV !== 'production' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
  ) {
    return true;
  }

  const configured = getConfiguredCorsOrigins();
  if (configured.has(parsed.origin)) {
    return true;
  }

  // Optional Vercel preview subdomain allowance when explicitly enabled by deployer
  if (
    process.env.ALLOW_VERCEL_PREVIEWS === 'true' &&
    parsed.protocol === 'https:' &&
    parsed.hostname.endsWith('.vercel.app')
  ) {
    return true;
  }

  return false;
}

app.use((req: Request, res: Response, next: NextFunction) => {
  const origin = req.headers.origin;
  if (origin && isAllowedCorsOrigin(origin, req)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Authorization, Content-Type, X-Requested-With, X-Upload-Id, X-Chunk-Offset'
    );
    res.setHeader('Access-Control-Expose-Headers', 'Retry-After');
  }

  if (req.method === 'OPTIONS') {
    if (origin && !isAllowedCorsOrigin(origin, req)) {
      res.status(403).json({ error: 'Origin not allowed by CORS.' });
      return;
    }
    res.status(204).end();
    return;
  }

  next();
});

app.use(express.json({ limit: '10mb' }));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES },
  fileFilter: (_req, file, cb) => {
    const cleanName = sanitizeFilename(file.originalname, '');
    const detected = detectSupportedFileType(cleanName, file.mimetype);
    if (detected) {
      cb(null, true);
    } else {
      cb(new Error('Only PDF, DOCX, and TXT files up to 50 MB are supported.'));
    }
  },
});

function formatErrorMessage(err: unknown): string {
  if (err instanceof QuizGenerationError || err instanceof SupabaseVectorError) {
    return err.message;
  }
  if (err instanceof Error) {
    if (err.message.includes('API_KEY_INVALID') || err.message.includes('PERMISSION_DENIED')) {
      return 'Gemini API key error. Please check your GEMINI_API_KEY in Settings > Secrets.';
    }
    if (err.message.includes('RESOURCE_EXHAUSTED')) {
      return 'Gemini API rate limit reached. Please wait a moment and try again.';
    }
    if (err.message.includes('timed out') || err.message.includes('AbortError')) {
      return 'The AI service took too long to respond. Please try again.';
    }
    if (err.message.includes('503') || err.message.includes('UNAVAILABLE')) {
      return 'The AI model is temporarily experiencing high demand. Please retry in a few seconds.';
    }
    return err.message;
  }
  return 'An unexpected server error occurred.';
}

// ---------- Auth Routes ----------

app.post('/api/auth/signup', (req: Request, res: Response) => {
  try {
    const name = sanitizeSingleLine(req.body?.name, 80);
    const email = sanitizeSingleLine(req.body?.email, 254).toLowerCase();
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (name.length < 2 || name.length > 80) {
      res.status(400).json({ error: 'Name must be between 2 and 80 characters.' });
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({ error: 'Please enter a valid email address.' });
      return;
    }
    if (password.length < 8 || password.length > 128) {
      res.status(400).json({ error: 'Password must be at least 8 characters.' });
      return;
    }

    const existing = db
      .prepare('SELECT id FROM users WHERE email = ?')
      .get(email) as { id: string } | undefined;

    if (existing) {
      res.status(409).json({ error: 'An account with this email already exists.' });
      return;
    }

    const userId = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const passwordHash = hashPassword(password);

    db.prepare(
      'INSERT INTO users (id, name, email, password_hash, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run(userId, name, email, passwordHash, createdAt);

    const user = { id: userId, name, email };
    const token = signSessionToken(user);
    setSessionCookie(req, res, token);

    res.status(201).json({ user, token });
  } catch (err) {
    console.error('Signup error:', err);
    res.status(500).json({ error: 'Failed to create account.' });
  }
});

app.post('/api/auth/login', (req: Request, res: Response) => {
  try {
    const email = sanitizeSingleLine(req.body?.email, 254).toLowerCase();
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!email || !password) {
      res.status(400).json({ error: 'Email and password are required.' });
      return;
    }

    const userRow = db
      .prepare('SELECT id, name, email, password_hash FROM users WHERE email = ?')
      .get(email) as UserRow | undefined;

    if (!userRow || !verifyPassword(password, userRow.password_hash)) {
      res.status(401).json({ error: 'Invalid email or password.' });
      return;
    }

    const user = { id: userRow.id, name: userRow.name, email: userRow.email };
    const token = signSessionToken(user);
    setSessionCookie(req, res, token);

    res.json({ user, token });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Failed to log in.' });
  }
});

app.post('/api/auth/logout', (req: Request, res: Response) => {
  clearSessionCookie(req, res);
  res.json({ ok: true });
});

app.get('/api/health', (_req: Request, res: Response) => {
  res.json({
    ok: true,
    status: 'healthy',
    maxUploadBytes: MAX_UPLOAD_BYTES,
    maxUploadMb: Math.round(MAX_UPLOAD_BYTES / (1024 * 1024)),
    firebaseAuthConfigured: isFirebaseAuthConfigured(),
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
    supabaseVectorConfigured: isSupabaseConfigured(),
    persistentDataDirConfigured: Boolean(process.env.DATA_DIR?.trim()),
    timestamp: new Date().toISOString(),
  });
});

app.get('/api/auth/me', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  res.json({ user: req.user });
});

app.get('/api/usage', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  res.json(getUserUsageSummary(req.user!.id));
});

// ---------- Document Routes ----------

app.get('/api/documents', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const docs = db
    .prepare(
      `SELECT id, user_id, title, filename, file_type, file_size, page_count, chunk_count, created_at
       FROM documents
       WHERE user_id = ?
       ORDER BY created_at DESC`
    )
    .all(req.user!.id) as DocumentRow[];

  res.json({ documents: docs });
});

interface UploadSession {
  id: string;
  userId: string;
  filename: string;
  fileType: SupportedFileType;
  title: string;
  expectedSize: number;
  receivedBytes: number;
  tempPath: string;
  createdAt: number;
}

const uploadSessions = new Map<string, UploadSession>();

function cleanupExpiredUploadSessions(): void {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const [id, session] of uploadSessions.entries()) {
    if (session.createdAt < cutoff) {
      uploadSessions.delete(id);
      fs.promises.unlink(session.tempPath).catch(() => undefined);
    }
  }
}

function sampleChunksEvenly(
  allChunks: Array<{ page_number: number; content: string }>,
  maxSample: number
): Array<{ pageNumber: number; content: string }> {
  if (allChunks.length <= maxSample) {
    return allChunks.map((c) => ({ pageNumber: c.page_number, content: c.content }));
  }
  const sampled: Array<{ pageNumber: number; content: string }> = [];
  const step = (allChunks.length - 1) / (maxSample - 1);
  for (let i = 0; i < maxSample; i++) {
    const idx = Math.round(i * step);
    const c = allChunks[idx];
    if (c) sampled.push({ pageNumber: c.page_number, content: c.content });
  }
  return sampled;
}

async function processExtractionAndSave(params: {
  userId: string;
  filename: string;
  fileType: SupportedFileType;
  title?: string;
  fileSize: number;
  extraction: PdfExtractionResult;
}): Promise<DocumentRow> {
  const { totalPages, pages } = params.extraction;
  console.info(
    `[Document] Extracted ${pages.length}/${totalPages} non-empty pages from ${params.fileType.toUpperCase()} (${params.fileSize} bytes).`
  );

  if (pages.length === 0) {
    throw Object.assign(
      new Error(
        params.fileType === 'pdf'
          ? 'No readable text was found in this PDF. Please upload a text-based PDF rather than a scanned image.'
          : 'No readable text was found in the uploaded document.'
      ),
      { statusCode: 400 }
    );
  }

  const chunks = chunkPages(pages);
  console.info(
    `[Document] Created ${chunks.length} valid chunks (targetSize=${CHUNK_SIZE}, overlap=${CHUNK_OVERLAP}).`
  );

  if (chunks.length === 0) {
    throw Object.assign(new Error('Could not extract readable text chunks from this document.'), {
      statusCode: 400,
    });
  }

  const embeddings = await embedTexts(chunks.map((c) => c.content));
  if (embeddings.length !== chunks.length) {
    throw new Error(
      `Chunk-to-vector mismatch: ${chunks.length} chunks submitted, ${embeddings.length} vectors returned.`
    );
  }

  const documentId = crypto.randomUUID();
  const rawName = sanitizeFilename(params.filename, `document.${params.fileType}`);
  const cleanTitle = sanitizeSingleLine(params.title, 120);
  const customTitle =
    cleanTitle.length > 0
      ? cleanTitle
      : rawName.replace(/\.(pdf|docx|txt)$/i, '') || 'Untitled Document';

  const createdAt = new Date().toISOString();

  await saveDocumentWithVectors(
    {
      id: documentId,
      userId: params.userId,
      title: customTitle,
      filename: rawName,
      fileType: params.fileType,
      fileSize: params.fileSize,
      pageCount: pages.length,
      chunkCount: chunks.length,
      createdAt,
    },
    chunks.map((chunk, idx) => ({
      userId: params.userId,
      documentId,
      pageNumber: chunk.pageNumber,
      chunkIndex: chunk.chunkIndex,
      content: chunk.content,
      embedding: embeddings[idx],
    }))
  );

  return db
    .prepare(
      `SELECT id, user_id, title, filename, file_type, file_size, page_count, chunk_count, created_at
       FROM documents WHERE id = ?`
    )
    .get(documentId) as DocumentRow;
}

app.post('/api/documents/upload/init', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    cleanupExpiredUploadSessions();
    const userId = req.user!.id;
    const rateStatus = checkRateLimit(userId, 'upload');
    if (!rateStatus.allowed) {
      res.setHeader('Retry-After', String(rateStatus.retryAfterSeconds));
      res.status(429).json({
        error: rateStatus.message,
        usage: getUserUsageSummary(userId),
      });
      return;
    }

    const filename = sanitizeFilename(req.body?.filename, '');
    const mimeType = sanitizeSingleLine(req.body?.mimeType, 160).toLowerCase();
    const fileSize = Number(req.body?.fileSize);
    const title = sanitizeSingleLine(req.body?.title, 120);

    if (!filename) {
      res.status(400).json({ error: 'Filename is required.' });
      return;
    }

    const fileType = detectSupportedFileType(filename, mimeType);
    if (!fileType) {
      res.status(400).json({ error: 'Only PDF, DOCX, and TXT files up to 50 MB are supported.' });
      return;
    }

    if (!Number.isFinite(fileSize) || fileSize <= 0) {
      res.status(400).json({ error: 'Invalid file size.' });
      return;
    }

    if (fileSize > MAX_UPLOAD_BYTES) {
      res.status(413).json({ error: 'Maximum file size allowed is 50 MB.' });
      return;
    }

    const uploadId = crypto.randomUUID();
    const tempPath = path.join(UPLOAD_TEMP_DIR, `${uploadId}.${fileType}`);
    await fs.promises.writeFile(tempPath, Buffer.alloc(0));

    uploadSessions.set(uploadId, {
      id: uploadId,
      userId,
      filename,
      fileType,
      title,
      expectedSize: fileSize,
      receivedBytes: 0,
      tempPath,
      createdAt: Date.now(),
    });

    res.status(201).json({ uploadId, maxBytes: MAX_UPLOAD_BYTES, fileType });
  } catch (err) {
    console.error('[Upload/Init] Failed:', err);
    res.status(500).json({ error: 'Failed to initialize upload session.' });
  }
});

app.post(
  '/api/documents/upload/chunk',
  requireAuth,
  express.raw({ type: 'application/octet-stream', limit: MAX_CHUNK_BYTES }),
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const uploadId = sanitizeSingleLine(req.headers['x-upload-id'], 128);
      const offset = Number(req.headers['x-chunk-offset']);
      const session = isSafeId(uploadId) ? uploadSessions.get(uploadId) : undefined;

      if (!session || session.userId !== req.user!.id) {
        res.status(404).json({ error: 'Upload session not found.' });
        return;
      }

      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        res.status(400).json({ error: 'Empty upload chunk.' });
        return;
      }

      if (!Number.isInteger(offset) || offset < 0) {
        res.status(400).json({ error: 'Invalid chunk offset.' });
        return;
      }

      if (offset !== session.receivedBytes) {
        res.status(409).json({
          error: `Unexpected chunk offset (expected ${session.receivedBytes}, received ${offset}).`,
        });
        return;
      }

      const nextBytes = session.receivedBytes + req.body.length;
      if (nextBytes > MAX_UPLOAD_BYTES || nextBytes > session.expectedSize) {
        uploadSessions.delete(uploadId);
        await fs.promises.unlink(session.tempPath).catch(() => undefined);
        res.status(413).json({ error: 'Maximum file size allowed is 50 MB.' });
        return;
      }

      if (offset === 0) {
        if (session.fileType === 'pdf') {
          const magic = req.body.subarray(0, 5).toString('ascii');
          if (magic !== '%PDF-') {
            uploadSessions.delete(uploadId);
            await fs.promises.unlink(session.tempPath).catch(() => undefined);
            res.status(400).json({ error: 'Uploaded file does not appear to be a valid PDF.' });
            return;
          }
        } else if (session.fileType === 'docx') {
          const isZip =
            req.body.length >= 4 &&
            req.body[0] === 0x50 &&
            req.body[1] === 0x4b &&
            (req.body[2] === 0x03 || req.body[2] === 0x05 || req.body[2] === 0x07);
          if (!isZip) {
            uploadSessions.delete(uploadId);
            await fs.promises.unlink(session.tempPath).catch(() => undefined);
            res.status(400).json({ error: 'Uploaded file does not appear to be a valid DOCX document.' });
            return;
          }
        } else if (req.body.includes(0)) {
          uploadSessions.delete(uploadId);
          await fs.promises.unlink(session.tempPath).catch(() => undefined);
          res.status(400).json({ error: 'Uploaded TXT file appears to contain binary data.' });
          return;
        }
      }

      await fs.promises.appendFile(session.tempPath, req.body);
      session.receivedBytes = nextBytes;
      res.json({ receivedBytes: session.receivedBytes });
    } catch (err) {
      console.error('[Upload/Chunk] Failed:', err);
      res.status(500).json({ error: 'Failed to store upload chunk.' });
    }
  }
);

app.post('/api/documents/ocr-page', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const rateStatus = checkRateLimit(userId, 'upload');
    if (!rateStatus.allowed) {
      res.setHeader('Retry-After', String(rateStatus.retryAfterSeconds));
      res.status(429).json({
        error: rateStatus.message,
        usage: getUserUsageSummary(userId),
      });
      return;
    }

    const pageNumber = Number(req.body?.pageNumber);
    const totalPages = Number(req.body?.totalPages);
    const mimeTypeRaw = sanitizeSingleLine(req.body?.mimeType, 40).toLowerCase();
    const imageBase64 = typeof req.body?.imageBase64 === 'string' ? req.body.imageBase64 : '';

    if (!Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > 500) {
      res.status(400).json({ error: 'Invalid OCR page number.' });
      return;
    }
    if (!Number.isInteger(totalPages) || totalPages < pageNumber || totalPages > 500) {
      res.status(400).json({ error: 'Invalid OCR total page count.' });
      return;
    }
    if (
      mimeTypeRaw !== 'image/jpeg' &&
      mimeTypeRaw !== 'image/png' &&
      mimeTypeRaw !== 'image/webp'
    ) {
      res.status(400).json({ error: 'Unsupported image format for OCR.' });
      return;
    }
    if (!imageBase64 || imageBase64.length > 8 * 1024 * 1024) {
      res.status(400).json({ error: 'OCR page image payload is missing or too large.' });
      return;
    }

    const result = await ocrPdfPageImageWithGemini({
      imageBase64,
      mimeType: mimeTypeRaw,
      pageNumber,
      totalPages,
    });
    const cleanText = sanitizeTextInput(result.text, 40_000, true);
    res.json({ pageNumber, text: cleanText });
  } catch (err) {
    const msg = formatErrorMessage(err);
    console.error('[Upload/OCR] Page OCR failed:', msg);
    const status = msg.includes('429') || msg.includes('rate limit') ? 429 : 502;
    res.status(status).json({ error: msg });
  }
});

app.post('/api/documents/upload/complete', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user!.id;
  const uploadId = sanitizeSingleLine(req.body?.uploadId, 128);
  const session = isSafeId(uploadId) ? uploadSessions.get(uploadId) : undefined;

  if (!session || session.userId !== userId) {
    res.status(404).json({ error: 'Upload session not found.' });
    return;
  }

  uploadSessions.delete(uploadId);

  try {
    const rateStatus = checkRateLimit(userId, 'upload');
    if (!rateStatus.allowed) {
      res.setHeader('Retry-After', String(rateStatus.retryAfterSeconds));
      res.status(429).json({
        error: rateStatus.message,
        usage: getUserUsageSummary(userId),
      });
      return;
    }

    if (session.receivedBytes !== session.expectedSize) {
      res.status(400).json({ error: 'Upload is incomplete. Please retry.' });
      return;
    }

    if (session.expectedSize > MAX_UPLOAD_BYTES) {
      res.status(413).json({ error: 'Maximum file size allowed is 50 MB.' });
      return;
    }

    const buffer = await fs.promises.readFile(session.tempPath);
    const bufferCheck = validateUploadedFileBuffer(buffer, session.fileType);
    if (!bufferCheck.valid) {
      res.status(400).json({ error: bufferCheck.error || 'Invalid uploaded file.' });
      return;
    }

    let extraction = await extractDocumentPagesWithStats(buffer, session.fileType);

    const incomingOcrPages = Array.isArray(req.body?.ocrPages) ? req.body.ocrPages : [];
    const cleanOcrPages = incomingOcrPages
      .filter(
        (p: unknown): p is { pageNumber: number; text: string } =>
          typeof p === 'object' &&
          p !== null &&
          typeof (p as { pageNumber?: unknown }).pageNumber === 'number' &&
          Number.isInteger((p as { pageNumber: number }).pageNumber) &&
          (p as { pageNumber: number }).pageNumber >= 1 &&
          typeof (p as { text?: unknown }).text === 'string'
      )
      .map((p: { pageNumber: number; text: string }) => ({
        pageNumber: p.pageNumber,
        text: sanitizeTextInput(p.text, 40_000, true),
      }))
      .filter((p: { pageNumber: number; text: string }) => p.text.length > 0);

    if (session.fileType === 'pdf' && extraction.pages.length === 0) {
      if (cleanOcrPages.length > 0) {
        extraction = {
          totalPages: Math.max(
            extraction.totalPages,
            ...cleanOcrPages.map((p: { pageNumber: number }) => p.pageNumber)
          ),
          pages: cleanOcrPages,
        };
      } else {
        const fallbackOcrPages = await ocrPdfBufferWithGemini(buffer);
        if (fallbackOcrPages.length > 0) {
          extraction = {
            totalPages: Math.max(extraction.totalPages, ...fallbackOcrPages.map((p) => p.pageNumber)),
            pages: fallbackOcrPages,
          };
        }
      }
    }

    const createdDoc = await processExtractionAndSave({
      userId,
      filename: session.filename,
      fileType: session.fileType,
      title: session.title,
      fileSize: session.expectedSize,
      extraction,
    });

    recordUsageEvent(userId, 'upload');
    res.status(201).json({
      document: createdDoc,
      usage: getUserUsageSummary(userId),
    });
  } catch (err) {
    const msg = formatErrorMessage(err);
    console.error('[Upload/Complete] Pipeline failed:', msg);
    const statusCode =
      typeof err === 'object' &&
      err !== null &&
      'statusCode' in err &&
      typeof (err as { statusCode?: unknown }).statusCode === 'number'
        ? (err as { statusCode: number }).statusCode
        : msg.includes('429') ||
            msg.toLowerCase().includes('rate limit') ||
            msg.toLowerCase().includes('quota')
          ? 429
          : msg.includes('password-protected') ||
              msg.includes('corrupted') ||
              msg.includes('not a valid') ||
              msg.includes('valid UTF-8')
            ? 400
            : 500;
    res.status(statusCode).json({ error: msg });
  } finally {
    await fs.promises.unlink(session.tempPath).catch(() => undefined);
  }
});

app.post(
  '/api/documents/upload',
  requireAuth,
  (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const userId = req.user!.id;
    const rateStatus = checkRateLimit(userId, 'upload');
    if (!rateStatus.allowed) {
      res.setHeader('Retry-After', String(rateStatus.retryAfterSeconds));
      res.status(429).json({
        error: rateStatus.message,
        usage: getUserUsageSummary(userId),
      });
      return;
    }
    upload.single('file')(req, res, (err) => {
      if (err) {
        if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
          res.status(413).json({ error: 'Maximum file size allowed is 50 MB.' });
          return;
        }
        res.status(400).json({ error: err.message || 'File upload failed.' });
        return;
      }
      next();
    });
  },
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const userId = req.user!.id;
      const file = req.file;
      if (!file) {
        res.status(400).json({ error: 'Please select a PDF, DOCX, or TXT file to upload.' });
        return;
      }

      if (file.size > MAX_UPLOAD_BYTES) {
        res.status(413).json({ error: 'Maximum file size allowed is 50 MB.' });
        return;
      }

      const cleanFilename = sanitizeFilename(file.originalname, '');
      const fileType = detectSupportedFileType(cleanFilename, file.mimetype);
      if (!fileType) {
        res.status(400).json({ error: 'Only PDF, DOCX, and TXT files up to 50 MB are supported.' });
        return;
      }

      const bufferCheck = validateUploadedFileBuffer(file.buffer, fileType);
      if (!bufferCheck.valid) {
        res.status(400).json({ error: bufferCheck.error || 'Invalid uploaded file.' });
        return;
      }

      let extraction = await extractDocumentPagesWithStats(file.buffer, fileType);
      if (fileType === 'pdf' && extraction.pages.length === 0) {
        const ocrPages = await ocrPdfBufferWithGemini(file.buffer);
        if (ocrPages.length > 0) {
          extraction = {
            totalPages: Math.max(extraction.totalPages, ...ocrPages.map((p) => p.pageNumber)),
            pages: ocrPages,
          };
        }
      }
      // Release raw upload buffer reference prior to embedding and DB persistence
      file.buffer = Buffer.alloc(0);

      const createdDoc = await processExtractionAndSave({
        userId,
        filename: cleanFilename,
        fileType,
        title: typeof req.body?.title === 'string' ? req.body.title : undefined,
        fileSize: file.size,
        extraction,
      });

      recordUsageEvent(userId, 'upload');
      res.status(201).json({
        document: createdDoc,
        usage: getUserUsageSummary(userId),
      });
    } catch (err) {
      const msg = formatErrorMessage(err);
      console.error('[Upload/Index] Pipeline failed:', msg);
      const statusCode =
        typeof err === 'object' &&
        err !== null &&
        'statusCode' in err &&
        typeof (err as { statusCode?: unknown }).statusCode === 'number'
          ? (err as { statusCode: number }).statusCode
          : msg.includes('429') ||
              msg.toLowerCase().includes('rate limit') ||
              msg.toLowerCase().includes('quota')
            ? 429
            : msg.includes('password-protected') ||
                msg.includes('corrupted') ||
                msg.includes('not a valid') ||
                msg.includes('valid UTF-8')
              ? 400
              : 500;
      res.status(statusCode).json({ error: msg });
    }
  }
);

app.get('/api/documents/:id/pages', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const docId = String(req.params.id);
    if (!isSafeId(docId)) {
      res.status(400).json({ error: 'Invalid document identifier.' });
      return;
    }

    const doc = db
      .prepare('SELECT id, title, file_type, page_count FROM documents WHERE id = ? AND user_id = ?')
      .get(docId, req.user!.id) as
      | { id: string; title: string; file_type: string; page_count: number }
      | undefined;

    if (!doc) {
      res.status(404).json({ error: 'Document not found.' });
      return;
    }

    const rows = await getDocumentChunksForUser(req.user!.id, docId);

    const pageMap = new Map<number, string[]>();
    for (const row of rows) {
      const list = pageMap.get(row.page_number) ?? [];
      list.push(row.content);
      pageMap.set(row.page_number, list);
    }

    const pages = Array.from(pageMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([pageNumber, chunks]) => ({
        pageNumber,
        text: chunks.join('\n\n'),
      }));

    res.json({ document: doc, pages });
  } catch (err) {
    const status = err instanceof SupabaseVectorError ? err.statusCode : 500;
    console.error('Document pages lookup error:', err);
    res.status(status).json({ error: formatErrorMessage(err) });
  }
});

app.delete('/api/documents/:id', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const docId = String(req.params.id);
    if (!isSafeId(docId)) {
      res.status(400).json({ error: 'Invalid document identifier.' });
      return;
    }

    const existing = db
      .prepare('SELECT id FROM documents WHERE id = ? AND user_id = ?')
      .get(docId, req.user!.id) as { id: string } | undefined;

    if (!existing) {
      res.status(404).json({ error: 'Document not found.' });
      return;
    }

    await deleteDocumentVectors(req.user!.id, docId);
    db.prepare('DELETE FROM documents WHERE id = ? AND user_id = ?').run(docId, req.user!.id);

    res.json({ ok: true });
  } catch (err) {
    const status = err instanceof SupabaseVectorError ? err.statusCode : 500;
    console.error('Delete document error:', err);
    res.status(status).json({
      error: err instanceof SupabaseVectorError ? err.message : 'Failed to delete document.',
    });
  }
});

// ---------- Document Summary & Flashcard Generation Routes ----------

app.get('/api/documents/:id/summary', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const docId = String(req.params.id);
  if (!isSafeId(docId)) {
    res.status(400).json({ error: 'Invalid document identifier.' });
    return;
  }

  const doc = db
    .prepare('SELECT id, title FROM documents WHERE id = ? AND user_id = ?')
    .get(docId, req.user!.id) as { id: string; title: string } | undefined;

  if (!doc) {
    res.status(404).json({ error: 'Document not found.' });
    return;
  }

  const row = db
    .prepare(
      `SELECT document_id, user_id, document_title, summary, key_points_json, created_at, updated_at
       FROM document_summaries
       WHERE user_id = ? AND document_id = ?`
    )
    .get(req.user!.id, docId) as DocumentSummaryRow | undefined;

  if (!row) {
    res.json({ summary: null });
    return;
  }

  res.json({
    summary: {
      documentId: row.document_id,
      documentTitle: row.document_title,
      summary: row.summary,
      keyPoints: JSON.parse(row.key_points_json) as string[],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    },
  });
});

app.post('/api/documents/:id/summary', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const docId = String(req.params.id);
    if (!isSafeId(docId)) {
      res.status(400).json({ error: 'Invalid document identifier.' });
      return;
    }

    const userId = req.user!.id;
    const doc = db
      .prepare('SELECT id, title FROM documents WHERE id = ? AND user_id = ?')
      .get(docId, userId) as { id: string; title: string } | undefined;

    if (!doc) {
      res.status(404).json({ error: 'Document not found.' });
      return;
    }

    const allChunks = await getDocumentChunksForUser(userId, docId);

    if (allChunks.length === 0) {
      res.status(400).json({ error: 'Document has no indexed text chunks to summarize.' });
      return;
    }

    const sampled = sampleChunksEvenly(allChunks, 24);
    const generated = await generateDocumentSummary({
      documentTitle: doc.title,
      contextChunks: sampled,
    });

    const now = new Date().toISOString();
    const existing = db
      .prepare('SELECT created_at FROM document_summaries WHERE user_id = ? AND document_id = ?')
      .get(userId, docId) as { created_at: string } | undefined;

    const createdAt = existing?.created_at ?? now;

    db.prepare(
      `INSERT INTO document_summaries (document_id, user_id, document_title, summary, key_points_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, document_id) DO UPDATE SET
         document_title = excluded.document_title,
         summary = excluded.summary,
         key_points_json = excluded.key_points_json,
         updated_at = excluded.updated_at`
    ).run(docId, userId, doc.title, generated.summary, JSON.stringify(generated.keyPoints), createdAt, now);

    res.json({
      summary: {
        documentId: docId,
        documentTitle: doc.title,
        summary: generated.summary,
        keyPoints: generated.keyPoints,
        createdAt,
        updatedAt: now,
      },
    });
  } catch (err) {
    const msg = formatErrorMessage(err);
    console.error('[Summary] Generation failed:', msg);
    const status =
      err instanceof SupabaseVectorError
        ? err.statusCode
        : msg.includes('429') || msg.includes('rate limit')
          ? 429
          : 500;
    res.status(status).json({ error: msg });
  }
});

app.post('/api/flashcards/generate', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const documentId = sanitizeSingleLine(req.body?.documentId, 128);
    const requestedCount = Number(req.body?.count);
    const count =
      Number.isInteger(requestedCount) && requestedCount >= 5 && requestedCount <= 15
        ? requestedCount
        : 10;

    if (!documentId || !isSafeId(documentId)) {
      res.status(400).json({ error: 'Please select a valid document before generating flashcards.' });
      return;
    }

    const doc = db
      .prepare('SELECT id, title FROM documents WHERE id = ? AND user_id = ?')
      .get(documentId, userId) as { id: string; title: string } | undefined;

    if (!doc) {
      res.status(404).json({ error: 'Selected document not found.' });
      return;
    }

    const allChunks = await getDocumentChunksForUser(userId, documentId);

    if (allChunks.length === 0) {
      res.status(400).json({ error: 'Document has no indexed text chunks.' });
      return;
    }

    const sampled = sampleChunksEvenly(allChunks, 20);
    const cards = await generateFlashcardsFromContext({
      documentTitle: doc.title,
      contextChunks: sampled,
      count,
    });

    res.json({
      documentId: doc.id,
      documentTitle: doc.title,
      cards,
    });
  } catch (err) {
    const msg = formatErrorMessage(err);
    console.error('[Flashcards] Generation failed:', msg);
    const status =
      err instanceof SupabaseVectorError
        ? err.statusCode
        : msg.includes('429') || msg.includes('rate limit')
          ? 429
          : 500;
    res.status(status).json({ error: msg });
  }
});

// ---------- Chat Routes ----------

app.get('/api/chats', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const sessions = db
    .prepare(
      `SELECT cs.id, cs.user_id,
              COALESCE(cs.document_id, 'all_documents') AS document_id,
              cs.search_all, cs.title, cs.created_at, cs.updated_at,
              COALESCE(d.title, 'All Documents') AS document_title,
              (SELECT COUNT(*) FROM chat_messages cm WHERE cm.session_id = cs.id) AS message_count
       FROM chat_sessions cs
       LEFT JOIN documents d ON d.id = cs.document_id
       WHERE cs.user_id = ?
       ORDER BY cs.updated_at DESC`
    )
    .all(req.user!.id);

  res.json({ chats: sessions });
});

app.get('/api/chats/:sessionId', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const sessionId = String(req.params.sessionId);
  if (!isSafeId(sessionId)) {
    res.status(400).json({ error: 'Invalid chat session identifier.' });
    return;
  }

  const session = db
    .prepare(
      `SELECT cs.id, cs.user_id,
              COALESCE(cs.document_id, 'all_documents') AS document_id,
              cs.search_all, cs.title, cs.created_at, cs.updated_at,
              COALESCE(d.title, 'All Documents') AS document_title
       FROM chat_sessions cs
       LEFT JOIN documents d ON d.id = cs.document_id
       WHERE cs.id = ? AND cs.user_id = ?`
    )
    .get(sessionId, req.user!.id) as (ChatSessionRow & { document_title: string }) | undefined;

  if (!session) {
    res.status(404).json({ error: 'Chat session not found.' });
    return;
  }

  const messages = db
    .prepare(
      `SELECT id, session_id, user_id, role, content, sources_json, created_at
       FROM chat_messages
       WHERE session_id = ? AND user_id = ?
       ORDER BY created_at ASC`
    )
    .all(sessionId, req.user!.id) as ChatMessageRow[];

  res.json({
    session,
    messages: messages.map((m) => ({
      id: m.id,
      role: m.role,
      content: m.content,
      sources: m.sources_json ? JSON.parse(m.sources_json) : [],
      created_at: m.created_at,
    })),
  });
});

app.delete('/api/chats/:sessionId', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const sessionId = String(req.params.sessionId);
  if (!isSafeId(sessionId)) {
    res.status(400).json({ error: 'Invalid chat session identifier.' });
    return;
  }

  const result = db
    .prepare('DELETE FROM chat_sessions WHERE id = ? AND user_id = ?')
    .run(sessionId, req.user!.id);

  if (result.changes === 0) {
    res.status(404).json({ error: 'Chat session not found.' });
    return;
  }

  res.json({ ok: true });
});

app.post('/api/chats/stream', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user!.id;
  const searchAll = req.body?.searchAll === true || req.body?.documentId === 'all_documents';
  const documentId = sanitizeSingleLine(req.body?.documentId, 128);
  const incomingSessionIdRaw = sanitizeSingleLine(req.body?.sessionId, 128);
  const incomingSessionId = incomingSessionIdRaw || null;
  const question = sanitizeTextInput(req.body?.question, 4000);

  if (!question) {
    res.status(400).json({ error: 'A question is required.' });
    return;
  }

  if (!searchAll && (!documentId || !isSafeId(documentId))) {
    res.status(400).json({ error: 'Valid document and question are required.' });
    return;
  }

  if (incomingSessionId && !isSafeId(incomingSessionId)) {
    res.status(400).json({ error: 'Invalid chat session identifier.' });
    return;
  }

  // Enforce per-user rate limit: 30 questions per hour
  const rateStatus = checkRateLimit(userId, 'question');
  if (!rateStatus.allowed) {
    res.setHeader('Retry-After', String(rateStatus.retryAfterSeconds));
    res.status(429).json({
      error: rateStatus.message,
      usage: getUserUsageSummary(userId),
    });
    return;
  }

  let docTitleForRewrite = 'All uploaded study documents';
  if (searchAll) {
    const countRow = db
      .prepare('SELECT COUNT(*) AS cnt FROM documents WHERE user_id = ?')
      .get(userId) as { cnt: number };
    if (!countRow || countRow.cnt === 0) {
      res.status(404).json({ error: 'Upload at least one document before searching all documents.' });
      return;
    }
  } else {
    const doc = db
      .prepare('SELECT id, title FROM documents WHERE id = ? AND user_id = ?')
      .get(documentId, userId) as { id: string; title: string } | undefined;

    if (!doc) {
      res.status(404).json({ error: 'Selected document not found.' });
      return;
    }
    docTitleForRewrite = doc.title;
  }

  let sessionId = incomingSessionId;
  const now = new Date().toISOString();

  if (sessionId) {
    const existingSession = db
      .prepare('SELECT id, document_id, search_all FROM chat_sessions WHERE id = ? AND user_id = ?')
      .get(sessionId, userId) as { id: string; document_id: string | null; search_all: number } | undefined;

    const scopeMatches = searchAll
      ? existingSession?.search_all === 1
      : existingSession?.search_all === 0 && existingSession?.document_id === documentId;

    if (!existingSession || !scopeMatches) {
      res.status(404).json({ error: 'Chat session not found for this selection.' });
      return;
    }
  } else {
    sessionId = crypto.randomUUID();
    const sessionTitle =
      question.length > 56 ? `${question.slice(0, 56).trim()}...` : question;
    db.prepare(
      `INSERT INTO chat_sessions (id, user_id, document_id, search_all, title, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(sessionId, userId, searchAll ? null : documentId, searchAll ? 1 : 0, sessionTitle, now, now);
  }

  const dbPriorMessages = db
    .prepare(
      `SELECT role, content FROM chat_messages
       WHERE session_id = ? AND user_id = ?
       ORDER BY created_at ASC`
    )
    .all(sessionId, userId) as Array<{ role: 'user' | 'assistant'; content: string }>;

  // Fall back to sanitized client history (up to last 6 messages) when continuing a Firestore-hydrated thread
  const clientHistory: Array<{ role: 'user' | 'assistant'; content: string }> = Array.isArray(
    req.body?.history
  )
    ? req.body.history
        .slice(-6)
        .filter(
          (item: unknown): item is { role: 'user' | 'assistant'; content: string } =>
            typeof item === 'object' &&
            item !== null &&
            ((item as { role?: unknown }).role === 'user' ||
              (item as { role?: unknown }).role === 'assistant') &&
            typeof (item as { content?: unknown }).content === 'string'
        )
        .map((item: { role: 'user' | 'assistant'; content: string }) => ({
          role: item.role,
          content: sanitizeTextInput(item.content, 2000),
        }))
        .filter((item: { role: 'user' | 'assistant'; content: string }) => item.content.length > 0)
    : [];

  const last6History = (dbPriorMessages.length > 0 ? dbPriorMessages : clientHistory).slice(-6);

  const userMsgId = crypto.randomUUID();
  db.prepare(
    `INSERT INTO chat_messages (id, session_id, user_id, role, content, sources_json, created_at)
     VALUES (?, ?, ?, 'user', ?, NULL, ?)`
  ).run(userMsgId, sessionId, userId, question, now);

  // Record question usage event immediately before opening SSE stream
  recordUsageEvent(userId, 'question');

  // Set up SSE stream
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const sendEvent = (event: string, data: unknown) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  try {
    // 1. Conversation memory: rewrite follow-up questions into standalone search queries
    const standaloneQuery = await rewriteFollowUpQuery({
      question,
      history: last6History,
      documentTitle: docTitleForRewrite,
    });

    // 2. Embed standalone search query
    const queryEmbedding = await embedQuery(standaloneQuery);

    // 3. Hybrid search (vector cosine similarity + BM25 keyword matching) -> top 10 chunks
    const hybridCandidates = searchAll
      ? await queryHybridTopChunksAcrossAllDocuments(userId, standaloneQuery, queryEmbedding, 10)
      : await queryHybridTopChunks(userId, documentId, standaloneQuery, queryEmbedding, 10);

    // 4. Rerank top 10 chunks with Gemini -> select best 4 for grounded answering
    const topChunks = await rerankChunksWithGemini({
      query: standaloneQuery,
      originalQuestion: question,
      chunks: hybridCandidates,
      topN: 4,
    });

    const sources = topChunks.map((chunk) => ({
      pageNumber: chunk.pageNumber,
      score: Number(chunk.score.toFixed(3)),
      excerpt:
        chunk.content.length > 220
          ? `${chunk.content.slice(0, 220).trim()}...`
          : chunk.content,
      documentId: chunk.documentId,
      documentTitle: chunk.documentTitle,
      filename: chunk.filename,
    }));

    sendEvent('meta', {
      sessionId,
      userMessageId: userMsgId,
      sources,
      rewrittenQuery: standaloneQuery !== question ? standaloneQuery : undefined,
    });

    const stream = await streamDocumentAnswer({
      question,
      chunks: topChunks,
      history: last6History,
      multiDocument: searchAll,
    });

    let fullAnswer = '';
    for await (const chunk of stream) {
      const text = chunk.text ?? '';
      if (text) {
        fullAnswer += text;
        sendEvent('delta', { text });
      }
    }

    if (!fullAnswer.trim()) {
      fullAnswer = searchAll
        ? "I couldn't find the answer to that in your uploaded documents."
        : "I couldn't find the answer to that in this document.";
      sendEvent('delta', { text: fullAnswer });
    }

    const assistantMsgId = crypto.randomUUID();
    const completedAt = new Date().toISOString();

    db.prepare(
      `INSERT INTO chat_messages (id, session_id, user_id, role, content, sources_json, created_at)
       VALUES (?, ?, ?, 'assistant', ?, ?, ?)`
    ).run(
      assistantMsgId,
      sessionId,
      userId,
      fullAnswer,
      JSON.stringify(sources),
      completedAt
    );

    db.prepare('UPDATE chat_sessions SET updated_at = ? WHERE id = ?').run(
      completedAt,
      sessionId
    );

    sendEvent('done', {
      sessionId,
      userMessageId: userMsgId,
      messageId: assistantMsgId,
      sources,
      usage: getUserUsageSummary(userId),
    });
    res.end();
  } catch (err) {
    if (err instanceof SupabaseVectorError) {
      console.error(`[Chat] Vector database error (status=${err.statusCode}, code=${err.code || 'DB_ERROR'}): ${err.message}`);
      sendEvent('error', { error: err.message });
      res.end();
      return;
    }
    const classified = classifyGeminiError(err);
    console.error(`[Chat] Stream error (status=${classified.statusCode}, category=${classified.category}): ${classified.message}`);
    sendEvent('error', { error: classified.message });
    res.end();
  }
});

// ---------- Quiz Routes ----------

function serializeQuizRow(row: QuizRow) {
  const isCompleted = row.completed_at !== null && row.score !== null;
  const rawQuestions = JSON.parse(row.questions_json) as GeneratedQuizQuestion[];

  // Do not expose correct answers or grading explanations before submission
  const questions = isCompleted
    ? rawQuestions
    : rawQuestions.map((q) => ({
        question: q.question,
        options: q.options,
        sourcePage: q.sourcePage,
      }));

  return {
    id: row.id,
    document_id: row.document_id,
    document_title: row.document_title,
    difficulty: row.difficulty,
    quiz_mode: (row.quiz_mode === 'weak_areas' ? 'weak_areas' : 'standard') as
      | 'standard'
      | 'weak_areas',
    question_count: row.question_count,
    questions,
    answers: row.answers_json ? (JSON.parse(row.answers_json) as string[]) : null,
    score: row.score,
    completed_at: row.completed_at,
    created_at: row.created_at,
  };
}

app.get('/api/quizzes', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const rows = db
    .prepare(
      `SELECT id, user_id, document_id, document_title, difficulty, quiz_mode, question_count,
              questions_json, answers_json, score, completed_at, created_at
       FROM quizzes
       WHERE user_id = ?
       ORDER BY created_at DESC`
    )
    .all(req.user!.id) as QuizRow[];

  res.json({ quizzes: rows.map(serializeQuizRow) });
});

app.get('/api/quizzes/:id', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const quizId = String(req.params.id);
  if (!isSafeId(quizId)) {
    res.status(400).json({ error: 'Invalid quiz identifier.' });
    return;
  }

  const row = db
    .prepare(
      `SELECT id, user_id, document_id, document_title, difficulty, quiz_mode, question_count,
              questions_json, answers_json, score, completed_at, created_at
       FROM quizzes
       WHERE id = ? AND user_id = ?`
    )
    .get(quizId, req.user!.id) as QuizRow | undefined;

  if (!row) {
    res.status(404).json({ error: 'Quiz not found.' });
    return;
  }

  res.json({ quiz: serializeQuizRow(row) });
});

const activeQuizGenerations = new Set<string>();

app.post('/api/quizzes/generate', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user!.id;
  const documentId = sanitizeSingleLine(req.body?.documentId, 128);
  const rawNumQuestions = req.body?.numQuestions;
  const parsedNumQuestions =
    rawNumQuestions === undefined || rawNumQuestions === null || rawNumQuestions === ''
      ? 5
      : Number(rawNumQuestions);

  if (
    !Number.isInteger(parsedNumQuestions) ||
    !ALLOWED_QUIZ_QUESTION_COUNTS.includes(parsedNumQuestions as AllowedQuizQuestionCount)
  ) {
    res.status(400).json({
      error: 'Number of questions must be 5, 10, 15, or 20.',
    });
    return;
  }

  const numQuestions = parsedNumQuestions as AllowedQuizQuestionCount;
  const rawDifficulty = req.body?.difficulty;
  const difficulty: 'easy' | 'medium' | 'hard' =
    rawDifficulty === 'easy' || rawDifficulty === 'hard' ? rawDifficulty : 'medium';

  console.info(
    `[Quiz] Generation request received (documentId=${documentId || 'none'}, numQuestions=${numQuestions}, difficulty=${difficulty}).`
  );

  if (!documentId || !isSafeId(documentId)) {
    res.status(400).json({ error: 'Please select a valid document before generating a quiz.' });
    return;
  }

  if (activeQuizGenerations.has(userId)) {
    console.warn(`[Quiz] Duplicate concurrent request blocked (documentId=${documentId}).`);
    res.status(409).json({
      error: 'A quiz is already being generated. Please wait for it to finish.',
    });
    return;
  }

  activeQuizGenerations.add(userId);
  const wantsStream =
    Boolean(req.headers.accept?.includes('text/event-stream')) || req.body?.stream === true;
  let streamOpened = false;

  try {
    const doc = db
      .prepare('SELECT id, title FROM documents WHERE id = ? AND user_id = ?')
      .get(documentId, userId) as { id: string; title: string } | undefined;

    if (!doc) {
      console.warn(`[Quiz] Document verification failed (documentId=${documentId}).`);
      res.status(404).json({ error: 'Selected document not found.' });
      return;
    }

    console.info(`[Quiz] Selected document verified (documentId=${doc.id}, title="${doc.title}").`);

    const allChunks = await getDocumentChunksForUser(userId, documentId);

    if (allChunks.length === 0) {
      console.warn(`[Quiz] Document has no indexed chunks (documentId=${documentId}).`);
      res.status(400).json({ error: 'Document has no indexed text chunks.' });
      return;
    }

    // Evenly sample chunks across the entire document for broad coverage
    const maxSample = numQuestions >= 15 ? 24 : 18;
    const sampled: Array<{ pageNumber: number; content: string }> = [];
    if (allChunks.length <= maxSample) {
      for (const c of allChunks) {
        sampled.push({ pageNumber: c.page_number, content: c.content });
      }
    } else {
      const step = (allChunks.length - 1) / (maxSample - 1);
      for (let i = 0; i < maxSample; i++) {
        const idx = Math.round(i * step);
        const c = allChunks[idx];
        if (c) sampled.push({ pageNumber: c.page_number, content: c.content });
      }
    }

    console.info(
      `[Quiz] Document content retrieved (totalChunks=${allChunks.length}, sampledChunks=${sampled.length}).`
    );

    const sendEvent = (event: string, data: unknown) => {
      if (!res.writableEnded) {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      }
    };

    if (wantsStream) {
      streamOpened = true;
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();
    }

    const questions = await generateQuizFromContext({
      documentTitle: doc.title,
      contextChunks: sampled,
      numQuestions,
      difficulty,
      onStatus: wantsStream ? (evt) => sendEvent('status', evt) : undefined,
    });

    // Persist only after generation and strict JSON validation both succeed
    const quizId = crypto.randomUUID();
    const createdAt = new Date().toISOString();

    db.prepare(
      `INSERT INTO quizzes (id, user_id, document_id, document_title, difficulty, quiz_mode, question_count, questions_json, answers_json, score, completed_at, created_at)
       VALUES (?, ?, ?, ?, ?, 'standard', ?, ?, NULL, NULL, NULL, ?)`
    ).run(
      quizId,
      userId,
      documentId,
      doc.title,
      difficulty,
      questions.length,
      JSON.stringify(questions),
      createdAt
    );

    const createdRow = db
      .prepare(
        `SELECT id, user_id, document_id, document_title, difficulty, quiz_mode, question_count,
                questions_json, answers_json, score, completed_at, created_at
         FROM quizzes WHERE id = ?`
      )
      .get(quizId) as QuizRow;

    console.info(
      `[Quiz] Quiz saved successfully (quizId=${quizId}, questionCount=${questions.length}).`
    );

    const serialized = serializeQuizRow(createdRow);
    if (streamOpened) {
      sendEvent('done', { quiz: serialized });
      res.end();
    } else {
      res.status(201).json({ quiz: serialized });
    }
  } catch (err) {
    const status =
      err instanceof QuizGenerationError || err instanceof SupabaseVectorError
        ? err.statusCode
        : err instanceof Error && (err.message.includes('timed out') || err.message.includes('AbortError'))
          ? 504
          : err instanceof Error && (err.message.includes('503') || err.message.includes('UNAVAILABLE'))
            ? 503
            : 500;
    const message = formatErrorMessage(err);
    console.error(`[Quiz] Generation error (status=${status}): ${message}`);

    if (streamOpened) {
      if (!res.writableEnded) {
        res.write(`event: error\ndata: ${JSON.stringify({ error: message, statusCode: status })}\n\n`);
        res.end();
      }
    } else {
      res.status(status).json({ error: message });
    }
  } finally {
    activeQuizGenerations.delete(userId);
  }
});

app.post('/api/quizzes/weak-areas', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user!.id;
  const documentId = sanitizeSingleLine(req.body?.documentId, 128);
  const rawNumQuestions = req.body?.numQuestions;
  const parsedNumQuestions =
    rawNumQuestions === undefined || rawNumQuestions === null || rawNumQuestions === ''
      ? 5
      : Number(rawNumQuestions);

  if (
    !Number.isInteger(parsedNumQuestions) ||
    !ALLOWED_QUIZ_QUESTION_COUNTS.includes(parsedNumQuestions as AllowedQuizQuestionCount)
  ) {
    res.status(400).json({ error: 'Number of questions must be 5, 10, 15, or 20.' });
    return;
  }

  const numQuestions = parsedNumQuestions as AllowedQuizQuestionCount;
  const rawDifficulty = req.body?.difficulty;
  const difficulty: 'easy' | 'medium' | 'hard' =
    rawDifficulty === 'easy' || rawDifficulty === 'hard' ? rawDifficulty : 'medium';

  if (!documentId || !isSafeId(documentId)) {
    res.status(400).json({ error: 'Please select a valid document before practicing weak areas.' });
    return;
  }

  if (activeQuizGenerations.has(userId)) {
    res.status(409).json({
      error: 'A quiz is already being generated. Please wait for it to finish.',
    });
    return;
  }

  activeQuizGenerations.add(userId);
  const wantsStream =
    Boolean(req.headers.accept?.includes('text/event-stream')) || req.body?.stream === true;
  let streamOpened = false;

  try {
    const doc = db
      .prepare('SELECT id, title FROM documents WHERE id = ? AND user_id = ?')
      .get(documentId, userId) as { id: string; title: string } | undefined;

    if (!doc) {
      res.status(404).json({ error: 'Selected document not found.' });
      return;
    }

    const missedItems: MissedQuizTopic[] = [];
    const seenMissedQuestions = new Set<string>();

    const incomingMissed = Array.isArray(req.body?.missedQuestions)
      ? req.body.missedQuestions
      : [];
    for (const raw of incomingMissed) {
      if (typeof raw !== 'object' || raw === null) continue;
      const q = sanitizeTextInput((raw as { question?: unknown }).question, 600);
      const correct = sanitizeTextInput((raw as { correctAnswer?: unknown }).correctAnswer, 400);
      const userAns = sanitizeTextInput((raw as { userAnswer?: unknown }).userAnswer, 400);
      const exp = sanitizeTextInput((raw as { explanation?: unknown }).explanation, 600);
      const pg = Number((raw as { sourcePage?: unknown }).sourcePage);
      if (!q || !correct) continue;
      const key = q.toLowerCase();
      if (seenMissedQuestions.has(key)) continue;
      seenMissedQuestions.add(key);
      missedItems.push({
        question: q,
        correctAnswer: correct,
        userAnswer: userAns,
        explanation: exp || undefined,
        sourcePage: Number.isInteger(pg) && pg >= 1 ? pg : undefined,
      });
    }

    if (missedItems.length < 12) {
      const completedQuizRows = db
        .prepare(
          `SELECT questions_json, answers_json
           FROM quizzes
           WHERE user_id = ? AND document_id = ? AND completed_at IS NOT NULL AND answers_json IS NOT NULL
           ORDER BY completed_at DESC
           LIMIT 15`
        )
        .all(userId, documentId) as Array<{ questions_json: string; answers_json: string }>;

      for (const qRow of completedQuizRows) {
        const qs = JSON.parse(qRow.questions_json) as GeneratedQuizQuestion[];
        const ans = JSON.parse(qRow.answers_json) as string[];
        for (let i = 0; i < qs.length; i++) {
          const item = qs[i];
          const userAnswer = typeof ans[i] === 'string' ? ans[i] : '';
          if (item && userAnswer !== item.correctAnswer) {
            const key = item.question.trim().toLowerCase();
            if (seenMissedQuestions.has(key)) continue;
            seenMissedQuestions.add(key);
            missedItems.push({
              question: item.question,
              correctAnswer: item.correctAnswer,
              userAnswer,
              explanation: item.explanation,
              sourcePage: item.sourcePage,
            });
            if (missedItems.length >= 12) break;
          }
        }
        if (missedItems.length >= 12) break;
      }
    }

    if (missedItems.length === 0) {
      res.status(400).json({
        error: 'No missed quiz questions found for this document yet. Complete a quiz first to practice weak areas.',
      });
      return;
    }

    const topicQuery = missedItems
      .map((m) => `${m.question} ${m.correctAnswer}`)
      .join(' ')
      .slice(0, 1500);
    const queryEmbedding = await embedQuery(topicQuery);
    const hybridChunks = await queryHybridTopChunks(userId, documentId, topicQuery, queryEmbedding, 12);

    const citedPages = Array.from(
      new Set(
        missedItems
          .map((m) => m.sourcePage)
          .filter((p): p is number => typeof p === 'number' && Number.isInteger(p) && p >= 1)
      )
    ).slice(0, 8);

    const chunkMap = new Map<string, { pageNumber: number; content: string }>();
    for (const c of hybridChunks) {
      chunkMap.set(`${c.pageNumber}:${c.chunkIndex}`, {
        pageNumber: c.pageNumber,
        content: c.content,
      });
    }
    if (citedPages.length > 0) {
      const pageRows = await getDocumentChunksByPagesForUser(userId, documentId, citedPages, 12);
      for (const row of pageRows) {
        const key = `${row.page_number}:${row.chunk_index}`;
        if (!chunkMap.has(key)) {
          chunkMap.set(key, { pageNumber: row.page_number, content: row.content });
        }
      }
    }

    const contextChunks = Array.from(chunkMap.values()).slice(0, 18);
    if (contextChunks.length === 0) {
      res.status(400).json({ error: 'Document has no indexed text chunks.' });
      return;
    }

    const sendEvent = (event: string, data: unknown) => {
      if (!res.writableEnded) {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      }
    };

    if (wantsStream) {
      streamOpened = true;
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders?.();
    }

    const questions = await generateWeakAreaQuizFromContext({
      documentTitle: doc.title,
      missedItems,
      contextChunks,
      numQuestions,
      difficulty,
      onStatus: wantsStream ? (evt) => sendEvent('status', evt) : undefined,
    });

    const quizId = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    db.prepare(
      `INSERT INTO quizzes (id, user_id, document_id, document_title, difficulty, quiz_mode, question_count, questions_json, answers_json, score, completed_at, created_at)
       VALUES (?, ?, ?, ?, ?, 'weak_areas', ?, ?, NULL, NULL, NULL, ?)`
    ).run(
      quizId,
      userId,
      documentId,
      doc.title,
      difficulty,
      questions.length,
      JSON.stringify(questions),
      createdAt
    );

    const createdRow = db
      .prepare(
        `SELECT id, user_id, document_id, document_title, difficulty, quiz_mode, question_count,
                questions_json, answers_json, score, completed_at, created_at
         FROM quizzes WHERE id = ?`
      )
      .get(quizId) as QuizRow;

    const serialized = serializeQuizRow(createdRow);
    if (streamOpened) {
      sendEvent('done', { quiz: serialized });
      res.end();
    } else {
      res.status(201).json({ quiz: serialized });
    }
  } catch (err) {
    const status =
      err instanceof QuizGenerationError || err instanceof SupabaseVectorError
        ? err.statusCode
        : err instanceof Error && (err.message.includes('timed out') || err.message.includes('AbortError'))
          ? 504
          : err instanceof Error && (err.message.includes('503') || err.message.includes('UNAVAILABLE'))
            ? 503
            : 500;
    const message = formatErrorMessage(err);
    console.error(`[Quiz/WeakAreas] Generation error (status=${status}): ${message}`);
    if (streamOpened) {
      if (!res.writableEnded) {
        res.write(`event: error\ndata: ${JSON.stringify({ error: message, statusCode: status })}\n\n`);
        res.end();
      }
    } else {
      res.status(status).json({ error: message });
    }
  } finally {
    activeQuizGenerations.delete(userId);
  }
});

app.post('/api/quizzes/:id/submit', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  try {
    const quizId = String(req.params.id);
    if (!isSafeId(quizId)) {
      res.status(400).json({ error: 'Invalid quiz identifier.' });
      return;
    }

    const row = db
      .prepare(
        `SELECT id, user_id, document_id, document_title, difficulty, quiz_mode, question_count,
                questions_json, answers_json, score, completed_at, created_at
         FROM quizzes WHERE id = ? AND user_id = ?`
      )
      .get(quizId, req.user!.id) as QuizRow | undefined;

    if (!row) {
      res.status(404).json({ error: 'Quiz not found.' });
      return;
    }

    const questions = JSON.parse(row.questions_json) as GeneratedQuizQuestion[];
    const incomingAnswers = Array.isArray(req.body?.answers) ? req.body.answers : [];

    const normalizedAnswers = questions.map((_q, idx) =>
      sanitizeTextInput(incomingAnswers[idx], 500, false)
    );

    let score = 0;
    for (let i = 0; i < questions.length; i++) {
      if (normalizedAnswers[i] === questions[i].correctAnswer) {
        score++;
      }
    }

    const completedAt = new Date().toISOString();
    db.prepare(
      `UPDATE quizzes SET answers_json = ?, score = ?, completed_at = ? WHERE id = ? AND user_id = ?`
    ).run(JSON.stringify(normalizedAnswers), score, completedAt, quizId, req.user!.id);

    const updated = db
      .prepare(
        `SELECT id, user_id, document_id, document_title, difficulty, quiz_mode, question_count,
                questions_json, answers_json, score, completed_at, created_at
         FROM quizzes WHERE id = ?`
      )
      .get(quizId) as QuizRow;

    res.json({ quiz: serializeQuizRow(updated) });
  } catch (err) {
    console.error('Quiz submit error:', err);
    res.status(500).json({ error: 'Failed to grade quiz.' });
  }
});

app.delete('/api/quizzes/:id', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const quizId = String(req.params.id);
  if (!isSafeId(quizId)) {
    res.status(400).json({ error: 'Invalid quiz identifier.' });
    return;
  }

  const result = db
    .prepare('DELETE FROM quizzes WHERE id = ? AND user_id = ?')
    .run(quizId, req.user!.id);

  if (result.changes === 0) {
    res.status(404).json({ error: 'Quiz not found.' });
    return;
  }

  res.json({ ok: true });
});

// ---------- History / Dashboard Overview ----------

app.get('/api/history/overview', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user!.id;

  const documents = db
    .prepare(
      `SELECT id, title, filename, file_type, file_size, page_count, chunk_count, created_at
       FROM documents WHERE user_id = ? ORDER BY created_at DESC`
    )
    .all(userId);

  const chats = db
    .prepare(
      `SELECT cs.id,
              COALESCE(cs.document_id, 'all_documents') AS document_id,
              cs.search_all, cs.title, cs.created_at, cs.updated_at,
              COALESCE(d.title, 'All Documents') AS document_title,
              (SELECT COUNT(*) FROM chat_messages cm WHERE cm.session_id = cs.id) AS message_count
       FROM chat_sessions cs
       LEFT JOIN documents d ON d.id = cs.document_id
       WHERE cs.user_id = ?
       ORDER BY cs.updated_at DESC`
    )
    .all(userId);

  const quizRows = db
    .prepare(
      `SELECT id, user_id, document_id, document_title, difficulty, quiz_mode, question_count,
              questions_json, answers_json, score, completed_at, created_at
       FROM quizzes WHERE user_id = ? ORDER BY created_at DESC`
    )
    .all(userId) as QuizRow[];

  const quizzes = quizRows.map(serializeQuizRow);
  const completedQuizzes = quizzes
    .filter((q) => q.score !== null && q.completed_at !== null)
    .sort((a, b) => (a.completed_at! < b.completed_at! ? -1 : 1));

  const scoreHistory = completedQuizzes.map((q) => ({
    id: q.id,
    documentTitle: q.document_title,
    difficulty: q.difficulty,
    score: q.score!,
    total: q.question_count,
    percentage: Math.round((q.score! / Math.max(1, q.question_count)) * 100),
    completedAt: q.completed_at!,
  }));

  const averageScorePercent =
    scoreHistory.length > 0
      ? Math.round(
          scoreHistory.reduce((acc, item) => acc + item.percentage, 0) / scoreHistory.length
        )
      : null;

  res.json({
    stats: {
      documentCount: documents.length,
      chatCount: chats.length,
      quizCount: quizzes.length,
      completedQuizCount: completedQuizzes.length,
      averageScorePercent,
    },
    scoreHistory,
    documents,
    chats,
    quizzes,
  });
});

// ---------- RAG Evaluation Routes ----------

function serializeEvaluationRunRow(row: EvaluationRunRow) {
  return {
    id: row.id,
    documentId: row.document_id,
    documentTitle: row.document_title,
    label: row.label,
    totalQuestions: row.total_questions,
    correctCount: row.correct_count,
    partlyCorrectCount: row.partly_correct_count,
    wrongCount: row.wrong_count,
    accuracyPercent: row.accuracy_percent,
    results: JSON.parse(row.results_json),
    createdAt: row.created_at,
  };
}

app.get('/api/evaluations', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user!.id;
  const documentIdFilter = sanitizeSingleLine(req.query?.documentId, 128);

  if (documentIdFilter && !isSafeId(documentIdFilter)) {
    res.status(400).json({ error: 'Invalid document identifier.' });
    return;
  }

  const rows = (
    documentIdFilter
      ? db
          .prepare(
            `SELECT id, user_id, document_id, document_title, label, total_questions,
                    correct_count, partly_correct_count, wrong_count, accuracy_percent,
                    results_json, created_at
             FROM evaluation_runs
             WHERE user_id = ? AND document_id = ?
             ORDER BY created_at DESC
             LIMIT 50`
          )
          .all(userId, documentIdFilter)
      : db
          .prepare(
            `SELECT id, user_id, document_id, document_title, label, total_questions,
                    correct_count, partly_correct_count, wrong_count, accuracy_percent,
                    results_json, created_at
             FROM evaluation_runs
             WHERE user_id = ?
             ORDER BY created_at DESC
             LIMIT 50`
          )
          .all(userId)
  ) as EvaluationRunRow[];

  res.json({ runs: rows.map(serializeEvaluationRunRow) });
});

const activeEvaluations = new Set<string>();

app.post('/api/evaluations/run', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user!.id;
  const documentId = sanitizeSingleLine(req.body?.documentId, 128);
  const rawLabel = sanitizeSingleLine(req.body?.label, 100);

  if (!documentId || !isSafeId(documentId)) {
    res.status(400).json({ error: 'Please select a valid document to evaluate.' });
    return;
  }

  const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
  if (rawItems.length === 0 || rawItems.length > 20) {
    res.status(400).json({ error: 'Provide between 1 and 20 test questions with expected answers.' });
    return;
  }

  const cleanItems: Array<{ question: string; expectedAnswer: string }> = [];
  for (let i = 0; i < rawItems.length; i++) {
    const raw = rawItems[i];
    const question = sanitizeTextInput((raw as { question?: unknown })?.question, 1000, true);
    const expectedAnswer = sanitizeTextInput(
      (raw as { expectedAnswer?: unknown })?.expectedAnswer,
      2000,
      true
    );
    if (!question || !expectedAnswer) {
      res.status(400).json({
        error: `Row ${i + 1} must include both a test question and an expected answer.`,
      });
      return;
    }
    cleanItems.push({ question, expectedAnswer });
  }

  if (activeEvaluations.has(userId)) {
    res.status(429).json({
      error: 'An evaluation run is already in progress. Please wait for it to finish.',
    });
    return;
  }

  const doc = db
    .prepare('SELECT id, title FROM documents WHERE id = ? AND user_id = ?')
    .get(documentId, userId) as { id: string; title: string } | undefined;

  if (!doc) {
    res.status(404).json({ error: 'Selected document not found.' });
    return;
  }

  let chunkCount = 0;
  try {
    chunkCount = await getDocumentChunkCountForUser(userId, documentId);
  } catch (err) {
    const status = err instanceof SupabaseVectorError ? err.statusCode : 500;
    res.status(status).json({ error: formatErrorMessage(err) });
    return;
  }

  if (chunkCount === 0) {
    res.status(400).json({ error: 'Selected document has no indexed text chunks.' });
    return;
  }

  const existingCountRow = db
    .prepare('SELECT COUNT(*) AS cnt FROM evaluation_runs WHERE user_id = ? AND document_id = ?')
    .get(userId, documentId) as { cnt: number };
  const label = rawLabel || `Run v${(existingCountRow?.cnt ?? 0) + 1}`;

  activeEvaluations.add(userId);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const sendEvent = (event: string, data: unknown) => {
    if (!res.writableEnded) {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    }
  };

  try {
    sendEvent('status', {
      step: 'embedding',
      current: 0,
      total: cleanItems.length,
      message: `Embedding ${cleanItems.length} evaluation question${cleanItems.length === 1 ? '' : 's'}...`,
    });

    const queryEmbeddings = await embedTexts(cleanItems.map((item) => item.question));

    const results: Array<{
      index: number;
      question: string;
      expectedAnswer: string;
      generatedAnswer: string;
      verdict: 'correct' | 'partly_correct' | 'wrong';
      score: 1 | 0.5 | 0;
      reason: string;
      sources: Array<{
        pageNumber: number;
        score: number;
        excerpt: string;
        documentId?: string;
        documentTitle?: string;
        filename?: string;
      }>;
    }> = [];

    let correctCount = 0;
    let partlyCorrectCount = 0;
    let wrongCount = 0;
    let totalPoints = 0;

    for (let i = 0; i < cleanItems.length; i++) {
      const item = cleanItems[i];
      sendEvent('status', {
        step: 'evaluating',
        current: i + 1,
        total: cleanItems.length,
        message: `Running RAG & grading question ${i + 1} of ${cleanItems.length}...`,
      });

      const hybridCandidates = await queryHybridTopChunks(
        userId,
        documentId,
        item.question,
        queryEmbeddings[i],
        10
      );

      const topChunks = await rerankChunksWithGemini({
        query: item.question,
        originalQuestion: item.question,
        chunks: hybridCandidates,
        topN: 4,
      });

      const generatedAnswer = await generateRagAnswerOnce({
        question: item.question,
        chunks: topChunks,
      });

      const grade = await gradeEvaluationAnswer({
        question: item.question,
        expectedAnswer: item.expectedAnswer,
        generatedAnswer,
      });

      if (grade.verdict === 'correct') correctCount++;
      else if (grade.verdict === 'partly_correct') partlyCorrectCount++;
      else wrongCount++;
      totalPoints += grade.score;

      const sources = topChunks.slice(0, 4).map((chunk) => ({
        pageNumber: chunk.pageNumber,
        score: Number(chunk.score.toFixed(3)),
        excerpt:
          chunk.content.length > 220
            ? `${chunk.content.slice(0, 220).trim()}...`
            : chunk.content,
        documentId: chunk.documentId,
        documentTitle: chunk.documentTitle,
        filename: chunk.filename,
      }));

      const rowResult = {
        index: i + 1,
        question: item.question,
        expectedAnswer: item.expectedAnswer,
        generatedAnswer: generatedAnswer.slice(0, 3900),
        verdict: grade.verdict,
        score: grade.score,
        reason: grade.reason,
        sources,
      };
      results.push(rowResult);
      sendEvent('item', { item: rowResult });
    }

    const accuracyPercent = Math.round((totalPoints / cleanItems.length) * 100);
    const runId = crypto.randomUUID();
    const createdAt = new Date().toISOString();

    db.prepare(
      `INSERT INTO evaluation_runs (
         id, user_id, document_id, document_title, label, total_questions,
         correct_count, partly_correct_count, wrong_count, accuracy_percent,
         results_json, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      runId,
      userId,
      documentId,
      doc.title,
      label,
      cleanItems.length,
      correctCount,
      partlyCorrectCount,
      wrongCount,
      accuracyPercent,
      JSON.stringify(results),
      createdAt
    );

    const savedRow = db
      .prepare(
        `SELECT id, user_id, document_id, document_title, label, total_questions,
                correct_count, partly_correct_count, wrong_count, accuracy_percent,
                results_json, created_at
         FROM evaluation_runs WHERE id = ?`
      )
      .get(runId) as EvaluationRunRow;

    sendEvent('done', { run: serializeEvaluationRunRow(savedRow) });
    res.end();
  } catch (err) {
    if (err instanceof SupabaseVectorError) {
      console.error(`[Evaluation] Vector database error (status=${err.statusCode}): ${err.message}`);
      sendEvent('error', { error: err.message });
      res.end();
      return;
    }
    const classified = classifyGeminiError(err);
    console.error(`[Evaluation] Run failed (status=${classified.statusCode}): ${classified.message}`);
    sendEvent('error', { error: classified.message });
    res.end();
  } finally {
    activeEvaluations.delete(userId);
  }
});

app.delete('/api/evaluations/:id', requireAuth, (req: AuthenticatedRequest, res: Response) => {
  const runId = String(req.params.id);
  if (!isSafeId(runId)) {
    res.status(400).json({ error: 'Invalid evaluation run identifier.' });
    return;
  }

  const result = db
    .prepare('DELETE FROM evaluation_runs WHERE id = ? AND user_id = ?')
    .run(runId, req.user!.id);

  if (result.changes === 0) {
    res.status(404).json({ error: 'Evaluation run not found.' });
    return;
  }

  res.json({ ok: true });
});

// Keep API 404s JSON rather than falling through to SPA HTML
app.all('/api/*', (_req: Request, res: Response) => {
  res.status(404).json({ error: 'API endpoint not found.' });
});

// ---------- Vite / Static Serving ----------

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    const indexHtmlPath = path.join(distDir, 'index.html');
    if (fs.existsSync(indexHtmlPath)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(indexHtmlPath);
      });
    } else {
      app.get('/', (_req, res) => {
        res.json({
          ok: true,
          service: 'StudyMate AI Backend API',
          health: '/api/health',
        });
      });
    }
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`StudyMate AI server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
