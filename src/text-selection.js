// DOM selection rectangles → PDF-space markup rectangles. Kept free of React
// and pdf.js imports so the coordinate logic can be unit-tested in Node.

function cleanRect(rect) {
  const left = Number(rect.left);
  const top = Number(rect.top);
  const right = Number(rect.right ?? (left + rect.width));
  const bottom = Number(rect.bottom ?? (top + rect.height));
  if (![left, top, right, bottom].every(Number.isFinite)) return null;
  const width = right - left;
  const height = bottom - top;
  if (width < 0.5 || height < 0.5) return null;
  return { left, top, right, bottom, width, height };
}

/** Merge adjacent fragments from the same visual text line, without spanning gaps. */
export function mergeSelectionRects(rects) {
  const sorted = Array.from(rects || []).map(cleanRect).filter(Boolean).sort((a, b) => (
    a.top - b.top || a.left - b.left
  ));
  const merged = [];
  for (const rect of sorted) {
    const tolerance = Math.max(2, Math.min(rect.height, 16) * 0.35);
    const neighbour = merged.find((item) => {
      const overlap = Math.min(item.bottom, rect.bottom) - Math.max(item.top, rect.top);
      const gap = Math.max(item.left, rect.left) - Math.min(item.right, rect.right);
      return overlap >= Math.min(item.height, rect.height) * 0.5
        && Math.abs((item.top + item.bottom) / 2 - (rect.top + rect.bottom) / 2) <= tolerance
        && gap <= 4.5;
    });
    if (!neighbour) {
      merged.push({ ...rect });
      continue;
    }
    neighbour.left = Math.min(neighbour.left, rect.left);
    neighbour.top = Math.min(neighbour.top, rect.top);
    neighbour.right = Math.max(neighbour.right, rect.right);
    neighbour.bottom = Math.max(neighbour.bottom, rect.bottom);
    neighbour.width = neighbour.right - neighbour.left;
    neighbour.height = neighbour.bottom - neighbour.top;
  }
  return merged;
}

/**
 * Convert browser client rects into normalized PDF user-space rectangles.
 * `displayWidth/Height` equal the rendered page's CSS size.
 */
export function selectionRectsToPdf(clientRects, layerRect, viewport, displayWidth, displayHeight) {
  return mapRectsToPdf(mergeSelectionRects(clientRects), layerRect, viewport, displayWidth, displayHeight);
}

/**
 * Map already-normalized visual-line rectangles without merging them again.
 * The selection index supplies these rectangles directly from glyph baselines,
 * so a second merge pass would only reintroduce the old word-gap breaks.
 */
export function lineRectsToPdf(clientRects, layerRect, viewport, displayWidth, displayHeight) {
  return mapRectsToPdf(clientRects, layerRect, viewport, displayWidth, displayHeight);
}

function mapRectsToPdf(clientRects, layerRect, viewport, displayWidth, displayHeight) {
  if (!viewport || !layerRect || !layerRect.width || !layerRect.height) return [];
  const scaleX = displayWidth / layerRect.width;
  const scaleY = displayHeight / layerRect.height;
  const result = [];
  for (const rect of clientRects || []) {
    const left = (rect.left - layerRect.left) * scaleX;
    const top = (rect.top - layerRect.top) * scaleY;
    const right = (rect.right - layerRect.left) * scaleX;
    const bottom = (rect.bottom - layerRect.top) * scaleY;
    const a = viewport.convertToPdfPoint(left, top);
    const b = viewport.convertToPdfPoint(right, bottom);
    const x = Math.min(a[0], b[0]);
    const y = Math.min(a[1], b[1]);
    const width = Math.abs(a[0] - b[0]);
    const height = Math.abs(a[1] - b[1]);
    if (width < 0.2 || height < 0.2) continue;
    result.push({
      x: Math.round(x * 100) / 100,
      y: Math.round(y * 100) / 100,
      width: Math.round(width * 100) / 100,
      height: Math.round(height * 100) / 100,
    });
  }
  return result;
}

/** Bounding box of PDF rects in rendered page coordinates. */
export function pdfRectsViewportBox(rects, viewport) {
  const xs = [];
  const ys = [];
  for (const rect of rects || []) {
    for (const x of [rect.x, rect.x + rect.width]) {
      for (const y of [rect.y, rect.y + rect.height]) {
        const [px, py] = viewport.convertToViewportPoint(x, y);
        xs.push(px);
        ys.push(py);
      }
    }
  }
  if (!xs.length) return null;
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  const right = Math.max(...xs);
  const bottom = Math.max(...ys);
  return { left, top, right, bottom, width: right - left, height: bottom - top };
}
