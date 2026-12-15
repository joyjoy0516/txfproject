// 夜盤兩個新策略（2026-12-07 上線；研究：research/night_search_2026.mjs、final_2026.mjs，只測 2026）
//   季線多（nl，取代美股開盤後轉強做多）：當天日盤收盤在季線（日 K MA60）之上；22:00 前一分鐘（21:59 收盤）價格同時高於夜盤 VWAP 和日盤收盤
//     → 22:00 開盤做多；停損＝進場價 −1.5%；浮盈 1 倍停損距離後移保本；沒被停損就抱到隔天 08:45 開盤賣（開盤跳空穿過停損也用開盤價）
//     2026 回測：84 筆、勝率 61%、PF 1.76、+7,086 點（1 口）；每筆 2 萬風險最多 5 口：+23.4 萬、單晚最大虧 −1.97 萬
//   23:00 偏弱空（ns）：22:59 收盤價格同時低於夜盤 VWAP 和日盤收盤 → 23:00 開盤做空；停損＝進場價 +1%；浮盈 1R 移保本；04:59 夜盤收盤出場
//     2026 回測：74 筆、勝率 47%、PF 2.70、+7,397 點（1 口）；每筆 2 萬風險最多 5 口：+30.4 萬、近 2 月 +13.7 萬、單晚最大虧 −1.97 萬
//   急跌反彈多（nb，2026-12-07 加）：夜盤最低點比當天日盤收盤低 ≥1% 後，1 分 K 收盤離夜盤最低 ≥400 點（由下往上穿過）→ 下一分鐘開盤做多
//     停損＝進場價 −250（最近 31 分鐘低點 −2 比較近就用它，至少 20 點）；停利＝進場價 +350（2026-12-10 由 +300 改，research/sysA_nb_review_2026.mjs）；沒碰到就 04:59 收盤出；不移保本
//     2026 回測（research/night_bounce_2026.mjs，每晚 1 次）：63 筆、勝率 49%、+1,927 點（1 口）；每筆 2 萬風險最多 15 口：+15.8 萬、單晚最大虧 −2.0 萬
//     2026-12-08 改：23:00 空單還沒出場時不做（12/07 兩筆一起停損後檢討，research/night_fix_2026.mjs）
//       改後 48 筆、勝率 52%、+1,823 點、+14.8 萬；和 23:00 空合計 +49.7 → +48.7 萬，近 2 月 +25.1 → +26.6 萬，兩筆都虧 10 → 5 晚
//     和 23:00 偏弱空方向相反，同晚出手時互相抵銷：夜盤合計最大回落 −17.2 萬 → −10.0 萬（各做各的；試過「出現時先平空單」沒有比較好）
//     2026-12-09 改（research/ns_improve_2026.mjs、ns_improve2_2026.mjs；12/7、12/8 連虧後檢討）：
//       ① 移保本後改追蹤停損：停損跟著夜盤最低點走，維持在最低點 +1R（不會比進場價高）
//       ② 22:59 收盤比 22:00 開盤低（23:00 前一小時一路跌、追在低點）→ 口數減半（half:true，網頁算口數時 ÷2）
//       2026 回測：76 筆、勝率 57%、PF 3.16、+9,822 點；每筆 2 萬（跌時半倉）+37.2 萬、最大回落 −3.9 → −1.7 萬、正月份 7 → 9/12
//   每晚各最多 1 筆；每筆扣 6 點；只用已收盤的 1 分 K；已出場的單寫進 data/night-mods.json（含 risk，網頁照使用者本金算口數）
import fs from 'node:fs/promises';
import path from 'node:path';
import { volRegime } from './gapvwap.mjs';

