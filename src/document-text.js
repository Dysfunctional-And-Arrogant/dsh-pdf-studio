// A PDF's text layout is immutable. Keep the expensive pdf.js getTextContent()
// result for the lifetime of the document so zooming, selecting, the summary
// panel and the Agent context all read one geometry snapshot instead of asking
// the worker to analyse the same page again.
//
// The cache is keyed by the PDFDocumentProxy, so closing a tab (and dropping
// the proxy) automatically releases its text data.

const pageTextCache = new WeakMap();

function cacheFor(pdfDocument) {
  let pages = pageTextCache.get(pdfDocument);
  if (!pages) {
    pages = new Map();
    pageTextCache.set(pdfDocument, pages);
  }
  return pages;
}

/**
 * Return pdf.js textContent for one PDF page. The same promise is reused by
 * the text layer, document summary and embedded Agent context.
 */
export function getPageTextContent(pdfDocument, pageNumber) {
  if (!pdfDocument || !Number.isInteger(pageNumber) || pageNumber < 1) {
    return Promise.reject(new Error('无效的 PDF 页面编号'));
  }
  const pages = cacheFor(pdfDocument);
  const known = pages.get(pageNumber);
  if (known) return known;
  const pending = Promise.resolve(pdfDocument.getPage(pageNumber))
    .then((page) => page.getTextContent());
  pages.set(pageNumber, pending);
  pending.catch(() => {
    if (pages.get(pageNumber) === pending) pages.delete(pageNumber);
  });
  return pending;
}

/**
 * Start indexing pages right after a document is opened. Page one is requested
 * immediately; the rest are walked one page per task so the UI can paint the
 * first page without a long main-thread block. Failures are deliberately
 * non-fatal: the first real request will retry the page.
 */
export function primeDocumentText(pdfDocument) {
  if (!pdfDocument || !Number.isInteger(pdfDocument.numPages)) return;
  const pages = cacheFor(pdfDocument);
  if (pages.get('__prime__')) return;
  pages.set('__prime__', true);
  void (async () => {
    for (let number = 1; number <= pdfDocument.numPages; number += 1) {
      try {
        await getPageTextContent(pdfDocument, number);
      } catch {
        // The explicit page request will retry and surface its own error.
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  })();
}
