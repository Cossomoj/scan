import {createHash} from 'node:crypto';
import {isIP} from 'node:net';

// Each class has its own token bucket. Rates are per minute, capacity limits a burst.
export const limits = {
  catalog: [60, 25], search: [60, 20], auth: [12, 8], cart: [10, 4],
  api: [120, 55], admin: [90, 40], files: [36, 12], page: [120, 35],
  asset: [600, 150], hook: [300, 150], health: [120, 40]
};
export function routeFor(path, query, method) {
  if (path === '/api/health' && ['GET','HEAD'].includes(method)) return 'health';
  if (path === '/api/yookassa/webhook' && method === 'POST') return 'hook';
  if (/^\/api\/(?:account\/(?:code|verify)|admin\/(?:login|verify))$/.test(path)) return 'auth';
  if (/^\/(?:api\/)?search(?:\/|$)/.test(path) ||
      (['/api/admin/clients','/catalog','/api/catalog'].includes(path) &&
       [...new URLSearchParams(query)].some(([k,v])=>v && ['q','search','query'].includes(k)))) return 'search';
  if (/^\/(?:api\/)?cart(?:\/|$)/.test(path) || (path==='/api/billing/orders' && method==='POST')) return 'cart';
  if (/^\/(?:api\/)?catalog(?:\/|$)/.test(path) || path==='/api/account/assets' || path==='/api/admin/clients') return 'catalog';
  if (/^\/(?:api\/)?admin(?:\/|$)/.test(path)) return 'admin';
  if (['/api/billing/export','/api/convert','/api/signature/enhance'].includes(path)) return 'files';
  if (path.startsWith('/api/')) return 'api';
  return /^\/(?:assets|fonts)\//.test(path) || /\.(?:png|ico|svg|webp|woff2|js|css)$/.test(path) ? 'asset':'page';
}

function canonical(ip) {
  if (isIP(ip)===4) return ip;
  if (isIP(ip)!==6 || ip.includes('%')) return '';
  const value=new URL('http://['+ip+']/').hostname.slice(1,-1);
  const mapped=/^::ffff:([a-f0-9]+):([a-f0-9]+)$/.exec(value);
  return mapped ? mapped.slice(1).flatMap(s=>[parseInt(s,16)>>8,parseInt(s,16)&255]).join('.') : value;
}
export function clientIP(peer, forwarded, proxy) {
  const address=canonical(peer);
  if(!address || address!==proxy || !forwarded) return address;
  return canonical(forwarded.split(',').at(-1).trim());
}

function network(ip) {
  if(!ip.includes(':'))return ip;
  const [a,b='']=ip.split('::');
  const left=a?a.split(':'):[],right=b?b.split(':'):[];
  return [...left,...Array(8-left.length-right.length).fill('0'),...right].slice(0,4).join(':');
}
const hash=s=>createHash('sha256').update(s).digest('hex').slice(0,16);
const scanWindow=90000, banTime=600000;
const exempt=route=>route==='hook'||route==='health';
export function policy({now=Date.now,capacity=12000}={}) {
  const clients=new Map(), scanners=new Map();
  let expires=0;
  function sweep(t) {
    if(t<expires)return;
    expires=t+15000;
    for(const entries of [clients,scanners])for(const [id,item] of entries)if(item.until<=t) entries.delete(id);
  }
  // Bans apply to a single source, even when the rate budget is shared on an IPv6 /64.
  function strike(ip,path,route,privatePath=false) {
    if(exempt(route) || (!privatePath && !['page','api'].includes(route)))return false;
    const t=now();
    let s=scanners.get(ip);
    if(!s || s.until<=t){
      if(!s && scanners.size>=capacity)return false;
      s={until:t+scanWindow,paths:new Set(),privateCount:0,banned:false};
      scanners.set(ip,s);
    }
    if(s.banned)return false;
    const id=hash(path);
    if(s.paths.has(id))return false;
    s.paths.add(id);
    if(privatePath)s.privateCount++;
    if(s.privateCount<5 && s.paths.size<16)return false;
    s.banned=true;s.until=t+banTime;s.paths.clear();
    return true;
  }
  function check(ip,path,route) {
    const t=now(); sweep(t);
    const scanner=scanners.get(ip);
    if(!exempt(route) && scanner?.banned && scanner.until>t)
      return {rule:'scan_block',status:429,retry:Math.ceil((scanner.until-t)/1000)};
    const id=network(ip);
    let client=clients.get(id);
    if(!client){
      if(clients.size>=capacity)return {rule:'busy',status:503,retry:15};
      client={buckets:new Map()};clients.set(id,client);
    }
    client.until=t+120000;
    const [rate,max]=limits[route];
    const b=client.buckets.get(route) || {at:t,n:max};
    b.n=Math.min(max,b.n+Math.max(0,t-b.at)*rate/60000);
    b.at=t;client.buckets.set(route,b);
    if(b.n<1)return {rule:'rate',status:429,retry:Math.ceil((1-b.n)*60/rate)};
    b.n--;
    if(/(?:^|\/)\.|(?:^|\/)(?:wp-admin|wp-login\.php|phpmyadmin|vendor\/phpunit)(?:\/|$)|\.(?:env|pem|sqlite3?|kdb|sql|bak|map|ini|log|ya?ml)$/i.test(path)){
      if(strike(ip,path,route,true)) return {rule:'scan_ban',status:429,retry:banTime/1000};
      return {rule:'private_path',status:403};
    }
    return null;
  }
  return {check,strike};
}
