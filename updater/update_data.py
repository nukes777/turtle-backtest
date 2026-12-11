#!/usr/bin/env python3
"""터틀 백테스트 사이트의 시세 데이터를 최신으로 갱신한다 (파이썬 표준 라이브러리만 사용).

같은 파일을 두 곳에서 쓴다.
- claude.ai 아티팩트 판: 사이트 주인 계정의 예약 작업이 4시간봉이 끝난 1분 뒤마다(하루 여섯 번) 새 세션을 열고, 그 세션이 아티팩트에서
  이 파일(updater/update_data.txt)을 내려받아 아래 순서로 실행한다.
- GitHub Pages 판: 공개 저장소의 GitHub Actions 작업이 scripts/pages.py 로 이 파일(updater/update_data.py)의
  build() 를 부른다 (github_pages/ 와 docs/github_pages.md).
저장소가 없는 환경에서도 돌아가야 하므로 다른 모듈을 쓰지 않는다 (시세 파일 형식 TBT3 의 읽기·쓰기도 여기 직접 들어 있다).

  1) python3 update_data.py plan --site DIR
       DIR/data/manifest.json 을 읽고 갱신에 필요한 게시 파일 목록(JSON)을 출력한다:
       데이터셋마다 마지막 연도 1분봉 조각, 1시간봉, (선물이면) 펀딩비.
       세션은 이 파일들을 아티팩트에서 DIR 아래 같은 경로로 내려받는다.
  2) python3 update_data.py build --site DIR --out OUT
       새 시세를 받아 조각·1시간봉·펀딩비·manifest 를 다시 만들고 OUT 아래 같은 경로로 쓴다.
       표준 출력(JSON): {"publish": {게시 경로: 로컬 파일}, "remove": [지울 게시 경로], "summary": {...}}

출처
- 업비트: 공개 시세 API 1분봉 (api.upbit.com). 거래가 없던 분은 원래 봉이 없다.
- 바이낸스: 공개 데이터 저장소(data.binance.vision)의 일별 1분봉 파일과 월별 펀딩비 파일.
  실시간 API 는 이 서버 위치에서 막혀 있어(HTTP 451) 쓰지 않는다. 그래서 바이낸스는 보통 전날(UTC)까지다.
  아직 공개되지 않은 이번 달 펀딩비는 기본값(8시간마다 0.01%)으로 채우고 그 시작 시각을 기록한다.

안전장치
- 기존 마지막 시각 이후의 봉만 붙인다(이미 있는 값은 바꾸지 않는다).
- 시각 정렬·분 경계·중복, 가격(양수, 고가 ≥ 시가·종가 ≥ 저가)을 검사하고, 실패한 데이터셋은 건드리지 않는다.
- 바이낸스 파일은 함께 공개되는 SHA-256 체크섬과 대조한다.
- 업비트는 새로 붙인 구간을 공식 4시간봉과 대조해 결과를 manifest 에 남긴다.
- 한 데이터셋이 실패해도 나머지는 계속한다. 실패 내용은 summary.errors 와 manifest 에 남는다.
- 실행할 때마다 manifest 의 update_log 에 한 줄(시각, 데이터셋별 추가 분봉 수, 실패한 데이터셋)을 남긴다.
  사이트는 이것으로 최근 갱신 기록과 자동 갱신이 멈췄는지를 보여 준다. 최근 LOG_KEEP 개만 둔다.
"""
from __future__ import annotations

import argparse
import base64
import csv
import datetime as dt
import gzip
import hashlib
import http.client
import io
import json
import math
import struct
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path

UTC = dt.timezone.utc
UPBIT = "https://api.upbit.com/v1/candles"
BINANCE = "https://data.binance.vision/data"
FUNDING_STEP = 8 * 3600
FUNDING_DEFAULT = 0.0001
USER_AGENT = "turtle-backtest-updater/1.0"
LOG_KEEP = 60                                   # 갱신 기록 보관 개수 (하루 여섯 번이면 열흘)

# ---------------------------------------------------------------------------- TBT3 (turtle_bt/data.py 와 같은 형식)
MAGIC = b"TBT3"
HEADER = struct.Struct("<4sIIIIII")


def choose_scale(*series) -> int:
    top = max(max(s) for s in series)
    for scale in (1, 10, 100, 1000, 10_000, 100_000, 1_000_000):
        if top * scale >= 2 ** 50:
            break
        if all(abs(v * scale - round(v * scale)) < 1e-6 for s in series for v in s):
            return scale
    raise ValueError("가격을 정수로 정확히 표현할 수 없습니다")


