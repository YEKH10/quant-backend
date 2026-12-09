// 扫描器：并发 + 限速 + 超时/重试 + 进度落盘 + 选股口径（与看板一致）。
import { getKline, getQuote, getMarketGate } from "./sources.js";
import { evaluateStrategies } from "./strategies.js";
import { safeParseFloat, todayStr, nowStamp, sma } from "./util.js";
import { writeJSONAtomic, readJSON, JOBS_DIR, PICKS_DIR } from "./store.js";
import path from "node:path";
import crypto from "node:crypto";
import fsSync from "node:fs";

export const DISCLAIMER = [
  "仅技术信号，不自动下单，不构成投资建议。",
  "A 股 T+1、涨跌停与流动性可能无法按价成交，止损需纪律执行，盈亏自负。",
  "资金流/技术信号为短期滞后指标，不代表次日上涨，需结合板块/基本面/资金流人工确认。",
];

// 候选代码口径：仅沪深主板个股（与全市场清单一致）。
// 沪 600/601/603/605；深 000/001/002/003（含原中小板）。
// 排除科创板 688/689、创业板 300/301、北交所（8/4/920）及 ETF/基金/债券（51/56/58/15/16 等）。
// 注意：用户手动导入/自选的代码（src==="request"）不做此过滤，尊重显式指定。
export function isMainBoardCode(code) {
  const c = String(code || "").replace(/\D/g, "").slice(0, 6);
  if (!/^\d{6}$/.test(c)) return false;
  return /^60[0135]/.test(c) || /^00[0123]/.test(c);
}

// 选股口径（移植看板 passesPick）
export function passesPick(ev) {
  const comboResonance = ev.buyN >= 2 && ev.sellN < 2;
  if (ev.buyN < 1 && !comboResonance) return { ok: false, reason: "无买入信号" };
  if (!(ev.buyN > ev.sellN)) return { ok: false, reason: "卖出信号占优" };
  const hardSell = ev.strategies.find((s) => (s.key === "darvas" || s.key === "range") && s.signal === "sell");
  if (hardSell) return { ok: false, reason: "有效破位" };
  const k = ev.k, c = k[k.length - 1].c, prev = k[k.length - 2].c;
  const m20 = sma(k.map((x) => x.c), 20)[k.length - 1];
  if (m20 && prev > 0) {
    const bias = (c - m20) / m20 * 100, dayChg = (c / prev - 1) * 100;
    if (bias > 15 && dayChg > 7) return { ok: false, reason: "极端追高" };
  }
  return { ok: true };
}

// 限速器：并发上限 + QPS 最小间隔
class Limiter {
  constructor(concurrency, qps) {
    this.concurrency = concurrency;
    this.minGap = qps > 0 ? 1000 / qps : 0;
    this.active = 0;
    this.lastStart = 0;
    this.queue = [];
  }
  async acquire() {
    return new Promise((resolve) => {
      const run = async () => {
        this.active++;
        const now = Date.now();
        const wait = Math.max(0, this.lastStart + this.minGap - now);
        this.lastStart = now + wait;
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        resolve();
      };
      const tryNext = () => {
        if (this.active < this.concurrency) {
          const item = this.queue.shift();
          if (item) { this.active++; item(); }
        }
      };
      this.queue.push(run);
      tryNext();
    });
  }
  release() { this.active--; this.queue.length && this.active < this.concurrency && this.queue.shift()(); }
}

// 任务注册表（内存 + 落盘）
const jobs = new Map();

export function createJob({ scope, total, limit, codes }) {
  const jobId = crypto.randomBytes(6).toString("hex");
  const job = {
    jobId, scope, total: total || 0, done: 0, current: null,
    success: 0, failed: 0, skipped: 0, status: "running",
    items: [], summary: null, resultPath: null,
    codes: codes || [], limit: limit || 0,
    createdAt: Date.now(), startedAt: Date.now(), finishedAt: null,
    errors: [],
  };
  jobs.set(jobId, job);
  persistJob(job);
  return job;
}

export function getJob(jobId) {
  return jobs.get(jobId) || readJSON(path.join(JOBS_DIR, jobId + ".json"), null);
}

