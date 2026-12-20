import test from 'node:test';
import assert from 'node:assert/strict';
import { shouldDrawAnnotationSelection } from '../src/render.js';

test('every selected annotation, including text markups, shows its selection frame', () => {
  for (const type of ['text', 'ink', 'rect', 'ellipse', 'highlight']) {
    assert.equal(shouldDrawAnnotationSelection({ type }), true);
  }
  for (const kind of ['highlight', 'underline', 'squiggle', 'strike']) {
    assert.equal(shouldDrawAnnotationSelection({ type: 'markup', kind }), true);
  }
  assert.equal(shouldDrawAnnotationSelection(null), false);
});
