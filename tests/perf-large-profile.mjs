// TEMP diagnostic: sample the main thread while jumping to the slow vector page.
import { chromium } from 'playwright-core';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const base = process.env.PDF_STUDIO_TEST_URL || 'http://127.0.0.1:7391';
const pdf = process.env.PDF_STUDIO_PERF_PDF || path.join(here, 'datasets', 'large-20mb.pdf');
const browser = await chromium.launch({
  executablePath: process.env.PDF_STUDIO_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  headless: true,
  args: ['--no-sandbox'],
});
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
try {
  await page.goto(base + '/', { waitUntil: 'load' });
  await page.setInputFiles('input[type=file]', pdf);
  await page.waitForFunction(() => {
    const c = document.querySelector('.pdfs-page-canvas');
    return c && c.dataset.rasterSource !== 'preview' && !document.querySelector('.pdfs-page-loading')
      && document.querySelectorAll('.pdfs-text-layer span').length > 0;
  }, null, { timeout: 120000 });
  await page.waitForTimeout(2500);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Profiler.enable');
  await cdp.send('Profiler.setSamplingInterval', { interval: 100 });
  await cdp.send('Profiler.start');
  const start = Date.now();
  await page.locator('.pdfs-page-jump input').fill('3');
  await page.locator('.pdfs-page-jump input').press('Enter');
  await page.waitForFunction(() => document.querySelector('.pdfs-sheet')?.getAttribute('aria-label') === '第 3 页预览', null, { timeout: 30000 });
  await page.waitForFunction(() => {
    const c = document.querySelector('.pdfs-page-canvas');
    return c && c.dataset.rasterSource !== 'preview' && !document.querySelector('.pdfs-page-loading')
      && document.querySelectorAll('.pdfs-text-layer span').length > 0;
  }, null, { timeout: 120000 });
  const elapsed = Date.now() - start;
  const { profile } = await cdp.send('Profiler.stop');
  const nodes = new Map(profile.nodes.map((n) => [n.id, n]));
  const self = new Map();
  for (let i = 0; i < profile.samples.length; i += 1) {
    const n = nodes.get(profile.samples[i]);
    const frame = n.callFrame;
    const key = `${frame.functionName || '(anonymous)'} @ ${frame.url.split('/').pop()}:${frame.lineNumber + 1}`;
    const previous = profile.timeDeltas[i - 1] || 100;
    self.set(key, (self.get(key) || 0) + previous);
  }
  const top = [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 28)
    .map(([name, us]) => ({ name, ms: +(us / 1000).toFixed(1) }));
  console.log(JSON.stringify({ elapsed, samples: profile.samples.length, top }, null, 2));
} finally {
  await browser.close();
}
