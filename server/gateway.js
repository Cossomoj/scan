import {createServer,request} from 'node:http';
import {readFileSync} from 'node:fs';
import {isIP} from 'node:net';
import {clientIP,policy,routeFor} from './edgePolicy.js';
import {inspector,inspectedFields,inspectionBody,blocking} from './edgeCrs.js';
import {geoFilter} from './geoFilter.js';

const regionPage='<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Конторка.рф · Доступ ограничен</title><style>body{margin:12vh auto;padding:24px;max-width:560px;font:16px/1.6 system-ui;color:#17283f}b,a{color:#0b57d0}h1{font-size:clamp(22px,6vw,32px);line-height:1.2}small{color:#526580}</style><b>конторка.рф</b><h1>Доступ из вашего региона ограничен</h1><p>Регион определяется по IP-адресу подключения. Если произошла ошибка, свяжитесь с владельцем сервиса.</p><small><a href="https://db-ip.com/" rel="noreferrer">IP Geolocation by DB-IP</a> · 403</small></html>';

const methods=new Set(['GET','HEAD','POST','PUT','DELETE']);
const hop=new Set(['connection','keep-alive','proxy-authenticate','proxy-authorization','transfer-encoding',
  'te','trailer','upgrade','expect','proxy-connection','forwarded','x-real-ip','x-original-url','x-rewrite-url','x-kontorka-country']);
