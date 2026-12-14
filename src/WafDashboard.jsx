import React,{useState} from 'react';
import world from './wafWorld.json';
import './waf.css';

const regions=['CN','UA'];
const names=new Intl.DisplayNames(['ru'],{type:'region'});
const name=code=>code==='XX'?'Не определено':names.of(code);
const format=new Intl.NumberFormat('ru-RU');
const n=v=>format.format(v||0);
const clock=new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Moscow',hour:'2-digit',minute:'2-digit'});
const routes={catalog:'Списки и каталог',search:'Поиск',cart:'Создание заказов',auth:'Вход',login:'Вход в приложение',
  admin:'Админка',files:'Работа с файлами',billing:'Платежи',api:'Остальной API',hook:'Уведомления ЮKassa',
  webhook:'Обработка уведомлений',page:'Страницы',asset:'Ресурсы',health:'Статус сайта',other:'Прочее'};
const modes={observe:'Наблюдение',api:'Блокировка при чтении пользовательского API',read:'Блокировка при чтении API и страниц',enforce:'Блокировка на проверенных маршрутах чтения и записи'};
const metrics=[['requests','Запросы'],['blocked','Все отказы'],['geoBlocked','По GeoIP']];

function TrafficChart({data,period}){
  const [metric,select]=useState('requests'),[cursor,hover]=useState(null);
  const rows=data[period].series;
  const start=metric==='blocked'?data.coverageStart:data.trafficStart;
  const values=rows.map((row,i)=>(rows[i+1]?.start||data.updatedAt)>start||row[metric]>0?row[metric]:null);
  const max=Math.max(1,...values);
  const ticks=[...new Set([max,Math.floor(max/2),0])];
  const index=Math.min(cursor??rows.length-1,rows.length-1);
  const interval=i=>clock.format(rows[i].start)+' – '+clock.format(rows[i+1]?.start||data.updatedAt);
  const label=i=>values[i]===null?'нет данных':n(values[i]);
  return <section className="admin-section waf-trend">
    <div className="waf-line"><h2>Динамика трафика</h2><div className="waf-metrics" role="group" aria-label="График">
      {metrics.map(([key,title])=><button type="button" key={key} aria-pressed={metric===key} onClick={()=>select(key)}>{title}</button>)}
    </div></div>
    {!rows.length?<p>Ожидаем первую сводку трафика.</p>:<>
      <p className="waf-value">{interval(index)} · <b>{label(index)}</b></p>
      <div className="waf-plot" data-series={metric} onMouseLeave={()=>hover(null)}>
        {ticks.map(v=><div key={v} className="waf-gridline" style={{bottom:100*v/max+'%'}}><span>{n(v)}</span></div>)}
        {rows.map((row,i)=><button type="button" key={row.start} className={index===i?'waf-focus':''} aria-label={interval(i)+', '+label(i)}
          onFocus={()=>hover(i)} onClick={()=>hover(i)} onMouseEnter={()=>hover(i)}>
          <span className={values[i]===null?'waf-gap':!values[i]?'waf-zero':''} style={{height:100*values[i]/max+'%'}}/>
        </button>)}
      </div>
      <div className="waf-times">{[0,Math.floor(rows.length/2),rows.length].map(i=><span key={i}>{clock.format(rows[i]?.start||data.updatedAt)}</span>)}</div>
      {values.some(v=>v===null)&&<p>Серым отмечены интервалы до начала учёта.</p>}
    </>}
  </section>;
}

