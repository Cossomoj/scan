import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer,request} from 'node:http';
import {once} from 'node:events';
import express from 'express';
import {mkdtempSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {gateway} from '../server/gateway.js';
import {clientIP,limits,policy,routeFor} from '../server/edgePolicy.js';
import {blocking,inspectedUri,inspector} from '../server/edgeCrs.js';
import {securityRoutes} from '../server/adminSecurity.js';

const ip='192.0.2.19';
const proxy='127.0.0.1';
const domain='kontorka.example';
async function listen(t,server){
  server.listen(0,proxy);
  await once(server,'listening');
  t.after(()=>server.close());
  return server.address().port;
}
function send(port,path,{method='GET',headers={},body}={}){
  return new Promise((resolve,reject)=>{
    const req=request({host:proxy,port,path,method,headers:{host:domain,'x-forwarded-for':ip,...headers}},res=>{
      const data=[];
      res.on('data',part=>data.push(part));
      res.once('end',()=>resolve({status:res.statusCode,headers:res.headers,text:Buffer.concat(data).toString()}));
      res.on('error',reject);
    });
    req.on('error',reject);req.end(body);
  });
}
test('only the configured peer can supply the last forwarded address',()=>{
  assert.equal(clientIP(ip,proxy,proxy),ip);
  assert.equal(clientIP(proxy,'198.51.100.1, '+ip,proxy),ip);
  assert.equal(clientIP(proxy,'::ffff:'+ip,proxy),ip);
  assert.equal(clientIP(proxy,'invalid',proxy),'');
});
test('route budgets are independent and recover over time, including shared IPv6 clients',()=>{
  const mapping=[
    ['/catalog','catalog'],['/api/account/assets','catalog'],['/api/admin/clients','search','q=a'],
    ['/search','search'],['/api/account/code','auth'],['/api/admin/login','auth'],
    ['/cart','cart'],['/api/billing/orders','cart'],['/api/billing/orders/1','api'],
    ['/api/signature/enhance','files'],['/api/health','health'],['/api/yookassa/webhook','hook']
  ];
  for (const [path,route,query=''] of mapping)assert.equal(routeFor(path,query,route==='health'?'GET':'POST'),route);
  let t=0; const guard=policy({now:()=>t});
  for(const name of ['auth','api','cart','search','catalog']) {
    const [perMin,burst]=limits[name];
    for(let i=0;i<burst;i++)assert.equal(guard.check('2001:db8::1','/',name),null);
    const block=guard.check('2001:db8::2','/',name);
    assert.equal(block.status,429);assert.equal(block.retry,Math.ceil(60/perMin));
  }
  t=60000;assert.equal(guard.check('2001:db8::2','/','auth'),null);
});
test('only distinct misses count, with bounded bans and exemptions for status and provider',()=>{
  let t=1000;const guard=policy({now:()=>t});
  for(let n=0;n<40;n++)assert.equal(guard.strike(ip,'/gone','page'),false);
  for(let n=0;n<14;n++)assert.equal(guard.strike(ip,'/missing-'+n,'page'),false);
  assert.equal(guard.strike(ip,'/last','page'),true);
  assert.equal(guard.check(ip,'/','page').retry,600);
  for(const route of ['health','hook'])assert.equal(guard.check(ip,'/',route),null);
  assert.equal(guard.check('192.0.2.21','/','page'),null);
  t+=600000;assert.equal(guard.check(ip,'/','page'),null);
  for(let n=1;n<=5;n++)assert.equal(guard.check(ip,'/.placeholder'+n,'page').rule,n===5?'scan_ban':'private_path');
});
test('gateway rejects before application, preserves the original body and never retries a write',async t=>{
  const received=[],reviews=[],events=[];
  const port=await listen(t,createServer(async(req,res)=>{
    const raw=[];for await(const chunk of req)raw.push(chunk);
    received.push({body:Buffer.concat(raw).toString(),headers:req.headers});
    res.setHeader('Set-Cookie',['a=1','b=2']);
    res.writeHead(200).end('ok');
  }));
  let decision='allow';
  const edge=gateway({domain,proxy,target:proxy,port,mode:'api',inspect:async data=>{
    reviews.push(data);return decision;
  },log:e=>events.push(e)});
  const front=await listen(t,edge);
  const admin={method:'POST',headers:{'content-type':'application/json','cookie':'private-cookie'},body:'{"password":"private-field"}'};
  const r=await send(front,'/api/admin/login',admin);
  assert.equal(r.status,200);
  assert.deepEqual(r.headers['set-cookie'],['a=1','b=2']);
  assert.equal(received[0].body,admin.body);
  assert.equal(received[0].headers['x-forwarded-for'],ip);
  assert.equal(reviews[0].body,undefined);
  const order='{"termsVersion":2, "kind":"day","extra":"private-field"}';
  assert.equal((await send(front,'/api/billing/orders',{...admin,body:order})).status,200);
  assert.deepEqual(JSON.parse(reviews.at(-1).body),{termsVersion:2,kind:'day'});
  assert.equal(received.at(-1).body,order);
  decision='block';
  assert.equal((await send(front,'/api/billing/status')).status,403);
  assert.equal(received.length,2);
  assert.equal((await send(front,'/api/account/assets/1',{method:'DELETE'})).status,200);
  assert.equal((await send(front,'/api/yookassa/webhook',admin)).status,200);
  assert.equal((await send(front,'/api/health')).status,200);
  assert.equal(received.length,5);
  for(let i=0;i<limits.cart[1]-1;i++)await send(front,'/cart');
  const limited=await send(front,'/cart');
  assert.equal(limited.status,429);assert.ok(+limited.headers['retry-after']>0);
  assert.equal(received.length,5+limits.cart[1]-1);
  edge.close();await once(edge,'close');
  assert.ok(events.some(e=>e.rule==='crs_block'));
  assert.ok(!JSON.stringify(events).includes('private'));
});
test('CRS checks a projection and keeps sensitive routes out of blocking',async t=>{
  let seen;
  const port=await listen(t,createServer((req,res)=>{seen=req.headers;res.writeHead(403).end()}));
  const check=inspector('test-key',{host:proxy,port});
  const result=await check({ip,method:'GET',path:'/api/billing/orders/private-id',query:'token=private-token&page=2',
    headers:{host:domain,cookie:'private-cookie',authorization:'private-auth','x-forwarded-for':'private-ip'}});
  assert.equal(result,'block');
  assert.equal(seen['x-crowdsec-appsec-uri'],'/api/billing/orders/id?page=2');
  assert.doesNotMatch(JSON.stringify(seen),/private/);
  assert.equal(inspectedUri('/api/admin/clients','q=private&page=2'),'/api/admin/clients?page=2');
  for(const mode of ['observe','api','read','enforce']){
    assert.equal(blocking(mode,'/api/account/assets/1','PUT','api'),false);
    assert.equal(blocking(mode,'/api/admin/login','POST','auth'),false);
    assert.equal(blocking(mode,'/api/billing/status','GET','api'),mode!=='observe');
    assert.equal(blocking(mode,'/api/billing/orders','POST','cart'),mode==='enforce');
  }
});
test('admin security requires authentication and exposes neither chat nor token',async t=>{
  const root=mkdtempSync(join(tmpdir(),'kontorka-alerts-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const alerts=join(root,'alerts'),summary=join(root,'summary.json');
  mkdirSync(alerts);
  const fake='123456:'+ 'test'.repeat(7),chat_id='9988776655';
  const app=express();app.use(express.json());
  const auth=(req,res,next)=>req.headers.cookie==='mock-session'?next():res.sendStatus(401);
  securityRoutes(app,{auth,alerts,summary,mode:'api'});
  const port=await listen(t,createServer(app)),path='/api/admin/security';
  const headers={'content-type':'application/json',cookie:'mock-session'};
  assert.equal((await send(port,path)).status,401);
  assert.equal((await send(port,path+'/telegram',{method:'PUT'})).status,401);
  assert.equal((await send(port,path+'/telegram',{method:'PUT',headers,body:'{}'})).status,400);
  const body=JSON.stringify({token:fake,chat_id});
  const save=await send(port,path+'/telegram',{method:'PUT',headers,body});
  assert.equal(save.status,202);
  assert.equal(readFileSync(join(alerts,'telegram.json'),'utf8'),body);
  writeFileSync(summary,JSON.stringify({version:1,updatedAt:Date.now()+1,alerts:[],telegram:'ready',token:fake,chat_id}));
  const view=await send(port,path,{headers});
  assert.equal(JSON.parse(view.text).telegram,'ready');
  assert.ok(![view.text,save.text].some(v=>v.includes(fake)||v.includes(chat_id)));
  assert.equal((await send(port,path+'/telegram',{method:'DELETE',headers})).status,200);
});
