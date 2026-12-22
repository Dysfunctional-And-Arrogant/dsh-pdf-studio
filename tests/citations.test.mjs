import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseCitationText, normalizeDoi } from '../src/citation.js';
import { lookupPubMedMetadata, titleSimilarity } from '../src/pubmed.js';
import {
  closeLibrary,
  createLibrary,
  enrichDocument,
  importCitations,
  listDocuments,
  readDocumentFile,
} from '../library.js';

const RIS = `TY  - JOUR
TI  - Engineered AAVs for non-invasive gene delivery to
      the rodent and primate nervous systems
AU  - Chen, Xinhong
AU  - Kumar, Sripriya Ravindra
JO  - Neuron
PY  - 2022
DO  - 10.1016/j.neuron.2022.05.003
VL  - 110
IS  - 22
SP  - 2242
EP  - 2257
AB  - First abstract line.
      Second abstract line.
UR  - https://pubmed.ncbi.nlm.nih.gov/35643078/
ER  -
`;

const NBIB = `PMID- 35643078
TI  - Engineered AAVs for non-invasive gene delivery.
AU  - Chen X
AU  - Kumar SR
TA  - Neuron
DP  - 2022 Jul 20
LID - 10.1016/j.neuron.2022.05.003 [doi]
AB  - A first line
      continued on the next line.

PMID- 12345678
TI  - A second citation without a DOI.
AU  - Solo A
TA  - Journal of Tests
DP  - 2025
`;

const PUBMED_XML = `<PubmedArticleSet><PubmedArticle>
  <MedlineCitation><PMID>35643078</PMID><Article>
    <Journal><JournalIssue><Volume>110</Volume><Issue>22</Issue>
      <PubDate><Year>2022</Year><Month>Jul</Month><Day>20</Day></PubDate>
    </JournalIssue><Title>Neuron</Title></Journal>
    <ArticleTitle>Engineered <i>AAVs</i> for &amp; delivery</ArticleTitle>
    <Abstract><AbstractText Label="BACKGROUND">First part.</AbstractText>
      <AbstractText>Second part.</AbstractText></Abstract>
    <AuthorList><Author><LastName>Chen</LastName><ForeName>Xinhong</ForeName></Author>
      <Author><LastName>Kumar</LastName><ForeName>Sripriya Ravindra</ForeName></Author></AuthorList>
    <ArticleIdList><ArticleId IdType="doi">10.1016/j.neuron.2022.05.003</ArticleId></ArticleIdList>
  </Article></MedlineCitation>
</PubmedArticle></PubmedArticleSet>`;

function fakeResponse(data, kind = 'json') {
  return {
    ok: true,
    status: 200,
    json: async () => data,
    text: async () => data,
  };
}

function pubmedFetch({ title = 'Engineered AAVs for non-invasive gene delivery to the rodent and primate nervous systems' } = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('/esearch.fcgi')) {
      return fakeResponse({ esearchresult: { idlist: ['35643078'] } });
    }
    if (url.includes('/esummary.fcgi')) {
      return fakeResponse({
        result: {
          '35643078': {
            title,
            authors: [{ name: 'Jane Doe' }, { name: 'John Smith' }],
            source: 'Neuron',
            pubdate: '2022 Jul 20',
            volume: '110',
            issue: '22',
            pages: '2242-57',
            articleids: [{ idtype: 'doi', value: '10.1016/j.neuron.2022.05.003' }],
          },
        },
      });
    }
    if (url.includes('/efetch.fcgi')) return fakeResponse(PUBMED_XML, 'text');
    throw new Error(`unexpected PubMed URL: ${url}`);
  };
  return { fetchImpl, calls };
}

test('citation parsers handle RIS, PubMed NBIB and PubMed XML', () => {
  const ris = parseCitationText(RIS, 'example.ris');
  assert.equal(ris.length, 1);
  assert.equal(ris[0].format, 'ris');
  assert.equal(ris[0].title, 'Engineered AAVs for non-invasive gene delivery to the rodent and primate nervous systems');
  assert.equal(ris[0].authors, 'Chen, Xinhong; Kumar, Sripriya Ravindra');
  assert.equal(ris[0].journal, 'Neuron');
  assert.equal(ris[0].publicationDate, '2022');
  assert.equal(ris[0].doi, '10.1016/j.neuron.2022.05.003');
  assert.equal(ris[0].pmid, '35643078');
  assert.equal(ris[0].pages, '2242-2257');
  assert.equal(ris[0].abstract, 'First abstract line. Second abstract line.');

  const nbib = parseCitationText(NBIB);
  assert.equal(nbib.length, 2);
  assert.equal(nbib[0].format, 'nbib');
  assert.equal(nbib[0].pmid, '35643078');
  assert.equal(nbib[0].doi, '10.1016/j.neuron.2022.05.003');
  assert.equal(nbib[0].authors, 'Chen X; Kumar SR');
  assert.match(nbib[0].abstract, /continued on the next line/);
  assert.equal(nbib[1].title, 'A second citation without a DOI.');
  assert.equal(nbib[1].doi, '');

  const xml = parseCitationText(PUBMED_XML);
  assert.equal(xml.length, 1);
  assert.equal(xml[0].format, 'xml');
  assert.equal(xml[0].title, 'Engineered AAVs for & delivery');
  assert.equal(xml[0].authors, 'Xinhong Chen; Sripriya Ravindra Kumar');
  assert.equal(xml[0].journal, 'Neuron');
  assert.equal(xml[0].publicationDate, '2022 Jul 20');
  assert.equal(xml[0].abstract, 'First part.\n\nSecond part.');

  assert.equal(normalizeDoi('https://doi.org/10.1016/j.neuron.2022.05.003.'), '10.1016/j.neuron.2022.05.003');
  assert.throws(() => parseCitationText('', 'empty.ris'), /引用文件是空的/);
  assert.throws(() => parseCitationText('not a reference file', 'unknown.txt'), /无法识别/);
});

