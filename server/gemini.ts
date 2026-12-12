import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import type { RetrievedChunk } from './vectorStore.ts';

function getAiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured on the server.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

const EMBED_RPM_SAFE_BUDGET = 80; // Safe margin below 100 embed requests/min Free Tier quota
const EMBED_WINDOW_MS = 62_000;
const recentEmbeddingTimestamps: number[] = [];

function pruneEmbeddingWindow(nowMs = Date.now()): void {
  const cutoff = nowMs - EMBED_WINDOW_MS;
  while (recentEmbeddingTimestamps.length > 0 && recentEmbeddingTimestamps[0] < cutoff) {
    recentEmbeddingTimestamps.shift();
  }
}

export function parseRetryDelayMs(err: unknown): number | null {
  const parts: string[] = [];
  if (err instanceof Error && err.message) {
    parts.push(err.message);
  }
  if (err && typeof err === 'object') {
    try {
      parts.push(JSON.stringify(err));
    } catch {
      // Ignore circular reference
    }
  } else if (err != null) {
    parts.push(String(err));
  }
  const msg = parts.join('\n');

  // Matches `"retryDelay": "31s"`, `"retryDelay":"31.5s"`, or `Please retry in 31.831150838s.`
  const jsonMatch = msg.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i);
  if (jsonMatch) {
    const secs = Number(jsonMatch[1]);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.ceil(secs * 1000);
    }
  }
  const textMatch = msg.match(/retry in\s+(\d+(?:\.\d+)?)s/i);
  if (textMatch) {
    const secs = Number(textMatch[1]);
    if (Number.isFinite(secs) && secs > 0) {
      return Math.ceil(secs * 1000);
    }
  }
  return null;
}

async function waitForEmbeddingBudget(itemCount: number, deadlineAt: number): Promise<void> {
  while (true) {
    const now = Date.now();
    pruneEmbeddingWindow(now);
    const available = EMBED_RPM_SAFE_BUDGET - recentEmbeddingTimestamps.length;
    if (available >= itemCount) {
      for (let i = 0; i < itemCount; i++) {
        recentEmbeddingTimestamps.push(now);
      }
      return;
    }

    // Wait until enough entries expire from the 62s window so `itemCount` fits
    const neededToExpire = itemCount - Math.max(0, available);
    const pivotIdx = Math.min(neededToExpire - 1, recentEmbeddingTimestamps.length - 1);
    const pivotTs = recentEmbeddingTimestamps[pivotIdx] ?? now;
    const waitMs = Math.max(500, pivotTs + EMBED_WINDOW_MS - now + 250);

    if (now + waitMs >= deadlineAt - 5_000) {
      throw new QuizGenerationError(
        'Gemini embedding quota window exhausted while indexing document. Please wait ~30 seconds and retry.',
        { statusCode: 429, category: 'RATE_LIMIT', retryable: false }
      );
    }

    console.info(
      `[Embeddings] Pacing batch of ${itemCount} item(s): waiting ${Math.ceil(waitMs / 1000)}s to stay within 100 req/min quota (${recentEmbeddingTimestamps.length}/${EMBED_RPM_SAFE_BUDGET} used in window).`
    );
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
}

export async function embedTexts(texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];

  for (let idx = 0; idx < texts.length; idx++) {
    if (typeof texts[idx] !== 'string' || texts[idx].trim().length === 0) {
      throw new Error(`Cannot embed empty or whitespace-only chunk at index ${idx}.`);
    }
  }

  const ai = getAiClient();
  const vectors: number[][] = [];
  const BATCH_SIZE = 20;
  const EMBED_DEADLINE_MS = 270_000;
  const deadlineAt = Date.now() + EMBED_DEADLINE_MS;
  let expectedDimensions: number | null = null;

  console.info(
    `[Embeddings] Submitting ${texts.length} chunk(s) to gemini-embedding-2 (batchSize=${BATCH_SIZE}, safeBudget=${EMBED_RPM_SAFE_BUDGET}/min).`
  );

  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    const batchIndex = Math.floor(i / BATCH_SIZE) + 1;
    const batch = texts.slice(i, i + BATCH_SIZE);

    // gemini-embedding-2 is a multimodal embedding model in @google/genai:
    // plain strings in an array are merged into a single Content object, so
    // each chunk must be wrapped as its own Content object to return 1 vector per chunk.
    const batchContents = batch.map((text) => ({
      role: 'user' as const,
      parts: [{ text }],
    }));

    if (i > 0) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    let result;
    const maxRetries = 4;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      await waitForEmbeddingBudget(batch.length, deadlineAt);
      try {
        result = await ai.models.embedContent({
          model: 'gemini-embedding-2',
          contents: batchContents,
        });
        break;
      } catch (err) {
        const safeMessage = err instanceof Error ? err.message : String(err);
        const status = extractHttpStatus(err);
        const upperMsg = safeMessage.toUpperCase();
        const is429 =
          status === 429 ||
          upperMsg.includes('RESOURCE_EXHAUSTED') ||
          upperMsg.includes('RATE LIMIT') ||
          upperMsg.includes('QUOTA');

        const isNonRetryableAuthOrArg =
          upperMsg.includes('API_KEY_INVALID') ||
          upperMsg.includes('PERMISSION_DENIED') ||
          upperMsg.includes('INVALID_ARGUMENT') ||
          upperMsg.includes('NOT_FOUND') ||
          status === 400 ||
          status === 401 ||
          status === 403;

        if (isNonRetryableAuthOrArg || attempt >= maxRetries) {
          console.error(
            `[Embeddings] Batch ${batchIndex} API error (submitted=${batch.length}): ${safeMessage}`
          );
          if (is429) {
            throw new QuizGenerationError(
              'Gemini embedding rate limit reached (429). Please wait ~30 seconds and try again.',
              { statusCode: 429, category: 'RATE_LIMIT', retryable: false }
            );
          }
          throw classifyGeminiError(err);
        }

        if (is429) {
          const parsedDelay = parseRetryDelayMs(err);
          // If retry delay exceeds 90s (e.g., daily quota exhausted), fail fast with clear 429
          if (parsedDelay !== null && parsedDelay > 90_000) {
            console.error(
              `[Embeddings] Batch ${batchIndex} quota delay too long (${parsedDelay}ms): ${safeMessage}`
            );
            throw new QuizGenerationError(
              'Gemini API daily embedding quota reached (429). Please try again later.',
              { statusCode: 429, category: 'RATE_LIMIT', retryable: false }
            );
          }
          const baseWait = Math.max(parsedDelay ?? 32_000, 2_000 * Math.pow(2, attempt));
          const jitter = 250 + Math.floor(Math.random() * 650);
          const waitMs = Math.min(baseWait + jitter, 68_000);
          if (Date.now() + waitMs >= deadlineAt - 5_000) {
            throw new QuizGenerationError(
              'Gemini embedding rate limit reached (429). Please wait ~30 seconds and try again.',
              { statusCode: 429, category: 'RATE_LIMIT', retryable: false }
            );
          }
          // Reset local window tracker after an authoritative server 429 pause
          console.warn(
            `[Embeddings] Batch ${batchIndex} hit 429 rate limit (attempt ${attempt + 1}/${maxRetries + 1}). Waiting ${Math.ceil(waitMs / 1000)}s before retrying...`
          );
          await new Promise((resolve) => setTimeout(resolve, waitMs));
          recentEmbeddingTimestamps.length = 0;
          continue;
        }

        const transientWaitMs = 2_000 * Math.pow(2, attempt) + Math.floor(Math.random() * 400);
        console.warn(
          `[Embeddings] Batch ${batchIndex} transient error (attempt ${attempt + 1}), retrying in ${transientWaitMs}ms: ${safeMessage}`
        );
        await new Promise((resolve) => setTimeout(resolve, transientWaitMs));
      }
    }

    if (!result) {
      throw new QuizGenerationError(
        'Gemini embedding service failed to return vectors.',
        { statusCode: 503, category: 'UNAVAILABLE', retryable: true }
      );
    }

    const embeddings = Array.isArray(result.embeddings) ? result.embeddings : [];
    console.info(
      `[Embeddings] Batch ${batchIndex}: submitted=${batch.length}, returned=${embeddings.length}`
    );

    if (embeddings.length !== batch.length) {
      throw new Error(
        `Embedding service returned an unexpected number of vectors (expected ${batch.length}, got ${embeddings.length}).`
      );
    }

    for (let j = 0; j < embeddings.length; j++) {
      const emb = embeddings[j];
      if (!emb || !Array.isArray(emb.values) || emb.values.length === 0) {
        throw new Error(`Embedding vector at batch ${batchIndex}, item ${j} was empty.`);
      }
      if (!emb.values.every((v) => typeof v === 'number' && Number.isFinite(v))) {
        throw new Error(`Embedding vector at batch ${batchIndex}, item ${j} contains invalid values.`);
      }
      if (expectedDimensions === null) {
        expectedDimensions = emb.values.length;
      } else if (emb.values.length !== expectedDimensions) {
        throw new Error(
          `Inconsistent embedding dimensions: expected ${expectedDimensions}, got ${emb.values.length}.`
        );
      }
      vectors.push(emb.values);
    }
  }

  console.info(
    `[Embeddings] Completed: totalSubmitted=${texts.length}, totalReturned=${vectors.length}, dimensions=${expectedDimensions ?? 0}`
  );

  return vectors;
}

