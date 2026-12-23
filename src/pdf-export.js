// Flatten the non-destructive editing model into a real, ordinary PDF.
// The source document is never written in place; every save starts from the
// originally opened bytes and re-applies the current set of annotations.
import {
  PDFDocument,
  PDFHexString,
  PDFNumber,
  PDFName,
  PDFOptionList,
  PDFCheckBox,
  PDFDropdown,
  PDFRadioGroup,
  PDFTextField,
  degrees,
  rgb,
  LineCapStyle,
  LineJoinStyle,
  BlendMode,
  pushGraphicsState,
  popGraphicsState,
  setLineCap,
  setLineJoin,
  setLineWidth,
  setStrokingColor,
  moveTo,
  lineTo,
  stroke,
  setGraphicsState,
} from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import {
  normalizeRotation,
  textDirection,
  TEXT_BLOCK,
} from './geometry.js';
import { wrapText } from './text-layout.js';
import { addTextMarkupAnnotation, removeTextMarkupAnnotations } from './pdf-markup.js';
import { copyPagesWithStructure, reorderDocumentPagesInPlace } from './pdf-structure.js';

const META_FIELDS = ['title', 'author', 'subject', 'keywords', 'creator', 'producer'];

// A full CJK font is by far the largest object in an edited PDF. pdf-lib
// compresses every stream with pako while serializing the document; doing the
// same 10 MB of work again for each export blocks the UI for most of a second.
// The bytes are already cached per tab, so remember their compressed form too.
const compressedFontCache = new WeakMap();

function canUseNativeDeflate() {
  return (
    typeof CompressionStream === 'function'
    && typeof Blob === 'function'
    && typeof Response === 'function'
  );
}

async function deflateFont(bytes) {
  const stream = new Blob([bytes])
    .stream()
    .pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Start (or reuse) native zlib/deflate compression for an embeddable font.
 * `buildEditedPdf` feeds the result to pdf-lib's FlateDecode stream path so its
 * save no longer recompresses the same font. Returns null on older runtimes;
 * pdf-lib's normal pako path remains the fallback.
 */
export function precompressFont(bytes) {
  if (!(bytes instanceof Uint8Array) || !canUseNativeDeflate()) return null;
  const cached = compressedFontCache.get(bytes);
  if (cached) return cached;

  const pending = deflateFont(bytes);
  compressedFontCache.set(bytes, pending);
  // A failed background compression must not poison later exports.
  pending.catch(() => {
    if (compressedFontCache.get(bytes) === pending) compressedFontCache.delete(bytes);
  });
  return pending;
}

function normalizeMeta(value) {
  return typeof value === 'string' ? value : value == null ? '' : String(value);
}

export function hexToRgb(hex, fallback = '#000000') {
  let value = String(hex || '').trim();
  if (!value) value = fallback;
  const match = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value);
  if (!match) return hexToRgb(fallback, '#000000');
  let raw = match[1];
  if (raw.length === 3) raw = raw.split('').map((ch) => ch + ch).join('');
  return {
    r: parseInt(raw.slice(0, 2), 16) / 255,
    g: parseInt(raw.slice(2, 4), 16) / 255,
    b: parseInt(raw.slice(4, 6), 16) / 255,
  };
}

function asPdfColor(hex, fallback) {
  const c = hexToRgb(hex, fallback);
  return rgb(c.r, c.g, c.b);
}

