// 我的部位：依「同一種行情」的歷史類似情境，回測續抱 1／3／5 個交易日的結果
//   起點：最近一次收盤是夜盤 → 用歷史上的夜盤收盤當起點；否則用日盤收盤
//   終點：k 個交易日後的日盤收盤（同一個主力合約，換月的樣本略過）
//   以百分比換算成現價的點數，再依做多／放空算損益（每次進出扣 COST 點）
import { regimeAt } from './regime.mjs';

const COST = 6; // 微台每口來回（手續費＋稅＋滑價），和策略測試一致
export const MULT = { TX: 200, MTX: 50, TMF: 10 };
export const CONTRACT_NAME = { TX: '大台', MTX: '小台', TMF: '微台' };
const q = (xs, p) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.max(0, Math.floor(p * (s.length - 1))))]; };

function analogs(S, regime, startType, k) {
  const out = [];
  for (let t = 65; t + k < S.length; t++) {
    if (regime && regimeAt(S, t).label !== regime) continue;
    if (S[t + k].main !== S[t].main) continue;
    const start = startType === 'night' ? S[t].night?.c : S[t].day.c;
    if (!start) continue;
    // 期間最低／最高（日盤＋夜盤），算停損會不會被碰到
    let lo = Infinity, hi = -Infinity;
    for (let j = t + 1; j <= t + k; j++) { lo = Math.min(lo, S[j].day.l); hi = Math.max(hi, S[j].day.h); if (j < t + k && S[j].night) { lo = Math.min(lo, S[j].night.l); hi = Math.max(hi, S[j].night.h); } }
    if (startType === 'day' && S[t].night) { lo = Math.min(lo, S[t].night.l); hi = Math.max(hi, S[t].night.h); }
    out.push({ d: S[t].d, ret: S[t + k].day.c / start - 1, lo: lo / start - 1, hi: hi / start - 1 });
  }
  return out;
}

/**
 * @param {object} p { S, regime, startType, price, dir(+1 做多／-1 放空), cost, lots, maxLossTwd(可容許虧損金額，可省略) }；只做微型台指
 */
export function analyzePosition({ S, regime, startType, price, dir, cost, lots = 1, maxLossTwd = null }) {
  const contract = 'TMF', mult = MULT.TMF;
  // 可容許虧損（金額）→ 從成本起算的停損點數
  const maxLoss = maxLossTwd ? Math.max(1, Math.round(maxLossTwd / (mult * lots))) : null;
  const pnlNow = (price - cost) * dir;
  const stop = maxLoss ? cost - dir * maxLoss : null;
  const horizons = [1, 3, 5].map((k) => {
    const summarize = (xs) => {
      if (!xs.length) return null;
      const pnl = xs.map((x) => dir * x.ret * price - COST); // 從現在續抱的點數
      const backToCost = xs.filter((x) => (price * (1 + x.ret) - cost) * dir > 0).length / xs.length;
      const touch = stop == null ? null : xs.filter((x) => (dir > 0 ? price * (1 + x.lo) <= stop : price * (1 + x.hi) >= stop)).length / xs.length;
      const years = {};
      xs.forEach((x, i) => { const y = x.d.slice(0, 4); (years[y] ||= []).push(pnl[i]); });
      return {
        n: xs.length, win: +(pnl.filter((v) => v > 0).length / xs.length).toFixed(3),
        mean: Math.round(pnl.reduce((a, b) => a + b, 0) / xs.length), median: Math.round(q(pnl, 0.5)),
        p10: Math.round(q(pnl, 0.1)), p90: Math.round(q(pnl, 0.9)),
        back_to_cost: +backToCost.toFixed(3), stop_touch: touch == null ? null : +touch.toFixed(3),
        years: Object.fromEntries(Object.entries(years).map(([y, v]) => [y, { n: v.length, mean: Math.round(v.reduce((a, b) => a + b, 0) / v.length) }])),
      };
    };
    return { k, same: summarize(analogs(S, regime, startType, k)), all: summarize(analogs(S, null, startType, k)) };
  });

  // 歷史傾向（事先定好的規則）
  const h1 = horizons[0].same, h3 = horizons[1].same;
  const aligned = (regime === '多方' && dir > 0) || (regime === '空方' && dir < 0);
  const against = (regime === '多方' && dir < 0) || (regime === '空方' && dir > 0);
  const posYears = (h) => (h ? Object.values(h.years).filter((y) => y.n >= 5 && y.mean > 0).length : 0);
  const negYears = (h) => (h ? Object.values(h.years).filter((y) => y.n >= 5 && y.mean < 0).length : 0);
  let verdict, tone, reasons = [];
  if (!h1 || h1.n < 20) {
    verdict = '樣本不足，無法判斷'; tone = 'neutral';
    reasons.push(`這種行情的歷史樣本只有 ${h1 ? h1.n : 0} 天`);
  } else if (against && h3 && h3.mean < 0) {
    verdict = '歷史傾向：減碼或設好停損，不建議加碼'; tone = 'bad';
    reasons.push(`你的部位和目前「${regime}」行情方向相反`);
    reasons.push(`過去同樣情況續抱 3 天平均 ${h3.mean > 0 ? '+' : ''}${h3.mean} 點、勝率 ${Math.round(h3.win * 100)}%`);
  } else if (aligned && h3 && h3.mean > 0 && posYears(h3) >= 2 && negYears(h3) === 0) {
    verdict = '歷史傾向：可以續抱；加碼要控制總風險'; tone = 'good';
    reasons.push(`部位和「${regime}」行情同方向`);
    reasons.push(`過去同樣情況續抱 3 天平均 +${h3.mean} 點，且每一年都是正的`);
  } else {
    verdict = '歷史上沒有明顯優勢：依停損紀律處理，不建議加碼'; tone = 'neutral';
    reasons.push(h3 ? `過去同樣情況續抱 3 天平均 ${h3.mean > 0 ? '+' : ''}${h3.mean} 點，勝率 ${Math.round(h3.win * 100)}%，各年結果不一致或接近 0` : '資料不足');
  }
  reasons.push('成本價不會影響之後的漲跌，只決定你目前賺或賠多少；要不要續抱，看的是「從現在起」的機率和風險');
  return {
    dir, cost, price, contract, contract_name: CONTRACT_NAME[contract], lots, mult, regime, start_type: startType,
    pnl_now: Math.round(pnlNow), pnl_now_twd: Math.round(pnlNow * mult * lots),
    stop, max_loss: maxLoss, max_loss_twd: maxLossTwd, stop_hit_now: stop != null && (dir > 0 ? price <= stop : price >= stop),
    loss_left_twd: maxLossTwd ? Math.round(maxLossTwd + pnlNow * mult * lots) : null, horizons, verdict, tone, reasons, cost_per_trade: COST,
    sample_from: S[66]?.d, sample_to: S.at(-1)?.d,
  };
}
