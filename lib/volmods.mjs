// 高波動才啟動的兩個模組（近 20 個日盤平均振幅 ≥1.21% 才做；研究見 research/regime_*.mjs）
// 日盤・跌破開盤區間做空：08:45–09:14 的高低點為開盤區間；09:15 起 1 分 K 收盤跌破區間低點 → 下一分鐘開盤做空
//   （2026-12-10 由 5 分 K 改 1 分 K：research/dayvol_review_2026.mjs，2026 +28.3 → +33.9 萬，1–8 月和 9–12 月都比較好）
//   停損＝區間高點 +2；浮盈 2R 移保本（停損移到進場價；2026-12-16 前是 1R）；13:44 出清；每天最多 1 筆
//   5 年（只算高波動日，1 分 K 版）266 筆、勝率 44%、PF 1.60、+11,221 點（每筆扣 6 點；5 分 K 版 253 筆 PF 1.54 +10,041）
// 夜盤・美股開盤後轉強做多：21:30–21:59 這 30 分鐘結束時，價格高於 21:30 開盤價、也在夜盤 VWAP 之上 → 22:00 開盤做多
//   停損＝這 30 分鐘最低點 −2；浮盈 1R 移保本；沒被停損就抱到隔天 08:45 開盤賣；每晚最多 1 筆
//   5 年（只算高波動夜）155 筆、勝率 32%、PF 1.49、+4,927 點
// 一般波動時兩個規則都虧，所以振幅 <1.21% 時不做
import fs from 'node:fs/promises';
import path from 'node:path';
import { volRegime } from './gapvwap.mjs';

