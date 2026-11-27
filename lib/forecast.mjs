// 早盤（日盤 08:45–13:45）漲跌預測：邏輯斯迴歸 + walk-forward 回測
//   階段 A「收盤判斷」：前一個日盤收盤時（13:45）判斷下一個日盤
//   階段 B「開盤前更新」：夜盤結束後、08:45 開盤前，加入夜盤結果再判斷一次
//   兩個目標：close ＝ 收盤 vs 前一日盤收盤（一般說的漲跌）；intra ＝ 收盤 vs 開盤（盤中走勢）
// 模型只用當時已知的資料；回測每 10 個交易日用「之前的資料」重新訓練一次。

export const FEATURES = {
  A: ['r1', 'r5', 'clv', 'dist20', 'rsi', 'rng', 'volr'],
  B: ['r1', 'r5', 'clv', 'dist20', 'rsi', 'rng', 'volr', 'nr', 'nclv', 'nrng'],
};
export const FEATURE_NAME = {
  r1: '前一日盤漲跌', r5: '近 5 日累積漲跌', clv: '前一日收在當日區間的位置', dist20: '距 20 日均線',
  rsi: '日線 RSI(14)', rng: '前一日波動幅度（相對近 20 日）', volr: '前一日成交量（相對近 20 日）',
  nr: '夜盤漲跌（對前一日盤收盤）', nclv: '夜盤收在夜盤區間的位置', nrng: '夜盤波動幅度',
};

const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;

/** 同合約日報酬：第 i 日主力合約收盤 / 前一日同合約收盤 − 1 */
function ret(S, i) {
  if (i < 1) return 0;
  const prev = S[i - 1].byExp?.[S[i].main] ?? S[i - 1].day.c;
  return S[i].day.c / prev - 1;
}

/** 以第 t 日（基準日）收盤後可知的資料算特徵；stage B 需要 S[t].night */
export function featuresAt(S, t, stage) {
  if (t < 21) return null;
  const d = S[t].day;
  if (stage === 'B' && !S[t].night) return null;
  const rs = []; for (let k = 0; k < 5; k++) rs.push(ret(S, t - k));
  const closes = S.slice(t - 19, t + 1).map((x) => x.day.c);
  const ma20 = mean(closes);
  // RSI(14)：用同合約日報酬
  let up = 0, dn = 0;
  for (let k = 0; k < 14; k++) { const r = ret(S, t - k); if (r > 0) up += r; else dn -= r; }
  const rsi = up + dn > 0 ? (100 * up) / (up + dn) : 50;
  const rngs = S.slice(t - 19, t + 1).map((x) => (x.day.h - x.day.l) / x.day.c);
  const vols = S.slice(t - 19, t + 1).map((x) => x.day.v);
  const f = {
    r1: rs[0] * 100, r5: rs.reduce((s, x) => s + x, 0) * 100,
    clv: d.h > d.l ? ((d.c - d.l) / (d.h - d.l)) * 2 - 1 : 0,
    dist20: (d.c / ma20 - 1) * 100, rsi: (rsi - 50) / 50,
    rng: ((d.h - d.l) / d.c) / mean(rngs), volr: Math.log(Math.max(1, d.v) / Math.max(1, mean(vols))),
  };
  if (stage === 'B') {
    const n = S[t].night;
    f.nr = (n.c / d.c - 1) * 100;
    f.nclv = n.h > n.l ? ((n.c - n.l) / (n.h - n.l)) * 2 - 1 : 0;
    f.nrng = ((n.h - n.l) / n.c) / mean(rngs);
  }
  return FEATURES[stage].map((k) => f[k]);
}

/** 第 t+1 日的實際結果 */
export function outcomeAt(S, t) {
  const nx = S[t + 1];
  if (!nx) return null;
  const prev = S[t].byExp?.[nx.main] ?? S[t].day.c;
  return { close: nx.day.c > prev ? 1 : 0, intra: nx.day.c > nx.day.o ? 1 : 0, chg: nx.day.c - prev, chg_pct: (nx.day.c / prev - 1) * 100, o: nx.day.o, c: nx.day.c, prev, d: nx.d };
}

