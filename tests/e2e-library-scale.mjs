// Verify the real knowledge-base page under a larger collection: 25-row pages,
// virtualized rows, scroll-to-load, and server-side group filtering.
import { chromium } from 'playwright-core';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const base = process.env.PDF_STUDIO_TEST_URL || 'http://127.0.0.1:7391';
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-pdf-library-scale-e2e-'));
const libraryDir = path.join(root, 'large-library');
await fs.mkdir(libraryDir);

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function waitUntil(predicate, timeout = 8000, label = 'condition') {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function makePaper(index) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([360, 480]);
  page.drawText(`Scale test paper ${index}`, { x: 32, y: 430, size: 18, font });
  page.drawText('Virtual list and pagination verification document.', { x: 32, y: 400, size: 11, font });
  await pdf.setTitle(`Scale test paper ${String(index).padStart(2, '0')}`);
  await pdf.setAuthor('Scale Test');
  return Buffer.from(await pdf.save());
}

async function scrollListToBottom(page) {
  await page.locator('.pdfs-kb-list-scroll').evaluate((node) => {
    node.scrollTop = node.scrollHeight;
    node.dispatchEvent(new Event('scroll', { bubbles: true }));
  });
}

let libraryId = '';
const browser = await chromium.launch({
  executablePath: process.env.PDF_STUDIO_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  headless: true,
  args: ['--no-sandbox'],
});

