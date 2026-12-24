// Client-side helpers for the document-wide AI summary shown in the select
// panel. The PDF text is extracted locally; only that text excerpt is sent to
// the local PDF Studio host route, which asks the configured DSH model.

export const MAX_SUMMARY_INPUT_CHARS = 48000;

const PAGE_HEADER_RESERVE = 22;

function cleanPageText(value) {
  return String(value || '')
    .replace(/\u0000/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function appendSpaced(output, piece) {
  if (!piece) return output;
  if (!output) return piece;
  const previous = output[output.length - 1];
  const first = piece[0];
  const needSpace = /[A-Za-z0-9.,;:!?)]$/.test(previous) && /^[A-Za-z0-9(]/.test(first);
  return output + (needSpace ? ' ' : '') + piece;
}

/** Turn the items returned by a PDF.js text layer into readable plain text. */
export function textContentToString(items) {
  let output = '';
  for (const item of items || []) {
    if (!item || typeof item.str !== 'string') continue;
    output = appendSpaced(output, item.str);
    if (item.hasEOL) output += '\n';
  }
  return cleanPageText(output);
}

function splitExcerpt(text, limit) {
  if (text.length <= limit) return text;
  if (limit < 24) return text.slice(0, limit);
  const marker = '\n…\n';
  const head = Math.floor((limit - marker.length) * 0.68);
  const tail = limit - marker.length - head;
  return text.slice(0, head).trimEnd() + marker + text.slice(-tail).trimStart();
}

/**
 * Build a bounded text excerpt for summarisation. If the whole document fits,
 * every non-empty page is sent. Otherwise every non-empty page keeps its
 * beginning and ending so the model sees the whole document, not just the
 * first few pages.
 */
export function buildSummarySource(pageTexts, maxChars = MAX_SUMMARY_INPUT_CHARS) {
  const pages = (Array.isArray(pageTexts) ? pageTexts : []).map((value, index) => ({
    number: index + 1,
    text: cleanPageText(value),
  }));
  const nonEmpty = pages.filter((page) => page.text);
  const pageCount = pages.length;

  if (!nonEmpty.length) {
    return { text: '', pageCount, usedPages: 0, sampled: false, totalChars: 0 };
  }

  const totalChars = nonEmpty.reduce((total, page) => total + page.text.length, 0);
  const available = Math.max(2000, maxChars - nonEmpty.length * PAGE_HEADER_RESERVE);
  let sampled = false;
  let parts;

  if (totalChars <= available) {
    parts = nonEmpty.map((page) => ({ ...page, excerpt: page.text }));
  } else {
    sampled = true;
    const perPage = Math.floor(available / nonEmpty.length);
    parts = nonEmpty.map((page) => ({
      ...page,
      excerpt: splitExcerpt(page.text, perPage),
    }));
  }

  const text = parts
    .map((page) => `【第 ${page.number} 页${sampled ? ' · 摘录' : ''}】\n${page.excerpt}`)
    .join('\n\n');

  return {
    text,
    pageCount,
    usedPages: nonEmpty.length,
    sampled,
    totalChars,
  };
}

import { getPageTextContent } from './document-text.js';

/** Extract text from every page of a PDF.js document. */
export async function collectDocumentText(pdfDocument, maxChars = MAX_SUMMARY_INPUT_CHARS) {
  if (!pdfDocument || !Number.isInteger(pdfDocument.numPages)) {
    return { text: '', pageCount: 0, usedPages: 0, sampled: false, totalChars: 0 };
  }
  const pageTexts = [];
  for (let number = 1; number <= pdfDocument.numPages; number += 1) {
    let text = '';
    try {
      const content = await getPageTextContent(pdfDocument, number);
      text = textContentToString(content?.items);
    } catch {
      // A damaged page should not prevent summarising the rest of the file.
    }
    pageTexts.push(text);
  }
  return buildSummarySource(pageTexts, maxChars);
}

/**
 * Request a summary from the host. The caller supplies an AbortSignal so
 * switching tabs/closing a document can cancel an in-flight generation.
 */
export async function requestDocumentSummary({ text, title, pageCount, signal }) {
  let response;
  try {
    response = await fetch('/api/pdf-studio/summary', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, title: title || '', pageCount: pageCount || 0 }),
      signal,
    });
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw new Error('无法连接 DSH 模型服务，请确认 DeepSeek Harness 正在运行。');
  }

  let payload = null;
  try { payload = await response.json(); } catch { /* handled below */ }
  if (!response.ok) {
    throw new Error(payload?.error || payload?.message || `生成摘要失败（${response.status}）。`);
  }
  const summary = String(payload?.summary || '').trim();
  if (!summary) throw new Error('模型没有返回可用的摘要，请重试。');
  return {
    summary,
    model: payload?.model || '',
    provider: payload?.provider || '',
  };
}

/**
 * Attach the bounded PDF text excerpt to one specific DSH session. The host
 * injects it into that session's system prompt only, so tabs stay isolated.
 */
export async function attachAgentDocumentContext({ sessionId, title, pageCount, text, sampled, signal }) {
  const query = `sessionId=${encodeURIComponent(sessionId || '')}`;
  let response;
  try {
    response = await fetch(`/api/pdf-studio/agent-context?${query}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: title || '', pageCount: pageCount || 0, text: text || '', sampled: Boolean(sampled) }),
      signal,
    });
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw new Error('无法把当前 PDF 的文本同步到该对话。');
  }
  let payload = null;
  try { payload = await response.json(); } catch { /* handled below */ }
  if (!response.ok || payload?.ok === false) {
    throw new Error(payload?.error || payload?.message || `同步 PDF 对话上下文失败（${response.status}）。`);
  }
  return payload;
}

/**
 * Attach a whole-group snapshot to a DSH session. The host builds the
 * snapshot from the library database, so the context covers every document
 * in the group, not merely the rows currently loaded in the virtual list.
 */
export async function attachGroupAgentContext({ sessionId, libraryId, groupId, searchMode = 'auto', signal }) {
  const query = `sessionId=${encodeURIComponent(sessionId || '')}`;
  let response;
  try {
    response = await fetch(`/api/pdf-studio/agent-context?${query}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        kind: 'group', libraryId, groupId: String(groupId ?? 'all'), searchMode: String(searchMode || 'auto'),
      }),
      signal,
    });
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw new Error('无法把当前分组的资料同步到这个对话。');
  }
  let payload = null;
  try { payload = await response.json(); } catch { /* handled below */ }
  if (!response.ok || payload?.ok === false) {
    throw new Error(payload?.error || payload?.message || `同步分组对话资料失败（${response.status}）。`);
  }
  return payload;
}

/** Remove the per-session PDF text when its tab is closed. */
export async function detachAgentDocumentContext(sessionId) {
  if (!sessionId) return;
  try {
    await fetch(`/api/pdf-studio/agent-context?sessionId=${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
  } catch {
    // The local host also clears the map on reload; closing a tab must never
    // be blocked by cleanup networking.
  }
}
