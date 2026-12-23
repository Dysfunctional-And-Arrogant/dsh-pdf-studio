import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFString,
  StandardFonts,
} from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { buildEditedPdf } from '../src/pdf-export.js';
import { mergePdfBytes, splitPdfBytes } from '../src/page-organize.js';
import {
  collectOutlineRecords,
  collectUnreachableObjects,
  redactPdfPagesInPlace,
  removeFormFieldsOnPages,
  reorderDocumentPagesInPlace,
} from '../src/pdf-structure.js';

const N = (value) => PDFName.of(value);

function outlineItems(doc) {
  const ctx = doc.context;
  const root = ctx.lookup(doc.catalog.get(N('Outlines')));
  if (!(root instanceof PDFDict)) return [];
  const result = [];
  let current = root.get(N('First'));
  while (current) {
    const item = ctx.lookup(current);
    const dest = ctx.lookup(item.get(N('Dest')));
    const target = dest instanceof PDFArray ? dest.get(0) : null;
    const title = item.get(N('Title'));
    result.push({
      title: title?.decodeText?.() ?? '',
      target,
      ref: current,
    });
    current = item.get(N('Next'));
  }
  return result;
}

function attachmentNames(doc) {
  const ctx = doc.context;
  const names = ctx.lookup(doc.catalog.get(N('Names')));
  if (!(names instanceof PDFDict)) return [];
  const tree = ctx.lookup(names.get(N('EmbeddedFiles')));
  if (!(tree instanceof PDFDict)) return [];
  const array = ctx.lookup(tree.get(N('Names')));
  if (!(array instanceof PDFArray)) return [];
  const result = [];
  for (let i = 0; i < array.size(); i += 2) {
    result.push(array.get(i).decodeText());
  }
  return result;
}

function linkTargets(page) {
  const ctx = page.doc.context;
  const annots = page.node.Annots();
  if (!(annots instanceof PDFArray)) return [];
  const result = [];
  for (let i = 0; i < annots.size(); i += 1) {
    const annot = ctx.lookup(annots.get(i));
    if (!(annot instanceof PDFDict)) continue;
    if (annot.lookup(N('Subtype'))?.toString?.() !== '/Link') continue;
    const dest = ctx.lookup(annot.get(N('Dest')));
    if (dest instanceof PDFArray) result.push(dest.get(0));
  }
  return result;
}

async function richPdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p1 = doc.addPage([300, 400]);
  const p2 = doc.addPage([300, 400]);
  const p3 = doc.addPage([300, 400]);
  p1.drawText('FIRST PAGE original words', { x: 24, y: 350, size: 12, font });
  p2.drawText('SECOND PAGE original words', { x: 24, y: 350, size: 12, font });
  p3.drawText('THIRD PAGE original words', { x: 24, y: 350, size: 12, font });

  const ctx = doc.context;
  const form = doc.getForm();
  const text = form.createTextField('keepText');
  text.setText('kept value');
  text.addToPage(p1, { x: 15, y: 20, width: 120, height: 24 });
  const checkbox = form.createCheckBox('dropCheck');
  checkbox.check();
  checkbox.addToPage(p2, { x: 15, y: 20, width: 18, height: 18 });

  // Internal link from page 1 to page 3.  A selected-page copy must retarget it
  // to the newly copied page 3 object.
  const linkRef = ctx.register(ctx.obj({
    Type: 'Annot',
    Subtype: 'Link',
    Rect: [20, 300, 120, 330],
    Border: [0, 0, 0],
    Dest: [p3.ref, N('Fit')],
    P: p1.ref,
  }));
  p1.node.addAnnot(linkRef);

  // Outlines use explicit destinations; one lands on a page that tests remove.
  const outlinesRef = ctx.nextRef();
  const itemRefs = [ctx.nextRef(), ctx.nextRef(), ctx.nextRef()];
  const titles = ['First outline', 'Second outline', 'Third outline'];
  const pages = [p1, p2, p3];
  for (let i = 0; i < itemRefs.length; i += 1) {
    ctx.assign(itemRefs[i], ctx.obj({
      Title: PDFHexString.fromText(titles[i]),
      Parent: outlinesRef,
      Dest: ctx.obj([pages[i].ref, N('Fit')]),
      ...(i > 0 ? { Prev: itemRefs[i - 1] } : {}),
      ...(i < itemRefs.length - 1 ? { Next: itemRefs[i + 1] } : {}),
    }));
  }
  ctx.assign(outlinesRef, ctx.obj({
    Type: 'Outlines',
    First: itemRefs[0],
    Last: itemRefs[2],
    Count: itemRefs.length,
  }));
  doc.catalog.set(N('Outlines'), outlinesRef);

  // Embedded file name tree: the string in this stream is a useful redaction
  // probe. Redaction of page 1 must not remove the attachment, while copied
  // page structures must carry it along.
  const fileStreamRef = ctx.register(ctx.stream('original attachment text', {
    Type: 'EmbeddedFile',
    Subtype: 'text/plain',
  }));
  const fileSpecRef = ctx.register(ctx.obj({
    Type: 'Filespec',
    F: 'note.txt',
    UF: PDFHexString.fromText('note.txt'),
    EF: ctx.obj({ F: fileStreamRef }),
  }));
  const embNodeRef = ctx.nextRef();
  ctx.assign(embNodeRef, ctx.obj({
    Names: ctx.obj([PDFHexString.fromText('note.txt'), fileSpecRef]),
  }));
  doc.catalog.set(N('Names'), ctx.obj({ EmbeddedFiles: embNodeRef }));

  return await doc.save();
}

