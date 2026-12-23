// Local end-to-end smoke for the Document tools panel and its new PDF features.
import { chromium } from 'playwright-core';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';

const require = createRequire(import.meta.url);
const forge = require('node-forge');
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const artifacts = path.join(__dirname, 'artifacts');
fs.mkdirSync(artifacts, { recursive: true });
const base = process.env.PDF_STUDIO_TEST_URL || 'http://127.0.0.1:7391';
const demoPath = path.join(__dirname, 'demo.pdf');
const certificatePassword = 'e2e certificate password';
const certificatePath = path.join(artifacts, 'e2e-signing-certificate.p12');

function writeTestCertificate(file) {
  const keys = forge.pki.rsa.generateKeyPair({ bits: 2048, e: 65537 });
  const certificate = forge.pki.createCertificate();
  certificate.publicKey = keys.publicKey;
  certificate.serialNumber = `01${crypto.randomBytes(8).toString('hex')}`;
  certificate.validity.notBefore = new Date(Date.now() - 60 * 60 * 1000);
  certificate.validity.notAfter = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const attributes = [
    { name: 'commonName', value: 'DSH E2E Signer' },
    { name: 'organizationName', value: 'DSH Local Tests' },
  ];
  certificate.setSubject(attributes);
  certificate.setIssuer(attributes);
  certificate.setExtensions([
    { name: 'basicConstraints', cA: false },
    { name: 'keyUsage', digitalSignature: true },
  ]);
  certificate.sign(keys.privateKey, forge.md.sha256.create());
  const p12 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [certificate], certificatePassword, { algorithm: '3des' });
  fs.writeFileSync(file, Buffer.from(forge.asn1.toDer(p12).getBytes(), 'binary'));
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
async function waitUntil(predicate, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  throw new Error('Timed out waiting for an expected condition');
}

