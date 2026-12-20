import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeSelectionRects,
  selectionRectsToPdf,
  pdfRectsViewportBox,
} from '../src/text-selection.js';

const rect = (left, top, width, height) => ({
  left, top, right: left + width, bottom: top + height, width, height,
});

test('mergeSelectionRects joins adjacent fragments on the same visual line', () => {
  const merged = mergeSelectionRects([
    rect(10, 20, 50, 12),
    rect(63, 20.2, 37, 12),
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].left, 10);
  assert.equal(merged[0].top, 20);
  assert.equal(merged[0].right, 100);
  assert.equal(merged[0].width, 90);
  assert.ok(Math.abs(merged[0].bottom - 32.2) < 1e-9);
});

test('mergeSelectionRects keeps real gaps and separate lines apart', () => {
  assert.equal(mergeSelectionRects([
    rect(10, 20, 50, 12),
    rect(68, 20, 20, 12),
  ]).length, 2);
  assert.equal(mergeSelectionRects([
    rect(10, 20, 50, 12),
    rect(10, 36, 50, 12),
  ]).length, 2);
});

test('mergeSelectionRects discards zero-sized browser artifacts', () => {
  const merged = mergeSelectionRects([
    rect(10, 20, 0, 12),
    rect(10, 20, 50, 0),
    rect(10, 20, 50, 12),
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].width, 50);
});

test('selectionRectsToPdf maps CSS pixels through the rendered page scale and flips y', () => {
  const layerRect = { left: 0, top: 0, width: 200, height: 300 };
  const viewport = {
    convertToPdfPoint: (x, y) => [x, 300 - y],
  };
  const out = selectionRectsToPdf(
    [rect(20, 30, 40, 12)],
    layerRect,
    viewport,
    100,
    150,
  );
  assert.deepEqual(out, [{ x: 10, y: 279, width: 20, height: 6 }]);
});

test('pdfRectsViewportBox returns the rendered bounding box of markup rects', () => {
  const viewport = { convertToViewportPoint: (x, y) => [x, 300 - y] };
  const box = pdfRectsViewportBox(
    [{ x: 10, y: 279, width: 20, height: 6 }],
    viewport,
  );
  assert.deepEqual(box, { left: 10, top: 15, right: 30, bottom: 21, width: 20, height: 6 });
  assert.equal(pdfRectsViewportBox([], viewport), null);
});
