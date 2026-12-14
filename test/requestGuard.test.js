import {test} from 'node:test';
import assert from 'node:assert/strict';
import {IncomingMessage,ServerResponse} from 'node:http';
import express from 'express';
import {crowdSecInspector,requestGuard} from '../server/requestGuard.js';

const host='kontorka.example';
const origin='https://'+host;
const hook='/api/yookassa/webhook';
const same={origin,'sec-fetch-site':'same-origin'};
const json={...same,'content-type':'application/json; charset=utf-8'};
const multipart={...same,'content-type':'multipart/form-data; boundary=example'};
const png={...same,'content-type':'image/png'};
const MiB=1024*1024;

// In-memory Express request/response pairs. No sockets, real AppSec or provider calls.
function fixture({inspect=null,production=true,mode='enforce'}={}) {
 const app=express();
 const events=[];
 let time=0;
 app.set('trust proxy',false);
 app.enable('case sensitive routing');
 app.use(requestGuard({inspect,mode,production,now:()=>time,log:event=>events.push(event)}));
 app.use((req,res)=>res.status(204).end());
 function send(path,method='GET',headers={},body='',remoteAddress='192.0.2.1') {
  return new Promise((resolve,reject)=>{
   const req=new IncomingMessage({remoteAddress});
   const content=Buffer.from(body);
   Object.assign(req,{method,url:path,httpVersion:'1.1',headers:{
    host,...(content.length?{'content-length':String(content.length)}:{}),...headers,
   }});
   req.push(content);
   req.push(null);
   const res=new ServerResponse(req);
   res.end=chunk=>{
    res.emit('finish');
    resolve({status:res.statusCode,headers:res.getHeaders(),body:String(chunk||'')});
    return res;
   };
   app.handle(req,res,reject);
  });
 }
 return {send,events,advance:ms=>{time+=ms}};
}

test('selective mode monitors public browsing and notifications, keeping route protections and admin blocks',async()=>{
 const {send,events}=fixture({inspect:async()=>'block',mode:'selective'});
 assert.equal((await send('/')).status,204);
 assert.equal((await send(hook,'POST',{'content-type':'application/json'},'{}')).status,204);
 assert.equal((await send(hook,'POST',{'content-type':'text/plain'},'{}')).status,415);
 assert.equal((await send('/admin')).status,403);
 assert.equal((await send('/api/account/session')).status,403);
 assert.equal((await send('/crowdsec-test-NtktlJHV4TfBSK3wvlhiOBnl')).status,403);
 assert.equal(events.filter(x=>x.rule==='appsec_observed').length,2);
 assert.equal((await send('/api/account/session','GET',{},'body')).status,400);
});

test('guard accepts the frontend request formats, including bodyless logout and deletion',async()=>{
 const {send,events}=fixture({inspect:async()=>'allow'});
 const requests=[
  ['/'],['/admin'],['/sitemap.xml','HEAD'],['/assets/editor.js'],['/fonts/manrope-variable.ttf'],
  ['/api/account/session'],['/api/admin/clients?q=filter&page=1'],['/api/billing/orders/order-1'],
  ['/api/admin/login','POST',json,'{}'],['/api/admin/verify','POST',json,'{}'],
  ['/api/admin/logout','POST',same],['/api/admin/backups/settings','PUT',json,'{}'],
  ['/api/admin/clients/client-1','DELETE',same],['/api/account/assets/asset-1','DELETE',json],
  ['/api/account/assets/asset-1','PUT',json,'x'.repeat(40*1024)],
  ['/api/feedback','POST',json,'{}'],['/api/privacy/analytics-consent','POST',json,'{}'],
  ['/api/billing/orders','POST',json,'{}'],['/api/billing/export','POST',multipart,'example'],
  ['/api/convert','POST',multipart,'example'],['/api/signature/enhance','POST',png,'example'],
 ];
 const ids=new Set();
 for(const request of requests){
  const res=await send(...request);
  assert.equal(res.status,204,request[0]);
  assert.match(res.headers['x-request-id'],/^[0-9a-f-]{36}$/);
  if(request[0].startsWith('/api/'))assert.match(res.headers['x-robots-tag'],/noindex/);
  ids.add(res.headers['x-request-id']);
 }
 assert.equal(ids.size,requests.length);
 assert.deepEqual(events,[]);
});

test('guard isolates WAF metadata from form fields, headers, query strings and logs',async()=>{
 const calls=[];
 const inspect=crowdSecInspector('  synthetic-waf-key  ',async(url,options)=>{
  calls.push({url,options});
  return new Response(null,{status:calls.length===1?403:200});
 });
 const {send,events}=fixture({inspect});
 const secrets={
  authorization:'Bearer private-authorization',cookie:'session=private-cookie',
  referer:origin+'/?code=private-referrer','x-request-id':'private-request-id',
  'x-forwarded-for':'203.0.113.99','x-real-ip':'203.0.113.99',
 };
 const response=await send('/api/admin/verify?token=private-query','POST',
  {...json,...secrets},JSON.stringify({token:'private-token',password:'private-password'}));
 assert.equal(response.status,403);
 assert.equal(JSON.parse(response.body).requestId,response.headers['x-request-id']);
 assert.equal(events[0].rule,'appsec');
 assert.equal(events[0].requestId,response.headers['x-request-id']);
 assert.equal((await send('/api/billing/export','POST',{...multipart,...secrets},'private-document')).status,204);
 assert.equal(calls.length,2);
 for(const {url,options} of calls){
  assert.equal(url,'http://kontorka-appsec:7422/');
  assert.equal(options.redirect,'error');
  assert.equal(options.body,undefined);
  assert.equal(options.headers['X-CrowdSec-Appsec-Api-Key'],'synthetic-waf-key');
  assert.equal(options.headers['X-CrowdSec-Appsec-Ip'],'192.0.2.1');
  assert.equal(options.headers['X-CrowdSec-Appsec-Verb'],'POST');
 }
 assert.equal(calls[0].options.headers['X-CrowdSec-Appsec-Uri'],'/api/admin/verify');
 assert.doesNotMatch(JSON.stringify({calls,events,response}),/private-|203\.0\.113\.99/);
 assert.doesNotMatch(JSON.stringify({events,response}),/synthetic-waf-key/);
});

