// Wheel paging and cross-page text selection regression for the built client.
// Requires the local UI harness: `node tests/ui-harness.mjs --port 7391 --hold`.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';

const dir = path.dirname(fileURLToPath(import.meta.url));
const artifacts = path.join(dir, 'artifacts');
const base = process.env.PDF_TEST_URL || 'http://127.0.0.1:7391';
const demoPath = path.join(dir, 'demo.pdf');
const outPath = path.join(artifacts, 'text-cross-page.pdf');
await fs.mkdir(artifacts, { recursive: true });
await fs.rm(outPath, { force: true });

const browser = await chromium.launch({
  executablePath: process.env.PDF_STUDIO_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  headless: true,
});
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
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
  { timeout: 15000 },
);
const toolbar = page.locator('.pdfs-selection-tools');

async function wheelUntilPage(target, direction) {
  for (let i = 0; i < 24; i += 1) {
    if (await pageNumber() === String(target)) return;
    await page.mouse.wheel(0, 80 * direction);
    await page.waitForTimeout(40);
  }
  await waitForPage(target);
}

async function waitForTextReady() {
  await page.waitForFunction(
    () => document.querySelector('.pdfs-sheet')?.dataset.textReady === 'true',
    null,
    { timeout: 30000 },
  );
}

async function selectSpan(needle) {
  const found = await page.evaluate((text) => window.__pdfStudioTest.findText(text), needle);
  if (!found) throw new Error('text was not found in the PDFium character index: ' + needle);
  await page.mouse.move(found.first.x + found.first.width / 2, found.first.y + found.first.height / 2);
  await page.mouse.down();
  await page.mouse.move(found.last.x + found.last.width / 2, found.last.y + found.last.height / 2, { steps: 15 });
  await page.mouse.up();
  await toolbar.waitFor({ timeout: 5000 });
}

async function fillCount(file, pageNumberToRead) {
  const bytes = new Uint8Array(await fs.readFile(file));
  const loadingTask = pdfjs.getDocument({ data: bytes, useSystemFonts: false });
  const doc = await loadingTask.promise;
  const page1 = await doc.getPage(pageNumberToRead);
  const operators = await page1.getOperatorList();
  let fills = 0;
  for (let index = 0; index < operators.fnArray.length; index += 1) {
    const fn = operators.fnArray[index];
    if (fn === pdfjs.OPS.fill || fn === pdfjs.OPS.eoFill) {
      fills += 1;
    } else if (fn === pdfjs.OPS.constructPath) {
      const packedOp = operators.argsArray[index][0];
      if (packedOp === pdfjs.OPS.fill || packedOp === pdfjs.OPS.eoFill) fills += 1;
    }
  }
  await loadingTask.destroy();
  return fills;
}

