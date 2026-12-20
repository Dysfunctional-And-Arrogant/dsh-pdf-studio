// Ctrl+click PDF link navigation regression for the built client.
// Requires `npm run test:ui:server` (or the equivalent --hold command).
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';

const dir = path.dirname(fileURLToPath(import.meta.url));
const artifacts = path.join(dir, 'artifacts');
await fs.mkdir(artifacts, { recursive: true });
const base = process.env.PDF_TEST_URL || 'http://127.0.0.1:7391';
const source = path.join(dir, 'datasets', 'chiu-26mb.pdf');

const loadingTask = pdfjs.getDocument({ data: new Uint8Array(await fs.readFile(source)), verbosity: 0 });
const pdf = await loadingTask.promise;
const firstPage = await pdf.getPage(1);
const annotations = (await firstPage.getAnnotations({ intent: 'display' })).filter((item) => item.subtype === 'Link');
const internal = annotations.find((item) => item.dest && item.rect);
if (!internal) throw new Error('fixture page 1 has no internal link');
let destination = typeof internal.dest === 'string' ? await pdf.getDestination(internal.dest) : internal.dest;
const targetIndex = typeof destination?.[0] === 'number' ? destination[0] : await pdf.getPageIndex(destination[0]);
const external = annotations.find((item) => item.url && /^https?:/i.test(item.url));
if (!external) throw new Error('fixture page 1 has no external URL link');

async function fractionRect(annotation) {
  const viewport = firstPage.getViewport({ scale: 1, rotation: firstPage.rotate });
  const [ax, ay] = viewport.convertToViewportPoint(annotation.rect[0], annotation.rect[1]);
  const [bx, by] = viewport.convertToViewportPoint(annotation.rect[2], annotation.rect[3]);
  const x1 = Math.min(ax, bx);
  const x2 = Math.max(ax, bx);
  const y1 = Math.min(ay, by);
  const y2 = Math.max(ay, by);
  return {
    cx: (Math.min(x1, x2) + Math.max(x1, x2)) / 2 / viewport.width,
    cy: (Math.min(y1, y2) + Math.max(y1, y2)) / 2 / viewport.height,
  };
}
const internalFraction = await fractionRect(internal);
const externalFraction = await fractionRect(external);

const browser = await chromium.launch({
  executablePath: process.env.PDF_STUDIO_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  headless: true,
});
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
page.on('pageerror', (error) => errors.push('pageerror: ' + error.message));

const assert = (condition, message) => { if (!condition) throw new Error(message); };
const step = (label) => console.log('•', label);
const pageNumber = async () => Number(await page.locator('.pdfs-page-jump input').inputValue());
const pointFor = async (fraction) => {
  const box = await page.locator('.pdfs-overlay').boundingBox();
  if (!box) throw new Error('PDF overlay is not visible');
  return { x: box.x + box.width * fraction.cx, y: box.y + box.height * fraction.cy };
};

try {
  await page.goto(base, { waitUntil: 'domcontentloaded' });
  step('open chiu-26mb.pdf and wait for the PDFium text index');
  await page.setInputFiles('input[type=file]', source);
  await page.waitForFunction(() => document.querySelector('.pdfs-sheet')?.dataset.textReady === 'true', null, { timeout: 60000 });
  assert(await pageNumber() === 1, 'the fixture must start on page 1');
  await page.screenshot({ path: path.join(artifacts, 'links-before.png') });

  step('hovering a link shows the hand cursor only while Ctrl is held');
  const overlay = page.locator('.pdfs-overlay');
  const internalPoint = await pointFor(internalFraction);
  await page.mouse.move(internalPoint.x, internalPoint.y);
  await page.waitForTimeout(180);
  const normalCursor = await overlay.evaluate((el) => getComputedStyle(el).cursor);
  assert(normalCursor !== 'pointer', 'a link hover without Ctrl must not use the hand cursor');
  await page.keyboard.down('Control');
  await page.waitForTimeout(180);
  const ctrlCursor = await overlay.evaluate((el) => getComputedStyle(el).cursor);
  assert(ctrlCursor === 'pointer', 'Ctrl+hover over linked text must use the hand cursor');
  await page.keyboard.up('Control');
  await page.waitForTimeout(180);
  const afterCtrlCursor = await overlay.evaluate((el) => getComputedStyle(el).cursor);
  assert(afterCtrlCursor !== 'pointer', 'releasing Ctrl must restore the selection cursor');
  console.log(`  cursors: normal=${normalCursor}, Ctrl=${ctrlCursor}, after=${afterCtrlCursor}`);

  step('plain click on the internal link does not navigate');
  await page.mouse.click(internalPoint.x, internalPoint.y);
  await page.waitForTimeout(350);
  assert(await pageNumber() === 1, 'a plain click must leave link navigation to Ctrl+click');

  step('Ctrl+click an internal named destination jumps to its target page');
  await page.keyboard.down('Control');
  await page.mouse.click(internalPoint.x, internalPoint.y);
  await page.keyboard.up('Control');
  await page.waitForFunction((expected) => document.querySelector('.pdfs-page-jump input')?.value === String(expected), targetIndex + 1, { timeout: 30000 });
  await page.waitForFunction(() => document.querySelector('.pdfs-sheet')?.dataset.textReady === 'true', null, { timeout: 60000 });
  await page.screenshot({ path: path.join(artifacts, 'links-after-internal.png') });
  console.log(`  jumped from page 1 to page ${targetIndex + 1}`);

  step('jump back to page 1, then Ctrl+click an external https link opens a tab');
  const jump = page.locator('.pdfs-page-jump input');
  await jump.fill('1');
  await jump.press('Enter');
  await page.waitForFunction(() => document.querySelector('.pdfs-page-jump input')?.value === '1');
  await page.waitForFunction(() => document.querySelector('.pdfs-sheet')?.dataset.textReady === 'true', null, { timeout: 60000 });
  const externalPoint = await pointFor(externalFraction);
  const popupPromise = context.waitForEvent('page', { timeout: 15000 });
  await page.keyboard.down('Control');
  await page.mouse.click(externalPoint.x, externalPoint.y);
  await page.keyboard.up('Control');
  const popup = await popupPromise;
  await popup.waitForURL(/^https?:/i, { timeout: 15000 }).catch(() => {});
  const popupUrl = popup.url();
  const expectedHost = new URL(external.url).hostname.replace(/^www\./, '');
  const popupHost = new URL(popupUrl).hostname.replace(/^www\./, '');
  assert(popupHost === expectedHost || popupHost === 'nature.com', `external link opened an unexpected URL: ${popupUrl}`);
  console.log('  opened external link:', popupUrl);
  await popup.close();

  assert(errors.length === 0, 'browser console errors: ' + errors.join(' | '));
  console.log('E2E LINK OK');
} catch (error) {
  await page.screenshot({ path: path.join(artifacts, 'links-failure.png') }).catch(() => {});
  throw error;
} finally {
  await loadingTask.destroy();
  await browser.close();
}