test('PubMed lookup matches DOI or a close title and refuses an unrelated title hit', async () => {
  const byDoi = pubmedFetch();
  const found = await lookupPubMedMetadata(
    { doi: '10.1016/j.neuron.2022.05.003', title: 'ignored because DOI wins' },
    { fetchImpl: byDoi.fetchImpl },
  );
  assert.equal(found.pmid, '35643078');
  assert.equal(found.journal, 'Neuron');
  assert.equal(found.volume, '110');
  assert.match(found.authors, /Xinhong Chen/);
  assert.equal(found.abstract, 'First part.\n\nSecond part.');
  assert.ok(byDoi.calls.some((url) => url.includes('10.1016%2Fj.neuron.2022.05.003%5BDOI%5D')));

  const byTitle = pubmedFetch();
  const foundByTitle = await lookupPubMedMetadata(
    { title: 'Engineered AAVs for non-invasive gene delivery to the rodent and primate nervous systems' },
    { fetchImpl: byTitle.fetchImpl },
  );
  assert.equal(foundByTitle.pmid, '35643078');
  assert.ok(titleSimilarity(
    'Engineered AAVs for non-invasive gene delivery to the rodent and primate nervous systems',
    'Engineered AAVs for non-invasive gene delivery to the rodent and primate nervous systems.',
  ) > 0.99);

  const unrelated = pubmedFetch({ title: 'A totally unrelated paper about something else' });
  assert.equal(
    await lookupPubMedMetadata({ title: 'Engineered AAVs for non-invasive gene delivery to rodents' }, { fetchImpl: unrelated.fetchImpl }),
    null,
  );
  const noMatch = pubmedFetch();
  assert.equal(await lookupPubMedMetadata({ title: '' }, { fetchImpl: noMatch.fetchImpl }), null);
});

test('citation-only library records are searchable, deduplicated and enriched without inventing a PDF', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-pdf-citation-test-'));
  let library;
  try {
    library = await createLibrary(root, '引用测试');
    const imported = importCitations(library.id, { text: RIS, fileName: 'export.ris' });
    assert.equal(imported.inserted, 1);
    assert.equal(imported.duplicates, 0);
    const doc = imported.documents[0];
    assert.equal(doc.hasPdf, false);
    assert.equal(doc.source, 'citation');
    assert.equal(doc.hasSummary, false);
    assert.equal(doc.doi, '10.1016/j.neuron.2022.05.003');
    assert.equal(doc.pmid, '35643078');

    const duplicate = importCitations(library.id, { text: RIS, fileName: 'again.ris' });
    assert.equal(duplicate.inserted, 0);
    assert.equal(duplicate.duplicates, 1);
    assert.equal(duplicate.documents[0].id, doc.id);
    assert.equal(listDocuments(library.id).length, 1);
    assert.equal(listDocuments(library.id, { q: 'Neuron 35643078' }).length, 1);
    assert.equal(listDocuments(library.id, { q: 'Sripriya' }).length, 1);
    assert.equal(listDocuments(library.id, { q: 'unrelated' }).length, 0);
    assert.equal(fs.existsSync(path.join(library.path, 'pdfs', doc.fileName)), false);
    await assert.rejects(readDocumentFile(library.id, doc.id), /还没有关联 PDF/);

    const fake = pubmedFetch();
    const enriched = await enrichDocument(library.id, doc.id, { fetchImpl: fake.fetchImpl });
    assert.equal(enriched.matched, true);
    assert.equal(enriched.document.id, doc.id);
    assert.equal(enriched.document.hasPdf, false);
    assert.equal(enriched.document.authors, doc.authors);
    assert.equal(enriched.document.journal, 'Neuron');
    assert.equal(enriched.document.abstract, 'First abstract line. Second abstract line.');
    assert.ok(enriched.document.metadataCheckedAt);

    const thin = importCitations(library.id, {
      text: 'TY  - JOUR\nTI  - A thin PubMed record\nDO  - 10.1000/thin-paper\nER  -\n',
      fileName: 'thin.ris',
    }).documents[0];
    assert.equal(thin.authors, '');
    assert.equal(thin.journal, '');
    const filled = await enrichDocument(library.id, thin.id, { fetchImpl: pubmedFetch().fetchImpl });
    assert.equal(filled.matched, true);
    assert.equal(filled.document.authors, 'Xinhong Chen; Sripriya Ravindra Kumar');
    assert.equal(filled.document.journal, 'Neuron');
    assert.equal(filled.document.publicationDate, '2022 Jul 20');
    assert.equal(filled.document.volume, '110');
    assert.equal(filled.document.issue, '22');
    assert.equal(filled.document.pages, '2242-57');
    assert.equal(filled.document.abstract, 'First part.\n\nSecond part.');
    assert.equal(filled.document.hasPdf, false);
  } finally {
    if (library) await closeLibrary(library.id);
    await fsp.rm(root, { recursive: true, force: true });
  }
});
