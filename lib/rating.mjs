// 技術評級（強力買入／買入／中立／賣出／強力賣出）與看漲／看跌 %
// 做法近似常見的技術面評級：均線組與震盪指標各自投票（買 +1／中立 0／賣 −1）
// 看漲 % = (買票 + 中立票 × 0.5) / 總票數；這是指標共識，不是上漲機率

const sma = (a, n) => (a.length < n ? null : a.slice(-n).reduce((s, x) => s + x, 0) / n);
function emaSeries(a, n) {
  if (!a.length) return [];
  const k = 2 / (n + 1), out = [a[0]];
  for (let i = 1; i < a.length; i++) out.push(a[i] * k + out[i - 1] * (1 - k));
  return out;
}
function rsiSeries(c, n = 14) {
  const out = new Array(c.length).fill(null);
  let g = 0, l = 0;
  for (let i = 1; i < c.length; i++) {
    const d = c[i] - c[i - 1], up = Math.max(d, 0), dn = Math.max(-d, 0);
    if (i <= n) { g += up / n; l += dn / n; if (i === n) out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l); }
    else { g = (g * (n - 1) + up) / n; l = (l * (n - 1) + dn) / n; out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l); }
  }
  return out;
}

export function computeRating(bars, price) {
  if (bars.length < 30) return null;
  const c = bars.map((b) => b.c);
  c[c.length - 1] = price;
  const h = bars.map((b) => b.h), l = bars.map((b) => b.l);
  const last = c.length - 1;
  const votes = [];
  const add = (group, name, v, value) => votes.push({ group, name, v, value: value == null ? null : Math.round(value * 100) / 100 });

  // 均線：價格在均線上買、下賣
  for (const n of [10, 20, 30, 50, 100]) {
    const e = emaSeries(c, n)[last];
    if (c.length >= n) add('ma', `EMA ${n}`, price > e ? 1 : price < e ? -1 : 0, e);
    const s = sma(c, n);
    if (s != null) add('ma', `SMA ${n}`, price > s ? 1 : price < s ? -1 : 0, s);
  }
  // 本盤 VWAP
  const skey = bars[last].skey;
  const ses = bars.filter((b) => !skey || b.skey === skey);
  const vv = ses.reduce((s, b) => s + b.v, 0);
  if (vv > 0) {
    const vwap = ses.reduce((s, b) => s + ((b.h + b.l + b.c) / 3) * b.v, 0) / vv;
    add('ma', 'VWAP', price > vwap ? 1 : price < vwap ? -1 : 0, vwap);
  }

  // 震盪指標
  const rsi = rsiSeries(c);
  const r = rsi[last], rp = rsi[last - 1];
  add('osc', 'RSI 14', r < 30 && r > rp ? 1 : r > 70 && r < rp ? -1 : 0, r);

  const kRaw = c.map((x, i) => {
    if (i < 13) return null;
    const hh = Math.max(...h.slice(i - 13, i + 1)), ll = Math.min(...l.slice(i - 13, i + 1));
    return hh === ll ? 50 : ((x - ll) / (hh - ll)) * 100;
  });
  const kS = kRaw.map((_, i) => (i < 15 ? null : (kRaw[i] + kRaw[i - 1] + kRaw[i - 2]) / 3));
  const dS = kS.map((_, i) => (i < 17 ? null : (kS[i] + kS[i - 1] + kS[i - 2]) / 3));
  const K = kS[last], D = dS[last];
  add('osc', 'Stoch 14,3,3', K < 20 && K > D ? 1 : K > 80 && K < D ? -1 : 0, K);

  const tp = bars.map((b, i) => (h[i] + l[i] + c[i]) / 3);
  const cci = (i) => {
    const w = tp.slice(i - 19, i + 1), m = w.reduce((s, x) => s + x, 0) / 20;
    const md = w.reduce((s, x) => s + Math.abs(x - m), 0) / 20;
    return md === 0 ? 0 : (tp[i] - m) / (0.015 * md);
  };
  const cc = cci(last), ccp = cci(last - 1);
  add('osc', 'CCI 20', cc < -100 && cc > ccp ? 1 : cc > 100 && cc < ccp ? -1 : 0, cc);

  const e12 = emaSeries(c, 12), e26 = emaSeries(c, 26);
  const macd = e12.map((x, i) => x - e26[i]), sig = emaSeries(macd, 9);
  add('osc', 'MACD 12,26', macd[last] > sig[last] ? 1 : macd[last] < sig[last] ? -1 : 0, macd[last] - sig[last]);

  const mom = c[last] - c[last - 10], momP = c[last - 1] - c[last - 11];
  add('osc', 'Momentum 10', mom > 0 && mom > momP ? 1 : mom < 0 && mom < momP ? -1 : 0, mom);

  const hh14 = Math.max(...h.slice(-14)), ll14 = Math.min(...l.slice(-14));
  const wr = hh14 === ll14 ? -50 : ((hh14 - price) / (hh14 - ll14)) * -100;
  add('osc', 'Williams %R', wr < -80 ? 1 : wr > -20 ? -1 : 0, wr);

  // 量能：近 20 根上漲 K 量 vs 下跌 K 量
  const w = bars.slice(-20);
  const upV = w.filter((b) => b.c > b.o).reduce((s, b) => s + b.v, 0);
  const dnV = w.filter((b) => b.c < b.o).reduce((s, b) => s + b.v, 0);
  const ratio = upV + dnV > 0 ? upV / (upV + dnV) : 0.5;
  add('osc', '量能（近20根）', ratio > 0.58 ? 1 : ratio < 0.42 ? -1 : 0, ratio * 100);

  // ---- 參考指標（不計入評級）----
  // ADX／DMI（14，Wilder）：ADX 判斷趨勢強弱；+DI／−DI 判斷哪一方主導
  const extra = {};
  if (c.length > 30) {
    const n = 14;
    let trS = 0, pS = 0, mS = 0, adx = null;
    const dxs = [];
    for (let i = 1; i < c.length; i++) {
      const up = h[i] - h[i - 1], dn = l[i - 1] - l[i];
      const tr = Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1]));
      const pdm = up > dn && up > 0 ? up : 0, mdm = dn > up && dn > 0 ? dn : 0;
      if (i <= n) { trS += tr; pS += pdm; mS += mdm; } else { trS = trS - trS / n + tr; pS = pS - pS / n + pdm; mS = mS - mS / n + mdm; }
      if (i >= n && trS > 0) {
        const pdi = (100 * pS) / trS, mdi = (100 * mS) / trS;
        const dx = pdi + mdi ? (100 * Math.abs(pdi - mdi)) / (pdi + mdi) : 0;
        dxs.push(dx);
        if (dxs.length === n) adx = dxs.reduce((a2, b2) => a2 + b2, 0) / n; else if (dxs.length > n) adx = (adx * (n - 1) + dx) / n;
        extra.pdi = pdi; extra.mdi = mdi;
      }
    }
    if (adx != null) extra.adx = adx;
  }
  // 布林通道（20，2 倍標準差）：%B＝價格在通道的位置；帶寬跟近 100 根比，判斷波動收斂或擴張
  const bbAt = (i) => {
    if (i < 19) return null;
    const w2 = c.slice(i - 19, i + 1), m = w2.reduce((a2, b2) => a2 + b2, 0) / 20;
    const sd = Math.sqrt(w2.reduce((a2, b2) => a2 + (b2 - m) ** 2, 0) / 20);
    return { mid: m, up: m + 2 * sd, dn: m - 2 * sd, bw: m ? (4 * sd) / m * 100 : 0 };
  };
  const bb = bbAt(last);
  if (bb) {
    const hist = [];
    for (let i = Math.max(19, last - 99); i <= last; i++) hist.push(bbAt(i).bw);
    const rank = hist.filter((x) => x <= bb.bw).length / hist.length; // 0＝近 100 根最窄
    extra.bb = { ...bb, pctb: bb.up > bb.dn ? (price - bb.dn) / (bb.up - bb.dn) : 0.5, bw_rank: rank };
  }

  const summarize = (vs) => {
    const buy = vs.filter((x) => x.v > 0).length, sell = vs.filter((x) => x.v < 0).length, neutral = vs.length - buy - sell;
    const score = vs.length ? (buy - sell) / vs.length : 0;
    return { buy, sell, neutral, score: Math.round(score * 100) / 100, label: labelOf(score) };
  };
  const all = summarize(votes);
  const bull = Math.round(((all.buy + all.neutral * 0.5) / votes.length) * 100);
  return {
    ...all, bull, bear: 100 - bull,
    ma: summarize(votes.filter((x) => x.group === 'ma')),
    osc: summarize(votes.filter((x) => x.group === 'osc')),
    votes,
    extra,
  };
}

function labelOf(s) {
  if (s >= 0.5) return '強力買入';
  if (s >= 0.1) return '買入';
  if (s <= -0.5) return '強力賣出';
  if (s <= -0.1) return '賣出';
  return '中立';
}
