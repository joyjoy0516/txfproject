#!/usr/bin/env node
// 台指期 N 分 K 壓力支撐：即時伺服器（BAR_MIN 預設 10 分）
//   node scripts/txf-30m-dashboard/server.mjs   → http://localhost:8730
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  taipeiNow, addDays, nearMonth, activeSession, loadDailyFile, fetchMis, aggregate, hm,
} from './lib/market.mjs';
import { computeLevels } from './lib/levels.mjs';
import { computeRating } from './lib/rating.mjs';
import { loadVixDaily, loadVixIntraday, computeFear, loadVixLive } from './lib/vix.mjs';
import { loadTxHistory } from './lib/history.mjs';
import { LivePredictor } from './lib/predict-live.mjs';
import { NightTracker, nightPaths } from './lib/nightcast.mjs';
import { ChipTracker } from './lib/chips.mjs';
import { analyzePosition } from './lib/position.mjs';
import { NewsTracker } from './lib/news.mjs';
import { GapSignal } from './lib/gapsignal.mjs';
import { GapVwap } from './lib/gapvwap.mjs';
import { entryNow, backtestEntries, VERSION as ENTRY_VERSION } from './lib/entry.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(ROOT, 'data');
const PORT = Number(process.env.PORT || 8730);
const POLL_MS = Number(process.env.POLL_MS || 5000);
const BAR_MIN = Number(process.env.BAR_MIN || 10);
const LOOKBACK_SESSIONS = BAR_MIN >= 15 ? 12 : BAR_MIN >= 5 ? 8 : 4; // 30 分約 6 個交易日；10 分約 4 個交易日；1 分最近 4 盤
const BACKFILL_DAYS = 6;
const SESSION_NAME = { day: '日盤', night: '夜盤' };

const log = (...a) => console.log(new Date().toLocaleTimeString('zh-TW', { hour12: false, timeZone: 'Asia/Taipei' }), ...a);
const fmtNow = () => { const n = taipeiNow(); return `${n.date} ${hm(n.min)}`; };

const daily = {};   // date → { contract → minuteMap }
const live = {};    // contract → minuteMap（MIS）
let quote = null;   // 最近一次 MIS 報價
let quoteAt = 0;
let lastError = null;
let state = null;
const snapCache = new Map();
const clients = new Set();
const vix = { daily: [], intraday: null, date: null, dailyAt: 0, intraAt: 0, error: null };

// ---------- 早盤預測（期交所歷史日資料，每小時更新本月） ----------
const predictor = new LivePredictor(DATA, log);
let histAt = 0, histBusy = false;
async function refreshHistory() {
  if (histBusy || Date.now() - histAt < 3600e3) return;
  histBusy = true;
  try {
    const h = await loadTxHistory(DATA, 37, { log });
    if (h.length > 300) { predictor.setHistory(h); histAt = Date.now(); log(`歷史日資料 ${h.length} 天（${h[0].d}～${h.at(-1).d}），回測完成`); refreshNightTraining(true); }
  } catch (e) { log('歷史日資料失敗：', e.message); histAt = Date.now() - 3000e3; }
  finally { histBusy = false; }
}

// ---------- 夜盤進行中更新（近 30 個交易日逐筆資料回測，每 3 小時更新） ----------
const nightTracker = new NightTracker(DATA, log);
const chipTracker = new ChipTracker(DATA);
const newsTracker = new NewsTracker(DATA);
const gapSignal = new GapSignal(DATA);
const gapVwap = new GapVwap(DATA);
let nightAt = 0, nightBusy = false;
async function refreshNightTraining(force = false) {
  if (nightBusy || !predictor.hist || (!force && Date.now() - nightAt < 3 * 3600e3)) return;
  nightBusy = true;
  try {
    const byExp = {};
    const today = taipeiNow().date;
    for (let i = 1; i <= 50; i++) {
      const d = addDays(today, -i), dw = new Date(`${d}T00:00:00Z`).getUTCDay();
      if (dw === 0 || dw === 6) continue;
      const f = daily[d] || await loadDailyFile(DATA, d).catch(() => null);
      if (f) for (const [e, m] of Object.entries(f)) Object.assign((byExp[e] ||= {}), m);
    }
    for (const [c, m] of Object.entries(live)) { byExp[c] ||= {}; for (const [k, v] of Object.entries(m)) if (!byExp[c][k]) byExp[c][k] = v; }
    const paths = nightPaths(byExp);
    nightTracker.setTraining(paths, predictor.hist);
    nightAt = Date.now();
    log(`夜盤回測：${nightTracker.bt.nights} 個夜盤（${nightTracker.bt.from}～${nightTracker.bt.to}）`);
  } catch (e) { log('夜盤回測失敗：', e.message); nightAt = Date.now() - 2.5 * 3600e3; }
  finally { nightBusy = false; }
}

