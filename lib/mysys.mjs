// 我的台指期系統 v1 — 模組 A（順勢回檔）即時計算＋近期進出場標記
// 與 research/sys_bt.py engine_a(daily=89) 同一套規則（逐根對照過）：
//   方向：30 分、5 分、1 分 K 的 MA5/21/89 同向排列（短>中>長且中、長均上揚）＋ 日K 日盤收盤在 MA89 同側
//   進場：最近 12 根 5 分 K 內回檔碰 MA21（±10 點）、不破 MA89，本根帶動 5MA 上揚且收紅、收在 5MA 上 → 下一根開盤
//   停損：回檔低點 −2；風險 > 120 點不做；浮盈 ≥1R（多單 1.5R）停損移成本+6；之後停損跟 30 分 K（多單 90 分 K）轉折點（左右各 2 根）
//   可留倉。空方對稱。
// 模組 B（開盤跳空做空）沿用 gapsignal.mjs。
import fs from 'node:fs/promises';
import path from 'node:path';

// sess：只在這一盤的 K 棒出進場訊號（'N'＝夜盤）。5 年回測：夜盤進場 421 筆 PF 2.14、每年都賺；日盤進場 202 筆 PF 0.89（虧），所以日盤不進場。
// 已持有的單照樣跟著移動停利，可以抱到日盤。
// 多單出場（2026-12 改進）：浮盈 1.5R 才移保本、之後停損跟 90 分 K 轉折低點；5 年夜盤多單 336 筆 PF 1.80 +6,420 點 → 276 筆 PF 2.37 +10,257 點，
//   兩段（2022–23、2024–26）都變好、最大回落 975 → 768 點。空單同樣改法會變差，所以空單維持 1R、30 分 K。
export const P = { big: 30, pb: 12, touch: 10, maxr: 120, be: 1.0, daily: 89, cost: 6, mas: [5, 21, 89], sess: 'N', long_be: 1.5, long_trail: 90 };
const KEEP_DAYS = 30;

