// 日盤大漲隔夜做多（現行 B 版，見下方 2026-12-07 註解）：日盤（08:45 開盤 → 13:44 收盤）漲 ≥1% → 13:44 收盤買進，下一個交易日 08:45 開盤賣出
//   停損＝13:44 收盤價 −1%（夜盤碰到就出場）；每筆最多虧 2 萬算口數（最多 15 口）；每筆扣 6 點
//   2026-12-10 檢討（research/dayvol_review_2026.mjs）：沒有比現行好的改法；停損 1% 不要再收緊（0.75% 樣本外大虧）
//   ── 以下是舊 A 版（漲 ≥1.5%、無停損、固定 1 口）的研究紀錄 ──
//   5 年回測（research/opt_trades.mjs、opt_portfolio.py，2022–2026-11）：32 筆、勝率 78%、PF 3.33、+7,755 點（換算成指數 40,700）
//   加進現有組合：5 年合計 131.2 萬 → 142.8 萬、最大回落 −19.7 萬 → −20.3 萬、Sharpe 1.97 → 2.09（每筆風險 15,000 元）
import fs from 'node:fs/promises';
import path from 'node:path';

// 2026-12-07 改成 B 版（research/ovn_variants_2026.mjs，只測 2026）：門檻 1.5% → 1%、加停損 1%（13:44 收盤價 −1%，夜盤碰到就出場，
//   隔天開盤跳空穿過用開盤價）、口數改成每筆最多虧 2 萬（網頁照使用者本金算，最多 15 口）
//   2026 回測：42 筆、勝率 60%、PF 2.54、+9,027 點（1 口）；2 萬風險口數 +42.0 萬、近 2 月 +11.4 萬、最差一筆 −1.99 萬
//   （舊版 1.5%、無停損、固定 2 口：21 筆 +15.3 萬）
export const OVN_TH = 1; // %
export const OVN_STOP = 1; // %
const COST = 6;
export const OVN_BT = { years: [['2026', 42, 60, 2.54, 9027]], all: [42, 60, 2.54, 9027], worst: -19860, avg: 215, tw: 419850, r2: 114180 };
const pad = (n) => String(n).padStart(2, '0'), hm = (t) => `${pad(Math.floor(t / 60))}:${pad(t % 60)}`;
const LAUNCH_B = '2026-12-07'; // B 版上線日：之前的日子照舊版紀錄，不回頭補記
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
  // 成立：13:44 收盤買，停損 −1%；夜盤碰到停損就出場，否則隔天 08:45 開盤賣（開盤跳空穿過停損也用開盤價）
  const stop = Math.round(last * (1 - OVN_STOP / 100)), base = { date: d, open: o, trigger: trig, entry: last, pct: +pct.toFixed(2), stop, risk: last - stop };
  for (let t = 900; t < 1740; t++) { const k = t < 1440 ? `${d} ${hm(t)}` : `${addDays(d, 1)} ${hm(t - 1440)}`, b = m[k]; if (!b) continue;
    if (b[2] <= stop) { const ex = Math.min(b[0], stop); return { ...base, status: 'closed', stopped: true, exit_date: k.slice(0, 10), exit_at: k.slice(11), exit: ex, pnl: Math.round(ex - last - COST) }; } }
  for (let k = 1; k <= 12; k++) { // 春節等長假最多 12 天
    const d2 = addDays(d, k), op = m[`${d2} 08:45`]?.[0];
    if (op) return { ...base, status: 'closed', exit_date: d2, exit_at: '08:45', exit: op, pnl: Math.round(op - last - COST) };
  }
  return { ...base, status: 'hold', price, live: Math.round(price - last) };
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
      if (r.status === 'closed' && d >= LAUNCH_B && !this.rec.some((x) => x.d === d)) { this.rec.push({ d, entry: r.entry, exit: r.exit, exit_date: r.exit_date, exit_at: r.exit_at, stopped: r.stopped || false, pct: r.pct, pnl: r.pnl, risk: r.risk }); this.dirty = true; }
      if (!lastR) lastR = r;
      if (r.status === 'hold' && !hold) hold = r;
      if (r.status === 'closed' && r.exit_date === tn.date && !sold) sold = r; // 今天早上剛賣出
    }
    const todayR = today ? evalOvn(m, today, true, tn.min, price) : null;
    // 顯示優先順序：還在持有 → 今天日盤（觀察中／收盤前買／收盤後持有）→ 今天早上剛賣出 → 今天沒成立
    const cur = hold || (todayR && todayR.status !== 'none' ? todayR : null) || sold || todayR || lastR;
    const list = [...this.rec].sort((a, b) => b.d.localeCompare(a.d));
    return { th: OVN_TH, stop_pct: OVN_STOP, cost: COST, cur, history: list.slice(0, 12), bt: OVN_BT };
  }
}
