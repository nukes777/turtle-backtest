#!/usr/bin/env python3
"""GitHub Pages 판 터틀 백테스트 사이트: 자동 갱신 도구 (파이썬 표준 라이브러리만 사용).

GitHub Actions 워크플로(.github/workflows/update.yml)가 10분마다 due 로 갱신할 차례인지 확인하고,
차례이면 아래 순서로 부른다. Claude 와 상관없이 GitHub 안에서만 돈다. 공개 저장소라면 Actions 와 Pages 모두 무료다.

  due          갱신할 차례인가: 4시간봉이 끝나고 1분이 지났는데 게시 중인 데이터가 그 전에 확인한 것이면 차례다.
               (GitHub 예약 실행은 붐비면 한 시간 넘게 늦기도 해서, 하루 여섯 번만 예약하지 않고 자주 확인한다.)
  sync         지금 게시 중인 사이트의 manifest 를 기준으로 store/data 를 맞춘다.
               사이트가 아직 없을 때(처음 게시)나 seed 브랜치에 새로 만든 데이터(built_at 이 더 큼)를
               올렸을 때는 seed 브랜치가 기준이다. 캐시(actions/cache)로 되살린 파일은 다시 받지 않는다.
  update       updater/update_data.py 의 build() 로 새 시세를 받아 store 에 반영하고 실행 요약을 남긴다.
  assemble     site/ 의 페이지와 store 의 데이터로 게시할 폴더(_site)를 만든다.
  seed         seed 브랜치의 데이터 사본이 오래됐으면(기본 30일) store/data 를 이전 기록 없는 한 커밋으로 올린다.
  prune-cache  이 작업이 만든 지난 캐시 항목을 지우고 최근 것만 남긴다.

데이터 파일 이름에는 내용의 SHA-256 앞 10자리가 들어 있다(예: m1-2026-8124e4d42a.txt).
어디서 받았든 이 값이 내용과 맞을 때만 쓴다.
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import http.client
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]                 # 저장소 루트 (이 파일은 scripts/ 안에 있다)
KST = dt.timezone(dt.timedelta(hours=9))
UTC = dt.timezone.utc
API = "https://api.github.com"
USER_AGENT = "turtle-backtest-pages/1.0"
SEED_BRANCH = "seed"
CACHE_PREFIX = "store-"
H4 = 4 * 3600                # 4시간봉 (UTC 0·4·8·12·16·20시 시작 = 한국 시각 1·5·9·13·17·21시 시작)
CLOSE_WAIT = 60              # 4시간봉이 끝나고 이만큼 지나면 갱신 차례 (막 끝난 1분봉까지 완성되도록)
GRACE_MIN = 60               # 갱신 차례부터 이만큼은 페이지에 '갱신 중일 수 있음'으로 보여 준다
BOT = ("github-actions[bot]", "41898282+github-actions[bot]@users.noreply.github.com")
SAFE_PATH = re.compile(r"^data(/[A-Za-z0-9][A-Za-z0-9._-]*)+$")
HASHED = re.compile(r"-([0-9a-f]{10})\.(?:txt|json)$")
MANIFEST = "data/manifest.json"
# 아티팩트는 게시할 때 문서 뼈대(문자 집합, 화면 맞춤, 기본 글꼴, [hidden] 등)를 씌워 주지만 Pages 는 파일을 그대로 내보낸다
BASE_CSS = (":root{color-scheme:light;padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) "
            "env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px)}"
            "body{margin:0;font-family:system-ui,-apple-system,sans-serif;font-size:14px}"
            "img{max-width:100%}[hidden]{display:none!important}")


# ---------------------------------------------------------------------------- 네트워크
class Web:
    """재시도가 있는 단순 HTTP. 시험에서는 바꿔 끼운다."""

    def __init__(self, token: str | None = None, tries: int = 6):
        self.token = token
        self.tries = tries
        self.calls = 0

    def request(self, url: str, method: str = "GET", headers: dict | None = None, auth: bool = False):
        """(상태, 본문). 없으면(404·410) (상태, None). 일시적인 오류는 잠시 뒤 다시 시도한다."""
        head = {"User-Agent": USER_AGENT, "Accept": "*/*"}
        head.update(headers or {})
        if auth and self.token:
            head["Authorization"] = "Bearer " + self.token
        for attempt in range(self.tries):
            self.calls += 1
            try:
                with urllib.request.urlopen(urllib.request.Request(url, method=method, headers=head), timeout=60) as r:
                    return r.status, r.read()
            except urllib.error.HTTPError as error:
                if error.code in (404, 410):
                    return error.code, None
                if error.code != 429 and error.code < 500:
                    raise
            except (OSError, http.client.HTTPException):                # 연결 끊김·시간 초과·불완전한 응답
                pass
            time.sleep(min(30, 2 ** attempt))
        raise RuntimeError(f"받지 못함: {url}")


class SiteSource:
    """게시된 사이트(또는 같은 구조의 아무 주소)에서 상대 경로로 받는다."""

    def __init__(self, web: Web, base: str, name: str = "게시 중인 사이트"):
        self.web, self.base, self.name = web, base.rstrip("/") + "/", name

    def get(self, rel: str, fresh: bool = False):
        url = self.base + urllib.parse.quote(rel)
        if fresh:                                    # Pages 앞단 캐시(최대 10분)를 건너뛰어 방금 게시한 manifest 를 받는다
            url += "?v=" + str(time.time_ns())
        return self.web.request(url)[1]


class SeedSource:
    """seed 브랜치의 파일 (GitHub contents API, 원본 그대로). 비공개 저장소에서도 작업 토큰으로 받는다."""

    def __init__(self, web: Web, repo: str, ref: str = SEED_BRANCH, api: str = API):
        self.web, self.repo, self.ref, self.api = web, repo, ref, api.rstrip("/")
        self.name = f"{ref} 브랜치"

    def get(self, rel: str, fresh: bool = False):
        url = (f"{self.api}/repos/{self.repo}/contents/{urllib.parse.quote(rel)}"
               f"?ref={urllib.parse.quote(self.ref)}")
        headers = {"Accept": "application/vnd.github.raw+json", "X-GitHub-Api-Version": "2022-11-28"}
        return self.web.request(url, headers=headers, auth=True)[1]


def api_json(web: Web, url: str, method: str = "GET"):
    status, body = web.request(url, method=method, auth=True,
                               headers={"Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28"})
    return status, (json.loads(body) if body else None)


# ---------------------------------------------------------------------------- manifest 와 파일
def files_of(manifest: dict) -> list:
    """manifest 가 가리키는 데이터 파일 경로 (manifest 자신은 빼고). 이상한 경로가 있으면 ValueError."""
    out = []
    for d in manifest.get("datasets") or []:
        out += [c["file"] for c in d["chunks"]]
        out.append(d["signal"]["file"])
        if d.get("funding"):
            out.append(d["funding"]["file"])
    if manifest.get("verification"):
        out.append(manifest["verification"])
    for rel in out:
        if not isinstance(rel, str) or not SAFE_PATH.match(rel) or ".." in rel.split("/") or rel == MANIFEST:
            raise ValueError(f"manifest 에 올바르지 않은 경로가 있습니다: {rel!r}")
    return list(dict.fromkeys(out))


def intact(rel: str, raw: bytes) -> bool:
    """이름 속 해시가 내용과 맞는지. 이름에 해시가 없는 파일(verification.json)은 늘 참."""
    m = HASHED.search(rel)
    return m is None or hashlib.sha256(raw).hexdigest()[:10] == m.group(1)


def parse_manifest(raw):
    if not raw:
        return None
    try:
        manifest = json.loads(raw)
        if isinstance(manifest, dict) and isinstance(manifest.get("datasets"), list) and manifest["datasets"]:
            files_of(manifest)
            return manifest
    except (ValueError, KeyError, TypeError):
        pass
    return None


def read_manifest(store: Path):
    path = store / MANIFEST
    return json.loads(path.read_text(encoding="utf-8")) if path.exists() else None


def write_manifest(folder: Path, manifest: dict) -> None:
    path = folder / MANIFEST
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(manifest, ensure_ascii=False, indent=1), encoding="utf-8")


def put(path: Path, raw: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + ".part")
    temp.write_bytes(raw)
    temp.replace(path)


def prune(store: Path, manifest: dict) -> int:
    """manifest 가 가리키지 않는 store/data 의 파일을 지운다. 지운 개수."""
    keep = {MANIFEST, *files_of(manifest)}
    removed = 0
    data = store / "data"
    for path in sorted(data.rglob("*"), reverse=True):
        rel = path.relative_to(store).as_posix()
        if path.is_file() and rel not in keep:
            path.unlink()
            removed += 1
        elif path.is_dir() and not any(path.iterdir()):
            path.rmdir()
    return removed


def kst(t) -> str:
    return dt.datetime.fromtimestamp(t, KST).strftime("%Y-%m-%d %H:%M")


def stamp(manifest: dict) -> str:
    t = manifest.get("checked_at") or manifest.get("updated_at")
    return f"마지막 확인 {kst(t)} KST" if t else "확인 기록 없음"


# ---------------------------------------------------------------------------- sync
class Missing(Exception):
    pass


def fetch_quietly(source, rel: str, fresh: bool, log):
    """출처에서 받는다. 없으면 None. 접속 자체가 안 되면 그 출처를 이번 실행에서 더 쓰지 않는다
    (파일마다 재시도 대기를 되풀이하지 않게)."""
    if source is None or getattr(source, "dead", False):
        return None
    try:
        return source.get(rel, fresh=fresh)
    except Exception as error:
        source.dead = True
        log(f"{source.name}: {rel} 을(를) 받지 못해 이번 실행에서는 이 출처를 쓰지 않습니다 ({type(error).__name__}: {error})")
        return None


def gather(store: Path, manifest: dict, order: list, log) -> dict:
    """manifest 의 파일을 store 에 모은다. store 에 해시가 맞는 파일이 있으면 그대로 쓰고,
    없으면 order 의 출처에서 차례로 받는다. 하나라도 구하지 못하면 Missing."""
    counts = {"캐시": 0}
    for rel in files_of(manifest):
        path = store / rel
        hashed = HASHED.search(rel) is not None
        if hashed and path.exists() and intact(rel, path.read_bytes()):
            counts["캐시"] += 1
            continue
        for source in order:
            raw = fetch_quietly(source, rel, False, log)
            if raw is not None and intact(rel, raw):
                put(path, raw)
                counts[source.name] = counts.get(source.name, 0) + 1
                break
            if raw is not None:
                log(f"{source.name}: {rel} 의 내용이 이름 속 해시와 다릅니다 (쓰지 않음)")
        else:
            if not hashed and path.exists():          # 해시 없는 작은 파일: 받지 못하면 갖고 있던 것을 쓴다
                counts["캐시"] += 1
                continue
            raise Missing(rel)
    return counts


def sync(store: Path, live, seed, log=print) -> dict:
    """store/data 를 기준 manifest 에 맞추고 쓰지 않는 파일을 지운다.
    후보는 게시 중인 사이트, seed 브랜치, 캐시에 있던 manifest. 가장 새 것(데이터를 새로 만든 시각 built_at,
    같으면 마지막 확인 시각 checked_at)이 기준이고, 같으면 사이트 > seed > 캐시 순서로 고른다.
    보통은 게시 중인 사이트가 기준이고, 처음 게시할 때나 seed 에 다시 만든 데이터를 올렸을 때는 seed 가 기준이 된다.
    고른 기준의 파일을 다 구하지 못하면 다음 후보로 넘어간다."""
    live_m = parse_manifest(fetch_quietly(live, MANIFEST, True, log))
    seed_m = parse_manifest(fetch_quietly(seed, MANIFEST, True, log))
    store_m = parse_manifest((store / MANIFEST).read_bytes() if (store / MANIFEST).exists() else None)
    newness = lambda m: (int(m.get("built_at") or 0), int(m.get("checked_at") or m.get("updated_at") or 0))
    candidates = [(src, m) for src, m in ((live, live_m), (seed, seed_m), (None, store_m)) if m]
    candidates.sort(key=lambda c: newness(c[1]), reverse=True)            # 정렬은 안정적: 같으면 위 순서 그대로
    sources = [src for src, m in ((live, live_m), (seed, seed_m)) if src is not None and m]   # manifest 를 못 받은 출처는 빼고
    for source, manifest in candidates:
        label = source.name if source else "캐시에 있던 manifest"
        order = [source] + [s for s in sources if s is not source] if source else sources
        try:
            counts = gather(store, manifest, order, log)
        except Missing as error:
            log(f"{label} 기준으로는 파일 {error} 을(를) 구하지 못해 다음 후보로 넘어갑니다")
            continue
        write_manifest(store, manifest)
        removed = prune(store, manifest)
        result = {"source": label, "stamp": stamp(manifest), "counts": counts, "removed": removed,
                  "files": len(files_of(manifest))}
        log(f"기준: {label} ({result['stamp']}) · 파일 {result['files']}개: "
            + ", ".join(f"{k} {v}" for k, v in counts.items() if v) + (f" · 안 쓰는 파일 {removed}개 지움" if removed else ""))
        return result
    raise SystemExit("기준으로 쓸 데이터를 찾지 못했습니다: 게시 중인 사이트도, seed 브랜치도, 캐시도 쓸 수 없습니다.")


# ---------------------------------------------------------------------------- update
def load_updater(path: Path):
    spec = importlib.util.spec_from_file_location("update_data", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def apply(store: Path, result: dict) -> None:
    """갱신 결과(publish·remove)를 store 에 반영한다."""
    for rel, local in result["publish"].items():
        if rel != MANIFEST and (not SAFE_PATH.match(rel) or ".." in rel.split("/")):
            raise ValueError(f"올바르지 않은 게시 경로: {rel!r}")
        put(store / rel, Path(local).read_bytes())
    for rel in result["remove"]:
        if SAFE_PATH.match(rel) and ".." not in rel.split("/") and rel != MANIFEST:
            (store / rel).unlink(missing_ok=True)
    prune(store, read_manifest(store))


def update(store: Path, updater: Path, http=None, now=None) -> dict:
    module = load_updater(updater)
    with tempfile.TemporaryDirectory() as temp:
        result = module.build(store, Path(temp), http=http, now=now)
        apply(store, result)
    return result["summary"]


def needs_alert(manifest: dict) -> list:
    """최근 두 번의 갱신에서 연달아 실패한 데이터셋 (한 번 실패는 다음 실행이 빠진 구간까지 받으므로 알리지 않는다)."""
    log = [row for row in manifest.get("update_log") or [] if isinstance(row, dict)]
    if len(log) < 2:
        return []
    return sorted(set(log[-1].get("errors") or []) & set(log[-2].get("errors") or []))


def describe(summary: dict, manifest: dict) -> str:
    """실행 요약 (마크다운)."""
    entries = {d["id"]: d for d in manifest["datasets"]}
    lines = [f"### 데이터 갱신 {kst(summary['at'])} KST", "",
             "| 데이터셋 | 이전 마지막 봉 | 지금 마지막 봉 | 추가 | 검사 |", "|---|---|---|---:|---|"]
    for ds, rep in summary["datasets"].items():
        venue = entries.get(ds, {}).get("venue")
        if rep.get("error"):
            added, check = "실패", str(rep["error"])[:120].replace("|", "/")
        else:
            added = f"+{rep.get('added', 0):,}분" if rep.get("added") else ("새 봉 없음" if venue == "업비트" else "새 공개 파일 없음")
            off = rep.get("official_4h")
            if off and off.get("compared"):
                check = (f"공식 4시간봉 {off['mismatched']}개 다름" if off["mismatched"]
                         else f"공식 4시간봉 {off['compared']}개 일치")
            elif venue != "업비트" and rep.get("added"):
                check = "체크섬 일치"
            else:
                check = "–"
        lines.append(f"| {ds} | {kst(rep['before'])} | {kst(rep['after'])} | {added} | {check} |")
    lines += ["", f"요청 {summary['requests']:,}회"]
    for error in summary["errors"]:
        lines.append(f"- 실패: {error['dataset']}: {error['error']}")
    return "\n".join(lines) + "\n"


def command_text(text: str) -> str:
    """GitHub 작업 명령(::warning:: 등)에 넣을 수 있게 % 와 줄바꿈을 바꾼다."""
    return text.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")


def github_output(name: str, value: str) -> None:
    path = os.environ.get("GITHUB_OUTPUT")
    if path:
        with open(path, "a", encoding="utf-8") as f:
            f.write(f"{name}={value}\n")


def step_summary(text: str) -> None:
    path = os.environ.get("GITHUB_STEP_SUMMARY")
    if path:
        with open(path, "a", encoding="utf-8") as f:
            f.write(text + "\n")


# ---------------------------------------------------------------------------- assemble
def expand(field: str, lo: int, hi: int):
    """cron 한 칸 → 값 목록 (*, */n, a, a-b, a-b/n, a/n, 쉼표 목록). 모르는 꼴이면 None."""
    values = set()
    for part in field.split(","):
        m = re.fullmatch(r"(\*|\d+(?:-\d+)?)(?:/(\d+))?", part)
        if not m:
            return None
        span, step = m.group(1), int(m.group(2) or 1)
        if span == "*":
            a, b = lo, hi
        elif "-" in span:
            a, b = (int(x) for x in span.split("-"))
        else:
            a = int(span)
            b = hi if m.group(2) else a
        if step < 1 or not lo <= a <= b <= hi:
            return None
        values.update(range(a, b + 1, step))
    return sorted(values)


def check_every(workflow_text: str):
    """워크플로의 schedule cron(UTC)이 하루 종일 N분마다 도는 꼴이면 N(분), 아니면 None (페이지 안내에 쓴다)."""
    exprs = re.findall(r"^\s*-\s*cron:\s*['\"]?([^'\"#\n]+?)['\"]?\s*(?:#.*)?$", workflow_text, re.M)
    if len(exprs) != 1:
        return None
    fields = exprs[0].split()
    if len(fields) != 5 or fields[1:] != ["*", "*", "*", "*"]:
        return None
    minutes = expand(fields[0], 0, 59)
    if not minutes:
        return None
    gaps = {b - a for a, b in zip(minutes, minutes[1:] + [minutes[0] + 60])}
    return gaps.pop() if len(gaps) == 1 else None


def plan_times() -> list:
    """페이지에 보일 갱신 시각(한국 시각 'HH:MM'): 4시간봉이 끝나고 CLOSE_WAIT 가 지난 때."""
    return sorted(dt.datetime.fromtimestamp(h * 3600 + CLOSE_WAIT, KST).strftime("%H:%M") for h in range(0, 24, 4))


def turn_before(now: float) -> int:
    """now 이전의 마지막 갱신 차례 (유닉스 초): 4시간봉이 끝나고 CLOSE_WAIT 가 지난 때."""
    return int(now - CLOSE_WAIT) // H4 * H4 + CLOSE_WAIT


def due(manifest, now: float) -> tuple:
    """게시 중인 데이터가 지난 갱신 차례보다 먼저 확인한 것이면 갱신할 차례다. (차례인가, 이유)"""
    turn = turn_before(now)
    if not isinstance(manifest, dict):
        return True, "게시 중인 사이트의 데이터 목록을 읽지 못해 갱신합니다"
    checked = manifest.get("checked_at") or manifest.get("updated_at")
    if not isinstance(checked, (int, float)) or checked < turn:
        last = kst(checked) if isinstance(checked, (int, float)) else "없음"
        return True, f"{kst(turn)} KST 갱신 차례입니다 (마지막 확인 {last})"
    return False, f"이미 {kst(checked)} KST 에 확인했습니다 · 다음 차례 {kst(turn + H4)} KST"


def live_base(web: Web, repo: str, api: str = API) -> str:
    """게시 중인 사이트 주소. Pages 설정을 읽지 못하면 보통의 프로젝트 사이트 주소로 짐작한다."""
    try:
        _, body = api_json(web, f"{api.rstrip('/')}/repos/{repo}/pages")
        url = (body or {}).get("html_url")
        if isinstance(url, str) and url.startswith("https://"):
            return url
    except Exception:                                        # 확인 단계는 실패하지 않는다 (아래 짐작으로)
        pass
    owner, name = repo.split("/", 1)
    return f"https://{owner.lower()}.github.io/{name}/"


def updater_entry(workflow: Path) -> dict:
    """manifest.updater: 페이지가 상태 줄과 안내에 쓴다."""
    text = workflow.read_text(encoding="utf-8") if workflow.exists() else ""
    return {"host": "github", "script": "updater/update_data.py",
            "schedule": {"tz": "Asia/Seoul", "times": plan_times()},
            "check_every_min": check_every(text), "grace_min": GRACE_MIN}


def build_page(site_src: Path, out: Path) -> list:
    """index.html 과 스크립트(engine-<해시>.js, app-<해시>.js). 만든 스크립트 이름을 돌려준다."""
    page = (site_src / "app.html").read_text(encoding="utf-8")
    scripts = []
    for name, marker in (("engine", "/*__ENGINE__*/"), ("app", "/*__APP__*/")):
        code = (site_src / f"{name}.js").read_text(encoding="utf-8")
        rel = f"{name}-{hashlib.sha256(code.encode('utf-8')).hexdigest()[:10]}.js"
        (out / rel).write_text(code, encoding="utf-8")
        block = "<script>\n" + marker + "\n</script>"
        if block not in page:
            raise ValueError(f"site/app.html 에 {marker} 자리가 없습니다")
        page = page.replace(block, f'<script src="{rel}"></script>')
        scripts.append(rel)
    page = re.sub(r'^<meta name="claude:[^"]*" content="[^"]*">\n', "", page, flags=re.M)   # claude.ai 전용 표시
    cut = page.index("</style>") + len("</style>")
    document = ("<!doctype html>\n<html lang=\"ko\">\n<head>\n<meta charset=\"utf-8\">\n"
                "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1,viewport-fit=cover\">\n"
                "<meta name=\"robots\" content=\"noindex\">\n"            # 링크를 아는 사람만 (검색 결과에 올리지 않음)
                f"<style>{BASE_CSS}</style>\n{page[:cut]}\n</head>\n<body>{page[cut:]}\n</body>\n</html>\n")
    (out / "index.html").write_text(document, encoding="utf-8")
    return scripts


def assemble(store: Path, out: Path, site_src: Path, workflow: Path) -> dict:
    """게시할 폴더를 새로 만든다: 페이지 + store 의 데이터. manifest.updater 는 store 에도 같이 쓴다."""
    manifest = read_manifest(store)
    if manifest is None:
        raise SystemExit("store 에 manifest 가 없습니다 (sync 를 먼저 실행하세요)")
    manifest["updater"] = updater_entry(workflow)
    write_manifest(store, manifest)
    if out.exists():
        shutil.rmtree(out)
    out.mkdir(parents=True)
    build_page(site_src, out)
    for rel in [MANIFEST, *files_of(manifest)]:
        dest = out / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(store / rel, dest)            # 링크 말고 복사 (Pages 게시 묶음은 보통 파일만 받는다)
    return manifest


# ---------------------------------------------------------------------------- seed 브랜치 (복구용 사본)
def seed_age_days(web: Web, repo: str, branch: str = SEED_BRANCH, now=None, api: str = API):
    """seed 브랜치 마지막 커밋이 며칠 전인지. 브랜치가 없으면 None."""
    status, body = api_json(web, f"{api}/repos/{repo}/branches/{urllib.parse.quote(branch)}")
    if body is None:
        return None
    when = dt.datetime.fromisoformat(body["commit"]["commit"]["committer"]["date"].replace("Z", "+00:00"))
    return ((now if now is not None else time.time()) - when.timestamp()) / 86400


def git(args: list, cwd: Path, env: dict | None = None) -> str:
    return subprocess.run(["git", *args], cwd=cwd, env=env, check=True, capture_output=True, text=True).stdout.strip()


def snapshot_commit(store: Path, repo_dir: Path, message: str) -> str:
    """store/data 만 담은, 부모 없는 커밋을 만들어 그 ID 를 돌려준다 (작업 폴더·현재 브랜치는 건드리지 않는다)."""
    git_dir = Path(git(["rev-parse", "--absolute-git-dir"], repo_dir))
    with tempfile.TemporaryDirectory() as temp:
        env = dict(os.environ, GIT_INDEX_FILE=str(Path(temp) / "index"),
                   GIT_AUTHOR_NAME=BOT[0], GIT_AUTHOR_EMAIL=BOT[1], GIT_COMMITTER_NAME=BOT[0], GIT_COMMITTER_EMAIL=BOT[1])
        base = ["--git-dir", str(git_dir), "--work-tree", str(store)]
        git([*base, "add", "-A", "--", "data"], store, env)
        tree = git([*base, "write-tree"], store, env)
        return git([*base, "commit-tree", tree, "-m", message], store, env)


def push_seed(store: Path, repo_dir: Path, remote: str = "origin", branch: str = SEED_BRANCH, log=print) -> str:
    """seed 브랜치를 store/data 의 새 사본으로 바꾼다 (강제 푸시, 이전 사본의 기록은 남기지 않는다).
    바뀌지 않은 파일은 다시 보내지 않도록 이전 사본을 먼저 받아 둔다."""
    try:
        git(["fetch", "--depth=1", "--no-tags", remote, f"+refs/heads/{branch}:refs/remotes/{remote}/{branch}"], repo_dir)
    except subprocess.CalledProcessError:
        log(f"{branch} 브랜치가 아직 없어 새로 만듭니다")
    manifest = read_manifest(store)
    message = f"데이터 사본 ({stamp(manifest)})"
    commit = snapshot_commit(store, repo_dir, message)
    git(["push", "--force", remote, f"{commit}:refs/heads/{branch}"], repo_dir)
    return commit


def seed(store: Path, repo_dir: Path, web: Web, repo: str, every_days: float = 30, branch: str = SEED_BRANCH,
         now=None, log=print) -> bool:
    age = seed_age_days(web, repo, branch, now)
    if age is not None and age < every_days:
        log(f"{branch} 브랜치 사본은 {age:.0f}일 전 것이라 그대로 둡니다 ({every_days:g}일마다 새로 올림)")
        return False
    commit = push_seed(store, repo_dir, branch=branch, log=log)
    log(f"{branch} 브랜치에 새 데이터 사본을 올렸습니다 ({commit[:10]})")
    return True


# ---------------------------------------------------------------------------- 캐시 정리
def prune_cache(web: Web, repo: str, keep: int = 2, prefix: str = CACHE_PREFIX, api: str = API, log=print) -> int:
    """이 작업이 만든 캐시(키가 prefix 로 시작) 가운데 최근 keep 개만 남긴다. 지운 개수."""
    query = urllib.parse.urlencode({"key": prefix, "per_page": 100, "sort": "created_at", "direction": "desc"})
    _, body = api_json(web, f"{api}/repos/{repo}/actions/caches?{query}")
    caches = [c for c in (body or {}).get("actions_caches", []) if str(c.get("key", "")).startswith(prefix)]
    caches.sort(key=lambda c: c.get("created_at", ""), reverse=True)
    for cache in caches[keep:]:
        api_json(web, f"{api}/repos/{repo}/actions/caches/{cache['id']}", method="DELETE")
    removed = max(0, len(caches) - keep)
    log(f"캐시 {len(caches)}개 중 {removed}개를 지웠습니다")
    return removed


# ---------------------------------------------------------------------------- 명령
def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    p = sub.add_parser("sync", help="게시 중인 데이터에 store 를 맞춘다")
    p.add_argument("--store", required=True)
    p.add_argument("--live", help="게시 중인 사이트 주소 (configure-pages 의 base_url)")
    p.add_argument("--seed-repo", help="seed 브랜치를 읽을 저장소 owner/name (GitHub API)")
    p.add_argument("--seed-ref", default=SEED_BRANCH)
    p.add_argument("--seed-base", help="seed 대신 쓸 주소 (시험용: 같은 구조의 사이트)")
    p = sub.add_parser("due", help="갱신할 차례인지 확인한다 (GITHUB_OUTPUT 에 go=1 또는 0)")
    p.add_argument("--repo", required=True, help="owner/name")
    p.add_argument("--event", default="schedule", help="실행을 일으킨 일 (schedule 이 아니면 늘 갱신)")
    p.add_argument("--live", help="게시 중인 사이트 주소 (주지 않으면 Pages 설정에서 읽는다)")
    p = sub.add_parser("update", help="새 시세를 받아 store 에 반영한다")
    p.add_argument("--store", required=True)
    p.add_argument("--updater", default=str(ROOT / "updater" / "update_data.py"))
    p = sub.add_parser("assemble", help="게시할 폴더를 만든다")
    p.add_argument("--store", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--site-src", default=str(ROOT / "site"))
    p.add_argument("--workflow", default=str(ROOT / ".github" / "workflows" / "update.yml"))
    p = sub.add_parser("seed", help="seed 브랜치의 데이터 사본을 필요하면 새로 올린다")
    p.add_argument("--store", required=True)
    p.add_argument("--repo", required=True)
    p.add_argument("--every-days", type=float, default=30)
    p.add_argument("--branch", default=SEED_BRANCH)
    p = sub.add_parser("prune-cache", help="지난 캐시 항목을 지운다")
    p.add_argument("--repo", required=True)
    p.add_argument("--keep", type=int, default=2)
    args = parser.parse_args(argv)

    web = Web(os.environ.get("GITHUB_TOKEN"))
    if args.command == "sync":
        live = SiteSource(web, args.live) if args.live else None
        if args.seed_base:
            seed_src = SiteSource(web, args.seed_base, name="seed 사본")
        elif args.seed_repo:
            seed_src = SeedSource(web, args.seed_repo, args.seed_ref)
        else:
            seed_src = None
        sync(Path(args.store), live, seed_src)
    elif args.command == "due":
        if args.event != "schedule":
            go, why = True, f"{args.event} 실행이라 바로 갱신합니다"
        else:
            try:
                quick = Web(os.environ.get("GITHUB_TOKEN"), tries=2)
                base = args.live or live_base(quick, args.repo)
                go, why = due(parse_manifest(SiteSource(quick, base).get(MANIFEST, fresh=True)), time.time())
            except Exception as error:                       # 확인이 실패하면 갱신 쪽으로 (갱신 단계가 다시 확인한다)
                go, why = True, f"확인하지 못해 갱신합니다: {type(error).__name__}: {error}"
        print(why)
        github_output("go", "1" if go else "0")
    elif args.command == "update":
        store = Path(args.store)
        summary = update(store, Path(args.updater))
        manifest = read_manifest(store)
        text = describe(summary, manifest)
        print(text)
        step_summary(text)
        for error in summary["errors"]:
            print("::warning title=갱신 실패::" + command_text(f"{error['dataset']}: {error['error']}"))
        alert = needs_alert(manifest)
        if alert:
            print("두 번 연달아 실패한 데이터셋: " + ", ".join(alert))
        github_output("alert", "1" if alert else "0")
    elif args.command == "assemble":
        manifest = assemble(Path(args.store), Path(args.out), Path(args.site_src), Path(args.workflow))
        updater = manifest["updater"]
        every = f" · {updater['check_every_min']}분마다 확인" if updater["check_every_min"] else ""
        print(f"게시 폴더를 만들었습니다: {args.out} (갱신 차례 한국 시각 {', '.join(updater['schedule']['times'])}{every})")
    elif args.command == "seed":
        seed(Path(args.store), ROOT, web, args.repo, args.every_days, args.branch)
    elif args.command == "prune-cache":
        prune_cache(web, args.repo, args.keep)
    return 0


if __name__ == "__main__":
    sys.exit(main())
