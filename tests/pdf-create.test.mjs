import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { crc32, deflateRawSync, deflateSync } from 'node:zlib';
import { PDFDocument, PDFName } from 'pdf-lib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import {
  createBlankPdf,
  createTextPdf,
  createImagesPdf,
  extractOfficeText,
  createOfficePdf,
  createImportPdf,
  markdownToPlainText,
} from '../src/pdf-create.js';

const A4_WIDTH = 595.28;
const A4_HEIGHT = 841.89;
const FONT_URL = new URL('../assets/fonts/NotoSansSC-Regular.ttf', import.meta.url);
const FONT_SKIP = await readFile(FONT_URL).then(
  () => false,
  () => '缺少 assets/fonts/NotoSansSC-Regular.ttf，跳过字体内嵌测试',
);

let fontBytesPromise;
function fontBytes() {
  fontBytesPromise ??= readFile(FONT_URL);
  return fontBytesPromise;
}

/** A loadFont mock that reads the real bundled Noto Sans SC font. */
function makeFontLoader() {
  const calls = [];
  const loadFont = async (kind) => {
    calls.push(kind);
    return await fontBytes();
  };
  loadFont.calls = calls;
  return loadFont;
}

function assertA4(size) {
  assert.ok(Math.abs(size.width - A4_WIDTH) < 0.01, `unexpected width: ${size.width}`);
  assert.ok(Math.abs(size.height - A4_HEIGHT) < 0.01, `unexpected height: ${size.height}`);
}

const compact = (value) => String(value).replace(/\s+/g, '');

async function extractPdfPages(bytes) {
  const task = pdfjs.getDocument({ data: bytes.slice(), useSystemFonts: false, verbosity: 0 });
  const pdf = await task.promise;
  try {
    const pages = [];
    for (let number = 1; number <= pdf.numPages; number += 1) {
      const content = await (await pdf.getPage(number)).getTextContent();
      pages.push(content.items.map((item) => item.str).join(''));
    }
    return pages;
  } finally {
    await task.destroy();
  }
}

/** The distinct font objects referenced by the page resources. */
function fontRefKeys(doc) {
  const keys = new Set();
  for (const page of doc.getPages()) {
    const resources = page.node.Resources();
    const fonts = resources && resources.lookup(PDFName.of('Font'));
    if (!fonts) continue;
    for (const [, ref] of fonts.entries()) keys.add(ref.toString());
  }
  return keys;
}

// ---------------------------------------------------------------------------
// Fixtures: PNG/JPEG images and minimal ZIP packages built in memory
// ---------------------------------------------------------------------------

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc32(body) >>> 0, 0);
  return Buffer.concat([length, body, sum]);
}

function makePng(width, height) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const stride = 1 + width * 3;
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = y * stride + 1 + x * 3;
      pixels[at] = (x * 17) & 0xff;
      pixels[at + 1] = (y * 23) & 0xff;
      pixels[at + 2] = 180;
    }
  }
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(pixels)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// A real 64x32 JPEG generated for this test (solid blue field with a white dot).
const TINY_JPEG_BASE64 =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAgAEADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDzmui8F+CPFHjL7X/wjemfbvsezz/38cezfu2/fYZztbp6VztfRH7GH/M2f9uf/tev0nMcTPC4aVWG6tv6pHxuDoxr1lTls/8AI87/AOFI/E//AKFn/wAn7b/45XndfojX53Vw5PmVXHc/tEla23nfzfY6cxwcMNy8jet9/kFFavh/w7rOv+f8AWTZ/afI2+b+9RNu7OPvEZ6HpWr/AMK68Y/9Af8A8mYv/iq3xOe5Zharo18TCElunOKa66pu+2pjSy/F1oKdOlJp9VFtfkcrRXQav4M8S6Tp8uoahpvk20WN7+fG2MkAcBiepFc/XVg8dhcbB1MLUjOKdrxakr9rq+uqMa+HrYeXLVi4vs01+YV0Xgvxv4o8G/a/+Eb1P7D9s2ef+4jk37N2376nGNzdPWudoronThUjyzV15mcZyg7xdmeif8Lu+J//AEM3/khbf/G687ooqKWHpUb+zilfsrDnVnU+OTfqeq/s/f8AMb/7d/8A2pXq1fP3w+8Yf8In9u/4l32z7V5f/Lfy9u3d/snOd36V1f8AwuH/AKl3/wAnf/tdfg/GvBWeZnnlfFYWhzQly2fNBbQino5J7p9D9EyHPsvwmX06NapaSvdWk95N9EdX8W/+Se6n/wBsv/RqV8/16B4u+JP9v+HrrSf7F+zefs/e/at+3a6t02DPTHWvP6+/8Ockx2TZZUoY2HJJzbSunpyxV9G1umfN8UY/D47FxqYeV0opbNa3fdLuf//Z';

