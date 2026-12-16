// 手機推播（Web Push，2026-12-15）：主機自己判斷、自己發，網頁關著也收得到
//   不用第三方帳號：VAPID 金鑰第一次啟動時產生，存在 data/push-vapid.json（只有主機有私鑰）
//   加密照 RFC 8291（aes128gcm）＋ RFC 8292（VAPID），只用 node:crypto
//   進場訊號＝urgent：每 30 秒重送，直到手機按「收到」或 10 分鐘
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const b64u = (b) => Buffer.from(b).toString('base64url');
const unb64u = (s) => Buffer.from(s, 'base64url');
const PUSH_HOSTS = /(^|\.)(fcm\.googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)$/;
const MAX_SUBS = 20, REPEAT_S = 30, REPEAT_MAX = 20;

/** RFC 8291：把 payload 加密成 aes128gcm 內容 */
export function encrypt(sub, payload, _t = {}) {
  const uaPub = unb64u(sub.keys.p256dh), auth = unb64u(sub.keys.auth);
  const ecdh = crypto.createECDH('prime256v1'); if (_t.priv) ecdh.setPrivateKey(unb64u(_t.priv)); else ecdh.generateKeys();
  const asPub = ecdh.getPublicKey(), shared = ecdh.computeSecret(uaPub);
  const hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest();
  const prkKey = hmac(auth, shared);
  const ikm = hmac(prkKey, Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, asPub, Buffer.from([1])]));
  const salt = _t.salt ? unb64u(_t.salt) : crypto.randomBytes(16), prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01', 'binary')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01', 'binary')).subarray(0, 12);
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ct = Buffer.concat([c.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPub.length]), asPub, ct]);
}

