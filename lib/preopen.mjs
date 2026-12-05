// 早盤判斷的 08:00 那斯達克開盤前更新（階段 C）
//   p_C = sigmoid(A + B·logit(p_B) + W·NQ%)；NQ% ＝ 前一夜盤收盤 05:00 → 08:00（台北）NQ=F 漲跌（%）
//   係數：research/fc_nq_preopen.mjs，網站同一套 walk-forward 階段 B 機率（2024-12～2026-12，448 天）
//   回測（前後半互相驗證）對昨收方向：05:00 定案 77.2% → 加 08:00 NQ 81.0%；週一 76.2% → 84.5%；最近 3 個月 76.7% → 78.3%
export const PRE_COEF = { A: -0.06, B: 0.83, W: 1.49 };
export const PRE_BT = { n: 448, base: 77.2, acc: 81.0, mon_base: 76.2, mon_acc: 84.5, recent_base: 76.7, recent_acc: 78.3, flips: 41, flips_right: 29 };
const sig = (z) => 1 / (1 + Math.exp(-z));
const logit = (p) => Math.log(Math.max(1e-4, p) / Math.max(1e-4, 1 - p));
const label = (p) => (p >= 0.55 ? '偏漲' : p <= 0.45 ? '偏跌' : '方向不明');
const addDays = (d, n) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const unixTw = (d, min) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10), 0, min) / 1000 - 8 * 3600;
/** 某個時間點（含）之前最近一筆 NQ 報價；相隔超過 maxGap 秒視為沒有 */
function priceAt(pts, sec, maxGap) { let v = null; for (const p of pts) { if (p.s > sec) break; if (sec - p.s <= maxGap) v = p.v; } return v; }

/**
 * forecast：predictor 的輸出；nqPts：NqTracker.pts（[{s, v}]，1 分 K）；now：taipeiNow()
 * 回傳新的 forecast（加上 current.C），不改原物件
 */
export function withPreopen(forecast, nqPts, now) {
  const c = forecast?.current;
  if (!c || !c.B || c.B.prelim || !c.B.close) return forecast;
  const t0 = unixTw(addDays(c.B.base, 1), 5 * 60);   // 前一夜盤收盤 05:00
  const t1 = unixTw(c.target, 8 * 60);                // 目標日 08:00
  const nowSec = unixTw(now.date, now.min);
  let C;
  if (nowSec < t1) C = { status: 'wait', at: '08:00' };
  else {
    const a = priceAt(nqPts || [], t0, 3 * 86400), b = priceAt(nqPts || [], t1, 3 * 3600);
    if (!a || !b) C = { status: 'nodata', at: '08:00' };
    else {
      const nqPct = (b / a - 1) * 100, p = sig(PRE_COEF.A + PRE_COEF.B * logit(c.B.close.p) + PRE_COEF.W * nqPct);
      C = { status: 'ok', at: '08:00', nq0: a, nq1: b, nq_pct: +nqPct.toFixed(2), p: +p.toFixed(3), label: label(p), flipped: (p >= 0.5) !== (c.B.close.p >= 0.5) };
    }
  }
  return { ...forecast, current: { ...c, C: { ...C, bt: PRE_BT } } };
}
