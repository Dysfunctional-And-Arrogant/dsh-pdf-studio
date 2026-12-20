import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  clamp,
  cloneAnnotation,
  makeId,
  normalizeRotation,
  rectFromPoints,
  textAnchorForTopLeft,
  textDirection,
  translateAnnotation,
} from './geometry.js';
import {
  drawOverlay,
  getTextResizeHandle,
  hitTestAnnotations,
  isNear,
  layoutAnnotationText,
} from './render.js';
import { renderPdfiumPage } from './pdfium-renderer.js';
import {
  PdfiumTextIndex,
  charRectViewport,
  findTextRange,
  hitTestTextPage,
  nearestTextIndex,
  textRectsViewport,
  textSelectionFromRange,
} from './text-index.js';
import Icon from './icons.jsx';

const STAGE_PAD_X = 84;
const STAGE_PAD_Y = 108;
const MAX_DPR = 2.5;
const API_ROOT = '/api/pdf-studio';
const MAX_SELECTION_CHARS = 12000;
const EMPTY_ANNOTATIONS = [];
const EMPTY_RECTS = [];
// Keep a little more than one physical pixel per CSS pixel at every zoom
// level. A 1.5x oversample makes the 150–200% range sharp instead of dropping
// to one pixel per CSS pixel as soon as the previous 1.5x base bitmap is left
// behind. The generous density also lets a neighbouring quarter-step bucket
// serve the next zoom notch without another rasterisation.
const PAGE_BITMAP_PIXEL_BUDGET = 160 * 1024 * 1024;
const PAGE_BITMAP_MAX_PIXELS = 12 * 1024 * 1024;
const PAGE_RASTER_MAX_SCALE = 5;
const PAGE_RASTER_QUALITY = 1.75;
const pageBitmapCaches = new WeakMap();
const backgroundPageQueues = new WeakMap();

function pageBitmapScale(displayScale = 1) {
  const dpr = clamp(window.devicePixelRatio || 1, 1, Math.min(MAX_DPR, 2));
  const wanted = displayScale * dpr * PAGE_RASTER_QUALITY;
  // Round up so the rendered density never dips below PAGE_RASTER_QUALITY,
  // including after a zoom step where a lower cache bucket could otherwise be
  // reused just before a denser one would be produced.
  const bucket = Math.ceil(wanted * 4) / 4;
  return Math.max(1, Math.min(PAGE_RASTER_MAX_SCALE, bucket));
}

function pageBitmapKey(pageState, rotation, rasterScale) {
  // Quarter-step buckets avoid a cache miss for tiny fit-mode changes while
  // still giving high zoom levels a substantially denser bitmap.
  const bucket = Math.round(clamp(rasterScale, 1, PAGE_RASTER_MAX_SCALE) * 4) / 4;
  return `${pageState.srcIndex}:${rotation}:${bucket.toFixed(2)}`;
}

// Reuse a cached resolution that is already crisp enough for the current
// display scale. This avoids a new rasterisation for small zoom/fit changes
// while the 1.25–1.5x quality floor keeps 150–200% zoom sharp.
const PAGE_BITMAP_REUSE_DENSITY = 1.3;
const PAGE_SHARP_DISPLAY_SCALE = 1.4;

function findCachedPageBitmap(cache, pageState, rotation, rasterScale, displayScale) {
  let fallback = null;
  const exactKey = pageBitmapKey(pageState, rotation, rasterScale);
  const exact = cache.get(exactKey);
  if (exact) return { key: exactKey, entry: exact, scale: rasterScale };
  const prefix = `${pageState.srcIndex}:${rotation}:`;
  const minimumDensity = displayScale >= PAGE_SHARP_DISPLAY_SCALE
    ? PAGE_RASTER_QUALITY
    : PAGE_BITMAP_REUSE_DENSITY;
  for (const [key, entry] of cache) {
    if (!key.startsWith(prefix)) continue;
    const scale = Number(key.slice(prefix.length));
    if (!Number.isFinite(scale) || scale / displayScale < minimumDensity) continue;
    if (!fallback || scale < fallback.scale) fallback = { key, entry, scale };
  }
  return fallback;
}

function getPageBitmapCache(pdfDoc) {
  let cache = pageBitmapCaches.get(pdfDoc);
  if (!cache) {
    cache = new Map();
    pageBitmapCaches.set(pdfDoc, cache);
  }
  return cache;
}

function touchPageBitmap(cache, key, entry) {
  if (cache.get(key) !== entry) return;
  cache.delete(key);
  cache.set(key, entry);
}

function trimPageBitmapCache(cache, keepKey) {
  let pixels = 0;
  for (const entry of cache.values()) pixels += entry.pixels || 0;
  for (const [key, entry] of cache) {
    if (pixels <= PAGE_BITMAP_PIXEL_BUDGET) break;
    if (key === keepKey || !entry.pixels) continue;
    cache.delete(key);
    pixels -= entry.pixels;
  }
}

function getOrCreatePageBitmap(pdfDoc, page, pageState, rotation, rasterScale = 1.5) {
  const cache = getPageBitmapCache(pdfDoc);
  const key = pageBitmapKey(pageState, rotation, rasterScale);
  const existing = cache.get(key);
  if (existing) {
    touchPageBitmap(cache, key, existing);
    return existing;
  }
  const entry = { promise: null, pixels: 0, task: null };
  entry.promise = (async () => {
    const rasterViewport = page.getViewport({ scale: rasterScale, rotation });
    const requestedPixels = rasterViewport.width * rasterViewport.height;
    let renderScale = rasterScale;
    if (requestedPixels > PAGE_BITMAP_MAX_PIXELS) {
      renderScale = rasterScale * Math.sqrt(PAGE_BITMAP_MAX_PIXELS / requestedPixels);
    }
    // The PDFium worker rasterises page pixels off the UI thread. The
    // PDF.js page remains the authority for text/link geometry and rotation.
    const canvas = await renderPdfiumPage(
      pdfDoc,
      pageState.srcIndex,
      renderScale,
      rotation,
      normalizeRotation(page.rotate || 0),
    );
    entry.pixels = canvas.width * canvas.height;
    trimPageBitmapCache(cache, key);
    return canvas;
  })();
  cache.set(key, entry);
  entry.promise.catch(() => {
    if (cache.get(key) === entry) cache.delete(key);
  });
  return entry;
}

export function clearPageBitmapCache(pdfDoc) {
  const cache = pageBitmapCaches.get(pdfDoc);
  if (!cache) return;
  for (const entry of cache.values()) {
    if (entry.task) {
      try { entry.task.cancel(); } catch { /* already finished */ }
    }
  }
  cache.clear();
  pageBitmapCaches.delete(pdfDoc);
}

/**
 * Render a static page in the background without flooding the PDFium worker.
 * The whole document is mounted at once so scrolling never creates or moves
 * page slots; this queue only decides when each already-mounted canvas gets
 * its pixels. A lower priority number means "closer to the page being read".
 */
function scheduleBackgroundPageBitmap(pdfDoc, page, pageState, rotation, rasterScale, priority) {
  const cache = getPageBitmapCache(pdfDoc);
  const key = pageBitmapKey(pageState, rotation, rasterScale);
  const existing = cache.get(key);
  if (existing) {
    touchPageBitmap(cache, key, existing);
    return { promise: existing.promise, cancel() {} };
  }
  let queue = backgroundPageQueues.get(pdfDoc);
  if (!queue) {
    queue = { jobs: [], running: false };
    backgroundPageQueues.set(pdfDoc, queue);
  }
  const job = { priority, cancelled: false };
  job.promise = new Promise((resolve, reject) => {
    job.resolve = resolve;
    job.reject = reject;
  });
  job.run = () => getOrCreatePageBitmap(pdfDoc, page, pageState, rotation, rasterScale).promise;
  queue.jobs.push(job);
  pumpBackgroundPageQueue(pdfDoc, queue);
  return {
    promise: job.promise,
    cancel() { job.cancelled = true; },
  };
}

function pumpBackgroundPageQueue(pdfDoc, queue) {
  if (queue.running) return;
  let next = -1;
  for (let index = 0; index < queue.jobs.length; index += 1) {
    const candidate = queue.jobs[index];
    if (candidate.cancelled) continue;
    if (next < 0 || candidate.priority < queue.jobs[next].priority) next = index;
  }
  if (next < 0) return;
  const [job] = queue.jobs.splice(next, 1);
  if (job.cancelled) {
    job.resolve(null);
    pumpBackgroundPageQueue(pdfDoc, queue);
    return;
  }
  queue.running = true;
  Promise.resolve()
    .then(() => job.run())
    .then((bitmap) => {
      queue.running = false;
      job.resolve(job.cancelled ? null : bitmap);
      pumpBackgroundPageQueue(pdfDoc, queue);
    })
    .catch((error) => {
      queue.running = false;
      if (job.cancelled) job.resolve(null);
      else job.reject(error);
      pumpBackgroundPageQueue(pdfDoc, queue);
    });
}

const MARKUP_TOOLS = [
  { kind: 'highlight', label: '高亮', icon: 'highlighter', color: '#000000', opacity: 0.22, strokeWidth: 1.4 },
  { kind: 'underline', label: '下划线', icon: 'underline', color: '#000000', opacity: 1, strokeWidth: 1.4 },
  { kind: 'wavy', label: '波浪线', icon: 'wave', color: '#000000', opacity: 1, strokeWidth: 1.4 },
  { kind: 'strike', label: '删除线', icon: 'strike', color: '#000000', opacity: 1, strokeWidth: 1.6 },
];

function addSelectionSegment(list, segment) {
  const index = list.findIndex((item) => item.pageId === segment.pageId);
  if (index < 0) return [...list, segment];
  const next = list.slice();
  next[index] = segment;
  return next;
}

function eventPoint(event, canvas, viewport) {
  const rect = canvas.getBoundingClientRect();
  const rx = rect.width ? viewport.width / rect.width : 1;
  const ry = rect.height ? viewport.height / rect.height : 1;
  const screen = {
    x: (event.clientX - rect.left) * rx,
    y: (event.clientY - rect.top) * ry,
  };
  const [x, y] = viewport.convertToPdfPoint(screen.x, screen.y);
  return { screen, pdf: { x, y } };
}

function roundPoint(point) {
  return { x: Math.round(point.x * 100) / 100, y: Math.round(point.y * 100) / 100 };
}

