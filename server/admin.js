import {createHash,randomBytes,scrypt,timingSafeEqual} from 'node:crypto';
import {promisify} from 'node:util';
import {createYooClient} from './yookassa.js';
import nodemailer from 'nodemailer';

const hash=s=>createHash('sha256').update(s).digest('hex');
const deriveKey=promisify(scrypt);
const cookie=req=>/(?:^|;\s*)zapdf_admin=([A-Za-z0-9_-]{43})(?:;|$)/.exec(req.headers.cookie||'')?.[1]||'';
export function setupAdmin(app,db,{clock=Date.now,credential=process.env.ADMIN_CREDENTIAL,production=process.env.NODE_ENV==='production',billing,paymentSettings,sendAdminMail,verifyPaymentSettings=settings=>createYooClient(settings)('/payments?limit=1'),audit=event=>{if(production)console.info(JSON.stringify(event))}}={}){
 if(!db.prepare('PRAGMA table_info(users)').all().some(c=>c.name==='archived_at'))db.exec('ALTER TABLE users ADD COLUMN archived_at INTEGER');
 db.exec(`CREATE TABLE IF NOT EXISTS admin_sessions (token_hash TEXT PRIMARY KEY,expires INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS admin_attempts (ip TEXT NOT NULL,created INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS admin_attempts_created ON admin_attempts(created);
 CREATE INDEX IF NOT EXISTS admin_attempts_ip_created ON admin_attempts(ip,created);
 CREATE TABLE IF NOT EXISTS admin_credential_version (id INTEGER PRIMARY KEY CHECK(id=1),fingerprint TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS admin_sessions_v2 (token_hash TEXT PRIMARY KEY,expires INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS admin_email_tokens (token_hash TEXT PRIMARY KEY,expires INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS admin_email_sends (ip TEXT NOT NULL,created INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS admin_email_sends_ip ON admin_email_sends(ip,created);
 CREATE TABLE IF NOT EXISTS download_days (day INTEGER PRIMARY KEY,count INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS admin_metrics_coverage (name TEXT PRIMARY KEY,started_day INTEGER NOT NULL);`);
 // Preserve current sessions on migration, then revoke outstanding sessions and links on password rotation.
 const configured=typeof credential==='string'&&/^[a-f0-9]{32}:[a-f0-9]{64}$/.test(credential);
 const fingerprint=hash(configured?credential:'disabled');
 const previous=db.prepare('SELECT fingerprint FROM admin_credential_version WHERE id=1').get();
 if(previous?.fingerprint!==fingerprint){
  db.exec('BEGIN IMMEDIATE');
  try{
   if(previous||!configured)db.exec('DELETE FROM admin_sessions_v2; DELETE FROM admin_email_tokens;');
   db.prepare('INSERT OR REPLACE INTO admin_credential_version VALUES (1,?)').run(fingerprint);
   db.exec('COMMIT');
  }catch(error){db.exec('ROLLBACK');throw error}
  if(previous)audit({event:'admin.credential_changed',time:clock()});
 }
 const currentDay=Math.floor((clock()+10800000)/86400000)*86400000-10800000;
 for(const name of ['downloads','payments'])db.prepare('INSERT OR IGNORE INTO admin_metrics_coverage(name,started_day) VALUES (?,?)').run(name,currentDay);
 const secure=production?'; Secure':'';
 const env=process.env,mailConfigured=!!(env.SMTP_HOST&&env.SMTP_PORT&&env.SMTP_USER&&env.SMTP_PASSWORD&&env.SMTP_FROM);
 const transport=mailConfigured?nodemailer.createTransport({host:env.SMTP_HOST,port:Number(env.SMTP_PORT),secure:Number(env.SMTP_PORT)===465,requireTLS:Number(env.SMTP_PORT)!==465,auth:{user:env.SMTP_USER,pass:env.SMTP_PASSWORD},connectionTimeout:10000,greetingTimeout:10000,socketTimeout:20000}):null;
 const send=sendAdminMail||(transport?message=>transport.sendMail(message):null);
 const origin=(req,res,next)=>{const o=req.get('origin');if(o){try{if(new URL(o).host!==req.get('host'))return res.sendStatus(403)}catch{return res.sendStatus(403)}}next()};
 app.use('/api/admin',(req,res,next)=>{
  // Express route templates contain placeholders, never client ids, query strings or secrets.
  res.once('finish',()=>{
   const route=req.route?.path;
   if(typeof route!=='string'||!route.startsWith('/api/admin/')||route==='/api/admin/session')return;
   audit({event:'admin.request',time:clock(),method:req.method,route,status:res.statusCode,requestId:req.id});
  });
  next();
 },origin);
 const auth=(req,res,next)=>{const token=cookie(req);if(!configured||!token||!db.prepare('SELECT 1 FROM admin_sessions_v2 WHERE token_hash=? AND expires>?').get(hash(token),clock()))return res.status(401).json({error:'Войдите в кабинет администратора.'});next()};
 const countAttempts=db.prepare('SELECT COUNT(*) n FROM admin_attempts WHERE ip=? AND created>?');
 const addAttempt=db.prepare('INSERT INTO admin_attempts VALUES (?,?)');
 const cleanupAttempts=db.prepare('DELETE FROM admin_attempts WHERE created<?');
 let checkingPasswords=0;
 app.post('/api/admin/login',async(req,res)=>{
  const time=clock();cleanupAttempts.run(time-15*60000);
  if(countAttempts.get(req.ip,time-15*60000).n>=5)return res.status(429).json({error:'Слишком много попыток. Попробуйте через 15 минут.'});
  if(checkingPasswords>=2)return res.set('Retry-After','2').status(429).json({error:'Повторите вход через несколько секунд.'});
  // Reserve the attempt before awaiting scrypt. Never queue arbitrary work in the thread pool.
  addAttempt.run(req.ip,time);
  const {password,login}=req.body||{};
  let valid=false;
  if(configured&&typeof password==='string'&&password.length>0&&password.length<=256){
   const [salt,digest]=credential.split(':');
   checkingPasswords++;
   try{const actual=await deriveKey(password,Buffer.from(salt,'hex'),32);valid=timingSafeEqual(actual,Buffer.from(digest,'hex'))&&login==='Max'}
   finally{checkingPasswords--}
  }
  if(!valid)return res.status(401).json({error:'Неверный логин или пароль.'});
  db.prepare('DELETE FROM admin_attempts WHERE ip=? AND created<=?').run(req.ip,time);
  if(!send)return res.status(503).json({error:'Отправка письма временно недоступна.'});
  db.prepare('DELETE FROM admin_email_sends WHERE created<?').run(time-3600000);
  if(db.prepare('SELECT COUNT(*) n FROM admin_email_sends WHERE ip=? AND created>?').get(req.ip,time-3600000).n>=5)return res.status(429).json({error:'Слишком много писем. Попробуйте позже.'});
  db.prepare('DELETE FROM admin_email_tokens WHERE expires<=?').run(time);
  const raw=randomBytes(32).toString('base64url'),tokenHash=hash(raw),link='https://xn--80ataleboo.xn--p1ai/admin#verify='+raw;
  db.prepare('INSERT INTO admin_email_tokens VALUES (?,?)').run(tokenHash,time+10*60000);
  db.prepare('INSERT INTO admin_email_sends VALUES (?,?)').run(req.ip,time);
  try{await send({from:env.SMTP_FROM||'no-reply@xn--80ataleboo.xn--p1ai',to:'maksim@kuchermg.ru',subject:'Подтверждение входа в админпанель Конторки',text:`Для входа в админпанель перейдите по ссылке: ${link}\n\nСсылка действует 10 минут и может быть использована один раз. Если вы не запрашивали вход, проигнорируйте это письмо.`,html:`<p>Для входа в админпанель <a href="${link}">перейдите по ссылке</a>.</p><p>Ссылка действует 10 минут и может быть использована один раз. Если вы не запрашивали вход, проигнорируйте это письмо.</p>`});res.json({ok:true,verificationRequired:true})}
  catch{db.prepare('DELETE FROM admin_email_tokens WHERE token_hash=?').run(tokenHash);res.status(503).json({error:'Не удалось отправить письмо. Попробуйте позже.'})}
 });
 app.post('/api/admin/verify',(req,res)=>{
  const token=req.body?.token,time=clock(),key='verify:'+req.ip;
  cleanupAttempts.run(time-15*60000);
  if(countAttempts.get(key,time-60000).n>=10)return res.set('Retry-After','60').status(429).json({error:'Слишком много попыток. Попробуйте через минуту.'});
  addAttempt.run(key,time);
  if(!configured||typeof token!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(token))return res.status(400).json({error:'Ссылка недействительна или срок её действия истёк.'});
  const used=db.prepare('DELETE FROM admin_email_tokens WHERE token_hash=? AND expires>? RETURNING token_hash').get(hash(token),time);
  if(!used)return res.status(400).json({error:'Ссылка недействительна или срок её действия истёк.'});
  db.prepare('DELETE FROM admin_sessions_v2 WHERE expires<=? OR token_hash=?').run(time,hash(cookie(req)));const raw=randomBytes(32).toString('base64url');db.prepare('INSERT INTO admin_sessions_v2 VALUES (?,?)').run(hash(raw),time+8*3600000);
  res.setHeader('Set-Cookie',`zapdf_admin=${raw}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800${secure}`);res.json({ok:true});
 });
 app.post('/api/admin/logout',auth,(req,res)=>{db.prepare('DELETE FROM admin_sessions_v2 WHERE token_hash=?').run(hash(cookie(req)));res.setHeader('Set-Cookie',`zapdf_admin=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`);res.json({ok:true})});
 app.get('/api/admin/session',auth,(_req,res)=>res.json({ok:true}));
 app.get('/api/admin/stats',auth,(_req,res)=>{
  const today=Math.floor((clock()+10800000)/86400000)*86400000-10800000,d=new Date(today+10800000),weekday=(d.getUTCDay()+6)%7,week=today-weekday*86400000,month=Date.UTC(d.getUTCFullYear(),d.getUTCMonth(),1)-10800000;
  const count=(table,column,start)=>Number(db.prepare(`SELECT COUNT(*) n FROM ${table} WHERE ${column}>=?`).get(start).n);
  const downloads=start=>Number(db.prepare('SELECT COALESCE(SUM(count),0) n FROM download_days WHERE day>=?').get(start).n);
  const paymentCounts=start=>billing?db.prepare('SELECT COALESCE(SUM(count),0) count,COALESCE(SUM(amount),0) amount FROM billing_payment_days WHERE day>=? AND day<=?').get(start,today):{count:0,amount:0};
  const refundCounts=start=>billing?db.prepare('SELECT COALESCE(SUM(count),0) count,COALESCE(SUM(amount),0) amount FROM billing_refund_days WHERE day>=? AND day<=?').get(start,today):{count:0,amount:0};
  const settings=paymentSettings?.get(),sync=settings&&tableExists('yookassa_refund_sync')?db.prepare('SELECT last_completed,last_error,cursor FROM yookassa_refund_sync WHERE shop_id=?').get(settings.shopId):null;
  const refundsComplete=!!billing&&(!paymentSettings||!!(sync?.last_completed&&!sync.last_error&&clock()-sync.last_completed<15*60000));
  const financialPeriod=start=>{const paid=paymentCounts(start),refunded=refundCounts(start);return {...paid,refundCount:refunded.count,refundAmount:refunded.amount,netAmount:refundsComplete?paid.amount-refunded.amount:null}};
  const plans=billing?db.prepare("SELECT COALESCE(SUM(CASE WHEN w.plan='daily' THEN 1 ELSE 0 END),0) daily,COALESCE(SUM(CASE WHEN w.plan='monthly' THEN 1 ELSE 0 END),0) monthly,COALESCE(SUM(CASE WHEN w.plan='yearly' THEN 1 ELSE 0 END),0) yearly FROM billing_wallets w JOIN users u ON u.id=w.user_id WHERE u.archived_at IS NULL AND w.expires>? AND (w.unlimited_legacy=1 OR w.remaining>0) AND NOT EXISTS (SELECT 1 FROM billing_refunds r WHERE r.user_id=w.user_id AND r.resolved=0 AND r.test_mode=0)").get(clock()):{daily:0,monthly:0,yearly:0};
  const free=billing?Number(db.prepare("SELECT COUNT(*) n FROM users u WHERE u.archived_at IS NULL AND NOT EXISTS (SELECT 1 FROM billing_refunds r WHERE r.user_id=u.id AND r.resolved=0 AND r.test_mode=0) AND NOT EXISTS (SELECT 1 FROM billing_wallets w WHERE w.user_id=u.id AND w.plan IN ('daily','monthly','yearly') AND w.expires>? AND (w.unlimited_legacy=1 OR w.remaining>0))").get(clock()).n):0;
  const queued=billing?Number(db.prepare('SELECT COUNT(*) n FROM billing_plan_queue q JOIN users u ON u.id=q.user_id WHERE u.archived_at IS NULL').get().n):0;
  const dayMs=86400000,first=today-29*dayMs,coverage=Object.fromEntries(db.prepare('SELECT name,started_day FROM admin_metrics_coverage').all().map(row=>[row.name,row.started_day]));
  const series=Array.from({length:30},(_,i)=>{const day=first+i*dayMs,paymentKnown=!!billing&&day>=coverage.payments;return {day,users:0,downloads:day>=coverage.downloads?0:null,payments:paymentKnown?0:null,paymentAmount:paymentKnown?0:null,refundCount:refundsComplete?0:null,refundAmount:refundsComplete?0:null}}),byDay=new Map(series.map(item=>[item.day,item]));
  for(const row of db.prepare('SELECT CAST((created+10800000)/86400000 AS INTEGER)*86400000-10800000 day,COUNT(*) n FROM users WHERE created>=? AND created<? GROUP BY day').all(first,today+dayMs)){const item=byDay.get(row.day);if(item)item.users=Number(row.n)}
  for(const row of db.prepare('SELECT day,count FROM download_days WHERE day>=? AND day<=?').all(first,today)){const item=byDay.get(row.day);if(item)item.downloads=Number(row.count)}
  if(billing)for(const row of db.prepare('SELECT day,count,amount FROM billing_payment_days WHERE day>=? AND day<=?').all(first,today)){const item=byDay.get(row.day);if(item){item.payments=Number(row.count);item.paymentAmount=Number(row.amount)}}
  if(billing)for(const row of db.prepare('SELECT day,count,amount FROM billing_refund_days WHERE day>=? AND day<=?').all(first,today)){const item=byDay.get(row.day);if(item){item.refundCount=Number(row.count);item.refundAmount=Number(row.amount)}}
  const receiptAlerts=tableExists('yookassa_payments')?Number(db.prepare("SELECT COUNT(*) n FROM yookassa_payments y JOIN billing_orders o ON o.id=y.order_id WHERE o.status='paid' AND (y.receipt_status IS NULL OR y.receipt_status='canceled' OR (y.receipt_status='pending' AND o.created<?))").get(clock()-3*86400000).n):0;
  const settlementAlerts=tableExists('billing_receipt_jobs')?Number(db.prepare("SELECT COUNT(*) n FROM billing_receipt_jobs WHERE status='manual' OR (status IN ('pending','submitted') AND created<?)").get(clock()-86400000).n):0;
  const refundReviewAccounts=billing?Number(db.prepare('SELECT COUNT(DISTINCT user_id) n FROM billing_refunds WHERE resolved=0 AND test_mode=0').get().n):0;
  res.json({users:{total:Number(db.prepare('SELECT COUNT(*) n FROM users').get().n),today:count('users','created',today),week:count('users','created',week),month:count('users','created',month)},downloads:{total:downloads(0),today:downloads(today),week:downloads(week),month:downloads(month)},payments:{today:financialPeriod(today),week:financialPeriod(week),month:financialPeriod(month)},refundSync:{complete:refundsComplete,lastCompleted:sync?.last_completed??null,failed:!!sync?.last_error},refundReviewAccounts,receiptAlerts:receiptAlerts+settlementAlerts,subscriptions:{free,daily:plans.daily,monthly:plans.monthly,yearly:plans.yearly,total:free+plans.daily+plans.monthly+plans.yearly,queued},series});
 });
 app.get('/api/admin/clients',auth,(req,res)=>{const page=Math.max(1,Math.min(100000,Number.parseInt(req.query.page,10)||1)),q=typeof req.query.q==='string'?req.query.q.trim().slice(0,254):'',query='%'+q.replace(/[\\%_]/g,'\\$&')+'%',archived=req.query.status==='archived',filter=archived?'IS NOT NULL':'IS NULL';const total=Number(db.prepare(`SELECT COUNT(*) n FROM users WHERE archived_at ${filter} AND email LIKE ? ESCAPE '\\'`).get(query).n);const users=db.prepare(`SELECT u.id,u.email,u.created,u.last_seen,u.archived_at,
 (SELECT COUNT(*) FROM account_assets a WHERE a.user_id=u.id AND json_extract(a.data,'$.kind') IN ('signature','stamp')) signatures,
 (SELECT COUNT(*) FROM account_assets a WHERE a.user_id=u.id AND json_extract(a.data,'$.kind')='text') texts
 FROM users u WHERE u.archived_at ${filter} AND u.email LIKE ? ESCAPE '\\' ORDER BY u.created DESC LIMIT 50 OFFSET ?`).all(query,(page-1)*50).map(u=>({...u,billing:billing?.state(u.id)}));res.json({users,total,page,pages:Math.ceil(total/50)})});
 const tableExists=name=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
 app.post('/api/admin/clients/:id/archive',auth,(req,res)=>{const u=db.prepare('SELECT id,email,archived_at FROM users WHERE id=?').get(req.params.id);if(!u)return res.status(404).json({error:'Пользователь не найден.'});if(u.archived_at!==null)return res.status(409).json({error:'Пользователь уже в архиве.'});db.exec('BEGIN IMMEDIATE');try{db.prepare('UPDATE users SET archived_at=? WHERE id=?').run(clock(),u.id);if(tableExists('account_sessions'))db.prepare('DELETE FROM account_sessions WHERE user_id=?').run(u.id);if(tableExists('account_codes'))db.prepare('DELETE FROM account_codes WHERE email=?').run(u.email);db.exec('COMMIT');res.json({ok:true})}catch(e){db.exec('ROLLBACK');throw e}});
 app.post('/api/admin/clients/:id/restore',auth,(req,res)=>{const result=db.prepare('UPDATE users SET archived_at=NULL WHERE id=? AND archived_at IS NOT NULL').run(req.params.id);if(!result.changes)return res.status(404).json({error:'Пользователь не найден в архиве.'});res.json({ok:true})});
 app.delete('/api/admin/clients/:id',auth,(req,res)=>{const u=db.prepare('SELECT id,email FROM users WHERE id=?').get(req.params.id);if(!u)return res.status(404).json({error:'Пользователь не найден.'});db.exec('BEGIN IMMEDIATE');try{if(tableExists('billing_orders')&&db.prepare("SELECT 1 FROM billing_orders WHERE user_id=? AND status='pending' AND test_mode=0 LIMIT 1").get(u.id)){db.exec('ROLLBACK');return res.status(409).json({error:'Есть ожидающий платёж. Дождитесь его завершения перед удалением.'})}if(tableExists('yookassa_payments')&&db.prepare("SELECT 1 FROM yookassa_payments y JOIN billing_orders o ON o.id=y.order_id WHERE o.user_id=? AND o.status='paid' AND COALESCE(y.receipt_status,'')!='succeeded' LIMIT 1").get(u.id)){db.exec('ROLLBACK');return res.status(409).json({error:'Есть непроверенные чеки платежей. Сначала завершите их обработку.'})}if(tableExists('billing_receipt_jobs')){if(db.prepare("SELECT 1 FROM billing_receipt_jobs j JOIN billing_orders o ON o.id=j.order_id WHERE o.user_id=? AND j.status!='succeeded' LIMIT 1").get(u.id)){db.exec('ROLLBACK');return res.status(409).json({error:'Есть непроверенные чеки. Сначала завершите их обработку.'})}db.prepare('DELETE FROM billing_receipt_jobs WHERE order_id IN (SELECT id FROM billing_orders WHERE user_id=?)').run(u.id)}for(const name of ['billing_refunds','billing_plan_queue','billing_orders','billing_ledger','billing_wallets','account_assets','account_sessions'])if(tableExists(name))db.prepare(`DELETE FROM ${name} WHERE user_id=?`).run(u.id);if(tableExists('account_codes'))db.prepare('DELETE FROM account_codes WHERE email=?').run(u.email);if(tableExists('account_rate'))db.prepare('DELETE FROM account_rate WHERE key=?').run('send-email:'+hash(u.email));db.prepare('DELETE FROM users WHERE id=?').run(u.id);db.exec('COMMIT');res.json({ok:true})}catch(e){db.exec('ROLLBACK');throw e}});
 if(billing)app.post('/api/admin/clients/:id/billing',auth,(req,res)=>{if(!db.prepare('SELECT 1 FROM users WHERE id=?').get(req.params.id))return res.status(404).json({error:'Пользователь не найден.'});const body=req.body||{};if(body.plan===undefined&&body.resolveRefunds!==true)return res.status(400).json({error:'Укажите тариф.'});try{return res.json(billing.adjust(req.params.id,{plan:body.plan,resolveRefunds:body.resolveRefunds}))}catch(e){return res.status(400).json({error:e.message})}});
 if(paymentSettings){app.get('/api/admin/payment-settings',auth,(_req,res)=>{const settings=paymentSettings.get();res.json({shopId:settings?.shopId||'',mode:settings?.mode||'test',configured:!!settings,verified:!!settings?.verified})});app.put('/api/admin/payment-settings',auth,async(req,res)=>{try{
 const input=req.body||{},old=paymentSettings.get();
 if(old?.mode==='live'&&(old.shopId!==input.shopId||old.mode!==input.mode)&&tableExists('yookassa_payments')&&(db.prepare("SELECT 1 FROM yookassa_payments y JOIN billing_orders o ON o.id=y.order_id WHERE o.test_mode=0 LIMIT 1").get()||db.prepare("SELECT 1 FROM billing_orders WHERE test_mode=0 AND status='pending' LIMIT 1").get()))return res.status(409).json({error:'Нельзя менять магазин, пока у него есть платежи. Обратитесь в поддержку.'});
 if(input.mode==='live'){
  const secret=input.secret||(old?.shopId===input.shopId&&old?.mode===input.mode?old.secret:'');
  if(!/^live_[^\s:]{3,507}$/.test(secret))throw Error('Укажите секретный ключ рабочего магазина.');
  await verifyPaymentSettings({shopId:input.shopId,secret});
 }
 res.json(paymentSettings.save(input,true));
}catch(e){res.status(400).json({error:e.message})}})}
 return {auth,origin};
}
