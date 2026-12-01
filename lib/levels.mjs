// N 分 K 壓力支撐計算（N＝伺服器設定 BAR_MIN，線上目前為 5 分 K；變數名稱 bars30 是早期 30 分 K 時的命名）
// 資料範圍：伺服器傳入最近 LOOKBACK_SESSIONS 盤（5 分 K 時為 8 盤，日盤、夜盤各算一盤，約 4 個交易日）
// 越近權重越大：N 分 K 每 80 根衰減到約 1/3（5 分 K 約 6～7 小時）；1 分 K 成交量每 2,400 分鐘（約 40 小時）衰減到約 1/3
// 四種候選價位來源，成交量加權後做聚類：
//   VOL   密集成交帶（1 分 K 成交量分布的高量節點）
//   TURN  放量轉折（N 分 K 擺盪高低點，依相對量加權）
//   WICK  影線拒絕（長上／下影線的拒絕區）
//   PIV   Pivot（前一盤 Floor Pivot）＋本盤開盤 ± ATR
// 每個價位是區域估算，不是精確反轉點。

const median = (a) => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export function atr14(bars) {
  if (bars.length < 2) return bars.length ? bars[0].h - bars[0].l : 0;
  const tr = bars.map((b, i) =>
    i === 0 ? b.h - b.l : Math.max(b.h - b.l, Math.abs(b.h - bars[i - 1].c), Math.abs(b.l - bars[i - 1].c)),
  );
  const n = 14;
  let a = tr.slice(0, Math.min(n, tr.length)).reduce((s, x) => s + x, 0) / Math.min(n, tr.length);
  for (let i = n; i < tr.length; i++) a = (a * (n - 1) + tr[i]) / n; // Wilder
  return a;
}

function relVol(bars, i) {
  const w = bars.slice(Math.max(0, i - 20), Math.min(bars.length, i + 1)).map((b) => b.v);
  const m = median(w);
  return m > 0 ? bars[i].v / m : 1;
}

/**
 * @param {object} p
 * @param {number} p.price  現價
 * @param {Array}  p.bars30 N 分 K（舊→新），可含正在形成的最後一根
 * @param {Array}  p.bars1  1 分 K（舊→新），用於量價分布
 * @param {object|null} p.prevSession 前一盤 {h,l,c}
 * @param {number|null} p.sessionOpen 本盤開盤價
 */
