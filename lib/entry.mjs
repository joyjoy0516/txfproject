// 雙週期進場評估：30 分 K 定方向（純價格結構，不用均線）＋ 5 分 K 評進場位置
//   方向：30 分 K 擺盪高低點（左右各 2 根）。高點、低點都墊高＝多頭結構；都下移＝空頭結構；其他＝盤整
//         多頭結構但現價跌破最近擺盪低點（空頭則漲破最近高點）＝結構被破壞，視為盤整
//   位置：以 5 分 K 與 30 分 K 的壓力支撐（levels.mjs）為準
//         做多：停損＝最近支撐下方 0.25 ATR，且至少離進場價 1.2 ATR；目標＝上方第一個壓力（距離至少 0.25 ATR）；做空反之
//   評分（滿分 10）：方向 3＋盈虧比 3＋區間位置 2＋時段 2
//   （第一版的「止穩／止漲訊號」回測反而讓結果變差，已拿掉；改成避開開盤與美股開盤時段）
// 回測：最近 3 年（富邦歷史 1 分 K＋主機每天累積的逐筆資料），每根 5 分 K 收盤假設進場，看先碰到目標還是停損（同一根都碰到算停損）
import { aggregate } from './market.mjs';
import { computeLevels } from './levels.mjs';

export const LOOK5 = 8;    // 5 分 K 取近 8 盤算壓力支撐
export const LOOK30 = 12;  // 30 分 K 取近 12 盤
const HOLD = 36;           // 回測最多持有 36 根 5 分 K（3 小時），且不跨盤
const COST = 2;            // 來回成本（點）
export const MIN_RISK = 1.2; // 停損至少離進場價幾個 ATR
export const VERSION = 2;    // 評分方式改了就加 1，回測快取會整個重算
const SIDES = ['pressure', 'short_pressure', 'short_support', 'support', 'strong_pressure', 'strong_support'];

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const r1 = (x) => Math.round(x * 10) / 10;

export function verdictOf(score) {
  if (score >= 7.5) return { label: '位置佳', level: 'good' };
  if (score >= 5.5) return { label: '位置普通', level: 'mid' };
  return { label: '不建議進場', level: 'bad' };
}

/** 擺盪高低點（左右各 k 根；右側要有 k 根已收盤 K 棒才算確認） */
export function swings(bars, k = 2) {
  const out = [];
  for (let i = k; i < bars.length - k; i++) {
    const w = bars.slice(i - k, i + k + 1);
    const b = bars[i];
    if (b.h >= Math.max(...w.map((x) => x.h)) && bars.slice(i - k, i).every((x) => x.h < b.h)) out.push({ i, t: b.t, type: 'H', p: b.h });
    if (b.l <= Math.min(...w.map((x) => x.l)) && bars.slice(i - k, i).every((x) => x.l > b.l)) out.push({ i, t: b.t, type: 'L', p: b.l });
  }
  return out;
}

/** 30 分 K 價格結構 */
export function trend30(closed30, price) {
  const sw = swings(closed30);
  const H = sw.filter((s) => s.type === 'H').slice(-2), L = sw.filter((s) => s.type === 'L').slice(-2);
  const base = { highs: H.map(({ t, p }) => ({ t, p })), lows: L.map(({ t, p }) => ({ t, p })) };
  if (H.length < 2 || L.length < 2) return { ...base, trend: 'range', label: '結構不明', note: '擺盪高低點不足' };
  const [h1, h2] = H, [l1, l2] = L;
  if (h2.p > h1.p && l2.p > l1.p) {
    if (price < l2.p) return { ...base, trend: 'range', label: '多頭結構被破壞', note: `現價跌破最近低點 ${l2.p}` };
    return { ...base, trend: 'up', label: '多頭結構', note: `高點 ${h1.p}→${h2.p}、低點 ${l1.p}→${l2.p} 都墊高` };
  }
  if (h2.p < h1.p && l2.p < l1.p) {
    if (price > h2.p) return { ...base, trend: 'range', label: '空頭結構被破壞', note: `現價漲破最近高點 ${h2.p}` };
    return { ...base, trend: 'down', label: '空頭結構', note: `高點 ${h1.p}→${h2.p}、低點 ${l1.p}→${l2.p} 都下移` };
  }
  return { ...base, trend: 'range', label: '盤整', note: `高點 ${h1.p}→${h2.p}、低點 ${l1.p}→${l2.p} 方向不一致` };
}