test('inspector outage keeps reads and payment notifications available, protects writes and admin',async()=>{
 let count=0;
 const inspect=crowdSecInspector('synthetic-waf-key',async()=>{
  if(++count%2===1)throw Error('private-detail');
  return new Response('private-detail',{status:503});
 });
 const {send,events,advance}=fixture({inspect});
 assert.equal((await send('/api/health')).status,204);
 assert.equal(count,0);
 assert.equal((await send('/')).status,204);
 assert.equal((await send('/api/account/session')).status,204);
 assert.equal((await send(hook,'POST',{'content-type':'application/json'},'{}')).status,204);
 for(const request of [['/admin'],['/api/admin/stats'],['/api/admin/login','POST',json,'{}'],['/api/billing/orders','POST',json,'{}']]){
  const res=await send(...request);
  assert.equal(res.status,503);
  assert.equal(res.headers['retry-after'],'5');
  assert.doesNotMatch(res.body,/private-detail|synthetic-waf-key/);
 }
 assert.equal(events.length,1);
 assert.equal(events[0].rule,'appsec_unavailable');
 advance(30000);
 await send('/');
 assert.equal(events.length,2);
 assert.doesNotMatch(JSON.stringify(events),/private-detail|synthetic-waf-key/);
});

test('production requires same-origin writes for sessions and login, with a narrow exception for the webhook',async()=>{
 const {send,events}=fixture();
 for(const headers of [
  {origin:'https://other.example'}, {origin:'http://'+host}, {origin:'null'},
  {origin,'sec-fetch-site':'cross-site'}, {origin,'sec-fetch-site':'same-site'}, {},
 ])assert.equal((await send('/api/account/code','POST',headers)).status,403);
 assert.equal((await send('/api/account/logout','POST',{cookie:'session=test'})).status,403);
 assert.equal((await send('/api/admin/logout','POST')).status,403);
 assert.equal((await send('/api/billing/orders','POST')).status,403);
 assert.ok(events.every(e=>e.rule==='origin'));
 const provider={'content-type':'application/json'};
 assert.equal((await send(hook,'POST',provider,'{}')).status,204);
 assert.equal((await send(hook,'GET')).status,405);
 assert.equal((await send(hook,'PUT',provider,'{}')).status,405);
 assert.equal((await send(hook,'POST',{'content-type':'text/plain'},'{}')).status,415);
 assert.equal((await send(hook,'POST',{...provider,'content-length':String(128*1024+1)})).status,413);
 assert.equal((await fixture({inspect:async()=>'block'}).send(hook,'POST',provider,'{}')).status,403);
});

test('guard rejects ambiguous paths, unsupported methods and wrong body formats before inspection',async()=>{
 let inspections=0;
 const {send}=fixture({inspect:async()=>{inspections++;return 'allow'}});
 assert.equal((await send('/api/account/session','PATCH')).status,405);
 assert.equal((await send('/api//account/session')).status,400);
 assert.equal((await send('/api/account/session/')).status,400);
 assert.equal((await send('/api/account/session?x='+'x'.repeat(4096))).status,414);
 assert.equal((await send('/archive.kdb')).status,403);
 assert.equal((await send('/api/convert','POST',json,'{}')).status,415);
 assert.equal((await send('/api/signature/enhance','POST',multipart,'example')).status,415);
 assert.equal((await send('/api/admin/login','POST',{...json,'content-encoding':'gzip'},'{}')).status,415);
 assert.equal(inspections,0);
});

test('per-route size guards include form overhead and permit the stated limits',async()=>{
 const {send}=fixture();
 for(const [path,method,headers,limit] of [
  ['/api/feedback','POST',json,32*1024],
  ['/api/account/assets/asset-1','PUT',json,2*MiB],
  ['/api/signature/enhance','POST',png,2*MiB],
  ['/api/convert','POST',multipart,51*MiB],
  ['/api/billing/export','POST',multipart,59*MiB],
 ]){
  assert.equal((await send(path,method,{...headers,'content-length':String(limit)})).status,204,path);
  assert.equal((await send(path,method,{...headers,'content-length':String(limit+1)})).status,413,path);
 }
});

test('untrusted forwarding headers do not affect rate limits, counters expire and webhook quota is independent',async()=>{
 const {send,advance}=fixture();
 const login=n=>send('/api/admin/login','POST',{...json,'x-forwarded-for':'203.0.113.'+n},'{}');
 for(let i=1;i<=10;i++)assert.equal((await login(i)).status,204);
 const limited=await login(11);
 assert.equal(limited.status,429);
 assert.equal(limited.headers['retry-after'],'60');
 assert.equal((await send('/api/admin/login','POST',json,'{}','192.0.2.2')).status,204);
 advance(60000);
 assert.equal((await login(12)).status,204);
 for(let i=1;i<120;i++)assert.equal((await send('/api/account/session')).status,204);
 assert.equal((await send('/api/account/session')).status,429);
 assert.equal((await send(hook,'POST',{'content-type':'application/json'},'{}')).status,204);
 assert.equal((await send('/api/health')).status,204);
});