const stamp = Date.UTC(2026, 0, 1) / 1000;

/**
 * Build a small ZIP. Entries default to stored; pass method: 'deflate' for a
 * raw-deflate entry. dataDescriptor writes zeroed local sizes and a trailing
 * descriptor (general purpose bit 3), like many Office writers do.
 */
function makeZip(files, { dataDescriptor = false } = {}) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8');
    const raw = typeof file.content === 'string' ? Buffer.from(file.content, 'utf8') : Buffer.from(file.content);
    const deflate = file.method === 'deflate' || file.method === 8;
    const data = deflate ? deflateRawSync(raw) : raw;
    const method = deflate ? 8 : 0;
    const flags = 0x0800 | (dataDescriptor ? 0x0008 : 0);
    const checksum = crc32(raw) >>> 0;
    const declaredUncompressed = file.declaredUncompressedSize ?? raw.length;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(dataDescriptor ? 0 : checksum, 14);
    local.writeUInt32LE(dataDescriptor ? 0 : data.length, 18);
    local.writeUInt32LE(dataDescriptor ? 0 : declaredUncompressed, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);

    const descriptor = Buffer.alloc(dataDescriptor ? 16 : 0);
    if (dataDescriptor) {
      descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(checksum, 4);
      descriptor.writeUInt32LE(data.length, 8);
      descriptor.writeUInt32LE(raw.length, 12);
    }
    localParts.push(local, name, data, descriptor);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(declaredUncompressed, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);

    offset += local.length + name.length + data.length + descriptor.length;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

const DOCX_XML = [
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
  '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>',
  '<w:p><w:r><w:t>第一段：Word 文档</w:t></w:r><w:r><w:t xml:space="preserve"> Hello &amp; &lt;XML&gt;</w:t></w:r></w:p>',
  '<w:p><w:r><w:t>第二段&#10;带换行</w:t></w:r></w:p>',
  '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>表格单元格</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
  '<w:p><w:r><w:t>数字实体：&#x4E2D;&#25991; &quot;引号&quot; &apos;单引号&apos;</w:t></w:r></w:p>',
  '</w:body></w:document>',
].join('');

const DOCX_EXPECTED = [
  '第一段：Word 文档 Hello & <XML>',
  '第二段',
  '带换行',
  '表格单元格',
  `数字实体：中文 "引号" '单引号'`,
].join('\n');

