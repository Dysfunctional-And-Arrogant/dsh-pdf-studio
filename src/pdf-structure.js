// Page copies and page organisation with pdf-lib.  copyPages() is intentionally
// page-only: it drops document-level structures and creates fresh references
// for pages.  The helpers here keep a mapping for every copied page and copy
// the user-visible document structures that point at those pages as well.
import {
  PDFArray,
  PDFDict,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFObjectCopier,
  PDFPage,
  PDFRef,
  PDFString,
  degrees,
} from 'pdf-lib';

const name = (value) => PDFName.of(value);
const isRef = (value) => value instanceof PDFRef;
const lookup = (ctx, value) => (isRef(value) ? ctx.lookup(value) : value);
const dictOf = (ctx, value) => {
  const resolved = lookup(ctx, value);
  return resolved instanceof PDFDict ? resolved : null;
};
const arrayOf = (ctx, value) => {
  const resolved = lookup(ctx, value);
  return resolved instanceof PDFArray ? resolved : null;
};
const textOf = (value) => {
  if (!value) return '';
  try {
    if (typeof value.decodeText === 'function') return String(value.decodeText()).replace(/\0/g, '');
    if (typeof value.asString === 'function') return String(value.asString());
    return String(value);
  } catch {
    return '';
  }
};

function pageRefIndexMap(doc) {
  const map = new Map();
  doc.getPages().forEach((page, index) => {
    if (page.ref && !map.has(page.ref)) map.set(page.ref, index);
  });
  return map;
}

function collectNameTree(ctx, value, out, seen = new Set()) {
  const node = dictOf(ctx, value);
  if (!node) return;
  if (seen.has(node)) return;
  seen.add(node);
  const names = arrayOf(ctx, node.get(name('Names')));
  if (names) {
    for (let i = 0; i + 1 < names.size(); i += 2) {
      out.set(textOf(names.get(i)), names.get(i + 1));
    }
  }
  const kids = arrayOf(ctx, node.get(name('Kids')));
  if (kids) {
    for (let i = 0; i < kids.size(); i += 1) collectNameTree(ctx, kids.get(i), out, seen);
  }
}

function namedDestinations(doc) {
  const ctx = doc.context;
  const out = new Map();
  const names = dictOf(ctx, doc.catalog.get(name('Names')));
  if (names) {
    const dests = dictOf(ctx, names.get(name('Dests')));
    if (dests) collectNameTree(ctx, dests, out);
  }
  // Some PDF 1.1 producers put the name→destination dictionary directly under
  // the catalogue.  Reading it costs nothing and makes the outline copier
  // work with those files as well.
  const legacy = dictOf(ctx, doc.catalog.get(name('Dests')));
  if (legacy) {
    for (const [key, value] of legacy.entries()) out.set(textOf(key), value);
  }
  return out;
}

/**
 * Resolve an explicit array, a named destination, or a GoTo action destination
 * to a source page index.  Destination arguments (XYZ/ FitH/ Fit/ …) are kept
 * as raw PDF objects so the caller can copy them with the same object copier.
 */
function resolveDestination(doc, rawDest, refToPage, named, depth = 0) {
  if (depth > 8 || !rawDest) return null;
  const ctx = doc.context;
  let raw = rawDest;
  if (isRef(raw)) raw = ctx.lookup(raw);
  if (raw instanceof PDFName || raw instanceof PDFString || raw instanceof PDFHexString) {
    const key = textOf(raw);
    if (!named.has(key)) return null;
    return resolveDestination(doc, named.get(key), refToPage, named, depth + 1);
  }
  if (raw instanceof PDFDict) {
    if (raw.get(name('D')) !== undefined) {
      return resolveDestination(doc, raw.get(name('D')), refToPage, named, depth + 1);
    }
    return null;
  }
  if (!(raw instanceof PDFArray) || raw.size() < 1) return null;
  const firstRaw = raw.get(0);
  const first = lookup(ctx, firstRaw);
  let pageIndex = -1;
  if (isRef(firstRaw) && refToPage.has(firstRaw)) pageIndex = refToPage.get(firstRaw);
  else if (first instanceof PDFNumber) pageIndex = first.asNumber();
  if (!Number.isInteger(pageIndex) || pageIndex < 0) return null;
  const args = [];
  for (let i = 1; i < raw.size(); i += 1) args.push(raw.get(i));
  return { pageIndex, args };
}