const PageThumb = React.memo(function PageThumb({ pdfDoc, page, pageNumber, active, onSelect }) {
  const holderRef = useRef(null);
  const canvasRef = useRef(null);
  const [visible, setVisible] = useState(false);
  const [dims, setDims] = useState(null);

  useEffect(() => {
    if (visible) return undefined;
    const el = holderRef.current;
    if (!el) return undefined;
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return undefined;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: '180px 0px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [visible]);

  useEffect(() => {
    if (active) holderRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [active]);

  useEffect(() => {
    if (!visible || !pdfDoc) return undefined;
    let cancelled = false;
    (async () => {
      try {
        const pdfPage = await pdfDoc.getPage(page.srcIndex + 1);
        if (cancelled) return;
        const rotation = normalizeRotation(pdfPage.rotate + page.extraRotation);
        const base = pdfPage.getViewport({ scale: 1, rotation });
        const scale = Math.min(102 / base.width, 130 / base.height);
        const viewport = pdfPage.getViewport({ scale, rotation });
        const canvas = canvasRef.current;
        if (!canvas) return;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        setDims({ width: viewport.width, height: viewport.height });
        const bitmap = await renderPdfiumPage(
          pdfDoc,
          page.srcIndex,
          scale * dpr,
          rotation,
          normalizeRotation(pdfPage.rotate || 0),
        );
        if (cancelled) return;
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(bitmap, 0, 0);
      } catch (error) {
        if (cancelled) return;
        // A failed thumbnail is non-fatal: keep the page-number placeholder.
        if (!cancelled) setDims((current) => current || { width: 90, height: 124 });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [visible, pdfDoc, page.srcIndex, page.extraRotation]);

  return (
    <div ref={holderRef} className={`pdfs-thumb${active ? ' is-active' : ''}`}>
      <button
        type="button"
        className="pdfs-thumb-btn"
        onClick={() => onSelect(page.id)}
        aria-label={`转到第 ${pageNumber} 页`}
        aria-current={active ? 'page' : undefined}
        title={`第 ${pageNumber} 页`}
      >
        <span
          className="pdfs-thumb-frame"
          style={dims ? { width: dims.width, height: dims.height } : { width: 90, height: 124 }}
        >
          <canvas ref={canvasRef} className="pdfs-thumb-canvas" />
          {!dims && <span className="pdfs-thumb-skeleton" aria-hidden="true" />}
        </span>
        <span className="pdfs-thumb-num">{pageNumber}</span>
      </button>
    </div>
  );
});

export { PageThumb };

/**
 * One persistent page slot in the continuous strip. It is deliberately always
 * the same DOM subtree (and the same canvas) for the lifetime of the document.
 * Becoming active only swaps interaction children and class names around that
 * canvas; it never replaces the canvas or discards its already-painted
 * pixels. Background fills are scheduled closest-to-active first.
 */
const PageSlot = React.memo(function PageSlot({
  pdfDoc, pageState, scale, side, active = false, onActivate,
  adjacent = false, priority = 0, placeholderSize = null,
  width: activeWidth = 0, height: activeHeight = 0,
  activeCanvasRef = null, activeSheetRef = null, sheetProps = null,
  children = null, footer = null, annotations = [], selectedId = null,
  neighborSelectionRects = EMPTY_RECTS,
  brandColor = '#000000',
}) {
  const canvasRef = useRef(null);
  const neighborOverlayRef = useRef(null);
  const activeRef = useRef(active);
  const priorityRef = useRef(priority);
  activeRef.current = active;
  priorityRef.current = priority;
  const attachCanvas = useCallback((node) => {
    canvasRef.current = node;
    if (node && active && activeCanvasRef) activeCanvasRef.current = node;
  }, [active, activeCanvasRef]);
  const attachSheet = useCallback((node) => {
    if (node && active && activeSheetRef) activeSheetRef.current = node;
  }, [active, activeSheetRef]);

  useEffect(() => {
    // active/priority are reading-order hints, not reasons to repaint. Every
    // page-change render updates priority for all 40 slots; putting it in the
    // dependency list made all 39 background canvases cancel and redraw on
    // every page turn (a multi-second main-thread stall on the real DSH host).
    // A slot already has its pixels; the active-page render effect owns it.
    if (activeRef.current) return undefined;
    let cancelled = false;
    let task = null;
    (async () => {
      try {
        const pdfPage = await pdfDoc.getPage(pageState.srcIndex + 1);
        if (cancelled) return;
        const rotation = normalizeRotation(pdfPage.rotate + pageState.extraRotation);
        // Do not clear dataset.ready or the canvas before the replacement is
        // ready: this page already has valid pixels from its previous role.
        task = scheduleBackgroundPageBitmap(
          pdfDoc,
          pdfPage,
          pageState,
          rotation,
          pageBitmapScale(scale),
          priorityRef.current,
        );
        const bitmap = await task.promise;
        if (cancelled || !bitmap) return;
        const canvas = canvasRef.current;
        if (!canvas) return;
        if (canvas.width !== bitmap.width) canvas.width = bitmap.width;
        if (canvas.height !== bitmap.height) canvas.height = bitmap.height;
        const ctx = canvas.getContext('2d', { alpha: false });
        ctx.drawImage(bitmap, 0, 0);
        canvas.dataset.ready = 'true';
      } catch {
        // The active page owns error reporting; a failed background page is
        // simply left as an empty placeholder and can be retried when visited.
      }
    })();
    return () => {
      cancelled = true;
      task?.cancel();
    };
  }, [pdfDoc, pageState.id, pageState.srcIndex, pageState.extraRotation, scale]);

  // Annotations belong to the document, not to its active page. Keep a
  // read-only overlay on every recently active page so a cross-page underline
  // or highlight does not lose one of its halves while the other page is
  // active. Neighbour overlays never capture pointer events; the active page
  // still owns editing and selection.
  useEffect(() => {
    if (active) return undefined;
    const canvas = neighborOverlayRef.current;
    if (!canvas) return undefined;
    if (!annotations.length && !neighborSelectionRects.length) {
      const ctx = canvas.getContext('2d');
      if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
      return undefined;
    }
    let cancelled = false;
    (async () => {
      try {
        const pdfPage = await pdfDoc.getPage(pageState.srcIndex + 1);
        if (cancelled) return;
        const rotation = normalizeRotation(pdfPage.rotate + pageState.extraRotation);
        const viewport = pdfPage.getViewport({ scale, rotation });
        const dpr = clamp(window.devicePixelRatio || 1, 1, MAX_DPR);
        const width = Math.max(1, Math.round(viewport.width * dpr));
        const height = Math.max(1, Math.round(viewport.height * dpr));
        if (canvas.width !== width) canvas.width = width;
        if (canvas.height !== height) canvas.height = height;
        canvas.style.width = `${viewport.width}px`;
        canvas.style.height = `${viewport.height}px`;
        drawOverlay(canvas.getContext('2d'), dpr, {
          width: viewport.width,
          height: viewport.height,
          annotations,
          selectedId,
          draft: null,
          viewport,
          scale,
          brand: brandColor || '#000000',
          selectionRects: neighborSelectionRects,
        });
      } catch {
        // A neighbouring page that cannot be parsed has no annotations to
        // display. The active page reports render failures as before.
      }
    })();
    return () => { cancelled = true; };
  }, [active, pdfDoc, pageState.id, pageState.srcIndex, pageState.extraRotation, scale, annotations, selectedId, neighborSelectionRects, brandColor]);

  const pageNumber = pageState.srcIndex + 1;
  const sideLabel = side < 0 ? '上一页' : '下一页';
  const relationLabel = adjacent ? `${sideLabel}，` : '';
  const shownWidth = active
    ? Math.max(1, activeWidth)
    : Math.max(1, (placeholderSize?.width || 595) * scale);
  const shownHeight = active
    ? Math.max(1, activeHeight)
    : Math.max(1, (placeholderSize?.height || 842) * scale);
  const slotProps = active
    ? (sheetProps || {})
    : {
      role: 'button',
      tabIndex: 0,
      'aria-label': `${relationLabel}第 ${pageNumber} 页，点击切换为当前页`,
      onClick: () => onActivate?.(),
      onKeyDown: (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onActivate?.();
        }
      },
    };
  return (
    <div
      className="pdfs-sheet-wrap"
      data-page-id={pageState.id}
      style={{ width: shownWidth, height: shownHeight }}
    >
      <div
        ref={attachSheet}
        className={active ? 'pdfs-sheet' : `pdfs-neighbor pdfs-neighbor-${side < 0 ? 'prev' : 'next'}`}
        data-page-id={pageState.id}
        data-side={adjacent && !active ? (side < 0 ? 'prev' : 'next') : undefined}
        data-adjacent={adjacent ? 'true' : undefined}
        style={{ width: shownWidth, height: shownHeight }}
        {...slotProps}
      >
        <canvas
          ref={attachCanvas}
          className={active ? 'pdfs-page-canvas' : 'pdfs-neighbor-canvas'}
          aria-hidden={active ? undefined : 'true'}
          style={active ? { width: shownWidth, height: shownHeight } : undefined}
        />
        {active ? children : (
          <>
            <canvas
              ref={neighborOverlayRef}
              className="pdfs-neighbor-overlay"
              aria-hidden="true"
            />
            <span className="pdfs-neighbor-tag" aria-hidden="true">
              {adjacent ? `${sideLabel} · ${pageNumber}` : `第 ${pageNumber} 页`}
            </span>
          </>
        )}
      </div>
      {active ? footer : null}
    </div>
  );
});

export default function PageStage({
  pdfDoc,
  pageState,
  pages,
  continuous = true,
  annotations,
  selectedId,
  tool,
  styles,
  brandColor,
  zoomMode,
  zoom,
  onViewInfo,
  onSelect,
  onUpdateAnnotation,
  onAddAnnotation,
  onBeginDrag,
  onEndDrag,
  onError,
  pdfBytes,
  onStepPage,
  onLinkNavigate,
  onAskSelection,
  onZoomBy,
  onCommentRequest,
}) {
  const scrollRef = useRef(null);
  const stageRef = useRef(null);
  const sheetRef = useRef(null);
  const baseCanvasRef = useRef(null);
  const overlayRef = useRef(null);
  const renderSeqRef = useRef(0);
  const pointerRef = useRef(null);
  const hoverPointRef = useRef(null);
  const dragInteractiveRef = useRef(false);
  const textPageRef = useRef(null);
  const textSelectionSeqRef = useRef(0);
  const wheelAccumRef = useRef(0);
  const wheelLockRef = useRef(0);
  const zoomWheelAccumRef = useRef(0);
  const zoomWheelPendingRef = useRef(0);
  const zoomWheelTimerRef = useRef(0);
  const autoSwitchRef = useRef(null);
  const scrollGuardRef = useRef(0);
  const manualHoldRef = useRef(null);
  const positionedPageRef = useRef(null);
  const previousPageIdRef = useRef(pageState?.id);
  const previousDocRef = useRef(pdfDoc);
  const localSelectionRef = useRef(null);
  const pendingNeighborPointerRef = useRef(null);
  const suppressNeighborClickRef = useRef(false);
  const lastLayoutSizeRef = useRef({ width: 0, height: 0 });
  const relativeViewTopRef = useRef(25);
  const readyRef = useRef(false);

  const [containerSize, setContainerSize] = useState({ width: 0, height: 0 });
  const [baseSize, setBaseSize] = useState({ width: 595, height: 842 });
  const [view, setView] = useState({ pageId: null, width: 0, height: 0, viewport: null });
  const [rendering, setRendering] = useState(false);
  const [renderError, setRenderError] = useState('');
  const [retryNonce, setRetryNonce] = useState(0);
  const [draft, setDraft] = useState(null);
  const [textSelection, setTextSelection] = useState(null);
  const [textPage, setTextPage] = useState(null);
  const [textIndex, setTextIndex] = useState(null);
  const [carrySelections, setCarrySelections] = useState([]);
  const [pageLinks, setPageLinks] = useState([]);
  const [pageSizes, setPageSizes] = useState({});
  localSelectionRef.current = textSelection;
  const pageList = Array.isArray(pages) ? pages : [];
  const pageListIndex = pageList.findIndex((page) => page.id === pageState?.id);
  const prevPage = continuous && pageListIndex > 0 ? pageList[pageListIndex - 1] : null;
  const nextPage = continuous && pageListIndex >= 0 && pageListIndex < pageList.length - 1
    ? pageList[pageListIndex + 1]
    : null;
  const hasContinuousNeighbors = Boolean(prevPage || nextPage);

  // Resolve every page's size once when the document (or its page order)
  // changes. Neighbour shells use these dimensions before their own bitmap is
  // requested, so the full-length strip has its final geometry immediately
  // and does not reflow while background pages are filled in.
  const pageSizesKey = pageList
    .map((page) => `${page.id}:${page.srcIndex}:${page.extraRotation}`)
    .join('|');
  useEffect(() => {
    let cancelled = false;
    if (!pdfDoc || !pageList.length) {
      setPageSizes({});
      return undefined;
    }
    (async () => {
      const sizes = {};
      await Promise.all(pageList.map(async (page) => {
        try {
          const pdfPage = await pdfDoc.getPage(page.srcIndex + 1);
          const rotation = normalizeRotation(pdfPage.rotate + page.extraRotation);
          const viewport = pdfPage.getViewport({ scale: 1, rotation });
          sizes[page.id] = { width: viewport.width, height: viewport.height };
        } catch {
          // A missing page is reported by the active-page renderer.
        }
      }));
      if (!cancelled) setPageSizes(sizes);
    })();
    return () => { cancelled = true; };
  }, [pdfDoc, pageSizesKey]);

  const annotationsByPage = useMemo(() => {
    const byPage = new Map();
    for (const ann of annotations || []) {
      const list = byPage.get(ann.page);
      if (list) list.push(ann);
      else byPage.set(ann.page, [ann]);
    }
    return byPage;
  }, [annotations]);
  const pageAnnotations = annotationsByPage.get(pageState?.id) || EMPTY_ANNOTATIONS;
  const selectedAnnotation = useMemo(
    () => pageAnnotations.find((ann) => ann.id === selectedId) || null,
    [pageAnnotations, selectedId],
  );
  const selectionSegments = useMemo(() => {
    const list = carrySelections.filter((segment) => segment.pageId !== pageState?.id);
    if (textSelection?.text && textSelection.rects?.length) {
      list.push({ pageId: pageState?.id, text: textSelection.text, rects: textSelection.rects });
    }
    // Keep document order even when the drag began on a later page and moved up.
    const order = new Map(pageList.map((page, index) => [page.id, index]));
    return list.sort((a, b) => (order.get(a.pageId) ?? 0) - (order.get(b.pageId) ?? 0));
  }, [carrySelections, textSelection, pageState?.id, pageList]);
  const combinedSelection = useMemo(() => {
    if (!selectionSegments.length) return null;
    return {
      text: selectionSegments.map((segment) => segment.text).join('\n').slice(0, MAX_SELECTION_CHARS),
      segments: selectionSegments,
    };
  }, [selectionSegments]);
  const carriedRectByPage = useMemo(
    () => new Map(carrySelections.map((segment) => [segment.pageId, segment.rects])),
    [carrySelections],
  );
  const clearTextSelection = useCallback(() => {
    textSelectionSeqRef.current += 1;
    setTextSelection(null);
    setCarrySelections([]);
    window.getSelection?.()?.removeAllRanges?.();
  }, []);

  // Container measurements drive the "fit page" zoom.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return undefined;
    const update = () => {
      const next = { width: el.clientWidth, height: el.clientHeight };
      setContainerSize((prev) => (
        Math.abs(prev.width - next.width) < 1 && Math.abs(prev.height - next.height) < 1 ? prev : next
      ));
    };
    update();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', update);
      return () => window.removeEventListener('resize', update);
    }
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Unrotated page size (after the PDF's own rotation) for fitting and defaults.
  useEffect(() => {
    let cancelled = false;
    if (!pdfDoc || !pageState) return undefined;
    (async () => {
      try {
        const page = await pdfDoc.getPage(pageState.srcIndex + 1);
        if (cancelled) return;
        const rotation = normalizeRotation(page.rotate + pageState.extraRotation);
        const viewport = page.getViewport({ scale: 1, rotation });
        setBaseSize({ width: viewport.width, height: viewport.height });
      } catch {
        // Keep the previous estimate; the main render shows the real error.
      }
    })();
    return () => { cancelled = true; };
  }, [pdfDoc, pageState?.srcIndex, pageState?.extraRotation]);

  const activePageSize = pageState ? pageSizes[pageState.id] : null;
  const baseForFit = activePageSize || baseSize;
  const fitScale = useMemo(() => {
    if (containerSize.width < 30 || containerSize.height < 30) return 1;
    const usableWidth = Math.max(100, containerSize.width - STAGE_PAD_X);
    const usableHeight = Math.max(120, containerSize.height - STAGE_PAD_Y);
    return clamp(Math.min(usableWidth / baseForFit.width, usableHeight / baseForFit.height), 0.2, 3.2);
  }, [containerSize, baseForFit]);

  const scale = zoomMode === 'fit' ? fitScale : clamp(Number(zoom) || 1, 0.25, 4);
  const hasPageView = Boolean(
    view.viewport
    && pageState
    && view.pageId === pageState.id
    && view.extraRotation === pageState.extraRotation,
  );
  // `ready` also requires the cached viewport to belong to the CURRENT zoom.
  // While a new zoom is rendering, `hasPageView` lets us keep the previous
  // bitmap on screen stretched to the new CSS size: immediate feedback with
  // no spinner, while text/overlay/hit-testing wait for the crisp viewport.
  const previewRatio = hasPageView && view.viewport.scale > 0
    ? scale / view.viewport.scale
    : 1;
  const ready = Boolean(hasPageView && Math.abs(view.viewport.scale - scale) <= 0.002);
  readyRef.current = ready;
  const pdfLinkAtScreen = useCallback((screen) => {
    if (!view.viewport || !pageLinks.length) return null;
    return pageLinks.find((item) => {
      const [ax, ay] = view.viewport.convertToViewportPoint(item.rect[0], item.rect[1]);
      const [bx, by] = view.viewport.convertToViewportPoint(item.rect[2], item.rect[3]);
      return screen.x >= Math.min(ax, bx) && screen.x <= Math.max(ax, bx)
        && screen.y >= Math.min(ay, by) && screen.y <= Math.max(ay, by);
    }) || null;
  }, [pageLinks, view.viewport]);
  const updateSelectCursor = useCallback((ctrlOrMeta = false) => {
    const canvas = overlayRef.current;
    if (!canvas || tool !== 'select' || !ready || pointerRef.current) return;
    const point = hoverPointRef.current;
    if (!point) {
      canvas.style.cursor = 'default';
      return;
    }
    if (ctrlOrMeta && pdfLinkAtScreen(point)) {
      canvas.style.cursor = 'pointer';
      return;
    }
    const hit = textPageRef.current
      ? hitTestTextPage(textPageRef.current, view.viewport, point)
      : -1;
    canvas.style.cursor = hit >= 0 ? 'text' : 'default';
  }, [tool, ready, view.viewport, pdfLinkAtScreen]);
  const displayWidth = ready
    ? view.width
    : hasPageView
      ? Math.max(1, view.width * previewRatio)
      : Math.max(1, baseForFit.width * scale);
  const displayHeight = ready
    ? view.height
    : hasPageView
      ? Math.max(1, view.height * previewRatio)
      : Math.max(1, baseForFit.height * scale);

  useEffect(() => {
    onViewInfo?.({ scale, fitScale, baseWidth: baseForFit.width, baseHeight: baseForFit.height });
  }, [scale, fitScale, baseForFit, onViewInfo]);

  useEffect(() => {
    setDraft(null);
    // A text drag intentionally survives an active-page change: the pointer
    // is still held and the document-level anchor continues on the new page.
    if (pointerRef.current?.kind !== 'text') pointerRef.current = null;
    hoverPointRef.current = null;
    if (overlayRef.current) overlayRef.current.style.cursor = '';
    dragInteractiveRef.current = false;
    // In the full-document strip the target sheet already exists at its final
    // offset. Keep the old scroll position until the new active page is ready
    // and the layout effect below can bring that sheet into view; resetting to
    // zero here would flash the first page on every thumbnail jump.
    if (scrollRef.current && !continuous && !autoSwitchRef.current) {
      scrollRef.current.scrollTop = 0;
      scrollRef.current.scrollLeft = 0;
    }
  }, [pageState?.id]);

  // Keep PDF link annotations for the visible source page. They are stored in
  // PDF page coordinates so zooming or rotating only changes their hit boxes;
  // the annotations don't need to be read again for every zoom step.
  useEffect(() => {
    let cancelled = false;
    setPageLinks([]);
    if (!pdfDoc || !pageState) return () => { cancelled = true; };
    (async () => {
      try {
        const page = await pdfDoc.getPage(pageState.srcIndex + 1);
        const annotations = await page.getAnnotations({ intent: 'display' });
        if (cancelled) return;
        setPageLinks(
          annotations
            .filter((annotation) => annotation.subtype === 'Link' && Array.isArray(annotation.rect) && (annotation.url || annotation.dest))
            .map((annotation) => ({ rect: annotation.rect, url: annotation.url || null, dest: annotation.dest || null })),
        );
      } catch {
        if (!cancelled) setPageLinks([]);
      }
    })();
    return () => { cancelled = true; };
  }, [pdfDoc, pageState?.srcIndex, retryNonce]);

  // Rasterise each page once into a retained bitmap. Zoom, page revisits and
  // window resizes reuse it; only the display size / viewport is recalculated.
  useEffect(() => {
    if (!pdfDoc || !pageState || !(scale > 0)) return undefined;
    // Before ResizeObserver reports the stage size, fitScale temporarily
    // equals 1. Rendering that provisional viewport would rasterise the page
    // at a heavier scale and make the real fit view reuse the wasteful bitmap.
    if (zoomMode === 'fit' && containerSize.width < 30) return undefined;
    let cancelled = false;
    const seq = ++renderSeqRef.current;
    (async () => {
      try {
        const page = await pdfDoc.getPage(pageState.srcIndex + 1);
        if (cancelled || seq !== renderSeqRef.current) return;
        const rotation = normalizeRotation(page.rotate + pageState.extraRotation);
        const rasterScale = pageBitmapScale(scale);
        const cache = getPageBitmapCache(pdfDoc);
        const matched = findCachedPageBitmap(cache, pageState, rotation, rasterScale, scale);
        const cached = matched?.entry || null;
        const bitmapScale = matched?.scale || rasterScale;
        if (cached) touchPageBitmap(cache, matched.key, cached);
        const viewport = page.getViewport({ scale, rotation });
        const width = Math.max(1, viewport.width);
        const height = Math.max(1, viewport.height);
        // While a bitmap is being made for a new page, make sure the loading
        // state is visible. A zoom/revisit already has a ready view.
        if (!cached) setRendering(true);
        setRenderError('');

        const commitViewport = () => setView((previous) => (
          previous.pageId === pageState.id
          && previous.extraRotation === pageState.extraRotation
          && previous.width === width
          && previous.height === height
          && previous.viewport?.scale === viewport.scale
          && previous.viewport?.rotation === viewport.rotation
            ? previous
            : { pageId: pageState.id, width, height, viewport, extraRotation: pageState.extraRotation }
        ));

        const entry = cached || getOrCreatePageBitmap(pdfDoc, page, pageState, rotation, rasterScale);
        const bitmap = await entry.promise;
        if (cancelled || seq !== renderSeqRef.current) return;
        const canvas = baseCanvasRef.current;
        if (!canvas) return;
        if (canvas.width !== bitmap.width) canvas.width = bitmap.width;
        if (canvas.height !== bitmap.height) canvas.height = bitmap.height;
        const ctx = canvas.getContext('2d', { alpha: false });
        ctx.drawImage(bitmap, 0, 0);
        canvas.dataset.ready = 'true';
        canvas.dataset.rasterSource = cached ? 'cache' : 'fresh';
        canvas.dataset.rasterScale = bitmapScale.toFixed(2);
        commitViewport();
        setRendering(false);
      } catch (error) {
        if (error?.name === 'RenderingCancelledException' || cancelled || seq !== renderSeqRef.current) return;
        const message = error?.message || '页面渲染失败';
        setRendering(false);
        setRenderError(message);
        onError?.('无法渲染这一页：' + message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [pdfDoc, pageState?.id, pageState?.srcIndex, pageState?.extraRotation, scale, retryNonce, zoomMode, containerSize.width]);

  // All pages are already mounted as neighbours. Their render tasks are
  // scheduled by each PageSlot (closest to the active page first), so the old
  // "warm just the next two pages after idle" prefetch is not needed.

  // Keep the active page in a sensible place inside the continuous strip.
  // Programmatic jumps (thumbnail, page number, undo, ...) bring the active
  // sheet to the top; scrolling into a neighbour preserves that neighbour's
  // on-screen offset so the page does not jump while the scroll gesture is
  // still in progress.
  useLayoutEffect(() => {
    if (!continuous || !ready) return;
    const el = scrollRef.current;
    const sheet = sheetRef.current;
    if (!el || !sheet) return;
    const stageRect = el.getBoundingClientRect();
    const sheetRect = sheet.getBoundingClientRect();
    const previousLayout = lastLayoutSizeRef.current;
    const layoutSizeChanged = previousLayout.width > 0
      && (Math.abs(previousLayout.width - displayWidth) > 0.01
        || Math.abs(previousLayout.height - displayHeight) > 0.01);
    const auto = autoSwitchRef.current;
    if (auto && auto.pageId === pageState?.id) {
      const delta = (sheetRect.top - stageRect.top) - auto.viewOffset;
      if (Math.abs(delta) > 1) el.scrollTop += delta;
      autoSwitchRef.current = null;
      positionedPageRef.current = pageState?.id;
      scrollGuardRef.current = performance.now() + 220;
    } else {
      if (auto) autoSwitchRef.current = null;
      if (positionedPageRef.current !== pageState?.id) {
        const top = sheetRect.top - stageRect.top + el.scrollTop;
        const desired = Math.max(0, top - 25);
        if (Math.abs(el.scrollTop - desired) > 2) el.scrollTop = desired;
        positionedPageRef.current = pageState?.id;
      } else if (layoutSizeChanged) {
        // Fit-to-width changes when the window is resized (or when the browser
        // zoom changes). Keep the same fractional position inside the active
        // page instead of leaving its old pixel scroll offset behind.
        const previousHeight = previousLayout.height || displayHeight;
        const ratio = previousHeight > 0 ? relativeViewTopRef.current / previousHeight : 0;
        const targetOffset = ratio * displayHeight;
        const currentOffset = sheetRect.top - stageRect.top;
        if (Math.abs(targetOffset - currentOffset) > 1) el.scrollTop += currentOffset - targetOffset;
      }
      scrollGuardRef.current = performance.now() + 140;
    }
    lastLayoutSizeRef.current = { width: displayWidth, height: displayHeight };
    const settledSheet = sheetRef.current;
    if (settledSheet) {
      relativeViewTopRef.current = settledSheet.getBoundingClientRect().top - el.getBoundingClientRect().top;
    }
  }, [continuous, ready, pageState?.id, displayWidth, displayHeight]);

  // PDFium extracts real character boxes in its own worker. The UI no longer
  // mounts a DOM copy of the page text: at 40+ pages an active TextLayer was
  // the ~2–4 second main-thread paint cost every time the active page changed.
  // Hit-testing and selection assembly use the same PDF-space geometry as
  // markups, so selection remains stable through zoom without rebuilding DOM.
  useEffect(() => {
    if (!pdfDoc || !pdfBytes) {
      setTextIndex(null);
      return undefined;
    }
    const index = new PdfiumTextIndex(pdfBytes);
    setTextIndex(index);
    index.ready.catch(() => {});
    return () => {
      setTextIndex((current) => (current === index ? null : current));
      index.dispose();
    };
  }, [pdfDoc, pdfBytes]);

  useEffect(() => {
    let cancelled = false;
    textPageRef.current = null;
    setTextPage(null);
    setTextSelection(null);
    if (!textIndex || !pageState) return undefined;
    textIndex.getPage(pageState.srcIndex).then((data) => {
      if (cancelled) return;
      const next = { ...data, pageId: pageState.id };
      textPageRef.current = next;
      setTextPage(next);
    }).catch(() => {
      if (!cancelled) {
        textPageRef.current = null;
        setTextPage(null);
      }
    });
    return () => { cancelled = true; };
  }, [textIndex, pageState?.id, pageState?.srcIndex]);

  // Deterministic test/debug probe for the geometry-only selection engine.
  // It never participates in the UI path and avoids native DOM selection,
  // whose bounds depend on font metrics and browser TextLayer layout.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const clientBox = (box) => {
      const sheet = sheetRef.current;
      if (!sheet || !box) return null;
      const rect = sheet.getBoundingClientRect();
      const x = rect.left + box.left;
      const y = rect.top + box.top;
      return {
        x, y, left: x, top: y, width: box.width, height: box.height,
        right: x + box.width, bottom: y + box.height,
      };
    };
    const api = {
      findText(needle, occurrence = 0) {
        if (!ready || !textPage || !view.viewport) return null;
        const range = findTextRange(textPage, needle, occurrence);
        if (!range) return null;
        const rects = textRectsViewport(textPage, view.viewport, range.start, range.end);
        if (!rects.length) return null;
        const union = rects.reduce((acc, rect) => ({
          left: Math.min(acc.left, rect.left),
          top: Math.min(acc.top, rect.top),
          right: Math.max(acc.right, rect.right),
          bottom: Math.max(acc.bottom, rect.bottom),
          width: Math.max(acc.right, rect.right) - Math.min(acc.left, rect.left),
          height: Math.max(acc.bottom, rect.bottom) - Math.min(acc.top, rect.top),
        }), { ...rects[0] });
        return {
          start: range.start,
          end: range.end,
          text: textPage.text.slice(range.start, range.end + 1),
          first: clientBox(charRectViewport(textPage, range.start, view.viewport)),
          last: clientBox(charRectViewport(textPage, range.end, view.viewport)),
          box: clientBox(union),
        };
      },
      getSelection() {
        if (!textSelection) return null;
        return { text: textSelection.text, box: clientBox(textSelection.box) };
      },
      getSelectionText() {
        return combinedSelection?.text || '';
      },
      getTextLength() {
        return textPage?.text?.length || 0;
      },
      selectionRectsNormalized() {
        if (!textSelection || !view.viewport || !view.width || !view.height) return [];
        return textSelection.rects.map((rect) => {
          const a = view.viewport.convertToViewportPoint(rect.x, rect.y);
          const b = view.viewport.convertToViewportPoint(rect.x + rect.width, rect.y + rect.height);
          const left = Math.min(a[0], b[0]);
          const top = Math.min(a[1], b[1]);
          return {
            x: left / view.width,
            y: top / view.height,
            w: Math.abs(b[0] - a[0]) / view.width,
            h: Math.abs(b[1] - a[1]) / view.height,
          };
        });
      },
      getSelectedAnnotation() {
        return selectedAnnotation ? JSON.parse(JSON.stringify(selectedAnnotation)) : null;
      },
      getPointerDebug() {
        const pointer = pointerRef.current;
        if (!pointer) return null;
        return { kind: pointer.kind, pointerId: pointer.pointerId, anchor: pointer.anchor,
          focus: pointer.focus, moved: pointer.moved, anchorPageId: pointer.anchorPageId };
      },
    };
    window.__pdfStudioTest = api;
    return () => {
      if (window.__pdfStudioTest === api) delete window.__pdfStudioTest;
    };
  }, [textPage, textSelection, view, ready, combinedSelection, pageState?.id, selectedAnnotation]);

  // Keep the selection made on the previous page and append this page's part
  // to it. The same gesture can therefore span several pages while scrolling.
  useEffect(() => {
    const previousPageId = previousPageIdRef.current;
    const documentChanged = previousDocRef.current !== pdfDoc;
    const local = localSelectionRef.current;
    if (documentChanged) {
      setCarrySelections([]);
    } else if (previousPageId && previousPageId !== pageState?.id && local?.text && local.rects?.length) {
      setCarrySelections((previous) => addSelectionSegment(previous, {
        pageId: previousPageId,
        text: local.text,
        rects: local.rects.map((rect) => ({ ...rect })),
      }));
    }
    previousPageIdRef.current = pageState?.id;
    previousDocRef.current = pdfDoc;
    setTextSelection(null);
    window.getSelection?.()?.removeAllRanges?.();
  }, [pdfDoc, pageState?.id]);

  useEffect(() => {
    if (tool === 'select') return;
    clearTextSelection();
    hoverPointRef.current = null;
    if (overlayRef.current) overlayRef.current.style.cursor = 'default';
  }, [tool, clearTextSelection]);

  useEffect(() => {
    if (tool !== 'select') return undefined;
    const onKeyDown = (event) => {
      if (event.key === 'Escape') clearTextSelection();
      if (event.key === 'Control' || event.key === 'Meta') updateSelectCursor(true);
    };
    const onKeyUp = (event) => {
      if (event.key === 'Control' || event.key === 'Meta') updateSelectCursor(false);
    };
    const onBlur = () => updateSelectCursor(false);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [tool, clearTextSelection, updateSelectCursor]);

  const addTextMarkup = useCallback((kind) => {
    if (!selectionSegments.length || !pageState) return;
    const preset = MARKUP_TOOLS.find((item) => item.kind === kind) || MARKUP_TOOLS[0];
    const highlight = kind === 'highlight';
    const markups = selectionSegments.map((segment) => ({
      id: makeId('markup'),
      type: 'markup',
      kind: preset.kind,
      page: segment.pageId,
      rects: segment.rects.map((rect) => ({ ...rect })),
      color: highlight && styles.highlight?.color ? styles.highlight.color : preset.color,
      opacity: highlight
        ? Math.min(0.65, Math.max(0.1, Number(styles.highlight?.opacity) || preset.opacity))
        : 1,
      strokeWidth: preset.strokeWidth,
    }));
    const selected = markups.find((markup) => markup.page === pageState.id) || markups[0];
    onAddAnnotation(markups, { selectedId: selected.id });
    clearTextSelection();
  }, [selectionSegments, pageState, styles.highlight, onAddAnnotation, clearTextSelection]);

  // Draw all edits above the rendered page.
  useLayoutEffect(() => {
    const canvas = overlayRef.current;
    if (!canvas) return;
    if (!ready || !view.viewport) {
      const maybeCtx = canvas.getContext('2d');
      if (maybeCtx && (canvas.width > 0 || canvas.height > 0)) {
        canvas.width = 0;
        canvas.height = 0;
      }
      return;
    }
    const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
    const targetW = Math.max(1, Math.round(view.width * dpr));
    const targetH = Math.max(1, Math.round(view.height * dpr));
    if (canvas.width !== targetW) canvas.width = targetW;
    if (canvas.height !== targetH) canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    drawOverlay(ctx, dpr, {
      width: view.width,
      height: view.height,
      annotations: pageAnnotations,
      selectedId,
      draft,
      viewport: view.viewport,
      scale,
      brand: brandColor || '#000000',
      selectionRects: textSelection?.rects || [],
    });
  }, [ready, view, pageAnnotations, selectedId, draft, scale, brandColor, textSelection]);

  const cancelPointer = () => {
    const pointer = pointerRef.current;
    if (!pointer) return;
    if (pointer.kind === 'move' || pointer.kind === 'resize') {
      onUpdateAnnotation(pointer.original, { transient: true });
      onEndDrag?.();
    }
    if (pointer.kind === 'text') setTextSelection(null);
    dragInteractiveRef.current = false;
    pointerRef.current = null;
    setDraft(null);
  };

  const startSelectInteraction = (event, screen, pdf, hit) => {
    const capture = overlayRef.current;
    if (!capture) return false;
    const resizeHandle = selectedAnnotation
      ? getTextResizeHandle(selectedAnnotation, view.viewport, scale)
      : null;
    if (selectedAnnotation && resizeHandle && isNear(screen, resizeHandle, 12)) {
      onBeginDrag?.();
      dragInteractiveRef.current = true;
      pointerRef.current = {
        kind: 'resize',
        pointerId: event.pointerId,
        original: cloneAnnotation(selectedAnnotation),
      };
      try { capture.setPointerCapture(event.pointerId); } catch { /* noop */ }
      event.preventDefault();
      return true;
    }
    if (!hit) return false;
    // Text marks are anchored to the characters they cover. A click still
    // selects the markup (frame and comment controls), but it never starts a
    // move gesture in the PDF. Other annotation types remain draggable.
    if (hit.type === 'markup') {
      onSelect(hit.id);
      event.preventDefault();
      return true;
    }
    onSelect(hit.id);
    onBeginDrag?.();
    dragInteractiveRef.current = true;
    pointerRef.current = {
      kind: 'move',
      pointerId: event.pointerId,
      original: cloneAnnotation(hit),
      startPdf: pdf,
      annId: hit.id,
    };
    try { capture.setPointerCapture(event.pointerId); } catch { /* noop */ }
    event.preventDefault();
    return true;
  };

  const startTextSelection = (event, screen) => {
    if (event.ctrlKey || event.metaKey) return false;
    const data = textPageRef.current;
    if (!data || !ready || !view.viewport) return false;
    let hit = hitTestTextPage(data, view.viewport, screen);
    if (hit < 0) hit = nearestTextIndex(data, view.viewport, screen);
    if (hit < 0) return false;
    pointerRef.current = {
      kind: 'text', pointerId: event.pointerId, anchor: hit, focus: hit, moved: false,
      // Last character actually reached on the anchor page. When the drag
      // crosses a page boundary, this is where the anchor page's part ends.
      anchorFocus: hit,
      anchorPageId: pageState.id,
    };
    textSelectionSeqRef.current += 1;
    // A new drag starts a fresh selection. Selections carried from an earlier
    // page are only for an uninterrupted drag whose page changed under the
    // held pointer; they must not be appended to a new drag after the user
    // scrolled with the mouse released.
    setCarrySelections([]);
    setTextSelection(null);
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* noop */ }
    event.preventDefault();
    return true;
  };

  // A text drag can leave the page under the pointer while the button is
  // still down. The pointer capture on the old overlay canvas disappears when
  // that page becomes a neighbour, so build the range from the document-level
  // anchor using every page's PDFium character boxes. This keeps the anchor
  // stable across an active-page switch (and when dragging back upward).
  const extendTextSelectionAcrossPages = async (pointer, focusIndex) => {
    const index = textIndex;
    if (!index) return;
    const anchorPageIndex = pageList.findIndex((page) => page.id === pointer.anchorPageId);
    if (anchorPageIndex < 0 || anchorPageIndex === pageListIndex) return;
    const downward = anchorPageIndex < pageListIndex;
    const first = Math.min(anchorPageIndex, pageListIndex);
    const last = Math.max(anchorPageIndex, pageListIndex);
    const seq = ++textSelectionSeqRef.current;
    try {
      const ordered = await Promise.all(pageList.slice(first, last + 1).map(async (entry) => {
        const [data, page] = await Promise.all([
          index.getPage(entry.srcIndex),
          pdfDoc.getPage(entry.srcIndex + 1),
        ]);
        const rotation = normalizeRotation(page.rotate + entry.extraRotation);
        const pageViewport = page.getViewport({ scale, rotation });
        let start = 0;
        let end = data.text.length - 1;
        if (entry.id === pointer.anchorPageId) {
          // A cross-page drag only includes what was actually reached on the
          // anchor page. Using the page's text-order end here would also pull
          // in text that is visually elsewhere (for example a figure caption
          // displayed above the dragged lines but later in PDFium text order).
          const anchorFocus = Number.isInteger(pointer.anchorFocus)
            ? pointer.anchorFocus
            : pointer.anchor;
          if (downward) {
            start = pointer.anchor;
            end = Math.max(pointer.anchor, anchorFocus);
          } else {
            start = Math.min(pointer.anchor, anchorFocus);
            end = pointer.anchor;
          }
        }
        if (entry.id === pageState.id) {
          if (downward) end = focusIndex;
          else start = focusIndex;
        }
        const local = textSelectionFromRange(
          data, pageViewport, start, end, pageViewport.width, pageViewport.height,
        );
        return local ? {
          pageId: entry.id,
          text: local.text,
          rects: local.rects,
          box: local.box,
        } : null;
      }));
      if (seq !== textSelectionSeqRef.current) return;
      const segments = ordered.filter(Boolean);
      const local = segments.find((segment) => segment.pageId === pageState.id) || null;
      setCarrySelections(segments
        .filter((segment) => segment.pageId !== pageState.id)
        .map((segment) => ({ pageId: segment.pageId, text: segment.text, rects: segment.rects })));
      setTextSelection(local);
    } catch {
      // The next pointer move (or the index ready state) can retry this page.
    }
  };

  const followPdfLink = async (link) => {
    if (link.url) {
      try {
        const url = new URL(link.url, window.location.href);
        if (!['http:', 'https:', 'mailto:'].includes(url.protocol)) throw new Error('unsupported protocol');
        window.open(url.href, '_blank', 'noopener,noreferrer');
      } catch {
        onError?.('这个链接的网址格式无效，无法打开。');
      }
      return;
    }
    try {
      let destination = link.dest;
      if (typeof destination === 'string') destination = await pdfDoc.getDestination(destination);
      if (!Array.isArray(destination) || !destination.length) throw new Error('empty destination');
      const target = destination[0];
      const targetIndex = typeof target === 'number'
        ? target
        : await pdfDoc.getPageIndex(target);
      if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= pdfDoc.numPages) {
        throw new Error('destination out of range');
      }
      onLinkNavigate?.(targetIndex);
    } catch {
      onError?.('这个链接的跳转目标无效或不存在。');
    }
  };

  // Ctrl/⌘ + click on a link annotation navigates to its destination. Other
  // annotation picks and text selection are handled directly by the pointer
  // handlers on the overlay.
  const onSheetClick = (event) => {
    if (tool !== 'select' || !ready || !view.viewport) return;
    if ((event.ctrlKey || event.metaKey) && pageLinks.length) {
      const canvas = overlayRef.current;
      if (!canvas || !(event.target instanceof Element)) return;
      const { screen } = eventPoint(event, canvas, view.viewport);
      const link = pdfLinkAtScreen(screen);
      if (link) {
        event.preventDefault();
        event.stopPropagation();
        void followPdfLink(link);
        return;
      }
    }
  };

  // Double-clicking a text mark opens its comment field in the properties
  // panel. The first click already selects the annotation; the second-click
  // native word selection is cleared so it cannot replace the mark selection.
  const onSheetDoubleClick = (event) => {
    if (tool !== 'select' || !ready || !view.viewport) return;
    if (!(event.target instanceof Element)) return;
    const canvas = overlayRef.current;
    if (!canvas) return;
    const { screen } = eventPoint(event, canvas, view.viewport);
    const hit = hitTestAnnotations(pageAnnotations, view.viewport, scale, screen);
    if (!hit || hit.type !== 'markup') return;
    event.preventDefault();
    event.stopPropagation();
    const browserSelection = window.getSelection?.();
    browserSelection?.removeAllRanges();
    setTextSelection(null);
    onSelect(hit.id);
    onCommentRequest?.(hit.id);
  };

  const onPointerDown = (event) => {
    if (!ready || !view.viewport || !pageState) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (pointerRef.current) return;
    const { screen, pdf } = eventPoint(
      event, overlayRef.current || event.currentTarget, view.viewport,
    );

    if (tool === 'select') {
      const hit = hitTestAnnotations(pageAnnotations, view.viewport, scale, screen);
      if (!startSelectInteraction(event, screen, pdf, hit)) {
        onSelect(null);
        if (!startTextSelection(event, screen)) clearTextSelection();
      }
      return;
    }

    if (tool === 'text') {
      const st = styles.text;
      const fontSize = clamp(Number(st.fontSize) || 16, 8, 96);
      const rotation = normalizeRotation(view.viewport.rotation);
      const anchor = textAnchorForTopLeft(pdf, rotation, fontSize);
      const maxWidth = Math.max(90, baseSize.width * 0.78);
      const width = clamp(Number(st.width) || 220, 60, maxWidth);
      const text = '输入文字';
      const ann = {
        id: makeId('text'),
        type: 'text',
        page: pageState.id,
        x: anchor.x,
        y: anchor.y,
        rot: rotation,
        width,
        text,
        lines: layoutAnnotationText(text, fontSize, width, Boolean(st.bold)),
        fontSize,
        bold: Boolean(st.bold),
        color: st.color || '#000000',
      };
      onAddAnnotation(ann, { focusText: true });
      event.preventDefault();
      return;
    }

    if (tool === 'ink' || tool === 'highlight') {
      const base = tool === 'highlight' ? styles.highlight : styles.ink;
      const ann = {
        type: tool,
        color: base.color,
        width: Number(base.width) || (tool === 'highlight' ? 18 : 2.5),
        ...(tool === 'highlight' ? { opacity: Number(base.opacity) || 0.22 } : {}),
      };
      pointerRef.current = {
        kind: 'stroke',
        pointerId: event.pointerId,
        tool,
        points: [roundPoint(pdf)],
      };
      setDraft({ type: 'ink', tool, points: [roundPoint(pdf)], ...ann });
      try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* noop */ }
      event.preventDefault();
      return;
    }

    if (tool === 'rect' || tool === 'ellipse') {
      pointerRef.current = {
        kind: 'shape',
        pointerId: event.pointerId,
        shapeType: tool,
        startPdf: pdf,
      };
      setDraft({
        type: 'shape',
        shapeType: tool,
        x1: pdf.x,
        y1: pdf.y,
        x2: pdf.x,
        y2: pdf.y,
        stroke: styles.shape.stroke || '#000000',
        strokeWidth: Number(styles.shape.strokeWidth) || 1.5,
        fill: styles.shape.fill || null,
      });
      try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* noop */ }
      event.preventDefault();
    }
  };

  const onPointerMove = (event) => {
    const pointer = pointerRef.current;
    if (!ready || !view.viewport) return;
    if (!pointer) {
      if (tool === 'select' && event.pointerType === 'mouse') {
        const { screen } = eventPoint(event, event.currentTarget, view.viewport);
        hoverPointRef.current = screen;
        updateSelectCursor(event.ctrlKey || event.metaKey);
      }
      return;
    }
    if (pointer.pointerId !== event.pointerId) return;
    const { screen, pdf } = eventPoint(
      event, overlayRef.current || event.currentTarget, view.viewport,
    );

    if (pointer.kind === 'text') {
      const data = textPageRef.current;
      if (!data) return;
      let hit = hitTestTextPage(data, view.viewport, screen);
      if (hit < 0) hit = nearestTextIndex(data, view.viewport, screen);
      if (hit < 0) return;
      pointer.focus = hit;
      if (pointer.anchorPageId === pageState.id) pointer.anchorFocus = hit;
      pointer.moved = pointer.anchorPageId !== pageState.id || hit !== pointer.anchor;
      if (!pointer.moved) {
        setTextSelection(null);
        return;
      }
      if (pointer.anchorPageId && pointer.anchorPageId !== pageState.id) {
        void extendTextSelectionAcrossPages(pointer, hit);
        return;
      }
      setTextSelection(textSelectionFromRange(
        data, view.viewport, pointer.anchor, pointer.focus, view.width, view.height,
      ));
      return;
    }

    if (pointer.kind === 'move') {
      const next = translateAnnotation(
        pointer.original,
        pdf.x - pointer.startPdf.x,
        pdf.y - pointer.startPdf.y,
      );
      onUpdateAnnotation(next, { transient: true });
      return;
    }

    if (pointer.kind === 'resize') {
      const original = pointer.original;
      const dir = textDirection(Number(original.rot) || 0);
      const raw = (pdf.x - original.x) * dir.right.x + (pdf.y - original.y) * dir.right.y;
      const minimum = Math.max(24, (Number(original.fontSize) || 16) * 2);
      const width = clamp(Math.round(raw), minimum, 4000);
      if (width === original.width) return;
      const next = {
        ...original,
        width,
        lines: layoutAnnotationText(original.text, original.fontSize, width, Boolean(original.bold)),
      };
      pointer.original = original;
      onUpdateAnnotation(next, { transient: true });
      return;
    }

    if (pointer.kind === 'stroke') {
      const last = pointer.points[pointer.points.length - 1];
      const screenDistance = Math.hypot(pdf.x - last.x, pdf.y - last.y) * scale;
      if (screenDistance < 1.1) return;
      const point = roundPoint(pdf);
      pointer.points = [...pointer.points, point];
      setDraft((current) => (current ? { ...current, points: pointer.points } : current));
      return;
    }

    if (pointer.kind === 'shape') {
      setDraft((current) => (current ? { ...current, x2: pdf.x, y2: pdf.y } : current));
    }
  };

  const releaseCapture = (event) => {
    try {
      const target = event.target instanceof Element ? event.target : event.currentTarget;
      if (target?.hasPointerCapture?.(event.pointerId)) {
        target.releasePointerCapture(event.pointerId);
      }
    } catch { /* noop */ }
  };

  const onPointerUp = (event) => {
    const pointer = pointerRef.current;
    if (!pointer || pointer.pointerId !== event.pointerId) return;
    releaseCapture(event);

    if (pointer.kind === 'text') {
      pointerRef.current = null;
      // Releasing a cross-page drag synthesizes a click on the canvas that was
      // active when the pointer went down. That canvas is now the previous
      // page's neighbour overlay; do not let its wrapper's onClick promote the
      // previous page again and tear down the selection we just built.
      if (pointer.moved) {
        suppressNeighborClickRef.current = true;
        window.setTimeout(() => { suppressNeighborClickRef.current = false; }, 0);
      }
      if (!pointer.moved) {
        setTextSelection(null);
        if (pointer.fromNeighbor) {
          // A plain click on a neighbour still behaves like the old page
          // thumbnail: promote it and bring its top into view. Only an actual
          // drag keeps the current scroll position so the pointer stays over
          // the glyph where the gesture began.
          manualHoldRef.current = null;
          const el = scrollRef.current;
          const sheet = sheetRef.current;
          if (el && sheet) {
            const top = sheet.getBoundingClientRect().top - el.getBoundingClientRect().top;
            el.scrollTop += top - 25;
          }
        }
      }
      return;
    }
    const { screen, pdf } = eventPoint(
      event, overlayRef.current || event.currentTarget, view.viewport,
    );

    if (pointer.kind === 'move') {
      const next = translateAnnotation(
        pointer.original,
        pdf.x - pointer.startPdf.x,
        pdf.y - pointer.startPdf.y,
      );
      onUpdateAnnotation(next, { transient: true });
      pointerRef.current = null;
      dragInteractiveRef.current = false;
      onEndDrag?.();
      return;
    }

    if (pointer.kind === 'resize') {
      const original = pointer.original;
      const dir = textDirection(Number(original.rot) || 0);
      const raw = (pdf.x - original.x) * dir.right.x + (pdf.y - original.y) * dir.right.y;
      const width = clamp(Math.round(raw), Math.max(24, original.fontSize * 2), 4000);
      const next = {
        ...original,
        width,
        lines: layoutAnnotationText(original.text, original.fontSize, width, Boolean(original.bold)),
      };
      onUpdateAnnotation(next, { transient: true });
      pointerRef.current = null;
      dragInteractiveRef.current = false;
      onEndDrag?.();
      return;
    }

    pointerRef.current = null;
    setDraft(null);

    if (pointer.kind === 'stroke') {
      const pts = pointer.points;
      if (!pts.length) return;
      const base = pointer.tool === 'highlight' ? styles.highlight : styles.ink;
      const ann = {
        id: makeId(pointer.tool === 'highlight' ? 'mark' : 'ink'),
        type: pointer.tool,
        page: pageState.id,
        points: pts,
        color: base.color,
        width: Number(base.width) || (pointer.tool === 'highlight' ? 18 : 2.5),
        ...(pointer.tool === 'highlight' ? { opacity: Number(base.opacity) || 0.22 } : {}),
      };
      onAddAnnotation(ann);
      return;
    }

    if (pointer.kind === 'shape') {
      if (Math.abs(pdf.x - pointer.startPdf.x) < 0.5 && Math.abs(pdf.y - pointer.startPdf.y) < 0.5) return;
      const rect = rectFromPoints(pointer.startPdf, pdf);
      if (rect.width * scale < 4 || rect.height * scale < 4) return;
      const ann = {
        id: makeId(pointer.shapeType === 'rect' ? 'rect' : 'ellipse'),
        type: pointer.shapeType,
        page: pageState.id,
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        stroke: styles.shape.stroke || '#000000',
        strokeWidth: Number(styles.shape.strokeWidth) || 1.5,
        fill: styles.shape.fill || null,
      };
      onAddAnnotation(ann);
    }
  };

  const onPointerCancel = (event) => {
    if (pointerRef.current && pointerRef.current.pointerId === event.pointerId) {
      cancelPointer();
      pointerRef.current = null;
    }
  };

  // The page itself stays in one scrollable pane. A wheel scroll that reaches
  // the top or bottom edge continues into the previous/next page, just like a
  // continuous PDF reader. Accumulate small trackpad deltas so one gesture
  // cannot skip several pages. With Ctrl (or Cmd on macOS) held, the wheel
  // zooms instead and never turns the page.
  const rememberSelectionBeforePageStep = useCallback(() => {
    const local = localSelectionRef.current;
    if (!pageState?.id || !local?.text || !local.rects?.length) return;
    setCarrySelections((previous) => addSelectionSegment(previous, {
      pageId: pageState.id,
      text: local.text,
      rects: local.rects.map((rect) => ({ ...rect })),
    }));
  }, [pageState?.id]);

  const activateAdjacentPage = useCallback((direction, targetPage, alignTop = false) => {
    if (!onStepPage || !targetPage) return;
    const el = scrollRef.current;
    const targetEl = el?.querySelector(
      `.pdfs-neighbor[data-side="${direction > 0 ? 'next' : 'prev'}"]`,
    );
    autoSwitchRef.current = {
      pageId: targetPage.id,
      viewOffset: alignTop
        ? 25
        : (el && targetEl ? targetEl.getBoundingClientRect().top - el.getBoundingClientRect().top : 25),
    };
    // PDFium may take a little while on a complex page. Keep the auto-switch
    // detector quiet until the new page is ready and its anchored scroll
    // position has been applied.
    scrollGuardRef.current = performance.now() + 3000;
    rememberSelectionBeforePageStep();
    onStepPage(direction);
  }, [onStepPage, rememberSelectionBeforePageStep]);

  const activatePageAt = useCallback((index, viewOffset = 25, holdCurrentView = false) => {
    if (!onStepPage || index === pageListIndex || index < 0 || index >= pageList.length) return;
    const targetPage = pageList[index];
    manualHoldRef.current = holdCurrentView
      ? { pageId: targetPage.id, scrollTop: scrollRef.current?.scrollTop ?? 0 }
      : null;
    autoSwitchRef.current = { pageId: targetPage.id, viewOffset };
    scrollGuardRef.current = performance.now() + 3000;
    rememberSelectionBeforePageStep();
    onStepPage(index - pageListIndex);
  }, [onStepPage, pageList, pageListIndex, rememberSelectionBeforePageStep]);

  // A neighbouring page used to be just a big "click to activate" button. In
  // a truly continuous reader the press must already be useful: promote the
  // page under the pointer, keep the pointer captured by the persistent strip,
  // then anchor the selection at the original press point. No first click on
  // the side rail or on the page itself is required.
  const onStagePointerDownCapture = (event) => {
    if (tool !== 'select' || pointerRef.current || pendingNeighborPointerRef.current) return;
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (event.ctrlKey || event.metaKey) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const wrap = target.closest('.pdfs-sheet-wrap');
    if (!wrap || wrap.dataset.pageId === pageState?.id) return;
    const index = pageList.findIndex((page) => page.id === wrap.dataset.pageId);
    const el = scrollRef.current;
    if (index < 0 || !el || !textIndex || !onStepPage) return;

    event.preventDefault();
    event.stopPropagation();
    const pointerId = event.pointerId;
    const clientX = event.clientX;
    const clientY = event.clientY;
    const rect = wrap.getBoundingClientRect();
    const stageRect = el.getBoundingClientRect();
    const entry = pageList[index];
    const seq = ++textSelectionSeqRef.current;
    pendingNeighborPointerRef.current = pointerId;
    try { el.setPointerCapture(pointerId); } catch { /* noop */ }
    activatePageAt(index, rect.top - stageRect.top, true);

    void (async () => {
      try {
        const [data, page] = await Promise.all([
          textIndex.getPage(entry.srcIndex),
          pdfDoc.getPage(entry.srcIndex + 1),
        ]);
        if (seq !== textSelectionSeqRef.current || !el.hasPointerCapture(pointerId)) return;
        const rotation = normalizeRotation(page.rotate + entry.extraRotation);
        const viewport = page.getViewport({ scale, rotation });
        const screen = {
          x: (clientX - rect.left) * (viewport.width / rect.width),
          y: (clientY - rect.top) * (viewport.height / rect.height),
        };
        let hit = hitTestTextPage(data, viewport, screen);
        if (hit < 0) hit = nearestTextIndex(data, viewport, screen);
        if (hit < 0) return;
        pointerRef.current = {
          kind: 'text',
          pointerId,
          anchor: hit,
          focus: hit,
          anchorFocus: hit,
          moved: false,
          anchorPageId: entry.id,
          fromNeighbor: true,
        };
        setCarrySelections([]);
        setTextSelection(null);
      } catch {
        // A plain click still activates the page above.
      } finally {
        if (pendingNeighborPointerRef.current === pointerId) {
          pendingNeighborPointerRef.current = null;
        }
      }
    })();
  };

  const onCapturedStagePointerMove = (event) => {
    const pointer = pointerRef.current;
    if (pointer?.kind === 'text' && pointer.pointerId === event.pointerId) {
      onPointerMove(event);
      event.stopPropagation();
    }
  };

  const onCapturedStagePointerUp = (event) => {
    const el = scrollRef.current;
    const pointer = pointerRef.current;
    if (pointer?.kind === 'text' && pointer.pointerId === event.pointerId) {
      onPointerUp(event);
      event.stopPropagation();
      return;
    }
    if (pendingNeighborPointerRef.current === event.pointerId) {
      pendingNeighborPointerRef.current = null;
      textSelectionSeqRef.current += 1;
      // A quick click (pointerup before the text index produced the anchor)
      // is still a page-selection click: bring the promoted page to the top.
      // A real drag gets here only after the async anchor exists, so it keeps
      // its pinned scroll position in the other branch below.
      manualHoldRef.current = null;
      const sheet = sheetRef.current;
      if (el && sheet) {
        const top = sheet.getBoundingClientRect().top - el.getBoundingClientRect().top;
        if (Math.abs(top - 25) > 1) el.scrollTop += top - 25;
      }
    }
    try { el.releasePointerCapture(event.pointerId); } catch { /* noop */ }
  };

  const onCapturedStagePointerCancel = (event) => {
    const el = scrollRef.current;
    const pointer = pointerRef.current;
    if (pointer?.kind === 'text' && pointer.pointerId === event.pointerId) {
      onPointerCancel(event);
      event.stopPropagation();
    }
    if (pendingNeighborPointerRef.current === event.pointerId) {
      pendingNeighborPointerRef.current = null;
      textSelectionSeqRef.current += 1;
    }
    try { el.releasePointerCapture(event.pointerId); } catch { /* noop */ }
  };

  // The complete document is one scroll strip: every page is a real bitmap
  // slot in the same scroll container. Only the interaction target changes
  // when the active page has mostly left the viewport; no page DOM is created
  // or removed by scrolling.
  useEffect(() => {
    if (!continuous || !hasContinuousNeighbors || !onStepPage) return undefined;
    const el = scrollRef.current;
    if (!el) return undefined;
    let raf = 0;
    let guardTimer = 0;
    const check = () => {
      raf = 0;
      const wait = scrollGuardRef.current - performance.now();
      if (wait > 0) {
        // A fast wheel can cross the next edge while the anchor guard from the
        // previous switch is still active. The guard only deferred the check;
        // it must not swallow the scroll forever (the next wheel event cannot
        // be required to make the page number catch up).
        if (!guardTimer) {
          guardTimer = window.setTimeout(() => {
            guardTimer = 0;
            onScroll();
          }, Math.max(16, wait + 16));
        }
        return;
      }
      // A press on a partially visible neighbour promotes that page without
      // moving the strip (the anchor and the current scroll position are kept).
      // In that state the old page can still cover more of the viewport than
      // the new active one. Do not immediately undo the user's choice until
      // they actually scroll again.
      const manualHold = manualHoldRef.current;
      if (manualHold && manualHold.pageId === pageList[pageListIndex]?.id
        && Math.abs(el.scrollTop - manualHold.scrollTop) <= 2) return;
      manualHoldRef.current = null;
      if (!ready) return;
      if (autoSwitchRef.current) return;
      const stageRect = el.getBoundingClientRect();
      if (stageRect.height <= 0) return;
      // A wheel/freed scroll can jump straight across several pages before
      // this frame runs. Promoting only the next neighbour (the old 28%
      // edge check) made the page number crawl after the viewport as every
      // activation remounted the active overlay. Pick the page that owns the
      // most of the viewport and switch to it in one step. Its current
      // viewport offset is preserved by the layout effect above, so a rapid
      // scroll never snaps the page to the top.
      const wraps = el.querySelectorAll('.pdfs-sheet-wrap');
      let targetIndex = pageListIndex;
      let targetOffset = 25;
      let bestVisible = 0;
      for (let i = 0; i < wraps.length; i += 1) {
        const wrap = wraps[i];
        const index = pageList.findIndex((page) => page.id === wrap.dataset.pageId);
        if (index < 0) continue;
        const rect = wrap.getBoundingClientRect();
        const visible = Math.max(0, Math.min(rect.bottom, stageRect.bottom) - Math.max(rect.top, stageRect.top));
        if (visible > bestVisible) {
          bestVisible = visible;
          targetIndex = index;
          targetOffset = rect.top - stageRect.top;
        }
      }
      if (bestVisible > 0 && targetIndex !== pageListIndex) {
        activatePageAt(targetIndex, targetOffset);
      }
    };
    const onScroll = () => {
      const sheet = sheetRef.current;
      // While a new scale is still being rasterised the browser can clamp the
      // old pixel scrollTop to the smaller strip. That transient offset must
      // not overwrite the reading anchor we will restore once the page is ready.
      if (readyRef.current && sheet) relativeViewTopRef.current = sheet.getBoundingClientRect().top - el.getBoundingClientRect().top;
      if (!raf) raf = window.requestAnimationFrame(check);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    // A new page becoming ready can itself complete a boundary crossing that
    // was deferred during its guard window. Queue one check in that case.
    if (ready) onScroll();
    return () => {
      el.removeEventListener('scroll', onScroll);
      if (raf) window.cancelAnimationFrame(raf);
      if (guardTimer) window.clearTimeout(guardTimer);
    };
  }, [continuous, hasContinuousNeighbors, pageList, pageListIndex, onStepPage, activatePageAt, ready]);

  const onStageWheel = useCallback((event) => {
    const el = scrollRef.current;
    const delta = event.deltaY;
    if (!el || !Number.isFinite(delta) || Math.abs(delta) < 0.5) return;
    if (event.ctrlKey || event.metaKey) {
      if (!onZoomBy) return;
      // Stop both the browser's page zoom and the page scroll for this gesture.
      event.preventDefault();
      wheelAccumRef.current = 0;
      // Do not restart PDFium (and hide the old bitmap) for every wheel event
      // in one continuous zoom gesture. Accumulate the deltas and commit one
      // zoom step per short window. The final wheel delta still lands because
      // the batch is flushed by a timer even when no further event arrives.
      zoomWheelPendingRef.current += delta;
      if (Math.abs(zoomWheelPendingRef.current) < 60) return;
      if (zoomWheelTimerRef.current) return;
      zoomWheelTimerRef.current = window.setTimeout(() => {
        zoomWheelTimerRef.current = 0;
        const accumulated = zoomWheelPendingRef.current;
        zoomWheelPendingRef.current = 0;
        if (!accumulated) return;
        const steps = Math.sign(accumulated)
          * Math.min(4, Math.max(1, Math.round(Math.abs(accumulated) / 100)));
        // Wheel up (negative deltaY) zooms in; wheel down zooms out.
        onZoomBy(1.15 ** -steps);
      }, 80);
      return;
    }
    // In continuous mode the browser scrolls the neighbouring-page strip
    // natively. The scroll detector above promotes the page at the viewport
    // centre; keep the old notch-based page turn only for the single-page
    // fallback (for example in a tiny host where no neighbours were passed).
    if (continuous) {
      wheelAccumRef.current = 0;
      return;
    }
    if (!onStepPage) return;
    if (Math.abs(event.deltaX) > Math.abs(delta)) return;
    const atTop = el.scrollTop <= 1;
    const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 2;
    const pageDelta = delta > 0 ? (atBottom ? 1 : 0) : (atTop ? -1 : 0);
    if (!pageDelta) {
      wheelAccumRef.current = 0;
      return;
    }
    event.preventDefault();
    const now = performance.now();
    // A single mouse-wheel notch is a deliberate page-turn. Keep it instant,
    // with only a tiny guard against duplicate hardware events (fast wheel
    // bursts can arrive every 30–50 ms). Precision
    // touchpad gestures send many small deltas: keep accumulating those, and
    // extend the lock while the gesture is still active so one swipe cannot
    // skip several pages. A long fixed lock here used to make continuous
    // scrolling feel frozen after every page change.
    const isNotch = Math.abs(delta) >= 64;
    if (now < wheelLockRef.current) {
      if (!isNotch) wheelLockRef.current = Math.max(wheelLockRef.current, now + 260);
      return;
    }
    if (event.timeStamp && now - event.timeStamp > 500) wheelAccumRef.current = 0;
    wheelAccumRef.current += delta;
    if (!isNotch && Math.abs(wheelAccumRef.current) < 72) return;
    wheelAccumRef.current = 0;
    wheelLockRef.current = now + (isNotch ? 24 : 260);
    // Capture the active text selection *before* the page changes. PDF.js 6
    // can clear the DOM selection while its old text layer unmounts, which
    // would otherwise lose a selection carried across a wheel page turn.
    rememberSelectionBeforePageStep();
    onStepPage(pageDelta);
  }, [continuous, onStepPage, onZoomBy, rememberSelectionBeforePageStep]);

  // React registers wheel listeners as passive, so a synthetic `onWheel`
  // handler cannot stop the browser from also scrolling while we turn a page.
  // Attach a native non-passive listener to make wheel paging deterministic.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return undefined;
    el.addEventListener('wheel', onStageWheel, { passive: false });
    return () => el.removeEventListener('wheel', onStageWheel);
  }, [onStageWheel]);

  useEffect(() => () => {
    if (zoomWheelTimerRef.current) window.clearTimeout(zoomWheelTimerRef.current);
    zoomWheelTimerRef.current = 0;
    zoomWheelPendingRef.current = 0;
  }, []);

  const stageClass = `pdfs-stage pdfs-tool-${tool}${continuous ? ' is-continuous' : ''}${dragInteractiveRef.current ? ' is-dragging' : ''}`;
  let selectionToolStyle = null;
  if (tool === 'select' && ready && combinedSelection && view.width > 0) {
    const box = textSelection?.box;
    const centerX = box ? box.left + box.width / 2 : view.width / 2;
    const edge = Math.min(176, Math.max(20, view.width / 2 - 6));
    selectionToolStyle = {
      left: Math.max(edge, Math.min(view.width - edge, centerX)),
      top: box ? (box.top >= 54 ? box.top - 48 : box.bottom + 12) : 12,
    };
  }

  const activeSheetProps = pageState ? {
    'aria-label': `第 ${pageState.srcIndex + 1} 页预览`,
    'data-text-ready': ready && textPage ? 'true' : 'false',
    onClick: onSheetClick,
    onDoubleClick: onSheetDoubleClick,
  } : {};

  const activeOverlay = (
    <>
      {ready ? (
        <canvas
          ref={overlayRef}
          className="pdfs-overlay"
          style={{ width: view.width, height: view.height }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerCancel}
          onPointerLeave={(event) => {
            if (!pointerRef.current) {
              hoverPointRef.current = null;
              event.currentTarget.style.cursor = 'default';
            }
          }}
          onLostPointerCapture={(event) => {
            // A text drag deliberately outlives this overlay: promoting the
            // next page unmounts this canvas while the mouse button is still
            // down, and the document-level anchor continues on the new page.
            if (pointerRef.current && pointerRef.current.kind !== 'text'
              && pointerRef.current.pointerId === event.pointerId) {
              cancelPointer();
            }
          }}
        />
      ) : null}
      {(!view.viewport) && !renderError ? (
        <div className="pdfs-page-loading" role="status">
          <span className="pdfs-spinner" aria-hidden="true" />
          <span>正在渲染页面…</span>
        </div>
      ) : null}
      {renderError ? (
        <div className="pdfs-page-error" role="alert">
          <Icon name="alert" size={26} />
          <strong>这一页渲染失败</strong>
          <span>{renderError}</span>
          <button type="button" className="pdfs-btn pdfs-btn-ghost" onClick={() => setRetryNonce((n) => n + 1)}>
            重新渲染
          </button>
        </div>
      ) : null}
    </>
  );

  const activeFooter = (
    <>
      {tool === 'select' && combinedSelection && selectionToolStyle ? (
        <div
          className={`pdfs-selection-tools${selectionSegments.length > 1 ? ' is-carried' : ''}`}
          style={selectionToolStyle}
          role="toolbar"
          aria-label="所选文字操作"
        >
          {selectionSegments.length > 1 ? (
            <span className="pdfs-sel-pages">跨 {selectionSegments.length} 页</span>
          ) : null}
          {MARKUP_TOOLS.map((item) => (
            <button
              key={item.kind}
              type="button"
              className="pdfs-sel-btn"
              data-markup-kind={item.kind}
              title={`${item.label}所选文字`}
              aria-label={`${item.label}所选文字`}
              onClick={() => addTextMarkup(item.kind)}
            >
              <Icon name={item.icon} size={15} />
              <span>{item.label}</span>
            </button>
          ))}
          <span className="pdfs-sel-divider" aria-hidden="true" />
          <button
            type="button"
            className="pdfs-sel-btn pdfs-sel-ask"
            data-selection-action="ask"
            title="把所选文字带入下方 Agent 对话"
            aria-label="询问 AI"
            onClick={() => {
              onAskSelection?.(combinedSelection.text);
              clearTextSelection();
            }}
          >
            <Icon name="message" size={15} />
            <span>询问</span>
          </button>
        </div>
      ) : null}
    </>
  );

  return (
    <section
      ref={scrollRef}
      className={stageClass}
      aria-label="PDF 页面视图"
      onPointerDownCapture={onStagePointerDownCapture}
      onPointerMoveCapture={onCapturedStagePointerMove}
      onPointerUpCapture={onCapturedStagePointerUp}
      onPointerCancelCapture={onCapturedStagePointerCancel}
    >
      <div className="pdfs-stage-inner" ref={stageRef}>
        {pageList.map((entry, index) => {
          const active = index === pageListIndex;
          const offset = index - pageListIndex;
          return (
            <PageSlot
            key={entry.id}
            pdfDoc={pdfDoc}
            pageState={entry}
            scale={scale}
            side={offset < 0 ? -1 : 1}
            active={active}
            adjacent={active ? false : Math.abs(offset) === 1}
            priority={Math.abs(offset)}
            placeholderSize={pageSizes[entry.id] || null}
            width={active ? displayWidth : 0}
            height={active ? displayHeight : 0}
            activeCanvasRef={baseCanvasRef}
            activeSheetRef={sheetRef}
            sheetProps={active ? activeSheetProps : null}
            onActivate={() => {
              if (!suppressNeighborClickRef.current) activatePageAt(index);
            }}
            footer={active ? activeFooter : null}
            annotations={annotationsByPage.get(entry.id) || EMPTY_ANNOTATIONS}
            neighborSelectionRects={active ? EMPTY_RECTS : carriedRectByPage.get(entry.id) || EMPTY_RECTS}
            selectedId={selectedId}
            brandColor={brandColor}
          >
            {active ? activeOverlay : null}
          </PageSlot>
          );
        })}
      </div>
    </section>
  );
}
