/**
 * Source citations in group-chat answers are real links. The custom scheme is
 * only an in-app destination: the group chat intercepts it and opens the
 * cited library document at the cited PDF page, so it never leaves DSH.
 */

export const RAG_CITATION_PROTOCOL = 'dsh-pdf-studio:';
export const RAG_CITATION_HOST = 'source';
export const RAG_CITATION_HISTORY_PREFIX = 'dsh-pdf-studio.rag-citation-sources.v1:';

const MAX_SOURCE_HISTORY = 80;
const TEXT_CITATION = /[\[【]\s*S\d+[^\]】\r\n]{0,100}[\]】]/g;
const SOURCE_LABEL = /S\d+/g;

export function buildRagCitationUrl(source) {
  const documentId = String(source?.documentId || '').trim();
  if (!documentId) return '';
  const query = new URLSearchParams({ doc: documentId });
  const page = Number(source?.pageStart);
  if (Number.isFinite(page) && page > 0) query.set('page', String(Math.floor(page)));
  if (source?.id) query.set('s', String(source.id));
  return `${RAG_CITATION_PROTOCOL}//${RAG_CITATION_HOST}?${query.toString()}`;
}

export function parseRagCitationUrl(raw) {
  let url;
  try { url = new URL(String(raw || '')); } catch { return null; }
  if (url.protocol !== RAG_CITATION_PROTOCOL || url.hostname !== RAG_CITATION_HOST) return null;
  const documentId = String(url.searchParams.get('doc') || '').trim();
  if (!documentId) return null;
  const page = Number.parseInt(url.searchParams.get('page') || '', 10);
  return {
    documentId,
    pageStart: Number.isFinite(page) && page > 0 ? page : null,
    id: String(url.searchParams.get('s') || ''),
  };
}

function compactCitationSource(source) {
  if (!source?.documentId) return null;
  return {
    id: String(source.id || ''),
    documentId: String(source.documentId),
    title: String(source.title || ''),
    page: String(source.page || ''),
    pageStart: Number.isFinite(Number(source.pageStart)) ? Number(source.pageStart) : null,
    pageEnd: Number.isFinite(Number(source.pageEnd)) ? Number(source.pageEnd) : null,
    section: String(source.section || ''),
  };
}

function compactCitationSources(sources) {
  if (!Array.isArray(sources)) return [];
  return sources.map(compactCitationSource).filter(Boolean);
}

export function citationSourceStorageKey(sessionId) {
  return `${RAG_CITATION_HISTORY_PREFIX}${String(sessionId || '')}`;
}

/** Load only the small provenance fields needed for opening a cited page. */
export function readCitationSourceHistory(storage, sessionId) {
  const result = {};
  if (!sessionId) return result;
  try {
    const parsed = JSON.parse(storage?.getItem?.(citationSourceStorageKey(sessionId)) || '{}');
    if (!parsed || typeof parsed !== 'object') return result;
    for (const [turn, sources] of Object.entries(parsed)) {
      if (/^\d+$/.test(turn) && Array.isArray(sources)) result[turn] = compactCitationSources(sources);
    }
  } catch { /* an unavailable or corrupt localStorage must not affect chat */ }
  return result;
}

function saveCitationSourceHistory(storage, sessionId, history) {
  try {
    const turns = Object.keys(history).sort((a, b) => Number(a) - Number(b)).slice(-MAX_SOURCE_HISTORY);
    const kept = Object.fromEntries(turns.map((turn) => [turn, history[turn]]));
    storage?.setItem?.(citationSourceStorageKey(sessionId), JSON.stringify(kept));
  } catch { /* private browsing or a full quota just disables reuse after remount */ }
}

function rememberCitationEvidence(history, storage, sessionId, evidence) {
  const turn = Number(evidence?.turn);
  if (!Number.isInteger(turn) || turn < 0 || !Array.isArray(evidence?.sources)) return;
  const next = compactCitationSources(evidence.sources);
  if (JSON.stringify(history[turn]) === JSON.stringify(next)) return;
  history[turn] = next;
  saveCitationSourceHistory(storage, sessionId, history);
}

/**
 * Turn a plain-text citation such as "[S5, 第 2 页]" or "[S1、S2]" into
 * fragments. Labels without a matching source for that answer are untouched.
 */
function citedPageRanges(text) {
  const ranges = [];
  for (const match of text.matchAll(/第\s*(\d+)(?:\s*[–—\-~～至到]\s*(\d+))?\s*页/g)) {
    const first = Number(match[1]);
    const last = match[2] ? Number(match[2]) : first;
    if (Number.isFinite(first) && Number.isFinite(last)) {
      ranges.push([Math.min(first, last), Math.max(first, last)]);
    }
  }
  return ranges;
}

function sourceForCitation(label, citationText, byLabel) {
  const candidates = byLabel.get(label) || [];
  if (candidates.length <= 1) return candidates[0] || null;
  for (const [first, last] of citedPageRanges(citationText)) {
    const exact = candidates.find((source) => Number(source.pageStart) === first);
    if (exact) return exact;
    const overlapping = candidates.find((source) => {
      const start = Number(source.pageStart);
      const end = Number(source.pageEnd) || start;
      return Number.isFinite(start) && Number.isFinite(end) && first <= end && last >= start;
    });
    if (overlapping) return overlapping;
  }
  // A bare [S5] cannot name a page. Point it at the first fragment for S5;
  // the visible page is still shown by the evidence list.
  return candidates[0];
}

