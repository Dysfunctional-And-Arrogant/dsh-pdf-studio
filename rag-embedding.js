// Optional online embeddings for the RAG index. RAG works without this module's
// network calls (FTS5 is the baseline). When the current DSH profile exposes a
// MiniMax credential, or environment variables are set, chunk vectors are
// created with MiniMax's embo-01 endpoint and fused with lexical ranks.
import {
  chunksForEmbedding, searchRagFullText, searchRagVectors, storeRagVectors, fuseRagRanks,
  selectRagAnchorTerms,
} from './rag.js';

export const EMBEDDING_PROVIDER = 'minimax';
export const EMBEDDING_MODEL = 'embo-01';
export const EMBEDDING_DIM = 1536;
export const EMBEDDING_BATCH_SIZE = 16;
export const EMBEDDING_URL = 'https://api.minimax.chat/v1/embeddings';

const MINIMAX_CREDENTIAL = 'MINIMAX_CN_API_KEY';

export function embeddingModel() {
  return process.env.DSH_PDF_EMBEDDING_MODEL || EMBEDDING_MODEL;
}

export function embeddingUrl() {
  return process.env.DSH_PDF_EMBEDDING_URL || EMBEDDING_URL;
}

/** Ask DSH's credential service first; environment variables are a fallback. */
export async function getEmbeddingApiKey(context) {
  try {
    const service = context?.getCredentials?.() || context?.credentials;
    if (service && typeof service.resolve === 'function') {
      const hit = await service.resolve(MINIMAX_CREDENTIAL);
      if (hit?.value) return String(hit.value);
    }
  } catch (error) {
    console.warn('[dsh-pdf-studio] could not resolve embedding credential:', String(error?.message || error));
  }
  return process.env[MINIMAX_CREDENTIAL] || '';
}

export async function getEmbeddingAvailability(context) {
  const apiKey = await getEmbeddingApiKey(context);
  return {
    available: Boolean(apiKey),
    provider: EMBEDDING_PROVIDER,
    model: embeddingModel(),
    dimension: EMBEDDING_DIM,
    reason: apiKey ? '' : `未检测到 ${MINIMAX_CREDENTIAL}；RAG 自动使用本地 FTS5 检索。`,
  };
}

/** MiniMax uses texts/type (not the OpenAI input/encoding_format shape). */
export async function requestEmbeddings(texts, type, { apiKey, model = embeddingModel(), url = embeddingUrl(), signal, fetchImpl = fetch } = {}) {
  if (!apiKey) return null;
  if (!Array.isArray(texts) || !texts.length) return { vectors: [], totalTokens: 0 };
  if (type !== 'query' && type !== 'db') throw new TypeError('embedding type must be query or db');
  let lastError;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model, texts, type }),
        signal: signal || AbortSignal.timeout(30000),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || data?.base_resp?.status_code !== 0 || !Array.isArray(data?.vectors)) {
        const message = data?.base_resp?.status_msg || `HTTP ${response.status}`;
        throw new Error(`embedding service: ${message}`);
      }
      if (data.vectors.length !== texts.length) throw new Error('embedding service returned a wrong vector count');
      for (const vector of data.vectors) {
        if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIM) throw new Error('embedding service returned an unexpected vector dimension');
      }
      return { vectors: data.vectors, totalTokens: Number(data.total_tokens || 0) };
    } catch (error) {
      lastError = error;
      if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  throw lastError;
}

async function embedInBatches(texts, type, config) {
  const vectors = [];
  for (let offset = 0; offset < texts.length; offset += EMBEDDING_BATCH_SIZE) {
    const batch = texts.slice(offset, offset + EMBEDDING_BATCH_SIZE);
    const result = await requestEmbeddings(batch, type, config);
    if (!result) return null;
    vectors.push(...result.vectors);
  }
  return vectors;
}

/**
 * Embed all still-unembedded chunks for one document. The title and section are
 * prepended only to the embedding input; the displayed evidence remains the
 * verbatim chunk in SQLite. Returns { embedded, total, model, unavailable? }.
 */