function World({counts,active}){
  const [code,setCode]=useState(null);
  const list=counts?.countries||[];
  const byCode=new Map(list.map(row=>[row.code,row]));
  const marks=[...new Set([...list.filter(row=>row.requests>0).map(row=>row.code),...active?.blocked||[]])].filter(key=>world.centers[key]);
  const highlight=marks.includes(code)?code:marks[0];
  const display=byCode.get(highlight);
  return <section className="admin-section waf-world">
    <div className="waf-line"><h2>География запросов</h2><div className="waf-key"><i/>Трафик<i/>Ограничение</div></div>
    <svg viewBox="0 0 720 300" role="group" aria-label="Страны по IP-адресам запросов">
      <path d={world.land} fill="#dce6f3" fillRule="evenodd"/>
      {marks.map(key=>{
        const row=byCode.get(key),blocked=active?.blocked.includes(key),[x,y]=world.centers[key];
        const radius=key===highlight?7:5;
        return <g key={key} transform={'translate('+x+' '+y+')'} className={blocked?'waf-pin restricted':'waf-pin'}
          tabIndex={0} role="button" aria-label={name(key)+', запросов '+n(row?.requests)} onFocus={()=>setCode(key)}
          onMouseEnter={()=>setCode(key)} onClick={()=>setCode(key)}
          onKeyDown={e=>{if(['Enter',' '].includes(e.key)){e.preventDefault();setCode(key)}}}>
          <circle r={radius+7} opacity=".18"/><circle r={radius} stroke="white" strokeWidth="2"/>
        </g>;
      })}
    </svg>
    <div className="waf-place">{highlight?<><b>{name(highlight)}</b><span>Запросы <strong>{n(display?.requests)}</strong></span><span>Отказы GeoIP <strong>{n(display?.geoBlocked)}</strong></span></>:<span>За этот период данных для карты пока нет.</span>}</div>
    <details className="waf-countries"><summary>Статистика по странам</summary>
      <table><thead><tr><th>Страна</th><th>Запросы</th><th>Шлюз</th><th>GeoIP</th></tr></thead>
        <tbody>{list.map(row=><tr key={row.code}><td>{world.centers[row.code]?
          <button type="button" onClick={()=>setCode(row.code)}>{name(row.code)}</button>:name(row.code)}</td>
          <td>{n(row.requests)}</td><td>{n(row.blocked)}</td><td>{n(row.geoBlocked)}</td></tr>)}</tbody>
      </table>
      <p>До 12 стран по числу запросов, а также Китай и Украина. В отказы шлюза входят отказы GeoIP. Метки на карте обозначают страны, а не адреса пользователей.</p>
    </details>
  </section>;
}

