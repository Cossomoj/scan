"""Synthetic, offline tests. Run python3 -B -m unittest discover -s ops/geo."""
import gzip
import hashlib
import io
import json
import os
import socket
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import update


ROWS = (b'192.0.2.0,192.0.2.127,ZZ\r\n'
        b'"192.0.2.128","192.0.2.255","FR"\r\n'
        b'2001:db8::,2001:db8::ff,XK\r\n')


def release(csv=ROWS, month="2025-01", checksum=None, count=None):
    checksum = checksum or hashlib.sha1(csv, usedforsecurity=False).hexdigest()
    count = len(csv.splitlines()) if count is None else count
    return (f'<dl><dt>Format</dt><dd>CSV</dd>'
            f'<dt>Number of records</dt><dd>{count:,}</dd>'
            f'<dt>SHA1SUM</dt><dd class="small">{checksum}</dd></dl>'
            f'<a href="https://download.db-ip.com/free/dbip-country-lite-{month}.csv.gz">CSV</a>'
            f'<dl><dt>Format</dt><dd>MMDB</dd><dt>SHA1SUM</dt><dd>{"0"*40}</dd></dl>').encode()


class IndexTest(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.directory = Path(work.name)
        self.path = self.directory / "country.bin"
        sizing = patch.object(update, "MIN_FAMILY", 1)
        sizing.start()
        self.addCleanup(sizing.stop)

    def run_update(self, csv=ROWS, archive=None, **options):
        def fake(url, stream, limit):
            if url == update.PAGE:
                stream.write(release(csv, **options))
            else:
                self.assertRegex(url, update.ARCHIVE)
                stream.write(gzip.compress(csv) if archive is None else archive)

        with patch.object(update, "fetch", side_effect=fake) as downloader:
            update.update(self.directory)
            return downloader.call_count

    def test_exact_header_and_network_order(self):
        self.assertEqual(self.run_update(), 2)
        data = self.path.read_bytes()
        self.assertEqual(data[:128], b'{"version":1,"month":"2025-01","v4":2,"v6":1}'.ljust(128))
        self.assertEqual(json.loads(data[:128])["v4"], 2)
        self.assertEqual(data[128:148], bytes.fromhex("c0000200c000027f") + b"ZZ" +
                         bytes.fromhex("c0000280c00002ff") + b"FR")
        self.assertEqual(data[148:], socket.inet_pton(socket.AF_INET6, "2001:db8::") +
                         socket.inet_pton(socket.AF_INET6, "2001:db8::ff") + b"XK")
        if os.name == "posix":
            self.assertEqual(self.path.stat().st_mode & 0o777, 0o644)

    def test_skip_complete_only_and_reject_rollback(self):
        self.run_update()
        original = self.path.read_bytes()
        self.assertEqual(self.run_update(), 1)
        with self.assertRaises(ValueError):
            self.run_update(month="2024-12")
        self.assertEqual(self.path.read_bytes(), original)
        self.path.write_bytes(original[:-1])
        self.assertEqual(self.run_update(), 2)
        self.assertEqual(self.path.read_bytes(), original)
        self.assertEqual(self.run_update(month="2025-02"), 2)
        self.assertEqual(update.existing_month(self.path), "2025-02")

    def test_bad_downloads_leave_old_index_untouched(self):
        self.run_update()
        original = self.path.read_bytes()
        for case in (
            {"checksum": "0"*40}, {"count": 4}, {"archive": gzip.compress(ROWS)[:-3]},
            {"archive": b"not-gzip"}, {"csv": ROWS.replace(b"192.0.2.128", b"192.0.2.127")},
            {"csv": ROWS.replace(b"192.0.2.255", b"192.0.2.1")},
            {"csv": ROWS.replace(b"XK", b"XXx")}, {"csv": ROWS.replace(b"::ff", b"::gg")},
            {"csv": ROWS.replace(b"2001:db8::ff", b"192.0.2.1")},
            {"csv": b"\n".join(ROWS.splitlines()[::-1])},
            {"csv": b"\n".join(ROWS.splitlines()[:2])},
            {"csv": ROWS + b"0"*300},
        ):
            with self.subTest(case=case):
                with self.assertRaises((ValueError, EOFError, OSError)):
                    self.run_update(month="2025-02", **case)
                self.assertEqual(self.path.read_bytes(), original)
                self.assertEqual(list(self.directory.iterdir()), [self.path])
        with patch.object(update, "MAX_CSV", len(ROWS)-1), self.assertRaises(ValueError):
            self.run_update(month="2025-02")
        with patch.object(os, "replace", side_effect=OSError), self.assertRaises(OSError):
            self.run_update(month="2025-02")
        self.assertEqual(self.path.read_bytes(), original)
        self.assertEqual(list(self.directory.iterdir()), [self.path])

    def test_untrusted_or_missing_release(self):
        for page in [release() * 2, release().replace(b"db-ip.com", b"example.invalid"),
                     release().replace(b"https:", b"http:"), release(month="2025-13"),
                     release().replace(b"SHA1SUM", b"MD5SUM"), release(count=update.MAX_ROWS+1)]:
            with self.assertRaises(ValueError):
                update.parse_release(page)

    def test_no_redirects_or_oversized_downloads(self):
        with patch.object(update.http.client, "HTTPSConnection") as constructor:
            with self.assertRaises(ValueError):
                update.fetch("http://example.invalid", io.BytesIO(), 10)
            constructor.assert_not_called()
            response = constructor.return_value.getresponse.return_value.__enter__.return_value
            for status, length, value in [(302, 1, b"x"), (200, 11, b""), (200, None, b"x"*11),
                                          (200, 9, b"short")]:
                with self.subTest(status=status, length=length):
                    response.status = status
                    response.getheader.side_effect = lambda name, default=None: (
                        length if name == "Content-Length" else default)
                    response.read.side_effect = [value, b""]
                    with self.assertRaises(ValueError):
                        update.fetch(update.PAGE, io.BytesIO(), 10)


if __name__ == "__main__":
    unittest.main()