const LAUNCH = '2026-12-07';
// 美股開盤前順勢（np，2026-12-16 上線；研究 research/night_pre_us_hv2_2026.mjs、np_seed.mjs）
//   只在「極端波動」（近 20 個日盤平均振幅 ≥2%，和 gapvwap VOL_EXTREME 同一個量）時做：
//   日盤（08:45 開 → 13:44 收）跌 ≥1% → 15:00 開盤做空；漲 ≥1% → 做多
//   停損＝進場價 ±1%；浮盈 1R 移保本，之後追蹤（離最有利價格 1R）；沒出場就 21:29 收盤平倉（不碰美股開盤）
//   用這份程式跑（research/np_seed.mjs，每筆扣 10 點、2 萬風險最多 5 口）：2026 49 筆、勝率 67%、PF 2.29、+17.9 萬、最大回落 −2.5 萬
//   5 年：2022 −0.4（1 筆）、2023 沒有極端波動夜、2024 +2.2（3 筆）、2025 +0.6（1 筆）、2026 +17.9 萬；合計 +20.3 萬
//   不分波動照做：5 年 −3.3 萬（2022 −14.3、2025 −6.9）→ 一定要有極端波動條件
const NP_LAUNCH = '2026-12-15', NP_TH = 1, NP_VOL = 2, NP_STOP = 1, NP_TRAIL = 1, NP_END = 390; // 390＝21:30
export const NP_BT = { n: 49, win: 67, pf: 2.29, tw: 179000, dd: -25000, tot5: 203000, yr: { 2022: [1, -0.4], 2023: [0, 0], 2024: [3, 2.2], 2025: [1, 0.6], 2026: [49, 17.9] }, all5: -3.3 };
const COST = 6, NS_TRAIL = 1, NL_STOP = 1.5, NS_STOP = 1.0, MA_N = 60, NB_DROP = 1, NB_UP = 400, NB_STOP = 250, NB_TP = 350;
// 季線多「賺後才做」觀察版（2026-12-15 加，research/night_afterloss.mjs，2022–2026 五年、每筆 2 萬風險最多 5 口）
export const NLF = { n: 5, all: { n: 355, tw: 168000, dd: -188000 }, take: { n: 169, win: 63, pts: 8680, avg: 51, tw: 287000, dd: -50000, worst: -20000 }, off: { n: 181, avg: -11 },
  yr: { 2022: [-4.6, 0], 2023: [1.3, 1.7], 2024: [-4, 1.4], 2025: [-1.4, 4.8], 2026: [25.4, 20.7] } };