function RegionalRules({geo,counts,api,reload}){
  const [draft,setDraft]=useState(null),[saving,setSaving]=useState(false),[error,setError]=useState('');
  const active=geo?.active,enabled=active?.ready&&!active.degraded;
  const pending=active && geo.revision!==active.revision;
  const editing=draft?.revision===geo?.revision && draft;
  const blocked=editing?.blocked||geo?.blocked||[];
  const dirty=regions.some(c=>blocked.includes(c)!==geo?.blocked?.includes(c));
  const month=active?.month&&new Intl.DateTimeFormat('ru-RU',{month:'long',year:'numeric',timeZone:'UTC'}).format(new Date(active.month+'-01T00:00:00Z'));
  const save=async()=>{
    setSaving(true);setError('');
    try{
      await api('security/geo',{method:'PUT',body:JSON.stringify(editing)});
      setDraft(null);
    }catch(e){setError(e.message)}
    finally{setSaving(false);reload()}
  };
  return <section className="admin-section waf-rules">
    <div className="waf-line"><h2>Правила GeoIP</h2><span className={'waf-status '+(enabled&&!pending&&!active.stale?'':'check')}>
      {pending?'Применение':!enabled?'Нет связи':active.stale?'База устарела':'Активно'}</span></div>
    <p>Включите блокировку для нужных стран. Выбор действует на всём сайте, включая админку.</p>
    {regions.map(c=>{
      const checked=blocked.includes(c),isActive=active?.ready&&active.blocked.includes(c);
      return <div key={c} className="waf-country">
        <span className={'waf-flag '+c} aria-hidden="true">{c==='CN'?'★':''}</span>
        <div><b>{name(c)}</b><small>{!active?.ready?'Нет данных':isActive?'Доступ закрыт':'Доступ открыт'} · отказов {n(counts?.countries.find(r=>r.code===c)?.geoBlocked)}</small></div>
        <button type="button" role="switch" aria-label={'Блокировать · '+name(c)} aria-checked={checked} disabled={!enabled||!!pending||saving||geo.self===c}
          onClick={()=>{setError('');setDraft({revision:geo.revision,blocked:checked?blocked.filter(v=>v!==c):[...blocked,c]})}}><span/></button>
      </div>;
    })}
    {geo?.self&&<p>Нельзя закрыть доступ из страны текущего подключения.</p>}
    {error&&<p role="alert">{error}</p>}
    {draft&&!editing&&<p role="alert">Правила изменились. Проверьте текущий выбор.</p>}
    <div className="waf-actions">
      <button type="button" onClick={save} disabled={!dirty||!enabled||!!pending||saving}>{saving?'Сохранение…':pending?'Применяем…':'Сохранить правила'}</button>
      {dirty&&<button type="button" disabled={saving} onClick={()=>{setDraft(null);setError('')}}>Сбросить</button>}
    </div>
    <p role="status">{pending?'Ожидаем подтверждения шлюза.':dirty?'Есть несохранённые изменения.':!enabled?'Шлюз не подтвердил состояние фильтра.':active.stale?'Проверьте обновление базы стран.':'База IPv4 и IPv6 · '+month}</p>
    <p>Исключения — проверка доступности и уведомления ЮKassa. Если страна неизвестна, правило не применяется.</p>
  </section>;
}
export default function WafDashboard({state,api,reload,period}){
  const {data,geo}=state,counts=data?.[period],byRoute=Object.entries(counts?.byRoute||{}).sort((a,b)=>b[1]-a[1]);
  return <div className="waf-dashboard">
    {counts&&<div className="waf-stats">{[
      ['Всего запросов',counts.requests,'Через веб-шлюз'],['Отклонено',counts.blocked,'Все правила защиты'],
      ['По стране',counts.geoBlocked,'Ограничения GeoIP'],['Автоблокировки',counts.byRule.scan_ban,'За сканирование · 10 мин']
    ].map(([label,value,detail])=><section className="admin-total" key={label}><span>{label}</span><strong>{n(value)}</strong><small>{detail}</small></section>)}</div>}
    <div className="waf-pair">
      <World counts={counts} active={geo?.active?.ready?geo.active:null}/>
      <RegionalRules geo={geo} api={api} counts={counts} reload={reload}/>
    </div>
    <div className="waf-credit">Страна определяется приблизительно. <a href="https://db-ip.com/" target="_blank" rel="noreferrer">IP Geolocation by DB-IP</a> · <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noreferrer">CC BY 4.0</a> · данные преобразованы из CSV. Карта — Natural Earth.</div>
    {counts&&<>
      <TrafficChart data={data} period={period}/>
      <div className="waf-pair">
        <section className="admin-section">
          <h2>Отказы по разделам</h2>
          {byRoute.length?byRoute.map(([key,value])=><div key={key} className="security-row">
            <span>{routes[key]||'Прочее'}</span><progress aria-label={routes[key]||'Прочее'} value={value} max={Math.max(1,counts.blocked)}/><b>{n(value)}</b></div>):<p>За выбранный период отказов не зарегистрировано.</p>}
        </section>
        <section className="admin-section"><h2>Работа фильтров</h2><p>OWASP CRS · {modes[state.mode]||'Режим не указан'}</p>
          <div className="waf-list">{[['Ограничение частоты',counts.rate],['Антисканер',counts.scan],['Отклонено CRS',counts.byRule.crs_block],['Отклонено AppSec',counts.byRule.appsec],['Срабатывания без отказа',counts.observed]].map(([label,v])=>
            <div key={label}><span>{label}</span><b>{n(v)}</b></div>)}</div>
        </section>
      </div>
    </>}
  </div>;
}
