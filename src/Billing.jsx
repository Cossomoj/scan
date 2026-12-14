import React,{useEffect,useId,useState} from 'react';
import './billing.css';

async function api(path,options){const r=await fetch('/api/billing/'+path,options);if(!r.ok){let d;try{d=await r.json()}catch{}throw Error(d?.error||'Не удалось выполнить операцию.')}return r.json()}
export function useBillingStatus(){const [status,setStatus]=useState(null);const refresh=()=>api('status').then(setStatus).catch(()=>setStatus({unavailable:true}));useEffect(()=>{refresh();const update=()=>refresh(),timer=setInterval(update,60000);window.addEventListener('billing-updated',update);window.addEventListener('account-session-resolved',update);window.addEventListener('focus',update);return()=>{clearInterval(timer);window.removeEventListener('billing-updated',update);window.removeEventListener('account-session-resolved',update);window.removeEventListener('focus',update)}},[]);return [status,refresh]}
export function planLabel(wallet,now=Date.now()) {if(!wallet)return '';if(wallet.review)return 'Тариф приостановлен';if(!wallet.plan)return 'Бесплатный тариф';const names={daily:'Дневной',monthly:'Месячный',yearly:'Годовой'},ms=Math.max(0,wallet.expires-now);if(!ms)return 'Проверяем тариф…';const days=Math.ceil(ms/86400000),hours=Math.ceil(ms/3600000);const dayWord=days%100>=11&&days%100<=14?'дней':days%10===1?'день':days%10>=2&&days%10<=4?'дня':'дней';return `${names[wallet.plan]||'Тариф'} · ${ms<86400000?`осталось ${hours} ч`:`осталось ${days} ${dayWord}`}`}
export function downloadLabel(wallet){if(!wallet)return '';if(wallet.downloadLimit===null)return 'Скачивания без ограничений';if(!Number.isFinite(wallet.downloadLimit)||!Number.isFinite(wallet.downloadUsed))return '';return `Скачивания: ${wallet.downloadUsed} из ${wallet.downloadLimit}`}
export async function startCheckout(kind,amount,{checkoutWindow}={}){
 const order=await api('orders',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({kind,amount,termsVersion:2})});
 if(order.status==='paid'||order.status==='test_paid'){checkoutWindow?.close();window.dispatchEvent(new Event('billing-updated'));return order.status}
 let url;try{url=new URL(order.confirmationUrl)}catch{throw Error('Не удалось открыть платёжную страницу.')}
 if(url.protocol!=='https:'||url.username||url.password||url.port||!['yookassa.ru','yoomoney.ru'].some(h=>url.hostname===h||url.hostname.endsWith('.'+h)))throw Error('Не удалось открыть платёжную страницу.');
 if(checkoutWindow){checkoutWindow.opener=null;checkoutWindow.location.replace(url.href)}else window.location.assign(url.href);return 'redirecting';
}
function PaymentReturn({user,openAccount}){
 const [message,setMessage]=useState(''),[attempt,setAttempt]=useState(0),[dismissed,setDismissed]=useState(false),[confirmed,setConfirmed]=useState(false);
 const id=new URLSearchParams(window.location.search).get('payment_return');
 const dismiss=()=>{const url=new URL(window.location.href);if(url.searchParams.get('payment_return')===id){url.searchParams.delete('payment_return');window.history.replaceState(null,'',url)}setDismissed(true)};
 const owner=user?.email;
 useEffect(()=>{
  if(!id||!/^[0-9a-f-]{36}$/i.test(id)||!owner||dismissed||confirmed)return;
  const controller=new AbortController();
  const {signal}=controller;
  let timer,count=0;
  setMessage('');
  const check=async()=>{
   try{
    const result=await api('orders/'+encodeURIComponent(id),{signal});
    if(signal.aborted)return;
    if(result.status==='test_paid'||result.status==='paid'){
     setMessage(result.status==='test_paid'?'Тестовый платёж прошёл. Реальный тариф не изменён.':'Платёж подтверждён.');
     setConfirmed(true);
     window.dispatchEvent(new Event('billing-updated'));
    }else if(result.status==='canceled')setMessage('Платёж отменён.');
    else if(result.status==='pending'&&++count<7){
     // Only poll a confirmed pending state. Transport retries belong to the server.
     timer=setTimeout(check,1000+Math.floor(Math.random()*Math.min(5000,500*2**count)));
    }else setMessage('Подтверждение ещё обрабатывается. Проверьте статус позже.');
   }catch{
    if(!signal.aborted)setMessage('Не удалось проверить платёж. Попробуйте ещё раз позже.');
   }
  };
  check();
  return()=>{controller.abort();clearTimeout(timer)};
 },[id,owner,attempt,dismissed,confirmed]);
 useEffect(()=>{if(!confirmed||dismissed)return;const timer=setTimeout(()=>{const url=new URL(window.location.href);if(url.searchParams.get('payment_return')===id){url.searchParams.delete('payment_return');window.history.replaceState(null,'',url)}setDismissed(true)},2000);return()=>clearTimeout(timer)},[confirmed,dismissed,id]);
 if(dismissed||!id||!/^[0-9a-f-]{36}$/i.test(id))return null;
 return <div className="payment-return" role="status">{!user?<>Войдите, чтобы проверить статус платежа. <button type="button" onClick={openAccount}>Войти</button></>:<>{message||'Проверяем платёж…'} {message&&!confirmed&&<button type="button" onClick={()=>setAttempt(n=>n+1)}>Проверить ещё раз</button>}</>} <button type="button" onClick={dismiss}>Закрыть</button></div>
}
export function BillingAccount({status,onViewPricing}){const pricingLink=<a href="/#pricing" onClick={e=>{if(onViewPricing&&!e.ctrlKey&&!e.metaKey&&!e.shiftKey&&!e.altKey){e.preventDefault();onViewPricing()}}}>Посмотреть тарифы</a>;if(!status)return <section className="billing-account" aria-label="Тариф"><h3>Тариф</h3><p role="status">Загружаем информацию о тарифе…</p></section>;if(!status.enabled||!status.user)return <section className="billing-account" aria-label="Тариф"><h3>Тариф</h3><p>{status.unavailable?'Не удалось загрузить тариф. Попробуйте позже.':'Информация о тарифе пока недоступна.'}</p>{pricingLink}</section>;const wallet=status.user;const names={daily:'Дневной',monthly:'Месячный',yearly:'Годовой'};
 return <section className="billing-account">{status.testMode&&<p>Тестовый режим: реальные платежи отключены.</p>}<div className="billing-account-heading"><span>Текущий тариф</span><strong>{wallet.plan?names[wallet.plan]:'Бесплатный'}</strong></div>{wallet.plan?<p>{planLabel(wallet)}. {downloadLabel(wallet)}. Действует до {new Date(wallet.expires).toLocaleString('ru-RU')}.</p>:<p>{downloadLabel(wallet)}. {wallet.freeRemaining?'Доступно одно бесплатное скачивание.':'Бесплатное скачивание использовано. Выберите тариф для следующих документов.'}</p>}{wallet.queued>0&&<p>Тарифов в очереди: {wallet.queued}.</p>}{wallet.review&&<p>После возврата доступ приостановлен до проверки. Обратитесь в поддержку.</p>}{pricingLink}</section>
}
export function Pricing({user,openAccount,onStartFree,checkoutInNewTab=false,showFree=!checkoutInNewTab}){const [status]=useBillingStatus(),[busy,setBusy]=useState(''),[message,setMessage]=useState(''),headingId=useId();const enabled=status?.enabled===true;
 const buy=async kind=>{setMessage('');if(!user){openAccount();return}const checkoutWindow=checkoutInNewTab?window.open('','_blank'):null;if(checkoutInNewTab&&!checkoutWindow){setMessage('Разрешите открытие новой вкладки для оплаты и попробуйте ещё раз.');return}setBusy(kind);try{const result=await startCheckout(kind,undefined,{checkoutWindow});setMessage(result==='test_paid'?'Тестовый платёж прошёл. Реальный тариф не изменён.':result==='paid'?'Тариф подключён.':checkoutInNewTab?'Оплата открыта в новой вкладке. После оплаты вернитесь и скачайте документ.':'Ожидаем подтверждения платежа.')}catch(e){checkoutWindow?.close();setMessage(e.message||'Платёж не завершён.')}finally{setBusy('')}};
 return <section className="home-pricing" id={checkoutInNewTab?undefined:'pricing'} aria-labelledby={headingId}>
  {!checkoutInNewTab&&<PaymentReturn user={user} openAccount={openAccount}/>}
  <div className="pricing-heading"><h2 id={headingId}>Выберите удобный тариф</h2><p>Начните с бесплатного скачивания или выберите тариф для дальнейшей работы.</p></div>
  {!enabled&&<p className="pricing-availability" role="status">{!status?'Проверяем доступность оплаты. Тарифы можно посмотреть ниже.':status.unavailable?'Не удалось проверить доступность оплаты. Попробуйте позже.':'Покупка тарифов и скачивание временно недоступны. Попробуйте позже.'}</p>}
  {enabled&&status.testMode&&<p className="pricing-availability" role="status">Тестовый режим: реальные платежи отключены.</p>}
  <div className={'pricing-grid'+(showFree?' pricing-grid-four':'')}>
   {showFree&&<article className="pricing-plan"><h3>Бесплатный</h3><p className="pricing-price">0 ₽</p><p>Чтобы попробовать сервис.</p><ul><li>Одно скачивание на аккаунт</li><li>До 10 подписей и печатей в аккаунте</li><li>Нужен вход в аккаунт</li></ul>{!user?<button type="button" onClick={openAccount}>Начать бесплатно</button>:status?.user?.freeRemaining?(onStartFree?<button type="button" onClick={onStartFree}>Открыть документ</button>:<span className="pricing-coming">Доступно одно скачивание</span>):<span className="pricing-coming">{status?.user?'Уже использовано':status?.unavailable?'Не удалось проверить':'Проверяем доступность…'}</span>}</article>}
   <article className="pricing-plan"><h3>Дневной</h3><p className="pricing-price">50 ₽ <span>/ 24 часа</span></p><p>Для работы с документами в течение дня.</p><ul><li>До 50 скачиваний</li><li>До 20 подписей и печатей в аккаунте</li><li>Без автопродления</li></ul>{enabled?<button type="button" disabled={!!busy} onClick={()=>buy('daily')}>{busy==='daily'?'Ожидаем…':'Выбрать тариф'}</button>:<span className="pricing-coming">{status?'Временно недоступно':'Проверяем…'}</span>}</article>
   <article className="pricing-plan pricing-plan-monthly"><span className="pricing-recommendation">Рекомендуем</span><h3>Месячный</h3><p className="pricing-price">249 ₽ <span>/ 30 дней</span></p><p>Для документов, которые появляются регулярно.</p><ul><li>До 250 скачиваний</li><li>До 20 подписей и печатей в аккаунте</li><li>Без автопродления</li></ul>{enabled?<button type="button" disabled={!!busy} onClick={()=>buy('monthly')}>{busy==='monthly'?'Ожидаем…':'Выбрать тариф'}</button>:<span className="pricing-coming">{status?'Временно недоступно':'Проверяем…'}</span>}</article>
   <article className="pricing-plan featured"><h3>Годовой</h3><p className="pricing-price">1 499 ₽ <span>/ 365 дней</span></p><p>Для работы с документами в течение года.</p><ul><li>До 2500 скачиваний</li><li>До 100 подписей и печатей в аккаунте</li><li>Без автопродления</li></ul>{enabled?<button type="button" disabled={!!busy} onClick={()=>buy('yearly')}>{busy==='yearly'?'Ожидаем…':'Выбрать тариф'}</button>:<span className="pricing-coming">{status?'Временно недоступно':'Проверяем…'}</span>}</article>
  </div><p className="pricing-queue-note">{!checkoutInNewTab&&'Бесплатное скачивание доступно один раз на аккаунт и сохраняется, пока действует платный тариф. '}Новый оплаченный тариф начнётся после окончания текущего или использования его лимита.</p>{message&&<p className="pricing-notice" role="status">{message}</p>}
 </section>
}
export function PricingDialog({dialogRef,user,openAccount,onClose,showFree=false}){return <dialog ref={dialogRef} className="editor-pricing-dialog" aria-label="Тарифы" onClose={onClose}><button type="button" className="editor-pricing-close" onClick={()=>dialogRef.current.close()} aria-label="Закрыть">×</button><p className="editor-pricing-intro">{showFree?'Выберите подходящий тариф. Оплата откроется в новой вкладке — вы сможете вернуться на эту страницу.':'Бесплатное скачивание уже использовано. Выберите тариф, чтобы скачать документ. Оплата откроется в новой вкладке — ваш документ останется здесь.'}</p><Pricing user={user} openAccount={openAccount} checkoutInNewTab showFree={showFree}/></dialog>}
