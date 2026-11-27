// 恐慌指數：臺指選擇權波動率指數 VIXTWN（俗稱台指VIX，期交所以 CBOE VIX 公式由 TXO 計算）
//   日收盤：/file/taifex/Dailydownload/vix/log2data/YYYYMMnew.txt（期交所只保留近 4 個月）
//   盤中即時：MIS getChartDataTick SymbolID=TAIWANVIX（每 15 秒一筆，盤中就有）
//   盤中檔：  /cht/7/getVixData?filesname=YYYYMMDD（收盤後才發佈，用於過去交易日）
import fs from 'node:fs/promises';
import path from 'node:path';
import { taipeiNow, pad } from './market.mjs';

const BASE = 'https://www.taifex.com.tw';
const td = new TextDecoder('big5');

async function getText(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(20e3), redirect: 'manual' }).catch(() => null);
  if (!res || res.status !== 200) return null;
  const txt = td.decode(await res.arrayBuffer());
  return /<html|<!DOCTYPE/i.test(txt.slice(0, 300)) ? null : txt; // 無資料時回 HTML 頁
}
const iso = (s) => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;

/** 近 4 個月每日收盤 → [{d:'YYYY-MM-DD', c}]（舊→新）；過去月份寫快取 */
export async function loadVixDaily(dataDir) {
  const dir = path.join(dataDir, 'vix');
  await fs.mkdir(dir, { recursive: true });
  const now = taipeiNow();
  let [y, m] = now.date.split('-').map(Number);
  const out = new Map();
  for (let k = 0; k < 4; k++) {
    const ym = `${y}${pad(m)}`;
    const cache = path.join(dir, `${ym}.txt`);
    const current = k === 0;
    let txt = current ? null : await fs.readFile(cache, 'utf8').catch(() => null);
    if (!txt) {
      txt = await getText(`${BASE}/file/taifex/Dailydownload/vix/log2data/${ym}new.txt`);
      if (txt && !current) await fs.writeFile(cache, txt);
    }
    for (const line of (txt || '').split(/\r?\n/)) {
      const f = line.trim().split(/\s+/);
      if (/^\d{8}$/.test(f[0]) && Number(f[2]) > 0) out.set(iso(f[0]), Number(f[2]));
    }
    if (--m < 1) { m = 12; y -= 1; }
  }
  return [...out].sort((a, b) => a[0].localeCompare(b[0])).map(([d, c]) => ({ d, c }));
}

/** 即時 VIXTWN（期交所 MIS，和期交所行情網站同一來源）→ {date, pts:[{t,v}], last, open, high, low, ref} */
export async function loadVixLive() {
  const res = await fetch('https://mis.taifex.com.tw/futures/api/getChartDataTick', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Referer: 'https://mis.taifex.com.tw/futures/' },
    body: JSON.stringify({ SymbolID: 'TAIWANVIX' }),
    signal: AbortSignal.timeout(10e3),
  });
  const j = await res.json();
  if (j.RtCode !== '0' || !j.RtData) throw new Error(`MIS VIX: ${j.RtMsg || j.RtCode}`);
  const q = j.RtData.Quote || {}, date = (q.CDate || '').slice(0, 10);
  const pts = [];
  for (const [T, , , , C] of j.RtData.Ticks || []) {
    const v = Number(C), t = String(T).padStart(6, '0');
    if (v > 0) pts.push({ t: `${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}`, v });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !pts.length) return null;
  return { date, pts, last: Number(q.CLastPrice), ref: Number(q.CRefPrice) || null };
}

/** 某日盤中 15 秒資料 → [{t:'HH:MM:SS', v}]；尚未發布回 null */
export async function loadVixIntraday(date) {
  const txt = await getText(`${BASE}/cht/7/getVixData?filesname=${date.replace(/-/g, '')}`);
  if (!txt) return null;
  const pts = [];
  for (const line of txt.split(/\r?\n/)) {
    const f = line.trim().split(/\s+/);
    if (!/^\d{8}$/.test(f[0]) || !/^\d{7,8}$/.test(f[1]) || !(Number(f[2]) > 0)) continue;
    const t = f[1].padStart(8, '0');
    pts.push({ t: `${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}`, v: Number(f[2]) });
  }
  return pts.length ? pts : null;
}

