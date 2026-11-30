// 接下來一小時預計波動（最高到最低）：每盤開盤後每滿 60 分鐘預測一次接下來 60 分鐘
//   模型：對數線性迴歸（research/hourly_linear.py 訓練，資料 2021-11～2026-11-27，20428 筆）
//   校正：用最近 200 次已結束的預測，取「實際÷預測」的中位數修正偏差，第 10／90 百分位當八成區間
//   往前滾動驗證（2023～2026-11）：八成區間實際命中約 79%；只預測幅度，不預測漲跌（方向猜對約 51%，沒有參考性）
import { classify } from './market.mjs';

const B = {"c": 0.136269, "rng60": 0.358242, "rr17": 0.483091, "rr85": -0.054075, "rr_k": 0.261028, "vol20": -0.089631, "aret15": 0.296064, "aret60": -0.144295, "avwap": 0.023055, "vratio": -0.023064, "d2": -0.108399, "d3": -0.169996, "d4": -0.061083, "n1": -0.252045, "n2": -0.312333, "n3": -0.352551, "n4": -0.283551, "n5": -0.148435, "n6": 0.11083, "n7": 0.070014, "n8": -0.125999, "n9": -0.205674, "n10": -0.221166, "n11": -0.23473, "n12": -0.200569, "n13": -0.484925};
const N_CAL = 200, DAY_LEN = 300, NIGHT_LEN = 840;
const pad = (n) => String(n).padStart(2, '0');
const lab = (start, i) => { const t = (start + i) % 1440; return `${pad(Math.floor(t / 60))}:${pad(t % 60)}`; };
const L = (x) => Math.log(Math.max(x, 0.01));
const q = (a, p) => { const s = [...a].sort((x, y) => x - y), i = (s.length - 1) * p, lo = Math.floor(i); return s[lo] + (s[Math.min(lo + 1, s.length - 1)] - s[lo]) * (i - lo); };

function features(a, i, vol20, ctx) {
  const c = (j) => a[j][3], o = a[i]?.[0] ?? a[i - 1][3], p = o;
  let h60 = -Infinity, l60 = Infinity; for (let j = i - 60; j < i; j++) { h60 = Math.max(h60, a[j][1]); l60 = Math.min(l60, a[j][2]); }
  let pv = 0, vv = 0, vs = 0, v60 = 0; for (let j = 0; j < i; j++) { const tp = (a[j][1] + a[j][2] + a[j][3]) / 3; pv += tp * a[j][4]; vv += a[j][4]; vs += a[j][4]; if (j >= i - 60) v60 += a[j][4]; }
  const vw = vv ? pv / vv : c(i - 1);
  const x = { c: 1, rng60: L((h60 - l60) / p * 100), rr17: L(ctx.rr17), rr85: L(ctx.rr85), rr_k: L(ctx.rr_k), vol20: L(vol20),
    aret15: Math.abs((c(i - 1) / c(i - 16) - 1) * 100), aret60: Math.abs((c(i - 1) / c(i > 60 ? i - 61 : 0) - 1) * 100),
    avwap: Math.abs((c(i - 1) / vw - 1) * 100), vratio: L((v60 / 60) / Math.max(vs / i, 1)) };
  for (const k of Object.keys(B)) if (/^[dn]\d+$/.test(k)) x[k] = k === ctx.slot ? 1 : 0;
  let z = 0; for (const [k, b] of Object.entries(B)) z += b * (x[k] ?? 0);
  return { pct: Math.exp(z), price: p };
}