// ---------- 雙週期進場評估回測（最近 3 年；每 6 小時更新） ----------
// 已收完的盤結果存在 entry-bt-cache.json（2023/11 起的部分是用富邦歷史 1 分 K 在本機算好上傳的），
// 這裡只讀最近 40 天的逐筆資料補算新的盤，避免小主機記憶體不夠
let entryBt = null, entryBtAt = 0, entryBtBusy = false;
const entryCache = { v: null, key: null };
const ENTRY_BT_FILE = path.join(DATA, 'entry-bt.json');
const ENTRY_CACHE_FILE = path.join(DATA, 'entry-bt-cache.json');
async function refreshEntryBt() {
  if (entryBtBusy || Date.now() - entryBtAt < 6 * 3600e3) return;
  entryBtBusy = true;
  try {
    const since = addDays(taipeiNow().date, -365 * 3);
    const byExp = {};
    const files = (await fs.readdir(path.join(DATA, 'daily')).catch(() => []))
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f) && f.slice(0, 10) >= addDays(taipeiNow().date, -40)).sort();
    for (const f of files) {
      const d = f.slice(0, 10);
      const day = daily[d] || await loadDailyFile(DATA, d).catch(() => null);
      if (day) for (const [e, m] of Object.entries(day)) Object.assign((byExp[e] ||= {}), m);
    }
    for (const [c, m] of Object.entries(live)) { byExp[c] ||= {}; for (const [k, v] of Object.entries(m)) if (!byExp[c][k]) byExp[c][k] = v; }
    const cache = JSON.parse(await fs.readFile(ENTRY_CACHE_FILE, 'utf8').catch(() => 'null'));
    const r = await backtestEntries(byExp, { cache, since, log });
    entryBt = r.summary;
    entryBtAt = Date.now();
    await fs.writeFile(ENTRY_CACHE_FILE, JSON.stringify(r.cache)).catch((e) => log('回測快取存檔失敗', e.message));
    await fs.writeFile(ENTRY_BT_FILE, JSON.stringify(entryBt)).catch(() => {});
  } catch (e) { log('進場評估回測失敗：', e.message); entryBtAt = Date.now() - 5 * 3600e3; }
  finally { entryBtBusy = false; }
}

// ---------- 恐慌指數（台指VIX） ----------
async function refreshVix(session) {
  const now = taipeiNow();
  try {
    if (Date.now() - vix.dailyAt > 30 * 60e3) {
      const d = await loadVixDaily(DATA);
      if (d.length) { vix.daily = d; vix.dailyAt = Date.now(); }
    }
    // 日盤（09:00 起）每 15 秒抓 MIS 即時 VIXTWN；收盤後 MIS 仍保留當日資料，直到隔日開盤
    const dayLive = session === 'day' && now.min >= 9 * 60;
    if (Date.now() - (vix.liveAt || 0) > (dayLive ? 15e3 : 10 * 60e3)) {
      vix.liveAt = Date.now();
      const lv = await loadVixLive().catch((e) => (log('MIS VIX：', e.message), null));
      if (lv && lv.date === now.date) { vix.intraday = lv.pts; vix.date = lv.date; vix.liveDate = lv.date; vix.error = null; return; }
    }
    if (vix.liveDate === now.date) return; // 今天已有即時資料，不用再抓檔案
    if (Date.now() - vix.intraAt > (dayLive ? 60e3 : 30 * 60e3)) {
      vix.intraAt = Date.now();
      const pts = await loadVixIntraday(now.date);
      if (pts) { vix.intraday = pts; vix.date = now.date; }
      // 假日／盤前沒有當日檔：改抓最近一個交易日的盤中檔，讓走勢圖不空白
      const lastDay = vix.daily.at(-1)?.d;
      if (!pts && lastDay && vix.date !== lastDay) {
        const back = await loadVixIntraday(lastDay);
        if (back) { vix.intraday = back; vix.date = lastDay; }
      }
    }
    vix.error = null;
  } catch (e) { vix.error = e.message; log('VIX 錯誤：', e.message); }
}