export async function embedDocumentChunks(context, rawId, rawDocId, { signal } = {}) {
  const apiKey = await getEmbeddingApiKey(context);
  if (!apiKey) return { unavailable: true, embedded: 0, skipped: true, model: embeddingModel() };
  const model = embeddingModel();
  const lib = await import('./library.js');
  const raw = lib.getLibraryConnection(rawId);
  const chunks = raw.db.prepare(`SELECT c.id AS chunkId, c.text, c.section, d.title
      FROM rag_chunks c JOIN documents d ON d.id=c.document_id
      LEFT JOIN rag_vectors v ON v.chunk_id=c.id AND v.model=?
      WHERE c.document_id=? AND v.chunk_id IS NULL ORDER BY c.chunk_index`).all(model, rawDocId)
    .map((row) => ({ ...row, chunkId: Number(row.chunkId) }));
  if (!chunks.length) return { embedded: 0, total: 0, model };
  const vectors = await embedInBatches(chunks.map((c) => `${c.title || ''}\n${c.section ? `${c.section}\n` : ''}${c.text}`.slice(0, 1800)), 'db', { apiKey, model, signal });
  if (!vectors) return { unavailable: true, embedded: 0, model };
  const rows = chunks.map((chunk, index) => ({ chunkId: chunk.chunkId, vector: vectors[index] }));
  const count = storeRagVectors(rawId, rawDocId, model, rows);
  return { embedded: count, total: chunks.length, model };
}

export async function embedPendingChunks(context, rawId, { groupId = 'all', limitDocs = 1, signal } = {}) {
  const apiKey = await getEmbeddingApiKey(context);
  if (!apiKey) return { unavailable: true, embedded: 0, documents: 0 };
  const lib = await import('./library.js');
  const candidates = lib.listDocumentsPage(rawId, { groupId, page: 1, pageSize: 100000 }).documents
    .filter((d) => d.rag?.status === 'ready' && d.rag.embeddedCount < d.rag.chunkCount);
  let embedded = 0;
  let documents = 0;
  for (const doc of candidates.slice(0, limitDocs)) {
    const result = await embedDocumentChunks(context, rawId, doc.id, { signal });
    embedded += result.embedded || 0;
    documents += result.embedded ? 1 : 0;
  }
  return { unavailable: false, embedded, documents, remaining: Math.max(0, candidates.length - documents) };
}

/**
 * Hybrid retrieval: BM25 lexical hits are always available. If an embedding key
 * is present and the query embedding succeeds, vectors are fused by RRF. Any
 * embedding error is logged and silently degrades to FTS so a provider outage
 * never prevents the chat from finding text.
 */
export async function hybridRagSearch(context, rawId, { query, groupId = 'all', limit = 8, signal } = {}) {
  const lexical = searchRagFullText(rawId, { query, groupId, limit: 48 });
  let vector = [];
  let embeddingUsed = false;
  let embeddingError = '';
  let queryVector = null;
  const model = embeddingModel();
  const apiKey = await getEmbeddingApiKey(context);
  if (apiKey) {
    try {
      const result = await requestEmbeddings([String(query).slice(0, 4000)], 'query', { apiKey, signal });
      const vec = result?.vectors?.[0];
      if (vec) {
        queryVector = vec;
        const available = (await import('./library.js')).getLibraryConnection(rawId).db
          .prepare('SELECT COUNT(*) AS n FROM rag_vectors WHERE model=?').get(model).n;
        if (Number(available) > 0) {
          vector = searchRagVectors(rawId, { queryVector: vec, model, groupId, limit: 48 });
          embeddingUsed = vector.length > 0;
        }
      }
    } catch (error) {
      embeddingError = String(error?.message || error);
      console.warn('[dsh-pdf-studio] embedding query unavailable, using FTS only:', embeddingError);
    }
  }
  // A broad OR over Chinese prose trigrams can outvote one rare acronym in
  // BM25, and generic "NK cell" passages can fill all vector slots before the
  // acronym appears. When the question contains a discriminative ASCII term
  // (e.g. CGRP, PD-L1 or a gene name), rank only matching passages first;
  // semantic similarity still chooses the best passage WITHIN that set.
  const anchorTerms = selectRagAnchorTerms(rawId, { query, groupId });
  let fused;
  let lexicalResult = lexical;
  let vectorResult = vector;
  let anchored = false;
  if (anchorTerms.length) {
    const anchorLexical = searchRagFullText(rawId, { query: anchorTerms.join(' '), groupId, limit: 48 });
    const anchorVector = queryVector
      ? searchRagVectors(rawId, { queryVector, model, groupId, limit: 48, requiredAnyTerms: anchorTerms })
      : [];
    if (anchorLexical.length || anchorVector.length) {
      anchored = true;
      lexicalResult = anchorLexical;
      vectorResult = anchorVector;
      fused = fuseRagRanks(anchorLexical, anchorVector, { limit });
      embeddingUsed = anchorVector.length > 0;
    }
  }
  if (!anchored) {
    fused = vector.length ? fuseRagRanks(lexical, vector, { limit }) : lexical.slice(0, limit);
  }
  return {
    query, groupId, results: fused, lexical: lexicalResult, vector: vectorResult, anchorTerms,
    embeddingUsed, embeddingModel: model, embeddingError,
    retrieval: vectorResult.length ? 'hybrid' : 'fts',
  };
}
