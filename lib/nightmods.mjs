// 夜盤兩個新策略（2026-12-07 上線；研究：research/night_search_2026.mjs、final_2026.mjs，只測 2026）
//   季線多（nl，取代美股開盤後轉強做多）：當天日盤收盤在季線（日 K MA60）之上；22:00 前一分鐘（21:59 收盤）價格同時高於夜盤 VWAP 和日盤收盤
//     → 22:00 開盤做多；停損＝進場價 −1.5%；浮盈 1 倍停損距離後移保本；沒被停損就抱到隔天 08:45 開盤賣（開盤跳空穿過停損也用開盤價）
//     2026 回測：84 筆、勝率 61%、PF 1.76、+7,086 點（1 口）；每筆 2 萬風險最多 5 口：+23.4 萬、單晚最大虧 −1.97 萬
//   23:00 偏弱空（ns）：22:59 收盤價格同時低於夜盤 VWAP 和日盤收盤 → 23:00 開盤做空；停損＝進場價 +1%；浮盈 1R 移保本；04:59 夜盤收盤出場
//     2026 回測：74 筆、勝率 47%、PF 2.70、+7,397 點（1 口）；每筆 2 萬風險最多 5 口：+30.4 萬、近 2 月 +13.7 萬、單晚最大虧 −1.97 萬
//   每晚各最多 1 筆；每筆扣 6 點；只用已收盤的 1 分 K；已出場的單寫進 data/night-mods.json（含 risk，網頁照使用者本金算口數）
import fs from 'node:fs/promises';
import path from 'node:path';

