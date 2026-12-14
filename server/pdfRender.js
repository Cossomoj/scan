import {createCanvas} from '@napi-rs/canvas';
import {PDFDocument,PDFArray,PDFDict,PDFStream,PDFName,degrees} from 'pdf-lib';
import {validPng} from './png.js';
import {imagePlacement} from '../src/placement.js';
import {scanFilter} from '../src/editorTransforms.js';

// The legacy build supports Node's canvas implementation and rotated/cropped PDF viewports.
const pdfjs=await import('pdfjs-dist/legacy/build/pdf.mjs');

const maxPages = 100;
const maxPixels = 40_000_000;
const maxOutput = 64 * 1024 * 1024;
const options = {isEvalSupported:false,useSystemFonts:true,enableXfa:false,useWorkerFetch:false,maxImageSize:maxPixels,stopAtErrors:true};
const forbiddenActions = new Set(['JavaScript','Launch','SubmitForm','ImportData','GoToR','GoToE','Rendition','Sound','Movie','RichMediaExecute']);
const forbiddenSubtypes = new Set(['FileAttachment','RichMedia','3D','Movie','Sound','Screen']);

function inspectPdf(pdf) {
  const objects = pdf.context.enumerateIndirectObjects();
  if (objects.length > 100_000) throw Error('complexity');
  let nodes = 0;
  // References are visited once via enumerateIndirectObjects. Only descend
  // into direct objects to avoid following circular page and field trees.
  function inspect(value,depth) {
    if (++nodes > 1_000_000 || depth > 64) throw Error('complexity');
    if (value instanceof PDFArray) {
      for (let i=0; i<value.size(); i++) inspect(value.get(i),depth+1);
      return;
    }
    const dict = value instanceof PDFStream ? value.dict : value;
    if (!(dict instanceof PDFDict)) return;
    const get = name => dict.lookup(PDFName.of(name));
    const action = get('S'), subtype = get('Subtype');
    if (forbiddenActions.has(action?.decodeText?.()) || forbiddenSubtypes.has(subtype?.decodeText?.()) ||
        get('Type') === PDFName.of('EmbeddedFile') || get('EmbeddedFiles') || get('EF') ||
        get('JavaScript') || get('JS') || get('XFA') || get('AA') ||
        (value instanceof PDFStream && get('F'))) throw Error('active content');
    const onOpen = get('OpenAction');
    if (onOpen && !(onOpen instanceof PDFArray) && onOpen.lookup?.(PDFName.of('S')) !== PDFName.of('GoTo')) throw Error('open action');
    if (action === PDFName.of('URI')) {
      const uri = get('URI')?.decodeText?.();
      if (!uri || !/^(?:https?:\/\/|mailto:|tel:)/i.test(uri)) throw Error('unsupported link');
    }
    if (subtype === PDFName.of('Image')) {
      const w = get('Width')?.asNumber?.(), h = get('Height')?.asNumber?.();
      if (!(Number.isSafeInteger(w) && Number.isSafeInteger(h) && w>0 && h>0 && w<=16384 && h<=16384 && w*h<=maxPixels)) throw Error('image dimensions');
    }
    for (const key of dict.keys()) inspect(dict.get(key),depth+1);
  }
  for (const [,value] of objects) inspect(value,0);
}

function elementPng(item,aspect){
 if(item.type==='image'){
  if(typeof item.image!=='string'||item.image.length>2_000_000||!/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(item.image))throw Error('Некорректное изображение подписи.');
  const png = Buffer.from(item.image.slice(22),'base64');
  if (!validPng(png)) throw Error('invalid image');
  return png;
 }
 const canvas = item.type==='cover' ? createCanvas(1,1) : createCanvas(1200,Math.max(1,Math.min(5000,Math.round(1200/aspect))));
 const ctx=canvas.getContext('2d');
 if(item.type==='cover'){ctx.fillStyle=item.color||'#182028';ctx.fillRect(0,0,canvas.width,canvas.height)}
 else if(item.type==='check'){ctx.fillStyle='#168b54';ctx.font='bold '+Math.round(canvas.height*.85)+'px Arial';ctx.textBaseline='middle';ctx.fillText('✓',20,canvas.height/2)}
 else if(item.type==='text'){const value=(item.text||'').trim();if(!value)return null;ctx.fillStyle=item.color||'#1e293b';const size=Math.max(1,Math.round(canvas.height*.62*(item.fontScale??1)));ctx.font=`${item.italic?'italic ':''}${item.bold?'bold ':''}${size}px ${item.fontFamily||'Arial'}, sans-serif`;ctx.textBaseline='middle';ctx.fillText(value,8,canvas.height/2,canvas.width-16)}
 else throw Error('Неизвестный элемент документа.');
 return canvas.toBuffer('image/png');
}