export class Push {
  constructor(dataDir, log = console.log) {
    this.dir = dataDir; this.log = log; this.subs = []; this.sent = {}; this.pending = {}; this.vapid = null; this.primed = false; this.lastTest = 0;
  }
  async load() {
    const rd = async (f, d) => { try { return JSON.parse(await fs.readFile(path.join(this.dir, f), 'utf8')); } catch { return d; } };
    this.vapid = await rd('push-vapid.json', null);
    if (!this.vapid) {
      const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const j = publicKey.export({ format: 'jwk' });
      this.vapid = { priv: privateKey.export({ format: 'jwk' }), pub: b64u(Buffer.concat([Buffer.from([4]), unb64u(j.x), unb64u(j.y)])) };
      await fs.writeFile(path.join(this.dir, 'push-vapid.json'), JSON.stringify(this.vapid), { mode: 0o600 });
      this.log('推播：產生新的 VAPID 金鑰');
    }
    this.key = crypto.createPrivateKey({ key: this.vapid.priv, format: 'jwk' });
    this.subs = await rd('push-subs.json', []);
    this.sent = await rd('push-sent.json', {});
    this.primed = Object.keys(this.sent).length > 0;
  }
  async save() {
    const cut = Date.now() - 4 * 86400e3; for (const [k, t] of Object.entries(this.sent)) if (t < cut) delete this.sent[k];
    await fs.writeFile(path.join(this.dir, 'push-subs.json'), JSON.stringify(this.subs), { mode: 0o600 }).catch(() => {});
    await fs.writeFile(path.join(this.dir, 'push-sent.json'), JSON.stringify(this.sent)).catch(() => {});
  }
  jwt(aud) {
    const h = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' })), p = b64u(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'https://txf.pymininggold.xyz' }));
    const sig = crypto.sign('sha256', Buffer.from(`${h}.${p}`), { key: this.key, dsaEncoding: 'ieee-p1363' });
    return `${h}.${p}.${b64u(sig)}`;
  }
  async sendOne(sub, msg) {
    const u = new URL(sub.endpoint), body = encrypt(sub, JSON.stringify(msg));
    const r = await fetch(sub.endpoint, { method: 'POST', body, signal: AbortSignal.timeout(15e3), headers: {
      'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: String(msg.urgent ? 600 : 3600), Urgency: msg.urgent ? 'high' : 'normal',
      Authorization: `vapid t=${this.jwt(u.origin)}, k=${this.vapid.pub}` } });
    if (r.status === 404 || r.status === 410) { this.subs = this.subs.filter((s) => s.endpoint !== sub.endpoint); this.log('推播：訂閱已失效，移除'); await this.save(); return false; }
    if (r.status >= 400) { this.log('推播失敗', r.status, (await r.text().catch(() => '')).slice(0, 200)); return false; }
    return true;
  }
  /** msg: {key,title,body,urgent}，body 可以是 (sub)=>string（依使用者本金算口數） */
  async sendAll(msg, only) {
    for (const s of this.subs) { if (only && s.endpoint !== only) continue;
      const body = typeof msg.body === 'function' ? msg.body(s.set || {}) : msg.body;
      await this.sendOne(s, { key: msg.key, title: msg.title, body, urgent: !!msg.urgent, n: msg.n || 0 }).catch((e) => this.log('推播錯誤', e.message)); }
  }
  // ---- HTTP ----
  subscribe(j) {
    const s = j && j.sub;
    if (!s || typeof s.endpoint !== 'string' || !s.keys?.p256dh || !s.keys?.auth) throw new Error('訂閱格式不對');
    let host; try { const u = new URL(s.endpoint); if (u.protocol !== 'https:') throw 0; host = u.hostname; } catch { throw new Error('推播網址不對'); }
    if (!PUSH_HOSTS.test(host)) throw new Error('不支援的推播服務');
    const set = { cap: Math.min(1e9, Math.max(1e4, +j.cap || 1e6)), risk: Math.min(20, Math.max(0.1, +j.risk || 1)), max: Math.min(50, Math.max(1, +j.max || 15)) };
    const old = this.subs.find((x) => x.endpoint === s.endpoint);
    if (old) Object.assign(old, { keys: s.keys, set, at: Date.now() });
    else { if (this.subs.length >= MAX_SUBS) this.subs.shift(); this.subs.push({ endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth }, set, at: Date.now() }); }
    this.save(); return { ok: true, n: this.subs.length };
  }
  unsubscribe(ep) { this.subs = this.subs.filter((s) => s.endpoint !== ep); this.save(); return { ok: true }; }
  ack(key) { if (this.pending[key]) { delete this.pending[key]; this.log('推播：已收到', key); } return { ok: true }; }
  async test(ep) {
    if (Date.now() - this.lastTest < 5e3) return { ok: false, error: '太頻繁' };
    if (!this.subs.some((s) => s.endpoint === ep)) return { ok: false, error: '這台裝置還沒訂閱' };
    this.lastTest = Date.now();
    const key = 'test-' + Date.now();
    this.pending[key] = { key, title: '測試推播（進場訊號會這樣一直響）', body: '按「收到」或點開通知就會停；沒按會每 30 秒再響一次，最多 3 次', urgent: true, n: 0, max: 3, at: Date.now(), only: ep };
    await this.sendAll(this.pending[key], ep); return { ok: true };
  }
  // ---- 每分鐘：判斷要發什麼 ----
  async run(S, Y, tn) {
    if (!S) return;
    const msgs = alerts(S, Y, tn);
    if (!this.primed) { for (const m of msgs) this.sent[m.key] = Date.now(); this.primed = true; await this.save(); this.log(`推播：啟動，略過已存在的 ${msgs.length} 則`); return; }
    let dirty = false;
    for (const m of msgs) { if (this.sent[m.key]) continue; this.sent[m.key] = Date.now(); dirty = true;
      if (m.urgent) this.pending[m.key] = { ...m, n: 0, max: REPEAT_MAX, at: Date.now() };
      this.log('推播：', m.title); await this.sendAll(m); }
    if (dirty) await this.save();
  }
  /** 每 30 秒：urgent 還沒按收到就重送 */
  async repeat() {
    for (const p of Object.values(this.pending)) {
      if (Date.now() - p.at < REPEAT_S * 1000 * (p.n + 1)) continue;
      p.n++; if (p.n > p.max) { delete this.pending[p.key]; continue; }
      await this.sendAll({ ...p, title: `🔁 ${p.title}` }, p.only);
    }
  }
  view() { return { pub: this.vapid?.pub, n: this.subs.length }; }
}

