// 隔日超短历史回测引擎：信号日尾盘收盘价买入、次日开盘价卖出。
// 与 lib/overnight.js（当日尾盘选股）共用同一套量价/位置阈值，但回测只用日 K 可算字段：
//   - 可算：涨幅、振幅、全天量能近似（当日量/前5日均量）、成交额（收盘×成交量）、
//           20 日区间分位、近 20 日涨幅、偏离 MA20、当日距最高回撤；
//   - 不可算（日 K 缺失，回测中跳过并在结果里注明）：盘中实时量比、换手率、封单、题材/板块联动。
// 口径为经验规则的历史统计，仅作研究参考，不构成投资建议。
import { getStockList, getKline } from "./sources.js";
import { writeJSONAtomic, readJSON, BACKTEST_DIR } from "./store.js";
import { normCode } from "./util.js";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";

// 默认参数（前端可通过 body 覆盖）
export const BT_DEFAULTS = {
  scope: "codes",        // codes=指定股票；pool=候选池（server 注入 codes）；market=全主板抽样
  codes: [],
  days: 120,             // 回测信号窗口（最近 N 个交易日；另加 40 根预热 MA20/均量）
  maxStocks: 200,        // market 模式随机抽样上限（控制耗时与免费额度）
  volRatioMin: 1.5,      // 全天量能近似倍数（日 K 口径比盘中实时量比偏严，默认略放宽）
  chgMin: 3.0,           // 当日涨幅下限 %
  chgMax: 7.0,           // 当日涨幅上限 %
  amountMinYi: 3.0,      // 成交额下限（亿）
  ampMax: 12.0,          // 振幅上限 %
  posMin: 0.50,          // 20 日区间分位下限
  posMax: 0.98,          // 20 日区间分位上限
  ret20Min: -0.05,       // 近 20 日涨幅下限（小数）
  ret20Max: 0.35,        // 近 20 日涨幅上限（小数）
  ma20BiasMax: 15.0,     // 偏离 MA20 上限 %
  pullbackMax: 6.0,      // 当日收盘距最高价回撤上限 %
  costPct: 0.102,        // 往返总成本（%，比例口径）：买佣万2.5+过户0.001%+卖佣万2.5+印花0.05%+过户0.001%
  shares: 200,           // 固定股数（元口径，0=不计算；用于贴合小资金最低 5 元佣金）
  commissionRate: 0.00025,
  stampTax: 0.0005,
  transferFee: 0.00001,
  maxTradesReturn: 500,  // 落盘/返回明细上限（按日期倒序）
};

const jobs = new Map();

export function createBacktestJob({ total = 0, filters = {} } = {}) {
  const jobId = "ob_" + crypto.randomBytes(6).toString("hex");
  const job = {
    jobId, kind: "overnight_backtest", scope: "overnight_backtest",
    total, done: 0, current: null,
    success: 0, failed: 0, skipped: 0, status: "running",
    items: [], summary: null, resultPath: null,
    filters: filters || {},
    createdAt: Date.now(), startedAt: Date.now(), finishedAt: null, errors: [],
  };
  jobs.set(jobId, job);
  persistJob(job);
  return job;
}

export function getBacktestJob(jobId) {
  return jobs.get(jobId) || readJSON(path.join(BACKTEST_DIR, jobId + ".json"), null);
}

export function getLatestBacktestJob() {
  let latest = null;
  for (const j of jobs.values()) {
    if (!latest || (j.startedAt || j.createdAt || 0) > (latest.startedAt || latest.createdAt || 0)) latest = j;
  }
  if (latest) return latest;
  try {
    const files = fs.readdirSync(BACKTEST_DIR).filter((f) => f.endsWith(".json"));
    let best = null;
    for (const f of files) {
      const d = readJSON(path.join(BACKTEST_DIR, f), null);
      if (!d) continue;
      const t = d.startedAt || d.createdAt || 0;
      if (!best || t > (best.startedAt || best.createdAt || 0)) best = d;
    }
    return best;
  } catch (e) { return null; }
}

function persistJob(job) {
  try { writeJSONAtomic(path.join(BACKTEST_DIR, job.jobId + ".json"), job); } catch (e) { /* 忽略 */ }
}

