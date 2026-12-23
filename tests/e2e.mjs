// End-to-end exercise against the real built client + real host route module.
// Requires `node tests/ui-harness.mjs --port 7391 --hold` to be running.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { PDFDocument, PDFName, PDFString } from 'pdf-lib';

const dir = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(dir);
const artifacts = path.join(dir, 'artifacts');
await fs.mkdir(artifacts, { recursive: true });
const base = process.env.PDF_TEST_URL || 'http://127.0.0.1:7391';
const outPath = path.join(artifacts, 'demo-edited.pdf');
await fs.rm(outPath, { force: true });

const browser = await chromium.launch({
  executablePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  headless: true,
});
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
const page = await context.newPage();
const errors = [];
page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
page.on('pageerror', (error) => errors.push('pageerror: ' + error.message));

const step = (label) => console.log('•', label);
const count = (selector) => page.locator(selector).count();
function parseCssColor(value) {
  const text = value.trim();
  const srgb = text.match(/^color\(srgb\s+([^)]+)\)$/);
  const channels = srgb
    ? srgb[1].split(/[\s/]+/).filter(Boolean).map(Number).map((part, index) => index < 3 ? part * 255 : part)
    : text.match(/^rgba?\(([^)]+)\)$/)?.[1].replaceAll(',', ' ').split(/[\s/]+/).filter(Boolean).map(Number);
  if (!channels || channels.length < 3) throw new Error(`unrecognised CSS color: ${value}`);
  return { r: channels[0], g: channels[1], b: channels[2], a: channels[3] ?? 1 };
}
function relativeLuminance({ r, g, b }) {
  const linear = [r, g, b].map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
}
function contrastRatio(foreground, background) {
  const a = relativeLuminance(foreground);
  const b = relativeLuminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}
function assertNeutral(value, selector) {
  const { r, g, b } = parseCssColor(value);
  if (b - r > 24 && b - g > 10) {
    throw new Error(`${selector} is using a blue accent (${value}); the workspace palette should stay neutral black/white`);
  }
}
async function assertColorOptions(label) {
  const colors = await page.locator('.pdfs-props .pdfs-color-row .pdfs-swatch[data-color]').evaluateAll((elements) =>
    [...new Set(elements.map((element) => element.dataset.color))]);
  for (const color of ['#000000', '#dc2626', '#0ea5e9']) {
    if (!colors.includes(color)) throw new Error(`${label} is missing the common color ${color}`);
  }
  console.log(`  color choices: ${colors.length} distinct colors — ${label}`);
}
// Both colors must be opaque here. This targets buttons whose background is
// solid; transparent/overlay surfaces are exercised by the visual workflow.
async function assertTextContrast(selector, minimum = 4.5) {
  const info = await page.locator(selector).first().evaluate((element) => {
    const style = getComputedStyle(element);
    return { color: style.color, background: style.backgroundColor, text: element.innerText.trim() };
  });
  const fg = parseCssColor(info.color);
  const bg = parseCssColor(info.background);
  if (fg.a < 1 || bg.a < 1) throw new Error(`contrast check needs opaque colors for ${selector}: ${info.color} on ${info.background}`);
  const ratio = contrastRatio(fg, bg);
  if (ratio < minimum) throw new Error(`${selector} (${info.text}) contrast ${ratio.toFixed(2)}:1 is below ${minimum}:1 (${info.color} on ${info.background})`);
  console.log(`  contrast: ${ratio.toFixed(2)}:1 — ${info.text}; ${info.color} on ${info.background}`);
}
const overlayBox = async () => {
  const box = await page.locator('.pdfs-overlay').boundingBox();
  if (!box) throw new Error('overlay has no bounding box');
  return box;
};
const clickTool = (prefix) => page.locator(`.pdfs-tool-btn[title^="${prefix}"]`).click();
async function dragRel(fromX, fromY, toX, toY) {
  const b = await overlayBox();
  await page.mouse.move(b.x + b.width * fromX, b.y + b.height * fromY);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width * (fromX + toX) / 2, b.y + b.height * (fromY + toY) / 2, { steps: 8 });
  await page.mouse.move(b.x + b.width * toX, b.y + b.height * toY, { steps: 8 });
  await page.mouse.up();
}
const buttonByText = (text) => page.locator('.pdfs-topbar button', { hasText: text });
async function extractPdfTexts(file) {
  const bytes = new Uint8Array(await fs.readFile(file));
  const loadingTask = pdfjs.getDocument({ data: bytes, useSystemFonts: false });
  const document = await loadingTask.promise;
  const pages = [];
  for (let number = 1; number <= document.numPages; number += 1) {
    const text = (await (await document.getPage(number)).getTextContent()).items.map((item) => item.str).join(' ');
    pages.push(text);
  }
  await loadingTask.destroy();
  return pages;
}