try {
  const createdResponse = await fetch(`${base}/api/pdf-studio/libraries/create-here`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: libraryDir }),
  });
  const created = await createdResponse.json().catch(() => ({}));
  assert(createdResponse.ok && created.ok && created.library?.id, `could not create scale E2E library: ${JSON.stringify(created)}`);
  libraryId = created.library.id;

  for (let index = 1; index <= 60; index += 1) {
    const bytes = await makePaper(index);
    const upload = await fetch(
      `${base}/api/pdf-studio/libraries/import-upload?id=${encodeURIComponent(libraryId)}&filename=${encodeURIComponent(`scale-${index}.pdf`)}`,
      { method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: bytes },
    );
    const body = await upload.json().catch(() => ({}));
    assert(upload.ok && body.ok && body.document?.id, `could not seed scale PDF ${index}: ${JSON.stringify(body)}`);
  }

  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error?.stack || error)));
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });

  // This test is about what the list loads and renders. Background enrichment
  // has its own coverage in the 12-document queue regression.
  await page.route('**/api/pdf-studio/libraries/work-queue*', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, documents: [] }),
  }));

  const documentRequests = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname === '/api/pdf-studio/libraries/documents') {
      documentRequests.push({
        page: Number(url.searchParams.get('page')),
        pageSize: Number(url.searchParams.get('pageSize')),
        groupId: url.searchParams.get('groupId') || 'all',
      });
    }
  });

  await page.addInitScript((picked) => {
    window.__DSH_DIRECTORY_PICKER__ = { pick: async () => picked };
  }, libraryDir);
  await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.pdfs-kb-home');
  await page.locator('.pdfs-kb-home button', { hasText: '打开知识库' }).click();
  await page.waitForSelector('.pdfs-kb', { timeout: 15000 });

  const resultText = () => page.locator('.pdfs-kb-results-head').innerText();
  await page.waitForFunction(() => (
    document.querySelector('.pdfs-kb-results-head')?.textContent?.includes('已加载 25 条')
  ), null, { timeout: 15000 });
  assert((await resultText()).includes('60 个文件'), 'the first page should report all 60 documents');
  assert(documentRequests[0]?.page === 1 && documentRequests[0]?.pageSize === 25,
    `the first request should ask for page 1 with a pageSize of 25: ${JSON.stringify(documentRequests[0])}`);
  assert(documentRequests.every((entry) => entry.pageSize === 25), 'every list request should use pageSize=25');

  const pageOneRows = await page.locator('.pdfs-kb-row').count();
  assert(pageOneRows > 0 && pageOneRows < 25,
    `virtual scrolling should mount only the visible window, not all 25 loaded rows (got ${pageOneRows})`);
  assert((await page.locator('.pdfs-kb-list-inner').getAttribute('style')).includes('2850px'),
    'the virtual scroll spacer should reserve the height for the 25 loaded rows');
  const defaultGroups = await page.locator('.pdfs-kb-group-item').allTextContents();
  assert(defaultGroups[0]?.includes('全部文献') && defaultGroups[1]?.includes('未分组'),
    `the first two default groups should be 全部文献 and 未分组: ${JSON.stringify(defaultGroups.slice(0, 2))}`);
  assert(defaultGroups[0]?.includes('60') && defaultGroups[1]?.includes('60'),
    'newly imported documents should count in both 全部文献 and 未分组');

  await scrollListToBottom(page);
  await page.waitForFunction(() => (
    document.querySelector('.pdfs-kb-results-head')?.textContent?.includes('已加载 50 条')
  ), null, { timeout: 15000 });
  assert(documentRequests.some((entry) => entry.page === 2), 'reach the bottom should request page 2');
  assert((await page.locator('.pdfs-kb-row').count()) < 25,
    'after loading page 2, only the virtual viewport should be mounted');

  await scrollListToBottom(page);
  await page.waitForFunction(() => (
    document.querySelector('.pdfs-kb-results-head')?.textContent?.includes('已加载 60 条')
  ), null, { timeout: 15000 });
  assert(documentRequests.some((entry) => entry.page === 3), 'reach the bottom should request page 3');
  await page.waitForFunction(() => (
    document.querySelector('.pdfs-kb-list-foot')?.textContent?.includes('已加载全部 60 条')
  ), null, { timeout: 15000 });

  // Create a group from the left sidebar, assign one row, then select the group.
  await page.locator('.pdfs-kb-group-create input').fill('神经免疫');
  await page.locator('.pdfs-kb-group-create button', { hasText: '新建' }).click();
  await page.waitForFunction(() => (
    [...document.querySelectorAll('.pdfs-kb-group-item')].some((node) => node.textContent?.includes('神经免疫'))
  ), null, { timeout: 15000 });
  await page.waitForFunction(() => (
    document.querySelector('.pdfs-kb-results-head')?.textContent?.includes('已加载 25 条')
  ), null, { timeout: 15000 });

  const firstRow = page.locator('.pdfs-kb-row').first();
  const groupedTitle = (await firstRow.locator('.pdfs-kb-card-title').innerText()).trim();
  await firstRow.locator('.pdfs-kb-row-group-select').selectOption({ label: '神经免疫' });
  await page.waitForFunction(() => (
    [...document.querySelectorAll('.pdfs-kb-group-item')].some((node) => (
      node.textContent?.includes('神经免疫') && node.textContent?.includes('1')
    ))
  ), null, { timeout: 15000 });
  await page.waitForFunction(() => {
    const items = [...document.querySelectorAll('.pdfs-kb-group-item')];
    return items[0]?.textContent?.includes('60')
      && items[1]?.textContent?.includes('59')
      && items.some((node) => node.textContent?.includes('神经免疫') && node.textContent?.includes('1'));
  }, null, { timeout: 15000 });
  await page.waitForFunction(() => (
    document.querySelector('.pdfs-kb-results-head')?.textContent?.includes('已加载 25 条')
  ), null, { timeout: 15000 });

  await page.locator('.pdfs-kb-group-item', { hasText: '神经免疫' }).click();
  await page.waitForFunction((title) => {
    const head = document.querySelector('.pdfs-kb-results-head')?.textContent || '';
    const rows = [...document.querySelectorAll('.pdfs-kb-row')];
    return head.includes('1 个文件') && head.includes('已加载 1 条')
      && head.includes('分组「神经免疫」') && rows.length === 1
      && rows[0].textContent?.includes(title);
  }, groupedTitle, { timeout: 15000 });
  const groupRequest = [...documentRequests].reverse().find((entry) => entry.groupId !== 'all');
  assert(groupRequest && groupRequest.groupId !== 'all' && groupRequest.pageSize === 25,
    `selecting a group should request only that group server-side: ${JSON.stringify(groupRequest)}`);
  assert((await page.locator('.pdfs-kb-row').count()) === 1,
    'the group view should load and render only the grouped document');
  const groupedSidebar = await page.locator('.pdfs-kb-group-item').allTextContents();
  assert(groupedSidebar[0]?.includes('60') && groupedSidebar[1]?.includes('59'),
    '全部文献 and 未分组 counts should stay global when a subgroup is selected');
  assert(errors.length === 0, `browser errors: ${errors.join(' | ')}`);
  await page.screenshot({ path: path.join(import.meta.dirname, 'artifacts', 'kb-library-scale.png') });
  console.log('Library scale E2E OK (60 docs, pageSize 25, virtual rows, scroll pages 1→2→3, group-only list)');
} finally {
  await browser.close().catch(() => {});
  if (libraryId) {
    await fetch(`${base}/api/pdf-studio/libraries/close`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: libraryId }),
    }).catch(() => {});
  }
  await fs.rm(root, { recursive: true, force: true }).catch(() => {});
}
