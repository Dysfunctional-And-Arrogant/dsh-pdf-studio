// PDFium raster backend. PDF.js stays responsible for text extraction,
// selection geometry, outlines and links; only the expensive page -> pixels
// step moves to PDFium, inside its own worker.
import { normalizeRotation } from './geometry.js';

const PDFIUM_WASM_PATH = '/api/pdf-studio/assets/pdfium.wasm';
let clientPromise = null;
const documents = new WeakMap();

async function getPdfiumClient() {
  if (!clientPromise) {
    clientPromise = (async () => {
      const { PDFiumWorkerClient } = await import('@hyzyla/pdfium/worker');
      const url = new URL(PDFIUM_WASM_PATH, window.location.origin).href;
      return PDFiumWorkerClient.spawn({ wasmUrl: url });
    })().catch((error) => {
      clientPromise = null;
      throw error;
    });
  }
  return clientPromise;
}

// Attach a PDFium document to the PDF.js document it accompanies. Keeping the
// key weak means closing a tab (and dropping its PDF.js document) can never
// leave a large PDFium document reachable by accident.
export function loadPdfiumDocument(pdfDoc, bytes) {
  if (!pdfDoc || !bytes) return Promise.resolve(null);
  let promise = documents.get(pdfDoc);
  if (!promise) {
    promise = (async () => {
      const client = await getPdfiumClient();
      return client.loadDocument(new Uint8Array(bytes));
    })().catch((error) => {
      documents.delete(pdfDoc);
      throw error;
    });
    documents.set(pdfDoc, promise);
  }
  return promise;
}

export function destroyPdfiumDocument(pdfDoc) {
  const promise = pdfDoc && documents.get(pdfDoc);
  if (!promise) return;
  documents.delete(pdfDoc);
  promise.then((document) => document.destroy()).catch(() => {});
}

function makeBitmap(result) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, result.width);
  canvas.height = Math.max(1, result.height);
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) throw new Error('无法创建 PDF 页面画布。');
  const pixels = new ImageData(
    new Uint8ClampedArray(result.data.buffer, result.data.byteOffset, result.data.byteLength),
    result.width,
    result.height,
  );
  ctx.putImageData(pixels, 0, 0);
  return canvas;
}

function rotateBitmap(source, quarterTurns) {
  if (!quarterTurns) return source;
  const turns = normalizeRotation(quarterTurns * 90) / 90;
  const canvas = document.createElement('canvas');
  const swap = turns === 1 || turns === 3;
  canvas.width = swap ? source.height : source.width;
  canvas.height = swap ? source.width : source.height;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) throw new Error('无法旋转 PDF 页面画布。');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.save();
  if (turns === 1) {
    ctx.translate(canvas.width, 0);
    ctx.rotate(Math.PI / 2);
  } else if (turns === 2) {
    ctx.translate(canvas.width, canvas.height);
    ctx.rotate(Math.PI);
  } else {
    ctx.translate(0, canvas.height);
    ctx.rotate(-Math.PI / 2);
  }
  ctx.drawImage(source, 0, 0);
  ctx.restore();
  return canvas;
}

// PDFium returns the page with its built-in /Rotate already applied. Our
// extraRotation (the page controls in the editor) is applied on top, so only
// that delta is rotated here.
export async function renderPdfiumPage(pdfDoc, srcIndex, rasterScale, rotation, builtinRotation = 0) {
  const promise = documents.get(pdfDoc);
  if (!promise) throw new Error('当前 PDF 的 PDFium 文档尚未初始化。');
  const document = await promise;
  const page = await document.getPage(srcIndex);
  try {
    const result = await page.render({ scale: rasterScale, colorSpace: 'RGBA' });
    const bitmap = makeBitmap(result);
    const extra = normalizeRotation((rotation || 0) - (builtinRotation || 0));
    return rotateBitmap(bitmap, extra / 90);
  } finally {
    try { await page.close(); } catch { /* already closed */ }
  }
}
