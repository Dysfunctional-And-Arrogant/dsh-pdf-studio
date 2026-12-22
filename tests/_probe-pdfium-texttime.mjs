import fs from 'node:fs';
import { PDFiumLibrary } from '@hyzyla/pdfium';
const start=performance.now();
const lib=await PDFiumLibrary.init(); let t1=performance.now();
const doc=await lib.loadDocument(new Uint8Array(fs.readFileSync('tests/datasets/large-20mb.pdf'))); let t2=performance.now();
let total=0; let count=0; const samples=[];
for(let i=0;i<doc.getPageCount();i++){ const p=doc.getPage(i); const s=p.getOriginalSize(); const tp=p.loadTextPage(); const n=p.module._FPDFText_CountChars(tp); total+=n; count++;
 const ptr=p.module.wasmExports.malloc(32); const box = new Float64Array(p.module.HEAPF64.buffer,ptr,4);
 for(let j=0;j<Math.min(100,n);j++){ p.module._FPDFText_GetCharBox(tp,j,ptr,ptr+8,ptr+16,ptr+24); samples.push([...box]); }
 p.module.wasmExports.free(ptr); p.close(); }
let t3=performance.now(); console.log({init:t1-start, load:t2-t1, pages:t3-t2, total, count, samples});
