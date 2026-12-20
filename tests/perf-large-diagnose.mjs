// Diagnostics for the large-document rendering path. Not part of the normal
// regression suite: it reports measured timings and raster density together.
import { chromium } from 'playwright-core';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const base = process.env.PDF_STUDIO_TEST_URL || 'http://127.0.0.1:7391';
const pdf = process.env.PDF_STUDIO_PERF_PDF || path.join(here, 'datasets', 'large-20mb.pdf');
const dpr = Number(process.env.DPR || 1);

const browser = await chromium.launch({
  executablePath: process.env.PDF_STUDIO_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  headless: true,
  args: ['--no-sandbox'],
});
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: dpr });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (error) => errors.push(String(error)));

function ms() { return Math.round(performance.now()); }
async function waitReady() {
  await page.waitForFunction(() => {
    const sheet = document.querySelector('.pdfs-sheet');
    const canvas = sheet?.querySelector('.pdfs-page-canvas');
    return Boolean(canvas) && getComputedStyle(canvas).visibility === 'visible'
      && !document.querySelector('.pdfs-page-loading')
      && canvas.dataset.rasterSource !== 'preview'
      && document.querySelectorAll('.pdfs-text-layer span').length > 0;
  }, null, { timeout: 120000 });
}
async function snapshot(label, elapsed) {
  const state = await page.evaluate(() => {
    const c = document.querySelector('.pdfs-page-canvas');
    const r = c.getBoundingClientRect();
    return {
      zoom: document.querySelector('.pdfs-zoom-percent')?.textContent?.trim(),
      page: document.querySelector('.pdfs-sheet')?.getAttribute('aria-label'),
      css: [Math.round(r.width), Math.round(r.height)],
      pixels: [c.width, c.height],
      density: +(c.width / r.width).toFixed(3),
      rasterScale: c.dataset.rasterScale,
      rasterSource: c.dataset.rasterSource,
      textSpans: document.querySelectorAll('.pdfs-text-layer span').length,
    };
  });
  console.log(JSON.stringify({ label, elapsed, ...state }));
  return state;
}
async function clickZoom(name) {
  const before = await page.locator('.pdfs-zoom-percent').innerText();
  await page.getByRole('button', { name, exact: true }).click();
  await page.waitForFunction((previous) => document.querySelector('.pdfs-zoom-percent')?.textContent?.trim() !== previous, before, { timeout: 15000 });
}

try {
  await page.goto(base + '/', { waitUntil: 'load' });
  await page.waitForSelector('.pdfs-welcome');
  const t0 = performance.now();
  await page.setInputFiles('input[type=file]', pdf);
  await page.waitForSelector('.pdfs-sheet', { timeout: 120000 });
  console.log(JSON.stringify({ label: 'sheet', elapsed: ms() - t0 }));
  await waitReady();
  await snapshot('first-page', ms() - t0);
  await page.waitForFunction(() => { const s = document.querySelector('.pdfs-summary-text'); return s && s.textContent.trim().length > 0; }, null, { timeout: 120000 });
  await snapshot('summary', ms() - t0);
  await page.waitForTimeout(900);

  for (const [label, pageNumber] of [['jump-complex-page3', 3], ['jump-page5', 5], ['jump-page20', 20]]) {
    const t = performance.now();
    await page.locator('.pdfs-page-jump input').fill(String(pageNumber));
    await page.locator('.pdfs-page-jump input').press('Enter');
    await page.waitForFunction((n) => document.querySelector('.pdfs-sheet')?.getAttribute('aria-label') === `第 ${n} 页预览`, pageNumber, { timeout: 30000 });
    await waitReady();
    await snapshot(label, ms() - t);
  }

  const jump20 = await page.locator('.pdfs-page-jump input').inputValue();
  console.log(JSON.stringify({ label: 'jump-field-after-page20', jump20 }));
  await page.getByRole('button', { name: '上一页', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.pdfs-sheet')?.getAttribute('aria-label') === '第 19 页预览', null, { timeout: 30000 });
  let t = performance.now();
  await waitReady();
  await snapshot('previous-page-19', ms() - t);

  await page.locator('.pdfs-page-jump input').fill('1');
  await page.locator('.pdfs-page-jump input').press('Enter');
  await page.waitForFunction(() => document.querySelector('.pdfs-sheet')?.getAttribute('aria-label') === '第 1 页预览', null, { timeout: 30000 });
  await waitReady();
  await page.waitForTimeout(900);
  for (let i = 0; i < 7; i += 1) {
    t = performance.now();
    await clickZoom('放大');
    await waitReady();
    await snapshot(`zoom-step-${i + 1}`, ms() - t);
  }
  console.log(JSON.stringify({ label: 'errors', errors }));
} catch (error) {
  await page.screenshot({ path: path.join(here, 'artifacts', 'perf-large-diagnose-failure.png') }).catch(() => {});
  console.error(error);
  console.error(errors);
  process.exitCode = 1;
} finally {
  await browser.close();
}
