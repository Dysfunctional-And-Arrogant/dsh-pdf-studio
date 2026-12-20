// Temporary: explain the vertical-scroll jank with frame gaps, CDP metrics and CPU samples.
import { chromium } from 'playwright-core';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const dpr = Number(process.env.DPR || 1.25);
const browser = await chromium.launch({ executablePath: process.env.PDF_STUDIO_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', headless: true });
const context = await browser.newContext({ viewport: { width: 1536, height: 914 }, deviceScaleFactor: dpr });
const page = await context.newPage();
const client = await context.newCDPSession(page);
await client.send('Performance.enable');
await client.send('Profiler.enable');
page.on('pageerror', (e) => console.log('PAGEERR', e.message));
await page.addInitScript(() => {
  window.__frameTimes = []; window.__longtasks = []; window.__events = [];
  new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__longtasks.push({ start: Math.round(e.startTime), duration: Math.round(e.duration) }); }).observe({ entryTypes: ['longtask'] });
  new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__events.push({ name: e.name, duration: Math.round(e.duration), start: Math.round(e.startTime) }); }).observe({ type: 'event', durationThreshold: 16, buffered: true });
});
await page.goto('http://127.0.0.1:7391/');
await page.waitForSelector('.pdfs-welcome');
await page.setInputFiles('input[type=file]', path.join(dir, 'demo.pdf'));
await page.waitForFunction(() => !document.querySelector('.pdfs-page-loading') && document.querySelectorAll('.pdfs-text-layer span').length > 0, null, { timeout: 60000 });
await page.waitForTimeout(1200);

function diff(ma, mb) {
  const out = {};
  for (const m of mb.metrics) { const a = ma.metrics.find((x) => x.name === m.name); if (a) out[m.name] = +(m.value - a.value).toFixed(4); }
  return out;
}
async function metrics() { const r = await client.send('Performance.getMetrics'); return { t: performance.now(), metrics: r.metrics }; }
function frameStats(times) {
  const gaps = []; for (let i=1;i<times.length;i++) gaps.push(times[i]-times[i-1]);
  gaps.sort((a,b)=>a-b);
  const pick = (q) => gaps.length ? +(gaps[Math.floor((gaps.length-1)*q)]).toFixed(1) : null;
  return { frames: gaps.length, p50: pick(.5), p90: pick(.9), p99: pick(.99), max: gaps.length? +gaps[gaps.length-1].toFixed(1):null, over34: gaps.filter(x=>x>34).length, over50: gaps.filter(x=>x>50).length, over100:gaps.filter(x=>x>100).length, top: gaps.sort((a,b)=>b-a).slice(0,12).map(x=>+x.toFixed(1)) };
}
async function startFrames() { await page.evaluate(() => { window.__frameTimes = []; window.__framesOn = true; const tick = (t) => { window.__frameTimes.push(t); if (window.__framesOn) requestAnimationFrame(tick); }; requestAnimationFrame(tick); window.__longtasks = []; window.__events = []; }); }
async function endFrames() { const r = await page.evaluate(() => { window.__framesOn = false; return { times: window.__frameTimes, longtasks: window.__longtasks, events: window.__events.slice(-30) }; }); return { frames: frameStats(r.times), longtasks: r.longtasks, events: r.events.slice(-15) }; }
const geom = () => page.evaluate(() => { const el=document.querySelector('.pdfs-stage'); const s=document.querySelector('.pdfs-sheet').getBoundingClientRect(); return { scrollTop:Math.round(el.scrollTop), clientHeight:el.clientHeight, scrollHeight:el.scrollHeight, clientWidth:el.clientWidth, scrollWidth:el.scrollWidth, zoom:document.querySelector('.pdfs-zoom-percent').textContent.trim(), sheet:[Math.round(s.x),Math.round(s.y),Math.round(s.width),Math.round(s.height)], dpr:devicePixelRatio }; });

console.log('DPR', dpr, 'fit', await geom());
const stage = await page.locator('.pdfs-stage').boundingBox();
await page.mouse.move(stage.x + stage.width / 2, stage.y + stage.height / 2);

// Zoom to 182% to create genuine continuous vertical scrolling.
for (let i = 0; i < 6; i++) { await page.getByRole('button', { name: '放大', exact: true }).click(); await page.waitForTimeout(220); }
await page.waitForTimeout(1000);
console.log('zoomed', await geom());
await page.mouse.move(stage.x + stage.width / 2, stage.y + stage.height / 2);

