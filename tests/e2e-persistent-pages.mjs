// Regression for the page-turn flash: a promoted page must keep the exact
// canvas node and pixels it already had as a background preview.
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
  await page.waitForSelector('.pdfs-sheet');
  await page.waitForFunction(() => {
    const canvas = document.querySelector('.pdfs-page-canvas');
    return canvas && getComputedStyle(canvas).visibility === 'visible'
      && !document.querySelector('.pdfs-page-loading')
      && document.querySelector('.pdfs-sheet')?.dataset.textReady === 'true';
  }, null, { timeout: 60000 });
}

let failed = false;
try {
  await page.goto(base + '/');
  await page.waitForSelector('.pdfs-welcome');
  await page.setInputFiles('input[type=file]', demoPath);
  await waitForReady();
  await page.waitForFunction(() => [...document.querySelectorAll('.pdfs-neighbor')]
    .every((node) => node.querySelector('canvas')?.dataset.ready === 'true'), null, { timeout: 30000 });

  step('a promoted page keeps the canvas node it had as a background preview');
  const before = await page.evaluate(() => {
    window.__persistentFirst = document.querySelector('.pdfs-sheet .pdfs-page-canvas');
    window.__persistentSecond = document.querySelector('.pdfs-neighbor[data-side="next"] canvas');
    window.__persistentNodes = [...document.querySelectorAll('.pdfs-page-canvas, .pdfs-neighbor-canvas')];
    window.__inkProbe = (canvas) => {
      if (!canvas || !canvas.width || !canvas.height) return 0;
      const probe = window.__persistentProbe || (window.__persistentProbe = document.createElement('canvas'));
      probe.width = 44;
      probe.height = 56;
      const ctx = probe.getContext('2d', { willReadFrequently: true });
      ctx.clearRect(0, 0, 44, 56);
      ctx.drawImage(canvas, 0, 0, 44, 56);
      const data = ctx.getImageData(0, 0, 44, 56).data;
      let ink = 0;
      for (let i = 0; i < data.length; i += 4) {
        // Count dark glyphs/marks, not the paper surface: the demo's page 1
        // has a warm cream background while page 2 is white.
        if (data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114 < 210) ink += 1;
      }
      return ink / (44 * 56);
    };
    return {
      slots: document.querySelectorAll('.pdfs-sheet-wrap').length,
      canvases: window.__persistentNodes.length,
      firstInk: window.__inkProbe(window.__persistentFirst),
      secondInk: window.__inkProbe(window.__persistentSecond),
      secondBackground: getComputedStyle(window.__persistentSecond).backgroundColor,
    };
  });
  assert(before.slots === 3 && before.canvases === 3, 'all three page slots and canvases should exist before scrolling');
  assert(before.firstInk > 0.004 && before.secondInk > 0.004,
    'both the active page and the already-painted second page should contain ink');

  await page.evaluate(() => {
    window.__persistentSamples = [];
    window.__persistentRecording = true;
    const tick = () => {
      if (!window.__persistentRecording) return;
      const canvas = document.querySelector('.pdfs-sheet .pdfs-page-canvas');
      window.__persistentSamples.push({
        page: Number(document.querySelector('.pdfs-page-jump input')?.value || 0),
        ink: window.__inkProbe(canvas),
        loading: Boolean(document.querySelector('.pdfs-page-loading')),
        sameSecond: canvas === window.__persistentSecond,
        connected: Boolean(canvas?.isConnected),
      });
      window.requestAnimationFrame(tick);
    };
    window.requestAnimationFrame(tick);
  });

  const box = await page.locator('.pdfs-stage').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let i = 0; i < 30 && await pageNumber() === '1'; i += 1) {
    await page.mouse.wheel(0, 120);
    await page.waitForTimeout(40);
  }
  await page.waitForFunction(() => document.querySelector('.pdfs-page-jump input')?.value === '2', null, { timeout: 30000 });
  await waitForReady();
  await page.waitForTimeout(250);
  const result = await page.evaluate(() => {
    window.__persistentRecording = false;
    const samples = window.__persistentSamples;
    const firstSecondFrame = samples.findIndex((sample) => sample.page === 2);
    const afterSecond = firstSecondFrame < 0 ? [] : samples.slice(firstSecondFrame);
    return {
      samples: samples.length,
      afterSecond: afterSecond.length,
      minAfterSecondInk: Math.min(...afterSecond.map((sample) => sample.ink)),
      framesWithLoadingAfterSecond: afterSecond.filter((sample) => sample.loading).length,
      framesWithNewCanvasAfterSecond: afterSecond.filter((sample) => !sample.sameSecond).length,
      disconnectedFrames: samples.filter((sample) => !sample.connected).length,
      allOriginalCanvasesStillMounted: window.__persistentNodes.every((canvas) => canvas.isConnected),
      activeIsOriginalSecondCanvas: document.querySelector('.pdfs-sheet .pdfs-page-canvas') === window.__persistentSecond,
      bodyHasSecondPageText: document.querySelector('.pdfs-sheet')?.dataset.textReady === 'true',
      totalSlots: document.querySelectorAll('.pdfs-sheet-wrap').length,
      tests: firstSecondFrame >= 0 ? samples.slice(Math.max(0, firstSecondFrame - 2), firstSecondFrame + 4) : [],
    };
  });
  console.log('  switch timeline:', JSON.stringify(result.tests));
  console.log('  pixels after promotion:', JSON.stringify({
    minInk: result.minAfterSecondInk,
    samples: result.afterSecond,
    loadingFrames: result.framesWithLoadingAfterSecond,
    newCanvasFrames: result.framesWithNewCanvasAfterSecond,
  }));
  assert(result.afterSecond > 0, 'the animation-frame recorder should observe the promoted page');
  assert(result.activeIsOriginalSecondCanvas, 'page 2 must use the very same canvas node it had as a neighbour');
  assert(result.allOriginalCanvasesStillMounted && result.totalSlots === 3,
    'every page canvas must remain mounted through a promotion');
  assert(result.framesWithNewCanvasAfterSecond === 0, 'the active canvas must not be replaced while page 2 is visible');
  assert(result.framesWithLoadingAfterSecond === 0, 'a pre-rendered page must not flash a loading overlay on promotion');
  assert(result.minAfterSecondInk > 0.004,
    'the promoted page should show its bitmap in every sampled animation frame (no blank frame)');
  assert(result.disconnectedFrames === 0, 'the active canvas should stay connected throughout the scroll');
  assert(result.bodyHasSecondPageText, 'the promoted page should gain its interactive PDFium text index');
  assert(errors.length === 0, 'browser console errors: ' + errors.join(' | '));
  await page.screenshot({ path: path.join(artifacts, 'persistent-page-switch.png') });
  console.log('Persistent-page E2E OK');
} catch (error) {
  failed = true;
  await page.screenshot({ path: path.join(artifacts, 'persistent-page-failure.png') }).catch(() => {});
  console.error(error);
} finally {
  await browser.close();
}
process.exitCode = failed ? 1 : 0;