function readOutlineItem(doc, item, refToPage, named) {
  const ctx = doc.context;
  let rawDest = item.get(name('Dest'));
  if (rawDest === undefined) {
    const action = dictOf(ctx, item.get(name('A')));
    if (action && textOf(action.get(name('S'))) === 'GoTo') rawDest = action.get(name('D'));
  }
  const resolved = rawDest !== undefined ? resolveDestination(doc, rawDest, refToPage, named) : null;
  if (!resolved) return null;
  const title = textOf(item.get(name('Title'))).trim() || '未命名书签';
  return { title, ...resolved };
}

/**
 * Flatten a source outline tree into editable bookmarks.  Titles and Fit/XYZ
 * arguments are retained.  Only destinations that point inside this PDF are
 * returned, because a standalone output cannot target an absent page.
 */
export function collectOutlineRecords(sourceDoc) {
  const ctx = sourceDoc.context;
  const outlines = dictOf(ctx, sourceDoc.catalog.get(name('Outlines')));
  if (!outlines) return [];
  const refToPage = pageRefIndexMap(sourceDoc);
  const named = namedDestinations(sourceDoc);
  const records = [];
  const visited = new Set();
  const visitList = (first) => {
    let current = first;
    let guard = 0;
    while (current && guard < 20000) {
      guard += 1;
      if (isRef(current)) {
        if (visited.has(current)) break;
        visited.add(current);
      }
      const item = dictOf(ctx, current);
      if (!item) break;
      const next = item.get(name('Next'));
      const record = readOutlineItem(sourceDoc, item, refToPage, named);
      if (record) records.push(record);
      const child = item.get(name('First'));
      if (child) visitList(child);
      current = next;
    }
  };
  visitList(outlines.get(name('First')));
  return records;
}

function outlinesRoot(destDoc) {
  const ctx = destDoc.context;
  let ref = destDoc.catalog.get(name('Outlines'));
  let root = dictOf(ctx, ref);
  if (!root) {
    ref = ctx.nextRef();
    root = ctx.obj({ Type: 'Outlines', Count: 0 });
    ctx.assign(ref, root);
    destDoc.catalog.set(name('Outlines'), ref);
  } else if (!isRef(ref)) {
    ref = ctx.register(root);
    destDoc.catalog.set(name('Outlines'), ref);
  }
  return { ref, root };
}

/** Append preserved outline records below the dest document's existing root. */
export function appendOutlineRecords(destDoc, records, pageRefBySourceIndex, copier) {
  if (!records?.length) return 0;
  const ctx = destDoc.context;
  const { ref: rootRef, root } = outlinesRoot(destDoc);
  const existingCountRaw = lookup(ctx, root.get(name('Count')));
  const existingCount = existingCountRaw instanceof PDFNumber
    ? Math.max(0, Math.trunc(existingCountRaw.asNumber()))
    : 0;
  let previous = root.get(name('Last')) || null;
  let added = 0;
  for (const record of records) {
    const target = pageRefBySourceIndex.get(record.pageIndex);
    if (!target) continue;
    const args = [];
    for (const arg of record.args || []) {
      args.push(copier ? copier.copy(arg) : arg);
    }
    const itemRef = ctx.nextRef();
    const dest = ctx.obj([target, ...args]);
    const item = ctx.obj({
      Title: PDFHexString.fromText(record.title),
      Parent: rootRef,
      Dest: dest,
    });
    ctx.assign(itemRef, item);
    if (previous) {
      const previousObject = dictOf(ctx, previous);
      if (previousObject) previousObject.set(name('Next'), itemRef);
      item.set(name('Prev'), previous);
    } else {
      root.set(name('First'), itemRef);
    }
    root.set(name('Last'), itemRef);
    previous = itemRef;
    added += 1;
  }
  if (added) root.set(name('Count'), PDFNumber.of(existingCount + added));
  return added;
}

