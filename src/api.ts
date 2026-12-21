import { auth } from './firebase';
import type {
  ChatMessage,
  ChatSessionSummary,
  DocumentItem,
  DocumentPageText,
  DocumentSummaryItem,
  EvaluationItemInput,
  EvaluationItemResult,
  EvaluationRun,
  HistoryOverview,
  QuizDifficulty,
  QuizItem,
  QuizQuestionCount,
  SourceCitation,
  UsageSummary,
  User,
} from './types';

let inMemoryToken: string | null = null;

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1';
}

export function resolveApiBaseUrl(): string {
  const raw =
    typeof import.meta.env.VITE_API_BASE_URL === 'string'
      ? import.meta.env.VITE_API_BASE_URL.trim()
      : '';
  if (!raw) return '';

  const withScheme =
    /^https?:\/\//i.test(raw) || raw.startsWith('/')
      ? raw
      : isLoopbackHost(raw.split('/')[0].split(':')[0])
        ? `http://${raw}`
        : `https://${raw}`;

  const normalized = withScheme.replace(/\/+$/, '').replace(/\/api$/i, '');
  if (!normalized || normalized.startsWith('/')) {
    return normalized;
  }

  try {
    const parsed = new URL(normalized);
    if (
      typeof window !== 'undefined' &&
      !isLoopbackHost(window.location.hostname) &&
      isLoopbackHost(parsed.hostname)
    ) {
      console.warn(
        '[StudyMate API] Ignoring localhost VITE_API_BASE_URL in a non-local browser origin; falling back to same-origin /api.'
      );
      return '';
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '').replace(/\/api$/i, '');
    return `${parsed.origin}${cleanPath}`.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

export function apiUrl(path: string): string {
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  const base = resolveApiBaseUrl();
  return base ? `${base}${cleanPath}` : cleanPath;
}

function buildApiHttpError(status: number, data: unknown, fallback: string): Error {
  const serverErr =
    data && typeof data === 'object' && 'error' in data && typeof (data as { error?: unknown }).error === 'string'
      ? (data as { error: string }).error
      : '';
  if (serverErr) {
    return new Error(serverErr);
  }
  if (status === 404) {
    return new Error(
      'Backend API endpoint returned HTTP 404. Ensure the Express backend server is deployed and VITE_API_BASE_URL (or Vercel rewrite) targets it.'
    );
  }
  return new Error(fallback);
}

export function setAuthToken(token: string | null): void {
  inMemoryToken = token;
}

async function buildHeaders(extra?: Record<string, string>): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    'X-Requested-With': 'StudyMateAI',
    ...extra,
  };
  const currentUser = auth.currentUser;
  const token = currentUser ? await currentUser.getIdToken() : inMemoryToken;
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  return headers;
}

async function apiJson<T>(
  url: string,
  options: RequestInit & { timeoutMs?: number } = {}
): Promise<T> {
  const { timeoutMs = 30_000, ...fetchOptions } = options;
  const isFormData = fetchOptions.body instanceof FormData;
  const headers = await buildHeaders(
    isFormData ? undefined : { 'Content-Type': 'application/json' }
  );

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error('Request timed out. Please try again.'));
  }, timeoutMs);

  let res: Response;
  try {
    res = await fetch(apiUrl(url), {
      ...fetchOptions,
      signal: fetchOptions.signal ?? controller.signal,
      credentials: 'include',
      headers: {
        ...headers,
        ...(fetchOptions.headers as Record<string, string> | undefined),
      },
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('Request timed out. Please try again.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw buildApiHttpError(res.status, data, `Request failed with status ${res.status}`);
  }
  return data as T;
}

// Auth
export async function getCurrentUser(): Promise<{ user: User }> {
  return apiJson<{ user: User }>('/api/auth/me');
}

export async function signUp(params: {
  name: string;
  email: string;
  password: string;
}): Promise<{ user: User; token: string }> {
  const data = await apiJson<{ user: User; token: string }>('/api/auth/signup', {
    method: 'POST',
    body: JSON.stringify(params),
  });
  setAuthToken(data.token);
  return data;
}

export async function logIn(params: {
  email: string;
  password: string;
}): Promise<{ user: User; token: string }> {
  const data = await apiJson<{ user: User; token: string }>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify(params),
  });
  setAuthToken(data.token);
  return data;
}

