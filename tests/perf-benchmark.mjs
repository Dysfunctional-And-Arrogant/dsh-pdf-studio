// Repeatable browser benchmark for the PDF Studio hot paths.
// Usage: node tests/perf-benchmark.mjs --out artifacts/perf-before.json
// Optional: PDF_STUDIO_PERF_PDF=C:\path\to\long-document.pdf
import { chromium } from 'playwright-core';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const artifacts = path.join(__dirname, 'artifacts');
await fs.mkdir(artifacts, { recursive: true });
const args = process.argv.slice(2);
const outIndex = args.indexOf('--out');
const outPath = outIndex >= 0 ? path.resolve(args[outIndex + 1]) : path.join(artifacts, 'perf-result.json');
const base = process.env.PDF_STUDIO_TEST_URL || 'http://127.0.0.1:7391';
const pdfPath = process.env.PDF_STUDIO_PERF_PDF || path.join(__dirname, 'demo.pdf');

const browser = await chromium.launch({
  executablePath: process.env.PDF_STUDIO_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  headless: true,
  args: ['--no-sandbox'],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const errors = [];
page.on('pageerror', (error) => errors.push(String(error?.stack || error)));
page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
await page.addInitScript(() => {
  window.__perfLongTasks = [];
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      window.__perfLongTasks.push({ start: Math.round(entry.startTime), duration: Math.round(entry.duration) });
    }
  }).observe({ entryTypes: ['longtask'] });
});

const round = (value) => Math.round(value);
const takeLongTasks = async () => page.evaluate(() => {
  const list = window.__perfLongTasks || [];
  window.__perfLongTasks = [];
  return { count: list.length, total: Math.round(list.reduce((sum, x) => sum + x.duration, 0)), max: Math.round(Math.max(0, ...list.map((x) => x.duration))) };
});

async function waitForPageReady(pageNumber) {
  await page.waitForFunction((n) => {
    const sheet = document.querySelector('.pdfs-sheet');
    if (!sheet || sheet.getAttribute('aria-label') !== `第 ${n} 页预览`) return false;
    const canvas = sheet.querySelector('.pdfs-page-canvas');
    if (!canvas || getComputedStyle(canvas).visibility !== 'visible') return false;
    return !document.querySelector('.pdfs-page-loading');
  }, pageNumber, { timeout: 60000 });
  await page.waitForFunction(() => document.querySelectorAll('.pdfs-text-layer span').length > 0, null, { timeout: 60000 });
}
async function waitForZoomCycle(pageNumber, previousZoom) {
  await page.waitForFunction(({ n, previousZoom }) => {
    const sheet = document.querySelector('.pdfs-sheet');
    const zoom = document.querySelector('.pdfs-zoom-percent')?.textContent?.trim();
    if (!zoom || zoom === previousZoom) return false;
    if (!sheet || sheet.getAttribute('aria-label') !== `第 ${n} 页预览`) return false;
    const canvas = sheet.querySelector('.pdfs-page-canvas');
    if (!canvas || getComputedStyle(canvas).visibility !== 'visible') return false;
    return !document.querySelector('.pdfs-page-loading');
  }, { n: pageNumber, previousZoom }, { timeout: 60000 });
  await page.waitForFunction(() => document.querySelectorAll('.pdfs-text-layer span').length > 0, null, { timeout: 60000 });
}
const readMetrics = () => page.evaluate(() => {
  const nav = performance.getEntriesByType('navigation')[0];
  const resources = performance.getEntriesByType('resource');
  const client = resources.find((item) => /\/client\.js(?:$|\?)/.test(item.name));
  return {
    nav: nav ? {
      domContentLoaded: Math.round(nav.domContentLoadedEventEnd),
      load: Math.round(nav.loadEventEnd),
      responseEnd: Math.round(nav.responseEnd),
    } : null,
    clientResource: client ? {
      duration: Math.round(client.duration),
      encodedBodySize: client.encodedBodySize,
      decodedBodySize: client.decodedBodySize,
    } : null,
    initialLongTasks: window.__perfLongTasks ? window.__perfLongTasks.length : null,
    dpr: window.devicePixelRatio,
  };
});

const result = { startedAt: new Date().toISOString(), pdfPath, steps: {}, longTasks: {}, errors };

