import test from 'node:test';
import assert from 'node:assert/strict';
import {
  charRectViewport,
  findTextRange,
  hitTestTextPage,
  textRectsViewport,
  textSelectionFromRange,
} from '../src/text-index.js';

const identityViewport = {
  convertToViewportPoint: (x, y) => [x, y],
  convertToPdfPoint: (x, y) => [x, y],
};

function indexedText(text, advances) {
  const boxes = [];
  let left = 0;
  for (let i = 0; i < text.length; i += 1) {
    const right = left + advances[i];
    // PDFium stores a box as [left, right, bottom, top].
    boxes.push(left, right, 40, 52);
    left = right;
  }
  return { text, boxes: new Float32Array(boxes) };
}

function withBaselines(data, baselines) {
  const origins = new Float32Array(data.text.length * 2);
  for (let i = 0; i < data.text.length; i += 1) {
    if (baselines[i] === undefined) continue;
    origins[i * 2] = 0;
    origins[i * 2 + 1] = baselines[i];
  }
  return { ...data, origins };
}

test('character boxes become viewport rects and invalid boxes are discarded', () => {
  const data = indexedText('AB', [8, 8]);
  assert.deepEqual(charRectViewport(data, 0, identityViewport), {
    left: 0, top: 40, right: 8, bottom: 52, width: 8, height: 12,
  });
  const degenerate = { text: 'x', boxes: new Float32Array([0, 0, 40, 52]) };
  assert.equal(charRectViewport(degenerate, 0, identityViewport), null);
});

test('hit testing prefers the character whose own box contains the point', () => {
  // "PDF STUDIO": PDFium's side bearings overlap. An inside hit must resolve
  // to the real glyph rather than a padded neighbour, or the first P is lost.
  const data = { text: 'PF', boxes: new Float32Array([0, 8, 40, 52, 6, 14, 40, 52]) };
  assert.equal(hitTestTextPage(data, identityViewport, { x: 4.2, y: 45 }), 0);
  assert.equal(hitTestTextPage(data, identityViewport, { x: 13, y: 45 }), 1);
  assert.equal(hitTestTextPage(data, identityViewport, { x: 100, y: 100 }), -1);
});

test('literal search reports every occurrence for cross-page ready query paths', () => {
  assert.deepEqual(findTextRange({ text: 'PDF STUDIO · PDF STUDIO' }, 'PDF STUDIO'), {
    start: 0, end: 9,
  });
  assert.deepEqual(findTextRange({ text: 'PDF STUDIO · PDF STUDIO' }, 'PDF STUDIO', 1), {
    start: 13, end: 22,
  });
  assert.equal(findTextRange({ text: 'PDF STUDIO' }, 'missing'), null);
});

test('a character range produces text, PDF-space rects and the matching viewport box', () => {
  const data = indexedText('ABC', [10, 10, 10]);
  const selection = textSelectionFromRange(data, identityViewport, 0, 1, 100, 100);
  assert.equal(selection.text, 'AB');
  assert.equal(selection.rects.length, 1);
  assert.deepEqual(selection.rects[0], { x: 0, y: 40, width: 20, height: 12 });
  assert.equal(selection.box.left, 0);
  assert.equal(selection.box.right, 20);
  assert.equal(textRectsViewport(data, identityViewport, 1, 2).length, 1);
});

test('PDFium baselines make one continuous line rect across wide word gaps', () => {
  // Before this change mergeSelectionRects split at the 30px gap (>4.5px)
  // and based the underline on per-word glyph bottoms. The baseline-based
  // line rect stays whole and uses one consistent bottom.
  const data = withBaselines(indexedText('ABCDE', [8, 8, 30, 8, 8]), new Array(5).fill(48));
  const rects = textRectsViewport(data, identityViewport, 0, 4);
  assert.equal(rects.length, 1);
  assert.equal(rects[0].left, 0);
  assert.equal(rects[0].right, 62);
  assert.ok(Math.abs(rects[0].height - 9.76) < 1e-6, 'line height should come from baseline + descent');
  assert.ok(Math.abs(rects[0].bottom - 49.76) < 1e-6);
});

test('descenders and CJK ink bottoms no longer give visible lines different underlines', () => {
  const text = 'AB\r\nCD';
  // Let the first line's ink extend below the baseline while the second has
  // no descender. Origin y still describes each line's shared baseline.
  const data = {
    text,
    boxes: new Float32Array([
      0, 8, 40, 52, 8, 16, 40, 52, 16, 16, 48, 48,
      16, 16, 48, 48, 16, 24, 56, 68, 24, 32, 56, 68,
    ]),
  };
  const withOrigins = withBaselines(data, [48, 48, undefined, undefined, 64, 64]);
  const rects = textRectsViewport(withOrigins, identityViewport, 0, 5);
  assert.equal(rects.length, 2);
  assert.ok(Math.abs(rects[0].height - rects[1].height) < 1e-6);
  assert.ok(Math.abs((rects[1].bottom - rects[0].bottom) - 16) < 1e-6);
});
