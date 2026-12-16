// 外部資料提示（2026-12-16 上線；提示用，推播＋網站卡片，口數照每筆風險算）
//
// 一、銅價夜盤多（research/ext_copper_final_2026-12-16x.py）
//   COMEX 銅期貨（Yahoo HG=F 60 分 K）台灣時間 09:00 → 14:59 漲 ≥0.6% → 15:00 夜盤開盤做多，停損進場價 −1%，21:59 收盤出（22:00 季線多前出清）
//   09:00 價＝08:00 那根 60 分 K 收盤，14:59 價＝14:00 那根收盤
//   回測（每筆扣 6 點）：2026 44 筆、勝率 70%、PF 3.31、+5,787 點、最大回落 669；2024 下半年 21 筆 +840、2025 46 筆 +287（銅 60 分 K 只到 2024-07）
//
// 二、融資急減隔天多（research/cand_margin_2026-12-16x.mjs、margin_seed_2026-12-16x.mjs）
//   證交所融資金額（MI_MARGN，晚上公布）3 個交易日變化 %，和前 120 天的變化比 z ≤ −1.75 → 下一個交易日 08:45 開盤做多，停損 −1%，12:00 出
//   回測：2026 29 筆、勝率 45%、PF 1.89、+4,840；2025 13 筆 PF 1.92 +816；2024 11 筆 PF 2.74 +1,148
import fs from 'node:fs/promises';
import path from 'node:path';
import { addDays, hm } from './market.mjs';

const COST = 6;
export const CU = { th: 0.6, stop: 1, end: 1319, bt: { n: 44, win: 70, pf: 3.31, pts: 5787, dd: 669, q4: 373, yr: [['2024 下半年', 21, 840], ['2025', 46, 287], ['2026', 44, 5787]] },
  seed: [['10-16', -479], ['10-20', 90], ['11-11', 341], ['12-01', 413], ['12-02', 214], ['12-08', -206]] };
