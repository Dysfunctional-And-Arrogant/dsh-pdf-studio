// Ad-hoc CPU sampler used while tuning. Not part of the UI test suite.
import { chromium } from 'playwright-core';
import path from 'node:path';

const base = 'http://127.0.0.1:7391';
const pdf = process.env.PDF_STUDIO_PERF_PDF;
if (!pdf) throw new Error('Set PDF_STUDIO_PERF_PDF');
const browser = await chromium.launch({
  executablePath: process.env.PDF_STUDIO_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  headless: true,
  args: ['--no-sandbox'],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
await page.goto(base + '/', { waitUntil: 'load' });
await page.waitForSelector('.pdfs-welcome');
const client = await page.context().newCDPSession(page);
await client.send('Profiler.enable');
await client.send('Profiler.setSamplingInterval', { interval: 250 });
await client.send('Profiler.start');
await page.setInputFiles('input[type=file]', pdf);
await page.waitForSelector('.pdfs-sheet', { timeout: 120000 });
await page.waitForFunction(() => document.querySelector('.pdfs-sheet')?.getAttribute('aria-label') === '第 1 页预览' && !document.querySelector('.pdfs-page-loading') && document.querySelectorAll('.pdfs-text-layer span').length > 0, null, { timeout: 120000 });
await page.waitForTimeout(200);
const { profile } = await client.send('Profiler.stop');
const byId = new Map(profile.nodes.map((node) => [node.id, node]));
const totals = new Map();
let total = 0;
for (let i = 0; i < profile.samples.length; i++) {
  const node = byId.get(profile.samples[i]);
  const frame = node.callFrame;
  const url = frame.url.split('/').slice(-1)[0].split('?')[0] || '(anonymous)';
  const key = `${frame.functionName || '(anonymous)'} @ ${url}:${frame.lineNumber + 1}`;
  const micros = profile.timeDeltas[i] || 0;
  total += micros;
  const entry = totals.get(key) || { micros: 0, samples: 0 };
  entry.micros += micros; entry.samples += 1;
  totals.set(key, entry);
}
const top = [...totals.entries()].sort((a, b) => b[1].micros - a[1].micros).slice(0, 30);
console.log(`total sampled ${Math.round(total / 1000)}ms`);
for (const [key, value] of top) console.log(String(Math.round(value.micros / 1000)).padStart(5) + 'ms ' + String(value.samples).padStart(4) + '  ' + key);
await browser.close();