// ---------- 資料 ----------
async function backfill() {
  const today = taipeiNow().date;
  let found = 0;
  for (let i = 0; i < 25 && found < BACKFILL_DAYS + 1; i++) {
    const d = addDays(today, -i);
    const dow = new Date(`${d}T00:00:00Z`).getUTCDay();
    if (dow === 0 || dow === 6) continue;
    if (daily[d] && d !== today) { found++; continue; }
    try {
      const f = await loadDailyFile(DATA, d, { log });
      if (f && Object.keys(f).length) { daily[d] = f; found++; }
    } catch (e) { log(`回補 ${d} 失敗：${e.message}`); }
  }
}

async function loadLive(contract) {
  if (live[contract]) return;
  try { live[contract] = JSON.parse(await fs.readFile(path.join(DATA, `live-${contract}.json`), 'utf8')); }
  catch { live[contract] = {}; }
}
async function saveLive() {
  await fs.mkdir(DATA, { recursive: true });
  for (const [c, m] of Object.entries(live)) {
    // 只保留近 10 天
    const cutoff = addDays(taipeiNow().date, -10);
    for (const k of Object.keys(m)) if (k < cutoff) delete m[k];
    await fs.writeFile(path.join(DATA, `live-${c}.json`), JSON.stringify(m));
  }
}

async function pull(symbol, contract) {
  const r = await fetchMis(symbol);
  Object.assign((live[contract] ||= {}), r.bars);
  const lastKey = Object.keys(r.bars).sort().pop();
  return { ...r, lastKey };
}

// ---------- 計算 ----------
function snapshotOf(bars30, bars1, i, contract) {
  const b = bars30[i];
  const key = `${contract}|${b.t}|${b.v}|${b.c}`;
  if (snapCache.has(key)) return snapCache.get(key);
  const upto = bars30.slice(0, i + 1);
  const lv = computeLevels({
    price: b.c, bars30: upto, bars1: bars1.filter((m) => m.k < b.end),
    prevSession: prevSessionOf(upto, b.skey), sessionOpen: upto.find((x) => x.skey === b.skey)?.o,
  });
  const s = {
    t: b.t, end: b.end, session: b.session, session_name: SESSION_NAME[b.session], price: b.c,
    high: b.h, low: b.l, volume: b.v, atr: lv.atr,
    pressure: lv.pressure, short_pressure: lv.short_pressure, short_support: lv.short_support, support: lv.support,
    strong_pressure: lv.strong_pressure, strong_support: lv.strong_support, rating: slimRating(computeRating(upto, b.c)),
  };
  snapCache.set(key, s);
  return s;
}

const slimRating = (r) => r && { label: r.label, bull: r.bull, bear: r.bear, buy: r.buy, sell: r.sell, neutral: r.neutral, score: r.score, ma: r.ma, osc: r.osc, votes: r.votes };


