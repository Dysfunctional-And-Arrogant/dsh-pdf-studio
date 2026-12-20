// Real held-mouse drag across a page boundary in the continuous scroll strip.
// This is intentionally different from e2e-text-flow.mjs: that test selects
// twice (once per page), while this one keeps the button down while the wheel
// promotes the next page.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const dir = path.dirname(fileURLToPath(import.meta.url));
const artifacts = path.join(dir, 'artifacts');
const base = process.env.PDF_TEST_URL || 'http://127.0.0.1:7391';
await fs.mkdir(artifacts, { recursive: true });
const browser = await chromium.launch({
  executablePath: process.env.PDF_STUDIO_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  headless: true,
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('pageerror', (error) => errors.push(error.message));
const number = () => page.locator('.pdfs-page-jump input').inputValue();
const assert = (condition, message) => { if (!condition) throw new Error(message); };
let failed = false;
try {
  await page.goto(base + '/');
  await page.waitForSelector('.pdfs-welcome');
  await page.setInputFiles('input[type=file]', path.join(dir, 'demo.pdf'));
  await page.waitForFunction(() => document.querySelector('.pdfs-sheet')?.dataset.textReady === 'true');

  console.log('• hold the mouse button and drag from page 1 to page 2');
  const first = await page.evaluate(() => window.__pdfStudioTest.findText('这是一份用于体验'));
  assert(first, 'page 1 text was not found');
  await page.mouse.move(first.first.x + first.first.width / 2, first.first.y + first.first.height / 2);
  await page.mouse.down();
  await page.mouse.move(first.last.x + first.last.width / 2, first.last.y + first.last.height / 2, { steps: 15 });
  const firstSelection = await page.evaluate(() => window.__pdfStudioTest.getSelectionText());
  assert(firstSelection.includes('这是一份用于体验'), 'page 1 drag selection did not start');

  for (let i = 0; i < 30; i += 1) {
    if (await number() === '2') break;
    await page.mouse.wheel(0, 120);
    await page.waitForTimeout(50);
  }
  assert(await number() === '2', 'wheel did not promote page 2 while dragging');
  await page.waitForFunction(() => {
    const api = window.__pdfStudioTest;
    return Boolean(api?.findText('批注练习页'));
  });
  const afterScroll = await page.evaluate(() => window.__pdfStudioTest.getSelectionText());
  assert(afterScroll.includes('这是一份用于体验'), 'page 1 selection was lost after the page switch');

  const target = await page.evaluate(() => window.__pdfStudioTest.findText('批注练习页'));
  await page.mouse.move(target.last.x + target.last.width / 2, target.last.y + target.last.height / 2, { steps: 15 });
  await page.waitForFunction(
    () => window.__pdfStudioTest.getSelectionText().includes('批注练习页'),
    null,
    { timeout: 5000 },
  );
  const combined = await page.evaluate(() => window.__pdfStudioTest.getSelectionText());
  assert(combined.indexOf('这是一份用于体验') < combined.indexOf('批注练习页'),
    'combined selection is not in document order');
  const toolbarText = await page.locator('.pdfs-selection-tools').innerText();
  assert(toolbarText.includes('跨 2 页'), 'toolbar should report two pages in one held drag');

  await page.screenshot({ path: path.join(artifacts, 'text-cross-page-drag.png') });
  await page.mouse.up();
  await page.locator('[data-markup-kind="highlight"]').click();
  await page.waitForFunction(() => document.querySelector('.pdfs-tab.is-active')?.dataset.dirty === 'true');
  assert(await page.locator('.pdfs-selection-tools').count() === 0, 'highlight should consume the selection');

  console.log('• a fresh drag after scrolling starts a new page-2 selection, not an old carried one');
  await page.goto(base + '/');
  await page.waitForSelector('.pdfs-welcome');
  await page.setInputFiles('input[type=file]', path.join(dir, 'demo.pdf'));
  await page.waitForFunction(() => document.querySelector('.pdfs-sheet')?.dataset.textReady === 'true');
  const pageOneSpan = await page.evaluate(() => window.__pdfStudioTest.findText('这是一份用于体验'));
  await page.mouse.move(pageOneSpan.first.x + pageOneSpan.first.width / 2, pageOneSpan.first.y + pageOneSpan.first.height / 2);
  await page.mouse.down();
  await page.mouse.move(pageOneSpan.last.x + pageOneSpan.last.width / 2, pageOneSpan.last.y + pageOneSpan.last.height / 2, { steps: 15 });
  await page.mouse.up();
  assert((await page.evaluate(() => window.__pdfStudioTest.getSelectionText())).includes('这是一份用于体验'),
    'page 1 selection did not stick before scrolling');
  for (let i = 0; i < 30; i += 1) {
    if (await number() === '2') break;
    await page.mouse.wheel(0, 120);
    await page.waitForTimeout(50);
  }
  assert(await number() === '2', 'wheel did not promote page 2 with the pointer released');
  await page.waitForFunction(() => Boolean(window.__pdfStudioTest.findText('批注练习页')));
  const pageTwoHeading = await page.evaluate(() => window.__pdfStudioTest.findText('批注练习页'));
  await page.mouse.move(pageTwoHeading.first.x + pageTwoHeading.first.width / 2, pageTwoHeading.first.y + pageTwoHeading.first.height / 2);
  await page.mouse.down();
  await page.mouse.move(pageTwoHeading.last.x + pageTwoHeading.last.width / 2, pageTwoHeading.last.y + pageTwoHeading.last.height / 2, { steps: 10 });
  await page.mouse.up();
  await page.waitForTimeout(150);
  const fresh = await page.evaluate(() => window.__pdfStudioTest.getSelectionText());
  assert(fresh.includes('批注练习页'), 'the fresh page-2 drag did not select its own text');
  assert(!fresh.includes('这是一份用于体验'), 'the old page-1 selection leaked into a fresh page-2 drag');
  assert(!(await page.locator('.pdfs-selection-tools').innerText()).includes('跨 2 页'),
    'a fresh drag after scrolling must not report a carried cross-page selection');
  await page.screenshot({ path: path.join(artifacts, 'text-fresh-selection.png') });
  assert(errors.length === 0, 'unexpected page errors: ' + errors.join('; '));
  console.log('• Text drag across page boundary E2E OK');
} catch (error) {
  failed = true;
  await page.screenshot({ path: path.join(artifacts, 'text-cross-page-drag-failure.png') }).catch(() => {});
  throw error;
} finally {
  await browser.close();
  if (failed) process.exitCode = 1;
}
