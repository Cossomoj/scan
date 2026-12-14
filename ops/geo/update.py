"""Refresh a local IP range index from DB-IP IP to Country Lite (CC BY 4.0).

Source and attribution: https://db-ip.com/db/download/ip-to-country-lite
License: https://creativecommons.org/licenses/by/4.0/
The CSV is converted to a binary index. No visitor data is sent to DB-IP.
"""
import csv
import gzip
import hashlib
import http.client
import io
import json
import os
import re
import socket
import ssl
import sys
import tempfile
from datetime import datetime, timezone
from html.parser import HTMLParser
from pathlib import Path

DIRECTORY = Path("/var/lib/kontorka-geo")
PAGE = "https://db-ip.com/db/download/ip-to-country-lite"
MONTH = r"20[0-9]{2}-(?:0[1-9]|1[0-2])"
ARCHIVE = re.compile(r"https://download\.db-ip\.com/free/dbip-country-lite-(" + MONTH + r")\.csv\.gz")
MAX_PAGE = 1024 * 1024
MAX_ARCHIVE = 24 * 1024 * 1024
MAX_CSV = 96 * 1024 * 1024
MIN_FAMILY = 100_000
MAX_ROWS = 2_000_000
HEADER_SIZE = 128


class ReleasePage(HTMLParser):
    """Only trust the CSV details paired with the exact official download URL."""

    def __init__(self):
        super().__init__()
        self.details = {}
        self.releases = []
        self.field = ""
        self.text = ""

    def handle_starttag(self, tag, attrs):
        if tag == "dl":
            self.details = {}
        if tag in ("dt", "dd"):
            self.text = ""
        if tag == "a":
            url = dict(attrs).get("href") or ""
            match = ARCHIVE.fullmatch(url)
            if match and self.details.get("Format") == "CSV":
                self.releases.append((match[1], url, self.details.copy()))

    def handle_data(self, data):
        self.text += data

    def handle_endtag(self, tag):
        if tag == "dt":
            self.field = self.text.strip()
        if tag == "dd":
            self.details[self.field] = self.text.strip()


def parse_release(page):
    parser = ReleasePage()
    parser.feed(page.decode("utf-8"))
    parser.close()
    if len(parser.releases) != 1:
        raise ValueError("ambiguous CSV release")
    month, url, fields = parser.releases[0]
    checksum = fields.get("SHA1SUM", "").lower()
    rows = int(fields.get("Number of records", "").replace(",", ""))
    if not re.fullmatch("[0-9a-f]{40}", checksum) or not 2 * MIN_FAMILY <= rows <= MAX_ROWS:
        raise ValueError("missing or invalid CSV metadata")
    if month > datetime.now(timezone.utc).strftime("%Y-%m"):
        raise ValueError("future release")
    return month, url, checksum, rows


def fetch(url, stream, limit):
    if url != PAGE and not ARCHIVE.fullmatch(url):
        raise ValueError("invalid source")
    host, path = url[len("https://"):].split("/", 1)
    connection = http.client.HTTPSConnection(host, timeout=30, context=ssl.create_default_context())
    try:
        connection.request("GET", "/" + path, headers={
            "User-Agent": "Kontorka-GeoDB/1.0 (+https://xn--80ataleboo.xn--p1ai/)",
            "Accept-Encoding": "identity",
        })
        with connection.getresponse() as response:
            if response.status != 200 or response.getheader("Content-Encoding", "identity") != "identity":
                raise ValueError("unexpected HTTP response")
            length = response.getheader("Content-Length")
            if length is not None and not 0 < int(length) <= limit:
                raise ValueError("invalid content length")
            total = 0
            while True:
                chunk = response.read(min(65536, limit - total + 1))
                if not chunk:
                    break
                total += len(chunk)
                if total > limit:
                    raise ValueError("download too large")
                stream.write(chunk)
            if total == 0 or length is not None and total != int(length):
                raise ValueError("incomplete download")
    finally:
        connection.close()


def existing_month(path):
    try:
        with path.open("rb") as stream:
            header = json.loads(stream.read(HEADER_SIZE).decode("ascii"))
            size = os.fstat(stream.fileno()).st_size
        v4, v6 = header["v4"], header["v6"]
        if (header["version"] == 1 and re.fullmatch(MONTH, header["month"])
                and type(v4) is int and type(v6) is int and min(v4, v6) >= MIN_FAMILY
                and v4 + v6 <= MAX_ROWS and size == HEADER_SIZE + 10 * v4 + 34 * v6):
            return header["month"]
    except (FileNotFoundError, KeyError, TypeError, ValueError):
        pass
    return ""


def convert(archive, output, month, checksum, rows):
    # DB-IP publishes SHA-1 over the uncompressed CSV, including exact line endings.
    digest = hashlib.sha1(usedforsecurity=False)
    output.write(b" " * HEADER_SIZE)
    v4 = v6 = size = 0
    last = b""
    with gzip.GzipFile(fileobj=archive, mode="rb") as source:
        while raw := source.readline(257):
            size += len(raw)
            if len(raw) > 256 or size > MAX_CSV or v4 + v6 >= rows:
                raise ValueError("CSV exceeds declared limits")
            digest.update(raw)
            first, final, code = next(csv.reader([raw.decode("ascii")], strict=True))
            if len(code) != 2 or not code.isalpha() or not code.isupper():
                raise ValueError("invalid country code")
            if ":" in first:
                family = socket.AF_INET6
                if not v6:
                    last = b""
                v6 += 1
            else:
                if v6:
                    raise ValueError("address families out of order")
                family = socket.AF_INET
                v4 += 1
            start = socket.inet_pton(family, first)
            end = socket.inet_pton(family, final)
            if start > end or start <= last:
                raise ValueError("invalid or overlapping ranges")
            last = end
            output.write(start + end + code.encode("ascii"))
    if digest.hexdigest() != checksum or v4 + v6 != rows or min(v4, v6) < MIN_FAMILY:
        raise ValueError("invalid CSV checksum or row count")
    meta = {"version": 1, "month": month, "v4": v4, "v6": v6}
    header = json.dumps(meta, separators=(",", ":")).encode("ascii")
    if len(header) > HEADER_SIZE or output.tell() != HEADER_SIZE + 10 * v4 + 34 * v6:
        raise ValueError("invalid binary index size")
    output.seek(0)
    output.write(header.ljust(HEADER_SIZE, b" "))


def update(directory=DIRECTORY):
    destination = directory / "country.bin"
    page = io.BytesIO()
    fetch(PAGE, page, MAX_PAGE)
    month, url, checksum, rows = parse_release(page.getvalue())
    current = existing_month(destination)
    if month < current:
        raise ValueError("older release")
    if month == current:
        return "current " + month
    with tempfile.TemporaryFile() as archive:
        fetch(url, archive, MAX_ARCHIVE)
        archive.seek(0)
        # Same directory as the destination, so readers never see a partial index.
        target = tempfile.NamedTemporaryFile(dir=directory, prefix=".country-", delete=False)
        pending = Path(target.name)
        try:
            with target:
                convert(archive, target, month, checksum, rows)
                target.flush()
                os.chmod(pending, 0o644)
                os.fsync(target.fileno())
            os.replace(pending, destination)
        finally:
            pending.unlink(missing_ok=True)
    return f"installed {month} ({rows} ranges)"


if __name__ == "__main__":
    try:
        print("kontorka-geo:", update())
    except Exception as error:
        # No raw response data or tracebacks in the system journal.
        print("kontorka-geo: refresh failed", type(error).__name__, file=sys.stderr)
        sys.exit(1)
