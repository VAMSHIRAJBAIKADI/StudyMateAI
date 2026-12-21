import crypto from 'crypto';
import type { DocumentRow } from './db.ts';
import {
  classifySupabaseError,
  EMBEDDING_DIMENSIONS,
  formatPgvectorLiteral,
  isSupabaseConfigured,
  requireSupabaseAdmin,
  SupabaseVectorError,
} from './supabase.ts';

export { isSupabaseConfigured, SupabaseVectorError };

export interface VectorRecordInput {
  userId: string;
  documentId: string;
  pageNumber: number;
  chunkIndex: number;
  content: string;
  embedding: number[];
}

export interface RetrievedChunk {
  id: string;
  documentId: string;
  documentTitle?: string;
  filename?: string;
  pageNumber: number;
  chunkIndex: number;
  content: string;
  score: number;
}

interface SupabaseMatchRow {
  id: string;
  user_id: string;
  document_id: string;
  document_title: string | null;
  filename: string | null;
  page_number: number;
  chunk_index: number;
  chunk_text: string;
  similarity: number;
}

export interface DocumentInsertInput {
  id: string;
  userId: string;
  title: string;
  filename: string;
  fileType?: string;
  fileSize: number;
  pageCount: number;
  chunkCount: number;
  createdAt: string;
}

function validateVectorRecords(records: VectorRecordInput[]): number {
  if (records.length === 0) {
    throw new Error('Cannot store empty vector record set.');
  }
  const expectedDim = records[0].embedding.length;
  if (expectedDim !== EMBEDDING_DIMENSIONS) {
    throw new SupabaseVectorError(
      `Embedding dimension mismatch: pgvector schema expects ${EMBEDDING_DIMENSIONS} dimensions, received ${expectedDim}.`,
      { statusCode: 400, code: 'VECTOR_DIMENSION_MISMATCH' }
    );
  }

  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    if (!r.userId || !r.documentId) {
      throw new Error(`Vector record ${i} is missing userId or documentId.`);
    }
    if (!Number.isInteger(r.pageNumber) || r.pageNumber < 1) {
      throw new Error(`Vector record ${i} has invalid pageNumber (${r.pageNumber}).`);
    }
    if (!Number.isInteger(r.chunkIndex) || r.chunkIndex < 0) {
      throw new Error(`Vector record ${i} has invalid chunkIndex (${r.chunkIndex}).`);
    }
    if (typeof r.content !== 'string' || r.content.trim().length === 0) {
      throw new Error(`Vector record ${i} has empty chunk content.`);
    }
    if (!Array.isArray(r.embedding) || r.embedding.length !== expectedDim) {
      throw new Error(
        `Vector record ${i} has inconsistent dimensions (expected ${expectedDim}, got ${r.embedding?.length ?? 0}).`
      );
    }
  }

  return expectedDim;
}

const SUPABASE_INSERT_BATCH_SIZE = 50;

async function insertChunksIntoSupabase(
  records: VectorRecordInput[],
  meta?: { documentTitle?: string; filename?: string }
): Promise<string[]> {
  const supabase = requireSupabaseAdmin();
  const insertedIds: string[] = [];

  for (let i = 0; i < records.length; i += SUPABASE_INSERT_BATCH_SIZE) {
    const batch = records.slice(i, i + SUPABASE_INSERT_BATCH_SIZE);
    const payload = batch.map((item) => {
      const id = crypto.randomUUID();
      insertedIds.push(id);
      return {
        id,
        user_id: item.userId,
        document_id: item.documentId,
        document_title: meta?.documentTitle ?? null,
        filename: meta?.filename ?? null,
        page_number: item.pageNumber,
        chunk_index: item.chunkIndex,
        chunk_text: item.content,
        embedding: formatPgvectorLiteral(item.embedding),
      };
    });

    const { error } = await supabase.from('document_chunks').insert(payload);
    if (error) {
      const userId = records[0]?.userId;
      const documentId = records[0]?.documentId;
      if (userId && documentId && i > 0) {
        await supabase
          .from('document_chunks')
          .delete()
          .eq('user_id', userId)
          .eq('document_id', documentId);
      }
      throw classifySupabaseError(error, 'chunk insert');
    }
  }

  return insertedIds;
}

