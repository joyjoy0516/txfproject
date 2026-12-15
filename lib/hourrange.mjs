// 接下來一小時預測：每盤開盤後每滿 60 分鐘，預測接下來 60 分鐘的最高價、最低價、最高到最低的點數
//   模型：對數線性迴歸，往上最多走幾 %、往下最多走幾 %、幅度各一組（research/hourly_hilo.py 訓練，資料 2021-11～2026-11-27，20428 筆）
//   校正：最近 200 次已結束的預測，取「實際÷預測」的中位數修正偏差；同時算出最近的誤差（點）給使用者參考
//   不預測漲跌（下一小時漲跌猜對約 51%，沒有參考性），所以不預測收盤價
import { classify } from './market.mjs';

const BS = {"y_up": {"c": -0.916129, "rng60": 0.305766, "rr17": 0.486211, "rr85": -0.052245, "rr_k": 0.277644, "vol20": -0.152143, "aret15": 0.289314, "aret60": -0.036639, "avwap": -0.027067, "vratio": 0.001073, "d2": -0.092923, "d3": -0.165767, "d4": -0.079195, "n1": -0.235285, "n2": -0.310758, "n3": -0.293603, "n4": -0.292134, "n5": -0.185674, "n6": 0.048288, "n7": 0.008314, "n8": -0.156094, "n9": -0.2016, "n10": -0.228416, "n11": -0.214954, "n12": -0.154542, "n13": -0.472511}, "y_dn": {"c": -0.990427, "rng60": 0.403284, "rr17": 0.391403, "rr85": -0.052261, "rr_k": 0.248485, "vol20": -0.085567, "aret15": 0.320879, "aret60": -0.189052, "avwap": 0.076857, "vratio": -0.068568, "d2": -0.148043, "d3": -0.162443, "d4": -0.047971, "n1": -0.256538, "n2": -0.277834, "n3": -0.330676, "n4": -0.236159, "n5": -0.084933, "n6": 0.17228, "n7": 0.12789, "n8": -0.092269, "n9": -0.166079, "n10": -0.184199, "n11": -0.261258, "n12": -0.20171, "n13": -0.450626}, "y_rng": {"c": 0.136269, "rng60": 0.358242, "rr17": 0.483091, "rr85": -0.054075, "rr_k": 0.261028, "vol20": -0.089631, "aret15": 0.296064, "aret60": -0.144295, "avwap": 0.023055, "vratio": -0.023064, "d2": -0.108399, "d3": -0.169996, "d4": -0.061083, "n1": -0.252045, "n2": -0.312333, "n3": -0.352551, "n4": -0.283551, "n5": -0.148435, "n6": 0.11083, "n7": 0.070014, "n8": -0.125999, "n9": -0.205674, "n10": -0.221166, "n11": -0.23473, "n12": -0.200569, "n13": -0.484925}};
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
  for (const k of Object.keys(BS.y_rng)) if (/^[dn]\d+$/.test(k)) x[k] = k === ctx.slot ? 1 : 0;
  const ev = (B) => { let z = 0; for (const [k, b] of Object.entries(B)) z += b * (x[k] ?? 0); return Math.exp(z); };
  return { pct: ev(BS.y_rng), up: ev(BS.y_up), dn: ev(BS.y_dn), price: p };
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
      const row = { sdate: s.sdate, kind: s.kind, from: lab(start, i), to: lab(start, Math.min(i + 59, total - 1)), pred: f.pct, pup: f.up, pdn: f.dn, price: f.price };
      if (fin) { row.y = blockRange(s.a, i, n); Object.assign(row, blockHL(s.a, i, n)); done.push({ y: row.y }); (bySlot[slot] ||= []).push(row.y); rows.push(row); }
      else if (isLast && live) { // 剛好整點（這小時還沒有 1 分 K）：先用最後價，避免讀到 a[n]（2026-12-16 修）
        if (i < n) { row.sofar = blockRange(s.a, i, n); Object.assign(row, blockHL(s.a, i, n)); } else { const p = s.a[n - 1][3]; row.sofar = 0; row.hi = p; row.lo = p; }
        row.mins = n - i; current = row; }
    }
  });
  if (debug) return rows;
  const recent = rows.slice(-N_CAL);
  if (recent.length < 50) return null;
  const med = (a) => q(a, 0.5);
  const kR = med(recent.map((r) => r.y / r.pred)), kU = med(recent.map((r) => Math.max(r.hi - r.price, 0.5) / (r.pup / 100 * r.price))), kD = med(recent.map((r) => Math.max(r.price - r.lo, 0.5) / (r.pdn / 100 * r.price)));
  const est = (r) => { const up = Math.round(r.pup / 100 * r.price * kU), dn = Math.round(r.pdn / 100 * r.price * kD);
    return { hi: Math.round(r.price + up), lo: Math.round(r.price - dn), up, dn, rng: Math.round(r.pred / 100 * r.price * kR) }; };
  const view = (r) => { const e = est(r); return { sdate: r.sdate, kind: r.kind, from: r.from, to: r.to, price: r.price, ...e,
    act_hi: r.hi ?? null, act_lo: r.lo ?? null, act_rng: r.y != null ? Math.round(r.y / 100 * r.price) : null,
    sofar: r.sofar != null ? Math.round(r.sofar / 100 * r.price) : null, mins: r.mins ?? null }; };
  // 最近 200 次的誤差（點）：同一批資料算校正，數字會略為樂觀
  const errs = recent.map((r) => { const e = est(r); return { h: Math.abs(e.hi - r.hi), l: Math.abs(e.lo - r.lo), g: Math.abs(e.rng - r.y / 100 * r.price) }; });
  const errStat = (k) => ({ med: Math.round(med(errs.map((x) => x[k]))), w100: Math.round(errs.filter((x) => x[k] <= 100).length / errs.length * 100) });
  const typical = med(recent.map((r) => r.y));
  return {
    current: current ? { ...view(current), vs_typical: Math.round(current.pred * kR / typical * 100) / 100 } : null,
    history: rows.slice(-8).reverse().map(view),
    err: { n: recent.length, hi: errStat('h'), lo: errStat('l'), rng: errStat('g') },
    backtest: { from: '2023-01', to: '2026-11', n: 15854, nov_hi: 86, nov_lo: 101, nov_rng: 108, nov_day_hi: 103, nov_day_lo: 149, dir_acc: 51 },
  };
}
const avg = (a) => a.reduce((s, x) => s + x, 0) / a.length;
function blockHL(a, i, n) { let h = -Infinity, l = Infinity; for (let j = i; j < Math.min(n, i + 60); j++) { h = Math.max(h, a[j][1]); l = Math.min(l, a[j][2]); } return { hi: h, lo: l }; }
function blockRange(a, i, n) { let h = -Infinity, l = Infinity; for (let j = i; j < Math.min(n, i + 60); j++) { h = Math.max(h, a[j][1]); l = Math.min(l, a[j][2]); } return (h - l) / a[i][0] * 100; }
