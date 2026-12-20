// Page raster cache regression: zoom and page revisits must reuse the bitmap.
// Requires the local UI harness: `npm run test:ui:server`.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const dir = path.dirname(fileURLToPath(import.meta.url));
const base = process.env.PDF_TEST_URL || 'http://127.0.0.1:7391';
const demoPath = path.join(dir, 'demo.pdf');
const artifacts = path.join(dir, 'artifacts');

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
const zoomText = () => page.locator('.pdfs-zoom-percent').innerText();

async function waitReady(number) {
  await page.waitForFunction((expected) => {
    const sheet = document.querySelector('.pdfs-sheet');
    if (!sheet || sheet.getAttribute('aria-label') !== `第 ${expected} 页预览`) return false;
    const canvas = sheet.querySelector('.pdfs-page-canvas');
    if (!canvas || getComputedStyle(canvas).visibility !== 'visible') return false;
    if (document.querySelector('.pdfs-page-loading')) return false;
    return sheet.dataset.textReady === 'true';
  }, number, { timeout: 60000 });
}

async function raster() {
  return page.locator('.pdfs-sheet .pdfs-page-canvas').evaluate((canvas) => ({
    width: canvas.width,
    height: canvas.height,
    source: canvas.dataset.rasterSource,
    cssWidth: Number.parseFloat(canvas.style.width),
    cssHeight: Number.parseFloat(canvas.style.height),
  }));
}

let failed = false;
try {
  step('open the demo and wait for the first raster');
  await page.goto(base + '/');
  await page.waitForSelector('.pdfs-welcome');
  await page.setInputFiles('input[type=file]', demoPath);
  await waitReady(1);
  const initial = await raster();
  console.log('  initial:', JSON.stringify(initial));
  assert(initial.source === 'fresh' || initial.source === 'cache', 'first visit should have a raster bitmap');
  assert(initial.width >= Math.round(initial.cssWidth * 1.5), 'bitmap should use at least 1.5x quality');
  await page.screenshot({ path: path.join(artifacts, 'render-cache-before-zoom.png') });

  step('zoom reuses the existing bitmap without showing a loading state');
  await page.evaluate(() => {
    window.__pdfCacheLoadingSeen = false;
    window.__pdfCacheObserver = new MutationObserver(() => {
      if (document.querySelector('.pdfs-page-loading')) window.__pdfCacheLoadingSeen = true;
    });
    window.__pdfCacheObserver.observe(document.body, { childList: true, subtree: true });
  });
  const beforeZoom = await zoomText();
  let started = Date.now();
  await page.getByRole('button', { name: '放大', exact: true }).click();
  await page.waitForFunction((previous) => document.querySelector('.pdfs-zoom-percent')?.textContent?.trim() !== previous, beforeZoom);
  await waitReady(1);
  const zoomed = await raster();
  const zoomMs = Date.now() - started;
  assert(zoomed.width === initial.width && zoomed.height === initial.height, 'zoom must not change the raster size');
  assert(zoomed.cssWidth > initial.cssWidth, 'zoom should increase the displayed size');
  assert(zoomed.source === 'cache', 'zoom should draw from the bitmap cache');
  assert(await page.evaluate(() => !window.__pdfCacheLoadingSeen), 'zoom should not show the page loading indicator');
  await page.screenshot({ path: path.join(artifacts, 'render-cache-after-zoom.png') });

  step('the next page rasters once, then revisiting it uses the cache');
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await waitReady(2);
  const second = await raster();
  await page.getByRole('button', { name: '上一页', exact: true }).click();
  started = Date.now();
  await waitReady(1);
  const revisit = await raster();
  const revisitMs = Date.now() - started;
  assert(revisit.source === 'cache', 'revisiting page 1 should reuse its bitmap');
  assert(revisit.width >= initial.width && revisit.height >= initial.height, 'revisit should keep at least the first-view bitmap density');
  assert(Math.abs(revisit.cssWidth - zoomed.cssWidth) < 0.01, 'revisit should keep the display size');

  step('resizing changes fit width but reuses the raster');
  const beforeFit = await zoomText();
  await page.locator('.pdfs-fit-btn').click();
  await page.waitForFunction((previous) => document.querySelector('.pdfs-zoom-percent')?.textContent?.trim() !== previous, beforeFit);
  await waitReady(1);
  const fitted = await raster();
  assert(fitted.source === 'cache', 'switching to fit mode should reuse the page bitmap');
  const beforeResize = await zoomText();
  await page.setViewportSize({ width: 1120, height: 720 });
  await page.waitForFunction((previous) => document.querySelector('.pdfs-zoom-percent')?.textContent?.trim() !== previous, beforeResize);
  await waitReady(1);
  const resized = await raster();
  console.log('  resized:', JSON.stringify(resized));
  assert(resized.source === 'cache', 'fit-width resize should reuse the page bitmap');
  assert(resized.width === initial.width && resized.height === initial.height, 'resize must not change the raster size');

  step('zooming past 150% upgrades the bitmap to stay crisp');
  while (Number.parseFloat(await zoomText()) < 190) {
    await page.getByRole('button', { name: '放大', exact: true }).click();
    await page.waitForTimeout(40);
  }
  await page.waitForFunction((initialWidth) => {
    const canvas = document.querySelector('.pdfs-sheet .pdfs-page-canvas');
    if (!canvas || document.querySelector('.pdfs-page-loading')) return false;
    const scale = Number(canvas.dataset.rasterScale || 0);
    return scale >= 1.75 && canvas.width >= Math.round(initialWidth * 1.3);
  }, initial.width, { timeout: 30000 });
  const highZoom = await raster();
  const highZoomPercent = await zoomText();
  console.log('  high zoom:', highZoomPercent, JSON.stringify(highZoom));
  assert(highZoom.width >= initial.width * 1.3, 'high zoom should rasterise a denser bitmap');
  assert(highZoom.cssWidth > zoomed.cssWidth * 1.5, 'high zoom should enlarge the displayed page');
  assert(highZoom.source === 'cache' || highZoom.source === 'fresh', 'high zoom should keep a visible raster');
  await page.screenshot({ path: path.join(artifacts, 'render-cache-high-zoom.png') });

  assert(errors.length === 0, 'browser errors: ' + errors.join(' | '));
  console.log(JSON.stringify({ initial, zoomed, zoomMs, second, revisit, revisitMs, fitted, resized, highZoom, highZoomPercent }, null, 2));
  console.log('RENDER CACHE OK');
} catch (error) {
  failed = true;
  await page.screenshot({ path: path.join(artifacts, 'render-cache-failure.png') }).catch(() => {});
  console.error(error.stack || error);
} finally {
  await context.close();
  await browser.close();
  if (failed) process.exitCode = 1;
}
