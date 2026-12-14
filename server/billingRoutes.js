import multer from 'multer';
import {createHash} from 'node:crypto';
import {exportServerDocument,MAX_METADATA,MAX_PDF} from './exportDocument.js';
import {billingRateLimit} from './billing.js';

export function setupBillingRoutes(app,{billing,accounts,paymentSettings,enabled=process.env.BILLING_ENABLED==='1',render=exportServerDocument}){
 const upload=multer({storage:multer.memoryStorage(),limits:{fileSize:MAX_PDF+1,files:1,fields:3,fieldNameSize:32,fieldNestingDepth:0,fieldSize:MAX_METADATA,parts:5}}).single('document');
 const busy=res=>res.status(503).set('Retry-After','5').json({error:'Сервис занят. Повторите попытку через несколько секунд.'});
 let rendering=false;
 app.use('/api/billing',accounts.sameOrigin);
 const active=()=>enabled&&(!paymentSettings||!!paymentSettings.get()?.verified);
 app.get('/api/billing/status',(req,res)=>{const user=accounts.session(req),settings=paymentSettings?.get();res.json({enabled:active(),testMode:settings?settings.mode==='test':!paymentSettings&&enabled,user:user?billing.state(user.id):null,downloads:user?billing.downloads(user.id):null})});
 app.post('/api/billing/export',accounts.requireSession,billingRateLimit(6,60000),async(req,res)=>{
  if(!active())return res.status(503).json({error:'Платное скачивание ещё не подключено.'});
  if(rendering)return busy(res);
  if(!req.is('multipart/form-data'))return res.status(415).json({error:'Выберите PDF-файл.'});
  const controller=new AbortController();
  const abort=()=>controller.abort();
  res.once('close',abort);
  // Reserve the slot before multer starts buffering the file. Hold it until
  // an aborted worker has actually returned, even if the socket closes first.
  rendering=true;
  try{
   const uploadError=await new Promise(resolve=>upload(req,res,resolve));
   if(controller.signal.aborted)return;
   if(uploadError)return res.status(['LIMIT_FILE_SIZE','LIMIT_FIELD_VALUE'].includes(uploadError.code)?413:400).json({error:'Не удалось загрузить документ. Проверьте размер файла.'});
   if(req.file?.size>MAX_PDF)return res.status(413).json({error:'Размер файла не должен превышать 50 МБ.'});
   if(!req.file||req.file.buffer.subarray(0,5).toString()!=='%PDF-')return res.status(400).json({error:'Выберите корректный PDF-файл.'});
   const {requestId,items,filters}=req.body;
   if(typeof items!=='string'||typeof filters!=='string')return res.status(400).json({error:'Не удалось прочитать изменения документа.'});
   const fingerprint=createHash('sha256').update(req.file.buffer).update('\0').update(items).update('\0').update(filters).digest('hex');
   billing.checkDebit(req.user.id,requestId,fingerprint);
   const result=await render(req.file.buffer,JSON.parse(items),JSON.parse(filters),{signal:controller.signal});
   if(controller.signal.aborted||res.destroyed)return;
   if(accounts.session(req)?.id!==req.user.id)return res.status(401).json({error:'Войдите в аккаунт.'});
   const output=Buffer.isBuffer(result)?result:Buffer.from(result);
   if(output.subarray(0,5).toString()!=='%PDF-')throw Error('Invalid PDF result');
   billing.debit(req.user.id,requestId,fingerprint);
   res.set({'Content-Type':'application/pdf','Content-Disposition':'attachment; filename="document.pdf"','Cache-Control':'no-store'}).send(output);
  }catch(e){
   if(controller.signal.aborted)return;
   if(e.code==='PDF_WORKER_BUSY')return busy(res);
   if(e.code==='INSUFFICIENT_FUNDS'||e.code==='REFUND_REVIEW')return res.status(e.code==='INSUFFICIENT_FUNDS'?402:423).json({error:e.message});
   res.status(400).json({error:'Не удалось подготовить PDF. Проверьте документ и попробуйте снова.'});
  }finally{rendering=false;res.off('close',abort)}
 });
}
