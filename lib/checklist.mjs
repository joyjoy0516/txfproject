// 進場前檢查：把使用者自己的交易習慣整理成即時對照表
//   區間位置：現價在近 60 分鐘區間的哪裡（做多看離低點多近、做空看離高點多近）
//   前 15 分鐘走勢：逆勢（跌了才買、漲了才空）還是順勢
//   時段：夜盤 19:00–24:00 最好，00:00 以後虧
// 注意：這些條件寫成自動訊號時 5 年回測是虧的，所以只當下單前的檢查清單，不是買賣訊號
import { classify } from './market.mjs';

const toMin = (k) => +k.slice(11, 13) * 60 + +k.slice(14, 16);
const sessKey = (k) => { const c = classify(k.slice(0, 10), toMin(k), 1); return c ? c.session + c.sdate : null; };

function timeItem(min, session) {
  if (session === 'day') return { g: 'y', v: '日盤', note: '你的紀錄主要在夜盤，日盤只當參考' };
  if (min < 5 * 60 + 1) return { g: 'r', v: '凌晨', note: '00:00 以後：你的紀錄 14 筆、勝率 57%，整體是虧的' };
  if (min < 17 * 60) return { g: 'y', v: '夜盤前段', note: '15:00–17:00 你的紀錄很少' };
  if (min < 19 * 60) return { g: 'y', v: '17–19 點', note: '你的紀錄 6 筆、勝率 50%' };
  if (min < 21 * 60 + 30) return { g: 'g', v: '19:00–21:30', note: '你最好的時段：勝率 83%' };
  if (min < 23 * 60) return { g: 'g', v: '21:30–23:00', note: '美股開盤：勝率 69%，波動大' };
  return { g: 'g', v: '23–24 點', note: '勝率 83%（筆數少）' };
}

export function checklist(m, price) {
  const keys = Object.keys(m).sort();
  if (!keys.length) return null;
  const last = keys.at(-1), s0 = sessKey(last);
  if (!s0) return null;
  let i = keys.length - 1;
  while (i > 0 && sessKey(keys[i - 1]) === s0) i--;
  const ses = keys.slice(i).map((k) => ({ k, h: m[k][1], l: m[k][2], c: m[k][3], v: m[k][4] }));
  const p = price ?? ses.at(-1).c;
  const w = ses.slice(-60);
  const hi = Math.max(...w.map((x) => x.h), p), lo = Math.min(...w.map((x) => x.l), p), rng = hi - lo;
  const ref = ses.length > 15 ? ses.at(-16).c : ses[0].c;
  const chg = p - ref, chgPct = (chg / ref) * 100;
  let pv = 0, vv = 0;
  for (const x of ses) { pv += ((x.h + x.l + x.c) / 3) * x.v; vv += x.v; }
  const vwap = vv ? pv / vv : null;
  const session = s0.startsWith('day') ? 'day' : 'night';
  const enough = ses.length >= 20 && rng > 0;
  const time = timeItem(toMin(last), session);

  const side = (dir) => {
    const pos = enough ? (dir > 0 ? (p - lo) / rng : (hi - p) / rng) : null;
    const posItem = pos == null
      ? { g: 'y', v: '—', note: '開盤不到 20 分鐘，區間還不準' }
      : pos < 0.2 ? { g: 'g', v: `${Math.round(pos * 100)}%`, note: `${dir > 0 ? '接近低點' : '接近高點'}：你的紀錄勝率 91%` }
      : pos < 0.4 ? { g: 'g', v: `${Math.round(pos * 100)}%`, note: '你的紀錄勝率 82%' }
      : pos < 0.6 ? { g: 'y', v: `${Math.round(pos * 100)}%`, note: '區間中間：勝率 60%' }
      : pos < 0.8 ? { g: 'r', v: `${Math.round(pos * 100)}%`, note: '你最常虧錢的位置：勝率只有 30%' }
      : { g: 'r', v: `${Math.round(pos * 100)}%`, note: dir > 0 ? '追高：勝率 50%' : '殺低：勝率 50%' };
    const counter = dir * chg < 0, flat = Math.abs(chgPct) < 0.1;
    const moveItem = flat
      ? { g: 'y', v: `${chg > 0 ? '+' : ''}${Math.round(chg)} 點`, note: '前 15 分鐘幾乎沒動，不算逆勢也不算順勢' }
      : counter ? { g: 'g', v: `${chg > 0 ? '+' : ''}${Math.round(chg)} 點`, note: `逆勢（${dir > 0 ? '跌了才買' : '漲了才空'}）：你的獲利主力，勝率 73%、獲利因子 7.3` }
      : { g: 'y', v: `${chg > 0 ? '+' : ''}${Math.round(chg)} 點`, note: '順勢追單：你的紀錄約打平（獲利因子 1.05）' };
    const items = [
      { k: '區間位置', ...posItem, sub: pos == null ? '' : `近 60 分鐘 ${Math.round(lo)}～${Math.round(hi)}` },
      { k: '前 15 分鐘', ...moveItem, sub: `${chgPct > 0 ? '+' : ''}${chgPct.toFixed(2)}%` },
      { k: '時段', ...time, sub: '' },
    ];
    const gN = items.filter((x) => x.g === 'g').length, red = items.filter((x) => x.g === 'r');
    const verdict = red.length ? { g: 'r', t: `避開：${red.map((x) => x.k).join('、')}是你紀錄裡虧錢的情境` }
      : gN === 3 ? { g: 'g', t: '3 項都符合你的獲利模式' }
      : { g: 'y', t: `${gN} 項符合，其他普通` };
    return { pos, items, green: gN, verdict };
  };

  return {
    session, at: last.slice(11), price: p, hi60: hi, lo60: lo, chg15: Math.round(chg), chg15_pct: +chgPct.toFixed(2),
    vwap: vwap && Math.round(vwap), vwap_diff: vwap && Math.round(p - vwap),
    long: side(1), short: side(-1),
  };
}