function splitKeywords(value) {
  return String(value || '')
    .split(/[,，;；\n]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/** Read non-sensitive metadata and a page count without rendering anything. */
export async function inspectSourcePdf(bytes) {
  let doc;
  let encrypted = false;
  try {
    doc = await PDFDocument.load(bytes, { updateMetadata: false });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error || '');
    if (!/is encrypted/i.test(message)) throw error;
    // Publisher PDFs often use standard encryption with an empty user
    // password. PDF.js and PDFium read them normally, but pdf-lib's strict
    // loader rejects them. Only read page count/features here: pdf-lib does
    // not decrypt literal strings, so its metadata getters would return
    // garbled text for these files. The UI fills metadata from PDF.js in
    // addDocumentTab when this flag is set.
    doc = await PDFDocument.load(bytes, { updateMetadata: false, ignoreEncryption: true });
    encrypted = true;
  }
  const meta = {};
  if (!encrypted) {
    meta.title = normalizeMeta(doc.getTitle());
    meta.author = normalizeMeta(doc.getAuthor());
    meta.subject = normalizeMeta(doc.getSubject());
    meta.keywords = normalizeMeta(doc.getKeywords());
    meta.creator = normalizeMeta(doc.getCreator());
    meta.producer = normalizeMeta(doc.getProducer());
  }
  let outlines = false;
  let forms = false;
  try {
    outlines = Boolean(doc.catalog.get(PDFName.of('Outlines')));
  } catch { /* treat a damaged outline tree as absent for this heuristic */ }
  try {
    forms = Boolean(doc.catalog.get(PDFName.of('AcroForm')));
  } catch { /* treat a damaged form tree as absent for this heuristic */ }
  return {
    pageCount: doc.getPageCount(),
    meta,
    features: { outlines, forms },
    encrypted,
  };
}

function pageHasOriginalOrder(pages, sourcePageCount) {
  return (
    pages.length === sourcePageCount &&
    pages.every((page, index) => page.srcIndex === index)
  );
}

async function readFonts(annotations, loadFont, needsFormFont = false) {
  let needsRegular = false;
  let needsBold = false;
  for (const ann of annotations) {
    if (ann.type !== 'text' || !String(ann.text || '').length) continue;
    if (ann.bold) needsBold = true;
    else needsRegular = true;
  }
  if (needsFormFont && loadFont) needsRegular = true;
  const fonts = { regular: null, bold: null };
  if (needsRegular) fonts.regular = await loadFont('regular');
  if (needsBold) fonts.bold = await loadFont('bold');
  return fonts;
}

function drawInkPolyline(doc, page, ann) {
  const points = Array.isArray(ann.points) ? ann.points : [];
  if (points.length === 0) return;
  const opacity = ann.type === 'highlight' ? Math.min(0.65, Math.max(0.1, Number(ann.opacity) || 0.22)) : 1;
  const width = Math.max(0.4, Number(ann.width) || 2);
  const color = asPdfColor(ann.color, '#000000');

  if (points.length === 1) {
    page.drawEllipse({
      x: points[0].x,
      y: points[0].y,
      xScale: Math.max(width / 2, 1.2),
      yScale: Math.max(width / 2, 1.2),
      color,
      opacity,
      ...(ann.type === 'highlight' ? { blendMode: BlendMode.Multiply } : {}),
    });
    return;
  }

  const operators = [pushGraphicsState()];
  if (opacity < 1 || ann.type === 'highlight') {
    const gs = doc.context.obj({
      Type: 'ExtGState',
      ca: opacity,
      CA: opacity,
      ...(ann.type === 'highlight' ? { BM: BlendMode.Multiply } : {}),
    });
    operators.push(setGraphicsState(page.node.newExtGState('GS', gs)));
  }
  operators.push(
    setLineCap(LineCapStyle.Round),
    setLineJoin(LineJoinStyle.Round),
    setLineWidth(width),
    setStrokingColor(color),
    moveTo(points[0].x, points[0].y),
  );
  for (let i = 1; i < points.length; i += 1) {
    operators.push(lineTo(points[i].x, points[i].y));
  }
  operators.push(stroke(), popGraphicsState());
  page.pushOperators(...operators);
}

function drawShape(page, ann) {
  const rect = {
    x: Number(ann.x) || 0,
    y: Number(ann.y) || 0,
    width: Math.max(0, Number(ann.width) || 0),
    height: Math.max(0, Number(ann.height) || 0),
  };
  if (rect.width < 0.2 || rect.height < 0.2) return;
  // A redaction is deliberately not just another translucent shape. It is
  // always opaque black with no border; the caller can additionally make an
  // image-flattened copy so the original text is not left underneath.
  if (ann.redact) {
    if (ann.type === 'rect') {
      page.drawRectangle({ x: rect.x, y: rect.y, width: rect.width, height: rect.height, color: rgb(0, 0, 0) });
    } else if (ann.type === 'ellipse') {
      page.drawEllipse({
        x: rect.x + rect.width / 2,
        y: rect.y + rect.height / 2,
        xScale: rect.width / 2,
        yScale: rect.height / 2,
        color: rgb(0, 0, 0),
      });
    }
    return;
  }
  const stroke = asPdfColor(ann.stroke, '#000000');
  const fill = ann.fill ? asPdfColor(ann.fill, '#ffffff') : undefined;
  const borderWidth = Math.max(0.4, Number(ann.strokeWidth) || 1.5);
  const shared = {
    borderColor: stroke,
    borderWidth,
    ...(fill ? { color: fill } : {}),
  };
  if (ann.type === 'rect') {
    page.drawRectangle({ x: rect.x, y: rect.y, width: rect.width, height: rect.height, ...shared });
  } else if (ann.type === 'ellipse') {
    page.drawEllipse({
      x: rect.x + rect.width / 2,
      y: rect.y + rect.height / 2,
      xScale: rect.width / 2,
      yScale: rect.height / 2,
      ...shared,
    });
  }
}

function drawText(page, ann, fonts) {
  const source = String(ann.text ?? '');
  if (!source.length) return;
  const bold = Boolean(ann.bold);
  const font = bold ? fonts.bold : fonts.regular;
  if (!font) return;
  const fontSize = Math.max(4, Number(ann.fontSize) || 16);
  const width = Math.max(24, Number(ann.width) || 120);
  const lines = Array.isArray(ann.lines) && ann.lines.length
    ? ann.lines
    : wrapText(source, (sample) => font.widthOfTextAtSize(sample, 100), fontSize, width);
  const dir = textDirection(Number(ann.rot) || 0);
  const step = TEXT_BLOCK.lineHeight * fontSize;
  const color = asPdfColor(ann.color, '#000000');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    page.drawText(line, {
      x: ann.x + dir.down.x * step * i,
      y: ann.y + dir.down.y * step * i,
      size: fontSize,
      font,
      color,
      rotate: degrees(Number(ann.rot) || 0),
    });
  }
}