let failed = false;
try {
  step('open the demo; text selection is the built-in default with no separate tool button');
  await page.goto(base + '/');
  await page.waitForSelector('.pdfs-welcome');
  await page.setInputFiles('input[type=file]', demoPath);
  await page.waitForSelector('.pdfs-sheet');
  await page.waitForFunction(() => !document.querySelector('.pdfs-page-loading'));
  await page.waitForFunction(() => document.querySelectorAll('.pdfs-thumb').length === 3);
  await waitForTextReady();
  assert(await pageNumber() === '1', 'should start on page 1');
  const flowToolLabels = await page.locator('.pdfs-tool-btn[aria-pressed]').allTextContents();
  assert(flowToolLabels.length === 5 && !flowToolLabels.some((label) => /选字|选择/.test(label)),
    'selection should be built in; the toolbar keeps only the five drawing tools');

  step('hold the mouse on page 1, then scroll continuously across the page edge');
  const firstSpan = await page.evaluate(() => window.__pdfStudioTest.findText('这是一份用于体验'));
  assert(firstSpan, 'page 1 text was not found in the PDFium character index');
  await page.mouse.move(
    firstSpan.first.x + firstSpan.first.width / 2,
    firstSpan.first.y + firstSpan.first.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(
    firstSpan.last.x + firstSpan.last.width / 2,
    firstSpan.last.y + firstSpan.last.height / 2,
    { steps: 15 },
  );
  const firstSelection = await page.evaluate(() => window.__pdfStudioTest.getSelectionText());
  assert(firstSelection.includes('这是一份用于体验'), 'page 1 selection did not work');
  const stage = await page.locator('.pdfs-stage').boundingBox();
  if (!stage) throw new Error('stage has no bounding box');
  await page.mouse.wheel(0, 120);
  await page.waitForTimeout(120);
  assert(await pageNumber() === '1', 'one small wheel should not flip the whole page immediately');
  assert(await page.locator('.pdfs-neighbor[data-side="next"]').count() === 1,
    'the next page should be stacked directly below the active page');
  const nextTop = await page.locator('.pdfs-neighbor[data-side="next"]').evaluate(
    (node) => Math.round(node.getBoundingClientRect().top),
  );
  const activeBottom = await page.locator('.pdfs-sheet').evaluate(
    (node) => Math.round(node.getBoundingClientRect().bottom),
  );
  assert(nextTop > activeBottom && nextTop < 900, 'the next page should be visible in the same viewport');

  // Keep scrolling down through the shared scroll container until the next
  // page becomes the active, editable page. The browser scroll position must
  // be preserved across that promotion, not reset to the top.
  await wheelUntilPage(2, 1);
  await waitForPage(2);
  const continuousState = await page.evaluate(() => {
    const stage = document.querySelector('.pdfs-stage');
    const adjacent = [...document.querySelectorAll('.pdfs-neighbor[data-side]')].map((node) => node.dataset.side);
    return {
      scrollTop: stage?.scrollTop || 0,
      sheets: document.querySelectorAll('.pdfs-sheet-wrap').length,
      adjacent,
    };
  });
  assert(continuousState.scrollTop > 80,
    'promoting the next page should preserve the in-page scroll offset');
  assert(continuousState.sheets === 3 && continuousState.adjacent.length === 2,
    'all demo pages stay mounted, while only the active page and immediate neighbours are marked as adjacent');
  assert(continuousState.adjacent.includes('prev') && continuousState.adjacent.includes('next'),
    'page 2 should be bracketed by page 1 and page 3 in the scroll strip');
  await waitForTextReady();
  assert(await page.locator('.pdfs-sheet-caption').count() === 0, 'the old always-on canvas hint must stay removed');
  assert(await page.locator('.pdfs-selection-tools').count() === 1, 'a carried selection should keep the markup toolbar visible');
  assert((await page.evaluate(() => window.__pdfStudioTest.getSelectionText())).includes('这是一份用于体验'),
    'the page 1 part of the held selection should remain after the page switch');

  step('still holding, move onto page 2: one combined selection spans two pages');
  const secondSpan = await page.evaluate(() => window.__pdfStudioTest.findText('批注练习页'));
  assert(secondSpan, 'page 2 heading was not found in the PDFium character index');
  await page.mouse.move(
    secondSpan.last.x + secondSpan.last.width / 2,
    secondSpan.last.y + secondSpan.last.height / 2,
    { steps: 15 },
  );
  await page.waitForFunction(
    () => window.__pdfStudioTest.getSelectionText().includes('批注练习页'),
    null,
    { timeout: 5000 },
  );
  assert((await toolbar.innerText()).includes('跨 2 页'), 'toolbar should report a two-page selection');
  const combined = await page.evaluate(() => window.__pdfStudioTest.getSelectionText());
  assert(combined.includes('这是一份用于体验'), 'page 1 selection should be kept in the held drag');
  assert(combined.includes('批注练习页'), 'page 2 selection should be captured');
  // Regression: crossing the page edge must not extend the page-1 part to
  // the end of PDFium's text order. The mouse only reached the end of
  // 这是一份用于体验; words displayed later in the page (and captions that
  // happen to come after it in text order) must not become selected.
  assert(combined.startsWith(firstSelection.trim()),
    'the page 1 segment should remain exactly at the pointer-reached text');
  assert(!combined.includes('示例文档'),
    'crossing a page should not select unrelated text after the anchor page segment');
  // The anchor page is now a read-only neighbour. Its half of a carried
  // selection must stay visible there too, otherwise the selection looks as
  // if it covers only the new active page while the previous page silently
  // gains marks later.
  const overlayInk = await page.evaluate(() => {
    const count = (selector) => {
      const canvas = document.querySelector(selector);
      if (!canvas || !canvas.width || !canvas.height) return 0;
      const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
      let ink = 0;
      for (let i = 3; i < data.length; i += 4) if (data[i] > 8) ink += 1;
      return ink;
    };
    return { active: count('.pdfs-sheet .pdfs-overlay'), neighbour: count('.pdfs-neighbor-overlay') };
  });
  console.log('  selection overlay ink (active/neighbour):', overlayInk.active, overlayInk.neighbour);
  assert(overlayInk.active > 500, 'the active page should visibly draw its selection');
  assert(overlayInk.neighbour > 500, 'the carried selection should visibly stay on the previous page');
  await page.screenshot({ path: path.join(artifacts, 'text-cross-page.png') });
  await page.mouse.up();

  step('apply one highlight; both page regions are written as real PDF annotations');
  const before1 = await fillCount(demoPath, 1);
  const before2 = await fillCount(demoPath, 2);
  await page.locator('[data-markup-kind="highlight"]').click();
  await toolbar.waitFor({ state: 'detached', timeout: 5000 });
  await page.waitForFunction(() => document.querySelector('.pdfs-tab.is-active')?.dataset.dirty === 'true');
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('.pdfs-topbar button', { hasText: '下载' }).click(),
  ]);
  await download.saveAs(outPath);
  const after1 = await fillCount(outPath, 1);
  const after2 = await fillCount(outPath, 2);
  console.log('  fill operators page 1/2 before:', before1, before2, 'after:', after1, after2);
  assert(after1 > before1, 'page 1 should receive a highlight fill');
  assert(after2 > before2, 'page 2 should receive a highlight fill');

  step('scroll up across the page edge returns to the previous page');
  await page.mouse.move(stage.x + stage.width / 2, stage.y + stage.height / 2);
  await wheelUntilPage(1, -1);
  await waitForPage(1);
  await waitForTextReady();

  step('Ctrl + wheel zooms the page without changing page or browser zoom');
  const zoomPercent = async () => Number.parseInt(
    await page.locator('.pdfs-zoom-percent').innerText(),
    10,
  );
  const beforeZoom = await zoomPercent();
  const beforeBrowserDpr = await page.evaluate(() => window.devicePixelRatio);
  await page.evaluate(() => {
    window.__pdfStudioCtrlWheel = [];
    window.addEventListener('wheel', (event) => {
      if (event.ctrlKey) {
        window.__pdfStudioCtrlWheel.push({ deltaY: event.deltaY, defaultPrevented: event.defaultPrevented });
      }
    }, { passive: true });
  });
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -120);
  await page.keyboard.up('Control');
  await page.waitForFunction(
    (previous) => Number.parseInt(document.querySelector('.pdfs-zoom-percent')?.textContent || '0', 10) > previous,
    beforeZoom,
    { timeout: 5000 },
  );
  const zoomedIn = await zoomPercent();
  assert(zoomedIn > beforeZoom, 'Ctrl + wheel up should zoom in');
  assert(await pageNumber() === '1', 'Ctrl + wheel should not turn the page');
  assert(await page.evaluate(() => window.devicePixelRatio) === beforeBrowserDpr,
    'Ctrl + wheel should prevent the browser page zoom');
  const ctrlWheel = await page.evaluate(() => window.__pdfStudioCtrlWheel);
  assert(ctrlWheel.length >= 1 && ctrlWheel.some((item) => item.deltaY < 0 && item.defaultPrevented),
    'the page should consume Ctrl + wheel away from browser zoom');
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, 120);
  await page.keyboard.up('Control');
  await page.waitForFunction(
    (previous) => Number.parseInt(document.querySelector('.pdfs-zoom-percent')?.textContent || '0', 10) < previous,
    zoomedIn,
    { timeout: 5000 },
  );
  const zoomedOut = await zoomPercent();
  assert(Math.abs(zoomedOut - beforeZoom) <= 1, 'Ctrl + wheel down should zoom back out');
  assert(await pageNumber() === '1', 'zooming down should keep the current page');

  if (errors.length) throw new Error('browser errors: ' + errors.join(' | '));
  console.log('• Text scroll and cross-page selection E2E OK');
} catch (error) {
  failed = true;
  try {
    await page.screenshot({ path: path.join(artifacts, 'text-flow-failure.png') });
    console.error('FAILED page number:', await pageNumber().catch(() => '?'));
    console.error('FAILED toolbar:', await toolbar.innerText().catch(() => '(none)'));
  } catch { /* noop */ }
  console.error(error);
} finally {
  await browser.close();
}
process.exitCode = failed ? 1 : 0;