// 評級轉換：每根已收盤 K 棒算一次評級（快取），找出標籤改變的時間點
const ratingCache = new Map();
function ratingAt(bars30, i, contract) {
  const b = bars30[i];
  const key = `${contract}|${b.t}|${b.c}|${b.v}`;
  if (!ratingCache.has(key)) {
    const r = computeRating(bars30.slice(Math.max(0, i - 299), i + 1), b.c);
    ratingCache.set(key, r && { label: r.label, bull: r.bull, score: r.score });
    if (ratingCache.size > 20000) ratingCache.delete(ratingCache.keys().next().value);
  }
  return ratingCache.get(key);
}
function transitionsOf(bars30, closedN, contract, liveRating) {
  const seq = [];
  for (let i = 0; i < closedN; i++) {
    const r = ratingAt(bars30, i, contract);
    if (r) seq.push({ i, b: bars30[i], r });
  }
  const out = [];
  for (let k = 1; k < seq.length; k++) {
    const a = seq[k - 1], c = seq[k];
    if (a.r.label === c.r.label) continue;
    out.push({
      t: c.b.end, bar: c.b.t, session_name: SESSION_NAME[c.b.session], from: a.r.label, to: c.r.label,
      up: c.r.score > a.r.score, price: c.b.c, bull: c.r.bull, bull_from: a.r.bull, idx: c.i,
    });
  }
  // 維持根數：到下一次轉換（最後一筆到最新收盤）
  out.forEach((x, j) => { x.bars = (j + 1 < out.length ? out[j + 1].idx : closedN) - x.idx; delete x.idx; });
  const lastLabel = seq.length ? seq[seq.length - 1].r.label : null;
  const pending = liveRating && lastLabel && liveRating.label !== lastLabel
    ? { from: lastLabel, to: liveRating.label, bull: liveRating.bull, up: liveRating.score > seq[seq.length - 1].r.score }
    : null;
  return { list: out.slice(-40).reverse(), pending, current: lastLabel, since: out.length ? out[out.length - 1].t : null };
}

function prevSessionOf(bars30, skey) {
  const keys = [...new Set(bars30.map((b) => b.skey))];
  const idx = keys.indexOf(skey);
  const prev = keys[idx - 1];
  if (!prev) return null;
  const bs = bars30.filter((b) => b.skey === prev);
  return { h: Math.max(...bs.map((b) => b.h)), l: Math.min(...bs.map((b) => b.l)), c: bs[bs.length - 1].c };
}

