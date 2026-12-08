// 夜盤進行中更新：夜盤收盤（05:00）會高於還是低於早盤（日盤）收盤？
//   方向＝夜盤目前對日盤收盤的漲跌方向（不假設後面往哪走）
//   機率＝這個領先守到收盤的可能性：P = Φ( 目前漲跌 ÷ 剩餘時間的預期波動 )
//     剩餘波動 = 近 20 個夜盤的波動水準 × √(剩餘時段的波動占比)
//     各小時的波動占比由近期夜盤逐分鐘資料估計（美股開盤那幾小時特別大）
// 每個整點（16:00～04:00）記錄一次，夜盤收盤後對答案。
import fs from 'node:fs/promises';
import path from 'node:path';
import { classify, addDays } from './market.mjs';

const NIGHT_LEN = 840; // 15:00 → 05:00
export const CHECKPOINTS = Array.from({ length: 13 }, (_, i) => (i + 1) * 60); // 16:00 … 04:00
const cpLabel = (m) => { const h = (15 + m / 60) % 24; return `${String(h).padStart(2, '0')}:00`; };
const nightMin = (t) => { const h = +t.slice(0, 2), mm = +t.slice(3, 5); return ((h * 60 + mm) - 900 + 1440) % 1440; };

// 標準常態分配 CDF
function phi(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989423 * Math.exp((-x * x) / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return x > 0 ? 1 - p : p;
}
export const labelN = (p) => (p >= 0.55 ? '偏收紅' : p <= 0.45 ? '偏收黑' : '難判斷');

/**
 * 分鐘資料（{合約: {分鐘: [o,h,l,c,v]}}）→ 夜盤路徑
 * @returns [{sdate, exp, day_close, open, close, mins:[[分鐘序, 收盤]], complete}]
 */
export function nightPaths(byExp) {
  const nights = new Map(); // sdate → exp → {vol, mins}
  const days = new Map();   // `${exp}|${date}` → 日盤最後一分鐘收盤
  for (const [exp, mm] of Object.entries(byExp)) {
    for (const k of Object.keys(mm).sort()) {
      const [date, t] = k.split(' ');
      const c = classify(date, +t.slice(0, 2) * 60 + +t.slice(3, 5), 1);
      if (!c) continue;
      const bar = mm[k];
      if (c.session === 'day') { days.set(`${exp}|${date}`, bar[3]); continue; }
      const x = (nights.get(c.sdate) || nights.set(c.sdate, {}).get(c.sdate));
      const n = (x[exp] ||= { vol: 0, mins: [] });
      n.vol += bar[4]; n.mins.push([nightMin(t), bar[3], bar[0]]);
    }
  }
  const out = [];
  for (const [sdate, x] of nights) {
    const [exp, n] = Object.entries(x).sort((a, b) => b[1].vol - a[1].vol)[0];
    const dayClose = days.get(`${exp}|${sdate}`);
    if (!dayClose || n.mins.length < 30) continue;
    n.mins.sort((a, b) => a[0] - b[0]);
    out.push({
      sdate, exp, day_close: dayClose, open: n.mins[0][2], close: n.mins.at(-1)[1],
      mins: n.mins.map(([m, c]) => [m, c]), complete: n.mins.at(-1)[0] >= NIGHT_LEN - 10,
    });
  }
  return out.sort((a, b) => a.sdate.localeCompare(b.sdate));
}

/** 各小時的波動占比（14 個時段：15 點、16 點…04 點） */
export function volWeights(paths) {
  const sum = new Array(14).fill(0); let n = 0;
  for (const p of paths) {
    if (!p.complete) continue;
    let prev = p.open, k = 0; const r = new Array(14).fill(0);
    for (let h = 0; h < 14; h++) {
      let last = null;
      while (k < p.mins.length && p.mins[k][0] < (h + 1) * 60) last = p.mins[k++][1];
      if (last != null) { r[h] = Math.log(last / prev); prev = last; }
    }
    r.forEach((x, h) => (sum[h] += x * x)); n++;
  }
  const tot = sum.reduce((a, b) => a + b, 0);
  return n && tot > 0 ? sum.map((x) => x / tot) : new Array(14).fill(1 / 14);
}

/** 近 20 個夜盤的波動水準（開→收的對數報酬均方根），用官方歷史日資料 */
export function nightSigma(hist, beforeDate) {
  const xs = hist.filter((r) => r.night && r.d < beforeDate).slice(-20).map((r) => Math.log(r.night.c / r.night.o));
  return xs.length >= 5 ? Math.sqrt(xs.reduce((a, x) => a + x * x, 0) / xs.length) : 0.012;
}

/** 在夜盤第 m 分鐘、目前價格 price 時的判斷 */
export function nowcast(price, dayClose, m, sigma, w) {
  const ret = Math.log(price / dayClose);
  let rem = 0;
  for (let h = 0; h < 14; h++) { const a = h * 60, b = a + 60; rem += w[h] * Math.max(0, Math.min(1, (b - Math.max(a, m)) / 60)); }
  const sd = sigma * Math.sqrt(Math.max(rem, 1e-6));
  const p = phi(ret / sd);
  return { p: +p.toFixed(3), label: labelN(p), ret_pct: +((price / dayClose - 1) * 100).toFixed(2), chg: Math.round(price - dayClose), sd_pct: +(sd * 100).toFixed(2), remaining: +rem.toFixed(3) };
}
const priceAt = (p, m) => { let v = null; for (const [mm, c] of p.mins) { if (mm >= m) break; v = c; } return v; };

/** 回測：每個完整夜盤、每個整點各判斷一次（波動占比用「其他夜盤」估計，避免偷看） */
export function backtestNights(paths, hist) {
  const done = paths.filter((p) => p.complete);
  const per = CHECKPOINTS.map((m) => ({ t: cpLabel(m), n: 0, hit: 0, conf: 0, confHit: 0 }));
  let ups = 0;
  const nights = [];
  for (const p of done) {
    const w = volWeights(done.filter((q) => q !== p));
    const sigma = nightSigma(hist, addDays(p.sdate, 1));
    const up = p.close > p.day_close ? 1 : 0; ups += up;
    const cps = [];
    CHECKPOINTS.forEach((m, i) => {
      const px = priceAt(p, m); if (px == null || px === p.day_close) return;
      const f = nowcast(px, p.day_close, m, sigma, w);
      const ok = (f.p >= 0.5 ? 1 : 0) === up;
      per[i].n++; per[i].hit += ok;
      if (Math.abs(f.p - 0.5) >= 0.05) { per[i].conf++; per[i].confHit += ok; }
      cps.push({ t: cpLabel(m), p: f.p, label: f.label, ret_pct: f.ret_pct, hit: ok });
    });
    nights.push({ sdate: p.sdate, day_close: p.day_close, close: p.close, chg: Math.round(p.close - p.day_close), up, cps });
  }
  return {
    nights: done.length, from: done[0]?.sdate, to: done.at(-1)?.sdate,
    base_up: done.length ? +(ups / done.length).toFixed(3) : null,
    baseline: done.length ? +Math.max(ups / done.length, 1 - ups / done.length).toFixed(3) : null,
    per: per.map((x) => ({ t: x.t, n: x.n, acc: x.n ? +(x.hit / x.n).toFixed(3) : null, conf_n: x.conf, conf_acc: x.conf ? +(x.confHit / x.conf).toFixed(3) : null })),
    records: nights.reverse(),
  };
}

/** 即時追蹤＋存檔 */
export class NightTracker {
  constructor(dataDir, log = () => {}) { this.file = path.join(dataDir, 'nightcasts.json'); this.log = log; this.records = {}; this.bt = null; this.w = null; }
  async load() { try { this.records = JSON.parse(await fs.readFile(this.file, 'utf8')); } catch { this.records = {}; } }
  // 5 年回測（research/night_bt.mjs 用本機 1 分 K 跑出來）：伺服器只有約 30 個交易日的分鐘資料，回測數字改用這份
  async loadLong() { try { this.long = JSON.parse(await fs.readFile(path.join(path.dirname(this.file), 'night-bt5y.json'), 'utf8')); } catch { this.long = null; } }
  save() { return fs.writeFile(this.file, JSON.stringify(this.records, null, 1)).catch((e) => this.log('夜盤紀錄存檔失敗', e.message)); }
  setTraining(paths, hist) { this.bt = backtestNights(paths, hist); this.w = volWeights(paths.filter((p) => p.complete)); this.hist = hist; this.rollLong(); }

  // 每個月一次：把長期回測（night-bt5y.json）之後新收盤的夜盤，用同一套方法補算進各時點的命中率
  rollLong() {
    const L = this.long; if (!L || !L.per || !this.bt) return;
    const month = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 7);
    if (L.rolled === month) return;
    // 剛開機時分鐘資料可能還沒載齊：資料要到最近 4 天內才更新，否則等下一次訓練
    const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
    if (!this.bt.to || this.bt.to < addDays(today, -4)) return;
    const add = this.bt.records.filter((r) => r.sdate > L.to).reverse();
    const ups0 = Math.round(L.base_up * L.nights);
    const per = L.per.map((x) => ({ ...x, hit: Math.round((x.acc || 0) * x.n), confHit: Math.round((x.conf_acc || 0) * x.conf_n) }));
    for (const r of add) for (const c of r.cps) {
      const x = per.find((y) => y.t === c.t); if (!x) continue;
      x.n++; x.hit += c.hit ? 1 : 0;
      if (Math.abs(c.p - 0.5) >= 0.05) { x.conf_n++; x.confHit += c.hit ? 1 : 0; }
    }
    const nights = L.nights + add.length, ups = ups0 + add.reduce((s, r) => s + r.up, 0);
    Object.assign(L, {
      nights, to: add.length ? add.at(-1).sdate : L.to, base_up: +(ups / nights).toFixed(3), baseline: +Math.max(ups / nights, 1 - ups / nights).toFixed(3),
      per: per.map((x) => ({ t: x.t, n: x.n, acc: x.n ? +(x.hit / x.n).toFixed(3) : null, conf_n: x.conf_n, conf_acc: x.conf_n ? +(x.confHit / x.conf_n).toFixed(3) : null })),
      rolled: month, rolled_at: new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10), rolled_add: add.length,
    });
    this.log(`夜盤長期回測每月更新：補進 ${add.length} 個夜盤，合計 ${nights} 個（到 ${L.to}）`);
    fs.writeFile(path.join(path.dirname(this.file), 'night-bt5y.json'), JSON.stringify(L)).catch((e) => this.log('長期回測存檔失敗', e.message));
  }

  /** liveByExp：{合約: 分鐘 map}；nowNightMin：現在是夜盤第幾分鐘（非夜盤為 null） */
  update(liveByExp, nowNightMin, nowStr) {
    if (!this.bt || !this.hist) return null;
    const paths = nightPaths(liveByExp);
    const cur = paths.at(-1);
    let dirty = false, current = null;
    if (cur) {
      const r = (this.records[cur.sdate] ||= { sdate: cur.sdate, day_close: cur.day_close, checkpoints: {} });
      r.day_close = cur.day_close;
      const sigma = nightSigma(this.hist, addDays(cur.sdate, 1));
      const inProg = nowNightMin != null && !cur.complete;
      const lastM = cur.mins.at(-1)[0];
      for (const m of CHECKPOINTS) {
        const t = cpLabel(m);
        if (r.checkpoints[t] || lastM < m) continue;
        const px = priceAt(cur, m); if (px == null) continue;
        const late = inProg ? nowNightMin - m > 5 : true;
        r.checkpoints[t] = { ...nowcast(px, cur.day_close, m, sigma, this.w), price: px, made_at: nowStr, late };
        dirty = true;
      }
      if (cur.complete && !r.final) {
        r.final = { close: cur.close, chg: Math.round(cur.close - cur.day_close), chg_pct: +((cur.close / cur.day_close - 1) * 100).toFixed(2), up: cur.close > cur.day_close ? 1 : 0 };
        for (const c of Object.values(r.checkpoints)) c.hit = (c.p >= 0.5 ? 1 : 0) === r.final.up;
        dirty = true;
      }
      const lastPx = cur.mins.at(-1)[1];
      current = {
        sdate: cur.sdate, in_progress: inProg, complete: cur.complete, day_close: cur.day_close, price: lastPx,
        now: inProg ? nowcast(lastPx, cur.day_close, Math.min(nowNightMin, NIGHT_LEN), sigma, this.w) : null,
        sigma_pct: +(sigma * 100).toFixed(2), checkpoints: r.checkpoints, final: r.final || null,
      };
    }
    if (dirty) this.save();
    const live = Object.values(this.records).sort((a, b) => b.sdate.localeCompare(a.sdate)).slice(0, 30);
    let n = 0, hit = 0;
    for (const r of live) if (r.final) for (const c of Object.values(r.checkpoints)) if (!c.late) { n++; hit += c.hit ? 1 : 0; }
    return { current, stats: this.long ? { ...this.long } : { ...this.bt, records: undefined }, recent_stats: { ...this.bt, records: undefined }, bt_records: this.bt.records.slice(0, 30), records: live, live_score: { n, hit } };
  }
}
