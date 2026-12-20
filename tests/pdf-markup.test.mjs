import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { buildEditedPdf } from '../src/pdf-export.js';
import { readPdfMarkupAnnotations } from '../src/pdf-markup.js';

async function makeSource() {
  const doc = await PDFDocument.create();
  doc.addPage([400, 500]);
  return new Uint8Array(await doc.save());
}

const pages = [{ id: 'page-1', srcIndex: 0, extraRotation: 0 }];
const marks = [
  {
    id: 'mark-highlight', type: 'markup', kind: 'highlight', page: 'page-1',
    rects: [{ x: 20, y: 440, width: 160, height: 14 }],
    color: '#dc2626', opacity: 0.22, strokeWidth: 1.4, comment: '需要核对出处', author: '测试作者',
  },
  {
    id: 'mark-underline', type: 'markup', kind: 'underline', page: 'page-1',
    rects: [{ x: 20, y: 400, width: 120, height: 14 }, { x: 20, y: 380, width: 100, height: 14 }],
    color: '#0ea5e9', opacity: 1, strokeWidth: 1.4, comment: '', author: '测试作者',
  },
  {
    id: 'mark-wavy', type: 'markup', kind: 'wavy', page: 'page-1',
    rects: [{ x: 20, y: 340, width: 150, height: 14 }],
    color: '#16a34a', opacity: 1, strokeWidth: 1.4, comment: '', author: '测试作者',
  },
  {
    id: 'mark-strike', type: 'markup', kind: 'strike', page: 'page-1',
    rects: [{ x: 20, y: 300, width: 130, height: 14 }],
    color: '#7c3aed', opacity: 1, strokeWidth: 1.6, comment: '', author: '测试作者',
  },
];

test('markup export writes standard PDF annotations and imports them without duplication', async () => {
  const sourceBytes = await makeSource();
  const out = await buildEditedPdf({
    sourceBytes,
    present: { pages, annotations: marks, meta: { title: 'markup test', author: 'PDF Studio' } },
    loadFont: async () => { throw new Error('markup only export must not require a font'); },
  });
  const loadingTask = pdfjs.getDocument({ data: new Uint8Array(out), useSystemFonts: false });
  const doc = await loadingTask.promise;
  try {
    const list = await (await doc.getPage(1)).getAnnotations({ intent: 'display' });
    const native = list.filter((item) => ['Highlight', 'Underline', 'Squiggly', 'StrikeOut'].includes(item.subtype));
    assert.deepEqual(native.map((item) => item.subtype), ['Highlight', 'Underline', 'Squiggly', 'StrikeOut']);
    const highlight = native[0];
    assert.equal(highlight.contentsObj?.str, '需要核对出处');
    assert.equal(highlight.titleObj?.str, '测试作者');
    assert.ok(highlight.quadPoints?.length >= 8);
    assert.equal(native[1].quadPoints?.length, 16, 'two-line underline should have two quads');
    assert.equal(native[1].contentsObj?.str || '', '', 'empty comments must not write /Contents');

    const imported = await readPdfMarkupAnnotations(doc, pages);
    assert.equal(imported.length, 4);
    assert.equal(imported[0].kind, 'highlight');
    assert.equal(imported[0].color, '#dc2626');
    assert.equal(imported[0].opacity, 0.22);
    assert.equal(imported[0].comment, '需要核对出处');
    assert.equal(imported[0].author, '测试作者');
    assert.equal(imported[1].color, '#0ea5e9');
    assert.equal(imported[1].rects.length, 2);
  } finally {
    await loadingTask.destroy();
  }

  // A second export starts from the already annotated PDF: markup annotations
  // must be replaced, not appended again.
  const loaded = await PDFDocument.load(out);
  const present = {
    pages,
    annotations: await (async () => {
      const task = pdfjs.getDocument({ data: new Uint8Array(out), useSystemFonts: false });
      const parsed = await task.promise;
      try { return await readPdfMarkupAnnotations(parsed, pages); } finally { await task.destroy(); }
    })(),
    meta: { title: 'markup test', author: 'PDF Studio' },
  };
  const again = await buildEditedPdf({ sourceBytes: out, present, loadFont: async () => { throw new Error('no font'); } });
  const againDoc = await PDFDocument.load(again);
  assert.equal(againDoc.getPage(0).node.Annots().size(), 4, 're-export must replace, not duplicate, markup annotations');
  assert.equal(loaded.getPage(0).node.Annots().size(), 4);
});
