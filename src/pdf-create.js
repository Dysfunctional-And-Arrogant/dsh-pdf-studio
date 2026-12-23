// Create brand-new PDF files (blank, text/Markdown, images, DOCX, PPTX) without
// touching the editing pipeline in pdf-export.js. This module is browser-only:
// PDFs are built with pdf-lib and Office ZIP containers are inflated with the
// standard DecompressionStream (no third-party zip or Node-only imports).
import { PDFDocument } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { wrapText } from './text-layout.js';

const A4_WIDTH = 595.28;
const A4_HEIGHT = 841.89;
const TEXT_MARGIN = 56;
const TEXT_FONT_SIZE = 12;
const TEXT_LINE_HEIGHT = TEXT_FONT_SIZE * 1.65;
const IMAGE_MARGIN = 28;

// Guard against decompression bombs. Only the parts we need are inflated, but
// their declared sizes are checked before decompression as well.
const MAX_ZIP_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 128 * 1024 * 1024;

function errorMessage(error) {
  if (error instanceof Error && error.message) return error.message;
  return String(error ?? '未知错误');
}

function toUint8Array(value, label = '数据') {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer) return new Uint8Array(value);
  throw new Error(`${label}格式不正确：应为 Uint8Array 或 ArrayBuffer`);
}

// pdf-lib/fontkit receive these buffers as-is; copying non-zero-offset views
// avoids any library assuming that byte 0 of an ArrayBuffer is the first byte
// (pdf-lib's JPEG parser reads a DataView from imageData.buffer at offset 0).
// Always copying into a plain Uint8Array also covers Node Buffer inputs, whose
// overridden slice() returns another view instead of a fresh tight buffer.
function toTightUint8Array(value, label) {
  const bytes = toUint8Array(value, label);
  if (
    bytes.constructor === Uint8Array
    && bytes.byteOffset === 0
    && bytes.byteLength === bytes.buffer.byteLength
  ) return bytes;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

function applyTitle(doc, title) {
  if (title === undefined || title === null) return;
  const text = String(title);
  if (text.length > 0) doc.setTitle(text);
}

/** Create a one-page PDF, A4 by default, with optional custom page size/title. */
export async function createBlankPdf({ width = A4_WIDTH, height = A4_HEIGHT, title = '' } = {}) {
  const w = Number(width);
  const h = Number(height);
  if (!Number.isFinite(w) || w <= 0) throw new Error('空白 PDF 的宽度必须是大于 0 的数值（单位：pt）');
  if (!Number.isFinite(h) || h <= 0) throw new Error('空白 PDF 的高度必须是大于 0 的数值（单位：pt）');
  const doc = await PDFDocument.create();
  doc.addPage([w, h]);
  applyTitle(doc, title);
  return await doc.save();
}

// ---------------------------------------------------------------------------
// Lightweight Markdown -> plain text (keeps prose and code text, drops markup)
// ---------------------------------------------------------------------------

const INLINE_ESCAPE = /\\([\\`*_{}\[\]()#+\-.!>~|])/g;

function inlineMarkdownToText(line) {
  // Hold code spans and backslash escapes behind placeholders so that literal
  // asterisks/underscores inside them are not mistaken for emphasis markers.
  const held = [];
  const hold = (value) => {
    held.push(value);
    return `\u0000${held.length - 1}\u0000`;
  };

  let text = String(line);
  text = text.replace(/`+([^`\n]+?)`+/g, (_, code) => hold(code));
  text = text.replace(INLINE_ESCAPE, (_, ch) => hold(ch));
  // Images and links keep their visible label, not the URL.
  text = text.replace(/!\[([^\]]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, '$1');
  text = text.replace(/\[([^\]]+)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, '$1');
  text = text.replace(/!\[([^\]]*)\]\[[^\]\n]*\]/g, '$1');
  text = text.replace(/\[([^\]]+)\]\[[^\]\n]*\]/g, '$1');
  text = text.replace(/<((?:https?:\/\/|mailto:)[^<>\s]+)>/gi, (_, url) => url.replace(/^mailto:/i, ''));
  text = text.replace(/\*\*(?=\S)([^\n]*?\S)\*\*/g, '$1');
  text = text.replace(/(^|[^\w_])__(?=\S)([^\n]*?\S)__(?![\w_])/g, '$1$2');
  text = text.replace(/~~(?=\S)([^\n]*?\S)~~/g, '$1');
  text = text.replace(/(^|[^\w*])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?![\w*])/g, '$1$2');
  text = text.replace(/(^|[^\w_])_(?=[^\s_])([^_\n]*?[^\s_])_(?![\w_])/g, '$1$2');
  return text.replace(/\u0000(\d+)\u0000/g, (_, index) => held[Number(index)]);
}