export async function saveDocumentWithVectors(
  docInput: DocumentInsertInput,
  records: VectorRecordInput[]
): Promise<DocumentRow> {
  if (records.length !== docInput.chunkCount) {
    throw new Error(
      `Vector count (${records.length}) does not match chunk count (${docInput.chunkCount}).`
    );
  }

  const expectedDim = validateVectorRecords(records);
  const supabase = requireSupabaseAdmin();

  const documentRow: DocumentRow = {
    id: docInput.id,
    user_id: docInput.userId,
    title: docInput.title,
    filename: docInput.filename,
    file_type: docInput.fileType || 'pdf',
    file_size: docInput.fileSize,
    page_count: docInput.pageCount,
    chunk_count: docInput.chunkCount,
    created_at: docInput.createdAt,
  };

  const { error: docError } = await supabase.from('documents').insert(documentRow);
  if (docError) {
    throw classifySupabaseError(docError, 'document insert');
  }

  try {
    await insertChunksIntoSupabase(records, {
      documentTitle: docInput.title,
      filename: docInput.filename,
    });
  } catch (chunkErr) {
    // Compensating rollback so we never leave an orphaned document row without chunks.
    await supabase
      .from('document_chunks')
      .delete()
      .eq('user_id', docInput.userId)
      .eq('document_id', docInput.id);
    await supabase
      .from('documents')
      .delete()
      .eq('id', docInput.id)
      .eq('user_id', docInput.userId);
    throw chunkErr;
  }

  console.info(
    `[VectorStore] Saved document=${docInput.id} with ${records.length} chunk-vector records (dimensions=${expectedDim}, backend=supabase-pgvector).`
  );

  return documentRow;
}

export async function upsertDocumentVectors(records: VectorRecordInput[]): Promise<void> {
  if (records.length === 0) return;
  validateVectorRecords(records);
  await insertChunksIntoSupabase(records);
}

const BM25_STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'but', 'by', 'can', 'could', 'did', 'do', 'does',
  'for', 'from', 'had', 'has', 'have', 'he', 'her', 'here', 'his', 'how', 'i', 'if', 'in', 'into',
  'is', 'it', 'its', 'me', 'my', 'no', 'not', 'of', 'on', 'or', 'our', 'out', 'she', 'should',
  'so', 'some', 'such', 'that', 'the', 'their', 'them', 'then', 'there', 'these', 'they', 'this',
  'those', 'to', 'too', 'us', 'was', 'we', 'were', 'what', 'when', 'where', 'which', 'who', 'why',
  'will', 'with', 'would', 'you', 'your',
]);

function tokenizeForBm25(text: string): string[] {
  const rawTokens = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2 || /^\d$/.test(t));

  const filtered = rawTokens.filter((t) => !BM25_STOPWORDS.has(t));
  return filtered.length > 0 ? filtered : rawTokens;
}

export function computeBm25Scores(queryText: string, documents: string[]): number[] {
  const n = documents.length;
  if (n === 0) return [];

  const queryTerms = Array.from(new Set(tokenizeForBm25(queryText)));
  if (queryTerms.length === 0) {
    return new Array(n).fill(0);
  }

  const docTokenLists = documents.map((doc) => tokenizeForBm25(doc));
  const avgdl =
    docTokenLists.reduce((sum, tokens) => sum + tokens.length, 0) / Math.max(1, n);

  const termFreqMaps = docTokenLists.map((tokens) => {
    const tf = new Map<string, number>();
    for (const token of tokens) {
      tf.set(token, (tf.get(token) ?? 0) + 1);
    }
    return { tf, dl: tokens.length };
  });

  const dfMap = new Map<string, number>();
  for (const term of queryTerms) {
    let df = 0;
    for (const entry of termFreqMaps) {
      if ((entry.tf.get(term) ?? 0) > 0) {
        df++;
      }
    }
    dfMap.set(term, df);
  }

  const k1 = 1.5;
  const b = 0.75;
  const normalizedQueryPhrase = queryText
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return termFreqMaps.map((entry, idx) => {
    if (entry.dl === 0) return 0;
    let bm25 = 0;
    for (const term of queryTerms) {
      const tf = entry.tf.get(term) ?? 0;
      if (tf === 0) continue;
      const df = dfMap.get(term) ?? 0;
      const idf = Math.log((n - df + 0.5) / (df + 0.5) + 1);
      const numerator = tf * (k1 + 1);
      const denominator = tf + k1 * (1 - b + b * (entry.dl / Math.max(1, avgdl)));
      bm25 += idf * (numerator / denominator);
    }

    if (normalizedQueryPhrase.length >= 6 && queryTerms.length >= 2) {
      const normalizedDoc = documents[idx]
        .toLowerCase()
        .replace(/[^a-z0-9\s]+/g, ' ')
        .replace(/\s+/g, ' ');
      if (normalizedDoc.includes(normalizedQueryPhrase)) {
        bm25 *= 1.25;
      }
    }

    return bm25;
  });
}

