// Regression for two fast-interaction bugs:
//   1. a page-boundary scroll inside the post-promotion guard was swallowed;
//   2. Ctrl+wheel restarted PDFium (and cleared the text index) on every tick.
// Requires the local UI harness: `npm run test:ui:server`.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const dir = path.dirname(fileURLToPath(import.meta.url));
const artifacts = path.join(dir, 'artifacts');
const base = process.env.PDF_TEST_URL || 'http://127.0.0.1:7391';
const demoPath = path.join(dir, 'demo.pdf');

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

async function waitForReady() {
  await page.waitForSelector('.pdfs-page-canvas', { state: 'visible' });
  await page.waitForFunction(() => {
    const canvas = document.querySelector('.pdfs-page-canvas');
    return canvas && getComputedStyle(canvas).visibility === 'visible'
      && !document.querySelector('.pdfs-page-loading')
      && document.querySelector('.pdfs-sheet')?.dataset.textReady === 'true';
  }, null, { timeout: 30000 });
}

let failed = false;
try {
  await page.goto(base + '/');
  await page.waitForSelector('.pdfs-welcome');
  await page.setInputFiles('input[type=file]', demoPath);
  await waitForReady();
  await page.waitForFunction(
    () => document.querySelector('.pdfs-neighbor[data-side="next"] canvas')?.dataset.ready === 'true',
    null,
    { timeout: 30000 },
  );

  step('scroll just past page 1; page 2 promotes and the guard is now active');
  const box = await page.locator('.pdfs-stage').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let i = 0; i < 20 && await pageNumber() !== '2'; i += 1) {
    await page.mouse.wheel(0, 80);
    await page.waitForTimeout(40);
  }
  assert(await pageNumber() === '2', 'the initial wheel burst should promote page 2');
  await waitForReady();

  step('cross another boundary inside the 220 ms guard WITHOUT another input');
  await page.evaluate(() => {
    const stage = document.querySelector('.pdfs-stage');
    // Jump to the maximum scroll position so the active sheet is well past
    // the bottom boundary. This also fires a real native scroll event.
    stage.scrollTop = stage.scrollHeight;
  });
  const t0 = Date.now();
  await page.waitForFunction(
    () => document.querySelector('.pdfs-page-jump input')?.value === '3',
    null,
    { timeout: 1400, polling: 'raf' },
  );
  console.log(`  guard-deferred promotion took ${Date.now() - t0} ms (no extra wheel)`);
  await waitForReady();
  assert(await pageNumber() === '3', 'the deferred boundary check should promote page 3');

  step('return to page 1 and install observers for one Ctrl+wheel zoom burst');
  await page.locator('.pdfs-page-jump input').fill('1');
  await page.locator('.pdfs-page-jump input').press('Enter');
  await page.waitForFunction(() => document.querySelector('.pdfs-page-jump input')?.value === '1');
  await waitForReady();
  await page.waitForFunction(
    () => document.querySelector('.pdfs-neighbor[data-side="next"] canvas')?.dataset.ready === 'true',
    null,
    { timeout: 30000 },
  );
  await page.evaluate(() => {
    const readZoom = () => Number.parseInt(document.querySelector('.pdfs-zoom-percent').textContent, 10);
    const diag = window.__zoomDiag = {
      wheelEvents: [],
      zoomChanges: [],
      previewFrames: 0,
      loadingFrames: 0,
      textlessFrames: 0,
      samples: 0,
      initialZoom: readZoom(),
    };
    window.addEventListener('wheel', (event) => {
      if (event.ctrlKey) diag.wheelEvents.push({ t: performance.now(), deltaY: event.deltaY });
    }, { passive: true });
    new MutationObserver(() => {
      const value = readZoom();
      if (value !== diag.zoomChanges.at(-1)?.value) {
        diag.zoomChanges.push({ t: performance.now(), value });
      }
    }).observe(document.querySelector('.pdfs-zoom-percent'), {
      childList: true, characterData: true, subtree: true,
    });
    diag.timer = setInterval(() => {
      const value = readZoom();
      if (value === diag.initialZoom) return;
      const canvas = document.querySelector('.pdfs-page-canvas');
      const visible = !!canvas && getComputedStyle(canvas).visibility === 'visible';
      const loading = !!document.querySelector('.pdfs-page-loading');
      const text = document.querySelector('.pdfs-sheet')?.dataset.textReady === 'true';
      diag.samples += 1;
      if (loading) diag.loadingFrames += 1;
      if (!text) diag.textlessFrames += 1;
      // The old bitmap is stretched at the new CSS size while PDFium renders
      // the new density. That preview is visible, has no spinner and no
      // interactive text index (which would be at stale geometry).
      if (visible && !loading && !text) diag.previewFrames += 1;
    }, 8);
  });
  await page.keyboard.down('Control');
  for (let i = 0; i < 4; i += 1) await page.mouse.wheel(0, -120);
  await page.keyboard.up('Control');
  await page.waitForFunction(() => {
    const z = window.__zoomDiag;
    return z.zoomChanges.length > 0
      && !document.querySelector('.pdfs-page-loading')
      && document.querySelector('.pdfs-sheet')?.dataset.textReady === 'true';
  }, null, { timeout: 15000 });
  await page.waitForTimeout(250);
  const zoomDiag = await page.evaluate(() => {
    const d = window.__zoomDiag;
    clearInterval(d.timer);
    return {
      wheelEvents: d.wheelEvents,
      zoomChanges: d.zoomChanges,
      previewFrames: d.previewFrames,
      loadingFrames: d.loadingFrames,
      textlessFrames: d.textlessFrames,
      initialZoom: d.initialZoom,
      samples: d.samples,
      initialZoom: d.initialZoom,
      finalZoom: Number.parseInt(document.querySelector('.pdfs-zoom-percent').textContent, 10),
    };
  });
  console.log(JSON.stringify(zoomDiag, null, 2));
  assert(zoomDiag.wheelEvents.length === 4, 'all four Ctrl+wheel events should reach the stage');
  assert(zoomDiag.finalZoom > zoomDiag.initialZoom, 'the consolidated zoom should increase');
  assert(zoomDiag.zoomChanges.length <= 2, 'a rapid Ctrl+wheel burst should coalesce to one zoom update');
  assert(zoomDiag.previewFrames > 0,
    'while the new density renders, the old bitmap should be stretched as a preview');
  assert(zoomDiag.loadingFrames === 0, 'zoom should never throw up the page-loading spinner');
  assert(zoomDiag.textlessFrames > 0,
    'the stale-geometry text layer should be hidden until the zoomed viewport commits');
  assert(await pageNumber() === '1', 'Ctrl+wheel must not change the active page');
  assert(await page.locator('.pdfs-sheet').getAttribute('data-text-ready') === 'true', 'text index should return after zoom settles');
  await page.screenshot({ path: path.join(artifacts, 'zoom-coalesced.png') });
  assert(errors.length === 0, 'browser console errors: ' + errors.join(' | '));
  console.log('Scroll-guard + Ctrl-wheel zoom regression OK');
} catch (error) {
  failed = true;
  await page.screenshot({ path: path.join(artifacts, 'scroll-zoom-failure.png') }).catch(() => {});
  const failureState = await page.evaluate(() => {
    const d = window.__zoomDiag || {};
    return {
      wheelEvents: d.wheelEvents,
      zoomChanges: d.zoomChanges,
      previewFrames: d.previewFrames,
      loadingFrames: d.loadingFrames,
      textlessFrames: d.textlessFrames,
      zoomText: document.querySelector('.pdfs-zoom-percent')?.textContent,
      loading: !!document.querySelector('.pdfs-page-loading'),
      textReady: document.querySelector('.pdfs-sheet')?.dataset.textReady,
      textLength: window.__pdfStudioTest?.getTextLength?.() ?? 0,
      canvasVisibility: getComputedStyle(document.querySelector('.pdfs-page-canvas')).visibility,
      page: document.querySelector('.pdfs-page-jump input')?.value,
    };
  }).catch(() => null);
  console.error('state:', JSON.stringify(failureState));
  console.error(error);
} finally {
  await browser.close();
}
process.exitCode = failed ? 1 : 0;