// 找回最近一个任务：优先内存 Map（含正在运行的任务），其次扫描落盘 jobs 目录按时间取最新。
// 用于前端刷新/锁屏回来后自动续查，避免 jobId 丢失导致无法看进度。
export function getLatestJob() {
  let latest = null;
  for (const j of jobs.values()) {
    if (!latest || (j.startedAt || j.createdAt || 0) > (latest.startedAt || latest.createdAt || 0)) latest = j;
  }
  if (latest) return latest;
  try {
    const fs = fsSync;
    const files = fs.readdirSync(JOBS_DIR).filter((f) => f.endsWith(".json"));
    let best = null;
    for (const f of files) {
      const d = readJSON(path.join(JOBS_DIR, f), null);
      if (!d) continue;
      const t = d.startedAt || d.createdAt || 0;
      if (!best || t > (best.startedAt || best.createdAt || 0)) best = d;
    }
    return best;
  } catch (e) { return null; }
}

function persistJob(job) {
  try { writeJSONAtomic(path.join(JOBS_DIR, job.jobId + ".json"), job); } catch (e) { /* 忽略落盘错误 */ }
}

// 进程重启后：磁盘上仍标 running/preparing 的任务是旧进程残骸（worker 已死），
// 把它们标记为 interrupted，前端轮询到该状态即提示「服务已重启，请重新扫描」。
export function markInterruptedJobs() {
  let n = 0;
  try {
    const fs = fsSync;
    const files = fs.readdirSync(JOBS_DIR).filter((f) => f.endsWith(".json"));
    for (const f of files) {
      const file = path.join(JOBS_DIR, f);
      const d = readJSON(file, null);
      if (d && (d.status === "running" || d.status === "preparing")) {
        d.status = "interrupted";
        d.finishedAt = Date.now();
        d.current = null;
        try { writeJSONAtomic(file, d); n++; } catch (e) {}
      }
    }
  } catch (e) { /* 忽略 */ }
  return n;
}

async function withTimeout(promise, ms) {
  let t;
  const to = new Promise((_, rej) => { t = setTimeout(() => rej(new Error("单只扫描超时")), ms); });
  try { return await Promise.race([promise, to]); } finally { clearTimeout(t); }
}

function nameMismatch(builtinName, qName) {
  if (!builtinName || !qName) return false;
  return !qName.includes(builtinName) && !builtinName.includes(qName);
}

// 评估单只，返回 {ok, record?, reason?, error?}
async function evaluateItem(item, cfg) {
  const code = item.code;
  // 资金龙头/内置池等自动候选统一限定沪深主板；手动显式导入（request）放行
  if (item.src !== "request" && !isMainBoardCode(code)) {
    return { ok: false, reason: "非沪深主板（科创板/创业板/北交所/基金等），已跳过" };
  }
  let kline, quote = null;
  try {
    kline = await withTimeout(getKline(code), cfg.TIMEOUT_MS);
  } catch (e) { return { ok: false, error: "日K: " + e.message }; }
  try { quote = await getQuote(code); } catch (e) { quote = null; }
  let ev;
  try {
    ev = evaluateStrategies(kline.rows, quote, {
      stripToday: true, planCash: cfg.PLAN_CASH, riskPercent: cfg.RISK_PERCENT,
    });
  } catch (e) { return { ok: false, error: "策略: " + e.message }; }

  if (item.src === "builtin" && quote && quote.name && nameMismatch(item.name, quote.name)) {
    return { ok: false, reason: `名称不符（${item.name} vs ${quote.name}）` };
  }
  const pass = passesPick(ev);
  if (!pass.ok) return { ok: false, reason: pass.reason };

  const last = ev.k[ev.k.length - 1], prev = ev.k[ev.k.length - 2];
  let price, prevClose;
  if (quote && quote.price > 0) { price = quote.price; prevClose = quote.prev > 0 ? quote.prev : prev.c; }
  else { price = last.c; prevClose = prev.c; }
  const chg = prevClose > 0 ? (price / prevClose - 1) * 100 : null;
  const name = quote && quote.name ? quote.name : item.name;

  let breakPrice = null, stopPrice = null, targetPrice = null, bull = null,
    shareText = "风控计划不足，无法反推手数", shares = null, riskAmt = null;
  if (ev.plan) {
    breakPrice = ev.plan.breakPrice; stopPrice = ev.plan.stopPrice;
    targetPrice = ev.plan.targetPrice; bull = ev.plan.bull;
    shares = ev.plan.shares; riskAmt = ev.plan.riskAmt; shareText = ev.plan.shareText;
  }
  const factorSig = ev.strategies.find((s) => s.key === "factor");
  // 卡片分项只保留打分子项，过滤末尾"注："说明（分析页仍用完整 sig）
  const factorParts = factorSig && Array.isArray(factorSig.sig)
    ? factorSig.sig.filter((p) => !String(p).startsWith("注："))
    : null;
  return {
    ok: true,
    record: {
      code, name, price, prevClose, chg, lastDate: ev.lastDate, intraday: ev.intraday,
      buyNames: ev.buyNames, buyKeys: ev.buyKeys, score: ev.score,
      buyN: ev.buyN, sellN: ev.sellN, sum: ev.sum,
      allBuy: ev.allBuy, allSell: ev.allSell,
      factorParts,
      breakPrice, stopPrice, targetPrice, bull, shareText, shares, riskAmt,
      strategySignals: ev.strategies.map((s) => ({ key: s.key, name: s.name, signal: s.signal, title: s.title })),
    },
  };
}

