// 開盤跳空訊號（R1）：早盤 08:45 開盤價比夜盤收盤（05:00）低 0.2% 以上 → 開盤做空、13:45 收盤平倉
// 3 年回測（2023-11～2026-11，扣每筆 4 點成本）：138 次，勝率約 53%，平均每筆 +62 點；
//   2024 每筆 +27、2025 +28、2026 +111 點；門檻換 0.05%～0.3% 三年都賺。反方向（跳空向上做多）無效。
// 紀錄存在 data/gap-signal.json：source 'bt'＝用歷史資料補入、'live'＝伺服器當天即時記錄
import fs from 'node:fs/promises';
import path from 'node:path';

export const GAP_TH = 0.2; // %
// 2026-12 加停損：開盤價 +1%（research/gapopen_stop.mjs，5 年 233 筆：總點數 8,278 → 8,140，最差一筆 −1,319 → −481 點）
export const GAP_STOP = 1.0; // %
const COST = 6; // 2026-12-10 由 4 點改 6 點（跟其他策略一致）

const hm = (k) => k.slice(11, 16);

export class GapSignal {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'gap-signal.json');
    this.rec = {}; // date → { night_close, open, gap_pct, signal, close, pnl, source }
    this.dirty = false;
  }
  async load() { try { this.rec = JSON.parse(await fs.readFile(this.file, 'utf8')); } catch {} }
  async save() { if (!this.dirty) return; this.dirty = false; await fs.writeFile(this.file, JSON.stringify(this.rec)).catch(() => {}); }

  /**
   * @param {object} m 近月合約的 1 分 K map
   * @param {string} today 台北日期
   * @param {number} min 台北現在第幾分鐘
   * @param {number} price 現價
   * @param {boolean} tradingDay 今天是否為交易日（週一～週五）
   */
  update(m, today, min, price, tradingDay) {
    const keys = Object.keys(m).sort();
    const openKey = `${today} 08:45`;
    // 夜盤收盤：開盤前最後一根，而且要在 00:00–05:00（確定是跨夜的夜盤，不是前一天日盤）
    //   期交所逐筆檔偶爾有 05:00:00 整的最後一筆（會變成「05:00」這根），也算夜盤收盤（2026-12-16 修：當天因此整天沒判斷跳空）
    const before = keys.filter((k) => k < openKey);
    const nk = before.at(-1);
    const nightClose = nk && hm(nk) <= '05:00' && nk.slice(0, 10) >= addDays(today, -3) ? m[nk][3] : null;
    const dayKeys = keys.filter((k) => k.startsWith(today) && hm(k) >= '08:45' && hm(k) < '13:45');
    const open = dayKeys.length ? m[dayKeys[0]][0] : null;
    const r = this.rec[today];
    let status = 'none';
    if (nightClose && !open && (!tradingDay || min < 8 * 60 + 45)) status = 'waiting'; // 週末：等下個交易日開盤
    else if (tradingDay && nightClose && open) {
      const gap = (open / nightClose - 1) * 100;
      const signal = gap <= -GAP_TH;
      const stop = signal ? Math.round(open * (1 + GAP_STOP / 100)) : null;
      // 停損：1 分 K 最高價碰到停損價就出場（跳空穿過就用那分鐘開盤價）
      let hit = null;
      if (signal) for (const k of dayKeys) { const b = m[k]; if (b[1] >= stop) { hit = { k, px: Math.max(b[0], stop) }; break; } }
      const closed = (min >= 13 * 60 + 45 && dayKeys.length) || !!hit;
      const close = hit ? hit.px : closed ? m[dayKeys.at(-1)][3] : null;
      const next = { night_close: nightClose, open, gap_pct: Math.round(gap * 1000) / 1000, signal, stop, source: r?.source === 'bt' ? 'bt' : 'live' };
      if (hit) { next.stopped = true; next.stop_time = hm(hit.k); }
      if (closed) { next.close = close; next.pnl = signal ? open - close - COST : null; }
      if (JSON.stringify(r) !== JSON.stringify({ ...r, ...next })) { this.rec[today] = { ...r, ...next }; this.dirty = true; }
      status = closed ? 'closed' : 'open';
    }
    const cur = this.rec[today];
    const list = Object.entries(this.rec).filter(([, x]) => x.signal).sort((a, b) => b[0].localeCompare(a[0]));
    const live = list.filter(([d, x]) => x.source === 'live' && x.pnl != null);
    return {
      th: GAP_TH, stop_pct: GAP_STOP, cost: COST, date: today, status, night_final: !tradingDay || min >= 5 * 60, next_day: !tradingDay,
      night_close: nightClose, trigger: nightClose ? Math.floor(nightClose * (1 - GAP_TH / 100)) : null,
      today: cur || null,
      live_pnl: status === 'open' && cur?.signal ? Math.round(cur.open - price) : null,
      history: list.slice(0, 20).map(([d, x]) => ({ d, ...x })),
      live_stats: { n: live.length, win: live.filter(([, x]) => x.pnl > 0).length, sum: live.reduce((s, [, x]) => s + x.pnl, 0) },
      backtest: { from: '2023-11', to: '2026-12', n: 146, win_pct: 48, avg: 56, by_year: { 2024: 19, 2025: 15, 2026: 115 } }, // 現行規則（停損 +1%、扣 6 點），research/gap_stats_refresh.mjs
    };
  }
}

function addDays(d, n) {
  const x = new Date(`${d}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
}
