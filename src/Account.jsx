import React,{createContext,useContext,useEffect,useRef,useState} from 'react';
import {getAccount,setAccount,subscribeAccount} from './authState.js';
import {importLocalSignatures,listLocalSignatures,listSignatures} from './signatureStore.js';
import './account.css';
import ProfilePanel from './ProfilePanel.jsx';
import SignatureWizard from './SignatureWizard.jsx';
import {defaultAnalyticsToDenied} from './metrika.js';
import {downloadLabel,planLabel,PricingDialog,useBillingStatus} from './Billing.jsx';

const Context=createContext(null);
const plural=new Intl.PluralRules('ru-RU');
function describeLocalItems(items){const labels={signature:['подпись','подписи','подписей'],stamp:['печать','печати','печатей'],text:['текст','текста','текстов'],other:['сохранённый элемент','сохранённых элемента','сохранённых элементов']},counts={signature:0,stamp:0,text:0,other:0};for(const item of items)counts[Object.hasOwn(labels,item.kind)?item.kind:'other']++;return Object.entries(counts).filter(([,count])=>count).map(([kind,count])=>`${count} ${labels[kind][{one:0,few:1,many:2,other:2}[plural.select(count)]]}`).join(', ')}
async function request(path,body){const response=await fetch('/api/account/'+path,{method:body?'POST':'GET',headers:body?{'Content-Type':'application/json'}:{},body:body?JSON.stringify(body):undefined});let data={};try{data=await response.json()}catch{}if(!response.ok)throw Error(data.error||'Не удалось выполнить запрос. Попробуйте ещё раз.');return data}
export function AccountProvider({children}){
 const [user,setUser]=useState(getAccount()),[available,setAvailable]=useState(false),[open,setOpen]=useState(false),[pricingVisible,setPricingVisible]=useState(false),[localItems,setLocalItems]=useState([]),[notice,setNotice]=useState(''),[busy,setBusy]=useState(false);
 const trigger=useRef(null),pricingDialog=useRef(null);
 const openAccount=event=>{
  trigger.current=event?.currentTarget || document.activeElement;
  setNotice('');
  setOpen(true);
 };
 useEffect(()=>{
  if(!open && trigger.current){
   trigger.current.focus({preventScroll:true});
   trigger.current=null;
  }
 },[open]);
 useEffect(()=>subscribeAccount(setUser),[]);
 useEffect(()=>{if(pricingVisible&&!open&&pricingDialog.current&&!pricingDialog.current.open)pricingDialog.current.showModal()},[pricingVisible,open]);
 useEffect(()=>{if(!open)return;document.body.classList.add('account-dialog-open');return()=>document.body.classList.remove('account-dialog-open')},[open]);
 useEffect(()=>{let alive=true;request('session').then(data=>{if(alive){if(data.user)defaultAnalyticsToDenied();setAvailable(data.available);setAccount(data.user);window.dispatchEvent(new Event('account-session-resolved'))}}).catch(()=>{if(alive){setAccount(null);setNotice('Не удалось проверить вход в аккаунт.');window.dispatchEvent(new Event('account-session-resolved'))}});return()=>{alive=false}},[]);
 useEffect(()=>{let alive=true;setLocalItems([]);if(user)Promise.all([listLocalSignatures(),listSignatures()]).then(([local,remote])=>{if(alive){const known=new Set(remote.map(item=>item.id));setLocalItems(local.filter(item=>!known.has(item.id)))}}).catch(()=>{});return()=>{alive=false}},[user]);
 const logout=async()=>{setBusy(true);setNotice('');try{await request('logout',{});setAccount(null);window.dispatchEvent(new Event('account-session-resolved'));setOpen(false)}catch(e){setNotice(e.message)}finally{setBusy(false)}};
 const importLocal=async()=>{setBusy(true);setNotice('');try{const count=await importLocalSignatures();setLocalItems([]);setNotice(count?'Готово. Теперь сохранённое доступно в вашем профиле на других устройствах.':'Всё, что сохранено в этом браузере, уже есть в профиле.');window.dispatchEvent(new Event('account-assets-changed'))}catch(e){setNotice(e.message)}finally{setBusy(false)}};
 const viewPricing=()=>{setOpen(false);setPricingVisible(true)};
 return <Context.Provider value={{user,available,openAccount}}>{children}{open&&<AccountDialog user={user} available={available} onClose={()=>setOpen(false)} onViewPricing={viewPricing} onSuccess={u=>{defaultAnalyticsToDenied();setAccount(u);window.dispatchEvent(new Event('account-session-resolved'));setNotice('');setOpen(false)}} logout={logout} importLocal={importLocal} localItems={localItems} notice={notice} busy={busy}/>} {pricingVisible&&<PricingDialog dialogRef={pricingDialog} user={user} openAccount={openAccount} onClose={()=>setPricingVisible(false)} showFree/>}</Context.Provider>;
}
export const useAccount=()=>useContext(Context);
export function AccountButton({className=''}){const {user,openAccount}=useAccount(),[status]=useBillingStatus();return <button type="button" className={'account-trigger '+(user?'account-trigger-signed-in ':'')+className} onClick={openAccount}>{user?<><svg className="account-trigger-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="3.25"/><path d="M5.5 19c.35-3.4 2.8-5.2 6.5-5.2s6.15 1.8 6.5 5.2"/></svg><span className="account-trigger-details"><span className="account-trigger-title">Мой профиль</span><span className="account-email ym-hide-content">{user.email}</span>{status?.user&&<span className="account-plan">{planLabel(status.user)}</span>}</span>{status?.user&&downloadLabel(status.user)&&<span className="account-usage">{downloadLabel(status.user)}</span>}<svg className="account-trigger-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m6 3 5 5-5 5"/></svg></>:'Войти'}</button>}
const sessionDate=new Intl.DateTimeFormat('ru-RU',{dateStyle:'medium',timeStyle:'short'});
function AccountSessions({disabled}){
 const [sessions,setSessions]=useState([]),[working,setWorking]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 const summary=useRef(null);
 const update=async(revoke=false)=>{
  if(working)return;
  if(!revoke)setSessions([]);
  setWorking(true);
  setError('');
  setNotice('');
  try{
   const data=revoke?await request('sessions/revoke-others',{}):await request('sessions');
   setSessions(data.sessions);
   if(revoke){
    setNotice(data.revoked?'Другие сеансы завершены. Текущий сеанс сохранён.':'Других активных сеансов нет.');
    summary.current?.focus({preventScroll:true});
   }
  }catch{
   setSessions([]);
   setError(revoke?'Не удалось завершить другие сеансы. Проверьте список ещё раз.':'Не удалось загрузить сеансы. Попробуйте ещё раз.');
  }finally{setWorking(false)}
 };
 const others=sessions.some(s=>!s.current);
 return <details className="account-import" style={{padding:0}} onToggle={e=>{if(e.currentTarget.open)update()}}>
  <summary style={{cursor:'pointer',padding:'13px 0',fontSize:14,fontWeight:650}} ref={summary}>Активные сеансы</summary>
  <div style={{paddingBottom:14,fontSize:13,lineHeight:1.55}} aria-busy={working}>
   {sessions.length>0&&<ul style={{listStyle:'none',margin:'0 0 10px',padding:0}}>
    {sessions.map(({current,expires},index)=><li key={index} style={{display:'flex',flexWrap:'wrap',gap:'2px 12px',padding:'3px 0'}}>
     <strong>{current?'Текущий сеанс':'Другой сеанс'}</strong>
     <time dateTime={new Date(expires).toISOString()} style={{color:'#526987'}}>до {sessionDate.format(expires)}</time>
    </li>)}
   </ul>}
   {error&&<><p className="profile-error" role="alert">{error}</p><button className="account-secondary" type="button" disabled={disabled||working} onClick={()=>update()}>Обновить список</button></>}
   {others&&<button className="account-secondary" type="button" disabled={disabled||working} onClick={()=>update(true)}>Завершить другие сеансы</button>}
   <span role="status">{working?(others?' Завершаем…':'Загружаем…'):notice||(!error&&!others&&sessions.length?'Других активных сеансов нет.':'')}</span>
  </div>
 </details>;
}
function AccountDialog({user,available,onClose,onViewPricing,onSuccess,logout,importLocal,localItems,notice,busy}){
 const [email,setEmail]=useState(''),[code,setCode]=useState(''),[consent,setConsent]=useState(false),[step,setStep]=useState('email'),[working,setWorking]=useState(false),[error,setError]=useState(''),[justSignedIn,setJustSignedIn]=useState(false),[wizardOpen,setWizardOpen]=useState(false),dialog=useRef(null);
 useEffect(()=>{if(user||!available)dialog.current?.querySelector('.account-close')?.focus()},[user,available]);
 useEffect(()=>{const key=e=>{if(wizardOpen)return;if(e.key==='Escape'){onClose();return}if(e.key==='Tab'&&dialog.current){const nodes=[...dialog.current.querySelectorAll('button:not(:disabled),input:not(:disabled),a[href],summary')].filter(n=>n.offsetParent!==null);if(!nodes.length)return;const first=nodes[0],last=nodes[nodes.length-1];if(e.shiftKey&&document.activeElement===first){e.preventDefault();last.focus()}else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus()}}};window.addEventListener('keydown',key);return()=>window.removeEventListener('keydown',key)},[onClose,wizardOpen]);
 const send=async e=>{e.preventDefault();setError('');setWorking(true);try{await request('code',{email:email.trim(),consent,consentVersion:'2026-12-14-account-v2'});setStep('code')}catch(e){setError(e.message)}finally{setWorking(false)}};
 const verify=async e=>{e.preventDefault();setError('');setWorking(true);try{const data=await request('verify',{email:email.trim(),code});setJustSignedIn(true);onSuccess(data.user)}catch(e){setError(e.message)}finally{setWorking(false)}};
 return <><div className="account-overlay ym-hide-content ym-disable-clickmap" aria-hidden={wizardOpen||undefined} inert={wizardOpen||undefined} onMouseDown={e=>{if(e.target===e.currentTarget)onClose()}}><div ref={dialog} className={'account-dialog'+(user?' account-profile-dialog':'')} role="dialog" aria-modal="true" aria-labelledby="account-title"><button type="button" className="account-close" onClick={onClose} aria-label="Закрыть">×</button>{user?<><ProfilePanel user={user} onAdd={()=>setWizardOpen(true)} onViewPricing={onViewPricing}/>{localItems.length>0&&<div className="account-import"><p className="account-import-title">В этом браузере сохранено: {describeLocalItems(localItems)}.</p><p>Сохраните в профиль для доступа с других устройств. Данные останутся и в этом браузере.</p><button type="button" className="account-secondary" disabled={busy} onClick={importLocal}>{busy?'Сохраняем…':'Сохранить в профиль'}</button></div>}{notice&&<p className="account-notice" role="status">{notice}</p>}<AccountSessions key={user.email} disabled={busy}/>{!justSignedIn&&<button type="button" className="account-secondary account-logout" disabled={busy} onClick={logout}>Выйти из аккаунта</button>}</>:<><div className="account-heading"><span className="account-symbol" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m4 7 8 6 8-6"/></svg></span><h2 id="account-title">{step==='email'?'Войдите в Конторку':'Проверьте почту'}</h2><p>{step==='email'?'Отправим код для входа на вашу почту.':<>Отправили шестизначный код на <strong>{email}</strong>.</>}</p></div>{!available?<p className="account-alert">Вход по почте пока не настроен. Вы можете продолжать работать без аккаунта.</p>:step==='email'?<form key="email" className="account-form ym-disable-submit" onSubmit={send}><label htmlFor="login-email">Электронная почта</label><input id="login-email" className="ym-disable-keys" type="email" autoComplete="email" autoFocus required maxLength={254} placeholder="name@example.ru" value={email} onChange={e=>setEmail(e.target.value)}/><div className="account-consent"><input id="account-consent" type="checkbox" required checked={consent} onChange={e=>setConsent(e.target.checked)}/><label htmlFor="account-consent">Даю <a href="/account-consent" target="_blank" rel="noopener noreferrer">согласие на обработку данных</a> для работы аккаунта. <a href="/policy" target="_blank" rel="noopener noreferrer">Политика конфиденциальности</a>.</label></div>{error&&<p className="account-alert" role="alert">{error}</p>}<button className="account-primary" disabled={working}>{working?'Отправляем…':'Отправить код'} <span aria-hidden="true">→</span></button></form>:<form key="code" className="account-form ym-disable-submit" onSubmit={verify}><label htmlFor="login-code">Код из письма</label><input id="login-code" className="account-code ym-disable-keys" type="text" inputMode="numeric" autoComplete="one-time-code" autoFocus required pattern="[0-9]{6}" maxLength={6} placeholder="000000" value={code} onChange={e=>setCode(e.target.value.replace(/\D/g,'').slice(0,6))}/>{error&&<p className="account-alert" role="alert">{error}</p>}<button className="account-primary" disabled={working}>{working?'Проверяем…':'Войти'} <span aria-hidden="true">→</span></button><button type="button" className="account-back" onClick={()=>{setStep('email');setError('')}}>Изменить почту или запросить код снова</button></form>}<div className="account-footnote"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6zM8 12l3 3 5-6"/></svg><span>{step==='email'?'Войдите, чтобы сохранить подписи и тексты в аккаунте.':'Код действует 10 минут. Никому не сообщайте его.'}</span></div></>}</div></div>{wizardOpen&&<div className="account-profile-wizard"><SignatureWizard saveOnly onClose={()=>setWizardOpen(false)} onUse={()=>{setWizardOpen(false);window.dispatchEvent(new Event('account-assets-changed'))}}/></div>}</>
}
