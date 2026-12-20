// Reproduce the "user scrolls immediately after opening a large PDF" case.
// Unlike perf-continuous.mjs this deliberately does NOT wait for all 40 pages
// to finish their background raster jobs before starting the wheel burst.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const dir = path.dirname(fileURLToPath(import.meta.url));
const artifacts = path.join(dir, 'artifacts');
await fs.mkdir(artifacts, { recursive: true });
const source = path.join(dir, 'datasets', 'large-20mb.pdf');
const base = process.env.PDF_TEST_URL || 'http://127.0.0.1:7391';
const round = (value) => Math.round(value * 10) / 10;

const browser = await chromium.launch({
  executablePath: process.env.PDF_STUDIO_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  headless: true,
  args: ['--no-sandbox'],
});
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
const errors = [];
page.on('pageerror', (error) => errors.push(String(error?.stack || error)));
page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });

const result = { startedAt: new Date().toISOString(), viewport: '1920x1080', errors };
try {
  const t = performance.now();
  await page.goto(base + '/', { waitUntil: 'load' });
  await page.waitForSelector('.pdfs-welcome', { timeout: 60000 });
  await page.setInputFiles('input[type=file]', source);
  await page.waitForSelector('.pdfs-sheet', { timeout: 120000 });
  await page.waitForFunction(() => {
    const canvas = document.querySelector('.pdfs-page-canvas');
    return canvas && getComputedStyle(canvas).visibility === 'visible' && !document.querySelector('.pdfs-page-loading');
  }, null, { timeout: 120000 });
  result.openToPage1Ms = round(performance.now() - t);
  result.readyAtStart = await page.evaluate(() => document.querySelectorAll('.pdfs-neighbor canvas[data-ready="true"]').length);
  await page.evaluate(() => {
    const perf = { frames: [], longTasks: [], pageChanges: [], blankFrames: 0, start: performance.now() };
    const probe = document.createElement('canvas');
    probe.width = 48;
    probe.height = 48;
    const probeContext = probe.getContext('2d', { willReadFrequently: true });
    const inkOfActive = () => {
      const canvas = document.querySelector('.pdfs-sheet .pdfs-page-canvas');
      if (!canvas || !canvas.width || !canvas.height) return 0;
      probeContext.clearRect(0, 0, 48, 48);
      probeContext.drawImage(canvas, 0, 0, 48, 48);
      const pixels = probeContext.getImageData(0, 0, 48, 48).data;
      let ink = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i] * 0.299 + pixels[i + 1] * 0.587 + pixels[i + 2] * 0.114 < 210) ink += 1;
      }
      return ink / (48 * 48);
    };
    window.__immediatePerf = perf;
    let last = performance.now();
    let lastPage = document.querySelector('.pdfs-page-jump input')?.value;
    const loop = (now) => {
      perf.frames.push(now - last);
      last = now;
      const sheet = document.querySelector('.pdfs-sheet');
      const activeCanvas = document.querySelector('.pdfs-sheet .pdfs-page-canvas');
      const ink = inkOfActive();
      perf.inkSamples = perf.inkSamples || [];
      perf.inkSamples.push([Math.round(now - perf.start), Number(ink.toFixed(4)), activeCanvas?.dataset.ready || '']);
      if (!sheet || !activeCanvas || document.querySelector('.pdfs-page-loading') || ink < 0.004) perf.blankFrames += 1;
      const value = document.querySelector('.pdfs-page-jump input')?.value;
      if (value !== lastPage) {
        perf.pageChanges.push({ t: now - perf.start, page: Number(value) });
        lastPage = value;
      }
      if (!perf.stopped) requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
    perf.observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) perf.longTasks.push({ start: entry.startTime - perf.start, duration: entry.duration });
    });
    perf.observer.observe({ entryTypes: ['longtask'] });
  });
  const box = await page.locator('.pdfs-stage').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  // Continuous, tight cadence like a held wheel, starting while pages 2..40
  // are still pending. Keep going for several page boundaries.
  for (let i = 0; i < 48; i += 1) {
    await page.mouse.wheel(0, 120);
    await page.waitForTimeout(16);
  }
  await page.waitForFunction(() => !document.querySelector('.pdfs-neighbor canvas:not([data-ready="true"])'), null, { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(500);
  result.stats = await page.evaluate(() => {
    const r = (value) => Math.round(value * 10) / 10;
    const perf = window.__immediatePerf;
    perf.stopped = true;
    perf.observer?.disconnect();
    const frames = perf.frames.filter((x) => Number.isFinite(x) && x > 0);
    const sorted = [...frames].sort((a, b) => a - b);
    const pick = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] || 0;
    const long = perf.longTasks;
    return {
      pageAfterBurst: Number(document.querySelector('.pdfs-page-jump input')?.value || 0),
      readyAfterBurst: document.querySelectorAll('.pdfs-neighbor canvas[data-ready="true"]').length,
      frames: frames.length,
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
      changeInk: perf.pageChanges.map((item) => {
        const sample = perf.inkSamples.find((entry) => entry[0] >= item.t);
        return { page: item.page, atMs: Math.round(item.t), ink: sample?.[1] ?? 0, ready: sample?.[2] ?? '' };
      }),
    };
  });
  await page.screenshot({ path: path.join(artifacts, 'perf-continuous-immediate.png') });
  result.errors = errors;
  await fs.writeFile(path.join(artifacts, 'perf-continuous-immediate.json'), JSON.stringify(result, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify(result, null, 2));
  if (errors.length) process.exitCode = 1;
} catch (error) {
  await page.screenshot({ path: path.join(artifacts, 'perf-continuous-immediate-failure.png') }).catch(() => {});
  console.error(error);
  result.errors = errors;
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = 1;
} finally {
  await browser.close();
}
