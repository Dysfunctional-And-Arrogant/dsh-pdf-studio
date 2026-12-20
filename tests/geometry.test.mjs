import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeRotation,
  rectFromPoints,
  distancePointToSegment,
  textDirection,
  textAnnotationBox,
  textAnchorForTopLeft,
  translateAnnotation,
  cloneAnnotation,
} from '../src/geometry.js';

test('normalizeRotation keeps only quarter turns', () => {
  assert.equal(normalizeRotation(-90), 270);
  assert.equal(normalizeRotation(450), 90);
  assert.equal(normalizeRotation(179), 180);
  assert.equal(normalizeRotation(undefined), 0);
});

test('rectFromPoints accepts a rectangle drawn in any direction', () => {
  assert.deepEqual(rectFromPoints({ x: 80, y: 30 }, { x: 20, y: 90 }), {
    x: 20,
    y: 30,
    width: 60,
    height: 60,
  });
});

test('distancePointToSegment clamps to both endpoints', () => {
  assert.equal(distancePointToSegment({ x: 5, y: 4 }, { x: 0, y: 0 }, { x: 10, y: 0 }), 4);
  assert.equal(distancePointToSegment({ x: -3, y: 4 }, { x: 0, y: 0 }, { x: 10, y: 0 }), 5);
  assert.equal(distancePointToSegment({ x: 14, y: 3 }, { x: 0, y: 0 }, { x: 10, y: 0 }), 5);
  assert.equal(distancePointToSegment({ x: 2, y: 2 }, { x: 2, y: 2 }, { x: 2, y: 2 }), 0);
});

test('textDirection follows PDF user-space rotation', () => {
  const zero = textDirection(0);
  assert.deepEqual(zero.right, { x: 1, y: 0 });
  assert.ok(Math.abs(zero.up.y - 1) < 1e-9);
  const quarter = textDirection(90);
  assert.ok(Math.abs(quarter.right.x) < 1e-9);
  assert.equal(quarter.right.y, 1);
  assert.ok(Math.abs(quarter.down.x - 1) < 1e-9);
});

test('textAnnotationBox includes the wrapped lines and descender', () => {
  const box = textAnnotationBox({
    x: 100,
    y: 500,
    width: 200,
    fontSize: 20,
    lines: ['first', 'second', 'third'],
    rot: 0,
  });
  const step = 1.28 * 20;
  assert.equal(box.x, 100);
  assert.equal(box.width, 200);
  assert.equal(box.y, 500 - 0.25 * 20 - 2 * step);
  assert.ok(Math.abs(box.height - (0.86 * 20 + 0.25 * 20 + 2 * step)) < 1e-9);
});

test('textAnchorForTopLeft places the top-left corner at the pointer', () => {
  const anchor = textAnchorForTopLeft({ x: 200, y: 400 }, 0, 20);
  assert.ok(Math.abs(anchor.x - 200) < 1e-9);
  assert.ok(Math.abs(anchor.y - (400 - 0.86 * 20)) < 1e-9);
  const box = textAnnotationBox({ ...anchor, width: 100, fontSize: 20, lines: ['A'], rot: 0 });
  assert.ok(Math.abs(box.x - 200) < 1e-9);
  assert.ok(Math.abs(box.y + box.height - 400) < 1e-9);
});

test('translateAnnotation moves text and ink without mutating input', () => {
  const text = { type: 'text', x: 10, y: 20 };
  const moved = translateAnnotation(text, 5, -3);
  assert.deepEqual(moved, { type: 'text', x: 15, y: 17 });
  assert.deepEqual(text, { type: 'text', x: 10, y: 20 });

  const ink = { type: 'ink', points: [{ x: 1, y: 2 }, { x: 3, y: 4 }] };
  const movedInk = translateAnnotation(ink, 10, 20);
  assert.deepEqual(movedInk.points, [{ x: 11, y: 22 }, { x: 13, y: 24 }]);
  assert.deepEqual(ink.points, [{ x: 1, y: 2 }, { x: 3, y: 4 }]);
});

test('cloneAnnotation creates an independent copy', () => {
  const original = { type: 'text', lines: ['one'], x: 10 };
  const copy = cloneAnnotation(original);
  copy.lines.push('two');
  copy.x = 15;
  assert.deepEqual(original, { type: 'text', lines: ['one'], x: 10 });
});