export function markInterruptedBacktestJobs() {
  let n = 0;
  try {
    const files = fs.readdirSync(BACKTEST_DIR).filter((f) => f.endsWith(".json"));
    for (const f of files) {
      const file = path.join(BACKTEST_DIR, f);
      const d = readJSON(file, null);
      if (d && (d.status === "running" || d.status === "preparing")) {
        d.status = "interrupted"; d.finishedAt = Date.now(); d.current = null;
        try { writeJSONAtomic(file, d); n++; } catch (e) {}
      }
    }
  } catch (e) { /* 忽略 */ }
  return n;
}

function mergeFilters(body) {
  const f = Object.assign({}, BT_DEFAULTS, (body && body.filters) || {});
  // 顶层也允许直接传参（前端 collect 后平铺）
  for (const k of Object.keys(BT_DEFAULTS)) {
    if (body && body[k] !== undefined && body[k] !== null && body[k] !== "") f[k] = body[k];
  }
  // 数值化
  const numKeys = ["days", "maxStocks", "volRatioMin", "chgMin", "chgMax", "amountMinYi", "ampMax",
    "posMin", "posMax", "ret20Min", "ret20Max", "ma20BiasMax", "pullbackMax", "costPct", "shares",
    "commissionRate", "stampTax", "transferFee", "maxTradesReturn"];
  for (const k of numKeys) {
    const n = Number(f[k]);
    f[k] = Number.isFinite(n) ? n : BT_DEFAULTS[k];
  }
  f.days = Math.max(20, Math.min(750, Math.round(f.days)));
  f.maxStocks = Math.max(1, Math.min(1500, Math.round(f.maxStocks)));
  f.shares = Math.max(0, Math.round(f.shares));
  // codes 归一化
  let codes = [];
  if (Array.isArray(f.codes)) codes = f.codes;
  else if (typeof f.codes === "string") codes = f.codes.split(/[,，\s]+/);
  f.codes = [...new Set(codes.map((c) => normCode(c)).filter(Boolean))];
  if (!["codes", "pool", "market"].includes(f.scope)) f.scope = "codes";
  return f;
}

// 单只股票回测。rows 为 getKline 归一化数组（升序）。返回 {code,name,trades,error}
function backtestOne(code, name, rows, f) {
  const trades = [];
  if (!rows || rows.length < 25) return { code, name, trades, error: "日K不足 25 根" };
  const k = rows.slice().sort((a, b) => a.d.localeCompare(b.d));
  const n = k.length;
  const winStart = Math.max(20, n - (f.days + 1)); // 信号日只落在最近 days 个交易日（预留次日卖出）
  const cost = f.costPct / 100;
  const shares = f.shares;
  for (let i = winStart; i <= n - 2; i++) {
    const cur = k[i], prev = k[i - 1], next = k[i + 1];
    if (!(cur.c > 0 && prev.c > 0 && next.o > 0)) continue;
    const chg = cur.c / prev.c - 1;
    const amp = (cur.h - cur.l) / prev.c;
    // 全天量能近似：当日成交量 / 前 5 日均量（股）
    let v5 = 0;
    for (let j = i - 5; j < i; j++) v5 += k[j].v;
    v5 /= 5;
    const vr = v5 > 0 ? cur.v / v5 : 0;
    const amtYi = (cur.c * cur.v) / 1e8; // 收盘×成交量≈成交额（元），近似
    // 近 20 日窗口（含当日）
    const w20 = k.slice(Math.max(0, i - 19), i + 1);
    const hi20 = Math.max(...w20.map((x) => x.h));
    const lo20 = Math.min(...w20.map((x) => x.l));
    const pos = hi20 > lo20 ? (cur.c - lo20) / (hi20 - lo20) : 0.5;
    const c20 = i >= 20 ? k[i - 20].c : w20[0].c;
    const ret20 = c20 > 0 ? cur.c / c20 - 1 : 0;
    const ma20 = w20.reduce((a, x) => a + x.c, 0) / w20.length;
    const bias = ma20 > 0 ? cur.c / ma20 - 1 : 0;
    const pullback = cur.h > 0 ? cur.c / cur.h - 1 : 0; // 当日收盘距当日最高回撤
    // 条件（全部日 K 可算）
    if (!(chg >= f.chgMin / 100 && chg <= f.chgMax / 100)) continue;
    if (!(amp <= f.ampMax / 100)) continue;
    if (!(vr >= f.volRatioMin)) continue;
    if (!(amtYi >= f.amountMinYi)) continue;
    if (!(pos >= f.posMin && pos <= f.posMax)) continue;
    if (!(ret20 >= f.ret20Min && ret20 <= f.ret20Max)) continue;
    if (!(bias <= f.ma20BiasMax / 100)) continue;
    if (!(pullback >= -f.pullbackMax / 100)) continue;

    const buy = cur.c;
    const sell = next.o;
    const grossRet = sell / buy - 1;
    const netRet = grossRet - cost;
    let netYuan = null, buyAmt = null, sellAmt = null, fee = null;
    if (shares > 0) {
      buyAmt = buy * shares; sellAmt = sell * shares;
      fee = Math.max(5, buyAmt * f.commissionRate) + Math.max(5, sellAmt * f.commissionRate)
        + sellAmt * f.stampTax + (buyAmt + sellAmt) * f.transferFee;
      netYuan = shares * (sell - buy) - fee;
    }
    trades.push({
      code, name: name || code, date: cur.d, sellDate: next.d,
      buy: +buy.toFixed(3), sell: +sell.toFixed(3),
      grossRet: +(grossRet * 100).toFixed(3), netRet: +(netRet * 100).toFixed(3),
      netYuan: netYuan == null ? null : +netYuan.toFixed(2),
      shares, amtYi: +amtYi.toFixed(2), vr: +vr.toFixed(2),
      chg: +(chg * 100).toFixed(2), pos: +(pos * 100).toFixed(1),
    });
  }
  return { code, name: name || code, trades };
}