export async function logOut(): Promise<void> {
  await apiJson('/api/auth/logout', { method: 'POST' });
  setAuthToken(null);
}

// Usage & Limits
export async function fetchUsage(): Promise<UsageSummary> {
  return apiJson<UsageSummary>('/api/usage');
}

// Documents
export async function fetchDocuments(): Promise<DocumentItem[]> {
  const data = await apiJson<{ documents: DocumentItem[] }>('/api/documents');
  return data.documents;
}

export async function fetchDocumentPages(documentId: string): Promise<{
  document: { id: string; title: string; file_type: string; page_count: number };
  pages: DocumentPageText[];
}> {
  return apiJson(`/api/documents/${encodeURIComponent(documentId)}/pages`);
}

const UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MB chunks (safe under proxy limits up to 50 MB total)

function inferUploadMimeType(file: File): string {
  if (file.type) return file.type;
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.docx')) {
    return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  }
  if (lower.endsWith('.txt')) {
    return 'text/plain';
  }
  return 'application/pdf';
}

export interface OcrPagePayload {
  pageNumber: number;
  text: string;
}

export async function ocrPdfPage(params: {
  imageBase64: string;
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
  pageNumber: number;
  totalPages: number;
}): Promise<OcrPagePayload> {
  return apiJson<OcrPagePayload>('/api/documents/ocr-page', {
    method: 'POST',
    timeoutMs: 60_000,
    body: JSON.stringify(params),
  });
}