export async function embedQuery(text: string): Promise<number[]> {
  const clean = text.trim();
  if (!clean) {
    throw new Error('Cannot generate embedding for an empty query.');
  }
  const [vector] = await embedTexts([clean]);
  if (!vector) {
    throw new Error('Failed to generate query embedding.');
  }
  return vector;
}

export async function rewriteFollowUpQuery(params: {
  question: string;
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
  documentTitle?: string;
}): Promise<string> {
  const cleanQuestion = params.question.trim();
  const recent = params.history.slice(-6);
  if (!cleanQuestion || recent.length === 0) {
    return cleanQuestion;
  }

  const ai = getAiClient();
  const conversationText = recent
    .map((m) => `${m.role === 'user' ? 'Student' : 'Assistant'}: ${m.content.slice(0, 450)}`)
    .join('\n');

  const prompt = [
    params.documentTitle ? `Document title: "${params.documentTitle}"` : '',
    `Recent conversation:\n${conversationText}`,
    `Latest student question: ${cleanQuestion}`,
  ]
    .filter(Boolean)
    .join('\n\n');

  const systemInstruction =
    'Rewrite the latest student follow-up question into a single clear, standalone search query using the recent conversation context so it can retrieve relevant passages from the study document without relying on pronouns like "it", "that", or "they". If the latest question is already standalone, return it unchanged. Output ONLY the search query text with no quotes or extra explanation.';

  const stages: Array<{ model: QuizModelId; thinkingLevel: ThinkingLevel }> = [
    { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.LOW },
    { model: 'gemini-3.5-flash-lite', thinkingLevel: ThinkingLevel.MINIMAL },
  ];
  for (const stage of stages) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    try {
      const resp = await ai.models.generateContent({
        model: stage.model,
        contents: prompt,
        config: {
          abortSignal: controller.signal,
          thinkingConfig: { thinkingLevel: stage.thinkingLevel },
          systemInstruction,
        },
      });
      const rewritten = (resp.text ?? '')
        .replace(/^["']|["']$/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (rewritten.length >= 3 && rewritten.length <= 600) {
        return rewritten;
      }
    } catch (err) {
      console.warn(`[Retrieval] Query rewrite failed on ${stage.model}, trying fallback if available:`, err);
    } finally {
      clearTimeout(timer);
    }
  }

  return cleanQuestion;
}

export async function rerankChunksWithGemini(params: {
  query: string;
  originalQuestion: string;
  chunks: RetrievedChunk[];
  topN?: number;
}): Promise<RetrievedChunk[]> {
  const topN = params.topN ?? 4;
  if (params.chunks.length <= topN) {
    return params.chunks;
  }

  const candidates = params.chunks.slice(0, 10);
  const ai = getAiClient();

  const formattedCandidates = candidates
    .map((c, idx) => {
      const excerpt = c.content.length > 750 ? `${c.content.slice(0, 750)}...` : c.content;
      const docLabel = c.filename || c.documentTitle;
      const meta = docLabel
        ? `File: ${docLabel}, Page ${c.pageNumber}, hybridScore=${c.score.toFixed(3)}`
        : `Page ${c.pageNumber}, hybridScore=${c.score.toFixed(3)}`;
      return `[${idx}] (${meta})\n${excerpt}`;
    })
    .join('\n\n---\n\n');

  const prompt = [
    `Original question: ${params.originalQuestion}`,
    params.query !== params.originalQuestion ? `Standalone search query: ${params.query}` : '',
    `Candidate excerpts (0 to ${candidates.length - 1}):\n\n${formattedCandidates}`,
    `Rank the candidate excerpts by how directly and completely they answer the question, and return the top ${topN} indices first.`,
  ]
    .filter(Boolean)
    .join('\n\n');

  const systemInstruction =
    'You are a precision passage reranker for a study assistant. Given a student question and candidate document excerpts, evaluate every excerpt for factual relevance to answering the question and return JSON rankings ordered from most relevant to least relevant.';

  const models: QuizModelId[] = ['gemini-4-hydrogen', 'gemini-3.5-flash-lite'];
  for (const model of models) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    try {
      const resp = await ai.models.generateContent({
        model,
        contents: prompt,
        config: {
          abortSignal: controller.signal,
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          systemInstruction,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                index: {
                  type: Type.INTEGER,
                  description: 'Zero-based candidate excerpt index.',
                },
                relevanceScore: {
                  type: Type.NUMBER,
                  description: 'Relevance score from 0.0 to 1.0.',
                },
              },
              required: ['index', 'relevanceScore'],
            },
          },
        },
      });

      const parsed = JSON.parse(stripJsonFences(resp.text ?? '[]')) as Array<{
        index?: unknown;
        relevanceScore?: unknown;
      }>;

      if (Array.isArray(parsed) && parsed.length > 0) {
        const seen = new Set<number>();
        const reranked: RetrievedChunk[] = [];
        for (const item of parsed) {
          const idx = typeof item?.index === 'number' ? item.index : -1;
          if (Number.isInteger(idx) && idx >= 0 && idx < candidates.length && !seen.has(idx)) {
            seen.add(idx);
            const rel =
              typeof item.relevanceScore === 'number' && Number.isFinite(item.relevanceScore)
                ? Math.max(0, Math.min(1, item.relevanceScore))
                : candidates[idx].score;
            reranked.push({
              ...candidates[idx],
              score: rel,
            });
            if (reranked.length >= topN) break;
          }
        }
        // Pad any remaining slots up to topN from original hybrid rank order
        for (let i = 0; i < candidates.length && reranked.length < topN; i++) {
          if (!seen.has(i)) {
            seen.add(i);
            reranked.push(candidates[i]);
          }
        }
        if (reranked.length > 0) {
          return reranked.slice(0, topN);
        }
      }
    } catch (err) {
      console.warn(`[Retrieval] Gemini rerank failed on ${model}, falling back:`, err);
    } finally {
      clearTimeout(timer);
    }
  }

  return candidates.slice(0, topN);
}

