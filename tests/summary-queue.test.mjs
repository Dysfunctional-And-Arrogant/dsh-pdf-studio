import test from 'node:test';
import assert from 'node:assert/strict';
import { AUTO_SUMMARY_BATCH_SIZE, createSummaryQueue } from '../src/summary-queue.js';

test('automatic summaries run ten at a time and continue in FIFO order', async () => {
  const releases = [];
  const started = [];
  let active = 0;
  let maxActive = 0;
  const queue = createSummaryQueue({
    limit: AUTO_SUMMARY_BATCH_SIZE,
    runner: async (entry) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      started.push(entry.key);
      await new Promise((resolve) => releases.push(resolve));
      active -= 1;
      return entry.key;
    },
  });

  assert.equal(AUTO_SUMMARY_BATCH_SIZE, 10);
  const promises = Array.from({ length: 23 }, (_, index) => queue.enqueue(`doc-${index}`, { index }));
  assert.equal(started.length, 10, 'only the first ten documents should start immediately');
  assert.equal(queue.active, 10);
  assert.equal(queue.waiting, 13);

  while (started.length < 23) {
    const release = releases.shift();
    assert.ok(release, 'there should be an in-flight job to finish');
    release();
    await new Promise((resolve) => setImmediate(resolve));
  }
  while (releases.length) {
    releases.shift()();
    await new Promise((resolve) => setImmediate(resolve));
  }

  const results = await Promise.all(promises);
  assert.equal(maxActive, 10, 'never more than ten model jobs may be in flight');
  assert.deepEqual(started, Array.from({ length: 23 }, (_, index) => `doc-${index}`), 'the queue should preserve FIFO order');
  assert.equal(results.length, 23);
  assert.equal(queue.active, 0);
  assert.equal(queue.waiting, 0);
  assert.equal(queue.size, 0);
});

test('duplicate enqueue of an unfinished document shares one job', async () => {
  const releases = [];
  let calls = 0;
  const queue = createSummaryQueue({
    limit: 2,
    runner: async (entry) => {
      calls += 1;
      await new Promise((resolve) => releases.push(resolve));
      return entry.payload;
    },
  });

  const first = queue.enqueue('same-document', { call: 1 });
  const duplicate = queue.enqueue('same-document', { call: 2 });
  assert.strictEqual(duplicate, first);
  assert.equal(calls, 1);
  releases.shift()();
  assert.deepEqual(await first, { call: 1 });
  assert.equal(queue.size, 0);

  const retry = queue.enqueue('same-document', { call: 3 });
  releases.shift()();
  assert.deepEqual(await retry, { call: 3 });
  assert.equal(calls, 2, 'a finished document may be enqueued again by an explicit retry');
});

test('clearing the queue only settles jobs that have not started', async () => {
  let release;
  const queue = createSummaryQueue({
    limit: 1,
    runner: () => new Promise((resolve) => { release = resolve; }),
  });
  const running = queue.enqueue('running', null);
  const waiting = queue.enqueue('waiting', null);

  const dropped = queue.clearWaiting();
  assert.deepEqual(dropped.map((entry) => entry.key), ['waiting']);
  assert.equal(await waiting, null);
  assert.equal(queue.waiting, 0);
  assert.equal(queue.active, 1);

  release('finished');
  assert.equal(await running, 'finished');
});

test('a failed job resolves to null and does not block the next document', async () => {
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const queue = createSummaryQueue({
      limit: 1,
      runner: async (entry) => {
        if (entry.key === 'bad') throw new Error('expected test failure');
        return entry.key;
      },
    });
    const results = await Promise.all([queue.enqueue('bad', null), queue.enqueue('next', null)]);
    assert.deepEqual(results, [null, 'next']);
  } finally {
    console.warn = originalWarn;
  }
});

test('dynamic limit can pause, resume, and shrink without overlapping extra work', async () => {
  const releases = [];
  const started = [];
  let limit = 0;
  const queue = createSummaryQueue({
    getLimit: () => limit,
    runner: async (entry) => {
      started.push(entry.key);
      await new Promise((resolve) => releases.push(resolve));
      return entry.key;
    },
  });
  const promises = ['one', 'two', 'three'].map((key) => queue.enqueue(key, null));
  assert.equal(started.length, 0, 'limit 0 pauses new work');
  limit = 2;
  queue.poke();
  assert.deepEqual(started, ['one', 'two']);
  limit = 1;
  releases.shift()();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, ['one', 'two'], 'one still-running job plus dynamic limit 1 blocks new starts');
  releases.shift()();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, ['one', 'two', 'three']);
  releases.shift()();
  assert.deepEqual(await Promise.all(promises), ['one', 'two', 'three']);
  assert.equal(queue.active, 0);
});

test('canStart can park a heavy entry without starving a lighter one behind it', async () => {
  let releaseFirst;
  const started = [];
  let allowed = false;
  const queue = createSummaryQueue({
    limit: 2,
    canStart: (entry) => entry.payload.weight < 100 || allowed,
    runner: async (entry) => {
      started.push(entry.key);
      if (entry.key === 'small') await new Promise((resolve) => { releaseFirst = resolve; });
      return entry.key;
    },
  });
  const heavy = queue.enqueue('heavy', { weight: 500 });
  const small = queue.enqueue('small', { weight: 1 });
  assert.deepEqual(started, ['small'], 'small job bypasses a memory-blocked heavy job');
  allowed = true;
  queue.poke();
  assert.deepEqual(started, ['small', 'heavy']);
  releaseFirst();
  assert.deepEqual(await Promise.all([heavy, small]), ['heavy', 'small']);
});
