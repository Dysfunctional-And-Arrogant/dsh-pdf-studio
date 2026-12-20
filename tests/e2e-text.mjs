// Text-selection, color-palette and markup regression for the built client.
// Requires `npm run test:ui:server` (or the equivalent --hold command).
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';

const dir = path.dirname(fileURLToPath(import.meta.url));
const artifacts = path.join(dir, 'artifacts');
await fs.mkdir(artifacts, { recursive: true });
const base = process.env.PDF_TEST_URL || 'http://127.0.0.1:7391';
const demoPath = path.join(dir, 'demo.pdf');
const outPath = path.join(artifacts, 'text-marked.pdf');
await fs.rm(outPath, { force: true });

const browser = await chromium.launch({
  executablePath: process.env.PDF_STUDIO_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  headless: true,
});
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
const page = await context.newPage();
const errors = [];
page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
page.on('pageerror', (error) => errors.push('pageerror: ' + error.message));

const step = (label) => console.log('•', label);
const assert = (condition, message) => { if (!condition) throw new Error(message); };
const buttonByText = (text) => page.locator('.pdfs-topbar button', { hasText: text });
const toolbar = page.locator('.pdfs-selection-tools');

async function assertColorChoices(label) {
  const swatches = await page.locator('.pdfs-props .pdfs-color-row .pdfs-swatch[data-color]').evaluateAll((elements) =>
    elements.map((element) => ({
      color: element.dataset.color,
      pressed: element.getAttribute('aria-pressed'),
      label: element.getAttribute('aria-label'),
    })));
  const available = new Set(swatches.map((item) => item.color));
  for (const color of ['#000000', '#6b7280', '#ffffff', '#dc2626', '#0ea5e9', '#16a34a']) {
    assert(available.has(color), `the ${label} palette is missing ${color}`);
  }
  assert(swatches.length >= 12, `the ${label} palette should expose common colors, got ${swatches.length}`);
  assert(swatches.some((item) => item.label?.includes('红色')), 'the red swatch should be named accessibly');
  console.log(`  palette: ${swatches.length} color swatches available — ${label}`);
}

async function chooseColor(color) {
  await page.locator(`.pdfs-props .pdfs-swatch[data-color="${color}"]`).click();
  await page.waitForFunction((value) => {
    const swatch = [...document.querySelectorAll('.pdfs-props .pdfs-swatch')]
      .find((element) => element.dataset.color === value);
    return swatch?.getAttribute('aria-pressed') === 'true';
  }, color);
}

async function enterTextSelection() {
  await page.waitForFunction(
    () => document.querySelector('.pdfs-sheet')?.dataset.textReady === 'true',
    null,
    { timeout: 30000 },
  );
}

async function normalizedTextSelectionRects() {
  return page.evaluate(() => window.__pdfStudioTest.selectionRectsNormalized());
}

async function dragSelectSpan(needle, { typeLine = false } = {}) {
  const found = await page.evaluate((text) => window.__pdfStudioTest.findText(text), needle);
  if (!found) throw new Error('text was not found in the PDFium character index: ' + needle);
  const box = found.box;
  const start = found.first;
  const end = found.last;
  if (typeLine) {
    // Drag from the first glyph of the line into the start of the following line.
    await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
    await page.mouse.down();
    await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2, { steps: 10 });
    await page.mouse.move(start.x + start.width / 2, start.y + start.height + 12, { steps: 10 });
    await page.mouse.up();
  } else {
    await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
    await page.mouse.down();
    await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2, { steps: 15 });
    await page.mouse.up();
  }
  await toolbar.waitFor({ timeout: 5000 });
  const selected = await page.evaluate(() => window.__pdfStudioTest.getSelection()?.text || '');
  assert(selected.includes(needle.slice(0, Math.min(6, needle.length))), 'drag did not select the expected text: ' + selected);
  return { box, selected };
}

async function addMarkup(kind, { expectProps = true } = {}) {
  await page.locator(`[data-markup-kind="${kind}"]`).click();
  await toolbar.waitFor({ state: 'detached', timeout: 5000 });
  await page.waitForFunction(() => document.querySelector('.pdfs-tab.is-active')?.dataset.dirty === 'true');
  if (expectProps) {
    await page.waitForSelector('.pdfs-props');
    assert((await page.locator('.pdfs-props h2').innerText()).includes('文字标记'), 'a newly added markup should be selected');
  }
}

