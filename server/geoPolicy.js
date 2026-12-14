import {readFileSync,renameSync,statSync,unlinkSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';

export const regions=['CN','UA'];
export const defaultPolicy={revision:'initial',blocked:regions};
const validRevision=value=>typeof value==='string' && /^(?:initial|[0-9a-f-]{36})$/.test(value);
export const validCountries=list=>Array.isArray(list)&&list.length<=regions.length&&
  list.every(c=>regions.includes(c))&&new Set(list).size===list.length;

function read(path){
  const stat=statSync(path,{throwIfNoEntry:false});
  if(!stat)return null;
  if(!stat.isFile()||stat.size>1024)throw Error('Invalid regional configuration');
  return JSON.parse(readFileSync(path,'utf8'));
}
export function readPolicy(dir){
  const value=read(join(dir,'geo.json'));
  if(!value)return defaultPolicy;
  if(!validRevision(value.revision)||!validCountries(value.blocked))throw Error('Invalid regional rules');
  return {revision:value.revision,blocked:value.blocked};
}
export function saveJson(dir,file,data){
  const tmp=join(dir,randomUUID()+'.tmp');
  try{
    writeFileSync(tmp,JSON.stringify(data),{mode:0o600,flag:'wx'});
    renameSync(tmp,join(dir,file));
  }finally{try{unlinkSync(tmp)}catch{/* No incomplete file is published. */}}
}

function status(dir,now){
  const value=read(join(dir,'geo-status.json'));
  if(!value || !Number.isSafeInteger(value.at) || value.at>now+5000 || now-value.at>75000 ||
    !validRevision(value.revision)|| !validCountries(value.blocked)) return null;
  const month=/^20\d\d-(0[1-9]|1[0-2])$/.test(value.month)?value.month:null;
  return {revision:value.revision,blocked:value.blocked,month,ready:Boolean(month)&&value.ready===true,
    degraded:value.degraded===true,at:value.at,stale:!!month&&now-Date.parse(month+'-01T00:00:00Z')>62*86400000};
}

export function adminGeo(app,{auth,dir,statusDir,now}){
  const snapshot=req=>{
    if(!dir||!statusDir)return null;
    try{
      const current=readPolicy(dir);
      return {...current,active:status(statusDir,now()),self:regions.includes(req.headers['x-kontorka-country'])?req.headers['x-kontorka-country']:null};
    }catch{return {error:true}}
  };
  app.put('/api/admin/security/geo',auth,(req,res)=>{
    const current=snapshot(req);
    if(!current?.active?.ready||current.active.degraded)return res.status(503).json({error:'Шлюз не подтвердил готовность GeoIP. Проверьте состояние базы стран.'});
    const {revision,blocked}=req.body||{};
    if(!validCountries(blocked))return res.status(400).json({error:'Проверьте список стран.'});
    if(revision!==current.revision||current.active.revision!==revision)
      return res.status(409).json({error:'Правила изменились. Обновите сводку и проверьте настройки.'});
    if(blocked.includes(current.self))return res.status(409).json({error:'Правило закроет доступ с вашего текущего IP. Изменения не сохранены.'});
    const next={revision:randomUUID(),blocked:regions.filter(c=>blocked.includes(c))};
    saveJson(dir,'geo.json',next);
    res.status(202).set('Cache-Control','no-store').json(next);
  });
  return snapshot;
}
