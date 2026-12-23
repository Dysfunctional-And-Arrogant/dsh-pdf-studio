import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PDFDocument, PDFName } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { inspectSourcePdf, buildEditedPdf, readPdfFormState } from '../src/pdf-export.js';

const fontUrl = new URL('../assets/fonts/NotoSansSC-Regular.ttf', import.meta.url);

async function makeSource() {
  const doc = await PDFDocument.create();
  const first = doc.addPage([400, 500]);
  first.drawText('Base page one', { x: 30, y: 440, size: 16 });
  const second = doc.addPage([400, 500]);
  second.drawText('Base page two', { x: 30, y: 440, size: 16 });
  doc.setTitle('Source title');
  doc.setAuthor('Source author');
  return doc.save();
}

async function extractText(bytes) {
  const loadingTask = pdfjs.getDocument({ data: bytes, useSystemFonts: false, verbosity: 0 });
  const document = await loadingTask.promise;
  const pages = [];
  for (let number = 1; number <= document.numPages; number += 1) {
    const content = await (await document.getPage(number)).getTextContent();
    pages.push(content.items.map((item) => item.str).join(' '));
  }
  // PDF.js 6 moved destroy() from the document proxy to its loading task.
  await loadingTask.destroy();
  return pages;
}

test('inspectSourcePdf reads page count and metadata without rendering', async () => {
  const info = await inspectSourcePdf(await makeSource());
  assert.equal(info.pageCount, 2);
  assert.equal(info.meta.title, 'Source title');
  assert.equal(info.meta.author, 'Source author');
  assert.deepEqual(info.features, { outlines: false, forms: false });
});

test('inspectSourcePdf detects bookmarks and form fields for page-edit safety warnings', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 500]);
  const field = doc.getForm().createTextField('customer.name');
  field.addToPage(page, { x: 30, y: 370, width: 180, height: 24 });

  const outlinesRef = doc.context.nextRef();
  const itemRef = doc.context.nextRef();
  doc.context.assign(outlinesRef, doc.context.obj({
    Type: 'Outlines',
    First: itemRef,
    Last: itemRef,
    Count: 1,
  }));
  doc.context.assign(itemRef, doc.context.obj({
    Title: 'Chapter 1',
    Parent: outlinesRef,
  }));
  doc.catalog.set(PDFName.of('Outlines'), outlinesRef);

  const info = await inspectSourcePdf(await doc.save());
  assert.equal(info.pageCount, 1);
  assert.deepEqual(info.features, { outlines: true, forms: true });
});

test('buildEditedPdf rejects an empty page list and invalid source pages', async () => {
  const sourceBytes = await makeSource();
  await assert.rejects(
    () => buildEditedPdf({ sourceBytes, present: { pages: [] } }),
    /至少要保留一页/,
  );
  await assert.rejects(
    () => buildEditedPdf({
      sourceBytes,
      present: { pages: [{ id: 'p1', srcIndex: 9, extraRotation: 0 }] },
    }),
    /不存在的源页/,
  );
});