function prevSessionOf(bars, skey) {
  const keys = [...new Set(bars.map((b) => b.skey))];
  const prev = keys[keys.indexOf(skey) - 1];
  if (!prev) return null;
  const bs = bars.filter((b) => b.skey === prev);
  return { h: Math.max(...bs.map((b) => b.h)), l: Math.min(...bs.map((b) => b.l)), c: bs[bs.length - 1].c };
}

export function levelsOf(bars, bars1, price) {
  const last = bars[bars.length - 1];
  return computeLevels({
    price, bars30: bars, bars1, prevSession: prevSessionOf(bars, last.skey),
    sessionOpen: bars.find((b) => b.skey === last.skey)?.o,
  });
}

/** 兩個週期的壓力支撐合併成一張清單（去掉 ATR 推估的價位） */
function levelPool(lv5, lv30) {
  const seen = new Map();
  for (const [tf, lv] of [['5', lv5], ['30', lv30]]) {
    for (const side of SIDES) for (const x of lv[side] || []) {
      if (x.src.includes('ATR')) continue;
      const k = `${tf}|${x.p}`;
      if (!seen.has(k)) seen.set(k, { p: x.p, tf, strength: x.strength, src: x.src });
    }
  }
  return [...seen.values()];
}

/** 時段：日盤開盤（08:45–09:30）與美股開盤前後（21:00–23:00）回測最差 */
export function badWindow(at) {
  const h = at.slice(11, 16);
  if (h > '08:45' && h <= '09:30') return '日盤剛開盤（08:45–09:30）';
  if (h > '21:00' && h <= '23:00') return '美股開盤前後（21:00–23:00）';
  return null;
}

/**
 * 單一方向的進場評估
 * @param {object} p { dir: 1 做多／-1 做空, price, at: 進場時間 'YYYY-MM-DD HH:MM', closed5: 已收盤 5 分 K, tr: trend30(), lv5, lv30 }
 */