/** Read a field's widget page references, including terminal fields' kids. */
function fieldPageIndices(doc, field, refToPage) {
  const ctx = doc.context;
  const found = new Set();
  const visited = new Set();
  const walk = (value, depth) => {
    if (depth > 12) return;
    const node = dictOf(ctx, value);
    if (!node || visited.has(node)) return;
    visited.add(node);
    const p = node.get(name('P'));
    if (isRef(p) && refToPage.has(p)) found.add(refToPage.get(p));
    const kids = arrayOf(ctx, node.get(name('Kids')));
    if (kids) for (let i = 0; i < kids.size(); i += 1) walk(kids.get(i), depth + 1);
  };
  walk(field, 0);
  return found;
}

function copyResourceDictionary(destDoc, destAcro, sourceDoc, sourceAcro, copier) {
  const dctx = destDoc.context;
  const sctx = sourceDoc.context;
  const srcResources = dictOf(sctx, sourceAcro.get(name('DR')));
  if (!srcResources) return;
  let destResources = dictOf(dctx, destAcro.get(name('DR')));
  if (!destResources) {
    destResources = dctx.obj({});
    destAcro.set(name('DR'), destResources);
  }
  for (const [category, rawValue] of srcResources.entries()) {
    const srcValue = lookup(sctx, rawValue);
    if (srcValue instanceof PDFDict) {
      let destCategory = dictOf(dctx, destResources.get(category));
      if (!destCategory) {
        destCategory = dctx.obj({});
        destResources.set(category, destCategory);
      }
      for (const [entry, value] of srcValue.entries()) {
        if (destCategory.get(entry) === undefined) destCategory.set(entry, copier.copy(value));
      }
    } else if (destResources.get(category) === undefined) {
      destResources.set(category, copier.copy(rawValue));
    }
  }
}

/**
 * Add fields whose widgets are all attached to pages that were copied.  Fields
 * on deleted pages are omitted (the remaining PDF has nowhere to show them),
 * while the rest of the form and its default resources continue to work.
 */
export function importAcroForm(destDoc, sourceDoc, copier, pageRefBySourceIndex) {
  const sctx = sourceDoc.context;
  const dctx = destDoc.context;
  const sourceAcro = dictOf(sctx, sourceDoc.catalog.get(name('AcroForm')));
  if (!sourceAcro) return 0;
  const sourceFields = arrayOf(sctx, sourceAcro.get(name('Fields')));
  if (!sourceFields) return 0;
  const allowedPages = new Set(pageRefBySourceIndex.keys());
  const sourcePageRefToIndex = pageRefIndexMap(sourceDoc);
  const selected = [];
  for (let i = 0; i < sourceFields.size(); i += 1) {
    const rawField = sourceFields.get(i);
    const pages = fieldPageIndices(sourceDoc, rawField, sourcePageRefToIndex);
    if (pages.size > 0 && Array.from(pages).some((index) => !allowedPages.has(index))) continue;
    selected.push(rawField);
  }
  if (selected.length === 0) return 0;

  let acroRef = destDoc.catalog.get(name('AcroForm'));
  let destAcro = dictOf(dctx, acroRef);
  if (!destAcro) {
    acroRef = dctx.nextRef();
    destAcro = dctx.obj({ Fields: dctx.obj([]) });
    dctx.assign(acroRef, destAcro);
    destDoc.catalog.set(name('AcroForm'), acroRef);
  } else if (!isRef(acroRef)) {
    acroRef = dctx.register(destAcro);
    destDoc.catalog.set(name('AcroForm'), acroRef);
  }
  let destFields = arrayOf(dctx, destAcro.get(name('Fields')));
  if (!destFields) {
    destFields = dctx.obj([]);
    destAcro.set(name('Fields'), destFields);
  }

  let imported = 0;
  for (const rawField of selected) {
    const copied = copier.copy(rawField);
    destFields.push(isRef(copied) ? copied : dctx.register(copied));
    imported += 1;
  }
  if (imported) {
    copyResourceDictionary(destDoc, destAcro, sourceDoc, sourceAcro, copier);
    for (const key of ['DA', 'Q', 'NeedAppearances']) {
      if (destAcro.get(name(key)) === undefined && sourceAcro.get(name(key)) !== undefined) {
        destAcro.set(name(key), copier.copy(sourceAcro.get(name(key))));
      }
    }
  }
  return imported;
}

