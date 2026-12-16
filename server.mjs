#!/usr/bin/env node
// 台指期 N 分 K 壓力支撐：即時伺服器（BAR_MIN 預設 10 分）
//   node scripts/txf-30m-dashboard/server.mjs   → http://localhost:8730
import http from 'node:http';
import zlib from 'node:zlib';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  taipeiNow, addDays, nearMonth, activeSession, loadDailyFile, fetchMis, aggregate, hm, PRODUCT, DAILY_SUB, LIVE_PREFIX,
} from './lib/market.mjs';
import { computeLevels } from './lib/levels.mjs';
import { computeRating } from './lib/rating.mjs';
import { loadVixDaily, loadVixIntraday, computeFear, loadVixLive } from './lib/vix.mjs';
import { UsVixTracker } from './lib/usvix.mjs';
import { NqTracker } from './lib/nq.mjs';
import { DxyTracker } from './lib/dxy.mjs';
import { loadTxHistory } from './lib/history.mjs';
import { LivePredictor } from './lib/predict-live.mjs';
import { NightTracker, nightPaths } from './lib/nightcast.mjs';
import { ChipTracker } from './lib/chips.mjs';
import { analyzePosition } from './lib/position.mjs';
import { NewsTracker } from './lib/news.mjs';
import { GapSignal } from './lib/gapsignal.mjs';
import { GapVwap } from './lib/gapvwap.mjs';
import { evalBounce } from './lib/bounce.mjs';
import { VolMods } from './lib/volmods.mjs';
import { ExtMods } from './lib/extmods.mjs';
import { ShortZone } from './lib/shortzone.mjs';
import { hourRange } from './lib/hourrange.mjs';
import { MySystem, positionAdvice } from './lib/mysys.mjs';
import { withPreopen } from './lib/preopen.mjs';
import { OvernightLong } from './lib/overnight.mjs';
import { NightMods } from './lib/nightmods.mjs';
import { Push } from './lib/push.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
// 網頁版本：public/index.html 的修改時間（每 15 秒檢查一次）；網頁發現版本變了就自動重新整理
let uiVer = null;
const checkUi = () => fs.stat(path.join(ROOT, 'public', 'index.html')).then((st) => { uiVer = Math.round(st.mtimeMs); }).catch(() => {});
checkUi(); setInterval(checkUi, 15e3);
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
const usVix = new UsVixTracker();
const nq = new NqTracker();
const dxy = new DxyTracker();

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
let nightCache = { key: null, bt: null, v: null };
let fcCache = { key: null, hist: null, v: null };
const chipTracker = new ChipTracker(DATA);
const newsTracker = new NewsTracker(DATA);
const gapSignal = new GapSignal(DATA);
const gapVwap = new GapVwap(DATA);
const volMods = new VolMods(DATA);
const extMods = new ExtMods(DATA); // 提示・銅價夜盤多、融資急減隔天多（2026-12-16）
const ovnLong = new OvernightLong(DATA);
const nightMods = new NightMods(DATA);
const shortZone = new ShortZone(DATA);
const push = new Push(DATA, log);
let mysysGz = { json: null, gz: null };
const mySys = new MySystem(DATA, process.env.MYSYS_DAILY_DIR || path.join(DATA, DAILY_SUB));
let hrCache = { key: null, v: null };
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
  try { live[contract] = JSON.parse(await fs.readFile(path.join(DATA, `${LIVE_PREFIX}${contract}.json`), 'utf8')); }
  catch { live[contract] = {}; }
}
async function saveLive() {
  await fs.mkdir(DATA, { recursive: true });
  for (const [c, m] of Object.entries(live)) {
    // 只保留近 10 天
    const cutoff = addDays(taipeiNow().date, -10);
    for (const k of Object.keys(m)) if (k < cutoff) delete m[k];
    await fs.writeFile(path.join(DATA, `${LIVE_PREFIX}${c}.json`), JSON.stringify(m));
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

/** 一小時波動預測用：近 20 個交易日、每個日期選成交量最大的合約（換月前的近月合約成交很少、分鐘不連續），再補上記憶體裡最近幾天和即時資料 */
const hrDays = {}; // date → 主力合約分鐘資料
const pickMain = (f) => { let best = null, bv = -1; for (const [c, mm] of Object.entries(f || {})) { let v = 0; for (const x of Object.values(mm)) v += x[4]; if (v > bv) { bv = v; best = c; } } return best ? f[best] : null; };
async function loadHrDays() {
  const today = taipeiNow().date, keep = new Set();
  for (let i = 1, found = 0; i < 45 && found < 20; i++) {
    const d = addDays(today, -i), dow = new Date(`${d}T00:00:00Z`).getUTCDay();
    if (dow === 0 || dow === 6) continue;
    if (!hrDays[d]) { const f = daily[d] || await loadDailyFile(DATA, d).catch(() => null); const mm = pickMain(f); if (mm && Object.keys(mm).length) hrDays[d] = mm; }
    if (hrDays[d]) { keep.add(d); found++; }
  }
  for (const d of Object.keys(hrDays)) if (!keep.has(d)) delete hrDays[d];
}
function mainMinutes(contract) {
  const out = {};
  for (const d of Object.keys(hrDays).sort()) Object.assign(out, hrDays[d]);
  for (const d of Object.keys(daily).sort()) { const mm = pickMain(daily[d]); if (mm && !hrDays[d]) Object.assign(out, mm); }
  for (const [k, v] of Object.entries(live[contract] || {})) if (!(k in out)) out[k] = v;
  return out;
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
  try {
    // 早盤預測只在固定時間點算（VM 很慢，不再每 5 秒算）：
    //   開盤前 05:00／05:05／08:40；日盤 08:45／08:50／13:30；收盤後 13:45／13:50；夜盤每小時（整點＋過 2 分）
    const tn = taipeiNow(), m = tn.min;
    let ph;
    if (m >= 300 && m < 525) ph = `pre-${m < 305 ? 'a' : m < 520 ? 'b' : 'c'}`;
    else if (m >= 525 && m < 825) ph = `day-${m < 530 ? 'a' : m < 810 ? 'b' : 'c'}`;
    else if (m >= 825 && m < 900) ph = `after-${m < 830 ? 'a' : 'b'}`;
    else ph = `night-${Math.floor(m / 60)}-${m % 60 >= 2}`;
    const fk = `${tn.date}|${ph}|${session}`;
    if (fcCache.key !== fk || fcCache.hist !== predictor.hist) {
      const v = predictor.update(merged, contract, session);
      if (v) v.calc_at = nowKey.slice(11, 16);
      fcCache = { key: v ? fk : null, hist: predictor.hist, v };
    }
    forecast = fcCache.v;
  } catch (e) { log('預測錯誤：', e.message); }
  let night = null;
  try {
    // 夜盤每小時判斷：一小時算一次（整點、整點過 2 分鐘補一次防資料晚到），換盤或重新訓練時也重算
    const tn = taipeiNow();
    const nk = `${session}|${tn.date}|${Math.floor(tn.min / 60)}|${tn.min % 60 >= 2}`;
    if (nightCache.key !== nk || nightCache.bt !== nightTracker.bt) {
      const nm = session === 'night' ? (tn.min - 900 + 1440) % 1440 : null;
      const v = nightTracker.update({ [contract]: merged }, nm, nowKey);
      if (v?.current) v.current.calc_at = nowKey.slice(11, 16);
      nightCache = { key: nk, bt: nightTracker.bt, v };
    }
    night = nightCache.v;
  } catch (e) { log('夜盤追蹤錯誤：', e.message); }
  let gap = null;
  let gapv = null;
  try { const tn = taipeiNow(); gap = gapSignal.update(merged, tn.date, tn.min, price, tn.dow >= 1 && tn.dow <= 5); gapv = gapVwap.update(merged, tn.date, tn.min, price, gap, predictor.hist); } catch (e) { log('跳空訊號錯誤：', e.message); }
  let bw = null;
  try { const tn = taipeiNow(); bw = evalBounce(merged, tn.date, tn.min, price, gap); } catch (e) { log('反彈觀察錯誤：', e.message); }
  let ext = null;
  try { ext = extMods.update(merged, taipeiNow(), price); } catch (e) { log('外部提示錯誤：', e.message); }
  let vm = null;
  try { vm = volMods.update(merged, taipeiNow(), price, predictor.hist); } catch (e) { log('高波動模組錯誤：', e.message); }
  let nm = null;
  try { nm = nightMods.update(merged, taipeiNow(), price, predictor.hist); } catch (e) { log('夜盤新策略錯誤：', e.message); }
  let ovn = null;
  try { ovn = ovnLong.update(merged, taipeiNow(), price); } catch (e) { log('隔夜多錯誤：', e.message); }
  let sz = null;
  try { sz = shortZone.update(merged, taipeiNow(), predictor.hist); } catch (e) { log('放空參考區錯誤：', e.message); }
  let hr = null;
  try {
    const hk = `${Object.keys(merged).length}|${nowKey}|${Boolean(session)}`;
    if (hrCache.key !== hk && shortZone.days) hrCache = { key: hk, v: hourRange(mainMinutes(contract), shortZone.days, Boolean(session)) };
    hr = hrCache.v;
  } catch (e) { log('一小時波動預測錯誤：', e.message); }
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
    bar_min: BAR_MIN, lookback_sessions: LOOKBACK_SESSIONS,
    lookback_from: bars30[0]?.t ?? null,
    forecast: (() => { try { return withPreopen(forecast, nq.pts, taipeiNow()); } catch (e) { log('08:00 NQ 更新錯誤：', e.message); return forecast; } })(), night,
    gap, gapv, bw, vm, ovn, nm, sz, hr, ext,
    bars: bars30.slice(-240).map(({ t, end, session, o, h, l, c, v }) => ({ t, end, session, o, h, l, c, v })),
    // 盤勢線圖：最近 5 個交易日（10 盤）的 30 分 K，另多帶 2 盤給 MA20／布林暖身
    chart5d: (() => { try {
      const ks = Object.keys(merged).sort(), last = ks.at(-1); if (!last) return null;
      const cut = addDays(last.slice(0, 10), -18), sub = {};
      for (const k of ks) if (k >= cut) sub[k] = merged[k];
      const b = aggregate(sub, 30), sk = [...new Set(b.map((x) => x.skey))].slice(-12);
      return { bar_min: 30, sessions: 10, bars: b.filter((x) => sk.includes(x.skey)).map(({ t, end, session, o, h, l, c, v }) => ({ t, end, session, o, h, l, c, v })) };
    } catch (e) { log('5 日線圖錯誤：', e.message); return null; } })(),
    chips: chipTracker.view(merged),
    fear: vix.daily.length || vix.intraday ? { ...computeFear(vix.daily, vix.intraday, vix.date), error: vix.error } : null,
    usvix: usVix.view(),
    nq: nq.view(),
    dxy: dxy.view(),
    snapshots, updated_at: new Date().toISOString(), now: nowKey, poll_ms: POLL_MS, ui_ver: uiVer,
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
      let sys = null;
      try { sys = positionAdvice(mySys.update(daily, live, predictor.hist), { dir, cost, price: state.price, lots }); } catch (e) { log('部位策略建議錯誤：', e.message); }
      return send(200, { ...r, sys, price_time: state.quote_time ? `${state.now.slice(0, 10)} ${state.quote_time}` : state.now, live: state.live, session_name: state.session_name, regime_since: state.forecast.regime.since });
    } catch (e) { return send(500, { error: e.message }); }
  }
  if (url.pathname === '/api/mysys') {
    // 我的系統（模組 A）：近幾日 5 分 K、進出場點、目前狀態；資料沒變就回快取
    let body, code = 200;
    try { body = mySys.update(daily, live, predictor.hist) || { error: '資料準備中' }; } catch (e) { code = 500; body = { error: e.message }; log('我的系統錯誤：', e.message); }
    if (url.searchParams.get('lite') && body.now) {
      // 通知用：只回目前狀態＋最近幾筆交易（不含 K 棒）
      const strip = (t) => t && (({ path, ...x }) => x)(t);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ now: body.now, open: strip(body.open), trades: (body.trades || []).slice(0, 3).map(strip) }));
    }
    const json = JSON.stringify({ ...body, gap: state?.gap ?? null });
    const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', Vary: 'Accept-Encoding' };
    if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
      // 同樣內容只壓一次（約 570KB → 50KB 左右）
      if (mysysGz.json !== json) mysysGz = { json, gz: zlib.gzipSync(json, { level: 6 }) };
      res.writeHead(code, { ...headers, 'Content-Encoding': 'gzip' });
      return res.end(mysysGz.gz);
    }
    res.writeHead(code, headers);
    return res.end(json);
  }
  if (url.pathname === '/api/news') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(newsTracker.view()));
  }
  if (url.pathname === '/api/state') {
    res.writeHead(state ? 200 : 503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(state || { error: '資料準備中' }));
  }
  // ---- 手機推播 ----
  const STATIC = { '/sw.js': 'application/javascript; charset=utf-8', '/manifest.webmanifest': 'application/manifest+json', '/icon-192.png': 'image/png', '/icon-512.png': 'image/png' };
  if (STATIC[url.pathname]) {
    try { const b = await fs.readFile(path.join(ROOT, 'public', url.pathname.slice(1)));
      res.writeHead(200, { 'Content-Type': STATIC[url.pathname], 'Cache-Control': url.pathname === '/sw.js' ? 'no-cache' : 'max-age=86400' }); return res.end(b); }
    catch { res.writeHead(404); return res.end(); }
  }
  if (url.pathname.startsWith('/api/push/')) {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
    if (url.pathname === '/api/push/key') return send(200, push.view());
    if (req.method !== 'POST') return send(405, { error: 'POST only' });
    let raw = ''; for await (const c of req) { raw += c; if (raw.length > 8192) return send(413, { error: 'too large' }); }
    let j; try { j = JSON.parse(raw || '{}'); } catch { return send(400, { error: 'bad json' }); }
    try {
      if (url.pathname === '/api/push/sub') return send(200, push.subscribe(j));
      if (url.pathname === '/api/push/unsub') return send(200, push.unsubscribe(String(j.endpoint || '')));
      if (url.pathname === '/api/push/ack') return send(200, push.ack(String(j.key || '').slice(0, 120)));
      if (url.pathname === '/api/push/test') return send(200, await push.test(String(j.endpoint || '')));
    } catch (e) { return send(400, { error: e.message }); }
    return send(404, { error: 'not found' });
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
await nightTracker.loadLong();
await chipTracker.load();
await newsTracker.load();
await gapSignal.load();
await gapVwap.load();
await volMods.load();
await extMods.load();
setTimeout(() => { const f = () => { const tn = taipeiNow(); extMods.refreshCu(tn, log).catch(() => {}); extMods.refreshMg(tn, log).catch(() => {}); }; f(); setInterval(f, 60e3); }, 50e3); // 銅價（Yahoo）、融資（證交所）
await ovnLong.load();
await nightMods.load();
await shortZone.load();
await push.load().catch((e) => log('推播載入失敗：', e.message));
await mySys.load().catch((e) => log('我的系統載入失敗：', e.message));
setInterval(() => mySys.load().catch(() => {}), 3600e3);
setInterval(() => { gapSignal.save(); gapVwap.save(); volMods.save(); extMods.save(); ovnLong.save(); nightMods.save(); shortZone.save(); }, 60e3);
newsTracker.refresh(log); // 背景抓，不擋啟動
setInterval(() => newsTracker.refresh(log), 60 * 60e3); // 時事一小時更新一次
chipTracker.refresh(log); // 背景抓，不擋啟動
setInterval(() => chipTracker.refresh(log), 5 * 60e3);
usVix.refresh(log);
setInterval(() => usVix.refresh(log), 60e3);
setTimeout(() => { nq.refresh(log); setInterval(() => nq.refresh(log), 60e3); }, 20e3); // 和 VIX 錯開，降低 Yahoo 限流
setTimeout(() => { dxy.refresh(log); setInterval(() => dxy.refresh(log), 120e3); }, 40e3); // 美元指數：每 2 分鐘，和 VIX、NQ 錯開
setInterval(() => refreshNightTraining(), 30 * 60e3);
refreshHistory(); // 背景下載，不擋啟動
setInterval(() => refreshHistory(), 10 * 60e3);
log('回補期交所逐筆成交資料…');
lastBackfill = Date.now();
await backfill();
await loadHrDays().catch((e) => log('一小時波動資料載入失敗：', e.message));
setInterval(() => loadHrDays().catch(() => {}), 3600e3);
await tick();
// 手機推播：每 30 秒看要不要發；進場訊號沒按收到就每 30 秒重送
setInterval(async () => { try { let Y = null; try { Y = mySys.update(daily, live, predictor.hist); } catch {} await push.run(state, Y, taipeiNow()); } catch (e) { log('推播錯誤：', e.message); } }, 30e3);
setInterval(() => push.repeat().catch((e) => log('推播重送錯誤：', e.message)), 10e3);
server.listen(PORT, () => log(`台指期 ${BAR_MIN} 分 K 壓力支撐 → http://localhost:${PORT}`));
process.on('SIGINT', async () => { await saveLive().catch(() => {}); process.exit(0); });
