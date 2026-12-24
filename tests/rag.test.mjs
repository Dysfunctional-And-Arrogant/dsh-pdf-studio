import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import {
  addDocumentToGroup, closeLibrary, createGroup, createTemporaryLibrary, importDocument,
} from '../library.js';
import {
  RAG_CONTEXT_BUDGET, buildFtsQuery, buildRagContext, getRagStatus, indexRagDocument,
  chunksForEmbedding, searchRagFullText, searchRagVectors, selectRagCandidates, storeRagVectors,
  selectRagAnchorTerms,
} from '../rag.js';
import {
  EMBEDDING_DIM, EMBEDDING_MODEL, embedDocumentChunks, hybridRagSearch, requestEmbeddings,
} from '../rag-embedding.js';
import {
  buildAgentGroupRagMessage, deleteAgentDocumentContext, getAgentGroupRagEvidence,
  handleApi, putAgentDocumentContext, putAgentGroupContext, readAgentDocumentContext,
} from '../host.js';
import { apply as applyPdfStudioPlugin } from '../index.js';

function setTempRoot(root) {
  process.env.DSH_PDF_STUDIO_TEMP_ROOT = path.join(root, 'running-temp');
}

function unitVector(axis = 0) {
  const vector = Array(EMBEDDING_DIM).fill(0);
  vector[axis] = 1;
  return vector;
}

async function makePdf(title, pages) {
  const pdf = await PDFDocument.create();
  pdf.setTitle(title);
  pdf.setAuthor('Ada Lovelace; Grace Hopper');
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (const lines of pages) {
    const page = pdf.addPage([612, 792]);
    let y = 720;
    for (const line of lines) {
      page.drawText(line, { x: 48, y, size: 13, font });
      y -= 26;
    }
  }
  return Buffer.from(await pdf.save());
}