/**
 * Convert Markdown to readable plain text for PDF text layout: drops fences,
 * heading hashes, list markers, blockquote markers, emphasis markers and link
 * URLs while keeping the visible text. Deliberately not a full Markdown parser.
 */
export function markdownToPlainText(markdown) {
  const source = String(markdown ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/<!--[\s\S]*?-->/g, '');
  const lines = source.split('\n');
  const output = [];
  let fence = null;

  for (const line of lines) {
    if (fence) {
      const closing = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
      if (closing && closing[1][0] === fence.char && closing[1].length >= fence.length) {
        fence = null;
      } else {
        output.push(line);
      }
      continue;
    }

    const opening = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (opening && !(opening[1][0] === '`' && opening[2].includes('`'))) {
      fence = { char: opening[1][0], length: opening[1].length };
      continue;
    }

    let text = line.replace(/^\s{0,3}(?:>\s?)+/, '');
    // Horizontal rules and setext heading underlines are pure markup.
    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(text) || /^\s{0,3}=+\s*$/.test(text)) {
      output.push('');
      continue;
    }
    text = text.replace(/^\s{0,3}#{1,6}(?:\s+|$)/, '');
    text = text.replace(/\s+#+\s*$/, '');
    text = text.replace(/^\s{0,3}(?:[-*+]|\d{1,9}[.)])\s+(?:\[[ xX]\]\s+)?/, '');
    if (/^\s{0,3}\[[^\]]+\]:\s*\S+/.test(text)) {
      output.push('');
      continue;
    }
    if (/^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(text)) {
      output.push('');
      continue;
    }
    output.push(inlineMarkdownToText(text).trim());
  }

  return output.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+|\n+$/g, '');
}

// ---------------------------------------------------------------------------
// Text PDF
// ---------------------------------------------------------------------------

async function embedRegularFont(doc, loadFont) {
  if (typeof loadFont !== 'function') {
    throw new Error("创建文本 PDF 需要提供 loadFont('regular') 函数，用于加载中文字体");
  }
  let loaded;
  try {
    loaded = await loadFont('regular');
  } catch (error) {
    throw new Error(`加载中文字体失败：${errorMessage(error)}`);
  }
  if (loaded === undefined || loaded === null) {
    throw new Error("加载中文字体失败：loadFont('regular') 未返回字体数据");
  }
  const fontBytes = toTightUint8Array(loaded, '中文字体数据');
  if (fontBytes.byteLength === 0) {
    throw new Error("加载中文字体失败：loadFont('regular') 返回了空数据");
  }

  doc.registerFontkit(fontkit);
  try {
    // Embed the full font: pdf-lib's fontkit subsetter is known to corrupt CJK
    // TrueType glyph tables (see pdf-export.js), so the whole font is kept and
    // the single embedded font is shared by every page/line.
    return await doc.embedFont(fontBytes, { subset: false });
  } catch (error) {
    throw new Error(`中文字体解析失败，无法嵌入文本 PDF：${errorMessage(error)}`);
  }
}

/**
 * Create an A4 text PDF with selectable, embedded-font text. Paragraphs wrap
 * against the real glyph widths, and lines that run past the bottom margin
 * continue on a new page. `markdown: true` renders Markdown as plain text.
 */
