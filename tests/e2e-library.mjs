// Exercises the local knowledge-base flow end to end: create a library,
// import and pin a summary, edit metadata and tags, search/filter, close and
// reopen the persistent library, then verify the disposable direct-open flow.
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDFDocument } from 'pdf-lib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const artifacts = path.join(__dirname, 'artifacts');
await fsp.mkdir(artifacts, { recursive: true });
const base = process.env.PDF_STUDIO_TEST_URL || 'http://127.0.0.1:7391';
const demoPath = path.join(__dirname, 'demo.pdf');
const testRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-pdf-library-e2e-'));
const libraryDir = path.join(testRoot, '神经免疫文献');
const citationPath = path.join(testRoot, 'pubmed-export.ris');
const markdownPath = path.join(testRoot, '阅读笔记.md');
const citationPdfPath = path.join(testRoot, 'neuroimmune-crosstalk-fulltext.pdf');
{
  const citationPdf = await PDFDocument.load(await fsp.readFile(demoPath));
  citationPdf.setTitle('Neuroimmune crosstalk in inflammatory pain');
  citationPdf.setSubject('Full text attached to an imported PubMed citation');
  await fsp.writeFile(citationPdfPath, await citationPdf.save());
}
await fsp.writeFile(citationPath, `TY  - JOUR
TI  - Neuroimmune crosstalk in inflammatory pain
AU  - Chen, Xinhong
AU  - Gradinaru, Viviana
JO  - Neuron
PY  - 2024
DO  - 10.1016/j.neuron.2024.01.001
VL  - 112
IS  - 2
SP  - 100
EP  - 110
UR  - https://pubmed.ncbi.nlm.nih.gov/12345678/
ER  -
`);
await fsp.writeFile(markdownPath, '# 阅读笔记\n\n**神经免疫**的重点记录。\n\n- 第一条\n- 第二条\n');

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function waitUntil(predicate, timeout = 5000, label = 'condition') {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const pdfjsWorkers = () => page.workers().filter((worker) => /pdf\.worker/i.test(worker.url()));

const browser = await chromium.launch({
  executablePath: process.env.PDF_STUDIO_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  headless: true,
  args: ['--no-sandbox'],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const errors = [];
page.on('pageerror', (error) => errors.push(String(error?.stack || error)));
page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });

let summaryPosts = 0;
let temporaryLibraryPath = '';
let enrichMode = 'empty';
let enrichRequests = 0;
let libraryFileRequests = 0;
page.on('request', (request) => {
  if (request.method() === 'POST' && request.url().includes('/api/pdf-studio/libraries/summary')) {
    summaryPosts += 1;
  }
  if (request.url().includes('/api/pdf-studio/libraries/file?')) libraryFileRequests += 1;
});
page.on('response', async (response) => {
  if (response.url().includes('/libraries/import-citations')) {
    console.log('  citation import response:', response.status(), await response.text().catch(() => ''));
  }
});
await page.route('**/api/pdf-studio/libraries/enrich', async (route) => {
  enrichRequests += 1;
  await route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, matched: enrichMode === 'matched', document: { id: 'stub-document' } }),
  });
});
page.on('response', (response) => {
  if (response.request().method() === 'POST' && response.url().includes('/api/pdf-studio/libraries/temporary')) {
    response.json().then((body) => {
      if (body?.library?.path) temporaryLibraryPath = body.library.path;
    }).catch(() => {});
  }
});

async function closeLibraryFromWorkspace() {
  await page.waitForSelector('.pdfs-kb');
  await page.locator('.pdfs-kb-toolbar button', { hasText: '关闭知识库' }).click();
  await page.waitForSelector('.pdfs-kb-home');
}

