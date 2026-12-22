// Automatic article-summary work is intentionally capped. Large imports can
// contain hundreds of PDFs; starting every model request at once would swamp
// the model provider and make progress hard to follow.
export const AUTO_SUMMARY_BATCH_SIZE = 10;

/**
 * A small FIFO work queue with a fixed number of active slots.
 *
 * `runner` is called with an entry `{ key, payload, promise }`. The promise
 * returned to callers settles after that entry runs (including after it waits
 * behind earlier work). A duplicate enqueue of an unfinished key reuses the
 * same promise, so a document cannot be sent to the model twice concurrently.
 */
export function createSummaryQueue({
  limit = AUTO_SUMMARY_BATCH_SIZE,
  getLimit = null,
  canStart = null,
  runner,
  onStart = () => {},
  onFinish = () => {},
} = {}) {
  if (!Number.isInteger(limit) || limit < 1) throw new TypeError('limit must be a positive integer');
  if (getLimit !== null && typeof getLimit !== 'function') throw new TypeError('getLimit must be a function');
  if (canStart !== null && typeof canStart !== 'function') throw new TypeError('canStart must be a function');
  if (typeof runner !== 'function') throw new TypeError('runner must be a function');

  const waiting = [];
  const jobs = new Map();
  let active = 0;
  let pumping = false;

  function currentLimit() {
    if (!getLimit) return limit;
    const value = Math.trunc(Number(getLimit()));
    return Number.isFinite(value) ? Math.max(0, value) : limit;
  }

  function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (active < currentLimit() && waiting.length) {
        // Memory pressure can block a large PDF while smaller queued jobs can
        // still use the remaining safe budget. Do not let one heavy entry
        // hold up the whole list; it stays first in line for its own turn.
        const index = waiting.findIndex((candidate) => (
          jobs.get(candidate.key) === candidate && (!canStart || canStart(candidate))
        ));
        if (index < 0) break;
        const [entry] = waiting.splice(index, 1);
      active += 1;
      onStart(entry);

      let started;
      try {
        started = runner(entry);
      } catch (error) {
        started = Promise.reject(error);
      }
      Promise.resolve(started)
        .then(
          (value) => ({ value }),
          (error) => {
            console.warn('[PDF Studio] 文章总结队列任务失败：', error);
            return { value: null };
          },
        )
        .then(({ value }) => {
          active -= 1;
          if (jobs.get(entry.key) === entry) jobs.delete(entry.key);
          onFinish(entry);
          entry.resolve(value);
          pump();
        });
      }
    } finally {
      pumping = false;
    }
  }

  function enqueue(key, payload) {
    const existing = jobs.get(key);
    if (existing) return existing.promise;

    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    const entry = { key, payload, promise, resolve };
    jobs.set(key, entry);
    waiting.push(entry);
    pump();
    return promise;
  }

  /** Drop entries that have not started yet; already-running work is untouched. */
  function clearWaiting() {
    const dropped = waiting.splice(0, waiting.length);
    for (const entry of dropped) {
      if (jobs.get(entry.key) !== entry) continue;
      jobs.delete(entry.key);
      entry.resolve(null);
    }
    return dropped;
  }

  return {
    enqueue,
    clearWaiting,
    /** Re-evaluate the current dynamic limit/capacity, e.g. after memory frees. */
    poke: pump,
    get active() { return active; },
    get waiting() { return waiting.length; },
    get size() { return jobs.size; },
    get limit() { return currentLimit(); },
  };
}
