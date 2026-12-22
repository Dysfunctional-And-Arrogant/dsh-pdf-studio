import { readFile, writeFile } from 'node:fs/promises';
import { PDFiumLibrary } from '@hyzyla/pdfium';
const bytes = new Uint8Array(await readFile('tests/datasets/large-20mb.pdf'));
const lib = await PDFiumLibrary.init(); const doc = await lib.loadDocument(bytes); const p=doc.getPage(4);
const r=await p.render({scale:1.7*1.75,colorSpace:'RGBA'});
await writeFile('tests/artifacts/pdfium-page5.rgba', Buffer.from(r.data.buffer,r.data.byteOffset,r.data.byteLength));
console.log(r.width,r.height,r.data.length);
p.dispose?.();doc.dispose?.();lib.dispose?.();
