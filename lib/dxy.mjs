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

// 對台股的影響分級（2021～2026 回測：美元當月大漲 >2% 時台指期平均 −1.0%；美元兌台幣每月相關 −0.45）
//   color：bad＝對台股不利（紅）、neutral（黃）、good＝有利（綠）
function judge(v, chg20, hi1y) {
  const fast = chg20 != null && chg20 >= 2, drop = chg20 != null && chg20 <= -2, newHi = hi1y != null && v >= hi1y - 0.05;
  let label, tone;
  if (v >= 110) { label = '極端強勢'; tone = 'bad'; }
  else if (v >= 105) { label = '強勢'; tone = 'bad'; }
  else if (v >= 100) { label = fast ? '偏強・急漲' : newHi ? '偏強・一年新高' : '偏強'; tone = fast || newHi ? 'bad' : 'neutral'; }
  else { label = drop ? '偏弱・急跌' : '偏弱'; tone = 'good'; }
  const note = { bad: '對台股不利：外資容易賣超、台幣偏貶', neutral: '對台股影響中性', good: '對台股有利：資金較願意流向亞洲' }[tone];
  return { label, tone, note, new_high: newHi };
}

export class DxyTracker {
  constructor() { this.meta = null; this.at = 0; this.error = null; this.busy = false; this.daily = []; this.dailyAt = 0; }

  async refreshDaily() {
    if (Date.now() - this.dailyAt < 30 * 60e3) return;
    const r = await chart('range=1y&interval=1d');
    const ts = r.timestamp || [], cs = r.indicators?.quote?.[0]?.close || [];
    const d = []; ts.forEach((t, i) => { if (cs[i] > 0) d.push(+cs[i].toFixed(3)); });
    if (d.length > 30) { this.daily = d; this.dailyAt = Date.now(); }
  }

  async refresh(log = () => {}) {
    if (this.busy || Date.now() - this.at < 115e3) return;
    this.busy = true;
    try {
      await this.refreshDaily().catch((e) => log('美元指數日線錯誤：', e.message));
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
    const d = this.daily, n = d.length;
    // 日線最後一筆可能就是今天：用即時價取代
    const closes = n ? [...d.slice(0, -1), m.price] : [];
    const ago = (k) => (closes.length > k ? closes[closes.length - 1 - k] : null);
    const chg20 = ago(20) ? +((m.price / ago(20) - 1) * 100).toFixed(1) : null;
    const chg60 = ago(60) ? +((m.price / ago(60) - 1) * 100).toFixed(1) : null;
    const hi1y = closes.length ? Math.max(...closes.slice(0, -1)) : null, lo1y = closes.length ? Math.min(...closes) : null;
    const ma = (k) => (closes.length >= k ? +(closes.slice(-k).reduce((a, x) => a + x, 0) / k).toFixed(2) : null);
    return {
      ...judge(m.price, chg20, hi1y), chg20, chg60, hi1y: hi1y && +Math.max(hi1y, m.price).toFixed(2), lo1y: lo1y && +lo1y.toFixed(2), ma20: ma(20), ma60: ma(60),
      price: +m.price.toFixed(3), prev: m.prev,
      chg: m.prev ? +(m.price - m.prev).toFixed(3) : null,
      chg_pct: m.prev ? +((100 * (m.price - m.prev)) / m.prev).toFixed(2) : null,
      day_hi: m.hi, day_lo: m.lo, time: m.sec ? twStr(m.sec) : null,
      live: m.sec ? Date.now() / 1000 - m.sec < 30 * 60 : false,
      error: this.error,
    };
  }
}
