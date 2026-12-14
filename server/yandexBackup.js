import {createExternalRequest,retryAfterMs} from './externalRequest.js';
import {backup,DatabaseSync} from 'node:sqlite';
import {createCipheriv,createDecipheriv,createHash,randomBytes,randomUUID} from 'node:crypto';
import {existsSync,readFileSync,writeFileSync,renameSync,unlinkSync,mkdtempSync,mkdirSync,rmSync,statSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

const DEFAULT_FOLDER='disk:/DB/kontorka';
const API='https://cloud-api.yandex.net/v1/disk';
const RETRY_MS=15*60000;
class BackupError extends Error {}
const safeMessage=(error,fallback='Не удалось выполнить операцию с резервной копией.')=>error instanceof BackupError?error.message:fallback;
const MAX_BYTES=50*1024*1024;
const magic=Buffer.from('KONTORKA-BACKUP-1\n');
const filePattern=/^kontorka-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-[a-f0-9-]{36}\.kdb$/;
const hex=b=>createHash('sha256').update(b).digest('hex');
export function backupDue(now,lastSuccess){const day=Math.floor((now+3*3600000)/86400000),last=Math.floor(((lastSuccess||0)+3*3600000)/86400000),hour=new Date(now+3*3600000).getUTCHours();return hour>=3&&day>last}
const writeAtomic=(path,data)=>{const tmp=path+'.'+randomUUID()+'.tmp';try{writeFileSync(tmp,data,{mode:0o600,flag:'wx'});renameSync(tmp,path)}finally{try{unlinkSync(tmp)}catch{}}};
const loadKey=dir=>{const path=join(dir,'yandex-backup-key');try{const k=readFileSync(path);if(k.length!==32)throw new BackupError('Неверный ключ шифрования резервных копий.');return k}catch(e){if(e.code!=='ENOENT')throw e;const key=randomBytes(32);try{writeFileSync(path,key,{mode:0o600,flag:'wx'});return key}catch(err){if(err.code==='EEXIST')return loadKey(dir);throw err}}};
function encrypt(data,key){const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv),body=Buffer.concat([cipher.update(data),cipher.final()]);return Buffer.concat([magic,iv,cipher.getAuthTag(),body])}
function decrypt(data,key){if(!Buffer.isBuffer(data)||data.length<magic.length+28||!data.subarray(0,magic.length).equals(magic))throw new BackupError('Неверный формат резервной копии.');const iv=data.subarray(magic.length,magic.length+12),tag=data.subarray(magic.length+12,magic.length+28),body=data.subarray(magic.length+28);try{const cipher=createDecipheriv('aes-256-gcm',key,iv,{authTagLength:16});cipher.setAuthTag(tag);return Buffer.concat([cipher.update(body),cipher.final()])}catch{throw new BackupError('Не удалось расшифровать копию. Проверьте ключ восстановления.')}}
function parsePayload(data,key){const plaintext=decrypt(data,key);if(plaintext.length<4)throw new BackupError('Неверный состав резервной копии.');const n=plaintext.readUInt32BE(0);if(!n||n>8192||n+4>plaintext.length)throw new BackupError('Неверный состав резервной копии.');let p;try{p=JSON.parse(plaintext.subarray(4,n+4).toString('utf8'))}catch{throw new BackupError('Неверный состав резервной копии.')}if(p?.version!==1||typeof p.accountKey!=='string'||typeof p.paymentKey!=='string')throw new BackupError('Неверный состав резервной копии.');const database=plaintext.subarray(n+4),accountKey=Buffer.from(p.accountKey,'base64'),paymentKey=Buffer.from(p.paymentKey,'base64');if(database.length>MAX_BYTES||database.length<100||database.subarray(0,16).toString()!=='SQLite format 3\0'||accountKey.length!==32||paymentKey.length!==32||hex(database)!==p.sha256)throw new BackupError('Резервная копия повреждена.');return {database,accountKey,paymentKey}}
function validateDatabase(path){const db=new DatabaseSync(path,{readOnly:true});try{const result=db.prepare('PRAGMA integrity_check').all();if(result.length!==1||result[0].integrity_check!=='ok')throw new BackupError('Проверка базы завершилась ошибкой.');const names=new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(x=>x.name));for(const table of ['users','account_assets','billing_orders','billing_wallets','yookassa_settings'])if(!names.has(table))throw new BackupError('Копия не принадлежит этому сервису.');}finally{db.close()}}
function unpackToTemp(buffer,key,dir){const p=parsePayload(buffer,key),path=join(dir,'restore.sqlite');writeFileSync(path,p.database,{mode:0o600,flag:'wx'});validateDatabase(path);return {...p,path}}
function tempDir(){return mkdtempSync(join(tmpdir(),'kontorka-backup-'))}
const folderPath=value=>{if(typeof value!=='string'||!/^disk:\/[^\r\n]{1,500}$/.test(value)||value.includes('..')||value.endsWith('/'))throw new BackupError('Укажите путь к папке, например disk:/DB/kontorka.');return value};
function transferUrl(value,{download=false,upload=false,base}={}){
 let u;
 try{u=new URL(value,base)}catch{throw new BackupError('Яндекс Диск вернул неверную ссылку.')}
 const allowed=/(^|\.)disk\.yandex\.(ru|net|com)$/.test(u.hostname)
  || (download&&u.hostname==='mds.storage.yandex.net')
  || (upload&&/^uploader[a-z0-9-]+\.dst\.yandex\.net$/.test(u.hostname));
 if(u.protocol!=='https:'||u.username||u.password||u.port||!allowed)throw new BackupError('Яндекс Диск вернул неверную ссылку.');
 return u.href
}
async function downloadBackup(request,href,read=responseBytes){
 try{
  return await request(transferUrl(href),{},{
   timeoutMs:120000,attemptMs:90000,read,
   redirectTo:(target,base)=>transferUrl(target,{download:true,base}),
  });
 }catch(error){
  if(error instanceof BackupError)throw error;
  throw diskFailure(error,'Не удалось скачать резервную копию.');
 }
}
function diskFailure(error,message){
 return Object.assign(new BackupError(message),{retryAfter:error?.retryAfter || 0});
}
async function responseBytes(response){const length=Number(response.headers.get('content-length'));if(length>MAX_BYTES*2)throw new BackupError('Резервная копия слишком большая.');if(!response.body)throw new BackupError('Пустой ответ Яндекс Диска.');const chunks=[];let total=0;for await(const chunk of response.body){total+=chunk.length;if(total>MAX_BYTES*2)throw new BackupError('Резервная копия слишком большая.');chunks.push(chunk)}return Buffer.concat(chunks)}
async function remoteDigest(response,size){
 if(!response.body)throw new BackupError('Пустой ответ Яндекс Диска.');
 const hash=createHash('sha256');
 let total=0;
 for await(const chunk of response.body){
  total+=chunk.length;
  if(total>size)return null;
  hash.update(chunk);
 }
 return total===size?hash.digest('hex'):null;
}

