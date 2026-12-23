import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import { mergePdfBytes, parsePageGroups, splitPdfBytes } from '../src/page-organize.js';

async function makeDoc(widths) {
  const doc = await PDFDocument.create();
  for (const width of widths) doc.addPage([width, 300]);
  return doc.save();
}
async function widths(bytes) {
  const doc = await PDFDocument.load(bytes);
  return doc.getPages().map((page) => page.getWidth());
}

test('parsePageGroups accepts ranges and mixed page orders', () => {
  assert.deepEqual(parsePageGroups('1-3; 5', 6), [[0, 1, 2], [4]]);
  assert.deepEqual(parsePageGroups('3,1; 4', 4), [[2, 0], [3]]);
  assert.throws(() => parsePageGroups('1-3; 2-4', 3), /超出了/);
  assert.throws(() => parsePageGroups('1-3; x', 4), /无法识别/);
  assert.throws(() => parsePageGroups('', 4), /请输入/);
});

test('splitPdfBytes carries pages into ordered outputs without altering the source', async () => {
  const source = await makeDoc([101, 202, 303, 404]);
  const outputs = await splitPdfBytes(source, '1,3; 4');
  assert.equal(outputs.length, 2);
  assert.deepEqual(await widths(outputs[0]), [101, 303]);
  assert.deepEqual(await widths(outputs[1]), [404]);
  assert.deepEqual(await widths(source), [101, 202, 303, 404]);
});

test('mergePdfBytes preserves input page order and rejects invalid inputs', async () => {
  const first = await makeDoc([111, 122]);
  const second = await makeDoc([222, 244]);
  const merged = await mergePdfBytes([{ name: 'first.pdf', bytes: first }, { name: 'second.pdf', bytes: second }]);
  assert.deepEqual(await widths(merged), [111, 122, 222, 244]);
  assert.deepEqual(await widths(first), [111, 122]);
  assert.deepEqual(await widths(second), [222, 244]);
  await assert.rejects(() => mergePdfBytes([{ name: 'only.pdf', bytes: first }]), /至少选择两个 PDF/);
  await assert.rejects(() => mergePdfBytes([{ name: 'a.pdf', bytes: first }, { name: 'empty.pdf', bytes: new Uint8Array() }]), /空文件/);
});
