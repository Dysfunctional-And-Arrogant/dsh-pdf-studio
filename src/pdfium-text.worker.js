// PDFium is the single source of truth for text geometry as well as page
// pixels. Extracting every character box here keeps PDF.js's DOM text-layer
// (and its multi-second style/layout pass on large documents) off the main
// thread entirely.
import { PDFiumLibrary } from '@hyzyla/pdfium';

let library = null;
let document = null;

function textFromCodes(codes) {
  let text = '';
  const chunk = 8192;
  for (let i = 0; i < codes.length; i += chunk) {
    text += String.fromCodePoint(...codes.subarray(i, i + chunk));
  }
  return text;
}

async function extractPage(index) {
  if (!document) throw new Error('PDFium 文档尚未加载。');
  const page = await document.getPage(index);
  try {
    const { originalWidth, originalHeight } = page.getOriginalSize();
    const textPage = page.loadTextPage();
    const module = page.module;
    const count = module._FPDFText_CountChars(textPage);
    const codes = new Uint32Array(Math.max(0, count));
    const boxes = new Float32Array(Math.max(0, count) * 4);
    const origins = new Float32Array(Math.max(0, count) * 2);
    // Six f64 values: left, right, bottom, top, baselineX, baselineY.
    const ptr = module.wasmExports.malloc(48);
    try {
      for (let i = 0; i < count; i += 1) {
        codes[i] = module._FPDFText_GetUnicode(textPage, i) >>> 0;
        // FPDFText_GetCharBox: left, right, bottom, top — each an f64.
        module._FPDFText_GetCharBox(textPage, i, ptr, ptr + 8, ptr + 16, ptr + 24);
        // A glyph's bounding box bottom is not its baseline (descenders and
        // CJK ink boxes differ). Markups must use the baseline for every word
        // on a visual line, so keep PDFium's actual origin as well.
        const hasOrigin = module._FPDFText_GetCharOrigin(textPage, i, ptr + 32, ptr + 40);
        const offset = ptr / 8;
        boxes[i * 4] = module.HEAPF64[offset];
        boxes[i * 4 + 1] = module.HEAPF64[offset + 1];
        boxes[i * 4 + 2] = module.HEAPF64[offset + 2];
        boxes[i * 4 + 3] = module.HEAPF64[offset + 3];
        origins[i * 2] = hasOrigin ? module.HEAPF64[offset + 4] : Number.NaN;
        origins[i * 2 + 1] = hasOrigin ? module.HEAPF64[offset + 5] : Number.NaN;
      }
    } finally {
      module.wasmExports.free(ptr);
    }
    return {
      width: originalWidth,
      height: originalHeight,
      text: textFromCodes(codes),
      codes,
      boxes,
      origins,
    };
  } finally {
    try { await page.close(); } catch { /* already closed */ }
  }
}

async function handle(message) {
  if (message.type === 'init') {
    if (!library) library = await PDFiumLibrary.init({ wasmUrl: message.wasmUrl });
    return {};
  }
  if (message.type === 'load') {
    if (!library) throw new Error('PDFium 文字引擎尚未初始化。');
    if (document) {
      try { document.destroy(); } catch { /* noop */ }
      document = null;
    }
    document = await library.loadDocument(new Uint8Array(message.bytes));
    return { pageCount: document.getPageCount() };
  }
  if (message.type === 'page') return extractPage(message.index);
  if (message.type === 'destroy') {
    if (document) {
      try { document.destroy(); } catch { /* noop */ }
      document = null;
    }
    if (library) {
      try { library.destroy(); } catch { /* noop */ }
      library = null;
    }
    return {};
  }
  throw new Error(`未知 PDFium 文字请求：${message.type}`);
}

self.onmessage = async (event) => {
  const { id, ...message } = event.data || {};
  try {
    const result = await handle(message);
    const transfers = result && result.boxes
      ? [result.boxes.buffer, result.codes.buffer, result.origins.buffer]
      : [];
    self.postMessage({ id, ok: true, result }, transfers);
  } catch (error) {
    self.postMessage({ id, ok: false, error: String(error?.message || error) });
  }
};
