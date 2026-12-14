// Run only in staging, with the ops directory mounted read-only under /app/ops.
import assert from 'node:assert/strict';
import {request} from 'node:http';
import {randomUUID} from 'node:crypto';
import {officeSample} from './smokeWorkers.mjs';
assert.equal(process.env.BILLING_ENABLED,'0');
assert.ok(!process.env.ADMIN_CREDENTIAL && !process.env.SMTP_HOST);
assert.equal(process.env.APP_LISTEN_HOST,'kontorka-backend');
const host='xn--80ataleboo.xn--p1ai';
const send=(path,method='GET',body,type='application/json')=>new Promise((resolve,reject)=>{
  const headers={host,origin:'https://'+host,'user-agent':'Mozilla/5.0 (Android 15) Chrome/133.0.0.0 Mobile Safari/537.36'};
  if(body)Object.assign(headers,{'content-length':body.length,'content-type':type});
  const req=request({host:'kontorka-edge',port:3080,path,method,headers,signal:AbortSignal.timeout(60000)},res=>{
    const chunks=[];
    res.on('data',c=>chunks.push(c));
    res.on('error',reject);
    res.on('end',()=>resolve({code:res.statusCode,headers:res.headers,bytes:Buffer.concat(chunks)}));
  });
  req.on('error',reject);req.end(body);
});
for(const p of ['/','/admin','/policy','/offer','/robots.txt','/sitemap.xml','/api/account/session','/api/billing/status','/api/health']){
  const result=await send(p);
  assert.equal(result.code,200,p);
  assert.ok(result.headers['content-security-policy']);
  assert.ok(result.headers['x-request-id']);
}
assert.equal((await send('/api/admin/security')).code,401);
assert.equal((await send('/api/admin/security/telegram','PUT',Buffer.from('{}'))).code,401);
const consent=Buffer.from(JSON.stringify({id:randomUUID(),action:'grant',revision:'2026-12-14-analytics-v2'}));
assert.equal((await send('/api/privacy/analytics-consent','POST',consent)).code,200);
assert.equal((await send('/api/yookassa/webhook','POST',Buffer.from('{}'))).code,400);
console.log('Public pages, status, admin access control, consent and webhook dispatch OK');
for(const ext of ['docx','xlsx']){
  const form=new FormData();
  form.set('file',new Blob([officeSample(ext)]),'example.'+ext);
  const post=new Request('http://kontorka-edge:3080/api/convert',{method:'POST',body:form});
  const pdf=await send('/api/convert','POST',Buffer.from(await post.arrayBuffer()),post.headers.get('content-type'));
  assert.equal(pdf.code,200);
  assert.equal(pdf.bytes.subarray(0,5).toString(),'%PDF-');
  assert.equal(pdf.headers['cache-control'],'no-store');
  console.log(ext+' through edge to PDF OK');
}
