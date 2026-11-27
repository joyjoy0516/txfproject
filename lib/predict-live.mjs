// 早盤預測的即時管理：把盤中分鐘資料補進日資料序列、產生／凍結判斷、開獎後對答案、存檔
import fs from 'node:fs/promises';
import path from 'node:path';
import { taipeiNow, classify, addDays } from './market.mjs';
import { forecastAt, outcomeAt, backtest } from './forecast.mjs';
import { regimeNow, regimeStats } from './regime.mjs';

const DAY_END = 13 * 60 + 45, PRELIM_FROM = 13 * 60 + 30, OPEN = 8 * 60 + 45;
const nextWeekday = (d) => { let x = addDays(d, 1); while ([0, 6].includes(new Date(`${x}T00:00:00Z`).getUTCDay())) x = addDays(x, 1); return x; };

export class LivePredictor {
  constructor(dataDir, log = () => {}) {
    this.file = path.join(dataDir, 'forecasts.json');
    this.log = log;
    this.records = {};
    this.hist = null; this.bt = null;
    this.cacheKey = null; this.cache = null;
  }
  async load() { try { this.records = JSON.parse(await fs.readFile(this.file, 'utf8')); } catch { this.records = {}; } }
  async save() { await fs.writeFile(this.file, JSON.stringify(this.records, null, 1)); }
  setHistory(hist) { this.hist = hist; this.bt = backtest(hist); this.regStats = regimeStats(hist); this.cacheKey = null; }

  /** 由分鐘資料整理出各日盤、夜盤（夜盤以開始日為鍵） */
  static sessionsFromMinutes(minMap) {
    const days = new Map(), nights = new Map();
    for (const k of Object.keys(minMap).sort()) {
      const [date, t] = k.split(' ');
      const min = +t.slice(0, 2) * 60 + +t.slice(3, 5);
      const c = classify(date, min, 1);
      if (!c) continue;
      const m = c.session === 'day' ? days : nights;
      const [o, h, l, cl, v] = minMap[k];
      const x = m.get(c.sdate);
      if (!x) m.set(c.sdate, { o, h, l, c: cl, v, last: k });
      else { x.h = Math.max(x.h, h); x.l = Math.min(x.l, l); x.c = cl; x.v += v; x.last = k; }
    }
    return { days, nights };
  }

  /** 官方歷史 + 即時分鐘資料 → 序列；標記盤中未完成的日盤／夜盤 */
  buildSeries(minMap, contract, session) {
    const now = taipeiNow();
    const S = this.hist.map((r) => ({ ...r, byExp: { ...r.byExp }, night: r.night && { ...r.night } }));
    const idx = new Map(S.map((r, i) => [r.d, i]));
    const { days, nights } = LivePredictor.sessionsFromMinutes(minMap);
    for (const [d, x] of [...days].sort((a, b) => a[0].localeCompare(b[0]))) {
      if (idx.has(d) || (S.length && d < S.at(-1).d)) continue;
      const partial = d === now.date && session === 'day' && now.min < DAY_END;
      S.push({ d, main: contract, day: { o: x.o, h: x.h, l: x.l, c: x.c, v: Math.round(x.v) }, byExp: { [contract]: x.c }, night: null, live: true, partial });
      idx.set(d, S.length - 1);
    }
    for (const [sd, x] of nights) {
      const i = idx.get(sd);
      if (i == null || S[i].night) continue;
      const partial = session === 'night' && (sd === now.date || (now.min < 6 * 60 && sd === addDays(now.date, -1)));
      S[i].night = { o: x.o, h: x.h, l: x.l, c: x.c, v: Math.round(x.v), live: true, partial };
    }
    return S;
  }