// ---------- 邏輯斯迴歸（標準化 + L2，IRLS） ----------
function solve(A, b) {
  const n = b.length, M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    const v = M[c][c] || 1e-12;
    for (let r = 0; r < n; r++) if (r !== c) { const k = M[r][c] / v; for (let j = c; j <= n; j++) M[r][j] -= k * M[c][j]; }
  }
  return M.map((r, i) => r[n] / (r[i] || 1e-12));
}
export function trainLogit(X, y, lambda = 2) {
  const p = X[0].length;
  const mu = Array.from({ length: p }, (_, j) => mean(X.map((r) => r[j])));
  const sd = Array.from({ length: p }, (_, j) => Math.sqrt(mean(X.map((r) => (r[j] - mu[j]) ** 2))) || 1);
  const Z = X.map((r) => [1, ...r.map((x, j) => (x - mu[j]) / sd[j])]);
  let w = new Array(p + 1).fill(0);
  for (let it = 0; it < 25; it++) {
    const H = Array.from({ length: p + 1 }, () => new Array(p + 1).fill(0)), g = new Array(p + 1).fill(0);
    Z.forEach((z, i) => {
      const pr = 1 / (1 + Math.exp(-z.reduce((s, x, j) => s + x * w[j], 0)));
      const wt = Math.max(1e-6, pr * (1 - pr));
      for (let a = 0; a <= p; a++) { g[a] += (y[i] - pr) * z[a]; for (let b = 0; b <= p; b++) H[a][b] += wt * z[a] * z[b]; }
    });
    for (let a = 1; a <= p; a++) { g[a] -= lambda * w[a]; H[a][a] += lambda; }
    const step = solve(H, g);
    w = w.map((x, j) => x + step[j]);
    if (Math.max(...step.map(Math.abs)) < 1e-6) break;
  }
  return { w, mu, sd };
}
export function predictLogit(m, x) {
  const z = x.map((v, j) => (v - m.mu[j]) / m.sd[j]);
  const s = m.w[0] + z.reduce((a, v, j) => a + v * m.w[j + 1], 0);
  return { p: 1 / (1 + Math.exp(-s)), contrib: z.map((v, j) => v * m.w[j + 1]) };
}

function dataset(S, stage, target, from, to) {
  const X = [], y = [], idx = [];
  for (let t = from; t < to; t++) {
    const x = featuresAt(S, t, stage), o = outcomeAt(S, t);
    if (x && o) { X.push(x); y.push(o[target]); idx.push(t); }
  }
  return { X, y, idx };
}

export const labelOf = (p) => (p >= 0.55 ? '偏漲' : p <= 0.45 ? '偏跌' : '方向不明');

/** walk-forward 回測：前 warm 天只訓練，之後每 step 天重訓，預測下一段 */
export function backtest(S, { warm = 250, step = 10 } = {}) {
  const out = {};
  const recs = new Map();
  for (const stage of ['A', 'B']) for (const target of ['close', 'intra']) {
    let hit = 0, n = 0, conf = 0, confHit = 0, ups = 0;
    for (let s = warm; s < S.length - 1; s += step) {
      const tr = dataset(S, stage, target, 21, s);
      if (tr.X.length < 100) continue;
      const m = trainLogit(tr.X, tr.y);
      for (let t = s; t < Math.min(s + step, S.length - 1); t++) {
        const x = featuresAt(S, t, stage), o = outcomeAt(S, t);
        if (!x || !o) continue;
        const { p } = predictLogit(m, x);
        const call = p >= 0.5 ? 1 : 0;
        n++; hit += call === o[target] ? 1 : 0; ups += o[target];
        if (Math.abs(p - 0.5) >= 0.05) { conf++; confHit += call === o[target] ? 1 : 0; }
        const key = `${S[t].d}|${stage}`;
        const r = recs.get(key) || { base: S[t].d, target: o.d, stage, actual: o };
        r[target] = { p: +p.toFixed(3), label: labelOf(p), hit: call === o[target] };
        recs.set(key, r);
      }
    }
    out[`${stage}_${target}`] = {
      n, acc: n ? +(hit / n).toFixed(3) : null, base_up: n ? +(ups / n).toFixed(3) : null,
      baseline: n ? +Math.max(ups / n, 1 - ups / n).toFixed(3) : null,
      conf_n: conf, conf_acc: conf ? +(confHit / conf).toFixed(3) : null,
      from: S[warm]?.d, to: S.at(-1)?.d,
    };
  }
  const records = [...recs.values()].sort((a, b) => (b.base + b.stage).localeCompare(a.base + a.stage));
  return { stats: out, records };
}

/** 用全部歷史訓練，對基準日 t 做判斷（t 可以是序列最後一天，含盤中暫定資料） */
export function forecastAt(S, t, stage) {
  const x = featuresAt(S, t, stage);
  if (!x) return null;
  const res = { stage, base: S[t].d, base_close: S[t].day.c, night_close: stage === 'B' ? S[t].night.c : null };
  for (const target of ['close', 'intra']) {
    const tr = dataset(S, stage, target, 21, t); // 只用基準日之前已有結果的資料
    const m = trainLogit(tr.X, tr.y);
    const { p, contrib } = predictLogit(m, x);
    const drivers = FEATURES[stage].map((k, j) => ({ k, name: FEATURE_NAME[k], value: +x[j].toFixed(3), c: +contrib[j].toFixed(3) }))
      .sort((a, b) => Math.abs(b.c) - Math.abs(a.c)).slice(0, 3);
    res[target] = { p: +p.toFixed(3), label: labelOf(p), drivers, n_train: tr.X.length };
  }
  return res;
}
