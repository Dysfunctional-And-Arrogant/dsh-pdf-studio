import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRagCitationUrl, citationSourceStorageKey, parseRagCitationUrl,
  readCitationSourceHistory, splitRagCitationText,
} from '../src/rag-citation-links.js';

test('RAG citation URLs round-trip the library document and PDF page', () => {
  const source = { documentId: 'doc 1/中文', id: 'S5', pageStart: 2, title: '题名' };
  const href = buildRagCitationUrl(source);
  assert.match(href, /^dsh-pdf-studio:\/\/source\?/);
  assert.equal(href.includes('doc 1'), false, 'the document id must be URL encoded');
  assert.equal(href.includes('题名'), false, 'the URL carries only the route destination');
  assert.deepEqual(parseRagCitationUrl(href), {
    documentId: 'doc 1/中文', pageStart: 2, id: 'S5',
  });
  assert.deepEqual(parseRagCitationUrl(buildRagCitationUrl({ documentId: 'doc1', id: 'S1', pageStart: 0 })), {
    documentId: 'doc1', pageStart: null, id: 'S1',
  });
  assert.equal(buildRagCitationUrl({ documentId: '' }), '');
  assert.equal(parseRagCitationUrl('https://github.com/'), null);
  assert.equal(parseRagCitationUrl('dsh-pdf-studio://other?doc=doc1&page=2'), null);
  assert.equal(parseRagCitationUrl('dsh-pdf-studio://source?page=2'), null);
  assert.equal(parseRagCitationUrl('not a URL'), null);
});

test('plain-text S# citations become links without losing or inventing source text', () => {
  const sources = [{ id: 'S1' }, { id: 'S2' }];
  const text = '结论 [S1, 第 2 页] 与 [S2]；没有检索到的 [S9] 保持原样。';
  const parts = splitRagCitationText(text, sources);
  assert.equal(parts.map((part) => part.text).join(''), text);
  assert.deepEqual(parts.filter((part) => part.source).map((part) => [part.text, part.source.id]), [
    ['[S1, 第 2 页]', 'S1'],
    ['[S2]', 'S2'],
  ]);

  const multi = splitRagCitationText('并列 [S1、S2] 与 【S2, 第 3 页】。', sources);
  assert.equal(multi.map((part) => part.text).join(''), '并列 [S1、S2] 与 【S2, 第 3 页】。');
  assert.deepEqual(multi.filter((part) => part.source).map((part) => [part.text, part.source.id]), [
    ['S1', 'S1'], ['S2', 'S2'], ['【S2, 第 3 页】', 'S2'],
  ]);
  assert.equal(splitRagCitationText('没有来源标签', sources), null);
  assert.equal(splitRagCitationText('只有未检索到的 [S9]', sources), null);
  assert.equal(splitRagCitationText('', sources), null);
});

test('one document reuses one S number while each page citation selects its own source', () => {
  const sources = [
    { id: 'S5', documentId: 'doc-a', page: '第 1 页', pageStart: 1, pageEnd: 1 },
    { id: 'S5', documentId: 'doc-a', page: '第 3 页', pageStart: 3, pageEnd: 3 },
    { id: 'S6', documentId: 'doc-b', page: '第 2 页', pageStart: 2, pageEnd: 2 },
  ];
  const text = '先看 [S5, 第 3 页]，再看 [S5, 第 1 页]，旧式 [S5]，另有 [S6, 第 2 页]。';
  const parts = splitRagCitationText(text, sources);
  assert.equal(parts.map((part) => part.text).join(''), text);
  assert.deepEqual(parts.filter((part) => part.source).map((part) => [
    part.text, part.source.id, part.source.pageStart,
  ]), [
    ['[S5, 第 3 页]', 'S5', 3],
    ['[S5, 第 1 页]', 'S5', 1],
    ['[S5]', 'S5', 1],
    ['[S6, 第 2 页]', 'S6', 2],
  ]);
  const ranged = splitRagCitationText('[S5, 第 3–4 页]', sources);
  assert.equal(ranged.find((part) => part.source)?.source.pageStart, 3,
    'a ranged page citation should select the overlapping same-document source');
});

test('citation companion history is compact and tolerant of damaged localStorage', () => {
  const values = new Map();
  const storage = {
    getItem: (key) => values.get(key) || null,
    setItem: (key, value) => { values.set(key, value); },
  };
  const key = citationSourceStorageKey('session-1');
  values.set(key, JSON.stringify({
    '2': [{
      id: 'S1', documentId: 'doc1', title: 'title', page: '第 2 页',
      pageStart: 2, pageEnd: 2, section: '结果', text: 'private full text should be dropped',
    }],
    '3': [{ id: 'S2' }],
    bad: [{ id: 'S1', documentId: 'doc1' }],
    '4': 'not an array',
  }));
  const history = readCitationSourceHistory(storage, 'session-1');
  assert.deepEqual(Object.keys(history), ['2', '3']);
  assert.deepEqual(history['2'], [{
    id: 'S1', documentId: 'doc1', title: 'title', page: '第 2 页',
    pageStart: 2, pageEnd: 2, section: '结果',
  }]);
  assert.deepEqual(history['3'], [], 'a source without a documentId must be discarded');
  assert.deepEqual(readCitationSourceHistory(storage, 'another-session'), {});
  values.set(citationSourceStorageKey('broken'), '{oops');
  assert.deepEqual(readCitationSourceHistory(storage, 'broken'), {});
  assert.deepEqual(readCitationSourceHistory(storage, ''), {});
  assert.deepEqual(readCitationSourceHistory(null, 'session-1'), {});
});