async function makeProtectedPdf(file) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([400, 500]);
  const field = doc.getForm().createTextField('customer.name');
  field.addToPage(page, { x: 30, y: 370, width: 180, height: 24 });
  const outlinesRef = doc.context.nextRef();
  const itemRef = doc.context.nextRef();
  doc.context.assign(outlinesRef, doc.context.obj({
    Type: 'Outlines', First: itemRef, Last: itemRef, Count: 1,
  }));
  doc.context.assign(itemRef, doc.context.obj({
    Title: PDFString.of('Chapter 1'),
    Parent: outlinesRef,
    Dest: doc.context.obj([page.ref, PDFName.of('Fit')]),
  }));
  doc.catalog.set(PDFName.of('Outlines'), outlinesRef);
  await fs.writeFile(file, await doc.save());
}

try {
  const protectedPath = path.join(artifacts, 'protected.pdf');
  await makeProtectedPdf(protectedPath);

  step('open the browser harness and open tests/demo.pdf');
  await page.goto(base + '/');
  await page.waitForSelector('.pdfs-welcome');
  // The workspace keeps the host's original black/white look. The reset must
  // not outrank the primary button's white label, and the theme must not drift
  // back to the blue accent token.
  await assertTextContrast('.pdfs-welcome .pdfs-btn-primary');
  const welcomeTheme = await page.locator('.pdfs-welcome').evaluate((root) => {
    const button = getComputedStyle(root.querySelector('.pdfs-btn-primary'));
    const emphasis = getComputedStyle(root.querySelector('h1 em'));
    return { buttonBackground: button.backgroundColor, emphasis: emphasis.color };
  });
  assertNeutral(welcomeTheme.buttonBackground, '.pdfs-btn-primary background');
  assertNeutral(welcomeTheme.emphasis, '.pdfs-welcome h1 em');
  console.log('  neutral theme: primary button background + welcome emphasis are black/white');
  await page.setInputFiles('input[type=file]', path.join(dir, 'demo.pdf'));
  await page.waitForSelector('.pdfs-sheet');
  await page.waitForFunction(() => document.querySelectorAll('.pdfs-thumb').length === 3
    && !document.querySelector('.pdfs-page-loading'));
  await page.waitForTimeout(700);
  if (errors.length) throw new Error('console before editing: ' + errors.join(' | '));
  console.log('  thumbs:', await count('.pdfs-thumb'), 'tools:', await count('.pdfs-tool-btn'));
  await page.screenshot({ path: path.join(artifacts, 'demo-opened.png') });

  step('add an edited Chinese text annotation');
  await clickTool('文本');
  // Playwright leaves the pointer on the button, so :hover (which is correct
  // to override is-active) would be measured and the 150 ms color transition
  // could still be mid-flight. Move away and wait for the selected state.
  await page.mouse.move(0, 0);
  await page.waitForTimeout(260);
  await assertTextContrast('.pdfs-tool-btn.is-active');
  const activeToolTheme = await page.locator('.pdfs-tool-btn.is-active').evaluate((element) => {
    const style = getComputedStyle(element);
    return { foreground: style.color, background: style.backgroundColor };
  });
  assertNeutral(activeToolTheme.foreground, 'active tool label');
  assertNeutral(activeToolTheme.background, 'active tool background');
  const textPanel = await page.locator('.pdfs-props').innerText();
  if (!textPanel.includes('文字颜色') || !textPanel.includes('字号') || textPanel.includes('描边颜色')) {
    throw new Error('text tool is showing the wrong default style controls');
  }
  await assertColorOptions('text');
  const b1 = await overlayBox();
  await page.mouse.click(b1.x + b1.width * 0.10, b1.y + b1.height * 0.79);
  await page.waitForSelector('#pdfs-annotation-text');
  await page.locator('#pdfs-annotation-text').fill('E2E 批注：让每一页都成为工作稿。\nSecond line wraps automatically.');
  await page.waitForTimeout(250);
  const textValue = await page.locator('#pdfs-annotation-text').inputValue();
  if (!textValue.startsWith('E2E 批注')) throw new Error('text annotation editor did not accept input');
  if (await page.locator('.pdfs-props').innerText().then((text) => !text.includes('文本 · 已选中'))) {
    throw new Error('the new text was not selected/editable');
  }

  step('simulate switching to another DSH sidebar destination and back');
  await page.evaluate(() => window.__dshPDFTest.remount());
  await page.waitForSelector('#pdfs-annotation-text');
  await page.waitForSelector('.pdfs-overlay');
  if (await page.locator('#pdfs-annotation-text').inputValue() !== textValue) {
    throw new Error('leaving and returning to the panel lost the text annotation');
  }
  if (!(await page.locator('.pdfs-doc-status').innerText()).includes('未保存')) {
    throw new Error('the restored document is not marked dirty');
  }

  step('add highlight, rectangle, ellipse and ink annotations');
  await clickTool('荧光笔');
  const highlightPanel = await page.locator('.pdfs-props').innerText();
  if (!highlightPanel.includes('荧光笔颜色') || !highlightPanel.includes('不透明度') || highlightPanel.includes('描边颜色')) {
    throw new Error('highlight tool is showing the wrong default style controls');
  }
  await assertColorOptions('highlight');
  await dragRel(0.12, 0.35, 0.68, 0.35);
  await clickTool('矩形');
  const rectPanel = await page.locator('.pdfs-props').innerText();
  if (!rectPanel.includes('描边颜色') || !rectPanel.includes('填充颜色')) {
    throw new Error('rectangle tool is missing shape style controls');
  }
  await assertColorOptions('rectangle');
  const redStroke = page.locator('.pdfs-color-row[aria-label="描边颜色"] .pdfs-swatch[data-color="#dc2626"]');
  await redStroke.click();
  await dragRel(0.58, 0.60, 0.84, 0.70);
  if (!(await page.locator('.pdfs-props').innerText()).includes('矩形 · 已选中')) {
    throw new Error('the new rectangle was not selected after drawing');
  }
  if (await redStroke.getAttribute('aria-pressed') !== 'true') {
    throw new Error('the rectangle did not use the default style that was set before drawing');
  }
  await clickTool('椭圆');
  await dragRel(0.56, 0.74, 0.84, 0.86);
  await clickTool('画笔');
  const inkPanel = await page.locator('.pdfs-props').innerText();
  if (!inkPanel.includes('笔迹颜色') || !inkPanel.includes('笔迹粗细') || inkPanel.includes('填充颜色')) {
    throw new Error('pen tool is showing the wrong default style controls');
  }
  await assertColorOptions('pen');
  const b2 = await overlayBox();
  const stroke = [[0.10, 0.92], [0.14, 0.88], [0.18, 0.93], [0.22, 0.88], [0.27, 0.92], [0.33, 0.89]];
  await page.mouse.move(b2.x + b2.width * stroke[0][0], b2.y + b2.height * stroke[0][1]);
  await page.mouse.down();
  for (const [x, y] of stroke.slice(1)) {
    await page.mouse.move(b2.x + b2.width * x, b2.y + b2.height * y, { steps: 7 });
  }
  await page.mouse.up();
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(artifacts, 'demo-annotated.png') });

  step('undo then redo the latest stroke');
  const undo = page.locator('.pdfs-tool-btn[aria-label="撤销"]');
  const redo = page.locator('.pdfs-tool-btn[aria-label="重做"]');
  if (await undo.isDisabled()) throw new Error('undo should be enabled after drawing');
  await undo.click();
  await page.waitForFunction(() => !document.querySelector('.pdfs-tool-btn[aria-label="重做"]').disabled);
  if (await redo.isDisabled()) throw new Error('redo should be enabled after undo');
  await redo.click();
  await page.waitForTimeout(250);

  step('rotate and restore the page; duplicate and delete the copy');
  await page.locator('.pdfs-page-op[title="向右旋转 90°"]').click();
  await page.waitForFunction(() => {
    const s = document.querySelector('.pdfs-sheet');
    return s && s.clientWidth > s.clientHeight;
  });
  await page.waitForTimeout(300);
  await page.locator('.pdfs-page-op[title="向左旋转 90°"]').click();
  await page.waitForFunction(() => {
    const s = document.querySelector('.pdfs-sheet');
    return s && s.clientWidth < s.clientHeight;
  });
  await page.waitForTimeout(300);
  console.log('  page-op titles:', await page.locator('.pdfs-page-op').evaluateAll((els) => els.map((el) => el.getAttribute('title'))));
  await page.locator('.pdfs-page-op[title="复制这一页"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.pdfs-thumb').length === 4);
  if ((await page.locator('.pdfs-pages-count').innerText()).trim() !== '4') throw new Error('page count badge did not update');
  await page.locator('.pdfs-page-op[title="删除这一页"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.pdfs-thumb').length === 3);
  await page.waitForTimeout(400);

  step('Save As from the file browser into tests/artifacts');
  await buttonByText('另存为').click();
  await page.waitForSelector('.pdfs-file-browser');
  const address = page.locator('input[aria-label="文件夹路径"]');
  await address.fill(artifacts);
  await page.locator('form.pdfs-browser-address button[type=submit]').click();
  await page.waitForFunction((name) => {
    const input = document.querySelector('.pdfs-browser-address input');
    const list = document.querySelector('.pdfs-browser-list');
    return input && list && list.getAttribute('aria-busy') === 'false'
      && input.value.toLowerCase() === name.toLowerCase();
  }, artifacts, { timeout: 30000 });
  await page.locator('input[aria-label="另存为文件名"]').fill('demo-edited.pdf');
  await page.locator('.pdfs-browser-actions .pdfs-btn-primary').click();
  await page.waitForSelector('.pdfs-file-browser', { state: 'detached', timeout: 30000 });
  await page.waitForFunction(() => [...document.querySelectorAll('.pdfs-toast')]
    .some((el) => el.innerText.includes('已保存到')), null, { timeout: 180000 });
  console.log('  saved file:', (await fs.stat(outPath)).size, 'bytes');
  await page.screenshot({ path: path.join(artifacts, 'demo-saved-as.png') });
  await page.locator('.pdfs-toast-close').click();
  await page.waitForSelector('.pdfs-toast', { state: 'detached' });

  step('make a second edit and Save (write back to the saved file)');
  await clickTool('文本');
  const b3 = await overlayBox();
  await page.mouse.click(b3.x + b3.width * 0.10, b3.y + b3.height * 0.62);
  await page.waitForSelector('#pdfs-annotation-text');
  await page.locator('#pdfs-annotation-text').fill('第二次修改：写回原文件。');
  await page.waitForTimeout(150);
  if (await page.locator('#pdfs-annotation-text').inputValue() !== '第二次修改：写回原文件。') {
    throw new Error('second text annotation did not accept input');
  }
  const beforeStat = await fs.stat(outPath);
  const saveButton = page.locator('.pdfs-topbar button[title^="保存到原文件"]');
  await saveButton.click();
  await page.waitForFunction(() => [...document.querySelectorAll('.pdfs-toast')]
    .some((el) => el.innerText.includes('已保存到')), null, { timeout: 180000 });
  await page.waitForTimeout(500);
  const afterStat = await fs.stat(outPath);
  if (afterStat.mtimeMs <= beforeStat.mtimeMs) throw new Error('write-back did not update the saved file');
  console.log('  write-back updated:', afterStat.size, 'bytes');
  const writtenPages = await extractPdfTexts(outPath);
  if (writtenPages.length !== 3) throw new Error('write-back changed the page count');
  if (!writtenPages[0].includes('E2E 批注：让每一页都成为工作稿') || !writtenPages[0].includes('Second line wraps') || !writtenPages[0].includes('automatically.')) {
    throw new Error('page 1 annotation text is not extractable after save');
  }
  if (!writtenPages[1].includes('第二次修改：写回原文件。')) throw new Error('write-back annotation is missing from page 2');

  step('download a PDF copy');
  const downloadPromise = page.waitForEvent('download', { timeout: 180000 });
  await buttonByText('下载').click();
  const download = await downloadPromise;
  if (!/\.pdf$/i.test(download.suggestedFilename())) throw new Error('download is not a PDF: ' + download.suggestedFilename());
  const downloadedPath = path.join(artifacts, 'demo-downloaded.pdf');
  await download.saveAs(downloadedPath);
  console.log('  downloaded:', download.suggestedFilename(), (await fs.stat(downloadedPath)).size, 'bytes');
  const downloadedPages = await extractPdfTexts(downloadedPath);
  if (downloadedPages.length !== 3 || !downloadedPages[0].includes('E2E 批注') || !downloadedPages[1].includes('第二次修改：写回原文件。')) {
    throw new Error('downloaded PDF is missing the edited text or pages');
  }

  step('narrow window keeps properties reachable as a drawer');
  await page.setViewportSize({ width: 520, height: 780 });
  await page.waitForTimeout(350);
  if (await page.locator('.pdfs-props').isVisible()) {
    await page.locator('.pdfs-props-close').click();
    await page.waitForSelector('.pdfs-props', { state: 'detached' });
  }
  await page.locator('.pdfs-statusbar button[aria-label="显示属性面板"]').click();
  await page.waitForSelector('.pdfs-props');
  const propsBox = await page.locator('.pdfs-props').boundingBox();
  if (!propsBox || propsBox.width < 150 || propsBox.height < 300 || propsBox.x < 0 || propsBox.x + propsBox.width > 521) {
    throw new Error('narrow-window properties drawer has unexpected geometry: ' + JSON.stringify(propsBox));
  }
  await page.locator('.pdfs-props-close').click();
  await page.waitForSelector('.pdfs-props', { state: 'detached' });
  await clickTool('文本');
  const narrowOverlay = await overlayBox();
  await page.mouse.click(narrowOverlay.x + narrowOverlay.width * 0.3, narrowOverlay.y + narrowOverlay.height * 0.45);
  await page.waitForSelector('#pdfs-annotation-text');
  if (!(await page.locator('.pdfs-props').isVisible())) {
    throw new Error('creating a text annotation in a narrow window did not reveal its editor');
  }
  await page.locator('#pdfs-annotation-text').fill('窄窗口测试：属性抽屉可编辑。');
  await page.screenshot({ path: path.join(artifacts, 'narrow-props.png') });

  step('close the dirty tab with save, discard and cancel; closing keeps the welcome screen empty');
  const closeButton = page.locator('.pdfs-tab.is-active .pdfs-tab-close');
  const closeBox = await closeButton.boundingBox();
  if (!closeBox || closeBox.width < 20 || closeBox.height < 20
    || closeBox.x < 0 || closeBox.x + closeBox.width > 521) {
    throw new Error('the close-PDF button is not reachable in a narrow window: ' + JSON.stringify(closeBox));
  }
  await closeButton.click();
  let closePrompt = page.locator('.pdfs-modal');
  await closePrompt.waitFor();
  await page.waitForTimeout(260);
  const closePromptText = await closePrompt.innerText();
  if (!closePromptText.includes('关闭 PDF 前保存修改？')
    || !closePromptText.includes('demo-edited.pdf')
    || !closePromptText.includes('保存并关闭')
    || !closePromptText.includes('不保存并关闭')) {
    throw new Error('unsaved close prompt is missing expected choices: ' + closePromptText);
  }
  await page.screenshot({ path: path.join(artifacts, 'close-prompt.png') });
  await closePrompt.getByRole('button', { name: '取消', exact: true }).click();
  await closePrompt.waitFor({ state: 'detached' });
  if (!(await page.locator('.pdfs-app').count())
    || !(await page.locator('.pdfs-doc-status').innerText()).includes('未保存')) {
    throw new Error('cancelling the close prompt should keep the dirty PDF open');
  }

  await closeButton.click();
  await page.locator('.pdfs-modal').getByRole('button', { name: '保存并关闭', exact: true }).click();
  await page.waitForSelector('.pdfs-welcome', { timeout: 180000 });
  await page.waitForSelector('.pdfs-toast');
  if (!(await page.locator('.pdfs-toast').innerText()).includes('已保存并关闭当前 PDF')) {
    throw new Error('saving then closing did not show the saved-and-closed notice');
  }
  if (await page.locator('.pdfs-app').count()) throw new Error('the editor is still mounted after save-and-close');
  const closedPages = await extractPdfTexts(outPath);
  if (!closedPages.some((text) => text.includes('窄窗口测试：属性抽屉可编辑。'))) {
    throw new Error('save-and-close did not write the pending narrow-window edit to disk');
  }

  await page.evaluate(() => window.__dshPDFTest.remount());
  await page.waitForSelector('.pdfs-welcome');
  await page.waitForTimeout(200);
  if (await page.locator('.pdfs-app').count()) throw new Error('a closed PDF was restored after remount');

  await page.setInputFiles('input[type=file]', path.join(dir, 'demo.pdf'));
  await page.waitForSelector('.pdfs-sheet');
  await page.waitForFunction(() => document.querySelectorAll('.pdfs-thumb').length === 3
    && !document.querySelector('.pdfs-page-loading'));
  await closeButton.click();
  await page.waitForSelector('.pdfs-welcome');
  if (await page.locator('.pdfs-modal').count()) throw new Error('closing a clean PDF should not show an unsaved prompt');

  await page.setInputFiles('input[type=file]', path.join(dir, 'demo.pdf'));
  await page.waitForSelector('.pdfs-sheet');
  await page.waitForFunction(() => document.querySelectorAll('.pdfs-thumb').length === 3
    && !document.querySelector('.pdfs-page-loading'));
  await clickTool('文本');
  const closeOverlay = await overlayBox();
  await page.mouse.click(closeOverlay.x + closeOverlay.width * 0.2, closeOverlay.y + closeOverlay.height * 0.55);
  await page.waitForSelector('#pdfs-annotation-text');
  await page.locator('#pdfs-annotation-text').fill('关闭测试：未保存的草稿。');

  await closeButton.click();
  closePrompt = page.locator('.pdfs-modal');
  await closePrompt.waitFor();
  await closePrompt.getByRole('button', { name: '保存并关闭', exact: true }).click();
  await page.waitForSelector('.pdfs-file-browser');
  await page.locator('.pdfs-browser-actions').getByRole('button', { name: '取消', exact: true }).click();
  await page.waitForSelector('.pdfs-file-browser', { state: 'detached' });
  if (!(await page.locator('.pdfs-app').count())) throw new Error('cancelling save-as should return to the still-open PDF');
  await closeButton.click();
  await page.locator('.pdfs-modal').getByRole('button', { name: '不保存并关闭', exact: true }).click();
  await page.waitForSelector('.pdfs-welcome');
  await page.evaluate(() => window.__dshPDFTest.remount());
  await page.waitForSelector('.pdfs-welcome');
  await page.waitForTimeout(200);
  if (await page.locator('.pdfs-app').count()) throw new Error('discarding the close prompt should not restore the draft');

  step('copy a page with bookmarks and form fields without losing the mapped structures');
  const page2 = await context.newPage();
  await page2.goto(base + '/');
  await page2.waitForSelector('.pdfs-welcome');
  await page2.setInputFiles('input[type=file]', protectedPath);
  await page2.waitForSelector('.pdfs-sheet');
  await page2.waitForFunction(() => document.querySelectorAll('.pdfs-thumb').length === 1);
  await page2.locator('.pdfs-page-op[title="复制这一页"]').click();
  await page2.waitForFunction(() => document.querySelectorAll('.pdfs-thumb').length === 2);
  const protectedDownload = page2.waitForEvent('download', { timeout: 180000 });
  await page2.locator('.pdfs-topbar button', { hasText: '下载' }).click();
  const protectedFile = await protectedDownload;
  if (!/\.pdf$/i.test(protectedFile.suggestedFilename())) throw new Error('protected sample did not download as PDF');
  if (await page2.locator('.pdfs-modal').count()) {
    throw new Error('the obsolete structure-loss warning is still shown for a mapped page copy');
  }
  const copiedBytes = await fs.readFile(await protectedFile.path());
  const copiedDocument = await PDFDocument.load(copiedBytes);
  if (copiedDocument.getPageCount() !== 2) throw new Error('the copied page should be present in the downloaded PDF');
  if (!copiedDocument.getForm().getFields().some((field) => field.getName() === 'customer.name')) {
    throw new Error('the form field on a retained source page should survive a page copy');
  }
  const copiedTask = pdfjs.getDocument({ data: new Uint8Array(copiedBytes), verbosity: 0 });
  const copiedPdf = await copiedTask.promise;
  try {
    const outline = await copiedPdf.getOutline();
    if (!outline?.some((item) => item.title === 'Chapter 1')) {
      throw new Error('the bookmark should survive a page copy and still be readable');
    }
  } finally {
    await copiedTask.destroy();
  }
  await page2.close();

  if (errors.length) throw new Error('browser console errors: ' + errors.join(' | '));
  step('E2E OK');
} catch (error) {
  console.error('E2E FAILED:', error);
  await page.screenshot({ path: path.join(artifacts, 'e2e-failure.png') }).catch(() => {});
  console.error('errors:', errors);
  process.exitCode = 1;
} finally {
  await browser.close();
}
