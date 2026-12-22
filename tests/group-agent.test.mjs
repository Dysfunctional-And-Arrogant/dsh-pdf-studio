import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import {
  addDocumentToGroup,
  buildGroupAgentContext,
  cleanupTempLibraries,
  closeLibrary,
  createGroup,
  createLibrary,
  importDocument,
  saveDocumentSummary,
  updateDocumentMeta,
} from '../library.js';

async function makePdf(title, body) {
  const pdf = await PDFDocument.create();
  pdf.setTitle(title);
  const page = pdf.addPage([420, 595]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  page.drawText(body, { x: 32, y: 520, size: 14, font });
  return Buffer.from(await pdf.save());
}

test('group agent context covers every document in the chosen group, not only a page', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-pdf-group-agent-test-'));
  process.env.DSH_PDF_STUDIO_TEMP_ROOT = path.join(root, 'running-temp');
  let library;
  try {
    library = await createLibrary(root, '分组对话测试库');
    const imported = [];
    for (let index = 0; index < 3; index += 1) {
      imported.push(await importDocument(library.id, {
        buffer: await makePdf(`Paper ${index + 1}: NK cell regulation`,
          `Paper ${index + 1} body text about NK cell regulation.`),
        originalName: `paper-${index + 1}.pdf`,
      }));
    }
    updateDocumentMeta(library.id, imported[0].id, {
      title: 'First NK paper',
      authors: 'Ada Lovelace; Grace Hopper',
    });
    updateDocumentMeta(library.id, imported[1].id, {
      title: 'Second NK paper',
      authors: 'Linus Torvalds',
    });
    updateDocumentMeta(library.id, imported[2].id, {
      title: 'Third general paper',
      authors: 'Katherine Johnson',
    });
    saveDocumentSummary(library.id, imported[0].id,
      '[[T:First NK paper]] 的固定总结：[[K:NK 细胞需要第一信号]]。', {
        model: 'fixture-model', provider: 'fixture-provider',
      });
    const nk = createGroup(library.id, 'NK细胞');
    addDocumentToGroup(library.id, imported[0].id, String(nk.id));
    addDocumentToGroup(library.id, imported[1].id, String(nk.id));

    const context = buildGroupAgentContext(library.id, String(nk.id));
    assert.equal(context.groupId, String(nk.id));
    assert.equal(context.title, 'NK细胞');
    assert.equal(context.total, 2);
    assert.equal(context.summarized, 1);
    assert.match(context.text, /PDF 知识库的当前分组：NK细胞/);
    assert.match(context.text, /共有 2 篇文献/);
    assert.match(context.text, /1 篇已有本地保存的文章总结/);
    assert.match(context.text, /安全边界/);
    assert.match(context.text, /First NK paper/);
    assert.match(context.text, /Second NK paper/);
    assert.match(context.text, /固定总结/);
    assert.doesNotMatch(context.text, /Third general paper/);
    assert.match(context.text, /\[1\] 文章总结节选：/);

    const all = buildGroupAgentContext(library.id, 'all');
    assert.equal(all.total, 3);
    assert.equal(all.summarized, 1);
    assert.match(all.text, /Third general paper/);
    assert.match(all.text, /\[2\] 暂无文章总结或摘要。|\[2\] 文章总结/);

    const ungrouped = buildGroupAgentContext(library.id, 'none');
    assert.equal(ungrouped.total, 1);
    assert.match(ungrouped.text, /Third general paper/);
    assert.doesNotMatch(ungrouped.text, /First NK paper/);

    assert.throws(() => buildGroupAgentContext(library.id, '99999'), /分组已经不存在/);
  } finally {
    if (library) await closeLibrary(library.id);
    await cleanupTempLibraries();
    await fsp.rm(root, { recursive: true, force: true });
  }
});
