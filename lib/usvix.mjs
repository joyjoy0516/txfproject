// 美國恐慌指數 VIX（CBOE Volatility Index，S&P 500 選擇權算出的未來 30 天預期波動，年化 %）
//   來源：Yahoo Finance chart API（CBOE 官方 cdn 擋自動抓取）。不帶瀏覽器 User-Agent 會回 429。
//   日線：range=6mo&interval=1d（每 30 分鐘更新）
//   盤中：range=1d&interval=1m（美股 VIX 交易時段約台灣 16:15～隔日 05:15，和台指期夜盤幾乎重疊）
// Yahoo 偶爾對連續請求回 429（限流），query1 失敗時改用 query2
const HOSTS = ['https://query1.finance.yahoo.com', 'https://query2.finance.yahoo.com'];
const UA = 'Mozilla/5.0'; // 完整 Chrome UA 反而較常被 429；簡短 UA 在 Mac 與 VM 都穩定

async function chart(qs) {
  let res;
  for (const h of HOSTS) {
    res = await fetch(`${h}/v8/finance/chart/%5EVIX?${qs}`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15e3) });
    if (res.status !== 429) break;
  }
  if (!res.ok) throw new Error(`Yahoo VIX HTTP ${res.status}`);
  const j = await res.json();
  const r = j?.chart?.result?.[0];
  if (!r) throw new Error(`Yahoo VIX: ${j?.chart?.error?.description || '無資料'}`);
  return r;
}

// 台灣時間字串
const tw = (sec) => new Date(sec * 1000 + 8 * 3600e3).toISOString();
const twDate = (sec) => tw(sec).slice(0, 10);
const twHM = (sec) => tw(sec).slice(11, 16);
// 美國（交易所所在地）日期：Yahoo meta.gmtoffset 為交易所時區偏移（秒）
const exDate = (sec, off) => new Date((sec + off) * 1000).toISOString().slice(0, 10);

// 美國 VIX 恐慌分級（長期均值約 19–20；>25 明顯緊張；>35 屬危機等級）
const ZONES = [
  { max: 12, label: '極度樂觀', level: 0 },
  { max: 16, label: '平靜', level: 1 },
  { max: 20, label: '正常', level: 2 },
  { max: 25, label: '警戒', level: 3 },
  { max: 35, label: '恐慌', level: 4 },
  { max: Infinity, label: '極度恐慌', level: 5 },
];
export const US_VIX_ZONES = ZONES.map(({ max, label, level }) => ({ max: Number.isFinite(max) ? max : null, label, level }));

export class UsVixTracker {
  constructor() {
    this.daily = []; // [{d:美國日期, c}]
    this.intra = null; // {date:美國日期, pts:[{t:台灣 HH:MM, v}], last, prev, time:台灣時間, sec}
    this.dailyAt = 0;
    this.intraAt = 0;
    this.error = null;
    this.busy = false;
  }

  /** 每分鐘呼叫；盤中每分鐘抓 1 分 K，休市時每 15 分鐘 */
  async refresh(log = () => {}) {
    if (this.busy) return;
    this.busy = true;
    const errs = [];
    try {
      if (Date.now() - this.dailyAt > 30 * 60e3) try {
        const r = await chart('range=6mo&interval=1d');
        const off = r.meta?.gmtoffset ?? 0;
        const ts = r.timestamp || [], cs = r.indicators?.quote?.[0]?.close || [];
        const m = new Map();
        ts.forEach((t, i) => { if (cs[i] > 0) m.set(exDate(t, off), +cs[i].toFixed(2)); });
        if (m.size) { this.daily = [...m].sort((a, b) => a[0].localeCompare(b[0])).map(([d, c]) => ({ d, c })); this.dailyAt = Date.now(); }
      } catch (e) { errs.push(e.message); this.dailyAt = Date.now() - 25 * 60e3; } // 失敗 → 5 分鐘後重試
      const open = this.intra && Date.now() / 1000 - this.intra.sec < 30 * 60; // 最近 30 分鐘內有報價 → 視為盤中（資料約延遲 15 分鐘）
      if (Date.now() - this.intraAt > (open || !this.intra ? 60e3 : 15 * 60e3)) try {
        this.intraAt = Date.now();
        const r = await chart('range=1d&interval=1m');
        const meta = r.meta || {}, off = meta.gmtoffset ?? 0;
        const ts = r.timestamp || [], cs = r.indicators?.quote?.[0]?.close || [];
        const pts = [];
        ts.forEach((t, i) => { if (cs[i] > 0) pts.push({ t: twHM(t), v: +cs[i].toFixed(2) }); });
        const sec = meta.regularMarketTime || ts.at(-1);
        const last = Number(meta.regularMarketPrice) || pts.at(-1)?.v;
        if (last > 0 && sec) {
          this.intra = {
            date: exDate(sec, off), pts, last: +last.toFixed(2),
            prev: Number(meta.chartPreviousClose ?? meta.previousClose) || null,
            hi: Number(meta.regularMarketDayHigh) || null, lo: Number(meta.regularMarketDayLow) || null,
            time: `${twDate(sec)} ${twHM(sec)}`, sec,
          };
        }
      } catch (e) { errs.push(e.message); this.intraAt = Date.now() + 4 * 60e3; } // 失敗 → 約 5 分鐘後重試
      this.error = errs.length ? errs.join('；') : null;
      if (errs.length) log('美國 VIX 錯誤：', this.error);
    } finally { this.busy = false; }
  }

  view() {
    const it = this.intra;
    if (!this.daily.length && !it) return null;
    // 日線最後一筆若和盤中同一天，用盤中最新值取代
    const hist = it ? this.daily.filter((x) => x.d < it.date) : this.daily.slice(0, -1);
    const value = it ? it.last : this.daily.at(-1).c;
    const date = it ? it.date : this.daily.at(-1).d;
    const prevC = it?.prev ?? hist.at(-1)?.c ?? null;
    const all = [...hist.map((x) => x.c), value].slice(-120);
    const win = all.slice(-20);
    const ma20 = win.reduce((s, x) => s + x, 0) / win.length;
    const z = ZONES.find((zz) => value < zz.max);
    const live = Boolean(it) && Date.now() / 1000 - it.sec < 30 * 60;
    return {
      value, date, time: it ? it.time : null, live,
      prev: prevC, chg: prevC ? +(value - prevC).toFixed(2) : null,
      chg_pct: prevC ? +((100 * (value - prevC)) / prevC).toFixed(2) : null,
      ma20: +ma20.toFixed(2), vs_ma20_pct: +((100 * (value - ma20)) / ma20).toFixed(1),
      rank_desc: all.filter((x) => x > value).length + 1, pctile_days: all.length,
      hi: Math.max(...all), lo: Math.min(...all),
      day_hi: it?.hi ?? null, day_lo: it?.lo ?? null,
      daily_move_pct: +(value / Math.sqrt(252)).toFixed(2), // S&P 500 預期單日漲跌幅
      label: z.label, level: z.level, zones: US_VIX_ZONES,
      series: [...hist, { d: date, c: value }].slice(-60),
      intraday: it && it.pts.length ? it.pts : null,
      error: this.error,
    };
  }
}
