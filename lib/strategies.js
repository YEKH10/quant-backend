// 九套策略 + 综合交易计划 + 引擎汇总。
// 移植自看板 HTML（纯 Node 模块，已剥离 document/window/localStorage/DOM）。
// 口径：同一 K 线数组应产出与看板一致的 signal / 综合分 / 关键位 / 计划。

import {
  fmt, pct, clamp, sma, std, rsi, hhv, llv, crossUp, crossDn,
} from "./util.js";

export const CONFIG = {
  klineLen: 800,
  darvasN: 20,
  darvasVol: 1.5,
  maShort: 20, maLong: 60,
  bollN: 20, bollK: 2,
  turtleN: 20, turtleExit: 10,
  rangeN: 20,
  rangeMinAmp: 0.06,
  rangeMaxAmp: 0.22,
  rangePosBuy: 0.30,
  rangePosBuyHard: 0.12,
  rangePosSell: 0.70,
  rangeRsiLow: 45,
  rangeRsiHigh: 65,
  rangeVolShrink: 0.85,
  rangeBreakBuf: 0.02,
  rangeTouchBuf: 0.015,
  rangeHammer: 1.5,
  gannFib: [0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875],
  gannTimeWin: [30, 45, 90],
  waveLookback: 120,
};

// 1 达瓦斯箱体
export function stratDarvas(k) {
  const n = k.length, i = n - 1, c = k[i].c, v = k[i].v;
  const N = CONFIG.darvasN;
  const boxTop = hhv(k.map((x) => x.h), N, i - 1);
  const boxBot = llv(k.map((x) => x.l), N, i - 1);
  const amp = (boxTop - boxBot) / boxBot * 100;
  const vma5 = sma(k.map((x) => x.v), 5)[i - 1] || 0;
  const volOk = v >= vma5 * CONFIG.darvasVol;
  const breakUp = c > boxTop && volOk;
  const breakDn = c < boxBot;
  let signal = "watch", badge = "b-watch", title = "箱体震荡 / 等待突破";
  const sig = [];
  if (breakUp) {
    signal = "buy"; badge = "b-buy"; title = "放量突破箱顶";
    sig.push(`收盘 ${fmt(c)} 站上箱顶 ${fmt(boxTop)}，量能 ${fmt(v / 10000, 1)}万手 ≥ 5日均量 ${fmt(vma5 / 10000, 1)}万手×${CONFIG.darvasVol}`);
  } else if (breakDn) {
    signal = "sell"; badge = "b-sell"; title = "跌破箱底";
    sig.push(`收盘 ${fmt(c)} 跌破箱底 ${fmt(boxBot)}，箱体失效，按纪律离场`);
  } else {
    sig.push(`近 ${N} 日箱体：${fmt(boxBot)} ~ ${fmt(boxTop)}，振幅 ${fmt(amp, 1)}%`);
    sig.push(`现价距箱顶 ${pct((c - boxTop) / boxTop * 100)}，距箱底 ${pct((c - boxBot) / boxBot * 100)}`);
    if (c > boxTop) sig.push("已在箱顶上方但量能不足，警惕假突破，需放量确认");
    if (c < boxBot) sig.push("已在箱底下方，等待企稳或止损确认");
  }
  const levels = [
    { t: "箱顶压力", v: boxTop, cls: "res" }, { t: "箱底支撑", v: boxBot, cls: "sup" },
    { t: "突破止损(箱顶)", v: boxTop, cls: "gold" }, { t: "破位离场线", v: boxBot, cls: "sup" },
  ];
  return { key: "darvas", name: "达瓦斯箱体", signal, badge, title, desc: "放量收盘突破箱顶买入，跌破箱底止损；突破后压力变支撑。", sig, levels };
}

