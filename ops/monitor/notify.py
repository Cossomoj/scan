"""Send one fixed, aggregated message for newly detected Kontorka incidents."""

import hashlib
import http.client
import ipaddress
import json
import os
from pathlib import Path
import re
import stat
import sys
import time

from aggregate import ROOT, atomic_json

OPERATOR = Path('/etc/kontorka-monitor/telegram.json')
COOLDOWN = 15*60
VERIFY_RETRY = 4*60
LABELS = {
    'health_app': 'Приложение недоступно',
    'health_pdf': 'Проблема с обработкой PDF',
    'health_converter': 'Проблема с конвертером',
    'health_signature': 'Проблема с обработкой подписей',
    'health_waf': 'Проблема с фильтром запросов',
    'health_edge': 'Проблема со шлюзом',
    'health_crs': 'Проблема с движком CRS',
    'https_api': 'Ошибка проверки HTTPS API',
    'https_admin': 'Ошибка проверки HTTPS админки',
    'backup': 'Проверьте срок и размер резервной копии',
    'disk': 'Заполнение диска достигло 85% или проверка недоступна',
    'logs': 'Журналы защиты доступны не полностью',
    'guard_spike': 'Всплеск срабатываний защиты',
    'admin_denied': 'Участились отказы в доступе к админке',
    'waf_unavailable': 'Проверка запросов недоступна',
    'geo_unavailable': 'База GeoIP недоступна. Проверьте блокировку по странам',
    'application_error': 'Ошибка или перегрузка сервиса',
    'backup_public': 'Папка резервных копий доступна публично',
    'billing_error': 'Проверьте обработку платежей и чеков',
    'assets_rate': 'Частое чтение сохранённых заготовок',
}


def parse_config(raw):
    if len(raw) > 512:
        raise ValueError()
    config = json.loads(raw.decode('utf-8'))
    if not isinstance(config, dict) or set(config) != {'token', 'chat_id'}:
        raise ValueError()
    token, chat = config['token'], config['chat_id']
    if not isinstance(token, str) or not re.fullmatch(r'[0-9]{5,16}:[A-Za-z0-9_-]{20,100}', token):
        raise ValueError()
    if type(chat) not in (int, str) or not re.fullmatch(r'-?[1-9][0-9]{0,19}', str(chat)):
        raise ValueError()
    return token, str(chat)


def check_permissions(folder, file, source):
    owner = 0 if source == 'operator' else 1000
    if (not stat.S_ISDIR(folder.st_mode) or folder.st_uid != owner or folder.st_gid != 0
            or (source == 'admin' and stat.S_IMODE(folder.st_mode) != 0o2750)
            or (source == 'operator' and folder.st_mode & 0o022)):
        raise ValueError()
    allowed = (0o600, 0o400) if source == 'operator' else (0o640,)
    if (not stat.S_ISREG(file.st_mode) or file.st_nlink != 1 or file.st_size > 512
            or file.st_uid != owner or file.st_gid != 0 or stat.S_IMODE(file.st_mode) not in allowed):
        raise ValueError()


def read_config(path, source):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    directory = os.open(path.parent, flags | os.O_DIRECTORY)
    try:
        fd = os.open(path.name, flags, dir_fd=directory)
        try:
            check_permissions(os.fstat(directory), os.fstat(fd), source)
            return parse_config(os.read(fd, 513))
        finally:
            os.close(fd)
    finally:
        os.close(directory)


def proxy_address(value):
    # Only an operator may configure a CONNECT relay, never a request or the admin file.
    if not value:
        return None
    pair = re.fullmatch(r'([A-Za-z0-9.-]{1,253}|\[[0-9A-Fa-f:]{2,45}\]):([0-9]{1,5})', value)
    if not pair or not 1 <= int(pair[2]) <= 65535:
        raise ValueError()
    host = pair[1]
    if host.startswith('['):
        host = str(ipaddress.IPv6Address(host[1:-1]))
    elif any(not re.fullmatch(r'[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?', label)
             for label in host.split('.')):
        raise ValueError()
    return host, int(pair[2])