export async function* streamDocumentAnswer(params: {
  question: string;
  chunks: RetrievedChunk[];
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
  multiDocument?: boolean;
}) {
  const ai = getAiClient();
  const { question, chunks, history, multiDocument = false } = params;

  const contextBlock = chunks
    .map((chunk, idx) => {
      const docLabel = chunk.filename || chunk.documentTitle;
      if (multiDocument && docLabel) {
        return `[Excerpt ${idx + 1} | File: ${docLabel} | Page ${chunk.pageNumber}]\n${chunk.content}`;
      }
      return `[Excerpt ${idx + 1} | Page ${chunk.pageNumber}]\n${chunk.content}`;
    })
    .join('\n\n---\n\n');

  const recentHistory = history
    .slice(-6)
    .map((m) => `${m.role === 'user' ? 'Student' : 'StudyMate'}: ${m.content}`)
    .join('\n');

  const prompt = [
    recentHistory ? `Recent conversation (last ${Math.min(6, history.length)} messages):\n${recentHistory}\n` : '',
    `Retrieved document context:\n${contextBlock}\n`,
    `Student question: ${question}`,
  ]
    .filter(Boolean)
    .join('\n');

  const systemInstruction = multiDocument
    ? 'Answer strictly and ONLY from the retrieved document context provided above across the user\'s uploaded documents. Never use outside knowledge, assumptions, or facts not present in the retrieved excerpts. If the answer is not in the retrieved document context, clearly state that the uploaded documents do not contain that information. When the context supports an answer, be clear, concise, and cite the exact file name and page number inline (for example: Notes.pdf, Page 4).'
    : 'Answer strictly and ONLY from the retrieved document context provided above. Never use outside knowledge, assumptions, or facts not present in the retrieved excerpts. If the answer is not in the retrieved document context, clearly state that the document does not contain that information. When the context supports an answer, be clear, concise, and cite exact source page numbers inline (for example: Page 4).';

  const stages: Array<{
    model: QuizModelId;
    thinkingLevel: ThinkingLevel;
    maxRetries: number;
  }> = [
    { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.LOW, maxRetries: 2 },
    { model: 'gemini-3.5-flash-lite', thinkingLevel: ThinkingLevel.MINIMAL, maxRetries: 2 },
  ];

  const backoffMs = [2000, 4000];
  let lastError: QuizGenerationError | null = null;

  for (let stageIdx = 0; stageIdx < stages.length; stageIdx++) {
    const stage = stages[stageIdx];
    const maxAttempts = 1 + stage.maxRetries;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, 30_000);

      let emittedAnyChunk = false;
      try {
        const stream = await ai.models.generateContentStream({
          model: stage.model,
          contents: prompt,
          config: {
            abortSignal: controller.signal,
            thinkingConfig: { thinkingLevel: stage.thinkingLevel },
            systemInstruction,
          },
        });

        for await (const chunk of stream) {
          if (chunk.text) {
            emittedAnyChunk = true;
          }
          yield chunk;
        }
        return;
      } catch (err) {
        const wrapped =
          timedOut || (err instanceof Error && err.name === 'AbortError')
            ? new QuizGenerationError('Chat response timed out. Please try again.', {
                statusCode: 504,
                category: 'TIMEOUT',
                retryable: true,
              })
            : classifyGeminiError(err);
        lastError = wrapped;

        if (emittedAnyChunk) {
          throw wrapped;
        }

        console.warn(
          `[Chat] Stream attempt failed (model=${stage.model}, status=${wrapped.statusCode}, category=${wrapped.category}): ${wrapped.message}`
        );

        const hasFallback = stageIdx < stages.length - 1;
        if (!wrapped.retryable) {
          if (wrapped.category === 'RATE_LIMIT' && hasFallback) {
            console.warn(
              `[Chat] Primary model quota exceeded (429). Falling back to ${stages[stageIdx + 1].model}.`
            );
            break;
          }
          throw wrapped;
        }

        const hasMoreInStage = attempt < stage.maxRetries;
        if (!hasMoreInStage && !hasFallback) {
          throw wrapped;
        }

        const baseDelay = hasMoreInStage ? backoffMs[attempt] : 1000;
        const delayMs = baseDelay + Math.floor(Math.random() * 400);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      } finally {
        clearTimeout(timer);
      }
    }
  }

  throw (
    lastError ??
    new QuizGenerationError('Unable to generate chat response right now. Please try again.', {
      statusCode: 503,
      category: 'UNAVAILABLE',
      retryable: true,
    })
  );
}

export interface GeneratedQuizQuestion {
  question: string;
  options: string[];
  correctAnswer: string;
  explanation: string;
  sourcePage?: number;
}

export const ALLOWED_QUIZ_QUESTION_COUNTS = [5, 10, 15, 20] as const;
export type AllowedQuizQuestionCount = (typeof ALLOWED_QUIZ_QUESTION_COUNTS)[number];

export type QuizModelId = 'gemini-4-hydrogen' | 'gemini-3.5-flash-lite';

export interface QuizStatusEvent {
  state: 'generating' | 'retrying';
  attempt: number;
  model: QuizModelId;
  httpStatus?: number;
  delayMs?: number;
}

export type QuizErrorCategory =
  | 'UNAVAILABLE'
  | 'RATE_LIMIT'
  | 'INVALID_REQUEST'
  | 'AUTH_ERROR'
  | 'TIMEOUT'
  | 'INTERNAL';

export class QuizGenerationError extends Error {
  readonly statusCode: number;
  readonly category: QuizErrorCategory;
  readonly retryable: boolean;

  constructor(
    message: string,
    opts: { statusCode: number; category: QuizErrorCategory; retryable: boolean }
  ) {
    super(message);
    this.name = 'QuizGenerationError';
    this.statusCode = opts.statusCode;
    this.category = opts.category;
    this.retryable = opts.retryable;
  }
}

const PRIMARY_QUIZ_MODEL: QuizModelId = 'gemini-4-hydrogen';
const FALLBACK_QUIZ_MODEL: QuizModelId = 'gemini-3.5-flash-lite';
const RETRY_BACKOFF_DELAYS_MS = [2000, 4000, 8000] as const;
const MAX_PRIMARY_RETRIES = 3; // Initial attempt + up to 3 retries (~2s, ~4s, ~8s)
const MAX_FALLBACK_RETRIES = 3; // Initial fallback attempt + up to 3 retries (~2s, ~4s, ~8s)
const OVERALL_QUIZ_DEADLINE_MS = 100_000;
const MIN_REMAINING_FOR_ATTEMPT_MS = 6_000;

function getPerAttemptTimeoutMs(numQuestions: number): number {
  return numQuestions >= 15 ? 45_000 : 30_000;
}

function computeBackoffWithJitter(baseDelayMs: number): number {
  const jitterMs = Math.floor(Math.random() * 500); // 0-499ms jitter
  return baseDelayMs + jitterMs;
}

function stripJsonFences(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('```')) {
    return trimmed
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/, '')
      .trim();
  }
  return trimmed;
}