try {
  await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.pdfs-kb-home');
  assert(await page.locator('.pdfs-kb-home button', { hasText: '新建知识库' }).count() === 1,
    'the landing page should offer creating a knowledge base');
  assert(await page.locator('.pdfs-kb-home button', { hasText: '打开知识库' }).count() === 1,
    'the landing page should offer opening a knowledge base');
  assert(await page.locator('.pdfs-kb-home button', { hasText: '直接打开 PDF' }).count() === 1,
    'the landing page should keep direct PDF opening');

  // Create a real, persistent library through the folder dialog.
  await page.locator('.pdfs-kb-home button', { hasText: '新建知识库' }).click();
  await page.waitForSelector('.pdfs-kb-folder-dialog');
  const dialog = page.locator('.pdfs-kb-folder-dialog');
  await page.waitForFunction(() => {
    const root = document.querySelector('.pdfs-kb-folder-dialog');
    return root?.querySelector('.pdfs-kb-path-status') && !root.querySelector('.pdfs-spinner');
  });
  await dialog.locator('input[aria-label="文件夹路径"]').fill(testRoot);
  await page.waitForFunction((parent) => (
    document.querySelector('.pdfs-kb-folder-dialog .pdfs-kb-path-input')?.value === parent
  ), testRoot);
  await dialog.locator('button', { hasText: '前往' }).click();
  await page.waitForFunction((parent) => {
    const root = document.querySelector('.pdfs-kb-folder-dialog');
    return root
      && root.querySelector('.pdfs-kb-path-input')?.value === parent
      && root.querySelector('.pdfs-kb-path-status')
      && !root.querySelector('.pdfs-spinner');
  }, testRoot);
  await dialog.locator('input[placeholder="例如：神经免疫文献"]').fill('神经免疫文献');
  await dialog.locator('button', { hasText: '在这里新建' }).click();
  await page.waitForSelector('.pdfs-kb');
  await page.waitForSelector('.pdfs-kb-empty');
  assert(fs.existsSync(path.join(libraryDir, 'library.sqlite')), 'creating a library should create library.sqlite');
  assert((await page.locator('.pdfs-kb-kind').innerText()).includes('本地知识库'),
    'a created library should be persistent');

  const demoChooserPromise = page.waitForEvent('filechooser');
  await page.locator('.pdfs-kb-toolbar button', { hasText: '导入文件' }).click();
  const demoChooser = await demoChooserPromise;
  await demoChooser.setFiles(demoPath);
  await page.waitForSelector('.pdfs-kb-card', { timeout: 15000 });
  assert(await page.locator('.pdfs-sheet').count() === 0,
    'importing into a knowledge base should not open an editor tab');
  await page.waitForSelector('.pdfs-kb-summary-badge.is-ready', { timeout: 60000 });
  assert(summaryPosts === 1, `importing a PDF should generate one background summary, got ${summaryPosts}`);
  await waitUntil(() => pdfjsWorkers().length === 0, 10000,
    'background summary to release its PDF.js worker');
  assert(pdfjsWorkers().length === 0, 'automatic summary generation should release its PDF.js worker');
  assert(await page.locator('.pdfs-kb-card').count() === 1, 'the imported document should appear in the library');
  assert((await page.locator('.pdfs-kb-card').innerText()).includes('已有文章总结'),
    'the background-generated summary should be marked on the card');

  // Edit metadata and add a tag.
  await page.locator('.pdfs-kb-card-title').click();
  await page.waitForSelector('.pdfs-kb-detail');
  await page.locator('.pdfs-kb-detail button', { hasText: '编辑信息' }).click();
  await page.waitForSelector('.pdfs-kb-meta-dialog');
  const meta = page.locator('.pdfs-kb-meta-dialog-shell');
  await meta.locator('input[placeholder="例如：Engineered AAVs for…"]').fill('神经免疫文献');
  await meta.locator('input[placeholder="例如：Xinhong Chen, Viviana Gradinaru"]').fill('Xinhong Chen, Viviana Gradinaru');
  await meta.locator('input[placeholder^="输入标签后添加"]').fill('神经免疫');
  await meta.locator('button', { hasText: '添加标签' }).click();
  await page.waitForSelector('.pdfs-kb-edit-tag');
  assert((await meta.locator('.pdfs-kb-edit-tag').innerText()).includes('神经免疫'), 'the tag should be added');
  await meta.locator('button', { hasText: '保存并关闭' }).click();
  await page.waitForSelector('.pdfs-kb-meta-dialog', { state: 'detached' });
  await page.locator('.pdfs-kb-detail-close').click();
  await page.waitForSelector('.pdfs-kb-detail', { state: 'detached' });
  await page.waitForFunction(() => {
    const title = document.querySelector('.pdfs-kb-card-title')?.textContent?.trim();
    const authors = document.querySelector('.pdfs-kb-card-authors')?.textContent || '';
    return title === '神经免疫文献' && authors.includes('Xinhong Chen');
  });
  await page.waitForSelector('.pdfs-kb-card-tag');
  assert((await page.locator('.pdfs-kb-card-tag').innerText()) === '神经免疫', 'the tag should be shown on the card');
  await page.screenshot({ path: path.join(artifacts, 'kb-workspace.png') });

  // Search title/authors/tag text, show the empty state, then use a tag chip.
  const search = page.locator('input[aria-label="检索知识库"]');
  await search.fill('神经免疫');
  await page.waitForFunction(() => document.querySelector('.pdfs-kb-results-head h2')?.textContent === '检索结果');
  await page.waitForSelector('.pdfs-kb-card');
  assert(await page.locator('.pdfs-kb-card').count() === 1, 'search should find the tagged library document');
  await search.fill('不存在的关键词xyz');
  await page.waitForSelector('.pdfs-kb-empty h3');
  assert((await page.locator('.pdfs-kb-empty h3').innerText()).includes('没有符合条件'), 'no-results state should be explicit');
  await page.locator('button[aria-label="清空检索"]').click();
  await page.waitForSelector('.pdfs-kb-card');
  await page.locator('.pdfs-kb-filter-chip', { hasText: '神经免疫' }).click();
  await page.waitForFunction(() => document.querySelector('.pdfs-kb-results-head p')?.textContent.includes('标签「神经免疫」'));
  await page.waitForSelector('.pdfs-kb-card');
  assert(await page.locator('.pdfs-kb-card').count() === 1, 'tag filtering should keep the matching document');
  await page.locator('.pdfs-kb-filter-chip', { hasText: '全部' }).click();

  // Reopening must show the pinned text and must not call the model again.
  const pinnedText = await (async () => {
    await page.locator('.pdfs-kb-card-title').click();
    await page.waitForSelector('.pdfs-kb-detail');
    await page.waitForSelector('.pdfs-kb-detail-summary-text', { timeout: 15000 });
    const detailText = await page.locator('.pdfs-kb-detail').innerText();
    assert(detailText.includes('神经免疫文献') && detailText.includes('Xinhong Chen'),
      'clicking a card should show its author and title information before opening the PDF');
    assert(detailText.includes('期刊') && detailText.includes('DOI'),
      'the detail pane should show the bibliographic information block');
    const summaryStyle = await page.locator('.pdfs-kb-detail-summary-text').evaluate((root) => {
      const ensure = (selector) => {
        const el = root.querySelector(selector);
        if (!el) throw new Error(`missing styled summary span: ${selector}`);
        const style = getComputedStyle(el);
        return { color: style.color, fontWeight: style.fontWeight, fontStyle: style.fontStyle };
      };
      return { title: ensure('.pdfs-summary-title'), authors: ensure('.pdfs-summary-authors'), key: ensure('.pdfs-summary-key') };
    });
    assert(summaryStyle.title.color === 'rgb(21, 89, 181)' && summaryStyle.title.fontWeight === '700'
      && summaryStyle.title.fontStyle === 'normal', 'the summary title should be bold blue without italics');
    assert(summaryStyle.key.color === 'rgb(192, 38, 45)' && summaryStyle.key.fontWeight === '700',
      'summary key points should be bold red');
    assert(summaryStyle.authors.color === 'rgb(17, 17, 17)' && summaryStyle.authors.fontWeight === '700'
      && summaryStyle.authors.fontStyle === 'normal', 'summary authors should be bold black without italics');
    const detailLayout = await page.locator('.pdfs-kb-detail').evaluate((root) => {
      const rect = (selector) => root.querySelector(selector)?.getBoundingClientRect();
      return {
        open: rect('.pdfs-kb-detail-open')?.height || 0,
        tagsTop: rect('.pdfs-kb-detail-tags')?.top || 0,
        openBottom: rect('.pdfs-kb-detail-open')?.bottom || 0,
        toolbarTop: rect('.pdfs-kb-detail-toolbar')?.top || 0,
      };
    });
    assert(detailLayout.open >= 42, 'the open-PDF button should be taller');
    assert(detailLayout.tagsTop >= detailLayout.openBottom - 1 && detailLayout.tagsTop < detailLayout.toolbarTop,
      'tags should sit on the row below open PDF and above the metadata/editing buttons');
    await page.screenshot({ path: path.join(artifacts, 'kb-detail.png') });
    return page.locator('.pdfs-kb-detail-summary-text').innerText();
  })();
  assert(pinnedText.includes('PDF 工作室示例文档'), 'the pinned summary should be displayed on reopen');
  await page.waitForTimeout(300);
  assert(summaryPosts === 1, `reopening a pinned summary should not generate again, got ${summaryPosts}`);
  await page.locator('.pdfs-kb-detail-open').click();
  await page.waitForSelector('.pdfs-sheet', { timeout: 15000 });
  await page.waitForSelector('.pdfs-props .pdfs-summary-text', { timeout: 15000 });
  await page.waitForTimeout(300);
  assert(summaryPosts === 1, `opening the actual PDF from its detail must keep using the pinned summary, got ${summaryPosts}`);
  await waitUntil(() => pdfjsWorkers().length === 1, 10000,
    'opened PDF to have one PDF.js worker');
  assert(await page.locator('.pdfs-props-return').count() === 1,
    'the editor should show a return-to-library control in the properties header');
  assert((await page.locator('.pdfs-props-return').innerText()).trim() === '<<<',
    'the return control should reuse the three left chevrons');
  await page.locator('.pdfs-page-canvas').first().evaluate((node) => { window.__pdfReturnCanvas = node; });
  const fileRequestsAtEditor = libraryFileRequests;
  await page.locator('.pdfs-props-return').click();
  await page.waitForFunction(() => {
    const librarySlot = document.querySelector('.pdfs-kb')?.closest('.pdfs-view-slot');
    const editorSlot = document.querySelector('.pdfs-app')?.closest('.pdfs-view-slot');
    return Boolean(librarySlot && !librarySlot.hidden && editorSlot && editorSlot.hidden);
  });
  assert(!(await page.locator('.pdfs-app').isVisible()), 'the PDF editor should be hidden after returning');
  assert(await page.locator('.pdfs-kb-card').isVisible(), 'the knowledge library should be visible after returning');
  assert(await page.locator('.pdfs-kb-detail').isVisible(), 'the previous library details should stay open');
  assert(await page.evaluate(() => window.__pdfReturnCanvas === document.querySelector('.pdfs-page-canvas')),
    'returning to the library should preserve the loaded PDF canvas');
  assert(pdfjsWorkers().length === 1, 'returning to the library should not destroy the PDF.js worker');
  await page.screenshot({ path: path.join(artifacts, 'kb-return-to-library.png') });

  // Reopening the same paper must only switch the preserved tab back into view,
  // not download or parse the PDF again.
  await page.locator('.pdfs-kb-detail-open').click();
  await page.waitForSelector('.pdfs-app', { state: 'visible' });
  await page.waitForTimeout(500);
  assert(libraryFileRequests === fileRequestsAtEditor,
    'reopening an already loaded library paper should not fetch the PDF again');
  assert(await page.evaluate(() => window.__pdfReturnCanvas === document.querySelector('.pdfs-page-canvas')),
    'reopening the preserved paper should keep the same rendered canvas');
  assert(pdfjsWorkers().length === 1, 'reopening the preserved paper should keep the same PDF.js worker');
  await page.locator('.pdfs-tab.is-active .pdfs-tab-close').click();
  await page.waitForSelector('.pdfs-kb-card', { timeout: 15000 });
  await waitUntil(() => pdfjsWorkers().length === 0, 10000,
    'closing a knowledge-base PDF to release its PDF.js worker');

  // Close the persistent library; its records must remain on disk.
  await closeLibraryFromWorkspace();
  assert(fs.existsSync(path.join(libraryDir, 'library.sqlite')), 'closing a persistent library should not delete its database');

  // Open the same library again through the folder dialog.
  await page.locator('.pdfs-kb-home button', { hasText: '打开知识库' }).click();
  await page.waitForSelector('.pdfs-kb-folder-dialog');
  await page.waitForFunction(() => {
    const root = document.querySelector('.pdfs-kb-folder-dialog');
    return root?.querySelector('.pdfs-kb-path-status') && !root.querySelector('.pdfs-spinner');
  });
  await dialog.locator('input[aria-label="文件夹路径"]').fill(libraryDir);
  await page.waitForFunction((folder) => (
    document.querySelector('.pdfs-kb-folder-dialog .pdfs-kb-path-input')?.value === folder
  ), libraryDir);
  await dialog.locator('button', { hasText: '前往' }).click();
  await page.waitForFunction(() => {
    const root = document.querySelector('.pdfs-kb-folder-dialog');
    const status = root?.querySelector('.pdfs-kb-path-status');
    const open = [...(root?.querySelectorAll('button') || [])].find((button) => button.textContent.includes('打开这个知识库'));
    return status?.textContent.includes('包含知识库') && open && !open.disabled;
  });
  await dialog.locator('button', { hasText: '打开这个知识库' }).click();
  await page.waitForSelector('.pdfs-kb');
  await page.waitForFunction(() => document.querySelector('.pdfs-kb-card-title')?.textContent?.trim() === '神经免疫文献');
  assert((await page.locator('.pdfs-kb-card').innerText()).includes('已有文章总结'),
    'the article summary should survive opening the library again');

  // Import a PubMed-style RIS record. It has no PDF, so it must be shown as a
  // dashed citation-only shell and its detail pane must not pretend to open one.
  enrichMode = 'matched';
  const citationChooserPromise = page.waitForEvent('filechooser');
  await page.locator('.pdfs-kb-toolbar button', { hasText: '导入文件' }).click();
  const citationChooser = await citationChooserPromise;
  await citationChooser.setFiles(citationPath);
  await page.waitForSelector('.pdfs-kb-card.is-citation', { timeout: 15000 });
  assert(await page.locator('.pdfs-app').count() === 0, 'a citation-only record must not open an empty PDF editor');
  const citationCard = page.locator('.pdfs-kb-card.is-citation');
  assert((await citationCard.innerText()).includes('仅引用记录'), 'a citation-only record should be marked on its card');
  assert(await citationCard.locator('.pdfs-kb-missing-pdf-box').count() === 1,
    'a citation-only record should show the dashed missing-PDF placeholder');
  await citationCard.locator('.pdfs-kb-card-title').click();
  await page.waitForSelector('.pdfs-kb-detail');
  const citationDetail = page.locator('.pdfs-kb-detail');
  const citationDetailText = await citationDetail.innerText();
  assert(citationDetailText.includes('Neuroimmune crosstalk in inflammatory pain')
    && citationDetailText.includes('Neuron') && citationDetailText.includes('2024')
    && citationDetailText.includes('10.1016/j.neuron.2024.01.001')
    && citationDetailText.includes('12345678'),
    'the detail pane should show title, journal, date, DOI and PMID for a citation-only record');
  assert(await citationDetail.locator('.pdfs-kb-detail-no-pdf').count() === 1,
    'a citation-only detail pane should explain that no real PDF exists');
  assert(await citationDetail.locator('.pdfs-kb-detail-open').count() === 0,
    'a citation-only record must not offer an open-PDF button');
  assert(await citationDetail.locator('button', { hasText: '从 PubMed 匹配信息' }).count() === 0,
    'PubMed matching should be automatic instead of a manual button');
  await waitUntil(() => enrichRequests >= 1, 15000, 'automatic PubMed enrichment request');
  assert(enrichRequests >= 1, 'importing a citation-only record should automatically call enrichment');
  await page.screenshot({ path: path.join(artifacts, 'kb-citation-detail.png') });

  // A PubMed citation can later receive its own PDF without creating a second
  // record or losing the citation metadata.
  const attachButton = citationDetail.locator('.pdfs-kb-detail-attach-pdf');
  assert(await attachButton.count() === 1, 'a citation-only record should offer an add-PDF control');
  const attachChooserPromise = page.waitForEvent('filechooser');
  await attachButton.click();
  const attachChooser = await attachChooserPromise;
  const attachResponsePromise = page.waitForResponse((response) => (
    response.request().method() === 'POST'
    && response.url().includes('/api/pdf-studio/libraries/attach-pdf')
  ));
  await attachChooser.setFiles(citationPdfPath);
  const attachResponse = await attachResponsePromise;
  assert(attachResponse.status() === 200, `attaching a citation PDF should return 200, got ${attachResponse.status()}`);
  const attachedResult = await attachResponse.json();
  assert(attachedResult.ok === true && attachedResult.document?.source === 'pdf' && attachedResult.document?.hasPdf === true,
    'the attach response should turn the citation into a real PDF record');
  await page.waitForFunction(() => {
    const card = [...document.querySelectorAll('.pdfs-kb-card')].find((item) => (
      item.innerText.includes('Neuroimmune crosstalk in inflammatory pain')
    ));
    return Boolean(card && !card.classList.contains('is-citation')
      && card.querySelector('.pdfs-kb-summary-badge.is-ready'));
  }, null, { timeout: 30000 });
  assert(summaryPosts === 2, `the attached citation PDF should receive one background summary, got ${summaryPosts}`);
  await page.waitForSelector('.pdfs-kb-detail-open', { timeout: 15000 });
  assert(await citationDetail.locator('.pdfs-kb-detail-no-pdf').count() === 0,
    'the citation detail should no longer show the missing-PDF state after attaching');
  const attachedDetailText = await citationDetail.innerText();
  assert(attachedDetailText.includes('Neuroimmune crosstalk in inflammatory pain')
    && attachedDetailText.includes('Chen, Xinhong') && attachedDetailText.includes('Neuron')
    && attachedDetailText.includes('2024') && attachedDetailText.includes('10.1016/j.neuron.2024.01.001')
    && attachedDetailText.includes('12345678'),
    'attaching the PDF should keep the original citation metadata');
  await citationDetail.locator('.pdfs-kb-detail-open').click();
  await page.waitForSelector('.pdfs-sheet', { timeout: 15000 });
  await page.waitForSelector('.pdfs-props .pdfs-summary-text', { timeout: 15000 });
  await page.waitForSelector('.pdfs-props-return');
  await page.screenshot({ path: path.join(artifacts, 'kb-citation-attached.png') });
  await page.locator('.pdfs-tab.is-active .pdfs-tab-close').click();
  await page.waitForSelector('.pdfs-kb-detail', { timeout: 15000 });
  await waitUntil(() => pdfjsWorkers().length === 0, 10000,
    'attached citation PDF to release its worker after closing its tab');
  await citationDetail.locator('.pdfs-kb-detail-close').click();
  await page.waitForSelector('.pdfs-kb-detail', { state: 'detached' });

  // A Markdown file is stored as an editable note in the same library. Its
  // content stays in a real .md file and the preview is rendered from Markdown.
  const markdownChooserPromise = page.waitForEvent('filechooser');
  await page.locator('.pdfs-kb-toolbar button', { hasText: '导入文件' }).click();
  const markdownChooser = await markdownChooserPromise;
  await markdownChooser.setFiles(markdownPath);
  await page.waitForSelector('.pdfs-kb-card', { timeout: 15000 });
  const markdownCard = page.locator('.pdfs-kb-card').filter({ hasText: '阅读笔记' });
  await markdownCard.waitFor({ state: 'visible' });
  assert((await markdownCard.innerText()).includes('Markdown 笔记'), 'a Markdown import should be marked as a note');
  const storedMarkdownNames = fs.readdirSync(path.join(libraryDir, 'notes')).filter((name) => name.endsWith('.md'));
  assert(storedMarkdownNames.length === 1, 'the Markdown import should create one library copy');
  const storedMarkdownPath = path.join(libraryDir, 'notes', storedMarkdownNames[0]);
  const untouchedSource = await fsp.readFile(markdownPath, 'utf8');
  await markdownCard.locator('.pdfs-kb-card-title').click();
  await page.waitForSelector('.pdfs-kb-detail');
  assert((await page.locator('.pdfs-kb-detail').innerText()).includes('Markdown 笔记'),
    'the detail pane should identify a Markdown note');
  await page.locator('.pdfs-kb-detail-open').click();
  await page.waitForSelector('.pdfs-md-editor .pdfs-md-textarea', { timeout: 15000 });
  const markdownEditor = page.locator('.pdfs-md-editor');
  assert((await markdownEditor.locator('.pdfs-md-textarea').inputValue()).includes('# 阅读笔记'),
    'the Markdown editor should read the saved note body');
  const editedMarkdown = '# 阅读笔记\n\n**神经免疫**的重点记录。\n\n- 第一条（已编辑）\n- 第二条\n';
  await markdownEditor.locator('.pdfs-md-textarea').fill(editedMarkdown);
  await page.waitForFunction(() => (
    document.querySelector('.pdfs-md-save-state')?.textContent?.includes('等待自动保存')
  ), null, { timeout: 5000 });
  await waitUntil(async () => (await fsp.readFile(storedMarkdownPath, 'utf8')) === editedMarkdown,
    10000, 'Markdown autosave to the library copy');
  assert((await fsp.readFile(markdownPath, 'utf8')) === untouchedSource,
    'editing a library note should not alter the imported source file');
  await page.waitForFunction(() => (
    document.querySelector('.pdfs-md-save-state')?.textContent?.includes('已保存')
  ), null, { timeout: 5000 });
  await markdownEditor.locator('.pdfs-md-modes button', { hasText: '预览' }).click();
  assert((await markdownEditor.locator('.mdn-markdown h1').innerText()) === '阅读笔记',
    'the Markdown preview should render the heading from the note');
  assert((await markdownEditor.locator('.mdn-markdown strong').innerText()) === '神经免疫',
    'the Markdown preview should render bold text');
  await page.screenshot({ path: path.join(artifacts, 'kb-markdown-preview.png') });
  assert(await markdownEditor.locator('.pdfs-md-return').count() === 1,
    'the Markdown editor should also offer a return-to-library control');
  await markdownEditor.locator('.pdfs-md-return').click();
  await page.waitForFunction(() => document.querySelector('.pdfs-md-editor')?.closest('.pdfs-view-slot')?.hidden === true);
  assert(await page.locator('.pdfs-kb[aria-label="文献知识库"]').isVisible(),
    'returning from a note should reveal the library');
  assert(!(await page.locator('.pdfs-md-editor').isVisible()), 'returning from a note should hide the editor without closing it');
  assert(await markdownEditor.locator('.mdn-markdown h1').count() === 1,
    'the note preview should stay rendered while hidden');
  await page.locator('.pdfs-kb-card').filter({ hasText: '阅读笔记' }).locator('.pdfs-kb-card-title').click();
  await page.waitForSelector('.pdfs-kb-detail');
  await page.locator('.pdfs-kb-detail-open').click();
  await page.waitForSelector('.pdfs-md-editor', { state: 'visible', timeout: 15000 });
  assert((await markdownEditor.locator('.mdn-markdown h1').innerText()) === '阅读笔记',
    'reopening the retained note should keep its preview and editing state');
  await markdownEditor.locator('.pdfs-kb-toolbar button', { hasText: '关闭笔记' }).click();
  await page.waitForSelector('.pdfs-kb', { timeout: 15000 });
  assert((await page.locator('.pdfs-kb-card').filter({ hasText: '阅读笔记' }).innerText()).includes('Markdown 笔记'),
    'closing the note should return to the same library file list');

  // Direct open without a library uses a temporary SQLite database that is
  // removed with the last tab, while the landing page remains usable.
  await closeLibraryFromWorkspace();
  await page.setInputFiles('input[type=file]', demoPath);
  await page.waitForSelector('.pdfs-sheet', { timeout: 60000 });
  await page.waitForSelector('.pdfs-summary-text', { timeout: 30000 });
  await waitUntil(() => Boolean(temporaryLibraryPath), 5000, 'the temporary library response');
  assert(fs.existsSync(temporaryLibraryPath), 'direct open should create a temporary library on disk');
  await page.locator('.pdfs-tab.is-active .pdfs-tab-close').click();
  await page.waitForSelector('.pdfs-kb-home', { timeout: 15000 });
  await waitUntil(() => !fs.existsSync(temporaryLibraryPath), 5000, 'temporary library cleanup');
  assert(!fs.existsSync(temporaryLibraryPath), 'closing the last temporary-library tab should delete its database folder');

  // In DSH Desktop the launcher uses the native directory bridge instead of
  // the in-app folder dialog. For a new library, the picked folder itself
  // becomes the library root (the user creates/names it in Windows first).
  const nativeLibraryDir = path.join(testRoot, 'Windows 原生选择');
  await fsp.mkdir(nativeLibraryDir);
  await page.addInitScript((selected) => {
    window.__DSH_DIRECTORY_PICKER__ = { pick: async () => selected };
  }, nativeLibraryDir);
  await page.reload();
  await page.waitForSelector('.pdfs-kb-home');
  await page.locator('.pdfs-kb-home button', { hasText: '新建知识库' }).click();
  await page.waitForSelector('.pdfs-kb', { timeout: 15000 });
  assert(await page.locator('.pdfs-kb-folder-dialog').count() === 0,
    'the native directory bridge must bypass the in-app folder dialog');
  assert((await page.locator('.pdfs-kb-library-identity strong').innerText()) === 'Windows 原生选择',
    'the chosen empty folder should become the new library root');
  assert(fs.existsSync(path.join(nativeLibraryDir, 'library.sqlite')),
    'native creation should initialize SQLite inside the picked folder');
  await closeLibraryFromWorkspace();
  await page.locator('.pdfs-kb-home button', { hasText: '打开知识库' }).click();
  await page.waitForSelector('.pdfs-kb', { timeout: 15000 });
  assert((await page.locator('.pdfs-kb-library-identity strong').innerText()) === 'Windows 原生选择',
    'the native picker should also reopen an existing library folder');
  await closeLibraryFromWorkspace();

  if (errors.length) throw new Error(`browser errors: ${JSON.stringify(errors)}`);

  // Closing the whole PDF Studio page must also dispose of a temporary
  // library that is still open. This exercises the pagehide keepalive path.
  temporaryLibraryPath = '';
  await page.setInputFiles('input[type=file]', demoPath);
  await page.waitForSelector('.pdfs-sheet', { timeout: 60000 });
  await waitUntil(() => Boolean(temporaryLibraryPath), 5000, 'the temporary library response before page close');
  assert(fs.existsSync(temporaryLibraryPath), 'direct open should create a temporary library while the page is open');
  await page.close();
  await waitUntil(() => !fs.existsSync(temporaryLibraryPath), 5000, 'temporary library cleanup on page close');
  assert(!fs.existsSync(temporaryLibraryPath), 'closing the whole page should delete its temporary library');

  console.log('Knowledge-library UI E2E OK');
} catch (error) {
  await page.screenshot({ path: path.join(artifacts, 'library-failure.png') }).catch(() => {});
  console.error(error);
  process.exitCode = 1;
} finally {
  await browser.close();
  await fsp.rm(testRoot, { recursive: true, force: true }).catch(() => {});
}
