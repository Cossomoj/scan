import express from 'express';
import multer from 'multer';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {validateServerPdf} from './exportDocument.js';
import {requestGuard} from './requestGuard.js';
import {setupAccounts} from './account.js';
import {setupAdmin} from './admin.js';
import {securityRoutes} from './adminSecurity.js';
import {setupBilling} from './billing.js';
import {setupPaymentSettings} from './paymentSettings.js';
import {setupBillingRoutes} from './billingRoutes.js';
import {setupYooKassa} from './yookassaRoutes.js';
import {createYooClient} from './yookassa.js';
import {setupFeedback} from './feedback.js';
import {setupPrivacy} from './privacy.js';
import {setupSignatureProcessor} from './signatureProcessor.js';
import {renderSearchPage} from './seo.js';
import {securityHeaders} from './securityHeaders.js';
import {applyPendingBackupRestore,setupYandexBackup} from './yandexBackup.js';

const dataDir = resolve(process.env.DATA_DIR || './data');
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
await applyPendingBackupRestore(dataDir);
const db = new DatabaseSync(resolve(dataDir, 'sign.sqlite'));
db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON;
 CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY, owner_hash TEXT NOT NULL, name TEXT NOT NULL, pdf BLOB NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS signers (id TEXT PRIMARY KEY, request_id TEXT NOT NULL REFERENCES requests(id) ON DELETE CASCADE, position INTEGER NOT NULL, name TEXT NOT NULL, token_hash TEXT NOT NULL, signed INTEGER, UNIQUE(request_id,position));`);
const app = express();
let restoring=false;
app.disable('x-powered-by');
app.enable('case sensitive routing');
app.set('trust proxy', process.env.TRUSTED_PROXY || false);
app.use('/admin',(_req,res,next)=>{res.set('X-Robots-Tag','noindex, nofollow, noarchive');next()});
app.use(securityHeaders());
app.use(requestGuard());
app.use((_req,res,next)=>restoring?res.status(503).json({error:'Сервис временно недоступен: восстанавливается резервная копия.'}):next());
const json = limit=>express.json({limit,inflate:false});
app.use('/api/yookassa/webhook',json('128kb'));
app.use('/api/account/assets/',json('2mb'));
app.use('/api',json('32kb'));
const accounts=setupAccounts(app,db,{dataDir});
setupSignatureProcessor(app,{sameOrigin:accounts.sameOrigin});
setupPrivacy(app,db);
setupFeedback(app,{recordConsent:accounts.recordConsent});
const billing=setupBilling(db);
accounts.setBilling(billing);
const paymentSettings=setupPaymentSettings(db,dataDir);
let checkingPaymentSettings=false;
const verifyExistingPaymentSettings=async()=>{
 if(process.env.BILLING_ENABLED!=='1'||checkingPaymentSettings)return;
 const settings=paymentSettings.get();
 if(!settings||settings.mode!=='live'||settings.verified)return;
 checkingPaymentSettings=true;
 try{
  await createYooClient(settings)('/payments?limit=1');
  const current=paymentSettings.get();
  if(current&&current.mode===settings.mode&&current.shopId===settings.shopId&&current.secret===settings.secret&&!current.verified)paymentSettings.save(settings,true);
 }catch(error){console.error('YooKassa settings verification failed')}
 finally{checkingPaymentSettings=false}
};
const schedulePaymentSettingsCheck=()=>verifyExistingPaymentSettings().catch(error=>console.error('YooKassa settings check failed'));
setImmediate(schedulePaymentSettingsCheck);
setInterval(schedulePaymentSettingsCheck,300000).unref();
const admin=setupAdmin(app,db,{billing,paymentSettings});
securityRoutes(app,{auth:admin.auth});
setupYandexBackup(app,{db,dataDir,auth:admin.auth,beginMaintenance:()=>{restoring=true}});
setupBillingRoutes(app,{billing,accounts,paymentSettings});
setupYooKassa(app,{db,billing,paymentSettings,accounts});
const officeUpload = multer({storage:multer.memoryStorage(),limits:{fileSize:50*1024*1024,files:1,fields:0,parts:2,fieldNameSize:40}});
const now = () => Date.now();
app.get('/api/health', (_req,res) => res.json({ok:true}));

let conversionInProgress=false;
app.post('/api/convert', (req,res,next)=>{if(conversionInProgress)return res.status(503).json({error:'Сервис преобразования занят. Попробуйте ещё раз.'});conversionInProgress=true;let released=false;const release=()=>{if(!released){released=true;conversionInProgress=false}};res.on('finish',release);res.on('close',release);next()}, officeUpload.single('file'), async (req,res)=>{
  const file=req.file, ext=(file?.originalname||'').split('.').pop().toLowerCase(), b=file?.buffer;
  const zip=b?.length>=4&&b[0]===0x50&&b[1]===0x4b&&b[2]===3&&b[3]===4;
  const ole=b?.length>=8&&b.subarray(0,8).equals(Buffer.from([0xd0,0xcf,0x11,0xe0,0xa1,0xb1,0x1a,0xe1]));
  if(!(['docx','xlsx'].includes(ext)&&zip||['doc','xls'].includes(ext)&&ole))return res.status(400).json({error:'Выберите корректный файл Word или Excel.'});
  if(!process.env.CONVERTER_URL)return res.status(503).json({error:'Преобразование документов временно недоступно.'});
  try {
    const controller=new AbortController();
    res.once('close',()=>controller.abort());
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(90000)]);
    const converted=await fetch(`${process.env.CONVERTER_URL}/convert?type=${ext}`,{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:b,redirect:'error',signal});
    if(!converted.ok){
      await converted.body?.cancel();
      return res.status(converted.status===503?503:400).json({error:'Не удалось преобразовать файл. Проверьте формат и защиту документа.'});
    }
    const length=Number(converted.headers.get('content-length'));if(!length||length>50*1024*1024||converted.headers.has('content-encoding')){
      await converted.body?.cancel();
      throw Error('Invalid result size');
    }
    const result=Buffer.from(await converted.arrayBuffer());if(result.length!==length||result.subarray(0,5).toString()!=='%PDF-')throw Error('Invalid PDF');
    try { await validateServerPdf(result,{signal}); }
    catch (e) {
      if(e.code==='PDF_WORKER_BUSY'||signal.aborted)throw e;
      return res.status(400).json({error:'Проверьте документ. Поддерживается до 100 страниц.'});
    }
    res.attachment('document.pdf').send(result);
  }catch{return res.status(503).json({error:'Не удалось преобразовать файл. Проверьте документ и попробуйте ещё раз.'})}
});
app.use('/api',(_req,res)=>res.status(404).json({error:'Не найдено.'}));
app.get('/index.html',(_req,res)=>res.redirect(301,'/'));
app.use(express.static(resolve('dist'),{index:false,maxAge:'1h'}));
app.get('/{*path}',(req,res,next)=>{try{const html=renderSearchPage(req.path,readFileSync(resolve('dist/index.html'),'utf8'));if(!html)return res.status(404).type('html').send('<!doctype html><html lang="ru"><meta charset="utf-8"><title>Страница не найдена — Конторка</title><h1>Страница не найдена</h1><a href="/">На главную</a></html>');res.type('html').send(html)}catch(error){next(error)}});
app.use((err,req,res,_next)=>{
 if(res.headersSent || res.destroyed)return res.destroy();
 const big=err.status===413 || err instanceof multer.MulterError && ['LIMIT_FILE_SIZE','LIMIT_FIELD_VALUE'].includes(err.code);
 const status=big?413:err instanceof multer.MulterError || err.status===400 || err instanceof URIError?400:err.status===415?415:500;
 if(status===500)console.error(JSON.stringify({event:'request_failed',requestId:req.id}));
 res.status(status).json({error:big?'Превышен допустимый размер данных.':'Не удалось обработать запрос. Проверьте данные и попробуйте снова.',requestId:req.id});
});
const cleanup=()=>{const result=db.prepare('DELETE FROM requests WHERE expires<=?').run(now());if(result.changes)db.exec('PRAGMA wal_checkpoint(TRUNCATE)');}; cleanup(); setInterval(cleanup,60*60*1000).unref();
const server=app.listen(process.env.PORT || 3000,process.env.APP_LISTEN_HOST || '0.0.0.0',()=>console.log('Listening on port '+(process.env.PORT||3000)));
server.headersTimeout=15000;
server.requestTimeout=150000;
server.keepAliveTimeout=5000;
server.maxHeadersCount=80;