try {
  let t = performance.now();
  await page.goto(`${base}/`, { waitUntil: 'load' });
  await page.waitForSelector('.pdfs-welcome', { timeout: 60000 });
  result.steps.bootToWelcome = round(performance.now() - t);
  result.navigation = await readMetrics();
  result.longTasks.boot = await takeLongTasks();

  t = performance.now();
  await page.setInputFiles('input[type=file]', pdfPath);
  await page.waitForSelector('.pdfs-sheet', { timeout: 120000 });
  result.steps.openToSheet = round(performance.now() - t);
  await waitForPageReady(1);
  result.steps.openToFirstPage = round(performance.now() - t);
  result.longTasks.open = await takeLongTasks();
  result.pdf = await page.evaluate(() => ({
    tabs: document.querySelectorAll('.pdfs-tab').length,
    header: document.querySelector('.pdfs-tab-main')?.innerText?.trim() || null,
    pageLabel: document.querySelector('.pdfs-sheet')?.getAttribute('aria-label') || null,
    thumbnailCanvases: [...document.querySelectorAll('.pdfs-thumb-canvas')].filter((c) => c.width > 1).length,
    placeholderThumbs: document.querySelectorAll('.pdfs-thumb-skeleton').length,
  }));

  t = performance.now();
  await page.waitForSelector('.pdfs-summary-text', { timeout: 120000 });
  result.steps.summaryAfterOpen = round(performance.now() - t);
  result.longTasks.summary = await takeLongTasks();

  t = performance.now();
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await waitForPageReady(2);
  result.steps.nextPage = round(performance.now() - t);
  result.longTasks.nextPage = await takeLongTasks();

  t = performance.now();
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await waitForPageReady(3);
  result.steps.nextPageWarm = round(performance.now() - t);
  result.longTasks.nextPageWarm = await takeLongTasks();

  const zoomBefore = (await page.locator('.pdfs-zoom-percent').innerText()).trim();
  t = performance.now();
  await page.getByRole('button', { name: '放大', exact: true }).click();
  await waitForZoomCycle(3, zoomBefore);
  result.steps.zoomIn = round(performance.now() - t);
  result.zoom = { before: zoomBefore, after: (await page.locator('.pdfs-zoom-percent').innerText()).trim() };
  result.longTasks.zoomIn = await takeLongTasks();

  // Editing: add a text annotation, then measure the update and a full download.
  await page.locator('.pdfs-tool-btn[title^="文本"]').click();
  await page.waitForFunction(() => !document.querySelector('.pdfs-page-loading'));
  const sheetBox = await page.locator('.pdfs-sheet').boundingBox();
  t = performance.now();
  await page.mouse.click(sheetBox.x + sheetBox.width * 0.55, sheetBox.y + sheetBox.height * 0.62);
  await page.waitForSelector('#pdfs-annotation-text', { timeout: 60000 });
  result.steps.addTextClick = round(performance.now() - t);
  result.longTasks.addText = await takeLongTasks();
  await page.locator('#pdfs-annotation-text').fill('性能基准测试文字');
  t = performance.now();
  await page.waitForFunction(() => {
    const c = document.querySelector('.pdfs-page-canvas');
    return Boolean(c) && !document.querySelector('.pdfs-page-loading');
  });
  result.steps.typingReflow = round(performance.now() - t);
  result.longTasks.typing = await takeLongTasks();

  t = performance.now();
  const downloadPromise = page.waitForEvent('download', { timeout: 180000 });
  await page.locator('.pdfs-topbar button', { hasText: '下载' }).click();
  const download = await downloadPromise;
  const downloadedPath = path.join(artifacts, 'perf-download.pdf');
  await download.saveAs(downloadedPath);
  result.steps.downloadWithText = round(performance.now() - t);
  result.download = { file: path.basename(download.suggestedFilename()), bytes: (await fs.stat(downloadedPath)).size };
  result.longTasks.download = await takeLongTasks();

  t = performance.now();
  await page.setViewportSize({ width: 1000, height: 800 });
  await page.waitForFunction(() => {
    const sheet = document.querySelector('.pdfs-sheet');
    return sheet && !document.querySelector('.pdfs-page-loading');
  });
  // We are on the text tool here, so the selectable text layer is not mounted.
  // Give the renderer one paint to settle before sampling the resize cost.
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.waitForTimeout(300);
  result.steps.resizeViewport = round(performance.now() - t);
  result.longTasks.resize = await takeLongTasks();

  result.errors = errors;
  await fs.writeFile(outPath, JSON.stringify(result, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify(result, null, 2));
  console.log('PERF RESULT ' + outPath);
  if (errors.length) process.exitCode = 1;
} catch (error) {
  await page.screenshot({ path: path.join(artifacts, 'perf-failure.png') }).catch(() => {});
  console.error(error);
  console.error('browser errors:', errors);
  await fs.writeFile(outPath, JSON.stringify(result, null, 2) + '\n', 'utf8');
  process.exitCode = 1;
} finally {
  await browser.close();
}