function validateQuizPayload(rawText: string, expectedCount: number): GeneratedQuizQuestion[] {
  if (!ALLOWED_QUIZ_QUESTION_COUNTS.includes(expectedCount as AllowedQuizQuestionCount)) {
    throw new QuizGenerationError(
      `Unsupported quiz question count: ${expectedCount}. Allowed values are 5, 10, 15, or 20.`,
      { statusCode: 400, category: 'INVALID_REQUEST', retryable: false }
    );
  }

  const cleaned = stripJsonFences(rawText);
  if (!cleaned) {
    throw new Error('Gemini returned an empty response while generating the quiz.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error(`[Quiz] JSON parse failed: ${detail}`);
    throw new Error(`Quiz response was not valid JSON (${detail}).`);
  }

  if (!Array.isArray(parsed)) {
    console.error('[Quiz] JSON validation failed: root value is not an array.');
    throw new Error('Quiz response had an invalid structure (expected an array of questions).');
  }

  const validated: GeneratedQuizQuestion[] = [];

  for (let idx = 0; idx < parsed.length; idx++) {
    const item = parsed[idx] as Record<string, unknown> | null;
    if (!item || typeof item !== 'object') {
      throw new Error(`Quiz question ${idx + 1} is malformed.`);
    }

    const question = typeof item.question === 'string' ? item.question.trim() : '';
    if (!question) {
      throw new Error(`Quiz question ${idx + 1} is missing question text.`);
    }

    if (!Array.isArray(item.options) || item.options.length !== 4) {
      throw new Error(
        `Quiz question ${idx + 1} must contain exactly 4 options (received ${Array.isArray(item.options) ? item.options.length : 0}).`
      );
    }

    const cleanOptions = item.options.map((opt) => (typeof opt === 'string' ? opt.trim() : ''));
    if (cleanOptions.some((opt) => opt.length === 0)) {
      throw new Error(`Quiz question ${idx + 1} contains an empty option.`);
    }
    if (new Set(cleanOptions).size !== 4) {
      throw new Error(`Quiz question ${idx + 1} contains duplicate options.`);
    }

    const rawCorrect = typeof item.correctAnswer === 'string' ? item.correctAnswer.trim() : '';
    if (!rawCorrect || !cleanOptions.includes(rawCorrect)) {
      throw new Error(
        `Quiz question ${idx + 1} has a correctAnswer that does not match any of its 4 options.`
      );
    }

    const explanation = typeof item.explanation === 'string' ? item.explanation.trim() : '';
    if (!explanation) {
      throw new Error(`Quiz question ${idx + 1} is missing an explanation.`);
    }

    const sourcePage =
      typeof item.sourcePage === 'number' && Number.isInteger(item.sourcePage) && item.sourcePage >= 1
        ? item.sourcePage
        : undefined;

    validated.push({
      question,
      options: cleanOptions,
      correctAnswer: rawCorrect,
      explanation,
      sourcePage,
    });
  }

  if (validated.length < expectedCount) {
    throw new Error(
      `Quiz response returned ${validated.length} valid question(s), fewer than the ${expectedCount} requested.`
    );
  }

  return validated.slice(0, expectedCount);
}

function extractHttpStatus(err: unknown): number | undefined {
  if (err && typeof err === 'object') {
    const maybeStatus = (err as { status?: unknown; statusCode?: unknown }).status ??
      (err as { statusCode?: unknown }).statusCode;
    if (typeof maybeStatus === 'number' && maybeStatus >= 100 && maybeStatus < 600) {
      return maybeStatus;
    }
  }
  const msg = err instanceof Error ? err.message : String(err);
  const codeMatch = msg.match(/\b(400|401|403|404|429|500|502|503|504)\b/);
  return codeMatch ? Number(codeMatch[1]) : undefined;
}

export function classifyGeminiError(err: unknown): QuizGenerationError {
  if (err instanceof QuizGenerationError) {
    return err;
  }

  const name = err instanceof Error ? err.name : '';
  const msg = err instanceof Error ? err.message : String(err);
  const upperMsg = msg.toUpperCase();
  const status = extractHttpStatus(err);

  // 504: Request timeout
  if (
    status === 504 ||
    name === 'AbortError' ||
    msg.includes('timed out') ||
    msg.includes('aborted')
  ) {
    return new QuizGenerationError(
      'Quiz generation timed out while waiting for Gemini. Please try again.',
      { statusCode: 504, category: 'TIMEOUT', retryable: true }
    );
  }

  // 503: Temporary service unavailability
  if (
    status === 503 ||
    upperMsg.includes('UNAVAILABLE') ||
    upperMsg.includes('HIGH DEMAND') ||
    upperMsg.includes('OVERLOADED')
  ) {
    return new QuizGenerationError(
      'Gemini AI is currently experiencing high demand (503 UNAVAILABLE). Please retry in a few seconds.',
      { statusCode: 503, category: 'UNAVAILABLE', retryable: true }
    );
  }

  // 429: Rate limit or quota-related error (do not hammer quota with retries)
  if (
    status === 429 ||
    upperMsg.includes('RESOURCE_EXHAUSTED') ||
    upperMsg.includes('RATE LIMIT') ||
    upperMsg.includes('QUOTA')
  ) {
    return new QuizGenerationError(
      'Gemini API rate limit or quota exceeded (429). Please wait a moment and try again.',
      { statusCode: 429, category: 'RATE_LIMIT', retryable: false }
    );
  }

  // 401 / 403: Authentication or permission error
  if (status === 401 || upperMsg.includes('UNAUTHENTICATED')) {
    return new QuizGenerationError(
      'Gemini API authentication failed (401). Please check your GEMINI_API_KEY configuration.',
      { statusCode: 401, category: 'AUTH_ERROR', retryable: false }
    );
  }

  if (
    status === 403 ||
    upperMsg.includes('PERMISSION_DENIED') ||
    upperMsg.includes('API_KEY_INVALID')
  ) {
    return new QuizGenerationError(
      'Gemini API permission denied (403). Please verify your GEMINI_API_KEY in Settings > Secrets.',
      { statusCode: 403, category: 'AUTH_ERROR', retryable: false }
    );
  }

  // 400: Invalid request
  if (status === 400 || upperMsg.includes('INVALID_ARGUMENT')) {
    return new QuizGenerationError(
      'Invalid quiz generation request parameters (400).',
      { statusCode: 400, category: 'INVALID_REQUEST', retryable: false }
    );
  }

  // Transient network errors / 502
  if (
    status === 502 ||
    upperMsg.includes('ECONNRESET') ||
    upperMsg.includes('ETIMEDOUT') ||
    upperMsg.includes('FETCH FAILED')
  ) {
    return new QuizGenerationError(
      'Temporary network error communicating with Gemini AI. Please retry.',
      { statusCode: 503, category: 'UNAVAILABLE', retryable: true }
    );
  }

  return new QuizGenerationError(msg || 'Quiz generation failed due to an unexpected error.', {
    statusCode: status ?? 500,
    category: 'INTERNAL',
    retryable: false,
  });
}

export type QuizModelCaller = (params: {
  ai: GoogleGenAI;
  model: QuizModelId;
  thinkingLevel: ThinkingLevel;
  prompt: string;
  systemInstruction: string;
  timeoutMs: number;
}) => Promise<string>;

async function callQuizModel(params: {
  ai: GoogleGenAI;
  model: QuizModelId;
  thinkingLevel: ThinkingLevel;
  prompt: string;
  systemInstruction: string;
  timeoutMs: number;
}): Promise<string> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, params.timeoutMs);

  try {
    const response = await params.ai.models.generateContent({
      model: params.model,
      contents: params.prompt,
      config: {
        abortSignal: controller.signal,
        thinkingConfig: { thinkingLevel: params.thinkingLevel },
        systemInstruction: params.systemInstruction,
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              question: {
                type: Type.STRING,
                description: 'The multiple-choice question text.',
              },
              options: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: 'Exactly 4 distinct answer choices.',
              },
              correctAnswer: {
                type: Type.STRING,
                description: 'The exact text of the single correct option from options.',
              },
              explanation: {
                type: Type.STRING,
                description: 'Brief explanation of why the correct answer is right based on the document.',
              },
              sourcePage: {
                type: Type.INTEGER,
                description: 'The primary page number in the material supporting this question.',
              },
            },
            required: ['question', 'options', 'correctAnswer', 'explanation'],
          },
        },
      },
    });
    return response.text ?? '';
  } catch (err) {
    if (timedOut || (err instanceof Error && err.name === 'AbortError')) {
      throw new QuizGenerationError(
        `Gemini quiz request timed out after ${params.timeoutMs}ms.`,
        { statusCode: 504, category: 'TIMEOUT', retryable: true }
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function generateQuizFromContext(params: {
  documentTitle: string;
  contextChunks: Array<{ pageNumber: number; content: string }>;
  numQuestions: AllowedQuizQuestionCount;
  difficulty: 'easy' | 'medium' | 'hard';
  onStatus?: (event: QuizStatusEvent) => void;
  _modelCaller?: QuizModelCaller;
  _backoffDelaysMs?: readonly number[];
  _overallDeadlineMs?: number;
}): Promise<GeneratedQuizQuestion[]> {
  const {
    documentTitle,
    contextChunks,
    numQuestions,
    difficulty,
    onStatus,
    _modelCaller = callQuizModel,
    _backoffDelaysMs = RETRY_BACKOFF_DELAYS_MS,
    _overallDeadlineMs = OVERALL_QUIZ_DEADLINE_MS,
  } = params;

  if (!ALLOWED_QUIZ_QUESTION_COUNTS.includes(numQuestions)) {
    throw new QuizGenerationError(
      `Unsupported number of questions: ${numQuestions}. Allowed values are 5, 10, 15, or 20.`,
      { statusCode: 400, category: 'INVALID_REQUEST', retryable: false }
    );
  }

  const ai = getAiClient();

  const formattedContext = contextChunks
    .map((c) => `[Page ${c.pageNumber}]\n${c.content}`)
    .join('\n\n');

  const difficultyGuidance =
    difficulty === 'easy'
      ? 'Focus on foundational definitions, key terms, and direct facts stated in the material.'
      : difficulty === 'medium'
        ? 'Focus on conceptual understanding, relationships between ideas, and applied comprehension.'
        : 'Focus on deeper synthesis, subtle distinctions, edge cases, and multi-step reasoning grounded in the text.';

  const prompt = `Document: "${documentTitle}"
Difficulty: ${difficulty} (${difficultyGuidance})
Number of questions requested: ${numQuestions}

Study Material:
${formattedContext}

Generate EXACTLY ${numQuestions} distinct multiple-choice questions (strictly ${numQuestions} items in the JSON array) grounded in the study material above. Do not invent facts outside the provided excerpts.`;

  const systemInstruction =
    `You are an academic assessment generator. Create rigorous, distinct multiple-choice questions strictly from the provided study material. Return a JSON array of EXACTLY ${numQuestions} objects. Each object MUST have: question (string), options (array of exactly 4 distinct strings), correctAnswer (string matching one of the 4 options verbatim), explanation (concise 1-2 sentence explanation grounded in the text), and sourcePage (integer).`;

  const startedAt = Date.now();
  const deadlineAt = startedAt + _overallDeadlineMs;
  const perAttemptTimeoutMs = getPerAttemptTimeoutMs(numQuestions);

  const modelStages: Array<{
    model: QuizModelId;
    thinkingLevel: ThinkingLevel;
    maxRetries: number;
  }> = [
    { model: PRIMARY_QUIZ_MODEL, thinkingLevel: ThinkingLevel.LOW, maxRetries: MAX_PRIMARY_RETRIES },
    { model: FALLBACK_QUIZ_MODEL, thinkingLevel: ThinkingLevel.MINIMAL, maxRetries: MAX_FALLBACK_RETRIES },
  ];

  let globalAttempt = 0;
  let lastClassifiedError: QuizGenerationError | null = null;

  for (let stageIdx = 0; stageIdx < modelStages.length; stageIdx++) {
    const stage = modelStages[stageIdx];
    const maxAttemptsForStage = 1 + stage.maxRetries;

    for (let stageAttempt = 0; stageAttempt < maxAttemptsForStage; stageAttempt++) {
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs < MIN_REMAINING_FOR_ATTEMPT_MS) {
        console.error(
          `[Quiz] Final result: FAILED (overall deadline exhausted after ${Date.now() - startedAt}ms, attempts=${globalAttempt})`
        );
        throw (
          lastClassifiedError ??
          new QuizGenerationError(
            'Quiz generation exceeded the server time limit. Please retry.',
            { statusCode: 504, category: 'TIMEOUT', retryable: true }
          )
        );
      }

      globalAttempt++;
      const attemptTimeoutMs = Math.min(perAttemptTimeoutMs, remainingMs);

      if (globalAttempt === 1) {
        onStatus?.({ state: 'generating', attempt: globalAttempt, model: stage.model });
      }

      console.info(
        `[Quiz] Attempt ${globalAttempt} started (model=${stage.model}, stageAttempt=${stageAttempt + 1}/${maxAttemptsForStage}, timeoutMs=${attemptTimeoutMs})`
      );

      const attemptStartedAt = Date.now();
      try {
        const rawText = await _modelCaller({
          ai,
          model: stage.model,
          thinkingLevel: stage.thinkingLevel,
          prompt,
          systemInstruction,
          timeoutMs: attemptTimeoutMs,
        });
        const responseTimeMs = Date.now() - attemptStartedAt;
        console.info(
          `[Quiz] Attempt ${globalAttempt} response (model=${stage.model}, status=200, responseTimeMs=${responseTimeMs}, chars=${rawText.length})`
        );

        const validated = validateQuizPayload(rawText, numQuestions);
        console.info(
          `[Quiz] Final result: SUCCESS (model=${stage.model}, attempt=${globalAttempt}, count=${validated.length}, difficulty=${difficulty}, totalDurationMs=${Date.now() - startedAt})`
        );
        return validated;
      } catch (err) {
        const responseTimeMs = Date.now() - attemptStartedAt;
        const classified = classifyGeminiError(err);
        lastClassifiedError = classified;

        console.error(
          `[Quiz] Attempt ${globalAttempt} failed (model=${stage.model}, status=${classified.statusCode}, category=${classified.category}, retryable=${classified.retryable}, responseTimeMs=${responseTimeMs}, message="${classified.message}")`
        );

        if (!classified.retryable) {
          const hasFallbackStage = stageIdx < modelStages.length - 1;
          if (classified.category === 'RATE_LIMIT' && hasFallbackStage) {
            const nextModel = modelStages[stageIdx + 1].model;
            console.warn(
              `[Quiz] Primary model quota exceeded (429). Switching directly to fallback model=${nextModel} without retrying primary.`
            );
            onStatus?.({
              state: 'retrying',
              attempt: globalAttempt + 1,
              model: nextModel,
              httpStatus: classified.statusCode,
              delayMs: 0,
            });
            break; // Exit primary stage immediately (no retries on exhausted model) and enter fallback stage
          }

          console.error(
            `[Quiz] Final result: FAILED (non-retryable status=${classified.statusCode}, attempts=${globalAttempt}, totalDurationMs=${Date.now() - startedAt})`
          );
          throw classified;
        }

        const hasMoreRetriesInStage = stageAttempt < stage.maxRetries;
        const hasFallbackStage = stageIdx < modelStages.length - 1;

        if (!hasMoreRetriesInStage && !hasFallbackStage) {
          break;
        }

        const baseDelay = hasMoreRetriesInStage
          ? (_backoffDelaysMs[stageAttempt] ?? _backoffDelaysMs[_backoffDelaysMs.length - 1])
          : _backoffDelaysMs[0];
        const delayMs = computeBackoffWithJitter(baseDelay);
        const remainingAfterDelay = deadlineAt - Date.now() - delayMs;

        if (remainingAfterDelay < MIN_REMAINING_FOR_ATTEMPT_MS) {
          console.error(
            `[Quiz] Final result: FAILED (insufficient deadline remaining for retry delayMs=${delayMs}, attempts=${globalAttempt}, totalDurationMs=${Date.now() - startedAt})`
          );
          throw classified;
        }

        const nextModel = hasMoreRetriesInStage ? stage.model : modelStages[stageIdx + 1].model;
        console.info(
          `[Quiz] Retry scheduled (nextAttempt=${globalAttempt + 1}, nextModel=${nextModel}, httpStatus=${classified.statusCode}, delayMs=${delayMs})`
        );
        onStatus?.({
          state: 'retrying',
          attempt: globalAttempt + 1,
          model: nextModel,
          httpStatus: classified.statusCode,
          delayMs,
        });

        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  console.error(
    `[Quiz] Final result: FAILED (all models and retries exhausted, status=${lastClassifiedError?.statusCode ?? 503}, attempts=${globalAttempt}, totalDurationMs=${Date.now() - startedAt})`
  );
  throw (
    lastClassifiedError ??
    new QuizGenerationError(
      'All Gemini quiz models are temporarily unavailable (503). Please try again shortly.',
      { statusCode: 503, category: 'UNAVAILABLE', retryable: true }
    )
  );
}

// ---------- Gemini Vision OCR for Scanned PDFs ----------

export async function ocrPdfPageImageWithGemini(params: {
  imageBase64: string;
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
  pageNumber: number;
  totalPages: number;
}): Promise<{ pageNumber: number; text: string }> {
  const ai = getAiClient();
  const { imageBase64, mimeType, pageNumber, totalPages } = params;

  const cleanBase64 = imageBase64.replace(/^data:[^;]+;base64,/, '').trim();
  if (!cleanBase64) {
    throw new Error(`OCR image data for page ${pageNumber} was empty.`);
  }

  const imagePart = {
    inlineData: {
      mimeType,
      data: cleanBase64,
    },
  };
  const textPart = {
    text: `Perform accurate OCR on page ${pageNumber} of ${totalPages} from this scanned study document. Transcribe all legible text verbatim, preserving headings, bullet points, paragraphs, and table text as clean plain text. Do not summarize, comment, or add markdown code fences. If the page is completely blank or contains no readable text, return an empty string.`,
  };

  const models: Array<{ model: QuizModelId; thinkingLevel: ThinkingLevel }> = [
    { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.LOW },
    { model: 'gemini-3.5-flash-lite', thinkingLevel: ThinkingLevel.MINIMAL },
  ];

  let lastError: unknown = null;
  for (const stage of models) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 35_000);
      try {
        const response = await ai.models.generateContent({
          model: stage.model,
          contents: { parts: [imagePart, textPart] },
          config: {
            abortSignal: controller.signal,
            thinkingConfig: { thinkingLevel: stage.thinkingLevel },
            systemInstruction:
              'You are a high-precision OCR engine for scanned academic documents. Output ONLY the transcribed plain text from the page image.',
          },
        });
        const extracted = (response.text ?? '')
          .replace(/\r\n/g, '\n')
          .replace(/\n{3,}/g, '\n\n')
          .trim();
        return { pageNumber, text: extracted };
      } catch (err) {
        lastError = err;
        const classified = classifyGeminiError(err);
        if (!classified.retryable) {
          if (classified.category === 'RATE_LIMIT') break;
          throw new Error(`OCR failed on page ${pageNumber}: ${classified.message}`);
        }
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 1500 + Math.floor(Math.random() * 400)));
        }
      } finally {
        clearTimeout(timer);
      }
    }
  }

  const detail = lastError ? classifyGeminiError(lastError).message : 'OCR service unavailable.';
  throw new Error(`OCR failed on page ${pageNumber}: ${detail}`);
}

