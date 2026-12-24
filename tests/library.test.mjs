import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { handleApi } from '../host.js';
import {
  addDocumentTag,
  cleanupTempLibraries,
  closeLibrary,
  createLibrary,
  createLibraryAt,
  createTemporaryLibrary,
  listDocuments,
  listTags,
  openLibrary,
  readDocumentFile,
  readDocumentSummary,
  removeDocumentTag,
  saveDocumentSummary,
  updateDocumentMeta,
} from '../library.js';

function setTempRoot(root) {
  process.env.DSH_PDF_STUDIO_TEMP_ROOT = path.join(root, 'running-temp');
}

async function makePdf({ title = 'A Test Paper', author = 'Ada Lovelace', text = 'A sample paper.' } = {}) {
  const pdf = await PDFDocument.create();
  pdf.setTitle(title);
  pdf.setAuthor(author);
  const page = pdf.addPage([612, 792]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  page.drawText(text, { x: 48, y: 710, size: 14, font });
  return Buffer.from(await pdf.save());
}

test('temporary library imports, searches, tags, caches a summary, and is deleted on close', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-pdf-library-test-'));
  setTempRoot(root);
  let library;
  try {
    library = await createTemporaryLibrary();
    assert.equal(library.kind, 'temporary');
    assert.ok(fs.existsSync(path.join(library.path, 'library.sqlite')));
    assert.ok(fs.existsSync(path.join(library.path, 'pdfs')));

    const bytes = await makePdf({ title: 'Tumour Immunology in 2026', author: 'Ada Lovelace; Grace Hopper' });
    const { importDocument } = await import('../library.js');
    const imported = await importDocument(library.id, { buffer: bytes, originalName: 'paper.pdf' });
    assert.equal(imported.title, 'Tumour Immunology in 2026');
    assert.equal(imported.authors, 'Ada Lovelace; Grace Hopper');
    assert.equal(imported.pageCount, 1);
    assert.equal(imported.duplicate, false);
    const again = await importDocument(library.id, { buffer: bytes, originalName: 'paper.pdf' });
    assert.equal(again.id, imported.id);
    assert.equal(again.duplicate, true);
    assert.equal(listDocuments(library.id).length, 1);

    const edited = updateDocumentMeta(library.id, imported.id, { title: 'Tumour Immunity', authors: 'Ada Lovelace' });
    assert.equal(edited.title, 'Tumour Immunity');
    assert.equal(edited.authors, 'Ada Lovelace');
    const tagged = addDocumentTag(library.id, imported.id, '肿瘤 免疫');
    assert.deepEqual(tagged, ['肿瘤 免疫']);
    assert.deepEqual(listTags(library.id), [{ name: '肿瘤 免疫', count: 1 }]);
    assert.equal(listDocuments(library.id, { q: 'tumour', tag: '肿瘤 免疫' }).length, 1);
    assert.equal(listDocuments(library.id, { q: 'missing-token' }).length, 0);

    const raw = '近日，[[A:Ada Lovelace]]团队在[[T:Tumour Immunity]]发表了研究论文。该研究[[K:发现免疫细胞的新机制]]。';
    const saved = saveDocumentSummary(library.id, imported.id, raw, { model: 'fixture-model', provider: 'fixture-provider' });
    assert.equal(saved.text, raw);
    assert.match(saved.plainText, /Ada Lovelace.*Tumour Immunity.*发现免疫细胞的新机制/);
    assert.deepEqual(readDocumentSummary(library.id, imported.id), saved);
    assert.equal(listDocuments(library.id, { q: '免疫细胞' }).length, 1);
    assert.equal(listDocuments(library.id, { q: '新机制 免疫' }).length, 1);
    assert.equal(listDocuments(library.id, { q: 'missing-token 新机制' }).length, 0);
    assert.equal(listDocuments(library.id)[0].hasSummary, true);

    assert.deepEqual(removeDocumentTag(library.id, imported.id, '肿瘤 免疫'), []);
    assert.deepEqual(listTags(library.id), []);

    const file = await readDocumentFile(library.id, imported.id);
    assert.equal(file.buffer.subarray(0, 5).toString(), '%PDF-');
    assert.equal(file.name, 'paper.pdf');
    assert.ok(listDocuments(library.id)[0].lastOpenedAt);

    const closed = await closeLibrary(library.id);
    assert.equal(closed.closed, true);
    assert.equal(closed.removed, true);
    assert.equal(fs.existsSync(library.path), false);
    assert.throws(() => listDocuments(library.id), /已经关闭/);
    library = null;
  } finally {
    if (library) await closeLibrary(library.id);
    await cleanupTempLibraries();
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('persistent library keeps documents and summaries across close/reopen', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-pdf-library-test-'));
  setTempRoot(root);
  let library;
  try {
    library = await createLibrary(root, '实验室知识库');
    assert.equal(library.kind, 'persistent');
    assert.equal(library.name, '实验室知识库');
    assert.equal(path.dirname(library.path), root);
    await assert.rejects(createLibrary(root, '实验室知识库'), /同名文件夹/);
    await assert.rejects(createLibrary(root, 'bad/name'), /禁用字符/);

    const { importDocument } = await import('../library.js');
    const doc = await importDocument(library.id, { buffer: await makePdf(), originalName: 'stored.pdf' });
    saveDocumentSummary(library.id, doc.id, '第一段。\n\n第二段。', { model: 'm', provider: 'p' });
    const dir = library.path;
    await closeLibrary(library.id);
    library = null;
    assert.equal(fs.existsSync(path.join(dir, 'library.sqlite')), true);

    library = await openLibrary(dir);
    assert.equal(library.name, '实验室知识库');
    const docs = listDocuments(library.id);
    assert.equal(docs.length, 1);
    assert.equal(docs[0].id, doc.id);
    assert.equal(docs[0].hasSummary, true);
    assert.equal(readDocumentSummary(library.id, doc.id).text, '第一段。\n\n第二段。');
  } finally {
    if (library) await closeLibrary(library.id);
    await cleanupTempLibraries();
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('createLibraryAt adopts a chosen empty folder and never clears unrelated files', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-pdf-library-at-test-'));
  setTempRoot(root);
  let library;
  const selected = path.join(root, '由 Windows 选取的知识库');
  const nonEmpty = path.join(root, '有资料的文件夹');
  try {
    await fsp.mkdir(selected);
    await fsp.writeFile(path.join(selected, 'Thumbs.db'), 'benign Windows metadata');
    library = await createLibraryAt(selected);
    assert.equal(library.kind, 'persistent');
    assert.equal(library.path, await fsp.realpath(selected));
    assert.equal(library.name, '由 Windows 选取的知识库');
    assert.ok(fs.existsSync(path.join(selected, 'library.sqlite')));
    assert.ok(fs.existsSync(path.join(selected, 'pdfs')));

    const dir = library.path;
    await closeLibrary(library.id);
    library = null;
    library = await openLibrary(dir);
    assert.equal(library.name, '由 Windows 选取的知识库');
    await closeLibrary(library.id);
    library = null;

    await assert.rejects(createLibraryAt(dir), /请直接打开它/);
    await fsp.mkdir(nonEmpty);
    await fsp.writeFile(path.join(nonEmpty, '我的原稿.pdf'), 'do not touch');
    await assert.rejects(createLibraryAt(nonEmpty), /请选择一个空文件夹/);
    assert.equal(await fsp.readFile(path.join(nonEmpty, '我的原稿.pdf'), 'utf8'), 'do not touch');
    assert.equal(fs.existsSync(path.join(nonEmpty, 'library.sqlite')), false);
  } finally {
    if (library) await closeLibrary(library.id);
    await cleanupTempLibraries();
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('library HTTP routes persist first summary and refetch it without calling the model', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-pdf-library-test-'));
  setTempRoot(root);
  let calls = 0;
  const context = {
    getLlm: () => ({
      prepareCall: async () => ({
        config: {},
        stream: async function* () {
          calls += 1;
          yield { type: 'text-delta', text: '近日，[[A:Ada Lovelace]]团队在[[T:A Test Paper]]发表了研究论文。该研究[[K:发现测试机制]]。' };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      }),
    }),
    getDefaultModel: () => ({ currentSelection: () => ({ provider: 'fixture', model: 'fixture-model' }) }),
  };
  const server = http.createServer((req, res) => { void handleApi(req, res, context); });
  let library;
  let base = '';
  const post = (route, body, headers = {}) => fetch(`${base}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body),
  });
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}/api/pdf-studio/libraries`;

    let response = await post('/temporary', {});
    assert.equal(response.status, 200);
    library = (await response.json()).library;
    assert.equal(library.kind, 'temporary');

    const bytes = await makePdf();
    response = await post(`/import-upload?id=${encodeURIComponent(library.id)}&filename=upload.pdf`, bytes, { 'content-type': 'application/pdf' });
    assert.equal(response.status, 200);
    const document = (await response.json()).document;

    response = await fetch(`${base}/documents?id=${library.id}`);
    assert.equal((await response.json()).documents.length, 1);

    const request = { id: library.id, documentId: document.id, title: 'A Test Paper', pageCount: 1, text: 'This is a sufficiently long document text for the summary excerpt validation. '.repeat(4) };
    response = await post('/summary', request);
    assert.equal(response.status, 200);
    const first = await response.json();
    assert.equal(first.cached, false);
    assert.equal(calls, 1);
    assert.match(first.summary.text, /\[\[T:A Test Paper\]\]/);

    response = await post('/summary', request);
    const second = await response.json();
    assert.equal(second.cached, true);
    assert.equal(second.summary.text, first.summary.text);
    assert.equal(calls, 1);

    response = await fetch(`${base}/summary?id=${library.id}&documentId=${document.id}`);
    assert.equal((await response.json()).summary.text, first.summary.text);

    response = await post('/summary', { ...request, force: true });
    assert.equal((await response.json()).cached, false);
    assert.equal(calls, 2);

    response = await fetch(`${base}/file?id=${library.id}&documentId=${document.id}`);
    assert.equal(response.headers.get('content-type'), 'application/pdf');
    assert.equal((await response.arrayBuffer()).byteLength, bytes.length);
  } finally {
    if (library) await post('/close', { id: library.id }).catch(() => {});
    await new Promise((resolve) => server.close(resolve));
    await cleanupTempLibraries();
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('library imports Markdown and generic files, and keeps Markdown edits safe', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-pdf-library-test-'));
  setTempRoot(root);
  let library;
  try {
    const { importFile, readMarkdownFile, writeMarkdownFile } = await import('../library.js');
    library = await createTemporaryLibrary();
    const markdown = '# CGRP and NK cells\n\nDOI: 10.1000/lab.2026.001\n\nReading notes.\n';
    const imported = await importFile(library.id, {
      buffer: Buffer.from(markdown, 'utf8'),
      originalName: 'reading-notes.md',
      mimeType: 'text/markdown',
    });
    assert.equal(imported.kind, 'markdown');
    assert.equal(imported.document.source, 'markdown');
    assert.equal(imported.document.hasPdf, false);
    assert.equal(imported.document.title, 'CGRP and NK cells');
    assert.equal(imported.document.doi, '10.1000/lab.2026.001');
    assert.equal(imported.document.hasSummary, false);
    assert.equal(listDocuments(library.id, { q: '10.1000/lab.2026.001' }).length, 1);
    const duplicate = await importFile(library.id, {
      buffer: Buffer.from(markdown, 'utf8'),
      originalName: 'reading-notes.md',
    });
    assert.equal(duplicate.document.id, imported.document.id);
    assert.equal(duplicate.document.duplicate, true);

    const read = await readMarkdownFile(library.id, imported.document.id);
    assert.equal(read.text, markdown);
    assert.match(read.revision, /^[a-f0-9]{64}$/);
    const written = await writeMarkdownFile(library.id, imported.document.id, {
      text: '# CGRP and NK cells\n\nUpdated.\n',
      baseRevision: read.revision,
    });
    assert.ok(written.ok);
    assert.notEqual(written.revision, read.revision);
    await assert.rejects(
      writeMarkdownFile(library.id, imported.document.id, { text: '# stale', baseRevision: read.revision }),
      /在别处被修改/,
    );

    const generic = await importFile(library.id, {
      buffer: Buffer.from('supplement fixture', 'utf8'),
      originalName: 'appendix.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    assert.equal(generic.kind, 'file');
    assert.equal(generic.document.source, 'file');
    assert.equal(generic.document.hasPdf, false);
    assert.ok(fs.existsSync(path.join(library.path, 'files', generic.document.fileName)));
  } finally {
    if (library) await closeLibrary(library.id).catch(() => {});
    await cleanupTempLibraries();
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test('citation-only records can attach a PDF while keeping tags, groups and metadata', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-pdf-library-test-'));
  setTempRoot(root);
  let library;
  try {
    const {
      addDocumentToGroup,
      attachDocumentPdf,
      createGroup,
      importCitations,
      importDocument,
      importFile,
    } = await import('../library.js');
    library = await createTemporaryLibrary();
    const citation = importCitations(library.id, {
      fileName: 'pubmed-export.ris',
      text: `TY  - JOUR
TI  - Neuroimmune crosstalk in inflammatory pain
AU  - Chen, Xinhong
AU  - Gradinaru, Viviana
JO  - Neuron
PY  - 2024
DO  - 10.1016/j.neuron.2024.01.001
VL  - 112
IS  - 2
SP  - 100
EP  - 110
UR  - https://pubmed.ncbi.nlm.nih.gov/12345678/
ER  -
`,
    }).documents[0];
    assert.equal(citation.source, 'citation');
    assert.equal(citation.hasPdf, false);
    addDocumentTag(library.id, citation.id, '神经免疫');
    const group = createGroup(library.id, '待读文献');
    addDocumentToGroup(library.id, citation.id, group.id);

    const bytes = await makePdf({ title: 'Neuroimmune crosstalk in inflammatory pain' });
    const attached = await attachDocumentPdf(library.id, citation.id, {
      buffer: bytes,
      originalName: 'neuroimmune-fulltext.pdf',
    });
    assert.equal(attached.document.id, citation.id);
    assert.equal(attached.document.source, 'pdf');
    assert.equal(attached.document.hasPdf, true);
    assert.equal(attached.document.originalName, 'neuroimmune-fulltext.pdf');
    assert.equal(attached.document.pageCount, 1);
    assert.equal(attached.document.sizeBytes, bytes.length);
    assert.equal(attached.document.title, citation.title);
    assert.equal(attached.document.authors, citation.authors);
    assert.equal(attached.document.doi, citation.doi);
    assert.equal(attached.document.pmid, citation.pmid);
    assert.equal(attached.document.journal, 'Neuron');
    assert.deepEqual(attached.document.tags, ['神经免疫']);
    assert.deepEqual(attached.document.groups.map((item) => item.name), ['待读文献']);
    assert.equal(listDocuments(library.id).length, 1);
    assert.equal((await readDocumentFile(library.id, citation.id)).buffer.subarray(0, 5).toString(), '%PDF-');
    assert.ok(fs.existsSync(path.join(library.path, 'pdfs', attached.document.fileName)));

    const pdfDoc = await importDocument(library.id, {
      buffer: await makePdf({ title: 'A separately imported PDF' }),
      originalName: 'other.pdf',
    });
    await assert.rejects(
      attachDocumentPdf(library.id, pdfDoc.id, { buffer: bytes, originalName: 'paper.pdf' }),
      /已经有 PDF/,
    );
    const note = await importFile(library.id, {
      buffer: Buffer.from('# 阅读笔记\n\n这不是引文，也不是 PDF。\n', 'utf8'),
      originalName: '笔记.md',
      mimeType: 'text/markdown',
    });
    await assert.rejects(
      attachDocumentPdf(library.id, note.document.id, { buffer: bytes, originalName: 'paper.pdf' }),
      /只有仅引用记录可以补挂 PDF/,
    );
    await assert.rejects(
      attachDocumentPdf(library.id, citation.id, { buffer: bytes, originalName: 'paper.pdf' }),
      /已经有 PDF/,
    );

    const second = importCitations(library.id, {
      fileName: 'second.ris',
      text: 'TY  - JOUR\nTI  - Second citation without a PDF\nAU  - Solo, Ada\nPY  - 2025\nER  -\n',
    }).documents[0];
    await assert.rejects(
      attachDocumentPdf(library.id, second.id, { buffer: Buffer.from('not a pdf'), originalName: 'fake.pdf' }),
      /没有有效的 PDF 文件头/,
    );
    await assert.rejects(
      attachDocumentPdf(library.id, second.id, { buffer: bytes, originalName: 'duplicate.pdf' }),
      /已在知识库中/,
    );
    const untouched = listDocuments(library.id, { q: 'Second citation' })[0];
    assert.equal(untouched.hasPdf, false);
    assert.equal(untouched.source, 'citation');
    assert.equal(fs.readdirSync(path.join(library.path, 'pdfs')).filter((name) => name === `${second.id}.pdf`).length, 0);
  } finally {
    if (library) await closeLibrary(library.id).catch(() => {});
    await cleanupTempLibraries();
    await fsp.rm(root, { recursive: true, force: true });
  }
});