function drawMarkup(page, ann) {
  const rects = (Array.isArray(ann.rects) ? ann.rects : [])
    .map((rect) => ({
      x: Number(rect.x) || 0,
      y: Number(rect.y) || 0,
      width: Math.max(0, Number(rect.width) || 0),
      height: Math.max(0, Number(rect.height) || 0),
    }))
    .filter((rect) => rect.width >= 0.2 && rect.height >= 0.2);
  if (!rects.length) return;
  const kind = ann.kind || 'highlight';
  const fallback = '#000000';
  const color = asPdfColor(ann.color, fallback);
  if (kind === 'highlight') {
  const opacity = Math.max(0.1, Math.min(0.7, Number(ann.opacity) || 0.22));
    for (const rect of rects) {
      page.drawRectangle({
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        color,
        opacity,
        blendMode: BlendMode.Multiply,
      });
    }
    return;
  }

  const thickness = Math.max(0.4, Number(ann.strokeWidth) || 1.4);
  const operators = [
    pushGraphicsState(),
    setLineCap(LineCapStyle.Round),
    setLineJoin(LineJoinStyle.Round),
    setLineWidth(thickness),
    setStrokingColor(color),
  ];
  for (const rect of rects) {
    if (kind === 'underline' || kind === 'strike') {
      const lineY = kind === 'underline'
        ? rect.y + Math.max(1, rect.height * 0.06)
        : rect.y + rect.height * 0.52;
      operators.push(moveTo(rect.x, lineY), lineTo(rect.x + rect.width, lineY));
      continue;
    }
    // Wavy underline: a compact sine polyline in PDF points.
    const amplitude = Math.max(0.8, Math.min(2.4, rect.height * 0.1));
    const wavelength = 8;
    const centre = rect.y + Math.max(1.2, rect.height * 0.09);
    const steps = Math.max(4, Math.ceil(rect.width / 1.5));
    for (let i = 0; i <= steps; i += 1) {
      const px = rect.x + (rect.width * i) / steps;
      const py = centre + Math.sin((px - rect.x) / wavelength * Math.PI * 2) * amplitude;
      if (i === 0) operators.push(moveTo(px, py));
      else operators.push(lineTo(px, py));
    }
  }
  operators.push(stroke(), popGraphicsState());
  page.pushOperators(...operators);
}