// 台指VIX 恐慌分級（長期均值約 18–22；>30 屬明顯恐慌）
const ZONES = [
  { max: 15, label: '極度樂觀', level: 0 },
  { max: 20, label: '平靜', level: 1 },
  { max: 25, label: '正常', level: 2 },
  { max: 30, label: '警戒', level: 3 },
  { max: 40, label: '恐慌', level: 4 },
  { max: Infinity, label: '極度恐慌', level: 5 },
];
export const VIX_ZONES = ZONES.map(({ max, label, level }) => ({ max: Number.isFinite(max) ? max : null, label, level }));

/** 組合成儀表板用的恐慌指數狀態 */
export function computeFear(daily, intraday, intradayDate) {
  if (!daily.length && !intraday) return null;
  const today = taipeiNow().date;
  const lastIntra = intraday ? intraday[intraday.length - 1] : null;
  const useIntra = Boolean(lastIntra) && (!daily.length || intradayDate >= daily[daily.length - 1].d);
  const hist = useIntra ? daily.filter((x) => x.d < intradayDate) : daily.slice(0, -1);
  const value = useIntra ? lastIntra.v : daily[daily.length - 1].c;
  const date = useIntra ? intradayDate : daily[daily.length - 1].d;
  const live = useIntra && intradayDate === today;
  const prev = hist.at(-1) || null;
  const series = [...hist, { d: date, c: value }].slice(-60);
  const all = [...hist.map((x) => x.c), value];
  const win = all.slice(-20);
  const ma20 = win.reduce((s, x) => s + x, 0) / win.length;
  const rank = all.filter((x) => x < value).length / Math.max(1, all.length - 1);
  const z = ZONES.find((zz) => value < zz.max);
  // 盤中走勢每分鐘取一點
  let curve = null;
  if (intraday) {
    const byMin = new Map();
    for (const p of intraday) byMin.set(p.t.slice(0, 5), p.v);
    curve = [...byMin].map(([t, v]) => ({ t, v }));
  }
  // 收盤值和當天大部分時間差很多、且是收盤前一筆突然跳出來的 → 標成異常（官方數字照樣顯示）
  let anomaly = null;
  if (intraday && intradayDate === date) {
    const mid = intraday.filter((p) => p.t >= '09:15:00' && p.t <= '13:30:00').map((p) => p.v).sort((a, b) => a - b);
    const med = mid.length ? mid[Math.floor(mid.length / 2)] : null;
    let jump = null;
    for (let i = 1; i < intraday.length; i++) {
      const a = intraday[i - 1], b = intraday[i];
      if (b.t >= '13:30:00' && Math.abs(b.v - a.v) / a.v > 0.2 && (!jump || Math.abs(b.v - a.v) > Math.abs(jump.to - jump.from))) jump = { t: b.t, from: a.v, to: b.v };
    }
    if (med && jump && Math.abs(value - med) / med > 0.25)
      anomaly = { median: +med.toFixed(2), t: jump.t, from: jump.from, to: jump.to, lo: mid[0], hi: mid.at(-1) };
  }
  return {
    value: +value.toFixed(2), date, time: useIntra ? lastIntra.t : '13:45:00',
    is_today: live,
    prev: prev ? prev.c : null, prev_date: prev ? prev.d : null,
    chg: prev ? +(value - prev.c).toFixed(2) : null,
    chg_pct: prev ? +((100 * (value - prev.c)) / prev.c).toFixed(2) : null,
    ma20: +ma20.toFixed(2), vs_ma20_pct: +((100 * (value - ma20)) / ma20).toFixed(1),
    pctile: Math.round(100 * rank), pctile_days: all.length,
    rank_desc: all.filter((x) => x > value).length + 1, // 1 = 期間最高
    daily_move_pct: +(value / Math.sqrt(252)).toFixed(2), // 年化波動換算單日約 ±%
    hi: Math.max(...all), lo: Math.min(...all),
    label: z.label, level: z.level, zones: VIX_ZONES,
    series, intraday: useIntra ? curve : null, intraday_date: useIntra ? intradayDate : null, anomaly,
  };
}