export async function uploadPdfDocument(
  file: File,
  title?: string,
  onProgress?: (status: string, progressPct?: number) => void,
  ocrPages?: OcrPagePayload[]
): Promise<{ document: DocumentItem; usage?: UsageSummary }> {
  onProgress?.(`Initializing upload for "${file.name}"...`, 5);

  const initRes = await apiJson<{ uploadId: string }>('/api/documents/upload/init', {
    method: 'POST',
    timeoutMs: 20_000,
    body: JSON.stringify({
      filename: file.name,
      mimeType: inferUploadMimeType(file),
      fileSize: file.size,
      title: title?.trim() || undefined,
    }),
  });

  let offset = 0;
  const totalBytes = file.size;

  while (offset < totalBytes) {
    const end = Math.min(offset + UPLOAD_CHUNK_BYTES, totalBytes);
    const slice = file.slice(offset, end);
    const pct = Math.min(82, Math.max(10, Math.round((end / totalBytes) * 82)));
    onProgress?.(`Uploading "${file.name}" (${Math.round((end / totalBytes) * 100)}%)...`, pct);

    const headers = await buildHeaders({
      'Content-Type': 'application/octet-stream',
      'X-Upload-Id': initRes.uploadId,
      'X-Chunk-Offset': String(offset),
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60_000);
    let chunkRes: Response;
    try {
      chunkRes = await fetch(apiUrl('/api/documents/upload/chunk'), {
        method: 'POST',
        credentials: 'include',
        signal: controller.signal,
        headers,
        body: slice,
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw new Error('Chunk upload timed out. Please retry.');
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }

    const chunkData = await chunkRes.json().catch(() => ({}));
    if (!chunkRes.ok) {
      throw buildApiHttpError(
        chunkRes.status,
        chunkData,
        `Upload failed with status ${chunkRes.status}`
      );
    }

    offset = end;
  }

  onProgress?.(`Indexing document pages for "${file.name}"...`, 92);
  const completeData = await apiJson<{ document: DocumentItem; usage?: UsageSummary }>(
    '/api/documents/upload/complete',
    {
      method: 'POST',
      timeoutMs: 300_000,
      body: JSON.stringify({
        uploadId: initRes.uploadId,
        ocrPages: ocrPages && ocrPages.length > 0 ? ocrPages : undefined,
      }),
    }
  );

  onProgress?.(`Indexed "${completeData.document.title}".`, 100);
  return { document: completeData.document, usage: completeData.usage };
}

export async function deleteDocument(documentId: string): Promise<void> {
  await apiJson(`/api/documents/${encodeURIComponent(documentId)}`, {
    method: 'DELETE',
  });
}

// Chats
export async function fetchChatSessions(): Promise<ChatSessionSummary[]> {
  const data = await apiJson<{ chats: ChatSessionSummary[] }>('/api/chats');
  return data.chats;
}

export async function fetchChatSessionDetail(sessionId: string): Promise<{
  session: ChatSessionSummary;
  messages: ChatMessage[];
}> {
  return apiJson(`/api/chats/${encodeURIComponent(sessionId)}`);
}

export async function deleteChatSession(sessionId: string): Promise<void> {
  await apiJson(`/api/chats/${encodeURIComponent(sessionId)}`, {
    method: 'DELETE',
  });
}

export async function streamChatQuestion(params: {
  documentId: string;
  searchAll?: boolean;
  sessionId?: string | null;
  question: string;
  history?: Array<{ role: 'user' | 'assistant'; content: string }>;
  onMeta: (meta: {
    sessionId: string;
    userMessageId?: string;
    sources: SourceCitation[];
    rewrittenQuery?: string;
  }) => void;
  onDelta: (text: string) => void;
  onDone: (payload: {
    sessionId: string;
    userMessageId?: string;
    messageId: string;
    sources: SourceCitation[];
    usage?: UsageSummary;
  }) => void;
}): Promise<void> {
  const headers = await buildHeaders({ 'Content-Type': 'application/json' });
  const res = await fetch(apiUrl('/api/chats/stream'), {
    method: 'POST',
    credentials: 'include',
    headers,
    body: JSON.stringify({
      documentId: params.documentId,
      searchAll: Boolean(params.searchAll),
      sessionId: params.sessionId ?? undefined,
      question: params.question.trim(),
      history: (params.history ?? []).slice(-6),
    }),
  });

  if (!res.ok) {
    const errJson = await res.json().catch(() => ({}));
    throw buildApiHttpError(res.status, errJson, `Stream failed (${res.status})`);
  }

  if (!res.body) {
    throw new Error('Streaming response body was empty.');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const processBlock = (block: string) => {
    const lines = block.split('\n');
    let eventName = 'message';
    const dataLines: string[] = [];

    for (const line of lines) {
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim());
      }
    }

    if (dataLines.length === 0) return;
    const rawData = dataLines.join('\n');
    const parsed = JSON.parse(rawData);

    if (eventName === 'meta') {
      params.onMeta(parsed);
    } else if (eventName === 'delta') {
      params.onDelta(parsed.text || '');
    } else if (eventName === 'done') {
      params.onDone(parsed);
    } else if (eventName === 'error') {
      throw new Error(parsed.error || 'Streaming answer failed.');
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let boundary = buffer.indexOf('\n\n');
    while (boundary !== -1) {
      const block = buffer.slice(0, boundary).trim();
      buffer = buffer.slice(boundary + 2);
      if (block) {
        processBlock(block);
      }
      boundary = buffer.indexOf('\n\n');
    }
  }

  if (buffer.trim()) {
    processBlock(buffer.trim());
  }
}

// Quizzes
export async function fetchQuizzes(): Promise<QuizItem[]> {
  const data = await apiJson<{ quizzes: QuizItem[] }>('/api/quizzes');
  return data.quizzes;
}

export async function generateQuiz(params: {
  documentId: string;
  numQuestions: QuizQuestionCount;
  difficulty: QuizDifficulty;
  onStatus?: (status: { state: 'generating' | 'retrying'; message: string }) => void;
}): Promise<QuizItem> {
  const { onStatus, ...payload } = params;
  const headers = await buildHeaders({
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
  });

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error('Quiz generation timed out. Please try again.'));
  }, 120_000);

  let res: Response;
  try {
    res = await fetch(apiUrl('/api/quizzes/generate'), {
      method: 'POST',
      credentials: 'include',
      signal: controller.signal,
      headers,
      body: JSON.stringify({ ...payload, stream: true }),
    });
  } catch (err) {
    clearTimeout(timer);
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('Quiz generation timed out. Please try again.');
    }
    throw err;
  }

  try {
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('text/event-stream')) {
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw buildApiHttpError(
          res.status,
          data,
          `Quiz generation failed with status ${res.status}`
        );
      }
      return data.quiz as QuizItem;
    }

    if (!res.body) {
      throw new Error('Quiz stream response body was empty.');
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let completedQuiz: QuizItem | null = null;

    const handleBlock = (block: string) => {
      const lines = block.split('\n');
      let eventName = 'message';
      const dataLines: string[] = [];

      for (const line of lines) {
        if (line.startsWith('event:')) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trim());
        }
      }

      if (dataLines.length === 0) return;
      const parsed = JSON.parse(dataLines.join('\n'));

      if (eventName === 'status') {
        if (parsed.state === 'retrying') {
          onStatus?.({
            state: 'retrying',
            message: 'Gemini is temporarily busy. Retrying...',
          });
        } else {
          onStatus?.({
            state: 'generating',
            message: 'Generating quiz...',
          });
        }
      } else if (eventName === 'done') {
        completedQuiz = parsed.quiz as QuizItem;
      } else if (eventName === 'error') {
        throw new Error(parsed.error || 'Failed to generate quiz.');
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const block = buffer.slice(0, boundary).trim();
        buffer = buffer.slice(boundary + 2);
        if (block) {
          handleBlock(block);
        }
        boundary = buffer.indexOf('\n\n');
      }
    }

    if (buffer.trim()) {
      handleBlock(buffer.trim());
    }

    if (!completedQuiz) {
      throw new Error('Quiz generation ended before returning questions. Please retry.');
    }

    return completedQuiz;
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('Quiz generation timed out. Please try again.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function submitQuizAnswers(
  quizId: string,
  answers: string[]
): Promise<QuizItem> {
  const data = await apiJson<{ quiz: QuizItem }>(
    `/api/quizzes/${encodeURIComponent(quizId)}/submit`,
    {
      method: 'POST',
      body: JSON.stringify({ answers }),
    }
  );
  return data.quiz;
}

