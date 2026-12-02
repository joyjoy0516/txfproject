// 美股相關時事：經濟數據行事曆（ForexFactory）、大型股財報日期（Nasdaq）、川普 Truth Social 貼文（trumpstruth.org 存檔 RSS）
// 全部是公開免費來源；時間一律換成台灣時間。抓不到時保留上一次的結果。
import fs from 'node:fs/promises';
import path from 'node:path';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36';
const FF = ['https://nfs.faireconomy.media/ff_calendar_thisweek.json', 'https://nfs.faireconomy.media/ff_calendar_nextweek.json'];
const NASDAQ = (d) => `https://api.nasdaq.com/api/calendar/earnings?date=${d}`;
const TRUMP = 'https://www.trumpstruth.org/feed';
// 翻譯：Google 翻譯的免費網頁介面（非正式 API，失效時保留英文原文）
// 翻譯：Google（雲端主機 IP 常被 gtx 擋 429，所以先試 clients5），都失敗再用 MyMemory；全失敗就保留英文
const TR = [
  async (q) => { const j = await getJ(`https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=en&tl=zh-TW&q=${encodeURIComponent(q)}`); return Array.isArray(j) ? (Array.isArray(j[0]) ? j[0][0] : j[0]) : ''; },
  async (q) => { const j = await getJ(`https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=zh-TW&dt=t&q=${encodeURIComponent(q)}`); return (j[0] || []).map((x) => x[0]).join(''); },
  async (q) => { const j = await getJ(`https://api.mymemory.translated.net/get?q=${encodeURIComponent(q.slice(0, 480))}&langpair=en|zh-TW`); return j.responseStatus === 200 ? j.responseData.translatedText : ''; },
];
async function getJ(u) {
  const r = await fetch(u, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`翻譯 HTTP ${r.status}`);
  return r.json();
}
async function translate(text) {
  for (const f of TR) {
    try { const z = String((await f(text)) || '').trim(); if (z && /[\u4e00-\u9fff]/.test(z)) return z; } catch { /* 換下一個 */ }
  }
  throw new Error('翻譯失敗');
}

// 跟台股關係比較大的公司：市值不到門檻也列出
const WATCH = new Set(['NVDA', 'AMD', 'AVGO', 'MRVL', 'MU', 'INTC', 'QCOM', 'TSM', 'ASML', 'ARM', 'SMCI', 'DELL', 'HPE', 'AAPL', 'MSFT',
  'GOOGL', 'GOOG', 'AMZN', 'META', 'TSLA', 'ORCL', 'CRM', 'ADBE', 'AMAT', 'LRCX', 'KLAC', 'TXN', 'ADI', 'NXPI', 'ON', 'CSCO', 'IBM', 'SNOW', 'CRWD', 'PLTR', 'NFLX', 'COST', 'WMT', 'PANW', 'ZS', 'ANET', 'VRT', 'COHR', 'WDC', 'STX', 'HPQ']);
const MIN_CAP = 300e9;
const KEEP = /^(ADP Non-Farm Employment Change|Unemployment Claims|Challenger Job Cuts y\/y)$/;