export function evaluate({ dir, price, at, closed5, tr, lv5, lv30 }) {
  const atr = Math.max(5, lv5.atr || 0);
  const pool = levelPool(lv5, lv30);
  const buf = Math.max(5, Math.round(atr * 0.25));
  // 做多：防守＝下方最近支撐、目標＝上方第一個壓力；做空反之
  const behind = pool.filter((l) => dir * (price - l.p) >= 0 && Math.abs(price - l.p) <= atr * 4).sort((a, b) => dir * (b.p - a.p));
  const ahead = pool.filter((l) => dir * (l.p - price) >= buf && Math.abs(l.p - price) <= atr * 6).sort((a, b) => dir * (a.p - b.p));
  const recent = closed5.slice(-12);
  let guard = behind[0], guardEst = false;
  if (!guard) { // 附近沒有支撐／壓力：改用近 12 根 5 分 K 的低點／高點
    guardEst = true;
    guard = { p: dir > 0 ? Math.min(...recent.map((b) => b.l)) : Math.max(...recent.map((b) => b.h)), tf: '5', strength: 0, src: ['RECENT'] };
  }
  let target = ahead[0], targetEst = false;
  if (!target) { targetEst = true; target = { p: Math.round(price + dir * atr * 2), tf: '5', strength: 0, src: ['ATR'] }; }
  // 停損：防守線外 0.25 ATR，且至少離進場價 MIN_RISK 個 ATR（回測：停損太近容易被正常波動掃掉）
  let stop = Math.round(guard.p - dir * buf), widened = false;
  if (dir * (price - stop) < atr * MIN_RISK) { stop = Math.round(price - dir * atr * MIN_RISK); widened = true; }
  const risk = Math.max(1, dir * (price - stop));
  const reward = Math.max(0, dir * (target.p - price));
  const rr = reward / risk;

  // 1. 方向（3 分）
  const aligned = (tr.trend === 'up' && dir > 0) || (tr.trend === 'down' && dir < 0);
  const against = (tr.trend === 'up' && dir < 0) || (tr.trend === 'down' && dir > 0);
  const sDir = aligned ? 3 : against ? 0 : 1.5;
  // 2. 盈虧比（3 分）：0.5 以下 0 分、2 以上滿分
  const sRR = clamp((rr - 0.5) / (2 - 0.5), 0, 1) * 3;
  // 3. 區間位置（2 分）：越靠近防守線越好
  const span = Math.abs(target.p - guard.p) || 1;
  const loc = clamp(Math.abs(price - guard.p) / span, 0, 1);
  const sLoc = (1 - loc) * 2;
  // 4. 時段（2 分）
  const bad = at ? badWindow(at) : null;
  const sTime = bad ? 0 : 2;
  const score = r1(sDir + sRR + sLoc + sTime);

  const L = dir > 0 ? { g: '支撐', t: '壓力' } : { g: '壓力', t: '支撐' };
  const parts = [
    { k: 'dir', name: '30 分 K 方向', score: sDir, max: 3,
      text: aligned ? `${tr.label}，與${dir > 0 ? '做多' : '做空'}同方向` : against ? `${tr.label}，與${dir > 0 ? '做多' : '做空'}相反（逆勢）` : `${tr.label}，方向不明確` },
    { k: 'rr', name: '盈虧比', score: r1(sRR), max: 3,
      text: `可賺 ${Math.round(reward)} 點：可賠 ${Math.round(risk)} 點＝1：${rr.toFixed(2)}${targetEst ? `（${L.t === '壓力' ? '上' : '下'}方無明確價位，目標以 2 ATR 估算）` : ''}` },
    { k: 'loc', name: '區間位置', score: r1(sLoc), max: 2,
      text: `位在${L.g} ${guard.p} 到${L.t} ${target.p} 之間的 ${Math.round(loc * 100)}% 處${loc <= 0.35 ? '，靠近防守線' : loc >= 0.65 ? '，偏向追價' : ''}` },
    { k: 'time', name: '時段', score: sTime, max: 2,
      text: bad ? `${bad}，回測這段時間進場結果最差` : '不在開盤或美股開盤的高波動時段' },
  ];
  return {
    dir, score, verdict: verdictOf(score), parts,
    entry: Math.round(price), stop, target: target.p, risk: Math.round(risk), reward: Math.round(reward), rr: r1(rr), widened,
    guard: { p: guard.p, tf: guard.tf, strength: guard.strength, src: guard.src, est: guardEst },
    goal: { p: target.p, tf: target.tf, strength: target.strength, src: target.src, est: targetEst },
  };
}

/**
 * 理想進場位置（限價單）：做多只看現價以下 3 個 ATR、做空只看現價以上 3 個 ATR，逐一假設進場，找分數最高的價位與 7.5 分以上的區間
 * 壓力支撐沿用現在的；30 分 K 結構會依假設價位重新判斷（例如跌破最近低點就不再是多頭）
 * 第一版上下都找，結果多半落在「突破後追價」的位置，回測 237 筆有 223 筆是追價單、大虧，所以只留回檔／反彈那一側
 */
