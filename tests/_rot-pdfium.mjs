import { PDFDocument, degrees } from 'pdf-lib';
import { PDFiumLibrary } from '@hyzyla/pdfium';
const pdf=await PDFDocument.create(); const p=pdf.addPage([300,500]); p.setRotation(degrees(90)); const b=await pdf.save();
const lib=await PDFiumLibrary.init(); const d=await lib.loadDocument(b); const pg=d.getPage(0); console.log('pdfium size',await pg.getOriginalSize()); const r=await pg.render({scale:1}); console.log('render',r.width,r.height); d.dispose?.();lib.destroy?.();
