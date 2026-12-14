import {createYooClient,createTestPaymentPayload,createSettlementReceipt,matchesYooPayment,parseYooAmount,safeConfirmationUrl,validYooId} from './yookassa.js';
import {billingRateLimit,CURRENT_TERMS_VERSION,PLANS} from './billing.js';

function merchantClient() {
 let cached;
 return settings=>{
  if(!cached||cached.shopId!==settings.shopId||cached.mode!==settings.mode||cached.secret!==settings.secret){
   cached={...settings,client:createYooClient(settings)};
  }
  return cached.client;
 };
}
function retryHeader(res,error) {
 if(error?.retryAfter>0)res.set('Retry-After',String(Math.ceil(error.retryAfter/1000)));
}

export function setupYooKassa(app,{db,billing,paymentSettings,accounts,enabled=process.env.BILLING_ENABLED==='1',clientFor=merchantClient()}) {
 db.exec(`CREATE TABLE IF NOT EXISTS yookassa_payments (order_id TEXT PRIMARY KEY REFERENCES billing_orders(id) ON DELETE CASCADE, payment_id TEXT NOT NULL UNIQUE, shop_id TEXT NOT NULL)`);
 db.exec(`CREATE TABLE IF NOT EXISTS yookassa_refund_sync (shop_id TEXT PRIMARY KEY, cursor TEXT, last_completed INTEGER, last_error INTEGER)`);
 if(!db.prepare('PRAGMA table_info(yookassa_payments)').all().some(column=>column.name==='receipt_status'))db.exec('ALTER TABLE yookassa_payments ADD COLUMN receipt_status TEXT');
 const settingsForPayment=()=>{const s=paymentSettings.get();return s?.verified===true&&['test','live'].includes(s.mode)&&typeof s.secret==='string'&&s.secret.startsWith(s.mode+'_')?s:null};
 const findOrder=id=>db.prepare('SELECT * FROM billing_orders WHERE id=?').get(id);
 const link=(order,paymentId,shopId)=>{
  const existing=db.prepare('SELECT * FROM yookassa_payments WHERE order_id=? OR payment_id=?').get(order.id,paymentId);
  if(existing){if(existing.order_id!==order.id||existing.payment_id!==paymentId||existing.shop_id!==shopId)throw Error('Payment conflict');return}
  db.prepare('INSERT INTO yookassa_payments(order_id,payment_id,shop_id) VALUES (?,?,?)').run(order.id,paymentId,shopId);
 };
 const fetchPayment=async(client,id)=>{
  if(!validYooId(id))throw Error('Invalid payment ID');
  const payment=await client('/payments/'+id);
  if(payment?.id!==id)throw Error('Payment mismatch');
  return payment;
 };
 const reconcile=(payment,settings)=>{
  const order=typeof payment?.metadata?.order_id==='string'?findOrder(payment.metadata.order_id):null;
  if(!order||Boolean(order.test_mode)!==(settings.mode==='test')||!matchesYooPayment(payment,order,settings.shopId))throw Error('Payment mismatch');
  link(order,payment.id,settings.shopId);
  if(['pending','succeeded','canceled'].includes(payment.receipt_registration))db.prepare('UPDATE yookassa_payments SET receipt_status=? WHERE order_id=?').run(payment.receipt_registration,order.id);
  if(payment.status==='succeeded'&&payment.paid===true)billing.complete(order.id,payment.id,{userId:order.user_id,amount:order.amount,testMode:settings.mode==='test'});
  else if(payment.status==='canceled'&&order.status==='pending')db.prepare("UPDATE billing_orders SET status='canceled' WHERE id=? AND status='pending'").run(order.id);
 };
 const reconcileRefund=(refund,settings,{requireDate=false}={})=>{
  if(refund?.status!=='succeeded'||!validYooId(refund.id)||!validYooId(refund.payment_id)||refund.amount?.currency!=='RUB')throw Error('Refund mismatch');
  const amount=parseYooAmount(refund.amount.value),saved=db.prepare('SELECT y.shop_id,o.test_mode FROM yookassa_payments y JOIN billing_orders o ON o.id=y.order_id WHERE y.payment_id=?').get(refund.payment_id);
  if(!saved||saved.shop_id!==settings.shopId||saved.test_mode!==(settings.mode==='test'?1:0)||amount===null||amount<=0)throw Error('Refund mismatch');
  const createdAt=typeof refund.created_at==='string'?Date.parse(refund.created_at):undefined;
  if((requireDate||refund.created_at!==undefined)&&!Number.isSafeInteger(createdAt))throw Error('Refund date missing');
  billing.refund(refund.payment_id,refund.id,amount,{createdAt});
 };
 const syncRefunds=async(client,settings)=>{
  const now=Date.now();db.prepare('INSERT OR IGNORE INTO yookassa_refund_sync(shop_id) VALUES (?)').run(settings.shopId);
  const state=db.prepare('SELECT * FROM yookassa_refund_sync WHERE shop_id=?').get(settings.shopId);
  if(!state.cursor&&state.last_completed&&now-state.last_completed<300000)return;
  let cursor=state.cursor;
  try{
   for(let page=0;page<5;page++){
    const params=new URLSearchParams({limit:'100'});if(cursor)params.set('cursor',cursor);
    const list=await client('/refunds?'+params.toString());
    if(list?.type!=='list'||!Array.isArray(list.items)||list.items.length>100||(list.next_cursor!=null&&(typeof list.next_cursor!=='string'||!list.next_cursor||list.next_cursor===cursor)))throw Error('Invalid refund list');
    for(const refund of list.items){
     if(refund?.status!=='succeeded')continue;
     const saved=validYooId(refund.payment_id)?db.prepare('SELECT y.shop_id,o.status FROM yookassa_payments y JOIN billing_orders o ON o.id=y.order_id WHERE y.payment_id=?').get(refund.payment_id):null;
     if(!saved||saved.shop_id!==settings.shopId)continue;
     if(saved.status==='pending')reconcile(await fetchPayment(client,refund.payment_id),settings);
     reconcileRefund(refund,settings,{requireDate:true});
    }
    cursor=list.next_cursor||null;
    if(cursor)db.prepare('UPDATE yookassa_refund_sync SET cursor=?,last_error=NULL WHERE shop_id=?').run(cursor,settings.shopId);
    else{db.prepare('UPDATE yookassa_refund_sync SET cursor=NULL,last_completed=?,last_error=NULL WHERE shop_id=?').run(Date.now(),settings.shopId);break}
   }
  }catch{db.prepare('UPDATE yookassa_refund_sync SET last_error=? WHERE shop_id=?').run(Date.now(),settings.shopId);console.error('YooKassa refund reconciliation failed')}
 };
 app.post('/api/billing/orders',accounts.requireSession,billingRateLimit(5,600000),async(req,res)=>{
  if(!enabled)return res.status(503).json({error:'Оплата пока недоступна.'});
  if(req.body?.termsVersion!==CURRENT_TERMS_VERSION)return res.status(409).json({error:'Условия тарифов обновились. Обновите страницу и выберите тариф ещё раз.'});
  if(typeof req.body.kind!=='string'||!Object.hasOwn(PLANS,req.body.kind))return res.status(400).json({error:'Неизвестный тариф.'});
  const settings=settingsForPayment();if(!settings)return res.status(503).json({error:'Оплата пока не настроена.'});
  let order,reused=false;
  try{
   const previous=db.prepare("SELECT * FROM billing_orders WHERE user_id=? AND kind=? AND test_mode=? AND status='pending' ORDER BY created DESC LIMIT 1").get(req.user.id,req.body?.kind,settings.mode==='test'?1:0);
   if(previous){
    reused=true;
    if(Date.now()-previous.created>=23*60*60*1000)return res.status(409).json({error:'Предыдущий платёж ещё проверяется. Обратитесь в поддержку.'});
    order={id:previous.id,userId:previous.user_id,kind:previous.kind,amount:previous.amount,testMode:!!previous.test_mode,receiptMode:previous.receipt_mode};
   }else order=billing.order(req.user.id,req.body?.kind,req.body?.amount,settings.mode==='test');
  }catch{return res.status(503).json({error:'Не удалось создать платёж. Попробуйте ещё раз.'})}
  try{
   const payment=await clientFor(settings)('/payments',{method:'POST',body:createTestPaymentPayload(order,req.user.email),idempotenceKey:order.id});
   const stored=findOrder(order.id);
   if(!matchesYooPayment(payment,stored,settings.shopId)||Boolean(stored.test_mode)!==(settings.mode==='test'))throw Error('Invalid payment');
   if(payment.status==='succeeded'&&payment.paid===true){
    reconcile(payment,settings);
    return res.json({orderId:order.id,status:settings.mode==='test'?'test_paid':'paid',testMode:settings.mode==='test'});
   }
   if(payment.status==='canceled'){
    reconcile(payment,settings);
    return res.status(409).json({error:'Платёж отменён. Попробуйте ещё раз.'});
   }
   if(payment.status!=='pending'||payment.confirmation?.type!=='redirect'||!safeConfirmationUrl(payment.confirmation?.confirmation_url))throw Error('Invalid payment');
   link(stored,payment.id,settings.shopId);res.json({orderId:order.id,confirmationUrl:payment.confirmation.confirmation_url,testMode:settings.mode==='test'});
  }catch(error){
   // A previous attempt may already have reached the provider. Keep its
   // original order/key until we have an authoritative result.
   if(error.status===400&&!reused&&!error.uncertain)db.prepare("UPDATE billing_orders SET status='canceled' WHERE id=? AND status='pending' AND NOT EXISTS (SELECT 1 FROM yookassa_payments WHERE order_id=?)").run(order.id,order.id);
   retryHeader(res,error);
   return res.status(503).json({error:'Не удалось создать платёж. Попробуйте ещё раз.'});
  }
 });
 app.get('/api/billing/orders/:id',accounts.requireSession,billingRateLimit(60,60000),async(req,res)=>{
  const order=billing.getOrder(req.params.id,req.user.id);if(!order)return res.sendStatus(404);
  if(order.status==='pending'){
   const saved=db.prepare('SELECT * FROM yookassa_payments WHERE order_id=?').get(order.id),settings=settingsForPayment();
   if(saved&&settings&&saved.shop_id===settings.shopId)try{reconcile(await fetchPayment(clientFor(settings),saved.payment_id),settings)}catch(error){
    // Do not turn an exhausted upstream retry into a "pending" response
    // that starts another round of polling in the browser.
    if(findOrder(order.id)?.status==='pending'){
     retryHeader(res,error);
     return res.status(503).json({error:'Не удалось проверить платёж. Повторите проверку позже.'});
    }
   }
  }
  res.json(billing.getOrder(req.params.id,req.user.id));
 });
 let webhookRequests=0;
 app.post('/api/yookassa/webhook',async(req,res)=>{
  const event=req.body?.event,id=req.body?.object?.id;
  if(req.body?.type!=='notification'||!['payment.succeeded','payment.canceled','refund.succeeded'].includes(event)||!validYooId(id))return res.sendStatus(400);
  if(webhookRequests>=16)return res.status(503).set('Retry-After','5').end();
  const settings=settingsForPayment();if(!settings)return res.sendStatus(503);
  webhookRequests++;
  try{
   const client=clientFor(settings);
   if(event.startsWith('payment.')){
    const payment=await fetchPayment(client,id);
    if(event==='payment.'+payment.status)reconcile(payment,settings);
   }
   else{
    const refund=await client('/refunds/'+id);
    if(refund.id!==id)throw Error('Refund mismatch');
    reconcileRefund(refund,settings);
   }
   res.sendStatus(200);
  }catch(error){retryHeader(res,error);res.sendStatus(503)}
  finally{webhookRequests--}
 });
 let processing=false;
 const processPending=async()=>{
  if(processing||!enabled)return;
  const settings=settingsForPayment();if(!settings)return;
  processing=true;
  try{
   const client=clientFor(settings);
   const pending=db.prepare("SELECT y.payment_id FROM yookassa_payments y JOIN billing_orders o ON o.id=y.order_id WHERE o.status='pending' AND o.test_mode=? AND y.shop_id=? LIMIT 30").all(settings.mode==='test'?1:0,settings.shopId);
   for(const row of pending){
    try{reconcile(await fetchPayment(client,row.payment_id),settings)}
    catch{console.error('YooKassa payment reconciliation failed')}
   }
   if(settings.mode!=='live')return;
   await syncRefunds(client,settings);
   for(const row of db.prepare('SELECT DISTINCT user_id FROM billing_plan_queue').all()){
    try{billing.state(row.user_id)}catch{console.error('Plan activation failed')}
   }
   const receipts=db.prepare("SELECT y.payment_id FROM yookassa_payments y JOIN billing_orders o ON o.id=y.order_id WHERE o.status='paid' AND y.shop_id=? AND (y.receipt_status IS NULL OR y.receipt_status='pending') ORDER BY o.created DESC LIMIT 30").all(settings.shopId);
   for(const row of receipts){
    try{reconcile(await fetchPayment(client,row.payment_id),settings)}
    catch{console.error('YooKassa receipt status failed')}
   }
   const jobs=db.prepare("SELECT j.*,o.amount,o.kind,o.user_id,o.transaction_id,u.email,y.shop_id FROM billing_receipt_jobs j JOIN billing_orders o ON o.id=j.order_id JOIN users u ON u.id=o.user_id JOIN yookassa_payments y ON y.order_id=o.id WHERE j.status IN ('pending','submitted') AND y.shop_id=? AND (j.last_attempt IS NULL OR j.last_attempt<?) ORDER BY j.created LIMIT 30").all(settings.shopId,Date.now()-300000);
   for(const job of jobs){
    try{
     if(job.first_attempt&&!job.receipt_id&&Date.now()-job.first_attempt>=23*60*60*1000){
      db.prepare("UPDATE billing_receipt_jobs SET status='manual' WHERE order_id=?").run(job.order_id);
      console.error('YooKassa receipt requires manual verification');
      continue;
     }
     if(job.receipt_id&&Date.now()-job.first_attempt>=3*86400000){
      db.prepare("UPDATE billing_receipt_jobs SET status='manual' WHERE order_id=?").run(job.order_id);
      console.error('YooKassa receipt registration timed out');
      continue;
     }
     const attempted=Date.now();
     db.prepare('UPDATE billing_receipt_jobs SET first_attempt=COALESCE(first_attempt,?),last_attempt=? WHERE order_id=?').run(attempted,attempted,job.order_id);
     const receipt=job.receipt_id
      ?await client('/receipts/'+encodeURIComponent(job.receipt_id))
      :await client('/receipts',{method:'POST',idempotenceKey:'settlement-'+job.order_id,body:createSettlementReceipt({id:job.order_id,userId:job.user_id,kind:job.kind,amount:job.amount},job.email,job.transaction_id)});
     if(!receipt||typeof receipt.id!=='string'||receipt.payment_id!==job.transaction_id||!['pending','succeeded','canceled'].includes(receipt.status))throw Error('Invalid receipt');
     const status=receipt.status==='succeeded'?'succeeded':receipt.status==='canceled'?'manual':'submitted';
     db.prepare('UPDATE billing_receipt_jobs SET receipt_id=?,status=? WHERE order_id=?').run(receipt.id,status,job.order_id);
     if(status==='manual')console.error('YooKassa receipt rejected');
    }catch{console.error('YooKassa receipt processing failed')}
   }
  }finally{processing=false}
 };
 const run=()=>processPending().catch(()=>console.error('YooKassa background processing failed'));
 const startup=setTimeout(run,1000),timer=setInterval(run,60000);
 startup.unref();timer.unref();
 return {processPending,close:()=>{clearTimeout(startup);clearInterval(timer)}};
}
