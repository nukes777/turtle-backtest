/* 터틀 봇 백테스트 화면 (v2).
 * 계산은 engine.js(파이썬 엔진과 결과가 같은지 시험으로 확인한 이식본)가 한다.
 * 시세는 data/manifest.json 에 적힌 연도별 1분봉 조각을 필요한 만큼만 받아 쓴다. */
(function () {
  "use strict";
  const E = window.TurtleEngine;
  const $ = (id) => document.getElementById(id);
  const SVG = "http://www.w3.org/2000/svg";
  const KST = 32400;
  const DAY = 86400;

  const ORIGINAL = Object.assign({}, E.DEFAULTS);           // 원본 봇 설정
  const STRATEGY_KEYS = ["timeframe", "entry_period", "exit_period", "atr_period", "risk", "max_units", "add_step",
    "stop_mult", "include_forming_bar", "trail_below_max", "use_filter", "s2_entry_period", "s2_exit_period", "path",
    "stale_on_empty_open"];
  const NUMBER_FIELDS = {
    entry_period: "int", exit_period: "int", atr_period: "int", max_units: "int", s2_entry_period: "int",
    s2_exit_period: "int", risk: "pct", fee: "pct", slippage: "pct", mmr: "pct", add_step: "num", stop_mult: "num",
    initial_capital: "num", min_order: "num", leverage: "num",
  };
  const BOOL_FIELDS = ["include_forming_bar", "trail_below_max", "use_filter", "funding", "stale_on_empty_open"];
  const LABELS = {
    timeframe: "신호봉", entry_period: "진입 돌파 기간", exit_period: "정리 기간", atr_period: "N(ATR) 기간",
    risk: "위험 비율", max_units: "최대 유닛", add_step: "추가매수 간격", stop_mult: "손절 거리",
    include_forming_bar: "진행 중인 봉 포함", trail_below_max: "최대 유닛 전 정리가 갱신", use_filter: "S2 필터",
    s2_entry_period: "S2 진입 기간", s2_exit_period: "S2 정리 기간", initial_capital: "초기 자본",
    fee: "수수료", slippage: "슬리피지", min_order: "최소 주문", leverage: "레버리지", mmr: "유지증거금률",
    funding: "펀딩비", path: "1분봉 안 순서", stale_on_empty_open: "지표 갱신 지연 재현",
  };
  const TF_LABEL = { minute60: "1시간봉", minute240: "4시간봉", day: "일봉" };
  const PATH_LABEL = { auto: "자동", low_first: "저가 먼저", high_first: "고가 먼저" };
  const COLORS = ["var(--s1)", "var(--s2)", "var(--s3)", "var(--s4)", "var(--s5)", "var(--s6)", "var(--s7)", "var(--s8)"];
  const MAX_COMPARE = 6;

  let M = null;                       // manifest
  const DS = new Map();               // 데이터셋 id → manifest 항목
  let current = null;                 // 마지막 실행 결과
  let scale = "log";
  let unit = "money";
  let tradeFilter = "all";
  const hidden = new Set();           // 범례에서 숨긴 계열
  let compares = [];                  // [{dataset, kind, leverage}]
  let running = false;

  // ------------------------------------------------------------------ 형식
  const kstIso = (t) => new Date((t + KST) * 1000).toISOString();
  const kstDate = (t) => kstIso(t).slice(0, 10);
  const kstDateTime = (t) => { const s = kstIso(t); return s.slice(0, 10) + " " + s.slice(11, 16); };
  const kstShort = (t) => { const s = kstIso(t); return s.slice(2, 10).replace(/-/g, ".") + " " + s.slice(11, 16); };
  function dateToUtc(text, endOfDay) {
    const [y, m, d] = text.split("-").map(Number);
    return Date.UTC(y, m - 1, d + (endOfDay ? 1 : 0)) / 1000 - KST;
  }
  const minus = (text) => String(text).replace(/^-/, "−");
  function won(v) {
    if (v === null || v === undefined || !isFinite(v)) return "–";
    if (v < 0) return minus("-" + won(-v));
    if (v >= 1e12) return (v / 1e12).toFixed(2) + "조원";
    if (v >= 1e8) return (v / 1e8).toFixed(v >= 1e10 ? 0 : 2) + "억원";
    if (v >= 1e4) return Math.round(v / 1e4).toLocaleString("ko-KR") + "만원";
    return Math.round(v).toLocaleString("ko-KR") + "원";
  }
  function usdt(v) {
    if (v === null || v === undefined || !isFinite(v)) return "–";
    if (v < 0) return minus("-" + usdt(-v));
    const digits = v >= 1000 ? 0 : 2;
    return v.toLocaleString("ko-KR", { minimumFractionDigits: digits, maximumFractionDigits: digits }) + " USDT";
  }
  const money = (v, cur) => (cur === "USDT" ? usdt(v) : won(v));
  function axisMoney(v, cur) {
    const trim = (x) => String(+x.toFixed(2));
    if (cur === "USDT") {
      if (v >= 1e6) return trim(v / 1e6) + "M";
      if (v >= 1e3) return trim(v / 1e3) + "k";
      return trim(v);
    }
    if (v >= 1e12) return trim(v / 1e12) + "조";
    if (v >= 1e8) return trim(v / 1e8) + "억";
    if (v >= 1e4) return (v / 1e4).toLocaleString("ko-KR", { maximumFractionDigits: 1 }) + "만";
    return v.toLocaleString("ko-KR");
  }
  function pct(v, digits = 1, sign = true) {
    if (v === null || v === undefined || !isFinite(v)) return "–";
    const text = (v * 100).toLocaleString("ko-KR", { minimumFractionDigits: digits, maximumFractionDigits: digits });
    return (sign && v > 0 ? "+" : "") + minus(text) + "%";
  }
  function fixed(v, digits = 2) { return v === null || v === undefined || !isFinite(v) ? "–" : minus(v.toFixed(digits)); }
  function px(v, cur) {
    if (v === null || v === undefined || !isFinite(v)) return "–";
    if (cur === "USDT") return v.toLocaleString("ko-KR", { minimumFractionDigits: 2, maximumFractionDigits: v < 10 ? 4 : 2 });
    if (v >= 100) return Math.round(v).toLocaleString("ko-KR");
    return v.toLocaleString("ko-KR", { maximumFractionDigits: v >= 1 ? 2 : 4 });
  }
  function duration(h) { return h < 48 ? Math.round(h) + "시간" : (h / 24).toFixed(1) + "일"; }
  const sign = (v) => (v > 0 ? "gain" : v < 0 ? "loss" : "");
  const roundTo = (x, d) => +x.toFixed(d);
  function ago(t) {
    const s = Math.max(0, Date.now() / 1000 - t);
    if (s < 90) return "방금";
    if (s < 3600) return Math.round(s / 60) + "분 전";
    if (s < 2 * DAY) return Math.round(s / 3600) + "시간 전";
    return Math.round(s / DAY) + "일 전";
  }
  const mb = (bytes) => (bytes / 1e6).toLocaleString("ko-KR", { maximumFractionDigits: 1 }) + "MB";

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === "class") node.className = v;
      else if (k === "text") node.textContent = v;
      else node.setAttribute(k, v === true ? "" : v);
    }
    for (const child of [].concat(children || [])) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }
  function svg(tag, attrs) {
    const node = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs || {})) node.setAttribute(k, v);
    return node;
  }
  const nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));

  // ------------------------------------------------------------------ 데이터셋
  function shortName(id) {
    const d = DS.get(id);
    if (!d) return id;
    if (d.venue === "업비트") return "업비트 " + d.symbol.replace("KRW-", "");
    return "바이낸스 " + (d.kind === "perp" ? "선물 " : "현물 ") + d.symbol.replace("USDT", "");
  }
  function longName(id) {
    const d = DS.get(id);
    return d ? d.venue + " · " + d.name + " (" + (d.currency === "KRW" ? "원화" : "USDT") + ")" : id;
  }
  const isPerp = (id) => DS.get(id) && DS.get(id).kind === "perp";
  const currencyOf = (id) => (DS.get(id) ? DS.get(id).currency : "KRW");
  const dataEnd = (d) => liveLast(d) + 60;             // 실행할 때 이어 받은 1분봉(GitHub 판)까지 포함한 데이터 끝
  const storedEnd = (d) => d.last_t + 60;              // 자동 갱신으로 받아 둔 데이터의 끝

  // ------------------------------------------------------------------ 설정 폼
  function readNumber(key) {
    const raw = $(key).value.trim();
    if (raw === "") throw new Error(LABELS[key] + " 값을 입력하세요");
    let x = Number(raw);
    if (!isFinite(x)) throw new Error(LABELS[key] + " 값이 숫자가 아닙니다");
    if (NUMBER_FIELDS[key] === "int" && !Number.isInteger(x)) throw new Error(LABELS[key] + "은(는) 정수로 입력하세요");
    if (NUMBER_FIELDS[key] === "pct") x = x / 100;
    return x;
  }
  function readForm() {
    const id = $("dataset").value;
    const d = DS.get(id);
    if (!d) throw new Error("데이터셋을 고르세요");
    const perp = d.kind === "perp";
    const values = { market: perp ? "perp" : "spot", qty_step: d.defaults.qty_step };
    for (const key of Object.keys(NUMBER_FIELDS)) {
      if (!perp && (key === "leverage" || key === "mmr")) continue;
      values[key] = readNumber(key);
    }
    if (!perp) { values.leverage = 1; values.mmr = ORIGINAL.mmr; }
    for (const key of BOOL_FIELDS) values[key] = $(key).checked;
    if (!perp) values.funding = true;
    values.timeframe = document.querySelector('input[name="timeframe"]:checked').value;
    values.path = $("path").value;
    return E.makeParams(values);
  }
  function writeForm(p) {
    for (const [key, kind] of Object.entries(NUMBER_FIELDS)) {
      if (p[key] === undefined) continue;
      $(key).value = kind === "pct" ? roundTo(p[key] * 100, 8) : p[key];
    }
    for (const key of BOOL_FIELDS) if (p[key] !== undefined) $(key).checked = !!p[key];
    const radio = document.querySelector('input[name="timeframe"][value="' + p.timeframe + '"]');
    if (radio) radio.checked = true;
    if (p.path) $("path").value = p.path;
    refreshForm();
  }
  function datasetDefaults(id) {
    const d = DS.get(id);
    return Object.assign({ leverage: 1, mmr: ORIGINAL.mmr, funding: true }, d ? d.defaults : {});
  }
  function applyDatasetDefaults(id) {
    const def = datasetDefaults(id);
    writeForm({ fee: def.fee, min_order: def.min_order, initial_capital: def.initial_capital,
      leverage: isPerp(id) ? Math.max(1, Number($("leverage").value) || def.leverage) : 1, mmr: def.mmr, funding: true });
  }
  function same(a, b) {
    if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b));
    return a === b;
  }
  function changedKeys(p, id) {
    const def = datasetDefaults(id);
    const out = STRATEGY_KEYS.filter((k) => !same(p[k], ORIGINAL[k]));
    for (const k of ["fee", "min_order", "initial_capital"]) if (!same(p[k], def[k])) out.push(k);
    if (!same(p.slippage, ORIGINAL.slippage)) out.push("slippage");
    return out;
  }
  function softRead() { try { return readForm(); } catch (e) { return null; } }

  function refreshForm() {
    const id = $("dataset").value;
    const d = DS.get(id);
    $("s2fields").hidden = !$("use_filter").checked;
    $("stale_on_empty_open").disabled = !$("include_forming_bar").checked;
    if (!$("include_forming_bar").checked) $("stale_on_empty_open").checked = false;
    $("perpGroup").hidden = !isPerp(id);
    const cur = currencyOf(id);
    $("capitalLabel").textContent = "초기 자본(" + (cur === "KRW" ? "원" : "USDT") + ")";
    $("minOrderLabel").textContent = "최소 주문(" + (cur === "KRW" ? "원" : "USDT") + ")";
    const p = softRead();
    const changed = p ? changedKeys(p, id) : [];
    for (const key of Object.keys(NUMBER_FIELDS).concat(["path"])) {
      const box = $(key).closest(".field");
      if (box) box.classList.toggle("changed", changed.includes(key));
    }
    const capital = Number($("initial_capital").value);
    $("capitalHint").textContent = isFinite(capital) && capital > 0 ? "= " + money(capital, cur) : "";
    if (d) {
      $("datasetHint").textContent = kstDate(d.first_t) + " ~ " + kstDateTime(dataEnd(d)) + " · 1분봉 " +
        d.minutes.toLocaleString("ko-KR") + "개";
    }
    syncPresets();
    updateSummary(p);
  }
  function ruleNodes(p) {
    const b = (t) => el("b", { text: t });
    const nodes = [
      b(TF_LABEL[p.timeframe]), "마다 지표를 다시 계산. ", b(p.entry_period + "봉 고가"), " 돌파 시 1유닛 매수 → 진입가에서 ",
      b(p.add_step + "N"), "씩 오를 때마다 추가 (최대 ", b(p.max_units + "유닛"), ") → 손절가(마지막 매수가 − ",
      b(p.stop_mult + "N"), ")와 ", b(p.exit_period + "봉 저가"), " 중 높은 값 아래로 내려가면 전량 매도. N = ", p.atr_period,
      "봉 ATR, 1유닛 = 자산 × min(", roundTo(p.risk * 100, 4) + "% ÷ (N ÷ 가격), 1/" + p.max_units + ")",
    ];
    if (p.market === "perp") nodes.push(" × 레버리지 ", b(p.leverage + "배"));
    nodes.push(". 판단은 1분봉마다.");
    if (p.stale_on_empty_open) nodes.push(" 신호봉 첫 1분에 체결이 없으면 실제 봇처럼 직전 봉 기준 지표를 씁니다.");
    return nodes;
  }
  function updateSummary(p) {
    const parts = [shortName($("dataset").value), p ? TF_LABEL[p.timeframe] : "", $("start").value + "~" + $("end").value];
    if (p && p.market === "perp") parts.push(p.leverage + "배");
    if (compares.length) parts.push("비교 " + compares.length + "개");
    $("summaryText").textContent = parts.filter(Boolean).join(" · ");
  }

  // 기간 빠른 선택
  function presetsFor(d) {
    const last = kstDate(dataEnd(d) - 1), first = kstDate(d.first_t);
    const back = (years) => { const x = new Date(last + "T00:00:00Z"); x.setUTCFullYear(x.getUTCFullYear() - years); return x.toISOString().slice(0, 10); };
    const list = [["전체", first], ["2018년부터", "2018-01-01"], ["2020년 3월부터", "2020-03-01"], ["최근 5년", back(5)],
      ["최근 3년", back(3)], ["최근 1년", back(1)], ["최근 3개월", (() => { const x = new Date(last + "T00:00:00Z"); x.setUTCMonth(x.getUTCMonth() - 3); return x.toISOString().slice(0, 10); })()]];
    return list.filter(([, start]) => start >= first).map(([label, start]) => ({ label, start, end: last }));
  }
  function buildPresets() {
    const d = DS.get($("dataset").value);
    const box = $("presets");
    box.replaceChildren();
    if (!d) return;
    for (const preset of presetsFor(d)) {
      const button = el("button", { type: "button", class: "chip", "aria-pressed": "false", text: preset.label });
      button.dataset.start = preset.start;
      button.dataset.end = preset.end;
      button.addEventListener("click", () => { $("start").value = preset.start; $("end").value = preset.end; refreshForm(); });
      box.append(button);
    }
    $("start").min = $("end").min = kstDate(d.first_t);
    $("start").max = $("end").max = kstDate(dataEnd(d) - 1);
  }
  function syncPresets() {
    for (const chip of $("presets").children) {
      chip.setAttribute("aria-pressed", String(chip.dataset.start === $("start").value && chip.dataset.end === $("end").value));
    }
  }

  // ------------------------------------------------------------------ 비교 대상
  /* 닫힌 목록에서도 거래소가 보이도록 선택지 글자에 거래소 이름을 넣는다. compact: 비교 행처럼 좁은 곳 */
  function datasetOptions(select, value, compact) {
    select.replaceChildren();
    const groups = new Map();
    for (const d of M.datasets) {
      const label = d.venue + " (" + (d.currency === "KRW" ? "원화" : "USDT") + ")";
      if (!groups.has(label)) groups.set(label, el("optgroup", { label }));
      const text = compact ? shortName(d.id)
        : d.venue + " " + d.name + (d.venue === "업비트" ? " (" + d.symbol + ")" : " (" + d.symbol + ")");
      groups.get(label).append(el("option", { value: d.id, text }));
    }
    for (const g of groups.values()) select.append(g);
    if (value) select.value = value;
  }
  function renderCompares() {
    const box = $("cmpList");
    box.replaceChildren();
    compares.forEach((c, i) => {
      const ds = el("select", { "aria-label": "비교 " + (i + 1) + " 데이터셋" });
      datasetOptions(ds, c.dataset, true);
      const kind = el("select", { "aria-label": "비교 " + (i + 1) + " 종류" }, [
        el("option", { value: "turtle", text: "터틀" }), el("option", { value: "hold", text: "보유" })]);
      kind.value = c.kind;
      const lev = el("input", { type: "number", class: "lev", min: "1", max: "125", step: "1", value: String(c.leverage),
        "aria-label": "비교 " + (i + 1) + " 레버리지(배)", title: "레버리지(배)" });
      lev.disabled = !isPerp(c.dataset);
      const del = el("button", { type: "button", class: "icon", "aria-label": "비교 " + (i + 1) + " 지우기", text: "×" });
      ds.addEventListener("change", () => { c.dataset = ds.value; lev.disabled = !isPerp(c.dataset); if (!isPerp(c.dataset)) c.leverage = 1; lev.value = c.leverage; updateSummary(softRead()); });
      kind.addEventListener("change", () => { c.kind = kind.value; });
      lev.addEventListener("input", () => { const v = Number(lev.value); if (isFinite(v) && v >= 1) c.leverage = v; });
      del.addEventListener("click", () => { compares.splice(i, 1); renderCompares(); });
      box.append(el("div", { class: "cmp-row" }, [el("i", { class: "sw", style: "background:" + COLORS[2 + i] }), ds, kind, lev, del]));
    });
    $("cmpCount").textContent = compares.length ? compares.length + " / " + MAX_COMPARE : "";
    $("cmpAdd").disabled = compares.length >= MAX_COMPARE;
    updateSummary(softRead());
  }
  function addCompare(c) {
    if (compares.length >= MAX_COMPARE) return false;
    const key = (x) => x.dataset + "|" + x.kind + "|" + (isPerp(x.dataset) ? x.leverage : 1);
    if (compares.some((x) => key(x) === key(c))) return false;
    compares.push({ dataset: c.dataset, kind: c.kind, leverage: isPerp(c.dataset) ? c.leverage : 1 });
    return true;
  }
  function applyComparePreset(name) {
    const primary = $("dataset").value;
    const has = (id) => DS.has(id);
    const isPrimary = (c) => c.dataset === primary && c.kind === "turtle" && (!isPerp(primary) || c.leverage === Number($("leverage").value));
    let list = [];
    if (name === "clear") { compares = []; renderCompares(); return; }
    if (name === "venues") list = [{ dataset: "upbit-KRW-BTC", kind: "turtle" }, { dataset: "binance-spot-BTCUSDT", kind: "turtle" }, { dataset: "binance-perp-BTCUSDT", kind: "turtle", leverage: 1 }];
    if (name === "leverage") list = [1, 2, 3].map((l) => ({ dataset: "binance-perp-BTCUSDT", kind: "turtle", leverage: l }));
    if (name === "holds") list = [{ dataset: "upbit-KRW-BTC", kind: "hold" }, { dataset: "binance-spot-BTCUSDT", kind: "hold" }, { dataset: "binance-perp-BTCUSDT", kind: "hold", leverage: 1 }];
    for (const c of list) {
      c.leverage = c.leverage || 1;
      if (!has(c.dataset) || isPrimary(c)) continue;
      if (c.kind === "hold" && c.dataset === primary && (!isPerp(primary) || c.leverage === Number($("leverage").value))) continue;
      addCompare(c);
    }
    renderCompares();
  }

  // ------------------------------------------------------------------ 시세 받기 (연도별 조각, 메모리 한도 안에서 보관)
  const store = { entries: new Map(), pending: new Map(), total: 0,
    budget: ((navigator.deviceMemory && navigator.deviceMemory <= 4) || matchMedia("(pointer: coarse)").matches) ? 220e6 : 520e6 };
  const fundingCache = new Map();

  function base64ToBytes(text) {
    const binary = atob(text);
    const n = binary.length;
    const bytes = new Uint8Array(n);
    for (let i = 0; i < n; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  async function gunzip(bytes) {
    if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
    if (window.DecompressionStream) {
      const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    }
    if (window.pako) return window.pako.ungzip(bytes);
    throw new Error("이 브라우저는 압축 해제를 지원하지 않습니다. 최신 브라우저에서 열어 주세요.");
  }
  async function fetchText(file, onBytes) {
    let response;
    try { response = await fetch(file); } catch (e) { throw new Error("시세 파일을 받지 못했습니다(" + file + "). 연결을 확인하고 다시 실행해 보세요."); }
    if (!response.ok) throw new Error("시세 파일을 받지 못했습니다(HTTP " + response.status + ", " + file + "). 새로 고침해 보세요.");
    if (!response.body || !response.body.getReader) { const text = await response.text(); onBytes(text.length); return text; }
    const reader = response.body.getReader();
    const parts = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value); got += value.length; onBytes(value.length);
    }
    const all = new Uint8Array(got);
    let at = 0;
    for (const p of parts) { all.set(p, at); at += p.length; }
    return new TextDecoder("ascii").decode(all);
  }
  async function loadChunk(file, onBytes) {
    const hit = store.entries.get(file);
    if (hit) { hit.used = performance.now(); return hit.data; }
    if (store.pending.has(file)) return store.pending.get(file);
    const job = (async () => {
      const text = await fetchText(file, onBytes);
      const data = E.decodeQ(await gunzip(base64ToBytes(text.trim())));
      const size = data.t.length * (4 + 4 * data.o.BYTES_PER_ELEMENT);
      store.entries.set(file, { data, size, used: performance.now() });
      store.total += size;
      return data;
    })();
    store.pending.set(file, job);
    try { return await job; } finally { store.pending.delete(file); }
  }
  function trimStore(pinned) {
    if (store.total <= store.budget) return;
    const list = [...store.entries.entries()].filter(([f]) => !pinned.has(f)).sort((a, b) => a[1].used - b[1].used);
    for (const [f, e] of list) {
      if (store.total <= store.budget) break;
      store.entries.delete(f);
      store.total -= e.size;
    }
  }
  async function loadFunding(d) {
    if (!d.funding) return null;
    if (fundingCache.has(d.funding.file)) return fundingCache.get(d.funding.file);
    const response = await fetch(d.funding.file);
    if (!response.ok) throw new Error("펀딩비 파일을 받지 못했습니다(HTTP " + response.status + ")");
    const body = await response.json();
    fundingCache.set(d.funding.file, body);
    return body;
  }
  function neededChunks(d, start, end) {
    const list = d.chunks.filter((c) => c.last_t >= start && c.first_t < end);
    const last = d.chunks[d.chunks.length - 1];
    if (liveRows(d, end) && last && !list.includes(last)) list.push(last);   // 이어 받은 봉을 쓸 때는 바로 앞 조각도 (앞 봉 시각을 엔진이 알도록)
    return list;
  }

  /* 여러 데이터셋의 필요한 조각을 받는다. 진행 상황은 바이트 기준. */
  async function loadAll(ids, start, end) {
    const jobs = [];
    for (const id of ids) {
      const d = DS.get(id);
      jobs.push({ id, file: d.signal.file, bytes: d.signal.bytes, label: shortName(id) + " 1시간봉" });
      for (const c of neededChunks(d, start, end)) jobs.push({ id, file: c.file, bytes: c.bytes, label: shortName(id) + " " + c.year + "년" });
    }
    const todo = jobs.filter((j) => !store.entries.has(j.file));
    const total = todo.reduce((s, j) => s + j.bytes, 0);
    let got = 0, done = 0;
    const show = (label) => progress(todo.length ? "시세 받는 중 · " + label + " (" + done + "/" + todo.length + "개, " + mb(got) + " / " + mb(total) + ")" : "계산 준비 중", total ? got / total : 1);
    const results = new Map();
    let next = 0;
    async function worker() {
      while (next < jobs.length) {
        const job = jobs[next++];
        const cached = store.entries.has(job.file);
        if (!cached) show(job.label);
        const data = await loadChunk(job.file, (n) => { got += n; show(job.label); });
        if (!cached) { done += 1; show(job.label); }
        results.set(job.file, data);
      }
    }
    await Promise.all([worker(), worker(), worker()]);
    progress("압축 푸는 중", 1);
    const out = new Map();
    for (const id of ids) {
      const d = DS.get(id);
      let signal = results.get(d.signal.file), chunks = neededChunks(d, start, end).map((c) => results.get(c.file));
      const live = liveRows(d, end);
      if (live) { chunks = chunks.concat([liveChunk(live)]); signal = liveSignal(signal, live); }
      out.set(id, { d, signal, chunks, funding: await loadFunding(d) });
    }
    trimStore(new Set(jobs.map((j) => j.file)));
    return out;
  }

  // ------------------------------------------------------------------ 업비트 최신 1분봉 이어 받기 ('지금 갱신'과 백테스트 실행 때)
  /* 브라우저가 업비트 공개 시세 API에 바로 접속할 수 있다(업비트가 다른 사이트에서 오는 요청을 허용한다).
     그래서 '지금 갱신'을 누르거나 백테스트를 실행할 때 마지막 자동 갱신 이후의 완성된 1분봉을 받아 이 페이지의 메모리에만 이어 붙인다.
       - 규칙은 자동 갱신(updater/update_data.py)과 같다: 완성된 봉만, 분 경계·순서·가격 검사,
         1시간봉은 새 봉이 든 첫 시간부터 다시 묶는다. 그래서 계산 결과가 같은 봉으로 자동 갱신한 뒤의 결과와 같다.
       - 빈 구간 없이 이어질 때만 쓴다. 자동 갱신이 멈춰 공백이 이틀을 넘으면 받지 않는다.
       - 이어 받은 봉이 든 완성된 4시간봉은 자동 갱신처럼 업비트 공식 4시간봉과 대조한다. */
  // ---- 이어 받기 순수 함수 시작 (tests/backtest/live_runner.cjs 가 떼어 내 시험한다)
  const UPBIT_MINUTES = "https://api.upbit.com/v1/candles/minutes/1";
  const LIVE_MAX_MIN = 2 * 1440;                       // 이보다 긴 공백은 이어 받지 않는다
  const upbitTo = (t) => new Date(t * 1000).toISOString().slice(0, 19) + "Z";
  /* after(유닉스 초) 뒤의 완성된 업비트 1분봉 → { t, o, h, l, c } (배열, 시각 순).
     가장 최근 쪽부터 200개씩 거꾸로 받는다. 완성 여부는 이 기기의 시계가 아니라 업비트가 돌려준 체결 시각으로 판단한다:
     첫 쪽(가장 최근)의 가장 늦은 체결 시각보다 먼저 끝난 봉만 쓴다(진행 중인 봉과, 경우에 따라 막 끝난 봉 하나는 다음 실행 때 받는다). */
  async function upbitMinutes(market, after, getJson) {
    const rows = new Map();
    let bound = null, cursor = null, reached = false;
    for (let page = 0; page <= LIVE_MAX_MIN / 200 + 1 && !reached; page++) {
      const items = await getJson(UPBIT_MINUTES + "?market=" + encodeURIComponent(market) + "&count=200" +
        (cursor === null ? "" : "&to=" + encodeURIComponent(upbitTo(cursor))));
      if (!Array.isArray(items)) throw new Error("응답 형식이 다릅니다");
      if (!items.length) { reached = true; break; }
      if (bound === null) {
        bound = Math.max(...items.map((it) => Number(it.timestamp) / 1000));
        if (!Number.isFinite(bound)) throw new Error("체결 시각이 없습니다");
      }
      let oldest = Infinity;
      for (const it of items) {
        const t = Date.parse(String(it.candle_date_time_utc) + "Z") / 1000;
        if (!Number.isFinite(t)) throw new Error("봉 시각을 읽지 못했습니다");
        oldest = Math.min(oldest, t);
        if (t > after && t + 60 <= bound) {
          rows.set(t, [Number(it.opening_price), Number(it.high_price), Number(it.low_price), Number(it.trade_price)]);
        }
      }
      if (oldest <= after + 60) reached = true;
      else if (cursor !== null && oldest >= cursor) break;
      cursor = oldest;
    }
    if (!reached) throw new Error("마지막 자동 갱신 뒤 공백이 너무 깁니다");
    const out = { t: [], o: [], h: [], l: [], c: [] };
    let previous = after;
    for (const t of [...rows.keys()].sort((a, b) => a - b)) {
      const [o, h, l, c] = rows.get(t);
      if (t % 60 || t <= previous) throw new Error("봉 시각이 어긋납니다");
      if (![o, h, l, c].every((v) => Number.isFinite(v) && v > 0)) throw new Error("가격이 올바르지 않습니다");
      if (h < Math.max(o, c) || l > Math.min(o, c)) throw new Error("고가·저가가 시가·종가를 감싸지 않습니다");
      out.t.push(t); out.o.push(o); out.h.push(h); out.l.push(l); out.c.push(c);
      previous = t;
    }
    return out;
  }
  /* 이어 받은 1분봉 → 엔진이 읽는 조각 (가격은 실수 그대로, unit·scale 1) */
  function liveChunk(rows) {
    return { t: Uint32Array.from(rows.t), o: Float64Array.from(rows.o), h: Float64Array.from(rows.h), l: Float64Array.from(rows.l),
      c: Float64Array.from(rows.c), period: 60, unit: 1, scale: 1 };
  }
  /* 받아 둔 1시간봉 + 이어 받은 1분봉. 새 봉이 든 첫 시간부터 다시 묶는다(자동 갱신과 같은 방식).
     받아 둔 마지막 시간봉은 그 시간 앞부분의 1분봉을 묶은 것이므로, 같은 시간이면 그 봉의 시가·고가·저가를 이어 쓴다. */
  function liveSignal(signal, rows) {
    const U = signal.unit || 1, S = signal.scale || 1;
    const t = [], o = [], h = [], l = [], c = [];
    const hour0 = rows.t[0] - rows.t[0] % 3600;
    let cur = null;
    for (let i = 0; i < signal.t.length; i++) {
      const bar = [signal.t[i], signal.o[i] * U / S, signal.h[i] * U / S, signal.l[i] * U / S, signal.c[i] * U / S];
      if (bar[0] < hour0) { t.push(bar[0]); o.push(bar[1]); h.push(bar[2]); l.push(bar[3]); c.push(bar[4]); }
      else if (bar[0] === hour0) cur = bar;
      else throw new Error("1시간봉이 1분봉보다 앞서 있습니다");
    }
    for (let k = 0; k < rows.t.length; k++) {
      const b = rows.t[k] - rows.t[k] % 3600;
      if (cur && cur[0] === b) { cur[2] = Math.max(cur[2], rows.h[k]); cur[3] = Math.min(cur[3], rows.l[k]); cur[4] = rows.c[k]; continue; }
      if (cur) { t.push(cur[0]); o.push(cur[1]); h.push(cur[2]); l.push(cur[3]); c.push(cur[4]); }
      cur = [b, rows.o[k], rows.h[k], rows.l[k], rows.c[k]];
    }
    if (cur) { t.push(cur[0]); o.push(cur[1]); h.push(cur[2]); l.push(cur[3]); c.push(cur[4]); }
    return { t: Uint32Array.from(t), o: Float64Array.from(o), h: Float64Array.from(h), l: Float64Array.from(l), c: Float64Array.from(c),
      period: 3600, unit: 1, scale: 1 };
  }
  const UPBIT_4H = "https://api.upbit.com/v1/candles/minutes/240";
  const BAR4H = 4 * 3600;                              // 업비트 4시간봉: UTC 0·4·8·12·16·20시(한국 시각 9·13·17·21·1·5시) 시작
  /* 받아 둔 1시간봉 + 이어 받은 1분봉 → 이어 받은 봉이 든 완성된 4시간봉 [{t, o, h, l, c}].
     자동 갱신의 대조와 같은 범위: 첫 이어 받은 봉이 든 4시간봉부터 마지막으로 완성된 4시간봉까지. */
  function liveBars4h(signal, rows) {
    const n = rows.t.length;
    if (!n) return [];
    const since = rows.t[0] - rows.t[0] % BAR4H;
    const until = rows.t[n - 1] + 60 - (rows.t[n - 1] + 60) % BAR4H;
    const hourly = liveSignal(signal, rows);
    const bars = [];
    for (let i = 0; i < hourly.t.length; i++) {
      const t = hourly.t[i];
      if (t < since || t >= until) continue;
      const b = t - t % BAR4H, last = bars[bars.length - 1];
      if (last && last.t === b) { last.h = Math.max(last.h, hourly.h[i]); last.l = Math.min(last.l, hourly.l[i]); last.c = hourly.c[i]; }
      else bars.push({ t: b, o: hourly.o[i], h: hourly.h[i], l: hourly.l[i], c: hourly.c[i] });
    }
    return bars;
  }
  /* 내가 묶은 4시간봉과 업비트 공식 4시간봉(API 응답 그대로) 대조 → { compared, mismatched } */
  function compare4h(mine, official) {
    const near = (a, b) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b));
    const byT = new Map(mine.map((b) => [b.t, b]));
    let compared = 0, mismatched = 0;
    for (const it of official) {
      const b = byT.get(Date.parse(String(it.candle_date_time_utc) + "Z") / 1000);
      if (!b) continue;
      compared += 1;
      if (!(near(b.o, Number(it.opening_price)) && near(b.h, Number(it.high_price)) &&
            near(b.l, Number(it.low_price)) && near(b.c, Number(it.trade_price)))) mismatched += 1;
    }
    return { compared, mismatched };
  }
  // ---- 이어 받기 순수 함수 끝
  const LIVE = new Map();          // 데이터셋 id → { t, o, h, l, c (배열), at: 마지막으로 확인한 때(ms), added: 그때 붙은 봉 수, official: 4시간봉 대조 }
  const liveErr = new Map();       // 데이터셋 id → 마지막 실패 사유
  const liveOn = (d) => !!d && d.venue === "업비트" && typeof d.symbol === "string";
  const liveLast = (d) => { const x = LIVE.get(d.id); return x && x.t.length ? x.t[x.t.length - 1] : d.last_t; };
  /* 이번 계산(끝 end)에 쓸 이어 받은 봉. 없거나 필요 없으면 null */
  function liveRows(d, end) { const x = LIVE.get(d.id); return x && x.t.length && x.t[0] < end ? x : null; }
  async function getJson(url) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 8000);
    try {
      const response = await fetch(url, { signal: ctl.signal, cache: "no-store" });
      if (!response.ok) throw new Error("HTTP " + response.status);
      return await response.json();
    } catch (e) {
      throw new Error(e && e.name === "AbortError" ? "응답 없음" : (e && e.message) || String(e));
    } finally { clearTimeout(timer); }
  }
  /* 업비트 데이터셋마다, 가진 마지막 봉 뒤의 완성된 1분봉을 받아 붙인다. 실패해도 계산은 받아 둔 데이터로 계속한다.
     '지금 갱신'과 백테스트 실행이 겹쳐도 같은 봉을 두 번 붙이지 않도록 하나씩 차례로 처리한다.
     돌려주는 값: 데이터셋 id → 이번에 붙인 봉 수 (받지 않았거나 실패했으면 0) */
  let topUpQueue = Promise.resolve();
  function topUp(ids, fetchJson = getJson, nowMs = Date.now(), force = false) {
    const job = topUpQueue.then(() => topUpNow(ids, fetchJson, nowMs, force));
    topUpQueue = job.catch(() => {});
    return job;
  }
  async function topUpNow(ids, fetchJson, nowMs, force) {
    const added = {};
    for (const id of ids) {                            // 차례로 (업비트 시세 요청 한도: 초당 10회)
      const d = DS.get(id);
      if (!liveOn(d)) continue;
      added[id] = 0;
      const have = LIVE.get(id) || { t: [], o: [], h: [], l: [], c: [], at: 0, added: 0, official: null };
      if (!force && nowMs - have.at < 20000) continue; // 방금 확인했으면 건너뜀
      const after = liveLast(d);
      if (nowMs / 1000 - after > LIVE_MAX_MIN * 60) { liveErr.set(id, "자동 갱신 데이터가 이틀 넘게 지나 이어 받지 않았습니다"); continue; }
      try {
        const rows = await upbitMinutes(d.symbol, after, fetchJson);
        for (const k of ["t", "o", "h", "l", "c"]) for (const v of rows[k]) have[k].push(v);
        have.at = nowMs;
        have.added = added[id] = rows.t.length;
        LIVE.set(id, have);
        liveErr.delete(id);
      } catch (e) {
        liveErr.set(id, "업비트에서 최신 1분봉을 받지 못했습니다(" + ((e && e.message) || e) + ")");
      }
    }
    return added;
  }
  /* 이어 받은 1분봉이 든 완성된 4시간봉을 업비트 공식 4시간봉과 대조한다(자동 갱신과 같은 검사). 이미 대조한 범위면 건너뛴다. */
  async function verifyLive(ids, fetchJson = getJson) {
    for (const id of ids) {
      const d = DS.get(id), x = LIVE.get(id);
      if (!liveOn(d) || !x || !x.t.length) continue;
      const upTo = x.t[x.t.length - 1];
      if (x.official && x.official.upTo === upTo && !x.official.error) continue;
      try {
        const mine = liveBars4h(await loadChunk(d.signal.file, () => {}), x);
        let result = { compared: 0, mismatched: 0 };
        if (mine.length) {
          const to = upbitTo(mine[mine.length - 1].t + BAR4H);
          const official = await fetchJson(UPBIT_4H + "?market=" + encodeURIComponent(d.symbol) + "&count=" + Math.min(200, mine.length) +
            "&to=" + encodeURIComponent(to));
          if (!Array.isArray(official)) throw new Error("응답 형식이 다릅니다");
          result = compare4h(mine, official);
          if (result.compared < mine.length) throw new Error("공식 4시간봉 " + (mine.length - result.compared) + "개를 받지 못했습니다");
        }
        x.official = Object.assign(result, { upTo });
      } catch (e) {
        x.official = { error: (e && e.message) || String(e), upTo };
      }
    }
  }
  /* 4시간봉 대조 결과 한 줄: (공식 4시간봉 1개 일치) 처럼. 아직 완성된 4시간봉이 없으면 빈 문자열 */
  function officialText(o) {
    if (!o) return "";
    if (o.error) return " (공식 4시간봉 대조 못 함)";
    if (!o.compared) return "";
    return o.mismatched ? " (공식 4시간봉 " + o.compared + "개 중 " + o.mismatched + "개 다름)" : " (공식 4시간봉 " + o.compared + "개 일치)";
  }
  /* 데이터 끝이 바뀌었을 때: 기간 끝이 마지막 날이었으면 따라가고, 빠른 선택·안내·상태를 다시 그린다 */
  function afterDataChange(lastDay) {
    const primary = DS.get($("dataset").value);
    if (primary && $("end").value === lastDay) $("end").value = kstDate(dataEnd(primary) - 1);
    buildPresets();
    refreshForm();
    $("dataNote").textContent = freshnessText();
    renderDataStatus();
  }
  const lastDayOf = () => { const d = DS.get($("dataset").value); return d ? kstDate(dataEnd(d) - 1) : null; };
  /* 실행 직전에 이어 받고 대조한 뒤, 데이터 끝이 날짜를 넘겼으면 기간 끝·빠른 선택·안내를 맞춘다 */
  async function freshen(ids) {
    const button = $("runBtn");
    const lastDay = lastDayOf();
    running = true;
    button.disabled = true;
    button.textContent = "최신 시세 확인 중…";
    try { await topUp(ids); await verifyLive(ids); } finally { running = false; button.disabled = false; button.textContent = "백테스트 실행"; }
    afterDataChange(lastDay);
  }
  /* 계산 결과 아래에 붙일 안내: 어느 데이터셋을 어디까지 이어 받았는지, 못 받았는지 */
  function liveNotes(ids, end) {
    const notes = [];
    for (const id of ids) {
      const d = DS.get(id);
      if (!liveOn(d)) continue;
      const x = liveRows(d, end);
      if (x) notes.push(shortName(id) + ": 업비트에서 바로 받은 최신 1분봉 " + x.t.length.toLocaleString("ko-KR") + "개를 이어 붙여 " +
        kstDateTime(x.t[x.t.length - 1] + 60) + "까지 계산했습니다(자동 갱신 데이터는 " + kstDateTime(storedEnd(d)) + "까지)" +
        officialText(x.official).replace(/^ \((.*)\)$/, ", $1") + ".");
      if (liveErr.has(id)) notes.push(shortName(id) + ": " + liveErr.get(id) + ". 자동 갱신 데이터로 계산했습니다.");
    }
    return notes;
  }

  // ------------------------------------------------------------------ 실행
  function progress(text, frac) {
    $("progress").hidden = text === null;
    if (text === null) return;
    $("progressText").textContent = text;
    $("progressBar").style.width = Math.round(Math.max(0, Math.min(1, frac)) * 100) + "%";
  }
  function showError(message) { $("formError").textContent = message; $("formError").hidden = !message; }
  function openSettings() { $("settings").open = true; }

  function seriesParams(base, c) {
    const d = DS.get(c.dataset);
    const perp = d.kind === "perp";
    const p = {};
    for (const k of STRATEGY_KEYS) p[k] = base[k];
    Object.assign(p, { slippage: base.slippage, fee: d.defaults.fee, min_order: d.defaults.min_order, qty_step: d.defaults.qty_step,
      initial_capital: d.defaults.initial_capital, market: perp ? "perp" : "spot", leverage: perp ? c.leverage : 1,
      mmr: perp ? (base.market === "perp" ? base.mmr : (d.defaults.mmr || ORIGINAL.mmr)) : ORIGINAL.mmr,
      funding: base.market === "perp" ? base.funding : true });
    return p;
  }
  /* 금액으로 함께 그릴 수 있는가: 통화와 초기 자본이 모두 같아야 한다 */
  function sameBase(series) {
    return new Set(series.map((s) => currencyOf(s.id) + "|" + s.run.params.initial_capital)).size === 1;
  }
  function seriesName(id, kind, lev) {
    return shortName(id) + (kind === "turtle" ? " 터틀" : " 보유") + (isPerp(id) ? " " + lev + "배" : "");
  }

  async function runAll() {
    if (running) return;
    showError("");
    let base;
    try { base = readForm(); } catch (e) { showError(e.message); openSettings(); return; }
    const primaryId = $("dataset").value;
    const ids = [primaryId].concat(compares.map((c) => c.dataset)).filter((v, i, a) => a.indexOf(v) === i);
    if (ids.some((id) => liveOn(DS.get(id)))) await freshen(ids);      // GitHub 판: 실행할 때마다 업비트 최신 1분봉까지
    const startText = $("start").value, endText = $("end").value;
    if (!startText || !endText) { showError("시작일과 종료일을 입력하세요"); openSettings(); return; }
    if (startText > endText) { showError("시작일이 종료일보다 늦습니다"); openSettings(); return; }
    for (const c of compares) {
      if (!(c.leverage >= 1 && c.leverage <= 125)) { showError("비교 대상의 레버리지는 1~125배여야 합니다"); openSettings(); return; }
    }
    let start = dateToUtc(startText), end = dateToUtc(endText, true);
    let startBy = null, endBy = null;
    for (const id of ids) {
      const d = DS.get(id);
      if (d.first_t > start) { start = d.first_t; startBy = id; }
      if (dataEnd(d) < end) { end = dataEnd(d); endBy = id; }
    }
    const notes = [];
    if (startBy) notes.push(shortName(startBy) + " 데이터가 " + kstDateTime(start) + "부터 있어 시작을 그때로 맞췄습니다.");
    if (endBy && endBy !== primaryId && end < dataEnd(DS.get(primaryId))) {
      notes.push("모든 계열을 같은 기간으로 비교하려고 끝을 " + kstDateTime(end) + "로 맞췄습니다 (" + shortName(endBy) + " 데이터의 끝).");
    }
    notes.push(...liveNotes(ids, end));
    if (start >= end) { showError("고른 기간에 데이터가 없습니다. 기간을 바꿔 보세요."); openSettings(); return; }
    running = true;
    const button = $("runBtn");
    button.disabled = true;
    button.textContent = "계산 중…";
    $("results").classList.add("busy");
    await nextFrame();
    try {
      const began = performance.now();
      const loaded = await loadAll(ids, start, end);
      const series = [];
      const runOne = async (id, params, label) => {
        progress("계산 중 · " + label, 1);
        await nextFrame();
        const x = loaded.get(id);
        return E.run(x.chunks, params, { start, end, signal: x.signal, funding: x.funding ? x.funding.rows : null });
      };
      const main = await runOne(primaryId, base, seriesName(primaryId, "turtle", base.leverage));
      series.push({ key: "p", id: primaryId, kind: "turtle", lev: base.leverage, run: main, color: COLORS[0], name: seriesName(primaryId, "turtle", base.leverage), primary: true });
      series.push({ key: "h", id: primaryId, kind: "hold", lev: base.leverage, run: main, color: COLORS[1], name: seriesName(primaryId, "hold", base.leverage), primary: true });
      for (let i = 0; i < compares.length; i++) {
        const c = compares[i];
        const params = E.makeParams(seriesParams(base, c));
        const run = await runOne(c.dataset, params, seriesName(c.dataset, c.kind, c.leverage));
        series.push({ key: "c" + i, id: c.dataset, kind: c.kind, lev: params.leverage, run, color: COLORS[2 + i], name: seriesName(c.dataset, c.kind, params.leverage) });
      }
      const x = loaded.get(primaryId);
      current = { base, primaryId, startText, endText, start, end, notes, series, ms: performance.now() - began,
        audit: { chunks: x.chunks, signal: x.signal, bars: null }, compares: compares.map((c) => Object.assign({}, c)) };
      hidden.clear();
      if (!sameBase(series)) unit = "index";
      render();
      if (window.matchMedia("(max-width: 900px)").matches) $("settings").open = false;
    } catch (e) {
      console.error(e);
      showError(e.message || String(e));
    } finally {
      running = false;
      progress(null);
      button.disabled = false;
      button.textContent = "백테스트 실행";
      $("results").classList.remove("busy");
    }
  }

  // ------------------------------------------------------------------ 계열 값 (일 단위 또는 신호봉 단위로 맞춤)
  function seriesStats(s) {
    const r = s.run, sm = r.summary, p = r.params;
    const hold = s.kind === "hold";
    const values = r.daily.map((d) => d[hold ? 2 : 1]);
    const ratios = dailyRatios(p.initial_capital, values);
    if (!hold) {
      return { final: sm.final, ret: sm.total_return, cagr: sm.cagr, mdd: sm.mdd, sharpe: sm.sharpe, sortino: sm.sortino,
        vol: ratios.vol, calmar: sm.calmar, trades: sm.trades, win: sm.win_rate, exposure: sm.exposure,
        fees: sm.fees, funding: p.market === "perp" ? sm.funding_paid : null, liquidated: sm.liquidated };
    }
    let liq = null;
    if (sm.bh_liquidated) { const row = r.equity.find((e) => e[2] === 0); liq = row ? row[0] : r.period.end; }
    const cagr = sm.bh_cagr;
    return { final: sm.bh_final, ret: sm.bh_return, cagr, mdd: sm.bh_mdd, sharpe: ratios.sharpe, sortino: ratios.sortino,
      vol: ratios.vol, calmar: cagr !== null && sm.bh_mdd < 0 ? cagr / -sm.bh_mdd : null, trades: null, win: null, exposure: 1,
      fees: null, funding: p.market === "perp" ? sm.bh_funding_paid : null, liquidated: liq };
  }
  function dailyRatios(initial, daily) {
    const v = [initial].concat(daily);
    const rets = [];
    for (let i = 1; i < v.length; i++) if (v[i - 1] > 0) rets.push(v[i] / v[i - 1] - 1);
    if (rets.length < 2) return { sharpe: null, sortino: null, vol: null };
    let m = 0;
    for (const r of rets) m += r;
    m /= rets.length;
    let ss = 0, ds = 0;
    for (const r of rets) { ss += (r - m) ** 2; ds += Math.min(r, 0) ** 2; }
    const std = Math.sqrt(ss / (rets.length - 1)), down = Math.sqrt(ds / rets.length);
    return { sharpe: std > 0 ? m / std * Math.sqrt(365) : null, sortino: down > 0 ? m / down * Math.sqrt(365) : null, vol: std * Math.sqrt(365) };
  }
  /* 계열을 같은 가로축에 맞춘다. 기간이 길면 한국 날짜별 마지막 값과 그날 가장 깊은 낙폭, 짧으면 신호봉별. */
  function alignSeries(series) {
    const span = current.end - current.start;
    const daily = span > 150 * DAY;
    const per = series.map((s) => {
      const vi = s.kind === "hold" ? 2 : 1, di = s.kind === "hold" ? 4 : 3;
      const xs = [], ys = [], dd = [];
      for (const e of s.run.equity) {
        const x = daily ? (Math.floor((e[0] - 1 + KST) / DAY) + 1) * DAY - KST : e[0];
        const k = xs.length - 1;
        if (k >= 0 && xs[k] === x) { ys[k] = e[vi]; dd[k] = Math.min(dd[k], e[di]); }
        else { xs.push(x); ys.push(e[vi]); dd.push(e[di]); }
      }
      return { xs, ys, dd };
    });
    const set = new Set();
    for (const p of per) for (const x of p.xs) set.add(x);
    const xs = [...set].sort((a, b) => a - b);
    const out = per.map((p) => {
      const ys = new Array(xs.length).fill(null), dd = new Array(xs.length).fill(null);
      let j = 0;
      for (let i = 0; i < xs.length; i++) {
        while (j < p.xs.length && p.xs[j] <= xs[i]) j += 1;
        if (j === 0) continue;
        if (p.xs[j - 1] === xs[i]) { ys[i] = p.ys[j - 1]; dd[i] = p.dd[j - 1]; }
        else { ys[i] = p.ys[j - 1]; dd[i] = p.dd[j - 1]; }
      }
      return { ys, dd };
    });
    return { xs, daily, per: out };
  }

  // ------------------------------------------------------------------ 그리기
  function render() {
    const run = current;
    const main = run.series[0].run;
    const s = main.summary, p = main.params;
    const cur = currencyOf(run.primaryId);
    const changed = changedKeys(p, run.primaryId);
    $("status").replaceChildren(
      el("span", { text: longName(run.primaryId) + " · " + TF_LABEL[p.timeframe] + (p.market === "perp" ? " · " + p.leverage + "배" : "") }),
      el("span", { class: "num", text: kstDateTime(main.period.start) + " ~ " + kstDateTime(main.period.end) }),
      changed.length
        ? el("span", { class: "pill mod", text: "원본과 다른 설정 " + changed.length + "개: " + changed.map((k) => LABELS[k]).join(", ") })
        : el("span", { class: "pill orig", text: "원본 설정" }),
      el("span", { class: "muted num", text: "1분봉 " + main.period.sub_bars.toLocaleString("ko-KR") + "개 · " + (run.ms / 1000).toFixed(1) + "초" }),
    );
    $("ruleText").replaceChildren(el("b", { text: "이번 실행 규칙 " }), ...ruleNodes(p));
    renderKpis(s, cur, p);
    renderWarnings();
    $("unitMoney").disabled = !sameBase(run.series);
    syncToggles();
    drawEquity();
    renderCompareTable();
    drawYearly(main.yearly);
    renderYearTable();
    renderState();
    renderStats(s, main, cur);
    renderTrades();
    $("sourceNote").textContent = sourceText();
    updateSummary(p);
  }

  function kpiTile(label, value, cmp, cls) {
    return el("div", { class: "kpi" }, [
      el("span", { class: "label", text: label }),
      el("span", { class: "value " + (cls || ""), text: value, title: value }),
      el("span", { class: "cmp", text: cmp }),
    ]);
  }
  function renderKpis(s, cur, p) {
    const hold = p.market === "perp" ? "보유(" + p.leverage + "배) " : "단순 보유 ";
    $("kpis").replaceChildren(
      kpiTile("최종 자산", money(s.final, cur), hold + money(s.bh_final, cur)),
      kpiTile("총 수익률", pct(s.total_return), hold + pct(s.bh_return), sign(s.total_return)),
      kpiTile("연 복리 수익률", pct(s.cagr), hold + pct(s.bh_cagr), sign(s.cagr)),
      kpiTile("최대 낙폭", pct(s.mdd), hold + pct(s.bh_mdd)),
      kpiTile("샤프 지수", fixed(s.sharpe), "소르티노 " + fixed(s.sortino)),
      kpiTile("거래 수", s.trades.toLocaleString("ko-KR") + "회", "승률 " + pct(s.win_rate, 1, false)),
    );
  }
  function placeholderKpis() {
    $("kpis").replaceChildren(...["최종 자산", "총 수익률", "연 복리 수익률", "최대 낙폭", "샤프 지수", "거래 수"].map((l) => kpiTile(l, "–", "계산 중")));
  }
  function renderWarnings() {
    const out = current.notes.slice();
    const main = current.series[0].run;
    for (const w of main.warnings) out.push(w);
    if (main.open_position) {
      const o = main.open_position;
      out.push("기간 끝에 " + o.units + "유닛을 보유 중입니다(평가 손익 " + money(o.unrealized, currencyOf(current.primaryId)) + "). 최종 자산은 마지막 종가로 평가했습니다.");
    }
    for (const s of current.series) {
      const st = seriesStats(s);
      if (st.liquidated && !s.primary) out.push(s.name + ": " + kstDate(st.liquidated) + " 무렵 강제청산되어 잔고를 모두 잃었습니다.");
      if (st.liquidated && s.primary && s.kind === "hold") {
        out.push(s.name + ": " + kstDate(st.liquidated) + " 무렵 강제청산되었습니다. " + (s.lev === 1
          ? "1배라도 오랜 기간 낸 펀딩비가 지갑 잔고에서 빠져나가 청산 가격이 올라가면, 큰 하락 때 청산됩니다."
          : "레버리지 보유는 가격 하락과 쌓인 펀딩비로 청산 가격에 닿을 수 있습니다."));
      }
      const d = DS.get(s.id);
      if (d.funding && d.funding.estimated_from && s.run.params.funding && current.end > d.funding.estimated_from && s.key !== "h") {
        const text = kstDate(d.funding.estimated_from) + " 이후 펀딩비는 아직 공개 전이라 8시간마다 0.01%로 계산했습니다.";
        if (!out.includes(text)) out.push(text);
      }
    }
    $("warnings").replaceChildren(...out.map((t) => el("span", { text: t })));
    $("warnings").hidden = !out.length;
  }
  function syncToggles() {
    $("unitMoney").setAttribute("aria-pressed", String(unit === "money"));
    $("unitIndex").setAttribute("aria-pressed", String(unit === "index"));
    $("scaleLog").setAttribute("aria-pressed", String(scale === "log"));
    $("scaleLin").setAttribute("aria-pressed", String(scale === "lin"));
  }

  // 공통: 시간축 눈금
  function timeTicks(t0, t1, width) {
    const span = t1 - t0, years = span / (365.25 * DAY);
    const maxLabels = Math.max(2, Math.floor(width / 72));
    const ticks = [];
    const start = new Date((t0 + KST) * 1000);
    if (years > 2.5) {
      let step = 1;
      while (years / step > maxLabels) step += 1;
      for (let y = start.getUTCFullYear() + 1; ; y += step) {
        const t = Date.UTC(y, 0, 1) / 1000 - KST;
        if (t > t1) break;
        if (t >= t0) ticks.push([t, String(y)]);
      }
    } else if (span > 20 * DAY) {
      const months = span / (30.44 * DAY);
      const step = [1, 2, 3, 6, 12].find((m) => months / m <= maxLabels) || 12;
      let y = start.getUTCFullYear(), m = start.getUTCMonth() + 1;
      for (;;) {
        if (m > 11) { y += Math.floor(m / 12); m %= 12; }
        const t = Date.UTC(y, m, 1) / 1000 - KST;
        if (t > t1) break;
        if (t >= t0 && m % step === 0) ticks.push([t, y + "." + String(m + 1).padStart(2, "0")]);
        m += 1;
      }
    } else {
      const days = span / DAY;
      const step = [1, 2, 3, 7].find((d) => days / d <= maxLabels) || 7;
      let t = (Math.floor((t0 + KST) / DAY) + 1) * DAY - KST;
      for (let i = 0; t <= t1; i++, t += DAY) if (i % step === 0) ticks.push([t, kstDate(t).slice(5).replace("-", ".")]);
    }
    return ticks;
  }
  function niceTicks(lo, hi, count) {
    if (hi <= lo) hi = lo + 1;
    const raw = (hi - lo) / count, mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const step = [1, 2, 2.5, 5, 10].map((f) => f * mag).find((s) => s >= raw);
    const ticks = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) ticks.push(roundTo(v, 10));
    return ticks;
  }
  function logTicks(lo, hi) {
    let ticks = [];
    for (let k = Math.floor(Math.log10(lo)); k <= Math.ceil(Math.log10(hi)); k++) {
      for (const f of [1, 2, 5]) { const v = f * Math.pow(10, k); if (v >= lo && v <= hi) ticks.push(v); }
    }
    if (ticks.length > 9) ticks = ticks.filter((v) => Math.abs(Math.log10(v) - Math.round(Math.log10(v))) < 1e-9);
    if (ticks.length < 3) ticks = niceTicks(lo, hi, 4).filter((v) => v > 0);
    return ticks;
  }
  function bisect(xs, x) {
    let lo = 0, hi = xs.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (xs[mid] < x) lo = mid + 1; else hi = mid; }
    if (lo > 0 && Math.abs(xs[lo - 1] - x) < Math.abs(xs[lo] - x)) lo -= 1;
    return lo;
  }

  /* 선 그래프: 여러 계열(빈 값 null 허용), 십자선 + 툴팁, 키보드 좌우 화살표로 이동 */
  function lineChart(box, cfg) {
    const width = Math.max(280, box.clientWidth);
    const height = cfg.height;
    const m = { l: 60, r: 12, t: 8, b: 22 };
    const pw = width - m.l - m.r, ph = height - m.t - m.b;
    const xs = cfg.xs, n = xs.length;
    const series = cfg.series;
    let lo = Infinity, hi = -Infinity;
    for (const s of series) for (const v of s.ys) {
      if (v === null || (cfg.log && v <= 0)) continue;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    if (!n || !series.length || lo === Infinity) { box.replaceChildren(el("p", { class: "empty", text: "표시할 값이 없습니다" })); return; }
    const t0 = xs[0], t1 = xs[n - 1];
    if (cfg.zeroTop) hi = 0;
    const log = cfg.log && lo > 0;
    if (lo === hi) { lo = log ? lo / 2 : lo - 1; hi = log ? hi * 2 : hi + 1; }
    const yTicks = log ? logTicks(lo, hi) : niceTicks(lo, hi, 4);
    if (!log) { lo = Math.min(lo, yTicks[0]); hi = Math.max(hi, yTicks[yTicks.length - 1]); }
    const fy = log ? (v) => m.t + ph * (1 - (Math.log(Math.max(v, lo)) - Math.log(lo)) / (Math.log(hi) - Math.log(lo)))
      : (v) => m.t + ph * (1 - (v - lo) / (hi - lo));
    const fx = (t) => m.l + (t1 === t0 ? 0 : pw * (t - t0) / (t1 - t0));

    const root = svg("svg", { viewBox: "0 0 " + width + " " + height, height, role: "img", "aria-label": cfg.label });
    for (const v of yTicks) {
      const y = fy(v);
      if (y < m.t - 0.5 || y > m.t + ph + 0.5) continue;
      root.append(svg("line", { x1: m.l, x2: m.l + pw, y1: y, y2: y, stroke: v === 0 && !log ? "var(--axis)" : "var(--grid)", "stroke-width": 1 }));
      const label = svg("text", { x: m.l - 8, y: y + 4, "text-anchor": "end" });
      label.textContent = cfg.yFmt(v);
      root.append(label);
    }
    root.append(svg("line", { x1: m.l, x2: m.l + pw, y1: m.t + ph, y2: m.t + ph, stroke: "var(--axis)", "stroke-width": 1 }));
    for (const [t, text] of timeTicks(t0, t1, pw)) {
      const label = svg("text", { x: fx(t), y: height - 4, "text-anchor": "middle" });
      label.textContent = text;
      root.append(label);
    }
    // 점이 많으면 픽셀 칸마다 최소·최대만 남긴다. null 은 선을 끊는다.
    const buckets = Math.max(50, Math.floor(pw * 1.5));
    const bucketOf = (i) => Math.floor((xs[i] - t0) / (t1 - t0 || 1) * buckets);
    for (const s of series) {
      let d = "", pen = false, i = 0;
      while (i < n) {
        if (s.ys[i] === null) { pen = false; i += 1; continue; }
        const b = bucketOf(i);
        let minI = i, maxI = i, j = i;
        while (j < n && s.ys[j] !== null && bucketOf(j) === b) {
          if (s.ys[j] < s.ys[minI]) minI = j;
          if (s.ys[j] > s.ys[maxI]) maxI = j;
          j += 1;
        }
        for (const k of minI <= maxI ? [minI, maxI] : [maxI, minI]) {
          d += (pen ? "L" : "M") + fx(xs[k]).toFixed(1) + "," + fy(s.ys[k]).toFixed(1);
          pen = true;
        }
        i = j;
      }
      if (!d) continue;
      if (s.area) {
        const base = fy(log ? lo : Math.max(lo, Math.min(hi, 0)));
        const first = s.ys.findIndex((v) => v !== null);
        let last = s.ys.length - 1;
        while (last > 0 && s.ys[last] === null) last -= 1;
        root.append(svg("path", { d: d + "L" + fx(xs[last]).toFixed(1) + "," + base + "L" + fx(xs[first]).toFixed(1) + "," + base + "Z",
          fill: s.color, "fill-opacity": 0.1, stroke: "none" }));
      }
      root.append(svg("path", { d, fill: "none", stroke: s.color, "stroke-width": s.width || 2, "stroke-linejoin": "round", "stroke-linecap": "round" }));
    }
    const cross = svg("line", { y1: m.t, y2: m.t + ph, stroke: "var(--axis)", "stroke-width": 1, visibility: "hidden" });
    root.append(cross);
    const dots = series.map((s) => {
      const dot = svg("circle", { r: 4, fill: s.color, stroke: "var(--surface)", "stroke-width": 2, visibility: "hidden" });
      root.append(dot);
      return dot;
    });
    const tip = el("div", { class: "tip", hidden: true });
    box.replaceChildren(root, tip);
    box.tabIndex = 0;

    let index = null;
    function show(i) {
      index = Math.max(0, Math.min(n - 1, i));
      const x = fx(xs[index]);
      cross.setAttribute("x1", x); cross.setAttribute("x2", x); cross.setAttribute("visibility", "visible");
      const rows = [];
      series.forEach((s, k) => {
        const v = s.ys[index];
        if (v === null) { dots[k].setAttribute("visibility", "hidden"); return; }
        dots[k].setAttribute("cx", x);
        dots[k].setAttribute("cy", fy(v));
        dots[k].setAttribute("visibility", "visible");
        rows.push([v, s]);
      });
      rows.sort((a, b) => b[0] - a[0]);
      tip.replaceChildren(el("div", { class: "when", text: cfg.when(xs[index]) }),
        ...rows.map(([v, s]) => el("div", { class: "r" }, [el("i", { style: "background:" + s.color }), el("b", { text: cfg.tipFmt(v, s) }), el("span", { text: s.name })])));
      tip.hidden = false;
      const scaleX = box.clientWidth / width;
      const left = x * scaleX;
      const tipWidth = tip.offsetWidth;
      tip.style.left = (left + 12 + tipWidth > box.clientWidth ? Math.max(0, left - tipWidth - 12) : left + 12) + "px";
      tip.style.top = (m.t + 4) + "px";
    }
    function hide() { index = null; tip.hidden = true; cross.setAttribute("visibility", "hidden"); dots.forEach((d) => d.setAttribute("visibility", "hidden")); }
    root.addEventListener("pointermove", (ev) => {
      const rect = root.getBoundingClientRect();
      const x = (ev.clientX - rect.left) * (width / rect.width);
      if (x < m.l || x > m.l + pw) { hide(); return; }
      show(bisect(xs, t0 + (x - m.l) / pw * (t1 - t0)));
    });
    root.addEventListener("pointerleave", hide);
    box.onkeydown = (ev) => {
      if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return;
      ev.preventDefault();
      const step = Math.max(1, Math.round(n / 100));
      show(index === null ? n - 1 : index + (ev.key === "ArrowRight" ? step : -step));
    };
    box.onblur = hide;
  }

  function drawEquity() {
    if (!current) return;
    const all = current.series;
    const aligned = alignSeries(all);
    const visible = all.map((s, i) => [s, i]).filter(([s]) => !hidden.has(s.key));
    const cur = currencyOf(current.primaryId);
    const indexMode = unit === "index";
    const when = (t) => (aligned.daily ? kstDate(t - 1) + " 마감" : kstDateTime(t) + " 마감");
    const tipMoney = (v, s) => (indexMode ? fixed(v, 1) : money(v, currencyOf(s.id)));
    const eqSeries = visible.map(([s, i]) => ({ name: s.name, color: s.color, id: s.id,
      ys: aligned.per[i].ys.map((v) => (v === null ? null : indexMode ? v / s.run.params.initial_capital * 100 : v)) }));
    renderLegend(all, aligned);
    const finalText = all.map((s) => s.name + " " + pct(seriesStats(s).ret)).join(", ");
    lineChart($("equityChart"), {
      xs: aligned.xs, height: 300, log: scale === "log", when, tipFmt: tipMoney,
      yFmt: indexMode ? (v) => v.toLocaleString("ko-KR", { maximumFractionDigits: 1 }) : (v) => axisMoney(v, cur),
      label: "자산 추이" + (indexMode ? "(시작 = 100)" : "") + ": " + finalText, series: eqSeries,
    });
    lineChart($("ddChart"), {
      xs: aligned.xs, height: 170, log: false, zeroTop: true, when,
      yFmt: (v) => minus(Math.round(v * 100) + "%"), tipFmt: (v) => pct(v, 1),
      label: "낙폭: " + all.map((s) => s.name + " 최대 " + pct(seriesStats(s).mdd)).join(", "),
      series: visible.map(([s, i]) => ({ name: s.name, color: s.color, ys: aligned.per[i].dd, area: s.key === "p", width: s.key === "p" ? 2 : 1.5 })),
    });
  }
  function renderLegend(all) {
    const box = $("legend");
    box.replaceChildren(...all.map((s) => {
      const st = seriesStats(s);
      const button = el("button", { type: "button", "aria-pressed": String(!hidden.has(s.key)), title: "눌러서 숨기기/보이기" },
        [el("i", { style: "background:" + s.color }), s.name, el("b", { text: pct(st.ret, 0) })]);
      button.addEventListener("click", () => {
        if (hidden.has(s.key)) hidden.delete(s.key);
        else if (hidden.size < all.length - 1) hidden.add(s.key);
        drawEquity();
      });
      return button;
    }));
  }

  function renderCompareTable() {
    const cols = ["계열", "최종 금액", "총 수익률", "연 복리", "최대 낙폭", "샤프", "변동성(연)", "칼마", "거래", "승률", "시장 노출", "비용", "비고"];
    const head = el("tr", {}, cols.map((t, i) => el("th", { class: i === 0 || i === cols.length - 1 ? "text" : null, text: t })));
    const rows = current.series.map((s) => {
      const st = seriesStats(s);
      const cur = currencyOf(s.id);
      const costs = [];
      if (st.fees !== null) costs.push("수수료 " + money(st.fees, cur));
      if (st.funding !== null && s.run.params.funding) costs.push("펀딩비 " + money(st.funding, cur));
      const notes = [];
      if (st.liquidated) notes.push(kstDate(st.liquidated) + " 강제청산");
      if (s.kind === "hold") notes.push("첫날 전액 매수");
      return el("tr", {}, [
        el("td", { class: "text" }, [el("i", { class: "sw", style: "background:" + s.color }), s.name]),
        el("td", { text: money(st.final, cur) }),
        el("td", { class: sign(st.ret), text: pct(st.ret) }),
        el("td", { class: sign(st.cagr), text: pct(st.cagr) }),
        el("td", { text: pct(st.mdd) }),
        el("td", { text: fixed(st.sharpe) }),
        el("td", { text: pct(st.vol, 0, false) }),
        el("td", { text: fixed(st.calmar) }),
        el("td", { text: st.trades === null ? "–" : st.trades + "회" }),
        el("td", { text: st.win === null ? "–" : pct(st.win, 0, false) }),
        el("td", { text: pct(st.exposure, 0, false) }),
        el("td", { class: "text", text: costs.join(" · ") || "–" }),
        el("td", { class: "text", text: notes.join(" · ") }),
      ]);
    });
    $("compareTable").replaceChildren(el("thead", {}, head), el("tbody", {}, rows));
    const multi = new Set(current.series.map((s) => currencyOf(s.id))).size > 1;
    $("compareNote").textContent = kstDate(current.series[0].run.period.start) + " ~ " + kstDate(current.series[0].run.period.end - 1) +
      " 같은 기간 · 최대 낙폭은 1분 단위 · 샤프·변동성은 일별 수익률" + (multi ? " · 통화가 달라 금액 대신 수익률로 비교하세요" : "");
  }

  // 연도별 막대 (0 기준선에서 자라는 막대, 끝만 둥글게)
  function barPath(x, w, y0, y1, r) {
    const up = y1 < y0, h = Math.abs(y1 - y0);
    r = Math.min(r, h, w / 2);
    if (h < 0.5) return "M" + x + "," + y0 + "h" + w;
    if (up) return "M" + x + "," + y0 + "V" + (y1 + r) + "Q" + x + "," + y1 + " " + (x + r) + "," + y1 + "H" + (x + w - r) + "Q" + (x + w) + "," + y1 + " " + (x + w) + "," + (y1 + r) + "V" + y0 + "Z";
    return "M" + x + "," + y0 + "V" + (y1 - r) + "Q" + x + "," + y1 + " " + (x + r) + "," + y1 + "H" + (x + w - r) + "Q" + (x + w) + "," + y1 + " " + (x + w) + "," + (y1 - r) + "V" + y0 + "Z";
  }
  function drawYearly(rows) {
    const box = $("yearChart");
    rows = rows.filter((r) => r.strategy !== null && r.bh !== null);
    if (!rows.length) { box.replaceChildren(el("p", { class: "empty", text: "표시할 연도가 없습니다" })); return; }
    const width = Math.max(280, box.clientWidth), height = 220;
    const m = { l: 52, r: 8, t: 10, b: 22 };
    const pw = width - m.l - m.r, ph = height - m.t - m.b;
    let lo = 0, hi = 0;
    for (const r of rows) { lo = Math.min(lo, r.strategy, r.bh); hi = Math.max(hi, r.strategy, r.bh); }
    const ticks = niceTicks(lo, hi, 4);
    lo = Math.min(lo, ticks[0]); hi = Math.max(hi, ticks[ticks.length - 1]);
    const fy = (v) => m.t + ph * (1 - (v - lo) / (hi - lo));
    const band = pw / rows.length;
    const barW = Math.max(3, Math.min(24, (band - 10) / 2));
    const root = svg("svg", { viewBox: "0 0 " + width + " " + height, height, role: "img", "aria-label": "연도별 수익률 막대 그래프. 같은 값이 아래 표에 있습니다." });
    for (const v of ticks) {
      root.append(svg("line", { x1: m.l, x2: m.l + pw, y1: fy(v), y2: fy(v), stroke: v === 0 ? "var(--axis)" : "var(--grid)", "stroke-width": 1 }));
      const label = svg("text", { x: m.l - 8, y: fy(v) + 4, "text-anchor": "end" });
      label.textContent = minus(Math.round(v * 100) + "%");
      root.append(label);
    }
    const tip = el("div", { class: "tip", hidden: true });
    const showTip = (r, x) => {
      tip.replaceChildren(el("div", { class: "when", text: r.year + "년" }),
        el("div", { class: "r" }, [el("i", { style: "background:var(--s1)" }), el("b", { text: pct(r.strategy) }), el("span", { text: "기본 실험" })]),
        el("div", { class: "r" }, [el("i", { style: "background:var(--s2)" }), el("b", { text: pct(r.bh) }), el("span", { text: "단순 보유" })]));
      tip.hidden = false;
      const left = x * (box.clientWidth / width);
      tip.style.left = Math.min(Math.max(0, left - 70), box.clientWidth - tip.offsetWidth) + "px";
      tip.style.top = "0px";
    };
    rows.forEach((r, i) => {
      const cx = m.l + band * (i + 0.5);
      [["strategy", "var(--s1)", cx - barW - 1], ["bh", "var(--s2)", cx + 1]].forEach(([key, color, x]) => {
        const path = svg("path", { d: barPath(x, barW, fy(0), fy(r[key]), 4), fill: color, tabindex: "0",
          "aria-label": r.year + "년 " + (key === "strategy" ? "기본 실험 " : "단순 보유 ") + pct(r[key]) });
        path.addEventListener("pointerenter", () => showTip(r, cx));
        path.addEventListener("focus", () => showTip(r, cx));
        path.addEventListener("pointerleave", () => { tip.hidden = true; });
        path.addEventListener("blur", () => { tip.hidden = true; });
        root.append(path);
      });
      if (rows.length <= 12 || i % Math.ceil(rows.length / 12) === 0) {
        const label = svg("text", { x: cx, y: height - 4, "text-anchor": "middle" });
        label.textContent = rows.length > 8 ? "'" + String(r.year).slice(2) : String(r.year);
        root.append(label);
      }
    });
    box.replaceChildren(root, tip);
  }
  function renderYearTable() {
    const all = current.series;
    const perSeries = all.map((s) => {
      const p = s.run.params;
      const rows = E.yearly(s.run.daily, p.initial_capital, p.initial_capital);
      const map = new Map();
      for (const r of rows) map.set(r.year, s.kind === "hold" ? r.bh : r.strategy);
      return map;
    });
    const years = [...new Set(perSeries.flatMap((m) => [...m.keys()]))].sort();
    const head = el("tr", {}, [el("th", { text: "연도" })].concat(all.map((s) => el("th", { title: s.name }, [el("i", { class: "sw", style: "background:" + s.color + ";display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:4px" }), s.name]))));
    const body = years.map((y) => el("tr", {}, [el("td", { class: "text", text: y + "년" })].concat(perSeries.map((m) => {
      const v = m.has(y) ? m.get(y) : null;
      return el("td", { class: sign(v), text: pct(v) });
    }))));
    $("yearTable").replaceChildren(el("thead", {}, head), el("tbody", {}, body));
  }

  function renderState() {
    const main = current.series[0].run;
    const st = main.state, p = main.params, cur = currencyOf(current.primaryId);
    const level = st.level;
    const items = [["기준 시각", kstDateTime(main.period.end) + " 직전"], ["마지막 가격", px(st.price, cur)]];
    if (st.in_position) {
      const o = main.open_position;
      items.push(["상태", "보유 중 · " + st.units + "유닛 / 최대 " + p.max_units]);
      items.push(["평균 매수가", px(o.avg_price, cur)], ["평가 손익", money(o.unrealized, cur) + " (" + pct(o.unrealized / o.cost, 1) + ")"]);
      items.push(["청산 기준 (높은 값)", px(st.stop, cur)], ["손절가", px(st.cut, cur)], ["정리가 (" + p.exit_period + "봉 저가)", px(st.exit, cur)]);
      items.push(["다음 추가매수", st.next_add === null ? "최대 유닛 도달" : px(st.next_add, cur) + " 위"]);
      if (st.liq !== null && st.liq !== undefined) items.push(["강제청산 가격", px(st.liq, cur)]);
    } else {
      items.push(["상태", main.summary.liquidated ? "강제청산 뒤 거래 중단" : "대기 (보유 없음)"]);
      if (level) {
        items.push(["다음 진입 기준 (" + p.entry_period + "봉 고가)", px(st.strategy === "S2" ? level.s2_enter : level.s1_enter, cur) + " 위"]);
        items.push(["N (" + p.atr_period + "봉 ATR)", px(level.n, cur)]);
      }
    }
    if (level && st.in_position) items.push(["N (진입 당시)", px(main.open_position.n, cur)]);
    if (st.bar_start !== null && st.bar_start !== undefined) items.push(["현재 신호봉", kstDateTime(st.bar_start) + " 시작"]);
    $("state").replaceChildren(...items.map(([k, v]) => el("div", {}, [el("dt", { text: k }), el("dd", { text: v })])));
    $("stateNote").textContent = shortName(current.primaryId) + " · " + TF_LABEL[p.timeframe];
    renderLevels();
    $("stateFoot").textContent = "백테스트를 " + kstDate(main.period.start) + "부터 돌린 결과의 마지막 상태입니다. 실제 봇은 시작 시점과 잔고가 달라 유닛 수·금액이 다를 수 있습니다. 진입·청산 기준가는 가격 흐름만으로 정해지므로 같은 시점이면 실제 봇과 같습니다.";
  }

  /* 최근 신호봉 12개: 봉 시작 직후 다시 계산한 진입·정리 기준과 N (지표가 봉마다 갱신되는지 보여 준다) */
  function renderLevels() {
    const p = current.series[0].run.params, cur = currencyOf(current.primaryId);
    const { bars, levels } = auditBars();
    const end = current.series[0].run.period.end;
    const rows = [];
    for (let j = bars.starts.length - 1; j >= 0 && rows.length < 12; j--) {
      if (bars.starts[j] >= end) continue;
      const lv = levels[j];
      rows.push(el("tr", {}, [
        el("td", { text: kstDateTime(bars.starts[j]) }),
        el("td", { text: px(bars.opens[j], cur) }), el("td", { text: px(bars.highs[j], cur) }),
        el("td", { text: px(bars.lows[j], cur) }), el("td", { text: px(bars.closes[j], cur) }),
        el("td", { text: lv ? px(lv.s1_enter, cur) : "–" }), el("td", { text: lv ? px(lv.s1_exit, cur) : "–" }),
        el("td", { text: lv ? px(lv.n, cur) : "–" }),
      ]));
    }
    const head = el("tr", {}, ["신호봉 시작", "시가", "고가", "저가", "종가", p.entry_period + "봉 고가(진입)", p.exit_period + "봉 저가(정리)", "N"].map((t) => el("th", { text: t })));
    $("levelsTable").replaceChildren(el("thead", {}, head), el("tbody", {}, rows));
  }

  function renderStats(s, result, cur) {
    const units = Object.entries(s.units_hist).map(([k, v]) => k + "유닛 " + v).join(" · ") || "–";
    const items = [
      ["평균 이익 / 평균 손실", pct(s.avg_win_pct) + " / " + pct(s.avg_loss_pct)],
      ["손익비", fixed(s.payoff)], ["이익 팩터", fixed(s.profit_factor)],
      ["최고 거래 / 최악 거래", pct(s.best_trade_pct) + " / " + pct(s.worst_trade_pct)],
      ["최대 연속 손실", s.max_consecutive_losses + "회"],
      ["평균 보유 기간", s.avg_hold_hours === null ? "–" : duration(s.avg_hold_hours)],
      ["보유 시간 비율", pct(s.exposure, 1, false)],
      ["진입 / 추가매수", s.n_entries + "회 / " + s.n_adds + "회"],
      ["도달 유닛", units],
      ["수수료 합계", money(s.fees, cur)],
      ["칼마 비율", fixed(s.calmar)],
      ["최대 낙폭 구간", s.mdd_peak_time ? kstDate(s.mdd_peak_time) + " → " + kstDate(s.mdd_trough_time) : "–"],
    ];
    if (result.params.market === "perp") items.push(["펀딩비 합계", money(s.funding_paid, cur)], ["강제청산", s.liquidated ? kstDateTime(s.liquidated) : "없음"]);
    items.push(["한 신호봉 안 진입·청산", sameBarCount(result) + "회"]);
    $("stats").replaceChildren(...items.map(([k, v]) => el("div", {}, [el("dt", { text: k }), el("dd", { text: v })])));
  }
  const tfSeconds = (p) => E.TIMEFRAME_SECONDS[p.timeframe];
  const bucketOf = (t, period) => t - (t % period);
  function sameBar(t, period) { return t.exit_time !== null && t.exit_time !== undefined && bucketOf(t.entry_time, period) === bucketOf(t.exit_time, period); }
  function sameBarCount(result) { const period = tfSeconds(result.params); return result.trades.filter((t) => sameBar(t, period)).length; }

  function renderTrades() {
    if (!current) return;
    const result = current.series[0].run;
    const period = tfSeconds(result.params);
    const head = el("tr", {}, ["진입", "청산", "보유", "유닛", "진입 판단가", "평균 체결가", "청산 판단가", "구분", "손익률", "손익"].map((t) => el("th", { text: t })));
    let trades = result.trades.slice().reverse();
    if (tradeFilter === "win") trades = trades.filter((t) => t.pnl > 0);
    if (tradeFilter === "loss") trades = trades.filter((t) => t.pnl <= 0);
    if (tradeFilter === "same") trades = trades.filter((t) => sameBar(t, period));
    const rows = [];
    if (result.open_position && tradeFilter === "all") rows.push(...tradeRows(result.open_position, true, period));
    for (const t of trades.slice(0, 600)) rows.push(...tradeRows(t, false, period));
    if (trades.length > 600) rows.push(el("tr", {}, el("td", { class: "text", colspan: "10", text: "최근 600건만 보여 줍니다 (전체 " + trades.length + "건)" })));
    const body = rows.length ? rows : [el("tr", {}, el("td", { class: "text", colspan: "10", text: "해당하는 거래가 없습니다" }))];
    $("tradeTable").replaceChildren(el("thead", {}, head), el("tbody", {}, body));
  }
  function tradeRows(t, open, period) {
    const cur = currencyOf(current.primaryId);
    const pnl = open ? t.unrealized : t.pnl;
    const pnlPct = open ? pnl / t.cost : t.pnl_pct;
    const end = open ? null : t.exit_time;
    const kindTag = el("span", { class: "tag" + (t.kind === "강제청산" ? " warn" : ""), text: open ? "보유 중" : t.kind });
    const row = el("tr", { class: "trade", tabindex: "0", "aria-expanded": "false" }, [
      el("td", { text: kstDateTime(t.entry_time) }),
      el("td", { text: open ? "보유 중" : kstDateTime(end) }),
      el("td", { text: open ? "–" : duration((end - t.entry_time) / 3600) }),
      el("td", { text: String(t.units) }),
      el("td", { text: px(t.entry_price, cur) }),
      el("td", { text: px(t.avg_price, cur) }),
      el("td", { text: open ? px(t.exit_price, cur) + " (종가)" : px(t.exit_price, cur) }),
      el("td", {}, [kindTag, !open && sameBar(t, period) ? el("span", { class: "tag warn", style: "margin-left:4px", text: "같은 신호봉" }) : null]),
      el("td", { class: sign(pnl), text: pct(pnlPct, 2) }),
      el("td", { class: sign(pnl), text: (pnl > 0 ? "+" : "") + money(pnl, cur) }),
    ]);
    const detail = el("tr", { class: "fills", hidden: true }, el("td", { colspan: "10" }));
    const toggle = () => {
      if (detail.hidden && !detail.firstChild.firstChild) detail.firstChild.append(auditNode(t, open));
      detail.hidden = !detail.hidden;
      row.setAttribute("aria-expanded", String(!detail.hidden));
    };
    row.addEventListener("click", toggle);
    row.addEventListener("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); toggle(); } });
    return [row, detail];
  }

  // 판단 근거: 그 신호봉의 지표와 그 순간의 1분봉
  function auditBars() {
    const a = current.audit;
    if (!a.bars) {
      const p = current.series[0].run.params;
      const bars = E.aggregate(a.signal, tfSeconds(p));
      a.bars = { bars, levels: E.barLevels(bars, p), index: new Map(bars.starts.map((s, i) => [s, i])) };
    }
    return a.bars;
  }
  function minuteAt(t) {
    for (const c of current.audit.chunks) {
      if (!c.t.length || t < c.t[0] || t > c.t[c.t.length - 1]) continue;
      let lo = 0, hi = c.t.length - 1;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (c.t[mid] < t) lo = mid + 1; else hi = mid; }
      if (c.t[lo] !== t) return null;
      const f = c.unit / c.scale;
      return [c.o[lo] * c.unit / c.scale, c.h[lo] * c.unit / c.scale, c.l[lo] * c.unit / c.scale, c.c[lo] * c.unit / c.scale, f];
    }
    return null;
  }
  function auditNode(t, open) {
    const main = current.series[0].run;
    const p = main.params, cur = currencyOf(current.primaryId);
    const period = tfSeconds(p);
    const { bars, levels, index } = auditBars();
    const P = (v) => px(v, cur);
    const ohlc = (m) => (m ? P(m[0]) + " / " + P(m[1]) + " / " + P(m[2]) + " / " + P(m[3]) : "–");
    const barText = (time) => {
      const b = bucketOf(time, period), i = index.get(b);
      if (i === undefined) return kstDateTime(b);
      return kstShort(b) + " 시작 · " + P(bars.opens[i]) + " / " + P(bars.highs[i]) + " / " + P(bars.lows[i]) + " / " + P(bars.closes[i]);
    };
    const levelOf = (time) => { const i = index.get(bucketOf(time, period)); return i === undefined ? null : levels[i]; };
    const rows = [];
    t.fills.forEach((f, k) => {
      const lv = levelOf(f.t);
      let basis;
      if (f.type === "진입") {
        basis = p.entry_period + "봉 최고가" + (p.include_forming_bar ? "(진행 중인 봉 시가 포함)" : "") + " " + P(f.level) + " 돌파";
      } else {
        basis = "진입가 " + P(t.entry_price) + " + " + k + " × " + p.add_step + "N = " + P(f.level) + " 돌파";
      }
      rows.push([f.type, kstDateTime(f.t), basis, P(f.price), P(f.fill), money(f.krw, cur), ohlc(minuteAt(f.t)), barText(f.t), lv ? P(lv.n) : "–"]);
    });
    if (!open) {
      const stopLevel = Math.max(t.cut_at_exit || -Infinity, t.exit_level_at_exit || -Infinity);
      let basis;
      if (t.kind === "강제청산") basis = "강제청산 가격 도달";
      else basis = "손절가 " + P(t.cut_at_exit) + "와 정리가 " + P(t.exit_level_at_exit) + " 중 높은 값 " + P(stopLevel) + " 아래";
      rows.push([t.kind, kstDateTime(t.exit_time), basis, P(t.exit_price), P(t.exit_fill), money(t.proceeds, cur), ohlc(minuteAt(t.exit_time)), barText(t.exit_time), "–"]);
    }
    const head = el("tr", {}, ["단계", "시각(1분봉)", "판단 기준", "판단가", "체결가", "금액", "그 1분봉 시/고/저/종", TF_LABEL[p.timeframe] + " 시/고/저/종", "N"].map((x, i) => el("th", { class: i === 2 || i === 0 ? "text" : null, text: x })));
    const table = el("table", {}, [el("thead", {}, head), el("tbody", {}, rows.map((r) => el("tr", {}, r.map((v, i) => el("td", { class: i === 2 || i === 0 ? "text" : null, text: v })))))]);
    const facts = el("div", { class: "facts" }, [
      el("span", {}, ["진입 신호봉의 N ", el("b", { text: P(t.n) })]),
      el("span", {}, ["진입 직후 손절가 ", el("b", { text: P(t.initial_cut) })]),
      el("span", {}, ["진입 직후 정리가 ", el("b", { text: P(t.initial_exit) })]),
      el("span", {}, ["진입 당시 자산 ", el("b", { text: money(t.equity_at_entry, cur) })]),
      p.market === "perp" ? el("span", {}, ["펀딩비 ", el("b", { text: money(t.funding, cur) })]) : null,
      el("span", {}, ["수수료 ", el("b", { text: money(t.fees, cur) })]),
    ]);
    const notes = [];
    if (!open && sameBar(t, period)) notes.push("진입과 청산이 같은 " + TF_LABEL[p.timeframe] + " 안에서 일어났습니다. 봉 하나의 시가·고가·저가·종가만 보는 계산으로는 놓치거나 순서를 잘못 판단할 수 있는 거래입니다.");
    notes.push("판단가는 기준가를 넘은 순간의 가격이고, 체결가는 여기에 슬리피지 " + pct(p.slippage, 2, false) + "를 불리하게 더한 값입니다. 1분봉 칸의 값은 실제 시세입니다.");
    return el("div", { class: "audit" }, [facts, el("div", { class: "tablebox" }, table), ...notes.map((n) => el("p", { text: n }))]);
  }

  // ------------------------------------------------------------------ 검증 결과
  async function renderVerification() {
    const box = $("verify");
    if (!M.verification) { box.replaceChildren(el("p", { class: "empty", text: "검증 결과 파일이 아직 없습니다." })); return; }
    let v;
    try {
      const response = await fetch(M.verification);
      if (!response.ok) throw new Error("HTTP " + response.status);
      v = await response.json();
    } catch (e) {
      box.replaceChildren(el("p", { class: "empty", text: "검증 결과를 불러오지 못했습니다 (" + e.message + ")." }));
      return;
    }
    $("verifyNote").textContent = (v.generated_at ? kstDate(v.generated_at) + " 실행" : "") + (v.scope ? " · " + v.scope : "");
    const BADGE = { pass: "일치", warn: "확인 필요", fail: "불일치", info: "참고" };
    /* 항목마다 제목과 판정만 보이게 접어 두고, 누르면 설명·표·메모가 펼쳐진다 (내용은 그대로) */
    const items = (v.items || []).map((it) => {
      const head = el("summary", {}, el("span", { class: "vhead" }, [
        el("h3", { text: it.title }), el("span", { class: "badge " + (it.status || "info"), text: BADGE[it.status] || it.status })]));
      const body = [];
      if (it.text) body.push(el("p", { text: it.text }));
      if (it.table && it.table.rows && it.table.rows.length) {
        const t = el("table", {}, [el("thead", {}, el("tr", {}, it.table.columns.map((c, i) => el("th", { class: i === 0 ? "text" : null, text: c })))),
          el("tbody", {}, it.table.rows.map((r) => el("tr", {}, r.map((c, i) => el("td", { class: i === 0 ? "text" : null, text: c === null ? "–" : String(c) })))))]);
        body.push(el("details", {}, [el("summary", { text: it.table.caption || "자세히" }), el("div", { class: "tablebox" }, t)]));
      }
      for (const n of it.notes || []) body.push(el("p", { class: "note", text: n }));
      return el("details", { class: "vitem" }, [head, el("div", { class: "vbody" }, body)]);
    });
    box.replaceChildren(...(v.intro ? [el("p", { class: "note", text: v.intro })] : []), ...items);
    // 모두 펼치기 / 모두 접기: 하나라도 접혀 있으면 펼치고, 다 펼쳐져 있으면 접는다
    const all = $("verifyAll");
    const syncAll = () => { all.textContent = items.some((d) => !d.open) ? "모두 펼치기" : "모두 접기"; };
    all.onclick = () => { const open = items.some((d) => !d.open); for (const d of items) d.open = open; syncAll(); };
    box.addEventListener("toggle", syncAll, true);       // toggle 은 버블링되지 않아 캡처로 받는다
    all.hidden = !items.length;
    syncAll();
  }

  function sourceText() {
    const ids = [...new Set(current.series.map((s) => s.id))];
    return "데이터: " + ids.map((id) => { const d = DS.get(id); return shortName(id) + " 1분봉 " + kstDate(d.first_t) + " ~ " + kstDateTime(dataEnd(d)); }).join(" · ") +
      " (한국 시각). " + ids.map((id) => DS.get(id).source).filter((v, i, a) => a.indexOf(v) === i).join(", ") + ".";
  }

  // ------------------------------------------------------------------ 데이터 갱신 상태
  /* 시세는 이 사이트가 든 GitHub 저장소의 Actions 작업이 4시간봉이 끝날 때마다 받아 다시 게시한다(scripts/pages.py).
     페이지는 그 결과인 manifest 를 읽어 상태를 보여 주고, 갱신 차례가 지났는데 아직 반영 전이면 새 게시본을 찾아 불러온다.
     업비트 최신 1분봉은 '지금 갱신'이나 백테스트 실행 때 이 브라우저가 업비트에서 바로 받는다(위 '이어 받기'). */
  const STOP_CAUSE = "GitHub Actions 예약 실행이 꺼졌거나 계속 실패하는 것으로 보입니다.";
  const NOW_HINT = "'지금 갱신'을 누르면 기다리지 않고 업비트 최신 1분봉을 이 브라우저에서 바로 받습니다.";
  function freshnessText() {
    const parts = [];
    const venues = new Map();
    for (const d of M.datasets) { const v = venues.get(d.venue); if (!v || dataEnd(d) > v) venues.set(d.venue, dataEnd(d)); }
    for (const [venue, t] of venues) parts.push(venue + " " + kstDateTime(t));
    return "시세: " + parts.join(" · ") + "까지";
  }
  const hhmm = (t) => kstIso(t).slice(11, 16);
  /* manifest.updater.schedule.times: 한국 시각 "HH:MM" 목록 → [{label, sec(하루 안의 초)}] */
  function schedule() {
    const s = M.updater && M.updater.schedule;
    const times = s && Array.isArray(s.times) ? s.times : [];
    return times.filter((x) => typeof x === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(x))
      .map((x) => ({ label: x, sec: Number(x.slice(0, 2)) * 3600 + Number(x.slice(3)) * 60 }))
      .sort((a, b) => a.sec - b.sec);
  }
  /* 일정 문구: 4시간봉(한국 시각 01·05·09·13·17·21시 시작)이 끝난 몇 분 뒤마다면 "4시간봉 마감 1분 뒤",
     하루 네 번 이상 고른 간격이면 "N시간마다", 아니면 "하루 두 번(12:40, 21:40)"처럼 횟수와 시각.
     (예전 "매일 12:40·21:40"은 12시~21시 사이라는 조건처럼 읽혀 바꿨다. 정해진 시각에만 갱신한다.) */
  const H4 = 4 * 3600;
  function planWords(plan) {
    const gaps = plan.map((p, i) => (i + 1 < plan.length ? plan[i + 1].sec : plan[0].sec + DAY) - p.sec);
    const even = gaps.every((g) => g === gaps[0]);
    const after = plan.length ? (((plan[0].sec - 3600) % H4) + H4) % H4 : 0;   // 4시간봉 경계(한국 시각 01시 기준) 뒤 몇 초
    if (plan.length === 6 && even && gaps[0] === H4 && after > 0 && after < 3600) {
      const list = plan.map((p) => p.label).join(", ");
      return { short: "4시간봉 마감 " + after / 60 + "분 뒤", long: "4시간봉이 끝나는 " + after / 60 + "분 뒤(한국 시각 " + list + ")" };
    }
    if (plan.length >= 4 && even && gaps[0] % 3600 === 0) {
      const h = gaps[0] / 3600;
      return { short: h + "시간마다", long: "한국 시각 " + plan[0].label + "부터 " + h + "시간마다" };
    }
    const list = plan.map((p) => p.label).join(", ");
    const times = "하루 " + (["", "한 번", "두 번", "세 번"][plan.length] || plan.length + "번");
    return { short: times + "(" + list + ")", long: times + "(한국 시각 " + list + ")" };
  }
  /* 상태 설명에 덧붙이는 말: 실제로 반영되는 때와, 이 브라우저가 바로 받는 업비트 1분봉 */
  function howText() {
    const every = Number(M.updater && M.updater.check_every_min);
    return (every > 0 ? "GitHub이 " + every + "분마다 확인하므로 보통 그 시각 뒤 몇 분 안에 반영됩니다. " : "") +
      "업비트는 '지금 갱신'을 누르거나 백테스트를 실행하면 그 시각까지의 완성된 1분봉을 이 브라우저가 업비트에서 바로 받습니다. ";
  }
  /* now 이전의 마지막 예약 시각과 이후의 다음 예약 시각 (유닉스 초) */
  function scheduleAround(now, plan) {
    const midnight = Math.floor((now + KST) / DAY) * DAY - KST;
    let prev = null, next = null;
    for (let day = -1; day <= 1; day++) {
      for (const p of plan) {
        const at = midnight + day * DAY + p.sec;
        if (at <= now && (prev === null || at > prev)) prev = at;
        if (at > now && (next === null || at < next)) next = at;
      }
    }
    return { prev, next };
  }
  function whenText(t, now) {
    const d = kstDate(t);
    if (d === kstDate(now)) return "오늘 " + hhmm(t);
    if (d === kstDate(now + DAY)) return "내일 " + hhmm(t);
    if (d === kstDate(now - DAY)) return "어제 " + hhmm(t);
    return kstDateTime(t);
  }
  let FETCHED_AT = Math.floor(Date.now() / 1000);     // manifest 를 마지막으로 받은 때: 그 뒤에 올라온 갱신은 다시 받아야 보인다
  /* ok: 지난 갱신 차례가 반영됨 · run: 갱신 중이거나 확인 중 · late: 지난 차례가 반영되지 않음 · stop: 이틀 넘게 갱신 없음 */
  function autoStatus(now) {
    const checked = M.checked_at || M.updated_at || 0;
    const plan = schedule();
    const lastText = checked ? "마지막 갱신 " + whenText(checked, now) : "갱신 기록 없음";
    // 갱신 차례 뒤 이만큼은 '진행 중일 수 있음'으로 본다 (GitHub 예약 실행은 붐비면 늦기도 한다)
    const grace = Math.max(10, Number(M.updater && M.updater.grace_min) || 60) * 60;
    if (checked && FETCHED_AT - checked > 2 * DAY) {    // 받은 시각 기준: 오래 열어 둔 페이지를 '멈춤'으로 오해하지 않게
      return { kind: "stop", line: "자동 갱신이 멈춘 것 같습니다 · " + lastText,
        lead: "자동 갱신이 이틀 넘게 없었습니다(" + lastText + "). " + STOP_CAUSE + " 아래 표의 날짜까지의 데이터로는 그대로 쓸 수 있습니다. " + NOW_HINT };
    }
    if (!plan.length) return { kind: checked ? "ok" : "", line: lastText, lead: lastText + "." };
    const words = planWords(plan);
    const intro = "시세는 " + words.long + " 자동으로 갱신";
    const { prev, next } = scheduleAround(now, plan);
    if (checked >= prev) {
      return { kind: "ok", line: "자동 갱신 " + words.short + " · " + lastText + " · 다음 " + whenText(next, now),
        lead: intro + "됩니다. " + howText() + lastText + ", 다음 갱신은 " + whenText(next, now) + "입니다." };
    }
    if (FETCHED_AT < prev) {
      return { kind: "run", line: whenText(prev, now) + " 자동 갱신을 확인하는 중입니다",
        lead: intro + "됩니다. " + whenText(prev, now) + " 갱신이 올라왔는지 확인하는 중입니다. " + NOW_HINT };
    }
    if (now - prev < grace) {
      return { kind: "run", line: whenText(prev, now) + " 자동 갱신이 진행 중일 수 있습니다",
        lead: intro + "됩니다. " + whenText(prev, now) + " 갱신이 아직 반영되지 않았습니다. 보통 몇 분 안에 끝나고, 올라오면 이 페이지가 알아서 불러옵니다. " + NOW_HINT };
    }
    return { kind: "late", line: whenText(prev, now) + " 자동 갱신이 반영되지 않았습니다 · " + lastText,
      lead: intro + "되는데, " + whenText(prev, now) + " 갱신이 반영되지 않았습니다(" + lastText + "). GitHub이 붐비면 늦어지기도 하며, 늦어도 다음 실행이 빠진 구간까지 받습니다. " + NOW_HINT };
  }
  function venueGroups() {
    const groups = [];
    for (const d of M.datasets) {
      const key = d.venue === "업비트" ? "업비트" : d.venue + (d.kind === "perp" ? " 선물" : " 현물");
      let g = groups.find((x) => x.key === key);
      if (!g) groups.push(g = { key, ids: [] });
      g.ids.push(d.id);
    }
    return groups;
  }
  function renderDataStatus() {
    const now = Math.floor(Date.now() / 1000);
    const st = autoStatus(now);
    $("autoDot").className = "dot" + (st.kind ? " " + st.kind : "");
    $("autoText").textContent = st.line;
    $("autoLead").textContent = st.lead;
    $("dataSecNote").textContent = M.updated_at ? "새 시세가 마지막으로 들어온 때: " + whenText(M.updated_at, now) : "";
    const last = M.last_update || null;
    const failed = last && Array.isArray(last.errors) ? last.errors : [];
    const msg = $("updateMsg");
    msg.hidden = !failed.length;
    if (failed.length) {
      msg.className = "updmsg err";
      msg.textContent = "지난 갱신(" + whenText(last.at, now) + ")에서 실패: " + [...new Set(failed.map((e) => shortName(e.dataset)))].join(", ");
    }

    const reports = (last && last.datasets) || {};
    const rows = [el("tr", {}, ["데이터셋", "1분봉 시작", "들어 있는 마지막 시각", "지난 갱신에서", "검사"]
      .map((h, i) => el("th", { class: i ? null : "text", text: h })))];
    for (const d of M.datasets) {
      const r = reports[d.id] || {};
      const added = r.error ? "실패" : r.added > 0 ? "+" + r.added.toLocaleString("ko-KR") + "분"
        : last ? (d.venue === "업비트" ? "새 봉 없음" : "새 공개 파일 없음") : "–";
      let check = "–", checkClass = null;
      const off = r.official_4h;
      if (r.error) { check = String(r.error).slice(0, 80); checkClass = "bad"; }
      else if (off && off.compared > 0) {
        check = off.mismatched ? "공식 4시간봉 " + off.mismatched + "개 다름" : "공식 4시간봉 " + off.compared + "개 일치";
        checkClass = off.mismatched ? "bad" : "ok";
      } else if (d.venue !== "업비트" && r.added > 0) { check = "체크섬 일치"; checkClass = "ok"; }
      const fund = d.funding && d.funding.estimated_from ? el("span", { class: "tag", text: "펀딩비 " + kstDate(d.funding.estimated_from) + "부터 추정" }) : null;
      rows.push(el("tr", {}, [
        el("td", { class: "text" }, [shortName(d.id), fund ? " " : null, fund]),
        el("td", { text: kstDate(d.first_t) }),
        el("td", { text: kstDateTime(storedEnd(d)) }),
        el("td", { class: r.error ? "bad" : null, text: added }),
        el("td", { class: "text" + (checkClass ? " " + checkClass : ""), text: check }),
      ]));
    }
    $("dataTable").replaceChildren(...rows);

    // 이 브라우저에서 이어 받은 업비트 1분봉 (위 표는 자동 갱신으로 받아 둔 데이터)
    const liveIds = M.datasets.filter(liveOn).map((d) => d.id);
    const liveBox = $("liveNote");
    liveBox.hidden = !liveIds.length;
    if (liveIds.length) {
      const seen = liveIds.filter((id) => LIVE.has(id)).map((id) => {
        const x = LIVE.get(id);
        return shortName(id) + " " + (x.t.length ? kstDateTime(x.t[x.t.length - 1] + 60) + "까지 +" + x.t.length.toLocaleString("ko-KR") + "분" +
          officialText(x.official) : "새 봉 없음");
      });
      const failed = liveIds.filter((id) => liveErr.has(id)).map(shortName);
      liveBox.textContent = !seen.length && !failed.length
        ? "업비트 종목은 '지금 갱신'을 누르거나 백테스트를 실행하면 위 표의 시각 뒤 1분봉을 업비트에서 바로 이어 받습니다."
        : "이 브라우저에서 이어 받은 1분봉: " + (seen.join(" · ") || "없음") + (failed.length ? " · 받지 못함: " + failed.join(", ") : "");
    }

    const groups = venueGroups();
    const log = Array.isArray(M.update_log) ? M.update_log.filter((x) => x && typeof x.at === "number").slice(-8).reverse() : [];
    const head = el("tr", {}, ["시각", ...groups.map((g) => g.key), "결과"]
      .map((h, i) => el("th", { class: i ? null : "text", text: h })));
    const fmt = (n) => n.toLocaleString("ko-KR");
    const body = log.map((row) => {
      const added = row.added || {};
      const errs = Array.isArray(row.errors) ? row.errors : [];
      return el("tr", {}, [
        el("td", { class: "text", text: kstShort(row.at) }),
        ...groups.map((g) => {         // 종목마다 더해진 1분봉 수: 같으면 하나, 다르면 범위로
          const ns = g.ids.filter((id) => id in added).map((id) => Number(added[id]) || 0);
          const lo = ns.length ? Math.min(...ns) : 0, hi = ns.length ? Math.max(...ns) : 0;
          return el("td", { text: hi <= 0 ? "–" : lo === hi ? "+" + fmt(hi) + "분" : "+" + fmt(lo) + "~" + fmt(hi) + "분" });
        }),
        el("td", { class: "text " + (errs.length ? "bad" : "ok"), text: errs.length ? "실패: " + errs.map(shortName).join(", ") : "정상" }),
      ]);
    });
    if (!body.length) body.push(el("tr", {}, [el("td", { class: "text", colspan: String(groups.length + 2), text: "기록이 아직 없습니다" })]));
    $("logTable").replaceChildren(head, ...body);
  }

  // ------------------------------------------------------------------ 새 게시본 불러오기와 '지금 갱신'
  /* 게시 중인 manifest. 주소에 시각을 붙여 브라우저와 Pages 앞단의 캐시(최대 10분)를 건너뛴다. */
  async function fetchManifest() {
    const response = await fetch("data/manifest.json?v=" + Date.now(), { cache: "no-store" });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const next = await response.json();
    if (!next || !Array.isArray(next.datasets) || !next.datasets.length) throw new Error("데이터 목록 형식이 다릅니다");
    FETCHED_AT = Math.floor(Date.now() / 1000);
    return next;
  }
  /* 더 새로 게시된 manifest 면 바꿔 끼운다(바꿨으면 true). 받아 둔 시세 조각은 이름(내용 해시)이 같으면 그대로 쓰고,
     이어 받은 1분봉은 새 데이터 뒤의 것만 남긴다. 계산 중에는 바꾸지 않는다(다음에 다시 찾는다). */
  function adopt(next) {
    if (running || !((next.checked_at || 0) > (M.checked_at || 0))) return false;
    const lastDay = lastDayOf();
    const verification = M.verification;
    M = next;
    DS.clear();
    for (const d of M.datasets) DS.set(d.id, d);
    for (const [id, x] of [...LIVE]) {
      const d = DS.get(id);
      const keep = d ? x.t.findIndex((t) => t > d.last_t) : -1;
      if (keep < 0) { LIVE.delete(id); continue; }
      for (const k of ["t", "o", "h", "l", "c"]) x[k] = x[k].slice(keep);
      x.official = null;
    }
    if (M.verification !== verification) renderVerification();
    afterDataChange(lastDay);
    return true;
  }
  function showRefresh(text, bad) {
    const msg = $("refreshMsg");
    msg.textContent = text;
    msg.className = "updmsg" + (bad ? " err" : "");
    msg.hidden = false;
  }
  /* '지금 갱신': 새로 게시된 데이터가 있으면 불러오고, 업비트 최신 1분봉을 이 브라우저에서 바로 받아 공식 4시간봉과 대조한다 */
  let refreshing = false;
  async function refreshNow() {
    if (running || refreshing) return;
    refreshing = true;
    const button = $("refreshBtn");
    button.disabled = true;
    button.textContent = "받는 중…";
    const lastDay = lastDayOf();
    const parts = [];
    let bad = false;
    try {
      try { if (adopt(await fetchManifest())) parts.push("새로 게시된 데이터를 불러왔습니다"); }
      catch (e) { parts.push("게시된 데이터 목록을 확인하지 못했습니다"); bad = true; }
      const ids = M.datasets.filter(liveOn).map((d) => d.id);
      const added = await topUp(ids, getJson, Date.now(), true);
      await verifyLive(ids);
      const now = Math.floor(Date.now() / 1000);
      const ok = ids.filter((id) => !liveErr.has(id));
      if (ok.length) {
        const end = Math.min(...ok.map((id) => dataEnd(DS.get(id))));
        parts.push("업비트 " + whenText(end, now) + "까지" + (ok.some((id) => added[id] > 0) ? "" : "(새 1분봉 없음)"));
      }
      const xs = ids.map((id) => [id, LIVE.get(id)]).filter(([, x]) => x && x.official);
      const differ = xs.filter(([, x]) => x.official.mismatched > 0).map(([id]) => shortName(id));
      const unchecked = xs.filter(([, x]) => x.official.error).map(([id]) => shortName(id));
      if (differ.length) parts.push("공식 4시간봉과 다름: " + differ.join(", "));
      else if (xs.some(([, x]) => x.official.compared > 0)) parts.push("공식 4시간봉 일치");
      if (unchecked.length) parts.push("공식 4시간봉 대조 못 함: " + unchecked.join(", "));
      const failed = ids.filter((id) => liveErr.has(id)).map(shortName);
      if (failed.length) parts.push("받지 못함: " + failed.join(", "));
      bad = bad || !!(differ.length || unchecked.length || failed.length);
      showRefresh(whenText(now, now) + " 지금 갱신 · " + parts.join(" · "), bad);
    } finally {
      refreshing = false;
      button.disabled = false;
      button.textContent = "지금 갱신";
    }
    afterDataChange(lastDay);
  }
  /* 몇 분마다, 그리고 이 탭으로 돌아올 때: 갱신 차례가 지났는데 아직 반영 전이면 새 게시본을 찾아 불러온다 */
  let polledAt = 0;
  async function tick() {
    const now = Math.floor(Date.now() / 1000);
    if (!running && !refreshing && autoStatus(now).kind !== "ok" && Date.now() - polledAt > 60000) {
      polledAt = Date.now();
      try { if (adopt(await fetchManifest())) showRefresh(whenText(now, now) + " 새로 게시된 데이터를 불러왔습니다", false); }
      catch (e) { /* 다음에 다시 찾는다 */ }
    }
    renderDataStatus();
  }

  // ------------------------------------------------------------------ 시작
  async function init() {
    placeholderKpis();
    try {
      M = await fetchManifest();
    } catch (e) {
      $("dataNote").textContent = "데이터 목록을 불러오지 못했습니다";
      showError("데이터 목록(manifest)을 불러오지 못했습니다: " + e.message + ". 새로 고침해 보세요.");
      return;
    }
    for (const d of M.datasets) DS.set(d.id, d);
    if (!M.datasets.length) { showError("시세 데이터가 없습니다"); return; }
    datasetOptions($("dataset"), DS.has("upbit-KRW-BTC") ? "upbit-KRW-BTC" : M.datasets[0].id);
    buildPresets();
    const d = DS.get($("dataset").value);
    $("start").value = "2018-01-01" >= kstDate(d.first_t) ? "2018-01-01" : kstDate(d.first_t);
    $("end").value = kstDate(dataEnd(d) - 1);
    writeForm(Object.assign({}, ORIGINAL, datasetDefaults(d.id)));
    $("dataNote").textContent = freshnessText();
    renderCompares();
    renderVerification();
    renderDataStatus();
    try { localStorage.removeItem("turtle-bt-runs-v2"); } catch (e) { /* 예전 '실행 기록' 표가 남긴 값: 더는 쓰지 않는다 */ }
    $("refreshBtn").hidden = false;
    $("refreshBtn").addEventListener("click", refreshNow);
    setInterval(tick, 5 * 60 * 1000);                   // 열어 둔 채로 시간이 지나도 상태가 맞게, 갱신이 올라오면 불러오게
    document.addEventListener("visibilitychange", () => { if (!document.hidden) tick(); });
    $("autoLine").addEventListener("click", () => $("dataSec").scrollIntoView({ behavior: "smooth", block: "start" }));

    const narrow = window.matchMedia("(max-width: 900px)");
    $("settings").open = !narrow.matches;
    narrow.addEventListener("change", (e) => { if (!e.matches) $("settings").open = true; });

    $("form").addEventListener("input", refreshForm);
    $("form").addEventListener("change", refreshForm);
    $("form").addEventListener("submit", (ev) => { ev.preventDefault(); runAll(); });
    $("dataset").addEventListener("change", () => {
      const next = DS.get($("dataset").value);
      buildPresets();
      applyDatasetDefaults(next.id);
      if ($("start").value < kstDate(next.first_t)) $("start").value = kstDate(next.first_t);
      if ($("end").value > kstDate(dataEnd(next) - 1) || $("end").value < $("start").value) $("end").value = kstDate(dataEnd(next) - 1);
      refreshForm();
    });
    $("resetBtn").addEventListener("click", () => { writeForm(Object.assign({}, ORIGINAL, datasetDefaults($("dataset").value))); showError(""); });
    $("cmpAdd").addEventListener("click", () => {
      const primary = $("dataset").value;
      const pick = M.datasets.find((x) => x.id !== primary && !compares.some((c) => c.dataset === x.id)) || M.datasets[0];
      if (!addCompare({ dataset: pick.id, kind: "hold", leverage: 1 })) addCompare({ dataset: pick.id, kind: "turtle", leverage: 1 });
      renderCompares();
    });
    for (const chip of document.querySelectorAll("[data-preset]")) chip.addEventListener("click", () => applyComparePreset(chip.dataset.preset));
    const toggle = (fn) => () => { fn(); syncToggles(); drawEquity(); };
    $("scaleLog").addEventListener("click", toggle(() => { scale = "log"; }));
    $("scaleLin").addEventListener("click", toggle(() => { scale = "lin"; }));
    $("unitMoney").addEventListener("click", toggle(() => { unit = "money"; }));
    $("unitIndex").addEventListener("click", toggle(() => { unit = "index"; }));
    for (const chip of $("tradeFilter").children) {
      chip.addEventListener("click", () => {
        tradeFilter = chip.dataset.f;
        for (const c of $("tradeFilter").children) c.setAttribute("aria-pressed", String(c === chip));
        renderTrades();
      });
    }
    let resizeTimer = null;
    new ResizeObserver(() => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => { if (current) { drawEquity(); drawYearly(current.series[0].run.yearly); } }, 120);
    }).observe($("results"));
    runAll();
  }
  init();
})();