function makeDocxZip(options) {
  return makeZip([
    {
      name: '[Content_Types].xml',
      content: '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    },
    { name: 'word/document.xml', content: DOCX_XML, method: 'deflate' },
    {
      name: 'word/styles.xml',
      content: '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>',
    },
  ], options);
}

function slideXml(paragraphs) {
  const body = paragraphs.map((text) => `<a:p><a:r><a:t>${text}</a:t></a:r></a:p>`).join('');
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ',
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">',
    `<p:cSld><p:spTree><p:sp><p:txBody>${body}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
  ].join('');
}

function makePptxZip() {
  return makeZip([
    {
      name: 'ppt/presentation.xml',
      content: '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>',
    },
    { name: 'ppt/slides/slide10.xml', content: slideXml(['第十张幻灯片']), method: 'deflate' },
    { name: 'ppt/slides/slide1.xml', content: slideXml(['第一张幻灯片', 'First slide']), method: 'deflate' },
    {
      name: 'ppt/slides/_rels/slide1.xml.rels',
      content: '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>',
    },
    { name: 'ppt/slides/slide2.xml', content: slideXml(['第二张幻灯片 &amp; 更多']) },
  ]);
}

const PPTX_EXPECTED = '第一张幻灯片\nFirst slide\n\n第二张幻灯片 & 更多\n\n第十张幻灯片';

// ---------------------------------------------------------------------------
// Blank PDF
// ---------------------------------------------------------------------------

test('createBlankPdf creates one A4 page and honours custom size/title', async () => {
  const bytes = await createBlankPdf();
  assert.ok(bytes instanceof Uint8Array);
  const doc = await PDFDocument.load(bytes);
  assert.equal(doc.getPageCount(), 1);
  assertA4(doc.getPage(0).getSize());

  const custom = await createBlankPdf({ width: 300, height: 400, title: '空白页' });
  const customDoc = await PDFDocument.load(custom);
  assert.equal(customDoc.getPageCount(), 1);
  assert.deepEqual(customDoc.getPage(0).getSize(), { width: 300, height: 400 });
  assert.equal(customDoc.getTitle(), '空白页');

  await assert.rejects(() => createBlankPdf({ width: 0 }), /宽度/);
  await assert.rejects(() => createBlankPdf({ height: -1 }), /高度/);
});

// ---------------------------------------------------------------------------
// Text PDF
// ---------------------------------------------------------------------------

test('createTextPdf embeds the passed font once and produces selectable Chinese text', { skip: FONT_SKIP }, async () => {
  const loadFont = makeFontLoader();
  const bytes = await createTextPdf('中文测试 Hello PDF\n第二行：可选中文本', { loadFont, title: '中文文本' });
  assert.ok(bytes instanceof Uint8Array);
  assert.deepEqual(loadFont.calls, ['regular']);

  const doc = await PDFDocument.load(bytes);
  assert.equal(doc.getPageCount(), 1);
  assertA4(doc.getPage(0).getSize());
  assert.equal(doc.getTitle(), '中文文本');
  assert.equal(fontRefKeys(doc).size, 1, 'all text should share one embedded font object');

  const pages = await extractPdfPages(bytes);
  const text = compact(pages.join('\n'));
  assert.ok(text.includes(compact('中文测试 Hello PDF')));
  assert.ok(text.includes(compact('第二行：可选中文本')));
  assert.ok(bytes.length > 1_000_000, 'the full CJK font should be embedded');
});

test('createTextPdf wraps long CJK/English runs and continues on new pages', { skip: FONT_SKIP }, async () => {
  const loadFont = makeFontLoader();
  const chineseRun = '没有空格的中文长句'.repeat(36);
  const englishRun = 'abcdefghij'.repeat(80);
  const numbered = Array.from(
    { length: 160 },
    (_, index) => `第 ${index + 1} 行：包含中文与 English words 的正文。`,
  ).join('\n');
  const source = ['开头标记', chineseRun, englishRun, numbered, '结尾标记'].join('\n');

  const bytes = await createTextPdf(source, { loadFont, title: '长文本' });
  assert.equal(loadFont.calls.length, 1);

  const doc = await PDFDocument.load(bytes);
  const pageCount = doc.getPageCount();
  assert.ok(pageCount > 1, `expected several pages, got ${pageCount}`);
  for (const page of doc.getPages()) assertA4(page.getSize());
  assert.equal(fontRefKeys(doc).size, 1, 'the single font object is shared across pages');

  const pages = await extractPdfPages(bytes);
  const all = compact(pages.join(''));
  assert.ok(all.startsWith('开头标记'), 'the first text should be on page 1');
  assert.ok(all.endsWith('结尾标记'), 'the last line should be present');
  assert.ok(all.includes(compact(chineseRun)), 'a long run without spaces must wrap at character boundaries');
  assert.ok(all.includes(englishRun), 'an overlong English token must be hard-wrapped');
  assert.ok(all.includes(compact('第160行：包含中文与Englishwords的正文。')));
  assert.ok(pages.length === pageCount);
});

test('createTextPdf produces a blank first page for empty input and validates loadFont', { skip: FONT_SKIP }, async () => {
  const loadFont = makeFontLoader();
  const bytes = await createTextPdf('', { loadFont, title: '空文本' });
  const doc = await PDFDocument.load(bytes);
  assert.equal(doc.getPageCount(), 1);
  assertA4(doc.getPage(0).getSize());
  assert.equal(doc.getTitle(), '空文本');
  assert.equal(compact((await extractPdfPages(bytes)).join('')), '');
  assert.deepEqual(loadFont.calls, ['regular']);

  await assert.rejects(() => createTextPdf('hello', {}), /loadFont/);
  await assert.rejects(() => createTextPdf('hello', { loadFont: async () => null }), /字体/);
});

// ---------------------------------------------------------------------------
// Markdown -> plain text
// ---------------------------------------------------------------------------

test('markdownToPlainText strips Markdown syntax and keeps visible text', () => {
  const md = [
    '# 标题一',
    '',
    '正文含 **加粗**、*斜体*、__粗体__、_斜体_、~~删除线~~、`行内 代码` 和 [链接文字](https://example.com/a "标题")。',
    '',
    '- 列表一',
    '- [x] 已完成任务',
    '1. 有序一',
    '> 引用段落',
    '',
    '![示意图](https://example.com/a.png)',
    '',
    '```js',
    'const x = 1 * 2; // 保持原样',
    '```',
    '',
    '末尾 & 保留 <tag>',
  ].join('\n');
  const plain = markdownToPlainText(md);
  const lines = plain.split('\n');

  assert.ok(lines.includes('标题一'));
  assert.ok(lines.includes('正文含 加粗、斜体、粗体、斜体、删除线、行内 代码 和 链接文字。'));
  assert.ok(lines.includes('列表一'));
  assert.ok(lines.includes('已完成任务'));
  assert.ok(lines.includes('有序一'));
  assert.ok(lines.includes('引用段落'));
  assert.ok(lines.includes('示意图'));
  assert.ok(lines.includes('const x = 1 * 2; // 保持原样'));
  assert.ok(lines.includes('末尾 & 保留 <tag>'));
  assert.ok(!plain.includes('https://example.com'));
  assert.ok(!plain.includes('**加粗**'));
  assert.ok(!plain.includes('[链接文字]'));
});

