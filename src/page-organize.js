import { PDFDocument } from 'pdf-lib';
import { copyPagesWithStructure } from './pdf-structure.js';

/**
 * Parse a split plan into zero-based page lists.
 * A semicolon or a new line starts another output file:
 *   "1-3; 5; 7-9"
 */
export function parsePageGroups(spec, pageCount) {
  const count = Math.max(0, Math.trunc(Number(pageCount) || 0));
  const groups = String(spec ?? '')
    .split(/[;\n]+/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const pages = [];
      for (const piece of part.split(/[,，]+/)) {
        const token = piece.trim();
        if (!token) continue;
        let start;
        let end;
        const range = /^(\d+)\s*[-–—~]\s*(\d+)$/.exec(token);
        if (range) {
          start = Number(range[1]);
          end = Number(range[2]);
          if (start > end) throw new Error(`页码范围「${token}」的起点大于终点。`);
        } else if (/^\d+$/.test(token)) {
          start = Number(token);
          end = start;
        } else {
          throw new Error(`无法识别页码范围「${token}」，请使用 1-3,5 的形式。`);
        }
        if (start < 1 || end > count) throw new Error(`页码范围「${token}」超出了 1–${count} 页。`);
        for (let page = start; page <= end; page += 1) pages.push(page - 1);
      }
      if (!pages.length) throw new Error('拆分计划里有一段没有页码。');
      return pages;
    });
  if (!groups.length) throw new Error('请输入要拆分的页码范围。');
  return groups;
}

/** Every selected page is copied once per destination PDF. */
export async function splitPdfBytes(sourceBytes, spec) {
  const source = await PDFDocument.load(sourceBytes, { updateMetadata: false });
  const groups = parsePageGroups(spec, source.getPageCount());
  const outputs = [];
  for (const indices of groups) {
    const out = await PDFDocument.create({ updateMetadata: false });
    await copyPagesWithStructure(out, source, indices);
    outputs.push(await out.save());
  }
  return outputs;
}

// Keep the first input as the base document (its metadata and non-page
// structures are already parsed), then append later files together with the
// document-level structures that target their pages.
/** Merge PDFs in the given order. The inputs are never modified. */
export async function mergePdfBytes(parts) {
  if (!Array.isArray(parts) || parts.length < 2) throw new Error('至少选择两个 PDF 才能合并。');
  let out = null;
  let total = 0;
  for (const part of parts) {
    const bytes = part?.bytes || part;
    if (!bytes || bytes.byteLength === 0) throw new Error(`「${part?.name || '未命名 PDF'}」是空文件。`);
    let source;
    try { source = await PDFDocument.load(bytes, { updateMetadata: false }); }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/encrypted/i.test(message)) throw new Error(`「${part?.name || 'PDF'}」受密码保护，无法合并。`);
      throw new Error(`无法读取「${part?.name || 'PDF'}」：文件可能已损坏。`);
    }
    if (!out) {
      out = source;
      total = out.getPageCount();
      continue;
    }
    const indices = source.getPageIndices();
    total += indices.length;
    await copyPagesWithStructure(out, source, indices);
  }
  if (!total) throw new Error('合并结果没有页面。');
  return out.save();
}