const ZH = [
  [/^Non-Farm Employment Change$/, '非農就業'], [/^ADP Non-Farm Employment Change$/, 'ADP 就業（小非農）'], [/^ADP Weekly Employment Change$/, 'ADP 每週就業'],
  [/^Unemployment Rate$/, '失業率'], [/^Unemployment Claims$/, '初領失業金'], [/^Average Hourly Earnings m\/m$/, '平均時薪 月增率'],
  [/^JOLTS Job Openings$/, 'JOLTS 職缺'], [/^Challenger Job Cuts y\/y$/, '挑戰者企業裁員 年增率'],
  [/^Core CPI m\/m$/, '核心 CPI 月增率'], [/^CPI m\/m$/, 'CPI 月增率'], [/^CPI y\/y$/, 'CPI 年增率'], [/^Core CPI y\/y$/, '核心 CPI 年增率'],
  [/^Core PPI m\/m$/, '核心 PPI 月增率'], [/^PPI m\/m$/, 'PPI 月增率'],
  [/^Core PCE Price Index m\/m$/, '核心 PCE 物價 月增率'], [/^PCE Price Index m\/m$/, 'PCE 物價 月增率'],
  [/^ISM Manufacturing PMI$/, 'ISM 製造業 PMI'], [/^ISM Services PMI$/, 'ISM 服務業 PMI'], [/^ISM Manufacturing Prices$/, 'ISM 製造業物價'],
  [/^Flash Manufacturing PMI$/, '標普製造業 PMI 初值'], [/^Flash Services PMI$/, '標普服務業 PMI 初值'],
  [/^Final Manufacturing PMI$/, '標普製造業 PMI 終值'], [/^Final Services PMI$/, '標普服務業 PMI 終值'],
  [/^Core Retail Sales m\/m$/, '核心零售銷售 月增率'], [/^Retail Sales m\/m$/, '零售銷售 月增率'],
  [/^Federal Funds Rate$/, '聯準會利率決策'], [/^FOMC Statement$/, 'FOMC 聲明'], [/^FOMC Press Conference$/, 'FOMC 記者會'],
  [/^FOMC Meeting Minutes$/, 'FOMC 會議紀要'], [/^FOMC Economic Projections$/, 'FOMC 經濟預測'],
  [/^(Advance|Prelim|Final) GDP Price Index q\/q$/, 'GDP 物價指數 季增率'], [/^Core PCE Price Index y\/y$/, '核心 PCE 物價 年增率'], [/^PCE Price Index y\/y$/, 'PCE 物價 年增率'],
  [/^Personal Income m\/m$/, '個人所得 月增率'], [/^Personal Spending m\/m$/, '個人支出 月增率'], [/^Employment Cost Index q\/q$/, '就業成本指數 季增率'],
  [/^Advance GDP q\/q$/, 'GDP 初值 季增率'], [/^Prelim GDP q\/q$/, 'GDP 修正值 季增率'], [/^Final GDP q\/q$/, 'GDP 終值 季增率'],
  [/^Prelim UoM Consumer Sentiment$/, '密大消費者信心（初值）'], [/^Revised UoM Consumer Sentiment$/, '密大消費者信心（終值）'],
  [/^Prelim UoM Inflation Expectations$/, '密大通膨預期（初值）'], [/^Revised UoM Inflation Expectations$/, '密大通膨預期（終值）'],
  [/^CB Consumer Confidence$/, '諮商會消費者信心'], [/^Durable Goods Orders m\/m$/, '耐久財訂單 月增率'], [/^Core Durable Goods Orders m\/m$/, '核心耐久財訂單 月增率'],
  [/^Building Permits$/, '建築許可'], [/^Housing Starts$/, '新屋開工'], [/^New Home Sales$/, '新屋銷售'], [/^Existing Home Sales$/, '成屋銷售'],
  [/^Pending Home Sales m\/m$/, '成屋待完成銷售 月增率'], [/^Empire State Manufacturing Index$/, '紐約州製造業指數'],
  [/^Philly Fed Manufacturing Index$/, '費城聯準會製造業指數'], [/^Industrial Production m\/m$/, '工業生產 月增率'],
  [/^Trade Balance$/, '貿易收支'], [/^Chicago PMI$/, '芝加哥 PMI'], [/^Crude Oil Inventories$/, 'EIA 原油庫存'],
  [/^Bank Holiday$/, '美國假日（休市或提早收盤）'],
  [/^Fed Chair (.+) Speaks$/, '聯準會主席 $1 談話'], [/^FOMC Member (.+) Speaks$/, 'FOMC 成員 $1 談話'], [/^(.+) Speaks$/, '$1 談話'],
];
const zh = (t) => { for (const [re, s] of ZH) if (re.test(t)) return t.replace(re, s); return t; };