async function selectionOperatorCount(file) {
  const bytes = new Uint8Array(await fs.readFile(file));
  const loadingTask = pdfjs.getDocument({ data: bytes, useSystemFonts: false });
  const doc = await loadingTask.promise;
  const page1 = await doc.getPage(1);
  const operators = await page1.getOperatorList();
  const count = {};
  for (const name of ['constructPath', 'stroke', 'fill', 'save', 'restore']) count[name] = 0;
  const fillRGB = new Set();
  const strokeRGB = new Set();
  const rgbKey = (args) => {
    // PDF.js 6 stores RGB setters as one "#rrggbb" string; older releases
    // passed an extra alpha plus three numeric channels.
    if (typeof args[0] === 'string') {
      const hex = args[0].replace('#', '');
      return [0, 2, 4].map((start) => parseInt(hex.slice(start, start + 2), 16)).join(',');
    }
    return Array.from(args).slice(0, 3).map((value) => {
      const channel = Number(value);
      return Math.round(channel <= 1 ? channel * 255 : channel);
    }).join(',');
  };
  for (let index = 0; index < operators.fnArray.length; index += 1) {
    const fn = operators.fnArray[index];
    if (fn === pdfjs.OPS.constructPath) {
      count.constructPath += 1;
      // PDF.js 6 packs the paint operator into constructPath: args[0] is
      // OPS.fill/OPS.stroke etc. Older versions emitted separate operators.
      const packedOp = operators.argsArray[index][0];
      if (packedOp === pdfjs.OPS.fill || packedOp === pdfjs.OPS.eoFill) count.fill += 1;
      if (packedOp === pdfjs.OPS.stroke || packedOp === pdfjs.OPS.closeStroke) count.stroke += 1;
    } else {
      for (const name of Object.keys(count)) if (fn === pdfjs.OPS[name]) count[name] += 1;
    }
    if (fn === pdfjs.OPS.setFillRGBColor) fillRGB.add(rgbKey(operators.argsArray[index]));
    if (fn === pdfjs.OPS.setStrokeRGBColor) strokeRGB.add(rgbKey(operators.argsArray[index]));
  }
  await loadingTask.destroy();
  return { ...count, fillRGB: [...fillRGB], strokeRGB: [...strokeRGB] };
}

function usesColor(operatorColors, hex) {
  const expected = [1, 3, 5].map((start) => parseInt(hex.slice(start, start + 2), 16));
  return operatorColors.some((value) => value.split(',').slice(0, 3)
    .every((channel, index) => Math.abs(Number(channel) - expected[index]) <= 2));
}