export async function createTextPdf(text, { loadFont, markdown = false, title = '' } = {}) {
  const doc = await PDFDocument.create();
  const font = await embedRegularFont(doc, loadFont);

  const sourceText = text === undefined || text === null ? '' : String(text);
  const plainText = markdown ? markdownToPlainText(sourceText) : sourceText;
  const contentWidth = A4_WIDTH - TEXT_MARGIN * 2;
  // wrapText scales a width measured at 100px down to the requested font size.
  const measure = (sample) => font.widthOfTextAtSize(sample, 100);
  const lines = wrapText(plainText, measure, TEXT_FONT_SIZE, contentWidth);

  const firstBaseline = A4_HEIGHT - TEXT_MARGIN - TEXT_FONT_SIZE;
  let page = null;
  let baseline = 0;
  for (const line of lines) {
    if (page === null || baseline < TEXT_MARGIN) {
      page = doc.addPage([A4_WIDTH, A4_HEIGHT]);
      baseline = firstBaseline;
    }
    if (line.length > 0) {
      page.drawText(line, {
        x: TEXT_MARGIN,
        y: baseline,
        size: TEXT_FONT_SIZE,
        font,
        lineHeight: TEXT_LINE_HEIGHT,
      });
    }
    baseline -= TEXT_LINE_HEIGHT;
  }
  // Even an empty text produces one (blank) page.
  if (page === null) doc.addPage([A4_WIDTH, A4_HEIGHT]);

  applyTitle(doc, title);
  return await doc.save();
}

// ---------------------------------------------------------------------------
// Images PDF
// ---------------------------------------------------------------------------

function sniffImageKind(bytes) {
  if (
    bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) return 'png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  return null;
}

function declaredImageKind(item) {
  const mime = String(item?.mime || '').toLowerCase();
  if (mime.includes('png')) return 'png';
  if (mime.includes('jpeg') || mime.includes('jpg')) return 'jpeg';
  const name = String(item?.name || '').toLowerCase();
  if (name.endsWith('.png')) return 'png';
  if (name.endsWith('.jpg') || name.endsWith('.jpeg')) return 'jpeg';
  return null;
}

/**
 * Create one A4 page per PNG/JPEG image, scaled proportionally to fit inside a
 * 28pt margin and centered both ways. Images may be given as Uint8Array,
 * ArrayBuffer or another typed-array view.
 */
export async function createImagesPdf(items, { title = '' } = {}) {
  if (!Array.isArray(items)) throw new Error('图片列表格式不正确：应为数组');
  if (items.length === 0) throw new Error('创建图片 PDF 至少需要一张图片');

  const doc = await PDFDocument.create();
  const maxWidth = A4_WIDTH - IMAGE_MARGIN * 2;
  const maxHeight = A4_HEIGHT - IMAGE_MARGIN * 2;

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    const label = item && item.name ? `「${String(item.name)}」` : '';
    if (!item || item.bytes === undefined || item.bytes === null) {
      throw new Error(`第 ${index + 1} 张图片${label}缺少图片数据（bytes）`);
    }
    const imageBytes = toTightUint8Array(item.bytes, `第 ${index + 1} 张图片${label}的数据`);
    if (imageBytes.byteLength === 0) throw new Error(`第 ${index + 1} 张图片${label}的数据为空`);

    const kind = sniffImageKind(imageBytes) || declaredImageKind(item);
    if (!kind) {
      throw new Error(`第 ${index + 1} 张图片${label}的格式不受支持：仅支持 PNG 和 JPEG`);
    }

    let embedded;
    try {
      embedded = kind === 'png' ? await doc.embedPng(imageBytes) : await doc.embedJpg(imageBytes);
    } catch (error) {
      throw new Error(
        `第 ${index + 1} 张图片${label}无法解析为有效的 ${kind.toUpperCase()} 图片：${errorMessage(error)}`,
      );
    }

    const width = embedded.width;
    const height = embedded.height;
    if (!(width > 0) || !(height > 0)) {
      throw new Error(`第 ${index + 1} 张图片${label}的尺寸无效`);
    }
    const scale = Math.min(maxWidth / width, maxHeight / height);
    const drawWidth = width * scale;
    const drawHeight = height * scale;
    const page = doc.addPage([A4_WIDTH, A4_HEIGHT]);
    page.drawImage(embedded, {
      x: (A4_WIDTH - drawWidth) / 2,
      y: (A4_HEIGHT - drawHeight) / 2,
      width: drawWidth,
      height: drawHeight,
    });
  }

  applyTitle(doc, title);
  return await doc.save();
}

// ---------------------------------------------------------------------------
// Office (DOCX / PPTX) text extraction
// ---------------------------------------------------------------------------

const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_EOCD64_SIG = 0x06064b50;
const ZIP_LOCATOR64_SIG = 0x07064b50;
const ZIP_CENTRAL_SIG = 0x02014b50;
const ZIP_LOCAL_SIG = 0x04034b50;

