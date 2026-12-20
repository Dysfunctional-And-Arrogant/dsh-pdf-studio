// Drives the built UI in installed Microsoft Edge through the local harness.
// Usage: node tests/ui-smoke.mjs [--headed]
import { chromium } from 'playwright-core';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(__dirname, 'artifacts');
await fs.mkdir(OUT, { recursive: true });
const edge = process.env.PDF_STUDIO_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const browser = await chromium.launch({
  executablePath: edge,
  headless: !process.argv.includes('--headed'),
  args: ['--no-sandbox'],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const errors = [];
page.on('pageerror', (error) => errors.push(String(error?.stack || error)));
page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
page.on('requestfailed', (req) => errors.push(`request failed: ${req.url()} :: ${req.failure()?.errorText}`));

await page.goto('http://127.0.0.1:7391/', { waitUntil: 'domcontentloaded' });
await page.waitForSelector('.pdfs-welcome', { timeout: 15000 });
await page.waitForTimeout(700);
await page.screenshot({ path: path.join(OUT, 'welcome-1440.png') });
console.log('welcome title:', await page.title());
console.log('sidebar labels:', await page.evaluate(() => window.__dshPDFTest.registrations.map((x) => x?.spec?.label?.())));
console.log('welcome viewport scroll:', await page.evaluate(() => {
  const w = document.querySelector('.pdfs-welcome');
  return w ? { h: w.clientHeight, sh: w.scrollHeight } : null;
}));
await page.setInputFiles('input[type=file]', path.join(__dirname, 'demo.pdf'));
await page.waitForSelector('.pdfs-sheet', { timeout: 60000 });
await page.waitForFunction(() => {
  const c = document.querySelector('.pdfs-page-canvas');
  return c && c.width > 10 && document.querySelectorAll('.pdfs-tool-btn[aria-pressed]').length === 5;
}, null, { timeout: 60000 });
await page.waitForTimeout(1200);
await page.screenshot({ path: path.join(OUT, 'editor-1440.png') });
console.log('editor:', await page.evaluate(() => ({
  tools: [...document.querySelectorAll('.pdfs-tool-btn')].map((b) => b.textContent.trim()),
  thumbs: document.querySelectorAll('.pdfs-thumb').length,
  sheet: (() => { const s = document.querySelector('.pdfs-sheet'); return s ? { w: s.clientWidth, h: s.clientHeight } : null; })(),
  stage: (() => { const s = document.querySelector('.pdfs-stage'); return s ? { w: s.clientWidth, h: s.clientHeight, sw: s.scrollWidth, sh: s.scrollHeight } : null; })(),
  props: (() => { const p = document.querySelector('.pdfs-props'); return p ? p.innerText.slice(0, 350) : null; })(),
})));
console.log('errors:', errors);
await browser.close();
