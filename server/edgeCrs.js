import {request} from 'node:http';

export const inspectedFields = new Map([
  ['/api/billing/orders',['kind','termsVersion']],
  ['/api/privacy/analytics-consent',['action','revision']],
  ['/api/feedback',['topic']]
]);
export function inspectionBody(path,buffer) {
  const values=JSON.parse(buffer.toString('utf8'));
  const selected={};
  for (const key of inspectedFields.get(path) || []) {
    if(key==='termsVersion' && Number.isSafeInteger(values?.[key])) selected[key]=values[key];
    if(typeof values?.[key]==='string') selected[key]=values[key].slice(0,512);
  }
  return JSON.stringify(selected);
}

export function inspectedUri(path,query) {
  const clean=path.replace(/^(\/api\/(?:admin\/clients|account\/assets|billing\/orders)\/)[^/]+/,'$1id');
  const params=new URLSearchParams();
  for(const [name,value] of new URLSearchParams(query)) {
    if(!/^(?:q|query|search|sort|filter|id|item|category|order|page|limit|status|lang|format)$/i.test(name))continue;
    if(path.startsWith('/api/admin/') && /^(?:q|query|search)$/i.test(name))continue;
    params.append(name,value);
  }
  return clean+(params.size?'?'+params:'');
}

// Only promote a reviewed group. The processor never inspects multipart, auth data,
// admin settings, personal search values, or the payment provider's payload.
export function blocking(mode,path,method,route) {
  if(mode==='observe'||['hook','health','asset','files','auth'].includes(route))return false;
  if(method==='GET'||method==='HEAD'){
    if(path.startsWith('/api/') && !path.startsWith('/api/admin/'))return true;
    return mode==='read'||mode==='enforce';
  }
  return mode==='enforce' && method==='POST' && inspectedFields.has(path);
}
export function inspector(key, {host='kontorka-crs',port=7423}={}) {
  if(!key.trim())throw Error('Missing local AppSec key');
  return ({ip,path,query,headers,method,body})=>new Promise((resolve,reject)=>{
    const fields={
      'X-CrowdSec-Appsec-Ip':ip,
      'X-CrowdSec-Appsec-Uri':inspectedUri(path,query),
      'X-CrowdSec-Appsec-Host':headers.host,
      'X-CrowdSec-Appsec-Verb':method,
      'X-CrowdSec-Appsec-Api-Key':key.trim(),
      'X-CrowdSec-Appsec-User-Agent':headers['user-agent']||'unknown',
      'X-CrowdSec-Appsec-Http-Version':'11',
      'User-Agent':headers['user-agent']||'unknown',
      'Accept':headers.accept||'*/*'
    };
    if(body)Object.assign(fields,{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)});
    const check=request({host,port,path:'/',method:body?'POST':'GET',headers:fields,signal:AbortSignal.timeout(850)},response=>{
      response.on('error',reject);
      response.resume();
      if(response.statusCode===200)return resolve('allow');
      if(response.statusCode===403)return resolve('block');
      reject(Error('CRS unavailable'));
    });
    check.on('error',reject);
    check.end(body);
  });
}
