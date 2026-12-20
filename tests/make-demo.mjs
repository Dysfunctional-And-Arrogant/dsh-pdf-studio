// Builds the small, clean, multi-page PDF used by the UI and end-to-end tests.
// The production exporter embeds the full static font because pdf-lib/fontkit's
// CJK subsetting drops glyphs for this typeface.
import fs from 'node:fs/promises';
import { PDFDocument, rgb, degrees, LineCapStyle } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';

const fontBytes = await fs.readFile('assets/fonts/NotoSansSC-Regular.ttf');
const doc = await PDFDocument.create();
doc.registerFontkit(fontkit);
const font = await doc.embedFont(fontBytes, { subset: false });

const W = 595.28;
const H = 841.89;
const ink = rgb(0.114, 0.161, 0.235);
const muted = rgb(0.392, 0.447, 0.529);
const blue = rgb(0.145, 0.388, 0.922);
const paper = rgb(0.969, 0.961, 0.937);
const teal = rgb(0.059, 0.463, 0.431);
const amber = rgb(0.976, 0.796, 0.322);
const coral = rgb(0.878, 0.322, 0.259);

function wrap(text, size, maxWidth) {
  const lines = [];
  for (const paragraph of text.split('\n')) {
    let line = '';
    for (const ch of paragraph) {
      if (font.widthOfTextAtSize(line + ch, size) > maxWidth && line) {
        lines.push(line);
        line = ch;
      } else {
        line += ch;
      }
    }
    lines.push(line);
  }
  return lines;
}

function put(page, text, x, y, size, color = ink, options = {}) {
  page.drawText(text, { x, y, size, font, color, ...options });
}

function paragraph(page, text, x, y, size, maxWidth, color = ink, leading = 1.65) {
  const lines = wrap(text, size, maxWidth);
  let top = y;
  for (const line of lines) {
    put(page, line, x, top, size, color);
    top -= size * leading;
  }
  return top;
}

function footer(page, n, label) {
  page.drawLine({ start: { x: 56, y: 54 }, end: { x: W - 56, y: 54 }, thickness: 0.7, color: rgb(0.855, 0.843, 0.812) });
  put(page, 'PDF STUDIO   /   ' + label, 56, 36, 8.5, muted, { characterSpacing: 0.8 });
  put(page, String(n).padStart(2, '0'), W - 77, 34, 11, blue);
}

// ---------------- Page 1: cover / reading material ----------------
{
  const p = doc.addPage([W, H]);
  p.drawRectangle({ x: 0, y: 0, width: W, height: H, color: paper });
  p.drawRectangle({ x: 56, y: H - 130, width: 28, height: 54, color: amber });
  put(p, 'PDF STUDIO', 96, H - 98, 10, blue, { characterSpacing: 2.2 });
  put(p, '阅读与批注', 96, H - 124, 11, muted, { characterSpacing: 1.3 });

  put(p, '让每一页', 56, 620, 44, ink);
  put(p, '都成为工作稿。', 56, 560, 44, blue);
  p.drawLine({ start: { x: 56, y: 532 }, end: { x: 164, y: 532 }, thickness: 3, color: amber });

  paragraph(p, '这是一份用于体验 PDF 工作室的示例文档。你可以直接在上面添加文字、手写笔迹、荧光标记和形状；也可以旋转、重排、复制或删除页面，再把结果保存成一份真正的 PDF。', 56, 490, 13.5, 440, muted, 1.8);

  p.drawRectangle({ x: 56, y: 286, width: 483, height: 112, color: rgb(0.902, 0.929, 0.996), borderColor: rgb(0.71, 0.8, 0.992), borderWidth: 0.8 });
  put(p, '本地编辑，不上传', 78, 365, 14, blue);
  paragraph(p, '文件解析、编辑和导出都在本机完成。打开一个文件后，原文件不会被改动，除非你明确点击保存。', 78, 340, 11.5, 430, ink, 1.65);

  p.drawRectangle({ x: 56, y: 142, width: 230, height: 108, color: rgb(0.992, 0.953, 0.824) });
  put(p, '01', 74, 218, 20, coral);
  put(p, '随手批注', 74, 188, 14, ink);
  paragraph(p, '点击顶部的文本、画笔或形状工具，在页面任意位置开始。', 74, 174, 10.5, 194, muted, 1.55);

  p.drawEllipse({ x: 444, y: 199, xScale: 84, yScale: 47, color: rgb(0.882, 0.965, 0.941), borderColor: teal, borderWidth: 1.4 });
  put(p, '02', 392, 218, 20, teal);
  put(p, '整理页面', 392, 188, 14, ink);
  paragraph(p, '旋转、移动或复制页面。', 392, 174, 10.5, 112, muted, 1.55);

  footer(p, 1, 'READ  /  ANNOTATE  /  SAVE');
}