test('createTextPdf(markdown: true) lays out cleaned Markdown text', { skip: FONT_SKIP }, async () => {
  const loadFont = makeFontLoader();
  const md = [
    '# 第一章 标题',
    '',
    '这是 **重点** 与 [链接](https://example.com)。',
    '',
    '- 列表项甲',
    '- 列表项乙',
    '',
    '```',
    'const a = 1;',
    '```',
  ].join('\n');

  const bytes = await createTextPdf(md, { loadFont, markdown: true, title: 'Markdown 文档' });
  const doc = await PDFDocument.load(bytes);
  assert.equal(doc.getTitle(), 'Markdown 文档');

  const text = compact((await extractPdfPages(bytes)).join(''));
  assert.ok(text.includes('第一章标题'), text);
  assert.ok(text.includes('这是重点与链接。'), text);
  assert.ok(text.includes('列表项甲'));
  assert.ok(text.includes('consta=1;'));
  assert.ok(!text.includes('**'));
  assert.ok(!text.includes('https://example.com'));
  assert.ok(!text.includes('#第一章'));
});

// ---------------------------------------------------------------------------
// Images PDF
// ---------------------------------------------------------------------------

function composeMatrix(m, n) {
  return [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4],
    m[1] * n[4] + m[3] * n[5] + m[5],
  ];
}