/**
 * @param {object} options
 * @param {Uint8Array} options.sourceBytes original PDF bytes
 * @param {{pages: Array<{id:string,srcIndex:number,extraRotation:number}>, annotations: object[], meta: object}} options.present
 * @param {(kind: 'regular'|'bold') => Promise<Uint8Array>} options.loadFont
 * @param {Date} [options.now]
 * @param {boolean} [options.fontSubset] subset embedded CJK fonts
 * @returns {Promise<Uint8Array>} a newly serialized PDF; never mutates sourceBytes
 */
export async function buildEditedPdf({
  sourceBytes,
  present,
  loadFont,
  now = new Date(),
  // PDF-lib's fontkit subsetter corrupts CJK TrueType glyph tables. Full
  // embedding keeps exports portable and visually correct (at a larger size).
  fontSubset = false,
}) {
  let sourceDoc;
  try {
    sourceDoc = await PDFDocument.load(sourceBytes, { updateMetadata: false });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error || '');
    if (/is encrypted/i.test(message)) {
      // pdf-lib can inspect an encrypted PDF when asked to ignore the
      // encryption, but it cannot decrypt the content streams and saving
      // that parsed document produces a broken file. Keep normal reading
      // available, but fail clearly instead of writing corrupt output.
      throw new Error('这份 PDF 采用加密存储；当前可以正常阅读，但暂不支持编辑后保存。');
    }
    throw error;
  }
  const sourcePages = sourceDoc.getPages();
  const sourcePageCount = sourcePages.length;
  const originalRotations = sourcePages.map((page) => {
    try {
      return normalizeRotation(page.getRotation().angle);
    } catch {
      return 0;
    }
  });

  const pages = Array.isArray(present?.pages) ? present.pages : [];
  const annotations = Array.isArray(present?.annotations) ? present.annotations : [];
  if (pages.length === 0) throw new Error('PDF 至少要保留一页');
  for (const page of pages) {
    if (!Number.isInteger(page.srcIndex) || page.srcIndex < 0 || page.srcIndex >= sourcePageCount) {
      throw new Error('页面引用了不存在的源页');
    }
  }

  const identity = pageHasOriginalOrder(pages, sourcePageCount);
  let outDoc;
  let targetPages;
  if (identity) {
    // Editing in place on the parsed copy retains links, form fields and other
    // structures that a copyPages rebuild does not carry over.
    outDoc = sourceDoc;
    targetPages = sourcePages;
  } else if (
    pages.length === sourcePageCount
    && new Set(pages.map((page) => page.srcIndex)).size === pages.length
  ) {
    // A pure reorder can stay inside the parsed PDF.  Keeping the same page
    // refs is what preserves GoTo destinations, link annotations and form
    // widget page pointers.
    outDoc = sourceDoc;
    targetPages = reorderDocumentPagesInPlace(outDoc, pages.map((page) => page.srcIndex));
  } else {
    outDoc = await PDFDocument.create();
    const copied = await copyPagesWithStructure(
      outDoc,
      sourceDoc,
      pages.map((page) => page.srcIndex),
    );
    targetPages = copied.pages;
  }

  outDoc.registerFontkit(fontkit);

  for (let i = 0; i < pages.length; i += 1) {
    const total = normalizeRotation(originalRotations[pages[i].srcIndex] + (Number(pages[i].extraRotation) || 0));
    targetPages[i].setRotation(degrees(total));
  }
  // Text markups are stored as real PDF annotations. Clear old editions of
  // them before rebuilding the annotation array from the editable model.
  for (const page of targetPages) removeTextMarkupAnnotations(outDoc, page);

  const meta = present?.meta || {};
  for (const field of META_FIELDS) {
    const value = normalizeMeta(meta[field]);
    if (field === 'keywords') continue;
    if (field === 'title') outDoc.setTitle(value);
    else if (field === 'author') outDoc.setAuthor(value);
    else if (field === 'subject') outDoc.setSubject(value);
    else if (field === 'creator') outDoc.setCreator(value);
    else if (field === 'producer') outDoc.setProducer(value);
  }
  outDoc.setKeywords(splitKeywords(meta.keywords));
  outDoc.setModificationDate(now);

  const hasFormValues = Boolean(
    present?.formValues
    && typeof present.formValues === 'object'
    && Object.keys(present.formValues).length > 0,
  );
  const fontBytes = await readFonts(annotations, loadFont, hasFormValues);
  // The caller may have started this while the font was being fetched; awaiting
  // an already-running promise makes the common path free of extra latency.
  const compressedFonts = new Map();
  for (const bytes of [fontBytes.regular, fontBytes.bold]) {
    if (!bytes) continue;
    const pending = precompressFont(bytes);
    if (!pending) continue;
    try {
      compressedFonts.set(bytes, await pending);
    } catch {
      // Native compression unavailable/failed: fall through to pdf-lib's pako.
    }
  }

  let regularFont = null;
  let boldFont = null;
  const context = outDoc.context;
  const originalFlateStream = context.flateStream;
  if (compressedFonts.size > 0) {
    context.flateStream = function flateStreamWithPrecompressedFont(contents, dict = {}) {
      const compressed = contents instanceof Uint8Array
        ? compressedFonts.get(contents)
        : undefined;
      if (compressed) {
        return this.stream(compressed, { ...dict, Filter: 'FlateDecode' });
      }
      return originalFlateStream.call(this, contents, dict);
    };
  }
  if (fontBytes.regular) regularFont = await outDoc.embedFont(fontBytes.regular, { subset: fontSubset });
  if (fontBytes.bold) boldFont = await outDoc.embedFont(fontBytes.bold, { subset: fontSubset });
  const fonts = { regular: regularFont, bold: boldFont };

  const pageIndexById = new Map(pages.map((page, index) => [page.id, index]));
  for (const ann of annotations) {
    if (ann.hidden) continue;
    const pageIndex = pageIndexById.get(ann.page);
    if (pageIndex === undefined) continue;
    const page = targetPages[pageIndex];
    if (!page) continue;
    try {
      if (ann.type === 'text') drawText(page, ann, fonts);
      else if (ann.type === 'ink' || ann.type === 'highlight') drawInkPolyline(outDoc, page, ann);
      else if (ann.type === 'rect' || ann.type === 'ellipse') drawShape(page, ann);
      else if (ann.type === 'markup') {
        addTextMarkupAnnotation(outDoc, page, ann, { now, author: meta.author });
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`无法写入一个${describeAnnotation(ann)}批注：${reason}`);
    }
  }

  // Form values and bookmarks are real PDF structures.  Only touch them when
  // the caller supplied the corresponding editable model; existing exports and
  // tests that pass the old present shape keep their original behaviour.
  if (present?.formValues) applyFormValues(outDoc, present.formValues, regularFont);
  applyBookmarks(outDoc, present?.bookmarks, targetPages, pageIndexById);

  // pdf-lib embeds text fonts lazily during save(), after the text glyphs have
  // been encoded into the font. Keep the precompressed-font lookup installed
  // for that flush, then restore the prototype method for all other streams.
  try {
    // We explicitly refresh appearances for the form fields we changed above.
    // Letting pdf-lib refresh every field again would use its built-in
    // WinAnsi Helvetica fallback and break fields containing CJK text.
    return await outDoc.save({ updateFieldAppearances: false });
  } finally {
    if (compressedFonts.size > 0) context.flateStream = originalFlateStream;
  }
}

