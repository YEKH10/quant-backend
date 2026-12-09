// 异动监测：事实播报 + 技术条件提示，不做买卖推论。
// 阈值全部来自 config.ALERT.thresholds；事件落盘 data/alerts/YYYY-MM-DD.json，原子写。
import { getQuotes, getKline } from "./sources.js";
import { readJSON, writeJSONAtomic, ALERTS_DIR } from "./store.js";
import { hhv, llv, todayStr, nowStamp, safeParseFloat, isTradingHours } from "./util.js";
import path from "node:path";
import fs from "node:fs";

const samples = new Map(); // code -> [{ts, price, chgPct, amount, volRatio, turnover}]
const lastAlertAt = new Map(); // code|type -> ts

function alertFile(date) { return path.join(ALERTS_DIR, `${date}.json`); }

export function loadEvents(date) {
  const v = readJSON(alertFile(date), null);
  return v && Array.isArray(v.events) ? v.events : [];
}

export function appendEvents(date, events) {
  if (!events.length) return;
  const file = alertFile(date);
  const cur = readJSON(file, { date, events: [] });
  cur.events = [...(cur.events || []), ...events].sort((a, b) => b.ts - a.ts);
  writeJSONAtomic(file, cur);
}

// 清理超过 keepDays 的旧文件
export function pruneOld(keepDays) {
  const cutoff = Date.now() - keepDays * 86400000;
  try {
    for (const f of fs.readdirSync(ALERTS_DIR)) {
      if (!f.endsWith(".json")) continue;
      const p = path.join(ALERTS_DIR, f);
      const st = fs.statSync(p);
      if (st.mtimeMs < cutoff) fs.unlinkSync(p);
    }
  } catch (e) { /* 忽略 */ }
}

export function recordSamples(quotes) {
  for (const [code, q] of quotes) {
    const arr = samples.get(code) || [];
    arr.push({ ts: Date.now(), price: q.price, chgPct: q.chgPct, amount: q.amountWan, volRatio: q.volRatio, turnover: q.turnover });
    samples.set(code, arr.slice(-120));
  }
}

function priceChangeSince(code, minutes) {
  const arr = samples.get(code) || [];
  if (arr.length < 2) return null;
  const target = Date.now() - minutes * 60000;
  let base = arr[0];
  for (const s of arr) { if (s.ts <= target) base = s; else break; }
  if (!base.price || base.price <= 0) return null;
  return (arr[arr.length - 1].price / base.price - 1) * 100;
}

function isSt(name) { return /ST/i.test(name || ""); }