function summarize(allTrades, stockStats, f, meta) {
  const n = allTrades.length;
  const wins = allTrades.filter((t) => t.netRet > 0);
  const losses = allTrades.filter((t) => t.netRet <= 0);
  const winRate = n ? (wins.length / n) * 100 : 0;
  const avg = (arr) => (arr.length ? arr.reduce((a, t) => a + t.netRet, 0) / arr.length : 0);
  const avgWin = avg(wins), avgLoss = avg(losses);
  const plRatio = avgLoss !== 0 ? Math.abs(avgWin / avgLoss) : (avgWin > 0 ? Infinity : 0);
  const expect = n ? allTrades.reduce((a, t) => a + t.netRet, 0) / n : 0;
  const sumWin = wins.reduce((a, t) => a + t.netRet, 0);
  const sumLoss = Math.abs(losses.reduce((a, t) => a + t.netRet, 0));
  const profitFactor = sumLoss > 0 ? sumWin / sumLoss : (sumWin > 0 ? Infinity : 0);
  // 复利净值（按净收益率逐笔连乘，等权、不考虑资金占用）
  let eq = 1, peak = 1, mdd = 0;
  for (const t of allTrades) {
    eq *= 1 + t.netRet / 100;
    if (eq > peak) peak = eq;
    const dd = eq / peak - 1;
    if (dd < mdd) mdd = dd;
  }
  const compoundRet = (eq - 1) * 100;
  // 固定股数元口径（不复利，简单加总）
  let sumNetYuan = 0, avgNetYuan = 0, yuanN = 0;
  if (f.shares > 0) {
    const withY = allTrades.filter((t) => t.netYuan != null);
    yuanN = withY.length;
    sumNetYuan = withY.reduce((a, t) => a + t.netYuan, 0);
    avgNetYuan = yuanN ? sumNetYuan / yuanN : 0;
  }
  const dates = allTrades.map((t) => t.date).sort();
  const verdict = n < 30 ? "insufficient" : (expect > 0 && profitFactor > 1 ? "positive" : "negative");
  return {
    n, winRate: +winRate.toFixed(1), wins: wins.length, losses: losses.length,
    avgWin: +avgWin.toFixed(3), avgLoss: +avgLoss.toFixed(3),
    plRatio: Number.isFinite(plRatio) ? +plRatio.toFixed(2) : null,
    expectPerTrade: +expect.toFixed(3), profitFactor: Number.isFinite(profitFactor) ? +profitFactor.toFixed(2) : null,
    compoundRet: +compoundRet.toFixed(2), maxDrawdown: +(mdd * 100).toFixed(2),
    sumNetYuan: +sumNetYuan.toFixed(2), avgNetYuan: +avgNetYuan.toFixed(2), yuanN,
    dateMin: dates[0] || null, dateMax: dates[dates.length - 1] || null,
    verdict,
    stocks: meta.stocks, success: meta.success, failed: meta.failed, skipped: meta.skipped,
    sources: meta.sources, days: f.days, scope: f.scope,
  };
}