export async function ocrPdfBufferWithGemini(
  pdfBuffer: Buffer
): Promise<Array<{ pageNumber: number; text: string }>> {
  const ai = getAiClient();
  const base64Pdf = pdfBuffer.toString('base64');

  const pdfPart = {
    inlineData: {
      mimeType: 'application/pdf',
      data: base64Pdf,
    },
  };
  const textPart = {
    text: 'This PDF is scanned and contains no embedded text layer. Perform OCR page by page on every page of the document and return a JSON array of objects, each with "pageNumber" (1-based integer) and "text" (the verbatim extracted plain text for that page). Skip completely blank pages.',
  };

  const models: Array<{ model: QuizModelId; thinkingLevel: ThinkingLevel }> = [
    { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.LOW },
    { model: 'gemini-3.5-flash-lite', thinkingLevel: ThinkingLevel.MINIMAL },
  ];

  let lastError: unknown = null;
  for (const stage of models) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 90_000);
    try {
      const response = await ai.models.generateContent({
        model: stage.model,
        contents: { parts: [pdfPart, textPart] },
        config: {
          abortSignal: controller.signal,
          thinkingConfig: { thinkingLevel: stage.thinkingLevel },
          systemInstruction:
            'You are a high-precision OCR engine for scanned PDF documents. Transcribe each page accurately and return JSON.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                pageNumber: { type: Type.INTEGER },
                text: { type: Type.STRING },
              },
              required: ['pageNumber', 'text'],
            },
          },
        },
      });

      const parsed = JSON.parse(stripJsonFences(response.text ?? '[]')) as Array<{
        pageNumber?: unknown;
        text?: unknown;
      }>;
      if (Array.isArray(parsed)) {
        const cleanPages = parsed
          .map((p, idx) => ({
            pageNumber:
              typeof p.pageNumber === 'number' && Number.isInteger(p.pageNumber) && p.pageNumber >= 1
                ? p.pageNumber
                : idx + 1,
            text: typeof p.text === 'string' ? p.text.trim() : '',
          }))
          .filter((p) => p.text.length > 0);
        if (cleanPages.length > 0) {
          return cleanPages;
        }
      }
    } catch (err) {
      lastError = err;
    } finally {
      clearTimeout(timer);
    }
  }

  const detail = lastError ? classifyGeminiError(lastError).message : 'No readable text could be recognized via OCR.';
  throw new Error(`OCR failed for scanned PDF: ${detail}`);
}

