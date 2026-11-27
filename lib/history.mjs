// 台指期歷史日資料（期交所「期貨每日交易行情」下載，一次最多一個月）
//   https://www.taifex.com.tw/cht/3/futDataDown  down_type=1 commodity_id=TX
//   交易時段「一般」＝日盤；「盤後」＝夜盤，且日期標在「夜盤之後那個日盤」的日期
// 回傳以交易日為鍵：{ d, main, day:{o,h,l,c,v}, night:{o,h,l,c,v}|null }
//   night 為「d 當天收盤後 15:00 開始」的那一盤（已換算成開始日）
import fs from 'node:fs/promises';
import path from 'node:path';
import { taipeiNow, pad } from './market.mjs';

const URL = 'https://www.taifex.com.tw/cht/3/futDataDown';
const td = new TextDecoder('big5');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchMonth(y, m) {
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const body = `down_type=1&commodity_id=TX&commodity_id2=&queryStartDate=${y}/${pad(m)}/01&queryEndDate=${y}/${pad(m)}/${last}`;
  const res = await fetch(URL, { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(40e3) });
  const txt = td.decode(await res.arrayBuffer());
  if (!txt.startsWith('交易日期')) throw new Error(`期交所歷史資料 ${y}-${pad(m)}：非 CSV 回應`);
  const rows = [];
  for (const line of txt.split(/\r?\n/).slice(1)) {
    const f = line.split(',').map((x) => x.trim());
    if (f[1] !== 'TX' || !/^\d{6}$/.test(f[2])) continue; // 排除價差、週契約
    const [o, h, l, c, v] = [f[3], f[4], f[5], f[6], f[9]].map(Number);
    if (!(c > 0)) continue;
    rows.push({ d: f[0].replace(/\//g, '-'), exp: f[2], o, h, l, c, v, sess: f[17] === '盤後' ? 'night' : 'day' });
  }
  return rows;
}

/** 讀取近 months 個月（含本月），過去月份快取；本月每小時最多重抓一次 */
export async function loadTxHistory(dataDir, months = 37, { log = () => {} } = {}) {
  const dir = path.join(dataDir, 'hist');
  await fs.mkdir(dir, { recursive: true });
  const now = taipeiNow();
  let [y, m] = now.date.split('-').map(Number);
  const all = [];
  for (let k = 0; k < months; k++) {
    const ym = `${y}${pad(m)}`, file = path.join(dir, `${ym}.json`);
    let rows = null;
    try {
      const st = await fs.stat(file);
      if (k > 0 || Date.now() - st.mtimeMs < 3600e3) rows = JSON.parse(await fs.readFile(file, 'utf8'));
    } catch {}
    if (!rows) {
      try { rows = await fetchMonth(y, m); await fs.writeFile(file, JSON.stringify(rows)); log(`歷史日資料 ${ym}：${rows.length} 筆`); }
      catch (e) { log(e.message); rows = []; }
      await sleep(800);
    }
    all.push(...rows);
    if (--m < 1) { m = 12; y -= 1; }
  }
  return buildSeries(all);
}

/** 原始列 → 交易日序列（每日取日盤成交量最大的合約為主力） */
export function buildSeries(rows) {
  const byDate = new Map();
  for (const r of rows) {
    const x = byDate.get(r.d) || { day: {}, night: {} };
    x[r.sess][r.exp] = r;
    byDate.set(r.d, x);
  }
  const dates = [...byDate.keys()].filter((d) => Object.keys(byDate.get(d).day).length).sort();
  const out = [];
  dates.forEach((d, i) => {
    const x = byDate.get(d);
    const main = Object.values(x.day).sort((a, b) => b.v - a.v)[0];
    const rec = { d, main: main.exp, day: pick(main), byExp: Object.fromEntries(Object.entries(x.day).map(([k, v]) => [k, v.c])), night: null };
    out.push(rec);
    // 「盤後」列標在下一個日盤日期 → 掛回前一個交易日
    if (i > 0) {
      const prev = out[i - 1];
      const n = x.night[prev.main] || Object.values(x.night).sort((a, b) => b.v - a.v)[0];
      if (n) prev.night = pick(n);
    }
  });
  return out;
}
const pick = (r) => ({ o: r.o, h: r.h, l: r.l, c: r.c, v: r.v, exp: r.exp });
