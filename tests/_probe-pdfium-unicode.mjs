import fs from 'node:fs'; import { PDFiumLibrary } from '@hyzyla/pdfium';
const lib=await PDFiumLibrary.init(); const doc=await lib.loadDocument(new Uint8Array(fs.readFileSync('tests/demo.pdf')));
for(let pi=0; pi<3; pi++){ const p=doc.getPage(pi); const tp=p.loadTextPage(); const mod=p.module; const n=mod._FPDFText_CountChars(tp); let s=''; for(let i=0;i<n;i++) s+=String.fromCodePoint(mod._FPDFText_GetUnicode(tp,i)); console.log('PAGE',pi+1,n,JSON.stringify(s.slice(0,500)));
 for (const term of ['这是一份用于体验','批注练习页','保存前的检查清单']) { let k=s.indexOf(term); if(k>=0) console.log('FOUND',term,k, 'UTF16len',k); }
 p.close(); }