export function idealZone({ dir, price, at, closed5, closed30, lv5, lv30 }) {
  const atr = Math.max(5, lv5.atr || 0);
  const step = Math.max(1, Math.round(atr / 25));
  const pts = [];
  const lo = dir > 0 ? Math.round(price - atr * 3) : Math.round(price), hi = dir > 0 ? Math.round(price) : Math.round(price + atr * 3);
  for (let p = lo; p <= hi; p += step) {
    const e = evaluate({ dir, price: p, at, closed5, tr: trend30(closed30, p), lv5, lv30 });
    pts.push({ p, e });
  }
  if (!pts.length) return null;
  const top = Math.max(...pts.map((x) => x.e.score));
  const best = pts.filter((x) => x.e.score === top).sort((a, b) => Math.abs(a.p - price) - Math.abs(b.p - price))[0];
  // 7.5 分以上、包含最佳價位的連續區間
  let zone = null;
  if (top >= 7.5) {
    const i = pts.indexOf(best);
    let lo = i, hi = i;
    while (lo > 0 && pts[lo - 1].e.score >= 7.5) lo--;
    while (hi < pts.length - 1 && pts[hi + 1].e.score >= 7.5) hi++;
    zone = { lo: pts[lo].p, hi: pts[hi].p };
  }
  const e = best.e;
  const lost = e.parts.filter((x) => x.score < x.max - 0.05).map((x) => ({ name: x.name, lost: r1(x.max - x.score), text: x.text }));
  return {
    p: best.p, dist: best.p - Math.round(price), score: e.score, verdict: e.verdict, zone,
    stop: e.stop, target: e.target, risk: e.risk, reward: e.reward, rr: e.rr, lost,
    now: zone ? price >= zone.lo && price <= zone.hi : false,
  };
}

/** 從 1 分 K 計算即時評估（給 server 每次輪詢用） */
export function entryNow({ minuteMap, price, nowKey }) {
  const all5 = aggregate(minuteMap, 5), all30 = aggregate(minuteMap, 30);
  const keep = (bars, n) => { const ks = [...new Set(bars.map((b) => b.skey))].slice(-n); return bars.filter((b) => ks.includes(b.skey)); };
  const bars5 = keep(all5, LOOK5), bars30 = keep(all30, LOOK30);
  if (bars5.length < 30 || bars30.length < 10) return null;
  const closed5 = bars5.filter((b) => b.end <= nowKey), closed30 = bars30.filter((b) => b.end <= nowKey);
  const first = bars30[0].t < bars5[0].t ? bars30[0].t : bars5[0].t;
  const bars1 = Object.keys(minuteMap).filter((k) => k >= first).sort().map((k) => ({ k, h: minuteMap[k][1], l: minuteMap[k][2], v: minuteMap[k][4] }));
  const lv5 = levelsOf(bars5, bars1.filter((m) => m.k >= bars5[0].t), price);
  const lv30 = levelsOf(bars30, bars1, price);
  const tr = trend30(closed30, price);
  const slim = (b) => ({ t: b.t, end: b.end, session: b.session, o: b.o, h: b.h, l: b.l, c: b.c });
  const pick = (lv) => Object.fromEntries(['short_pressure', 'pressure', 'short_support', 'support'].map((k) => [k, lv[k].map(({ p, strength, src }) => ({ p, strength, src }))]));
  return {
    price: Math.round(price), atr5: lv5.atr, atr30: lv30.atr, trend: tr,
    long: evaluate({ dir: 1, price, at: nowKey, closed5, tr, lv5, lv30 }),
    short: evaluate({ dir: -1, price, at: nowKey, closed5, tr, lv5, lv30 }),
    ideal: {
      long: idealZone({ dir: 1, price, at: nowKey, closed5, closed30, lv5, lv30 }),
      short: idealZone({ dir: -1, price, at: nowKey, closed5, closed30, lv5, lv30 }),
    },
    bars30: bars30.slice(-60).map(slim), bars5: bars5.slice(-72).map(slim),
    lv30: pick(lv30), lv5: pick(lv5),
  };
}

