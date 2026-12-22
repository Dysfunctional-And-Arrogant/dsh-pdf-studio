// Verify the real knowledge-base page: 12 PDFs without summaries must start
// only 10 model requests, show the remaining two as queued, and start them
// one by one as slots free up.
import { chromium } from 'playwright-core';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const base = process.env.PDF_STUDIO_TEST_URL || 'http://127.0.0.1:7391';
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-pdf-summary-queue-e2e-'));
const libraryDir = path.join(root, 'article-summary-queue');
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
  page.drawText(`Queue test paper ${index + 1}`, { x: 32, y: 430, size: 18, font });
  page.drawText('Automatic summary queue verification document.', { x: 32, y: 400, size: 11, font });
  await pdf.setTitle(`Queue test paper ${index + 1}`);
  await pdf.setAuthor('Queue Test');
  return Buffer.from(await pdf.save());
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
  assert(createdResponse.ok && created.ok && created.library?.id, `could not create queue E2E library: ${JSON.stringify(created)}`);
  libraryId = created.library.id;

  for (let index = 0; index < 12; index += 1) {
    const bytes = await makePaper(index);
    const upload = await fetch(
      `${base}/api/pdf-studio/libraries/import-upload?id=${encodeURIComponent(libraryId)}&filename=${encodeURIComponent(`queue-${index + 1}.pdf`)}`,
      { method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: bytes },
    );
    const body = await upload.json().catch(() => ({}));
    assert(upload.ok && body.ok && body.document?.id, `could not seed queue PDF ${index + 1}: ${JSON.stringify(body)}`);
  }

  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error?.stack || error)));
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });

  let active = 0;
  let maxActive = 0;
  const started = [];
  const completed = [];
  const releases = [];

  await page.route('**/api/pdf-studio/libraries/enrich', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, matched: false, document: null }),
  }));

  await page.route('**/api/pdf-studio/libraries/summary*', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.continue();
      return;
    }
    const documentId = route.request().postDataJSON()?.documentId || '';
    started.push(documentId);
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => releases.push(resolve));
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        cached: false,
        summary: {
          text: `[[T:Queue test paper]] by [[A:Queue Test]] [[K:验证批次上限为十篇。]]`,
          plainText: 'Queue test paper by Queue Test',
          model: 'queue-test-model',
          provider: 'test',
        },
      }),
    });
    active -= 1;
    completed.push(documentId);
  });

  await page.addInitScript((picked) => {
    window.__DSH_DIRECTORY_PICKER__ = { pick: async () => picked };
  }, libraryDir);
  await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.pdfs-kb-home');
  await page.locator('.pdfs-kb-home button', { hasText: '打开知识库' }).click();
  await page.waitForSelector('.pdfs-kb', { timeout: 15000 });
  await page.waitForFunction(() => (
    document.querySelector('.pdfs-kb-results-head')?.textContent?.includes('已加载 12 条')
  ), null, { timeout: 15000 });

  await waitUntil(() => started.length === 10, 10000, 'the first ten automatic summary calls');
  assert(active === 10 && maxActive === 10, `expected 10 active summary calls, got active=${active}, max=${maxActive}`);
  await page.waitForFunction(() => {
    const summary = document.querySelector('.pdfs-kb-results-head')?.textContent || '';
    return summary.includes('10 篇进行中，2 篇排队');
  }, null, { timeout: 10000 });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert(started.length === 10, 'the remaining two summaries must wait while all ten slots are busy');

  await releases.shift()();
  await waitUntil(() => started.length === 11, 10000, 'the first queued summary to start');
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert(started.length === 11, 'only one queued summary should start after one slot is released');
  assert(active === 10 && maxActive === 10, `releasing one slot must not exceed the cap: active=${active}, max=${maxActive}`);

  await releases.shift()();
  await waitUntil(() => started.length === 12, 10000, 'the last queued summary to start');
  assert(maxActive === 10, `never more than ten summary calls may be active, got ${maxActive}`);

  while (completed.length < 12) {
    const before = completed.length;
    if (releases.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      continue;
    }
    releases.shift()();
    await waitUntil(() => completed.length > before, 8000, 'a released summary call to complete');
  }
  await waitUntil(() => active === 0, 5000, 'all summary calls to settle');
  assert(started.length === 12 && new Set(started).size === 12, 'each of the twelve documents should call the model exactly once');
  assert(maxActive === 10, 'the queue should demonstrate a peak concurrency of exactly ten');
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert(started.length === 12, 'finished documents must not get queued again');
  assert(errors.length === 0, `browser errors: ${errors.join(' | ')}`);
  console.log('Summary queue E2E OK (12 docs, max 10 in flight, 2 queued, 12 completed)');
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