  /** 每次重算時呼叫；回傳給前端的 forecast 狀態 */
  update(minMap, contract, session) {
    if (!this.hist?.length) return null;
    const S = this.buildSeries(minMap, contract, session);
    const last = S.at(-1);
    const tnow = taipeiNow();
    const key = JSON.stringify([S.length, last.d, last.day, last.night, last.partial, S.at(-2)?.night, session, session ? 0 : Math.floor(tnow.min / 10)]);
    if (key === this.cacheKey) return this.cache;
    const now = taipeiNow(), nowStr = `${now.date} ${String(Math.floor(now.min / 60)).padStart(2, '0')}:${String(now.min % 60).padStart(2, '0')}`;
    let dirty = false;
    const rec = (t, stage, deadline) => {
      const id = `${S[t].d}|${stage}`;
      // 判斷依據的資料截至：A＝基準日 13:45 日盤收盤；B＝基準日當晚夜盤收盤（隔天 05:00）
      const asof = stage === 'A' ? `${S[t].d} 13:45` : `${addDays(S[t].d, 1)} 05:00`;
      const old = this.records[id];
      if (old) {
        // 截止前（A：15:00 夜盤開始前；B：08:45 開盤前）重算確認；之後凍結
        if (!old.actual && nowStr < deadline && nowStr >= asof) {
          const f = forecastAt(S, t, stage);
          if (f && (old.confirmed_at || '').slice(0, 15) !== nowStr.slice(0, 15)) {
            const changed = f.close.p !== old.close.p || f.intra.p !== old.intra.p;
            Object.assign(old, f, { confirmed_at: nowStr, data_asof: asof });
            if (changed) old.revised_at = nowStr;
            dirty = true;
          }
        }
        if (!old.data_asof) { old.data_asof = asof; dirty = true; }
        return old;
      }
      const f = forecastAt(S, t, stage);
      if (!f) return null;
      const r = { ...f, id, target_expected: nextWeekday(S[t].d), made_at: nowStr, data_asof: asof, late: nowStr > deadline };
      this.records[id] = r; dirty = true;
      this.log(`早盤判斷 ${id}：對昨收 ${r.close.label} ${(r.close.p * 100).toFixed(0)}%${r.late ? '（補算）' : ''}`);
      return r;
    };
    // 目前關注的目標日：日盤進行中 → 今天；否則 → 下一個日盤
    const inDay = Boolean(last.partial);
    const baseIdx = inDay ? S.length - 2 : S.length - 1;
    const base = S[baseIdx];
    const out = { base: base.d, target: inDay ? last.d : nextWeekday(base.d), in_progress: inDay };
    // A：基準日收盤後即可判斷（期限：基準日 15:00 夜盤開始前）
    out.A = rec(baseIdx, 'A', `${base.d} 15:00`);
    // B：夜盤結束後判斷（期限：目標日 08:45 開盤前）；夜盤進行中只給暫定
    if (base.night && !base.night.partial) out.B = rec(baseIdx, 'B', `${out.target} 08:45`);
    else if (base.night?.partial) { const p = forecastAt(S, baseIdx, 'B'); if (p) out.B = { ...p, prelim: true, made_at: nowStr }; }
    // 日盤進行中：顯示今天目前漲跌；13:30 後給「明天早盤」的收盤前預判
    if (inDay) {
      const prev = base.byExp?.[last.main] ?? base.day.c;
      out.live = { price: last.day.c, chg: last.day.c - prev, chg_pct: +((last.day.c / prev - 1) * 100).toFixed(2), open: last.day.o, prev };
      if (now.min >= PRELIM_FROM) { const p = forecastAt(S, S.length - 1, 'A'); if (p) out.next_prelim = { ...p, prelim: true, made_at: nowStr, target_expected: nextWeekday(last.d) }; }
    }
    // 開獎：目標日日盤已完整收盤者
    const pos = new Map(S.map((r, i) => [r.d, i]));
    for (const r of Object.values(this.records)) {
      if (r.actual) continue;
      const t = pos.get(r.base);
      if (t == null || !S[t + 1] || S[t + 1].partial) continue;
      const o = outcomeAt(S, t);
      r.actual = { d: o.d, o: o.o, c: o.c, prev: o.prev, chg: o.chg, chg_pct: +o.chg_pct.toFixed(2), close: o.close, intra: o.intra };
      r.hit_close = r.close.label === '方向不明' ? null : (r.close.p >= 0.5 ? 1 : 0) === o.close;
      r.hit_intra = r.intra.label === '方向不明' ? null : (r.intra.p >= 0.5 ? 1 : 0) === o.intra;
      dirty = true;
    }
    if (dirty) this.save().catch((e) => this.log('預測存檔失敗', e.message));
    const live = Object.values(this.records).sort((a, b) => (b.base + b.stage).localeCompare(a.base + a.stage));
    const score = (stage, k) => { const xs = live.filter((r) => r.stage === stage && r[k] != null); return { n: xs.length, hit: xs.filter((r) => r[k]).length }; };
    this.cache = {
      current: out,
      stats: this.bt.stats,
      live_score: { A_close: score('A', 'hit_close'), B_close: score('B', 'hit_close'), A_intra: score('A', 'hit_intra'), B_intra: score('B', 'hit_intra') },
      records: live.slice(0, 60),
      backtest: this.bt.records.slice(0, 60).map((r) => ({ base: r.base, target: r.target, stage: r.stage, close: r.close, intra: r.intra, actual: { chg: Math.round(r.actual.chg), chg_pct: +r.actual.chg_pct.toFixed(2), oc: Math.round(r.actual.c - r.actual.o) } })),
      history_to: this.hist.at(-1).d,
      regime: (() => { const r = regimeNow(S); return r && { ...r, stats: this.regStats }; })(),
    };
    this.cacheKey = key;
    return this.cache;
  }
}
