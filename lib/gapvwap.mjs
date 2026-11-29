// 跳空日・反彈失敗做空：R1 成立（早盤開盤比夜盤收盤低 0.2% 以上）的日子，
//   價格連續 6 根 5 分 K 收在當盤 VWAP 之上（反彈）後，5 分 K 收盤跌回 VWAP 之下 → 下一分鐘開盤做空
//   停損＝這 7 根 5 分 K 的最高點；不設目標，13:44 收盤前出清；同時只持有一筆、每天最多 3 筆
// 3 年回測（2024～2026-11，扣每筆 4 點）：79 筆、勝率 57%、平均每筆 +78 點、最大回落 840 點；
//   每年都賺（每筆 2024 +26、2025 +119、2026 +114）；反彈根數換 3～10、R1 門檻換 0.05%～0.3% 也都三年都賺。
// 訊號完全由當天 1 分 K 推算，每次重算結果一樣；已結束的交易存到 data/gap-vwap.json
import fs from 'node:fs/promises';
import path from 'node:path';

export const N_ABOVE = 6;
// 波動環境：近 20 個日盤的平均振幅（最高−最低）÷開盤。5 年資料三等分的門檻
// 5 年回測：低波動（≤0.99%）42 筆、勝率 38%、平均每筆 −1 點；中波動 +35；高波動（≥1.21%）60 筆、勝率 58%、+90 點
export const VOL_LO = 0.99, VOL_HI = 1.21;
export function volRegime(hist, today) {
  const past = (hist || []).filter((x) => x.d < today && x.day && x.day.o).slice(-20);
  if (past.length < 10) return null;
  const v = past.reduce((s, x) => s + (x.day.h - x.day.l) / x.day.o * 100, 0) / past.length;
  const level = v >= VOL_HI ? 'high' : v <= VOL_LO ? 'low' : 'mid';
  return { vol20: Math.round(v * 100) / 100, level, ok: level !== 'low', lo: VOL_LO, hi: VOL_HI };
}
const MAX_TRADES = 3;
const COST = 4;
const DAY0 = 8 * 60 + 45, DAY_END = 13 * 60 + 45;
const pad = (n) => String(n).padStart(2, '0');
const hm = (m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;

/** 依當天日盤 1 分 K 推算訊號與交易（只用已收盤的 5 分 K） */
export function evalDay(m, today, nowMin, price) {
  const mins = [];
  for (let t = DAY0; t < DAY_END; t++) { const b = m[`${today} ${hm(t)}`]; if (b) mins.push({ t, o: b[0], h: b[1], l: b[2], c: b[3], v: b[4] }); }
  if (!mins.length) return null;
  // 每分鐘的累積 VWAP
  let pv = 0, vv = 0;
  for (const x of mins) { pv += ((x.h + x.l + x.c) / 3) * x.v; vv += x.v; x.vwap = vv ? pv / vv : x.c; }
  // 5 分 K（只取已收盤的：整段 5 分鐘都過完）
  const bars = [];
  for (let s = DAY0; s + 5 <= DAY_END; s += 5) {
    if (s + 5 > nowMin) break;
    const g = mins.filter((x) => x.t >= s && x.t < s + 5);
    if (!g.length) continue;
    bars.push({ s, e: s + 5, o: g[0].o, h: Math.max(...g.map((x) => x.h)), l: Math.min(...g.map((x) => x.l)), c: g.at(-1).c, vwap: g.at(-1).vwap });
  }
  const trades = [];
  let busyUntil = -1;
  for (let j = 6; j < bars.length; j++) { // 開盤 30 分鐘後才開始
    if (trades.length >= MAX_TRADES) break;
    const b = bars[j];
    if (b.e <= busyUntil) continue;
    if (b.e >= DAY_END) continue; // 最後一根 5 分 K 收盤時已經收盤，沒有下一分鐘可進場
    if (j < N_ABOVE + 1) continue;
    const prev = bars.slice(j - N_ABOVE, j);
    if (!(prev.every((x) => x.c > x.vwap) && b.c < b.vwap)) continue;
    const stop = Math.max(...bars.slice(j - N_ABOVE, j + 1).map((x) => x.h));
    const em = mins.find((x) => x.t >= b.e);
    const tr = { signal_at: hm(b.e), stop, vwap: Math.round(b.vwap), status: 'pending' };
    if (!em) { tr.entry = price; tr.risk = Math.round(stop - price); trades.push(tr); busyUntil = Infinity; break; } // 下一分鐘還沒出來：用現價暫估
    tr.entry = em.o; tr.entry_at = hm(em.t); tr.risk = Math.round(stop - em.o);
    if (tr.risk <= 2) continue;
    tr.status = 'open';
    for (const x of mins.filter((y) => y.t >= em.t)) {
      if (x.h >= stop) { tr.status = 'stopped'; tr.exit = stop; tr.exit_at = hm(x.t); break; }
    }
    const ended = nowMin >= DAY_END;
    if (tr.status === 'open' && ended) { tr.status = 'closed'; tr.exit = mins.at(-1).c; tr.exit_at = hm(mins.at(-1).t); }
    if (tr.exit != null) tr.pnl = Math.round(tr.entry - tr.exit - COST);
    else tr.live = Math.round(tr.entry - price);
    trades.push(tr);
    busyUntil = tr.exit_at ? +tr.exit_at.slice(0, 2) * 60 + +tr.exit_at.slice(3) : Infinity;
  }
  // 目前反彈進度：最近連續幾根 5 分 K 收在 VWAP 之上
  let above = 0;
  for (let k = bars.length - 1; k >= 0 && bars[k].c > bars[k].vwap; k--) above++;
  const last = mins.at(-1);
  // 預計點位（沒有持倉時）：跌破 VWAP 進場，停損放在反彈高點（最近 N_ABOVE 根 5 分 K＋正在形成那根的最高點）
  const busy = trades.some((t) => t.status === 'open' || t.status === 'pending');
  let plan = null;
  if (!busy && trades.length < MAX_TRADES && nowMin < DAY_END) {
    const recent = bars.slice(-N_ABOVE);
    const forming = mins.filter((x) => x.t >= (bars.at(-1)?.e ?? DAY0));
    const hi = Math.max(...recent.map((x) => x.h), ...forming.map((x) => x.h), -Infinity);
    const entry = Math.round(last.vwap);
    if (Number.isFinite(hi) && hi > entry) plan = { entry, stop: hi, risk: Math.round(hi - entry) };
  }
  const chart = bars.map((b) => ({ s: hm(b.s), o: b.o, h: b.h, l: b.l, c: b.c, vwap: Math.round(b.vwap) }));
  return { vwap: Math.round(last.vwap), above, need: N_ABOVE, bars: bars.length, trades, price, plan, chart };
}

export class GapVwap {
  constructor(dataDir) { this.file = path.join(dataDir, 'gap-vwap.json'); this.rec = []; this.dirty = false; }
  async load() { try { this.rec = JSON.parse(await fs.readFile(this.file, 'utf8')); } catch {} }
  async save() { if (!this.dirty) return; this.dirty = false; await fs.writeFile(this.file, JSON.stringify(this.rec)).catch(() => {}); }

  /** gap：GapSignal.update() 的結果 */
  update(m, today, nowMin, price, gap, hist) {
    const regime = volRegime(hist, today);
    const r1 = gap && gap.today && gap.date === today ? gap.today.signal : null; // null＝還沒開盤
    let day = null;
    if (r1) {
      day = evalDay(m, today, nowMin, price);
      // 已結束的交易寫入紀錄（同一天同一個進場時間只記一次）
      for (const t of day?.trades || []) {
        if (t.pnl == null) continue;
        const key = `${today} ${t.entry_at}`;
        if (!this.rec.some((x) => x.key === key)) { this.rec.push({ key, d: today, ...t, source: 'live' }); this.dirty = true; }
      }
    }
    const list = [...this.rec].sort((a, b) => b.key.localeCompare(a.key));
    const live = list.filter((x) => x.source === 'live');
    return {
      r1, date: today, day, cost: COST, n_above: N_ABOVE, regime,
      history: list.slice(0, 12),
      live_stats: { n: live.length, win: live.filter((x) => x.pnl > 0).length, sum: live.reduce((s, x) => s + x.pnl, 0) },
      backtest: { from: '2021-12', to: '2026-11', n: 136, win_pct: 51, avg: 48, mdd: 840, by_year: { 2022: 10.5, 2023: 4.2, 2024: 26, 2025: 119, 2026: 114 },
        by_regime: { low: { n: 42, win: 38, avg: -1 }, mid: { n: 34, win: 56, avg: 35 }, high: { n: 60, win: 58, avg: 90 } }, filtered: { n: 94, win: 57, avg: 70 } },
    };
  }
}
