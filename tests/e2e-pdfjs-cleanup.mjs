// Verifies that closing a PDF releases its PDF.js worker instead of leaking
// one worker per opened document. Requires `npm run test:ui:server`.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const dir = path.dirname(fileURLToPath(import.meta.url));
const base = process.env.PDF_STUDIO_TEST_URL || 'http://127.0.0.1:7391';
const demoPath = path.join(dir, 'demo.pdf');

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const isPdfjsWorker = (worker) => /pdf\.worker/i.test(worker.url());
const pdfjsWorkers = (page) => page.workers().filter(isPdfjsWorker);

async function waitForPdfjsWorkers(page, expected, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (pdfjsWorkers(page).length === expected) return;
    await page.waitForTimeout(100);
  }
  const urls = page.workers().map((worker) => worker.url());
  throw new Error(`Expected ${expected} PDF.js workers, still seeing: ${JSON.stringify(urls)}`);
}

const browser = await chromium.launch({
  executablePath: process.env.PDF_STUDIO_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  headless: true,
  args: ['--no-sandbox'],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('pageerror', (error) => errors.push(String(error?.stack || error)));
page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });

try {
  await page.goto(base + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.pdfs-welcome');
  await waitForPdfjsWorkers(page, 0);

  for (let cycle = 0; cycle < 3; cycle += 1) {
    await page.setInputFiles('input[type=file]', demoPath);
    await page.waitForSelector('.pdfs-sheet', { timeout: 30000 });
    await waitForPdfjsWorkers(page, 1);
    await page.waitForFunction(() => document.querySelectorAll('.pdfs-thumb').length === 3,
      null, { timeout: 30000 });

    await page.locator('.pdfs-tab.is-active .pdfs-tab-close').click();
    await page.waitForSelector('.pdfs-welcome', { timeout: 30000 });
    await waitForPdfjsWorkers(page, 0);
    console.log(`PDF.js worker cleanup cycle ${cycle + 1}/3 OK`);
  }

  assert(errors.length === 0, 'browser console errors: ' + errors.join(' | '));
  console.log('PDF.js worker cleanup E2E OK');
} catch (error) {
  console.error('PDF.js worker cleanup E2E FAILED:', error);
  await page.screenshot({ path: path.join(dir, 'artifacts', 'pdfjs-cleanup-failure.png') }).catch(() => {});
  console.error('page errors:', errors);
  process.exitCode = 1;
} finally {
  await browser.close();
}