def telegram(config, text=None):
    token, chat = config
    target = 'api.telegram.org'
    # set_tunnel uses the fixed destination for TLS verification and SNI. Only the
    # destination hostname and port go in CONNECT. No redirects or proxy credentials.
    proxy = proxy_address(os.environ.get('KONTORKA_TELEGRAM_PROXY'))
    conn = http.client.HTTPSConnection(*proxy, timeout=6) if proxy else http.client.HTTPSConnection(target, timeout=6)
    try:
        try:
            if proxy:
                conn.set_tunnel(target, 443)
            conn.connect()
        except (OSError, http.client.HTTPException):
            # Nothing has been submitted. A retry after the cooldown is safe.
            return False
        fields = {'chat_id': chat}
        if text is not None:
            fields['text'] = text
        method = 'getChat' if text is None else 'sendMessage'
        payload = json.dumps(fields).encode('utf-8')
        conn.request('POST', '/bot'+token+'/'+method, payload, {'Content-Type': 'application/json'})
        response = conn.getresponse()
        if response.status != 200:
            return False
        result = json.loads(response.read(65536))
        if result.get('ok') is not True:
            return False
        if text is None:
            destination = result.get('result')
            return (isinstance(destination, dict) and type(destination.get('id')) is int
                    and str(destination['id']) == chat)
        return True
    finally:
        conn.close()


def notify(root, now, read=read_config, send=telegram, verify=telegram):
    target = root / 'public' / 'summary.json'
    summary = json.loads(target.read_text(encoding='utf-8'))
    if not now-300 <= summary['updatedAt']//1000 <= now:
        raise ValueError()
    path = root / 'notification.json'
    state = json.loads(path.read_text(encoding='utf-8')) if path.exists() else {}
    source, status = 'none', 'disabled'
    try:
        for source, file in [('operator', OPERATOR), ('admin', root / 'alerts' / 'telegram.json')]:
            try:
                config = read(file, source)
            except FileNotFoundError:
                continue
            break
        else:
            source = 'none'
            if path.exists():
                path.unlink()
            return status

        active = set(summary['alerts']) & LABELS.keys()
        seen = set(state.get('seen', [])) & active
        pending = (set(state.get('pending', [])) & LABELS.keys()) | (active - seen)
        last = state.get('lastAttempt', 0)
        status = 'error' if state.get('failed') else 'ready'
        fingerprint = hashlib.sha256(json.dumps([source, *config]).encode('utf-8')).hexdigest()
        if state.get('verified') != fingerprint:
            # Save the pending incidents before probing. getChat never sends a message.
            status = 'error'
            retry_at = state.get('retryAt', 0) if state.get('unverified') == fingerprint else 0
            atomic_json(path, {'lastAttempt': last, 'seen': sorted(seen), 'pending': sorted(pending),
                               'unverified': fingerprint, 'retryAt': retry_at if retry_at > now else now+VERIFY_RETRY})
            if retry_at > now or not verify(config):
                return status
            status = 'ready'
        proxy_address(os.environ.get('KONTORKA_TELEGRAM_PROXY'))
        if pending and now-last >= COOLDOWN:
            # Persist the claim before network I/O. If the response is lost, the
            # same incident will not be sent twice. Retry explicit rejections only.
            text = 'Конторка. События мониторинга\n' + '\n'.join('• '+LABELS[k] for k in sorted(pending))
            last = now
            atomic_json(path, {'lastAttempt': last, 'seen': sorted(active),
                               'verified': fingerprint, 'failed': True})
            if send(config, text):
                seen, pending, status = active, set(), 'ready'
            else:
                status = 'error'
        atomic_json(path, {'lastAttempt': last, 'seen': sorted(seen), 'verified': fingerprint,
                           'pending': sorted(pending), 'failed': status == 'error'})
    except Exception:
        # Never print exceptions containing bot URLs, replies, credentials or file data.
        status = 'error'
    finally:
        summary.update(telegramSource=source, telegram=status)
        atomic_json(target, summary, 0o644)
    return status


def main():
    os.umask(0o077)
    try:
        if notify(ROOT, int(time.time())) != 'error':
            return 0
    except Exception:
        pass
    print('<3>kontorka monitor:notification-failed')
    return 1


if __name__ == '__main__':
    sys.exit(main())