function zipError(message) {
  return new Error(message);
}

function readU64(view, offset, what) {
  const value = view.getBigUint64(offset, true);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw zipError(`ZIP64 的${what}超出可处理范围`);
  return Number(value);
}

function locateEocd(bytes, view) {
  if (bytes.length < 22) {
    throw zipError('不是有效的 Office 压缩包（ZIP）：文件太短，缺少中央目录结束记录');
  }
  const minimum = Math.max(0, bytes.length - 22 - 0xffff);
  let loose = -1;
  for (let i = bytes.length - 22; i >= minimum; i -= 1) {
    if (view.getUint32(i, true) !== ZIP_EOCD_SIG) continue;
    const end = i + 22 + view.getUint16(i + 20, true);
    if (end === bytes.length) return i;
    if (end < bytes.length && loose < 0) loose = i;
  }
  if (loose >= 0) return loose;
  throw zipError('不是有效的 Office 压缩包（ZIP）：找不到中央目录结束记录');
}

/**
 * Read the central directory into plain entry records. Using the central
 * directory (rather than local headers) keeps sizes and CRCs correct even when
 * writers put them in trailing data descriptors (general purpose bit 3).
 */
function readZipDirectory(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = locateEocd(bytes, view);

  let diskNumber = view.getUint16(eocd + 4, true);
  let centralDisk = view.getUint16(eocd + 6, true);
  let totalEntries = view.getUint16(eocd + 10, true);
  let centralSize = view.getUint32(eocd + 12, true);
  let centralOffset = view.getUint32(eocd + 16, true);
  let boundary = eocd;

  const needsZip64 = diskNumber === 0xffff || centralDisk === 0xffff
    || totalEntries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff;
  if (needsZip64) {
    if (eocd < 20 || view.getUint32(eocd - 20, true) !== ZIP_LOCATOR64_SIG) {
      throw zipError('ZIP64 目录损坏：找不到 ZIP64 结束记录定位器');
    }
    const recordOffset = readU64(view, eocd - 20 + 8, '记录偏移');
    if (
      recordOffset + 56 > bytes.length
      || view.getUint32(recordOffset, true) !== ZIP_EOCD64_SIG
    ) {
      throw zipError('ZIP64 目录损坏：找不到 ZIP64 结束记录');
    }
    diskNumber = view.getUint32(recordOffset + 16, true);
    centralDisk = view.getUint32(recordOffset + 20, true);
    totalEntries = readU64(view, recordOffset + 32, '条目数量');
    centralSize = readU64(view, recordOffset + 40, '中央目录大小');
    centralOffset = readU64(view, recordOffset + 48, '中央目录偏移');
    boundary = recordOffset;
  }
  if (diskNumber !== 0 || centralDisk !== 0) {
    throw zipError('不支持分卷 ZIP 格式的 Office 文件');
  }

  if (totalEntries > 0) {
    const signatureOk = (at) => at >= 0 && at + 4 <= bytes.length && view.getUint32(at, true) === ZIP_CENTRAL_SIG;
    if (!signatureOk(centralOffset)) {
      // Some tools omit prepended bytes from the recorded offset; the central
      // directory normally ends right where the (ZIP64) EOCD record begins.
      const alternative = boundary - centralSize;
      if (signatureOk(alternative)) centralOffset = alternative;
      else throw zipError('ZIP 中央目录损坏：找不到中央目录记录');
    }
  }
  if (centralOffset < 0 || centralSize < 0 || centralOffset > bytes.length || centralSize > bytes.length - centralOffset) {
    throw zipError('ZIP 中央目录超出文件范围，Office 文件可能已截断');
  }

  const entries = [];
  let position = centralOffset;
  for (let index = 0; index < totalEntries; index += 1) {
    if (position + 46 > bytes.length || view.getUint32(position, true) !== ZIP_CENTRAL_SIG) {
      throw zipError('ZIP 中央目录记录损坏或不完整');
    }
    const flags = view.getUint16(position + 8, true);
    const method = view.getUint16(position + 10, true);
    const crc = view.getUint32(position + 16, true);
    let compressedSize = view.getUint32(position + 20, true);
    let uncompressedSize = view.getUint32(position + 24, true);
    const nameLength = view.getUint16(position + 28, true);
    const extraLength = view.getUint16(position + 30, true);
    const commentLength = view.getUint16(position + 32, true);
    let localOffset = view.getUint32(position + 42, true);

    const nameStart = position + 46;
    const extraStart = nameStart + nameLength;
    const next = extraStart + extraLength + commentLength;
    if (next > bytes.length) throw zipError('ZIP 中央目录记录超出文件范围，Office 文件可能已截断');
    const name = new TextDecoder('utf-8').decode(bytes.subarray(nameStart, extraStart)).replace(/\\/g, '/');

    if (uncompressedSize === 0xffffffff || compressedSize === 0xffffffff || localOffset === 0xffffffff) {
      let extra = extraStart;
      const extraEnd = extraStart + extraLength;
      let foundZip64 = false;
      while (extra + 4 <= extraEnd) {
        const id = view.getUint16(extra, true);
        const size = view.getUint16(extra + 2, true);
        extra += 4;
        if (extra + size > extraEnd) break;
        if (id === 0x0001) {
          let cursor = extra;
          const end = extra + size;
          if (uncompressedSize === 0xffffffff) {
            if (cursor + 8 > end) throw zipError(`ZIP64 扩展字段不完整（条目「${name}」）`);
            uncompressedSize = readU64(view, cursor, '解压后大小');
            cursor += 8;
          }
          if (compressedSize === 0xffffffff) {
            if (cursor + 8 > end) throw zipError(`ZIP64 扩展字段不完整（条目「${name}」）`);
            compressedSize = readU64(view, cursor, '压缩后大小');
            cursor += 8;
          }
          if (localOffset === 0xffffffff) {
            if (cursor + 8 > end) throw zipError(`ZIP64 扩展字段不完整（条目「${name}」）`);
            localOffset = readU64(view, cursor, '本地文件头偏移');
          }
          foundZip64 = true;
          break;
        }
        extra += size;
      }
      if (!foundZip64) throw zipError(`ZIP64 条目「${name}」缺少扩展字段`);
    }

    entries.push({ name, flags, method, crc, compressedSize, uncompressedSize, localOffset });
    position = next;
  }
  return entries;
}

