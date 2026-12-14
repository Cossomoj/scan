// Run via stdin in the isolated Compose project. Never call an external URL.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {PDFDocument} from 'pdf-lib';
import {validateServerPdf} from './server/exportDocument.js';
assert.equal(process.env.BILLING_ENABLED,'0');
assert.ok(!process.env.ADMIN_CREDENTIAL && !process.env.SMTP_HOST);
assert.equal(process.env.APP_LISTEN_HOST,'kontorka-ingress');
const host='kontorka-ingress:3000';
const headers={origin:'https://'+host,'content-type':'application/json'};
const request=(path,options={})=>fetch('http://'+host+path,{redirect:'error',signal:AbortSignal.timeout(6000),...options});
const post=(path,data)=>request(path,{headers,method:'POST',body:JSON.stringify(data)});
assert.equal((await request('/api/health')).status,200);
assert.equal((await request('/')).status,200);
const consent={id:randomUUID(),action:'grant',revision:'2026-12-14-analytics-v2'};
const address='/api/privacy/analytics-consent';
const hook=()=>post('/api/yookassa/webhook',{type:'notification',event:'payment.succeeded',object:{id:randomUUID()}});
if(process.env.STAGING_FAILURE==='appsec'){
  assert.equal((await request('/admin')).status,503);
  assert.equal((await post(address,consent)).status,503);
  assert.equal((await post('/api/yookassa/webhook',{})).status,400);
  const doc=await PDFDocument.create();
  doc.addPage([200,200]);
  await assert.rejects(validateServerPdf(await doc.save()));
  assert.equal((await request('/api/account/session')).status,200);
  console.log('Offline inspection: public and webhook routing OK, admin and writes paused');
}else{
  const path='/crowdsec-test-NtktlJHV4TfBSK3wvlhiOBnl';
  const block=await request(path+'?marker=private-qa-marker',{headers:{cookie:'sample=private-qa-marker'}});
  assert.equal(block.status,403);
  assert.ok(block.headers.get('x-request-id'));
  const times=[];
  for(const endpoint of ['/','/admin','/policy','/api/account/session','/api/billing/status','/sitemap.xml','/robots.txt','/offer','/account-consent','/analytics-consent']){
    const t=performance.now();
    const response=await request(endpoint);
    assert.equal(response.status,200,endpoint);
    await response.arrayBuffer();
    times.push(performance.now()-t);
  }
  console.log('Control blocked, 10 normal reads OK, p95 ms',Math.ceil(times.sort((a,b)=>a-b).at(-1)));
  assert.equal((await hook()).status,503); // correct handler, no merchant credentials on staging
  assert.equal((await post('/api/yookassa/webhook',{})).status,400);
  for(let i=0;i<12;i++) assert.equal((await post(address,consent)).status,200);
  const throttled=await post(address,consent);
  assert.equal(throttled.status,429);
  assert.ok(Number(throttled.headers.get('retry-after'))>0);
  assert.equal((await request('/api/account/session')).status,200);
  const doc=await PDFDocument.create();
  doc.addPage([200,200]);
  const pdf=await doc.save();
  const results=await Promise.allSettled([validateServerPdf(pdf),validateServerPdf(pdf)]);
  assert.ok(results.some(r=>r.value===1));
  assert.ok(results.some(r=>r.reason?.code==='PDF_WORKER_BUSY'));
  assert.equal(await validateServerPdf(pdf),1);
  console.log('Webhook routing, rate controls, parallel jobs and recovery OK');
}