export const NM_BT = {
  nl: { n: 84, win: 61, pf: 1.76, pts: 7086, tw: 234000, worst: -19740, from: '2026-01', to: '2026-12' },
  nb: { n: 53, win: 55, pts: 3577, tw: 286830, worst: -19620, skip: 11, from: '2026-01', to: '2026-12' }, // 停利 350（2026-12-10）
  ns: { n: 68, win: 56, pf: 3.03, pts: 8933, tw: 341800, worst: -9540, r2: 135320, from: '2026-01', to: '2026-12' }, // 2026-12-15 加 VWAP 下 50 點
};
const pad = (n) => String(n).padStart(2, '0');
const hm = (m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
const addDays = (d, n) => { const t = new Date(d + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const clock = (ord) => hm((ord + 900) % 1440); // ord：夜盤開始後第幾分鐘（15:00＝0，22:00＝420，23:00＝480，04:59＝839）

/** 夜盤 1 分 K（nd＝夜盤開始那天，lim＝只用 ord < lim 的分鐘），附 VWAP */
function nightBars(m, nd, lim) {
  const a = [];
  for (let t = 900; t < 1440 && t - 900 < lim; t++) { const b = m[`${nd} ${hm(t)}`]; if (b) a.push({ ord: t - 900, o: b[0], h: b[1], l: b[2], c: b[3], v: b[4] || 1 }); }
  for (let t = 0; t < 300 && t + 540 < lim; t++) { const b = m[`${addDays(nd, 1)} ${hm(t)}`]; if (b) a.push({ ord: t + 540, o: b[0], h: b[1], l: b[2], c: b[3], v: b[4] || 1 }); }
  let pv = 0, vv = 0; for (const x of a) { pv += (x.h + x.l + x.c) / 3 * x.v; vv += x.v; x.vw = pv / vv; }
  return a;
}
/** 季線：nd 那天（含）以前 60 個日盤收盤平均；hist 是期交所日資料，最後一天沒有就用分鐘資料的 13:44 收盤 */
function ma60(hist, m, nd, dayClose) {
  const rows = (hist || []).filter((r) => r.day?.c && r.d <= nd).map((r) => ({ d: r.d, c: r.day.c }));
  if (rows.at(-1)?.d !== nd && dayClose) rows.push({ d: nd, c: dayClose });
  if (rows.length < MA_N) return null;
  return rows.slice(-MA_N).reduce((s, r) => s + r.c, 0) / MA_N;
}
/** 從 a[i] 開盤進場，逐分鐘看停損／保本 */
function walk(a, i, dir, stopPct, trail = 0) {
  const en = a[i].o, stop = Math.round(en * (1 - dir * stopPct / 100)), risk = Math.abs(en - stop);
  const tr = { entry: en, entry_at: clock(a[i].ord), stop, init_stop: stop, risk, be_at: en + dir * risk, be: false, status: 'open' };
  if (trail) tr.trail = trail;
  let ext = en; // 進場後最有利的價格（空單＝最低、多單＝最高）
  for (let k = i; k < a.length; k++) { const x = a[k];
    if (dir === 1 ? x.l <= tr.stop : x.h >= tr.stop) { tr.status = 'closed'; tr.exit = dir === 1 ? Math.min(x.o, tr.stop) : Math.max(x.o, tr.stop); tr.exit_at = clock(x.ord); tr.exit_ord = x.ord; tr.why = !tr.be ? '停損' : tr.stop === en ? '保本' : '追蹤停損'; break; }
    ext = dir === 1 ? Math.max(ext, x.h) : Math.min(ext, x.l);
    if (!tr.be && (dir === 1 ? x.h - en : en - x.l) >= risk) { tr.be = true; tr.stop = en; tr.be_time = clock(x.ord); }
    if (trail && tr.be) tr.stop = dir === 1 ? Math.max(tr.stop, Math.round(ext - trail * risk)) : Math.min(tr.stop, Math.round(ext + trail * risk)); }
  return tr;
}
/** 美股開盤前順勢：rel＝夜盤開始後第幾分鐘（15:00 前傳 -1，結束後 Infinity） */
export function evalNp(m, nd, rel, hist) {
  const dc = m[`${nd} 13:44`]?.[3], d0 = m[`${nd} 08:45`]?.[0];
  if (!dc || !d0) return null;
  const reg = volRegime(hist, nd), vol20 = reg ? reg.vol20 : null, ret = Math.round((dc / d0 - 1) * 10000) / 100;
  const dir = ret <= -NP_TH ? -1 : ret >= NP_TH ? 1 : 0, info = { vol20, day_ret: ret, day_open: d0, day_close: dc, dir };
  if (vol20 == null || vol20 < NP_VOL) return { status: 'off', ...info };
  if (!dir) return { status: 'none', ...info };
  const a = nightBars(m, nd, Math.min(rel, NP_END));
  if (!a.length) return { status: 'pending', ...info, est_risk: Math.round(dc * NP_STOP / 100) };
  const tr = walk(a, 0, dir, NP_STOP, NP_TRAIL);
  if (tr.status === 'open' && rel >= NP_END) { tr.status = 'closed'; tr.exit = a.at(-1).c; tr.exit_at = '21:29'; tr.why = '收盤'; }
  if (tr.status === 'closed') tr.pnl = Math.round((tr.exit - tr.entry) * dir - COST); else tr.live = (a.at(-1).c - tr.entry) * dir;
  return { ...info, ...tr };
}
/** 一個夜盤的兩個策略狀態；rel＝夜盤開始後第幾分鐘（夜盤結束後傳 Infinity），nowKey 用來判斷隔天 08:45 是否已開盤 */
// 2026-12-15：23:00 偏弱空多加「22:59 收盤至少低於夜盤 VWAP 50 點」（research/ns_loosen_2026.mjs，2022–2026）
//   5 年 453 → 211 筆、+23.8 → +30.7 萬、最大回落 −15.4 → −4.3 萬；2026 +35.8 → +32.6 萬，近 2 月 +12.5 → +12.6 萬
//   離 VWAP 40～150 點都比原本好（不是剛好挑到 50）；放寬「低於日盤收盤」反而變差，不採用
export const NS_GAP = 50;
export function evalNight(m, nd, rel, price, hist) {
  const dayClose = m[`${nd} 13:44`]?.[3] ?? null;
  if (!dayClose) return null;
  const ma = ma60(hist, m, nd, dayClose), above = ma != null && dayClose > ma;
  const lim = Math.min(rel, 840), a = nightBars(m, nd, lim), last = a.at(-1);
  const done = rel >= 840;
  const base = { date: nd, day_close: dayClose, ma60: ma ? Math.round(ma) : null, above_ma: above, vwap: last ? Math.round(last.vw) : null, price };
  // 隔天 08:45 開盤（季線多出場）
  let nextOpen = null, nextDate = null;
  for (let k = 1; k <= 12; k++) { const d2 = addDays(nd, k), b = m[`${d2} 08:45`]; if (b) { nextOpen = b[0]; nextDate = d2; break; } } // 春節等長假最多 12 天
  const finish = (tr, dir, exitPx, exitAt, why) => { tr.status = 'closed'; tr.exit = exitPx; tr.exit_at = exitAt; tr.why = why; };
  // ---- 季線多 ----
  let nl;
  if (!above) nl = { status: 'off' };
  else if (lim <= 420) nl = { status: 'watch', ok: last ? last.c > last.vw && last.c > dayClose : null };
  else { const i = a.findIndex((x) => x.ord >= 420), p = a[(i < 0 ? a.length : i) - 1];
    if (!p || !(p.c > p.vw && p.c > dayClose)) nl = { status: 'none', close_2159: p?.c };
    else if (i < 0) { const stop = Math.round(price * (1 - NL_STOP / 100)); nl = { status: 'pending', entry: price, stop, risk: price - stop, close_2159: p.c }; }
    else { nl = { ...walk(a, i, 1, NL_STOP), close_2159: p.c };
      if (nl.status === 'open') {
        if (done && nextOpen != null) finish(nl, 1, nextOpen, `${nextDate.slice(5)} 08:45`, '隔天開盤');
        else if (done) nl.status = 'hold';
        else nl.live = price - nl.entry; }
      if (nl.status === 'hold') nl.live = price - nl.entry; } }
  // ---- 23:00 偏弱空 ----
  let ns;
  const o22 = a.find((x) => x.ord >= 420)?.o; // 22:00 開盤
  const nsHalf = (p) => (o22 != null && p.c < o22 ? { half: true, open_2200: o22 } : { half: false, open_2200: o22 ?? null });
  if (lim <= 480) ns = { status: 'watch', ok: last ? last.c < last.vw - NS_GAP && last.c < dayClose : null, ...(last && lim > 420 ? nsHalf(last) : {}) };
  else { const i = a.findIndex((x) => x.ord >= 480), p = a[(i < 0 ? a.length : i) - 1];
    if (!p || !(p.c < p.vw - NS_GAP && p.c < dayClose)) ns = { status: 'none', close_2259: p?.c, vwap_2259: p ? Math.round(p.vw) : null };
    else if (i < 0) { const stop = Math.round(price * (1 + NS_STOP / 100)); ns = { status: 'pending', entry: price, stop, risk: stop - price, close_2259: p.c, ...nsHalf(p) }; }
    else { ns = { ...walk(a, i, -1, NS_STOP, NS_TRAIL), close_2259: p.c, ...nsHalf(p) };
      if (ns.status === 'open') { if (done) finish(ns, -1, last.c, '04:59', '收盤'); else ns.live = ns.entry - price; } } }
  // ---- 急跌反彈多 ----
  //   2026-12-08 起：23:00 空單還沒出場時不做（這晚就不再做）
  const nsFrom = ns.entry != null ? 480 : Infinity, nsTo = ns.status === 'closed' && ns.exit_ord != null ? ns.exit_ord : Infinity;
  let nb = null, lo = Infinity, armed = true;
  for (let i = 0; i < a.length; i++) { const x = a[i]; lo = Math.min(lo, x.l);
    const up = x.c - lo >= NB_UP, deep = (dayClose - lo) / dayClose * 100 >= NB_DROP, sig = armed && up && deep; armed = !up || (armed && !sig);
    if (!sig || x.ord >= 839) continue;
    const eOrd = a[i + 1] ? a[i + 1].ord : x.ord + 1;
    if (eOrd >= nsFrom && eOrd < nsTo) { nb = { status: 'skip', signal_at: clock(x.ord + 1), low: lo, why: '23:00 空單還在' }; break; }
    const recent = Math.min(...a.slice(Math.max(0, i - 30), i + 1).map((y) => y.l)) - 2, nx = a[i + 1];
    const en = nx ? nx.o : price; let st = Math.max(en - NB_STOP, recent); if (en - st < 20) st = en - 20;
    nb = { status: nx ? 'open' : 'pending', signal_at: clock(x.ord + 1), low: lo, entry: en, entry_at: nx ? clock(nx.ord) : null, stop: Math.round(st), risk: Math.round(en - st), tp: en + NB_TP };
    if (nx) { for (let k = i + 1; k < a.length; k++) { const y = a[k];
        if (y.l <= nb.stop) { nb.status = 'closed'; nb.exit = Math.min(y.o, nb.stop); nb.exit_at = clock(y.ord); nb.exit_ord = y.ord; nb.why = '停損'; break; }
        if (y.h >= nb.tp) { nb.status = 'closed'; nb.exit = Math.max(y.o, nb.tp); nb.exit_at = clock(y.ord); nb.why = '停利'; break; } }
      if (nb.status === 'open') { if (done) finish(nb, 1, last.c, '04:59', '收盤'); else nb.live = price - nb.entry; } }
    break; }
  if (!nb) nb = done ? { status: 'none', low: lo } : { status: 'watch', low: lo, drop: Math.round((dayClose - lo) / dayClose * 10000) / 100, need: lo + NB_UP, deep: (dayClose - lo) / dayClose * 100 >= NB_DROP };
  for (const [tr, dir] of [[nl, 1], [ns, -1], [nb, 1]]) if (tr.status === 'closed') tr.pnl = Math.round((tr.exit - tr.entry) * dir - COST);
  return { ...base, nl, ns, nb, np: evalNp(m, nd, rel, hist) };
}

export class NightMods {
  constructor(dataDir) { this.file = path.join(dataDir, 'night-mods.json'); this.btFile = path.join(dataDir, 'night-mods-bt.json'); this.rec = []; this.bt = []; this.dirty = false; }
  async load() { try { this.rec = JSON.parse(await fs.readFile(this.file, 'utf8')); } catch {} try { this.bt = JSON.parse(await fs.readFile(this.btFile, 'utf8')); } catch {} }
  async save() { if (!this.dirty) return; this.dirty = false; await fs.writeFile(this.file, JSON.stringify(this.rec)).catch(() => {}); }
  keep(kind, d, t) {
    if (!t || t.status !== 'closed' || t.pnl == null || d < (kind === 'np' ? NP_LAUNCH : LAUNCH)) return; // 上線前的夜盤不補記
    const key = `${kind} ${d}`;
    if (!this.rec.some((x) => x.key === key)) { this.rec.push({ key, kind, d, entry: t.entry, exit: t.exit, entry_at: t.entry_at, exit_at: t.exit_at, why: t.why, pnl: t.pnl, risk: t.risk, stop: t.init_stop ?? t.stop, ...(t.half ? { half: true } : {}), ...(kind === 'np' ? { dir: t.dir, day_ret: t.day_ret } : {}), source: 'live' }); this.dirty = true; }
  }
  /** 現在要顯示的夜盤：夜盤中＝今晚；白天＝上一晚（季線多可能還抱著等 08:45） */
  update(m, tn, price, hist) {
    let nd = null, rel = Infinity;
    if (tn.min >= 900) { nd = tn.date; rel = tn.min - 900; } else if (tn.min < 300) { nd = addDays(tn.date, -1); rel = tn.min + 540; }
    if (!nd || !m[`${nd} 15:00`]) { nd = null; rel = Infinity; for (let k = 0; k <= 5 && !nd; k++) { const d = addDays(tn.date, -k); if (m[`${d} 15:00`] && (k > 0 || tn.min >= 900)) nd = d; } }
    // 前幾晚：補記已出場的單（伺服器重啟或 08:45 才出場的季線多）
    for (let k = 1; k <= 4; k++) { const d = addDays(nd || tn.date, -k); if (!m[`${d} 15:00`]) continue; const r = evalNight(m, d, Infinity, price, hist); if (r) { this.keep('nl', d, r.nl); this.keep('ns', d, r.ns); this.keep('nb', d, r.nb); this.keep('np', d, r.np); } }
    const cur = nd ? evalNight(m, nd, rel, price, hist) : null;
    if (cur) { this.keep('nl', nd, cur.nl); this.keep('ns', nd, cur.ns); this.keep('nb', nd, cur.nb); this.keep('np', nd, cur.np); }
    // 13:45–15:00：今晚美股開盤前順勢已經可以判斷（cur 還是上一晚）
    const npNext = tn.min >= 825 && tn.min < 900 && m[`${tn.date} 13:44`] ? evalNp(m, tn.date, -1, hist) : null;
    // 紀錄：上線（12/07）前用回測補（source 'bt'，data/night-mods-bt.json，research/nightmods_bt.mjs 產生），之後是伺服器即時記錄（'live'）
    const live = this.rec.filter((x) => x.d >= (x.kind === 'np' ? NP_LAUNCH : LAUNCH)).map((x) => ({ source: 'live', ...x })), bt = this.bt.filter((x) => x.d < (x.kind === 'np' ? NP_LAUNCH : LAUNCH));
    // 觀察：季線多「自己最近 5 筆合計 > 0 才做」（research/night_afterloss.mjs，2022–2026）；只標示，不改實際規則
    const nlAll = [...live, ...bt].filter((x) => x.kind === 'nl').sort((a, b) => a.d.localeCompare(b.d)), nlTake = {};
    nlAll.forEach((x, i) => { if (i >= NLF.n) nlTake[x.d] = nlAll.slice(i - NLF.n, i).reduce((s, y) => s + y.pnl, 0) > 0; });
    const nlLast = nlAll.slice(-NLF.n), nlSum = nlLast.reduce((s, y) => s + y.pnl, 0);
    const nlf = { ...NLF, last: nlLast.map((x) => ({ d: x.d, pnl: x.pnl })), sum: nlSum, on: nlLast.length >= NLF.n && nlSum > 0 };
    const history = ['nl', 'ns', 'nb', 'np'].flatMap((k) => [...live, ...bt].filter((x) => x.kind === k).sort((a, b) => b.d.localeCompare(a.d)).slice(0, 12).map((x) => (k === 'nl' && nlTake[x.d] != null ? { ...x, nlf: nlTake[x.d] } : x)));
    return { cur, nlf, live: rel < 840, cost: COST, nl_stop: NL_STOP, ns_stop: NS_STOP, ns_trail: NS_TRAIL, nb: { drop: NB_DROP, up: NB_UP, stop: NB_STOP, tp: NB_TP }, history, bt: NM_BT, np: { next: npNext, th: NP_TH, vol: NP_VOL, stop: NP_STOP, launch: NP_LAUNCH, bt: NP_BT } };
  }
}