// ---------- 回測 ----------
const lowerBound = (arr, key) => { let lo = 0, hi = arr.length; while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m].k < key) lo = m + 1; else hi = m; } return lo; };
const tick = () => new Promise((r) => setTimeout(r, 20)); // 讓出 CPU，避免擋住報價輪詢（小主機很慢）

/** 追蹤進場後先碰到目標還是停損（不跨盤、最多 HOLD 根） */
function outcome(bars5, i, e) {
  const sk = bars5[i].skey;
  const costR = COST / e.risk;
  for (let j = i + 1; j < bars5.length && j <= i + HOLD && bars5[j].skey === sk; j++) {
    const b = bars5[j];
    if (e.dir > 0 ? b.l <= e.stop : b.h >= e.stop) return { res: 'stop', r: -1 - costR };
    if (e.dir > 0 ? b.h >= e.target : b.l <= e.target) return { res: 'target', r: e.rr - costR };
  }
  let j = i;
  while (j + 1 < bars5.length && j + 1 <= i + HOLD && bars5[j + 1].skey === sk) j++;
  if (j === i) return null; // 盤末最後一根，沒有後續
  return { res: 'time', r: (e.dir * (bars5[j].c - e.entry)) / e.risk - costR };
}

/**
 * @param {object} byExp { 合約: 1 分 K map }
 * @param {object} opts.cache 上次的結果快取 { version, sessions: { skey: [[score, dir, res, r, t], ...] } }；
 *   已收完的盤不會再變，只補算新的盤。評分方式改了（VERSION 不同）就整個重算
 * @param {string} opts.since 只統計這天（含）之後的盤
 * @returns {Promise<{ summary, cache }>}
 */