const mins = (k) => +k.slice(11, 13) * 60 + +k.slice(14, 16);
const _ad = new Map();
const addDay = (d, n) => {
  const k = d + n; let v = _ad.get(k);
  if (v === undefined) { const t = new Date(`${d}T00:00:00Z`); t.setUTCDate(t.getUTCDate() + n); v = t.toISOString().slice(0, 10); _ad.set(k, v); }
  return v;
};
const keyOf = (start, idx, sess, date) => {
  // 由 session 開始分鐘 + 索引 → 'YYYY-MM-DD HH:MM'
  let m = start + idx, d = date;
  if (m >= 1440) { m -= 1440; d = addDay(date, 1); }
  return `${d} ${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};

/** 所有合約的分鐘資料 → 依盤分組、每盤取成交量最大的合約、補成完整分鐘格（同 dentist_bt.load_sessions） */
export function buildSessions(minuteMaps, { allowPartialLast = true } = {}) {
  const sess = new Map(); // key 'date|D' → contract → [[k,o,h,l,c,v]]
  for (const [c, m] of Object.entries(minuteMaps)) {
    for (const [k, v] of Object.entries(m)) {
      const t = mins(k);
      let key;
      if (t >= 525 && t < 825) key = `${k.slice(0, 10)}|D`;
      else if (t >= 900 || t < 300) key = `${t >= 900 ? k.slice(0, 10) : addDay(k.slice(0, 10), -1)}|N`;
      else continue;
      let s = sess.get(key); if (!s) sess.set(key, (s = {}));
      (s[c] ||= []).push([k, ...v]);
    }
  }
  const keys = [...sess.keys()].sort();
  const out = [];
  keys.forEach((key, idx) => {
    const s = sess.get(key);
    let best = null, bv = -1;
    for (const [c, rows] of Object.entries(s)) { const v = rows.reduce((a, r) => a + (r[5] || 0), 0); if (v > bv) { bv = v; best = c; } }
    const rows = s[best].sort((a, b) => (a[0] < b[0] ? -1 : 1));
    const [date, typ] = key.split('|');
    const full = typ === 'D' ? 300 : 840, start = typ === 'D' ? 525 : 900;
    const isLast = idx === keys.length - 1;
    let n = full;
    if (rows.length < full * 0.8) {
      if (!(isLast && allowPartialLast)) return;
      n = Math.max(...rows.map((r) => (mins(r[0]) - start + 1440) % 1440)) + 1; // 進行中的盤：只到最新一分鐘
    }
    const g = Array.from({ length: n }, () => null);
    for (const r of rows) { const i = (mins(r[0]) - start + 1440) % 1440; if (i < n) g[i] = r.slice(1, 6).map(Number); }
    // ffill / bfill 收盤，缺的 o/h/l 用收盤補，量補 0
    let lastC = null;
    for (let i = 0; i < n; i++) if (g[i]) lastC ??= g[i][3];
    for (let i = 0; i < n; i++) {
      if (g[i]) { lastC = g[i][3]; continue; }
      g[i] = [lastC, lastC, lastC, lastC, 0];
    }
    out.push({ date, typ, start, full, partial: n < full, contract: best, a: g });
  });
  return out;
}

function sma(arr, n) {
  const out = new Array(arr.length).fill(NaN);
  let s = 0;
  for (let i = 0; i < arr.length; i++) { s += arr[i]; if (i >= n) s -= arr[i - n]; if (i >= n - 1) out[i] = s / n; }
  return out;
}

/** 跨盤連續 n 分 K；只收完整的 n 分 K。end＝全域分鐘序號（每盤以完整長度計，同 python）
 *  closeOnly：只算收盤與趨勢（1 分 K 用）；withT：附上時間字串（只有 5 分 K 需要）
 *  （VM 很慢：1 分 K 有 5 萬多根，少建陣列和字串差很多） */
function barsOf(sessions, n, { closeOnly = false, withT = false } = {}) {
  const B = { si: [], j: [], o: [], h: [], l: [], c: [], v: [], end: [], t: [] };
  let off = 0;
  sessions.forEach((s, si) => {
    const m = Math.floor(s.a.length / n);
    const a = s.a;
    for (let j = 0; j < m; j++) {
      const b0 = j * n;
      B.c.push(a[b0 + n - 1][3]);
      B.end.push(off + (j + 1) * n - 1);
      if (closeOnly) continue;
      let hi = -Infinity, lo = Infinity, vol = 0;
      for (let q = b0; q < b0 + n; q++) { const x = a[q]; if (x[1] > hi) hi = x[1]; if (x[2] < lo) lo = x[2]; vol += x[4]; }
      B.si.push(si); B.j.push(j);
      B.o.push(a[b0][0]); B.h.push(hi); B.l.push(lo); B.v.push(vol);
      if (withT) B.t.push(keyOf(s.start, j * n, s.typ, s.date));
    }
    off += s.full;
  });
  const [a, b, L] = P.mas;
  B.ma = Object.fromEntries(P.mas.map((p) => [p, sma(B.c, p)]));
  const A = B.ma[a], M = B.ma[b], LL = B.ma[L], N = B.c.length;
  B.trend = new Array(N).fill(0);
  for (let i = 1; i < N; i++) {
    const x = A[i], m = M[i], l = LL[i], mp = M[i - 1], lp = LL[i - 1];
    if (!(Number.isFinite(x) && Number.isFinite(m) && Number.isFinite(l) && Number.isFinite(mp) && Number.isFinite(lp))) continue;
    if (x > m && m > l && m > mp && l > lp) B.trend[i] = 1;
    else if (x < m && m < l && m < mp && l < lp) B.trend[i] = -1;
  }
  return B;
}

function pivots(h, l, k = 2) {
  const n = h.length, ph = new Array(n).fill(NaN), pl = new Array(n).fill(NaN);
  let lh = NaN, ll = NaN;
  for (let i = 2 * k; i < n; i++) {
    const c = i - k;
    let mx = -Infinity, mn = Infinity;
    for (let q = c - k; q <= c + k; q++) { mx = Math.max(mx, h[q]); mn = Math.min(mn, l[q]); }
    if (h[c] === mx) lh = h[c];
    if (l[c] === mn) ll = l[c];
    ph[i] = lh; pl[i] = ll;
  }
  return { ph, pl };
}

/** 每個 dst 時點對應已收盤的 src 值（searchsorted right − 1） */
function align(srcEnd, dstEnd, vals, dflt = 0) {
  const out = new Array(dstEnd.length);
  let p = -1;
  for (let i = 0; i < dstEnd.length; i++) {
    while (p + 1 < srcEnd.length && srcEnd[p + 1] <= dstEnd[i]) p++;
    out[i] = p >= 0 ? vals[p] : dflt;
  }
  return out;
}

/** 日K方向：每盤開盤時，前面已收盤日盤的收盤 vs MA(n)。dayCloses: [{d, c}] 依日期（日盤） */
function dailyDir(sessions, dayCloses, n) {
  const res = [];
  for (const s of sessions) {
    // 日盤 d：用 d 之前的日盤；夜盤 d（15:00 開始）：含 d 當天日盤
    const cl = dayCloses.filter((x) => (s.typ === 'D' ? x.d < s.date : x.d <= s.date)).map((x) => x.c);
    if (cl.length < n) { res.push({ dir: 0, close: cl.at(-1) ?? null, ma: null }); continue; }
    const w = cl.slice(-n), ma = w.reduce((a, b) => a + b, 0) / n, last = cl.at(-1);
    res.push({ dir: last > ma ? 1 : -1, close: last, ma });
  }
  return res;
}

export function runEngine(sessions, dayCloses) {
  const f5 = barsOf(sessions, 5, { withT: true }), fB = barsOf(sessions, P.big), f1 = barsOf(sessions, 1, { closeOnly: true });
  const tB = align(fB.end, f5.end, fB.trend), t1 = align(f1.end, f5.end, f1.trend), t5 = f5.trend;
  const tdir = tB.map((x, i) => (x === t5[i] && x === t1[i] ? x : 0));
  const pv = pivots(fB.h, fB.l);
  const phB = align(fB.end, f5.end, pv.ph, NaN), plB = align(fB.end, f5.end, pv.pl, NaN);
  const fL = barsOf(sessions, P.long_trail), pvL = pivots(fL.h, fL.l), plL = align(fL.end, f5.end, pvL.pl, NaN);
  const dd = dailyDir(sessions, dayCloses, P.daily);
  const { o, h, l, c } = f5, ms = f5.ma[5], mm = f5.ma[21], mL = f5.ma[89];
  const lastJ = sessions.map((s) => Math.floor(s.a.length / 5) - 1);
  const up = ms.map((x, i) => i > 0 && x > ms[i - 1]), dn = ms.map((x, i) => i > 0 && x < ms[i - 1]);
  const trades = [];
  let pos = null;
  const N = f5.c.length;
  const cond = (i, d) => {
    const lo = Math.max(0, i - P.pb + 1);
    const ext = d === 1 ? Math.min(...l.slice(lo, i + 1)) : Math.max(...h.slice(lo, i + 1));
    const touched = d === 1 ? ext <= mm[i] + P.touch : ext >= mm[i] - P.touch;
    const held = d === 1 ? ext > mL[i] : ext < mL[i];
    const turn = d === 1 ? up[i] && !up[i - 1] && c[i] > o[i] && c[i] > ms[i] : dn[i] && !dn[i - 1] && c[i] < o[i] && c[i] < ms[i];
    return { ext, touched, held, turn };
  };
  for (let i = 100; i < N; i++) {
    if (pos) {
      const d = pos.dir;
      let x = null;
      if (d === 1 && l[i] <= pos.stop) x = Math.min(o[i], pos.stop);
      else if (d === -1 && h[i] >= pos.stop) x = Math.max(o[i], pos.stop);
      if (x != null) {
        const pnl = (x - pos.entry) * d - P.cost;
        Object.assign(pos, { exit: x, xt: f5.t[i], xi: i, pnl, R: pnl / pos.risk, reason: pos.be ? (pos.trailed ? '移動停利' : '保本出場') : '停損' });
        pos.path.push([i, pos.stop]);
        trades.push(pos); pos = null;
        continue;
      }
      if (!pos.be && (c[i] - pos.entry) * d >= (d === 1 ? P.long_be : P.be) * pos.risk) {
        pos.be = true;
        pos.stop = d === 1 ? Math.max(pos.stop, pos.entry + P.cost) : Math.min(pos.stop, pos.entry - P.cost);
      }
      if (pos.be) {
        const cand = d === 1 ? plL[i] - 2 : phB[i] + 2;
        if (Number.isFinite(cand)) {
          const ns = d === 1 ? Math.max(pos.stop, cand) : Math.min(pos.stop, cand);
          if (ns !== pos.stop) pos.trailed = true;
          pos.stop = ns;
        }
      }
      pos.path.push([i, pos.stop]);
      continue;
    }
    if (i >= N - 1) break; // 最後一根收盤的訊號：下一根開盤才進（見 pending）
    const d = tdir[i];
    if (!d || !Number.isFinite(mL[i]) || f5.j[i] + 1 > lastJ[f5.si[i]]) continue;
    if (dd[f5.si[i]].dir !== d) continue;
    if (P.sess && sessions[f5.si[i]].typ !== P.sess) continue;
    const k = cond(i, d);
    if (!(k.touched && k.held && k.turn)) continue;
    const px = o[i + 1], stop = k.ext - 2 * d, risk = (px - stop) * d;
    if (risk <= 3 || risk > P.maxr) continue;
    pos = { dir: d, si: i, ei: i + 1, et: f5.t[i + 1], entry: px, stop0: stop, stop, risk, be: false, trailed: false, path: [] };
    // 進場那根本身也要檢查停損（python 在下一輪 i+1 檢查）
  }
  // 目前狀態（最後一根已收盤 5 分 K）
  const i = N - 1;
  let now = null;
  if (N > 100) {
    const d = tdir[i] || 0;
    const k = d ? cond(i, d) : null;
    const s = f5.si[i];
    let pending = null;
    if (!pos && d && dd[s].dir === d && (!P.sess || sessions[s].typ === P.sess) && f5.j[i] + 1 <= lastJ[s] && Number.isFinite(mL[i]) && k.touched && k.held && k.turn) {
      const stop = k.ext - 2 * d;
      pending = { dir: d, stop, ref: c[i], risk_est: Math.abs(c[i] - stop), ok: Math.abs(c[i] - stop) <= P.maxr };
    }
    now = {
      t: f5.t[i], close: c[i], sess: sessions[s].typ,
      dir: { big: tB[i], m5: t5[i], m1: t1[i], all: tdir[i], daily: dd[s].dir, daily_close: dd[s].close, daily_ma: dd[s].ma && Math.round(dd[s].ma) },
      ma: { m5: ms[i], m21: mm[i], m89: mL[i] },
      piv30: { ph: Number.isFinite(phB[i]) ? phB[i] : null, pl: Number.isFinite(plB[i]) ? plB[i] : null }, piv90: { pl: Number.isFinite(plL[i]) ? plL[i] : null },
      cond: k, pending,
      pos: pos && { dir: pos.dir, et: pos.et, entry: pos.entry, stop: pos.stop, stop0: pos.stop0, risk: pos.risk, be: pos.be, upnl: (c[i] - pos.entry) * pos.dir },
    };
  }
  return { f5, tdir, trades, open: pos, now };
}

export class MySystem {
  constructor(dataDir, dailyDir = path.join(dataDir, 'daily')) {
    this.dataDir = dataDir; this.dailyDir = dailyDir; this.cacheKey = null; this.view = null; this.bt = null;
    this.loaded = ''; this.base = []; // 硬碟上舊檔案算好的「已收完」各盤（只在有新檔時重算）
  }
  async load() {
    try { this.bt = JSON.parse(await fs.readFile(path.join(this.dataDir, 'mysys-bt.json'), 'utf8')); } catch {}
    const names = (await fs.readdir(this.dailyDir).catch(() => [])).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().slice(-KEEP_DAYS);
    const sig = names.join(',');
    if (sig === this.loaded) return;
    const maps = {};
    for (const f of names) {
      try { const j = JSON.parse(await fs.readFile(path.join(this.dailyDir, f), 'utf8')); for (const [c, m] of Object.entries(j)) Object.assign((maps[c] ||= {}), m); } catch {}
    }
    this.base = buildSessions(maps, { allowPartialLast: false });
    this.loaded = sig; this.cacheKey = null;
  }
  /**
   * 每分鐘只重組「伺服器記憶體裡最近幾天」＋即時資料，舊的盤用 load() 算好的
   * @param daily 伺服器記憶體裡的 date → contract → minuteMap（較新，優先）
   * @param live contract → minuteMap（MIS 即時）
   * @param hist predictor.hist（期交所日資料：[{d, day:{c}}]）
   */
  update(daily, live, hist) {
    const days = Object.keys(daily).sort();
    let liveN = 0, liveLast = '';
    for (const m of Object.values(live || {})) { const ks = Object.keys(m); liveN += ks.length; for (const k of ks) if (k > liveLast) liveLast = k; }
    const today = days.at(-1);
    const todayN = today ? Object.values(daily[today]).reduce((a, m) => a + Object.keys(m).length, 0) : 0;
    // 策略只看收完的 5 分 K：等下一個 5 分鐘區段的第一分鐘出現（上一根 5 分 K 的最後一分鐘已定案）才重算
    const lm = liveLast ? +liveLast.slice(11, 13) * 60 + +liveLast.slice(14, 16) : 0;
    const bucket = liveLast ? `${liveLast.slice(0, 10)}#${Math.floor(lm / 5)}` : '';
    const key = `${this.loaded.length}|${days.join(',')}|${todayN}|${bucket}|${hist?.length}`;
    if (key === this.cacheKey) return this.view;
    this.cacheKey = key;
    const maps = {};
    for (const d of days) for (const [c, m] of Object.entries(daily[d] || {})) Object.assign((maps[c] ||= {}), m);
    for (const [c, m] of Object.entries(live || {})) { const t = (maps[c] ||= {}); for (const [k, v] of Object.entries(m)) if (!(k in t)) t[k] = v; }
    const recent = buildSessions(maps);
    const rk = new Set(recent.map((x) => `${x.date}|${x.typ}`));
    const sessions = this.base.filter((x) => !rk.has(`${x.date}|${x.typ}`)).concat(recent)
      .sort((a, b) => (a.date === b.date ? (a.typ < b.typ ? -1 : 1) : a.date < b.date ? -1 : 1));
    const dayCloses = (hist || []).filter((r) => r.day?.c).map((r) => ({ d: r.d, c: r.day.c }));
    // 用分鐘資料的日盤收盤補上歷史資料還沒有的日子
    const have = new Set(dayCloses.map((x) => x.d));
    for (const s of sessions) if (s.typ === 'D' && !s.partial && !have.has(s.date)) dayCloses.push({ d: s.date, c: s.a.at(-1)[3] });
    dayCloses.sort((a, b) => (a.d < b.d ? -1 : 1));
    const r = runEngine(sessions, dayCloses);
    // 圖表資料：至少最近 6 天；往前延伸到涵蓋最近 6 筆交易（最多約 30 個交易日）
    const f5 = r.f5, all = r.trades.concat(r.open ? [r.open] : []);
    const recentEi = all.slice(-6).map((t) => t.ei - 24);
    const keepFrom = Math.max(0, f5.c.length - 228 * 30, Math.min(f5.c.length - 228 * 6, ...recentEi));
    const bars = [];
    for (let i = keepFrom; i < f5.c.length; i++) {
      bars.push([f5.t[i], f5.o[i], f5.h[i], f5.l[i], f5.c[i], f5.v[i], r1(f5.ma[5][i]), r1(f5.ma[21][i]), r1(f5.ma[89][i]), r.tdir[i], sessions[f5.si[i]].typ + sessions[f5.si[i]].date]);
    }
    const tr = (t) => ({
      dir: t.dir, et: t.et, entry: t.entry, stop0: t.stop0, risk: t.risk, xt: t.xt ?? null, exit: t.exit ?? null,
      pnl: t.pnl ?? null, R: t.R != null ? Math.round(t.R * 100) / 100 : null, reason: t.reason ?? null, be: t.be,
      path: t.path.filter(([i]) => i >= keepFrom).map(([i, s]) => [f5.t[i], s]),
    });
    this.view = {
      params: P, bars, sessions: sessions.length, from: f5.t[0], to: f5.t.at(-1),
      trades: r.trades.map(tr).reverse(), open: r.open ? tr(r.open) : null, now: r.now, bt: this.bt,
    };
    return this.view;
  }
}
const r1 = (x) => (Number.isFinite(x) ? Math.round(x * 10) / 10 : null);

