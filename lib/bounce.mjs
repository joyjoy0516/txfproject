// 跳空日反彈 200 點做多（2026-12-16 由觀察改實單，最多 10 口）——用 1 分 K 收盤判斷，規則與 research/bounce_tp_1m.py（NL 200、停損 50、停利 100、只做跳空開低日）相同
//   條件：跳空開低日（開盤比夜盤收盤低 0.2% 以上），當天已比開盤跌 ≥1%，1 分 K 收盤離當天最低 ≥200 點（由下往上穿過才算）→ 下一分鐘開盤假設做多
//   停損＝進場價 −50（若最近 31 分鐘低點 −2 比較近就用它；至少 20 點）；停利＝進場價 +100；同一分鐘兩者都碰到算停損；13:44 出清
//   出場後要先回到「離最低 <200 點」才會再算下一次；每天最多 3 次
//   回測（2026，每筆扣 6 點）：53 筆、勝率 51%、+1,082 點；但 734 點來自 11 月，每筆多滑 20 點就歸零 → 口數上限 10（停損只有 50 點，照 2 萬風險會到 35 口，滑價放大太多）
export const BW = { up: 200, drop: 1, stop: 50, tp: 100, max: 3, cap: 10, cost: 6 };
const DAY0 = 8 * 60 + 45, DAY_END = 13 * 60 + 45;
const pad = (n) => String(n).padStart(2, '0');
const hm = (m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;

/** m：1 分 K（key "YYYY-MM-DD HH:MM" → [o,h,l,c,v]）；nowMin：台北時間分鐘數；gap：gapSignal.update() 的結果 */
export function evalBounce(m, d, nowMin, price, gap) {
  const hist = bounceHist(m, d, gap);
  const r = bounceDay(m, d, nowMin, price, gap && gap.date === d && gap.today);
  return r ? { ...r, hist } : hist.length ? { date: d, rule: BW, hist } : null;
}

/** 紀錄：記憶體裡有 1 分 K 的過去跳空開低日（約近 30 個交易日），用同一套規則重算到 13:44 */
function bounceHist(m, d, gap) {
  const out = [];
  for (const g of (gap && gap.history) || []) {
    if (g.d >= d || !g.signal || g.open == null || !m[`${g.d} 08:45`]) continue;
    const r = bounceDay(m, g.d, DAY_END, null, { open: g.open, signal: true });
    for (const t of (r && r.trades) || []) if (t.res) out.push({ d: g.d, ...t, pnl: t.pts - BW.cost });
  }
  return out.sort((a, b) => (b.d + b.entry_at).localeCompare(a.d + a.entry_at));
}

function bounceDay(m, d, nowMin, price, T) {
  if (!T || T.open == null) return null;
  const out = { date: d, gap_day: !!T.signal, open: T.open, rule: BW, trades: [] };
  if (!T.signal) return out;
  // 只用已收盤的 1 分 K（t < nowMin）
  const a = [];
  for (let t = DAY0; t < Math.min(nowMin, DAY_END); t++) { const b = m[`${d} ${hm(t)}`]; if (b) a.push({ t, o: b[0], h: b[1], l: b[2], c: b[3] }); }
  if (!a.length) return out;
  let lo = Infinity, armed = true, nt = 0, pos = null;
  const lows = [];
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    lo = Math.min(lo, x.l); lows.push(lo);
    if (pos) { // 持有中：逐分鐘看停損／停利
      if (x.l <= pos.stop) { pos.exit = Math.min(x.o, pos.stop); pos.exit_at = hm(x.t); pos.res = 'stop'; }
      else if (x.h >= pos.tp) { pos.exit = Math.max(x.o, pos.tp); pos.exit_at = hm(x.t); pos.res = 'tp'; }
      if (pos.res) { pos.pts = pos.exit - pos.entry; pos = null; armed = false; }
      continue;
    }
    const up = x.c - lo >= BW.up, deep = (T.open - lo) / T.open * 100 >= BW.drop;
    const sig = armed && up && deep && nt < BW.max && i >= 5;
    armed = !up || (armed && !sig);
    if (!sig || x.t >= DAY_END - 2) continue;
    const nx = a[i + 1], recent = Math.min(...a.slice(Math.max(0, i - 30), i + 1).map((y) => y.l)) - 2;
    const tr = { signal_at: hm(x.t + 1), low: lo, close: x.c };
    if (!nx) { tr.entry = price; tr.pending = true; } else { tr.entry = nx.o; tr.entry_at = hm(nx.t); }
    let st = Math.max(tr.entry - BW.stop, recent); if (tr.entry - st < 20) st = tr.entry - 20;
    tr.stop = Math.round(st); tr.tp = tr.entry + BW.tp; nt++;
    out.trades.push(tr);
    if (tr.pending) break;
    pos = tr;
  }
  if (pos && !pos.res) {
    if (nowMin >= DAY_END) { const z = a.at(-1); pos.exit = z.c; pos.exit_at = hm(z.t); pos.res = 'close'; pos.pts = pos.exit - pos.entry; }
    else pos.live = price - pos.entry;
  }
  out.low = lo; out.drop = Math.round((T.open - lo) / T.open * 10000) / 100;
  return out;
}
