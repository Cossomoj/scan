"""Host-only security counters. Neither SQLite nor the published summary holds raw log data."""

import collections
import datetime
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import time
from typing import NamedTuple

ROOT = Path('/var/lib/kontorka-monitor')
SOURCES = {'app': 'list-sign-app-1', 'edge': 'list-sign-gateway-1'}
HEALTH = {
    'health_app', 'health_pdf', 'health_converter', 'health_signature', 'health_waf',
    'health_edge', 'health_crs', 'https_api', 'https_admin', 'backup', 'disk',
}
ROUTES = {
    'catalog', 'search', 'auth', 'cart', 'api', 'admin', 'page', 'asset', 'hook',
    'files', 'login', 'webhook', 'billing', 'health', 'other',
}
RULES = {
    'app': {'rate', 'read_body', 'method', 'source', 'url_size', 'path', 'private_path',
            'api_path', 'origin', 'encoding', 'size', 'format', 'appsec',
            'appsec_observed', 'appsec_unavailable'},
    'edge': {'scan_ban', 'scan_block', 'rate', 'private_path', 'crs_observed',
             'crs_block', 'crs_unavailable', 'geo_block', 'geo_unavailable', 'invalid', 'busy'},
}
BILLING = {
    'YooKassa settings verification failed', 'YooKassa settings check failed',
    'YooKassa refund reconciliation failed', 'YooKassa payment reconciliation failed',
    'YooKassa receipt status failed', 'YooKassa receipt requires manual verification',
    'YooKassa receipt registration timed out', 'YooKassa receipt rejected',
    'YooKassa receipt processing failed', 'YooKassa background processing failed',
    'Plan activation failed',
}
DAY = 86400


class Traffic(NamedTuple):
    code: str
    requests: int
    blocked: int
    geo_blocked: int


def atomic_json(path, value, mode=0o600):
    fd, temp = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as writer:
            json.dump(value, writer, separators=(',', ':'), sort_keys=True)
            writer.flush()
            os.fsync(writer.fileno())
        os.chmod(temp, mode)
        os.replace(temp, path)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


def classify(source, text):
    if source == 'app':
        if text == 'backup_folder_public':
            return 'backup_public', 'admin', False, 1
        if text in BILLING:
            return 'billing_error', 'billing', False, 1
    try:
        obj = json.loads(text)
    except (ValueError, RecursionError):
        return None
    if not isinstance(obj, dict):
        return None
    event = obj.get('event')
    if source == 'edge' and event == 'edge_traffic':
        code = obj.get('country')
        counts = obj.get('count'), obj.get('blocked'), obj.get('geoBlocked')
        if (not isinstance(code, str) or len(code) != 2 or not all('A' <= c <= 'Z' for c in code)
                or not all(type(n) is int for n in counts)):
            return None
        requests, blocked, geo = counts
        if not (1 <= requests <= 10000000 and 0 <= geo <= blocked <= requests):
            return None
        return Traffic(code, requests, blocked, geo)
    if source == 'app':
        if event == 'admin.request' and obj.get('status') in (401, 403, 429):
            return 'admin_denied', 'admin', True, 1
        if event == 'account.assets_rate_limited':
            return 'assets_rate', 'api', True, 1
        if event == 'request_failed':
            return 'request_failed', 'api', False, 1
    if event != ('edge_guard' if source == 'edge' else 'request_guard'):
        return None
    rule, route = obj.get('rule'), obj.get('route')
    if not isinstance(rule, str) or rule not in RULES[source]:
        return None
    if not isinstance(route, str) or route not in ROUTES:
        route = 'other'
    count = obj.get('count', 1) if source == 'edge' else 1
    if type(count) is not int or not 1 <= count <= 10000000:
        return None
    blocked = rule not in ('appsec_observed', 'crs_observed', 'appsec_unavailable', 'geo_unavailable')
    if rule == 'crs_unavailable':
        blocked = obj.get('status') == 503
    return rule, route, blocked, count


def docker_logs(source, start, end):
    # Bound runtime and stream lines, including container stderr. Do not pipe raw data to the journal.
    cmd = ['timeout', '15s', 'docker', 'logs', '--timestamps', '--since', str(start-1),
           '--until', str(end), SOURCES[source]]
    with subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as proc:
        for line in proc.stdout:
            if len(line) <= 8192:
                yield line.decode('utf-8', 'replace')
        if proc.wait():
            raise OSError('log source unavailable')


