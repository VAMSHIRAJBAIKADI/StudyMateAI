import crypto from 'crypto';
import { db, type ChunkRow } from './db.ts';
import {
  classifySupabaseError,
  EMBEDDING_DIMENSIONS,
  formatPgvectorLiteral,
  getSupabaseAdmin,
  isSupabaseConfigured,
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

function cosineSimilarity(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;

  let dot = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < len; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }

  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom === 0) return 0;
  return dot / denom;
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
  if (expectedDim === 0) {
    throw new Error('Vector embedding dimensions must be greater than zero.');
  }
  if (isSupabaseConfigured() && expectedDim !== EMBEDDING_DIMENSIONS) {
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
  const supabase = getSupabaseAdmin();
  if (!supabase) return [];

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
      // Best-effort cleanup of earlier batches for this document if a later batch fails
      const userId = records[0]?.userId;
      const documentId = records[0]?.documentId;
      if (userId && documentId && i > 0) {
        await supabase
          .from('document_chunks')
          .delete()
          .eq('user_id', userId)
          .eq('document_id', documentId);
      }
      throw classifySupabaseError(error, 'insert');
    }
  }

  return insertedIds;
}

export async function saveDocumentWithVectors(
  docInput: DocumentInsertInput,
  records: VectorRecordInput[]
): Promise<void> {
  if (records.length !== docInput.chunkCount) {
    throw new Error(
      `Vector count (${records.length}) does not match chunk count (${docInput.chunkCount}).`
    );
  }

  const expectedDim = validateVectorRecords(records);
  const supabase = getSupabaseAdmin();
  let chunkIds: string[] = [];

  if (supabase) {
    chunkIds = await insertChunksIntoSupabase(records, {
      documentTitle: docInput.title,
      filename: docInput.filename,
    });
  } else {
    chunkIds = records.map(() => crypto.randomUUID());
  }

  const insertDocStmt = db.prepare(`
    INSERT INTO documents (id, user_id, title, filename, file_type, file_size, page_count, chunk_count, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertChunkStmt = db.prepare(`
    INSERT INTO document_chunks (id, user_id, document_id, page_number, chunk_index, content, embedding)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  const saveAll = db.transaction(() => {
    insertDocStmt.run(
      docInput.id,
      docInput.userId,
      docInput.title,
      docInput.filename,
      docInput.fileType || 'pdf',
      docInput.fileSize,
      docInput.pageCount,
      docInput.chunkCount,
      docInput.createdAt
    );

    for (let i = 0; i < records.length; i++) {
      const item = records[i];
      const id = chunkIds[i] || crypto.randomUUID();
      insertChunkStmt.run(
        id,
        item.userId,
        item.documentId,
        item.pageNumber,
        item.chunkIndex,
        item.content,
        JSON.stringify(item.embedding)
      );
    }
  });

  try {
    saveAll();
  } catch (sqliteErr) {
    if (supabase) {
      await supabase
        .from('document_chunks')
        .delete()
        .eq('user_id', docInput.userId)
        .eq('document_id', docInput.id);
    }
    throw sqliteErr;
  }

  console.info(
    `[VectorStore] Saved document=${docInput.id} with ${records.length} chunk-vector records (dimensions=${expectedDim}, backend=${supabase ? 'supabase-pgvector+sqlite' : 'sqlite'}).`
  );
}

export async function upsertDocumentVectors(records: VectorRecordInput[]): Promise<void> {
  if (records.length === 0) return;
  validateVectorRecords(records);

  const supabase = getSupabaseAdmin();
  const chunkIds = supabase
    ? await insertChunksIntoSupabase(records)
    : records.map(() => crypto.randomUUID());

  const insertStmt = db.prepare(`
    INSERT INTO document_chunks (id, user_id, document_id, page_number, chunk_index, content, embedding)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  const insertMany = db.transaction((items: VectorRecordInput[]) => {
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      insertStmt.run(
        chunkIds[i] || crypto.randomUUID(),
        item.userId,
        item.documentId,
        item.pageNumber,
        item.chunkIndex,
        item.content,
        JSON.stringify(item.embedding)
      );
    }
  });

  insertMany(records);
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

interface ChunkWithDocRow extends ChunkRow {
  document_title?: string;
  filename?: string;
}

function rankHybridCandidates(
  rows: ChunkWithDocRow[],
  queryText: string,
  queryEmbedding: number[],
  topK: number
): RetrievedChunk[] {
  if (rows.length === 0) return [];
  const candidates: HybridCandidateItem[] = rows.map((row) => {
    const vector = JSON.parse(row.embedding) as number[];
    return {
      id: row.id,
      documentId: row.document_id,
      documentTitle: row.document_title,
      filename: row.filename,
      pageNumber: row.page_number,
      chunkIndex: row.chunk_index,
      content: row.content,
      vectorScore: Math.max(0, cosineSimilarity(queryEmbedding, vector)),
    };
  });
  return fuseHybridCandidates(candidates, queryText, topK);
}

async function querySupabaseVectorMatches(params: {
  userId: string;
  documentId: string | null;
  queryEmbedding: number[];
  matchCount: number;
}): Promise<SupabaseMatchRow[]> {
  const supabase = getSupabaseAdmin();
  if (!supabase) return [];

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
  const supabase = getSupabaseAdmin();
  if (supabase) {
    const matches = await querySupabaseVectorMatches({
      userId,
      documentId,
      queryEmbedding,
      matchCount: Math.max(topK * 4, 40),
    });

    if (matches.length > 0) {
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
  }

  const rows = db
    .prepare(
      `SELECT dc.id, dc.user_id, dc.document_id, dc.page_number, dc.chunk_index, dc.content, dc.embedding,
              d.title AS document_title, d.filename AS filename
       FROM document_chunks dc
       JOIN documents d ON d.id = dc.document_id
       WHERE dc.user_id = ? AND dc.document_id = ?`
    )
    .all(userId, documentId) as ChunkWithDocRow[];

  return rankHybridCandidates(rows, queryText, queryEmbedding, topK);
}

export async function queryHybridTopChunksAcrossAllDocuments(
  userId: string,
  queryText: string,
  queryEmbedding: number[],
  topK = 10
): Promise<RetrievedChunk[]> {
  const supabase = getSupabaseAdmin();
  if (supabase) {
    const matches = await querySupabaseVectorMatches({
      userId,
      documentId: null,
      queryEmbedding,
      matchCount: Math.max(topK * 4, 40),
    });

    if (matches.length > 0) {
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
  }

  const rows = db
    .prepare(
      `SELECT dc.id, dc.user_id, dc.document_id, dc.page_number, dc.chunk_index, dc.content, dc.embedding,
              d.title AS document_title, d.filename AS filename
       FROM document_chunks dc
       JOIN documents d ON d.id = dc.document_id
       WHERE dc.user_id = ?`
    )
    .all(userId) as ChunkWithDocRow[];

  return rankHybridCandidates(rows, queryText, queryEmbedding, topK);
}

export async function queryTopChunks(
  userId: string,
  documentId: string,
  queryEmbedding: number[],
  topK = 4
): Promise<RetrievedChunk[]> {
  const supabase = getSupabaseAdmin();
  if (supabase) {
    const matches = await querySupabaseVectorMatches({
      userId,
      documentId,
      queryEmbedding,
      matchCount: topK,
    });
    if (matches.length > 0) {
      return mapSupabaseMatchesToRetrieved(matches);
    }
  }

  const rows = db
    .prepare(
      `SELECT id, user_id, document_id, page_number, chunk_index, content, embedding
       FROM document_chunks
       WHERE user_id = ? AND document_id = ?`
    )
    .all(userId, documentId) as ChunkRow[];

  const scored = rows.map((row) => {
    const vector = JSON.parse(row.embedding) as number[];
    return {
      id: row.id,
      documentId: row.document_id,
      pageNumber: row.page_number,
      chunkIndex: row.chunk_index,
      content: row.content,
      score: cosineSimilarity(queryEmbedding, vector),
    };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, topK);
}

export async function getDocumentChunksForUser(
  userId: string,
  documentId: string
): Promise<Array<{ page_number: number; chunk_index: number; content: string }>> {
  const localRows = db
    .prepare(
      `SELECT page_number, chunk_index, content
       FROM document_chunks
       WHERE user_id = ? AND document_id = ?
       ORDER BY page_number ASC, chunk_index ASC`
    )
    .all(userId, documentId) as Array<{
    page_number: number;
    chunk_index: number;
    content: string;
  }>;

  if (localRows.length > 0) {
    return localRows;
  }

  const supabase = getSupabaseAdmin();
  if (!supabase) return [];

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
  const placeholders = pages.map(() => '?').join(',');
  const localRows = db
    .prepare(
      `SELECT page_number, chunk_index, content
       FROM document_chunks
       WHERE user_id = ? AND document_id = ? AND page_number IN (${placeholders})
       ORDER BY page_number ASC, chunk_index ASC
       LIMIT ?`
    )
    .all(userId, documentId, ...pages, limit) as Array<{
    page_number: number;
    chunk_index: number;
    content: string;
  }>;

  if (localRows.length > 0) {
    return localRows;
  }

  const supabase = getSupabaseAdmin();
  if (!supabase) return [];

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
  const row = db
    .prepare('SELECT COUNT(*) AS cnt FROM document_chunks WHERE user_id = ? AND document_id = ?')
    .get(userId, documentId) as { cnt: number } | undefined;

  if (row && row.cnt > 0) {
    return row.cnt;
  }

  const supabase = getSupabaseAdmin();
  if (!supabase) return 0;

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
  const supabase = getSupabaseAdmin();
  if (supabase) {
    const { error } = await supabase
      .from('document_chunks')
      .delete()
      .eq('user_id', userId)
      .eq('document_id', documentId);

    if (error) {
      throw classifySupabaseError(error, 'delete');
    }
  }

  db.prepare(`DELETE FROM document_chunks WHERE user_id = ? AND document_id = ?`).run(
    userId,
    documentId
  );
}
