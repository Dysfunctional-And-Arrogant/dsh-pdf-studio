// Canvas overlay drawing and hit-testing. Everything here uses screen CSS
// pixels; PDF geometry enters only through the pdf.js viewport transforms.
import { wrapText } from './text-layout.js';
import {
  TEXT_BLOCK,
  textAnnotationBox,
  textDirection,
  distancePointToSegment,
} from './geometry.js';

export const FONT_STACK = '"PDF Studio Noto", "Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif';

let measureCanvas = null;

function measureContext(bold) {
  if (!measureCanvas) measureCanvas = document.createElement('canvas');
  const ctx = measureCanvas.getContext('2d');
  ctx.font = `${bold ? 700 : 400} 100px ${FONT_STACK}`;
  return ctx;
}

export function measureText100(text, bold = false) {
  return measureContext(Boolean(bold)).measureText(String(text)).width;
}

export function layoutAnnotationText(text, fontSize, width, bold) {
  return wrapText(String(text ?? ''), (sample) => measureText100(sample, bold), fontSize, width);
}

function rgba(hex, alpha = 1, fallback = '#000000') {
  let value = String(hex || '').trim();
  if (!/^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.test(value)) value = fallback;
  let raw = value.replace('#', '');
  if (raw.length === 3) raw = raw.split('').map((ch) => ch + ch).join('');
  const r = parseInt(raw.slice(0, 2), 16);
  const g = parseInt(raw.slice(2, 4), 16);
  const b = parseInt(raw.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${Math.max(0, Math.min(1, alpha))})`;
}

function screenPoint(viewport, x, y) {
  const [px, py] = viewport.convertToViewportPoint(x, y);
  return { x: px, y: py };
}

export function getAnnotationScreenBounds(ann, viewport, scale) {
  const points = [];
  if (ann.type === 'text') {
    const box = textAnnotationBox(ann);
    for (const x of [box.x, box.x + box.width]) {
      for (const y of [box.y, box.y + box.height]) points.push(screenPoint(viewport, x, y));
    }
  } else if (ann.type === 'rect' || ann.type === 'ellipse') {
    for (const x of [ann.x, ann.x + ann.width]) {
      for (const y of [ann.y, ann.y + ann.height]) points.push(screenPoint(viewport, x, y));
    }
  } else if (ann.type === 'markup') {
    for (const rect of ann.rects || []) {
      for (const x of [rect.x, rect.x + rect.width]) {
        for (const y of [rect.y, rect.y + rect.height]) points.push(screenPoint(viewport, x, y));
      }
    }
  } else {
    for (const p of ann.points || []) points.push(screenPoint(viewport, p.x, p.y));
  }
  if (points.length === 0) return { x: 0, y: 0, width: 0, height: 0 };
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  let pad = 3;
  if (ann.type === 'ink') pad = Math.max(3, (Number(ann.width) || 2) * scale * 0.5 + 1);
  else if (ann.type === 'highlight') pad = Math.max(4, (Number(ann.width) || 16) * scale * 0.5 + 1);
  else if (ann.type === 'rect' || ann.type === 'ellipse') pad = Math.max(2, (Number(ann.strokeWidth) || 1.5) * scale * 0.5 + 1);
  const x = Math.min(...xs) - pad;
  const y = Math.min(...ys) - pad;
  return {
    x,
    y,
    width: Math.max(...xs) - Math.min(...xs) + pad * 2,
    height: Math.max(...ys) - Math.min(...ys) + pad * 2,
  };
}

function pointInBox(point, box, expand = 0) {
  return (
    point.x >= box.x - expand &&
    point.x <= box.x + box.width + expand &&
    point.y >= box.y - expand &&
    point.y <= box.y + box.height + expand
  );
}

export function hitTestAnnotation(ann, viewport, scale, pt) {
  const pdfPoint = viewport.convertToPdfPoint(pt.x, pt.y);
  const p = { x: pdfPoint[0], y: pdfPoint[1] };
  const tol = 5 / Math.max(scale, 0.01);
  if (ann.type === 'text') {
    return pointInBox(p, textAnnotationBox(ann), tol);
  }
  if (ann.type === 'rect' || ann.type === 'ellipse') {
    return pointInBox(p, { x: ann.x, y: ann.y, width: ann.width, height: ann.height }, tol);
  }
  if (ann.type === 'markup') {
    return (ann.rects || []).some((rect) => pointInBox(p, rect, tol));
  }
  if (ann.type === 'ink' || ann.type === 'highlight') {
    const pts = ann.points || [];
    if (pts.length === 0) return false;
    const radius = Math.max((Number(ann.width) || 2) * 0.5, ann.type === 'highlight' ? 5 : 3, tol);
    if (pts.length === 1) return Math.hypot(p.x - pts[0].x, p.y - pts[0].y) <= radius + tol;
    for (let i = 0; i < pts.length - 1; i += 1) {
      if (distancePointToSegment(p, pts[i], pts[i + 1]) <= radius + tol) return true;
    }
    return false;
  }
  return false;
}

/** Hit-test from topmost annotation to bottommost. */
export function hitTestAnnotations(annotations, viewport, scale, pt) {
  for (let i = annotations.length - 1; i >= 0; i -= 1) {
    if (hitTestAnnotation(annotations[i], viewport, scale, pt)) return annotations[i];
  }
  return null;
}

/**
 * Resize handle for upright text only. When the page/viewport rotation leaves
 * text horizontal on screen, dragging the right edge changes its wrap width.
 */
export function getTextResizeHandle(ann, viewport, scale) {
  if (ann?.type !== 'text') return null;
  const dir = textDirection(ann.rot);
  const a = screenPoint(viewport, ann.x, ann.y);
  const b = screenPoint(viewport, ann.x + dir.right.x, ann.y + dir.right.y);
  let angle = Math.atan2(b.y - a.y, b.x - a.x);
  angle = Math.atan2(Math.sin(angle), Math.cos(angle));
  if (Math.abs(angle) > 0.025) return null;
  const box = getAnnotationScreenBounds(ann, viewport, scale);
  return { x: box.x + box.width, y: box.y + box.height / 2 };
}

export function isNear(point, target, radius = 10) {
  return Boolean(target) && Math.hypot(point.x - target.x, point.y - target.y) <= radius;
}

function drawInk(ctx, ann, viewport, scale, draft = false) {
  const points = ann.points || [];
  if (points.length === 0) return;
  const isHighlight = ann.type === 'highlight';
  const width = Math.max(0.75, (Number(ann.width) || 2) * scale);
  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.lineWidth = width;
  ctx.strokeStyle = rgba(ann.color, isHighlight ? Math.min(0.65, Math.max(0.1, Number(ann.opacity) || 0.22)) : 1, '#000000');
  ctx.fillStyle = ctx.strokeStyle;
  if (draft) ctx.globalAlpha = 0.9;
  if (points.length === 1) {
    const p = screenPoint(viewport, points[0].x, points[0].y);
    ctx.beginPath();
    ctx.arc(p.x, p.y, width / 2, 0, Math.PI * 2);
    ctx.fill();
  } else {
    ctx.beginPath();
    for (let i = 0; i < points.length; i += 1) {
      const p = screenPoint(viewport, points[i].x, points[i].y);
      if (i === 0) ctx.moveTo(p.x, p.y);
      else ctx.lineTo(p.x, p.y);
    }
    ctx.stroke();
  }
  ctx.restore();
}

function drawShape(ctx, ann, viewport, scale, draft = false) {
  const isRect = ann.type === 'rect';
  const a = screenPoint(viewport, ann.x, ann.y);
  const b = screenPoint(viewport, ann.x + ann.width, ann.y + ann.height);
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  const w = Math.abs(a.x - b.x);
  const h = Math.abs(a.y - b.y);
  if (w < 0.3 && h < 0.3) return;
  ctx.save();
  if (draft) ctx.globalAlpha = 0.82;
  if (ann.fill) {
    ctx.fillStyle = rgba(ann.fill, 1, '#ffffff');
    ctx.beginPath();
    if (isRect) ctx.rect(x, y, w, h);
    else ctx.ellipse(x + w / 2, y + h / 2, Math.max(w / 2, 0.1), Math.max(h / 2, 0.1), 0, 0, Math.PI * 2);
    ctx.fill();
  }
  if (!ann.fill || !draft) {
  ctx.strokeStyle = rgba(ann.stroke, 1, '#000000');
    ctx.lineWidth = Math.max(0.75, (Number(ann.strokeWidth) || 1.5) * scale);
    ctx.lineJoin = 'round';
    ctx.beginPath();
    if (isRect) ctx.rect(x, y, w, h);
    else ctx.ellipse(x + w / 2, y + h / 2, Math.max(w / 2, 0.1), Math.max(h / 2, 0.1), 0, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.restore();
}

function drawText(ctx, ann, viewport, scale) {
  const lines = Array.isArray(ann.lines) && ann.lines.length ? ann.lines : String(ann.text || '').split('\n');
  if (!lines.some((line) => line.length)) return;
  const size = Math.max(4, Number(ann.fontSize) || 16);
  const dir = textDirection(Number(ann.rot) || 0);
  const a = screenPoint(viewport, ann.x, ann.y);
  const b = screenPoint(viewport, ann.x + dir.right.x, ann.y + dir.right.y);
  const angle = Math.atan2(b.y - a.y, b.x - a.x);
  const fontPx = size * scale;
  const step = TEXT_BLOCK.lineHeight * fontPx;
  ctx.save();
  ctx.translate(a.x, a.y);
  ctx.rotate(angle);
  ctx.font = `${ann.bold ? 700 : 400} ${fontPx}px ${FONT_STACK}`;
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  ctx.fillStyle = rgba(ann.color, 1, '#000000');
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i]) ctx.fillText(lines[i], 0, i * step);
  }
  ctx.restore();
}

function drawMarkup(ctx, ann, viewport, scale) {
  const rects = Array.isArray(ann.rects) ? ann.rects : [];
  if (!rects.length) return;
  const kind = ann.kind || 'highlight';
  const fallback = '#000000';
  ctx.save();
  if (kind === 'highlight') {
  ctx.fillStyle = rgba(ann.color, Math.max(0.1, Math.min(0.7, Number(ann.opacity) || 0.22)), fallback);
  } else {
    const thickness = Math.max(0.75, (Number(ann.strokeWidth) || 1.4) * scale);
    ctx.strokeStyle = rgba(ann.color, 1, fallback);
    ctx.lineWidth = thickness;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
  }
  for (const rect of rects) {
    const a = screenPoint(viewport, rect.x, rect.y);
    const b = screenPoint(viewport, rect.x + rect.width, rect.y + rect.height);
    const x = Math.min(a.x, b.x);
    const y = Math.min(a.y, b.y);
    const w = Math.max(0.5, Math.abs(a.x - b.x));
    const h = Math.max(0.5, Math.abs(a.y - b.y));
    if (kind === 'highlight') {
      ctx.fillRect(x, y, w, h);
      continue;
    }
    if (kind === 'underline' || kind === 'strike') {
      const lineY = kind === 'underline' ? y + h - 1 : y + h * 0.52;
      ctx.beginPath();
      ctx.moveTo(x, lineY);
      ctx.lineTo(x + w, lineY);
      ctx.stroke();
      continue;
    }
    // Hand waves stay readable at every zoom by computing in screen pixels.
    const amplitude = Math.max(0.8, Math.min(2.2, h * 0.09) * Math.max(0.7, scale));
    const wavelength = Math.max(9, 11 * scale);
    const centre = y + h - Math.max(1.5, 2 * scale);
    ctx.beginPath();
    for (let px = 0; px <= w; px += 1.6) {
      const py = centre + Math.sin((px / wavelength) * Math.PI * 2) * amplitude;
      if (px === 0) ctx.moveTo(x + px, py);
      else ctx.lineTo(x + px, py);
    }
    ctx.stroke();
  }
  ctx.restore();
}

function drawSelection(ctx, ann, viewport, scale, brand) {
  const box = getAnnotationScreenBounds(ann, viewport, scale);
  ctx.save();
  ctx.lineWidth = 3.5;
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.88)';
  ctx.strokeRect(box.x - 2, box.y - 2, box.width + 4, box.height + 4);
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = brand || '#000000';
  ctx.strokeRect(box.x - 2, box.y - 2, box.width + 4, box.height + 4);
  const handle = getTextResizeHandle(ann, viewport, scale);
  if (handle) {
    const r = 5;
    ctx.fillStyle = '#ffffff';
  ctx.strokeStyle = brand || '#000000';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.roundRect(handle.x - r, handle.y - r, r * 2, r * 2, 1.5);
    ctx.fill();
    ctx.stroke();
  }
  ctx.restore();
}

/**
 * Every selected annotation gets the same selection frame so it is clear what
 * is active and where it can be grabbed to move. Text markups keep their
 * baseline-aligned ink underneath; this frame only wraps the union of the
 * selected markup's line rectangles.
 */
export function shouldDrawAnnotationSelection(annotation) {
  return Boolean(annotation);
}

/**
 * Draw all annotations for the current page plus an in-progress draft.
 * `ctx` is a 2D context; `dpr` is the backing-store pixel ratio.
 */
export function drawOverlay(ctx, dpr, params) {
  const {
    width, height, annotations, selectedId, draft, viewport, scale, brand, selectionRects,
  } = params;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  if (!viewport) return;
  if (Array.isArray(selectionRects) && selectionRects.length) {
    drawMarkup(ctx, {
      kind: 'highlight', color: '#4f86f7', opacity: 0.24, rects: selectionRects,
    }, viewport, scale);
  }
  for (const ann of annotations) {
    if (ann.type === 'text') drawText(ctx, ann, viewport, scale);
    else if (ann.type === 'ink' || ann.type === 'highlight') drawInk(ctx, ann, viewport, scale);
    else if (ann.type === 'rect' || ann.type === 'ellipse') drawShape(ctx, ann, viewport, scale);
    else if (ann.type === 'markup') drawMarkup(ctx, ann, viewport, scale);
  }
  if (draft && draft.type === 'ink') drawInk(ctx, { ...draft, type: draft.tool === 'highlight' ? 'highlight' : 'ink' }, viewport, scale, true);
  if (draft && draft.type === 'shape') {
    drawShape(ctx, {
      type: draft.shapeType,
      x: Math.min(draft.x1, draft.x2),
      y: Math.min(draft.y1, draft.y2),
      width: Math.abs(draft.x2 - draft.x1),
      height: Math.abs(draft.y2 - draft.y1),
      stroke: draft.stroke,
      strokeWidth: draft.strokeWidth,
      fill: draft.fill,
    }, viewport, scale, true);
  }
  if (selectedId) {
    const selected = annotations.find((ann) => ann.id === selectedId);
    if (shouldDrawAnnotationSelection(selected)) drawSelection(ctx, selected, viewport, scale, brand);
  }
}
