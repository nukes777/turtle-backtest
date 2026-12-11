/*
 * 터틀 트레이딩 백테스트 엔진 (브라우저용).
 *
 * src/turtle_bt/engine.py · metrics.py · data.py(decode) 를 같은 구조, 같은 연산 순서로 옮긴 것이다.
 * 같은 입력이면 파이썬과 같은 주문·거래·자산 곡선이 나오는지 tests/backtest/test_js_engine.py 가 확인한다.
 * 규칙 설명과 원본 코드 대응은 파이썬 파일의 머리말을 본다.
 *
 * 메모리를 아끼려고 하위 봉 가격은 정수 q 로 들고 있다가 쓸 때 q × unit ÷ scale 로 바꾼다
 * (파이썬 decode_binary 와 같은 식이라 값이 비트 단위로 같다).
 */
(function (root) {
  "use strict";

  const TIMEFRAME_SECONDS = { minute60: 3600, minute240: 14400, day: 86400 };
  const DEFAULTS = {
    timeframe: "minute240", entry_period: 20, exit_period: 10, atr_period: 20, risk: 0.01, max_units: 4,
    add_step: 0.5, stop_mult: 2.0, include_forming_bar: true, trail_below_max: false, use_filter: false,
    s2_entry_period: 55, s2_exit_period: 20, initial_capital: 10000000.0, fee: 0.0005, slippage: 0.0005,
    min_order: 5000.0, market: "spot", leverage: 1.0, mmr: 0.005, qty_step: 1e-8, funding: true, path: "auto",
    price_tick: 0.0, stale_on_empty_open: false,
  };
  const INT_KEYS = ["entry_period", "exit_period", "atr_period", "max_units", "s2_entry_period", "s2_exit_period"];
  const BOOL_KEYS = ["include_forming_bar", "trail_below_max", "use_filter", "funding", "stale_on_empty_open"];
  const STR_KEYS = ["timeframe", "market", "path"];
  const PERIOD_KEYS = { entry_period: "진입 돌파 기간", exit_period: "정리 기간", atr_period: "ATR 기간",
    s2_entry_period: "S2 진입 기간", s2_exit_period: "S2 정리 기간" };

  function makeParams(values) {
    const p = Object.assign({}, DEFAULTS);
    for (const [key, value] of Object.entries(values || {})) {
      if (!(key in DEFAULTS)) throw new Error("알 수 없는 파라미터: " + key);
      if (BOOL_KEYS.includes(key)) p[key] = value === true || value === "true" || value === "on" || value === 1;
      else if (INT_KEYS.includes(key)) p[key] = Math.trunc(Number(value));
      else if (STR_KEYS.includes(key)) p[key] = String(value);
      else p[key] = Number(value);
    }
    validate(p);
    return p;
  }
  const invStep = (p) => Math.round(1 / p.qty_step);

  function validate(p) {
    const problems = [];
    if (!(p.timeframe in TIMEFRAME_SECONDS)) problems.push("봉 종류는 1시간·4시간·일봉 중 하나여야 합니다");
    for (const key of Object.keys(PERIOD_KEYS)) {
      if (!(p[key] >= 2 && p[key] <= 500)) problems.push(PERIOD_KEYS[key] + "은(는) 2~500 사이여야 합니다");
    }
    if (!(p.max_units >= 1 && p.max_units <= 20)) problems.push("최대 유닛은 1~20 사이여야 합니다");
    if (!(p.risk > 0 && p.risk <= 1)) problems.push("위험 비율은 0% 초과 100% 이하여야 합니다");
    if (!(p.add_step > 0 && p.add_step <= 10) || !(p.stop_mult > 0 && p.stop_mult <= 20)) {
      problems.push("추가매수 간격과 손절 거리는 0보다 커야 합니다");
    }
    if (!(p.fee >= 0 && p.fee < 0.05) || !(p.slippage >= 0 && p.slippage < 0.05)) {
      problems.push("수수료와 슬리피지는 0~5% 사이여야 합니다");
    }
    if (!(p.initial_capital >= p.min_order)) problems.push("초기 자본이 최소 주문 금액보다 작습니다");
    if (p.market !== "spot" && p.market !== "perp") problems.push("시장 종류는 현물 또는 무기한 선물이어야 합니다");
    if (p.market === "spot" && p.leverage !== 1) problems.push("현물은 레버리지 1배만 됩니다");
    if (!(p.leverage >= 1 && p.leverage <= 125)) problems.push("레버리지는 1~125배 사이여야 합니다");
    if (!(p.mmr >= 0 && p.mmr < 0.5)) problems.push("유지증거금률은 0~50% 사이여야 합니다");
    const inv = p.qty_step > 0 ? Math.round(1 / p.qty_step) : 0;
    if (!(inv > 0 && inv <= 1e12 && Math.abs(inv * p.qty_step - 1) < 1e-9)) problems.push("주문 수량 단위는 1/정수 꼴이어야 합니다");
    if (!["auto", "low_first", "high_first", "tv"].includes(p.path)) problems.push("봉 안 순서 가정이 올바르지 않습니다");
    if (!(p.price_tick >= 0)) problems.push("호가 단위는 0 이상이어야 합니다");
    if (p.stale_on_empty_open && !p.include_forming_bar) problems.push("실제 봇 동작 재현은 '진행 중인 봉 포함'과 함께만 쓸 수 있습니다");
    if (problems.length) throw new Error(problems.join(" / "));
  }

  // ------------------------------------------------------------------ 신호봉과 지표
  /* source: 봉 묶음 하나 또는 시각 순서대로 이어지는 조각 목록 */
  function aggregate(source, period) {
    const list = Array.isArray(source) ? source : [source];
    const starts = [], opens = [], highs = [], lows = [], closes = [];
    let current = null;
    for (const c of list) {
      if (period % c.period) throw new Error("신호봉 길이는 하위 봉 길이의 배수여야 합니다");
      const U = c.unit || 1, S = c.scale || 1;
      const n = c.t.length;
      for (let i = 0; i < n; i++) {
        const t = c.t[i];
        const bucket = t - (t % period);
        const h = c.h[i] * U / S, l = c.l[i] * U / S;
        if (bucket !== current) {
          current = bucket;
          starts.push(bucket); opens.push(c.o[i] * U / S); highs.push(h); lows.push(l); closes.push(c.c[i] * U / S);
        } else {
          const k = highs.length - 1;
          if (h > highs[k]) highs[k] = h;
          if (l < lows[k]) lows[k] = l;
          closes[k] = c.c[i] * U / S;
        }
      }
    }
    return { starts, opens, highs, lows, closes };
  }

  function wilderAtr(highs, lows, closes, period) {
    const n = highs.length;
    const atr = new Array(n).fill(null);
    if (n < period) return atr;
    const tr = new Array(n).fill(null);
    for (let i = 1; i < n; i++) {
      tr[i] = Math.max(highs[i] - lows[i], Math.abs(closes[i - 1] - highs[i]), Math.abs(closes[i - 1] - lows[i]));
    }
    let sum = 0;
    for (let i = 1; i < period; i++) sum += tr[i];
    atr[period - 1] = sum / (period - 1);
    for (let i = period; i < n; i++) atr[i] = ((period - 1) * atr[i - 1] + tr[i]) / period;
    return atr;
  }

  /* stale: 원본이 봉 j 의 첫 체결 전에 계산한 경우 (직전 봉을 진행 중인 봉으로 봄 → 기준은 봉 j−k..j−1, N 은 봉 j−2 까지) */
  function barLevels(bars, p, stale) {
    const { starts, opens, highs, lows, closes } = bars;
    const n = starts.length;
    const atr = wilderAtr(highs, lows, closes, p.atr_period);
    let need = Math.max(p.entry_period, p.exit_period, p.atr_period + 1);
    if (p.use_filter) need = Math.max(need, p.s2_entry_period, p.s2_exit_period);
    const forming = p.include_forming_bar;
    if (stale) {
      const span = (series, j, k, f) => { let m = series[j - k]; for (let i = j - k + 1; i < j; i++) m = f(m, series[i]); return m; };
      const out = new Array(n);
      for (let j = 0; j < n; j++) {
        if (j < need + 1 || atr[j - 2] === null || atr[j - 2] === undefined) { out[j] = null; continue; }
        const level = { n: atr[j - 2], s1_enter: span(highs, j, p.entry_period, Math.max), s1_exit: span(lows, j, p.exit_period, Math.min) };
        if (p.use_filter) {
          level.s2_enter = span(highs, j, p.s2_entry_period, Math.max);
          level.s2_exit = span(lows, j, p.s2_exit_period, Math.min);
        }
        out[j] = level;
      }
      return out;
    }
    function windowMax(series, j, k) {
      if (forming) {
        let m = opens[j];
        for (let i = Math.max(0, j - (k - 1)); i < j; i++) if (series[i] > m) m = series[i];
        return m;
      }
      let m = -Infinity;
      for (let i = j - k; i < j; i++) if (series[i] > m) m = series[i];
      return m;
    }
    function windowMin(series, j, k) {
      if (forming) {
        let m = opens[j];
        for (let i = Math.max(0, j - (k - 1)); i < j; i++) if (series[i] < m) m = series[i];
        return m;
      }
      let m = Infinity;
      for (let i = j - k; i < j; i++) if (series[i] < m) m = series[i];
      return m;
    }
    const levels = new Array(n);
    for (let j = 0; j < n; j++) {
      if (j < need || atr[j - 1] === null || atr[j - 1] === undefined) { levels[j] = null; continue; }
      const level = { n: atr[j - 1], s1_enter: windowMax(highs, j, p.entry_period), s1_exit: windowMin(lows, j, p.exit_period) };
      if (p.use_filter) {
        level.s2_enter = windowMax(highs, j, p.s2_entry_period);
        level.s2_exit = windowMin(lows, j, p.s2_exit_period);
      }
      levels[j] = level;
    }
    return levels;
  }

  // ------------------------------------------------------------------ 모의 매매
  class SpotAccount {
    constructor(p) {
      this.p = p; this.inv = invStep(p); this.perp = false;
      this.cash = Number(p.initial_capital);
      this.vol = 0.0; this.avg = 0.0; this.inPos = false; this.circle = 0; this.amount = 0.0;
      this.enterPx = 0.0; this.exitPx = 0.0; this.cut = 0.0; this.nPos = 0.0;
      this.filter = null; this.trailedBar = null; this.level = null; this.bar = null;
      this.t = 0; this.seg = 0; this.events = []; this.trades = []; this.trade = null; this.fees = 0.0;
      this.fundingPaid = 0.0; this.liquidated = null; this.dead = false;
    }
    equity(price) { return this.cash + this.vol * price; }
    liqPrice() { return null; }
    entryLevel() { return this.filter === null ? this.level.s1_enter : this.level.s2_enter; }
    exitLevel() { return this.filter === null ? this.level.s1_exit : this.level.s2_exit; }
    entryCut() { return this.entryLevel() - this.p.stop_mult * this.level.n; }
    stop() {
      if (this.cut > this.exitPx) return this.cut;
      if (this.exitPx > this.cut) return this.exitPx;
      return null;
    }
    addThreshold() {
      if (this.circle >= this.p.max_units) return Infinity;
      return this.enterPx + this.circle * this.p.add_step * this.nPos;
    }
    above(level) { const tick = this.p.price_tick; return !tick ? level : (Math.floor(level / tick) + 1) * tick; }
    below(level) { const tick = this.p.price_tick; return !tick ? level : (Math.ceil(level / tick) - 1) * tick; }
    _event(kind, decision, fill, krw, vol, level) {
      this.events.push({ t: this.t, seg: this.seg, type: kind, price: decision, fill, krw, volume: vol,
        units: this.circle, cash: this.cash, level, cut: this.cut, exit_level: this.exitPx, n: this.nPos });
    }
    _entryAmount(decision, portion) { return Math.min(this.cash * portion, Math.floor(this.cash / (1 + this.p.fee))); }
    _addAmount(decision) { return Math.min(this.amount / this.circle, Math.floor(this.cash / (1 + this.p.fee))); }
    _fillable(krw, decision) { return Math.floor(krw / (decision * (1 + this.p.slippage)) * this.inv + 1e-6) > 0; }
    _buy(krw, decision, kind, level) {
      const p = this.p;
      const fill = decision * (1 + p.slippage);
      const vol = Math.floor(krw / fill * this.inv + 1e-6) / this.inv;
      const fee = krw * p.fee;
      this.cash -= krw + fee;
      this.fees += fee;
      const total = this.vol + vol;
      this.avg = (this.avg * this.vol + fill * vol) / total;
      this.vol = total;
      this._event(kind, decision, fill, krw, vol, level);
      this.trade.cost += krw + fee;
      this.trade.fees += fee;
      this.trade.fills.push({ t: this.t, type: kind, price: decision, fill, krw, level, cut: this.cut, exit_level: this.exitPx });
    }
    enter(decision) {
      const p = this.p, level = this.level;
      const n = level.n;
      let portion = 1 / p.max_units;
      if (decision > 0 && n > 0) portion = Math.min(p.risk / (n / decision), 1 / p.max_units);
      const krw = this._entryAmount(decision, portion);
      if (krw < p.min_order || !this._fillable(krw, decision)) return false;
      const ref = this.entryLevel();
      this.trade = { entry_time: this.t, entry_price: decision, cost: 0.0, fills: [], units: 1,
        strategy: this.filter === null ? "S1" : "S2", fees: 0.0, funding: 0.0, entry_level: ref, n,
        equity_at_entry: this.equity(decision) };
      this.inPos = true; this.circle = 1; this.amount = krw; this.enterPx = decision;
      this.exitPx = this.exitLevel(); this.cut = this.entryCut(); this.nPos = n;
      this.trade.initial_cut = this.cut;
      this.trade.initial_exit = this.exitPx;
      if (this.circle >= p.max_units) this.trailedBar = this.bar;
      this._buy(krw, decision, "진입", ref);
      return true;
    }
    add(decision) {
      const p = this.p;
      const krw = this._addAmount(decision);
      if (krw < p.min_order || !this._fillable(krw, decision)) return false;
      const ref = this.addThreshold();
      this.circle += 1;
      this.amount += krw;
      this.exitPx = this.exitLevel();
      this.cut = decision - p.stop_mult * this.nPos;
      this.trade.units = this.circle;
      if (this.circle >= p.max_units) this.trailedBar = this.bar;
      this._buy(krw, decision, "추가", ref);
      return true;
    }
    _close(decision, kind, level, proceeds, pnl, pnlPct, fill, gross) {
      const profit = (decision - this.avg) * this.vol;
      this._event(kind, decision, fill, gross, this.vol, level);
      this.events[this.events.length - 1].units = 0;
      const trade = this.trade;
      Object.assign(trade, { exit_time: this.t, exit_price: decision, exit_fill: fill, kind, avg_price: this.avg,
        volume: this.vol, proceeds, pnl, pnl_pct: pnlPct, exit_level_at_exit: this.exitPx, cut_at_exit: this.cut });
      this.trades.push(trade);
      this.trade = null;
      this.filter = (this.p.use_filter && profit > 0) ? true : null;
      this.inPos = false; this.vol = 0.0; this.avg = 0.0; this.circle = 0; this.amount = 0.0;
      this.enterPx = 0.0; this.exitPx = 0.0; this.cut = 0.0; this.nPos = 0.0;
    }
    exit(decision) {
      const p = this.p;
      const level = this.stop();
      const fill = decision * (1 - p.slippage);
      const gross = this.vol * fill;
      const fee = gross * p.fee;
      this.cash += gross - fee;
      this.fees += fee;
      const kind = decision <= this.cut ? "손절" : "정리";
      this.trade.fees += fee;
      const cost = this.trade.cost;
      this._close(decision, kind, level, gross - fee, gross - fee - cost, (gross - fee) / cost - 1, fill, gross);
    }
    applyFunding() {}
    liquidate() { throw new Error("현물은 강제청산이 없습니다"); }
    point(price) {
      if (this.inPos) {
        const liq = this.liqPrice();
        if (liq !== null && price <= liq) {
          this.liquidate(price);
        } else {
          const stop = this.stop();
          if (stop !== null && price < stop) {
            this.exit(price);
          } else {
            while (this.circle < this.p.max_units && price > this.addThreshold()) {
              if (!this.add(price)) break;
            }
          }
        }
      }
      if (!this.inPos && !this.dead && this.level !== null && price > this.entryLevel()) this.enter(price);
    }
    move(p0, p1) {
      if (p1 > p0) {
        if (this.inPos) {
          const liq = this.liqPrice();
          if (liq !== null && p0 <= liq) this.liquidate(p0);
          else {
            const stop = this.stop();
            if (stop !== null && p0 < stop) this.exit(p0);
          }
        }
        for (;;) {
          if (!this.inPos) {
            if (this.level === null || this.dead) return;
            const level = this.entryLevel();
            if (p1 > level && this.enter(Math.max(p0, this.above(level)))) continue;
            return;
          }
          const threshold = this.addThreshold();
          if (p1 > threshold && this.add(Math.max(p0, this.above(threshold)))) continue;
          return;
        }
      } else if (p1 < p0 && this.inPos) {
        const stop = this.stop();
        const liq = this.liqPrice();
        if (liq !== null && (stop === null || liq >= stop)) {
          if (p1 <= liq) this.liquidate(Math.min(p0, liq));
        } else if (stop !== null && p1 < stop) {
          this.exit(Math.min(p0, this.below(stop)));
        }
      }
    }
    barStart() {
      if (!this.inPos) return;
      const p = this.p;
      if (this.circle >= p.max_units) {
        if (this.trailedBar !== this.bar) {
          this.exitPx = this.exitLevel();
          this.cut = this.enterPx + ((this.circle - 1) * p.add_step - p.stop_mult) * this.nPos;
          this.amount = this.avg * this.vol;
          this.trailedBar = this.bar;
        }
      } else if (p.trail_below_max) {
        this.exitPx = this.exitLevel();
      }
    }
  }

  class PerpAccount extends SpotAccount {
    constructor(p) { super(p); this.perp = true; this.margin = 0.0; }
    equity(price) { return this.vol ? this.cash + this.vol * (price - this.avg) : this.cash; }
    available(price) { return this.equity(price) - this.margin; }
    _cap(price) {
      const avail = this.available(price), lev = this.p.leverage;
      return avail > 0 ? Math.floor(avail * lev / (1 + lev * this.p.fee)) : 0;
    }
    _entryAmount(decision, portion) { return Math.min(this.available(decision) * portion * this.p.leverage, this._cap(decision)); }
    _addAmount(decision) { return Math.min(this.amount / this.circle, this._cap(decision)); }
    _fillable(krw, decision) {
      const fill = decision * (1 + this.p.slippage);
      const vol = Math.floor(krw / fill * this.inv + 1e-6) / this.inv;
      return vol > 0 && vol * fill >= this.p.min_order;
    }
    _buy(krw, decision, kind, level) {
      const p = this.p;
      const fill = decision * (1 + p.slippage);
      const vol = Math.floor(krw / fill * this.inv + 1e-6) / this.inv;
      const notional = vol * fill;
      const fee = notional * p.fee;
      this.cash -= fee;
      this.fees += fee;
      this.margin += notional / p.leverage;
      const total = this.vol + vol;
      this.avg = (this.avg * this.vol + fill * vol) / total;
      this.vol = total;
      this._event(kind, decision, fill, krw, vol, level);
      this.trade.cost += notional / p.leverage;
      this.trade.fees += fee;
      this.trade.fills.push({ t: this.t, type: kind, price: decision, fill, krw, level, cut: this.cut, exit_level: this.exitPx });
    }
    liqPrice() {
      if (!this.vol) return null;
      const q = this.vol;
      const num = q * this.avg - this.cash;
      if (num <= 0) return null;
      return num / (q * (1 - this.p.mmr));
    }
    exit(decision) {
      const p = this.p;
      const level = this.stop();
      const fill = decision * (1 - p.slippage);
      const gross = this.vol * fill;
      const fee = gross * p.fee;
      const realized = this.vol * (fill - this.avg);
      this.cash += realized - fee;
      this.fees += fee;
      this.margin = 0.0;
      const kind = decision <= this.cut ? "손절" : "정리";
      const trade = this.trade;
      trade.fees += fee;
      const pnl = realized - trade.fees - trade.funding;
      const cost = trade.cost;
      this._close(decision, kind, level, cost + pnl, pnl, pnl / cost, fill, gross);
    }
    applyFunding(rate, price) {
      if (!this.vol) return;
      const pay = this.vol * price * rate;
      this.cash -= pay;
      this.fundingPaid += pay;
      this.trade.funding += pay;
    }
    liquidate(price) {
      const level = this.liqPrice();
      const lost = this.trade.equity_at_entry;
      this.cash = 0.0;
      this.margin = 0.0;
      this._close(price, "강제청산", level, 0.0, -lost, -1.0, price, this.vol * price);
      this.liquidated = this.t;
      this.dead = true;
    }
  }

  class SpotHold {
    constructor(p, price) { this.units = p.initial_capital * (1 - p.fee) / (price * (1 + p.slippage)); this.fundingPaid = 0.0; this.dead = false; }
    value(low, close) { return this.units * close; }
    applyFunding() {}
  }
  class PerpHold {
    constructor(p, price) {
      const inv = invStep(p);
      const fill = price * (1 + p.slippage);
      const notional = Math.floor(p.initial_capital * p.leverage / (1 + p.leverage * p.fee));
      this.qty = Math.floor(notional / fill * inv + 1e-6) / inv;
      this.avg = fill;
      this.wallet = p.initial_capital - this.qty * fill * p.fee;
      this.mmr = p.mmr; this.dead = false; this.fundingPaid = 0.0;
    }
    liq() {
      const num = this.qty * this.avg - this.wallet;
      return (this.qty && num > 0) ? num / (this.qty * (1 - this.mmr)) : null;
    }
    value(low, close) {
      if (this.dead) return 0.0;
      const liq = this.liq();
      if (liq !== null && low <= liq) { this.dead = true; return 0.0; }
      return this.wallet + this.qty * (close - this.avg);
    }
    applyFunding(rate, price) {
      if (this.dead || !this.qty) return;
      const pay = this.qty * price * rate;
      this.wallet -= pay;
      this.fundingPaid += pay;
    }
  }

  function lowerBound(arr, x) {
    let lo = 0, hi = arr.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (arr[mid] < x) lo = mid + 1; else hi = mid; }
    return lo;
  }

  /*
   * candles: { t, o, h, l, c, period, unit?, scale? }  (o..c 는 실수 또는 정수 q. 가격 = q × unit ÷ scale)
   * opts: { start, end, signal, funding: [[t, rate], ...] }
   */
  function run(candles, params, opts) {
    opts = opts || {};
    const p = makeParams(params);
    const chunks = (Array.isArray(candles) ? candles : [candles]).filter((c) => c.t.length);
    if (!chunks.length) throw new Error("시세 데이터가 없습니다");
    const sub = chunks[0].period;
    for (let i = 1; i < chunks.length; i++) {
      if (chunks[i].period !== sub) throw new Error("시세 조각의 봉 길이가 서로 다릅니다");
      if (chunks[i].t[0] <= chunks[i - 1].t[chunks[i - 1].t.length - 1]) throw new Error("시세 조각의 시각 순서가 맞지 않습니다");
    }
    const period = TIMEFRAME_SECONDS[p.timeframe];
    const bars = aggregate(opts.signal || chunks, period);
    const levels = barLevels(bars, p);
    const levelAt = new Map();
    for (let j = 0; j < bars.starts.length; j++) levelAt.set(bars.starts[j], levels[j]);
    let staleAt = null, staleBars = 0;
    if (p.stale_on_empty_open) {
      const stale = barLevels(bars, p, true);
      staleAt = new Map();
      for (let j = 0; j < bars.starts.length; j++) staleAt.set(bars.starts[j], stale[j]);
    }
    const lastChunk = chunks[chunks.length - 1];
    const start = opts.start === null || opts.start === undefined ? chunks[0].t[0] : opts.start;
    const end = opts.end === null || opts.end === undefined ? lastChunk.t[lastChunk.t.length - 1] + sub : opts.end;
    const perp = p.market === "perp";
    const path = p.path;

    const acct = perp ? new PerpAccount(p) : new SpotAccount(p);
    let hold = null;
    const fundT = [], fundR = [];
    if (perp && p.funding && opts.funding) for (const f of opts.funding) { fundT.push(f[0]); fundR.push(f[1]); }
    let fi = lowerBound(fundT, start);
    const nf = fundT.length;

    const equity = [], daily = [];
    let peak = -Infinity, mdd = 0.0, mddPeakT = null, mddTroughT = null, peakT = null;
    let bhPeak = -Infinity, bhMdd = 0.0, inPosCount = 0, count = 0;
    let firstT = null, lastT = null, firstPrice = null, lastPrice = null;
    let day = null, dayValue = null, readyFrom = null, bucket = null;
    let barDd = 0.0, barBhDd = 0.0, value = 0.0, bhValue = 0.0;

    let prevT = null;                                   // 데이터에서 바로 앞 봉의 시각 (처리 여부와 무관)
    outer:
    for (const chunk of chunks) {
      const T = chunk.t, O = chunk.o, H = chunk.h, L = chunk.l, C = chunk.c;
      const U = chunk.unit || 1, S = chunk.scale || 1;
      const n = T.length;
      if (T[n - 1] < start) { prevT = T[n - 1]; continue; }
      const k0 = lowerBound(T, start);
      if (k0 > 0) prevT = T[k0 - 1];
      for (let k = k0; k < n; k++) {
        const t = T[k];
        if (t >= end) break outer;
        const o = O[k] * U / S, h = H[k] * U / S, l = L[k] * U / S, c = C[k] * U / S;
        const b = t - (t % period);
        let barOpen = false;
        if (b !== bucket) {
          if (bucket !== null) equity.push([Math.min(bucket + period, lastT + sub), value, bhValue, barDd, barBhDd]);
          bucket = b;
          barDd = 0.0; barBhDd = 0.0;
          acct.bar = b;
          barOpen = prevT === null || prevT < b;
          let lv = levelAt.get(b);
          if (staleAt !== null && barOpen && t > b) { lv = staleAt.get(b); staleBars += 1; }   // 신호봉 첫 1분에 체결이 없었다
          acct.level = lv === undefined ? null : lv;
          if (acct.level !== null && readyFrom === null) readyFrom = Math.max(b, start);
        }
        acct.t = t;
        if (firstT === null) {
          firstT = t; firstPrice = o;
          hold = perp ? new PerpHold(p, o) : new SpotHold(p, o);
        }
        while (fi < nf && fundT[fi] < t + sub) {
          acct.applyFunding(fundR[fi], o);
          hold.applyFunding(fundR[fi], o);
          fi += 1;
        }
        let quiet = false;
        if (!barOpen) {
          if (!acct.inPos) {
            quiet = acct.level === null || acct.dead || h <= acct.entryLevel();
          } else {
            const stop = acct.stop();
            const liq = acct.liqPrice();
            const floor = liq === null ? stop : (stop === null ? liq : Math.max(stop, liq));
            quiet = (floor === null || l > floor || (liq === null && l >= floor)) && h <= acct.addThreshold();
          }
        }
        if (!quiet) {
          acct.seg = 0;
          acct.point(o);
          if (barOpen) acct.barStart();
          let x, y;
          if (path === "auto") { x = c >= o ? l : h; y = c >= o ? h : l; }
          else if (path === "low_first") { x = l; y = h; }
          else if (path === "tv") { x = (h - o) < (o - l) ? h : l; y = (h - o) < (o - l) ? l : h; }   // TradingView: 시가에 가까운 극값 먼저
          else { x = h; y = l; }
          acct.seg = 1; acct.move(o, x);
          acct.seg = 2; acct.move(x, y);
          acct.seg = 3; acct.move(y, c);
        }
        value = acct.equity(c);
        bhValue = hold.value(l, c);
        if (value > peak) { peak = value; peakT = t; }
        const drawdown = peak > 0 ? value / peak - 1 : -1.0;
        if (drawdown < mdd) { mdd = drawdown; mddPeakT = peakT; mddTroughT = t; }
        if (bhValue > bhPeak) bhPeak = bhValue;
        const bhDrawdown = bhPeak > 0 ? bhValue / bhPeak - 1 : -1.0;
        bhMdd = Math.min(bhMdd, bhDrawdown);
        barDd = Math.min(barDd, drawdown);
        barBhDd = Math.min(barBhDd, bhDrawdown);
        count += 1;
        if (acct.inPos) inPosCount += 1;
        const today = Math.floor((t + 32400) / 86400);
        if (day !== null && today !== day) daily.push(dayValue);
        day = today;
        dayValue = [t + sub, value, bhValue];
        lastT = t; lastPrice = c; prevT = t;
      }
    }
    if (firstT === null) throw new Error("선택한 기간에 시세 데이터가 없습니다");
    equity.push([Math.min(bucket + period, lastT + sub), value, bhValue, barDd, barBhDd]);
    daily.push(dayValue);

    let openPosition = null;
    if (acct.inPos) {
      const trade = Object.assign({}, acct.trade);
      const unrealized = perp ? acct.vol * (lastPrice - acct.avg) - trade.fees - trade.funding
        : acct.vol * lastPrice * (1 - p.fee) - trade.cost;
      Object.assign(trade, { exit_time: null, exit_price: lastPrice, kind: "보유 중", avg_price: acct.avg,
        volume: acct.vol, unrealized, stop: acct.stop(), units: acct.circle });
      openPosition = trade;
    }
    const state = {
      in_position: acct.inPos, units: acct.circle, enter: acct.enterPx || null, cut: acct.cut || null,
      exit: acct.exitPx || null, stop: acct.inPos ? acct.stop() : null,
      next_add: acct.inPos && acct.circle < p.max_units ? acct.addThreshold() : null,
      liq: acct.liqPrice(), level: acct.level, bar_start: bucket, price: lastPrice,
      strategy: acct.filter === null ? "S1" : "S2",
    };
    const summary = summarize({
      initial: p.initial_capital, final: value, first_t: firstT, end_t: lastT + sub, mdd, daily,
      trades: acct.trades, fees: acct.fees, exposure: count ? inPosCount / count : 0.0,
      bh_final: bhValue, bh_mdd: bhMdd, first_price: firstPrice, last_price: lastPrice,
    });
    Object.assign(summary, { mdd_peak_time: mddPeakT, mdd_trough_time: mddTroughT,
      n_entries: acct.events.filter((e) => e.type === "진입").length,
      n_adds: acct.events.filter((e) => e.type === "추가").length,
      funding_paid: acct.fundingPaid, liquidated: acct.liquidated,
      bh_funding_paid: hold.fundingPaid, bh_liquidated: hold.dead });
    const warnings = [];
    if (readyFrom === null) warnings.push("지표를 계산할 만큼 봉이 쌓이지 않아 매매가 일어나지 않았습니다");
    else if (readyFrom > firstT) warnings.push("시작 직후에는 지표 계산에 필요한 봉이 부족해 그 뒤부터 매매를 시작했습니다");
    if (acct.liquidated !== null) warnings.push("강제청산으로 계정 잔고를 모두 잃었습니다");
    return {
      params: Object.assign({}, p),
      period: { start: firstT, end: lastT + sub, ready_from: readyFrom, sub_bars: count,
        first_price: firstPrice, last_price: lastPrice, sub_period: sub, stale_bars: staleBars },
      summary, equity, daily, events: acct.events, trades: acct.trades, open_position: openPosition, state,
      yearly: yearly(daily, p.initial_capital, p.initial_capital), warnings,
    };
  }

  // ------------------------------------------------------------------ 성과 지표 (metrics.py)
  const DAY = 86400, YEAR = 365.25 * DAY;
  function mean(values) {
    if (!values.length) return null;
    let s = 0;
    for (const v of values) s += v;
    return s / values.length;
  }
  function cagr(start, end, seconds) {
    if (start <= 0 || end <= 0 || seconds < 30 * DAY) return null;
    return Math.pow(end / start, YEAR / seconds) - 1;
  }
  const kstYear = (tEnd) => new Date((tEnd - 1 + 32400) * 1000).getUTCFullYear();

  function summarize(a) {
    const seconds = Math.max(1, a.end_t - a.first_t);
    const values = [a.initial].concat(a.daily.map((d) => d[1]));
    const returns = [];
    for (let i = 1; i < values.length; i++) if (values[i - 1] > 0) returns.push(values[i] / values[i - 1] - 1);
    let sharpe = null, sortino = null;
    if (returns.length >= 2) {
      const m = mean(returns);
      let ss = 0, ds = 0;
      for (const r of returns) { ss += (r - m) ** 2; ds += Math.min(r, 0.0) ** 2; }
      const std = Math.sqrt(ss / (returns.length - 1));
      if (std > 0) sharpe = m / std * Math.sqrt(365);
      const downside = Math.sqrt(ds / returns.length);
      if (downside > 0) sortino = m / downside * Math.sqrt(365);
    }
    const trades = a.trades;
    const wins = trades.filter((t) => t.pnl > 0), losses = trades.filter((t) => t.pnl <= 0);
    let gain = 0, loss = 0;
    for (const t of wins) gain += t.pnl;
    for (const t of losses) loss += t.pnl;
    loss = -loss;
    let streak = 0, longest = 0;
    for (const t of trades) { streak = t.pnl <= 0 ? streak + 1 : 0; longest = Math.max(longest, streak); }
    const units = {};
    for (const t of trades) units[t.units] = (units[t.units] || 0) + 1;
    const unitsHist = {};
    for (const k of Object.keys(units).map(Number).sort((x, y) => x - y)) unitsHist[String(k)] = units[k];
    const avgWin = mean(wins.map((t) => t.pnl_pct)), avgLoss = mean(losses.map((t) => t.pnl_pct));
    const g = cagr(a.initial, a.final, seconds);
    let best = null, worst = null;
    for (const t of trades) {
      if (best === null || t.pnl_pct > best) best = t.pnl_pct;
      if (worst === null || t.pnl_pct < worst) worst = t.pnl_pct;
    }
    return {
      initial: a.initial, final: a.final, total_return: a.final / a.initial - 1, cagr: g, mdd: a.mdd,
      calmar: (g !== null && a.mdd < 0) ? g / -a.mdd : null, sharpe, sortino, trades: trades.length,
      win_rate: trades.length ? wins.length / trades.length : null, avg_win_pct: avgWin, avg_loss_pct: avgLoss,
      payoff: (avgWin !== null && avgLoss) ? avgWin / -avgLoss : null, profit_factor: loss > 0 ? gain / loss : null,
      best_trade_pct: best, worst_trade_pct: worst, max_consecutive_losses: longest,
      avg_hold_hours: mean(trades.map((t) => (t.exit_time - t.entry_time) / 3600)),
      units_hist: unitsHist, exposure: a.exposure, fees: a.fees, days: seconds / DAY,
      bh_final: a.bh_final, bh_return: a.bh_final / a.initial - 1, bh_cagr: cagr(a.initial, a.bh_final, seconds),
      bh_mdd: a.bh_mdd, first_price: a.first_price, last_price: a.last_price,
    };
  }

  function yearly(daily, initial, bhStart) {
    const change = (now, before) => (before > 0 ? now / before - 1 : null);
    const rows = [];
    let prevValue = initial, prevBh = bhStart, year = null, lastV = null;
    for (const [tEnd, value, bh] of daily) {
      const y = kstYear(tEnd);
      if (year !== null && y !== year) {
        rows.push({ year, strategy: change(lastV[0], prevValue), bh: change(lastV[1], prevBh) });
        prevValue = lastV[0]; prevBh = lastV[1];
      }
      year = y;
      lastV = [value, bh];
    }
    if (lastV !== null) rows.push({ year, strategy: change(lastV[0], prevValue), bh: change(lastV[1], prevBh) });
    return rows;
  }

  // ------------------------------------------------------------------ 데이터 (data.py 의 TBT3 형식, TBT2 도 읽음)
  function readHeader(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
    const version = view.getUint32(4, true);
    if (!((magic === "TBT3" && version === 3) || (magic === "TBT2" && version === 2))) throw new Error("알 수 없는 데이터 형식");
    return { version, n: view.getUint32(8, true), scale: view.getUint32(12, true), unit: view.getUint32(16, true),
      period: view.getUint32(20, true) };
  }

  /* zigzag LEB128 열 하나를 out 에 푼다. 32비트 배열에 담기지 않는 값이 있으면 -1 */
  function readColumn(bytes, offset, n, out, int32) {
    for (let i = 0; i < n; i++) {
      let z = 0, mult = 1, byte;
      do { byte = bytes[offset++]; z += (byte & 0x7f) * mult; mult *= 128; } while (byte >= 0x80);
      const v = z % 2 === 0 ? z / 2 : -(z + 1) / 2;
      if (int32 && (v > 2147483647 || v < -2147483648)) return -1;
      out[i] = v;
    }
    return offset;
  }

  /*
   * 정수 q 로 풀기 (1분봉 하나에 20바이트, 임시 배열 없음). 가격 = q × unit ÷ scale.
   * q 가 32비트 정수에 담기지 않으면 실수 배열로 다시 푼다.
   */
  function decodeQ(bytes) {
    const hd = readHeader(bytes);
    const n = hd.n;
    const t = new Uint32Array(n);
    const body = readColumn(bytes, 28, n, t, false);
    for (let i = 1; i < n; i++) t[i] += t[i - 1];
    for (const int32 of [true, false]) {
      const Arr = int32 ? Int32Array : Float64Array;
      const o = new Arr(n), h = new Arr(n), l = new Arr(n), c = new Arr(n);
      let at = body;
      // 시가 차이 → o, 둘째 열 → c, 셋째 → h, 넷째 → l 에 먼저 담고 아래에서 제자리 복원
      for (const out of [o, c, h, l]) {
        at = readColumn(bytes, at, n, out, int32);
        if (at < 0) break;
      }
      if (at < 0) continue;
      let ok = true, prevClose = 0;
      for (let i = 0; i < n; i++) {
        const qo = o[i] + (i ? prevClose : 0);
        let qh, ql, qc;
        if (hd.version === 3) {
          qc = qo + c[i];
          qh = Math.max(qo, qc) + h[i];
          ql = Math.min(qo, qc) - l[i];
        } else {
          qh = qo + c[i]; ql = qo - h[i]; qc = qo + l[i];
        }
        if (int32 && (qh > 2147483647 || ql < -2147483648 || qo > 2147483647 || qo < -2147483648)) { ok = false; break; }
        o[i] = qo; h[i] = qh; l[i] = ql; c[i] = qc;
        prevClose = qc;
      }
      if (ok) return { t, o, h, l, c, period: hd.period, unit: hd.unit, scale: hd.scale };
    }
    throw new Error("데이터를 풀 수 없습니다");
  }

  /* 실수로 풀기 (파이썬 decode_binary 와 같은 값) */
  function decodeBinary(bytes) {
    const q = decodeQ(bytes);
    const conv = (arr) => { const out = new Array(arr.length); for (let i = 0; i < arr.length; i++) out[i] = arr[i] * q.unit / q.scale; return out; };
    return { t: Array.from(q.t), o: conv(q.o), h: conv(q.h), l: conv(q.l), c: conv(q.c), period: q.period };
  }

  const api = { TIMEFRAME_SECONDS, DEFAULTS, makeParams, validate, aggregate, wilderAtr, barLevels, run,
    summarize, yearly, readHeader, decodeQ, decodeBinary };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.TurtleEngine = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
