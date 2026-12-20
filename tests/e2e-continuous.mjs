// Continuous full-document scroll regression for the built client.
// Requires the local UI harness: `npm run test:ui:server`.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const dir = path.dirname(fileURLToPath(import.meta.url));
const artifacts = path.join(dir, 'artifacts');
const base = process.env.PDF_TEST_URL || 'http://127.0.0.1:7391';
const demoPath = path.join(dir, 'demo.pdf');
const bigPath = path.join(dir, 'datasets', 'large-20mb.pdf');

const browser = await chromium.launch({
  executablePath: process.env.PDF_STUDIO_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  headless: true,
});
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
page.on('pageerror', (error) => errors.push('pageerror: ' + error.message));

const step = (label) => console.log('•', label);
const assert = (condition, message) => { if (!condition) throw new Error(message); };
const pageNumber = () => page.locator('.pdfs-page-jump input').inputValue();
const waitForPage = (number) => page.waitForFunction(
  (expected) => document.querySelector('.pdfs-page-jump input')?.value === String(expected),
  number,
  { timeout: 30000 },
);
async function waitForReady() {
  await page.waitForSelector('.pdfs-sheet');
  await page.waitForFunction(() => {
    const canvas = document.querySelector('.pdfs-page-canvas');
    return canvas && getComputedStyle(canvas).visibility === 'visible'
      && !document.querySelector('.pdfs-page-loading');
  }, null, { timeout: 60000 });
}
async function readState() {
  return page.evaluate(() => {
    const stage = document.querySelector('.pdfs-stage');
    const sheet = document.querySelector('.pdfs-sheet');
    const stageRect = stage.getBoundingClientRect();
    const sheetRect = sheet.getBoundingClientRect();
    return {
      page: Number(document.querySelector('.pdfs-page-jump input')?.value || 0),
      scrollTop: Math.round(stage.scrollTop),
      scrollMax: Math.round(stage.scrollHeight - stage.clientHeight),
      stageTop: Math.round(stageRect.top),
      stageHeight: Math.round(stageRect.height),
      sheetTop: Math.round(sheetRect.top - stageRect.top),
      sheetBottom: Math.round(sheetRect.bottom - stageRect.top),
      sheets: document.querySelectorAll('.pdfs-sheet').length,
      neighbors: [...document.querySelectorAll('.pdfs-neighbor')].map((node) => ({
        side: node.dataset.side,
        pageId: node.dataset.pageId,
        label: node.getAttribute('aria-label'),
        ready: node.querySelector('canvas')?.dataset.ready === 'true',
        top: Math.round(node.getBoundingClientRect().top - stageRect.top),
        bottom: Math.round(node.getBoundingClientRect().bottom - stageRect.top),
      })),
    };
  });
}
async function wheelUntilPage(target, direction) {
  const box = await page.locator('.pdfs-stage').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let i = 0; i < 30; i += 1) {
    if (await pageNumber() === String(target)) return;
    await page.mouse.wheel(0, 80 * direction);
    await page.waitForTimeout(40);
  }
  await waitForPage(target);
}