def collect(db, source, end, lines):
    # The cursor and counts commit together. An overlapping query can only add
    # entries in [previous successful cutoff, new cutoff), even across restarts.
    prev = db.execute('SELECT cutoff,coverage FROM cursors WHERE source=?', (source,)).fetchone()
    if prev and prev[0] >= end:
        return prev[1]
    start = max(end-DAY, prev[0]) if prev else end-DAY
    coverage = prev[1] if prev and prev[0] >= end-DAY else end
    counts = collections.Counter()
    traffic = collections.defaultdict(lambda: [0, 0, 0])

    def flush():
        db.executemany('INSERT INTO events VALUES(?,?,?,?,?,?) '
                       'ON CONFLICT DO UPDATE SET hits=hits+excluded.hits',
                       [(source, *key, n) for key, n in counts.items()])
        counts.clear()
        db.executemany('INSERT INTO traffic VALUES(?,?,?,?,?) ON CONFLICT(ts,code) DO UPDATE SET '
                       'requests=requests+excluded.requests,blocked=blocked+excluded.blocked,geo=geo+excluded.geo',
                       [(*key, *values) for key, values in traffic.items()])
        traffic.clear()

    for line in lines(source, start, end):
        stamp, _, text = line.partition(' ')
        if not stamp.endswith('Z') or len(stamp) < 20:
            continue
        try:
            t = int(datetime.datetime.fromisoformat(stamp[:19]).replace(
                tzinfo=datetime.timezone.utc).timestamp())
        except (ValueError, OverflowError):
            continue
        if not start <= t < end:
            continue
        item = classify(source, text.strip())
        if isinstance(item, Traffic):
            values = traffic[t, item.code]
            values[0] += item.requests
            values[1] += item.blocked
            values[2] += item.geo_blocked
        elif item:
            rule, route, blocked, count = item
            counts[t, rule, route, blocked] += count
        if len(counts) + len(traffic) >= 1000:
            flush()
    flush()
    if source == 'edge':
        first = db.execute('SELECT ts FROM traffic ORDER BY ts LIMIT 1').fetchone()
        if first:
            db.execute("INSERT OR IGNORE INTO monitor VALUES ('trafficStart',?)", first)
    db.execute('INSERT OR REPLACE INTO cursors VALUES(?,?,?)', (source, end, coverage))
    return coverage


def window(db, start, end):
    rules, routes = collections.Counter(), collections.Counter()
    step = 3600 if end-start == DAY else 60
    series = [{'start': ts*1000, 'requests': 0, 'blocked': 0, 'geoBlocked': 0}
              for ts in range(start, end, step)]
    # Guard events keep their historical totals. Traffic also contains gateway
    # refusals, which are used only for the country breakdown to avoid double counting.
    rows = db.execute('SELECT (ts-?)/? AS slot,rule,route,blocked,sum(hits) '
                      'FROM events WHERE ts>=? AND ts<? GROUP BY slot,rule,route,blocked',
                      (start, step, start, end))
    for slot, rule, route, blocked, count in rows:
        rules[rule] += count
        if blocked:
            routes[route] += count
            series[slot]['blocked'] += count
            if rule == 'geo_block':
                series[slot]['geoBlocked'] += count
    countries = {}
    rows = db.execute('SELECT (ts-?)/? AS slot,code,sum(requests),sum(blocked),sum(geo) '
                      'FROM traffic WHERE ts>=? AND ts<? GROUP BY slot,code',
                      (start, step, start, end))
    for slot, code, requests, blocked, geo in rows:
        series[slot]['requests'] += requests
        country = countries.setdefault(code, {'code': code, 'requests': 0, 'blocked': 0, 'geoBlocked': 0})
        country['requests'] += requests
        country['blocked'] += blocked
        country['geoBlocked'] += geo
    top = sorted(countries, key=lambda code: (-countries[code]['requests'], code))[:12]
    for code in ('CN', 'UA'):
        if code not in top:
            countries.setdefault(code, {'code': code, 'requests': 0, 'blocked': 0, 'geoBlocked': 0})
            top.append(code)
    return {
        'requests': sum(point['requests'] for point in series),
        'countries': [countries[code] for code in top], 'series': series,
        'geoBlocked': rules['geo_block'],
        'total': sum(rules.values()), 'blocked': sum(routes.values()),
        'rate': rules['rate'] + rules['assets_rate'],
        'scan': rules['scan_ban'] + rules['scan_block'], 'privatePath': rules['private_path'],
        'observed': rules['appsec_observed'] + rules['crs_observed'],
        'unavailable': rules['appsec_unavailable'] + rules['crs_unavailable'],
        'adminDenied': rules['admin_denied'],
        'errors': sum(rules[k] for k in ('request_failed', 'billing_error', 'backup_public', 'busy')),
        'byRule': dict(rules), 'byRoute': dict(routes),
    }