/**
 * 「部位」分頁：照策略測試規則處理使用者自己的部位
 * @param view MySystem.update() 的結果；@param o { dir, cost, price, lots }
 */
export function positionAdvice(view, { dir, cost, price, lots = 1 }) {
  const n = view?.now;
  if (!n) return null;
  const C = P.cost, d = n.dir;
  const status = d.all === dir && d.daily === dir ? 'agree' : d.all === -dir || d.daily === -dir ? 'against' : 'mixed';
  const sysPos = n.pos && n.pos.dir === dir ? n.pos : null;
  const pivot = n.piv30 ? (dir === 1 ? n.piv30.pl : n.piv30.ph) : null;
  const pivStop = pivot != null ? pivot - 2 * dir : null;
  const fav = (price - cost) * dir;
  const beR = dir === 1 ? P.long_be : P.be, trTf = dir === 1 ? P.long_trail : P.big;
  const trailPiv = dir === 1 ? n.piv90?.pl : n.piv30?.ph, trailStop = trailPiv != null ? trailPiv - 2 * dir : pivStop;
  let stop = null, source = null, beAt = null, risk = null;
  if (sysPos) {
    stop = sysPos.stop; source = sysPos.be ? '和策略同方向的持倉：用它的移動停損' : '和策略同方向的持倉：用它的停損';
  } else if (pivStop != null) {
    risk = (cost - pivStop) * dir;
    if (risk > 0 && fav >= beR * risk) {
      stop = dir === 1 ? Math.max(trailStop, cost + C) : Math.min(trailStop, cost - C);
      source = `已賺到 ${beR} 倍風險：停損移到成本以上，之後跟著 ${trTf} 分 K 轉折移動`;
    } else if (risk > 0) {
      stop = pivStop; beAt = cost + dir * beR * risk;
      source = `最近的 30 分 K 轉折${dir === 1 ? '低點下' : '高點上'} 2 點`;
    } else {
      stop = pivStop; source = '30 分 K 轉折已經在成本的獲利那一側：停損跟著轉折，已鎖住部分獲利';
    }
  }
  const atStop = stop != null ? (stop - cost) * dir - C : null;
  return {
    t: n.t, status, dirs: d, stop: stop != null ? Math.round(stop) : null, source, pivot,
    be_at: beAt != null ? Math.round(beAt) : null, risk: risk != null ? Math.round(risk) : null, risk_big: risk != null && risk > P.maxr,
    stop_hit: stop != null && (dir === 1 ? price <= stop : price >= stop),
    at_stop_pts: atStop != null ? Math.round(atStop) : null, at_stop_twd: atStop != null ? Math.round(atStop * 10 * lots) : null,
    sys_pos: n.pos ? { dir: n.pos.dir, et: n.pos.et, entry: n.pos.entry, stop: Math.round(n.pos.stop) } : null,
    pending: n.pending, cost: C,
  };
}
