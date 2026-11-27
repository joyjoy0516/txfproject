// 籌碼（收盤後）：期交所三大法人未平倉、外資選擇權、P/C Ratio、散戶多空比；證交所現貨三大法人買賣超
// 與永豐期貨「台指期籌碼快訊」同一批官方原始數據，自行計算（不轉載券商報告）
//   散戶多空比 ＝（散戶多單 − 散戶空單）／全市場未平倉 × 100%
//   散戶多單 ＝ 全市場未平倉 − 三大法人多單；散戶空單 ＝ 全市場未平倉 − 三大法人空單
// 回測（2025-03～2026-11，walk-forward）：加進早盤預測模型後命中率沒有提高、機率品質變差 → 只列參考
import fs from 'node:fs/promises';
import path from 'node:path';
import { taipeiNow, addDays } from './market.mjs';

const TF = 'https://www.taifex.com.tw/cht/3/';
const td = new TextDecoder('big5');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const slash = (d) => d.replace(/-/g, '/');
const iso = (s) => s.replace(/\//g, '-');

async function post(url, body) {
  for (let a = 1; ; a++) {
    try { return await post1(url, body); } catch (e) { if (a >= 3) throw e; await sleep(5000 * a); } // 期交所偶發 520
  }
}
async function post1(url, body) {
  const r = await fetch(url, {
    method: 'POST', body: new URLSearchParams(body), signal: AbortSignal.timeout(60e3),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'Mozilla/5.0' },
  });
  if (!r.ok) throw new Error(`${url.split('/').pop()} HTTP ${r.status}`);
  const t = td.decode(await r.arrayBuffer());
  if (/<html/i.test(t.slice(0, 500))) throw new Error(`${url.split('/').pop()} 回傳錯誤頁`);
  await sleep(1000);
  return t.split(/\r?\n/).slice(1).map((l) => l.split(',')).filter((r) => /^\d{4}\/\d{2}\/\d{2}$/.test(r[0]));
}

const PROD = { '臺股期貨': 'tx', '小型臺指期貨': 'mtx', '微型臺指期貨': 'tmf' };
const WHO = { '自營商': 'dl', '投信': 'it', '外資及陸資': 'fi' };

/** 抓近 ~30 天的期交所籌碼，回傳 Map(date → 原始欄位) */
async function fetchTaifex(from, to) {
  const day = new Map();
  const g = (d) => { if (!day.has(d)) day.set(d, {}); return day.get(d); };
  for (const r of await post(TF + 'futContractsDateDown', { queryStartDate: slash(from), queryEndDate: slash(to), commodityId: '' })) {
    const p = PROD[r[1].trim()], w = WHO[r[2].trim()]; if (!p || !w) continue;
    const x = g(iso(r[0])); x[`${p}_${w}_long`] = +r[9]; x[`${p}_${w}_short`] = +r[11]; x[`${p}_${w}_net`] = +r[13];
  }
  for (const r of await post(TF + 'callsAndPutsDateDown', { queryStartDate: slash(from), queryEndDate: slash(to), commodityId: 'TXO' })) {
    if (r[3].trim() !== '外資及陸資') continue;
    const x = g(iso(r[0])), cp = r[2].trim() === 'CALL' ? 'call' : 'put';
    x[`fi_${cp}_oi`] = +r[14]; x[`fi_${cp}_amt`] = +r[15];
  }
  const m1 = addDays(to, -30); // pcRatio／futDataDown 一次最多一個月
  for (const r of await post(TF + 'pcRatioDown', { queryStartDate: slash(m1), queryEndDate: slash(to) })) g(iso(r[0])).pc_oi = +r[6];
  for (const [c, p] of [['MTX', 'mtx'], ['TMF', 'tmf']]) {
    for (const r of await post(TF + 'futDataDown', { down_type: '1', commodity_id: c, queryStartDate: slash(m1), queryEndDate: slash(to) })) {
      if (r[17]?.trim() !== '一般' || !/^\d{6}$/.test(r[2].trim()) || r[11].trim() === '-') continue;
      const x = g(iso(r[0])); x[`${p}_oi`] = (x[`${p}_oi`] || 0) + +r[11];
    }
  }
  return day;
}

