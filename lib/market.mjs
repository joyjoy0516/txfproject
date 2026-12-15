// 台指期資料層：期交所逐筆成交檔回補 + MIS 即時 1 分 K
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import fs from 'node:fs/promises';
import path from 'node:path';

const TZ_MS = 8 * 3600e3;
const MONTH_CODE = 'ABCDEFGHIJKL';
const DAY_START = 8 * 60 + 45, DAY_END = 13 * 60 + 45, NIGHT_START = 15 * 60, NIGHT_END = 5 * 60;

export const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
export const hm = (m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;

/** 台北時間現在 → { date:'YYYY-MM-DD', min, dow } */
export function taipeiNow(ts = Date.now()) {
  const d = new Date(ts + TZ_MS);
  return { date: ymd(d), min: d.getUTCHours() * 60 + d.getUTCMinutes(), dow: d.getUTCDay(), sec: d.getUTCSeconds() };
}
export function addDays(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return ymd(d);
}
const dowOf = (date) => new Date(`${date}T00:00:00Z`).getUTCDay();

function thirdWednesday(y, m) {
  const first = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
  return 1 + ((3 - first + 7) % 7) + 14;
}

// 商品（2026-12-15 起可切換）：TX＝台指期（大台）、TMF＝微型台指。環境變數 TX_PRODUCT 設定，預設 TX
//   換商品時快取分開放（data/daily-tmf/、live-tmf-YYYYMM.json），舊的大台資料不動
export const PRODUCT = (process.env.TX_PRODUCT || 'TX').toUpperCase();
const MIS_PREFIX = { TX: 'TXF', TMF: 'TMF' }[PRODUCT] || PRODUCT;
export const DAILY_SUB = PRODUCT === 'TX' ? 'daily' : `daily-${PRODUCT.toLowerCase()}`;
export const LIVE_PREFIX = PRODUCT === 'TX' ? 'live-' : `live-${PRODUCT.toLowerCase()}-`;

/** 近月合約：第三個週三 13:30 結算後換下個月 */
export function nearMonth(now = taipeiNow()) {
  let [y, m, d] = now.date.split('-').map(Number);
  const tw = thirdWednesday(y, m);
  if (d > tw || (d === tw && now.min >= 13 * 60 + 30)) {
    m += 1;
    if (m > 12) { m = 1; y += 1; }
  }
  return { contract: `${y}${pad(m)}`, code: `${MIS_PREFIX}${MONTH_CODE[m - 1]}${y % 10}` };
}

/** 目前所在盤別（不考慮國定假日；假日時 MIS 會回傳舊資料，不影響） */
export function activeSession(now = taipeiNow()) {
  const { min, dow } = now;
  if (dow >= 1 && dow <= 5 && min >= DAY_START && min < DAY_END + 2) return 'day';
  if (dow >= 1 && dow <= 5 && min >= NIGHT_START) return 'night';
  if (dow >= 2 && dow <= 6 && min < NIGHT_END + 2) return 'night';
  return null;
}

/** 分鐘 → 盤別、size 分 K 所屬區間（日盤由 08:45 起算、夜盤由 15:00 起算） */
export function classify(date, min, size = 30) {
  const end = (d, e) => (e >= 1440 ? `${addDays(d, 1)} ${hm(e - 1440)}` : `${d} ${hm(e)}`);
  if (min >= DAY_START && min < DAY_END) {
    const b = DAY_START + Math.floor((min - DAY_START) / size) * size;
    return { session: 'day', sdate: date, bucket: `${date} ${hm(b)}`, end: end(date, Math.min(b + size, DAY_END)) };
  }
  if (min >= NIGHT_START) {
    const b = NIGHT_START + Math.floor((min - NIGHT_START) / size) * size;
    return { session: 'night', sdate: date, bucket: `${date} ${hm(b)}`, end: end(date, b + size) };
  }
  if (min <= NIGHT_END) {
    // 00:00 起與 15:00 對齊（1440-900=540，可被 1/5/15/30/60 整除）
    const b = Math.min(Math.floor(min / size) * size, NIGHT_END - size);
    return { session: 'night', sdate: addDays(date, -1), bucket: `${date} ${hm(b)}`, end: `${date} ${hm(b + size)}` };
  }
  return null;
}

// ---------- 期交所每日逐筆成交檔（近 30 個交易日） ----------
const DAILY_URL = (d) =>
  `https://www.taifex.com.tw/file/taifex/Dailydownload/DailydownloadCSV/Daily_${d.replace(/-/g, '_')}.zip`;

async function parseDailyZip(zipPath) {
  // 回傳 { '202611': { 'YYYY-MM-DD HH:MM': [o,h,l,c,v] } }
  const out = {};
  const child = spawn('unzip', ['-p', zipPath]);
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.startsWith(PRODUCT, 9)) continue; // 快速略過其他商品
    const f = line.split(',');
    if (f[1].trim() !== PRODUCT) continue;
    const exp = f[2].trim();
    if (exp.length !== 6 || f[6].trim() !== '-' || f[7].trim() !== '-') continue; // 排除價差單、週選
    const t = f[3].trim().padStart(6, '0');
    const key = `${f[0].slice(0, 4)}-${f[0].slice(4, 6)}-${f[0].slice(6, 8)} ${t.slice(0, 2)}:${t.slice(2, 4)}`;
    const px = Number(f[4]), q = Number(f[5]) / 2; // 成交數量為 B+S
    const m = (out[exp] ||= {});
    const b = m[key];
    if (!b) m[key] = [px, px, px, px, q];
    else { if (px > b[1]) b[1] = px; if (px < b[2]) b[2] = px; b[3] = px; b[4] += q; }
  }
  return out;
}