let CRC_TABLE = null;

function crc32(data) {
  if (CRC_TABLE === null) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

async function inflateRawBounded(compressed, name, budget) {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('当前环境不支持 DecompressionStream，无法解压 ZIP 压缩的 Office 文件');
  }
  let reader;
  try {
    const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    reader = stream.getReader();
  } catch (error) {
    throw zipError(`ZIP 条目「${name}」解压失败：${errorMessage(error)}`);
  }

  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      let step;
      try {
        step = await reader.read();
      } catch (error) {
        throw zipError(`ZIP 条目「${name}」解压失败，压缩数据可能已损坏：${errorMessage(error)}`);
      }
      if (step.done) break;
      const chunk = step.value;
      if (!chunk || chunk.byteLength === 0) continue;
      total += chunk.byteLength;
      if (total > MAX_ZIP_ENTRY_BYTES) {
        try { await reader.cancel(); } catch { /* the stream is already unusable */ }
        throw zipError(`Office 文件条目「${name}」解压后超过 64 MB 上限，已停止处理`);
      }
      if (budget.total + total > MAX_ZIP_TOTAL_BYTES) {
        try { await reader.cancel(); } catch { /* the stream is already unusable */ }
        throw zipError('Office 文件解压后的内容合计超过 128 MB 上限，已停止处理');
      }
      chunks.push(chunk);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore a released/errored reader */ }
  }

  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