function clean(headers) {
  const result=Object.create(null);
  for(const [k,v] of Object.entries(headers)){
    if(!hop.has(k)&&!k.startsWith('x-forwarded-')&&!k.startsWith('x-crowdsec-')) result[k]=v;
  }
  return result;
}
function aggregate(log) {
  const groups=new Map();
  function flush() { for(const row of groups.values())log(row);groups.clear(); }
  const timer=setInterval(flush,5000).unref();
  return {
    traffic(country,rule){
      const key='traffic/'+country;
      const row=groups.get(key)||{event:'edge_traffic',country,count:0,blocked:0,geoBlocked:0};
      row.count++;
      if(rule)row.blocked++;
      if(rule==='geo_block')row.geoBlocked++;
      groups.set(key,row);
    },
    add(rule,route,method,status){
      const key=[rule,route,method,status].join('/');
      const item=groups.get(key);
      if(!item)groups.set(key,{event:'edge_guard',rule,route,method,status,count:1});
      else item.count++;
    },
    close(){clearInterval(timer);flush()}
  };
}
const budget=32768;
async function readSmallJson(req) {
  const chunks=[];
  let size=0;
  for await(const part of req.iterator({destroyOnReturn:false})) {
    if((size+=part.length)>budget)return null;
    chunks.push(part);
  }
  return Buffer.concat(chunks,size);
}
export function gateway({target='kontorka-backend',port=3000,domain='xn--80ataleboo.xn--p1ai',
  proxy,inspect,mode='observe',guard=policy(),geo,log=row=>console.info(JSON.stringify(row))}){
  if(!isIP(proxy)||!['observe','api','read','enforce'].includes(mode)||!inspect)throw Error('Invalid gateway settings');
  const events=aggregate(log);
  let outstanding=0;
  const server=createServer({maxHeaderSize:16384,headersTimeout:12000,requestTimeout:120000},async(req,res)=>{
    const ip=clientIP(req.socket.remoteAddress,req.headers['x-forwarded-for'],proxy);
    const question=req.url.indexOf('?');
    const path=question<0?req.url:req.url.slice(0,question);
    const query=question<0?'':req.url.slice(question+1);
    const method=methods.has(req.method)?req.method:'other';
    const route=routeFor(path,query,method);
    const local=route==='health'||ip==='127.0.0.1'||ip==='::1';
    const region=geo&&ip&&!local?geo.classify(ip):null;
    let recorded=false;
    const record=rule=>{
      if(region&&!recorded){recorded=true;events.traffic(region.country,rule)}
    };
    if(region)res.once('close',()=>record());
    const event=(rule,status=0)=>events.add(rule,route,method,status);
    const deny=(rule,status,retry)=>{
      if(res.destroyed||res.writableEnded)return;
      if(res.headersSent)return res.destroy();
      record(rule);
      // Health is independently checked by systemd. Avoid counting startup races as attacks.
      if(route!=='health'||rule!=='busy')event(rule,status);
      const error=status===429?'Слишком много запросов. Повторите позже.':
        status===503?'Сервис временно недоступен. Повторите позже.':
        status===413?'Слишком большой запрос.':'Запрос отклонён.';
      const html=rule==='geo_block' && method==='GET' && !path.startsWith('/api/') && req.headers.accept?.includes('text/html');
      res.writeHead(status,{
        'Content-Type':html?'text/html; charset=utf-8':'application/json; charset=utf-8','Cache-Control':'no-store',
        'Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'"+(html?"; style-src 'unsafe-inline'":''),
        'Strict-Transport-Security':'max-age=31536000','X-Content-Type-Options':'nosniff',
        ...(retry?{'Retry-After':String(retry)}:{}),...(!req.complete?{'Connection':'close'}:{})
      });
      res.end(html?regionPage:JSON.stringify({error:rule==='geo_block'?'Доступ из вашего региона ограничен.':error}));
    };
    try{
      const length=Number(req.headers['content-length']||0);
      if(!ip || method==='other' || ![domain,domain+':443'].includes(req.headers.host) ||
          req.url.length>4096 || !path.startsWith('/') || path.includes('//') ||
          /[\\#\x00-\x20\x7f-\uffff]/.test(req.url) ||
          (['GET','HEAD'].includes(method) && (length || req.headers['transfer-encoding'])))
        return deny('invalid',400);
      if(region?.deny && route!=='hook')return deny('geo_block',403);
      const blocked=guard.check(ip,path,route);
      if(blocked)return deny(blocked.rule,blocked.status,blocked.retry);
      let body,projected;
      if(method==='POST' && inspectedFields.has(path)){
        if(length>budget)return deny('invalid',413);
        if(!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']||''))return deny('invalid',415);
        body=await readSmallJson(req);
        if(!body)return deny('invalid',413);
        try{projected=inspectionBody(path,body)}catch{return deny('invalid',400)}
      }
      if(!['health','asset','hook'].includes(route)){
        const active=blocking(mode,path,method,route);
        let verdict;
        if(outstanding<24){
          outstanding++;
          try{verdict=await inspect({ip,path,query,headers:req.headers,method,body:projected})}
          catch{/* Keep baseline AppSec and application validation on loss of this layer. */}
          finally{outstanding--}
        }
        if(verdict==='block'){
          if(active)return deny('crs_block',403);
          event('crs_observed');
        }else if(verdict!=='allow'){
          if(active && (method==='POST'||route==='admin'||path.startsWith('/api/admin/')))
            return deny('crs_unavailable',503,5);
          event('crs_unavailable');
        }
      }
      if(res.destroyed||req.destroyed&&!req.complete)return;
      const headers=clean(req.headers);
      headers['x-forwarded-for']=ip;
      headers['x-forwarded-proto']='https';
      if(region)headers['x-kontorka-country']=region.country;
      if(body)headers['content-length']=String(body.length);
      // One attempt only. Never replay a possibly accepted write or file upload.
      const upstream=request({hostname:target,port,path:req.url,method,headers,timeout:125000},response=>{
        response.on('error',()=>res.destroy());
        if(response.statusCode===404 && guard.strike(ip,path,route)){
          response.resume();
          return deny('scan_ban',429,600);
        }
        record();
        res.writeHead(response.statusCode,clean(response.headers));
        response.pipe(res);
      });
      upstream.on('timeout',()=>upstream.destroy(Error('Upstream timeout')));
      upstream.on('error',()=>deny('busy',503,5));
      res.on('close',()=>{if(!res.writableFinished)upstream.destroy()});
      req.on('error',()=>upstream.destroy());
      if(body)upstream.end(body);
      else req.pipe(upstream);
    }catch{deny('busy',503,5)}
  });
  server.once('close',()=>{geo?.close?.();events.close()});
  server.maxConnections=256;
  server.setTimeout(135000);
  return server;
}
if(import.meta.main) {
  const server=gateway({
    proxy:process.env.EDGE_PROXY,mode:process.env.CRS_MODE,
    geo:process.env.GEO_DATABASE?geoFilter({path:process.env.GEO_DATABASE,dir:process.env.GEO_SETTINGS,statusDir:process.env.GEO_STATUS}):null,
    inspect:inspector(readFileSync('/run/secrets/bouncer_key_kontorka','utf8')),
  });
  server.listen(3080,process.env.EDGE_BIND||'kontorka-edge');
  process.once('SIGTERM',()=>server.close());
}
