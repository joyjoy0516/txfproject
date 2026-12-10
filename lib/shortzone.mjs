// 今日放空參考區（只在高波動時啟用）
//   點位＝前一個交易日日盤收盤 × 1.01；日盤價格碰到就放空（開盤已在點位之上就開盤空）
//   停損＝進場價 +0.4%（2026-12-10 由 0.3% 放寬：research/dayvol_review_2026.mjs，2026 +22.1 → +41.4 萬，0.35%–0.6% 都比 0.3% 好）
//   不移保本；13:44 收盤出清；每天最多 1 筆；每筆扣 6 點（12-10 前是 4 點）；停損跳空穿過用那分鐘開盤價
//   啟用條件：近 20 個日盤平均日振幅 ≥2%
// 另外列出前一日最高、近 5 日最高當參考（回測勝率較低，不做訊號）
// 回測（2022～2026-11，1 分 K）見 ShortZone.update() 的 backtest 欄位；已結束的交易存到 data/short-zone.json
import fs from 'node:fs/promises';
import path from 'node:path';

export const SZ_PCT = 1, SZ_STOP = 0.4, SZ_VOL = 2.0;
const COST = 6, DAY0 = 8 * 60 + 45, DAY_END = 13 * 60 + 45;
const pad = (n) => String(n).padStart(2, '0');
const hm = (m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;

function dayMins(m, date, upto = DAY_END) {
  const out = [];
  for (let t = DAY0; t < Math.min(DAY_END, upto); t++) { const b = m[`${date} ${hm(t)}`]; if (b) out.push({ t, o: b[0], h: b[1], l: b[2], c: b[3] }); }
  return out;
}

/** days：目標日之前的日盤 [{d,o,h,l,c}]（由舊到新） */
export function zoneLevels(days) {
  if (days.length < 20) return null;
  const p = days.at(-1), last20 = days.slice(-20);
  const vol20 = last20.reduce((s, x) => s + (x.h - x.l) / x.o * 100, 0) / 20;
  return {
    prev: p.d, prev_close: p.c, level: Math.round(p.c * (1 + SZ_PCT / 100)),
    prev_high: p.h, high5: Math.max(...days.slice(-5).map((x) => x.h)),
    vol20: Math.round(vol20 * 100) / 100, active: vol20 >= SZ_VOL,
  };
}

/** 依當天日盤 1 分 K 推算放空區交易；nowMin 之後的分鐘不看 */
export function evalZone(m, date, L, nowMin = DAY_END) {
  const mins = dayMins(m, date, nowMin);
  if (!mins.length) return null;
  let i = -1, E = null;
  if (mins[0].t === DAY0 && mins[0].o >= L) { i = 0; E = mins[0].o; }
  else { i = mins.findIndex((x) => x.h >= L); if (i >= 0) E = L; }
  const lastMin = mins.at(-1), done = nowMin >= DAY_END || lastMin.t >= DAY_END - 1;
  if (i < 0) return { touched: false, high: Math.max(...mins.map((x) => x.h)), done };
  const stop = Math.round(E * (1 + SZ_STOP / 100)), risk = stop - E;
  const tr = { touched: true, entry_at: hm(mins[i].t), entry: E, stop, risk, at_open: i === 0 && E === mins[0].o && E !== L, status: 'open', exit: null, exit_at: null, pnl: null, best: 0 };
  for (let k = i; k < mins.length; k++) {
    const x = mins[k];
    if (x.h >= stop) { tr.status = 'stopped'; tr.exit = Math.max(x.o, stop); tr.exit_at = hm(x.t); tr.pnl = E - tr.exit - COST; break; }
    tr.best = Math.max(tr.best, E - x.l);
  }
  if (tr.status === 'open') {
    if (done) { tr.status = 'closed'; tr.exit = lastMin.c; tr.exit_at = hm(lastMin.t); tr.pnl = E - lastMin.c - COST; }
    else tr.unreal = E - lastMin.c - COST;
  }
  return { ...tr, done };
}

export class ShortZone {
  constructor(dataDir) { this.file = path.join(dataDir, 'short-zone.json'); this.rec = []; this.dirty = false; }
  async load() { try { this.rec = JSON.parse(await fs.readFile(this.file, 'utf8')); } catch {} }
  async save() { if (!this.dirty) return; this.dirty = false; await fs.writeFile(this.file, JSON.stringify(this.rec)).catch(() => {}); }

  /** tn：taipeiNow()；hist：官方日資料；m：近月 1 分 K（用來補最近幾天的日盤 OHLC） */
  update(m, tn, hist) {
    const byD = new Map();
    for (const x of hist || []) if (x.day && x.day.o && x.day.c) byD.set(x.d, { d: x.d, o: x.day.o, h: x.day.h, l: x.day.l, c: x.day.c });
    const dates = new Set(Object.keys(m).map((k) => k.slice(0, 10)));
    for (const d of dates) {
      const mm = dayMins(m, d);
      if (mm.length < 200) continue; // 日盤不完整（盤中或資料缺）不拿來算前一日
      byD.set(d, { d, o: mm[0].o, h: Math.max(...mm.map((x) => x.h)), l: Math.min(...mm.map((x) => x.l)), c: mm.at(-1).c });
    }
    const isWk = tn.dow >= 1 && tn.dow <= 5;
    const todayLive = isWk && tn.min < DAY_END; // 今天日盤還沒收
    const all = [...byD.values()].sort((a, b) => a.d.localeCompare(b.d));
    this.days = all;
    const before = all.filter((x) => (todayLive ? x.d < tn.date : x.d <= tn.date));
    const lv = zoneLevels(before);
    if (!lv) return null;
    let today = null;
    if (todayLive && tn.min >= DAY0 && lv.active) {
      today = evalZone(m, tn.date, lv.level, tn.min);
      if (today && today.pnl != null && !this.rec.some((x) => x.d === tn.date)) {
        this.rec.push({ d: tn.date, level: lv.level, ...today, source: 'live' }); this.dirty = true;
      }
    }
    const list = [...this.rec].sort((a, b) => b.d.localeCompare(a.d));
    const live = list.filter((x) => x.source === 'live');
    return {
      target: todayLive ? tn.date : null, // null＝下一個交易日
      ...lv, stop_pct: SZ_STOP, pct: SZ_PCT, vol_min: SZ_VOL, cost: COST,
      today, history: list.slice(0, 10),
      live_stats: { n: live.length, win: live.filter((x) => x.pnl > 0).length, sum: live.reduce((s, x) => s + x.pnl, 0) },
      // 5 年回測（2022～2026-11，1 分 K；停損 0.3%、扣每筆 4 點的舊數字，2026-12-10 改 0.4%／6 點後未重算；2026 新規則 54 筆、PF 2.67、+8,288 點）
      backtest: { from: '2022-01', to: '2026-11',
        hv: { n: 67, win: 37, avg: 75, avg_win: 391, avg_loss: -113, mdd: 744 },
        hv_2224: { n: 12, win: 33, avg: -13 }, hv_2526: { n: 55, win: 38, avg: 94 },
        by_year: { 2022: { n: 4, avg: -3 }, 2024: { n: 8, avg: -18 }, 2025: { n: 5, avg: 27 }, 2026: { n: 50, avg: 101 } },
        mid: { n: 124, win: 27, avg: -6 } },
    };
  }
}