// ---------- Document Summary Generation ----------

export interface GeneratedDocumentSummary {
  summary: string;
  keyPoints: string[];
}

export async function generateDocumentSummary(params: {
  documentTitle: string;
  contextChunks: Array<{ pageNumber: number; content: string }>;
}): Promise<GeneratedDocumentSummary> {
  const ai = getAiClient();
  const formattedContext = params.contextChunks
    .map((c) => `[Page ${c.pageNumber}]\n${c.content}`)
    .join('\n\n');

  const prompt = `Document: "${params.documentTitle}"\n\nStudy Material:\n${formattedContext}\n\nProvide a clear, concise summary (2-3 cohesive paragraphs) and 5 to 8 key bullet points with Page citations (e.g., "Page 3") grounded strictly in the material above.`;

  const systemInstruction =
    'You are an academic study assistant. Summarize the document strictly from the provided excerpts without inventing outside facts. Return valid JSON with "summary" (string) and "keyPoints" (array of 5 to 8 concise strings).';

  const models: Array<{ model: QuizModelId; thinkingLevel: ThinkingLevel }> = [
    { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.LOW },
    { model: 'gemini-3.5-flash-lite', thinkingLevel: ThinkingLevel.MINIMAL },
  ];

  let lastError: unknown = null;
  for (const stage of models) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 35_000);
    try {
      const response = await ai.models.generateContent({
        model: stage.model,
        contents: prompt,
        config: {
          abortSignal: controller.signal,
          thinkingConfig: { thinkingLevel: stage.thinkingLevel },
          systemInstruction,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              summary: {
                type: Type.STRING,
                description: 'A cohesive 2-3 paragraph overview of the document.',
              },
              keyPoints: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: '5 to 8 concise key takeaways with page citations when applicable.',
              },
            },
            required: ['summary', 'keyPoints'],
          },
        },
      });

      const parsed = JSON.parse(stripJsonFences(response.text ?? '{}')) as {
        summary?: unknown;
        keyPoints?: unknown;
      };
      const summaryText = typeof parsed.summary === 'string' ? parsed.summary.trim() : '';
      const keyPoints = Array.isArray(parsed.keyPoints)
        ? parsed.keyPoints
            .map((p) => (typeof p === 'string' ? p.trim() : ''))
            .filter((p) => p.length > 0)
            .slice(0, 12)
        : [];

      if (summaryText && keyPoints.length > 0) {
        return { summary: summaryText, keyPoints };
      }
      throw new Error('Summary response was incomplete.');
    } catch (err) {
      lastError = err;
    } finally {
      clearTimeout(timer);
    }
  }

  const detail = lastError ? classifyGeminiError(lastError).message : 'Summary generation failed.';
  throw new Error(detail);
}