/**
 * Run the PDF.js operator list and return the accumulated transform of each
 * painted image: [widthScale, 0, 0, heightScale, x, y] for a unit-square image.
 */
async function imageTransforms(bytes) {
  const task = pdfjs.getDocument({ data: bytes.slice(), useSystemFonts: false, verbosity: 0 });
  const pdf = await task.promise;
  const found = [];
  try {
    for (let number = 1; number <= pdf.numPages; number += 1) {
      const page = await pdf.getPage(number);
      const { fnArray, argsArray } = await page.getOperatorList();
      let current = [1, 0, 0, 1, 0, 0];
      const stack = [];
      for (let i = 0; i < fnArray.length; i += 1) {
        const fn = fnArray[i];
        if (fn === pdfjs.OPS.save) {
          stack.push(current.slice());
        } else if (fn === pdfjs.OPS.restore) {
          current = stack.pop() || [1, 0, 0, 1, 0, 0];
        } else if (fn === pdfjs.OPS.transform) {
          const args = argsArray[i];
          current = composeMatrix(current, [args[0], args[1], args[2], args[3], args[4], args[5]]);
        } else if (fn === pdfjs.OPS.paintImageXObject || fn === pdfjs.OPS.paintInlineImageXObject) {
          found.push({ page: number, matrix: current.slice() });
        }
      }
    }
  } finally {
    await task.destroy();
  }
  return found;
}

function expectedImageMatrix(width, height) {
  const maxWidth = A4_WIDTH - 56;
  const maxHeight = A4_HEIGHT - 56;
  const scale = Math.min(maxWidth / width, maxHeight / height);
  const drawWidth = width * scale;
  const drawHeight = height * scale;
  return [drawWidth, 0, 0, drawHeight, (A4_WIDTH - drawWidth) / 2, (A4_HEIGHT - drawHeight) / 2];
}

function assertMatrixClose(actual, expected, message = '') {
  assert.equal(actual.length, expected.length, message);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(
      Math.abs(actual[i] - expected[i]) < 0.02,
      `${message} component ${i}: expected ${expected[i]}, got ${actual[i]}`,
    );
  }
}

test('createImagesPdf puts each PNG/JPEG on an A4 page, centered and aspect-preserving', async () => {
  const wide = makePng(200, 100);
  const tall = makePng(60, 240);
  const jpeg = Buffer.from(TINY_JPEG_BASE64, 'base64');
  const bytes = await createImagesPdf([
    { bytes: wide, name: 'wide.png', mime: 'image/png' },
    { bytes: tall, name: 'tall.png' },
    { bytes: jpeg, name: 'photo.jpg' },
  ], { title: '图片合集' });

  assert.ok(bytes instanceof Uint8Array);
  const doc = await PDFDocument.load(bytes);
  assert.equal(doc.getPageCount(), 3);
  assert.equal(doc.getTitle(), '图片合集');
  for (const page of doc.getPages()) assertA4(page.getSize());

  const painted = await imageTransforms(bytes);
  assert.equal(painted.length, 3);
  assert.deepEqual(painted.map((entry) => entry.page), [1, 2, 3]);
  assertMatrixClose(painted[0].matrix, expectedImageMatrix(200, 100), 'wide PNG');
  assertMatrixClose(painted[1].matrix, expectedImageMatrix(60, 240), 'tall PNG');
  assertMatrixClose(painted[2].matrix, expectedImageMatrix(64, 32), 'JPEG');

  for (const { matrix } of painted) {
    const [w, , , h, x, y] = matrix;
    assert.ok(x >= 27.98 && y >= 27.98, 'image keeps the 28pt margin');
    assert.ok(x + w <= A4_WIDTH - 27.98 && y + h <= A4_HEIGHT - 27.98, 'image stays inside the page box');
    assert.ok(Math.abs((x + w / 2) - A4_WIDTH / 2) < 0.02, 'image is centered horizontally');
    assert.ok(Math.abs((y + h / 2) - A4_HEIGHT / 2) < 0.02, 'image is centered vertically');
  }
  // tall PNG is height-limited; wide PNG and JPEG are width-limited
  assert.ok(Math.abs(painted[1].matrix[3] - (A4_HEIGHT - 56)) < 0.02);
  assert.ok(Math.abs(painted[0].matrix[0] - (A4_WIDTH - 56)) < 0.02);
});