// 主流程
export async function runOvernightBacktest(body, job, cfg) {
  const f = mergeFilters(body);
  job.filters = f;
  const concurrency = Math.max(1, cfg.CONCURRENCY || 3);
  const qps = cfg.RATE_LIMIT_QPS || 5;
  const minGap = qps > 0 ? 1000 / qps : 0;
  let lastReq = 0;
  async function throttle() {
    const dt = Date.now() - lastReq;
    if (dt < minGap) await new Promise((r) => setTimeout(r, minGap - dt));
    lastReq = Date.now();
  }

  // 1) 解析股票池
  job.status = "preparing"; job.current = "正在准备回测股票池";
  persistJob(job);
  let targets = [];
  if (f.scope === "codes" || f.scope === "pool") {
    targets = f.codes.map((code) => ({ code, name: "" }));
  } else {
    // market：拉全主板清单后随机抽样 maxStocks 只（避免只取到沪市早期代码）
    const list = await getStockList({ limit: 0 });
    const arr = list.slice();
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    targets = arr.slice(0, f.maxStocks).map((x) => ({ code: x.code, name: x.name || "" }));
  }
  // 去重
  const seen = new Set();
  targets = targets.filter((t) => { if (seen.has(t.code)) return false; seen.add(t.code); return true; });
  job.total = targets.length;
  job.status = "running"; job.current = null;
  persistJob(job);

  // 2) 并发拉日 K + 逐股回测
  const allTrades = [];
  const stockStats = [];
  const sources = {};
  const idx = { i: 0 };
  async function worker() {
    while (idx.i < targets.length) {
      const t = targets[idx.i++];
      job.current = `回测 ${idx.i}/${targets.length} · ${t.code}`;
      await throttle();
      try {
        const k = await getKline(t.code, { datalen: f.days + 40 });
        sources[k.source] = (sources[k.source] || 0) + 1;
        const res = backtestOne(t.code, t.name, k.rows, f);
        if (res.error) { job.failed++; job.errors.push(`${t.code}: ${res.error}`); }
        else {
          job.success++;
          if (res.trades.length) {
            allTrades.push(...res.trades);
            const tw = res.trades.filter((x) => x.netRet > 0);
            const avg = res.trades.reduce((a, x) => a + x.netRet, 0) / res.trades.length;
            const sumYuan = f.shares > 0 ? res.trades.reduce((a, x) => a + (x.netYuan || 0), 0) : 0;
            stockStats.push({
              code: t.code, name: t.name || res.trades[0].name || t.code,
              n: res.trades.length, winRate: +(tw.length / res.trades.length * 100).toFixed(1),
              avgNetRet: +avg.toFixed(3), sumNetYuan: +sumYuan.toFixed(2),
            });
          } else { job.skipped++; }
        }
      } catch (e) {
        job.failed++; job.errors.push(`${t.code}: ${e.message}`);
      } finally {
        job.done++;
        persistJob(job);
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));

  // 3) 汇总（明细按日期倒序，截断返回上限）
  allTrades.sort((a, b) => b.date.localeCompare(a.date) || b.code.localeCompare(a.code));
  const summary = summarize(allTrades, stockStats, f, {
    stocks: targets.length, success: job.success, failed: job.failed, skipped: job.skipped, sources,
  });
  stockStats.sort((a, b) => b.n - a.n || b.avgNetRet - a.avgNetRet);
  const items = allTrades.slice(0, f.maxTradesReturn);

  job.items = items;
  job.summary = summary;
  job.stockStats = stockStats;
  job.status = "done";
  job.finishedAt = Date.now();
  job.current = null;
  persistJob(job);

  try {
    const payload = {
      jobId: job.jobId, kind: job.kind, finishedAt: job.finishedAt, filters: f,
      summary, stockStats, items,
      disclaimer: "隔日回测为历史日 K 统计，尾盘收盘价买入、次日开盘价卖出；日 K 无法还原盘中实时量比/换手/封单/题材，未模拟盘中止损止盈与涨跌停无法成交，历史不代表未来，不构成投资建议。",
    };
    writeJSONAtomic(path.join(BACKTEST_DIR, job.jobId + ".json"), payload);
    job.resultPath = path.join(BACKTEST_DIR, job.jobId + ".json");
    persistJob(job);
  } catch (e) { /* 落盘失败不影响返回 */ }

  return job;
}
