import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const dir = path.dirname(fileURLToPath(import.meta.url));
const browser = await chromium.launch({ executablePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
page.on('console', (m) => { if (m.type() === 'error' || m.text().includes('[continuous]')) console.log('console:', m.type(), m.text()); });
page.on('pageerror', (e) => console.log('pageerror:', e.message));
await page.goto('http://127.0.0.1:7391/');
await page.waitForSelector('.pdfs-welcome');
await page.setInputFiles('input[type=file]', path.join(dir, 'demo.pdf'));
await page.waitForSelector('.pdfs-sheet');
await page.waitForFunction(() => !document.querySelector('.pdfs-page-loading'));
await page.waitForFunction(() => document.querySelectorAll('.pdfs-neighbor').length === 1);
const state = () => page.evaluate(() => {
  const stage = document.querySelector('.pdfs-stage');
  const sheet = document.querySelector('.pdfs-sheet');
  const n = [...document.querySelectorAll('.pdfs-neighbor')].map((x) => ({ side: x.dataset.side, top: Math.round(x.getBoundingClientRect().top), bottom: Math.round(x.getBoundingClientRect().bottom) }));
  return { page: document.querySelector('.pdfs-page-jump input').value, top: stage.scrollTop, max: stage.scrollHeight - stage.clientHeight, stageTop: Math.round(stage.getBoundingClientRect().top), stageBottom: Math.round(stage.getBoundingClientRect().bottom), sheetTop: Math.round(sheet.getBoundingClientRect().top), sheetBottom: Math.round(sheet.getBoundingClientRect().bottom), n, loading: !!document.querySelector('.pdfs-page-loading') };
});
console.log('initial', await state());
const box = await page.locator('.pdfs-stage').boundingBox();
await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
for (let i = 1; i <= 12; i += 1) {
  await page.mouse.wheel(0, i === 1 ? 120 : 80);
  await page.waitForTimeout(130);
  console.log('wheel', i, await state());
  if (i === 4) await page.screenshot({ path: path.join(dir, 'artifacts', 'debug-continuous.png') });
}
await page.waitForTimeout(600);
console.log('settled', await state());
await browser.close();
