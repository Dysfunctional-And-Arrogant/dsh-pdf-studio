// Character geometry index for PDFium's own text page. The UI only needs
// PDF-coordinate character boxes; hit-testing and selection assembly both
// happen on these numbers, without a hidden DOM text layer.
import { lineRectsToPdf, mergeSelectionRects, pdfRectsViewportBox } from './text-selection.js';

const TEXT_WORKER_PATH = '/api/pdf-studio/assets/pdfium-text.worker.js';
const WASM_PATH = '/api/pdf-studio/assets/pdfium.wasm';
const MAX_SELECTION_CHARS = 12000;

/** PDFium's per-character quad corners in viewport/CSS coordinates. */
export function charRectViewport(data, index, viewport) {
  const offset = index * 4;
  const left = data.boxes[offset];
  const right = data.boxes[offset + 1];
  const bottom = data.boxes[offset + 2];
  const top = data.boxes[offset + 3];
  const [ax, ay] = viewport.convertToViewportPoint(left, top);
  const [bx, by] = viewport.convertToViewportPoint(right, bottom);
  const x1 = Math.min(ax, bx);
  const y1 = Math.min(ay, by);
  const x2 = Math.max(ax, bx);
  const y2 = Math.max(ay, by);
  if (![x1, y1, x2, y2].every(Number.isFinite) || x2 - x1 < 0.2 || y2 - y1 < 0.2) return null;
  return { left: x1, top: y1, right: x2, bottom: y2, width: x2 - x1, height: y2 - y1 };
}

/** Viewport-space baseline of a glyph, or null for synthetic/legacy data. */
export function charBaselineViewport(data, index, viewport) {
  const origins = data?.origins;
  if (!origins || index < 0 || index * 2 + 1 >= origins.length) return null;
  const x = origins[index * 2];
  const y = origins[index * 2 + 1];
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const point = viewport.convertToViewportPoint(x, y);
  return Number.isFinite(point?.[1]) ? point[1] : null;
}