def _varints(values, out: bytearray) -> None:
    for n in values:
        z = 2 * n if n >= 0 else -2 * n - 1
        while z >= 0x80:
            out.append((z & 0x7F) | 0x80)
            z >>= 7
        out.append(z)


def _read_varints(raw, offset, count):
    values = [0] * count
    for i in range(count):
        z = shift = 0
        while True:
            byte = raw[offset]
            offset += 1
            z |= (byte & 0x7F) << shift
            if byte < 0x80:
                break
            shift += 7
        values[i] = z >> 1 if z % 2 == 0 else -((z + 1) >> 1)
    return values, offset


class Bars:
    """시각 순서의 봉 묶음 (t: UTC 초, 봉 시작)."""

    def __init__(self, t, o, h, l, c, period):
        self.t, self.o, self.h, self.l, self.c, self.period = list(t), list(o), list(h), list(l), list(c), period

    def __len__(self):
        return len(self.t)

    def slice(self, i, j):
        return Bars(self.t[i:j], self.o[i:j], self.h[i:j], self.l[i:j], self.c[i:j], self.period)

    def extend(self, rows):
        for t, o, h, l, c in rows:
            self.t.append(t)
            self.o.append(o)
            self.h.append(h)
            self.l.append(l)
            self.c.append(c)

    def same(self, other):
        return (self.t == other.t and self.o == other.o and self.h == other.h and self.l == other.l
                and self.c == other.c and self.period == other.period)


def encode_binary(b: Bars) -> bytes:
    scale = choose_scale(b.o, b.h, b.l, b.c)
    q = [[round(v * scale) for v in series] for series in (b.o, b.h, b.l, b.c)]
    unit = 0
    for series in q:
        for v in series:
            unit = math.gcd(unit, v)
    unit = unit or 1
    o, h, l, c = ([v // unit for v in series] for series in q)
    n = len(b)
    body = bytearray()
    _varints([b.t[0]] + [b.t[i] - b.t[i - 1] for i in range(1, n)], body)
    _varints([o[0]] + [o[i] - c[i - 1] for i in range(1, n)], body)
    _varints([c[i] - o[i] for i in range(n)], body)
    _varints([h[i] - max(o[i], c[i]) for i in range(n)], body)
    _varints([min(o[i], c[i]) - l[i] for i in range(n)], body)
    header = HEADER.pack(MAGIC, 3, n, scale, unit, b.period, 0)
    return gzip.compress(header + bytes(body), compresslevel=9, mtime=0)


def decode_binary(raw: bytes) -> Bars:
    if raw[:2] == b"\x1f\x8b":
        raw = gzip.decompress(raw)
    magic, version, n, scale, unit, period, _ = HEADER.unpack_from(raw, 0)
    if (magic, version) not in ((b"TBT3", 3), (b"TBT2", 2)):
        raise ValueError("알 수 없는 데이터 형식")
    offset = HEADER.size
    dt_, offset = _read_varints(raw, offset, n)
    do, offset = _read_varints(raw, offset, n)
    c2, offset = _read_varints(raw, offset, n)
    c3, offset = _read_varints(raw, offset, n)
    c4, offset = _read_varints(raw, offset, n)
    t = [0] * n
    o, h, l, c = [0.0] * n, [0.0] * n, [0.0] * n, [0.0] * n
    clock = prev_close = 0
    for i in range(n):
        clock += dt_[i]
        t[i] = clock
        qo = do[i] + (prev_close if i else 0)
        if version == 3:
            qc = qo + c2[i]
            qh = max(qo, qc) + c3[i]
            ql = min(qo, qc) - c4[i]
        else:
            qh, ql, qc = qo + c2[i], qo - c3[i], qo + c4[i]
        o[i] = qo * unit / scale
        h[i] = qh * unit / scale
        l[i] = ql * unit / scale
        c[i] = qc * unit / scale
        prev_close = qc
    return Bars(t, o, h, l, c, period)


def pack(b: Bars) -> str:
    raw = encode_binary(b)
    if not decode_binary(raw).same(b):
        raise AssertionError("다시 풀었을 때 원래 시세와 다릅니다")
    return base64.b64encode(raw).decode("ascii")


def unpack(text: str) -> Bars:
    return decode_binary(base64.b64decode(text))


def digest(text: str) -> str:
    return hashlib.sha256(text.encode("ascii")).hexdigest()[:10]


def resample(b: Bars, period: int) -> Bars:
    out = Bars([], [], [], [], [], period)
    current = None
    for i in range(len(b)):
        bucket = b.t[i] - b.t[i] % period
        if bucket != current:
            current = bucket
            out.extend([(bucket, b.o[i], b.h[i], b.l[i], b.c[i])])
        else:
            if b.h[i] > out.h[-1]:
                out.h[-1] = b.h[i]
            if b.l[i] < out.l[-1]:
                out.l[-1] = b.l[i]
            out.c[-1] = b.c[i]
    return out


def year_of(t: int) -> int:
    return dt.datetime.fromtimestamp(t, UTC).year


def year_start(year: int) -> int:
    return int(dt.datetime(year, 1, 1, tzinfo=UTC).timestamp())


def kst(t) -> str:
    return dt.datetime.fromtimestamp(t, dt.timezone(dt.timedelta(hours=9))).strftime("%Y-%m-%d %H:%M KST")


# ---------------------------------------------------------------------------- 네트워크
class Http:
    """재시도와 속도 제한을 갖춘 단순 GET. 시험에서는 fetch 를 바꿔 끼운다."""

    def __init__(self, min_gap=0.13):
        self.min_gap = min_gap
        self.last = 0.0
        self.calls = 0

    def fetch(self, url, params=None):
        """본문(bytes)을 돌려준다. 404 면 None."""
        if params:
            url = url + "?" + urllib.parse.urlencode(params)
        for attempt in range(8):
            wait = self.last + self.min_gap - time.monotonic()
            if wait > 0:
                time.sleep(wait)
            self.last = time.monotonic()
            self.calls += 1
            try:
                request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "*/*"})
                with urllib.request.urlopen(request, timeout=60) as response:
                    return response.read()
            except urllib.error.HTTPError as error:
                if error.code == 404:
                    return None
                if error.code in (418, 429) or error.code >= 500:
                    time.sleep(min(60, 2 + 2 ** attempt))
                    continue
                raise
            except (OSError, http.client.HTTPException):          # 연결 끊김·시간 초과·불완전한 응답
                time.sleep(min(60, 2 ** attempt))
        raise RuntimeError(f"받지 못함: {url}")

    def json(self, url, params=None):
        body = self.fetch(url, params)
        return None if body is None else json.loads(body)