// A local health signal for the project timer. Do not return or log configuration fields.
export function backupHealthy(dataDir, now=Date.now()){
 try{
  const key=readFileSync(join(dataDir,'yandex-backup-key'));
  const bytes=readFileSync(join(dataDir,'yandex-backup-config'));
  const {lastSuccess,retry,shared}=JSON.parse(decrypt(bytes,key).toString('utf8'));
  return !retry && !shared && Number.isSafeInteger(lastSuccess) && lastSuccess<=now &&
    now-lastSuccess<26*3600000 && statSync(join(dataDir,'sign.sqlite')).size<MAX_BYTES*0.9;
 }catch{return false}
}

// Called before opening the application database. A pending restore is applied offline.
export async function applyPendingBackupRestore(dataDir){
 const pending=join(dataDir,'yandex-restore.pending');if(!existsSync(pending))return;
 const key=loadKey(dataDir),temp=tempDir(),dbPath=join(dataDir,'sign.sqlite'),bytes=readFileSync(pending),safetyDir=join(dataDir,'yandex-before-restore-'+hex(bytes).slice(0,24)),savedDb=join(safetyDir,'sign.sqlite'),savedAccount=join(safetyDir,'account-secret'),savedPayment=join(safetyDir,'payment-settings-key'),ready=join(safetyDir,'complete');let rollbackFailed=false;
 try{
  const p=unpackToTemp(bytes,key,temp);
  // Keep an independent local safety copy, including the keys that match it.
  if(!existsSync(ready)){mkdirSync(safetyDir,{recursive:true,mode:0o700});const old=new DatabaseSync(dbPath);try{await backup(old,savedDb)}finally{old.close()};writeAtomic(savedAccount,readFileSync(join(dataDir,'account-secret')));writeAtomic(savedPayment,readFileSync(join(dataDir,'payment-settings-key')));writeAtomic(ready,'ok')}
  try{
   writeAtomic(join(dataDir,'account-secret'),p.accountKey);writeAtomic(join(dataDir,'payment-settings-key'),p.paymentKey);
   const source=new DatabaseSync(p.path,{readOnly:true});try{await backup(source,dbPath)}finally{source.close()}
   const restored=new DatabaseSync(dbPath);try{for(const table of ['admin_sessions','admin_sessions_v2','admin_email_tokens','account_sessions','account_codes'])if(restored.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))restored.exec(`DELETE FROM ${table}`)}finally{restored.close()}
  }catch(error){try{writeAtomic(join(dataDir,'account-secret'),readFileSync(savedAccount));writeAtomic(join(dataDir,'payment-settings-key'),readFileSync(savedPayment));const safety=new DatabaseSync(savedDb,{readOnly:true});try{await backup(safety,dbPath)}finally{safety.close()}}catch{rollbackFailed=true}throw error}
  unlinkSync(pending);writeAtomic(join(dataDir,'yandex-restore-status.json'),JSON.stringify({status:'complete',time:Date.now()}));
 }catch(error){if(!rollbackFailed)try{unlinkSync(pending)}catch{};writeAtomic(join(dataDir,'yandex-restore-status.json'),JSON.stringify({status:rollbackFailed?'rollback_failed':'failed',time:Date.now()}));throw error}
 finally{rmSync(temp,{recursive:true,force:true})}
}

