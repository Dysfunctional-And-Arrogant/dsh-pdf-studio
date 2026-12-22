import { PDFiumLibrary } from '@hyzyla/pdfium';
import fs from 'node:fs';

const lib = await PDFiumLibrary.init();
const docs = await lib.loadDocument(new Uint8Array(fs.readFileSync('tests/demo.pdf')));
const page = docs.getPage(0);
const tp = page.loadTextPage();
const m = page.module;
const n = m._FPDFText_CountChars(tp);
console.log('count', n, 'size', page.getOriginalSize(), 'textlen', page.getText().length);
const p = m.wasmExports.malloc(32);
for (let i = 0; i < 24; i += 1) {
  const u = m._FPDFText_GetUnicode(tp, i);
  const ok = m._FPDFText_GetCharBox(tp, i, p, p + 8, p + 16, p + 24);
  const l = m.HEAPF64[p / 8];
  const r = m.HEAPF64[p / 8 + 1];
  const b = m.HEAPF64[p / 8 + 2];
  const t = m.HEAPF64[p / 8 + 3];
  const fontSize = m._FPDFText_GetFontSize(tp, i);
  console.log(i, JSON.stringify(String.fromCodePoint(u)), u, ok, [l, b, r, t].map((x) => +x.toFixed(2)), fontSize);
}
m.wasmExports.free(p);
page.close();
docs.destroy();
lib.destroy();
