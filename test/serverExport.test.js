import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PDFDocument,StandardFonts,degrees} from 'pdf-lib';
import {createCanvas} from '@napi-rs/canvas';
import {exportServerDocument,validateServerPdf} from '../server/exportDocument.js';
import {server} from '../server/pdfWorker.js';

test('server export preserves pages and flattens covered or filtered content',async()=>{
 const source=await PDFDocument.create(),font=await source.embedFont(StandardFonts.Helvetica);const first=source.addPage([240,320]);first.drawText('SECRET TEXT',{x:20,y:160,font});const second=source.addPage([240,320]);second.setRotation(degrees(90));const bytes=await source.save();
 const result=await exportServerDocument(bytes,[{type:'cover',page:0,x:.1,y:.2,width:.5,height:.2,color:'#101010'},{type:'text',page:1,x:.1,y:.1,width:.4,height:.1,text:'Test',fontScale:1}],{0:{name:'gray',strength:'medium'}});
 const pdf=await PDFDocument.load(result);assert.equal(pdf.getPageCount(),2);assert.equal(pdf.getPage(1).getRotation().angle,90);
 const pdfjs=await import('pdfjs-dist/legacy/build/pdf.mjs');const task=pdfjs.getDocument({data:new Uint8Array(result)});try{const view=await task.promise;const page=await view.getPage(1);const text=await page.getTextContent();assert.equal(text.items.length,0)}finally{await task.destroy()}
});

test('private PDF service checks documents before export, accepts signatures and rejects unsupported content',async t=>{
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(()=>server.close());
 const url='http://127.0.0.1:'+server.address().port;
 assert.equal((await fetch(url+'/health')).status,200);
 const document=await PDFDocument.create();document.addPage();
 const bytes=await document.save();
 assert.equal(await validateServerPdf(bytes,{url}),1);
 const canvas=createCanvas(90,40);canvas.getContext('2d').fillRect(5,5,50,5);
 const placement={type:'image',page:0,x:0.1,y:0.1,width:0.25,height:0.1,image:canvas.toDataURL('image/png')};
 const result=await exportServerDocument(bytes,[placement],{},{url});
 assert.equal((await PDFDocument.load(result)).getPageCount(),1);
 const invalid={...placement,image:'data:image/png;base64,AAAA'};
 await assert.rejects(exportServerDocument(bytes,[invalid],{},{url}),/PDF/);
 await assert.rejects(exportServerDocument(bytes,[],{0:{name:'wrong'}},{url}),/PDF/);
 await document.attach(new Uint8Array([0,1]),'test.txt');
 await assert.rejects(validateServerPdf(await document.save(),{url}),/PDF/);
 const long=await PDFDocument.create();for(let i=0;i<101;i++)long.addPage();
 await assert.rejects(validateServerPdf(await long.save(),{url}),/PDF/);
 await assert.rejects(validateServerPdf(Buffer.from('%PDF-'),{url}),/PDF/);
 assert.equal((await fetch(url+'/health')).status,200);
});

test('a cancelled local PDF process is stopped and subsequent exports remain available',async()=>{
 const document=await PDFDocument.create();document.addPage();
 const bytes=await document.save();
 const controller=new AbortController();
 const operation=exportServerDocument(bytes,[],{},{signal:controller.signal});
 controller.abort();
 await assert.rejects(operation);
 assert.equal(await validateServerPdf(bytes),1);
});