test('buildEditedPdf keeps reordered pages, draws annotations and writes metadata', async () => {
  const sourceBytes = await makeSource();
  const fontBytes = new Uint8Array(await readFile(fontUrl));
  const pageId = 'page-copy-2';
  const out = await buildEditedPdf({
    sourceBytes,
    present: {
      pages: [
        { id: pageId, srcIndex: 1, extraRotation: 0 },
        { id: 'page-1', srcIndex: 0, extraRotation: 0 },
      ],
      meta: { title: 'Edited title', author: 'Edited author', keywords: 'one, two' },
      annotations: [
        {
          id: 'text-1',
          type: 'text',
          page: pageId,
          x: 30,
          y: 340,
          width: 330,
          text: 'E2E 批注：0123456789',
          lines: ['E2E 批注：0123456789'],
          fontSize: 18,
          bold: false,
          color: '#1d4ed8',
        },
        {
          id: 'ink-1',
          type: 'ink',
          page: pageId,
          points: [{ x: 30, y: 200 }, { x: 100, y: 240 }],
          color: '#e11d48',
          width: 3,
        },
        {
          id: 'rect-1',
          type: 'rect',
          page: pageId,
          x: 180,
          y: 150,
          width: 90,
          height: 50,
          stroke: '#e05242',
          strokeWidth: 2,
        },
        {
          id: 'ellipse-1',
          type: 'ellipse',
          page: pageId,
          x: 250,
          y: 300,
          width: 80,
          height: 40,
          stroke: '#0f766e',
          strokeWidth: 2,
        },
      ],
    },
    loadFont: async () => fontBytes,
  });

  assert.ok(out.length > 1_000_000, 'full embedded font should be present');
  const reloaded = await PDFDocument.load(out);
  assert.equal(reloaded.getPageCount(), 2);
  assert.equal(reloaded.getTitle(), 'Edited title');
  assert.equal(reloaded.getAuthor(), 'Edited author');
  assert.equal(reloaded.getKeywords(), 'one two');
  assert.equal(reloaded.getPage(0).getRotation().angle, 0);

  const pages = await extractText(out);
  assert.equal(pages.length, 2);
  assert.match(pages[0], /Base page two/);
  assert.match(pages[0], /E2E 批注：0123456789/);
  assert.match(pages[1], /Base page one/);
});

test('buildEditedPdf applies per-page extra rotation', async () => {
  const sourceBytes = await makeSource();
  const fontBytes = new Uint8Array(await readFile(fontUrl));
  const out = await buildEditedPdf({
    sourceBytes,
    present: {
      pages: [{ id: 'p1', srcIndex: 0, extraRotation: 90 }],
      meta: {},
      annotations: [],
    },
    loadFont: async () => fontBytes,
  });
  const reloaded = await PDFDocument.load(out);
  assert.equal(reloaded.getPageCount(), 1);
  assert.equal(reloaded.getPage(0).getRotation().angle, 90);
});

test('buildEditedPdf writes editable form values and bookmarks', async () => {
  const source = await PDFDocument.create();
  const first = source.addPage([400, 500]);
  source.addPage([400, 500]);
  const form = source.getForm();
  const name = form.createTextField('name');
  name.addToPage(first, { x: 30, y: 410, width: 180, height: 24 });
  const agree = form.createCheckBox('agree');
  agree.addToPage(first, { x: 30, y: 370, width: 18, height: 18 });
  const sourceBytes = await source.save();
  const fontBytes = new Uint8Array(await readFile(fontUrl));

  const read = await readPdfFormState(sourceBytes);
  assert.deepEqual(read.map((field) => [field.name, field.type]), [['name', 'text'], ['agree', 'checkbox']]);

  const out = await buildEditedPdf({
    sourceBytes,
    present: {
      pages: [
        { id: 'p1', srcIndex: 0, extraRotation: 0 },
        { id: 'p2', srcIndex: 1, extraRotation: 0 },
      ],
      annotations: [],
      meta: {},
      formValues: { name: '王小明', agree: true },
      bookmarks: [{ id: 'b1', title: '方法', pageId: 'p2' }],
    },
    loadFont: async () => fontBytes,
  });
  const reloaded = await PDFDocument.load(out);
  assert.equal(reloaded.getForm().getTextField('name').getText(), '王小明');
  assert.equal(reloaded.getForm().getCheckBox('agree').isChecked(), true);
  const after = await readPdfFormState(out);
  assert.deepEqual(after, [
    { name: 'name', type: 'text', value: '王小明', multiline: false, readOnly: false },
    { name: 'agree', type: 'checkbox', value: true, readOnly: false },
  ]);

  const loadingTask = pdfjs.getDocument({ data: out, useSystemFonts: false, verbosity: 0 });
  const pdf = await loadingTask.promise;
  const outline = await pdf.getOutline();
  assert.equal(outline.length, 1);
  assert.equal(outline[0].title, '方法');
  const destination = Array.isArray(outline[0].dest)
    ? outline[0].dest
    : await pdf.getDestination(outline[0].dest);
  const targetPage = await pdf.getPage(2);
  assert.equal(destination[0].num, targetPage.ref.num);
  await loadingTask.destroy();
});
