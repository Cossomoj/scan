import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer,request} from 'node:http';
import {once} from 'node:events';
import express from 'express';
import {mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {gateway} from '../server/gateway.js';
import {geoFilter} from '../server/geoFilter.js';
import {readPolicy,saveJson} from '../server/geoPolicy.js';
import {securityRoutes} from '../server/adminSecurity.js';

const proxy='127.0.0.1',domain='kontorka.example';
const cn='192.0.2.1',ua='2001:db8::2',ru='192.0.2.3',unknown='192.0.2.4';
function fixture(t,missing=false){
  const dir=mkdtempSync(join(tmpdir(),'kontorka-geo-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'country.bin'),events=[];
  let time=Date.now();
  const now=()=>time;
  const load=p=>{
    if(readFileSync(p,'utf8')!=='ok')throw Error('damaged');
    return {month:'2026-12',v4:2,v6:1,lookup:ip=>({[cn]:'CN',[ua]:'UA',[ru]:'RU'})[ip]||'ZZ'};
  };
  if(!missing)writeFileSync(path,'ok');
  const geo=geoFilter({path,dir,statusDir:dir,load,now,log:e=>events.push(e)});
  t.after(()=>geo.close());
  return {dir,path,geo,events,now,advance:ms=>{time+=ms;geo.refresh()}};
}
async function listen(t,server){
  server.listen(0,proxy);
  await once(server,'listening');
  t.after(()=>server.close());
  return server.address().port;
}
function send(port,ip,path,method='GET',data,headers={}){
  return new Promise((resolve,reject)=>{
    const req=request({host:proxy,port,path,method,headers:{host:domain,'x-forwarded-for':ip,
      'content-type':'application/json',...headers}},res=>{
      let text='';
      res.setEncoding('utf8').on('data',part=>text+=part).on('error',reject);
      res.once('end',()=>resolve({status:res.statusCode,text,headers:res.headers}));
    });
    req.on('error',reject);req.end(data&&JSON.stringify(data));
  });
}
test('regional filtering runs before upstream and counts only aggregate country traffic',async t=>{
  const {geo,events}=fixture(t),received=[];
  const port=await listen(t,createServer((req,res)=>{
    received.push([req.method,req.url,req.headers['x-kontorka-country']]);
    res.end('ok');
  }));
  const edge=gateway({domain,proxy,target:proxy,port,geo,inspect:async()=>'allow',log:e=>events.push(e)});
  const front=await listen(t,edge);
  const spoof={'x-kontorka-country':'RU',accept:'text/html'};
  const a=await send(front,cn,'/admin','GET',null,spoof);
  assert.equal(a.status,403);
  assert.match(a.text,/DB-IP/);
  assert.equal(a.headers['cache-control'],'no-store');
  assert.equal((await send(front,ua,'/api/admin/security')).status,403);
  assert.equal((await send(front,cn,'/api/yookassa/webhook')).status,403);
  assert.equal((await send(front,ua,'/api/health','POST')).status,403);
  assert.equal(received.length,0);
  assert.equal((await send(front,cn,'/api/health')).status,200);
  assert.equal((await send(front,ua,'/api/yookassa/webhook','POST',{})).status,200);
  assert.equal((await send(front,ru,'/','GET',null,{'x-kontorka-country':'CN'})).status,200);
  assert.equal((await send(front,unknown,'/')).status,200);
  assert.deepEqual(received,[['GET','/api/health',undefined],['POST','/api/yookassa/webhook','UA'],['GET','/','RU'],['GET','/','XX']]);
  edge.close();await once(edge,'close');
  const rows=events.filter(e=>e.event==='edge_traffic');
  const sum=key=>rows.reduce((n,row)=>n+row[key],0);
  assert.deepEqual([sum('count'),sum('blocked'),sum('geoBlocked')],[7,4,4]);
  for(const s of [cn,ua,ru,unknown,'/api/'])assert.ok(!JSON.stringify(events).includes(s));
});
test('admin-only rule changes persist, reject stale writes and cannot lock out this connection',async t=>{
  const {geo,dir,now,advance}=fixture(t);
  const app=express();app.use(express.json());
  const auth=(req,res,next)=>req.headers.cookie==='admin=yes'?next():res.sendStatus(401);
  securityRoutes(app,{auth,dir,statusDir:dir,summary:'',alerts:'',now});
  const port=await listen(t,createServer(app));
  const route='/api/admin/security',admin={cookie:'admin=yes'};
  const put=(blocked,revision='initial',country='RU')=>send(port,ru,route+'/geo','PUT',{revision,blocked},{...admin,'x-kontorka-country':country});
  const state=async()=>JSON.parse((await send(port,ru,route,'GET',null,admin)).text).geo;
  assert.equal((await send(port,ru,route)).status,401);
  assert.equal((await send(port,ru,route+'/geo','PUT',{})).status,401);
  assert.deepEqual((await state()).active.blocked,['CN','UA']);
  for(const invalid of [['RU'],['CN','CN'],null,'UA'])assert.equal((await put(invalid)).status,400);
  const first=await put(['UA']);assert.equal(first.status,202);
  const rev=JSON.parse(first.text).revision;
  assert.deepEqual(readPolicy(dir),{blocked:['UA'],revision:rev});
  assert.equal((await put([],rev)).status,409);
  assert.equal((await state()).active.revision,'initial');
  advance(2000);
  assert.equal((await state()).active.revision,rev);
  assert.equal(geo.classify(cn).deny,false);
  assert.equal(geo.classify(ua).deny,true);
  assert.equal((await put(['CN'],rev,'CN')).status,409);
  assert.equal((await put([])).status,409);
  assert.equal((await put([],rev)).status,202);
  advance(2000);
  assert.equal(geo.classify(ua).deny,false);
  saveJson(dir,'geo-status.json',{...(await state()).active,at:now()-76000});
  assert.equal((await state()).active,null);
  assert.equal((await put([])).status,503);
});
test('no initial table permits unknowns and alerts, a corrupt refresh retains last good table and policy',t=>{
  const {geo,dir,path,events,advance}=fixture(t,true);
  assert.deepEqual(geo.classify(cn),{country:'XX',deny:false});
  assert.equal(events[0].rule,'geo_unavailable');
  writeFileSync(path,'ok');advance(61000);
  assert.equal(geo.classify(ua).deny,true);
  writeFileSync(path,'bad');
  saveJson(dir,'geo.json',{blocked:['RU'],revision:'initial'});
  advance(61000);
  assert.equal(geo.classify(ua).deny,true);
  assert.equal(geo.classify(ru).deny,false);
  assert.equal(JSON.parse(readFileSync(join(dir,'geo-status.json'),'utf8')).degraded,true);
});
