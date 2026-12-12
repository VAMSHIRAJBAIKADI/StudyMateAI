import crypto from 'crypto';
import { db, type ChunkRow } from './db.ts';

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

const QDRANT_URL = process.env.QDRANT_URL?.replace(/\/$/, '');
const QDRANT_COLLECTION = process.env.QDRANT_COLLECTION || 'studymate_chunks';

async function ensureQdrantCollection(vectorSize: number): Promise<void> {
  if (!QDRANT_URL) return;
  const checkRes = await fetch(`${QDRANT_URL}/collections/${QDRANT_COLLECTION}`);
  if (checkRes.ok) return;
  await fetch(`${QDRANT_URL}/collections/${QDRANT_COLLECTION}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      vectors: { size: vectorSize, distance: 'Cosine' },
    }),
  });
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

  const insertDocStmt = db.prepare(`
    INSERT INTO documents (id, user_id, title, filename, file_type, file_size, page_count, chunk_count, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertChunkStmt = db.prepare(`
    INSERT INTO document_chunks (id, user_id, document_id, page_number, chunk_index, content, embedding)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  const qdrantPoints: Array<{
    id: string;
    vector: number[];
    payload: {
      user_id: string;
      document_id: string;
      page_number: number;
      chunk_index: number;
      content: string;
    };
  }> = [];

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

    for (const item of records) {
      const id = crypto.randomUUID();
      insertChunkStmt.run(
        id,
        item.userId,
        item.documentId,
        item.pageNumber,
        item.chunkIndex,
        item.content,
        JSON.stringify(item.embedding)
      );
      if (QDRANT_URL) {
        qdrantPoints.push({
          id,
          vector: item.embedding,
          payload: {
            user_id: item.userId,
            document_id: item.documentId,
            page_number: item.pageNumber,
            chunk_index: item.chunkIndex,
            content: item.content,
          },
        });
      }
    }
  });

  saveAll();
  console.info(
    `[VectorStore] Saved document=${docInput.id} with ${records.length} chunk-vector records (dimensions=${expectedDim}).`
  );

  if (QDRANT_URL && qdrantPoints.length > 0) {
    try {
      await ensureQdrantCollection(expectedDim);
      await fetch(`${QDRANT_URL}/collections/${QDRANT_COLLECTION}/points?wait=true`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ points: qdrantPoints }),
      });
    } catch (err) {
      console.warn('Qdrant sync skipped, using embedded vector store:', err);
    }
  }
}

export async function upsertDocumentVectors(records: VectorRecordInput[]): Promise<void> {
  if (records.length === 0) return;
  const expectedDim = validateVectorRecords(records);

  const insertStmt = db.prepare(`
    INSERT INTO document_chunks (id, user_id, document_id, page_number, chunk_index, content, embedding)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  const qdrantPoints: Array<{
    id: string;
    vector: number[];
    payload: {
      user_id: string;
      document_id: string;
      page_number: number;
      chunk_index: number;
      content: string;
    };
  }> = [];

  const insertMany = db.transaction((items: VectorRecordInput[]) => {
    for (const item of items) {
      const id = crypto.randomUUID();
      insertStmt.run(
        id,
        item.userId,
        item.documentId,
        item.pageNumber,
        item.chunkIndex,
        item.content,
        JSON.stringify(item.embedding)
      );
      if (QDRANT_URL) {
        qdrantPoints.push({
          id,
          vector: item.embedding,
          payload: {
            user_id: item.userId,
            document_id: item.documentId,
            page_number: item.pageNumber,
            chunk_index: item.chunkIndex,
            content: item.content,
          },
        });
      }
    }
  });

  insertMany(records);

  if (QDRANT_URL && qdrantPoints.length > 0) {
    try {
      await ensureQdrantCollection(expectedDim);
      await fetch(`${QDRANT_URL}/collections/${QDRANT_COLLECTION}/points?wait=true`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ points: qdrantPoints }),
      });
    } catch (err) {
      console.warn('Qdrant sync skipped, using embedded vector store:', err);
    }
  }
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

  // Document frequency per query term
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

  const scores = termFreqMaps.map((entry, idx) => {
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

    // Small exact phrase boost for multi-word matches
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

  return scores;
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

  const vectorScores = rows.map((row) => {
    const vector = JSON.parse(row.embedding) as number[];
    return Math.max(0, cosineSimilarity(queryEmbedding, vector));
  });

  const bm25Scores = computeBm25Scores(
    queryText,
    rows.map((r) => r.content)
  );

  // Rank orderings for Reciprocal Rank Fusion (RRF)
  const vectorOrder = rows
    .map((_, idx) => ({ idx, score: vectorScores[idx] }))
    .sort((a, b) => b.score - a.score);
  const vectorRanks = new Array<number>(rows.length);
  vectorOrder.forEach((item, rank) => {
    vectorRanks[item.idx] = rank + 1;
  });

  const maxBm25 = Math.max(0, ...bm25Scores);
  const bm25Order = rows
    .map((_, idx) => ({ idx, score: bm25Scores[idx] }))
    .sort((a, b) => b.score - a.score);
  const bm25Ranks = new Array<number>(rows.length);
  bm25Order.forEach((item, rank) => {
    bm25Ranks[item.idx] = rank + 1;
  });

  const minVec = Math.min(...vectorScores);
  const maxVec = Math.max(...vectorScores);
  const vecRange = maxVec - minVec;

  const rrfK = 60;
  const maxPossibleRrf = 2 / (rrfK + 1);

  const combined = rows.map((row, idx) => {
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
      id: row.id,
      documentId: row.document_id,
      documentTitle: row.document_title,
      filename: row.filename,
      pageNumber: row.page_number,
      chunkIndex: row.chunk_index,
      content: row.content,
      score: Number(hybridScore.toFixed(4)),
    };
  });

  combined.sort((a, b) => b.score - a.score);
  return combined.slice(0, topK);
}

export async function queryHybridTopChunks(
  userId: string,
  documentId: string,
  queryText: string,
  queryEmbedding: number[],
  topK = 10
): Promise<RetrievedChunk[]> {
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
  if (QDRANT_URL) {
    try {
      const res = await fetch(
        `${QDRANT_URL}/collections/${QDRANT_COLLECTION}/points/search`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            vector: queryEmbedding,
            limit: topK,
            with_payload: true,
            filter: {
              must: [
                { key: 'user_id', match: { value: userId } },
                { key: 'document_id', match: { value: documentId } },
              ],
            },
          }),
        }
      );

      if (res.ok) {
        const data = (await res.json()) as {
          result?: Array<{
            id: string;
            score: number;
            payload: {
              document_id: string;
              page_number: number;
              chunk_index: number;
              content: string;
            };
          }>;
        };
        if (data.result && data.result.length > 0) {
          return data.result.map((hit) => ({
            id: String(hit.id),
            documentId: hit.payload.document_id,
            pageNumber: hit.payload.page_number,
            chunkIndex: hit.payload.chunk_index,
            content: hit.payload.content,
            score: hit.score,
          }));
        }
      }
    } catch (err) {
      console.warn('Qdrant search unavailable, falling back to embedded vector store:', err);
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

export async function deleteDocumentVectors(
  userId: string,
  documentId: string
): Promise<void> {
  db.prepare(`DELETE FROM document_chunks WHERE user_id = ? AND document_id = ?`).run(
    userId,
    documentId
  );

  if (QDRANT_URL) {
    try {
      await fetch(`${QDRANT_URL}/collections/${QDRANT_COLLECTION}/points/delete?wait=true`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filter: {
            must: [
              { key: 'user_id', match: { value: userId } },
              { key: 'document_id', match: { value: documentId } },
            ],
          },
        }),
      });
    } catch {
      // Ignore Qdrant cleanup errors when optional Qdrant is unreachable
    }
  }
}
