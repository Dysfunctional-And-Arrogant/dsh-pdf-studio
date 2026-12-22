import { readFile } from 'node:fs/promises';
import { PDFiumLibrary } from '@hyzyla/pdfium';
const bytes = new Uint8Array(await readFile('tests/datasets/large-20mb.pdf'));
const t0 = performance.now();
const lib = await PDFiumLibrary.init();
console.log('init', Math.round(performance.now()-t0));
const t1=performance.now(); const doc = await lib.loadDocument(bytes); console.log('load',Math.round(performance.now()-t1));
const n = doc.getPageCount(); console.log('pages',n);
for (const i of [0,2,3,4,5,19,39]) {
 const p=doc.getPage(i); const sz=await p.getOriginalSize();
 const a=performance.now(); const r=await p.render({scale:1.7*1.75, colorSpace:'RGBA'}); const rt=Math.round(performance.now()-a);
 const b=performance.now(); const text=await p.getText(); const tt=Math.round(performance.now()-b);
 console.log(i+1,JSON.stringify(sz),r.width+'x'+r.height,'render',rt,'bytes',r.data.length,'text',tt,'chars',text.length);
 p.dispose?.(); p.close?.();
}
doc.dispose?.(); doc.destroy?.(); lib.dispose?.(); lib.destroy?.();