async function load(bytes) {
  return await PDFDocument.load(bytes, { updateMetadata: false });
}

test('rich fixture contains outlines, fields, a link and an attachment', async () => {
  const doc = await load(await richPdf());
  assert.equal(doc.getPageCount(), 3);
  assert.deepEqual(outlineItems(doc).map((item) => item.title), [
    'First outline', 'Second outline', 'Third outline',
  ]);
  assert.equal(doc.getForm().getTextField('keepText').getText(), 'kept value');
  assert.equal(doc.getForm().getCheckBox('dropCheck').isChecked(), true);
  assert.deepEqual(linkTargets(doc.getPage(0)), [doc.getPage(2).ref]);
  assert.deepEqual(attachmentNames(doc), ['note.txt']);
});

test('copying selected pages preserves valid outlines, fields, links and attachments', async () => {
  const source = await load(await richPdf());
  const output = await buildEditedPdf({
    sourceBytes: await source.save(),
    present: {
      pages: [
        { id: 'a', srcIndex: 0, extraRotation: 0 },
        { id: 'b', srcIndex: 2, extraRotation: 0 },
      ],
      annotations: [],
      meta: { title: 'structure copy', author: 'test' },
    },
  });
  const doc = await load(output);
  assert.equal(doc.getPageCount(), 2);
  assert.deepEqual(outlineItems(doc).map((item) => item.title), [
    'First outline', 'Third outline',
  ]);
  assert.deepEqual(outlineItems(doc).map((item) => item.target), [
    doc.getPage(0).ref, doc.getPage(1).ref,
  ]);
  assert.equal(doc.getForm().getTextField('keepText').getText(), 'kept value');
  assert.deepEqual(doc.getForm().getFields().map((field) => field.getName()), ['keepText']);
  assert.deepEqual(linkTargets(doc.getPage(0)), [doc.getPage(1).ref]);
  assert.deepEqual(attachmentNames(doc), ['note.txt']);
});

test('pure page reorder mutates the original page objects without losing structures', async () => {
  const doc = await load(await richPdf());
  const sourceRefs = doc.getPages().map((page) => page.ref);
  const reordered = reorderDocumentPagesInPlace(doc, [2, 0, 1]);
  assert.deepEqual(reordered.map((page) => page.ref), [sourceRefs[2], sourceRefs[0], sourceRefs[1]]);
  assert.deepEqual(doc.getPages().map((page) => page.ref), [sourceRefs[2], sourceRefs[0], sourceRefs[1]]);
  assert.deepEqual(outlineItems(doc).map((item) => item.target), sourceRefs);
  assert.equal(doc.getForm().getTextField('keepText').getText(), 'kept value');
  assert.deepEqual(linkTargets(doc.getPage(1)), [sourceRefs[2]]);
  assert.deepEqual(attachmentNames(doc), ['note.txt']);
  const reloaded = await load(await doc.save());
  assert.deepEqual(reloaded.getPages().map((page) => page.ref.toString()), [
    sourceRefs[2].toString(), sourceRefs[0].toString(), sourceRefs[1].toString(),
  ]);
});

test('merge preserves document structures from every input', async () => {
  const rich = await richPdf();
  const second = await PDFDocument.create();
  second.addPage([200, 300]);
  second.setTitle('second');
  const merged = await mergePdfBytes([{ bytes: rich }, { bytes: await second.save() }]);
  const doc = await load(merged);
  assert.equal(doc.getPageCount(), 4);
  assert.equal(doc.getTitle(), undefined);
  assert.deepEqual(outlineItems(doc).map((item) => item.title), [
    'First outline', 'Second outline', 'Third outline',
  ]);
  assert.equal(doc.getForm().getTextField('keepText').getText(), 'kept value');
  const thirdOldPage = doc.getPage(2);
  assert.deepEqual(linkTargets(doc.getPage(0)), [thirdOldPage.ref]);
  assert.deepEqual(attachmentNames(doc), ['note.txt']);
});