export function splitRagCitationText(text, sources) {
  if (typeof text !== 'string' || !text) return null;
  const byLabel = new Map();
  for (const source of Array.isArray(sources) ? sources : []) {
    if (!source?.id) continue;
    const candidates = byLabel.get(source.id) || [];
    candidates.push(source);
    byLabel.set(source.id, candidates);
  }
  const fragments = [];
  let cursor = 0;
  let matched = false;
  for (const match of text.matchAll(TEXT_CITATION)) {
    const start = match.index;
    const available = [...match[0].matchAll(SOURCE_LABEL)]
      .filter((part) => byLabel.has(part[0]))
      .map((part) => ({
        text: part[0],
        source: sourceForCitation(part[0], match[0], byLabel),
        index: part.index,
      }));
    if (!available.length) continue;
    matched = true;
    if (start > cursor) fragments.push({ text: text.slice(cursor, start) });
    if (available.length === 1) {
      fragments.push({ text: match[0], source: available[0].source });
    } else {
      let inner = 0;
      for (const part of available) {
        if (part.index > inner) fragments.push({ text: match[0].slice(inner, part.index) });
        fragments.push({ text: part.text, source: part.source });
        inner = part.index + part.text.length;
      }
      if (inner < match[0].length) fragments.push({ text: match[0].slice(inner) });
    }
    cursor = start + match[0].length;
  }
  if (!matched) return null;
  if (cursor < text.length) fragments.push({ text: text.slice(cursor) });
  return fragments;
}

function sourceAnchor(doc, source, text) {
  const anchor = doc.createElement('a');
  anchor.className = 'pdfs-rag-citation';
  anchor.href = buildRagCitationUrl(source);
  anchor.dataset.ragCitation = source.id || '';
  anchor.textContent = text;
  const where = source.title
    ? `打开《${source.title}》${source.page ? ` · ${source.page}` : ''}`
    : (source.page ? `打开来源 · ${source.page}` : '打开来源文献');
  anchor.title = where;
  return anchor;
}

function isEligibleCitationText(node) {
  const parent = node.parentElement;
  if (!parent) return false;
  return !parent.closest('a, button, code, pre, script, style, textarea, [contenteditable="true"]');
}

function linkCitationsInWrapper(wrapper, sources) {
  if (!wrapper?.ownerDocument || !sources?.length) return;
  if (wrapper.querySelector('[data-streaming="true"]')) return;
  const walker = wrapper.ownerDocument.createTreeWalker(wrapper, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue?.includes('S')) return NodeFilter.FILTER_REJECT;
      return isEligibleCitationText(node) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });
  const textNodes = [];
  while (walker.nextNode()) textNodes.push(walker.currentNode);
  for (const node of textNodes) {
    const fragments = splitRagCitationText(node.nodeValue || '', sources);
    if (!fragments) continue;
    const doc = node.ownerDocument;
    const replacement = doc.createDocumentFragment();
    for (const fragment of fragments) {
      if (fragment.source) replacement.appendChild(sourceAnchor(doc, fragment.source, fragment.text));
      else replacement.appendChild(doc.createTextNode(fragment.text));
    }
    node.replaceWith(replacement);
  }
}

/**
 * Add links to the real transcript inside one GroupAgentDock's aside. The
 * observer handles DSH's React-rendered message nodes; capture-phase click
 * handling prevents the browser from navigating to the custom scheme.
 */
export function createRagCitationLinker(root, {
  sessionId,
  getEvidence,
  onOpenSource,
  storage = globalThis.localStorage,
} = {}) {
  if (!root) return { refresh() {}, destroy() {} };
  const history = readCitationSourceHistory(storage, sessionId);
  let observer = null;
  let queued = false;
  let disposed = false;

  const captureEvidence = () => {
    const evidence = getEvidence?.();
    rememberCitationEvidence(history, storage, sessionId, evidence);
  };

  const sourcesForWrapper = (wrapper) => {
    const turnValue = wrapper.getAttribute('data-chat-turn');
    const turn = Number(turnValue);
    const evidence = getEvidence?.();
    if (turnValue !== null && turnValue !== '' && Number.isFinite(turn)) {
      if (!Array.isArray(history[String(turn)]) && Number(evidence?.turn) === turn) {
        rememberCitationEvidence(history, storage, sessionId, evidence);
      }
      return history[String(turn)] || [];
    }
    // A test/stub transcript may omit the turn marker. Only then use the
    // latest round; real DSH assistant nodes always carry data-chat-turn.
    return evidence?.sources || [];
  };

  const scan = () => {
    if (disposed) return;
    queued = false;
    captureEvidence();
    for (const wrapper of root.querySelectorAll('[data-chat-flow-kind="assistant-step"]')) {
      linkCitationsInWrapper(wrapper, sourcesForWrapper(wrapper));
    }
  };

  const schedule = () => {
    if (queued || disposed) return;
    queued = true;
    queueMicrotask(scan);
  };

  const onClick = (event) => {
    const target = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!target || !root.contains(target)) return;
    const destination = parseRagCitationUrl(target.getAttribute('href'));
    if (!destination) return;
    event.preventDefault();
    event.stopPropagation();
    onOpenSource?.({
      ...destination,
      title: '',
      page: destination.pageStart ? `第 ${destination.pageStart} 页` : '',
    });
  };

  root.addEventListener('click', onClick, true);
  if (typeof MutationObserver === 'function') {
    observer = new MutationObserver(schedule);
    observer.observe(root, { childList: true, subtree: true, characterData: true, attributes: true });
  }
  scan();
  return {
    refresh() { schedule(); },
    destroy() {
      disposed = true;
      observer?.disconnect();
      root.removeEventListener('click', onClick, true);
    },
  };
}