// ---------------- Page 2: a worksheet with room to annotate ----------------
{
  const p = doc.addPage([W, H]);
  p.drawRectangle({ x: 56, y: H - 92, width: 40, height: 4, color: amber });
  put(p, '批注练习页', 56, H - 128, 28, ink);
  put(p, '把下面这段话读完，然后用工具留下你的标记。', 56, H - 157, 12, muted);

  const top = H - 212;
  p.drawRectangle({ x: 56, y: top - 206, width: 483, height: 214, color: rgb(0.996, 0.992, 0.98), borderColor: rgb(0.89, 0.875, 0.84), borderWidth: 0.7 });
  put(p, '01   /   一段文字', 78, top - 30, 10, blue, { characterSpacing: 1 });
  paragraph(p, '好的阅读不是穿过文字，而是在重要的地方停下来。圈出让你停顿的句子，在页边写下问题，再把不同的段落连起来。这些痕迹会把一份通用的文档变成你自己的版本。', 78, top - 58, 14, 434, ink, 1.75);

  p.drawRectangle({ x: 56, y: 332, width: 483, height: 130, color: rgb(0.996, 0.992, 0.98), borderColor: rgb(0.89, 0.875, 0.84), borderWidth: 0.7 });
  put(p, '02   /   留下一个问题', 78, 428, 10, blue, { characterSpacing: 1 });
  put(p, '“如果只能保留一个标记，你会保留哪一个？”', 78, 394, 14, ink);
  paragraph(p, '写下你的答案，或者用画笔把它圈出来。', 78, 364, 11.5, 430, muted, 1.6);

  // Ruled notes area.
  p.drawRectangle({ x: 56, y: 102, width: 483, height: 202, color: rgb(0.996, 0.992, 0.98), borderColor: rgb(0.89, 0.875, 0.84), borderWidth: 0.7 });
  put(p, '03   /   在这里做标记', 78, 273, 10, blue, { characterSpacing: 1 });
  for (let i = 0; i < 6; i += 1) {
    p.drawLine({ start: { x: 78, y: 247 - i * 27 }, end: { x: 518, y: 247 - i * 27 }, thickness: 0.55, color: rgb(0.855, 0.865, 0.875) });
  }
  p.drawLine({ start: { x: 82, y: 247 }, end: { x: 178, y: 247 }, thickness: 13, color: amber, opacity: 0.55, lineCap: LineCapStyle.Round });
  put(p, '荧光笔可以半透明地划过文字。', 82, 204, 11.5, ink);
  p.drawEllipse({ x: 405, y: 186, xScale: 95, yScale: 34, borderColor: teal, borderWidth: 2.2 });
  put(p, '椭圆工具可以直接圈重点', 331, 192, 11, teal);
  put(p, '↑ 试试文本工具，在空白行上写一句话。', 82, 124, 10.5, muted);

  footer(p, 2, 'A PAGE FOR YOUR NOTES');
}

// ---------------- Page 3: practical checklist ----------------
{
  const p = doc.addPage([W, H]);
  p.drawRectangle({ x: 0, y: H - 176, width: W, height: 176, color: rgb(0.941, 0.957, 0.973) });
  put(p, 'FROM DRAFT TO FINAL', 56, H - 82, 9.5, blue, { characterSpacing: 2 });
  put(p, '保存前的检查清单', 56, H - 126, 31, ink);
  put(p, '确认这些细节，再把文档发出去。', 56, H - 154, 12, muted);

  const items = [
    ['文字是否可读', '检查字号、对齐与段间距离。文字框可随时选中后调整位置与样式。'],
    ['页面顺序是否正确', '使用左侧缩略图上的上移、下移按钮重新排列页面。'],
    ['旋转是否合适', '把横向页面转到正确方向，再检查文字与批注的位置。'],
    ['是否保留了一份副本', '另存为会生成新的 PDF；直接保存会回写原文件。'],
  ];
  let y = H - 232;
  for (let i = 0; i < items.length; i += 1) {
    p.drawCircle({ x: 70, y: y - 2, size: 13, color: i === 1 ? blue : rgb(0.78, 0.84, 0.93) });
    put(p, String(i + 1).padStart(2, '0'), 62, y - 13, 12, i === 1 ? rgb(1, 1, 1) : blue);
    put(p, items[i][0], 100, y - 6, 16, ink);
    paragraph(p, items[i][1], 100, y - 32, 11.5, 420, muted, 1.65);
    y -= 116;
  }

  p.drawLine({ start: { x: 56, y: 92 }, end: { x: 539, y: 92 }, thickness: 0.8, color: rgb(0.80, 0.82, 0.86) });
  put(p, '准备好时，在编辑器右上角点击「保存」或「另存为」。', 56, 68, 10.5, teal, { lineHeight: 1.4 });
  footer(p, 3, 'CHECKLIST  /  BEFORE YOU SAVE');
}

// Make the document visible in file metadata, not just its PDF properties.
doc.setTitle('PDF 工作室 · 示例文档');
doc.setAuthor('PDF Studio');
doc.setSubject('多页中文示例，用于批注、页面整理与保存测试');
doc.setKeywords(['PDF', '批注', '示例']);
const bytes = await doc.save();
await fs.writeFile('tests/demo.pdf', bytes);
console.log('wrote tests/demo.pdf', bytes.length, 'bytes,', doc.getPageCount(), 'pages');