interface HybridCandidateItem {
  id: string;
  documentId: string;
  documentTitle?: string;
  filename?: string;
  pageNumber: number;
  chunkIndex: number;
  content: string;
  vectorScore: number;
}

function fuseHybridCandidates(
  candidates: HybridCandidateItem[],
  queryText: string,
  topK: number
): RetrievedChunk[] {
  if (candidates.length === 0) return [];

  const vectorScores = candidates.map((c) => Math.max(0, c.vectorScore));
  const bm25Scores = computeBm25Scores(
    queryText,
    candidates.map((c) => c.content)
  );

  const vectorOrder = candidates
    .map((_, idx) => ({ idx, score: vectorScores[idx] }))
    .sort((a, b) => b.score - a.score);
  const vectorRanks = new Array<number>(candidates.length);
  vectorOrder.forEach((item, rank) => {
    vectorRanks[item.idx] = rank + 1;
  });

  const maxBm25 = Math.max(0, ...bm25Scores);
  const bm25Order = candidates
    .map((_, idx) => ({ idx, score: bm25Scores[idx] }))
    .sort((a, b) => b.score - a.score);
  const bm25Ranks = new Array<number>(candidates.length);
  bm25Order.forEach((item, rank) => {
    bm25Ranks[item.idx] = rank + 1;
  });

  const minVec = Math.min(...vectorScores);
  const maxVec = Math.max(...vectorScores);
  const vecRange = maxVec - minVec;

  const rrfK = 60;
  const maxPossibleRrf = 2 / (rrfK + 1);

  const combined = candidates.map((cand, idx) => {
    const normVec =
      vecRange > 1e-6 ? (vectorScores[idx] - minVec) / vecRange : vectorScores[idx];
    const normBm25 = maxBm25 > 0 ? bm25Scores[idx] / maxBm25 : 0;

    const rrf =
      1 / (rrfK + vectorRanks[idx]) +
      (bm25Scores[idx] > 0 ? 1 / (rrfK + bm25Ranks[idx]) : 0);
    const normRrf = rrf / maxPossibleRrf;

    const hybridScore =
      maxBm25 > 0
        ? 0.52 * normVec + 0.33 * normBm25 + 0.15 * normRrf
        : 0.8 * normVec + 0.2 * normRrf;

    return {
      id: cand.id,
      documentId: cand.documentId,
      documentTitle: cand.documentTitle,
      filename: cand.filename,
      pageNumber: cand.pageNumber,
      chunkIndex: cand.chunkIndex,
      content: cand.content,
      score: Number(hybridScore.toFixed(4)),
    };
  });

  combined.sort((a, b) => b.score - a.score);
  return combined.slice(0, topK);
}

async function querySupabaseVectorMatches(params: {
  userId: string;
  documentId: string | null;
  queryEmbedding: number[];
  matchCount: number;
}): Promise<SupabaseMatchRow[]> {
  const supabase = requireSupabaseAdmin();
  const vectorLiteral = formatPgvectorLiteral(params.queryEmbedding);
  const { data, error } = await supabase.rpc('match_document_chunks', {
    p_user_id: params.userId,
    p_query_embedding: vectorLiteral,
    p_document_id: params.documentId,
    p_match_count: Math.min(50, Math.max(1, params.matchCount)),
  });

  if (error) {
    throw classifySupabaseError(error, 'similarity search');
  }

  return Array.isArray(data) ? (data as SupabaseMatchRow[]) : [];
}

function mapSupabaseMatchesToRetrieved(rows: SupabaseMatchRow[]): RetrievedChunk[] {
  return rows.map((row) => ({
    id: String(row.id),
    documentId: String(row.document_id),
    documentTitle: row.document_title ?? undefined,
    filename: row.filename ?? undefined,
    pageNumber: Number(row.page_number),
    chunkIndex: Number(row.chunk_index),
    content: String(row.chunk_text),
    score: Number(Number(row.similarity ?? 0).toFixed(4)),
  }));
}