async function readZipEntry(bytes, view, entry, budget) {
  if ((entry.flags & 0x0001) !== 0) {
    throw zipError(`不支持加密的 Office 文件（条目「${entry.name}」已加密）`);
  }
  if (entry.uncompressedSize > MAX_ZIP_ENTRY_BYTES) {
    throw zipError(`Office 文件条目「${entry.name}」解压后超过 64 MB 上限，已停止处理`);
  }
  if (budget.total + entry.uncompressedSize > MAX_ZIP_TOTAL_BYTES) {
    throw zipError('Office 文件解压后的内容合计超过 128 MB 上限，已停止处理');
  }

  const local = entry.localOffset;
  if (local < 0 || local + 30 > bytes.length || view.getUint32(local, true) !== ZIP_LOCAL_SIG) {
    throw zipError(`ZIP 条目「${entry.name}」的本地文件头损坏`);
  }
  const nameLength = view.getUint16(local + 26, true);
  const extraLength = view.getUint16(local + 28, true);
  const dataStart = local + 30 + nameLength + extraLength;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > bytes.length) {
    throw zipError(`ZIP 条目「${entry.name}」的数据超出文件范围，Office 文件可能已截断`);
  }

  let output;
  if (entry.method === 0) {
    if (entry.compressedSize !== entry.uncompressedSize) {
      throw zipError(`ZIP 条目「${entry.name}」的存储长度与目录记录不一致`);
    }
    output = bytes.slice(dataStart, dataEnd);
  } else if (entry.method === 8) {
    output = await inflateRawBounded(bytes.subarray(dataStart, dataEnd), entry.name, budget);
  } else {
    throw zipError(`不支持的 ZIP 压缩方式 ${entry.method}（条目「${entry.name}」），仅支持 stored 与 deflate`);
  }

  if (output.byteLength !== entry.uncompressedSize) {
    throw zipError(`ZIP 条目「${entry.name}」解压后的长度与目录记录不一致`);
  }
  if (crc32(output) !== entry.crc) {
    throw zipError(`ZIP 条目「${entry.name}」CRC 校验失败，Office 文件可能已损坏`);
  }
  budget.total += output.byteLength;
  return output;
}

const XML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeXmlEntities(input) {
  return String(input).replace(
    /&(?:(#[xX][0-9a-fA-F]+)|(#\d+)|(amp|lt|gt|quot|apos));/g,
    (whole, hex, decimal, named) => {
      if (named) return XML_ENTITIES[named];
      const codePoint = hex
        ? Number.parseInt(hex.slice(2), 16)
        : Number.parseInt(decimal.slice(1), 10);
      if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) return whole;
      try {
        return String.fromCodePoint(codePoint);
      } catch {
        return whole;
      }
    },
  );
}

function extractWordXmlText(xml) {
  if (!/<(?:[\w.-]+:)?(?:document|body)[\s>]/i.test(xml)) {
    throw new Error('Word 文档内容无效：word/document.xml 不是有效的 WordprocessingML');
  }
  const tokens = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t\s*>|<w:t(?:\s[^>]*)?\s*\/>|<w:tab\s*\/>|<w:(br|cr)\b[^>]*\/?>|<\/w:p\s*>/g;
  let text = '';
  let match;
  while ((match = tokens.exec(xml)) !== null) {
    if (match[1] !== undefined) text += decodeXmlEntities(match[1]);
    else if (match[2] !== undefined) text += '\n';
    else if (match[0].startsWith('<w:tab')) text += '\t';
    else if (match[0].startsWith('</w:p')) text += '\n';
  }
  return text.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
}

function extractPptxSlideText(xml, slideName) {
  if (!/<(?:[\w.-]+:)?sld[\s>]/i.test(xml)) {
    throw new Error(`PowerPoint 幻灯片内容无效：${slideName} 不是有效的 PresentationML`);
  }
  const tokens = /<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t\s*>|<a:t(?:\s[^>]*)?\s*\/>|<a:tab\s*\/>|<a:br\b[^>]*\/?>|<\/a:p\s*>/g;
  let text = '';
  let match;
  while ((match = tokens.exec(xml)) !== null) {
    if (match[1] !== undefined) text += decodeXmlEntities(match[1]);
    else if (match[0].startsWith('<a:tab')) text += '\t';
    else if (match[0].startsWith('<a:br') || match[0].startsWith('</a:p')) text += '\n';
  }
  return text.replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '');
}

function normalizeOfficeKind(kind) {
  return String(kind ?? '').trim().toLowerCase().replace(/^\.+/, '');
}

/**
 * Extract readable text from a .docx (word/document.xml) or .pptx
 * (ppt/slides/slideN.xml in numeric slide order). ZIP stored and deflate
 * entries are supported, including data-descriptor archives.
 */
