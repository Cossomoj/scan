export const ANALYTICS_KEY = 'kontorka.analytics.v1';
export const ANALYTICS_REVISION = '2026-12-14-analytics-v2';
let frame;
let currentStage = 'home';
const publicViews=new Set(['home','policy','consent','offer','details','account-consent','analytics-consent']);

export function analyticsChoice() {
  try { const value=JSON.parse(localStorage.getItem(ANALYTICS_KEY)||'null');if(value?.choice==='allowed'||value?.choice==='denied')return value } catch {}
  return window.__kontorkaAnalyticsChoice||null;
}
export function defaultAnalyticsToDenied() {
  if(analyticsChoice())return false;
  const value={choice:'denied',id:null,revision:ANALYTICS_REVISION};
  try{localStorage.setItem(ANALYTICS_KEY,JSON.stringify(value))}catch{window.__kontorkaAnalyticsChoice=value}
  return true;
}
export function analyticsContext() {
  return window.location.hostname==='xn--80ataleboo.xn--p1ai' && !/^\/admin\/?$/.test(window.location.pathname) && !/^#\/(?:sign|owner)\//.test(window.location.hash);
}
export function startMetrika() {
  if(frame || !publicViews.has(currentStage) || analyticsChoice()?.choice!=='allowed' || !analyticsContext())return;
  // The opaque frame has no access to the application DOM, cookies or storage.
  frame=document.createElement('iframe');
  frame.setAttribute('sandbox','allow-scripts');
  frame.setAttribute('aria-hidden','true');
  frame.hidden=true;
  frame.referrerPolicy='no-referrer';
  frame.title='Статистика посещений';
  frame.src='/analytics-frame.html#'+currentStage;
  document.body.append(frame);
}
export function stopMetrika() {
  frame?.remove();
  frame=undefined;
}
export function recordMetrikaView(stage) {
  if(currentStage!==stage || !analyticsContext() || analyticsChoice()?.choice!=='allowed')stopMetrika();
  currentStage=stage;
  startMetrika();
}
