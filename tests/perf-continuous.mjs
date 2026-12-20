// Continuous-scroll performance probe for a real 40-page, 21 MB PDF.
// Usage: node tests/perf-continuous.mjs [--out artifacts/perf-continuous.json]
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const dir = path.dirname(fileURLToPath(import.meta.url));
const artifacts = path.join(dir, 'artifacts');
await fs.mkdir(artifacts, { recursive: true });
const args = process.argv.slice(2);
const outIndex = args.indexOf('--out');
const outPath = outIndex >= 0 ? path.resolve(args[outIndex + 1]) : path.join(artifacts, 'perf-continuous.json');
const source = path.join(dir, 'datasets', 'large-20mb.pdf');
const base = process.env.PDF_TEST_URL || 'http://127.0.0.1:7391';
const round = (value) => Math.round(value * 10) / 10;

const browser = await chromium.launch({
  executablePath: process.env.PDF_STUDIO_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  headless: true,
  args: ['--no-sandbox'],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const errors = [];
page.on('pageerror', (error) => errors.push(String(error?.stack || error)));
page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });

const result = { startedAt: new Date().toISOString(), fixture: path.basename(source), bytes: 0, phases: {}, errors };
try {
  result.bytes = (await fs.stat(source)).size;
  let t = performance.now();
  await page.goto(base + '/', { waitUntil: 'load' });
  await page.waitForSelector('.pdfs-welcome', { timeout: 60000 });
  await page.setInputFiles('input[type=file]', source);
  await page.waitForSelector('.pdfs-sheet', { timeout: 120000 });
  await page.waitForFunction(() => {
    const canvas = document.querySelector('.pdfs-page-canvas');
    return canvas && getComputedStyle(canvas).visibility === 'visible' && !document.querySelector('.pdfs-page-loading');
  }, null, { timeout: 120000 });
  await page.waitForFunction(() => document.querySelectorAll('.pdfs-thumb').length === 40, null, { timeout: 60000 });
  result.phases.openToPage1Ms = round(performance.now() - t);
  await page.waitForFunction(() => document.querySelector('.pdfs-neighbor[data-side="next"] canvas')?.dataset.ready === 'true', null, { timeout: 120000 });
  result.phases.openToNextNeighbourReadyMs = round(performance.now() - t);
  await page.waitForTimeout(900);

  await page.evaluate(() => {
    const perf = { frames: [], longTasks: [], pageChanges: [], blankFrames: 0, start: performance.now() };
    window.__perf = perf;
    let last = performance.now();
    let lastPage = document.querySelector('.pdfs-page-jump input')?.value;
    const loop = (now) => {
      perf.frames.push(now - last);
      last = now;
      const sheet = document.querySelector('.pdfs-sheet');
      const canvas = sheet?.querySelector('.pdfs-page-canvas');
      if (!sheet || canvas?.style.visibility === 'hidden' || document.querySelector('.pdfs-page-loading')) perf.blankFrames += 1;
      const value = document.querySelector('.pdfs-page-jump input')?.value;
      if (value !== lastPage) {
        perf.pageChanges.push({ t: now - perf.start, page: Number(value) });
        lastPage = value;
      }
      if (!perf.stopped) window.requestAnimationFrame(loop);
    };
    window.requestAnimationFrame(loop);
    perf.observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) perf.longTasks.push({ start: entry.startTime - perf.start, duration: entry.duration });
    });
    perf.observer.observe({ entryTypes: ['longtask'] });
  });

  const box = await page.locator('.pdfs-stage').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);

  t = performance.now();
  // A burst of 24 notches at ~16 ms cadence: similar to holding a wheel for
  // roughly half a second while reading through several pages.
  for (let i = 0; i < 24; i += 1) {
    await page.mouse.wheel(0, 120);
    await page.waitForTimeout(16);
  }
  result.phases.wheelBurstWallMs = round(performance.now() - t);
  await page.waitForTimeout(700);
  result.phases.afterBurstSettle = await page.evaluate(() => {
    const r = (value) => Math.round(value * 10) / 10;
    const perf = window.__perf;
    perf.stopped = true;
    perf.observer?.disconnect();
    const frames = perf.frames.filter((x) => Number.isFinite(x) && x > 0);
    const sorted = [...frames].sort((a, b) => a - b);
    const pick = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] || 0;
    const long = perf.longTasks;
    return {
      pageAfterBurst: Number(document.querySelector('.pdfs-page-jump input')?.value || 0),
      mountedNeighbours: document.querySelectorAll('.pdfs-neighbor').length,
      frames: frames.length,
      wallMs: r(performance.now() - perf.start),
      maxFrameMs: r(Math.max(...frames)),
      p95FrameMs: r(pick(0.95)),
      p99FrameMs: r(pick(0.99)),
      framesOver50Ms: frames.filter((x) => x > 50).length,
      framesOver100Ms: frames.filter((x) => x > 100).length,
      blankFrames: perf.blankFrames,
      longTaskCount: long.length,
      longTaskTotalMs: r(long.reduce((sum, item) => sum + item.duration, 0)),
      longTaskMaxMs: r(Math.max(0, ...long.map((item) => item.duration))),
      pageChanges: perf.pageChanges.map((item) => ({ tMs: r(item.t), page: item.page })),
    };
  });
  await page.screenshot({ path: path.join(artifacts, 'perf-continuous-result.png') });
  result.errors = errors;
  await fs.writeFile(outPath, JSON.stringify(result, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify(result, null, 2));
  console.log('PERF CONTINUOUS ' + outPath);
  if (errors.length) process.exitCode = 1;
} catch (error) {
  await page.screenshot({ path: path.join(artifacts, 'perf-continuous-failure.png') }).catch(() => {});
  result.errors = errors;
  console.error(error);
  await fs.writeFile(outPath, JSON.stringify(result, null, 2) + '\n', 'utf8');
  process.exitCode = 1;
} finally {
  await browser.close();
}