test('RAG chunks retain PDF page provenance and the evidence block cites the page', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-pdf-rag-test-'));
  setTempRoot(root);
  const library = await createTemporaryLibrary();
  try {
    const bytes = await makePdf('Mitochondrial calcium in macrophages', [
      ['Background: sleep spindle oscillations were recorded during rest.'],
      ['Mitochondrial calcium signaling controls cytokine release in macrophages.'],
    ]);
    const doc = await importDocument(library.id, { buffer: bytes, originalName: 'mitochondria.pdf' });
    const indexed = await indexRagDocument(library.id, doc.id);
    assert.equal(indexed.status, 'ready');
    assert.equal(indexed.pageCount, 2);
    assert.ok(indexed.chunkCount >= 2);
    const repeated = await indexRagDocument(library.id, doc.id);
    assert.equal(repeated.skipped, true);
    const status = getRagStatus(library.id);
    assert.equal(status.ready, 1);
    assert.equal(status.chunks, indexed.chunkCount);
    assert.equal(status.embedded, 0);

    const hits = searchRagFullText(library.id, { query: 'mitochondrial calcium', limit: 5 });
    assert.ok(hits.length >= 1, 'the indexed page should be searchable with FTS5');
    assert.equal(hits[0].documentId, doc.id);
    assert.equal(hits[0].pageStart, 2);
    assert.match(hits[0].text, /Mitochondrial calcium/);
    assert.equal(hits[0].title, 'Mitochondrial calcium in macrophages');

    const context = buildRagContext({ query: 'What does mitochondrial calcium control?', results: hits, groupLabel: 'NK细胞', groupCount: 1 });
    assert.match(context.text, /\[S1\]/);
    assert.match(context.text, /位置：第 2 页/);
    assert.match(context.text, /Mitochondrial calcium signaling/);
    assert.equal(context.sources[0].id, 'S1');
    assert.equal(context.sources[0].title, 'Mitochondrial calcium in macrophages');
    assert.ok(context.usedChars <= RAG_CONTEXT_BUDGET);
    const tight = buildRagContext({ query: 'x', results: hits, budget: 900 });
    assert.ok(tight.usedChars <= 900);

    // Quotes in a query are neutralised before reaching FTS5 MATCH.
    const fts = buildFtsQuery('"; DROP TABLE documents; --');
    assert.ok(fts === '' || (!fts.includes(';') && !fts.includes('--')),
      'SQL-looking punctuation should be stripped before FTS MATCH');
    assert.ok(searchRagFullText(library.id, { query: '"; DROP TABLE documents; --' }).length === 0);
  } finally {
    await closeLibrary(library.id);
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('RAG context shares one S number across pages of a document and keeps page-specific links', () => {
  const hit = (documentId, page, text) => ({
    documentId,
    chunkId: `${documentId}-page-${page}`,
    title: `Paper ${documentId}`,
    pageStart: page,
    pageEnd: page,
    text,
    retrieval: 'fts',
    channels: ['fts'],
  });
  const context = buildRagContext({
    query: 'page grouping',
    groupLabel: 'NK细胞',
    groupCount: 2,
    budget: 100000,
    results: [
      hit('doc-a', 1, 'The first page of the shared-document evidence.'),
      hit('doc-b', 2, 'The second document is evidence for a different claim.'),
      hit('doc-a', 3, 'The third page is another passage from the same document.'),
    ],
  });
  assert.deepEqual(context.sources.map((source) => source.id), ['S1', 'S2', 'S1']);
  assert.deepEqual(context.sources.map((source) => source.pageStart), [1, 2, 3]);
  assert.match(context.text, /可点击引用：\[S1, 第 1 页\]\(dsh-pdf-studio:\/\/source\?doc=doc-a&page=1&s=S1\)/);
  assert.match(context.text, /可点击引用：\[S2, 第 2 页\]\(dsh-pdf-studio:\/\/source\?doc=doc-b&page=2&s=S2\)/);
  assert.match(context.text, /可点击引用：\[S1, 第 3 页\]\(dsh-pdf-studio:\/\/source\?doc=doc-a&page=3&s=S1\)/);
  assert.match(context.text, /同一篇文献的不同页片段共用同一个来源编号/);
});

test('RAG search is limited to the selected group and blank PDFs are recorded as empty', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-pdf-rag-group-test-'));
  setTempRoot(root);
  const library = await createTemporaryLibrary();
  try {
    const group = createGroup(library.id, 'NK细胞');
    const detail = await importDocument(library.id, {
      buffer: await makePdf('Group member', [['A unique cytokine detail lives inside this group member.']]),
      originalName: 'member.pdf',
    });
    const other = await importDocument(library.id, {
      buffer: await makePdf('Other folder', [['Another cytokine detail lives in the other document.']]),
      originalName: 'other.pdf',
    });
    const blank = await importDocument(library.id, {
      buffer: await makePdf('Blank scan', [[]]),
      originalName: 'blank.pdf',
    });
    addDocumentToGroup(library.id, detail.id, group.id);
    for (const doc of [detail, other, blank]) await indexRagDocument(library.id, doc.id);

    const groupHits = searchRagFullText(library.id, { query: 'cytokine detail', groupId: group.id });
    assert.equal(groupHits.length, 1);
    assert.equal(groupHits[0].documentId, detail.id);
    const allHits = searchRagFullText(library.id, { query: 'cytokine detail', groupId: 'all' });
    assert.ok(allHits.some((hit) => hit.documentId === other.id));
    assert.ok(allHits.some((hit) => hit.documentId === detail.id));

    const status = getRagStatus(library.id, { groupId: group.id });
    assert.deepEqual({ total: status.total, ready: status.ready, empty: status.empty }, { total: 1, ready: 1, empty: 0 });
    const whole = getRagStatus(library.id);
    assert.equal(whole.total, 3);
    assert.equal(whole.empty, 1);

    // A ready lexical index with no vectors stays eligible for the optional
    // "build vectors" pass. Re-running without embeddings must not be skipped
    // when a provider credential becomes available later.
    const candidates = selectRagCandidates(library.id, { groupId: group.id });
    assert.deepEqual(candidates, [detail.id]);
  } finally {
    await closeLibrary(library.id);
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('a rare acronym anchors FTS retrieval even when generic prose matches many query words', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-pdf-rag-anchor-test-'));
  setTempRoot(root);
  const library = await createTemporaryLibrary();
  const oldKey = process.env.MINIMAX_CN_API_KEY;
  delete process.env.MINIMAX_CN_API_KEY;
  try {
    const group = createGroup(library.id, 'NK细胞');
    const generic = await importDocument(library.id, {
      buffer: await makePdf('Generic NK cell response', [[
        ...Array.from({ length: 16 }, () => 'Cell function effect response in cell function effect response.'),
      ]]),
      originalName: 'generic.pdf',
    });
    const specific = await importDocument(library.id, {
      buffer: await makePdf('Anchored study', [[
        'Xyzq inhibitor suppresses cytokine release in NK cells.',
      ]]),
      originalName: 'specific.pdf',
    });
    addDocumentToGroup(library.id, generic.id, group.id);
    addDocumentToGroup(library.id, specific.id, group.id);
    await indexRagDocument(library.id, generic.id);
    await indexRagDocument(library.id, specific.id);
    const query = 'What is the effect of xyzq on cell function response?';
    assert.deepEqual(selectRagAnchorTerms(library.id, { query, groupId: group.id }), ['xyzq'],
      'generic query words must not join the discriminative acronym anchor set');
    const hits = await hybridRagSearch({ getCredentials: () => ({ resolve: async () => null }) },
      library.id, { query, groupId: group.id, limit: 4 });
    assert.equal(hits.anchorTerms[0], 'xyzq');
    assert.equal(hits.embeddingUsed, false);
    assert.equal(hits.retrieval, 'fts');
    assert.equal(hits.results[0].documentId, specific.id,
      'the rare exact match must outrank the document repeating the generic words');
    assert.ok(hits.results[0].channels.includes('fts'));
  } finally {
    if (oldKey === undefined) delete process.env.MINIMAX_CN_API_KEY;
    else process.env.MINIMAX_CN_API_KEY = oldKey;
    await closeLibrary(library.id);
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('online embeddings are stored as numbers and fused with FTS, with FTS fallback', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-pdf-rag-vector-test-'));
  setTempRoot(root);
  const library = await createTemporaryLibrary();
  const oldFetch = globalThis.fetch;
  const oldKey = process.env.MINIMAX_CN_API_KEY;
  const oldUrl = process.env.DSH_PDF_EMBEDDING_URL;
  try {
    const bytes = await makePdf('Serotonin receptor study', [
      ['Serotonin receptors and mood signaling pathways are discussed here.'],
      ['A separate appendix mentions laboratory mouse housing conditions.'],
    ]);
    const doc = await importDocument(library.id, { buffer: bytes, originalName: 'serotonin.pdf' });
    await indexRagDocument(library.id, doc.id);
    const before = getRagStatus(library.id);
    assert.ok(before.chunks > 0);
    assert.equal(before.fullyEmbedded, 0, 'a text-only index must not count as fully embedded');

    // Without a credential, retrieval must not perform a network request and
    // must still return the FTS result.
    delete process.env.MINIMAX_CN_API_KEY;
    const noKeyContext = { getCredentials: () => ({ resolve: async () => null }) };
    const lexicalOnly = await hybridRagSearch(noKeyContext, library.id, { query: 'serotonin receptors' });
    assert.equal(lexicalOnly.retrieval, 'fts');
    assert.equal(lexicalOnly.embeddingUsed, false);
    assert.ok(lexicalOnly.results.length >= 1);
    assert.equal(lexicalOnly.results[0].documentId, doc.id);

    // From here on the only network target is this in-process fetch stub.
    globalThis.fetch = async (url, options) => {
      const body = JSON.parse(options.body);
      assert.equal(body.model, EMBEDDING_MODEL);
      assert.ok(['query', 'db'].includes(body.type));
      return {
        ok: true, status: 200,
        json: async () => ({
          base_resp: { status_code: 0 },
          total_tokens: 42,
          vectors: body.texts.map((text) => (text.toLowerCase().includes('serotonin') ? unitVector(0) : unitVector(1))),
        }),
      };
    };
    process.env.MINIMAX_CN_API_KEY = 'test-only-key';
    const context = { getCredentials: () => ({ resolve: async () => ({ value: 'test-only-key' }) }) };

    const embedded = await embedDocumentChunks(context, library.id, doc.id);
    assert.ok(embedded.embedded >= 1);
    const after = getRagStatus(library.id);
    assert.equal(after.embedded, after.chunks);
    assert.equal(after.fullyEmbedded, 1, 'a fully vectorized document should be reported as fully embedded');
    assert.equal(after.embeddingModel, EMBEDDING_MODEL);

    const vectorHits = searchRagVectors(library.id, { queryVector: unitVector(0), model: EMBEDDING_MODEL });
    assert.equal(vectorHits[0].documentId, doc.id);
    assert.equal(vectorHits[0].pageStart, 1);
    assert.ok(vectorHits[0].score > 0.99);
    const vectorGroup = createGroup(library.id, 'NK细胞');
    addDocumentToGroup(library.id, doc.id, vectorGroup.id);
    const groupedVectors = searchRagVectors(library.id, {
      queryVector: unitVector(0), model: EMBEDDING_MODEL, groupId: vectorGroup.id,
    });
    assert.equal(groupedVectors[0].documentId, doc.id, 'vector search must accept a group filter without an AND-prefix SQL error');
    const groupedChunks = chunksForEmbedding(library.id, { groupId: vectorGroup.id });
    assert.ok(Array.isArray(groupedChunks));
    assert.ok(searchRagVectors(library.id, {
      queryVector: unitVector(0), model: EMBEDDING_MODEL, groupId: vectorGroup.id, requiredAnyTerms: ['serotonin'],
    }).length >= 1, 'anchor-constrained vector search should keep a passage containing the acronym');
    assert.equal(searchRagVectors(library.id, {
      queryVector: unitVector(0), model: EMBEDDING_MODEL, groupId: vectorGroup.id, requiredAnyTerms: ['not-in-corpus'],
    }).length, 0, 'anchor-constrained vector search should exclude passages without the acronym');

    const hybrid = await hybridRagSearch(context, library.id, { query: 'serotonin receptors', limit: 4 });
    assert.equal(hybrid.embeddingUsed, true);
    assert.equal(hybrid.retrieval, 'hybrid');
    assert.ok(hybrid.anchorTerms.includes('serotonin'));
    assert.ok(hybrid.results.every((hit) => hit.text.toLowerCase().includes('serotonin')),
      'hybrid results should be restricted to the anchored candidate set');
    assert.equal(hybrid.results[0].documentId, doc.id);
    assert.ok(hybrid.results[0].channels.includes('fts'));
    assert.ok(hybrid.results[0].channels.includes('vector'));
    assert.ok(hybrid.results.some((hit) => hit.channels.includes('fts')), 'fused results should retain a lexical channel');
    assert.ok(hybrid.results.some((hit) => hit.channels.includes('vector')), 'fused results should retain a vector channel');

    // Direct vector storage supports a second call without recomputing tokens.
    const chunkId = vectorHits[0].chunkId;
    const stored = storeRagVectors(library.id, doc.id, 'fixture-other-model', [{ chunkId, vector: unitVector(0) }]);
    assert.equal(stored, 1);

    delete process.env.MINIMAX_CN_API_KEY;
    const noKeyAgain = await hybridRagSearch(noKeyContext, library.id, { query: 'no such phrase here' });
    assert.equal(noKeyAgain.embeddingUsed, false);
    assert.equal(noKeyAgain.retrieval, 'fts');
  } finally {
    globalThis.fetch = oldFetch;
    if (oldKey === undefined) delete process.env.MINIMAX_CN_API_KEY;
    else process.env.MINIMAX_CN_API_KEY = oldKey;
    if (oldUrl === undefined) delete process.env.DSH_PDF_EMBEDDING_URL;
    else process.env.DSH_PDF_EMBEDDING_URL = oldUrl;
    await closeLibrary(library.id);
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('MiniMax embedding request uses texts/type and fails cleanly on a bad response shape', async () => {
  let captured;
  const result = await requestEmbeddings(['hello'], 'query', {
    apiKey: 'test-only-key',
    fetchImpl: async (url, options) => {
      captured = { url, body: JSON.parse(options.body) };
      return {
        ok: true, status: 200,
        json: async () => ({ base_resp: { status_code: 0 }, vectors: [unitVector(0)], total_tokens: 3 }),
      };
    },
  });
  assert.equal(captured.url, 'https://api.minimax.chat/v1/embeddings');
  assert.deepEqual(captured.body, { model: EMBEDDING_MODEL, texts: ['hello'], type: 'query' });
  assert.equal(result.totalTokens, 3);
  await assert.rejects(
    requestEmbeddings(['hello'], 'db', {
      apiKey: 'test-only-key',
      fetchImpl: async () => ({
        ok: true, status: 200,
        json: async () => ({ base_resp: { status_code: 1004 }, vectors: [] }),
      }),
    }),
    /embedding service/,
  );
});

test('the group Agent message retrieves only original-paper evidence for the user question', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-pdf-rag-agent-test-'));
  setTempRoot(root);
  const library = await createTemporaryLibrary();
  const oldKey = process.env.MINIMAX_CN_API_KEY;
  delete process.env.MINIMAX_CN_API_KEY;
  const sessionId = 'rag-agent-test-session';
  try {
    const group = createGroup(library.id, 'NK细胞');
    const doc = await importDocument(library.id, {
      buffer: await makePdf('Calcium and NK cells', [
        ['NK cells release cytokines after activating receptor engagement.'],
        ['Mitochondrial calcium controls perforin granule trafficking in NK cells.'],
      ]),
      originalName: 'nk.pdf',
    });
    addDocumentToGroup(library.id, doc.id, group.id);
    await indexRagDocument(library.id, doc.id);
    putAgentGroupContext(sessionId, { libraryId: library.id, groupId: group.id });
    const prompt = readAgentDocumentContext(sessionId);
    assert.match(prompt, /分组检索对话/);
    assert.match(prompt, /NK细胞/);
    assert.doesNotMatch(prompt, /Perforin granule trafficking/, 'the compact group prompt must not include every full paper');

    const userMessage = {
      id: 'message-1', role: 'user', source: { kind: 'user' },
      content: [{ type: 'text', text: 'Which mechanism affects perforin granule trafficking?' }],
    };
    const evidence = await buildAgentGroupRagMessage(sessionId, [userMessage], {
      getCredentials: () => ({ resolve: async () => null }),
    });
    assert.match(evidence, /\[文献知识库检索证据\]/);
    assert.match(evidence, /\[S1\]/);
    assert.match(evidence, /第 2 页/);
    assert.match(evidence, /Mitochondrial calcium controls perforin granule trafficking/);
    assert.ok(evidence.length < 9000, 'retrieval should send a small set of excerpts rather than the whole group');
    const lastEvidence = getAgentGroupRagEvidence(sessionId);
    assert.equal(lastEvidence.sources.length, 1);
    assert.equal(lastEvidence.sources[0].documentId, doc.id);
    assert.equal(lastEvidence.sources[0].page, '第 2 页');
    assert.equal(lastEvidence.sources[0].pageStart, 2, 'the UI needs a numeric page to jump to');
    assert.equal(lastEvidence.sources[0].pageEnd, 2);
    assert.match(lastEvidence.query, /perforin granule trafficking/);
    assert.equal(lastEvidence.searchMode, 'targeted',
      'a focused mechanism question should stay on the original targeted retrieval path');

    // Retrieval-only context messages are never mistaken for a new question.
    assert.equal(await buildAgentGroupRagMessage(sessionId, [{
      id: 'context-1', role: 'user', source: { kind: 'pdf-studio-rag' },
      content: [{ type: 'text', text: 'Previous evidence only' }],
    }], { getCredentials: () => ({ resolve: async () => null }) }), '');
    assert.equal(getAgentGroupRagEvidence(sessionId).sources[0].pageStart, 2,
      'evidence-only messages must not clear the source list shown to the user');
  } finally {
    deleteAgentDocumentContext(sessionId);
    if (oldKey !== undefined) process.env.MINIMAX_CN_API_KEY = oldKey;
    await closeLibrary(library.id);
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('discovery mode widens recall and lets the selected DSH model merge method families', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-pdf-rag-discovery-test-'));
  setTempRoot(root);
  const library = await createTemporaryLibrary();
  const oldKey = process.env.MINIMAX_CN_API_KEY;
  delete process.env.MINIMAX_CN_API_KEY;
  const sessionId = 'rag-discovery-test-session';
  const noModelSessionId = 'rag-discovery-no-model-session';
  try {
    const group = createGroup(library.id, 'NK细胞');
    const doc = await importDocument(library.id, {
      buffer: await makePdf('IL-12 and IL-18 activate NK cells', [
        ['NK cells were activated with IL-12 and IL-18. Perforin and granzyme B increased.'],
        ['IL-12 plus IL-18 is a cytokine stimulation method for NK-cell activation.'],
      ]),
      originalName: 'nk-activation.pdf',
    });
    addDocumentToGroup(library.id, doc.id, group.id);
    await indexRagDocument(library.id, doc.id);
    putAgentGroupContext(sessionId, { libraryId: library.id, groupId: group.id, searchMode: 'discovery' });
    putAgentGroupContext(noModelSessionId, { libraryId: library.id, groupId: group.id, searchMode: 'discovery' });

    assert.match(readAgentDocumentContext(sessionId), /方法发现/);
    let extractionCalls = 0;
    let seenPrompt = '';
    const mockLlm = {
      async prepareCall(selection) {
        return {
          config: { model: selection.model },
          stream: async function* (options) {
            extractionCalls += 1;
            seenPrompt = options.messages[0].content[0].text;
            yield {
              type: 'text-delta',
              text: JSON.stringify({ methods: [{
                name: 'IL-12 + IL-18 联合刺激',
                action: '用 IL-12 和 IL-18 刺激 NK 细胞',
                context: '体外 NK 细胞',
                result: '穿孔素和颗粒酶 B 升高',
                evidence: ['S1'],
              }] }),
            };
            yield { type: 'finish', reason: { kind: 'completed' } };
          },
        };
      },
    };
    const evidence = await buildAgentGroupRagMessage(sessionId, [{
      id: 'discovery-question', role: 'user', source: { kind: 'user' },
      content: [{ type: 'text', text: 'How can NK cells be activated with IL-12 and IL-18?' }],
    }], {
      getCredentials: () => ({ resolve: async () => null }),
      getDefaultModel: () => ({ currentSelection: () => ({ provider: 'mock', model: 'mock-model' }) }),
      getLlm: () => mockLlm,
      turn: 7,
      step: 1,
    });

    assert.equal(extractionCalls, 1, 'discovery mode should make one bounded extractor call');
    assert.match(seenPrompt, /候选原文片段/);
    assert.match(seenPrompt, /IL-12 and IL-18 activate NK cells/);
    assert.match(evidence, /\[方法发现摘要\]/);
    assert.match(evidence, /IL-12 \+ IL-18 联合刺激/);
    assert.match(evidence, /dsh-pdf-studio:\/\/source\?/);
    const last = getAgentGroupRagEvidence(sessionId);
    assert.equal(last.searchMode, 'discovery');
    assert.equal(last.requestedMode, 'discovery');
    assert.equal(last.turn, 7);
    assert.ok(last.discovery.candidateCount > 0);
    assert.ok(last.discovery.queryCount > 1, 'discovery should run more than the original question');
    assert.equal(last.discovery.extraction, 'model');
    assert.equal(last.discovery.methods.length, 1);
    assert.deepEqual(last.discovery.methods[0].evidence, ['S1']);

    const fallback = await buildAgentGroupRagMessage(noModelSessionId, [{
      id: 'discovery-no-model', role: 'user', source: { kind: 'user' },
      content: [{ type: 'text', text: 'How can NK cells be activated with IL-12 and IL-18?' }],
    }], { getCredentials: () => ({ resolve: async () => null }) });
    assert.match(fallback, /\[文献知识库检索证据\]/);
    assert.match(fallback, /当前没有可用的 DSH 默认模型/);
    assert.match(fallback, /IL-12 and IL-18/);
    const missing = getAgentGroupRagEvidence(noModelSessionId);
    assert.equal(missing.searchMode, 'discovery');
    assert.equal(missing.discovery.extraction, 'unavailable');
    assert.equal(missing.sources.length > 0, true, 'extractor availability must not discard retrieval');
  } finally {
    deleteAgentDocumentContext(sessionId);
    deleteAgentDocumentContext(noModelSessionId);
    if (oldKey !== undefined) process.env.MINIMAX_CN_API_KEY = oldKey;
    await closeLibrary(library.id);
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('the host serves the latest retrieval sources with page targets for the evidence list', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-pdf-rag-evidence-route-test-'));
  setTempRoot(root);
  const library = await createTemporaryLibrary();
  const oldKey = process.env.MINIMAX_CN_API_KEY;
  delete process.env.MINIMAX_CN_API_KEY;
  const sessionId = 'rag-evidence-route-session';
  const server = http.createServer((req, res) => { void handleApi(req, res, {}); });
  try {
    const group = createGroup(library.id, 'NK细胞');
    const doc = await importDocument(library.id, {
      buffer: await makePdf('Route evidence', [
        ['Background only.'],
        ['Perforin granule trafficking depends on mitochondrial calcium in NK cells.'],
      ]),
      originalName: 'route.pdf',
    });
    addDocumentToGroup(library.id, doc.id, group.id);
    await indexRagDocument(library.id, doc.id);
    putAgentGroupContext(sessionId, { libraryId: library.id, groupId: group.id });
    await buildAgentGroupRagMessage(sessionId, [{
      id: 'route-question', role: 'user', source: { kind: 'user' },
      content: [{ type: 'text', text: 'What controls perforin granule trafficking?' }],
    }], { getCredentials: () => ({ resolve: async () => null }) });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/pdf-studio/libraries/rag/evidence`;
    const response = await fetch(`${base}?sessionId=${encodeURIComponent(sessionId)}`);
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.evidence.sources[0].documentId, doc.id);
    assert.equal(payload.evidence.sources[0].pageStart, 2);
    assert.equal(payload.evidence.sources[0].page, '第 2 页');
    assert.ok(payload.evidence.sources[0].chunkId);
    assert.equal(payload.evidence.reason, '');

    const unknown = await fetch(`${base}?sessionId=no-such-session`);
    assert.equal(unknown.status, 200);
    assert.equal((await unknown.json()).evidence, null);
    assert.equal((await fetch(base)).status, 400, 'the route must reject a missing session id');
  } finally {
    deleteAgentDocumentContext(sessionId);
    if (oldKey !== undefined) process.env.MINIMAX_CN_API_KEY = oldKey;
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await closeLibrary(library.id);
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('the DSH pre-step hook appends retrieved evidence only for the current group question', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-pdf-rag-prestep-test-'));
  setTempRoot(root);
  const library = await createTemporaryLibrary();
  const oldKey = process.env.MINIMAX_CN_API_KEY;
  delete process.env.MINIMAX_CN_API_KEY;
  const sessionId = 'rag-prestep-test-session';
  try {
    const group = createGroup(library.id, 'NK细胞');
    const doc = await importDocument(library.id, {
      buffer: await makePdf('Prestep evidence', [
        ['The first page is only background.'],
        ['Perforin granule trafficking depends on mitochondrial calcium in NK cells.'],
      ]),
      originalName: 'prestep.pdf',
    });
    addDocumentToGroup(library.id, doc.id, group.id);
    await indexRagDocument(library.id, doc.id);
    putAgentGroupContext(sessionId, { libraryId: library.id, groupId: group.id });

    const handlers = new Map();
    const pluginCtx = {
      inject(names, callback) {
        if (names.includes('systemPrompt')) {
          callback({
            systemPrompt: {
              getContextOrder: () => 0,
              context: () => {},
            },
          });
        }
      },
      on(name, handler) { handlers.set(name, handler); return () => {}; },
      get(name) {
        return name === 'credentials' ? { resolve: async () => null } : undefined;
      },
    };
    applyPdfStudioPlugin(pluginCtx);
    const preStep = handlers.get('agent/pre-step');
    assert.equal(typeof preStep, 'function', 'the plugin should register a pre-step waterfall handler');

    const question = {
      id: 'message-question', role: 'user', source: { kind: 'user' },
      content: [{ type: 'text', text: 'What controls perforin granule trafficking?' }],
    };
    const original = [question];
    const decision = await preStep({
      agent: { session: { id: sessionId } }, messages: original,
      turn: 1, step: 1, signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: original }));
    assert.equal(decision.kind, 'enter');
    assert.equal(decision.messages.length, 2, 'the hook should append one synthetic evidence message');
    assert.equal(decision.messages[0], question, 'the user question must be preserved unchanged');
    assert.equal(decision.messages[1].source.kind, 'pdf-studio-rag');
    assert.match(decision.messages[1].content[0].text, /\[文献知识库检索证据\]/);
    assert.match(decision.messages[1].content[0].text, /\[S1\]/);
    assert.match(decision.messages[1].content[0].text, /第 2 页/);
    assert.match(decision.messages[1].content[0].text, /mitochondrial calcium/i);
    assert.match(decision.messages[1].content[0].text,
      /可点击引用：\[S1, 第 2 页\]\(dsh-pdf-studio:\/\/source\?doc=[^)]+&page=2&s=S1\)/,
      'the evidence should carry a real Markdown link to the cited PDF page');
    const latestEvidence = getAgentGroupRagEvidence(sessionId);
    assert.equal(latestEvidence.turn, 1, 'pre-step evidence should retain its DSH turn');
    assert.equal(latestEvidence.step, 1);
    assert.match(latestEvidence.sources[0].citationUrl, /^dsh-pdf-studio:\/\/source\?/);

    const aborted = new AbortController();
    aborted.abort();
    const rejected = { kind: 'enter', messages: original };
    assert.equal(await preStep({
      agent: { session: { id: sessionId } }, messages: original,
      turn: 1, step: 2, signal: aborted.signal,
    }, async () => rejected), rejected, 'an aborted step must not receive retrieval');
  } finally {
    deleteAgentDocumentContext(sessionId);
    if (oldKey !== undefined) process.env.MINIMAX_CN_API_KEY = oldKey;
    await closeLibrary(library.id);
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('the pre-step hook releases a provisional session only when a real prompt reaches the host', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-pdf-prestep-archive-test-'));
  setTempRoot(root);
  const sessionId = 'pdf-prestep-archive-session';
  const otherSessionId = 'ordinary-archived-session';
  const archived = new Set([sessionId, otherSessionId]);
  const calls = [];
  const handlers = new Map();
  let hookOptions;
  const registry = {
    get archivedSessionIds() { return [...archived]; },
    async unarchiveSession(id) { calls.push(['unarchive', id]); archived.delete(id); },
    async archiveSession(id, options) { calls.push(['archive', id, options]); archived.add(id); },
  };
  const pluginCtx = {
    inject(names, callback) {
      if (names.includes('systemPrompt')) {
        callback({
          systemPrompt: {
            getContextOrder: () => 0,
            context: () => {},
          },
        });
      }
    },
    on(name, handler, options) {
      handlers.set(name, handler);
      hookOptions = options;
      return () => {};
    },
    get(name) {
      if (name === 'workspaceRegistry') return registry;
      if (name === 'credentials') return { resolve: async () => null };
      return undefined;
    },
  };
  putAgentDocumentContext(sessionId, { title: 'A provisional PDF', text: 'PDF body text.' });
  try {
    applyPdfStudioPlugin(pluginCtx);
    const preStep = handlers.get('agent/pre-step');
    assert.equal(typeof preStep, 'function');
    assert.deepEqual(hookOptions, { prepend: true },
      'the release hook must run before the archived-session gate');

    let sawReleasedAtGate = false;
    const entered = await preStep({
      agent: { session: { id: sessionId } }, messages: [], turn: 1, step: 1,
      signal: new AbortController().signal,
    }, async () => {
      sawReleasedAtGate = !archived.has(sessionId);
      return { kind: 'enter', messages: [] };
    });
    assert.equal(entered.kind, 'enter');
    assert.equal(sawReleasedAtGate, true, 'the registry must be unarchived before next() reaches the gate');
    assert.equal(archived.has(sessionId), false);
    assert.deepEqual(calls[0], ['unarchive', sessionId]);

    // If another pre-step rejects the first prompt, do not leave a blank
    // provisional session unarchived for DSH's New Chat to reuse.
    archived.add(sessionId);
    const rejection = { kind: 'reject', reason: 'test rejection' };
    const rejected = await preStep({
      agent: { session: { id: sessionId } }, messages: [], turn: 1, step: 1,
      signal: new AbortController().signal,
    }, async () => rejection);
    assert.equal(rejected, rejection);
    assert.equal(archived.has(sessionId), true, 'a rejected first prompt must leave the session archived');
    assert.deepEqual(calls.at(-1), ['archive', sessionId, { stopActivity: true }]);

    // A different archived session is never released merely because it shares
    // the same harness: only sessions with a PDF Studio context qualify.
    const before = calls.length;
    await preStep({
      agent: { session: { id: otherSessionId } }, messages: [], turn: 1, step: 1,
      signal: new AbortController().signal,
    }, async () => ({ kind: 'enter', messages: [] }));
    assert.equal(calls.length, before, 'an unrelated archived session must not be unarchived');
    assert.equal(archived.has(otherSessionId), true);
  } finally {
    deleteAgentDocumentContext(sessionId);
    await fsp.rm(root, { recursive: true, force: true });
  }
});