const browser = await chromium.launch({
  executablePath: process.env.PDF_STUDIO_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  headless: true,
  args: ['--no-sandbox'],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const errors = [];
page.on('pageerror', (error) => errors.push(String(error?.stack || error)));
page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
let downloadCount = 0;
const downloadNames = [];
const downloads = [];
writeTestCertificate(certificatePath);
page.on('download', (download) => {
  downloadCount += 1;
  downloadNames.push(download.suggestedFilename());
  downloads.push(download);
});

try {
  await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.pdfs-kb-home');
  const chooserPromise = page.waitForEvent('filechooser');
  await page.locator('.pdfs-kb-home button', { hasText: '直接打开 PDF' }).click();
  const chooser = await chooserPromise;
  await chooser.setFiles(demoPath);
  await page.waitForSelector('.pdfs-app', { timeout: 20000 });
  await page.waitForSelector('.pdfs-page-canvas', { timeout: 20000 });
  await page.waitForFunction(
    () => document.querySelector('.pdfs-sheet')?.dataset.textReady === 'true',
    null,
    { timeout: 30000 },
  );

  await page.locator('.pdfs-topbar button', { hasText: '文档工具' }).click();
  await page.waitForSelector('.pdfs-dt-modal');
  assert(await page.locator('.pdfs-dt-tabs button').count() === 6, 'document tools should have six tabs');

  // Bookmark: add from the current page and jump through it.
  await page.locator('input[aria-label="新书签标题"]').fill('重点页');
  await page.locator('.pdfs-dt-modal button', { hasText: '添加当前页书签' }).click();
  await page.waitForSelector('.pdfs-dt-item');
  assert((await page.locator('input[aria-label="书签 1 标题"]').inputValue()) === '重点页',
    'bookmark title should appear');

  // Add a real comment through a text highlight, then approve it from Document tools.
  await page.locator('.pdfs-dt-modal button[aria-label="关闭文档工具"]').click();
  const phrase = await page.evaluate(() => window.__pdfStudioTest.findText('这是一份用于体验'));
  assert(Boolean(phrase), 'demo text should be locatable in the text layer');
  await page.mouse.move(phrase.first.x + phrase.first.width / 2, phrase.first.y + phrase.first.height / 2);
  await page.mouse.down();
  await page.mouse.move(phrase.last.x + phrase.last.width / 2, phrase.last.y + phrase.last.height / 2, { steps: 15 });
  await page.mouse.up();
  await page.waitForSelector('.pdfs-selection-tools', { timeout: 5000 });
  await page.locator('[data-markup-kind="highlight"]').click();
  await page.waitForSelector('#pdfs-markup-comment', { timeout: 8000 });
  await page.locator('#pdfs-markup-comment').fill('请核对这一处。');
  await page.waitForTimeout(120);
  await page.locator('.pdfs-topbar button', { hasText: '文档工具' }).click();
  await page.locator('.pdfs-dt-tabs button', { hasText: '评论与批准' }).click();
  await page.waitForSelector('.pdfs-dt-comment');
  assert((await page.locator('.pdfs-dt-comment').innerText()).includes('请核对这一处。'), 'comment should appear in review');
  await page.locator('.pdfs-dt-comment select').selectOption('approved');
  await page.waitForFunction(() => document.querySelector('.pdfs-dt-pane')?.textContent?.includes('已统计批准 1 条'));
  assert((await page.locator('.pdfs-dt-comment select').inputValue()) === 'approved', 'approval state should stick');

  await page.locator('.pdfs-dt-tabs button', { hasText: '表单与签名' }).click();
  await page.waitForFunction(
    () => document.querySelector('.pdfs-dt-pane')?.textContent?.includes('没有可填写的 AcroForm'),
    null,
    { timeout: 8000 },
  );
  assert((await page.locator('.pdfs-dt-pane').innerText()).includes('这个 PDF 没有可填写的 AcroForm'),
    'form tab should explain that the demo has no AcroForm fields');
  assert(await page.locator('.pdfs-dt-pane button', { hasText: '添加签名' }).count() === 1,
    'signature action should be present');

  await page.locator('.pdfs-dt-modal input[aria-label="签名文字"]').fill('签名测试');
  await page.locator('.pdfs-dt-modal button', { hasText: '添加签名' }).click();
  await page.waitForFunction(() => !document.querySelector('.pdfs-dt-modal'), null, { timeout: 8000 });
  await page.waitForSelector('#pdfs-annotation-text', { timeout: 8000 });
  assert((await page.locator('#pdfs-annotation-text').inputValue()) === '签名测试',
    'signature should be added as editable text');
  await page.screenshot({ path: path.join(artifacts, 'document-tools-signature.png') });

  await page.locator('.pdfs-topbar button', { hasText: '文档工具' }).click();
  await page.locator('.pdfs-dt-tabs button', { hasText: '保护与脱敏' }).click();
  const protectText = await page.locator('.pdfs-dt-pane').innerText();
  assert(protectText.includes('当前选中：其它批注'),
    'redaction tab should explain that the selected text is not a redaction shape');
  assert(await page.locator('.pdfs-dt-pane button', { hasText: '标记为脱敏' }).isDisabled(),
    'redaction marker should stay disabled for a text markup');

  await page.screenshot({ path: path.join(artifacts, 'document-tools-review.png') });
  await page.locator('.pdfs-dt-modal button', { hasText: '新建 PDF' }).click();
  assert((await page.locator('.pdfs-dt-modal select[aria-label="创建 PDF 的来源"]').locator('option').count()) === 8,
    'create PDF should offer blank/images/txt/md plus modern and legacy Word/PowerPoint formats');

  // Create a blank PDF and verify a new tab opens.
  await page.locator('.pdfs-dt-modal button', { hasText: '创建并打开 PDF' }).click();
  await page.waitForFunction(() => !document.querySelector('.pdfs-dt-modal'), null, { timeout: 15000 });
  await page.waitForFunction(() => document.querySelectorAll('.pdfs-tab').length === 2, null, { timeout: 5000 });
  assert((await page.locator('.pdfs-tabs').innerText()).includes('空白文档.pdf'), 'new blank PDF should open as a tab');

  // Save/download path should still work after the creation flow.
  const downloadsBefore = downloadCount;
  await page.locator('.pdfs-topbar button', { hasText: '下载' }).click();
  await waitUntil(() => downloadCount > downloadsBefore);
  assert(downloadNames.at(-1).endsWith('.pdf'), 'download should carry a PDF name');

  // Split and merge through the page-organization tab.
  await page.locator('.pdfs-tab-main', { hasText: 'demo.pdf' }).click();
  await page.waitForSelector('.pdfs-topbar button:has-text("文档工具")');
  await page.locator('.pdfs-topbar button', { hasText: '文档工具' }).click();
  await page.locator('.pdfs-dt-tabs button', { hasText: '页面组织' }).click();
  await page.locator('textarea[aria-label="拆分页码范围"]').fill('1;3');
  const splitBefore = downloadCount;
  await page.locator('.pdfs-dt-modal button', { hasText: '按页码拆分并下载' }).click();
  await waitUntil(() => downloadCount >= splitBefore + 2, 12000);
  assert(downloadNames.some((name) => name.includes('-第1部分.pdf')), 'first split PDF should be downloaded');
  assert(downloadNames.some((name) => name.includes('-第2部分.pdf')), 'second split PDF should be downloaded');
  await page.locator('.pdfs-dt-modal input[aria-label="选择要合并的 PDF"]').setInputFiles(demoPath);
  const mergeBefore = downloadCount;
  await page.locator('.pdfs-dt-modal button', { hasText: '合并选中的 1 个 PDF' }).click();
  await waitUntil(() => downloadCount > mergeBefore, 12000);
  assert(downloadNames.at(-1).includes('-合并.pdf'), 'merged PDF should be downloaded with a clear name');

  // Mark a rectangle as redaction and export a flattened copy.
  await page.locator('.pdfs-dt-modal button[aria-label="关闭文档工具"]').click();
  await page.locator('.pdfs-tool-btn[title^="矩形"]').click();
  const overlay = await page.locator('.pdfs-overlay').boundingBox();
  await page.mouse.move(overlay.x + overlay.width * 0.70, overlay.y + overlay.height * 0.48);
  await page.mouse.down();
  await page.mouse.move(overlay.x + overlay.width * 0.86, overlay.y + overlay.height * 0.54, { steps: 8 });
  await page.mouse.up();
  await page.waitForFunction(() => document.querySelector('.pdfs-props')?.textContent?.includes('矩形 · 已选中'));
  await page.locator('.pdfs-topbar button', { hasText: '文档工具' }).click();
  await page.locator('.pdfs-dt-tabs button', { hasText: '保护与脱敏' }).click();
  const redactBefore = downloadCount;
  await page.locator('.pdfs-dt-modal button', { hasText: '标记为脱敏' }).click();
  await page.waitForFunction(() => document.querySelector('.pdfs-dt-pane')?.textContent?.includes('已标记为脱敏'));
  await page.locator('.pdfs-dt-modal button', { hasText: '下载脱敏副本' }).click();
  await waitUntil(() => downloadCount > redactBefore, 30000);
  const sanitizedPath = await downloads.at(-1).path();
  const bytes = new Uint8Array(fs.readFileSync(sanitizedPath));
  const loadingTask = pdfjs.getDocument({ data: bytes, useSystemFonts: false, verbosity: 0 });
  const sanitized = await loadingTask.promise;
  assert(sanitized.numPages === 3, 'redacted export should keep the original page count');
  const pageOne = await (await sanitized.getPage(1)).getTextContent();
  assert(pageOne.items.length === 0, 'the redacted page should contain pixels only, not the original text layer');
  const pageTwo = await (await sanitized.getPage(2)).getTextContent();
  assert(pageTwo.items.length > 0, 'the rest of the document should keep its selectable text');
  const sanitizedMeta = await sanitized.getMetadata();
  assert(!sanitizedMeta.info.Title && !sanitizedMeta.info.Author && !sanitizedMeta.info.Subject
    && !sanitizedMeta.info.Keywords, 'a redacted copy should clear document information fields');
  await loadingTask.destroy();

  // Password protection exports a new encrypted copy with AES-256. The
  // original editor tab remains open and unprotected.
  await page.locator('.pdfs-topbar button', { hasText: '文档工具' }).click();
  await page.locator('.pdfs-dt-tabs button', { hasText: '保护与脱敏' }).click();
  await page.locator('.pdfs-dt-modal input[aria-label="PDF 打开密码"]').fill('open-test-093');
  await page.locator('.pdfs-dt-modal input[aria-label="确认 PDF 打开密码"]').fill('open-test-093');
  const protectBefore = downloadCount;
  await page.locator('.pdfs-dt-modal button', { hasText: '下载受密码保护的副本' }).click();
  await waitUntil(() => downloadCount > protectBefore, 30000);
  const protectedBytes = new Uint8Array(fs.readFileSync(await downloads.at(-1).path()));
  // Keep the original bytes: PDF.js transfers the view passed to its worker.
  const protectedTask = pdfjs.getDocument({ data: new Uint8Array(protectedBytes), verbosity: 0 });
  let protectedError = null;
  try { await protectedTask.promise; } catch (error) { protectedError = error; }
  assert(protectedError?.name === 'PasswordException',
    'an encrypted export should not open without its password');
  await protectedTask.destroy();
  // PDF.js transfers the input buffer to its worker. Use a fresh view for the
  // successful unlock attempt.
  const unlockedTask = pdfjs.getDocument({ data: new Uint8Array(protectedBytes), password: 'open-test-093', verbosity: 0 });
  const unlocked = await unlockedTask.promise;
  assert(unlocked.numPages === 3, 'the encrypted copy should keep all pages after the right password is supplied');
  await unlockedTask.destroy();
  assert(await page.locator('.pdfs-app').isVisible(), 'the original open document should remain visible after exporting a protected copy');

  // A real PKCS#12 certificate signature is requested through the UI and
  // downloaded as a new PDF; the original editor bytes remain untouched.
  await page.locator('.pdfs-topbar button', { hasText: '文档工具' }).click();
  await page.locator('.pdfs-dt-tabs button', { hasText: '表单与签名' }).click();
  await page.waitForFunction(
    () => document.querySelector('.pdfs-dt-pane')?.textContent?.includes('数字证书签名（PKCS#7 / X.509）'),
    null,
    { timeout: 8000 },
  );
  await page.locator('input[aria-label="PDF 数字证书文件"]').setInputFiles(certificatePath);
  await page.locator('input[aria-label="PDF 数字证书密码"]').fill(certificatePassword);
  await page.locator('input[aria-label="证书签名原因"]').fill('E2E local signature');
  const signBefore = downloadCount;
  await page.locator('.pdfs-dt-modal button', { hasText: '添加证书签名并下载副本' }).click();
  await waitUntil(() => downloadCount > signBefore, 30000);
  assert(downloadNames.at(-1).endsWith('-证书签名.pdf'), 'certificate signature should download a new PDF copy');
  const signedBytes = fs.readFileSync(await downloads.at(-1).path());
  const signedLatin1 = signedBytes.toString('latin1');
  assert(signedLatin1.includes('/SubFilter /adbe.pkcs7.detached') && signedLatin1.includes('/ByteRange'),
    'the downloaded certificate-signed PDF should contain a detached CMS signature placeholder');
  const signedTask = pdfjs.getDocument({ data: new Uint8Array(signedBytes), useSystemFonts: false, verbosity: 0 });
  const signedDocument = await signedTask.promise;
  assert(signedDocument.numPages === 3, 'the certificate-signed copy should still open with all pages');
  await signedTask.destroy();
  await page.waitForFunction(
    () => document.querySelector('.pdfs-toast')?.textContent?.includes('已嵌入数字证书签名'),
    null,
    { timeout: 8000 },
  );
  assert(await page.locator('.pdfs-app').isVisible(), 'the original document should remain open after certificate signing');

  assert(errors.length === 0, `unexpected page errors: ${errors.join('\n')}`);
  console.log('Document tools E2E OK');
} catch (error) {
  await page.screenshot({ path: path.join(artifacts, 'document-tools-failure.png') }).catch(() => {});
  console.log('page errors at failure:', errors.join('\n'));
  throw error;
} finally {
  await browser.close();
}
