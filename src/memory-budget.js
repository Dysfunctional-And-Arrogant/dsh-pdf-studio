// Keep background PDF work inside a conservative slice of the machine's
// memory. The queue can still use all ten slots for small papers when there is
// plenty of headroom; under pressure it starts fewer tasks, and a large PDF is
// admitted only when its estimated working set fits in the remaining budget.
import { AUTO_SUMMARY_BATCH_SIZE } from './summary-queue.js';

const MiB = 1024 * 1024;

export const STARTUP_AUTO_CONCURRENCY = 3;
export const MIN_MEMORY_RESERVE_BYTES = 512 * MiB;
export const MAX_MEMORY_RESERVE_BYTES = 1024 * MiB;
export const MEMORY_RESERVE_RATIO = 0.15;
export const MIN_JS_HEAP_RESERVE_BYTES = 256 * MiB;
export const TASK_BASE_MEMORY_BYTES = 192 * MiB;
export const METADATA_TASK_MEMORY_BYTES = 16 * MiB;
export const PDF_MEMORY_MULTIPLIER = 2.5;

function finiteBytes(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

// On a large machine a percentage-only reserve can swallow all remaining free
// memory (for example, 15% of 32 GiB is 4.8 GiB). Cap the absolute reserve so
// a small paper may still use one of the ten safe slots under pressure; the
// fixed floor and the JS-heap reserve still stop new work before memory runs
// out. The next memory poll reduces or pauses admission again if usage rises.
function memoryReserveBytes(total) {
  return Math.min(
    MAX_MEMORY_RESERVE_BYTES,
    Math.max(MIN_MEMORY_RESERVE_BYTES, total * MEMORY_RESERVE_RATIO),
  );
}

/** Estimate the renderer working set for one automatic metadata/summary job. */
export function estimateTaskMemoryBytes(document) {
  if (!document || document.hasPdf === false) return METADATA_TASK_MEMORY_BYTES;
  return Math.ceil(TASK_BASE_MEMORY_BYTES + finiteBytes(document.sizeBytes) * PDF_MEMORY_MULTIPLIER);
}

/**
 * Return the safe number of background jobs (0–10).
 *
 * A sample combines the host's total/free physical memory with Chromium's JS
 * heap limits. `0` pauses new work while already-running jobs finish.
 */
export function computeMemoryConcurrency(snapshot) {
  const total = finiteBytes(snapshot?.totalMemory);
  const free = finiteBytes(snapshot?.freeMemory);
  if (!total || !free) return STARTUP_AUTO_CONCURRENCY;
  const reserve = memoryReserveBytes(total);
  let available = Math.max(0, free - reserve);
  const heapLimit = finiteBytes(snapshot?.jsHeapLimit);
  const heapUsed = finiteBytes(snapshot?.jsHeapUsed);
  if (heapLimit) {
    available = Math.min(available, Math.max(0, heapLimit - heapUsed - MIN_JS_HEAP_RESERVE_BYTES));
  }
  if (available <= 0) return 0;
  return Math.min(AUTO_SUMMARY_BATCH_SIZE, Math.floor(available / TASK_BASE_MEMORY_BYTES));
}

/**
 * An exact-size admission check used before the queue starts a task.
 * `reservedBytes` is the sum of estimates for jobs already in flight.
 */
export function hasMemoryForTask(snapshot, reservedBytes = 0, requiredBytes = 0) {
  const total = finiteBytes(snapshot?.totalMemory);
  const free = finiteBytes(snapshot?.freeMemory);
  if (!total || !free) return true;
  const reserve = memoryReserveBytes(total);
  let available = Math.max(0, free - reserve);
  const heapLimit = finiteBytes(snapshot?.jsHeapLimit);
  const heapUsed = finiteBytes(snapshot?.jsHeapUsed);
  if (heapLimit) {
    available = Math.min(available, Math.max(0, heapLimit - heapUsed - MIN_JS_HEAP_RESERVE_BYTES));
  }
  return Math.max(0, reservedBytes) + Math.max(0, requiredBytes) <= available;
}