function rebuild(contract, code) {
  const merged = Object.assign({}, live[contract] || {});
  for (const d of Object.keys(daily)) Object.assign(merged, daily[d][contract] || {}); // 官方逐筆優先
  let bars30 = aggregate(merged, BAR_MIN);
  const skeys = [...new Set(bars30.map((b) => b.skey))].slice(-LOOKBACK_SESSIONS);
  bars30 = bars30.filter((b) => skeys.includes(b.skey));
  if (!bars30.length) return null;
  const first = bars30[0].t;
  const bars1 = Object.keys(merged).filter((k) => k >= first).sort()
    .map((k) => ({ k, h: merged[k][1], l: merged[k][2], v: merged[k][4] }));

  const nowKey = fmtNow();
  const session = activeSession();
  const last = bars30[bars30.length - 1];
  const forming = session && last.end > nowKey;
  const fresh = quote && Date.now() - quoteAt < 60e3 && session;
  const price = fresh && quote.price ? quote.price : last.c;
  if (forming && fresh) { last.c = price; last.h = Math.max(last.h, price); last.l = Math.min(last.l, price); }

  const lv = computeLevels({
    price, bars30, bars1, prevSession: prevSessionOf(bars30, last.skey),
    sessionOpen: bars30.find((b) => b.skey === last.skey)?.o,
  });

  const closedN = bars30.length - (forming ? 1 : 0);
  const liveRating = computeRating(bars30.slice(-300), price);
  let forecast = null;
  try { forecast = predictor.update(merged, contract, session); } catch (e) { log('預測錯誤：', e.message); }
  let night = null;
  try {
    const tn = taipeiNow();
    const nm = session === 'night' ? (tn.min - 900 + 1440) % 1440 : null;
    night = nightTracker.update({ [contract]: merged }, nm, nowKey);
  } catch (e) { log('夜盤追蹤錯誤：', e.message); }
  // 進場評估固定每 30 秒更新一次（對齊每分鐘的 :00、:30 秒）
  const e30 = `${contract}|${Math.floor(Date.now() / 30e3)}`;
  if (!entryCache.v || entryCache.key !== e30) {
    try {
      const v = entryNow({ minuteMap: merged, price, nowKey });
      entryCache.v = v && { ...v, updated: new Date().toLocaleTimeString('zh-TW', { hour12: false, timeZone: 'Asia/Taipei' }) };
    } catch (e) { log('進場評估錯誤：', e.message); }
    entryCache.key = e30;
  }
  const entry = entryCache.v;
  let gap = null;
  let gapv = null;
  try { const tn = taipeiNow(); gap = gapSignal.update(merged, tn.date, tn.min, price, tn.dow >= 1 && tn.dow <= 5); gapv = gapVwap.update(merged, tn.date, tn.min, price, gap); } catch (e) { log('跳空訊號錯誤：', e.message); }
  const snapshots = [];
  for (let i = closedN - 1; i >= Math.max(0, closedN - 30); i--) snapshots.push(snapshotOf(bars30, bars1, i, contract));

  return {
    contract, symbol: `${code}-${last.session === 'day' ? 'F' : 'M'}`,
    live: Boolean(session), forming,
    session: last.session, session_name: SESSION_NAME[last.session],
    price, ref: quote?.ref ?? null, quote_time: quote?.time ?? null,
    market_time: last.t, bar: { o: last.o, h: last.h, l: last.l, c: last.c, v: last.v, end: last.end },
    atr: lv.atr, pressure: lv.pressure, short_pressure: lv.short_pressure,
    short_support: lv.short_support, support: lv.support,
    strong_pressure: lv.strong_pressure, strong_support: lv.strong_support,
    rating: liveRating,
    transitions: transitionsOf(bars30, closedN, contract, session ? liveRating : null),
    bar_min: BAR_MIN,
    forecast, night,
    entry: entry && { ...entry, bt: entryBt },
    gap, gapv,
    bars: bars30.slice(-240).map(({ t, end, session, o, h, l, c, v }) => ({ t, end, session, o, h, l, c, v })),
    chips: chipTracker.view(),
    fear: vix.daily.length || vix.intraday ? { ...computeFear(vix.daily, vix.intraday, vix.date), error: vix.error } : null,
    snapshots, updated_at: new Date().toISOString(), now: nowKey, poll_ms: POLL_MS,
    error: lastError,
  };
}

function broadcast() {
  const msg = `data: ${JSON.stringify(state)}\n\n`;
  for (const res of clients) res.write(msg);
}

// ---------- 輪詢 ----------
let curContract = null;
let lastBackfill = 0;
async function tick() {
  const now = taipeiNow();
  const { contract, code } = nearMonth(now);
  const session = activeSession(now);
  await refreshVix(session);
  try {
    if (contract !== curContract) {
      log(`近月合約 ${contract}（${code}）`);
      curContract = contract;
      await loadLive(contract);
      // 換月或啟動時，日夜盤都抓一次，補上最近一盤
      const rs = [];
      for (const s of ['F', 'M']) rs.push(await pull(`${code}-${s}`, contract).catch((e) => (log(e.message), null)));
      const best = rs.filter(Boolean).sort((a, b) => (a.lastKey || '').localeCompare(b.lastKey || '')).pop();
      if (best) { quote = best.quote; quoteAt = Date.now(); }
    }
    if (session) {
      const r = await pull(`${code}-${session === 'day' ? 'F' : 'M'}`, contract);
      quote = r.quote; quoteAt = Date.now();
    }
    if (Date.now() - lastBackfill > 30 * 60e3) { lastBackfill = Date.now(); await backfill(); }
    lastError = null;
  } catch (e) {
    lastError = e.message;
    log('輪詢錯誤：', e.message);
  }
  const next = rebuild(contract, code);
  if (next) {
    const sig = (s) => JSON.stringify({ ...s, updated_at: 0, now: 0 });
    const changed = !state || sig(state) !== sig(next);
    state = next;
    if (changed) broadcast();
  }
  setTimeout(tick, session ? POLL_MS : 60e3);
}
setInterval(() => saveLive().catch((e) => log('存檔失敗', e.message)), 60e3);