const COST = 6, NL_STOP = 1.5, NS_STOP = 1.0, MA_N = 60;
export const NM_BT = {
  nl: { n: 84, win: 61, pf: 1.76, pts: 7086, tw: 234000, worst: -19740, from: '2026-01', to: '2026-12' },
  ns: { n: 74, win: 47, pf: 2.70, pts: 7397, tw: 304070, worst: -19650, r2: 137260, from: '2026-01', to: '2026-12' },
};
const pad = (n) => String(n).padStart(2, '0');
const hm = (m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
const addDays = (d, n) => { const t = new Date(d + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const clock = (ord) => hm((ord + 900) % 1440); // ord：夜盤開始後第幾分鐘（15:00＝0，22:00＝420，23:00＝480，04:59＝839）

/** 夜盤 1 分 K（nd＝夜盤開始那天，lim＝只用 ord < lim 的分鐘），附 VWAP */
function nightBars(m, nd, lim) {
  const a = [];
  for (let t = 900; t < 1440 && t - 900 < lim; t++) { const b = m[`${nd} ${hm(t)}`]; if (b) a.push({ ord: t - 900, o: b[0], h: b[1], l: b[2], c: b[3], v: b[4] || 1 }); }
  for (let t = 0; t < 300 && t + 540 < lim; t++) { const b = m[`${addDays(nd, 1)} ${hm(t)}`]; if (b) a.push({ ord: t + 540, o: b[0], h: b[1], l: b[2], c: b[3], v: b[4] || 1 }); }
  let pv = 0, vv = 0; for (const x of a) { pv += (x.h + x.l + x.c) / 3 * x.v; vv += x.v; x.vw = pv / vv; }
  return a;
}
/** 季線：nd 那天（含）以前 60 個日盤收盤平均；hist 是期交所日資料，最後一天沒有就用分鐘資料的 13:44 收盤 */
function ma60(hist, m, nd, dayClose) {
  const rows = (hist || []).filter((r) => r.day?.c && r.d <= nd).map((r) => ({ d: r.d, c: r.day.c }));
  if (rows.at(-1)?.d !== nd && dayClose) rows.push({ d: nd, c: dayClose });
  if (rows.length < MA_N) return null;
  return rows.slice(-MA_N).reduce((s, r) => s + r.c, 0) / MA_N;
}
/** 從 a[i] 開盤進場，逐分鐘看停損／保本 */
function walk(a, i, dir, stopPct) {
  const en = a[i].o, stop = Math.round(en * (1 - dir * stopPct / 100)), risk = Math.abs(en - stop);
  const tr = { entry: en, entry_at: clock(a[i].ord), stop, init_stop: stop, risk, be_at: en + dir * risk, be: false, status: 'open' };
  for (let k = i; k < a.length; k++) { const x = a[k];
    if (dir === 1 ? x.l <= tr.stop : x.h >= tr.stop) { tr.status = 'closed'; tr.exit = dir === 1 ? Math.min(x.o, tr.stop) : Math.max(x.o, tr.stop); tr.exit_at = clock(x.ord); tr.why = tr.be ? '保本' : '停損'; break; }
    if (!tr.be && (dir === 1 ? x.h - en : en - x.l) >= risk) { tr.be = true; tr.stop = en; tr.be_time = clock(x.ord); } }
  return tr;
}
/** 一個夜盤的兩個策略狀態；rel＝夜盤開始後第幾分鐘（夜盤結束後傳 Infinity），nowKey 用來判斷隔天 08:45 是否已開盤 */
export function evalNight(m, nd, rel, price, hist) {
  const dayClose = m[`${nd} 13:44`]?.[3] ?? null;
  if (!dayClose) return null;
  const ma = ma60(hist, m, nd, dayClose), above = ma != null && dayClose > ma;
  const lim = Math.min(rel, 840), a = nightBars(m, nd, lim), last = a.at(-1);
  const done = rel >= 840;
  const base = { date: nd, day_close: dayClose, ma60: ma ? Math.round(ma) : null, above_ma: above, vwap: last ? Math.round(last.vw) : null, price };
  // 隔天 08:45 開盤（季線多出場）
  let nextOpen = null, nextDate = null;
  for (let k = 1; k <= 12; k++) { const d2 = addDays(nd, k), b = m[`${d2} 08:45`]; if (b) { nextOpen = b[0]; nextDate = d2; break; } } // 春節等長假最多 12 天
  const finish = (tr, dir, exitPx, exitAt, why) => { tr.status = 'closed'; tr.exit = exitPx; tr.exit_at = exitAt; tr.why = why; };
  // ---- 季線多 ----
  let nl;
  if (!above) nl = { status: 'off' };
  else if (lim <= 420) nl = { status: 'watch', ok: last ? last.c > last.vw && last.c > dayClose : null };
  else { const i = a.findIndex((x) => x.ord >= 420), p = a[(i < 0 ? a.length : i) - 1];
    if (!p || !(p.c > p.vw && p.c > dayClose)) nl = { status: 'none', close_2159: p?.c };
    else if (i < 0) { const stop = Math.round(price * (1 - NL_STOP / 100)); nl = { status: 'pending', entry: price, stop, risk: price - stop, close_2159: p.c }; }
    else { nl = { ...walk(a, i, 1, NL_STOP), close_2159: p.c };
      if (nl.status === 'open') {
        if (done && nextOpen != null) finish(nl, 1, nextOpen, `${nextDate.slice(5)} 08:45`, '隔天開盤');
        else if (done) nl.status = 'hold';
        else nl.live = price - nl.entry; }
      if (nl.status === 'hold') nl.live = price - nl.entry; } }
  // ---- 23:00 偏弱空 ----
  let ns;
  if (lim <= 480) ns = { status: 'watch', ok: last ? last.c < last.vw && last.c < dayClose : null };
  else { const i = a.findIndex((x) => x.ord >= 480), p = a[(i < 0 ? a.length : i) - 1];
    if (!p || !(p.c < p.vw && p.c < dayClose)) ns = { status: 'none', close_2259: p?.c };
    else if (i < 0) { const stop = Math.round(price * (1 + NS_STOP / 100)); ns = { status: 'pending', entry: price, stop, risk: stop - price, close_2259: p.c }; }
    else { ns = { ...walk(a, i, -1, NS_STOP), close_2259: p.c };
      if (ns.status === 'open') { if (done) finish(ns, -1, last.c, '04:59', '收盤'); else ns.live = ns.entry - price; } } }
  for (const [tr, dir] of [[nl, 1], [ns, -1]]) if (tr.status === 'closed') tr.pnl = Math.round((tr.exit - tr.entry) * dir - COST);
  return { ...base, nl, ns };
}

export class NightMods {
  constructor(dataDir) { this.file = path.join(dataDir, 'night-mods.json'); this.rec = []; this.dirty = false; }
  async load() { try { this.rec = JSON.parse(await fs.readFile(this.file, 'utf8')); } catch {} }
  async save() { if (!this.dirty) return; this.dirty = false; await fs.writeFile(this.file, JSON.stringify(this.rec)).catch(() => {}); }
  keep(kind, d, t) {
    if (!t || t.status !== 'closed' || t.pnl == null) return;
    const key = `${kind} ${d}`;
    if (!this.rec.some((x) => x.key === key)) { this.rec.push({ key, kind, d, entry: t.entry, exit: t.exit, entry_at: t.entry_at, exit_at: t.exit_at, why: t.why, pnl: t.pnl, risk: t.risk }); this.dirty = true; }
  }
  /** 現在要顯示的夜盤：夜盤中＝今晚；白天＝上一晚（季線多可能還抱著等 08:45） */
  update(m, tn, price, hist) {
    let nd = null, rel = Infinity;
    if (tn.min >= 900) { nd = tn.date; rel = tn.min - 900; } else if (tn.min < 300) { nd = addDays(tn.date, -1); rel = tn.min + 540; }
    if (!nd || !m[`${nd} 15:00`]) { nd = null; rel = Infinity; for (let k = 0; k <= 5 && !nd; k++) { const d = addDays(tn.date, -k); if (m[`${d} 15:00`] && (k > 0 || tn.min >= 900)) nd = d; } }
    // 前幾晚：補記已出場的單（伺服器重啟或 08:45 才出場的季線多）
    for (let k = 1; k <= 4; k++) { const d = addDays(nd || tn.date, -k); if (!m[`${d} 15:00`]) continue; const r = evalNight(m, d, Infinity, price, hist); if (r) { this.keep('nl', d, r.nl); this.keep('ns', d, r.ns); } }
    const cur = nd ? evalNight(m, nd, rel, price, hist) : null;
    if (cur) { this.keep('nl', nd, cur.nl); this.keep('ns', nd, cur.ns); }
    const list = [...this.rec].sort((a, b) => b.d.localeCompare(a.d) || a.kind.localeCompare(b.kind));
    return { cur, live: rel < 840, cost: COST, nl_stop: NL_STOP, ns_stop: NS_STOP, history: list.slice(0, 30), bt: NM_BT };
  }
}
