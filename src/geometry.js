// Shared geometry helpers for PDF Studio. All geometry is expressed in PDF
// user space: x grows to the right and y grows upward (origin bottom-left).

export const ROTATIONS = [0, 90, 180, 270];

let idCounter = 0;

export function makeId(prefix = 'id') {
  try {
    if (globalThis.crypto?.randomUUID) return `${prefix}-${globalThis.crypto.randomUUID()}`;
  } catch { /* fall through */ }
  idCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${idCounter.toString(36)}`;
}

export function normalizeRotation(angle) {
  const n = Number(angle) || 0;
  return ((Math.round(n / 90) * 90) % 360 + 360) % 360;
}

export function rotatePageStep(extra, delta) {
  return normalizeRotation(extra + delta);
}

export function rectFromPoints(a, b) {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(b.x - a.x),
    height: Math.abs(b.y - a.y),
  };
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function distancePointToSegment(p, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2;
  t = clamp(t, 0, 1);
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

export function textDirection(rotDeg) {
  const rad = (Number(rotDeg) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  // Local basis in PDF user space: right = text direction, up = glyph up,
  // down = next line direction.
  return {
    rad,
    right: { x: cos, y: sin },
    up: { x: -sin, y: cos },
    down: { x: sin, y: -cos },
  };
}

export const TEXT_BLOCK = {
  ascent: 0.86,
  descent: 0.25,
  lineHeight: 1.28,
};

/**
 * Bounding box (PDF points) for a text annotation, including its rotation.
 * The box runs from the text anchor up to the ascender and down through the
 * descender of the final line.
 */
export function textAnnotationBox(ann) {
  const lines = Math.max(1, Array.isArray(ann.lines) ? ann.lines.length : 1);
  const size = Number(ann.fontSize) || 16;
  const step = TEXT_BLOCK.lineHeight * size;
  const dir = textDirection(ann.rot);
  const width = Math.max(12, Number(ann.width) || 120);
  const top = TEXT_BLOCK.ascent * size;
  const bottom = -TEXT_BLOCK.descent * size - (lines - 1) * step;
  const corners = [];
  for (const s of [0, width]) {
    for (const y of [top, bottom]) {
      corners.push({
        x: ann.x + dir.right.x * s + dir.up.x * y,
        y: ann.y + dir.right.y * s + dir.up.y * y,
      });
    }
  }
  const xs = corners.map((p) => p.x);
  const ys = corners.map((p) => p.y);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  return { x: minX, y: minY, width: Math.max(...xs) - minX, height: Math.max(...ys) - minY };
}

/** Anchor that puts the top-left corner of a new text block at `point`. */
export function textAnchorForTopLeft(point, rotation, fontSize) {
  const dir = textDirection(rotation);
  const lift = TEXT_BLOCK.ascent * fontSize;
  return {
    x: point.x - dir.up.x * lift,
    y: point.y - dir.up.y * lift,
  };
}

/** Move an annotation by a delta expressed in PDF user-space points. */
export function translateAnnotation(ann, dx, dy) {
  if (Array.isArray(ann.rects)) {
    return {
      ...ann,
      rects: ann.rects.map((rect) => ({
        ...rect,
        x: (Number(rect.x) || 0) + dx,
        y: (Number(rect.y) || 0) + dy,
      })),
    };
  }
  if (Array.isArray(ann.points)) {
    return {
      ...ann,
      points: ann.points.map((p) => ({ x: p.x + dx, y: p.y + dy })),
    };
  }
  return { ...ann, x: (Number(ann.x) || 0) + dx, y: (Number(ann.y) || 0) + dy };
}

export function cloneAnnotation(ann) {
  return JSON.parse(JSON.stringify(ann));
}
