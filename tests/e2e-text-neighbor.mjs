// Neighbour-page selection and annotation visibility regression.
// 1. A markup drawn on page 1 must remain visible after page 1 becomes a
//    read-only neighbour in the all-pages continuous strip.
// 2. Dragging on a visible neighbour must start selection in the SAME gesture
//    (no preliminary click to promote that page).
// 3. Starting a drag a few pixels beside the leading glyph must still anchor on
//    that glyph instead of refusing the selection (PDFium word gaps have empty
//    boxes and used to feel like random unselectable text).
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const dir = path.dirname(fileURLToPath(import.meta.url));
const artifacts = path.join(dir, 'artifacts');
await fs.mkdir(artifacts, { recursive: true });
const base = process.env.PDF_TEST_URL || 'http://127.0.0.1:7391';
const browser = await chromium.launch({
  executablePath: process.env.PDF_STUDIO_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  headless: true,
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
const assert = (condition, message) => { if (!condition) throw new Error(message); };
const number = () => page.locator('.pdfs-page-jump input').inputValue();
const stage = page.locator('.pdfs-stage');
let failed = false;

async function waitForPage(expected) {
  await page.waitForFunction(
    (value) => document.querySelector('.pdfs-page-jump input')?.value === String(value),
    expected,
    { timeout: 15000 },
  );
  await page.waitForFunction(
    () => document.querySelector('.pdfs-sheet')?.dataset.textReady === 'true',
    null,
    { timeout: 30000 },
  );
}

async function overlayInk(selector) {
  return page.evaluate((sel) => {
    const canvas = document.querySelector(sel);
    if (!canvas?.width || !canvas?.height) return -1;
    const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    let ink = 0;
    for (let i = 3; i < data.length; i += 4) if (data[i] > 8) ink += 1;
    return ink;
  }, selector);
}

async function jumpTo(value) {
  await page.locator('.pdfs-page-jump input').fill(String(value));
  await page.locator('.pdfs-page-jump input').press('Enter');
  await waitForPage(value);
}

try {
  await page.goto(base + '/');
  await page.waitForSelector('.pdfs-welcome');
  await page.setInputFiles('input[type=file]', path.join(dir, 'demo.pdf'));
  await waitForPage(1);

  console.log('• mark a selection on page 1, then promote page 2');
  const heading = await page.evaluate(() => window.__pdfStudioTest.findText('这是一份用于体验'));
  assert(heading, 'page-1 paragraph was not indexed');
  await page.mouse.move(heading.first.x + heading.first.width / 2, heading.first.y + heading.first.height / 2);
  await page.mouse.down();
  await page.mouse.move(heading.last.x + heading.last.width / 2, heading.last.y + heading.last.height / 2, { steps: 12 });
  await page.mouse.up();
  await page.locator('.pdfs-selection-tools [data-markup-kind="highlight"]').click();
  await page.waitForFunction(() => window.__pdfStudioTest.getSelectionText() === '');
  const id1 = await page.locator('.pdfs-sheet').getAttribute('data-page-id');
  const activeInk = await overlayInk('.pdfs-sheet-wrap[data-page-id="' + id1 + '"] .pdfs-overlay');
  assert(activeInk > 50, 'the active page overlay should contain the new highlight');

  for (let i = 0; i < 30 && await number() !== '2'; i += 1) {
    await page.mouse.wheel(0, 120);
    await page.waitForTimeout(55);
  }
  await waitForPage(2);
  const id2 = await page.locator('.pdfs-sheet').getAttribute('data-page-id');
  const neighborInk = await overlayInk('.pdfs-sheet-wrap[data-page-id="' + id1 + '"] .pdfs-neighbor-overlay');
  assert(neighborInk > 50, 'page 1 lost its highlight after becoming a neighbour: ink=' + neighborInk);
  console.log('  visible neighbour annotation ink:', neighborInk);

  console.log('• start a multi-word drag on a visible neighbour without clicking first');
  const target = await page.evaluate(() => window.__pdfStudioTest.findText('批注练习页'));
  assert(target, 'page-2 heading was not indexed');
  const sheet2 = await page.locator('.pdfs-sheet').boundingBox();
  const rel = {
    x1: (target.first.x + target.first.width / 2 - sheet2.x) / sheet2.width,
    y1: (target.first.y + target.first.height / 2 - sheet2.y) / sheet2.height,
    x2: (target.last.x + target.last.width / 2 - sheet2.x) / sheet2.width,
    y2: (target.last.y + target.last.height / 2 - sheet2.y) / sheet2.height,
  };
  await jumpTo(1);
  await page.waitForTimeout(350);
  await stage.evaluate((el) => { el.scrollTop = 260; });
  await page.waitForTimeout(180);
  assert(await number() === '1', 'the test should expose page 2 while page 1 is still the active page');

  const neighborBox = await page.locator('.pdfs-sheet-wrap[data-page-id="' + id2 + '"]').boundingBox();
  assert(neighborBox && neighborBox.y < 900 && neighborBox.y + neighborBox.height > 100,
    'page 2 should visibly overlap the viewport before the drag: ' + JSON.stringify(neighborBox));
  await page.mouse.move(neighborBox.x + rel.x1 * neighborBox.width, neighborBox.y + rel.y1 * neighborBox.height);
  await page.mouse.down();
  await page.waitForTimeout(140);
  await page.mouse.move(
    neighborBox.x + rel.x2 * neighborBox.width,
    neighborBox.y + rel.y2 * neighborBox.height,
    { steps: 12 },
  );
  await page.waitForTimeout(120);
  await page.mouse.up();
  await page.waitForFunction(
    () => (window.__pdfStudioTest?.getSelectionText() || '').includes('批注练习页'),
    null,
    { timeout: 5000 },
  );
  assert(await number() === '2', 'starting a drag on the neighbour should promote it automatically');
  assert(await page.locator('.pdfs-selection-tools').count() === 1,
    'the selection toolbar should survive the synthetic click after the drag');
  await page.waitForTimeout(100);
  assert((await page.evaluate(() => window.__pdfStudioTest.getSelectionText())).includes('批注练习页'),
    'selection was cleared immediately after releasing the drag');
  await page.screenshot({ path: path.join(artifacts, 'text-neighbor-drag.png') });

  console.log('• start a drag just outside the first glyph instead of on its ink');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => window.__pdfStudioTest.getSelectionText() === '');
  const body = await page.evaluate(() => window.__pdfStudioTest.findText('好的阅读'));
  assert(body, 'page-2 lead phrase was not indexed');
  await page.mouse.move(body.first.x - 3, body.first.y + body.first.height / 2);
  await page.mouse.down();
  await page.mouse.move(body.last.x + body.last.width / 2, body.last.y + body.last.height / 2, { steps: 12 });
  await page.mouse.up();
  await page.waitForFunction(
    () => (window.__pdfStudioTest?.getSelectionText() || '').includes('好的阅读'),
    null,
    { timeout: 5000 },
  );
  const partial = await page.evaluate(() => window.__pdfStudioTest.getSelectionText());
  assert(partial.startsWith('好的阅读'), 'leading glyph was dropped from the selection: ' + JSON.stringify(partial.slice(0, 20)));
  assert(errors.length === 0, 'unexpected page errors: ' + errors.join('; '));
  console.log('• neighbour-page rendering, same-gesture selection and edge hit-test E2E OK');
} catch (error) {
  failed = true;
  await page.screenshot({ path: path.join(artifacts, 'text-neighbor-failure.png') }).catch(() => {});
  throw error;
} finally {
  await browser.close();
  if (failed) process.exitCode = 1;
}
