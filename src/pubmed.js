// Small PubMed E-utilities client used to fill missing bibliographic metadata.
// No API key is required; requests follow NCBI's public E-utilities endpoints.

const BASE = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils';
const REQUEST_TIMEOUT_MS = 12_000;

function clean(value, max = 500) {
  return String(value ?? '').replace(/\0/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function decodeEntities(value) {
  return String(value ?? '')
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

function textOnly(value) {
  return decodeEntities(String(value ?? '').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function xmlValue(block, tag) {
  const match = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i'));
  return match ? textOnly(match[1]) : '';
}

export function comparableTitle(value) {
  return textOnly(value)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .replace(/\b(a|an|the|of|in|on|for|and|to|by|with)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function titleSimilarity(a, b) {
  const left = comparableTitle(a);
  const right = comparableTitle(b);
  if (!left || !right) return 0;
  if (left === right) return 1;
  const grams = (text) => {
    const compact = text.replace(/\s+/g, ' ');
    const set = new Set();
    for (let index = 0; index < compact.length - 1; index += 1) set.add(compact.slice(index, index + 2));
    return set;
  };
  const aSet = grams(left);
  const bSet = grams(right);
  let shared = 0;
  for (const item of aSet) if (bSet.has(item)) shared += 1;
  return (2 * shared) / (aSet.size + bSet.size || 1);
}

async function requestJson(fetchImpl, url) {
  const response = await fetchImpl(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`PubMed 请求失败（HTTP ${response.status}）。`);
  return response.json();
}

async function requestText(fetchImpl, url) {
  const response = await fetchImpl(url, {
    headers: { accept: 'application/xml,text/xml' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`PubMed 请求失败（HTTP ${response.status}）。`);
  return response.text();
}

function searches(term, max = 5) {
  return `${BASE}/esearch.fcgi?db=pubmed&retmode=json&sort=relevance&retmax=${max}&tool=dsh_pdf_studio&term=${encodeURIComponent(term)}`;
}

function summaryUrl(ids) {
  return `${BASE}/esummary.fcgi?db=pubmed&retmode=json&tool=dsh_pdf_studio&id=${encodeURIComponent(ids.join(','))}`;
}

function fetchUrl(id) {
  return `${BASE}/efetch.fcgi?db=pubmed&retmode=xml&tool=dsh_pdf_studio&id=${encodeURIComponent(id)}`;
}

function summaryFromRecord(record, pmid) {
  const articleIds = Array.isArray(record?.articleids) ? record.articleids : [];
  const doiEntry = articleIds.find((item) => String(item?.idtype || '').toLowerCase() === 'doi');
  const fallbackDoi = String(record?.elocationid || '').match(/10\.\d{4,9}\/\S+/i)?.[0] || '';
  const summaryAuthors = Array.isArray(record?.authors)
    ? record.authors.map((item) => clean(item?.name || '', 160)).filter(Boolean)
    : [];
  return {
    pmid: String(pmid || ''),
    title: textOnly(record?.title || ''),
    authors: summaryAuthors.join('; '),
    journal: clean(record?.source || ''),
    publicationDate: clean(record?.pubdate || ''),
    doi: clean(doiEntry?.value || fallbackDoi),
    volume: clean(record?.volume || ''),
    issue: clean(record?.issue || ''),
    pages: clean(record?.pages || ''),
    abstract: '',
    url: pmid ? `https://pubmed.ncbi.nlm.nih.gov/${pmid}/` : '',
  };
}

function enrichFromXml(record, xml) {
  const article = String(xml || '').match(/<PubmedArticle\b[\s\S]*?<\/PubmedArticle>/i)?.[0] || '';
  if (!article) return record;
  const authorBlocks = [...article.matchAll(/<Author\b[^>]*>([\s\S]*?)<\/Author>/gi)];
  const authors = authorBlocks.map((match) => {
    const last = xmlValue(match[1], 'LastName');
    const first = xmlValue(match[1], 'ForeName') || xmlValue(match[1], 'Initials');
    return last ? (first ? `${first} ${last}` : last) : xmlValue(match[1], 'CollectiveName');
  }).filter(Boolean);
  const abstractParts = [...article.matchAll(/<AbstractText\b[^>]*>([\s\S]*?)<\/AbstractText>/gi)]
    .map((match) => textOnly(match[1]))
    .filter(Boolean);
  return {
    ...record,
    authors: authors.length ? authors.join('; ').slice(0, 600) : record.authors,
    abstract: abstractParts.join('\n\n').slice(0, 32_000) || record.abstract,
  };
}

/**
 * Find the most likely PubMed record for a document. DOI and PMID are trusted
 * exact identifiers; a title search requires a close title match so a weak
 * search result never silently overwrites unrelated metadata.
 */
export async function lookupPubMedMetadata({ doi = '', pmid = '', title = '' } = {}, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (!fetchImpl) throw new Error('当前环境不支持联网检索。');
  let chosenId = clean(pmid, 20).match(/^\d{4,10}$/)?.[0] || '';
  let selectedRecord = null;
  let knownFromSummary = false;

  if (!chosenId) {
    let term = '';
    let viaDoi = false;
    if (clean(doi, 200)) {
      term = `${clean(doi, 200)}[DOI]`;
      viaDoi = true;
    } else if (clean(title, 300)) {
      term = `${clean(title, 280).replace(/[\[\]"]/g, ' ')}[Title]`;
    } else {
      return null;
    }
    const result = await requestJson(fetchImpl, searches(term));
    const ids = (result?.esearchresult?.idlist || []).map(String).filter((id) => /^\d+$/.test(id));
    if (!ids.length) return null;
    if (viaDoi) {
      chosenId = ids[0];
    } else {
      const summaries = await requestJson(fetchImpl, summaryUrl(ids.slice(0, 5)));
      let best = null;
      for (const id of ids.slice(0, 5)) {
        const record = summaries?.result?.[id];
        if (!record) continue;
        const score = titleSimilarity(title, record.title || '');
        if (!best || score > best.score) best = { id, record, score };
      }
      if (!best || best.score < 0.76) return null;
      chosenId = best.id;
      selectedRecord = best.record;
      knownFromSummary = true;
    }
  }

  if (!chosenId) return null;
  let record = selectedRecord;
  if (!record) {
    const summaries = await requestJson(fetchImpl, summaryUrl([chosenId]));
    record = summaries?.result?.[chosenId];
    if (!record) return null;
  } else if (!knownFromSummary) {
    // no-op: selected through a summary already
  }
  let result = summaryFromRecord(record, chosenId);
  try {
    const xml = await requestText(fetchImpl, fetchUrl(chosenId));
    result = enrichFromXml(result, xml);
  } catch {
    // The abstract is optional; core citation metadata from esummary is enough.
  }
  return result;
}

