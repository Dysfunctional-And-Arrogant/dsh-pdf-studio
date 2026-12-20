// Exercises the document-summary loading and success states with the
// deterministic LLM fixture from ui-harness.mjs.
import { chromium } from 'playwright-core';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const artifacts = path.join(__dirname, 'artifacts');
await fs.mkdir(artifacts, { recursive: true });
const base = process.env.PDF_STUDIO_TEST_URL || 'http://127.0.0.1:7391';
const demoPath = path.join(__dirname, 'demo.pdf');

const browser = await chromium.launch({
  executablePath: process.env.PDF_STUDIO_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  headless: true,
  args: ['--no-sandbox'],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const errors = [];
page.on('pageerror', (error) => errors.push(String(error?.stack || error)));
page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });

let summaryRequests = 0;
await page.route('**/api/pdf-studio/summary', async (route) => {
  summaryRequests += 1;
  await new Promise((resolve) => setTimeout(resolve, 350));
  await route.continue();
});

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

try {
  await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.pdfs-welcome');
  await page.setInputFiles('input[type=file]', demoPath);
  await page.waitForSelector('.pdfs-sheet', { timeout: 60000 });

  await page.waitForSelector('.pdfs-summary.is-loading');
  assert((await page.locator('.pdfs-summary-loading').innerText()).includes('正在阅读正文'), 'summary should show a loading status');
  assert(await page.locator('.pdfs-props').innerText().then((text) => text.includes('全文概述') && text.includes('不修改文档')),
    'the summary card should explain what it is');
  await page.waitForSelector('.pdfs-summary-text', { timeout: 30000 });
  const summaryText = await page.locator('.pdfs-summary-text').innerText();
  assert(summaryText.includes('示例文档') && summaryText.includes('批注练习页'), 'summary should render the model response');
  assert(await page.locator('.pdfs-summary-foot').innerText().then((text) => text.includes('summary-fixture') && text.includes('仅作阅读参考')),
    'summary should show its model attribution');
  assert(summaryRequests === 1, 'the summary should be requested once for the opened file');
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(artifacts, 'summary-success.png') });

  await page.locator('.pdfs-summary-refresh').click();
  await page.waitForSelector('.pdfs-summary.is-loading');
  assert(summaryRequests === 2, 'refresh should request a fresh summary');
  await page.waitForSelector('.pdfs-summary-text', { timeout: 30000 });
  assert((await page.locator('.pdfs-summary-text').innerText()).includes('示例文档'), 'refreshed summary should render');
  assert(await page.locator('.pdfs-summary-refresh').isEnabled(), 'refresh should be enabled again after completion');

  // DSH unmounts the main panel when another sidebar destination is chosen.
  // Returning to the PDF studio must keep the completed summary and its text
  // without asking the model or extracting the whole document again.
  const requestCountBeforeRemount = summaryRequests;
  await page.evaluate(() => window.__dshPDFTest.remount());
  await page.waitForSelector('.pdfs-summary-text', { timeout: 5000 });
  assert(summaryRequests === requestCountBeforeRemount,
    'switching away from PDF Studio and back must not regenerate the summary');
  assert((await page.locator('.pdfs-summary-text').innerText()).includes('示例文档'),
    'summary should still be visible after the sidebar round trip');
  assert(await page.locator('.pdfs-tool-btn[aria-pressed]').count() === 5 && await page.locator('.pdfs-tool-btn[title*="选字"]').count() === 0,
    'neither old selection button should be in the toolbar');
  assert((await page.locator('.pdfs-props').innerText()).includes('文档信息'), 'document metadata controls should still be available');

  if (errors.length) throw new Error(`browser errors: ${JSON.stringify(errors)}`);
  console.log('Document summary UI E2E OK');
} catch (error) {
  await page.screenshot({ path: path.join(artifacts, 'summary-failure.png') }).catch(() => {});
  console.error(error);
  process.exitCode = 1;
} finally {
  await browser.close();
}
