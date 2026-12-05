// 日盤大漲隔夜做多：日盤（08:45 開盤 → 13:44 收盤）漲 ≥1.5% → 13:44 收盤買進，下一個交易日 08:45 開盤賣出
//   沒有停損（隔夜跳空風險），建議固定 1 口；每筆扣 6 點
//   5 年回測（research/opt_trades.mjs、opt_portfolio.py，2022–2026-11）：32 筆、勝率 78%、PF 3.33、+7,755 點（換算成指數 40,700）
//   加進現有組合：5 年合計 131.2 萬 → 142.8 萬、最大回落 −19.7 萬 → −20.3 萬、Sharpe 1.97 → 2.09（每筆風險 15,000 元）
import fs from 'node:fs/promises';
import path from 'node:path';

export const OVN_TH = 1.5; // %
const COST = 6;
export const OVN_BT = { years: [['2022', 2, 50, 1.12, 25], ['2024', 6, 67, 0.76, -250], ['2025', 5, 100, null, 2038], ['2026', 19, 79, 3.85, 5942]], all: [32, 78, 3.33, 7755], worst: -907, avg: 242 };
const addDays = (d, n) => { const t = new Date(d + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };

/** 某個日盤（d）有沒有成立；m＝1 分 K map；nowMin 只在 d＝今天時用來判斷是否已收盤 */
export function evalOvn(m, d, isToday, nowMin, price) {
  const o = m[`${d} 08:45`]?.[0];
  if (!o) return null;
  const trig = Math.round(o * (1 + OVN_TH / 100));
  const closed = !isToday || nowMin >= 825;
  const last = m[`${d} 13:44`]?.[3];
  if (!closed) {
    const px = price, pct = (px / o - 1) * 100;
    return { date: d, status: nowMin >= 810 && pct >= OVN_TH ? 'pending' : 'watch', open: o, trigger: trig, price: px, pct: +pct.toFixed(2) };
  }
  if (!last) return null;
  const pct = (last / o - 1) * 100;
  if (pct < OVN_TH) return { date: d, status: 'none', open: o, trigger: trig, close: last, pct: +pct.toFixed(2) };
  // 成立：找下一個交易日 08:45
  for (let k = 1; k <= 5; k++) {
    const d2 = addDays(d, k), op = m[`${d2} 08:45`]?.[0];
    if (op) return { date: d, status: 'closed', open: o, trigger: trig, entry: last, pct: +pct.toFixed(2), exit_date: d2, exit: op, pnl: Math.round(op - last - COST) };
  }
  return { date: d, status: 'hold', open: o, trigger: trig, entry: last, pct: +pct.toFixed(2), price, live: Math.round(price - last) };
}

export class OvernightLong {
  constructor(dataDir) { this.file = path.join(dataDir, 'overnight-long.json'); this.rec = []; this.dirty = false; }
  async load() { try { this.rec = JSON.parse(await fs.readFile(this.file, 'utf8')); } catch {} }
  async save() { if (!this.dirty) return; this.dirty = false; await fs.writeFile(this.file, JSON.stringify(this.rec)).catch(() => {}); }
  /** tn：taipeiNow()；回傳目前要顯示的那一筆（今天日盤，或還沒賣出的前一個日盤）＋紀錄 */
  update(m, tn, price) {
    const isWeekday = tn.dow >= 1 && tn.dow <= 5;
    const today = isWeekday && tn.min >= 525 && m[`${tn.date} 08:45`] ? tn.date : null;
    // 最近幾個已收盤日盤：成立且已出場的寫入紀錄；還在持有的優先顯示
    let hold = null, sold = null, lastR = null;
    for (let k = today ? 1 : 0; k <= 6; k++) {
      const d = addDays(tn.date, -k); if (!m[`${d} 08:45`]) continue;
      const r = evalOvn(m, d, false, 0, price); if (!r) continue;
      if (r.status === 'closed' && !this.rec.some((x) => x.d === d)) { this.rec.push({ d, entry: r.entry, exit: r.exit, exit_date: r.exit_date, pct: r.pct, pnl: r.pnl }); this.dirty = true; }
      if (!lastR) lastR = r;
      if (r.status === 'hold' && !hold) hold = r;
      if (r.status === 'closed' && r.exit_date === tn.date && !sold) sold = r; // 今天早上剛賣出
    }
    const todayR = today ? evalOvn(m, today, true, tn.min, price) : null;
    // 顯示優先順序：還在持有 → 今天日盤（觀察中／收盤前買／收盤後持有）→ 今天早上剛賣出 → 今天沒成立
    const cur = hold || (todayR && todayR.status !== 'none' ? todayR : null) || sold || todayR || lastR;
    const list = [...this.rec].sort((a, b) => b.d.localeCompare(a.d));
    return { th: OVN_TH, cost: COST, cur, history: list.slice(0, 12), bt: OVN_BT };
  }
}