// 2 江恩回撤 + 时间窗
export function stratGann(k) {
  const n = k.length, i = n - 1, c = k[i].c;
  const look = Math.min(120, n);
  let hi = -Infinity, hiIdx = 0, lo = Infinity, loIdx = 0;
  for (let j = n - look; j < n; j++) {
    if (k[j].h > hi) { hi = k[j].h; hiIdx = j; }
    if (k[j].l < lo) { lo = k[j].l; loIdx = j; }
  }
  const up = hiIdx > loIdx;
  const base = up ? lo : hi, top = up ? hi : lo;
  const baseIdx = up ? loIdx : hiIdx, topIdx = up ? hiIdx : loIdx;
  const rng = top - base;
  const levels = [];
  CONFIG.gannFib.forEach((f) => {
    const price = up ? top - rng * f : base + rng * f;
    levels.push({ t: `回撤 ${(f * 100).toFixed(1)}%`, v: price, cls: f <= 0.25 ? "res" : (f >= 0.625 ? "sup" : "gold") });
  });
  const anchor = k[baseIdx];
  const anchorDate = new Date(anchor.d + "T00:00:00");
  const today = new Date(k[i].d + "T00:00:00");
  const days = Math.round((today - anchorDate) / 86400000);
  const wins = CONFIG.gannTimeWin.map((w) => {
    const d = new Date(anchorDate.getTime() + w * 86400000);
    return { w, date: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}` };
  });
  let signal = "watch", badge = "b-watch", title = "江恩位观察";
  const sig = [];
  sig.push(`波段锚点：${up ? "低点" : "高点"} ${anchor.d} ${fmt(base)} → ${up ? "高点" : "低点"} ${k[topIdx].d} ${fmt(top)}（${days} 个自然日）`);
  let zone = "";
  for (let f = 0; f < CONFIG.gannFib.length; f++) {
    const p = up ? top - rng * CONFIG.gannFib[f] : base + rng * CONFIG.gannFib[f];
    if (Math.abs(c - p) / p < 0.015) { zone = `现价接近 ${(CONFIG.gannFib[f] * 100).toFixed(1)}% 回撤位 ${fmt(p)}`; break; }
  }
  if (zone) sig.push(zone);
  sig.push("时间窗（自锚点起算）：" + wins.map((w) => `${w.w}日→${w.date}`).join("，"));
  sig.push("角度线需在软件中固定比例尺后绘制，本看板不伪造精确角度价位；江恩为主观辅助，需量价确认。");
  return { key: "gann", name: "江恩回撤/时间窗", signal, badge, title, desc: "百分比回撤位 + 关键时间窗；角度线主观性强，仅作共振参考。", sig, levels };
}

// 3 均线趋势
export function stratMA(k) {
  const c = k.map((x) => x.c), n = k.length, i = n - 1;
  const m20 = sma(c, CONFIG.maShort), m60 = sma(c, CONFIG.maLong);
  const m5 = sma(c, 5);
  let signal = "watch", badge = "b-watch", title = "均线缠绕";
  const sig = [];
  const a = m20[i], b = m60[i];
  if (a && b) {
    if (c[i] > a && a > b) { signal = "buy"; badge = "b-buy"; title = "多头排列"; sig.push(`收盘 ${fmt(c[i])} > MA20 ${fmt(a)} > MA60 ${fmt(b)}，中期趋势向上`); }
    else if (c[i] < a && a < b) { signal = "sell"; badge = "b-sell"; title = "空头排列"; sig.push(`收盘 ${fmt(c[i])} < MA20 ${fmt(a)} < MA60 ${fmt(b)}，中期趋势向下`); }
    else { sig.push(`MA20 ${fmt(a)} / MA60 ${fmt(b)}，现价 ${fmt(c[i])}，趋势未明确`); }
    if (crossUp(m20, m60, i)) { signal = "buy"; badge = "b-buy"; title = "MA20 上穿 MA60（金叉）"; sig.push("出现金叉信号"); }
    if (crossDn(m20, m60, i)) { signal = "sell"; badge = "b-sell"; title = "MA20 下穿 MA60（死叉）"; sig.push("出现死叉信号"); }
  }
  if (m5[i] && a) {
    if (c[i] > m5[i] && m5[i] > a) sig.push("短期 MA5 与 MA20 同向向上，回踩 MA20 可作观察点");
    if (c[i] < m5[i] && m5[i] < a) sig.push("短期 MA5 与 MA20 同向向下，反弹受压");
  }
  const levels = [{ t: "MA20", v: a, cls: "gold" }, { t: "MA60", v: b, cls: "gold" }, { t: "MA5", v: m5[i], cls: "res" }];
  return { key: "ma", name: "均线趋势", signal, badge, title, desc: "MA5/20/60 排列与金叉死叉，趋势跟随，滞后于拐点。", sig, levels };
}

// 4 多因子打分（技术面近似，0-100）
export function stratFactor(k, q) {
  const c = k.map((x) => x.c), v = k.map((x) => x.v), n = k.length, i = n - 1;
  const m20 = sma(c, 20), m60 = sma(c, 60), m5v = sma(v, 5), m20v = sma(v, 20);
  let score = 50; const parts = [];
  // 趋势 20
  let t = 0;
  if (c[i] > m20[i]) t += 8; if (m20[i] && m60[i] && m20[i] > m60[i]) t += 7; if (c[i] > m60[i]) t += 5;
  score += t - 10; parts.push(`趋势 ${t}/20`);
  // 动量 15：20日涨幅
  const ret20 = c[i] / c[i - 20] - 1; const rm = clamp(ret20 / 0.20, -1, 1); score += rm * 7.5; parts.push(`20日动量 ${pct(ret20 * 100)}`);
  // 量能 12
  let vol = 0; if (m5v[i] && m20v[i] && m5v[i] > m20v[i]) vol = 12; else if (m5v[i] && m20v[i] && m5v[i] < m20v[i] * 0.8) vol = 3;
  score += vol - 6; parts.push(`量能 ${vol}/12`);
  // 位置 12：距60日高/低
  const h60 = hhv(k.map((x) => x.h), 60, i), l60 = llv(k.map((x) => x.l), 60, i);
  const pos = (c[i] - l60) / (h60 - l60 || 1); let ps = 12; if (pos > 0.9) ps = 6; else if (pos < 0.2) ps = 7;
  score += ps - 6; parts.push(`60日位置 ${(pos * 100).toFixed(0)}%`);
  // RSI 12
  const r = rsi(c, 14)[i]; let rs = 7; if (r >= 45 && r <= 68) rs = 12; else if (r > 78) rs = 4; else if (r < 30) rs = 7;
  score += rs - 6; parts.push(`RSI14 ${fmt(r, 0)}`);
  // 波动率 10：近20日日收益标准差年化，适中加分、过热/过低减分
  const rets = []; for (let j = i - 19; j <= i; j++) { if (j > 0) rets.push(c[j] / c[j - 1] - 1); }
  const volArr = std(rets, Math.min(20, rets.length));
  const vol20 = volArr[volArr.length - 1] || 0;
  const annVol = vol20 * Math.sqrt(244); let vs = 7;
  if (annVol >= 0.18 && annVol <= 0.45) vs = 10; else if (annVol > 0.60) vs = 3; else if (annVol < 0.12) vs = 6;
  score += vs - 5; parts.push(`年化波动 ${(annVol * 100).toFixed(0)}% ${vs}/10`);
  // 换手率 9：优先实时行情 turnover，缺失时用成交量/流通股本兜底
  let turn = null, turnSrc = "";
  if (q && q.turnover > 0) { turn = q.turnover; turnSrc = "实时"; }
  else if (q && q.floatCap > 0 && v[i] > 0) { turn = v[i] / (q.floatCap * 1e8) * 100; turnSrc = "估算"; }
  let ts = 5;
  if (turn != null) { if (turn >= 1.5 && turn <= 12) ts = 9; else if (turn > 20) ts = 4; else if (turn < 0.5) ts = 3; }
  score += ts - 4.5;
  parts.push(turn != null ? `换手 ${turn.toFixed(2)}%(${turnSrc}) ${ts}/9` : "换手 无数据 5/9");
  // 量价背离 10：价创20日新高但5日均量低于20日均量（顶背离）减分；价创20日新低但缩量（抛压衰竭）加分
  let ds = 6; const hi20 = hhv(c, 20, i), lo20 = llv(c, 20, i);
  const volShrink = m5v[i] && m20v[i] && m5v[i] < m20v[i] * 0.85;
  if (c[i] >= hi20 - 1e-9 && volShrink) { ds = 2; parts.push("量价背离：价创20日新高但量能萎缩 2/10"); }
  else if (c[i] <= lo20 + 1e-9 && volShrink) { ds = 9; parts.push("缩量创新低：抛压衰竭 9/10"); }
  else { parts.push("量价配合正常 6/10"); }
  score += ds - 5;
  score = Math.round(clamp(score, 0, 100));
  let signal = "watch", badge = "b-watch", title = "中性";
  if (score >= 70) { signal = "buy"; badge = "b-buy"; title = "技术面偏强"; }
  else if (score <= 35) { signal = "sell"; badge = "b-sell"; title = "技术面偏弱"; }
  const sig = parts.map((p) => "· " + p);
  sig.push("注：本分为纯技术面近似，未含盈利/营收/估值等基本面因子，CAN SLIM 基本面需人工核对。");
  return { key: "factor", name: "多因子打分", signal, badge, title, desc: "趋势/动量/量能/位置/RSI/波动/换手/量价背离八维加权，0-100 分，仅技术面。", sig, levels: [], score };
}

// 5 艾略特波浪（简化）
export function stratWave(k) {
  const n = k.length, i = n - 1;
  const look = Math.min(CONFIG.waveLookback, n);
  const seg = k.slice(n - look);
  const piv = [];
  for (let j = 2; j < seg.length - 2; j++) {
    const h = seg[j].h, l = seg[j].l;
    if (h >= seg[j - 1].h && h >= seg[j - 2].h && h >= seg[j + 1].h && h >= seg[j + 2].h) piv.push({ idx: j, price: h, type: "H", d: seg[j].d });
    if (l <= seg[j - 1].l && l <= seg[j - 2].l && l <= seg[j + 1].l && l <= seg[j + 2].l) piv.push({ idx: j, price: l, type: "L", d: seg[j].d });
  }
  const clean = [];
  for (const p of piv) {
    if (clean.length && clean[clean.length - 1].type === p.type) {
      const q = clean[clean.length - 1];
      if ((p.type === "H" && p.price > q.price) || (p.type === "L" && p.price < q.price)) clean[clean.length - 1] = p;
    } else clean.push(p);
  }
  const last5 = clean.slice(-5);
  let signal = "watch", badge = "b-watch", title = "波浪结构观察";
  const sig = [];
  if (last5.length >= 4) {
    const hs = last5.filter((p) => p.type === "H"), ls = last5.filter((p) => p.type === "L");
    sig.push("近期摆动点：" + last5.map((p) => `${p.type} ${fmt(p.price)}(${p.d.slice(5)})`).join(" → "));
    if (hs.length >= 2 && ls.length >= 2 && hs[hs.length - 1].price > hs[hs.length - 2].price && ls[ls.length - 1].price > ls[ls.length - 2].price) {
      title = "高点/低点抬高（上升结构）"; signal = "buy"; badge = "b-buy";
      sig.push("高点与低点同步抬高，符合上升推动结构特征；若当前自最后高点回落，需观察是否为第4浪回调，支撑参考前一低点。");
    } else if (hs.length >= 2 && ls.length >= 2 && hs[hs.length - 1].price < hs[hs.length - 2].price && ls[ls.length - 1].price < ls[ls.length - 2].price) {
      title = "高点/低点下移（下降结构）"; signal = "sell"; badge = "b-sell";
      sig.push("高点与低点同步下移，符合下降推动结构特征；反弹压力参考前一高点。");
    } else {
      sig.push("结构未形成明确的抬高/下移序列，波浪计数存在多种可能，不宜主观数浪。");
    }
  } else {
    sig.push("摆动点不足，无法可靠划分波浪；艾略特波浪主观性强，同一走势可有多种数法。");
  }
  const levels = [];
  if (last5.length) { const lp = last5[last5.length - 1]; levels.push({ t: "最近摆动" + lp.type, v: lp.price, cls: lp.type === "H" ? "res" : "sup" }); }
  return { key: "wave", name: "艾略特波浪(简化)", signal, badge, title, desc: "用摆动高低点近似判断推动结构；波浪划分主观，仅作结构提示。", sig, levels };
}

// 6 布林带
export function stratBoll(k) {
  const c = k.map((x) => x.c), n = k.length, i = n - 1;
  const m = sma(c, CONFIG.bollN), sd = std(c, CONFIG.bollN);
  const mid = m[i], up = mid + CONFIG.bollK * sd[i], dn = mid - CONFIG.bollK * sd[i];
  const bw = (up - dn) / mid * 100;
  let signal = "watch", badge = "b-watch", title = "布林带中性";
  const sig = [];
  if (c[i] >= up) { signal = "buy"; badge = "b-buy"; title = "触及/突破上轨"; sig.push(`收盘 ${fmt(c[i])} 站上上轨 ${fmt(up)}，强势但短线超买，注意回踩中轨`); }
  else if (c[i] <= dn) { signal = "sell"; badge = "b-sell"; title = "触及/跌破下轨"; sig.push(`收盘 ${fmt(c[i])} 跌破下轨 ${fmt(dn)}，弱势但可能超跌反弹，勿盲目抄底`); }
  else if (c[i] > mid) { title = "中轨上方运行"; sig.push(`现价位于中轨 ${fmt(mid)} 与上轨 ${fmt(up)} 之间，偏强`); }
  else { title = "中轨下方运行"; sig.push(`现价位于下轨 ${fmt(dn)} 与中轨 ${fmt(mid)} 之间，偏弱`); }
  sig.push(`带宽 ${fmt(bw, 1)}%（${bw < 10 ? "收窄，可能酝酿变盘" : bw > 25 ? "扩张，波动加大" : "常态"}）`);
  const levels = [{ t: "上轨", v: up, cls: "res" }, { t: "中轨", v: mid, cls: "gold" }, { t: "下轨", v: dn, cls: "sup" }];
  return { key: "boll", name: "布林带", signal, badge, title, desc: "20日均值±2倍标准差；触轨不等于反转，需结合趋势与量能。", sig, levels };
}

// 7 海龟交易系统（唐奇安通道）
export function stratTurtle(k) {
  const h = k.map((x) => x.h), l = k.map((x) => x.l), c = k.map((x) => x.c), n = k.length, i = n - 1;
  const entry = hhv(h, CONFIG.turtleN, i - 1);
  const exit = llv(l, CONFIG.turtleExit, i - 1);
  const entryL = llv(l, CONFIG.turtleN, i - 1);
  let signal = "watch", badge = "b-watch", title = "通道内观望";
  const sig = [];
  if (c[i] > entry) { signal = "buy"; badge = "b-buy"; title = "突破20日高点(海龟买入)"; sig.push(`收盘 ${fmt(c[i])} 突破前 ${CONFIG.turtleN} 日高点 ${fmt(entry)}，海龟趋势买入信号；止损参考入场后 ATR 或 10 日低点 ${fmt(exit)}`); }
  else if (c[i] < exit) { signal = "sell"; badge = "b-sell"; title = "跌破10日低点(海龟离场)"; sig.push(`收盘 ${fmt(c[i])} 跌破前 ${CONFIG.turtleExit} 日低点 ${fmt(exit)}，海龟离场信号`); }
  else { sig.push(`唐奇安通道：${fmt(entryL)} ~ ${fmt(entry)}（${CONFIG.turtleN}日），离场线 ${fmt(exit)}（${CONFIG.turtleExit}日）`);
    sig.push(`现价距上轨 ${pct((c[i] - entry) / entry * 100)}，距下轨 ${pct((c[i] - entryL) / entryL * 100)}`); }
  const tr = [];
  for (let j = 1; j < n; j++) tr.push(Math.max(h[j] - l[j], Math.abs(h[j] - c[j - 1]), Math.abs(l[j] - c[j - 1])));
  const atr = sma(tr, 14)[tr.length - 1] || 0;
  const stopLong = c[i] - 2 * atr;
  const levels = [{ t: "20日突破位", v: entry, cls: "res" }, { t: "10日离场位", v: exit, cls: "sup" }, { t: "ATR止损参考(2×ATR)", v: stopLong, cls: "gold" }];
  return { key: "turtle", name: "海龟交易系统", signal, badge, title, desc: "突破20日高点买入、跌破10日低点离场；趋势跟随，震荡市易反复假突破。", sig, levels };
}

// 8 CAN SLIM（技术面近似，基本面人工）
export function stratCanslim(k, q) {
  const c = k.map((x) => x.c), v = k.map((x) => x.v), n = k.length, i = n - 1;
  const m50 = sma(c, 50), m200 = sma(c, 200);
  const h250 = hhv(k.map((x) => x.h), Math.min(250, n), i);
  const vma5 = sma(v, 5), vma50 = sma(v, 50);
  let score = 0; const sig = [];
  sig.push("C 当季每股收益、A 年度盈利：需在财报/行情软件核对（要求同比高增长，CAN SLIM 偏好 ≥25%）。");
  const nearHigh = c[i] >= h250 * 0.92;
  if (nearHigh) { score += 1; sig.push(`N 新高：现价距近250日高点 ${pct((c[i] - h250) / h250 * 100)}，接近新高区（加分）`); }
  else sig.push(`N 新高：距近250日高点 ${pct((c[i] - h250) / h250 * 100)}，未接近新高`);
  if (vma5[i] && vma50[i] && vma5[i] > vma50[i]) { score += 1; sig.push("S 量能：5日均量高于50日均量，资金活跃度上升（加分）"); }
  else sig.push("S 量能：短期均量未明显放大");
  const r20 = c[i] / c[i - 20] - 1, r60 = c[i] / c[i - 60] - 1;
  if (r20 > 0 && r60 > 0) { score += 1; sig.push(`L 相对强度：20日 ${pct(r20 * 100)}、60日 ${pct(r60 * 100)} 均为正，强于自身趋势（加分）`); }
  else sig.push(`L 相对强度：20日 ${pct(r20 * 100)}、60日 ${pct(r60 * 100)}，动量不足`);
  sig.push("I 机构持仓：需在 F10/龙虎榜/基金季报核对机构与北向持仓变化。");
  sig.push("M 大盘方向：需确认上证指数/深证成指处于上升趋势（CAN SLIM 认为约 3/4 股票随大盘，大盘走弱时不新开仓）。");
  if (m50[i] && m200[i] && c[i] > m50[i] && m50[i] > m200[i]) { score += 1; sig.push("价格在 MA50/MA200 上方且多头排列，趋势环境良好（加分）"); }
  else sig.push("均线未形成 MA50>MA200 且价在其上的多头结构");
  let signal = "watch", badge = "b-watch", title = "CAN SLIM 待人工确认";
  if (score >= 4) { signal = "buy"; badge = "b-buy"; title = "技术面条件较齐"; }
  else if (score <= 1) { signal = "sell"; badge = "b-sell"; title = "技术面条件不足"; }
  sig.unshift(`技术面可自动核对项得分 ${score}/5（C/A/I/M 需人工）`);
  const levels = [{ t: "250日高点", v: h250, cls: "res" }, { t: "MA50", v: m50[i], cls: "gold" }, { t: "MA200", v: m200[i], cls: "gold" }];
  return { key: "canslim", name: "CAN SLIM(技术近似)", signal, badge, title, desc: "欧奈尔成长选股法；本工具仅自动核对 N/S/L 与均线，盈利/机构/大盘需人工。", sig, levels };
}

// 9 震荡箱体（区间高抛低吸）
export function stratRange(k) {
  const n = k.length, i = n - 1, c = k[i].c, v = k[i].v;
  const N = CONFIG.rangeN;
  const top = hhv(k.map((x) => x.h), N, i - 1);
  const bot = llv(k.map((x) => x.l), N, i - 1);
  const amp = (top - bot) / bot;
  const mid = (top + bot) / 2;
  const pos = (top > bot) ? (c - bot) / (top - bot) : 0.5;
  const r = rsi(k.map((x) => x.c), 14)[i];
  const vma5 = sma(k.map((x) => x.v), 5)[i - 1] || 0;
  const bar = k[i];
  const body = Math.abs(bar.c - bar.o);
  const bodyMin = Math.max(c * 0.001, 1e-6);
  const bodyEff = Math.max(body, bodyMin);
  const lowerShadow = Math.min(bar.o, bar.c) - bar.l;
  const upperShadow = bar.h - Math.max(bar.o, bar.c);
  const bullish = bar.c >= bar.o;
  const hammer = body >= bodyMin && lowerShadow >= bodyEff * CONFIG.rangeHammer && lowerShadow > upperShadow;
  const bullLower = bullish && body >= bodyMin && lowerShadow >= bodyEff * 0.8;
  const shrink = vma5 > 0 && v <= vma5 * CONFIG.rangeVolShrink;
  const inRange = amp >= CONFIG.rangeMinAmp && amp <= CONFIG.rangeMaxAmp;
  const breakDown = c < bot * (1 - CONFIG.rangeBreakBuf);
  const breakUp = c > top * (1 + CONFIG.rangeBreakBuf);
  const touchBot = bar.l <= bot * (1 + CONFIG.rangeTouchBuf);
  const touchTop = bar.h >= top * (1 - CONFIG.rangeTouchBuf);
  let signal = "watch", badge = "b-watch", title = "箱体区间观察";
  const sig = [];
  if (breakDown) {
    signal = "sell"; badge = "b-sell"; title = "跌破箱体下沿（区间失效）";
    sig.push(`收盘 ${fmt(c)} 跌破箱底 ${fmt(bot)}（缓冲 ${(CONFIG.rangeBreakBuf * 100).toFixed(0)}%），震荡箱体失效，按纪律离场，不盲目补仓。`);
  } else if (!inRange) {
    if (amp < CONFIG.rangeMinAmp) { title = "窄幅横盘，空间不足"; sig.push(`近 ${N} 日箱体 ${fmt(bot)} ~ ${fmt(top)}，振幅仅 ${pct(amp * 100)}，低于 ${(CONFIG.rangeMinAmp * 100).toFixed(0)}% 最小空间，高抛低吸覆盖不了成本，观望。`); }
    else { title = "振幅过大，非震荡市"; sig.push(`近 ${N} 日振幅 ${pct(amp * 100)} 超过 ${(CONFIG.rangeMaxAmp * 100).toFixed(0)}%，更像趋势/剧烈波动，震荡高抛低吸易被单边打损，改用达瓦斯/海龟等趋势策略。`); }
  } else {
    sig.push(`近 ${N} 日震荡箱体：${fmt(bot)} ~ ${fmt(top)}（中轨 ${fmt(mid)}），振幅 ${pct(amp * 100)}，现价位于区间 ${(pos * 100).toFixed(0)}% 分位。`);
    sig.push(`RSI14 ${fmt(r, 0)}，5 日均量 ${fmt(vma5 / 10000, 1)} 万手，当日量 ${fmt(v / 10000, 1)} 万手${shrink ? "（缩量）" : ""}。`);
    const nearTop = pos >= CONFIG.rangePosSell || touchTop || (r != null && r >= CONFIG.rangeRsiHigh) || breakUp;
    const nearBot = pos <= CONFIG.rangePosBuy || touchBot;
    const oversold = r != null && r <= CONFIG.rangeRsiLow;
    const stabilize = hammer || bullLower || (shrink && bullish);
    const hardBottom = pos <= CONFIG.rangePosBuyHard;
    if (nearTop) {
      signal = "sell"; badge = "b-sell"; title = breakUp ? "放量突破箱顶（止盈/转趋势）" : "箱体上沿高抛/止盈";
      const why = [];
      if (breakUp) why.push(`收盘 ${fmt(c)} 有效站上箱顶 ${fmt(top)}`);
      if (pos >= CONFIG.rangePosSell) why.push(`区间分位 ${(pos * 100).toFixed(0)}% 接近箱顶`);
      if (touchTop) why.push("盘中触及箱顶压力");
      if (r != null && r >= CONFIG.rangeRsiHigh) why.push(`RSI ${fmt(r, 0)} 超买`);
      sig.push(breakUp
        ? `收盘有效突破箱顶 ${fmt(top)}，震荡仓逢高止盈；若放量站稳可按达瓦斯/海龟等趋势策略重新评估，空仓不追高。`
        : `现价靠近箱顶 ${fmt(top)}，${why.join("、")}，震荡策略逢高止盈；若放量收盘有效突破箱顶则可能转为趋势，空仓不追、持仓可按趋势策略重新评估。`);
    } else if (nearBot && (oversold || stabilize || hardBottom)) {
      signal = "buy"; badge = "b-buy"; title = "箱体下沿低吸";
      const why = [];
      if (hardBottom) why.push(`分位 ${(pos * 100).toFixed(0)}% 极近箱底`);
      if (touchBot) why.push("盘中下探箱底获支撑");
      if (oversold) why.push(`RSI ${fmt(r, 0)} 偏弱/超卖`);
      if (hammer) why.push("长下影企稳 K 线");
      else if (bullLower) why.push("收阳带下影承接");
      if (shrink && bullish) why.push("缩量收阳企稳");
      sig.push(`现价靠近箱底 ${fmt(bot)}（区间分位 ${(pos * 100).toFixed(0)}%），${why.join("、")}，按震荡策略低吸；止损参考有效跌破箱底 ${fmt(bot * (1 - CONFIG.rangeBreakBuf))}（约 ${(CONFIG.rangeBreakBuf * 100).toFixed(0)}% 缓冲）。`);
    } else {
      const miss = [];
      if (!nearBot) miss.push(`未到下沿低吸区（分位≤${(CONFIG.rangePosBuy * 100).toFixed(0)}% 或盘中触底）`);
      if (!(oversold || stabilize || hardBottom)) miss.push("下沿暂无超卖/企稳确认");
      sig.push(`处于箱体中部或下沿但未确认，${miss.join("，")}，观望。`);
    }
  }
  const levels = [
    { t: "箱顶压力", v: top, cls: "res" },
    { t: "箱底支撑", v: bot, cls: "sup" },
    { t: "箱体中轨", v: mid, cls: "gold" },
    { t: "下沿低吸区上界", v: bot + (top - bot) * CONFIG.rangePosBuy, cls: "sup" },
    { t: "上沿高抛区下界", v: top - (top - bot) * (1 - CONFIG.rangePosSell), cls: "res" },
  ];
  return { key: "range", name: "震荡箱体(高抛低吸)", signal, badge, title, desc: "在明确箱体内于下沿超卖/企稳时低吸、上沿超买/触顶时高抛；有效跌破箱底止损。仅适合震荡市，单边趋势与窄幅横盘不适用，箱底买点常位于 MA60 下方，回测建议关闭 MA60 趋势过滤或仅作保守参考，不构成投资建议。", sig, levels };
}

/* ===================== 综合交易计划 ===================== */
const r2 = (x) => Math.round(x * 100) / 100;

function calcATR(hist) {
  const h = hist.map((x) => x.h), l = hist.map((x) => x.l), c = hist.map((x) => x.c), tr = [];
  for (let j = 1; j < hist.length; j++) tr.push(Math.max(h[j] - l[j], Math.abs(h[j] - c[j - 1]), Math.abs(l[j] - c[j - 1])));
  if (!tr.length) return 0;
  const a = sma(tr, 14), v = a[a.length - 1];
  if (v != null && !isNaN(v)) return v;
  return tr.slice(-14).reduce((x, y) => x + y, 0) / Math.min(14, tr.length);
}

// planCash：替代看板 localStorage 本金，默认 100000；riskPercent：单笔风险占本金比例(%)
export function buildPlan(q, k, strategies, score, sum, buyN, sellN, opts = {}) {
  try {
    const n = k.length; if (n < 30) return null;
    const planCash = opts.planCash > 0 ? opts.planCash : 100000;
    const riskPercent = opts.riskPercent > 0 ? opts.riskPercent : 2;
    const P = (q && q.price > 0) ? q.price : k[n - 1].c;
    let hist = k;
    if (q && q.time) {
      const td = String(q.time).slice(0, 8);
      const today = `${td.slice(0, 4)}-${td.slice(4, 6)}-${td.slice(6, 8)}`;
      if (k[n - 1].d === today) hist = k.slice(0, -1);
    }
    if (hist.length < 30) hist = k.slice(0, Math.max(1, n - 1));
    const hh = hist.map((x) => x.h), ll = hist.map((x) => x.l), cc = hist.map((x) => x.c), li = hist.length - 1;
    const h20 = hhv(hh, 20, li), l20 = llv(ll, 20, li), h60 = hhv(hh, 60, li), l60 = llv(ll, 60, li), h120 = hhv(hh, 120, li);
    const ma20 = sma(cc, 20)[li], ma60 = sma(cc, 60)[li], ma250 = sma(cc, 250)[li];
    const bm = sma(cc, 20)[li], bs = std(cc, 20)[li];
    const bUp = (bm != null && bs != null) ? bm + 2 * bs : null, bDn = (bm != null && bs != null) ? bm - 2 * bs : null;
    const atr = calcATR(hist) || P * 0.03;
    // 突破触发价：优先近端结构压力（20/60 日高点、布林上轨、MA20）；120 日高点/年线只作远期参考，不当买点。
    // 护栏：近端压力位距现价超过 15% 视为无近端有效压力，改用现价上方 3% 的放量确认位，避免把历史大顶错当突破价。
    const nearRes = [h20, h60, bUp, ma20].filter((x) => x != null && x > P * 1.002 && x <= P * 1.15);
    let nearestRes = null;
    nearRes.forEach((x) => { if (nearestRes === null || x < nearestRes) nearestRes = x; });
    let breakBase, breakFar = false;
    if (nearestRes !== null) breakBase = nearestRes;
    else { breakBase = P * 1.03; breakFar = true; }
    const breakPrice = r2(breakBase * 1.005);
    const atrStop = P - 1.5 * atr;
    const supCand = [l20, l60, bDn, ma20, ma60].filter((x) => x != null && x > 0 && x < P);
    const structStop = supCand.length ? Math.max.apply(null, supCand) : atrStop;
    let stopPrice = Math.max(atrStop, structStop);
    stopPrice = Math.min(stopPrice, P * 0.985);
    stopPrice = Math.max(stopPrice, P * 0.85);
    stopPrice = r2(stopPrice);
    const R = breakPrice - stopPrice;
    if (!(R > 0)) return null;
    const targetPrice = r2(breakPrice + 2 * R);
    const stopPct = (P - stopPrice) / P * 100;
    const gapPct = (breakPrice - P) / P * 100;
    // 倾向分只由核心层共振 sum 合成（sum 已在 evaluateStrategies 按核心层统计）
    const bull = clamp(Math.round(score + sum * 3), 5, 95), bear = 100 - bull;
    const bias = bull >= 60 ? { t: "规则偏多", cls: "b-buy" } : bull <= 40 ? { t: "规则偏空", cls: "b-sell" } : { t: "多空中性", cls: "b-watch" };
    let stateKey = (P >= breakPrice * 0.995) ? "at" : "wait";
    // 仓位风控：单笔风险 ≤ 本金 riskPercent 反推整手股数
    const riskAmt = planCash * riskPercent / 100;
    const shares = Math.floor(riskAmt / R / 100) * 100;
    let shareText;
    if (shares < 100) shareText = `按单笔最大亏损 ${riskPercent}%（约 ${fmt(riskAmt, 0)} 元）反推不足 1 手（100 股），可提高本金或放宽止损距离；此为风控参考，非仓位建议。`;
    else shareText = `按突破价买入、止损价离场、单笔风险≤${riskPercent}%（约 ${fmt(riskAmt, 0)} 元）反推：参考约 ${shares} 股（市值约 ${fmt(shares * breakPrice, 0)} 元）。实际需结合账户资金、T+1 与流动性，非投资建议。`;
    return {
      P, breakPrice, stopPrice, targetPrice, R, bull, bear, gapPct, stateKey, bias,
      stopPct, riskAmt, shares, planCash, riskPercent, shareText, breakFar,
    };
  } catch (e) { return null; }
}

/* ===================== 模型分层（与看板一致） =====================
   核心层参与综合分/共振/推荐筛选；参考层仅展示，不计票。
   回测 combo 口径在看板前端独立使用全部九套，不受此分层影响。 */
export const CORE_KEYS = ["ma", "darvas", "factor", "range"];
export const REF_KEYS = ["turtle", "gann", "wave", "boll", "canslim"];
export function isCoreStrategy(s) { return !!s && CORE_KEYS.includes(s.key); }
function tallyStrategies(strategies) {
  let sum = 0, buyN = 0, sellN = 0, allBuy = 0, allSell = 0;
  strategies.forEach((s) => {
    if (s.signal === "buy") allBuy++;
    else if (s.signal === "sell") allSell++;
    if (isCoreStrategy(s)) {
      if (s.signal === "buy") { sum++; buyN++; }
      else if (s.signal === "sell") { sum--; sellN++; }
    }
  });
  return { sum, buyN, sellN, allBuy, allSell };
}

/* ===================== 引擎汇总（对应看板 evaluateStock） ===================== */
// k: 归一化日K数组 {d,o,c,h,l,v}；q: 可选快照 {name,code,price,prev,time,...}
export function evaluateStrategies(k, q, opts = {}) {
  if (!k || k.length < 60) throw new Error("日K不足60根");
  let kEval = k, intraday = false;
  if (opts.stripToday) {
    const now = new Date();
    const hm = now.getHours() * 60 + now.getMinutes();
    const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    if (hm < 15 * 60 + 30 && k[k.length - 1].d === todayStr) { kEval = k.slice(0, -1); intraday = true; }
  }
  const strategies = [
    stratDarvas(kEval), stratGann(kEval), stratMA(kEval), stratFactor(kEval, q),
    stratWave(kEval), stratBoll(kEval), stratTurtle(kEval), stratCanslim(kEval, q), stratRange(kEval),
  ];
  const tally = tallyStrategies(strategies);
  const { sum, buyN, sellN } = tally;
  const factor = strategies.find((s) => s.key === "factor");
  const score = factor ? factor.score : 50;
  const planOpts = { planCash: opts.planCash, riskPercent: opts.riskPercent };
  const plan = buildPlan(q, kEval, strategies, score, sum, buyN, sellN, planOpts);
  const buyStrategies = strategies.filter((s) => s.signal === "buy" && isCoreStrategy(s));
  return {
    k: kEval, q, strategies, score, sum, buyN, sellN,
    allBuy: tally.allBuy, allSell: tally.allSell, plan, intraday,
    lastDate: kEval[kEval.length - 1].d,
    buyNames: buyStrategies.map((s) => s.name),
    buyKeys: buyStrategies.map((s) => s.key),
  };
}
