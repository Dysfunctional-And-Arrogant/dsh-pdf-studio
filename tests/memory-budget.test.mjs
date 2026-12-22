import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeMemoryConcurrency,
  estimateTaskMemoryBytes,
  hasMemoryForTask,
  STARTUP_AUTO_CONCURRENCY,
} from '../src/memory-budget.js';

const GiB = 1024 ** 3;

test('memory budget allows ten small jobs when the machine has ample headroom', () => {
  const sample = { totalMemory: 32 * GiB, freeMemory: 12 * GiB };
  assert.equal(computeMemoryConcurrency(sample), 10);
  assert.equal(computeMemoryConcurrency(null), STARTUP_AUTO_CONCURRENCY);
});

test('memory budget pauses or reduces jobs when free memory falls', () => {
  // At 32 GiB the reserve is capped at 1 GiB: 1.2 GiB free leaves room for one
  // 192 MiB slot, while 1 GiB or less pauses new work; 3 GiB free can use all
  // ten slots.
  assert.equal(computeMemoryConcurrency({ totalMemory: 32 * GiB, freeMemory: 1.2 * GiB }), 1);
  assert.equal(computeMemoryConcurrency({ totalMemory: 32 * GiB, freeMemory: 1 * GiB }), 0);
  assert.equal(computeMemoryConcurrency({ totalMemory: 32 * GiB, freeMemory: 0.5 * GiB }), 0);
  assert.equal(computeMemoryConcurrency({ totalMemory: 32 * GiB, freeMemory: 3 * GiB }), 10);
  assert.equal(computeMemoryConcurrency({ totalMemory: 32 * GiB, freeMemory: 12 * GiB, jsHeapLimit: 4 * GiB, jsHeapUsed: 3.8 * GiB }), 0);
});

test('large PDFs reserve proportionally more memory than small ones', () => {
  const small = estimateTaskMemoryBytes({ hasPdf: true, sizeBytes: 1 * 1024 * 1024 });
  const large = estimateTaskMemoryBytes({ hasPdf: true, sizeBytes: 700 * 1024 * 1024 });
  assert.ok(large > small * 5);
  assert.equal(estimateTaskMemoryBytes({ hasPdf: false }), 16 * 1024 * 1024);
});

test('a huge PDF waits until existing work plus its working set fits the safe budget', () => {
  const sample = { totalMemory: 32 * GiB, freeMemory: 6 * GiB };
  const huge = estimateTaskMemoryBytes({ hasPdf: true, sizeBytes: 1.5 * GiB });
  assert.equal(hasMemoryForTask(sample, 4 * 1024 ** 3, huge), false);
  assert.equal(hasMemoryForTask({ totalMemory: 32 * GiB, freeMemory: 18 * GiB }, 0, huge), true);
});