// 并发扫描候选数组，填充 job
export async function runCandidates(items, job, cfg, { writePicks = false, label = "daily" } = {}) {
  const limiter = new Limiter(cfg.CONCURRENCY || 6, cfg.RATE_LIMIT_QPS || 8);
  const idx = { i: 0 };
  const hits = [];

  // 大盘闸门：拉一次上证指数趋势（10 分钟缓存），命中记录附带；失败不影响扫描
  let marketGate = null;
  try { marketGate = await getMarketGate(); } catch (e) { marketGate = null; }
  job.marketGate = marketGate;
  persistJob(job);

  async function worker() {
    while (idx.i < items.length) {
      const item = items[idx.i++];
      job.current = item.code;
      persistJob(job);
      await limiter.acquire();
      try {
        const res = await withTimeout(evaluateItem(item, cfg), cfg.TIMEOUT_MS + 2000);
        if (res.ok) {
          if (marketGate) res.record.market = { advice: marketGate.advice, adviceText: marketGate.adviceText, aboveMa20: marketGate.aboveMa20 };
          hits.push(res.record); job.success++;
        }
        else if (res.reason) { job.skipped++; job.errors.push(`${item.code}: ${res.reason}`); }
        else { job.failed++; job.errors.push(`${item.code}: ${res.error}`); }
      } catch (e) {
        job.failed++; job.errors.push(`${item.code}: ${e.message}`);
      } finally {
        limiter.release();
        job.done++;
        persistJob(job);
      }
    }
  }

  const workers = Array.from({ length: Math.max(1, cfg.CONCURRENCY || 6) }, worker);
  await Promise.all(workers);

  hits.sort((a, b) => b.buyN - a.buyN || b.score - a.score || (b.allBuy || 0) - (a.allBuy || 0));
  hits.forEach((r, i) => { r.rank = i + 1; });

  job.items = hits;
  job.summary = { total: items.length, success: job.success, failed: job.failed, skipped: job.skipped, hits: hits.length };
  job.status = "done";
  job.finishedAt = Date.now();
  job.current = null;

  if (writePicks) {
    const date = todayStr();
    const payload = {
      date, scanTs: nowStamp(), label,
      scope: job.scope, source: "server",
      marketGate: marketGate || null,
      items: hits.slice(0, cfg.TOP_N_PICKS || 10),
      stats: job.summary,
      disclaimer: DISCLAIMER,
    };
    const file = path.join(PICKS_DIR, `${date}.json`);
    writeJSONAtomic(file, payload);
    job.resultPath = file;
  } else if (hits.length) {
    const file = path.join(PICKS_DIR, `${todayStr()}-${job.jobId}.json`);
    writeJSONAtomic(file, { date: todayStr(), scanTs: nowStamp(), jobId: job.jobId, scope: job.scope, items: hits, stats: job.summary, disclaimer: DISCLAIMER });
    job.resultPath = file;
  }
  persistJob(job);
  return job;
}
