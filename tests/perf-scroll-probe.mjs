// Temporary probe: inspect scroll geometry and frame timing at fit / zoomed.
import { chromium } from 'playwright-core';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const browser = await chromium.launch({ executablePath: process.env.PDF_STUDIO_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
page.on('console', (m) => { if (m.type() === 'error') console.log('ERR', m.text()); });
await page.addInitScript(() => {
  window.__frames = []; window.__longtasks = [];
  new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__longtasks.push(Math.round(e.duration)); }).observe({ entryTypes: ['longtask'] });
});
await page.goto('http://127.0.0.1:7391/');
await page.waitForSelector('.pdfs-welcome');
await page.setInputFiles('input[type=file]', path.join(dir, 'demo.pdf'));
await page.waitForFunction(() => !document.querySelector('.pdfs-page-loading') && document.querySelectorAll('.pdfs-text-layer span').length > 0, null, { timeout: 60000 });
await page.waitForTimeout(1200);
const geom = () => page.evaluate(() => {
  const el = document.querySelector('.pdfs-stage');
  const sheet = document.querySelector('.pdfs-sheet');
  return { scrollTop: el.scrollTop, clientHeight: el.clientHeight, scrollHeight: el.scrollHeight, clientWidth: el.clientWidth, scrollWidth: el.scrollWidth, sheetBox: sheet.getBoundingClientRect().toJSON(), zoom: document.querySelector('.pdfs-zoom-percent').textContent.trim() };
});
console.log('fit geom', await geom());
const stage = await page.locator('.pdfs-stage').boundingBox();
await page.mouse.move(stage.x + stage.width / 2, stage.y + stage.height / 2);
await page.evaluate(() => { window.__frames = []; window.__longtasks = []; });
await page.mouse.wheel(0, 120);
await page.waitForTimeout(1000);
console.log('after wheel once', await geom());
console.log('longtasks', await page.evaluate(() => window.__longtasks));
console.log('sheet now', await page.locator('.pdfs-sheet').getAttribute('aria-label'));
console.log('zoom', await page.locator('.pdfs-zoom-percent').innerText());

// Zoom in via button to make the page taller than the stage.
for (let i = 0; i < 6; i++) {
  await page.getByRole('button', { name: '放大', exact: true }).click();
  await page.waitForTimeout(180);
}
await page.waitForTimeout(500);
console.log('zoomed geom', await geom());
await page.evaluate(() => { window.__frames = []; window.__longtasks = []; });
await page.mouse.move(stage.x + stage.width / 2, stage.y + stage.height / 2);
for (let i = 0; i < 20; i++) {
  await page.mouse.wheel(0, 90);
  await page.waitForTimeout(16);
}
await page.waitForTimeout(500);
console.log('after vertical wheel', await geom(), 'longtasks', await page.evaluate(() => window.__longtasks));
await browser.close();
