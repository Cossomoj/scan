import express from 'express';
import {validPng} from './png.js';

const MAX_BYTES=2*1024*1024;
const parse=express.raw({type:'image/png',limit:MAX_BYTES,inflate:false});

async function readResult(response,input) {
  if (!response.ok || response.headers.get('content-type')?.split(';')[0] !== 'image/png' ||
      Number(response.headers.get('content-length')) > MAX_BYTES || !response.body) {
    await response.body?.cancel();
    throw Error('processing failed');
  }
  const chunks=[];
  let size=0;
  for await (const chunk of response.body) {
    size+=chunk.length;
    if (size>MAX_BYTES) throw Error('invalid size');
    chunks.push(chunk);
  }
  const bytes=Buffer.concat(chunks,size);
  if (!validPng(bytes,900,700) || !bytes.subarray(16,24).equals(input.subarray(16,24))) throw Error('invalid result');
  return bytes;
}

export function setupSignatureProcessor(app,{sameOrigin,url=process.env.SIGNATURE_PROCESSOR_URL,fetcher=fetch}={}){
 let active=0;
 app.post('/api/signature/enhance',sameOrigin,async(req,res)=>{
  if (!req.is('image/png') || !['identity',undefined].includes(req.get('Content-Encoding'))) return res.status(415).json({error:'Нужен файл PNG.'});
  if(!url||active>=2)return res.status(503).set('Retry-After','5').json({error:'Улучшенная обработка сейчас недоступна. Попробуйте позже или выключите её.'});
  active++;
  const controller=new AbortController();
  res.once('close',()=>controller.abort());
  try{
   const err=await new Promise(resolve=>parse(req,res,resolve));
   if(controller.signal.aborted)return;
   if(err?.status===413)return res.status(413).json({error:'Размер фрагмента не должен превышать 2 МБ.'});
   const input=req.body;
   if(err||!validPng(input,900,700))return res.status(400).json({error:'Не удалось прочитать изображение.'});
   const response=await fetcher(url+'/extract',{
    method:'POST',headers:{'Content-Type':'image/png'},body:input,redirect:'error',
    signal:AbortSignal.any([controller.signal,AbortSignal.timeout(20000)])
   });
   const bytes=await readResult(response,input);
   res.type('image/png').set('Cache-Control','no-store').send(bytes);
  }catch{if(!res.destroyed)return res.status(503).json({error:'Не удалось улучшить изображение. Попробуйте ещё раз или выключите обработку.'})}
  finally{active--}
 });
}