const pad = (n) => String(n).padStart(2, '0');
/** 任何時間 → 台灣時間 { date:'YYYY-MM-DD', time:'HH:MM' } */
function tw(ms) {
  const d = new Date(ms + 8 * 3600e3);
  return { date: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`, time: `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}` };
}

async function get(url, type = 'json') {
  const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: type === 'json' ? 'application/json' : '*/*' }, signal: AbortSignal.timeout(15000) });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`${new URL(url).hostname} HTTP ${r.status}`);
  return type === 'json' ? r.json() : r.text();
}

const unescape = (s) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, ' ')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&nbsp;/g, ' ')
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/\s+/g, ' ').trim();

export class NewsTracker {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'news.json');
    this.eventsFile = path.join(dataDir, 'events.json'); // 重大事件（手動維護）
    this.d = { events: [], earnings: [], trump: [], at: {}, errors: {} };
    this.busy = false;
  }
  async load() { try { this.d = { ...this.d, ...JSON.parse(await fs.readFile(this.file, 'utf8')) }; } catch {} }
  async save() { await fs.writeFile(this.file, JSON.stringify(this.d)).catch(() => {}); }

  async refreshEvents() {
    const out = [];
    let ok = false;
    for (const u of FF) {
      const rows = await get(u);
      if (!rows) continue;
      ok = true;
      for (const x of rows) {
        // ForexFactory 有時把 ADP（小非農）等就業數據標成低重要性，這些一律保留
        if (x.country !== 'USD' || !['High', 'Medium'].includes(x.impact) && !/Holiday/.test(x.title) && !KEEP.test(x.title)) continue;
        const t = Date.parse(x.date);
        const allDay = /Holiday/.test(x.title);
        out.push({ ...tw(t), ts: t, allDay, title: zh(x.title), title_en: x.title, high: x.impact === 'High', forecast: x.forecast || null, previous: x.previous || null });
      }
    }
    if (ok) this.d.events = out.sort((a, b) => a.ts - b.ts);
  }

  async refreshEarnings() {
    const out = [];
    const today = Date.now();
    for (let i = -1; i <= 10; i++) {
      const day = tw(today + i * 864e5).date;
      const dw = new Date(`${day}T00:00:00Z`).getUTCDay();
      if (dw === 0 || dw === 6) continue;
      const j = await get(NASDAQ(day));
      for (const x of j?.data?.rows || []) {
        const cap = Number(String(x.marketCap || '').replace(/[$,]/g, '')) || 0;
        if (cap < MIN_CAP && !WATCH.has(x.symbol)) continue;
        const when = x.time === 'time-pre-market' ? '盤前' : x.time === 'time-after-hours' ? '盤後' : '時間未定';
        // 美股盤後公布 ≈ 台灣隔天清晨；盤前 ≈ 台灣當天晚上
        out.push({ us_date: day, symbol: x.symbol, name: x.name, cap, when, eps_forecast: x.epsForecast || null, watch: WATCH.has(x.symbol) });
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    this.d.earnings = out.sort((a, b) => a.us_date.localeCompare(b.us_date) || b.cap - a.cap);
  }

  async refreshTrump() {
    const xml = await get(TRUMP, 'text');
    if (!xml) return;
    const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => m[1]);
    const out = [];
    for (const it of items) {
      const pick = (tag) => (it.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`)) || [])[1] || '';
      const text = unescape(pick('description') || pick('title')).replace(/\s*View (image|video)\s*$/i, '').trim();
      const ts = Date.parse(unescape(pick('pubDate')));
      if (!text || /^https?:\/\/\S+$/.test(text) || /^RT\b/.test(text) || !Number.isFinite(ts)) continue; // 只有連結、沒有文字的貼文略過
      out.push({ ...tw(ts), ts, text: text.length > 600 ? `${text.slice(0, 600)}…` : text, link: unescape(pick('link')) });
      if (out.length >= 20) break;
    }
    if (out.length) {
      // 已翻譯過的沿用；新的逐則翻譯（失敗就留英文）
      const old = new Map((this.d.trump || []).filter((x) => x.zh).map((x) => [x.ts + x.text.slice(0, 40), x.zh]));
      for (const x of out) {
        const k = x.ts + x.text.slice(0, 40);
        if (old.has(k)) { x.zh = old.get(k); continue; }
        try { x.zh = await translate(x.text); await new Promise((r) => setTimeout(r, 400)); } catch { /* 保留英文 */ }
      }
      this.d.trump = out;
    }
  }

  async refresh(log = () => {}) {
    if (this.busy) return;
    this.busy = true;
    const due = (k, ms) => Date.now() - (this.d.at[k] || 0) > ms;
    const run = async (k, ms, fn) => {
      if (!due(k, ms)) return;
      try { await fn(); this.d.at[k] = Date.now(); delete this.d.errors[k]; }
      catch (e) { this.d.errors[k] = e.message; this.d.at[k] = Date.now() - ms + 10 * 60e3; log(`時事（${k}）失敗：`, e.message); }
    };
    try {
      await run('events', 3600e3, () => this.refreshEvents());
      await run('earnings', 6 * 3600e3, () => this.refreshEarnings());
      await run('trump', 3600e3, () => this.refreshTrump()); // 一小時一次（VM 很慢）
      await this.loadMajor();
      await this.save();
    } finally { this.busy = false; }
  }

  async loadMajor() {
    try { this.major = JSON.parse(await fs.readFile(this.eventsFile, 'utf8')); } catch { this.major = this.major || []; }
  }

  view() {
    const { events, earnings, trump, at, errors } = this.d;
    return { events, earnings, trump, major: this.major || [], updated: Object.fromEntries(Object.entries(at).map(([k, v]) => [k, new Date(v).toISOString()])), errors };
  }
}