let failed = false;
try {
  step('open the demo; the active page and the next page share one scroll strip');
  await page.goto(base + '/');
  await page.waitForSelector('.pdfs-welcome');
  await page.setInputFiles('input[type=file]', demoPath);
  await waitForReady();
  await page.waitForFunction(() => {
    const neighbors = [...document.querySelectorAll('.pdfs-neighbor')];
    return neighbors.length === 2 && neighbors.every((node) => node.querySelector('canvas')?.dataset.ready === 'true');
  }, null, { timeout: 30000 });
  const initial = await readState();
  assert(initial.page === 1 && initial.sheets === 1, 'demo should open on one active sheet');
  assert(initial.neighbors.length === 2 && initial.neighbors.every((node) => node.ready),
    'all demo pages should be mounted and rendered from the first open');
  const initialNext = initial.neighbors.find((node) => node.side === 'next');
  assert(initialNext && initialNext.top > initial.sheetBottom && initialNext.top < initial.stageHeight,
    'the top of page 2 should be visible below page 1 in the same viewport');
  assert(initial.scrollTop === 0, 'the first page should start at the top');
  await page.screenshot({ path: path.join(artifacts, 'continuous-initial.png') });

  step('a small wheel moves the strip without flipping the page or discarding its text layer');
  const box = await page.locator('.pdfs-stage').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, 120);
  await page.waitForTimeout(140);
  const mid = await readState();
  assert(mid.page === 1, '120px of wheel should not immediately replace the active page');
  assert(mid.scrollTop > 40 && mid.scrollTop < initial.scrollMax, 'the native scrollTop should have moved partway');
  assert(mid.sheetTop < 0 && mid.sheetBottom > 0, 'page 1 should still be visible while crossing the edge');
  assert(await page.locator('.pdfs-sheet').getAttribute('data-text-ready') === 'true', 'the active PDFium text index should remain while its page is visible');
  await page.screenshot({ path: path.join(artifacts, 'continuous-crossing.png') });

  step('scrolling past the edge promotes page 2 while preserving the scroll position');
  await wheelUntilPage(2, 1);
  await waitForReady();
  await waitForPage(2);
  const promoted = await readState();
  assert(promoted.sheets === 1 && promoted.neighbors.length === 2,
    'the full demo document should remain mounted after promotion');
  assert(promoted.neighbors.some((n) => n.side === 'prev') && promoted.neighbors.some((n) => n.side === 'next'),
    'page 2 should have both adjacent neighbours');
  assert(promoted.scrollTop > 80, 'scrollTop must not reset to zero when the active page is promoted');
  assert(promoted.sheetTop > 0 && promoted.sheetTop < promoted.stageHeight * 0.5,
    'page 2 should keep the on-screen position it had as a neighbour');
  assert(promoted.neighbors.filter((n) => n.ready).length >= 1, 'at least one neighbour should have its bitmap ready');
  assert(await page.locator('.pdfs-sheet').getAttribute('data-text-ready') === 'true', 'promoted page should gain its interactive PDFium text index');
  await page.screenshot({ path: path.join(artifacts, 'continuous-page2.png') });

  step('opening a 40-page PDF mounts all 40 page slots before filling their bitmaps');
  await page.locator('.pdfs-tab.is-active .pdfs-tab-close').click();
  await page.waitForSelector('.pdfs-welcome');
  await page.setInputFiles('input[type=file]', bigPath);
  await waitForReady();
  await page.waitForFunction(() => document.querySelectorAll('.pdfs-thumb').length === 40, null, { timeout: 60000 });
  const bigInitial = await readState();
  assert(bigInitial.page === 1 && bigInitial.sheets === 1 && bigInitial.neighbors.length === 39,
    'a 40-page PDF should mount one active sheet and 39 neighbour shells at once');
  const allReadyStart = Date.now();
  await page.waitForFunction(() => {
    const neighbors = [...document.querySelectorAll('.pdfs-neighbor')];
    return neighbors.length === 39 && neighbors.every((node) => node.querySelector('canvas')?.dataset.ready === 'true');
  }, null, { timeout: 180000 });
  const allReadyMs = Date.now() - allReadyStart;
  console.log('  all 40 pages rendered in the background after', allReadyMs, 'ms');
  const filled = await readState();
  assert(filled.neighbors.length === 39 && filled.neighbors.every((node) => node.ready),
    'every page slot should receive its bitmap without scrolling');
  assert(filled.neighbors.some((node) => node.label.includes('第 40 页')),
    'the last page should already be a mounted, rendered slot');
  await page.screenshot({ path: path.join(artifacts, 'continuous-big-all-loaded.png') });

  step('jumping to page 20 keeps all page slots in the same long strip');
  const jump = page.locator('.pdfs-page-jump input');
  await jump.fill('20');
  await jump.press('Enter');
  await waitForPage(20);
  await waitForReady();
  const jumped = await readState();
  assert(jumped.page === 20 && jumped.sheets === 1 && jumped.neighbors.length === 39,
    'after jump the whole document should stay mounted, including pages far from the viewport');
  assert(jumped.neighbors.some((n) => n.side === 'prev') && jumped.neighbors.some((n) => n.side === 'next'),
    'only the immediate neighbours carry prev/next labels around page 20');
  assert(jumped.neighbors.some((n) => n.label.includes('第 1 页')) && jumped.neighbors.some((n) => n.label.includes('第 40 页')),
    'the first and last pages should remain mounted while reading page 20');
  assert(jumped.neighbors.filter((n) => n.ready).length === 39,
    'rendered canvases should survive a page switch');
  assert(jumped.scrollTop >= 0 && jumped.scrollTop < jumped.scrollMax, 'programmatic jump should leave a valid scroll offset');
  assert(jumped.sheetTop >= 0 && jumped.sheetTop < 70, 'a programmatic jump should align the active page near the top');
  await page.screenshot({ path: path.join(artifacts, 'continuous-big-page20.png') });
  console.log('  mounted canvases:', 1 + jumped.neighbors.length, 'of 40 pages');

  step('clicking the visible next adjacent page promotes it and aligns it to the top');
  await page.locator('.pdfs-neighbor[data-side="next"]').click();
  await waitForPage(21);
  await waitForReady();
  const clicked = await readState();
  assert(clicked.page === 21 && clicked.neighbors.length === 39, 'the click should promote page 21 without removing the long strip');
  assert(clicked.sheetTop >= 0 && clicked.sheetTop < 70,
    'clicking a neighbour should scroll the newly active page into view');
  assert(clicked.neighbors.find((n) => n.side === 'prev')?.label.includes('第 20 页')
    && clicked.neighbors.find((n) => n.side === 'next')?.label.includes('第 22 页'),
    'page 21 should be bracketed by page 20 and page 22');
  await page.waitForFunction(() => document.querySelector('.pdfs-sheet')?.dataset.textReady === 'true', null, { timeout: 60000 });
  await page.screenshot({ path: path.join(artifacts, 'continuous-big-page21.png') });

  step('the last page is already available after the background pass');
  await jump.fill('40');
  await jump.press('Enter');
  await waitForPage(40);
  await waitForReady();
  const last = await readState();
  assert(last.page === 40 && last.neighbors.length === 39, 'page 40 should be the last active sheet in the same strip');
  assert(last.sheetTop >= 0 && last.sheetBottom <= last.stageHeight,
    'the last page should be brought fully into view even though the scroll range cannot place it at the very top');
  assert(last.neighbors.every((node) => node.ready), 'all other pages should still retain their rendered canvases');

  assert(errors.length === 0, 'browser console errors: ' + errors.join(' | '));
  console.log('Continuous-scroll E2E OK');
} catch (error) {
  failed = true;
  await page.screenshot({ path: path.join(artifacts, 'continuous-failure.png') }).catch(() => {});
  console.error('FAILED state:', JSON.stringify(await readState().catch(() => null)));
  console.error(error);
} finally {
  await browser.close();
}
process.exitCode = failed ? 1 : 0;