function describeAnnotation(ann) {
  const names = {
    text: '文本', ink: '画笔', highlight: '荧光笔', rect: '矩形', ellipse: '椭圆', markup: '文字标记',
  };
  const kinds = { highlight: '文字高亮', underline: '下划线', wavy: '波浪线', strike: '删除线' };
  if (ann?.type === 'markup') return kinds[ann.kind] || names.markup;
  return names[ann?.type] || '未知';
}

function fieldValue(field) {
  if (field instanceof PDFTextField) return { type: 'text', value: field.getText() || '', multiline: field.isMultiline() };
  if (field instanceof PDFCheckBox) return { type: 'checkbox', value: field.isChecked() };
  if (field instanceof PDFDropdown) return { type: 'dropdown', value: field.getSelected() || [], options: field.getOptions() || [] };
  if (field instanceof PDFRadioGroup) return { type: 'radio', value: field.getSelected() || '', options: field.getOptions() || [] };
  if (field instanceof PDFOptionList) return { type: 'optionlist', value: field.getSelected() || [], options: field.getOptions() || [] };
  return { type: 'other', value: '' };
}

/**
 * Read interactive AcroForm fields without changing the document.  The UI uses
 * this only when the user opens the document-tools panel; ordinary opening and
 * summarisation do not pay for this extra parse.
 */
