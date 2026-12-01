// 美元指數（ICE U.S. Dollar Index，DX-Y.NYB）：美元相對一籃子主要貨幣的強弱
//   美元走強時外資通常較傾向賣超台股、新台幣偏貶；只當背景資訊
//   來源：Yahoo Finance chart API（簡短 UA；429 時改用 query2）。報價可能延遲。
const HOSTS = ['https://query1.finance.yahoo.com', 'https://query2.finance.yahoo.com'];
const UA = 'Mozilla/5.0';

async function chart(qs) {
  let res;
  for (const h of HOSTS) {
    res = await fetch(`${h}/v8/finance/chart/DX-Y.NYB?${qs}`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15e3) });
    if (res.status !== 429) break;
  }
  if (!res.ok) throw new Error(`Yahoo DXY HTTP ${res.status}`);
  const j = await res.json();
  const r = j?.chart?.result?.[0];
  if (!r) throw new Error(`Yahoo DXY: ${j?.chart?.error?.description || '無資料'}`);
  return r;
}

const twStr = (sec) => new Date(sec * 1000 + 8 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');

export class DxyTracker {
  constructor() { this.meta = null; this.at = 0; this.error = null; this.busy = false; }

  async refresh(log = () => {}) {
    if (this.busy || Date.now() - this.at < 115e3) return;
    this.busy = true;
    try {
      const r = await chart('range=1d&interval=5m');
      const m = r.meta || {};
      const price = Number(m.regularMarketPrice);
      if (!(price > 0)) throw new Error('Yahoo DXY: 無報價');
      this.meta = {
        price, prev: Number(m.previousClose ?? m.chartPreviousClose) || null, sec: m.regularMarketTime,
        hi: Number(m.regularMarketDayHigh) || null, lo: Number(m.regularMarketDayLow) || null,
      };
      this.at = Date.now();
      this.error = null;
    } catch (e) {
      this.error = e.message;
      this.at = Date.now() + 3 * 60e3; // 失敗 → 約 5 分鐘後重試
      log('美元指數錯誤：', e.message);
    } finally { this.busy = false; }
  }

  view() {
    const m = this.meta;
    if (!m) return null;
    return {
      price: +m.price.toFixed(3), prev: m.prev,
      chg: m.prev ? +(m.price - m.prev).toFixed(3) : null,
      chg_pct: m.prev ? +((100 * (m.price - m.prev)) / m.prev).toFixed(2) : null,
      day_hi: m.hi, day_lo: m.lo, time: m.sec ? twStr(m.sec) : null,
      live: m.sec ? Date.now() / 1000 - m.sec < 30 * 60 : false,
      error: this.error,
    };
  }
}
