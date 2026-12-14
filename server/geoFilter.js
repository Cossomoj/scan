import {statSync} from 'node:fs';
import {openCountryFile} from './geoCountry.js';
import {defaultPolicy,readPolicy,saveJson} from './geoPolicy.js';

// The gateway owns the effective status, the application owns desired policy.
// Only the two small JSON files cross that boundary, both via atomic replacement.
export function geoFilter({path,dir,statusDir,load=openCountryFile,now=Date.now,
  log=event=>console.info(JSON.stringify(event))}){
  let db,stamp,lastStatus,checkedAt=-Infinity,publishedAt=-Infinity,warnedAt=-Infinity;
  let policy=defaultPolicy,dbFault=false;
  function refresh(){
    const at=now();
    if(at-checkedAt>=60000){
      checkedAt=at;
      try{
        const s=statSync(path),next=[s.ino,s.size,s.mtimeMs].join(':');
        if(next!==stamp){
          const fresh=load(path);
          if(!fresh.v4||!fresh.v6)throw Error('Incomplete country database');
          if(db&&fresh.month<db.month)throw Error('Outdated database');
          db=fresh;stamp=next;
        }
        dbFault=false;
      }catch{dbFault=true}
    }
    let degraded=dbFault;
    try{policy=readPolicy(dir)}catch{degraded=true}
    const status={...policy,month:db?.month||null,ready:!!db,degraded};
    const id=JSON.stringify(status);
    if(id!==lastStatus||at-publishedAt>=20000){
      try{
        saveJson(statusDir,'geo-status.json',{...status,at});
        lastStatus=id;publishedAt=at;
      }catch{degraded=true}
    }
    if(degraded && at-warnedAt>=60000){
      warnedAt=at;
      log({event:'edge_guard',rule:'geo_unavailable',status:0,route:'other',method:'other',count:1});
    }
  }
  refresh();
  const timer=setInterval(refresh,2000).unref();
  return {
    refresh,close:()=>clearInterval(timer),
    classify(ip){
      const code=db?.lookup(ip)||'XX';
      const country=code==='ZZ'?'XX':code;
      return {country,deny:policy.blocked.includes(country)};
    }
  };
}
