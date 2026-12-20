import test from 'node:test';
import assert from 'node:assert/strict';
import { wrapText, approximateMeasurePx } from '../src/text-layout.js';

test('approximateMeasurePx distinguishes CJK, spaces and ASCII', () => {
  assert.equal(approximateMeasurePx('中文'), 200);
  assert.ok(Math.abs(approximateMeasurePx(' ') - 28) < 1e-9);
  assert.ok(approximateMeasurePx('mmmm') > approximateMeasurePx('iiii'));
});

test('wrapText wraps Chinese at character boundaries', () => {
  const lines = wrapText('一二三四五六七八九十', approximateMeasurePx, 20, 100);
  assert.deepEqual(lines, ['一二三四五', '六七八九十']);
});

test('wrapText keeps whole English words and drops separator spaces', () => {
  const lines = wrapText('PDF Studio makes room for long words', approximateMeasurePx, 20, 200);
  assert.ok(lines.length > 1);
  assert.equal(lines.join(' ').replace(/\s+/g, ' '), 'PDF Studio makes room for long words');
  for (const line of lines) {
    assert.ok((approximateMeasurePx(line) / 100) * 20 <= 200.01);
  }
});

test('wrapText hard-breaks an overlong token', () => {
  const lines = wrapText('abcdefghijklmnopqrstuvwxyz', approximateMeasurePx, 20, 100);
  assert.ok(lines.length > 1);
  assert.equal(lines.join(''), 'abcdefghijklmnopqrstuvwxyz');
});

test('wrapText preserves explicit paragraphs, including trailing newlines', () => {
  assert.deepEqual(wrapText('a\n\nb', approximateMeasurePx, 16, 200), ['a', '', 'b']);
  assert.deepEqual(wrapText('a\nb\n', approximateMeasurePx, 16, 200), ['a', 'b', '']);
  assert.deepEqual(wrapText('', approximateMeasurePx, 16, 200), ['']);
});