// ---------- 規則：和網頁 notify 的「要動作」那幾種一樣 ----------
const fmt = (n) => (n == null ? '—' : Math.round(n).toLocaleString('en-US'));
const dn = (d) => (d === 1 ? '多' : '空');
/** 口數：每筆最多虧 本金×風險%×mult；每口 (停損+成本)×10 */
const lots = (set, risk, { mult = 1, cap = 99, cost = 6, half = false } = {}) => {
  const n = Math.floor((set.cap || 1e6) * (set.risk || 1) / 100 * mult / ((risk + cost) * 10));
  const L = Math.max(1, Math.min(set.max || 15, cap, n)); return half ? Math.max(1, Math.floor(L / 2)) : L;
};
/** 連虧 2 筆後 ×1.5（2026-12-16，research/sizing_2026-12-16x.py）：同一策略這筆之前最近 2 筆都虧 → 這筆口數 ×1.5 */
function lossX(S, k, d) {
  let a = [];
  try {
    if (k === 'orb' || k === 'n3') a = (S.vm?.history || []).filter((x) => x.kind === k);
    else if (k === 'vwz') a = (S.vm?.day?.vwz?.hist || []).filter((x) => x.take);
    else if (k === 'gapv') a = S.gapv?.history || [];
    else if (k === 'sz') a = S.sz?.history || [];
    else if (k === 'ovn') a = S.ovn?.history || [];
    else a = (S.nm?.history || []).filter((x) => x.kind === k);
  } catch { a = []; }
  const z = a.filter((x) => x.pnl != null && x.d && x.d < d).map((x) => ({ d: x.d, t: x.entry_at || x.signal_at || '', p: x.pnl }))
    .sort((p, q) => (p.d === q.d ? (p.t < q.t ? -1 : 1) : p.d < q.d ? -1 : 1));
  return z.length >= 2 && z.slice(-2).every((x) => x.p < 0) ? 1.5 : 1;
}
const lxTxt = (x) => (x > 1 ? '（最近 2 筆都虧 ×1.5）' : '');
export function alerts(S, Y, tn) {
  const out = [], u = (key, title, body) => out.push({ key, title, body, urgent: true }), m = (key, title, body) => out.push({ key, title, body, urgent: false });
  const mn = tn.min, d = tn.date, wk = tn.dow >= 1 && tn.dow <= 5;
  const V = S.vm, C = S.nm && S.nm.cur, OV = S.ovn && S.ovn.cur, n = Y && Y.now, P = n && n.pos;
  const nd0 = (C && C.date) || d, X = (k) => lossX(S, k, ['nl', 'ns', 'nb', 'np'].includes(k) ? nd0 : d);
  const ago = (k) => (Date.now() - Date.parse(k.replace(' ', 'T') + ':00+08:00')) / 60e3;
  // 順勢回檔
  if (n) { const p = n.pending;
    if (p && p.ok && !P && ago(n.t) < 15) u(`sysig-${n.t}`, `順勢回檔：${p.dir === 1 ? '做多' : '做空'}訊號`, (s) => `下一根 5 分 K 開盤${p.dir === 1 ? '做多' : '做空'}，進場後馬上掛停損 ${fmt(p.stop)}（約 ${fmt(p.risk_est)} 點），${lots(s, Math.round(p.risk_est))} 口`);
    if (P && Math.round(P.stop) !== Math.round(P.stop0)) m(`systop-${P.et}-${Math.round(P.stop)}`, '順勢回檔：改停損', `${dn(P.dir)}單停損單改到 ${fmt(P.stop)}${P.be ? '（已保本以上）' : ''}`); }
  // 跌破開盤區間空
  const O = V && V.day && V.day.on && V.day.today;
  if (O) {
    if (O.status === 'watch' && O.final && mn < 580) m(`orbplan-${d}`, '跌破開盤區間空：現在掛單', (s) => `區間 ${fmt(O.lo)}–${fmt(O.hi)}。觸價賣出 ${fmt(O.lo - 1)}（跌破 ${fmt(O.lo)}）${lots(s, O.stop0 - O.lo, { mult: 1.33 * X('orb') })} 口${lxTxt(X('orb'))}；成交後停損買回 ${fmt(O.stop0)}；13:44 前平倉`);
    if (O.status === 'open' || O.status === 'pending') u(`orb-${O.date}`, '跌破開盤區間：做空訊號', (s) => `進場約 ${fmt(O.entry)}，停損 ${fmt(O.stop)}（${fmt(O.risk)} 點），${lots(s, O.risk, { mult: 1.33 * X('orb') })} 口${lxTxt(X('orb'))}；13:44 出清`);
    if (O.be && O.status === 'open') m(`orbbe-${O.date}`, '跌破區間空：移保本', `停損單改到進場價 ${fmt(O.entry)}`);
  }
  // 跌破VWAP（虧後才做）
  const Z = V && V.day && V.day.on && V.day.vwz, W = Z && Z.take && Z.today;
  if (W) { if (W.status === 'open' || W.status === 'pending') u(`vwz-${W.date}`, '跌破VWAP（虧後才做）：做空訊號', (s) => `進場約 ${fmt(W.entry)}，停損 ${fmt(W.stop)}（${fmt(W.risk)} 點），${lots(s, W.risk, { mult: X('vwz') })} 口${lxTxt(X('vwz'))}；13:44 出清`);
    if (W.be && W.status === 'open') m(`vwzbe-${W.date}`, '跌破VWAP空：移保本', `停損單改到進場價 ${fmt(W.entry)}`); }
  // 強反彈提示（2026-12-16）：先跌 1.5% 後離最低 1% → 做多，停損當天最低、停利 3%、最晚夜盤 23:59 出
  const RBt = V && V.rb && V.rb.today;
  if (RBt) { if (RBt.status === 'open' || RBt.status === 'pending') u(`rb-${RBt.date}`, '強反彈提示：做多', (s) => `先跌 ${RBt.drop}% 後從最低 ${fmt(RBt.low)} 反彈 1%。進場約 ${fmt(RBt.entry)}，停損 ${fmt(RBt.init_stop ?? RBt.stop)}（${fmt(RBt.risk)} 點）、停利 ${fmt(RBt.tp)}，${lots(s, RBt.risk)} 口；沒碰到就抱到夜盤 23:59`);
    if (RBt.be && RBt.status === 'open') m(`rbbe-${RBt.date}`, '強反彈提示：移保本', `停損單改到進場價 ${fmt(RBt.entry)}`); }
  // 提示（2026-12-16）：融資急減隔天多（晚上公布 → 隔天 08:45 多，12:00 出）、銅價夜盤多（09:00→14:59 銅漲 ≥0.6% → 15:00 多，21:59 出）
  const XM = S.ext && S.ext.mg, XC = S.ext && S.ext.cu, est1 = Math.round((S.price || 0) * 0.01);
  if (XM && XM.status === 'pending' && (XM.td !== d || mn < 540)) u(`mg-${XM.td}`, `融資急減：${XM.td === d ? '今天' : '明天'} 08:45 開盤做多`, (s) => `融資 3 日 ${XM.chg}%（z ${XM.z}，≤ −1.75）。${XM.td === d ? '今天' : '明天'} 08:45 開盤買 ${lots(s, est1)} 口，停損＝進場價 −1%（約 ${fmt(est1)} 點），12:00 平倉`);
  if (XM && XM.status === 'open' && mn >= 712 && mn < 720) m(`close-mg-${XM.td}`, '12:00 平倉：融資急減多', `多單 ${fmt(XM.entry)} 在 12:00 平倉`);
  if (XC && XC.status === 'watch' && XC.chg >= 0.6 && mn >= 890 && mn < 900) m(`cuplan-${XC.date}`, '銅價夜盤多：可能 15:00 做多', `銅 09:00 到現在漲 ${XC.chg}%，14:59 還在 +0.6% 以上就 15:00 開盤做多`);
  if (XC && XC.date === d && mn >= 900 && mn < 915 && (XC.status === 'pending' || XC.status === 'open')) u(`cu-${XC.date}`, '銅價夜盤多：15:00 開盤做多', (s) => `銅 09:00→14:59 漲 ${XC.chg}%（≥0.6%）。15:00 開盤買 ${lots(s, est1)} 口，停損＝進場價 −1%（約 ${fmt(est1)} 點），21:59 前平倉`);
  if (XC && XC.status === 'open' && mn >= 1310 && mn < 1319) m(`close-cu-${XC.date}`, '21:59 前平倉：銅價夜盤多', `多單 ${fmt(XC.entry)} 在 21:59 前平倉（22:00 季線多之前）`);
  // 跳空日反彈 200 點做多（2026-12-16 起實單，最多 10 口；停損、停利單一進場就掛）
  const BW = S.bw;
  if (BW && BW.gap_day) for (const t of BW.trades || []) {
    if (t.res == null) u(`bw-${BW.date}-${t.signal_at}`, '跳空日反彈：做多訊號', (s) => `進場約 ${fmt(t.entry)}，停損 ${fmt(t.stop)}（${fmt(t.entry - t.stop)} 點）、停利 ${fmt(t.tp)}，${lots(s, t.entry - t.stop, { cap: 10 })} 口；13:44 出清`);
  }
  // 跳空日反彈失敗空
  const G = S.gapv;
  if (G && G.r1 && G.day) for (const t of G.day.trades || []) {
    if (t.status === 'open' || t.status === 'pending') u(`sig-${G.date}-${t.signal_at}`, '跳空日：做空訊號', (s) => `進場約 ${fmt(t.entry)}，停損 ${fmt(t.stop)}（${fmt(t.risk)} 點），${lots(s, t.risk, { mult: 1.33 * X('gapv'), cost: 4 })} 口${lxTxt(X('gapv'))}`);
    if (t.be && t.status === 'open') m(`be-${G.date}-${t.signal_at}`, '跳空日空：移保本', `停損單改到進場價 ${fmt(t.entry)}`); }
  // 放空參考區
  const SZ = S.sz;
  if (SZ && SZ.active && SZ.today && SZ.today.touched && !SZ.today.done && SZ.today.pnl == null) u(`szin-${SZ.target}`, '放空參考區：已觸發', (s) => `${SZ.today.entry_at} 空 ${fmt(SZ.today.entry)}，停損 ${fmt(SZ.today.stop)}（${fmt(SZ.today.risk)} 點），${lots(s, SZ.today.risk, { cost: 4, mult: X('sz') })} 口${lxTxt(X('sz'))}`);
  // 大漲隔夜多
  if (OV && OV.status === 'pending') { const sp = S.ovn.stop_pct || 1, r = Math.round(OV.price * sp / 100);
    u(`ovn-${OV.date}`, '大漲隔夜多：13:44 收盤前買', (s) => `日盤漲 ${OV.pct}%，收盤買 ${lots(s, r, { mult: X('ovn') })} 口${lxTxt(X('ovn'))}，停損 ${fmt(OV.price - r)}（−${sp}%），隔天 08:45 開盤賣`); }
  // 美股開盤前順勢（極端波動＋日盤漲跌 ≥1%）：13:45 就知道今晚 15:00 做不做
  const NPN = S.nm && S.nm.np && S.nm.np.next;
  if (NPN && NPN.status === 'pending') { const sd = NPN.dir === 1 ? '多' : '空';
    u(`np-${d}`, `美股開盤前順勢：15:00 開盤做${sd}`, (s) => `日盤${NPN.day_ret > 0 ? '漲' : '跌'} ${Math.abs(NPN.day_ret)}%（極端波動中）→ 15:00 開盤做${sd} ${lots(s, NPN.est_risk, { cap: 5, mult: lossX(S, 'np', d) })} 口${lxTxt(lossX(S, 'np', d))}，進場後馬上掛停損＝進場價 ${NPN.dir === 1 ? '−' : '+'}1%（約 ${fmt(NPN.est_risk)} 點）；最晚 21:29 平倉`); }
  if (C && C.np && C.np.entry != null) { const T = C.np, sd = T.dir === 1 ? '多' : '空';
    if (T.status === 'open') u(`np-${C.date}`, `美股開盤前順勢：15:00 做${sd}`, (s) => `${T.entry_at} 進場約 ${fmt(T.entry)}，停損 ${fmt(T.stop)}（${fmt(T.risk)} 點），${lots(s, T.risk, { cap: 5, mult: X('np') })} 口${lxTxt(X('np'))}；最晚 21:29 平倉`);
    if (T.be && T.status === 'open') m(`npbe-${C.date}`, '美股開盤前順勢：移保本', `停損單改到進場價 ${fmt(T.entry)}，之後跟著${T.dir === 1 ? '最高' : '最低'}點移動（離 ${fmt(T.risk)} 點）`);
    if (T.status === 'open' && mn >= 1280 && mn < 1289) m(`close-np-${C.date}`, '21:29 前平倉：美股開盤前順勢', `${sd}單 ${fmt(T.entry)} 在 21:29 前平倉，不抱過美股開盤`); }
  // 夜盤：季線多、23:00 偏弱空、急跌反彈多
  if (C) { const nd = C.date;
    for (const [k, nm, side] of [['nl', '季線多', '多'], ['ns', '23:00 偏弱空', '空']]) { const T = C[k]; if (!T) continue;
      if (T.status === 'pending' || T.status === 'open') u(`${k}-${nd}`, `${nm}：做${side}訊號`, (s) => `${T.entry_at || (k === 'nl' ? '22:00' : '23:00')} 進場約 ${fmt(T.entry)}，停損 ${fmt(T.stop)}（${fmt(T.risk)} 點），${lots(s, T.risk, { cap: 5, half: !!T.half, mult: X(k) })} 口${T.half ? '（減半）' : ''}${lxTxt(X(k))}；${k === 'nl' ? '沒被停損就抱到隔天 08:45' : '04:59 平倉'}`);
      if (T.be && T.status === 'open') m(`${k}be-${nd}`, `${nm}：移保本`, `停損單改到進場價 ${fmt(T.entry)}`); }
    const B = C.nb; if (B && (B.status === 'pending' || B.status === 'open')) u(`nb-${nd}`, '急跌反彈多：做多訊號', (s) => `從夜盤最低 ${fmt(B.low)} 反彈，進場約 ${fmt(B.entry)}，停損 ${fmt(B.stop)}（${fmt(B.risk)} 點）、停利 ${fmt(B.tp)}，${lots(s, B.risk, { mult: X('nb') })} 口${lxTxt(X('nb'))}`); }
  // 08:35–08:50 日盤計畫
  if (wk && mn >= 515 && mn < 530) { const a = [];
    if (C && C.nl && C.nl.status === 'hold') a.push(`08:45 開盤賣：季線多 ${fmt(C.nl.entry)} 多單`);
    if (OV && OV.status === 'hold') a.push(`08:45 開盤賣：大漲隔夜多 ${fmt(OV.entry)} 多單（停損 ${fmt(OV.stop)}）`);
    if (P) a.push(`順勢回檔${dn(P.dir)}單續抱，停損單 ${fmt(P.stop)}`);
    if (S.gap && S.gap.trigger) a.push(`開盤 ≤ ${fmt(S.gap.trigger)} 是跳空日：等反彈失敗做空；跌 1% 後離最低 200 點反彈做多`);
    if (V && V.day) { a.push(V.day.on ? '跌破開盤區間空：今天做，09:15 通知掛單價' : '跌破開盤區間空：波動不夠，今天不做');
      const z = V.day.vwz; if (V.day.on && z) a.push(z.take ? `跌破VWAP空：今天會做（最近 5 筆 ${z.sum} 點），跌破時通知` : '跌破VWAP空：今天不做'); }
    m(`plan-d-${d}`, '今天日盤計畫', a.join('\n')); }
  // 13:38–13:44 日盤平倉提醒
  if (wk && mn >= 818 && mn < 825) { const a = [];
    if (O && O.status === 'open') a.push(`跌破區間空 ${fmt(O.entry)}`); if (W && W.status === 'open') a.push(`跌破VWAP空 ${fmt(W.entry)}`);
    if (G && G.r1 && G.day) for (const t of G.day.trades || []) if (t.status === 'open') a.push(`跳空日空 ${fmt(t.entry)}`);
    if (a.length) m(`close-d-${d}`, '13:44 收盤前平倉', a.join('、') + '：日盤策略不留倉'); }
  // 15:00–15:15 夜盤計畫
  if (wk && mn >= 900 && mn < 915 && C && C.date === d) { const a = [], dc = C.day_close;
    a.push(C.above_ma ? `季線多：22:00 判斷（21:59 高於夜盤 VWAP 和 ${fmt(dc)} 就做多）` : '季線多：日盤在季線下，今晚不做');
    a.push(`23:00 偏弱空：22:59 低於夜盤 VWAP 50 點以上、也低於 ${fmt(dc)} 就做空`);
    a.push(`急跌反彈多：先跌破 ${fmt(dc * 0.99)}，再反彈 400 點才做多`);
    if (C.np) a.unshift(C.np.entry != null ? `美股開盤前順勢：${C.np.dir === 1 ? '多' : '空'}單 ${fmt(C.np.entry)}，停損 ${fmt(C.np.stop)}，21:29 前平倉` : C.np.status === 'off' ? '美股開盤前順勢：不是極端波動，今晚不做' : '美股開盤前順勢：日盤漲跌沒到 1%，今晚不做');
    if (n && n.dir) { const dd = n.dir, ok = dd.all && dd.all === dd.daily; a.push(P ? `順勢回檔：持有${dn(P.dir)}單，停損 ${fmt(P.stop)}` : ok ? `順勢回檔：只找${dn(dd.all)}點，訊號出現時通知` : '順勢回檔：方向不一致，先不做'); }
    m(`plan-n-${d}`, '今晚夜盤計畫', a.join('\n')); }
  // 04:50–04:59 夜盤平倉提醒
  if (mn >= 290 && mn < 299 && C) { const a = [];
    if (C.ns && C.ns.status === 'open') a.push(`23:00 偏弱空 ${fmt(C.ns.entry)}`); if (C.nb && C.nb.status === 'open') a.push(`急跌反彈多 ${fmt(C.nb.entry)}`);
    if (a.length) m(`close-n-${C.date}`, '04:59 夜盤收盤前平倉', a.join('、')); }
  return out;
}