let failed = false;
try {
  step('open the demo PDF; text selection is the built-in default and has no tool button');
  await page.goto(base + '/');
  await page.waitForSelector('.pdfs-welcome');
  await page.setInputFiles('input[type=file]', demoPath);
  await page.waitForSelector('.pdfs-sheet');
  await page.waitForFunction(() => !document.querySelector('.pdfs-page-loading'));
  await page.waitForFunction(() => document.querySelectorAll('.pdfs-thumb').length === 3);
  const textModeTools = await page.locator('.pdfs-tool-btn[aria-pressed]').allTextContents();
  assert(textModeTools.length === 5 && !textModeTools.some((label) => /选字|选择/.test(label)),
    'selection should be built in; the toolbar keeps only the five drawing tools');
  await enterTextSelection();
  const sheet = await page.locator('.pdfs-sheet').boundingBox();
  assert(sheet, 'page sheet has no bounding box');
  assert(await page.locator('.pdfs-text-layer').count() === 0, 'the DOM text layer should be gone');
  console.log('  indexed characters:', await page.evaluate(() => window.__pdfStudioTest.getTextLength()));

  step('only text shows an I-beam cursor; drag-selecting opens four markup actions plus Ask');
  const cursors = await page.evaluate(() => {
    const sheet = document.querySelector('.pdfs-sheet');
    const stage = document.querySelector('.pdfs-stage');
    const overlay = document.querySelector('.pdfs-overlay');
    return {
      overlay: getComputedStyle(overlay).cursor,
      stage: getComputedStyle(stage).cursor,
      sheetBox: sheet.getBoundingClientRect().toJSON(),
    };
  });
  await page.mouse.move(sheet.x + sheet.width / 2, sheet.y + 20);
  console.log('  cursors:', { background: cursors.overlay, stage: cursors.stage });
  assert(cursors.overlay === 'default' && ['default', 'auto'].includes(cursors.stage),
    'the page background must not show an I-beam cursor');
  let selectedParagraph = await dragSelectSpan('这是一份用于体验');
  const normalZoomRects = await normalizedTextSelectionRects();
  const barBox = await toolbar.boundingBox();
  assert(barBox, 'selection toolbar has no bounding box');
  const selectionCenter = selectedParagraph.box.x + selectedParagraph.box.width / 2;
  assert(Math.abs(barBox.x + barBox.width / 2 - selectionCenter) < 90, 'selection toolbar is not aligned with the selected text');
  assert(barBox.y + barBox.height <= selectedParagraph.box.y + 1, 'selection toolbar should float above the selected line');
  assert(barBox.x >= 0 && barBox.x + barBox.width <= 1440, 'selection toolbar is outside the viewport');
  assert((await toolbar.locator('[data-markup-kind]').count()) === 4, 'all four text markup actions should be available');
  assert((await toolbar.locator('button').count()) === 5, 'the selection toolbar should have four markup actions and Ask');
  assert((await toolbar.locator('[data-selection-action="ask"]').count()) === 1, 'the Ask action should be present');
  assert((await page.locator('.pdfs-sel-target, .pdfs-sel-translate, .pdfs-translation-card').count()) === 0,
    'old translation controls should not be rendered');
  assert(!(await page.locator('.pdfs-root').innerText()).includes('翻译'), 'the removed translation phase should not mention translation in the UI');
  await page.screenshot({ path: path.join(artifacts, 'text-toolbar.png') });

  step('same selected text keeps PDF-relative geometry when zooming (no real-time text/image guessing)');
  await page.keyboard.press('Escape');
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const percent = Number.parseInt(await page.locator('.pdfs-zoom-percent').innerText(), 10);
    if (percent >= 150) break;
    await page.getByRole('button', { name: '放大' }).click();
    await page.waitForTimeout(80);
  }
  await page.waitForFunction(() => !document.querySelector('.pdfs-page-loading') && document.querySelector('.pdfs-sheet')?.dataset.textReady === 'true');
  selectedParagraph = await dragSelectSpan('这是一份用于体验');
  const zoomedRects = await normalizedTextSelectionRects();
  assert(zoomedRects.length === normalZoomRects.length, 'zoom changed the number of selected-line rectangles');
  const maxGeometryDrift = Math.max(...zoomedRects.map((rect, index) => Math.max(
    Math.abs(rect.x - normalZoomRects[index].x), Math.abs(rect.y - normalZoomRects[index].y),
    Math.abs(rect.w - normalZoomRects[index].w), Math.abs(rect.h - normalZoomRects[index].h),
  )));
  console.log('  zoom:', await page.locator('.pdfs-zoom-percent').innerText(), 'max normalized geometry drift:', maxGeometryDrift.toFixed(6));
  assert(maxGeometryDrift < 0.004, `selection geometry drifted on zoom: ${maxGeometryDrift}`);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '适合页面' }).click();
  await page.waitForFunction(() => !document.querySelector('.pdfs-page-loading') && document.querySelector('.pdfs-sheet')?.dataset.textReady === 'true');
  selectedParagraph = await dragSelectSpan('这是一份用于体验');

  step('apply a highlight; the selected markup can be edited from the properties panel');
  await addMarkup('highlight');
  assert((await page.locator('.pdfs-markup-kinds button[aria-pressed="true"]').innerText()).trim() === '高亮', 'highlight kind should be selected');
  assert((await page.locator('.pdfs-props').innerText()).includes('标记类型'), 'markup controls should be visible in properties');
  await assertColorChoices('highlight');
  await chooseColor('#dc2626');
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(artifacts, 'text-highlight.png') });

  step('a selected markup keeps its frame but stays fixed to its text');
  const beforeDrag = await page.evaluate(() => window.__pdfStudioTest.getSelectedAnnotation());
  assert(beforeDrag?.type === 'markup' && beforeDrag.rects.length > 0, 'the highlight should be the selected annotation');
  const handleX = selectedParagraph.box.x + selectedParagraph.box.width / 2;
  const handleY = selectedParagraph.box.y + selectedParagraph.box.height / 2;
  await page.mouse.move(handleX, handleY);
  await page.mouse.down();
  await page.mouse.move(handleX + 28, handleY + 14, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(200);
  const afterDrag = await page.evaluate(() => window.__pdfStudioTest.getSelectedAnnotation());
  assert(afterDrag?.id === beforeDrag.id, 'clicking should keep the markup selected and draw its frame');
  assert(afterDrag.rects[0].x === beforeDrag.rects[0].x && afterDrag.rects[0].y === beforeDrag.rects[0].y,
    'a text markup must stay fixed to its text instead of moving with the pointer');

  step('add underline, wavy and strike-through markups from separate text selections');
  await dragSelectSpan('本地编辑，不上传');
  await addMarkup('underline');
  assert((await page.locator('.pdfs-markup-kinds button[aria-pressed="true"]').innerText()).trim() === '下划线', 'underline kind should be selected');
  await chooseColor('#0ea5e9');

  const multiLine = await dragSelectSpan('文件解析、编辑和导出都在本机完成', { typeLine: true });
  console.log('  multi-line selection length:', multiLine.selected.length);
  const multiLineRects = await normalizedTextSelectionRects();
  console.log('  multi-line baseline rects:', JSON.stringify(multiLineRects));
  await addMarkup('wavy');
  await chooseColor('#16a34a');

  await dragSelectSpan('PDF STUDIO');
  await addMarkup('strike');
  assert((await page.locator('.pdfs-markup-kinds button[aria-pressed="true"]').innerText()).trim() === '删除线', 'strike kind should be selected');
  await chooseColor('#7c3aed');

  step('double-click a markup to add a comment; it opens focused in the properties panel');
  const comment = '需要核对这段说明的出处。';
  await page.mouse.dblclick(
    selectedParagraph.box.x + Math.min(24, selectedParagraph.box.width / 2),
    selectedParagraph.box.y + selectedParagraph.box.height / 2,
  );
  await page.waitForSelector('#pdfs-markup-comment');
  assert(await page.locator('#pdfs-markup-comment').evaluate((el) => el === document.activeElement),
    'comment field should be focused after double-clicking a markup');
  await page.locator('#pdfs-markup-comment').fill(comment);
  await page.locator('#pdfs-markup-comment').blur();
  await page.screenshot({ path: path.join(artifacts, 'text-comment.png') });

  step('the AI-translation phase has been removed, including its HTTP route');
  assert(await page.locator('.pdfs-root').getByText('翻译', { exact: false }).count() === 0,
    'no translation copy should remain after removing the feature');
  const removedResponse = await fetch(base + '/api/pdf-studio/translate', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '这是一份用于体验' }),
  });
  assert(removedResponse.status === 404, 'the removed translation route should return 404');

  step('Save As a real PDF and confirm the markup drawing operators were written');
  const beforeOps = await selectionOperatorCount(demoPath);
  await buttonByText('另存为').click();
  await page.waitForSelector('.pdfs-file-browser');
  await page.locator('input[aria-label="文件夹路径"]').fill(artifacts);
  await page.locator('form.pdfs-browser-address button[type=submit]').click();
  await page.waitForFunction((name) => {
    const input = document.querySelector('.pdfs-browser-address input');
    const list = document.querySelector('.pdfs-browser-list');
    return input && list && list.getAttribute('aria-busy') === 'false'
      && input.value.toLowerCase() === name.toLowerCase();
  }, artifacts, { timeout: 30000 });
  await page.locator('input[aria-label="另存为文件名"]').fill('text-marked.pdf');
  await page.locator('.pdfs-browser-actions .pdfs-btn-primary').click();
  await page.waitForSelector('.pdfs-file-browser', { state: 'detached', timeout: 30000 });
  await page.waitForFunction(() => [...document.querySelectorAll('.pdfs-toast')]
    .some((el) => el.innerText.includes('已保存到')), null, { timeout: 180000 });
  const stat = await fs.stat(outPath);
  assert(stat.isFile() && stat.size > 1000, 'marked PDF was not saved');
  console.log('  saved file:', stat.size, 'bytes');
  assert((await page.locator('.pdfs-tab.is-active .pdfs-tab-name').innerText()).includes('text-marked.pdf'), 'tab should be renamed after Save As');
  assert((await page.locator('.pdfs-tab.is-active').getAttribute('data-dirty')) === 'false', 'tab should be clean after Save As');
  const afterOps = await selectionOperatorCount(outPath);
  assert(afterOps.constructPath > beforeOps.constructPath, 'saved PDF has no new drawing paths for the markups');
  assert(afterOps.stroke > beforeOps.stroke, 'saved PDF has no new stroked underline/delete markup operators');
  assert(afterOps.fill > beforeOps.fill, 'saved PDF has no new filled highlight operators');
  assert(usesColor(afterOps.fillRGB, '#dc2626') && !usesColor(beforeOps.fillRGB, '#dc2626'),
    'the red highlight color was not written to the PDF');
  for (const [hex, label] of [['#0ea5e9', 'sky-blue underline'], ['#16a34a', 'green wavy line'], ['#7c3aed', 'purple strike-through']]) {
    assert(usesColor(afterOps.strokeRGB, hex) && !usesColor(beforeOps.strokeRGB, hex),
      `the ${label} color was not written to the PDF`);
  }
  console.log('  operator deltas:', {
    constructPath: afterOps.constructPath - beforeOps.constructPath,
    stroke: afterOps.stroke - beforeOps.stroke,
    fill: afterOps.fill - beforeOps.fill,
  });
  const annotationLoadingTask = pdfjs.getDocument({ data: new Uint8Array(await fs.readFile(outPath)), useSystemFonts: false });
  const annotationDoc = await annotationLoadingTask.promise;
  const savedAnnotations = await (await annotationDoc.getPage(1)).getAnnotations({ intent: 'display' });
  await annotationLoadingTask.destroy();
  const textMarkupAnnotations = savedAnnotations.filter((annotation) => (
    ['Highlight', 'Underline', 'Squiggly', 'StrikeOut'].includes(annotation.subtype)
  ));
  assert(textMarkupAnnotations.length === 4,
    `saved PDF should contain four real markup annotations, got ${textMarkupAnnotations.map((a) => a.subtype).join(', ')}`);
  const commented = textMarkupAnnotations.find((annotation) => annotation.subtype === 'Highlight');
  assert(commented?.contentsObj?.str === comment, 'the highlight comment was not stored in /Contents');
  assert(commented?.quadPoints?.length >= 8, 'the saved highlight has no /QuadPoints');
  assert(commented?.titleObj?.str === 'PDF Studio', 'the saved highlight should carry the document author');

  step('the saved PDF still exposes selectable text and survives a fresh page reload');
  const bytes = new Uint8Array(await fs.readFile(outPath));
  const savedLoadingTask = pdfjs.getDocument({ data: bytes, useSystemFonts: false });
  const savedDoc = await savedLoadingTask.promise;
  const savedText = (await (await savedDoc.getPage(1)).getTextContent()).items.map((item) => item.str).join(' ');
  await savedLoadingTask.destroy();
  assert(savedText.includes('这是一份用于体验 PDF 工作室的示例文档'), 'source text should remain selectable after save');
  await page.goto(base + '/');
  await page.waitForSelector('.pdfs-welcome');

  assert(errors.length === 0, 'browser errors were reported: ' + errors.join(' | '));
  console.log('• Text-selection E2E OK');
} catch (error) {
  failed = true;
  await page.screenshot({ path: path.join(artifacts, 'text-failure.png') }).catch(() => {});
  console.error(error);
  if (errors.length) console.error('browser errors:', errors);
  process.exitCode = 1;
} finally {
  await browser.close();
  if (failed) process.exit(1);
}
