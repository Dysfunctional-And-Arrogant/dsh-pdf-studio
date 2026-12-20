// Temporary: measure wheel-driven page switching at fit zoom (the default).
import { chromium } from 'playwright-core';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const browser = await chromium.launch({ executablePath: process.env.PDF_STUDIO_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', headless: true });
const context = await browser.newContext({ viewport: { width: 1536, height: 914 }, deviceScaleFactor: 1.25 });
const page = await context.newPage();
const client = await context.newCDPSession(page);
await client.send('Performance.enable');
await client.send('Profiler.enable');
await page.addInitScript(() => {
  window.__frames = []; window.__longtasks = []; window.__marks = [];
  window.__mark = (type, extra='') => window.__marks.push({ t: +performance.now().toFixed(1), type, extra });
  new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__longtasks.push({ start: Math.round(e.startTime), duration: Math.round(e.duration) }); }).observe({ entryTypes: ['longtask'] });
  window.addEventListener('DOMContentLoaded', () => {
    window.__wheelObs = new MutationObserver(() => {
      const inp = document.querySelector('.pdfs-page-jump input');
      const sheet = document.querySelector('.pdfs-sheet');
      const layer = document.querySelector('.pdfs-text-layer');
      const info = `${inp?.value}|${sheet?.getAttribute('aria-label')}|loading:${Boolean(document.querySelector('.pdfs-page-loading'))}|spans:${layer?.querySelectorAll('span').length||0}`;
      if (window.__lastInfo !== info) { window.__lastInfo = info; window.__mark('dom', info); }
    });
    window.__wheelObs.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
    window.__onScroll = () => window.__mark('scroll', String(document.querySelector('.pdfs-stage')?.scrollTop));
    window.addEventListener('scroll', window.__onScroll, true);
  });
});
await page.goto('http://127.0.0.1:7391/');
await page.waitForSelector('.pdfs-welcome');
await page.setInputFiles('input[type=file]', process.env.PDF_STUDIO_PERF_PDF || path.join(dir, 'datasets', 'large-20mb.pdf'));
await page.waitForFunction(() => !document.querySelector('.pdfs-page-loading') && document.querySelectorAll('.pdfs-text-layer span').length > 0, null, { timeout: 60000 });
await page.waitForTimeout(500);
const stage = await page.locator('.pdfs-stage').boundingBox();
await page.mouse.move(stage.x + stage.width / 2, stage.y + stage.height / 2);
const start = await page.evaluate(() => {
  window.__frames = []; window.__framesOn = true;
  const tick = (t) => { window.__frames.push(t); if (window.__framesOn) requestAnimationFrame(tick); };
  requestAnimationFrame(tick); window.__longtasks = []; window.__marks = [];
  return { t: performance.now(), page: document.querySelector('.pdfs-page-jump input').value, scrollHeight: document.querySelector('.pdfs-stage').scrollHeight, clientHeight: document.querySelector('.pdfs-stage').clientHeight, zoom: document.querySelector('.pdfs-zoom-percent').textContent.trim() };
});
console.log('start', start);
const wallStart = performance.now();
const wheelInterval = Number(process.env.PDF_STUDIO_WHEEL_INTERVAL || 90);
for (let i = 0; i < 12; i++) {
  await page.mouse.wheel(0, 120);
  await page.waitForTimeout(wheelInterval);
}
const elapsed = Math.round(performance.now() - wallStart);
await page.waitForTimeout(1400);
const data = await page.evaluate(() => { window.__framesOn = false; return { frames: window.__frames, longtasks: window.__longtasks, marks: window.__marks, page: document.querySelector('.pdfs-page-jump input').value, scrollTop: document.querySelector('.pdfs-stage').scrollTop, zoom: document.querySelector('.pdfs-zoom-percent').textContent.trim() }; });
const gaps = []; for (let i=1;i<data.frames.length;i++) gaps.push(data.frames[i]-data.frames[i-1]); gaps.sort((a,b)=>a-b);
console.log(JSON.stringify({ elapsed, page: data.page, scrollTop: data.scrollTop, zoom: data.zoom, frames: gaps.length, p50: +(gaps[Math.floor((gaps.length-1)*.5)]||0).toFixed(1), p90: +(gaps[Math.floor((gaps.length-1)*.9)]||0).toFixed(1), p99: +(gaps[Math.floor((gaps.length-1)*.99)]||0).toFixed(1), max: +(gaps[gaps.length-1]||0).toFixed(1), over34: gaps.filter(x=>x>34).length, over50: gaps.filter(x=>x>50).length, over100: gaps.filter(x=>x>100).length, top: gaps.sort((a,b)=>b-a).slice(0,20).map(x=>+x.toFixed(1)), longtasks: data.longtasks, marks: data.marks }, null, 2));
await browser.close();