export async function loadDailyFile(dataDir, date, { log = () => {} } = {}) {
  const cache = path.join(dataDir, DAILY_SUB, `${date}.json`);
  const isToday = date >= taipeiNow().date; // 當日檔會陸續更新（早上只有夜盤），不寫快取
  if (!isToday) try { return JSON.parse(await fs.readFile(cache, 'utf8')); } catch {}
  await fs.mkdir(path.dirname(cache), { recursive: true });
  const res = await fetch(DAILY_URL(date), { signal: AbortSignal.timeout(60e3) }).catch(() => null);
  const buf = res && res.ok ? Buffer.from(await res.arrayBuffer()) : null;
  if (!buf || buf[0] !== 0x50 || buf[1] !== 0x4b) {
    // 非 zip：休市或尚未發布。只有確定不會再發布的舊日期才記成空檔，避免每次重抓
    if (res && res.ok && date < addDays(taipeiNow().date, -1)) await fs.writeFile(cache, '{}');
    return null;
  }
  const zip = path.join(dataDir, DAILY_SUB, `${date}.zip`);
  await fs.writeFile(zip, buf);
  const parsed = await parseDailyZip(zip);
  await fs.rm(zip, { force: true });
  if (!isToday) await fs.writeFile(cache, JSON.stringify(parsed));
  log(`回補 ${date}：${Object.keys(parsed).map((k) => `${k}=${Object.keys(parsed[k]).length}分`).join(' ')}`);
  return parsed;
}

// ---------- MIS 即時 ----------
const fetchedAt = () => { const n = taipeiNow(); return `${hm(n.min)}:${pad(n.sec)}`; };

export async function fetchMis(symbolId) {
  const res = await fetch('https://mis.taifex.com.tw/futures/api/getChartData1M', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Referer: 'https://mis.taifex.com.tw/futures/' },
    body: JSON.stringify({ SymbolID: symbolId }),
    signal: AbortSignal.timeout(10e3),
  });
  const j = await res.json();
  if (j.RtCode !== '0' || !j.RtData) throw new Error(`MIS ${symbolId}: ${j.RtMsg || j.RtCode}`);
  const d = j.RtData, q = d.Quote || {};
  const cdate = q.CDate ? `${q.CDate.slice(0, 4)}-${q.CDate.slice(4, 6)}-${q.CDate.slice(6, 8)}` : null;
  const night = symbolId.endsWith('-M');
  const bars = {};
  for (const [T, O, H, L, C, V] of d.Ticks || []) {
    const t = T.padStart(6, '0');
    const start = Number(t.slice(0, 2)) * 60 + Number(t.slice(2, 4)) - 1; // T 為分鐘結束時間
    if (!cdate || start < 0) continue;
    const date = night && start < NIGHT_START ? addDays(cdate, 1) : cdate;
    const key = `${date} ${hm(start)}`;
    const o = +O, h = +H, l = +L, c = +C, v = +V;
    const b = bars[key];
    if (!b) bars[key] = [o, h, l, c, v];
    else { b[1] = Math.max(b[1], h); b[2] = Math.min(b[2], l); b[3] = c; b[4] += v; }
  }
  const num = (x) => (x === '' || x == null ? null : Number(x));
  return {
    bars,
    quote: {
      price: num(q.CLastPrice), ref: num(q.CRefPrice), open: num(q.COpenPrice), high: num(q.CHighPrice),
      low: num(q.CLowPrice), volume: num(q.CTotalVolume), date: cdate,
      time: q.CTime ? `${q.CTime.slice(0, 2)}:${q.CTime.slice(2, 4)}:${q.CTime.slice(4, 6)}` : fetchedAt(),
      name: d.DispCName,
    },
    status: d.Info?.Status,
  };
}

/** 1 分 K map → size 分 K 陣列（舊→新） */
export function aggregate(minMap, size = 30) {
  const keys = Object.keys(minMap).sort();
  const out = [];
  let cur = null;
  for (const k of keys) {
    const [date, t] = k.split(' ');
    const min = Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
    const c = classify(date, min, size);
    if (!c) continue;
    const [o, h, l, cl, v] = minMap[k];
    if (!cur || cur.t !== c.bucket) {
      cur = { t: c.bucket, end: c.end, session: c.session, skey: `${c.sdate}|${c.session}`, o, h, l, c: cl, v };
      out.push(cur);
    } else { cur.h = Math.max(cur.h, h); cur.l = Math.min(cur.l, l); cur.c = cl; cur.v += v; }
  }
  for (const b of out) b.v = Math.round(b.v);
  return out;
}
