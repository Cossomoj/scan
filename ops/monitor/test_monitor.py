"""Synthetic fixtures only. No Docker daemon, real credentials or network calls."""

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import sqlite3
import stat
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import aggregate
import notify


def log(t, event):
    stamp = datetime.fromtimestamp(t, timezone.utc).strftime('%Y-%m-%dT%H:%M:%S')
    return stamp + '.123456789Z ' + (event if isinstance(event, str) else json.dumps(event))


@patch.dict(os.environ, {'KONTORKA_TELEGRAM_PROXY':''})
class Monitor(unittest.TestCase):
    def setUp(self):
        deny_network = patch('socket.create_connection', side_effect=AssertionError('unexpected network'))
        deny_network.start()
        self.addCleanup(deny_network.stop)
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.now = 1800000000
        self.entries = {'app': [], 'edge': []}

    def run_checks(self, *alerts):
        # Return the entire data set on every invocation, even older and future entries.
        return aggregate.aggregate(self.root, alerts, self.now, lambda src, *_: self.entries[src])

    def summary(self):
        return json.loads((self.root / 'public' / 'summary.json').read_text(encoding='utf-8'))

    def test_existing_database_retains_guard_history_without_inventing_traffic(self):
        db = sqlite3.connect(self.root / 'counts.sqlite')
        try:
            db.executescript('''
                CREATE TABLE events(source TEXT,ts INTEGER,rule TEXT,route TEXT,blocked INTEGER,hits INTEGER,
                     PRIMARY KEY(ts,source,rule,route,blocked)) WITHOUT ROWID;
                CREATE TABLE cursors(source TEXT PRIMARY KEY,cutoff INTEGER,coverage INTEGER);
                CREATE TABLE monitor(key TEXT PRIMARY KEY,value INTEGER);
            ''')
            db.execute("INSERT INTO events VALUES('edge',?,'scan_ban','api',1,21)", (self.now-86400,))
            db.execute("INSERT INTO cursors VALUES('edge',?,?)", (self.now-300, self.now-86400))
            db.commit()
        finally:
            db.close()
        traffic = {'event':'edge_traffic','count':3,'country':'CN','geoBlocked':2,'blocked':3}
        self.entries['edge'] = [
            log(self.now-301, traffic),  # before the previous cutoff
            log(self.now-300, traffic),
            log(self.now-300, traffic),
            log(self.now-300, {'event':'edge_guard','rule':'geo_block','route':'page','count':4,'status':403}),
            log(self.now-300, {'event':'edge_guard','rule':'rate','route':'api','count':2}),
            log(self.now-240, {**traffic,'country':'RU','blocked':0,'geoBlocked':0,'count':19}),
            log(self.now-1, {'event':'edge_guard','rule':'geo_unavailable','route':'other','status':0}),
            log(self.now, traffic),
        ]
        self.entries['app'] = [log(self.now-10, {'event':'request_guard','rule':'origin','route':'api'})]
        result = self.run_checks()
        self.assertEqual(self.run_checks(), result)
        self.assertEqual(result['trafficStart'], (self.now-300)*1000)
        self.assertEqual(result['alerts'], ['geo_unavailable'])
        self.assertIn('geo_unavailable', notify.LABELS)
        recent = result['fiveMinutes']
        self.assertEqual(recent['countries'], [
            {'code':'RU','requests':19,'blocked':0,'geoBlocked':0},
            {'code':'CN','requests':6,'blocked':6,'geoBlocked':4},
            {'code':'UA','requests':0,'blocked':0,'geoBlocked':0},
        ])
        self.assertEqual(recent['blocked'], 7)
        self.assertEqual(recent['total'], 8)
        self.assertEqual(recent['geoBlocked'], 4)
        self.assertEqual(recent['requests'], 25)
        self.assertEqual([p['requests'] for p in recent['series']], [6,19,0,0,0])
        self.assertEqual([p['geoBlocked'] for p in recent['series']], [4,0,0,0,0])
        self.assertEqual([p['blocked'] for p in recent['series']], [6,0,0,0,1])
        day = result['day']
        self.assertEqual(day['blocked'], 28)
        self.assertEqual(day['series'][0], {'start':(self.now-86400)*1000, 'requests':0,
                                            'blocked':21,'geoBlocked':0})
        for stats, length, step in [(day,24,3600), (recent,5,60)]:
            self.assertEqual(len(stats['series']), length)
            self.assertEqual([point['start'] for point in stats['series']],
                             [(self.now-n*step)*1000 for n in range(length,0,-1)])
            for key in ['requests','blocked','geoBlocked']:
                self.assertEqual(sum(p[key] for p in stats['series']), stats[key])
        self.now += 1
        next_check = self.run_checks()
        self.assertEqual(next_check['trafficStart'], result['trafficStart'])
        self.assertEqual(next_check['day']['requests'], 28)
        self.assertEqual(next_check['day']['blocked'], 7)
        self.assertEqual(next_check['fiveMinutes']['requests'], 22)
        self.now += 86400
        expired = self.run_checks()
        self.assertEqual(expired['day']['requests'], 0)
        self.assertEqual(expired['trafficStart'], result['trafficStart'])

    def test_top_countries_rejects_malformed_counts_without_persisting_user_fields(self):
        traffic = {'event':'edge_traffic','count':1,'country':'UA','geoBlocked':0,'blocked':0}
        for bad in [
            {'count':0},{'count':True},{'count':10000001},{'count':'9'},
            {'country':'uk'},{'country':'USA'},{'country':'ЯА'},{'country':['CN']},
            {'blocked':-1},{'blocked':2},{'geoBlocked':1},{'geoBlocked':0.0},
        ]:
            self.entries['edge'].append(log(self.now-1, {**traffic,**bad}))
        self.entries['app'].append(log(self.now-1, traffic))
        empty = self.run_checks()
        self.assertEqual(empty['day']['requests'], 0)
        self.assertEqual(empty['trafficStart'], self.now*1000)
        codes = 'XX RU FR DE CA US NZ JP IT AU PT IN AZ'.split()
        for index, code in enumerate(codes):
            self.entries['edge'].append(log(self.now, {**traffic,'country':code,'count':100-index,
                                                       'email':'private-identity','ip':'192.0.2.1'}))
        self.entries['edge'].extend([log(self.now, traffic),log(self.now, {**traffic,'country':'CN'})])
        self.now += 1
        result = self.run_checks()
        self.assertEqual(result['day']['requests'], sum(100-i for i in range(len(codes)))+2)
        self.assertEqual([row['code'] for row in result['day']['countries']], codes[:12]+['CN','UA'])
        self.assertEqual(result['day']['total'], 0)
        self.assertEqual(result['alerts'], [])
        for path in self.root.rglob('*'):
            if path.is_file():
                self.assertNotIn(b'private-identity', path.read_bytes())
                self.assertNotIn(b'192.0.2.1', path.read_bytes())

    def test_traffic_and_guard_cursors_roll_back_together_on_failed_log_stream(self):
        traffic = {'event':'edge_traffic','count':2,'country':'XX','geoBlocked':0,'blocked':0}
        self.entries['edge'] = [log(self.now-n, traffic) for n in range(1,1002)]

        def interrupted(src, *_):
            yield from self.entries[src]
            if src == 'edge':
                raise OSError()

        result = aggregate.aggregate(self.root, [], self.now, interrupted)
        self.assertEqual(result['day']['requests'], 0)
        self.assertIn('logs', result['alerts'])
        fixed = self.run_checks()
        self.assertEqual(fixed['day']['requests'], 2002)
        self.assertEqual(fixed['trafficStart'], (self.now-1001)*1000)

    def test_multiple_sources_watermark_rollover_same_timestamp_and_redaction(self):
        self.entries['edge'] = [
            log(self.now-300, {'event':'edge_guard', 'rule':'scan_ban', 'route':'page', 'count':41}),
            log(self.now-2, {'event':'edge_guard', 'rule':'crs_observed', 'route':'api', 'status':0}),
            log(self.now-2, {'event':'edge_guard', 'rule':'crs_unavailable', 'route':'api', 'status':503}),
            log(self.now-2, {'event':'edge_guard', 'rule':'crs_unavailable', 'route':'api', 'status':0}),
            log(self.now-2, {'event':'edge_guard', 'rule':'invalid', 'route':'api', 'count':True}),
            log(self.now-2, {'event':'edge_guard', 'rule':'busy', 'route':'api', 'count':10000001}),
            log(self.now-2, {'event':'edge_guard', 'rule':'scan_block', 'route':'private-field'}),
            log(self.now, {'event':'edge_guard', 'rule':'invalid', 'route':'page'}),
        ]
        denied = {'event':'admin.request','status':401,'requestId':'private-trace','route':'private-url'}
        self.entries['app'] = [log(self.now-1, denied)]*5 + [
            log(self.now-301, 'YooKassa receipt rejected'),
            log(self.now-86401, 'backup_folder_public'),
            log(self.now-1, {'event':'request_guard', 'rule':'private_path', 'route':'page',
                              'ip':'192.0.2.1','email':'private-name@example.com'}),
            log(self.now-1, {'event':'account.assets_rate_limited'}),
            log(self.now-1, {'event':'request_guard', 'rule':'appsec_observed','route':'api'}),
            log(self.now-1, {'event':'request_guard', 'rule':'private-rule', 'route':'page'}),
            log(self.now-1, 'private-text'),
        ]
        first = self.run_checks('https_admin', 'private-data')
        counts = first['fiveMinutes']
        self.assertEqual(counts['scan'], 42)
        self.assertEqual(counts['adminDenied'], 5)
        self.assertEqual(counts['observed'], 2)
        self.assertEqual(counts['unavailable'], 2)
        self.assertEqual(counts['total'], 53)
        self.assertEqual(counts['blocked'], 50)
        self.assertEqual(counts['byRoute'], {'page':42, 'other':1, 'admin':5, 'api':2})
        self.assertEqual(first['day']['total'], 54)
        self.assertCountEqual(first['alerts'], [
            'guard_spike','admin_denied','assets_rate','waf_unavailable','https_admin',
        ])
        self.assertFalse(first['complete'])
        self.assertEqual(self.run_checks('https_admin'), first)
        self.now += 1
        second = self.run_checks()
        self.assertEqual(second['day']['total'], 55)
        self.assertEqual(second['fiveMinutes']['total'], 13)
        self.assertNotIn('guard_spike', second['alerts'])
        for path in self.root.rglob('*'):
            if path.is_file():
                self.assertNotIn(b'private-', path.read_bytes())
                self.assertNotIn(b'192.0.2.1', path.read_bytes())
        self.now += 86400
        last = self.run_checks()
        self.assertEqual(last['day']['total'], 0)
        self.assertTrue(last['complete'])

    def test_failure_does_not_skip_or_recount_events(self):
        self.entries['edge'] = [log(self.now-1, {'event':'edge_guard', 'rule':'busy', 'route':'api'})]
        self.entries['app'] = [log(self.now-1, {'event':'request_failed'})]

        def interrupted(src, *_):
            yield from self.entries[src]
            if src == 'edge':
                raise OSError('private-error')

        partial = aggregate.aggregate(self.root, [], self.now, interrupted)
        self.assertIn('logs', partial['alerts'])
        self.assertEqual(partial['day']['total'], 1)
        self.now += 5
        full = self.run_checks()
        self.assertEqual(full['day']['total'], 2)
        self.assertEqual(full['fiveMinutes']['errors'], 2)
        self.assertNotIn('logs', full['alerts'])

    def test_timer_jitter_detects_events_outside_the_exact_last_five_minutes(self):
        self.run_checks()
        self.entries['app'] = [log(self.now+1, 'YooKassa receipt rejected')]
        self.now += 310
        summary = self.run_checks()
        self.assertIn('billing_error', summary['alerts'])
        self.assertEqual(summary['fiveMinutes']['total'], 0)
        self.assertEqual(summary['day']['total'], 1)

    def test_config_ownership_and_size(self):
        folder = SimpleNamespace(st_uid=1000,st_gid=0,st_mode=stat.S_IFDIR|0o2750)
        file = SimpleNamespace(st_uid=1000,st_gid=0,st_mode=stat.S_IFREG|0o640,st_size=100,st_nlink=1)
        notify.check_permissions(folder, file, 'admin')
        for change in ({'st_size':513}, {'st_gid':1000}, {'st_mode':stat.S_IFREG|0o644},
                       {'st_mode':stat.S_IFLNK|0o640}, {'st_mode':stat.S_IFIFO|0o640}, {'st_nlink':2}):
            with self.assertRaises(ValueError):
                notify.check_permissions(folder, SimpleNamespace(**{**vars(file), **change}), 'admin')
        with self.assertRaises(ValueError):
            notify.check_permissions(folder, file, 'operator')
        config = {'token':'123456:'+'x'*32,'chat_id':'-10000'}
        self.assertEqual(notify.parse_config(json.dumps(config).encode()), (config['token'],'-10000'))
        for invalid in ({'chat_id':'invalid'}, {'token':'abc'}, {'token':config['token']+'/redirect'},
                        {'chat_id':False}, {'extra':'unknown'}, {'token':'x'*513}):
            with self.assertRaises(ValueError):
                notify.parse_config(json.dumps({**config,**invalid}).encode())

    def test_priority_disabled_invalid_and_antispam(self):
        available, calls = {}, []

        def read(_, source):
            if source not in available:
                raise FileNotFoundError()
            if not available[source]:
                raise ValueError('private-error')
            return ('private-token','12345')

        def send(config, message):
            calls.append(message)
            return True

        def check(*alerts):
            self.run_checks(*alerts)
            return notify.notify(self.root, self.now, read, send, verify=lambda *_: True)

        self.assertEqual(check('backup'), 'disabled')
        self.assertEqual(self.summary()['telegramSource'], 'none')
        available.update(operator=False,admin=True)
        self.assertEqual(check('backup'), 'error')
        self.assertEqual(self.summary()['telegramSource'], 'operator')
        self.assertEqual(calls, [])
        del available['operator']
        self.assertEqual(check('backup'), 'ready')
        self.assertEqual(self.summary()['telegramSource'], 'admin')
        self.assertEqual(check('backup'), 'ready')
        self.now += 300
        self.assertEqual(check('backup', 'disk'), 'ready')
        self.assertEqual(len(calls), 1)
        self.now += 600
        self.assertEqual(check('backup', 'disk'), 'ready')
        self.assertEqual(len(calls), 2)
        self.assertIn(notify.LABELS['disk'], calls[1])
        self.assertNotIn(notify.LABELS['backup'], calls[1])
        self.now += 1000
        check('backup', 'disk')
        self.assertEqual(len(calls), 2)
        check()
        check('backup')
        self.assertEqual(len(calls), 3)
        for file in self.root.rglob('*.json'):
            self.assertNotIn(b'private-', file.read_bytes())
        self.assertNotIn('private-', str(calls))

    def test_rejection_retries_but_lost_response_cannot_send_duplicate(self):
        calls = []

        def send(*_):
            calls.append(1)
            if len(calls) == 1:
                return False
            raise OSError('private-token')

        for offset in (0, 300, 600, 900, 1200):
            self.now += offset
            self.run_checks('disk')
            self.assertEqual(notify.notify(self.root, self.now, lambda *_: ('token','1'), send,
                                           verify=lambda *_: True), 'error')
        self.assertEqual(len(calls), 2)
        self.assertNotIn('private-token', str(self.summary()))

    @patch('notify.http.client.HTTPSConnection')
    def test_transport_has_a_fixed_target_and_checks_the_json_response(self, connection):
        response = connection.return_value.getresponse.return_value
        response.status = 200
        response.read.return_value = b'{"ok":false}'
        self.assertFalse(notify.telegram(('synthetic', '12345'), 'example'))
        connection.assert_called_once_with('api.telegram.org',timeout=6)
        self.assertEqual(connection.return_value.request.call_args.args[:2],
                         ('POST', '/botsynthetic/sendMessage'))
        response.read.return_value = b'{"ok":true}'
        self.assertTrue(notify.telegram(('synthetic', '12345'), 'example'))

    @patch('notify.http.client.HTTPSConnection')
    def test_verify_once_without_messages_and_recheck_configuration_changes(self, connection):
        config = ('synthetic-secret', '-543210')
        transport = connection.return_value
        response = transport.getresponse.return_value
        response.status = 200
        response.read.return_value = b'{"ok":true,"result":{"id":-543210,"name":"private-chat"}}'

        def read(_, source):
            if source == 'operator':
                raise FileNotFoundError()
            return config

        def check(*alerts):
            self.run_checks(*alerts)
            return notify.notify(self.root, self.now, read)

        self.assertEqual(check(), 'ready')
        self.assertEqual(self.summary()['telegramSource'], 'admin')
        self.assertEqual(transport.request.call_count, 1)
        self.assertTrue(transport.request.call_args.args[1].endswith('/getChat'))
        self.assertEqual(json.loads(transport.request.call_args.args[2]), {'chat_id':'-543210'})
        self.now += 300
        self.assertEqual(check(), 'ready')
        self.assertEqual(transport.request.call_count, 1)
        config = ('changed-secret', '-543210')
        self.assertEqual(check(), 'ready')
        self.assertEqual(transport.request.call_count, 2)
        config = ('changed-secret', '987654')
        self.assertEqual(check('disk'), 'error')
        self.assertEqual(self.summary()['telegram'], 'error')
        self.assertTrue(all(call.args[1].endswith('/getChat') for call in transport.request.call_args_list))
        self.now += 60
        self.assertEqual(check(), 'error')
        self.assertEqual(transport.request.call_count, 3)
        self.now += 240
        response.read.side_effect = [b'{"ok":true,"result":{"id":987654}}', b'{"ok":true}']
        self.assertEqual(check(), 'ready')
        self.assertEqual(transport.request.call_count, 5)
        self.assertTrue(transport.request.call_args.args[1].endswith('/sendMessage'))
        self.assertIn(notify.LABELS['disk'], json.loads(transport.request.call_args.args[2])['text'])
        for file in self.root.rglob('*.json'):
            self.assertNotRegex(file.read_text(), 'secret|543210|987654|private-chat')

    @patch('notify.http.client.HTTPSConnection')
    def test_probe_timeout_keeps_alert_pending_for_the_next_scheduled_check(self, connection):
        os.environ['KONTORKA_TELEGRAM_PROXY'] = '127.0.0.1:8080'
        transport = connection.return_value
        transport.connect.side_effect = [TimeoutError(), None, None]
        response = transport.getresponse.return_value
        response.status = 200
        response.read.side_effect = [b'{"ok":true,"result":{"id":7}}', b'{"ok":true}']
        self.run_checks('logs', 'backup')
        read = lambda *_: ('synthetic', '7')
        self.assertEqual(notify.notify(self.root, self.now, read), 'error')
        transport.request.assert_not_called()
        self.now += 300
        self.run_checks()
        self.assertEqual(notify.notify(self.root, self.now, read), 'ready')
        self.assertEqual(transport.set_tunnel.call_count, 3)
        self.assertEqual([call.args[1].rsplit('/',1)[1] for call in transport.request.call_args_list],
                         ['getChat', 'sendMessage'])
        self.assertIn(notify.LABELS['backup'], json.loads(transport.request.call_args.args[2])['text'])

    @patch('notify.http.client.HTTPSConnection')
    def test_connect_failure_retries_once_after_cooldown_without_exposing_credentials(self, connection):
        os.environ['KONTORKA_TELEGRAM_PROXY'] = '127.0.0.1:8080'
        transport = connection.return_value
        transport.connect.side_effect = [TimeoutError(), None]
        response = transport.getresponse.return_value
        response.status = 200
        response.read.return_value = b'{"ok":true}'

        def check():
            self.run_checks('health_edge')
            return notify.notify(self.root, self.now, lambda *_: ('synthetic','12345'), verify=lambda *_: True)

        self.assertEqual(check(), 'error')
        connection.assert_called_once_with('127.0.0.1', 8080, timeout=6)
        transport.set_tunnel.assert_called_once_with('api.telegram.org',443)
        transport.request.assert_not_called()
        self.now += 300
        self.assertEqual(check(), 'error')
        self.assertEqual(connection.call_count, 1)
        self.now += 600
        self.assertEqual(check(), 'ready')
        self.assertEqual(transport.connect.call_count, 2)
        self.assertEqual(transport.request.call_count, 1)
        self.now += 900
        self.assertEqual(check(), 'ready')
        self.assertEqual(transport.request.call_count, 1)
        self.assertNotIn('synthetic', str(self.summary()))

    def test_invalid_proxy_does_not_fall_back_to_direct_access(self):
        self.assertEqual(notify.proxy_address('relay.local:3128'), ('relay.local',3128))
        self.assertEqual(notify.proxy_address('[::1]:8080'), ('::1',8080))
        for value in ['https://proxy.example:443','user@relay:8080','host:0','host:65536','a:b:c',
                      'proxy:8080/path','proxy:8080\r\nheader','relay.local','x..y:80']:
            with self.assertRaises(ValueError):
                notify.proxy_address(value)


if __name__ == '__main__':
    unittest.main()