async function render({original,items,filters,validateOnly}){
 if(!Array.isArray(items)||items.length>1000||!filters||typeof filters!=='object'||Array.isArray(filters))throw Error('Некорректные параметры документа.');
 const pdf = await PDFDocument.load(original,{throwOnInvalidObject:true,updateMetadata:false});
 const count = pdf.getPageCount();
 if (count < 1 || count > maxPages) throw Error('invalid page count');
 inspectPdf(pdf);
 if (validateOnly) return count;
 for (const [index,filter] of Object.entries(filters)) {
   if (!/^(0|[1-9]\d?)$/.test(index) || !['none','gray','mono','color','copy'].includes(filter?.name) ||
       !['weak','medium','strong'].includes(filter.strength ?? 'medium')) throw Error('invalid filter');
 }
 let pixels = 0;
 function chargePixels(w,h) {
   pixels += w*h;
   if (!Number.isSafeInteger(pixels) || pixels > 240_000_000) throw Error('pixel limit');
 }
 const viewerTask=pdfjs.getDocument({data:new Uint8Array(original),...options});
 try{
  const viewer=await viewerTask.promise;
  if (viewer.numPages !== count) throw Error('ambiguous page count');
  for(const item of items){
   if(!item||!Number.isInteger(item.page)||item.page<0||item.page>=count||![item.x,item.y,item.width,item.height].every(Number.isFinite)||item.width<=0||item.height<=0||item.width>2||item.height>2||Math.abs(item.x)>2||Math.abs(item.y)>2||!Number.isFinite(item.angle||0)||Math.abs(item.angle||0)>360||typeof(item.text||'')!=='string'||(item.text||'').length>200||!Number.isFinite(item.fontScale??1)||(item.fontScale??1)<.001||(item.fontScale??1)>10)throw Error('Некорректный элемент документа.');
   if ((item.color != null && (typeof item.color !== 'string' || !/^#[\da-f]{6}$/i.test(item.color))) ||
       !['Arial','Times New Roman','Helvetica','Georgia','Courier New'].includes(item.fontFamily ?? 'Arial') ||
       typeof(item.bold ?? false) !== 'boolean' || typeof(item.italic ?? false) !== 'boolean') throw Error('invalid style');
   const view=(await viewer.getPage(item.page+1)).getViewport({scale:1});const x=item.x*view.width,y=item.y*view.height,w=item.width*view.width,h=item.height*view.height;
   const origin=view.convertToPdfPoint(x,y+h),right=view.convertToPdfPoint(x+w,y+h),top=view.convertToPdfPoint(x,y),physicalWidth=Math.hypot(right[0]-origin[0],right[1]-origin[1]),physicalHeight=Math.hypot(top[0]-origin[0],top[1]-origin[1]);
   if (!Number.isFinite(physicalWidth/physicalHeight) || physicalWidth<=0 || physicalHeight<=0) throw Error('invalid placement');
   const png=elementPng(item,physicalWidth/physicalHeight);if(!png)continue;
   chargePixels(png.readUInt32BE(16),png.readUInt32BE(20));
   const embedded = await pdf.embedPng(png);
   await embedded.embed();
   const position=imagePlacement(view.convertToPdfPoint(x+w/2,y+h/2),physicalWidth,physicalHeight,view.rotation,item.angle||0);
   pdf.getPages()[item.page].drawImage(embedded,{x:position.x,y:position.y,width:physicalWidth,height:physicalHeight,rotate:degrees(position.rotation)});
  }
  const result=await pdf.save(),coverPages=new Set(items.filter(x=>x.type==='cover').map(x=>x.page));
  if(result.length > maxOutput) throw Error('size');
  if(!coverPages.size&&!Object.values(filters).some(f=>f?.name&&f.name!=='none'))return result;
  const combined=await PDFDocument.load(result),out=await PDFDocument.create(),renderTask=pdfjs.getDocument({data:new Uint8Array(result),...options});
  try{const render=await renderTask.promise;for(let i=0;i<count;i++){const filter=filters[i];if(!coverPages.has(i)&&(!filter||filter.name==='none')){const [p]=await out.copyPages(combined,[i]);out.addPage(p);continue}
   const page=await render.getPage(i+1),base=page.getViewport({scale:1}),scale=Math.min(2,2400/Math.max(base.width,base.height)),view=page.getViewport({scale});
   chargePixels(Math.ceil(view.width),Math.ceil(view.height));
   const canvas=createCanvas(Math.ceil(view.width),Math.ceil(view.height)),ctx=canvas.getContext('2d');ctx.fillStyle='#fff';ctx.fillRect(0,0,canvas.width,canvas.height);await page.render({canvasContext:ctx,viewport:view}).promise;
   const filtered=createCanvas(canvas.width,canvas.height),fctx=filtered.getContext('2d');fctx.filter=scanFilter(filter?.name,filter?.strength);fctx.drawImage(canvas,0,0);const image=await out.embedPng(filtered.toBuffer('image/png'));await image.embed();
   canvas.width=filtered.width=1; page.cleanup();
   out.addPage([base.width,base.height]).drawImage(image,{x:0,y:0,width:base.width,height:base.height});
  }return await out.save()}finally{await renderTask.destroy()}
 }finally{await viewerTask.destroy()}
}


process.once('message',async job => {
  try {
    const result = await render(job);
    if (!job.validateOnly && result.length > maxOutput) throw Error('size');
    process.send(result,err => process.exit(err ? 1 : 0));
  } catch {
    // All errors are translated by the parent; never log parser diagnostics.
    process.exit(1);
  }
});