test('createImagesPdf rejects empty lists and broken images with clear Chinese errors', async () => {
  await assert.rejects(() => createImagesPdf([]), /至少需要一张图片/);
  await assert.rejects(() => createImagesPdf(null), /数组/);

  const brokenPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  await assert.rejects(
    () => createImagesPdf([{ bytes: brokenPng, name: 'broken.png', mime: 'image/png' }]),
    (error) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /第 1 张图片「broken\.png」/);
      assert.match(error.message, /PNG/);
      assert.match(error.message, /无法解析/);
      return true;
    },
  );
  await assert.rejects(
    () => createImagesPdf([{ bytes: new Uint8Array([1, 2, 3, 4]), name: 'mystery.bin' }]),
    /仅支持 PNG 和 JPEG/,
  );
  await assert.rejects(
    () => createImagesPdf([{ name: 'missing.png' }]),
    /缺少图片数据/,
  );
});

// ---------------------------------------------------------------------------
// Office extraction
// ---------------------------------------------------------------------------

test('extractOfficeText reads DOCX paragraphs, entities and accepts kind variants', async () => {
  const zip = makeDocxZip();
  for (const kind of ['docx', '.DOCX', ' Docx ']) {
    assert.equal(await extractOfficeText(zip, kind), DOCX_EXPECTED);
  }
});

test('extractOfficeText handles stored entries and data-descriptor archives', async () => {
  const stored = makeZip([{ name: 'word/document.xml', content: DOCX_XML, method: 'stored' }]);
  assert.equal(await extractOfficeText(stored, 'docx'), DOCX_EXPECTED);

  const descriptor = makeZip([
    { name: 'word/document.xml', content: DOCX_XML, method: 'deflate' },
    { name: 'word/settings.xml', content: '<w:settings/>' },
  ], { dataDescriptor: true });
  assert.equal(await extractOfficeText(descriptor, 'docx'), DOCX_EXPECTED);
});

test('extractOfficeText sorts PPTX slides numerically and separates them with blank lines', async () => {
  assert.equal(await extractOfficeText(makePptxZip(), 'pptx'), PPTX_EXPECTED);
  assert.equal(await extractOfficeText(makePptxZip(), '.PPTX'), PPTX_EXPECTED);
});

test('extractOfficeText rejects bad packages, unsupported kinds and oversized entries', async () => {
  await assert.rejects(() => extractOfficeText(Buffer.from('not a zip'), 'docx'), /ZIP/);
  await assert.rejects(() => extractOfficeText(new Uint8Array(), 'docx'), /为空/);
  await assert.rejects(() => extractOfficeText(makeDocxZip(), 'xlsx'), /仅支持 docx 和 pptx/);
  await assert.rejects(() => extractOfficeText(makeDocxZip(), undefined), /仅支持 docx 和 pptx/);

  const missingDoc = makeZip([{ name: 'word/styles.xml', content: '<w:styles/>' }]);
  await assert.rejects(() => extractOfficeText(missingDoc, 'docx'), /缺少 word\/document\.xml/);
  const missingSlides = makeZip([{ name: 'ppt/presentation.xml', content: '<p:presentation/>' }]);
  await assert.rejects(() => extractOfficeText(missingSlides, 'pptx'), /缺少幻灯片内容/);
  await assert.rejects(() => extractOfficeText(makeZip([]), 'docx'), /缺少 word\/document\.xml/);

  const bomb = makeZip([{
    name: 'word/document.xml',
    content: DOCX_XML,
    method: 'deflate',
    declaredUncompressedSize: 70 * 1024 * 1024,
  }]);
  await assert.rejects(() => extractOfficeText(bomb, 'docx'), /64 MB/);

  const corrupt = makeZip([{ name: 'word/document.xml', content: DOCX_XML, method: 'deflate' }]);
  const compressedSize = corrupt.readUInt32LE(18);
  const dataStart = 30 + corrupt.readUInt16LE(26);
  corrupt[dataStart + Math.floor(compressedSize / 2)] ^= 0xff;
  await assert.rejects(
    () => extractOfficeText(corrupt, 'docx'),
    /解压失败|CRC|损坏|不一致/,
  );
});

