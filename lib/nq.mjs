// 那斯達克 100 期貨（NQ=F）：和台指期夜盤相關性最高的美國期貨
//   5 年回測（research：每小時報酬相關 0.83～0.85、每 15 分 0.88；同向約 83–85%）
//   來源：Yahoo Finance chart API（簡短 UA；429 時改用 query2）。期貨報價約延遲 10 分鐘。
const HOSTS = ['https://query1.finance.yahoo.com', 'https://query2.finance.yahoo.com'];
const UA = 'Mozilla/5.0';

async function chart(qs) {
  let res;
  for (const h of HOSTS) {
    res = await fetch(`${h}/v8/finance/chart/NQ%3DF?${qs}`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15e3) });
    if (res.status !== 429) break;
  }
  if (!res.ok) throw new Error(`Yahoo NQ HTTP ${res.status}`);
  const j = await res.json();
  const r = j?.chart?.result?.[0];
  if (!r) throw new Error(`Yahoo NQ: ${j?.chart?.error?.description || '無資料'}`);
  return r;
}

const twStr = (sec) => new Date(sec * 1000 + 8 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');

/** 最近一次台指期夜盤開始（台灣 15:00）的 unix 秒 */
function nightStart(nowSec = Date.now() / 1000) {
  const tw = new Date(nowSec * 1000 + 8 * 3600e3);
  const d = new Date(Date.UTC(tw.getUTCFullYear(), tw.getUTCMonth(), tw.getUTCDate(), 15 - 8, 0, 0));
  let s = d.getTime() / 1000;
  if (s > nowSec) s -= 86400;
  return s;
}

export class NqTracker {
  constructor() {
    this.pts = []; // [{s:unix秒, v}]
    this.meta = null;
    this.at = 0;
    this.error = null;
    this.busy = false;
  }

  async refresh(log = () => {}) {
    if (this.busy) return;
    if (Date.now() - this.at < 55e3) return;
    this.busy = true;
    try {
      const r = await chart('range=5d&interval=1m'); // 5 天：週一 08:00 開盤前更新要用到上週五夜盤收盤時的 NQ
      const ts = r.timestamp || [], cs = r.indicators?.quote?.[0]?.close || [];
      const pts = [];
      ts.forEach((t, i) => { if (cs[i] > 0) pts.push({ s: t, v: +cs[i].toFixed(2) }); });
      if (pts.length) {
        this.pts = pts;
        const m = r.meta || {};
        this.meta = {
          price: Number(m.regularMarketPrice) || pts.at(-1).v,
          prev: Number(m.previousClose ?? m.chartPreviousClose) || null,
          sec: m.regularMarketTime || pts.at(-1).s,
          hi: Number(m.regularMarketDayHigh) || null, lo: Number(m.regularMarketDayLow) || null,
        };
      }
      this.at = Date.now();
      this.error = null;
    } catch (e) {
      this.error = e.message;
      this.at = Date.now() + 4 * 60e3; // 失敗 → 約 5 分鐘後重試
      log('NQ 錯誤：', e.message);
    } finally { this.busy = false; }
  }

  view() {
    const m = this.meta;
    if (!m || !this.pts.length) return null;
    const ns = nightStart();
    // 夜盤起點：15:00 當下或之前最近一筆
    let base = null;
    for (const p of this.pts) { if (p.s <= ns + 60) base = p; else break; }
    const since = this.pts.filter((p) => p.s >= ns);
    // 每 5 分鐘取一點（台灣時間 HH:MM），畫圖用
    const curve = [];
    for (const p of since) {
      const k = twStr(p.s);
      if (+k.slice(-2) % 5 === 0 || p === since.at(-1)) curve.push({ t: k, v: p.v });
    }
    const last = this.pts.at(-1);
    const live = Date.now() / 1000 - m.sec < 30 * 60;
    return {
      price: +m.price.toFixed(2), prev: m.prev,
      chg: m.prev ? +(m.price - m.prev).toFixed(2) : null,
      chg_pct: m.prev ? +((100 * (m.price - m.prev)) / m.prev).toFixed(2) : null,
      time: twStr(m.sec), live,
      night_start: twStr(ns),
      night_base: base ? base.v : null,
      night_pct: base ? +((100 * (last.v - base.v)) / base.v).toFixed(2) : null,
      day_hi: m.hi, day_lo: m.lo,
      curve,
      error: this.error,
    };
  }
}
