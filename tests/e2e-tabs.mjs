// Multi-tab browser regression for the built client.
// Requires `npm run test:ui:server` (or the equivalent --hold command).
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

const dir = path.dirname(fileURLToPath(import.meta.url));
const artifacts = path.join(dir, 'artifacts');
await fs.mkdir(artifacts, { recursive: true });
const base = process.env.PDF_TEST_URL || 'http://127.0.0.1:7391';
const demoPath = path.join(dir, 'demo.pdf');
const secondPath = path.join(artifacts, 'second.pdf');

async function makeSecondPdf(file) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  doc.setTitle('Second PDF');
  for (let index = 0; index < 2; index += 1) {
    const page = doc.addPage([420, 595]);
    page.drawText('SECOND PDF', { x: 40, y: 520, size: 28, font, color: rgb(0.12, 0.36, 0.7) });
    page.drawText('Tab ' + (index + 1), { x: 40, y: 470, size: 18, font });
  }
  await fs.writeFile(file, await doc.save());
}
await makeSecondPdf(secondPath);

const browser = await chromium.launch({
  executablePath: process.env.PDF_STUDIO_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  headless: true,
});
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
const errors = [];
page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
page.on('pageerror', (error) => errors.push('pageerror: ' + error.message));

const step = (label) => console.log('•', label);
const assert = (condition, message) => { if (!condition) throw new Error(message); };
const tab = (name) => page.locator('.pdfs-tab', { hasText: name });
const overlayBox = async () => {
  const box = await page.locator('.pdfs-overlay').boundingBox();
  if (!box) throw new Error('overlay has no bounding box');
  return box;
};
const clickTool = (prefix) => page.locator(`.pdfs-tool-btn[title^="${prefix}"]`).click();
const toolButton = (label) => page.locator(`.pdfs-tool-btn[aria-label="${label}"]`);

async function waitTabs(expected, activeName) {
  await page.waitForFunction(({ expected, activeName }) => {
    const tabs = [...document.querySelectorAll('.pdfs-tab')];
    return tabs.length === expected
      && !document.querySelector('.pdfs-opening-mask')
      && document.querySelector('.pdfs-tab.is-active .pdfs-tab-name')?.textContent?.includes(activeName);
  }, { expected, activeName }, { timeout: 120000 });
}
async function waitEditorPages(expected) {
  await page.waitForFunction((count) => (
    document.querySelectorAll('.pdfs-thumb').length === count
    && !document.querySelector('.pdfs-page-loading')
  ), expected, { timeout: 30000 });
}
async function switchTo(name, pages) {
  await tab(name).locator('.pdfs-tab-main').click();
  await waitTabs(await page.locator('.pdfs-tab').count(), name);
  await waitEditorPages(pages);
  if (await page.locator('.pdfs-modal').count()) throw new Error('switching tabs unexpectedly opened a modal');
}
async function addTextAt(x, y, value) {
  await clickTool('文本');
  const box = await overlayBox();
  await page.mouse.click(box.x + box.width * x, box.y + box.height * y);
  await page.waitForSelector('#pdfs-annotation-text');
  await page.locator('#pdfs-annotation-text').fill(value);
  await page.waitForTimeout(150);
}
async function undoUntilEmpty() {
  for (let index = 0; index < 12 && !(await toolButton('撤销').isDisabled()); index += 1) {
    await toolButton('撤销').click();
    await page.waitForTimeout(100);
  }
  await page.waitForFunction(() => document.querySelector('.pdfs-tab.is-active')?.dataset.dirty === 'false');
  assert(await toolButton('撤销').isDisabled(), 'undo should be empty after undoing all edits in the tab');
}