test('createOfficePdf extracts DOCX/PPTX text and renders it with the embedded font', { skip: FONT_SKIP }, async () => {
  const loadFont = makeFontLoader();

  const fromDocx = await createOfficePdf(makeDocxZip(), { kind: '.DOCX', loadFont, title: 'Word 导入' });
  const docxPdf = await PDFDocument.load(fromDocx);
  assert.equal(docxPdf.getTitle(), 'Word 导入');
  assertA4(docxPdf.getPage(0).getSize());
  const docxText = compact((await extractPdfPages(fromDocx)).join(''));
  assert.ok(docxText.includes('第一段：Word文档Hello&<XML>'), docxText);
  assert.ok(docxText.includes('表格单元格'));
  assert.ok(docxText.includes(`数字实体：中文"引号"'单引号'`), docxText);

  const fromPptx = await createOfficePdf(makePptxZip(), { kind: 'pptx', loadFont, title: 'PPT 导入' });
  const pptxPdf = await PDFDocument.load(fromPptx);
  assert.equal(pptxPdf.getTitle(), 'PPT 导入');
  const pptxText = compact((await extractPdfPages(fromPptx)).join(''));
  assert.ok(pptxText.includes('第一张幻灯片Firstslide'), pptxText);
  assert.ok(pptxText.includes('第二张幻灯片&更多'));
  assert.ok(pptxText.includes('第十张幻灯片'));
  assert.equal(loadFont.calls.length, 2);
});

// ---------------------------------------------------------------------------
// Unified import helper
// ---------------------------------------------------------------------------

test('createImportPdf dispatches blank, text, markdown, images and rejects unknown kinds', { skip: FONT_SKIP }, async () => {
  const blank = await PDFDocument.load(await createImportPdf({ kind: 'blank', title: '导入空白' }));
  assert.equal(blank.getPageCount(), 1);
  assert.equal(blank.getTitle(), '导入空白');

  const loadFont = makeFontLoader();
  const textPdf = await createImportPdf({ kind: 'text', text: '导入文本 Hello', loadFont, title: '文本导入' });
  const textDoc = await PDFDocument.load(textPdf);
  assert.equal(textDoc.getTitle(), '文本导入');
  assert.ok(compact((await extractPdfPages(textPdf)).join('')).includes('导入文本Hello'));

  const mdPdf = await createImportPdf({ kind: '.MD', text: '# 标题\n\n**内容**', loadFont, title: 'MD 导入' });
  const mdText = compact((await extractPdfPages(mdPdf)).join(''));
  assert.ok(mdText.includes('标题'));
  assert.ok(mdText.includes('内容'));
  assert.ok(!mdText.includes('#'));

  const imagesPdf = await PDFDocument.load(await createImportPdf({
    kind: 'images',
    bytes: makePng(40, 20),
    name: 'one.png',
    mime: 'image/png',
    title: '图片导入',
  }));
  assert.equal(imagesPdf.getPageCount(), 1);
  assert.equal(imagesPdf.getTitle(), '图片导入');

  await assert.rejects(() => createImportPdf({ kind: 'xlsx' }), /不支持的导入类型/);
});
