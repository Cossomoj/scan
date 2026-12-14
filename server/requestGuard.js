import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {isIP} from 'node:net';

const webhook = '/api/yookassa/webhook';
const readOnly = new Set(['GET','HEAD']);
const methods = new Set([...readOnly,'PUT','POST','DELETE']);
const oversized = 'Слишком большой запрос. Уменьшите размер файла или данных.';
const denied = 'Запрос отклонён.';
const MiB = 1024 * 1024;
const budgets = new Map([
  ['/api/convert', [51*MiB, 'multipart/form-data']],
  ['/api/billing/export', [59*MiB, 'multipart/form-data']],
  ['/api/signature/enhance', [2*MiB, 'image/png']],
  [webhook, [128*1024, 'application/json']],
]);
function profile(path) {
  if (path === webhook) return 'webhook';
  if (/^\/api\/(account\/(code|verify)|admin\/(login|verify))$/.test(path)) return 'login';
  if (path.startsWith('/api/admin/') || path === '/admin') return 'admin';
  if (budgets.has(path)) return 'files';
  if (path.startsWith('/api/billing/')) return 'billing';
  if (path.startsWith('/api/')) return 'api';
  return path.startsWith('/assets/') || path.startsWith('/fonts/') ? 'asset' : 'page';
}
function networkKey(ip) {
  if (ip.startsWith('::ffff:') && isIP(ip.slice(7)) === 4) return ip.slice(7);
  if (isIP(ip)!==6) return ip;
  const [left,right=''] = ip.split('::');
  const a=left?left.split(':'):[], b=right?right.split(':'):[];
  return [...a,...Array(Math.max(0,8-a.length-b.length)).fill('0'),...b]
    .slice(0,4).map(n=>Number.parseInt(n,16).toString(16)).join(':');
}

// A bounded set of short counters. Never store raw URLs, headers or a body in a bucket.
function counters(now) {
  const values = new Map();
  let cleanup = 0;
  return (key,limit,add=true,period=60000) => {
    const t=now();
    if (t>=cleanup) {
      cleanup=t+15000;
      for (const [k,v] of values) if (v.until<=t) values.delete(k);
    }
    let item=values.get(key);
    if (!item || item.until<=t) {
      if (!add) return 0;
      if (values.size>=40000) return 15;
      item={until:t+period,count:0};
      values.set(key,item);
    }
    if(add) item.count++;
    return item.count>limit ? Math.ceil((item.until-t)/1000) : 0;
  };
}

export function crowdSecInspector(key,fetcher=fetch) {
  if (!key || !key.trim()) throw Error('Не задан ключ AppSec.');
  return async (req,ip) => {
    // Only metadata, never cookies, tokens, query values, PDF or form fields.
    const headers={
      'X-CrowdSec-Appsec-Ip': ip,
      'X-CrowdSec-Appsec-Uri': req.path.replace(/^(\/api\/(?:admin\/clients|account\/assets|billing\/orders)\/)\w[\w-]*/, '$1id'),
      'X-CrowdSec-Appsec-Host': req.get('host'),
      'X-CrowdSec-Appsec-Verb': req.method,
      'X-CrowdSec-Appsec-Api-Key': key.trim(),
      'X-CrowdSec-Appsec-User-Agent': req.get('user-agent') || 'unknown',
      'X-CrowdSec-Appsec-Http-Version': req.httpVersion.replace('.',''),
    };
    const result=await fetcher('http://kontorka-appsec:7422/',{
      headers, redirect:'error', signal:AbortSignal.timeout(900)
    });
    await result.body?.cancel();
    if (result.status===403) return 'block';
    if (result.status===200) return 'allow';
    throw Error('AppSec unavailable');
  };
}

