// PDF-native text markup annotations (ISO 32000 §12.5.6).
// The app's own canvas overlay draws the same kinds, while the dictionaries
// below make saved highlights/underlines/squiggles/strikeouts real PDF
// annotations that other readers can inspect and comment on.
import { PDFArray, PDFDict, PDFHexString, PDFName, PDFNumber, PDFString } from 'pdf-lib';

export const MARKUP_SUBTYPES = Object.freeze({
  highlight: 'Highlight',
  underline: 'Underline',
  wavy: 'Squiggly',
  strike: 'StrikeOut',
});

export const SUBTYPE_KINDS = Object.freeze(
  Object.fromEntries(Object.entries(MARKUP_SUBTYPES).map(([kind, subtype]) => [subtype, kind])),
);

const SUBTYPE_NAMES = new Set(Object.values(MARKUP_SUBTYPES));
const MARKUP_SUBJECTS = {
  highlight: '高亮',
  underline: '下划线',
  wavy: '波浪线',
  strike: '删除线',
};

function asColor(value) {
  const hex = String(value || '').replace('#', '');
  const match = /^([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex);
  if (!match) return [0.25, 0.25, 0.25];
  const full = match[1].length === 3
    ? match[1].split('').map((part) => part + part).join('')
    : match[1];
  return [0, 1, 2].map((index) => Number.parseInt(full.slice(index * 2, index * 2 + 2), 16) / 255);
}

function cleanRects(rects) {
  return (Array.isArray(rects) ? rects : [])
    .map((rect) => ({
      x: Number(rect?.x) || 0,
      y: Number(rect?.y) || 0,
      width: Math.max(0, Number(rect?.width) || 0),
      height: Math.max(0, Number(rect?.height) || 0),
    }))
    .filter((rect) => rect.width >= 0.2 && rect.height >= 0.2);
}

function fix(value) {
  return Number(value.toFixed(3));
}

function pageBounds(rects) {
  const x0 = Math.min(...rects.map((rect) => rect.x));
  const y0 = Math.min(...rects.map((rect) => rect.y));
  const x1 = Math.max(...rects.map((rect) => rect.x + rect.width));
  const y1 = Math.max(...rects.map((rect) => rect.y + rect.height));
  return { x0, y0, x1, y1, width: Math.max(0.2, x1 - x0), height: Math.max(0.2, y1 - y0) };
}

function pdfDate(date) {
  const value = date instanceof Date ? date : new Date(date);
  const d = Number.isNaN(value.getTime()) ? new Date() : value;
  const p = (number) => String(number).padStart(2, '0');
  return `D:${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
}

function numberArray(values) {
  return values.map((value) => fix(value));
}

function buildAppearance(doc, kind, rects, color, opacity, strokeWidth) {
  const box = pageBounds(rects);
  const { x0, y0, width, height } = box;
  const commands = ['q'];

  if (kind === 'highlight') {
    commands.push('/GS0 gs');
    commands.push(`${fix(color[0])} ${fix(color[1])} ${fix(color[2])} rg`);
    for (const rect of rects) {
      commands.push(`${fix(rect.x - x0)} ${fix(rect.y - y0)} ${fix(rect.width)} ${fix(rect.height)} re`);
      commands.push('f');
    }
  } else {
    commands.push(`${fix(color[0])} ${fix(color[1])} ${fix(color[2])} RG`);
    commands.push(`${fix(strokeWidth)} w`);
    commands.push('1 J 1 j');
    for (const rect of rects) {
      const left = rect.x - x0;
      const bottom = rect.y - y0;
      const top = bottom + rect.height;
      if (kind === 'underline' || kind === 'strike') {
        const lineY = kind === 'underline'
          ? bottom + Math.max(1, rect.height * 0.06)
          : bottom + rect.height * 0.52;
        commands.push(`${fix(left)} ${fix(lineY)} m ${fix(left + rect.width)} ${fix(lineY)} l`);
        commands.push('S');
        continue;
      }
      // Wavy underline: the same compact sine polyline as the canvas overlay.
      const amplitude = Math.max(0.8, Math.min(2.4, rect.height * 0.1));
      const wavelength = 8;
      const centre = bottom + Math.max(1.2, rect.height * 0.09);
      const steps = Math.max(4, Math.ceil(rect.width / 1.5));
      for (let index = 0; index <= steps; index += 1) {
        const px = left + (rect.width * index) / steps;
        const py = centre + Math.sin((px - left) / wavelength * Math.PI * 2) * amplitude;
        commands.push(`${fix(px)} ${fix(py)} ${index === 0 ? 'm' : 'l'}`);
      }
      commands.push('S');
    }
  }
  commands.push('Q');

  const extGState = kind === 'highlight'
    ? { Type: 'ExtGState', ca: fix(opacity), CA: fix(opacity), BM: 'Multiply' }
    : { Type: 'ExtGState', CA: fix(opacity), ca: fix(opacity) };
  return doc.context.stream(commands.join('\n'), {
    Type: 'XObject',
    Subtype: 'Form',
    FormType: 1,
    BBox: [0, 0, fix(width), fix(height)],
    Matrix: [1, 0, 0, 1, 0, 0],
    Resources: doc.context.obj({
      ExtGState: { GS0: extGState },
    }),
  });
}

/**
 * Remove only text-markup annotations from a target page. Other annotations
 * (links, widgets, notes made by other software) are deliberately untouched.
 */
export function removeTextMarkupAnnotations(doc, page) {
  const annots = page.node.Annots();
  if (!annots) return;
  for (let index = annots.size() - 1; index >= 0; index -= 1) {
    const dict = doc.context.lookup(annots.get(index));
    if (!(dict instanceof PDFDict)) continue;
    const subtype = doc.context.lookup(dict.get(PDFName.of('Subtype')));
    if (subtype instanceof PDFName && SUBTYPE_NAMES.has(subtype.decodeText())) annots.remove(index);
  }
}

/**
 * Add one editable text-markup annotation plus a normal Form XObject
 * appearance. Returns the annotation reference, or null if it has no geometry.
 */
export function addTextMarkupAnnotation(doc, page, ann, { now = new Date(), author = 'PDF Studio' } = {}) {
  const subtype = MARKUP_SUBTYPES[ann?.kind];
  if (!subtype) return null;
  const rects = cleanRects(ann.rects);
  if (!rects.length) return null;

  const box = pageBounds(rects);
  const color = asColor(ann.color);
  const opacity = Math.max(0.1, Math.min(1, Number(ann.opacity) || 0.22));
  const strokeWidth = Math.max(0.4, Number(ann.strokeWidth) || 1.4);
  const quadPoints = numberArray(rects.flatMap((rect) => {
    const left = rect.x;
    const right = rect.x + rect.width;
    const bottom = rect.y;
    const top = rect.y + rect.height;
    return [left, top, right, top, left, bottom, right, bottom];
  }));
  const rectArray = numberArray([box.x0, box.y0, box.x1, box.y1]);

  const annotation = doc.context.obj({
    Type: 'Annot',
    Subtype: subtype,
    Rect: rectArray,
    QuadPoints: quadPoints,
    C: numberArray(color),
    CA: fix(opacity),
    F: 4, // printable
    T: PDFHexString.fromText(String(ann.author || author || 'PDF Studio')),
    M: PDFString.of(pdfDate(ann.updatedAt || now)),
    NM: PDFString.of(String(ann.id || `markup-${Date.now()}`)),
    Subj: PDFHexString.fromText(MARKUP_SUBJECTS[ann.kind]),
    Border: [0, 0, 0],
    BS: { Type: 'Border', W: fix(strokeWidth), S: 'S' },
  });
  if (ann.id !== undefined) annotation.set(PDFName.of('CreationDate'), PDFString.of(pdfDate(now)));
  const comment = String(ann.comment ?? '').trim();
  if (comment) annotation.set(PDFName.of('Contents'), PDFHexString.fromText(comment));
  // Standard PDF review state (ISO 32000 Table 170). Other readers can show
  // an Accepted / Rejected / Completed decision made in the editor.
  const reviewState = { approved: 'Accepted', rejected: 'Rejected', resolved: 'Completed' }[ann.reviewStatus];
  if (reviewState) {
    annotation.set(PDFName.of('StateModel'), PDFString.of('Review'));
    annotation.set(PDFName.of('State'), PDFString.of(reviewState));
  }

  // The page reference is required by some editors to place a popup correctly.
  if (page.ref) annotation.set(PDFName.of('P'), page.ref);

  const appearance = buildAppearance(doc, ann.kind, rects, color, opacity, strokeWidth);
  if (appearance) annotation.set(PDFName.of('AP'), doc.context.obj({ N: doc.context.register(appearance) }));

  const reference = doc.context.register(annotation);
  page.node.addAnnot(reference);
  return reference;
}

/** Turn one entry from pdf.js `page.getAnnotations()` into app annotation data. */
export function annotationFromPdfjs(item, pageId) {
  const kind = SUBTYPE_KINDS[item?.subtype];
  if (!kind) return null;
  const quadPoints = item.quadPoints;
  const rects = [];
  if (quadPoints && typeof quadPoints.length === 'number') {
    for (let index = 0; index + 7 < quadPoints.length; index += 8) {
      const xs = [quadPoints[index], quadPoints[index + 2], quadPoints[index + 4], quadPoints[index + 6]];
      const ys = [quadPoints[index + 1], quadPoints[index + 3], quadPoints[index + 5], quadPoints[index + 7]];
      if (![...xs, ...ys].every(Number.isFinite)) continue;
      const x0 = Math.min(...xs);
      const x1 = Math.max(...xs);
      const y0 = Math.min(...ys);
      const y1 = Math.max(...ys);
      if (x1 - x0 < 0.2 || y1 - y0 < 0.2) continue;
      rects.push({ x: x0, y: y0, width: x1 - x0, height: y1 - y0 });
    }
  }
  if (!rects.length && Array.isArray(item.rect)) {
    const [x0, y0, x1, y1] = item.rect;
    if ([x0, y0, x1, y1].every(Number.isFinite)) {
      rects.push({ x: Math.min(x0, x1), y: Math.min(y0, y1), width: Math.abs(x1 - x0), height: Math.abs(y1 - y0) });
    }
  }
  if (!rects.length) return null;
  const channels = Array.isArray(item.color) || ArrayBuffer.isView(item.color)
    ? [...item.color].slice(0, 3).map(Number)
    : null;
  // PDF.js 6 reports the C array as 0–255 channels; older versions used 0–1.
  const color = channels
    ? channels.map((part) => {
        const channel = channels.every((value) => value >= 0 && value <= 1)
          ? Math.round(part * 255)
          : Math.round(part);
        return Math.max(0, Math.min(255, Number.isFinite(channel) ? channel : 64))
          .toString(16).padStart(2, '0');
      }).join('')
    : '404040';
  const title = typeof item.titleObj?.str === 'string' ? item.titleObj.str : (item.title || '');
  const contents = typeof item.contentsObj?.str === 'string' ? item.contentsObj.str : (item.contents || '');
  const state = String(item.state?.name || item.state || '').toLowerCase();
  const stateModel = String(item.stateModel?.name || item.stateModel || '').toLowerCase();
  const reviewStatus = stateModel === 'review'
    ? ({ accepted: 'approved', rejected: 'rejected', completed: 'resolved' }[state] || '')
    : '';
  return {
    id: item.id || `import-${pageId}-${Math.random().toString(36).slice(2, 9)}`,
    type: 'markup',
    kind,
    page: pageId,
    rects,
    color: `#${color}`,
    opacity: Number.isFinite(item.opacity) ? item.opacity : (kind === 'highlight' ? 0.22 : 1),
    strokeWidth: Number.isFinite(item.borderStyle?.width) ? Math.max(0.4, item.borderStyle.width) : 1.4,
    comment: contents,
    author: title,
    ...(reviewStatus ? { reviewStatus } : {}),
    imported: true,
  };
}

/** Read text-markup annotations from the opened PDF in source-page order. */
export async function readPdfMarkupAnnotations(pdfDocument, pages) {
  const result = [];
  if (!pdfDocument || !Array.isArray(pages)) return result;
  for (const pageState of pages) {
    try {
      const page = await pdfDocument.getPage(pageState.srcIndex + 1);
      const annotations = await page.getAnnotations({ intent: 'display' });
      for (const item of annotations) {
        const converted = annotationFromPdfjs(item, pageState.id);
        if (converted) result.push(converted);
      }
    } catch {
      // An unreadable or unusual annotation must never stop the document opening.
    }
  }
  return result;
}