export async function deleteQuiz(quizId: string): Promise<void> {
  await apiJson(`/api/quizzes/${encodeURIComponent(quizId)}`, {
    method: 'DELETE',
  });
}

// Weak-Area Practice Quiz (SSE Stream)
export async function generateWeakAreaQuiz(params: {
  documentId: string;
  numQuestions: QuizQuestionCount;
  difficulty: QuizDifficulty;
  missedQuestions?: Array<{
    question: string;
    correctAnswer: string;
    userAnswer: string;
    explanation?: string;
    sourcePage?: number;
  }>;
  onStatus?: (status: { state: 'generating' | 'retrying'; message: string }) => void;
}): Promise<QuizItem> {
  const { onStatus, ...payload } = params;
  const headers = await buildHeaders({
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
  });

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error('Weak-area quiz generation timed out. Please try again.'));
  }, 120_000);

  let res: Response;
  try {
    res = await fetch(apiUrl('/api/quizzes/weak-areas'), {
      method: 'POST',
      credentials: 'include',
      signal: controller.signal,
      headers,
      body: JSON.stringify({ ...payload, stream: true }),
    });
  } catch (err) {
    clearTimeout(timer);
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('Weak-area quiz generation timed out. Please try again.');
    }
    throw err;
  }

  try {
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('text/event-stream')) {
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw buildApiHttpError(
          res.status,
          data,
          `Weak-area quiz generation failed with status ${res.status}`
        );
      }
      return data.quiz as QuizItem;
    }

    if (!res.body) {
      throw new Error('Quiz stream response body was empty.');
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let completedQuiz: QuizItem | null = null;

    const handleBlock = (block: string) => {
      const lines = block.split('\n');
      let eventName = 'message';
      const dataLines: string[] = [];

      for (const line of lines) {
        if (line.startsWith('event:')) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trim());
        }
      }

      if (dataLines.length === 0) return;
      const parsed = JSON.parse(dataLines.join('\n'));

      if (eventName === 'status') {
        if (parsed.state === 'retrying') {
          onStatus?.({
            state: 'retrying',
            message: 'Gemini is temporarily busy. Retrying...',
          });
        } else {
          onStatus?.({
            state: 'generating',
            message: 'Building weak-areas quiz...',
          });
        }
      } else if (eventName === 'done') {
        completedQuiz = parsed.quiz as QuizItem;
      } else if (eventName === 'error') {
        throw new Error(parsed.error || 'Failed to generate weak-areas quiz.');
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const block = buffer.slice(0, boundary).trim();
        buffer = buffer.slice(boundary + 2);
        if (block) {
          handleBlock(block);
        }
        boundary = buffer.indexOf('\n\n');
      }
    }

    if (buffer.trim()) {
      handleBlock(buffer.trim());
    }

    if (!completedQuiz) {
      throw new Error('Quiz generation ended before returning questions. Please retry.');
    }

    return completedQuiz;
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('Weak-area quiz generation timed out. Please try again.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// Document Summaries
export async function fetchDocumentSummary(
  documentId: string
): Promise<DocumentSummaryItem | null> {
  const data = await apiJson<{ summary: DocumentSummaryItem | null }>(
    `/api/documents/${encodeURIComponent(documentId)}/summary`
  );
  return data.summary;
}

export async function generateDocumentSummaryApi(
  documentId: string
): Promise<DocumentSummaryItem> {
  const data = await apiJson<{ summary: DocumentSummaryItem }>(
    `/api/documents/${encodeURIComponent(documentId)}/summary`,
    {
      method: 'POST',
      timeoutMs: 60_000,
    }
  );
  return data.summary;
}

// Flashcard Generation
export async function generateFlashcardsApi(
  documentId: string,
  count = 10
): Promise<{
  documentId: string;
  documentTitle: string;
  cards: Array<{ front: string; back: string; sourcePage: number }>;
}> {
  return apiJson(`/api/flashcards/generate`, {
    method: 'POST',
    timeoutMs: 60_000,
    body: JSON.stringify({ documentId, count }),
  });
}

// History
export async function fetchHistoryOverview(): Promise<HistoryOverview> {
  return apiJson<HistoryOverview>('/api/history/overview');
}

// RAG Evaluations
export async function fetchEvaluations(documentId?: string): Promise<EvaluationRun[]> {
  const qs = documentId ? `?documentId=${encodeURIComponent(documentId)}` : '';
  const data = await apiJson<{ runs: EvaluationRun[] }>(`/api/evaluations${qs}`);
  return data.runs;
}

export async function runEvaluationApi(params: {
  documentId: string;
  label?: string;
  items: EvaluationItemInput[];
  onStatus?: (status: {
    step: string;
    current: number;
    total: number;
    message: string;
  }) => void;
  onItem?: (item: EvaluationItemResult) => void;
}): Promise<EvaluationRun> {
  const headers = await buildHeaders({
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
  });

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error('Evaluation run timed out. Please try fewer questions or retry.'));
  }, 300_000);

  let res: Response;
  try {
    res = await fetch(apiUrl('/api/evaluations/run'), {
      method: 'POST',
      credentials: 'include',
      signal: controller.signal,
      headers,
      body: JSON.stringify({
        documentId: params.documentId,
        label: params.label?.trim() || undefined,
        items: params.items,
      }),
    });
  } catch (err) {
    clearTimeout(timer);
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('Evaluation run timed out. Please try again.');
    }
    throw err;
  }

  try {
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('text/event-stream')) {
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw buildApiHttpError(
          res.status,
          data,
          `Evaluation failed with status ${res.status}`
        );
      }
      return data.run as EvaluationRun;
    }

    if (!res.body) {
      throw new Error('Evaluation stream response body was empty.');
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let completedRun: EvaluationRun | null = null;

    const processBlock = (block: string) => {
      const lines = block.split('\n');
      let eventName = 'message';
      const dataLines: string[] = [];

      for (const line of lines) {
        if (line.startsWith('event:')) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trim());
        }
      }

      if (dataLines.length === 0) return;
      const parsed = JSON.parse(dataLines.join('\n'));

      if (eventName === 'status') {
        params.onStatus?.(parsed);
      } else if (eventName === 'item') {
        params.onItem?.(parsed.item as EvaluationItemResult);
      } else if (eventName === 'done') {
        completedRun = parsed.run as EvaluationRun;
      } else if (eventName === 'error') {
        throw new Error(parsed.error || 'Evaluation run failed.');
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const block = buffer.slice(0, boundary).trim();
        buffer = buffer.slice(boundary + 2);
        if (block) {
          processBlock(block);
        }
        boundary = buffer.indexOf('\n\n');
      }
    }

    if (buffer.trim()) {
      processBlock(buffer.trim());
    }

    if (!completedRun) {
      throw new Error('Evaluation stream ended before saving results. Please retry.');
    }

    return completedRun;
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('Evaluation run timed out. Please try again.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function deleteEvaluationApi(runId: string): Promise<void> {
  await apiJson(`/api/evaluations/${encodeURIComponent(runId)}`, {
    method: 'DELETE',
  });
}