// ---------- Flashcard Generation ----------

export interface GeneratedFlashcard {
  front: string;
  back: string;
  sourcePage: number;
}

export async function generateFlashcardsFromContext(params: {
  documentTitle: string;
  contextChunks: Array<{ pageNumber: number; content: string }>;
  count?: number;
}): Promise<GeneratedFlashcard[]> {
  const ai = getAiClient();
  const targetCount = Math.min(15, Math.max(5, params.count ?? 10));
  const formattedContext = params.contextChunks
    .map((c) => `[Page ${c.pageNumber}]\n${c.content}`)
    .join('\n\n');

  const prompt = `Document: "${params.documentTitle}"\n\nStudy Material:\n${formattedContext}\n\nGenerate ${targetCount} high-yield active-recall flashcards covering the most important concepts, definitions, processes, and relationships in the material above. Each flashcard must cite its sourcePage.`;

  const systemInstruction =
    `You are an academic flashcard creator. Generate ${targetCount} clear, distinct study flashcards strictly grounded in the provided excerpts. Each item must have "front" (concise question or term), "back" (clear, accurate answer/explanation), and "sourcePage" (1-based integer).`;

  const models: Array<{ model: QuizModelId; thinkingLevel: ThinkingLevel }> = [
    { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.LOW },
    { model: 'gemini-3.5-flash-lite', thinkingLevel: ThinkingLevel.MINIMAL },
  ];

  let lastError: unknown = null;
  for (const stage of models) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 40_000);
    try {
      const response = await ai.models.generateContent({
        model: stage.model,
        contents: prompt,
        config: {
          abortSignal: controller.signal,
          thinkingConfig: { thinkingLevel: stage.thinkingLevel },
          systemInstruction,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                front: { type: Type.STRING },
                back: { type: Type.STRING },
                sourcePage: { type: Type.INTEGER },
              },
              required: ['front', 'back', 'sourcePage'],
            },
          },
        },
      });

      const parsed = JSON.parse(stripJsonFences(response.text ?? '[]')) as Array<{
        front?: unknown;
        back?: unknown;
        sourcePage?: unknown;
      }>;
      if (Array.isArray(parsed)) {
        const cards = parsed
          .map((c) => ({
            front: typeof c.front === 'string' ? c.front.trim() : '',
            back: typeof c.back === 'string' ? c.back.trim() : '',
            sourcePage:
              typeof c.sourcePage === 'number' && Number.isInteger(c.sourcePage) && c.sourcePage >= 1
                ? c.sourcePage
                : 1,
          }))
          .filter((c) => c.front.length > 0 && c.back.length > 0)
          .slice(0, targetCount);
        if (cards.length > 0) {
          return cards;
        }
      }
      throw new Error('Flashcard response was empty.');
    } catch (err) {
      lastError = err;
    } finally {
      clearTimeout(timer);
    }
  }

  const detail = lastError ? classifyGeminiError(lastError).message : 'Flashcard generation failed.';
  throw new Error(detail);
}

// ---------- Weak-Area Practice Quiz Generation ----------

export interface MissedQuizTopic {
  question: string;
  correctAnswer: string;
  userAnswer: string;
  explanation?: string;
  sourcePage?: number;
}

export async function generateWeakAreaQuizFromContext(params: {
  documentTitle: string;
  missedItems: MissedQuizTopic[];
  contextChunks: Array<{ pageNumber: number; content: string }>;
  numQuestions: AllowedQuizQuestionCount;
  difficulty: 'easy' | 'medium' | 'hard';
  onStatus?: (event: QuizStatusEvent) => void;
}): Promise<GeneratedQuizQuestion[]> {
  const missedBlock = params.missedItems
    .slice(0, 12)
    .map(
      (item, idx) =>
        `${idx + 1}. Missed Question: ${item.question}\n   Student answered: "${item.userAnswer || '(blank)'}" | Correct answer: "${item.correctAnswer}"${item.sourcePage ? ` (Page ${item.sourcePage})` : ''}${item.explanation ? `\n   Concept note: ${item.explanation}` : ''}`
    )
    .join('\n\n');

  const formattedContext = params.contextChunks
    .map((c) => `[Page ${c.pageNumber}]\n${c.content}`)
    .join('\n\n');

  const ai = getAiClient();
  const prompt = `Document: "${params.documentTitle}"
Difficulty: ${params.difficulty}
Number of questions requested: ${params.numQuestions}

Topics / Questions the Student Previously Got Wrong:
${missedBlock}

Relevant Study Material:
${formattedContext}

Generate EXACTLY ${params.numQuestions} NEW, distinct multiple-choice practice questions (strictly ${params.numQuestions} items in the JSON array) specifically targeting the weak topics and misconceptions shown in the missed questions above, grounded in the study material. Do not repeat the exact wording of the previous questions; create fresh questions that test mastery of those same concepts.`;

  const systemInstruction = `You are a targeted academic tutor building a weak-area remediation quiz. Focus strictly on the concepts the student previously missed and ground every question in the provided study material. Return a JSON array of EXACTLY ${params.numQuestions} objects. Each object MUST have: question (string), options (array of exactly 4 distinct strings), correctAnswer (string matching one of the 4 options verbatim), explanation (concise 1-2 sentence explanation grounded in the text), and sourcePage (integer).`;

  const startedAt = Date.now();
  const deadlineAt = startedAt + OVERALL_QUIZ_DEADLINE_MS;
  const perAttemptTimeoutMs = getPerAttemptTimeoutMs(params.numQuestions);
  const modelStages: Array<{
    model: QuizModelId;
    thinkingLevel: ThinkingLevel;
    maxRetries: number;
  }> = [
    { model: PRIMARY_QUIZ_MODEL, thinkingLevel: ThinkingLevel.LOW, maxRetries: MAX_PRIMARY_RETRIES },
    { model: FALLBACK_QUIZ_MODEL, thinkingLevel: ThinkingLevel.MINIMAL, maxRetries: MAX_FALLBACK_RETRIES },
  ];

  let globalAttempt = 0;
  let lastClassifiedError: QuizGenerationError | null = null;

  for (let stageIdx = 0; stageIdx < modelStages.length; stageIdx++) {
    const stage = modelStages[stageIdx];
    const maxAttemptsForStage = 1 + stage.maxRetries;

    for (let stageAttempt = 0; stageAttempt < maxAttemptsForStage; stageAttempt++) {
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs < MIN_REMAINING_FOR_ATTEMPT_MS) {
        throw (
          lastClassifiedError ??
          new QuizGenerationError('Quiz generation exceeded the server time limit. Please retry.', {
            statusCode: 504,
            category: 'TIMEOUT',
            retryable: true,
          })
        );
      }

      globalAttempt++;
      if (globalAttempt === 1) {
        params.onStatus?.({ state: 'generating', attempt: globalAttempt, model: stage.model });
      }

      try {
        const rawText = await callQuizModel({
          ai,
          model: stage.model,
          thinkingLevel: stage.thinkingLevel,
          prompt,
          systemInstruction,
          timeoutMs: Math.min(perAttemptTimeoutMs, remainingMs),
        });
        return validateQuizPayload(rawText, params.numQuestions);
      } catch (err) {
        const classified = classifyGeminiError(err);
        lastClassifiedError = classified;
        if (!classified.retryable) {
          if (classified.category === 'RATE_LIMIT' && stageIdx < modelStages.length - 1) {
            break;
          }
          throw classified;
        }
        const hasMoreInStage = stageAttempt < stage.maxRetries;
        const hasFallback = stageIdx < modelStages.length - 1;
        if (!hasMoreInStage && !hasFallback) break;
        const baseDelay = hasMoreInStage
          ? (RETRY_BACKOFF_DELAYS_MS[stageAttempt] ?? RETRY_BACKOFF_DELAYS_MS[RETRY_BACKOFF_DELAYS_MS.length - 1])
          : RETRY_BACKOFF_DELAYS_MS[0];
        const delayMs = computeBackoffWithJitter(baseDelay);
        if (deadlineAt - Date.now() - delayMs < MIN_REMAINING_FOR_ATTEMPT_MS) {
          throw classified;
        }
        const nextModel = hasMoreInStage ? stage.model : modelStages[stageIdx + 1].model;
        params.onStatus?.({
          state: 'retrying',
          attempt: globalAttempt + 1,
          model: nextModel,
          httpStatus: classified.statusCode,
          delayMs,
        });
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }

  throw (
    lastClassifiedError ??
    new QuizGenerationError('Unable to generate weak-area practice quiz right now. Please try again.', {
      statusCode: 503,
      category: 'UNAVAILABLE',
      retryable: true,
    })
  );
}

// ---------- RAG Evaluation & Grading ----------

export type EvaluationVerdict = 'correct' | 'partly_correct' | 'wrong';

export interface EvaluationGradeResult {
  verdict: EvaluationVerdict;
  score: 1 | 0.5 | 0;
  reason: string;
}

export async function generateRagAnswerOnce(params: {
  question: string;
  chunks: RetrievedChunk[];
}): Promise<string> {
  const ai = getAiClient();
  const { question, chunks } = params;

  const contextBlock = chunks
    .map((chunk, idx) => `[Excerpt ${idx + 1} | Page ${chunk.pageNumber}]\n${chunk.content}`)
    .join('\n\n---\n\n');

  const prompt = `Retrieved document context:\n${contextBlock}\n\nStudent question: ${question}`;
  const systemInstruction =
    'Answer strictly and ONLY from the retrieved document context provided above. Never use outside knowledge, assumptions, or facts not present in the retrieved excerpts. If the answer is not in the retrieved document context, clearly state that the document does not contain that information. When the context supports an answer, be clear, concise, and cite exact source page numbers inline (for example: Page 4).';

  const stages: Array<{ model: QuizModelId; thinkingLevel: ThinkingLevel }> = [
    { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.LOW },
    { model: 'gemini-3.5-flash-lite', thinkingLevel: ThinkingLevel.MINIMAL },
  ];

  let lastError: QuizGenerationError | null = null;
  for (let stageIdx = 0; stageIdx < stages.length; stageIdx++) {
    const stage = stages[stageIdx];
    for (let attempt = 0; attempt < 2; attempt++) {
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, 25_000);

      try {
        const resp = await ai.models.generateContent({
          model: stage.model,
          contents: prompt,
          config: {
            abortSignal: controller.signal,
            thinkingConfig: { thinkingLevel: stage.thinkingLevel },
            systemInstruction,
          },
        });
        const text = (resp.text ?? '').trim();
        return text || "I couldn't find the answer to that in this document.";
      } catch (err) {
        const wrapped =
          timedOut || (err instanceof Error && err.name === 'AbortError')
            ? new QuizGenerationError('RAG answer generation timed out.', {
                statusCode: 504,
                category: 'TIMEOUT',
                retryable: true,
              })
            : classifyGeminiError(err);
        lastError = wrapped;
        if (!wrapped.retryable) {
          if (wrapped.category === 'RATE_LIMIT' && stageIdx < stages.length - 1) {
            break;
          }
          throw wrapped;
        }
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 1500 + Math.floor(Math.random() * 400)));
        }
      } finally {
        clearTimeout(timer);
      }
    }
  }

  throw (
    lastError ??
    new QuizGenerationError('Failed to generate RAG answer during evaluation.', {
      statusCode: 503,
      category: 'UNAVAILABLE',
      retryable: true,
    })
  );
}