async function segment(label, fn) {
  await startFrames();
  const a = await metrics();
  const p = await client.send('Profiler.start');
  const started = performance.now();
  await fn();
  const wall = Math.round(performance.now() - started);
  await page.waitForTimeout(350);
  const prof = await client.send('Profiler.stop');
  const b = await metrics();
  const f = await endFrames();
  const nodes = new Map(prof.profile.nodes.map((n) => [n.id, n]));
  const self = new Map();
  for (let i=0;i<(prof.profile.samples||[]).length;i++) { const id=prof.profile.samples[i]; const dt=(prof.profile.timeDeltas||[])[i]||0; self.set(id,(self.get(id)||0)+dt); }
  const funcs=[]; for (const [id,us] of self) { const n=nodes.get(id); if(!n) continue; const cf=n.callFrame; funcs.push({ ms:+(us/1000).toFixed(1), fn:cf.functionName||'(anonymous)', line:cf.lineNumber+1, url:cf.url?.split('/').pop()||'' }); }
  funcs.sort((a,b)=>b.ms-a.ms);
  console.log('\n=== '+label+' ==='); console.log({wall, geom:await geom(), frames:f.frames, longtasks:f.longtasks, topEvents:f.events, metrics:diff(a,b), cpuTop:funcs.slice(0,15)});
  return { label, wall, frames:f.frames, metrics:diff(a,b), cpuTop:funcs.slice(0,15), longtasks:f.longtasks };
}

await segment('vertical scroll down (20 wheel notches, 16ms apart)', async () => { for (let i=0;i<20;i++){ await page.mouse.wheel(0,90); await page.waitForTimeout(16); } });
await segment('vertical scroll up (20 wheel notches, 16ms apart)', async () => { for (let i=0;i<20;i++){ await page.mouse.wheel(0,-90); await page.waitForTimeout(16); } });
await segment('vertical scroll down fast (50 notches, 8ms apart)', async () => { for (let i=0;i<50;i++){ await page.mouse.wheel(0,90); await page.waitForTimeout(8); } });
await page.waitForTimeout(800);

// A wheel notch at the bottom of a zoomed page is the other "scroll" path:
// it flips the page and has to lay out a new sheet + text layer.
await page.evaluate(() => { const el = document.querySelector('.pdfs-stage'); el.scrollTop = el.scrollHeight; });
await page.waitForTimeout(250);
await page.mouse.move(stage.x + stage.width / 2, stage.y + stage.height / 2);
await startFrames();
let ma = await metrics();
await client.send('Profiler.start');
let ts = performance.now();
await page.mouse.wheel(0, 120);
await page.waitForFunction(() => document.querySelector('.pdfs-page-jump input')?.value === '2', null, { timeout: 15000 });
const pageSwitchMs = +(performance.now() - ts).toFixed(1);
await page.waitForFunction(() => {
  if (document.querySelector('.pdfs-page-loading')) return false;
  const c = document.querySelector('.pdfs-sheet .pdfs-page-canvas');
  const layer = document.querySelector('.pdfs-text-layer');
  return c && getComputedStyle(c).visibility === 'visible' && layer && layer.querySelectorAll('span').length > 0 && !document.querySelector('.pdfs-page-loading');
}, null, { timeout: 30000 });
const pageReadyMs = +(performance.now() - ts).toFixed(1);
await page.waitForTimeout(350);
let prof = await client.send('Profiler.stop');
let mb = await metrics();
let ff = await endFrames();
let nodes = new Map(prof.profile.nodes.map((n) => [n.id, n]));
let self = new Map();
for (let i=0;i<(prof.profile.samples||[]).length;i++) { const id=prof.profile.samples[i]; const dt=(prof.profile.timeDeltas||[])[i]||0; self.set(id,(self.get(id)||0)+dt); }
let funcs=[]; for (const [id,us] of self) { const n=nodes.get(id); if(!n) continue; const cf=n.callFrame; funcs.push({ ms:+(us/1000).toFixed(1), fn:cf.functionName||'(anonymous)', line:cf.lineNumber+1, url:cf.url?.split('/').pop()||'' }); }
funcs.sort((a,b)=>b.ms-a.ms);
console.log('\n=== bottom edge wheel -> page 2 at 185% ===');
console.log({pageSwitchMs, pageReadyMs, geom: await geom(), frames:ff.frames, longtasks:ff.longtasks, metrics:diff(ma,mb), cpuTop:funcs.slice(0,15)});

await page.screenshot({ path: path.join(dir, 'artifacts', 'scroll-probe.png') });
await browser.close();