export async function readPdfFormState(sourceBytes) {
  let doc;
  try {
    doc = await PDFDocument.load(sourceBytes, { updateMetadata: false });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error || '');
    if (/is encrypted/i.test(message)) return [];
    throw error;
  }
  const fields = [];
  let form;
  try { form = doc.getForm(); } catch { return []; }
  for (const field of form.getFields()) {
    try {
      const info = fieldValue(field);
      if (info.type === 'other') continue;
      fields.push({
        name: field.getName(),
        ...info,
        readOnly: typeof field.isReadOnly === 'function' ? field.isReadOnly() : false,
      });
    } catch {
      // A damaged individual field must not hide the rest of the form.
    }
  }
  return fields;
}

function applyFormValues(outDoc, values, font) {
  if (!values || typeof values !== 'object' || Object.keys(values).length === 0) return;
  let form;
  try { form = outDoc.getForm(); } catch { throw new Error('PDF 表单结构损坏，无法填写字段。'); }
  let applied = 0;
  for (const field of form.getFields()) {
    const name = field.getName();
    if (!Object.prototype.hasOwnProperty.call(values, name)) continue;
    const value = values[name];
    try {
      if (field instanceof PDFTextField) {
        let text = value == null ? '' : String(value);
        if (!field.isMultiline()) text = text.replace(/[\r\n]+/g, ' ');
        field.setText(text);
      } else if (field instanceof PDFCheckBox) {
        if (value === true || value === 'true' || value === 'on' || value === 1) field.check();
        else field.uncheck();
      } else if (field instanceof PDFDropdown) {
        const picked = Array.isArray(value) ? value.map(String) : (value ? [String(value)] : []);
        if (picked.length > 0) field.select(picked);
        else field.clear();
      } else if (field instanceof PDFRadioGroup) {
        if (value != null && String(value)) field.select(String(value));
        else field.clear();
      } else if (field instanceof PDFOptionList) {
        const picked = Array.isArray(value) ? value.map(String) : (value ? [String(value)] : []);
        if (picked.length > 0) field.select(picked);
        else field.clear();
      } else {
        continue;
      }
      applied += 1;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`无法填写表单字段「${name}」：${reason}`);
    }
  }
  // Write the visible appearance at the same time as the field value. With
  // the embedded CJK font supplied by buildEditedPdf, this also supports
  // Chinese field contents without asking pdf-lib to fall back to WinAnsi.
  if (applied > 0) {
    try { form.updateFieldAppearances(font); } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`无法更新表单字段的显示外观：${reason}`);
    }
  }
}

function applyBookmarks(outDoc, bookmarks, targetPages, pageIndexById) {
  if (!Array.isArray(bookmarks)) return;
  const list = bookmarks
    .filter((item) => item && pageIndexById.has(item.pageId))
    .map((item) => ({ title: String(item.title || '').trim() || '未命名书签', pageId: item.pageId }));
  if (list.length === 0) {
    outDoc.catalog.delete(PDFName.of('Outlines'));
    return;
  }
  const ctx = outDoc.context;
  const outlinesRef = ctx.nextRef();
  const outlines = ctx.obj({ Type: 'Outlines', Count: PDFNumber.of(list.length) });
  ctx.assign(outlinesRef, outlines);
  let first = null;
  let last = null;
  let previous = null;
  for (const bookmark of list) {
    const index = pageIndexById.get(bookmark.pageId);
    const itemRef = ctx.nextRef();
    const item = ctx.obj({
      Title: PDFHexString.fromText(bookmark.title),
      Parent: outlinesRef,
      Dest: ctx.obj([targetPages[index].ref, PDFName.of('Fit')]),
    });
    ctx.assign(itemRef, item);
    if (previous) {
      last.set(PDFName.of('Next'), itemRef);
      item.set(PDFName.of('Prev'), previous);
    } else {
      first = itemRef;
    }
    previous = itemRef;
    last = item;
  }
  outlines.set(PDFName.of('First'), first);
  outlines.set(PDFName.of('Last'), previous);
  outDoc.catalog.set(PDFName.of('Outlines'), outlinesRef);
}