export function setupYandexBackup(app,{db,dataDir,auth,fetcher=fetch,clock=Date.now,beginMaintenance=()=>{},restart=()=>process.exit(0),schedule=true,wait}){
 let key=loadKey(dataDir),busy=false,lastError='',lastSuccess=0;const configPath=join(dataDir,'yandex-backup-config');
 const readConfig=()=>{if(!existsSync(configPath))return null;try{return JSON.parse(decrypt(readFileSync(configPath),key).toString('utf8'))}catch{throw new BackupError('Не удалось прочитать настройки Яндекс Диска. Проверьте ключ восстановления.')}};
 const saveConfig=c=>writeAtomic(configPath,encrypt(Buffer.from(JSON.stringify(c)),key));
 const request=createExternalRequest({fetcher,clock,wait});
 const api = async (c,path,params={}, {allowMissing=false,waitForFile=false}={}) => {
  const u = new URL(API+path);
  for (const [k,v] of Object.entries(params)) u.searchParams.set(k,String(v));
  try {
   const result=await request(u,{method:'GET',headers:{Authorization:'OAuth '+c.token}},{timeoutMs:30000,waitForFile});
   if (!result || typeof result!=='object' || Array.isArray(result)) throw new Error();
   return result;
  } catch (error) {
   if(allowMissing&&error.status===404)return null;
   if(error.status===401||error.status===403)throw new BackupError('Яндекс Диск отклонил токен или доступ к папке.');
   if(error.status)throw diskFailure(error,'Яндекс Диск вернул ошибку. Проверьте папку и попробуйте снова.');
   throw diskFailure(error,error instanceof SyntaxError?'Не удалось прочитать ответ Яндекс Диска.':'Не удалось связаться с Яндекс Диском.');
  }
 };
 const ensureFolder=async(c,{connecting=false}={})=>{
  const info=await api(c,'/resources',{path:c.folder,fields:'type,resource_id,public_key,public_url'});
  if(info.type!=='dir'||typeof info.resource_id!=='string'||!info.resource_id)throw new BackupError('Указанный путь не является доступной папкой на Яндекс Диске.');
  if((!connecting&&!c.folderId)||(c.folderId&&c.folderId!==info.resource_id))throw new BackupError('Папка на Яндекс Диске изменилась. Проверьте настройки резервного копирования.');
  c.shared=Boolean(info.public_key||info.public_url);
  if(c.shared){
   if(connecting)throw new BackupError('Отключите публичную ссылку на папку резервных копий в Яндекс Диске.');
   console.warn('backup_folder_public');
  }
  return info.resource_id;
 };
 const makeSnapshot=async()=>{const dir=tempDir();try{const path=join(dir,'snapshot.sqlite');await backup(db,path);if(statSync(path).size>MAX_BYTES)throw new BackupError('База слишком велика для резервного копирования (максимум 50 МБ).');const database=readFileSync(path),p={version:1,sha256:hex(database),accountKey:readFileSync(join(dataDir,'account-secret')).toString('base64'),paymentKey:readFileSync(join(dataDir,'payment-settings-key')).toString('base64')},meta=Buffer.from(JSON.stringify(p)),size=Buffer.alloc(4);size.writeUInt32BE(meta.length);return encrypt(Buffer.concat([size,meta,database]),key)}finally{rmSync(dir,{recursive:true,force:true})}};
 const verify = async (c, fresh) => {
  const {name, size, sha256, started} = c.pending;
  const path = c.folder+'/'+name;
  // 202 means the uploader accepted the bytes, but the file can still be absent.
  // Never send a second PUT while waiting for the first one to become visible.
  const item = await api(c, '/resources', {path, fields:'type,size,sha256'}, {allowMissing:true,waitForFile:fresh});
  if (!item) {
   if (!fresh && clock()-started >= RETRY_MS) return false;
   throw new BackupError('Яндекс Диск ещё не подтвердил загрузку. Проверка повторится автоматически.');
  }
  if (item.type!=='file' || item.size!==size) {
   delete c.pending;
   throw new BackupError('Размер файла на Яндекс Диске не совпал с размером резервной копии.');
  }
  let digest = item.sha256;
  if (!digest) {
   // SHA-256 is not guaranteed in the metadata. Verify the encrypted bytes directly.
   const link = await api(c, '/resources/download', {path});
   digest = await downloadBackup(request,link.href,response=>remoteDigest(response,size));
  }
  if (typeof digest!=='string' || digest.toLowerCase()!==sha256) {
   delete c.pending;
   throw new BackupError('Контрольная сумма файла на Яндекс Диске не совпала.');
  }
  return true;
 };
 const run = async () => {
  if (busy) throw new BackupError('Операция с резервной копией уже выполняется.');
  const c = readConfig();
  if (!c) throw new BackupError('Сначала подключите Яндекс Диск.');
  if(c.retryAt>clock())throw new BackupError('Яндекс Диск запросил паузу. Проверка повторится автоматически.');
  busy=true;
  try {
   await ensureFolder(c);
   if (!c.pending || !await verify(c, false)) {
    const data = await makeSnapshot();
    const started = clock();
    const name = 'kontorka-'+new Date(started).toISOString().slice(0,19).replace(/:/g,'-')+'-'+randomUUID()+'.kdb';
    const link = await api(c, '/resources/upload', {path:c.folder+'/'+name, overwrite:'false'});
    const url = transferUrl(link.href, {upload:true});
    // Save only the fingerprint and filename. A restart or lost PUT response
    // must not turn a completed transfer into a second copy.
    c.pending = {name, size:data.length, sha256:hex(data), started};
    saveConfig(c);
    try {
     // This signed upload URL is single-use. The request policy will never
     // replay PUT, even if the network fails after the data left this host.
     const delay=await request(url,{method:'PUT',body:data,headers:{'Content-Type':'application/octet-stream'}},{
      timeoutMs:120000,attemptMs:120000,read:async response=>{
       await response.body?.cancel();
       return retryAfterMs(response.headers.get('retry-after'),clock());
      }
     });
     if(delay>0)throw diskFailure({retryAfter:delay},'Яндекс Диск ещё не подтвердил загрузку. Проверка повторится автоматически.');
    } catch (error) {
     if(error instanceof BackupError)throw error;
     if (error.status>=400 && error.status<500 && ![408,409,429].includes(error.status)) delete c.pending;
     throw diskFailure(error,'Яндекс Диск не подтвердил загрузку. Проверка повторится автоматически.');
    }
    await verify(c, true);
   }
   // A delayed confirmation belongs to the day of the snapshot.
   const {name, started} = c.pending;
   saveConfig({...c, pending:undefined, lastSuccess:started, lastError:'', retry:false, retryAt:undefined});
   lastSuccess=started;
   lastError='';
   return {name,time:started};
  } catch (e) {
   lastError = safeMessage(e,'Не удалось создать или проверить резервную копию.');
   const retryAt=e.retryAfter>0 ? clock()+e.retryAfter : undefined;
   try {saveConfig({...c,lastError,retry:true,retryAt})} catch {}
   throw new BackupError(lastError);
  } finally {
   busy=false;
  }
 };
 const list=async(c=readConfig())=>{if(!c)throw new BackupError('Сначала подключите Яндекс Диск.');await ensureFolder(c);const entries=[];for(let offset=0;offset<10000;offset+=100){const r=await api(c,'/resources',{path:c.folder,limit:100,offset,fields:'_embedded.items.name,_embedded.items.type,_embedded.items.modified,_embedded.items.size,_embedded.total'});const batch=r._embedded?.items||[];entries.push(...batch.filter(x=>x.type==='file'&&filePattern.test(x.name)).map(x=>({name:x.name,modified:x.modified,size:x.size})));if(batch.length<100)break}return entries.sort((a,b)=>b.name.localeCompare(a.name))};
 app.get('/api/admin/backups/settings',auth,(_req,res)=>{try{const c=readConfig(),statusPath=join(dataDir,'yandex-restore-status.json');let restoreStatus=null;try{restoreStatus=JSON.parse(readFileSync(statusPath,'utf8'))}catch{}res.json({configured:!!c,folder:c?.folder||DEFAULT_FOLDER,lastSuccess:lastSuccess||c?.lastSuccess||null,lastError:lastError||(c?.retry?c.lastError:'')||'',restoreStatus,busy})}catch(e){res.status(500).json({error:safeMessage(e)})}});
 app.put('/api/admin/backups/settings',auth,async(req,res)=>{
  if(busy)return res.status(409).json({error:'Операция с резервной копией уже выполняется.'});
  busy=true;
  let start=false;
  try {
   const previous=readConfig(),folder=folderPath(req.body?.folder),token=req.body?.token||previous?.token;
   if(typeof token!=='string'||token.length<10||token.length>2048||/\s/.test(token))throw new BackupError('Укажите OAuth-токен Яндекс Диска.');
   const same=previous?.folder===folder;
   const c=same?{...previous,token}:{folder,token,lastSuccess:0};
   c.folderId=await ensureFolder(c,{connecting:true});
   saveConfig(c);
   if(!same)lastSuccess=0;
   lastError='';
   start=!same||!c.lastSuccess||c.pending||c.retry||backupDue(clock(),c.lastSuccess);
   res.json({configured:true,folder});
  } catch(e) {
   res.status(400).json({error:safeMessage(e)});
  } finally {
   busy=false;
   if(start&&schedule)setImmediate(()=>tick(true));
  }
 });
 app.get('/api/admin/backups/recovery-key',auth,(_req,res)=>res.json({key:key.toString('base64')}));
 app.put('/api/admin/backups/recovery-key',auth,(req,res)=>{try{if(existsSync(configPath)||busy)throw new BackupError('Импорт ключа доступен до подключения Диска.');const input=req.body?.key;if(typeof input!=='string'||!/^[A-Za-z0-9+/]{43}=$/.test(input))throw new BackupError('Неверный ключ восстановления.');const decoded=Buffer.from(input,'base64');if(decoded.length!==32)throw new BackupError('Неверный ключ восстановления.');writeAtomic(join(dataDir,'yandex-backup-key'),decoded);key=decoded;res.json({ok:true})}catch(e){res.status(400).json({error:safeMessage(e)})}});
 app.get('/api/admin/backups',auth,async(_req,res)=>{try{const c=readConfig();const items=await list(c);res.json({items,shared:c.shared})}catch(e){res.status(503).json({error:safeMessage(e)})}});
 app.post('/api/admin/backups',auth,async(_req,res)=>{try{res.json(await run())}catch(e){res.status(503).json({error:safeMessage(e)})}});
 app.post('/api/admin/backups/restore',auth,async(req,res)=>{if(req.body?.confirm!=='ВОССТАНОВИТЬ'||!filePattern.test(req.body?.name||''))return res.status(400).json({error:'Выберите копию и подтвердите восстановление.'});if(busy)return res.status(409).json({error:'Другая операция ещё выполняется.'});busy=true;let dir,staged=false;try{const c=readConfig();if(!c)throw new BackupError('Сначала подключите Яндекс Диск.');await ensureFolder(c);const link=await api(c,'/resources/download',{path:c.folder+'/'+req.body.name});const bytes=await downloadBackup(request,link.href);dir=tempDir();unpackToTemp(bytes,key,dir);writeAtomic(join(dataDir,'yandex-restore.pending'),encrypt(decrypt(bytes,key),key));staged=true;beginMaintenance();res.once('finish',()=>setTimeout(restart,250).unref());res.json({ok:true,message:'Восстановление начнётся после перезапуска сервиса.'})}catch(e){res.status(400).json({error:safeMessage(e,'Не удалось восстановить копию.')})}finally{if(dir)rmSync(dir,{recursive:true,force:true});if(!staged)busy=false}});
 const tick=async (initial=false)=>{
  try {
   const c=readConfig();
   if(!c||busy||c.retryAt>clock())return;
   if((initial&&!c.lastSuccess)||c.pending||c.retry||backupDue(clock(),lastSuccess||c.lastSuccess))await run();
  } catch(e) {
   lastError=safeMessage(e);
  }
 };
 let timer,startup;
 if(schedule){
  timer=setInterval(tick,RETRY_MS);
  timer.unref();
  startup=setTimeout(tick,30000);
  startup.unref();
 }
 // Operator-only check, deliberately not exposed via HTTP. This can run in
 // a disposable container with only the key and settings mounted read-only.
 const verifyLatest=async()=>{
  const c=readConfig();
  if(!c?.folderId)throw new BackupError('Папка не подтверждена.');
  const [file]=await list();
  if(!file)throw new BackupError('Нет копий для проверки.');
  const path=c.folder+'/'+file.name;
  const link=await api(c,'/resources/download',{path});
  const bytes=await downloadBackup(request,link.href);
  if(bytes.length!==file.size)throw new BackupError('Размер копии не совпадает.');
  const dir=tempDir();
  try{unpackToTemp(bytes,key,dir)}finally{rmSync(dir,{recursive:true,force:true})}
  return {modified:file.modified,bytes:file.size};
 };
 return {run,list,tick,verifyLatest,close:()=>{clearTimeout(startup);clearInterval(timer)}};
}
