// Bibliographic records imported from PubMed, RIS and other reference files.
// The parser is deliberately pure: it turns exported text into plain metadata
// so a citation can live in a knowledge library before any PDF exists.

const MAX_TITLE = 300;
const MAX_AUTHORS = 600;
const MAX_SHORT = 80;
const MAX_ABSTRACT = 32_000;

function oneLine(value, max) {
  return String(value ?? '').replace(/\0/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function multiline(value, max) {
  return String(value ?? '').replace(/\0/g, '').replace(/\r\n?/g, '\n').trim().slice(0, max);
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

function htmlToText(value) {
  return decodeEntities(String(value ?? '')
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/\s*p\s*>/gi, '\n\n')
    .replace(/<[^>]+>/g, ''))
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function normalizeDoi(value) {
  const match = String(value ?? '').match(/10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+/i);
  if (!match) return '';
  return match[0].replace(/[.,;:)\]}]+$/g, '').slice(0, 200);
}

export function normalizePmid(value) {
  const match = String(value ?? '').match(/\b(\d{4,10})\b/);
  return match ? match[1] : '';
}

export function extractDoi(...values) {
  for (const value of values) {
    const doi = normalizeDoi(value);
    if (doi) return doi;
  }
  return '';
}

function normalizeAuthors(values, max = MAX_AUTHORS) {
  const seen = new Set();
  const out = [];
  for (const raw of values) {
    const cleaned = oneLine(decodeEntities(htmlToText(raw)).replace(/\s*,\s*$/, ''), 160);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.join('; ').length >= max) break;
  }
  return out.join('; ').slice(0, max);
}

function finishRecord(fields, format) {
  const pmid = normalizePmid(fields.pmid);
  const doi = normalizeDoi(fields.doi);
  const url = oneLine(fields.url, 500)
    || (pmid ? `https://pubmed.ncbi.nlm.nih.gov/${pmid}/` : (doi ? `https://doi.org/${doi}` : ''));
  return {
    title: oneLine(htmlToText(fields.title), MAX_TITLE),
    authors: normalizeAuthors(fields.authors || []),
    journal: oneLine(fields.journal, MAX_SHORT),
    publicationDate: oneLine(fields.publicationDate, MAX_SHORT),
    doi,
    pmid,
    volume: oneLine(fields.volume, 32),
    issue: oneLine(fields.issue, 32),
    pages: oneLine(fields.pages, 64),
    abstract: multiline(htmlToText(fields.abstract), MAX_ABSTRACT),
    url,
    format,
  };
}

function parseRis(text) {
  const records = [];
  let current = null;
  let lastKey = '';
  const commit = () => {
    if (!current) return;
    const value = (key) => (current?.values.get(key) || []).join('\n');
    const first = (...keys) => {
      for (const key of keys) {
        const val = current.values.get(key)?.find((item) => oneLine(item));
        if (val) return val;
      }
      return '';
    };
    const sp = oneLine(first('SP'), 32);
    const ep = oneLine(first('EP'), 32);
    const pmid = first('PMID') || (/%2Fpubmed|pubmed\.ncbi\.nlm\.nih\.gov/i.test(first('UR'))
      ? (first('UR').match(/(\d{4,10})\/?$/)?.[1] || '') : (first('AN').match(/^\d{4,10}$/) ? first('AN') : ''));
    records.push(finishRecord({
      title: first('TI', 'T1'),
      authors: [...(current.values.get('AU') || []), ...(current.values.get('A1') || [])],
      journal: first('JF', 'JO', 'T2', 'JA'),
      publicationDate: first('DA', 'PY', 'Y1'),
      doi: first('DO'),
      pmid,
      volume: first('VL'),
      issue: first('IS'),
      pages: sp ? (ep ? `${sp}-${ep}` : sp) : '',
      abstract: value('AB'),
      url: first('UR'),
    }, 'ris'));
  };
  for (const line of text.split('\n')) {
    const match = line.match(/^([A-Z0-9]{2})\s{0,2}-\s?(.*)$/);
    if (match) {
      const key = match[1];
      const value = match[2] || '';
      if (key === 'TY') {
        if (current) commit();
        current = { values: new Map() };
        lastKey = '';
      } else if (key === 'ER') {
        commit();
        current = null;
        lastKey = '';
      } else if (current) {
        if (!current.values.has(key)) current.values.set(key, []);
        current.values.get(key).push(value);
        lastKey = key;
      }
    } else if (current && line.trim() && lastKey) {
      const list = current.values.get(lastKey);
      list[list.length - 1] = `${list[list.length - 1]} ${line.trim()}`;
    }
  }
  if (current) commit();
  return records;
}