export async function gradeEvaluationAnswer(params: {
  question: string;
  expectedAnswer: string;
  generatedAnswer: string;
}): Promise<EvaluationGradeResult> {
  const ai = getAiClient();
  const prompt = [
    `Question: ${params.question}`,
    `Expected Reference Answer: ${params.expectedAnswer}`,
    `Generated RAG Answer: ${params.generatedAnswer}`,
    'Grade the Generated RAG Answer strictly against the Expected Reference Answer as one of: "correct", "partly_correct", or "wrong", and explain briefly why.',
  ].join('\n\n');

  const systemInstruction = `You are a strict, consistent academic evaluator grading an AI study assistant's RAG response against an expected reference answer.
Rubric:
- "correct": The generated answer accurately conveys all key facts/concepts in the expected answer without contradicting it (extra helpful context from the document is fine).
- "partly_correct": The generated answer captures part of the expected answer accurately, but misses key details, is incomplete, or contains minor vagueness.
- "wrong": The generated answer is factually incorrect, contradicts the expected answer, misses the core point, or claims the document lacks the answer when it should answer it.

Return JSON with "verdict" ("correct" | "partly_correct" | "wrong") and "reason" (1 concise sentence explaining the grade).`;

  const stages: Array<{ model: QuizModelId; thinkingLevel: ThinkingLevel }> = [
    { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.LOW },
    { model: 'gemini-3.5-flash-lite', thinkingLevel: ThinkingLevel.MINIMAL },
  ];

  let lastError: QuizGenerationError | null = null;
  for (let stageIdx = 0; stageIdx < stages.length; stageIdx++) {
    const stage = stages[stageIdx];
    for (let attempt = 0; attempt < 2; attempt++) {
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, 20_000);

      try {
        const resp = await ai.models.generateContent({
          model: stage.model,
          contents: prompt,
          config: {
            abortSignal: controller.signal,
            thinkingConfig: { thinkingLevel: stage.thinkingLevel },
            systemInstruction,
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                verdict: {
                  type: Type.STRING,
                  description: 'Exact verdict string: "correct", "partly_correct", or "wrong".',
                },
                reason: {
                  type: Type.STRING,
                  description: 'Brief 1-sentence justification for the verdict.',
                },
              },
              required: ['verdict', 'reason'],
            },
          },
        });

        const parsed = JSON.parse(stripJsonFences(resp.text ?? '{}')) as {
          verdict?: unknown;
          reason?: unknown;
        };

        const rawVerdict = typeof parsed.verdict === 'string' ? parsed.verdict.trim().toLowerCase() : '';
        const verdict: EvaluationVerdict =
          rawVerdict === 'correct'
            ? 'correct'
            : rawVerdict === 'partly_correct' || rawVerdict === 'partly correct'
              ? 'partly_correct'
              : 'wrong';
        const score: 1 | 0.5 | 0 =
          verdict === 'correct' ? 1 : verdict === 'partly_correct' ? 0.5 : 0;
        const reason =
          typeof parsed.reason === 'string' && parsed.reason.trim().length > 0
            ? parsed.reason.trim().slice(0, 900)
            : verdict === 'correct'
              ? 'Matches expected answer.'
              : verdict === 'partly_correct'
                ? 'Partially matches expected answer.'
                : 'Does not match expected answer.';

        return { verdict, score, reason };
      } catch (err) {
        const wrapped =
          timedOut || (err instanceof Error && err.name === 'AbortError')
            ? new QuizGenerationError('Evaluation grading timed out.', {
                statusCode: 504,
                category: 'TIMEOUT',
                retryable: true,
              })
            : classifyGeminiError(err);
        lastError = wrapped;
        if (!wrapped.retryable) {
          if (wrapped.category === 'RATE_LIMIT' && stageIdx < stages.length - 1) {
            break;
          }
          throw wrapped;
        }
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 1500 + Math.floor(Math.random() * 400)));
        }
      } finally {
        clearTimeout(timer);
      }
    }
  }

  throw (
    lastError ??
    new QuizGenerationError('Failed to grade evaluation answer.', {
      statusCode: 503,
      category: 'UNAVAILABLE',
      retryable: true,
    })
  );
}
