// 行情判斷（日線）：多方／空方／盤整，只當背景資訊
//   多方：收盤 > 20 日均線、20 日均線 > 60 日均線、20 日均線比 5 天前高
//   空方：三項全部相反；其他＝盤整
// 參考價位：前一日盤的 Floor Pivot（P、S1/S2、R1/R2）
// 回測（2024-02～2026-11）：在 S1/R1 掛單進場沒有比開盤直接進場好，拉回 S1 買每年都虧 → 只列為參考價位

const ma = (S, t, n) => S.slice(t - n + 1, t + 1).reduce((a, x) => a + x.day.c, 0) / n;

export function regimeAt(S, t) {
  if (t < 65) return null;
  const c = S[t].day.c, m20 = ma(S, t, 20), m60 = ma(S, t, 60), m20p = ma(S, t - 5, 20);
  const label = c > m20 && m20 > m60 && m20 > m20p ? '多方' : c < m20 && m20 < m60 && m20 < m20p ? '空方' : '盤整';
  return { label, c, m20, m60, m20p };
}

/** 各行情之後的下一個日盤表現（全部歷史） */
export function regimeStats(S) {
  const acc = {};
  for (let t = 65; t < S.length - 1; t++) {
    const g = regimeAt(S, t).label, nx = S[t + 1].day;
    const prev = S[t].byExp?.[S[t + 1].main] ?? S[t].day.c;
    const a = (acc[g] ||= { n: 0, oc_up: 0, cc_up: 0, oc_sum: 0, oc_abs: 0 });
    a.n++; a.oc_up += nx.c > nx.o ? 1 : 0; a.cc_up += nx.c > prev ? 1 : 0; a.oc_sum += nx.c - nx.o; a.oc_abs += Math.abs(nx.c - nx.o);
  }
  const out = {};
  for (const [g, a] of Object.entries(acc)) out[g] = {
    n: a.n, oc_up: +(a.oc_up / a.n).toFixed(3), cc_up: +(a.cc_up / a.n).toFixed(3),
    oc_avg: Math.round(a.oc_sum / a.n), oc_abs: Math.round(a.oc_abs / a.n),
  };
  return { by: out, from: S[66]?.d, to: S.at(-1)?.d };
}

/** 以最後一個「已收盤」的日盤判斷 */
export function regimeNow(S) {
  let t = S.length - 1;
  if (S[t]?.partial) t--;
  const r = regimeAt(S, t);
  if (!r) return null;
  let since = 1;
  for (let k = t - 1; k >= 65 && regimeAt(S, k).label === r.label; k--) since++;
  const d = S[t].day, P = (d.h + d.l + d.c) / 3;
  const piv = { R2: P + (d.h - d.l), R1: 2 * P - d.l, P, S1: 2 * P - d.h, S2: P - (d.h - d.l) };
  for (const k of Object.keys(piv)) piv[k] = Math.round(piv[k]);
  return {
    label: r.label, base: S[t].d, since, since_date: S[t - since + 1]?.d,
    close: d.c, ma20: Math.round(r.m20), ma60: Math.round(r.m60), ma20_5ago: Math.round(r.m20p),
    checks: { above20: d.c > r.m20, m20_above_m60: r.m20 > r.m60, m20_rising: r.m20 > r.m20p },
    pivots: piv,
  };
}
