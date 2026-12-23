// Local end-to-end check for layout-preserving Office imports and the
// certificate-signing UI. These cases require the local Windows/Office E2E
// environment; pure fallback logic is tested separately by pdf-create tests.
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const artifacts = path.join(__dirname, 'artifacts');
fs.mkdirSync(artifacts, { recursive: true });
const base = process.env.PDF_STUDIO_TEST_URL || 'http://127.0.0.1:7391';
const demoPath = path.join(__dirname, 'demo.pdf');
function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const browser = await chromium.launch({
  executablePath: process.env.PDF_STUDIO_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  headless: true,
  args: ['--no-sandbox'],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
page.setDefaultTimeout(60000);
const errors = [];
page.on('pageerror', (error) => errors.push(String(error?.stack || error)));
page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
const downloads = [];
page.on('download', (download) => downloads.push(download));

const fixtures = [
  { kind: 'docx', file: 'office-rich.docx', text: 'Office layout regression', label: 'Word' },
  { kind: 'pptx', file: 'office-rich.pptx', text: 'PPT', label: 'PowerPoint' },
];

async function downloadAndInspect() {
  const before = downloads.length;
  await page.locator('.pdfs-topbar button', { hasText: '下载' }).click();
  const deadline = Date.now() + 30000;
  while (downloads.length <= before && Date.now() < deadline) await page.waitForTimeout(80);
  if (downloads.length <= before) throw new Error('timed out waiting for the generated PDF download');
  const bytes = new Uint8Array(fs.readFileSync(await downloads.at(-1).path()));
  const task = pdfjs.getDocument({ data: bytes, useSystemFonts: false, verbosity: 0 });
  const document = await task.promise;
  try {
    let text = '';
    let images = 0;
    for (let number = 1; number <= document.numPages; number += 1) {
      const pdfPage = await document.getPage(number);
      const content = await pdfPage.getTextContent();
      text += content.items.map((item) => item.str || '').join(' ');
      const operators = await pdfPage.getOperatorList();
      images += operators.fnArray.filter((fn) => (
        fn === pdfjs.OPS.paintImageXObject
        || fn === pdfjs.OPS.paintInlineImageXObject
        || fn === pdfjs.OPS.paintImageMaskXObject
      )).length;
    }
    return { text, images, pages: document.numPages };
  } finally {
    await task.destroy();
  }
}

try {
  await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.pdfs-kb-home');
  const chooserPromise = page.waitForEvent('filechooser');
  await page.locator('.pdfs-kb-home button', { hasText: '直接打开 PDF' }).click();
  const chooser = await chooserPromise;
  await chooser.setFiles(demoPath);
  await page.waitForSelector('.pdfs-app', { timeout: 20000 });
  await page.waitForSelector('.pdfs-page-canvas', { timeout: 20000 });

  let expectedTabs = 1;
  for (const fixture of fixtures) {
    await page.locator('.pdfs-topbar button', { hasText: '文档工具' }).click();
    await page.locator('.pdfs-dt-tabs button', { hasText: '新建 PDF' }).click();
    await page.locator('select[aria-label="创建 PDF 的来源"]').selectOption(fixture.kind);
    await page.locator('input[aria-label="选择要创建的源文件"]').setInputFiles(
      path.join(__dirname, 'fixtures', fixture.file),
    );
    expectedTabs += 1;
    await page.locator('.pdfs-dt-modal button', { hasText: '创建并打开 PDF' }).click();
    await page.waitForFunction(() => !document.querySelector('.pdfs-dt-modal'), null, { timeout: 90000 });
    await page.waitForFunction((count) => document.querySelectorAll('.pdfs-tab').length === count,
      expectedTabs, { timeout: 90000 });
    await page.waitForFunction(
      () => document.querySelector('.pdfs-toast-text')?.textContent?.includes('已用 Microsoft Office 按原版式转换'),
      null,
      { timeout: 30000 },
    );
    const result = await downloadAndInspect();
    assert(result.pages >= 1, `${fixture.file} should convert to a PDF with at least one page`);
    assert(result.text.includes(fixture.text),
      `${fixture.file} converted PDF should keep its text content (expected ${fixture.text})`);
    assert(result.images > 0,
      `${fixture.file} converted PDF should keep at least one image or chart instead of becoming plain text only`);
    await page.screenshot({ path: path.join(artifacts, `office-${fixture.kind}-import.png`) });
  }

  assert(errors.length === 0, `unexpected page errors: ${errors.join('\n')}`);
  console.log('Office boundary E2E OK (DOCX + PPTX)');
} catch (error) {
  await page.screenshot({ path: path.join(artifacts, 'office-boundaries-failure.png') }).catch(() => {});
  console.log('page errors at failure:', errors.join('\n'));
  throw error;
} finally {
  await browser.close();
}