// ---------- HTTP ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/api/stream') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 3000\n\n');
    if (state) res.write(`data: ${JSON.stringify(state)}\n\n`);
    clients.add(res);
    const hb = setInterval(() => res.write(': hb\n\n'), 20e3);
    req.on('close', () => { clearInterval(hb); clients.delete(res); });
    return;
  }
  if (url.pathname === '/api/position') {
    // 我的部位（微型台指）：?dir=1|-1&cost=34300&lots=1&loss=20000
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
    const dir = Number(url.searchParams.get('dir')), cost = Number(url.searchParams.get('cost'));
    const lots = Math.max(1, Math.min(100, Math.round(Number(url.searchParams.get('lots')) || 1)));
    const loss = Number(url.searchParams.get('loss')) || null;
    if (![1, -1].includes(dir) || !(cost > 1000 && cost < 200000)) return send(400, { error: '請輸入方向與合理的成本價' });
    if (!state || !predictor.hist || !state.forecast?.regime) return send(503, { error: '資料準備中，請稍候再試' });
    try {
      const r = analyzePosition({
        S: predictor.hist, regime: state.forecast.regime.label, startType: state.session === 'night' ? 'night' : 'day',
        price: state.price, dir, cost, lots, maxLossTwd: loss && loss > 0 ? loss : null,
      });
      return send(200, { ...r, price_time: state.quote_time ? `${state.now.slice(0, 10)} ${state.quote_time}` : state.now, live: state.live, session_name: state.session_name, regime_since: state.forecast.regime.since });
    } catch (e) { return send(500, { error: e.message }); }
  }
  if (url.pathname === '/api/news') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(newsTracker.view()));
  }
  if (url.pathname === '/api/state') {
    res.writeHead(state ? 200 : 503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(state || { error: '資料準備中' }));
  }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(await fs.readFile(path.join(ROOT, 'public', 'index.html')));
  }
  res.writeHead(404).end('not found');
});

await fs.mkdir(DATA, { recursive: true });
// ---------- 啟動時只做一次：載入存檔、設定定時更新 ----------
// （原本誤放在 saveLive() 裡，每分鐘重複執行並疊加定時器）
await predictor.load();
await nightTracker.load();
try { const b = JSON.parse(await fs.readFile(ENTRY_BT_FILE, 'utf8')); if (b.version === ENTRY_VERSION) { entryBt = b; entryBtAt = Date.parse(b.at) || 0; } } catch {}
await chipTracker.load();
await newsTracker.load();
await gapSignal.load();
await gapVwap.load();
setInterval(() => { gapSignal.save(); gapVwap.save(); }, 60e3);
newsTracker.refresh(log); // 背景抓，不擋啟動
setInterval(() => newsTracker.refresh(log), 5 * 60e3);
chipTracker.refresh(log); // 背景抓，不擋啟動
setInterval(() => chipTracker.refresh(log), 5 * 60e3);
setInterval(() => refreshNightTraining(), 30 * 60e3);
setInterval(() => refreshEntryBt(), 30 * 60e3);
refreshHistory(); // 背景下載，不擋啟動
setInterval(() => refreshHistory(), 10 * 60e3);
log('回補期交所逐筆成交資料…');
lastBackfill = Date.now();
await backfill();
await tick();
refreshEntryBt(); // 背景計算，不擋啟動
server.listen(PORT, () => log(`台指期 ${BAR_MIN} 分 K 壓力支撐 → http://localhost:${PORT}`));
process.on('SIGINT', async () => { await saveLive().catch(() => {}); process.exit(0); });