// 单只判定，返回事件数组（未去重）
export function detect(code, q, kline, cfg) {
  const th = cfg.ALERT.thresholds;
  const events = [];
  const name = q.name || code;
  const price = q.price;
  const push = (type, level, value, note) => events.push({
    ts: Date.now(), code, name, type, level, value, price, note,
  });

  // 1 放量异动：量比为主；成交额/成交量相对近5日近似（新浪日K仅量，无额，按量能近似）
  if (q.volRatio != null && q.volRatio >= th.volRatio) {
    push("放量异动", "中", `量比 ${q.volRatio.toFixed(2)}`, `量比 ${q.volRatio.toFixed(2)} ≥ ${th.volRatio}，当日成交活跃度放大（量能口径，未含成交额同期精确对比）。`);
  } else if (kline && kline.length >= 6) {
    const v = kline.map((x) => x.v);
    const avg5 = v.slice(-6, -1).reduce((a, b) => a + b, 0) / 5;
    if (avg5 > 0 && v[v.length - 1] >= avg5 * th.amount5x) {
      push("放量异动", "中", `量能约 ${(v[v.length - 1] / avg5).toFixed(1)} 倍5日均量`, `当日成交量约为近5日均量的 ${(v[v.length - 1] / avg5).toFixed(1)} 倍（≥${th.amount5x}，量能近似口径）。`);
    }
  }

  // 2 急涨急跌（依赖采样累积；样本不足时不触发）
  const c5 = priceChangeSince(code, 5);
  const c15 = priceChangeSince(code, 15);
  if (c5 != null && Math.abs(c5) >= th.chg5minPct) {
    push(c5 > 0 ? "急涨" : "急跌", "高", `5分钟 ${c5 >= 0 ? "+" : ""}${c5.toFixed(2)}%`, `近5分钟价格变动 ${c5 >= 0 ? "+" : ""}${c5.toFixed(2)}%（采样快照近似，非分时K线）。`);
  } else if (c15 != null && Math.abs(c15) >= th.chg15minPct) {
    push(c15 > 0 ? "急涨" : "急跌", "高", `15分钟 ${c15 >= 0 ? "+" : ""}${c15.toFixed(2)}%`, `近15分钟价格变动 ${c15 >= 0 ? "+" : ""}${c15.toFixed(2)}%（采样快照近似，非分时K线）。`);
  }

  // 3 振幅异动
  if (q.amplitude != null && q.amplitude >= th.amplitudePct) {
    push("振幅异动", "中", `振幅 ${q.amplitude.toFixed(2)}%`, `当日振幅 ${q.amplitude.toFixed(2)}% ≥ ${th.amplitudePct}%，价格波动区间较大。`);
  }

  // 4 关键位异动：突破/跌破 20 日高低（复用 hhv/llv 口径）
  if (kline && kline.length >= 20) {
    const hh = kline.map((x) => x.h), ll = kline.map((x) => x.l), li = kline.length - 1;
    const h20 = hhv(hh, 20, li), l20 = llv(ll, 20, li);
    if (q.high != null && q.high > h20) push("关键位突破", "高", `最高 ${q.high} > 20日高 ${h20.toFixed(2)}`, `日内最高 ${q.high} 突破近20日高点 ${h20.toFixed(2)}（技术位事实播报，是否站稳需后续确认）。`);
    else if (q.low != null && q.low < l20) push("关键位跌破", "高", `最低 ${q.low} < 20日低 ${l20.toFixed(2)}`, `日内最低 ${q.low} 跌破近20日低点 ${l20.toFixed(2)}（技术位事实播报，是否企稳需后续确认）。`);
  }

  // 5 涨跌停/临停近似（按涨跌幅阈值；ST 用 ±4.8%）
  if (q.chgPct != null) {
    const isST = isSt(name);
    const up = isST ? th.limitUpStPct : th.limitUpPct;
    const dn = isST ? th.limitDownStPct : th.limitDownPct;
    if (q.chgPct >= up) push("触及涨停", "高", `涨幅 ${q.chgPct.toFixed(2)}%`, `涨幅 ${q.chgPct.toFixed(2)}% 接近/达到涨停区间（${isST ? "ST 口径" : "主板口径"}，封板状态以盘口为准）。`);
    else if (q.chgPct <= dn) push("触及跌停", "高", `跌幅 ${q.chgPct.toFixed(2)}%`, `跌幅 ${q.chgPct.toFixed(2)}% 接近/达到跌停区间（${isST ? "ST 口径" : "主板口径"}，封板状态以盘口为准）。`);
  }

  // 6 换手突变：换手率相对近5日量能近似（无历史换手序列，按量能近似）
  if (q.turnover != null && kline && kline.length >= 6) {
    const v = kline.map((x) => x.v);
    const avg5 = v.slice(-6, -1).reduce((a, b) => a + b, 0) / 5;
    if (avg5 > 0) {
      const volX = v[v.length - 1] / avg5;
      if (volX >= th.turnover5x) push("换手突变", "中", `量能约 ${volX.toFixed(1)} 倍5日均量`, `当日成交活跃度约为近5日均量 ${volX.toFixed(1)} 倍（换手近似口径，未取历史换手率序列）。`);
    }
  }

  return events;
}

function dedup(events, cfg, force = false) {
  const out = [];
  const dedupMs = (cfg.ALERT.dedupMin || 30) * 60000;
  const now = Date.now();
  for (const e of events) {
    const key = e.code + "|" + e.type;
    const last = lastAlertAt.get(key) || 0;
    if (!force && now - last < dedupMs) continue;
    lastAlertAt.set(key, now);
    out.push(e);
  }
  return out;
}

// 扫描一批代码；persist=true 落盘。返回本次事件（已去重）。force=true 跳过去重（手动验证用）。
export async function scanAlerts(codes, cfg, { persist = true, withKline = true, force = false } = {}) {
  const quotes = await getQuotes(codes);
  recordSamples(quotes);
  const all = [];
  for (const code of codes) {
    const q = quotes.get(code);
    if (!q) continue;
    let kline = null;
    if (withKline) { try { kline = (await getKline(code)).rows; } catch (e) { kline = null; } }
    all.push(...detect(code, q, kline, cfg));
  }
  const events = dedup(all, cfg, force);
  if (persist && events.length) appendEvents(todayStr(), events);
  return events;
}

// 查询事件：date / code / type / limit / since(ts)
export function listAlerts({ date, code, type, limit = 50, since = 0 } = {}) {
  const d = date || todayStr();
  let events = loadEvents(d);
  if (since) events = events.filter((e) => e.ts >= since);
  if (code) events = events.filter((e) => e.code === code);
  if (type) events = events.filter((e) => e.type === type);
  events.sort((a, b) => b.ts - a.ts);
  return events.slice(0, limit);
}

export { isTradingHours };
