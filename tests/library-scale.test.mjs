import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  addDocumentToGroup,
  cleanupTempLibraries,
  closeLibrary,
  createGroup,
  createTemporaryLibrary,
  deleteGroup,
  importFile,
  listDocuments,
  listDocumentsPage,
  listGroups,
  listWorkQueue,
  removeDocumentFromGroup,
} from '../library.js';

test('paged documents, groups and the lightweight work queue scale beyond one page', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-pdf-library-scale-'));
  process.env.DSH_PDF_STUDIO_TEMP_ROOT = path.join(root, 'running-temp');
  let library;
  try {
    library = await createTemporaryLibrary();
    const docs = [];
    for (let index = 0; index < 31; index += 1) {
      const text = `# Paper ${String(index).padStart(2, '0')}\n\nAbstract for scale test.\n`;
      const imported = await importFile(library.id, {
        buffer: Buffer.from(text),
        originalName: `paper-${index}.md`,
        mimeType: 'text/markdown',
      });
      docs.push(imported.document);
    }
    assert.equal(docs.length, 31);
    assert.equal(docs[0].source, 'markdown');
    assert.equal(docs[0].hasPdf, false);
    assert.equal(docs[0].mimeType, 'text/markdown');

    const first = listDocumentsPage(library.id);
    assert.equal(first.pageSize, 25);
    assert.equal(first.page, 1);
    assert.equal(first.total, 31);
    assert.equal(first.totalPages, 2);
    assert.equal(first.documents.length, 25);
    assert.equal(first.hasMore, true);
    const second = listDocumentsPage(library.id, { page: 2, pageSize: 25 });
    assert.equal(second.documents.length, 6);
    assert.equal(second.hasMore, false);
    const allIds = new Set([...first.documents, ...second.documents].map((doc) => doc.id));
    assert.equal(allIds.size, 31);
    assert.equal(listDocuments(library.id).length, 31);
    assert.equal(listGroups(library.id).total, 31);
    assert.equal(listGroups(library.id).unassignedCount, 31);

    const neuro = createGroup(library.id, '神经免疫');
    const methods = createGroup(library.id, '方法学');
    addDocumentToGroup(library.id, docs[0].id, neuro.id);
    addDocumentToGroup(library.id, docs[1].id, neuro.id);
    addDocumentToGroup(library.id, docs[2].id, neuro.id);
    addDocumentToGroup(library.id, docs[2].id, methods.id);
    assert.equal(listGroups(library.id).groups.find((g) => g.id === neuro.id).count, 3);
    assert.equal(listGroups(library.id).total, 31);
    assert.equal(listGroups(library.id).unassignedCount, 28);

    const neuroPage = listDocumentsPage(library.id, { page: 1, pageSize: 25, groupId: String(neuro.id) });
    assert.equal(neuroPage.total, 3);
    assert.equal(neuroPage.documents.length, 3);
    assert.ok(neuroPage.documents.every((doc) => doc.groups.some((g) => g.id === neuro.id)));
    const unassigned = listDocumentsPage(library.id, { page: 1, pageSize: 25, groupId: 'none' });
    assert.equal(unassigned.total, 28);
    assert.ok(unassigned.documents.every((doc) => doc.groups.length === 0));

    // Grouping restricts only the list query; the full queue stays available
    // to the background worker without shipping abstracts to the renderer.
    const queue = listWorkQueue(library.id);
    assert.equal(queue.length, 31);
    assert.ok(queue.every((item) => !Object.hasOwn(item, 'abstract')));
    assert.ok(queue.every((item) => Object.hasOwn(item, 'hasAbstract')));
    assert.ok(queue.every((item) => Object.hasOwn(item, 'sizeBytes')));

    removeDocumentFromGroup(library.id, docs[2].id, neuro.id);
    assert.equal(listGroups(library.id).groups.find((g) => g.id === neuro.id).count, 2);
    assert.equal(listGroups(library.id).total, 31);
    assert.equal(listGroups(library.id).unassignedCount, 28);
    deleteGroup(library.id, methods.id);
    assert.equal(listGroups(library.id).groups.length, 1);
    assert.equal(listGroups(library.id).total, 31);
    assert.equal(listGroups(library.id).unassignedCount, 29);
    assert.equal(listDocumentsPage(library.id, { groupId: 'none' }).total, 29);
  } finally {
    if (library) await closeLibrary(library.id);
    await cleanupTempLibraries();
    await fsp.rm(root, { recursive: true, force: true });
  }
});