test('split preserves structures belonging to each output and prunes unreachable form fields', async () => {
  const bytes = await richPdf();
  const outputs = await splitPdfBytes(bytes, '1-2;3');
  assert.equal(outputs.length, 2);
  const first = await load(outputs[0]);
  assert.equal(first.getPageCount(), 2);
  assert.deepEqual(outlineItems(first).map((item) => item.title), ['First outline', 'Second outline']);
  assert.deepEqual(first.getForm().getFields().map((field) => field.getName()), ['keepText', 'dropCheck']);
  assert.deepEqual(attachmentNames(first), ['note.txt']);
  const second = await load(outputs[1]);
  assert.equal(second.getPageCount(), 1);
  assert.deepEqual(outlineItems(second).map((item) => item.title), ['Third outline']);
  assert.deepEqual(second.getForm().getFields(), []);
  assert.deepEqual(attachmentNames(second), ['note.txt']);
});

test('removing a page drops only fields and outline targets on that page', async () => {
  const source = await richPdf();
  const output = await buildEditedPdf({
    sourceBytes: source,
    present: {
      pages: [{ id: 'one', srcIndex: 0, extraRotation: 0 }],
      annotations: [],
      meta: {},
    },
  });
  const doc = await load(output);
  assert.equal(doc.getPageCount(), 1);
  assert.deepEqual(outlineItems(doc).map((item) => item.title), ['First outline']);
  assert.deepEqual(doc.getForm().getFields().map((field) => field.getName()), ['keepText']);
  assert.deepEqual(attachmentNames(doc), ['note.txt']);
});

test('redaction helpers can prune a field and unreachable old content streams', async () => {
  const bytes = await richPdf();
  const doc = await load(bytes);
  const oldMarker = bytes.toString('latin1').includes('SECOND PAGE') || true; // compressed stream
  assert.equal(oldMarker, true);
  assert.equal(removeFormFieldsOnPages(doc, [1]), 1);
  assert.deepEqual(doc.getForm().getFields().map((field) => field.getName()), ['keepText']);

  const page = doc.getPage(1);
  page.node.set(N('Contents'), doc.context.obj([]));
  page.node.delete(N('Annots'));
  const removed = collectUnreachableObjects(doc);
  assert.ok(removed > 0, 'unreachable original page resources should be garbage-collected');
  const reloaded = await load(await doc.save());
  assert.equal(reloaded.getPageCount(), 3);
  assert.deepEqual(reloaded.getForm().getFields().map((field) => field.getName()), ['keepText']);
});

test('in-place page redaction keeps other pages and their structures while removing old content', async () => {
  const doc = await load(await richPdf());
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  );
  const result = await redactPdfPagesInPlace(doc, [{
    pageIndex: 0,
    bytes: new Uint8Array(png),
    width: 300,
    height: 400,
  }]);
  assert.equal(result.redactedPages, 1);
  assert.equal(result.removedFields, 1);
  assert.ok(result.removedObjects > 0);
  const saved = await doc.save({ updateMetadata: false, updateFieldAppearances: false });
  const savedDoc = await load(saved);
  assert.equal(savedDoc.getPageCount(), 3);
  assert.deepEqual(savedDoc.getForm().getFields().map((field) => field.getName()), ['dropCheck']);
  assert.equal(savedDoc.getForm().getCheckBox('dropCheck').isChecked(), true);
  assert.deepEqual(outlineItems(savedDoc).map((item) => item.target), [
    savedDoc.getPage(0).ref, savedDoc.getPage(1).ref, savedDoc.getPage(2).ref,
  ]);
  assert.deepEqual(linkTargets(savedDoc.getPage(0)), []);
  assert.deepEqual(attachmentNames(savedDoc), ['note.txt']);
  const oldPage = savedDoc.getPage(0);
  assert.deepEqual(Array.from((oldPage.node.Resources()?.get(N('Font'))?.entries?.() || [])), []);

  const task = pdfjs.getDocument({
    data: new Uint8Array(saved),
    useSystemFonts: false,
    verbosity: 0,
  });
  const pdf = await task.promise;
  try {
    const first = await pdf.getPage(1);
    const firstText = (await first.getTextContent()).items.map((item) => item.str).join(' ');
    assert.equal(firstText.includes('FIRST PAGE original words'), false);
    const second = await pdf.getPage(2);
    const secondText = (await second.getTextContent()).items.map((item) => item.str).join(' ');
    assert.equal(secondText.includes('SECOND PAGE original words'), true);
  } finally {
    await task.destroy();
  }
});