export function computeLevels({ price, bars30, bars1, prevSession, sessionOpen }) {
  const atr = atr14(bars30.slice(-60));
  const tol = Math.max(4, atr * 0.12);
  const n = bars30.length;
  const cands = [];
  const rec30 = (i) => Math.exp(-(n - 1 - i) / 80); // 每 80 根衰減到約 1/3（5 分 K 約 6～7 小時）

  // VOL：量價分布
  const bin = Math.max(5, Math.round(atr / 10 / 5) * 5 || 5);
  const prof = new Map();
  const n1 = bars1.length;
  bars1.forEach((b, i) => {
    const w = Math.exp(-(n1 - 1 - i) / 2400);
    const lo = Math.floor(b.l / bin), hi = Math.floor(b.h / bin);
    const k = hi - lo + 1;
    for (let j = lo; j <= hi; j++) prof.set(j, (prof.get(j) || 0) + (b.v * w) / k);
  });
  if (prof.size) {
    const keys = [...prof.keys()].sort((a, b) => a - b);
    const sm = new Map(keys.map((k) => [k, ((prof.get(k - 1) || 0) + 2 * prof.get(k) + (prof.get(k + 1) || 0)) / 4]));
    const vals = [...sm.values()];
    const mean = vals.reduce((s, x) => s + x, 0) / vals.length;
    const max = Math.max(...vals);
    for (const k of keys) {
      const v = sm.get(k);
      let peak = v > mean * 1.25;
      for (let d = 1; d <= 2 && peak; d++) peak = v >= (sm.get(k - d) || 0) && v >= (sm.get(k + d) || 0);
      if (peak) cands.push({ p: (k + 0.5) * bin, w: 3 * (v / max), src: 'VOL' });
    }
  }

  // TURN：放量轉折
  for (let i = 2; i < n - 2; i++) {
    const win = bars30.slice(i - 2, i + 3);
    const rv = Math.min(3, relVol(bars30, i));
    const wt = (rv >= 1.2 ? 1.5 * rv : 0.6) * rec30(i);
    if (bars30[i].h >= Math.max(...win.map((b) => b.h))) cands.push({ p: bars30[i].h, w: wt, src: 'TURN' });
    if (bars30[i].l <= Math.min(...win.map((b) => b.l))) cands.push({ p: bars30[i].l, w: wt, src: 'TURN' });
  }

  // WICK：影線拒絕
  for (let i = 0; i < n; i++) {
    const b = bars30[i];
    const body = Math.abs(b.c - b.o);
    const up = b.h - Math.max(b.o, b.c);
    const dn = Math.min(b.o, b.c) - b.l;
    const rv = Math.min(3, relVol(bars30, i));
    if (up >= atr * 0.35 && up >= body) cands.push({ p: b.h - up * 0.3, w: (up / atr) * rv * rec30(i), src: 'WICK' });
    if (dn >= atr * 0.35 && dn >= body) cands.push({ p: b.l + dn * 0.3, w: (dn / atr) * rv * rec30(i), src: 'WICK' });
  }

  // PIV：Pivot／ATR
  if (prevSession) {
    const { h, l, c } = prevSession;
    const P = (h + l + c) / 3;
    cands.push(
      { p: P, w: 1.0, src: 'PIV' },
      { p: 2 * P - l, w: 1.2, src: 'PIV' },
      { p: 2 * P - h, w: 1.2, src: 'PIV' },
      { p: P + (h - l), w: 0.8, src: 'PIV' },
      { p: P - (h - l), w: 0.8, src: 'PIV' },
      { p: h, w: 1.0, src: 'PIV' },
      { p: l, w: 1.0, src: 'PIV' },
    );
  }
  if (sessionOpen) for (const k of [-2, -1, 1, 2]) cands.push({ p: sessionOpen + k * atr, w: 0.6, src: 'PIV' });

  // 聚類
  cands.sort((a, b) => a.p - b.p);
  const clusters = [];
  for (const c of cands) {
    const last = clusters[clusters.length - 1];
    if (last && c.p - last.min <= tol) { // 限制聚類寬度，避免密集候選一路串接
      last.sw += c.w;
      last.pw += c.p * c.w;
      last.max = c.p;
      last.srcs[c.src] = (last.srcs[c.src] || 0) + c.w;
    } else clusters.push({ sw: c.w, pw: c.p * c.w, min: c.p, max: c.p, srcs: { [c.src]: c.w } });
  }
  const levels = clusters
    .filter((c) => c.sw > 0)
    .map((c) => {
      const kinds = Object.keys(c.srcs).length;
      return {
        p: Math.round(c.pw / c.sw),
        score: c.sw * (1 + 0.3 * (kinds - 1)),
        src: Object.entries(c.srcs).sort((a, b) => b[1] - a[1]).map(([k]) => k),
      };
    });

  const gap = atr * 0.06;
  const pick = (pool, k, dir, lo, hi) => {
    const chosen = [];
    for (const lv of [...pool].sort((a, b) => b.score - a.score)) {
      if (chosen.length >= k) break;
      if (chosen.every((c) => Math.abs(c.p - lv.p) >= tol * 1.5)) chosen.push(lv);
    }
    // 候選不足時以 ATR 倍數補位
    for (let m = 1; chosen.length < k && m <= 12; m++) {
      const p = Math.round(price + dir * (lo + ((hi - lo) * m) / (k + 1)));
      if (chosen.every((c) => Math.abs(c.p - p) >= tol * 1.5)) chosen.push({ p, score: 0, src: ['ATR'] });
    }
    return chosen.sort((a, b) => b.p - a.p);
  };
  const above = levels.filter((l) => l.p > price + gap);
  const below = levels.filter((l) => l.p < price - gap);
  const near = atr * 1.0, far = atr * 4.5;
  // 強度：以 ±4.5 ATR 內最強價位為 100
  const inRange = levels.filter((l) => Math.abs(l.p - price) <= far);
  const maxScore = Math.max(1e-9, ...inRange.map((l) => l.score));
  const tag = (arr) => arr.map((l) => ({ p: l.p, src: l.src, strength: Math.round((100 * l.score) / maxScore), dist: l.p - Math.round(price) }));
  // 強力壓力／強力支撐：不分遠近，取強度最高的 3 個（彼此至少相隔 0.25 ATR）
  const strongest = (pool) => {
    const out = [];
    for (const lv of [...pool].sort((a, b) => b.score - a.score)) {
      if (out.length >= 3) break;
      if (out.every((c) => Math.abs(c.p - lv.p) >= atr * 0.25)) out.push(lv);
    }
    return out;
  };
  return {
    atr: Math.round(atr),
    short_pressure: tag(pick(above.filter((l) => l.p - price <= near), 3, 1, gap, near)),
    pressure: tag(pick(above.filter((l) => l.p - price > near && l.p - price <= far), 3, 1, near, far)),
    short_support: tag(pick(below.filter((l) => price - l.p <= near), 2, -1, gap, near)),
    support: tag(pick(below.filter((l) => price - l.p > near && price - l.p <= far), 2, -1, near, far)),
    strong_pressure: tag(strongest(above.filter((l) => l.p - price <= far))),
    strong_support: tag(strongest(below.filter((l) => price - l.p <= far))),
  };
}
