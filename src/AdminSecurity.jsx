import React,{useEffect,useState} from 'react';
import './admin-security.css';
import WafDashboard from './WafDashboard.jsx';

const messages={geo_unavailable:'Проверка GeoIP',health_app:'Приложение',health_pdf:'Обработка PDF',health_converter:'Конвертер',
  health_signature:'Обработка подписи',health_waf:'CrowdSec',health_edge:'Шлюз запросов',health_crs:'OWASP CRS',
  https_api:'HTTPS API',https_admin:'HTTPS админки',backup:'Резервная копия',disk:'Свободное место',logs:'Сбор журналов',
  guard_spike:'Всплеск отказов и срабатываний',admin_denied:'Частые отказы при входе в админку',
  waf_unavailable:'Недоступность фильтра',application_error:'Ошибка сервиса',backup_public:'Публичная ссылка на копии',
  billing_error:'Платежи и чеки',assets_rate:'Частое чтение заготовок'};
const telegram={ready:'Чат проверен',pending:'Ожидает проверки',disabled:'Не подключён',error:'Ошибка связи или настроек'};
const stamp=n=>new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Moscow',day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'}).format(n);

function Telegram({state,api,reload}){
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[note,setNote]=useState('');
  async function change(event,remove=false) {
    event.preventDefault();
    const form=event.currentTarget;
    if(remove&&!window.confirm('Отключить уведомления в Telegram и удалить настройки бота?'))return;
    setBusy(true);setError('');setNote('');
    try{
      const data=remove?null:new FormData(form);
      await api('security/telegram',remove?{method:'DELETE'}:{method:'PUT',body:JSON.stringify({
        token:data.get('bot').trim(),chat_id:data.get('chat').trim()
      })});
      if(!remove)form.reset();
      setNote(remove?'Уведомления отключены.':'Настройки сохранены. Монитор проверит доступ к чату в течение пяти минут.');
      reload();
    }catch(e){setError(e.message)}
    finally{setBusy(false)}
  }
  return <section className="admin-section admin-settings security-telegram">
    <div className="security-heading"><h2>Уведомления в Telegram</h2><strong>{telegram[state.telegram]}</strong></div>
    <p>При сбоях и всплеске отказов бот отправит сводку без адресов пользователей, документов и реквизитов. Интервал между сообщениями — не менее 15 минут.</p>
    {state.telegram==='error'&&<p role="alert">Проверьте доступ сервера к Telegram, токен, ID и права бота в чате.</p>}
    {state.canConfigure?<details open={!state.hasConfig}><summary>{state.hasConfig?'Изменить подключение':'Подключить бота'}</summary>
      <p>Создайте бота в <a href="https://t.me/BotFather" target="_blank" rel="noreferrer">@BotFather</a>. Запустите его в личном чате или добавьте в закрытую группу с правом отправки сообщений.</p>
      <form onSubmit={change} autoComplete="off">
        <label>Токен бота<input name="bot" type="password" autoComplete="new-password" maxLength="120" required/></label>
        <label>ID чата<input name="chat" placeholder="Числовой ID, для группы со знаком минус" autoComplete="off" maxLength="21" required/></label>
        <div><button disabled={busy}>Сохранить</button>{state.hasConfig&&<button type="button" disabled={busy} onClick={e=>change(e,true)}>Отключить</button>}</div>
      </form>
    </details>:<p>Подключением управляет оператор сервера.</p>}
    {error&&<p role="alert">{error}</p>}{note&&<p role="status">{note}</p>}
  </section>;
}
export default function AdminSecurity({api}){
  const [state,setState]=useState(null),[error,setError]=useState(''),[rev,setRev]=useState(0),[period,setPeriod]=useState('day');
  useEffect(()=>{
    let active=true;
    const load=()=>api('security').then(result=>{if(active){setState(result);setError('')}}).catch(e=>{if(active)setError(e.message)});
    load();const timer=setInterval(load,state?.geo?.active&&state.geo.revision!==state.geo.active.revision?2500:60000);
    return()=>{active=false;clearInterval(timer)};
  },[api,rev,state?.geo?.revision,state?.geo?.active?.revision]);
  const data=state?.data;
  return <div className="security-report">
    {error&&<p role="alert">{error}</p>}
    {!state&&!error&&<p>Загружаем данные защиты…</p>}
    {state&&!data&&<p>Сводка появится после первого запуска мониторинга.</p>}
    {data&&<>
      <div className="security-heading"><span>Обновлено {stamp(data.updatedAt)} · каждые 5 минут</span>
      <div className="admin-client-tabs" role="group" aria-label="Период статистики">
        {[['fiveMinutes','5 минут'],['day','24 часа']].map(([key,title])=><button type="button" key={key} aria-pressed={key===period} onClick={()=>setPeriod(key)}>{title}</button>)}
      </div></div>
      {data.stale&&<p role="alert">Данные не обновлялись более 12 минут. Проверьте мониторинг на сервере.</p>}
      {data.alerts.length>0&&<p role="alert">Требуют проверки — {data.alerts.map(x=>messages[x]||'Мониторинг').join(', ')}.</p>}
    </>}
    {state&&<WafDashboard state={state} period={period} api={api} reload={()=>setRev(n=>n+1)}/>}
    {state&&<Telegram state={state} api={api} reload={()=>setRev(n=>n+1)}/>}
  </div>;
}