function parseNbib(text) {
  const records = [];
  let values = new Map();
  let lastKey = '';
  const commit = () => {
    if (![...values.values()].some((items) => items.some((item) => item.trim()))) {
      values = new Map();
      lastKey = '';
      return;
    }
    const get = (...keys) => {
      for (const key of keys) {
        const found = values.get(key)?.find((item) => oneLine(item));
        if (found) return found;
      }
      return '';
    };
    const all = (...keys) => keys.flatMap((key) => values.get(key) || []);
    const ids = all('LID', 'AID');
    const doi = ids.find((item) => /\[doi\]/i.test(item)) || ids.find((item) => /^10\.\d/.test(item)) || get('DO');
    records.push(finishRecord({
      title: get('TI', 'BTI'),
      authors: values.get('FAU')?.length ? values.get('FAU') : (values.get('AU') || []),
      journal: get('TA', 'JT', 'JO'),
      publicationDate: get('DP', 'DA'),
      doi,
      pmid: get('PMID'),
      volume: get('VI'),
      issue: get('IP'),
      pages: get('PG'),
      abstract: (values.get('AB') || []).join('\n'),
      url: get('UR'),
    }, 'nbib'));
    values = new Map();
    lastKey = '';
  };
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/\s+$/, '');
    if (!line) {
      commit();
      continue;
    }
    const match = line.match(/^([A-Z]{2,4})\s{0,2}-\s?(.*)$/);
    if (match) {
      const key = match[1];
      if (key === 'PMID' && values.size && values.has('PMID')) commit();
      if (!values.has(key)) values.set(key, []);
      values.get(key).push(match[2] || '');
      lastKey = key;
    } else if (line.startsWith(' ') && lastKey) {
      const list = values.get(lastKey);
      if (list) list[list.length - 1] = `${list[list.length - 1]} ${line.trim()}`;
    }
  }
  commit();
  return records;
}

function stripTags(value) {
  return decodeEntities(String(value ?? '').replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
}

function xmlTag(block, tag) {
  const match = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i'));
  return match ? stripTags(match[1]) : '';
}

function parsePubMedXml(text) {
  const articles = text.match(/<PubmedArticle\b[\s\S]*?<\/PubmedArticle>/gi) || [];
  return articles.map((article) => {
    const citation = article.match(/<MedlineCitation\b[\s\S]*?<\/MedlineCitation>/i)?.[0] || article;
    const articleNode = citation.match(/<Article\b[\s\S]*?<\/Article>/i)?.[0] || citation;
    const authorsBlock = articleNode.match(/<AuthorList\b[\s\S]*?<\/AuthorList>/i)?.[0] || '';
    const authors = [...authorsBlock.matchAll(/<Author\b[^>]*>([\s\S]*?)<\/Author>/gi)].map((match) => {
      const lastName = xmlTag(match[1], 'LastName');
      const foreName = xmlTag(match[1], 'ForeName') || xmlTag(match[1], 'Initials');
      return lastName ? (foreName ? `${foreName} ${lastName}` : lastName) : xmlTag(match[1], 'CollectiveName');
    });
    const abstractBlock = articleNode.match(/<Abstract\b[^>]*>([\s\S]*?)<\/Abstract>/i)?.[1] || '';
    const abstract = [...abstractBlock.matchAll(/<AbstractText\b[^>]*>([\s\S]*?)<\/AbstractText>/gi)]
      .map((match) => stripTags(match[1])).filter(Boolean).join('\n\n');
    const journalNode = articleNode.match(/<Journal\b[^>]*>([\s\S]*?)<\/Journal>/i)?.[1] || '';
    const pubDate = journalNode.match(/<JournalIssue\b[^>]*>[\s\S]*?<PubDate\b[^>]*>([\s\S]*?)<\/PubDate>/i)?.[1] || '';
    const date = [xmlTag(pubDate, 'Year'), xmlTag(pubDate, 'Month'), xmlTag(pubDate, 'Day')].filter(Boolean).join(' ');
    const doi = [...article.matchAll(/<ArticleId\b[^>]*IdType="doi"[^>]*>([\s\S]*?)<\/ArticleId>/gi)]
      .map((match) => stripTags(match[1]))[0] || '';
    const elocation = [...article.matchAll(/<ELocationID\b[^>]*EIdType="doi"[^>]*>([\s\S]*?)<\/ELocationID>/gi)]
      .map((match) => stripTags(match[1]))[0] || '';
    return finishRecord({
      title: xmlTag(articleNode, 'ArticleTitle'),
      authors,
      journal: xmlTag(journalNode, 'Title') || xmlTag(journalNode, 'ISOAbbreviation')
        || xmlTag(citation, 'MedlineTA'),
      publicationDate: date,
      doi: doi || elocation,
      pmid: xmlTag(citation, 'PMID'),
      volume: xmlTag(journalNode, 'Volume'),
      issue: xmlTag(journalNode, 'Issue'),
      pages: xmlTag(articleNode, 'MedlinePgn'),
      abstract,
      url: '',
    }, 'xml');
  });
}

export function parseCitationText(rawText, fileName = '') {
  const text = String(rawText ?? '').replace(/^\ufeff/, '').replace(/\r\n?/g, '\n');
  if (!text.trim()) throw new Error('引用文件是空的。');
  let records = [];
  if (/<PubmedArticleSet\b|<PubmedArticle\b/i.test(text)) {
    records = parsePubMedXml(text);
  } else if (/(^|\n)TY\s{0,2}-\s?/i.test(text)) {
    records = parseRis(text);
  } else if (/(^|\n)PMID\s{0,2}-\s?\d+/.test(text) || /(^|\n)TI\s{0,2}-\s?/.test(text)) {
    records = parseNbib(text);
  } else {
    const ext = String(fileName || '').toLowerCase();
    if (ext.endsWith('.ris')) records = parseRis(text);
    else throw new Error('无法识别引用文件格式。支持 RIS、PubMed MEDLINENBIB 文本和 PubMed XML。');
  }
  const cleaned = records.filter((record) => record.title || record.doi || record.pmid);
  if (!cleaned.length) throw new Error('这个引用文件里没有找到可导入的文献记录。');
  if (cleaned.length > 500) throw new Error('单次最多导入 500 条引用记录。');
  return cleaned;
}