function median(values) {
  const sorted = Array.from(values).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Build one continuous, baseline-aligned rectangle per visual text line.
 *
 * PDFium's per-character boxes are ink extents: a line containing g/y has a
 * lower "bottom" than one without, and a wide word space can exceed the old
 * 4.5px merge limit. Both produced high/low or broken underlines. Use the
 * actual baseline for vertical placement and merge every non-newline glyph in
 * the range on that line, regardless of ordinary word gaps.
 *
 * Rotated-page selection keeps the previous overlap merge: on those pages a
 * visual text line is vertical, which this horizontal-line algorithm does not
 * model yet.
 */
export function textLineRectsViewport(data, viewport, start, end) {
  const lo = Math.max(0, Math.min(start, end));
  const hi = Math.min(data.text.length - 1, Math.max(start, end));
  if (hi < lo || !data.boxes?.length) return [];
  const rotation = Math.abs(Number(viewport.rotation) || 0) % 360;
  if (rotation) {
    const legacy = [];
    for (let i = lo; i <= hi; i += 1) {
      const box = charRectViewport(data, i, viewport);
      if (box) legacy.push(box);
    }
    return mergeSelectionRects(legacy);
  }

  const rows = [];
  let row = [];
  const finishRow = () => {
    if (!row.length) return;
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let inkBottom = -Infinity;
    const baselines = [];
    for (const item of row) {
      left = Math.min(left, item.box.left);
      top = Math.min(top, item.box.top);
      right = Math.max(right, item.box.right);
      inkBottom = Math.max(inkBottom, item.box.bottom);
      if (item.baseline !== null) baselines.push(item.baseline);
    }
    let bottom = inkBottom;
    const baseline = median(baselines);
    if (baseline !== null && baselines.length >= row.length * 0.6) {
      const ascent = baseline - top;
      if (ascent > 0.5) {
        const descent = Math.max(0.8, ascent * 0.22);
        bottom = baseline + descent;
      }
    }
    if (right - left >= 0.5 && bottom - top >= 0.5) {
      rows.push({ left, top, right, bottom, width: right - left, height: bottom - top });
    }
    row = [];
  };

  for (let i = lo; i <= hi; i += 1) {
    const char = data.text[i];
    if (char === '\r' || char === '\n') {
      finishRow();
      continue;
    }
    // PDFium spaces often have a zero-width box. They still belong to the
    // visual line; skipping them is what keeps the underline continuous.
    const box = charRectViewport(data, i, viewport);
    if (!box) continue;
    row.push({ box, baseline: charBaselineViewport(data, i, viewport) });
  }
  finishRow();
  return rows.sort((a, b) => a.top - b.top || a.left - b.left);
}

/** Character nearest to a viewport point, or -1 outside the text. */
export function hitTestTextPage(data, viewport, point, pad = 4) {
  if (!data?.boxes?.length) return -1;
  const x = Number(point?.x);
  const y = Number(point?.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return -1;
  let inside = -1;
  let insideDistance = Infinity;
  let nearby = -1;
  let nearbyDistance = Infinity;
  for (let i = 0; i < data.boxes.length / 4; i += 1) {
    const box = charRectViewport(data, i, viewport);
    if (!box) continue;
    const dx = x - (box.left + box.right) / 2;
    const dy = y - (box.top + box.bottom) / 2;
    const distance = dx * dx + dy * dy;
    if (x >= box.left && x <= box.right && y >= box.top && y <= box.bottom) {
      if (distance < insideDistance) {
        inside = i;
        insideDistance = distance;
      }
    } else if (x >= box.left - pad && x <= box.right + pad && y >= box.top - pad && y <= box.bottom + pad) {
      // Character boxes include side-bearings and can overlap at tight
      // glyph advances (e.g. the "P" of "PDF STUDIO"). The old reverse scan
      // returned the later, padded neighbour and dropped the first glyph.
      if (distance < nearbyDistance) {
        nearby = i;
        nearbyDistance = distance;
      }
    }
  }
  return inside >= 0 ? inside : nearby;
}

/**
 * When the pointer is a few pixels off the ink (a word gap, a line gap or the
 * leading edge of a paragraph), start the selection at the closest real glyph
 * instead of refusing the drag. PDFium spaces have no usable box, which used
 * to make those apparently random spots unselectable.
 */
export function nearestTextIndex(data, viewport, point, maxDistance = 16) {
  if (!data?.boxes?.length) return -1;
  const x = Number(point?.x);
  const y = Number(point?.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return -1;
  let best = -1;
  let bestDistance = Infinity;
  for (let i = 0; i < data.boxes.length / 4; i += 1) {
    if (/\s/.test(data.text[i] || '')) continue;
    const box = charRectViewport(data, i, viewport);
    if (!box) continue;
    const dx = Math.max(box.left - x, 0, x - box.right);
    const dy = Math.max(box.top - y, 0, y - box.bottom);
    const distance = Math.hypot(dx, dy);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = i;
    }
  }
  return bestDistance <= maxDistance ? best : -1;
}

/** Find a literal string in the index text. */
export function findTextRange(data, needle, occurrence = 0) {
  if (!data?.text || !needle) return null;
  let from = 0;
  for (let seen = 0; seen <= occurrence; seen += 1) {
    const at = data.text.indexOf(needle, from);
    if (at < 0) return null;
    from = at + Math.max(1, needle.length);
    if (seen === occurrence) return { start: at, end: at + needle.length - 1 };
  }
  return null;
}

/**
 * Build text + PDF-space rectangles for an inclusive character range.
 * Exactly the same rect contract is consumed by the existing markup ops.
 */
export function textSelectionFromRange(data, viewport, start, end, pageWidth, pageHeight, maxChars = MAX_SELECTION_CHARS) {
  if (!data || !viewport || !data.boxes?.length) return null;
  const lo = Math.max(0, Math.min(start, end));
  const hi = Math.min(data.text.length - 1, Math.max(start, end));
  if (hi < lo) return null;
  const raw = data.text.slice(lo, hi + 1);
  const text = raw
    .replace(/\u00a0/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .trim()
    .slice(0, maxChars);
  if (!text) return null;
  const clientRects = textLineRectsViewport(data, viewport, lo, hi);
  if (!clientRects.length) return null;
  const rects = lineRectsToPdf(
    clientRects,
    { left: 0, top: 0, width: pageWidth, height: pageHeight },
    viewport,
    pageWidth,
    pageHeight,
  );
  const box = pdfRectsViewportBox(rects, viewport);
  if (!rects.length || !box) return null;
  return { text, rects, box };
}

/** Merge adjacent character rects for test/debug consumers without PDF conversion. */
export function textRectsViewport(data, viewport, start, end) {
  return textLineRectsViewport(data, viewport, start, end);
}

/**
 * One PDFium text worker per opened PDF. The worker keeps its own PDFium
 * document; requests are serialized so a fast page change cannot race with
 * the page it replaced.
 */
export class PdfiumTextIndex {
  constructor(bytes) {
    this.worker = new Worker(TEXT_WORKER_PATH);
    this.nextId = 1;
    this.pending = new Map();
    this.pages = new Map();
    this.disposed = false;
    this.worker.addEventListener('message', (event) => {
      const { id, ok, result, error } = event.data || {};
      const task = this.pending.get(id);
      if (!task) return;
      this.pending.delete(id);
      if (ok) task.resolve(result);
      else task.reject(new Error(error || 'PDFium 文字索引失败。'));
    });
    this.worker.addEventListener('error', (event) => {
      const error = new Error(event.message || 'PDFium 文字索引 worker 加载失败。');
      for (const task of this.pending.values()) task.reject(error);
      this.pending.clear();
    });
    this.ready = this.request({
      type: 'init',
      wasmUrl: new URL(WASM_PATH, window.location.origin).href,
    }).then(() => this.request({
      type: 'load',
      bytes: new Uint8Array(bytes).buffer,
    })).catch((error) => {
      this.readyError = error;
      throw error;
    });
    // A caller that only awaits getPage should still reliably receive the init
    // failure; mark the promise handled so a known failure does not spam the
    // console before the page request attaches its own handler.
    this.ready.catch(() => {});
  }

  request(message, transfer = []) {
    if (this.disposed) return Promise.reject(new Error('PDFium 文字索引已关闭。'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, ...message }, transfer);
    });
  }

  async getPage(index) {
    await this.ready;
    const cached = this.pages.get(index);
    if (cached) return cached;
    const promise = this.request({ type: 'page', index }).then((result) => {
      this.pages.set(index, result);
      return result;
    });
    this.pages.set(index, promise);
    try { return await promise; }
    catch (error) { this.pages.delete(index); throw error; }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    const error = new Error('PDFium 文字索引已关闭。');
    for (const task of this.pending.values()) task.reject(error);
    this.pending.clear();
    this.pages.clear();
    try { this.worker.postMessage({ id: this.nextId++, type: 'destroy' }); } catch { /* noop */ }
    try { this.worker.terminate(); } catch { /* noop */ }
  }
}