/** 證交所現貨三大法人買賣超（億元）；沒資料回 null */
async function fetchTwse(date) {
  const r = await fetch(`https://www.twse.com.tw/rwd/zh/fund/BFI82U?type=day&dayDate=${date.replace(/-/g, '')}&response=json`, {
    headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(20e3),
  });
  const j = await r.json();
  if (j.stat !== 'OK' || !j.data) return null;
  const v = (re) => j.data.filter((x) => re.test(x[0])).reduce((s, x) => s + Number(String(x[3]).replace(/,/g, '')), 0) / 1e8;
  return { fi: v(/^外資/), it: v(/^投信/), dl: v(/^自營商/), total: v(/^合計/) };
}

function derive(dates, day) {
  const out = [];
  let prev = null;
  for (const d of dates) {
    const x = day.get(d);
    if (x.tx_fi_net == null) continue;
    const retail = (p) => {
      if (!x[`${p}_oi`]) return null;
      const L = x[`${p}_fi_long`] + x[`${p}_it_long`] + x[`${p}_dl_long`], S = x[`${p}_fi_short`] + x[`${p}_it_short`] + x[`${p}_dl_short`];
      const oi = x[`${p}_oi`], long = oi - L, short = oi - S;
      return { long, short, net: long - short, ratio: +((100 * (long - short)) / oi).toFixed(2), oi };
    };
    const row = {
      d, fi_tx: x.tx_fi_net, inst_tx: x.tx_fi_net + x.tx_it_net + x.tx_dl_net,
      fi_call: x.fi_call_oi ?? null, fi_put: x.fi_put_oi ?? null,
      fi_opt_amt: x.fi_call_amt != null ? +((x.fi_call_amt - x.fi_put_amt) / 1e5).toFixed(2) : null, // 千元→億元
      pc: x.pc_oi ?? null, mtx: retail('mtx'), tmf: retail('tmf'),
    };
    if (prev) {
      row.d_fi_tx = row.fi_tx - prev.fi_tx;
      if (row.fi_call != null && prev.fi_call != null) { row.d_fi_call = row.fi_call - prev.fi_call; row.d_fi_put = row.fi_put - prev.fi_put; }
      for (const p of ['mtx', 'tmf']) if (row[p] && prev[p]) { row[p].d_net = row[p].net - prev[p].net; row[p].prev_ratio = prev[p].ratio; }
      if (prev.pc != null) row.prev_pc = prev.pc;
    }
    out.push(row);
    prev = row;
  }
  return out;
}

export class ChipTracker {
  constructor(dataDir) { this.file = path.join(dataDir, 'chips.json'); this.rows = []; this.cash = {}; this.at = 0; this.error = null; }
  async load() {
    try { const j = JSON.parse(await fs.readFile(this.file, 'utf8')); this.rows = j.rows || []; this.cash = j.cash || {}; } catch {}
  }
  /** 平日 15:00 後每 20 分鐘抓一次直到拿到當天資料；其他時間每 6 小時 */
  async refresh(log = () => {}) {
    const now = taipeiNow(), wd = new Date(now.date + 'T00:00:00Z').getUTCDay();
    const have = this.rows.at(-1)?.d === now.date && this.cash[now.date];
    const waiting = wd >= 1 && wd <= 5 && now.min >= 15 * 60 && !have;
    if (Date.now() - this.at < (waiting ? 20 * 60e3 : 6 * 3600e3)) return false;
    this.at = Date.now();
    try {
      const day = await fetchTaifex(addDays(now.date, -45), now.date);
      const dates = [...day.keys()].sort();
      const rows = derive(dates, day);
      if (rows.length) this.rows = rows.slice(-30);
      for (const d of this.rows.slice(-2).map((r) => r.d)) {
        if (this.cash[d]) continue;
        const c = await fetchTwse(d).catch((e) => (log('證交所三大法人：', e.message), null));
        if (c) this.cash[d] = c;
      }
      for (const k of Object.keys(this.cash)) if (k < addDays(now.date, -60)) delete this.cash[k];
      this.error = null;
      await fs.writeFile(this.file, JSON.stringify({ rows: this.rows, cash: this.cash }));
      log(`籌碼更新到 ${this.rows.at(-1)?.d}`);
      return true;
    } catch (e) { this.error = e.message; this.at = Date.now() - 6 * 3600e3 + 5 * 60e3; log('籌碼錯誤（5 分鐘後重試）：', e.message); return false; }
  }
  view() {
    const last = this.rows.at(-1);
    if (!last) return null;
    return {
      date: last.d, last, cash: this.cash[last.d] || null,
      series: this.rows.slice(-20).map((r) => ({ d: r.d, fi_tx: r.fi_tx, tmf: r.tmf?.ratio ?? null, mtx: r.mtx?.ratio ?? null, pc: r.pc })),
      error: this.error,
    };
  }
}