try {
  step('open the first PDF and add an unsaved text annotation');
  await page.goto(base + '/');
  await page.waitForSelector('.pdfs-welcome');
  await page.setInputFiles('input[type=file]', demoPath);
  await page.waitForSelector('.pdfs-sheet');
  await waitEditorPages(3);
  await waitTabs(1, 'demo.pdf');
  assert((await tab('demo.pdf').getAttribute('data-dirty')) === 'false', 'a newly opened tab should be clean');
  await addTextAt(0.10, 0.80, '标签 A：先编辑，再切换。\n第二行保留。');
  const firstText = await page.locator('#pdfs-annotation-text').inputValue();
  await page.waitForFunction(() => document.querySelector('.pdfs-tab.is-active')?.dataset.dirty === 'true');
  assert((await tab('demo.pdf').locator('.pdfs-tab-main').getAttribute('aria-label')).includes('有未保存的修改'), 'dirty tab aria-label is missing');

  step('open a second PDF without closing the first; the unsaved first tab is kept');
  await page.setInputFiles('input[type=file]', secondPath);
  await waitTabs(2, 'second.pdf');
  await waitEditorPages(2);
  assert((await page.locator('.pdfs-modal').count()) === 0, 'opening a new tab should not prompt about another tab');
  assert((await page.locator('.pdfs-workspace-title').innerText()).includes('2 个标签'), 'workspace summary did not reach two tabs');
  assert((await tab('demo.pdf').getAttribute('data-dirty')) === 'true', 'first tab lost its unsaved marker when the second opened');
  assert((await page.locator('#pdfs-annotation-text').count()) === 0, 'the new tab should not inherit the first tab selection');

  step('add a separate annotation to the second tab');
  await addTextAt(0.25, 0.34, '标签 B：第二个文档的草稿。');
  const secondText = await page.locator('#pdfs-annotation-text').inputValue();
  await page.waitForFunction(() => [...document.querySelectorAll('.pdfs-tab')].every((node) => node.dataset.dirty === 'true'));
  assert((await page.locator('.pdfs-pages-count').innerText()).trim() === '2', 'second PDF should show its own two pages');
  await page.screenshot({ path: path.join(artifacts, 'tabs-two.png') });

  step('switch tabs without mixing names, pages, selections or unsaved state');
  await switchTo('demo.pdf', 3);
  assert((await page.locator('#pdfs-annotation-text').inputValue()) === firstText, 'first tab lost its selected text after switching');
  assert((await page.locator('.pdfs-doc-status').innerText()).includes('未保存'), 'first tab should still be dirty after switching');
  await switchTo('second.pdf', 2);
  assert((await page.locator('#pdfs-annotation-text').inputValue()) === secondText, 'second tab lost its selected text after switching');
  assert((await page.locator('.pdfs-doc-status').innerText()).includes('未保存'), 'second tab should still be dirty after switching');

  step('remount with two tabs and restore both drafts');
  await page.evaluate(() => window.__dshPDFTest.remount());
  await waitTabs(2, 'second.pdf');
  await waitEditorPages(2);
  await page.waitForSelector('#pdfs-annotation-text');
  assert((await page.locator('#pdfs-annotation-text').inputValue()) === secondText, 'remount lost the second tab text');
  const restoredToast = await page.locator('.pdfs-toast').innerText().catch(() => '');
  assert(restoredToast.includes('2 个标签页') && restoredToast.includes('未保存'), 'remount did not report restoring two tabs: ' + restoredToast);
  await switchTo('demo.pdf', 3);
  assert((await page.locator('#pdfs-annotation-text').inputValue()) === firstText, 'remount lost the first tab text');

  step('undo stacks are independent per tab');
  // Creating a text annotation records the placeholder insertion as one step
  // and the typed text as another. Undo everything in the tab.
  await undoUntilEmpty();
  assert((await page.locator('#pdfs-annotation-text').count()) === 0, 'undo should remove the first tab text selection');
  assert(await toolButton('撤销').isDisabled(), 'first tab undo should be empty after undoing its only edit');
  await switchTo('second.pdf', 2);
  assert((await page.locator('#pdfs-annotation-text').inputValue()) === secondText, 'undoing the first tab changed the second tab');
  assert(!(await toolButton('撤销').isDisabled()), 'second tab should still have its own undo history');
  await undoUntilEmpty();
  assert(await toolButton('撤销').isDisabled(), 'second tab undo should be empty after undoing its only edit');
  assert(!(await toolButton('重做').isDisabled()), 'second tab should retain a redo history');
  await switchTo('demo.pdf', 3);
  assert(await toolButton('撤销').isDisabled(), 'first tab undo state leaked from the second tab');
  assert(!(await toolButton('重做').isDisabled()), 'first tab redo state was lost');

  step('closing an inactive dirty tab switches to it and asks before discarding');
  await switchTo('second.pdf', 2);
  await addTextAt(0.40, 0.58, '标签 B：关闭确认测试。');
  await page.waitForFunction(() => document.querySelector('.pdfs-tab.is-active')?.dataset.dirty === 'true');
  await switchTo('demo.pdf', 3);
  const guardedWhenDirtyInBackground = await page.evaluate(() => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  });
  assert(guardedWhenDirtyInBackground, 'beforeunload should remain guarded when only an inactive tab is dirty');
  await tab('second.pdf').locator('.pdfs-tab-close').click();
  let modal = page.locator('.pdfs-modal');
  await modal.waitFor();
  await waitTabs(2, 'second.pdf');
  const promptText = await modal.innerText();
  assert(promptText.includes('关闭 PDF 前保存修改？') && promptText.includes('second.pdf'), 'dirty inactive tab close prompt is missing context');
  await modal.getByRole('button', { name: '取消', exact: true }).click();
  await modal.waitFor({ state: 'detached' });
  assert((await page.locator('.pdfs-tab').count()) === 2, 'cancelling a tab close should keep both tabs');
  assert((await page.locator('.pdfs-tab.is-active .pdfs-tab-name').innerText()).includes('second.pdf'), 'cancelling should leave the requested tab active');
  assert((await page.locator('.pdfs-tab.is-active').getAttribute('data-dirty')) === 'true', 'cancelling must preserve the requested tab draft');
  await tab('second.pdf').locator('.pdfs-tab-close').click();
  modal = page.locator('.pdfs-modal');
  await modal.waitFor();
  await modal.getByRole('button', { name: '不保存并关闭', exact: true }).click();
  await waitTabs(1, 'demo.pdf');
  assert((await page.locator('.pdfs-tab', { hasText: 'second.pdf' }).count()) === 0, 'discarding did not remove the second tab');
  assert((await page.locator('.pdfs-thumb').count()) === 3, 'the remaining first tab did not stay active');

  step('closing an inactive clean tab is immediate; closing the last clean tab returns to welcome');
  await page.setInputFiles('input[type=file]', secondPath);
  await waitTabs(2, 'second.pdf');
  await waitEditorPages(2);
  await tab('demo.pdf').locator('.pdfs-tab-close').click();
  await waitTabs(1, 'second.pdf');
  assert((await page.locator('.pdfs-modal').count()) === 0, 'closing a clean inactive tab should not prompt');
  await tab('second.pdf').locator('.pdfs-tab-close').click();
  await page.waitForSelector('.pdfs-welcome');
  assert((await page.locator('.pdfs-app').count()) === 0, 'closing the last tab should unmount the editor');
  await page.evaluate(() => window.__dshPDFTest.remount());
  await page.waitForSelector('.pdfs-welcome');
  await page.waitForTimeout(200);
  assert((await page.locator('.pdfs-app').count()) === 0, 'closed tabs were restored after remount');

  step('save-and-close from a tab save the right file and leave the other dirty tab open');
  const savedTabPath = path.join(artifacts, 'tabs-saved.pdf');
  await fs.rm(savedTabPath, { force: true });
  await page.setInputFiles('input[type=file]', demoPath);
  await waitTabs(1, 'demo.pdf');
  await waitEditorPages(3);
  await addTextAt(0.14, 0.76, '标签 C：保存并关闭时保留另一份草稿。');
  await page.waitForFunction(() => document.querySelector('.pdfs-tab.is-active')?.dataset.dirty === 'true');
  await page.setInputFiles('input[type=file]', secondPath);
  await waitTabs(2, 'second.pdf');
  await waitEditorPages(2);
  await addTextAt(0.3, 0.46, '标签 D：保存到新文件后关闭。');

  await page.locator('.pdfs-tab.is-active .pdfs-tab-close').click();
  const saveClosePrompt = page.locator('.pdfs-modal');
  await saveClosePrompt.waitFor();
  await saveClosePrompt.getByRole('button', { name: '保存并关闭', exact: true }).click();
  await page.waitForSelector('.pdfs-file-browser');
  await page.locator('input[aria-label="文件夹路径"]').fill(artifacts);
  await page.locator('form.pdfs-browser-address button[type=submit]').click();
  await page.waitForFunction((dir) => {
    const input = document.querySelector('.pdfs-browser-address input');
    const list = document.querySelector('.pdfs-browser-list');
    return input && list && list.getAttribute('aria-busy') === 'false'
      && input.value.toLowerCase() === dir.toLowerCase();
  }, artifacts, { timeout: 30000 });
  await page.locator('input[aria-label="另存为文件名"]').fill('tabs-saved.pdf');
  await page.locator('.pdfs-browser-actions .pdfs-btn-primary').click();
  await page.waitForSelector('.pdfs-file-browser', { state: 'detached', timeout: 30000 });
  await waitTabs(1, 'demo.pdf');
  await waitEditorPages(3);
  const savedTabBytes = await fs.readFile(savedTabPath);
  assert(savedTabBytes.subarray(0, 4).toString() === '%PDF', 'save-and-close did not write a PDF file');
  assert((await PDFDocument.load(savedTabBytes)).getPageCount() === 2, 'save-and-close wrote the wrong tab content');
  assert((await tab('demo.pdf').getAttribute('data-dirty')) === 'true', 'saving and closing one tab changed the other tab');
  assert((await page.locator('#pdfs-annotation-text').inputValue()).includes('标签 C'), 'the other tab lost its selected draft');
  await tab('demo.pdf').locator('.pdfs-tab-close').click();
  await page.locator('.pdfs-modal').getByRole('button', { name: '不保存并关闭', exact: true }).click();
  await page.waitForSelector('.pdfs-welcome');

  if (errors.length) throw new Error('browser console errors: ' + errors.join(' | '));
  step('Multi-tab E2E OK');
} catch (error) {
  console.error('MULTI-TAB E2E FAILED:', error);
  await page.screenshot({ path: path.join(artifacts, 'tabs-failure.png') }).catch(() => {});
  console.error('errors:', errors);
  process.exitCode = 1;
} finally {
  await browser.close();
}