export async function queryHybridTopChunks(
  userId: string,
  documentId: string,
  queryText: string,
  queryEmbedding: number[],
  topK = 10
): Promise<RetrievedChunk[]> {
  const matches = await querySupabaseVectorMatches({
    userId,
    documentId,
    queryEmbedding,
    matchCount: Math.max(topK * 4, 40),
  });

  if (matches.length === 0) return [];

  const candidates: HybridCandidateItem[] = matches.map((row) => ({
    id: String(row.id),
    documentId: String(row.document_id),
    documentTitle: row.document_title ?? undefined,
    filename: row.filename ?? undefined,
    pageNumber: Number(row.page_number),
    chunkIndex: Number(row.chunk_index),
    content: String(row.chunk_text),
    vectorScore: Number(row.similarity ?? 0),
  }));

  return fuseHybridCandidates(candidates, queryText, topK);
}

export async function queryHybridTopChunksAcrossAllDocuments(
  userId: string,
  queryText: string,
  queryEmbedding: number[],
  topK = 10
): Promise<RetrievedChunk[]> {
  const matches = await querySupabaseVectorMatches({
    userId,
    documentId: null,
    queryEmbedding,
    matchCount: Math.max(topK * 4, 40),
  });

  if (matches.length === 0) return [];

  const candidates: HybridCandidateItem[] = matches.map((row) => ({
    id: String(row.id),
    documentId: String(row.document_id),
    documentTitle: row.document_title ?? undefined,
    filename: row.filename ?? undefined,
    pageNumber: Number(row.page_number),
    chunkIndex: Number(row.chunk_index),
    content: String(row.chunk_text),
    vectorScore: Number(row.similarity ?? 0),
  }));

  return fuseHybridCandidates(candidates, queryText, topK);
}

export async function queryTopChunks(
  userId: string,
  documentId: string,
  queryEmbedding: number[],
  topK = 4
): Promise<RetrievedChunk[]> {
  const matches = await querySupabaseVectorMatches({
    userId,
    documentId,
    queryEmbedding,
    matchCount: topK,
  });

  return mapSupabaseMatchesToRetrieved(matches);
}

export async function getDocumentChunksForUser(
  userId: string,
  documentId: string
): Promise<Array<{ page_number: number; chunk_index: number; content: string }>> {
  const supabase = requireSupabaseAdmin();
  const { data, error } = await supabase
    .from('document_chunks')
    .select('page_number, chunk_index, chunk_text')
    .eq('user_id', userId)
    .eq('document_id', documentId)
    .order('page_number', { ascending: true })
    .order('chunk_index', { ascending: true });

  if (error) {
    throw classifySupabaseError(error, 'chunk lookup');
  }

  return (data ?? []).map((row) => ({
    page_number: Number(row.page_number),
    chunk_index: Number(row.chunk_index),
    content: String(row.chunk_text),
  }));
}

export async function getDocumentChunksByPagesForUser(
  userId: string,
  documentId: string,
  pages: number[],
  limit = 12
): Promise<Array<{ page_number: number; chunk_index: number; content: string }>> {
  if (pages.length === 0) return [];
  const supabase = requireSupabaseAdmin();

  const { data, error } = await supabase
    .from('document_chunks')
    .select('page_number, chunk_index, chunk_text')
    .eq('user_id', userId)
    .eq('document_id', documentId)
    .in('page_number', pages)
    .order('page_number', { ascending: true })
    .order('chunk_index', { ascending: true })
    .limit(limit);

  if (error) {
    throw classifySupabaseError(error, 'page chunk lookup');
  }

  return (data ?? []).map((row) => ({
    page_number: Number(row.page_number),
    chunk_index: Number(row.chunk_index),
    content: String(row.chunk_text),
  }));
}

export async function getDocumentChunkCountForUser(
  userId: string,
  documentId: string
): Promise<number> {
  const supabase = requireSupabaseAdmin();
  const { count, error } = await supabase
    .from('document_chunks')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)
    .eq('document_id', documentId);

  if (error) {
    throw classifySupabaseError(error, 'chunk count lookup');
  }

  return count ?? 0;
}

export async function deleteDocumentVectors(
  userId: string,
  documentId: string
): Promise<void> {
  const supabase = requireSupabaseAdmin();
  const { error } = await supabase
    .from('document_chunks')
    .delete()
    .eq('user_id', userId)
    .eq('document_id', documentId);

  if (error) {
    throw classifySupabaseError(error, 'vector delete');
  }
}