/** m：近月 1 分 K；days：日盤 [{d,o,h,l,c}]（算近 20 日振幅）；live：目前是否在盤中 */
export function hourRange(m, days, live, debug = false) {
  // 依時間切成一盤一盤
  const S = []; let cur = null;
  for (const k of Object.keys(m).sort()) {
    const date = k.slice(0, 10), min = +k.slice(11, 13) * 60 + +k.slice(14, 16), cl = classify(date, min, 1);
    if (!cl) continue;
    const key = cl.session + cl.sdate;
    if (!cur || cur.key !== key) { cur = { key, kind: cl.session, sdate: cl.sdate, a: [] }; S.push(cur); }
    cur.a.push(m[k]);
  }
  const dsorted = [...days].sort((x, y) => x.d.localeCompare(y.d));
  const vol20Of = (d) => { const p = dsorted.filter((x) => x.d < d).slice(-20); return p.length >= 10 ? p.reduce((s, x) => s + (x.h - x.l) / x.o * 100, 0) / p.length : null; };
  const done = [], bySlot = {}, rows = [];
  let current = null;
  S.forEach((s, si) => {
    const total = s.kind === 'day' ? DAY_LEN : NIGHT_LEN, start = s.kind === 'day' ? 525 : 900;
    const isLast = si === S.length - 1, complete = !(isLast && live);
    const vol20 = vol20Of(s.sdate); if (vol20 == null) return;
    const n = s.a.length;
    if (complete && n < total * 0.95) return; // 資料不完整（分鐘不連續）的盤不用
    for (let i = 60; i < total - 30 && i <= n; i += 60) {
      const k = i / 60, slot = (s.kind === 'day' ? 'd' : 'n') + k, ys = done.map((x) => x.y);
      const prevSlot = bySlot[slot] || [];
      if (ys.length < 17 || prevSlot.length < 3) { if (i + 60 <= n || (complete && n - i >= 30)) { const y = blockRange(s.a, i, n); done.push({ y }); (bySlot[slot] ||= []).push(y); } continue; }
      const ctx = { rr17: avg(ys.slice(-17)), rr85: avg(ys.slice(-85)), rr_k: avg(prevSlot.slice(-10)), slot };
      const f = features(s.a, i, vol20, ctx);
      const fin = i + 60 <= n || (complete && n - i >= 30);
      const row = { sdate: s.sdate, kind: s.kind, from: lab(start, i), to: lab(start, Math.min(i + 59, total - 1)), pred: f.pct, price: f.price };
      if (fin) { row.y = blockRange(s.a, i, n); done.push({ y: row.y }); (bySlot[slot] ||= []).push(row.y); rows.push(row); }
      else if (isLast && live) { row.sofar = blockRange(s.a, i, n); row.mins = n - i; current = row; }
    }
  });
  if (debug) return rows;
  const cal = rows.slice(-N_CAL).map((r) => r.y / r.pred);
  if (cal.length < 50) return null;
  const md = q(cal, 0.5), lo = q(cal, 0.1), hi = q(cal, 0.9);
  const band = (r) => ({ mid: r.pred * md, lo: r.pred * lo, hi: r.pred * hi });
  const pts = (pct, price) => Math.round(pct / 100 * price);
  const recent = rows.slice(-N_CAL);
  const hit = recent.filter((r) => { const b = band(r); return r.y >= b.lo && r.y <= b.hi; }).length; // 只是參考：區間用同一批算，會略偏高
  const view = (r) => { const b = band(r); return { sdate: r.sdate, kind: r.kind, from: r.from, to: r.to, mid: pts(b.mid, r.price), lo: pts(b.lo, r.price), hi: pts(b.hi, r.price),
    actual: r.y != null ? pts(r.y, r.price) : null, sofar: r.sofar != null ? pts(r.sofar, r.price) : null, mins: r.mins ?? null }; };
  const typical = q(recent.map((r) => r.y), 0.5);
  return {
    current: current ? { ...view(current), vs_typical: Math.round(current.pred * md / typical * 100) / 100 } : null,
    history: rows.slice(-8).reverse().map(view),
    calib: { n: cal.length, ratio: Math.round(md * 100) / 100, recent_hit: Math.round(hit / recent.length * 100) },
    backtest: { from: '2023-01', to: '2026-11', n: 15700, hit80: 79, hit80_nov: 78, err30: 57, dir_acc: 51 },
  };
}
const avg = (a) => a.reduce((s, x) => s + x, 0) / a.length;
function blockRange(a, i, n) { let h = -Infinity, l = Infinity; for (let j = i; j < Math.min(n, i + 60); j++) { h = Math.max(h, a[j][1]); l = Math.min(l, a[j][2]); } return (h - l) / a[i][0] * 100; }