export async function extractOfficeText(bytes, kind) {
  const officeKind = normalizeOfficeKind(kind);
  if (officeKind !== 'docx' && officeKind !== 'pptx') {
    const shown = kind === undefined || kind === null || String(kind).trim() === '' ? '（未提供）' : String(kind);
    throw new Error(`不支持的 Office 文件类型：${shown}；仅支持 docx 和 pptx`);
  }
  const data = toUint8Array(bytes, 'Office 文件');
  if (data.byteLength === 0) throw new Error('Office 文件内容为空，无法提取文本');

  const entries = readZipDirectory(data);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const decoder = new TextDecoder('utf-8');
  const budget = { total: 0 };

  if (officeKind === 'docx') {
    let entry = entries.find((item) => item.name === 'word/document.xml');
    if (!entry) entry = entries.find((item) => item.name.toLowerCase() === 'word/document.xml');
    if (!entry) throw new Error('Word 文件中缺少 word/document.xml，可能不是有效的 .docx 文档');
    const xml = decoder.decode(await readZipEntry(data, view, entry, budget));
    return extractWordXmlText(xml);
  }

  const slides = new Map();
  for (const entry of entries) {
    const match = /^ppt\/slides\/slide(\d+)\.xml$/i.exec(entry.name);
    if (!match) continue;
    slides.set(Number(match[1]), entry);
  }
  if (slides.size === 0) {
    throw new Error('PowerPoint 文件中缺少幻灯片内容（ppt/slides/slideN.xml），可能不是有效的 .pptx 文档');
  }

  const numbers = Array.from(slides.keys()).sort((a, b) => a - b);
  const slideTexts = [];
  for (const number of numbers) {
    const entry = slides.get(number);
    const xml = decoder.decode(await readZipEntry(data, view, entry, budget));
    const slideText = extractPptxSlideText(xml, entry.name);
    if (slideText.trim().length > 0) slideTexts.push(slideText);
  }
  return slideTexts.join('\n\n');
}

/**
 * Extract text from a DOCX/PPTX package and lay it out as an A4 text PDF.
 * `kind` accepts docx/pptx in any case, with or without a leading dot.
 */
export async function createOfficePdf(bytes, { kind, loadFont, title = '' } = {}) {
  const text = await extractOfficeText(bytes, kind);
  return await createTextPdf(text, { loadFont, title });
}

// ---------------------------------------------------------------------------
// Convenience wrapper for the "new PDF from ..." menu
// ---------------------------------------------------------------------------

function readTextInput(text, bytes) {
  if (typeof text === 'string') return text;
  if (text !== undefined && text !== null) return String(text);
  if (bytes === undefined || bytes === null) return '';
  const data = toTightUint8Array(bytes, '文本文件');
  return new TextDecoder('utf-8').decode(data);
}

function resolveImageItems({ items, bytes, text, name, mime }) {
  if (Array.isArray(items)) return items;
  if (Array.isArray(bytes)) return bytes;
  if (bytes !== undefined && bytes !== null) return [{ bytes, name, mime }];
  if (Array.isArray(text)) return text;
  return [];
}

/**
 * Dispatch helper: create a PDF from a uniform import description.
 * kind: blank | text | txt | markdown | md | images | docx | pptx
 */
export async function createImportPdf(options = {}) {
  const {
    kind: rawKind,
    bytes,
    text,
    loadFont,
    title = '',
    markdown = false,
    items,
    name,
    mime,
  } = options || {};
  const kind = String(rawKind ?? '').trim().toLowerCase().replace(/^\.+/, '');

  switch (kind) {
    case 'blank':
      return await createBlankPdf({ title });
    case 'text':
      return await createTextPdf(readTextInput(text, bytes), { loadFont, title, markdown: Boolean(markdown) });
    case 'txt':
      return await createTextPdf(readTextInput(text, bytes), { loadFont, title, markdown: false });
    case 'markdown':
    case 'md':
      return await createTextPdf(readTextInput(text, bytes), { loadFont, title, markdown: true });
    case 'images':
    case 'image':
      return await createImagesPdf(resolveImageItems({ items, bytes, text, name, mime }), { title });
    case 'docx':
    case 'pptx':
      return await createOfficePdf(bytes, { kind, loadFont, title });
    default: {
      const shown = rawKind === undefined || rawKind === null || String(rawKind).trim() === ''
        ? '（未提供）'
        : String(rawKind);
      throw new Error(`不支持的导入类型：${shown}；支持 blank、text、txt、markdown、md、images、docx、pptx`);
    }
  }
}
