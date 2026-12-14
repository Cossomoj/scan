(() => {
  const view=location.hash.slice(1);
  if (window.parent===window || window.origin!=='null' || location.hostname!=='xn--80ataleboo.xn--p1ai' ||
      !['home','policy','consent','offer','details','account-consent','analytics-consent'].includes(view)) return;
  const counter=114023353;
  window.ym=function(){ (window.ym.a=window.ym.a||[]).push(arguments); };
  window.ym.l=Date.now();
  window.ym(counter,'init',{defer:true,webvisor:false,clickmap:false,trackLinks:false,accurateTrackBounce:false});
  window.ym(counter,'hit','https://xn--80ataleboo.xn--p1ai/'+(view==='home'?'':view),{title:'Конторка',referer:''});
  const script=document.createElement('script');
  script.src='https://mc.yandex.ru/metrika/tag.js?id='+counter;
  script.referrerPolicy='no-referrer';
  document.head.append(script);
})();
