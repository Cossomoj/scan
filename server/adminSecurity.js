import {chmodSync,readFileSync,renameSync,statSync,unlinkSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {adminGeo} from './geoPolicy.js';

const integer=n=>Number.isSafeInteger(n)&&n>=0?n:0;
const counters=['total','blocked','rate','scan','privatePath','observed','unavailable','adminDenied','errors','requests','geoBlocked'];
const map=data=>Object.fromEntries(Object.entries(data||{}).filter(([k,v])=>/^[a-zA-Z_]{1,40}$/.test(k)&&integer(v)));
function period(data){
  const counts=row=>({requests:integer(row.requests),blocked:integer(row.blocked),geoBlocked:integer(row.geoBlocked)});
  const series=Array.isArray(data?.series)?data.series.slice(0,24).filter(row=>integer(row?.start)).map(row=>({start:row.start,...counts(row)})):[];
  const countries=Array.isArray(data?.countries)?data.countries.slice(0,14).filter(row=>typeof row?.code==='string'&&/^[A-Z]{2}$/.test(row.code)).map(row=>({code:row.code,...counts(row)})):[];
  return {...Object.fromEntries(counters.map(k=>[k,integer(data?.[k])])),byRoute:map(data?.byRoute),byRule:map(data?.byRule),series,countries};
}

export function securityRoutes(app,{auth,summary=process.env.SECURITY_SUMMARY,alerts=process.env.ALERTS_DIR,
    mode=process.env.CRS_MODE,now=Date.now,dir=process.env.GEO_SETTINGS,statusDir=process.env.GEO_STATUS}){
  const geo=adminGeo(app,{auth,dir,statusDir,now});
  const tokenPath=alerts&&join(alerts,'telegram.json');
  function report(){
    if(!summary)return null;
    const info=statSync(summary,{throwIfNoEntry:false});
    if(!info?.isFile()||info.size>32768)return null;
    const source=JSON.parse(readFileSync(summary,'utf8'));
    if(source.version!==1||!integer(source.updatedAt))return null;
    return {
      updatedAt:source.updatedAt,complete:source.complete===true,coverageStart:integer(source.coverageStart),trafficStart:integer(source.trafficStart),
      stale:now()-source.updatedAt>12*60000,day:period(source.day),fiveMinutes:period(source.fiveMinutes),
      alerts:source.alerts.filter(k=>typeof k==='string'&&/^[a-z_]{1,40}$/.test(k)),
      telegram:['ready','disabled','error'].includes(source.telegram)?source.telegram:'error',
      managed:source.telegramSource==='operator'
    };
  }
  app.get('/api/admin/security',auth,(req,res)=>{
    const data=report();
    const config=tokenPath&&statSync(tokenPath,{throwIfNoEntry:false});
    const pending=config && config.mtimeMs>(data?.updatedAt||0);
    res.set('Cache-Control','no-store').json({
      data,geo:geo(req),mode:mode||null,canConfigure:!!tokenPath&&!data?.managed,hasConfig:!!config,
      telegram:data?.managed?data.telegram:pending?'pending':config?data?.telegram:'disabled'
    });
  });
  const writable=(req,res,next)=>{
    if(!tokenPath||report()?.managed)return res.status(403).json({error:'Настройки доступны только оператору сервера.'});
    next();
  };
  app.put('/api/admin/security/telegram',auth,writable,(req,res)=>{
    const {token,chat_id}=req.body||{};
    if(typeof token!=='string'||!/^[0-9]{5,16}:[A-Za-z0-9_-]{20,100}$/.test(token)||
       typeof chat_id!=='string'||! /^-?[1-9][0-9]{0,19}$/.test(chat_id))
      return res.status(400).json({error:'Проверьте токен бота и числовой ID чата.'});
    const tmp=join(alerts,randomUUID()+'.tmp');
    try{
      // The parent directory has the setgid bit. The monitor can read as group 0.
      writeFileSync(tmp,JSON.stringify({token,chat_id}),{mode:0o600,flag:'wx'});
      chmodSync(tmp,0o640);
      renameSync(tmp,tokenPath);
    }finally{try{unlinkSync(tmp)}catch{/* No incomplete configuration is published. */}}
    res.status(202).json({ok:true});
  });
  app.delete('/api/admin/security/telegram',auth,writable,(_req,res)=>{
    try{unlinkSync(tokenPath)}catch(err){if(err.code!=='ENOENT')throw err}
    res.json({ok:true});
  });
}