export function requestGuard({
  production=process.env.NODE_ENV==='production',
  mode=process.env.APPSEC_MODE || 'enforce',
  inspect=process.env.APPSEC_KEY_FILE ? crowdSecInspector(readFileSync(process.env.APPSEC_KEY_FILE,'utf8')) : null,
  now=Date.now, log=event=>console.info(JSON.stringify(event))
}={}) {
  if(!['enforce','selective','observe'].includes(mode))throw Error('Unknown AppSec mode');
  const take=counters(now);
  let outstanding=0, lastFault=-Infinity, logCount=0, nextWindow=0;
  return async (req,res,next)=>{
    const path=req.path, type=profile(path), api=path.startsWith('/api/');
    const ip=req.ip || req.socket.remoteAddress, client=networkKey(ip);
    req.id=randomUUID();
    res.set('X-Request-ID',req.id);
    if(api) res.set('X-Robots-Tag','noindex, nofollow, noarchive');
    const event=rule=>{
      if (now()>=nextWindow) { logCount=0; nextWindow=now()+60000; }
      if (++logCount<=120) log({event:'request_guard',rule,route:type,method:req.method,requestId:req.id});
    };
    const refuse=(status,rule,error=denied)=>{
      event(rule);
      return res.status(status).json({error,requestId:req.id});
    };
    const throttle=seconds=>{
      res.set('Retry-After',String(seconds));
      return refuse(429,'rate','Слишком много запросов. Попробуйте позже.');
    };
    if(readOnly.has(req.method) && (req.get('transfer-encoding') || Number(req.get('content-length'))>0))return refuse(400,'read_body');
    if(path==='/api/health' && readOnly.has(req.method)) return next();
    const isHook=path===webhook;
    if(!methods.has(req.method) || isHook && req.method!=='POST') return refuse(405,'method');
    if(!isIP(ip) || !req.get('host')) return refuse(400,'source');
    const group=isHook?'hook':api?'api':type;
    const wait=take(group+':'+client,isHook?300:api?120:type==='asset'?600:180);
    if(wait) return throttle(wait);
    if (!isHook) {
      const bad=take('miss:'+client,25,false);
      if (bad) return throttle(bad);
      res.once('finish',()=>{
        if (res.statusCode===404 || res.statusCode===403) take('miss:'+client,25);
      });
    }
    if (req.originalUrl.length>4096) return refuse(414,'url_size');
    if (!path.startsWith('/') || path.includes('//') || /[\\\x00-\x1f]|%(?:00|2e|2f|5c|25)|(?:^|\/)\.{1,2}(?:\/|$)/i.test(path)) return refuse(400,'path');
    if (/(?:^|\/)\.|(?:^|\/)(?:wp-admin|wp-login\.php|phpmyadmin|vendor\/phpunit)(?:\/|$)|\.(?:env|pem|sqlite3?|kdb|sql|bak|map|ini|log|ya?ml)$/i.test(path)) return refuse(403,'private_path');
    if (api && (path !== path.replace(/\/+$/,'') || !/^\/api\/[a-zA-Z0-9_/-]+$/.test(path))) return refuse(400,'api_path');
    if (api && !readOnly.has(req.method)) {
      if (!isHook) {
        const origin=req.get('origin'), site=req.get('sec-fetch-site');
        const expected=(production?'https':'http')+'://'+req.get('host');
        if ((site && site!=='same-origin') || (origin && origin!==expected) ||
            (!origin && production && (req.headers.cookie || type==='admin' || type==='login' || type==='billing'))) return refuse(403,'origin');
      }
      const [limit,format]=budgets.get(path) || [path.startsWith('/api/account/assets/')?2*MiB:32*1024,'application/json'];
      if(req.get('content-encoding') && req.get('content-encoding')!=='identity') return refuse(415,'encoding');
      if(Number(req.get('content-length'))>limit) return refuse(413,'size',oversized);
      if ((req.get('transfer-encoding') || Number(req.get('content-length'))>0 || isHook) && !req.is(format)) return refuse(415,'format','Неподдерживаемый формат запроса.');
      if (type==='login' || type==='files' || path==='/api/privacy/analytics-consent') {
        const burst=path==='/api/convert' ? take('convert:'+client,10,true,3600000)
          : take('op:'+client+':'+path,type==='login'?10:path==='/api/signature/enhance'?30:12);
        if(burst) return throttle(burst);
      }
    }
    if(!inspect) return next();
    let verdict;
    if (outstanding<32) {
      outstanding++;
      try { verdict=await inspect(req,ip); } catch { /* use the route policy below */ }
      finally { outstanding--; }
    }
    if (verdict==='block') {
      // Observe browser navigation, static resources and payment notifications
      // during rollout. The application controls above and API checks still apply.
      if(mode==='observe'||(mode==='selective' && (isHook || type==='asset' || type==='page') &&
          path!=='/crowdsec-test-NtktlJHV4TfBSK3wvlhiOBnl')){
        event('appsec_observed');
        return next();
      }
      return refuse(403,'appsec');
    }
    if (verdict!=='allow') {
      if (now()-lastFault>=30000) { event('appsec_unavailable'); lastFault=now(); }
      // Public pages and authenticated reads stay available; payment notifications
      // still require the provider API verification. Do not lose notifications.
      if (mode!=='observe' && (type==='admin' || !isHook && !readOnly.has(req.method))) {
        res.set('Retry-After','5');
        return res.status(503).json({error:'Сервис временно недоступен. Повторите попытку.',requestId:req.id});
      }
    }
    next();
  };
}