export async function backtestEntries(byExp, { cache = null, since = '0000', log = () => {} } = {}) {
  const t0 = Date.now();
  const done = cache && cache.version === VERSION ? { ...cache.sessions } : {};
  // 每一盤用成交量最大的合約（避開換月前後的遠月）
  const vol = {};
  const series = {};
  for (const [c, m] of Object.entries(byExp)) {
    const b5 = aggregate(m, 5);
    if (!b5.length) continue;
    series[c] = b5;
    for (const b of b5) { const v = (vol[b.skey] ||= {}); v[c] = (v[c] || 0) + b.v; }
  }
  const main = Object.fromEntries(Object.entries(vol).map(([sk, v]) => [sk, Object.entries(v).sort((a, b) => b[1] - a[1])[0][0]]));
  const latest = Object.keys(main).sort().pop(); // 最新一盤可能還沒收完，每次重算
  const fresh = {};
  let n = 0;
  for (const [c, bars5] of Object.entries(series)) {
    const todo = (b) => main[b.skey] === c && b.skey >= since && (b.skey === latest || !done[b.skey]);
    if (!bars5.some(todo)) continue;
    const m = byExp[c];
    const bars30 = aggregate(m, 30);
    const bars1 = Object.keys(m).sort().map((k) => ({ k, h: m[k][1], l: m[k][2], v: m[k][4] }));
    const sk5 = [...new Set(bars5.map((b) => b.skey))];
    const sk30 = [...new Set(bars30.map((b) => b.skey))];
    let lv30Key = null, lv30 = null, j30 = 0;
    for (let i = 0; i < bars5.length; i++) {
      const b = bars5[i];
      if (!todo(b)) continue;
      fresh[b.skey] ||= [];
      const si = sk5.indexOf(b.skey);
      if (si < 3) continue; // 至少要有前 3 盤資料
      const w5 = bars5.slice(bars5.findIndex((x) => x.skey === sk5[Math.max(0, si - LOOK5 + 1)]), i + 1);
      if (w5.length < 30) continue;
      while (j30 < bars30.length && bars30[j30].end <= b.end) j30++;
      const c30 = bars30.slice(0, j30);
      if (c30.length < 10) continue;
      const s30 = sk30.indexOf(c30[c30.length - 1].skey);
      const w30 = c30.slice(c30.findIndex((x) => x.skey === sk30[Math.max(0, s30 - LOOK30 + 1)]));
      const endIdx = lowerBound(bars1, b.end);
      const price = b.c;
      // 30 分 K 壓力支撐：同一根 30 分 K 內沿用（現價只影響分組，價位本身不變）
      if (lv30Key !== w30[w30.length - 1].t) {
        lv30Key = w30[w30.length - 1].t;
        lv30 = levelsOf(w30, bars1.slice(lowerBound(bars1, w30[0].t), endIdx), price);
      }
      const tr = trend30(w30, price);
      const lv5 = levelsOf(w5, bars1.slice(lowerBound(bars1, w5[0].t), endIdx), price);
      const lv30r = regroup(lv30, price);
      for (const dir of [1, -1]) {
        const e = evaluate({ dir, price, at: b.end, closed5: w5, tr, lv5, lv30: lv30r });
        const o = outcome(bars5, i, e);
        if (o) fresh[b.skey].push([e.score, dir, o.res === 'target' ? 1 : o.res === 'stop' ? -1 : 0, Math.round(o.r * 1000) / 1000, b.t]);
      }
      if (++n % 4 === 0) await tick();
    }
  }
  const sessions = {};
  for (const [sk, v] of Object.entries({ ...done, ...fresh })) if (sk >= since) sessions[sk] = v;
  const trades = Object.values(sessions).flat().map(([score, dir, res, r, d]) => ({ score, dir, res, r, d }));

  const tiers = [
    { label: '7.5 分以上（位置佳）', min: 7.5, max: 99 },
    { label: '5.5–7.4 分（普通）', min: 5.5, max: 7.5 },
    { label: '5.5 分以下（不建議）', min: -1, max: 5.5 },
  ];
  const sum = (ts) => {
    if (!ts.length) return { n: 0 };
    const hit = ts.filter((t) => t.res === 1).length, stop = ts.filter((t) => t.res === -1).length;
    return { n: ts.length, hit: Math.round((100 * hit) / ts.length), stop: Math.round((100 * stop) / ts.length), avgR: Math.round((100 * ts.reduce((s, t) => s + t.r, 0)) / ts.length) / 100 };
  };
  const by = (f) => tiers.map((x) => ({ label: x.label, ...sum(trades.filter((t) => f(t) && t.score >= x.min && t.score < x.max)) }));
  const ds = trades.map((t) => t.d).sort();
  const summary = {
    version: VERSION, from: ds[0]?.slice(0, 10) ?? null, to: ds.at(-1)?.slice(0, 10) ?? null,
    sessions: Object.keys(sessions).filter((k) => k.endsWith('|day')).length, // 交易日數（以日盤計）
    hold: HOLD, cost: COST, min_risk: MIN_RISK,
    all: sum(trades), tiers: by(() => true), long: by((t) => t.dir > 0), short: by((t) => t.dir < 0),
    at: new Date().toISOString(), ms: Date.now() - t0,
  };
  log(`進場評估回測：${summary.all.n} 筆（${summary.from}～${summary.to}，${summary.sessions} 個交易日），新算 ${Object.keys(fresh).length} 盤，${(summary.ms / 1000).toFixed(1)} 秒`);
  return { summary, cache: { version: VERSION, sessions } };
}

/** 30 分 K 價位依新現價重新分上下（同一根 30 分 K 內沿用價位，只更新距離） */
function regroup(lv, price) {
  const all = [];
  for (const side of SIDES) for (const x of lv[side] || []) all.push(x);
  const uniq = [...new Map(all.map((x) => [x.p, x])).values()];
  const up = uniq.filter((x) => x.p > price), dn = uniq.filter((x) => x.p < price);
  return { atr: lv.atr, pressure: up, short_pressure: [], short_support: [], support: dn, strong_pressure: [], strong_support: [] };
}