export const MG = { n: 3, win: 120, z: -1.75, stop: 1, end: 720, bt: { n: 29, win: 45, pf: 1.89, pts: 4840, q4: 2210, yr: [['2024', 11, 1148], ['2025', 13, 816], ['2026', 29, 4840]] } };
const HOSTS = ['https://query1.finance.yahoo.com', 'https://query2.finance.yahoo.com'];
const twKey = (sec) => new Date(sec * 1000 + 8 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
const dow = (d) => new Date(`${d}T00:00:00Z`).getUTCDay();

/** 從 1 分 K 跑一筆多單：開盤 t0 進場，停損 −stop%，tEnd 那根收盤出 */
function runLong(m, d, t0, tEnd, stopPct, now, price) {
  const o = m[`${d} ${hm(t0)}`]?.[0]; if (!o) return null;
  const stop = Math.round(o * (1 - stopPct / 100)); let last = null, lastAt = null;
  for (let t = t0; t <= tEnd; t++) { const b = m[`${d} ${hm(t)}`]; if (!b) continue; last = b[3]; lastAt = t;
    if (b[2] <= stop) { const x = Math.min(b[0], stop); return { entry: o, stop, risk: o - stop, exit: x, exit_at: hm(t), why: '停損', pnl: Math.round(x - o - COST), status: 'closed' }; } }
  const done = d < now.date || now.min > tEnd;
  if (done && last != null) return { entry: o, stop, risk: o - stop, exit: last, exit_at: hm(lastAt), why: '時間到', pnl: Math.round(last - o - COST), status: 'closed' };
  return { entry: o, stop, risk: o - stop, status: 'open', live: price ? Math.round(price - o) : null };
}

export class ExtMods {
  constructor(dataDir) { this.file = path.join(dataDir, 'ext-mods.json'); this.hfile = path.join(dataDir, 'twse-holidays.json');
    this.cuBars = {}; this.cuAt = 0; this.cuErr = null; this.cuPx = null; this.cuLog = {}; this.mg = {}; this.mgAt = 0; this.mgTry = {}; this.mgErr = null; this.closed = {}; this.trades = { cu: {}, mg: {} }; }
  async load() {
    try { const j = JSON.parse(await fs.readFile(this.file, 'utf8')); this.mg = j.mg || {}; this.cuLog = j.cuLog || {}; this.trades = { cu: {}, mg: {}, ...(j.trades || {}) }; } catch {}
    await this.loadHol();
  }
  async loadHol() { try { this.closed = JSON.parse(await fs.readFile(this.hfile, 'utf8')).closed || {}; } catch {} }
  async save() { try { await fs.writeFile(this.file, JSON.stringify({ mg: this.mg, cuLog: this.cuLog, trades: this.trades })); } catch {} }
  isOpen(d) { const w = dow(d); return w >= 1 && w <= 5 && !this.closed[d]; }
  nextOpen(d) { let q = addDays(d, 1); for (let i = 0; i < 30 && !this.isOpen(q); i++) q = addDays(q, 1); return q; }

  // ---- 銅：盤中每 3 分鐘、其他時間每 30 分鐘 ----
  async refreshCu(now, log = () => {}) {
    const busy = now.dow >= 1 && now.dow <= 5 && now.min >= 470 && now.min <= 915, gap = busy ? 170e3 : 30 * 60e3;
    if (Date.now() - this.cuAt < gap) return; this.cuAt = Date.now();
    try {
      let res; for (const h of HOSTS) { res = await fetch(`${h}/v8/finance/chart/HG=F?range=5d&interval=60m`, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(15e3) }); if (res.status !== 429) break; }
      if (!res.ok) throw new Error(`Yahoo HG HTTP ${res.status}`);
      const r = (await res.json())?.chart?.result?.[0]; if (!r) throw new Error('Yahoo HG 無資料');
      const ts = r.timestamp || [], cs = r.indicators?.quote?.[0]?.close || [], bars = {};
      ts.forEach((t, i) => { if (cs[i] > 0) bars[twKey(t)] = cs[i]; });
      this.cuBars = bars; this.cuPx = { price: r.meta?.regularMarketPrice, time: r.meta?.regularMarketTime ? twKey(r.meta.regularMarketTime) : null }; this.cuErr = null;
    } catch (e) { this.cuErr = e.message; this.cuAt = Date.now() - gap + 5 * 60e3; log('銅價抓取錯誤：', e.message); }
  }
  /** 某天 09:00 / 14:59 銅價；final＝14:00 那根已收完（台灣 15:00 後） */
  cuOf(d, now) {
    const p0 = this.cuBars[`${d} 08:00`], p1 = this.cuBars[`${d} 14:00`], fin = d < now.date || now.min >= 900;
    if (p0 && p1 && fin) { const v = { p0, p1, chg: +((p1 / p0 - 1) * 100).toFixed(2) }; this.cuLog[d] = v; return { ...v, final: true }; }
    if (this.cuLog[d]) return { ...this.cuLog[d], final: true };
    if (p0 && !fin && this.cuPx?.price) return { p0, p1: this.cuPx.price, chg: +((this.cuPx.price / p0 - 1) * 100).toFixed(2), final: false, at: this.cuPx.time };
    return p0 ? { p0, final: false } : null;
  }

  // ---- 融資：21:30 後抓當天；開機補最近 10 個交易日 ----
  async refreshMg(now, log = () => {}) {
    if (Date.now() - this.mgAt < 15 * 60e3) return; this.mgAt = Date.now();
    await this.loadHol();
    const want = []; for (let i = 0, d = now.date; i < 14; i++, d = addDays(d, -1)) { if (!this.isOpen(d) || this.mg[d]) continue; if (d === now.date && now.min < 1290) continue; if ((this.mgTry[d] || 0) >= 6) continue; want.push(d); }
    for (const d of want.slice(0, 4)) {
      this.mgTry[d] = (this.mgTry[d] || 0) + 1;
      try {
        const r = await fetch(`https://www.twse.com.tw/rwd/zh/marginTrading/MI_MARGN?date=${d.replaceAll('-', '')}&selectType=MS&response=json`, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(20e3) });
        const j = await r.json(); const t = j?.tables?.[0]?.data; if (j.stat !== 'OK' && !t) continue; if (!t) continue;
        const row = t.find((x) => String(x[0]).startsWith('融資金額')); const v = row && Number(String(row[5]).replaceAll(',', ''));
        if (v > 0) { this.mg[d] = v; this.mgErr = null; log(`融資金額 ${d}：${v} 仟元`); }
      } catch (e) { this.mgErr = e.message; log('融資抓取錯誤：', e.message); }
      await new Promise((ok) => setTimeout(ok, 3000));
    }
    await this.save();
  }
  /** 每天的 3 日變化與 z（只用過去 120 筆） */
  mgSeries() {
    const ds = Object.keys(this.mg).sort(), v = ds.map((d, i) => (i >= MG.n ? (this.mg[d] / this.mg[ds[i - MG.n]] - 1) * 100 : null)), out = {};
    ds.forEach((d, i) => { const w = v.slice(Math.max(0, i - MG.win), i).filter((x) => x != null); if (w.length < 40 || v[i] == null) return;
      const mu = w.reduce((a, b) => a + b, 0) / w.length, sd = Math.sqrt(w.reduce((a, b) => a + (b - mu) ** 2, 0) / w.length); if (sd) out[d] = { chg: +v[i].toFixed(2), z: +((v[i] - mu) / sd).toFixed(2), amt: this.mg[d] }; });
    return { ds, Z: out };
  }

  /** m＝1 分 K map，now＝taipeiNow() */
  update(m, now, price) {
    const tradeDay = (d) => Boolean(m[`${d} 08:45`]);
    // 銅：顯示日＝今天（08:45 後或今天有開盤）；凌晨/盤前看前一個交易日
    let cd = now.date; if (!(now.min >= 525 && this.isOpen(now.date))) { let q = now.min >= 525 ? addDays(now.date, -1) : addDays(now.date, -1); for (let i = 0; i < 10 && !this.isOpen(q); i++) q = addDays(q, -1); cd = q; }
    const c = this.cuOf(cd, now), cu = { date: cd, rule: CU, err: this.cuErr, px: this.cuPx, ...(c || {}) };
    if (!c || c.p0 == null) cu.status = now.min < 540 && cd === now.date ? 'wait' : 'nodata';
    else if (!c.final) cu.status = 'watch';
    else if (c.chg < CU.th) cu.status = 'off';
    else { const r = runLong(m, cd, 900, CU.end, CU.stop, now, price); if (!r) cu.status = 'pending'; else { Object.assign(cu, r); if (r.status === 'closed') this.trades.cu[cd] = { d: cd, chg: c.chg, entry: r.entry, exit: r.exit, why: r.why, pnl: r.pnl }; } }
    cu.hist = Object.values(this.trades.cu).sort((a, b) => (a.d < b.d ? 1 : -1)).slice(0, 10);
    // 融資：最新一筆融資日 sd → 交易日 td＝下一個開市日
    const { ds, Z } = this.mgSeries(), sd = ds.at(-1), zz = sd && Z[sd], mg = { rule: MG, err: this.mgErr, sd, ...(zz || {}) };
    if (!sd) mg.status = 'nodata';
    else { const td = this.nextOpen(sd); mg.td = td; const sig = zz && zz.z <= MG.z;
      if (!sig) mg.status = 'off';
      else if (now.date < td || (now.date === td && now.min < 525) || !tradeDay(td)) mg.status = 'pending';
      else { const r = runLong(m, td, 525, MG.end, MG.stop, now, price); if (!r) mg.status = 'pending'; else { Object.assign(mg, r); if (r.status === 'closed') this.trades.mg[td] = { d: td, sd, z: zz.z, chg: zz.chg, entry: r.entry, exit: r.exit, why: r.why, pnl: r.pnl }; } } }
    // 今天的融資交易（td 已過但 sd 還沒更新時，也要顯示今天的單）
    const tdToday = Object.entries(Z).filter(([d, x]) => x.z <= MG.z && this.nextOpen(d) === now.date && d !== sd);
    if (tdToday.length && mg.status === 'off' && now.min >= 525 && tradeDay(now.date)) { const [d0, x] = tdToday.at(-1), r = runLong(m, now.date, 525, MG.end, MG.stop, now, price);
      if (r) { Object.assign(mg, { sd: d0, td: now.date, z: x.z, chg: x.chg, ...r }); if (r.status === 'closed') this.trades.mg[now.date] = { d: now.date, sd: d0, z: x.z, chg: x.chg, entry: r.entry, exit: r.exit, why: r.why, pnl: r.pnl }; } }
    mg.recent = ds.slice(-5).reverse().map((d) => ({ d, ...(Z[d] || {}) }));
    mg.hist = Object.values(this.trades.mg).sort((a, b) => (a.d < b.d ? 1 : -1)).slice(0, 10);
    return { cu, mg };
  }
}