function embeddedFileEntries(doc) {
  const ctx = doc.context;
  const names = dictOf(ctx, doc.catalog.get(name('Names')));
  if (!names) return new Map();
  const tree = dictOf(ctx, names.get(name('EmbeddedFiles')));
  if (!tree) return new Map();
  const result = new Map();
  collectNameTree(ctx, tree, result);
  return result;
}

function uniqueAttachmentName(original, used) {
  if (!used.has(original)) return original;
  const dot = original.lastIndexOf('.');
  const stem = dot > 0 ? original.slice(0, dot) : original;
  const ext = dot > 0 ? original.slice(dot) : '';
  for (let i = 2; i < 10000; i += 1) {
    const candidate = `${stem} (${i})${ext}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${stem}-${Date.now()}${ext}`;
}

/**
 * Copy files attached to the source (the /EmbeddedFiles name tree) and merge
 * them with existing destination attachments.  A source file whose name is
 * already present gets a parenthesised suffix rather than overwriting the
 * existing attachment.
 */
export function importEmbeddedFiles(destDoc, sourceDoc, copier) {
  const srcEntries = embeddedFileEntries(sourceDoc);
  if (srcEntries.size === 0) return 0;
  const destEntries = embeddedFileEntries(destDoc);
  const names = new Map();
  for (const [key, raw] of destEntries.entries()) names.set(key, raw);
  const used = new Set(names.keys());
  let imported = 0;
  for (const [original, raw] of srcEntries.entries()) {
    const key = uniqueAttachmentName(original, used);
    let copied = copier.copy(raw);
    if (!isRef(copied)) copied = destDoc.context.register(copied);
    names.set(key, copied);
    used.add(key);
    imported += 1;
  }
  if (!imported) return 0;
  const dctx = destDoc.context;
  let namesDict = dictOf(dctx, destDoc.catalog.get(name('Names')));
  let namesRef = destDoc.catalog.get(name('Names'));
  if (!namesDict) {
    namesDict = dctx.obj({});
    namesRef = dctx.register(namesDict);
    destDoc.catalog.set(name('Names'), namesRef);
  } else if (!isRef(namesRef)) {
    namesRef = dctx.register(namesDict);
    destDoc.catalog.set(name('Names'), namesRef);
  }
  const entries = Array.from(names.entries()).sort(([a], [b]) => a.localeCompare(b));
  const array = dctx.obj([]);
  for (const [key, ref] of entries) {
    array.push(PDFHexString.fromText(key));
    array.push(ref);
  }
  const tree = dctx.obj({ Names: array });
  if (entries.length) {
    tree.set(name('Limits'), dctx.obj([
      PDFHexString.fromText(entries[0][0]),
      PDFHexString.fromText(entries[entries.length - 1][0]),
    ]));
  }
  // If a previous tree lived in an indirect object, replacing that object
  // reuses its reference.  Other objects in the tree are simply replaced.
  const previousRef = namesDict.get(name('EmbeddedFiles'));
  if (isRef(previousRef)) {
    dctx.assign(previousRef, tree);
  } else {
    namesDict.set(name('EmbeddedFiles'), dctx.register(tree));
  }
  return imported;
}

/**
 * Remove whole form fields whose widgets live on a rasterised/redacted page.
 * Keeping such a field would leave its old value and pixel-spaced widget in
 * the file even though the page itself no longer exposes them.
 */
export function removeFormFieldsOnPages(doc, pageIndices) {
  const ctx = doc.context;
  const acro = dictOf(ctx, doc.catalog.get(name('AcroForm')));
  if (!acro) return 0;
  const fields = arrayOf(ctx, acro.get(name('Fields')));
  if (!fields) return 0;
  const removedPages = new Set(pageIndices);
  if (!removedPages.size) return 0;
  const refToPage = pageRefIndexMap(doc);
  let removed = 0;
  for (let i = fields.size() - 1; i >= 0; i -= 1) {
    const pages = fieldPageIndices(doc, fields.get(i), refToPage);
    if (Array.from(pages).some((index) => removedPages.has(index))) {
      fields.remove(i);
      removed += 1;
    }
  }
  // CalculationOrder can keep a removed field reachable even after its Fields
  // entry is gone. Keep only entries that still point at a remaining field.
  const calculationOrder = arrayOf(ctx, acro.get(name('CO')));
  if (calculationOrder) {
    for (let i = calculationOrder.size() - 1; i >= 0; i -= 1) {
      const entry = calculationOrder.get(i);
      if (fields.indexOf(entry) === undefined) calculationOrder.remove(i);
    }
  }
  return removed;
}

/**
 * Remove indirect objects that can no longer be reached from the trailer.
 * Redacted pages call this after replacing their content streams; otherwise
 * the old text would still be written to the output as an unreferenced stream.
 */
export function collectUnreachableObjects(doc) {
  const ctx = doc.context;
  const reachable = new Set();
  const visitedObjects = new WeakSet();
  const visit = (value) => {
    if (!value || typeof value !== 'object') return;
    if (isRef(value)) {
      if (reachable.has(value)) return;
      reachable.add(value);
      visit(ctx.lookup(value));
      return;
    }
    if (visitedObjects.has(value)) return;
    visitedObjects.add(value);
    if (value instanceof PDFArray) {
      for (let i = 0; i < value.size(); i += 1) visit(value.get(i));
      return;
    }
    if (value instanceof PDFDict) {
      for (const [, entry] of value.entries()) visit(entry);
      return;
    }
    // PDFRawStream / PDFContentStream: walk the dictionary of resources.
    if (value.dict instanceof PDFDict) visit(value.dict);
  };
  visit(ctx.trailerInfo.Root);
  visit(ctx.trailerInfo.Info);
  let removed = 0;
  for (const [ref] of Array.from(ctx.enumerateIndirectObjects())) {
    if (!reachable.has(ref)) {
      ctx.delete(ref);
      removed += 1;
    }
  }
  return removed;
}

/*
 * Copy page nodes and remember source index → destination page ref before the
 * first page is copied.  That way an outline item or an annotation on page 1
 * which points to page 3 resolves to the exact page object we add later.
 * A repeated page in the selection is copied once per occurrence; only the
 * first occurrence is the target for internal destinations.
 */
export async function copyPagesWithStructure(destDoc, sourceDoc, indices) {
  await sourceDoc.flush();
  const copier = PDFObjectCopier.for(sourceDoc.context, destDoc.context);
  const sourcePages = sourceDoc.getPages();
  const pageRefBySourceIndex = new Map();
  for (const index of new Set(indices)) {
    const sourcePage = sourcePages[index];
    if (!sourcePage) throw new Error('页面引用了不存在的源页');
    const ref = destDoc.context.nextRef();
    pageRefBySourceIndex.set(index, ref);
    copier.traversedObjects.set(sourcePage.ref, ref);
  }
  const copiedPages = [];
  const copiedSourceIndex = new Map();
  for (const index of indices) {
    if (copiedSourceIndex.has(index)) {
      const [extra] = await destDoc.copyPages(sourceDoc, [index]);
      copiedPages.push(destDoc.addPage(extra));
      continue;
    }
    const sourcePage = sourcePages[index];
    const ref = pageRefBySourceIndex.get(index);
    const node = copier.copy(sourcePage.node);
    destDoc.context.assign(ref, node);
    const page = PDFPage.of(node, ref, destDoc);
    destDoc.addPage(page);
    copiedPages.push(page);
    copiedSourceIndex.set(index, page);
  }
  const outlines = collectOutlineRecords(sourceDoc);
  const outlineCount = appendOutlineRecords(destDoc, outlines, pageRefBySourceIndex, copier);
  const fieldCount = importAcroForm(destDoc, sourceDoc, copier, pageRefBySourceIndex);
  const attachmentCount = importEmbeddedFiles(destDoc, sourceDoc, copier);
  return {
    pages: copiedPages,
    copier,
    pageRefBySourceIndex,
    outlineCount,
    fieldCount,
    attachmentCount,
  };
}

/**
 * Change the order of pages inside an already parsed PDF without rebuilding
 * the document.  The caller guarantees that the source indices form a
 * permutation of the original page range.  This keeps page references stable,
 * so outline destinations, link annotations and form widgets remain valid.
 */
export function reorderDocumentPagesInPlace(doc, sourceIndices) {
  const original = doc.getPages().slice();
  if (sourceIndices.length !== original.length) {
    throw new Error('页序变化时必须保留全部页面才能使用保留结构的重排。');
  }
  const seen = new Set();
  for (const index of sourceIndices) {
    if (!Number.isInteger(index) || index < 0 || index >= original.length || seen.has(index)) {
      throw new Error('页序必须恰好包含每个源页一次。');
    }
    seen.add(index);
  }
  while (doc.getPageCount() > 0) doc.removePage(0);
  // removePage() itself does not invalidate pdf-lib's cached page list.
  try { doc.pageCache.invalidate(); } catch { /* the next insertPage invalidates it */ }
  for (const sourceIndex of sourceIndices) {
    const page = original[sourceIndex];
    doc.addPage(page);
  }
  return sourceIndices.map((index) => original[index]);
}

/**
 * Replace marked pages with the flattened PNGs that the browser rendered.
 * Unlike creating a new PDF, this keeps the same page references and the rest
 * of the document graph intact: outlines, attachments, links and form widgets
 * on unredacted pages stay where they were.  Old page content streams,
 * annotations, metadata and unreachable field/widget objects are removed from
 * the context before returning.
 */
export async function redactPdfPagesInPlace(doc, replacements) {
  const ctx = doc.context;
  const pageCount = doc.getPageCount();
  const seen = new Set();
  const prepared = [];
  for (const replacement of replacements || []) {
    const index = replacement?.pageIndex;
    if (!Number.isInteger(index) || index < 0 || index >= pageCount) {
      throw new Error('脱敏标记引用了不存在的页。');
    }
    if (seen.has(index)) throw new Error('同一页收到多份脱敏图像。');
    seen.add(index);
    if (!(replacement.bytes instanceof Uint8Array)) {
      throw new Error('脱敏页面图像格式无效。');
    }
    if (!(replacement.width > 0) || !(replacement.height > 0)) {
      throw new Error('脱敏页面图像尺寸无效。');
    }
    prepared.push({ ...replacement, pageIndex: index });
  }
  if (!prepared.length) return { redactedPages: 0, removedFields: 0, removedObjects: 0 };

  // Remove form fields before touching annotations. Widgets are annotations and
  // the field/page association is easiest to resolve on the original graph.
  const removedFields = removeFormFieldsOnPages(doc, prepared.map((item) => item.pageIndex));

  prepared.sort((a, b) => a.pageIndex - b.pageIndex);
  for (const replacement of prepared) {
    const page = doc.getPage(replacement.pageIndex);
    const image = await doc.embedPng(replacement.bytes);
    const { width, height } = replacement;

    // The raster image was rendered in display orientation. Normalise all five
    // page boxes to its pixel-derived dimensions so no view clip or inherited
    // rotation can crop or rotate the sanitized replacement.
    page.setMediaBox(0, 0, width, height);
    page.setCropBox(0, 0, width, height);
    page.setBleedBox(0, 0, width, height);
    page.setTrimBox(0, 0, width, height);
    page.setArtBox(0, 0, width, height);
    page.setRotation(degrees(0));
    page.node.delete(name('UserUnit'));

    // Clear every content/annotation/metadata route on this page, and start
    // with a fresh resource dictionary containing only the new image XObject.
    page.node.delete(name('Annots'));
    page.node.delete(name('Thumb'));
    page.node.delete(name('Metadata'));
    page.node.delete(name('PieceInfo'));
    page.node.delete(name('B'));
    page.node.delete(name('StructParents'));
    page.node.delete(name('VP'));
    page.node.delete(name('AF'));
    page.node.delete(name('AA'));
    page.node.delete(name('Dur'));
    page.node.delete(name('Trans'));
    page.node.set(name('Contents'), ctx.obj([]));
    page.node.set(name('Resources'), ctx.obj({ XObject: ctx.obj({}) }));
    // PDFPage.getContentStream() caches its stream object. We use a page from
    // a freshly loaded document, but reinitialise normalization explicitly so
    // re-running normalize() cannot restore resources inherited from the old
    // page tree.
    page.node.normalized = false;
    page.contentStream = undefined;
    page.contentStreamRef = undefined;
    page.drawImage(image, { x: 0, y: 0, width, height });
  }

  // Anything only reachable through the pre-redaction page graph (old content
  // streams, replaced resources, removed widget dictionaries) is now deleted.
  const removedObjects = collectUnreachableObjects(doc);
  return { redactedPages: prepared.length, removedFields, removedObjects };
}