def anomalies(counts):
    rules = counts['byRule']
    checks = {
        'guard_spike': counts['blocked'] + counts['observed'] >= 40,
        'admin_denied': counts['adminDenied'] >= 5,
        'waf_unavailable': counts['unavailable'],
        'geo_unavailable': rules.get('geo_unavailable'),
        'application_error': rules.get('request_failed') or rules.get('busy'),
        'backup_public': rules.get('backup_public'),
        'billing_error': rules.get('billing_error'),
        'assets_rate': rules.get('assets_rate'),
    }
    return {code for code, fired in checks.items() if fired}


def aggregate(root, health, end, lines=docker_logs):
    public = root / 'public'
    public.mkdir(exist_ok=True)
    public.chmod(0o755)
    alerts = set(health) & HEALTH
    coverage = []
    db = sqlite3.connect(root / 'counts.sqlite')
    try:
        db.executescript('''
          CREATE TABLE IF NOT EXISTS cursors(source TEXT PRIMARY KEY,cutoff INTEGER,coverage INTEGER);
          CREATE TABLE IF NOT EXISTS monitor(key TEXT PRIMARY KEY,value INTEGER);
          CREATE TABLE IF NOT EXISTS events(source TEXT,ts INTEGER,rule TEXT,route TEXT,blocked INTEGER,hits INTEGER,
             PRIMARY KEY(ts,source,rule,route,blocked)) WITHOUT ROWID;
          CREATE TABLE IF NOT EXISTS traffic(ts INTEGER,code TEXT,requests INTEGER,blocked INTEGER,geo INTEGER,
             PRIMARY KEY(ts,code)) WITHOUT ROWID;
        ''')
        with db:
            db.execute('DELETE FROM events WHERE ts<?', (end-DAY,))
            db.execute('DELETE FROM traffic WHERE ts<?', (end-DAY,))
        for source in SOURCES:
            try:
                with db:
                    coverage.append(collect(db, source, end, lines))
            except OSError:
                alerts.add('logs')
        recent = window(db, end-300, end)
        day = window(db, end-DAY, end)
        first_traffic = db.execute("SELECT value FROM monitor WHERE key='trafficStart'").fetchone()
        alerts.update(anomalies(recent))
        # A systemd timer can slip by a few seconds. Check the preceding portion
        # of this interval as well, without shifting the published five-minute window.
        prev = db.execute('SELECT value FROM monitor WHERE key=?', ('lastCheck',)).fetchone()
        if prev and end-600 <= prev[0] < end-300:
            alerts.update(anomalies(window(db, prev[0], prev[0]+300)))
        with db:
            db.execute('INSERT OR REPLACE INTO monitor VALUES(?,?)', ('lastCheck', end))
    finally:
        db.close()
    target = public / 'summary.json'
    previous = {}
    if target.exists():
        previous = json.loads(target.read_text(encoding='utf-8'))
    coverage = max([end-DAY, *coverage]) if coverage else end
    summary = {
        'version': 1, 'updatedAt': end*1000, 'coverageStart': coverage*1000,
        'trafficStart': (first_traffic[0] if first_traffic else end)*1000,
        'complete': 'logs' not in alerts and coverage <= end-DAY,
        'fiveMinutes': recent, 'day': day, 'alerts': sorted(alerts),
        'telegram': previous.get('telegram', 'disabled'),
        'telegramSource': previous.get('telegramSource', 'none'),
    }
    atomic_json(target, summary, 0o644)
    return summary


def main():
    os.umask(0o077)
    try:
        summary = aggregate(ROOT, sys.argv[1:], int(time.time()))
    except Exception:
        print('<3>kontorka monitor:aggregation-failed')
        return 2
    for code in summary['alerts']:
        print('<3>kontorka '+code)
    return 1 if summary['alerts'] else 0


if __name__ == '__main__':
    sys.exit(main())