def upbit_candles(http, market, unit, start, end, now):
    """업비트 [start, end) 의 완성된 봉 [(t, o, h, l, c)] (unit: 분). 끝에서부터 거꾸로 받는다."""
    period = unit * 60
    rows = {}
    cursor = end
    while cursor > start:
        to = dt.datetime.fromtimestamp(cursor, UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
        page = http.json(f"{UPBIT}/minutes/{unit}", {"market": market, "count": 200, "to": to})
        if not page:
            break
        oldest = None
        for item in page:
            t = int(dt.datetime.fromisoformat(item["candle_date_time_utc"]).replace(tzinfo=UTC).timestamp())
            oldest = t if oldest is None else min(oldest, t)
            if start <= t < end and t + period <= now:
                rows[t] = (t, float(item["opening_price"]), float(item["high_price"]), float(item["low_price"]),
                           float(item["trade_price"]))
        if oldest is None or oldest >= cursor:
            break
        cursor = oldest
    return [rows[k] for k in sorted(rows)]


def _zip_text(raw: bytes) -> str:
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        return archive.read(archive.namelist()[0]).decode()


def binance_file(http, url):
    """zip 파일과 체크섬을 받아 대조한 뒤 압축을 푼 본문. 아직 없으면 None."""
    raw = http.fetch(url)
    if raw is None:
        return None
    check = http.fetch(url + ".CHECKSUM")
    if check is not None:
        expected = check.decode().split()[0].lower()
        if hashlib.sha256(raw).hexdigest() != expected:
            raise RuntimeError(f"체크섬이 맞지 않습니다: {url}")
    return _zip_text(raw)


def parse_klines(text):
    rows = []
    for line in text.splitlines():
        if not line or not line[0].isdigit():
            continue
        f = line.split(",")
        t = int(f[0])
        t = t // 1_000_000 if t > 10 ** 14 else t // 1000      # 2025년부터 현물 파일은 마이크로초
        rows.append((t, float(f[1]), float(f[2]), float(f[3]), float(f[4])))
    return rows


def parse_funding(text):
    rows = {}
    for line in text.splitlines():
        if not line or not line[0].isdigit():
            continue
        t, _hours, rate = line.split(",")[:3]
        ts = int(t) // 1000
        ts -= ts % 60                                          # 1밀리초 어긋난 기록을 분 경계로
        rows[ts] = float(rate)
    return rows


# ---------------------------------------------------------------------------- 검사
def check_rows(rows, after, period=60):
    """새 봉 검사. 문제가 있으면 ValueError."""
    previous = after
    for t, o, h, l, c in rows:
        if t % period:
            raise ValueError(f"분 경계가 아닌 시각: {t}")
        if previous is not None and t <= previous:
            raise ValueError(f"시각이 거꾸로 가거나 겹칩니다: {t}")
        if not all(isinstance(v, float) and math.isfinite(v) and v > 0 for v in (o, h, l, c)):
            raise ValueError(f"가격이 올바르지 않습니다: {t}")
        if h < max(o, c) or l > min(o, c):
            raise ValueError(f"고가·저가가 시가·종가를 감싸지 않습니다: {t}")
        previous = t


def compare_official(minutes: Bars, official, since):
    """1분봉을 4시간봉으로 묶어 공식 4시간봉과 대조 (since 이후 시작하는 완성 봉만)."""
    mine = resample(minutes, 14400)
    index = {mine.t[i]: i for i in range(len(mine))}
    compared, mismatched = 0, []
    for t, o, h, l, c in official:
        if t < since or t not in index:
            continue
        i = index[t]
        compared += 1
        if (mine.o[i], mine.h[i], mine.l[i], mine.c[i]) != (o, h, l, c):
            mismatched.append({"t": t, "kst": kst(t), "official": [o, h, l, c],
                               "from_minutes": [mine.o[i], mine.h[i], mine.l[i], mine.c[i]]})
    return {"compared": compared, "mismatched": len(mismatched), "examples": mismatched[:5]}


# ---------------------------------------------------------------------------- 갱신
def latest_chunk(entry):
    return max(entry["chunks"], key=lambda c: c["year"])


def plan(site: Path):
    manifest = json.loads((site / "data" / "manifest.json").read_text(encoding="utf-8"))
    paths = []
    for entry in manifest["datasets"]:
        paths.append(latest_chunk(entry)["file"])
        paths.append(entry["signal"]["file"])
        if entry.get("funding"):
            paths.append(entry["funding"]["file"])
    return {"paths": paths}


def new_rows_upbit(http, entry, now):
    last = entry["last_t"]
    end = now - now % 60
    rows = upbit_candles(http, entry["symbol"], 1, last + 60, end, now)
    return rows, end


def new_rows_binance(http, entry, now):
    """마지막 날 다음 날부터 어제(UTC)까지의 일별 파일. 아직 공개되지 않은 날에서 멈춘다."""
    market = "spot" if entry["kind"] == "spot" else "futures/um"
    symbol = entry["symbol"]
    last = entry["last_t"]
    day = dt.datetime.fromtimestamp(last, UTC).date()
    if last % 86400 == 86400 - 60:                     # 그날 마지막 분까지 있으면 다음 날부터
        day += dt.timedelta(days=1)
    today = dt.datetime.fromtimestamp(now, UTC).date()
    rows, through, skipped = [], None, []
    url = lambda d: f"{BINANCE}/{market}/daily/klines/{symbol}/1m/{symbol}-1m-{d:%Y-%m-%d}.zip"
    while day < today:
        text = binance_file(http, url(day))
        if text is None:
            # 보통은 아직 공개 전이라 멈춘다. 다만 이틀이 지나도 없고 다음 날 파일이 있으면 빠진 날로 보고 건너뛴다
            # (한 날이 영영 공개되지 않아 그 뒤 갱신이 모두 막히는 일을 막는다)
            nxt = day + dt.timedelta(days=1)
            if (today - day).days > 2 and nxt < today and http.fetch(url(nxt)) is not None:
                skipped.append(day.isoformat())
                day = nxt
                continue
            break
        rows.extend(r for r in parse_klines(text) if r[0] > last)
        through = day
        day += dt.timedelta(days=1)
    rows = sorted({r[0]: r for r in rows}.values())
    return rows, through, skipped


def update_funding(http, entry, funding, data_end, now):
    """실제 펀딩비가 공개된 달은 실제 값으로 바꾸고, 그 뒤는 기본값으로 data_end 까지 채운다."""
    rows = funding["rows"]
    estimated_from = funding.get("estimated_from")
    real = {t: r for t, r in rows if estimated_from is None or t < estimated_from}
    last_real = max(real) if real else None
    month = dt.datetime.fromtimestamp((last_real or now) + FUNDING_STEP, UTC).date().replace(day=1)
    this_month = dt.datetime.fromtimestamp(now, UTC).date().replace(day=1)
    fetched = []
    while month < this_month:
        text = binance_file(http, f"{BINANCE}/futures/um/monthly/fundingRate/{entry['symbol']}/"
                                  f"{entry['symbol']}-fundingRate-{month:%Y-%m}.zip")
        if text is None:
            break
        real.update(parse_funding(text))
        fetched.append(f"{month:%Y-%m}")
        month = (month + dt.timedelta(days=32)).replace(day=1)
    out = sorted(real.items())
    estimated_from = None
    t = (out[-1][0] if out else data_end) + FUNDING_STEP
    t -= t % FUNDING_STEP
    while t < data_end:
        if estimated_from is None:
            estimated_from = t
        out.append((t, FUNDING_DEFAULT))
        t += FUNDING_STEP
    return {"rows": [[t, r] for t, r in out], "estimated_from": estimated_from, "default_rate": FUNDING_DEFAULT}, fetched


def write(out: Path, rel: str, text: str, publish: dict):
    path = out / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    publish[rel] = str(path)


def update_dataset(http, site: Path, out: Path, entry: dict, now: int, publish: dict, remove: list):
    """한 데이터셋 갱신. manifest 항목을 제자리에서 고치고 보고 사전을 돌려준다."""
    ds = entry["id"]
    report = {"before": entry["last_t"]}
    chunk = latest_chunk(entry)
    old = unpack((site / chunk["file"]).read_text(encoding="ascii"))
    if not len(old) or old.t[-1] != entry["last_t"] or old.t[0] != chunk["first_t"] or len(old) != chunk["rows"]:
        raise ValueError("내려받은 조각이 manifest 와 맞지 않습니다")
    if entry["venue"] == "업비트":
        rows, _ = new_rows_upbit(http, entry, now)
    else:
        rows, through, skipped = new_rows_binance(http, entry, now)
        report["binance_through"] = through.isoformat() if through else None
        if skipped:
            report["binance_missing_days"] = skipped
    check_rows(rows, entry["last_t"])
    report["added"] = len(rows)
    if not rows:
        report["after"] = entry["last_t"]
        return report

    # 마지막 조각 + 새 봉 (1시간봉 재계산과 공식 봉 대조에 쓴다)
    combined = old.slice(0, len(old))
    combined.extend(rows)

    # 1분봉 조각: 마지막 연도 조각에 이어 붙이고, 해가 바뀌었으면 새 조각을 만든다
    by_year = {}
    for row in rows:
        by_year.setdefault(year_of(row[0]), []).append(row)
    chunks = {c["year"]: c for c in entry["chunks"]}
    for year in sorted(by_year):
        if year < chunk["year"]:
            raise ValueError("새 봉이 마지막 조각보다 이전 연도입니다")
        bars = old.slice(0, len(old)) if year == chunk["year"] else Bars([], [], [], [], [], 60)
        bars.extend(by_year[year])
        text = pack(bars)
        name = f"data/{ds}/m1-{year}-{digest(text)}.txt"
        previous = chunks.get(year)
        if previous and previous["file"] != name:
            remove.append(previous["file"])
        write(out, name, text, publish)
        chunks[year] = {"year": year, "file": name, "first_t": bars.t[0], "last_t": bars.t[-1],
                        "rows": len(bars), "bytes": len(text)}
    entry["chunks"] = [chunks[y] for y in sorted(chunks)]

    # 1시간봉: 새 봉이 들어간 첫 시간부터 다시 묶는다 (그 시간의 앞부분 1분봉은 마지막 조각에 있다)
    first_new = rows[0][0]
    hour0 = first_new - first_new % 3600
    signal = unpack((site / entry["signal"]["file"]).read_text(encoding="ascii"))
    if signal.t and signal.t[-1] - signal.t[-1] % 3600 != entry["last_t"] - entry["last_t"] % 3600:
        raise ValueError("내려받은 1시간봉이 1분봉 조각과 맞지 않습니다")
    keep = sum(1 for t in signal.t if t < hour0)
    at = next(i for i, t in enumerate(combined.t) if t >= hour0)
    fresh = resample(combined.slice(at, len(combined)), 3600)
    signal = signal.slice(0, keep)
    signal.extend(zip(fresh.t, fresh.o, fresh.h, fresh.l, fresh.c))
    text = pack(signal)
    name = f"data/{ds}/h1-{digest(text)}.txt"
    if name != entry["signal"]["file"]:
        remove.append(entry["signal"]["file"])
    write(out, name, text, publish)
    entry["signal"] = {"file": name, "period": 3600, "rows": len(signal), "bytes": len(text),
                       "first_t": signal.t[0], "last_t": signal.t[-1]}

    entry["last_t"] = rows[-1][0]
    entry["minutes"] = sum(c["rows"] for c in entry["chunks"])
    report["after"] = entry["last_t"]

    # 업비트: 새 구간의 완성된 4시간봉을 공식 4시간봉과 대조
    if entry["venue"] == "업비트":
        since = first_new - first_new % 14400
        until = entry["last_t"] + 60 - (entry["last_t"] + 60) % 14400
        if until > since:
            official = upbit_candles(http, entry["symbol"], 240, since, until, now)
            at = next(i for i, t in enumerate(combined.t) if t >= since)
            report["official_4h"] = compare_official(combined.slice(at, len(combined)), official, since)
    return report


def build(site: Path, out: Path, http=None, now=None):
    http = http or Http()
    now = int(now if now is not None else time.time())
    manifest = json.loads((site / "data" / "manifest.json").read_text(encoding="utf-8"))
    publish, remove, reports, errors = {}, [], {}, []
    for entry in manifest["datasets"]:
        ds = entry["id"]
        snapshot = json.loads(json.dumps(entry))
        mark_publish, mark_remove = dict(publish), list(remove)
        try:
            reports[ds] = update_dataset(http, site, out, entry, now, publish, remove)
        except Exception as error:                               # 한 데이터셋 실패가 다른 것을 막지 않게
            entry.clear()
            entry.update(snapshot)
            for rel in set(publish) - set(mark_publish):
                Path(publish.pop(rel)).unlink(missing_ok=True)
            del remove[len(mark_remove):]
            errors.append({"dataset": ds, "error": f"{type(error).__name__}: {error}"})
            reports[ds] = {"before": entry["last_t"], "after": entry["last_t"], "added": 0, "error": str(error)}
            continue
        if entry.get("funding"):
            try:
                funding = json.loads((site / entry["funding"]["file"]).read_text(encoding="utf-8"))
                body, fetched = update_funding(http, entry, funding, entry["last_t"] + 60, now)
                text = json.dumps(body, separators=(",", ":"))
                name = f"data/{ds}/funding-{digest(text)}.json"
                if name != entry["funding"]["file"]:
                    remove.append(entry["funding"]["file"])
                    write(out, name, text, publish)
                rows = body["rows"]
                entry["funding"] = {"file": name, "rows": len(rows), "estimated_from": body["estimated_from"],
                                    "first_t": rows[0][0], "last_t": rows[-1][0], "bytes": len(text)}
                reports[ds]["funding_months_fetched"] = fetched
                reports[ds]["funding_estimated_from"] = body["estimated_from"]
            except Exception as error:
                errors.append({"dataset": ds, "error": f"펀딩비: {type(error).__name__}: {error}"})
    manifest["checked_at"] = now
    if publish:
        manifest["updated_at"] = now
    manifest["last_update"] = {"at": now, "datasets": reports, "errors": errors, "requests": http.calls}
    log = [row for row in manifest.get("update_log", []) if isinstance(row, dict)]
    log.append({"at": now, "added": {ds: rep.get("added", 0) for ds, rep in reports.items()},
                "errors": sorted({e["dataset"] for e in errors})})
    manifest["update_log"] = log[-LOG_KEEP:]
    write(out, "data/manifest.json", json.dumps(manifest, ensure_ascii=False, indent=1), publish)
    remove = sorted(set(remove) - set(publish))
    return {"publish": publish, "remove": remove,
            "summary": {"datasets": reports, "errors": errors, "requests": http.calls, "at": now}}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("command", choices=["plan", "build"])
    parser.add_argument("--site", required=True, help="게시 파일을 내려받은 폴더 (그 아래 data/manifest.json)")
    parser.add_argument("--out", help="build: 새 파일을 쓸 폴더")
    args = parser.parse_args(argv)
    site = Path(args.site)
    if args.command == "plan":
        result = plan(site)
    else:
        if not args.out:
            parser.error("build 에는 --out 이 필요합니다")
        result = build(site, Path(args.out))
    json.dump(result, sys.stdout, ensure_ascii=False, indent=1)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
