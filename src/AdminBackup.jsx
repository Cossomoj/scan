import React,{useEffect,useState} from 'react';

export default function AdminBackup({api}){
 const [settings,setSettings]=useState(null),[folder,setFolder]=useState('disk:/DB/kontorka'),[token,setToken]=useState(''),[key,setKey]=useState(''),[importKey,setImportKey]=useState(''),[items,setItems]=useState([]),[selected,setSelected]=useState(''),[confirm,setConfirm]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 const [shared,setShared]=useState(false);
 const showList=r=>{setItems(r.items);setShared(!!r.shared)};
 useEffect(()=>{
  if(!key)return;
  const clear=()=>setKey('');
  const timer=setTimeout(clear,30000);
  document.addEventListener('visibilitychange',clear);
  return ()=>{clearTimeout(timer);document.removeEventListener('visibilitychange',clear)};
 },[key]);
 const refresh=async()=>{const s=await api('backups/settings');setSettings(s);setFolder(s.folder);if(s.configured){const r=await api('backups');showList(r)}};
 useEffect(()=>{let active=true;api('backups/settings').then(s=>{if(active){setSettings(s);setFolder(s.folder);if(s.configured)api('backups').then(r=>{if(active)showList(r)}).catch(e=>{if(active)setError(e.message)})}}).catch(e=>{if(active)setError(e.message)});return()=>{active=false}},[api]);
 const perform=async fn=>{setBusy(true);setError('');setNotice('');try{await fn()}catch(e){setError(e.message)}finally{setBusy(false)}};
 const save=e=>{e.preventDefault();perform(async()=>{await api('backups/settings',{method:'PUT',body:JSON.stringify({folder,token})});setToken('');await refresh();setNotice('Яндекс Диск подключён. Копии будут создаваться ежедневно после 03:00 по Москве.')})};
 const create=()=>perform(async()=>{await api('backups',{method:'POST',body:'{}'});await refresh();setNotice('Зашифрованная копия создана.')});
 const restore=e=>{e.preventDefault();perform(async()=>{await api('backups/restore',{method:'POST',body:JSON.stringify({name:selected,confirm})});setNotice('Восстановление началось. Сервис перезапустится; затем потребуется войти снова.');setSelected('');setConfirm('')})};
 const reveal=()=>perform(async()=>{const data=await api('backups/recovery-key');setKey(data.key)});
 const importRecovery=e=>{e.preventDefault();perform(async()=>{await api('backups/recovery-key',{method:'PUT',body:JSON.stringify({key:importKey.trim()})});setImportKey('');setNotice('Ключ восстановления сохранён. Теперь подключите Яндекс Диск.')})};
 return <section className="admin-section admin-settings"><h2>Резервные копии · Яндекс Диск</h2><p>База и ключи сервиса шифруются до отправки. Копирование выполняется ежедневно после 03:00 по Москве; старые копии автоматически не удаляются. Максимальный размер базы — 50 МБ.</p><p>Сохраните ключ восстановления отдельно от сервера и Яндекс Диска: без него после потери сервера открыть копии невозможно.</p>
 {!settings?<p>Загружаем настройки…</p>:<><form onSubmit={save}><label>Путь к папке на вашем Яндекс Диске<input value={folder} onChange={e=>setFolder(e.target.value)} required placeholder="disk:/DB/kontorka"/></label><label>OAuth-токен с доступом к Диску<input type="password" autoComplete="new-password" value={token} onChange={e=>setToken(e.target.value)} required={!settings.configured} placeholder={settings.configured?'Сохранён · оставьте пустым, чтобы не менять':''}/></label><p>Сервис проверит доступ к папке; токен хранится зашифрованным. <a href="https://yandex.ru/dev/disk/rest/" target="_blank" rel="noopener noreferrer">Информация о токене Яндекс Диска</a>.</p><button disabled={busy}>{busy?'Проверяем…':'Подключить Яндекс Диск'}</button></form>
 <p>Последняя копия: {settings.lastSuccess?new Date(settings.lastSuccess).toLocaleString('ru-RU',{timeZone:'Europe/Moscow'}):'ещё не создана'}.</p>{settings.lastError&&<p className="admin-error">Последняя ошибка: {settings.lastError}</p>}{settings.restoreStatus&&<p role="status">{settings.restoreStatus.status==='complete'?'Последнее восстановление завершено. Проверьте оплаты и другие изменения после даты копии.':'Последнее восстановление завершилось с ошибкой; проверьте журнал сервера.'}</p>}
 {settings.configured&&<><button type="button" disabled={busy} onClick={create}>Создать копию сейчас</button><button type="button" disabled={busy} onClick={()=>perform(refresh)}>Обновить список</button><h3>Доступные копии</h3>{items.length?<ul>{items.map(x=><li key={x.name}><span>{x.modified?new Date(x.modified).toLocaleString('ru-RU',{timeZone:'Europe/Moscow'}):x.name}</span> <button type="button" disabled={busy} onClick={()=>{setSelected(x.name);setConfirm('');setError('')}}>Восстановить</button></li>)}</ul>:<p>Резервных копий пока нет.</p>}</>}
 {selected&&<form onSubmit={restore}><h3>Подтвердите восстановление</h3><p>Текущие данные заменятся данными выбранной копии. Регистрации, оплаты и изменения после даты копии могут быть потеряны и потребуют отдельной проверки. Сервис временно перезапустится; все сеансы завершатся. Перед заменой на сервере сохранится локальная страховочная копия.</p><p>Копия: {selected}</p><label>Введите ВОССТАНОВИТЬ<input value={confirm} onChange={e=>setConfirm(e.target.value)} autoComplete="off"/></label><button disabled={busy||confirm!=='ВОССТАНОВИТЬ'}>Восстановить базу</button><button type="button" disabled={busy} onClick={()=>setSelected('')}>Отмена</button></form>}
 <div><button type="button" disabled={busy} onClick={key?()=>setKey(''):reveal}>{key?'Скрыть ключ':'Показать ключ восстановления'}</button>{key&&<><label>Ключ восстановления<input readOnly value={key}/></label><p>Сохраните ключ в защищённом месте. Не отправляйте его вместе с копиями и не публикуйте.</p><button type="button" onClick={()=>setKey('')}>Скрыть ключ</button></>}</div>
 {!settings.configured&&<form onSubmit={importRecovery}><label>Ключ из прежней установки (необязательно)<input type="password" autoComplete="new-password" value={importKey} onChange={e=>setImportKey(e.target.value)}/></label><button disabled={busy||!importKey.trim()}>Использовать ключ</button></form>}</>}
 {shared&&<p className="admin-error" role="alert">У папки резервных копий есть публичная ссылка. Отключите её на Яндекс Диске и обновите список. Для работы сервиса достаточно OAuth.</p>}
 {error&&<p className="admin-error" role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}
 </section>;
}