export const VOL_ON = 1.21;
const COST = 6;
const pad = (n) => String(n).padStart(2, '0');
const hm = (m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
const addDays = (d, n) => { const t = new Date(d + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const toMin = (s) => +s.slice(0, 2) * 60 + +s.slice(3, 5);

export const BT = {
  orb: { years: [['2022', 51, 45, 0.96, -75], ['2024', 55, 47, 1.33, 829], ['2025', 45, 58, 1.49, 939], ['2026', 118, 52, 1.81, 10930]], all: [269, 51, 1.63, 12623] }, // 1 分 K、2R 保本版，research/orb_bt_refresh.mjs（2026-12-16）
  n3: { years: [['2022', 27, 26, 1.05, 37], ['2024', 35, 17, 1.13, 186], ['2025', 23, 39, 2.08, 846], ['2026', 70, 40, 1.54, 3858]], all: [155, 32, 1.49, 4927] },
};

// 強反彈提示（2026-12-16，research/rebound_long_tp_2026.mjs）：高波動日（同上 ≥1.21%）當天先比開盤跌 ≥1.5%，
//   09:15–12:29 某根 1 分 K 收盤離當天最低 ≥1% → 下一分鐘開盤做多；停損＝當時當天最低 −2；浮盈 1R 移保本；停利 +3%；
//   沒碰到就抱到夜盤 23:59 出（日盤 13:44 就出的版本 5 年約打平，獲利來自抱到夜盤）
//   5 年 39 筆、勝率 44%、PF 1.71、+4,786 點（1 口）；照 2 萬風險 +19.1 萬、回落 −5.4 萬；2022 +4.5／2024 +2.6／2025 +2.4／2026 +9.6 萬
//   但參數範圍窄（先跌 1%、離低 0.5% 或 1.5% 都虧）→ 只當提示
export const RB = { drop: 1.5, up: 1, tp: 3, be: 1, end: '23:59', bt: { n: 39, win: 44, pf: 1.71, pts: 4786, tw: 191000, dd: -54000, yr: { 2022: 4.5, 2024: 2.6, 2025: 2.4, 2026: 9.6 } } };
export function evalRb(m, d, nowMin, price) {
  const A = [];
  for (let t = 525; t < 1440; t++) { if (t >= 825 && t < 900) continue; if (t >= nowMin) break; const b = m[`${d} ${hm(t)}`]; if (b) A.push({ t, o: b[0], h: b[1], l: b[2], c: b[3] }); }
  const D = A.filter((x) => x.t < 825); if (!D.length) return { status: 'wait' };
  const open = D[0].o; let lo = Infinity, i0 = -1, loAt = null;
  for (let i = 0; i < D.length; i++) { const b = D[i]; if (b.l < lo) { lo = b.l; loAt = hm(b.t); }
    if (b.t < 555 || b.t >= 750) continue; if ((open - lo) / open * 100 < RB.drop) continue;
    if ((b.c - lo) / lo * 100 >= RB.up) { i0 = i; break; } }
  const base = { open, low: lo, low_at: loAt, drop: Math.round((open - lo) / open * 10000) / 100, need: (open - lo) / open * 100 >= RB.drop ? Math.round(lo * (1 + RB.up / 100)) : null, trigger_drop: Math.round(open * (1 - RB.drop / 100)) };
  if (i0 < 0) return { ...base, status: nowMin >= 750 ? 'none' : 'watch' };
  const sig = hm(D[i0].t + 1), stop0 = lo - 2;
  const k0 = A.findIndex((x) => x.t === D[i0].t) + 1;
  if (k0 >= A.length) { const risk = Math.round(price - stop0); return { ...base, status: 'pending', signal_at: sig, entry: price, stop: stop0, risk, be_at: price + risk, tp: Math.round(price * (1 + RB.tp / 100)) }; }
  const en = A[k0].o, risk = en - stop0, tp = Math.round(en * (1 + RB.tp / 100));
  const tr = { ...base, status: 'open', signal_at: sig, entry_at: hm(A[k0].t), entry: en, stop: stop0, init_stop: stop0, risk, be_at: en + risk, tp, be: false };
  for (let k = k0; k < A.length; k++) { const b = A[k];
    if (b.l <= tr.stop) { tr.status = 'closed'; tr.exit = Math.min(b.o, tr.stop); tr.exit_at = hm(b.t); tr.why = tr.be ? '保本' : '停損'; break; }
    if (b.h >= tp) { tr.status = 'closed'; tr.exit = Math.max(b.o, tp); tr.exit_at = hm(b.t); tr.why = '停利'; break; }
    if (!tr.be && b.h - en >= RB.be * risk) { tr.be = true; tr.stop = en; tr.be_time = hm(b.t); } }
  if (tr.status === 'open' && nowMin >= 1440) { const z = A.at(-1); tr.status = 'closed'; tr.exit = z.c; tr.exit_at = hm(z.t); tr.why = '23:59 出'; }
  if (tr.exit != null) tr.pnl = Math.round(tr.exit - en - COST); else tr.live = Math.round(price - en);
  return tr;
}

// 2026-12-16：保本由浮盈 1R 改 2R（research/orb_stop_grid.mjs，269 個高波動日：1 口 +11,065 → +12,623 點，最大回落 −20.9 → −14.5 萬，2022–25 +0.5 → +9.9 萬；1.5R、不保本結果相近）
export const ORB_BE = 2;
/** 日盤：跌破開盤 30 分鐘區間做空（只用已收盤的 1 分 K） */
export function evalOrb(m, d, nowMin, price) {
  const end = Math.min(nowMin, 825);
  const M = [];
  for (let t = 525; t < end; t++) { const b = m[`${d} ${hm(t)}`]; if (b) M.push({ t, o: b[0], h: b[1], l: b[2], c: b[3] }); }
  if (!M.length) return { status: 'wait' };
  if (nowMin < 555) {
    const hi = Math.max(...M.map((x) => x.h)), lo = Math.min(...M.map((x) => x.l));
    return { status: 'range', hi, lo, final: false };
  }
  const R = M.filter((x) => x.t < 555);
  const hi = Math.max(...R.map((x) => x.h)), lo = Math.min(...R.map((x) => x.l));
  const base = { hi, lo, final: true, stop0: hi + 2 };
  for (let e = 555; e < 824; e++) { // 1 分 K（09:15 那根起）
    const i = M.findIndex((x) => x.t === e);
    if (i < 0) { if (e >= end) break; continue; }
    if (!(M[i].c < lo)) continue;
    const sig = hm(e + 1);
    if (i + 1 >= M.length) { // 下一分鐘還沒出來：用現價暫估
      const risk = Math.round(hi + 2 - price);
      return { ...base, status: 'pending', signal_at: sig, entry: price, stop: hi + 2, risk, be_at: Math.round(price - ORB_BE * risk) };
    }
    const en = M[i + 1].o, risk = hi + 2 - en;
    if (risk <= 3) return { ...base, status: 'skip' };
    const tr = { ...base, status: 'open', signal_at: sig, entry_at: hm(M[i + 1].t), entry: en, stop: hi + 2, risk: Math.round(risk), be_at: Math.round(en - ORB_BE * risk), be: false };
    for (let k = i + 1; k < M.length; k++) {
      const x = M[k];
      if (x.h >= tr.stop) { tr.status = 'closed'; tr.exit = Math.max(x.o, tr.stop); tr.exit_at = hm(x.t); tr.why = tr.be ? '保本' : '停損'; break; }
      if (!tr.be && en - x.l >= ORB_BE * risk) { tr.be = true; tr.stop = en; tr.be_time = hm(x.t); }
    }
    if (tr.status === 'open' && nowMin >= 825) { tr.status = 'closed'; tr.exit = M.at(-1).c; tr.exit_at = hm(M.at(-1).t); tr.why = '收盤'; }
    if (tr.exit != null) tr.pnl = Math.round(en - tr.exit - COST);
    else tr.live = Math.round(en - price);
    return tr;
  }
  return { ...base, status: nowMin >= 825 ? 'none' : 'watch' };
}

// 日盤・跌破 VWAP 做空「虧後才做」（2026-12-15 上線；research/combo_short_grid.mjs、combo_short_grid_2022.mjs）
//   高波動日（同上 ≥1.21%）09:15 起，1 分 K 收盤由上往下穿越當天日盤 VWAP（08:45 起成交量加權）→ 下一分鐘開盤做空；每天最多 1 筆
//   停損＝進場價 +1%；浮盈 1R 移保本；13:44 收盤出清
//   只在「這個規則自己最近 5 筆（每筆都照做的紙上紀錄）點數合計 < 0」時才真的做：策略報酬會均值回歸，連虧後下一筆比較好（排列檢定 p=0.004）
export const VWZ = { stop: 1, n: 5 };
export function evalVwz(m, d, nowMin, price) {
  const end = Math.min(nowMin, 825), M = [];
  for (let t = 525; t < end; t++) { const b = m[`${d} ${hm(t)}`]; if (b) M.push({ t, o: b[0], h: b[1], l: b[2], c: b[3], v: b[4] || 0 }); }
  if (!M.length) return { status: 'wait' };
  let pv = 0, vv = 0; for (const x of M) { pv += (x.h + x.l + x.c) / 3 * x.v; vv += x.v; x.vw = vv ? pv / vv : x.c; }
  const vwap = Math.round(M.at(-1).vw);
  for (let i = 1; i < M.length; i++) { const x = M[i]; if (x.t < 555) continue; if (x.t >= 824) break;
    if (!(x.c < x.vw && M[i - 1].c >= x.vw)) continue;
    const sig = hm(x.t + 1);
    if (i + 1 >= M.length) { const risk = Math.round(price * VWZ.stop / 100); return { status: 'pending', vwap, signal_at: sig, entry: price, stop: price + risk, risk, be_at: price - risk }; }
    const en = M[i + 1].o, risk = Math.round(en * VWZ.stop / 100);
    const tr = { status: 'open', vwap, signal_at: sig, entry_at: hm(M[i + 1].t), entry: en, stop: en + risk, risk, be_at: en - risk, be: false };
    for (let k = i + 1; k < M.length; k++) { const y = M[k];
      if (y.h >= tr.stop) { tr.status = 'closed'; tr.exit = Math.max(y.o, tr.stop); tr.exit_at = hm(y.t); tr.why = tr.be ? '保本' : '停損'; break; }
      if (!tr.be && en - y.l >= risk) { tr.be = true; tr.stop = en; tr.be_time = hm(y.t); } }
    if (tr.status === 'open' && nowMin >= 825) { tr.status = 'closed'; tr.exit = M.at(-1).c; tr.exit_at = hm(M.at(-1).t); tr.why = '收盤'; }
    if (tr.exit != null) tr.pnl = Math.round(en - tr.exit - COST); else tr.live = Math.round(en - price);
    return tr; }
  return { status: nowMin >= 825 ? 'none' : 'watch', vwap, above: M.at(-1).c >= M.at(-1).vw };
}

/** 夜盤：美股開盤後 30 分鐘轉強做多。nd＝夜盤開始那天，rel＝夜盤開盤後第幾分鐘（盤後傳 Infinity） */
export function evalN3(m, nd, rel, price) {
  const a = [];
  const lim = Math.min(rel, 840);
  for (let t = 900; t < 1440 && t - 900 < lim; t++) { const b = m[`${nd} ${hm(t)}`]; if (b) a.push({ t: t - 900, o: b[0], h: b[1], l: b[2], c: b[3], v: b[4] }); }
  for (let t = 0; t < 300 && t + 540 < lim; t++) { const b = m[`${addDays(nd, 1)} ${hm(t)}`]; if (b) a.push({ t: t + 540, o: b[0], h: b[1], l: b[2], c: b[3], v: b[4] }); }
  if (!a.length) return { status: 'wait' };
  let pv = 0, vv = 0;
  for (const x of a) { pv += ((x.h + x.l + x.c) / 3) * x.v; vv += x.v; x.vwap = vv ? pv / vv : x.c; }
  const i0 = a.findIndex((x) => x.t >= 390);
  if (i0 < 0) return { status: 'wait' };
  const o0 = a[i0].o, win = a.filter((x) => x.t >= 390 && x.t < 420);
  const low = Math.min(...win.map((x) => x.l));
  if (rel < 420) {
    const p = a.at(-1);
    return { status: 'window', open: o0, low, vwap: Math.round(p.vwap), above: p.c > o0 && p.c > p.vwap };
  }
  const i1 = a.findIndex((x) => x.t >= 420), p = a[(i1 < 0 ? a.length : i1) - 1];
  const base = { open: o0, low, vwap: Math.round(p.vwap), close_2159: p.c };
  if (!(p.c > o0 && p.c > p.vwap)) return { ...base, status: 'none' };
  const stop = low - 2;
  if (i1 < 0) { const risk = Math.round(price - stop); return { ...base, status: 'pending', entry: price, stop, risk, be_at: Math.round(price + risk) }; }
  const en = a[i1].o, risk = en - stop;
  if (risk <= 3) return { ...base, status: 'skip' };
  const tr = { ...base, status: 'open', entry_at: '22:00', entry: en, stop, risk: Math.round(risk), be_at: Math.round(en + risk), be: false };
  for (let k = i1; k < a.length; k++) {
    const x = a[k];
    if (x.l <= tr.stop) { tr.status = 'closed'; tr.exit = Math.min(x.o, tr.stop); tr.exit_at = hm((x.t + 900) % 1440); tr.why = tr.be ? '保本' : '停損'; break; }
    if (!tr.be && x.h - en >= risk) { tr.be = true; tr.stop = en; tr.be_time = hm((x.t + 900) % 1440); }
  }
  if (tr.status === 'open' && rel >= 840) {
    // 夜盤結束還持有：隔天（下一個交易日）08:45 開盤賣
    for (let k = 1; k <= 4; k++) { const b = m[`${addDays(nd, k)} 08:45`]; if (b) { tr.status = 'closed'; tr.exit = b[0]; tr.exit_at = `${addDays(nd, k).slice(5)} 08:45`; tr.why = '隔天開盤'; break; } }
    if (tr.status === 'open') tr.status = 'hold'; // 等隔天開盤
  }
  if (tr.exit != null) tr.pnl = Math.round(tr.exit - en - COST);
  else tr.live = Math.round(price - en);
  return tr;
}

export class VolMods {
  // 歷史紀錄的 risk（停損距離）從 2026-12-07 起記錄，網頁用來照使用者的本金設定算口數
  constructor(dataDir) { this.file = path.join(dataDir, 'vol-mods.json'); this.seedFile = path.join(dataDir, 'vwz-seed.json'); this.rec = []; this.vwzSeed = { trades: [] }; this.dirty = false; }
  async load() { try { this.rec = JSON.parse(await fs.readFile(this.file, 'utf8')); } catch {} try { this.vwzSeed = JSON.parse(await fs.readFile(this.seedFile, 'utf8')); } catch {} }
  /** 跌破VWAP 全部紙上紀錄（回測 seed＋上線後即時），依日期排序，逐筆標記當時「最近 5 筆合計 < 0」→ take */
  vwzList(today) {
    const live = this.rec.filter((x) => x.kind === 'vwz'), ds = new Set(live.map((x) => x.d));
    const all = [...(this.vwzSeed.trades || []).filter((x) => !ds.has(x.d)).map((x) => ({ ...x, source: 'bt' })), ...live.map((x) => ({ ...x, source: 'live' }))].filter((x) => x.d < today).sort((a, b) => a.d.localeCompare(b.d));
    all.forEach((x, i) => { if (i >= VWZ.n) { const sm = all.slice(i - VWZ.n, i).reduce((s, y) => s + y.pnl, 0); x.take = sm < 0; } });
    const last = all.slice(-VWZ.n), sum = last.reduce((s, y) => s + y.pnl, 0);
    return { all, last: last.map((x) => ({ d: x.d, pnl: x.pnl })), sum, take: last.length >= VWZ.n && sum < 0 };
  }
  async save() { if (!this.dirty) return; this.dirty = false; await fs.writeFile(this.file, JSON.stringify(this.rec)).catch(() => {}); }
  keep(kind, d, t) {
    if (!t || t.pnl == null) return;
    const key = `${kind} ${d}`;
    if (!this.rec.some((x) => x.key === key)) { this.rec.push({ key, kind, d, entry: t.entry, exit: t.exit, entry_at: t.entry_at, exit_at: t.exit_at, why: t.why, pnl: t.pnl, risk: t.risk, ...(t.take != null ? { take: t.take } : {}) }); this.dirty = true; }
  }
  /** tn：taipeiNow()；hist：predictor.hist */
  update(m, tn, price, hist) {
    const isWeekday = tn.dow >= 1 && tn.dow <= 5;
    // 日盤：今天（盤前顯示昨天以前的波動）
    const regD = volRegime(hist, tn.date);
    let day = null;
    if (isWeekday && tn.min >= 525 && m[`${tn.date} 08:45`]) day = { date: tn.date, ...evalOrb(m, tn.date, tn.min, price) };
    // 夜盤：找最近一個有 15:00 資料的夜盤
    let nd = null, rel = Infinity;
    if (tn.min >= 900) { nd = tn.date; rel = tn.min - 900; } else if (tn.min < 300) { nd = addDays(tn.date, -1); rel = tn.min + 540; }
    if (!nd || !m[`${nd} 15:00`]) { nd = null; rel = Infinity; for (let k = 0; k <= 4 && !nd; k++) { const d = addDays(tn.date, -k); if (m[`${d} 15:00`] && (k > 0 || tn.min >= 900)) nd = d; } }
    let night = null, regN = null;
    if (nd) {
      regN = volRegime(hist, addDays(nd, 1));
      night = { date: nd, ...evalN3(m, nd, rel, price) };
    }
    const on = (r) => Boolean(r && r.vol20 >= VOL_ON);
    if (day && on(regD)) this.keep('orb', day.date, day);
    // 跌破VWAP 虧後才做：照做的紙上紀錄全部存（算濾網用），take＝當天真的要做
    const VL = this.vwzList(tn.date);
    let vwz = null;
    if (isWeekday && tn.min >= 525 && m[`${tn.date} 08:45`]) vwz = { date: tn.date, take: VL.take, ...evalVwz(m, tn.date, tn.min, price) };
    if (vwz && on(regD)) this.keep('vwz', vwz.date, vwz);
    const vwzHist = VL.all.slice(-8).reverse().map(({ d, entry, exit, entry_at, exit_at, why, pnl, risk, take, source }) => ({ d, entry, exit, entry_at, exit_at, why, pnl, risk, take, source }));
    if (night && on(regN)) this.keep('n3', night.date, night);
    // 強反彈提示：當天 08:45 起到夜盤 23:59（只在高波動日）
    const rb = isWeekday && tn.min >= 525 && m[`${tn.date} 08:45`] && on(regD) ? { date: tn.date, ...evalRb(m, tn.date, tn.min, price) } : null;
    const list = [...this.rec].sort((a, b) => b.d.localeCompare(a.d) || a.kind.localeCompare(b.kind));
    return {
      vol_on: VOL_ON, cost: COST,
      day: { regime: regD, on: on(regD), ...(day ? { today: day } : {}), vwz: { take: VL.take, last: VL.last, sum: VL.sum, n: VWZ.n, stop: VWZ.stop, ...(vwz ? { today: vwz } : {}), hist: vwzHist, bt: this.vwzSeed.bt || null } },
      rb: { rule: RB, ...(rb ? { today: rb } : {}) },
      night: { regime: regN, on: on(regN), ...(night ? { cur: night, live: rel < 840 } : {}) },
      history: list.filter((x) => x.kind !== 'vwz').slice(0, 20), bt: BT,
    };
  }
}
