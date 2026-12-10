// 隔日超短（尾盘买、次日开盘/冲高卖）尾盘选股引擎。
// 与波段/趋势的 evaluateStrategies 完全独立：只用盘中快照 + 近 20 日日 K 做量价/位置过滤，
// 不跑九套策略。口径为经验规则，仅作研究参考，不构成投资建议。
import { getStockList, getQuotes, getKline, getMarketGate } from "./sources.js";
import { sma, safeParseFloat, todayStr as todayStrFn, nowStamp } from "./util.js";
// 模块内函数名 todayStr 与导入同名会造成 TDZ，这里用别名导入并包一层
function todayStr() { return todayStrFn(); }
import { writeJSONAtomic, readJSON, OVERNIGHT_DIR } from "./store.js";
import path from "node:path";
import fs from "node:fs";
import crypto from "node:crypto";

// 默认阈值（前端可通过 body.filters 覆盖，均为数值；缺省走这里）
export const ON_DEFAULTS = {
  chgMin: 3.0,        // 当日涨幅下限 %（不追弱势）
  chgMax: 7.0,        // 当日涨幅上限 %（不追已封板/高位巨阳）
  volRatioMin: 2.0,   // 量比下限
  turnoverMin: 5.0,   // 换手率下限 %
  turnoverMax: 15.0,  // 换手率上限 %（过高=分歧/出货）
  amountMinYi: 3.0,   // 成交额下限（亿，保证次日流动性）
  ampMax: 12.0,       // 振幅上限 %（避免极端分歧）
  posMin: 0.50,       // 收盘处于近 20 日区间分位下限（启动/强势，不接下跌中继）
  posMax: 0.98,       // 分位上限（不追紧贴最高点的极端票）
  ret20Min: -0.05,    // 近 20 日涨幅下限（允许小幅回调后的放量反包，排除深跌中继）
  ret20Max: 0.35,     // 近 20 日涨幅上限（避开短期暴涨透支）
  ma20BiasMax: 15.0,  // 现价偏离 MA20 上限 %（防极端追高）
  pullbackMax: 6.0,   // 距当日最高价回撤上限 %（尾盘不跳水、收在高位）
  minScore: 0,        // 入选综合分下限（0=不硬卡，评分仅用于排序；需要时前端可调到 60）
  limit: 30,          // 最终返回候选数
  klineLen: 25,       // 拉取日 K 根数（近 20 日窗口 + 余量）
};

// 内存任务表（与 scanner.js 同构，独立 jobId 前缀 on_）
const jobs = new Map();

export function createOvernightJob({ total = 0, filters = {} } = {}) {
  const jobId = "on_" + crypto.randomBytes(6).toString("hex");
  const job = {
    jobId, kind: "overnight", scope: "overnight",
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

export function getOvernightJob(jobId) {
  return jobs.get(jobId) || readJSON(path.join(OVERNIGHT_DIR, jobId + ".json"), null);
}

export function getLatestOvernightJob() {
  let latest = null;
  for (const j of jobs.values()) {
    if (!latest || (j.startedAt || j.createdAt || 0) > (latest.startedAt || latest.createdAt || 0)) latest = j;
  }
  if (latest) return latest;
  try {
    const files = fs.readdirSync(OVERNIGHT_DIR).filter((f) => f.endsWith(".json"));
    let best = null;
    for (const f of files) {
      const d = readJSON(path.join(OVERNIGHT_DIR, f), null);
      if (!d) continue;
      const t = d.startedAt || d.createdAt || 0;
      if (!best || t > (best.startedAt || best.createdAt || 0)) best = d;
    }
    return best;
  } catch (e) { return null; }
}

function persistJob(job) {
  try { writeJSONAtomic(path.join(OVERNIGHT_DIR, job.jobId + ".json"), job); } catch (e) { /* 忽略 */ }
}

// 进程重启后把残留 running/preparing 标记为 interrupted
export function markInterruptedOvernightJobs() {
  let n = 0;
  try {
    const files = fs.readdirSync(OVERNIGHT_DIR).filter((f) => f.endsWith(".json"));
    for (const f of files) {
      const file = path.join(OVERNIGHT_DIR, f);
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
  const f = Object.assign({}, ON_DEFAULTS, (body && body.filters) || {});
  for (const k of Object.keys(ON_DEFAULTS)) {
    if (f[k] === undefined || f[k] === null || f[k] === "") f[k] = ON_DEFAULTS[k];
    const n = Number(f[k]);
    f[k] = Number.isFinite(n) ? n : ON_DEFAULTS[k];
  }
  return f;
}

// 单只快照初筛（不依赖日 K）。返回 {pass, reasons, q}
function snapshotFilter(q, f) {
  const reasons = [];
  const chg = q.chgPct;
  if (!(chg >= f.chgMin && chg <= f.chgMax)) reasons.push(`涨幅 ${chg?.toFixed?.(2) ?? "--"}% 不在 ${f.chgMin}~${f.chgMax}%`);
  if (!(q.volRatio >= f.volRatioMin)) reasons.push(`量比 ${q.volRatio ?? "--"} < ${f.volRatioMin}`);
  if (!(q.turnover >= f.turnoverMin && q.turnover <= f.turnoverMax)) reasons.push(`换手 ${q.turnover ?? "--"}% 不在 ${f.turnoverMin}~${f.turnoverMax}%`);
  const amtYi = (q.amountWan || 0) / 10000; // 腾讯 amount 单位万元
  if (!(amtYi >= f.amountMinYi)) reasons.push(`成交额 ${amtYi.toFixed(2)} 亿 < ${f.amountMinYi} 亿`);
  if (!(q.amplitude <= f.ampMax)) reasons.push(`振幅 ${q.amplitude ?? "--"}% > ${f.ampMax}%`);
  const pullback = q.high > 0 ? (q.price / q.high - 1) * 100 : 0;
  if (pullback < -f.pullbackMax) reasons.push(`距最高回撤 ${pullback.toFixed(2)}% > ${f.pullbackMax}%（尾盘跳水）`);
  return { pass: reasons.length === 0, reasons, amtYi, pullback };
}

// 日 K 位置/趋势过滤 + 评分。k 为 getKline 返回的 {d,o,c,h,l,v}[]。
// 注意：新浪/东财日 K 在盘中可能尚未包含当日根（最后一根为昨收），因此统一用「截至昨日」的
// 历史窗口算位置/均线/均量，当日盘中量价只用腾讯快照 q，避免把昨收当今日、窗口错位。
function klineFilter(k, q, f) {
  const reasons = [];
  if (!k || k.length < 21) return { pass: false, reasons: ["日K不足 21 根"], score: 0, metrics: {} };
  // 若最后一根日期等于今日（已含当日盘中根），剔除它，历史窗口只到昨日
  const _today = todayStr();
  let hist = k;
  if (k[k.length - 1].d === _today) hist = k.slice(0, -1);
  if (hist.length < 20) return { pass: false, reasons: ["历史日K不足 20 根"], score: 0, metrics: {} };
  const win = hist.slice(-20); // 截至昨日的近 20 个交易日
  const last = win[win.length - 1]; // 昨日
  const closes = win.map((x) => x.c);
  const hi20 = Math.max(...win.map((x) => x.h)); // 近 20 日最高（含昨日）
  const lo20 = Math.min(...win.map((x) => x.l)); // 近 20 日最低（含昨日）
  const price = q.price > 0 ? q.price : last.c;
  const pos = hi20 > lo20 ? (price - lo20) / (hi20 - lo20) : 0.5;
  if (!(pos >= f.posMin && pos <= f.posMax)) reasons.push(`20 日区间分位 ${(pos * 100).toFixed(0)}% 不在 ${(f.posMin * 100).toFixed(0)}~${(f.posMax * 100).toFixed(0)}%`);
  // 近 20 日涨幅：现价相对 20 个交易日前收盘（即 hist 倒数第 21 根）
  const c20 = hist.length >= 21 ? hist[hist.length - 21].c : win[0].c;
  const ret20d = c20 > 0 ? (price / c20 - 1) : 0;
  if (!(ret20d >= f.ret20Min && ret20d <= f.ret20Max)) reasons.push(`近20日涨幅 ${(ret20d * 100).toFixed(1)}% 超出 ${(f.ret20Min * 100).toFixed(0)}~${(f.ret20Max * 100).toFixed(0)}%`);
  const ma20 = sma(closes, 20)[win.length - 1];
  const bias = ma20 > 0 ? (price / ma20 - 1) * 100 : 0;
  if (!(bias <= f.ma20BiasMax)) reasons.push(`偏离 MA20 ${bias.toFixed(1)}% > ${f.ma20BiasMax}%`);
  // 近 5 日均量（截至昨日），当日量能相对放大（当日成交量来自快照 q.vol，单位手；日K v 单位股，需换算）
  const v5 = win.slice(-5).reduce((a, x) => a + x.v, 0) / 5; // 股
  const todayVolShares = (q.vol || 0) * 100; // 腾讯 f[6] 成交量单位手 -> 股
  const volExpand = v5 > 0 ? todayVolShares / v5 : 0;

  // ---- 综合评分（0-100，仅用于候选排序，不是上涨概率）----
  // 基础分 0，八项加分权重合计 100（强度18/量比14/换手12/成交额10/位置14/均线12/尾盘10/量能10），
  // 避免基础分过高导致通过者全部封顶 100、失去区分度。
  let score = 0;
  // 当日强度 0-18：涨幅 3-7% 线性，5% 附近最佳（不追涨停）
  score += Math.max(0, 18 - Math.abs(q.chgPct - 5) * 3.2);
  // 量比 0-14：2-6 倍最佳
  score += Math.max(0, 14 - Math.abs(q.volRatio - 4) * 2.2);
  // 换手 0-12：5-12% 活跃且不过度
  score += Math.max(0, 12 - Math.abs(q.turnover - 8.5) * 1.1);
  // 成交额 0-10：3 亿起，15 亿以上满分
  score += Math.min(10, Math.max(0, (q.amountWan / 10000 - 3) / 1.2));
  // 位置 0-14：分位 0.7-0.95 最佳
  score += Math.max(0, 14 - Math.abs(pos - 0.82) * 22);
  // 均线多头/趋势 0-12：MA20 上方且 MA20 上行
  const ma20Prev = sma(closes.slice(0, -1), 20)[win.length - 2] || ma20;
  if (price > ma20) score += 6;
  if (ma20 >= ma20Prev) score += 6;
  // 尾盘强度 0-10：距最高回撤越小越好
  const pullback = q.high > 0 ? (price / q.high - 1) * 100 : 0;
  score += Math.max(0, 10 + pullback * 1.6);
  // 量能放大 0-10：当日量 / 5 日均量 1.5-3 倍最佳
  score += Math.max(0, 10 - Math.abs(volExpand - 2.2) * 3);
  score = Math.round(Math.max(0, Math.min(100, score)));

  const metrics = {
    pos20: +(pos * 100).toFixed(1),
    ret20: +(ret20d * 100).toFixed(1),
    ma20: ma20 ? +ma20.toFixed(2) : null,
    biasMa20: +bias.toFixed(1),
    volExpand: +volExpand.toFixed(2),
    pullbackHigh: +pullback.toFixed(2),
    amtYi: +((q.amountWan || 0) / 10000).toFixed(2),
  };
  return { pass: reasons.length === 0, reasons, score, metrics };
}

// 次日交易计划：基于现价与截至昨日的近 20 日波动给参考位（非预测）
function buildPlan(q, k, metrics) {
  const price = q.price;
  const _today = todayStr();
  let hist = k;
  if (k[k.length - 1].d === _today) hist = k.slice(0, -1);
  const win = hist.slice(-20);
  const hi20 = Math.max(...win.map((x) => x.h));
  const lo20 = Math.min(...win.map((x) => x.l));
  // ATR14（截至昨日的近 14 日真实波幅均值，简单口径）
  const trs = [];
  for (let i = hist.length - 14; i < hist.length; i++) {
    if (i <= 0) continue;
    const cur = hist[i], prev = hist[i - 1];
    trs.push(Math.max(cur.h - cur.l, Math.abs(cur.h - prev.c), Math.abs(cur.l - prev.c)));
  }
  const atr = trs.length ? trs.reduce((a, b) => a + b, 0) / trs.length : price * 0.03;
  // 隔日超短以「买入价 -5%」为硬纪律止损（T+1 隔夜，止损过宽无意义）；
  // ATR/20 日低点仅作参考位，不直接当止损，避免出现 -9.7% 这种过宽止损。
  const hardStop = price * 0.95;                 // 硬止损：买入价 -5%
  const atrStop = price - 1.5 * atr;             // 参考：1.5 倍 ATR
  const swingStop = Math.max(lo20, atrStop);     // 参考：20 日低点 / ATR 位取高
  const target1 = price + 1.0 * atr;             // 次日第一目标（约 1 倍 ATR）
  const target2 = hi20 > price ? hi20 : price + 2 * atr; // 前高或 2 倍 ATR
  const gapStop = price * 0.95;                  // 隔夜低开 -5% 纪律线（与硬止损同值，保留字段兼容）
  return {
    atr: +atr.toFixed(2),
    stop: +hardStop.toFixed(2),
    hardStop: +hardStop.toFixed(2),
    atrStop: +atrStop.toFixed(2),
    swingStop: +swingStop.toFixed(2),
    target1: +target1.toFixed(2),
    target2: +target2.toFixed(2),
    gapStop: +gapStop.toFixed(2),
    stopPct: +((hardStop / price - 1) * 100).toFixed(2),
    atrStopPct: +((atrStop / price - 1) * 100).toFixed(2),
    swingStopPct: +((swingStop / price - 1) * 100).toFixed(2),
    target1Pct: +((target1 / price - 1) * 100).toFixed(2),
    target2Pct: +((target2 / price - 1) * 100).toFixed(2),
  };
}

// 主流程：建任务 -> 拉主板清单 -> 批量快照初筛 -> 对初筛通过者拉日 K 精筛 -> 排序落盘
export async function runOvernightScan(body, job, cfg) {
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

  let marketGate = null;
  try { marketGate = await getMarketGate(); } catch (e) { marketGate = null; }
  job.marketGate = marketGate;

  // 1) 主板清单（新浪分页，串行）
  job.status = "preparing"; job.current = "正在拉取沪深主板清单";
  persistJob(job);
  const list = await getStockList({ limit: 0 });
  job.total = list.length;
  job.status = "running"; job.current = null;
  persistJob(job);

  // 2) 批量快照（腾讯，每批 30 只），先做纯快照初筛
  const candidates = [];
  const CHUNK = 30;
  for (let i = 0; i < list.length; i += CHUNK) {
    const part = list.slice(i, i + CHUNK);
    const codes = part.map((x) => x.code);
    let quotes = new Map();
    try { quotes = await getQuotes(codes); } catch (e) { quotes = new Map(); }
    for (const it of part) {
      const q = quotes.get(it.code);
      if (!q || !(q.price > 0)) { job.skipped++; job.done++; continue; }
      const sf = snapshotFilter(q, f);
      if (sf.pass) candidates.push({ code: it.code, name: q.name || it.name, q, amtYi: sf.amtYi, pullback: sf.pullback });
      else { job.skipped++; }
      job.done++;
    }
    job.current = `快照初筛 ${Math.min(i + CHUNK, list.length)}/${list.length}，入围 ${candidates.length}`;
    persistJob(job);
    await new Promise((r) => setTimeout(r, 120));
  }

  // 3) 日 K 精筛（并发 + 限速）
  const hits = [];
  const idx = { i: 0 };
  async function worker() {
    while (idx.i < candidates.length) {
      const cand = candidates[idx.i++];
      job.current = `日K精筛 ${idx.i}/${candidates.length} · ${cand.code}`;
      await throttle();
      try {
        const k = await getKline(cand.code);
        const kf = klineFilter(k.rows, cand.q, f);
        if (!kf.pass) { job.skipped++; job.errors.push(`${cand.code}: ${kf.reasons[0]}`); }
        else if (kf.score < f.minScore) { job.skipped++; job.errors.push(`${cand.code}: 综合评分 ${kf.score} 低于门槛 ${f.minScore}`); }
        else {
          const plan = buildPlan(cand.q, k.rows, kf.metrics);
          hits.push({
            code: cand.code, name: cand.name,
            price: cand.q.price, prevClose: cand.q.prev, chg: cand.q.chgPct,
            open: cand.q.open, high: cand.q.high, low: cand.q.low,
            turnover: cand.q.turnover, volRatio: cand.q.volRatio,
            amountYi: cand.amtYi, amplitude: cand.q.amplitude,
            score: kf.score, metrics: kf.metrics, plan,
            lastDate: k.rows[k.rows.length - 1].d,
          });
          job.success++;
        }
      } catch (e) {
        job.failed++; job.errors.push(`${cand.code}: 日K ${e.message}`);
      } finally {
        persistJob(job);
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));

  hits.sort((a, b) => b.score - a.score || b.amountYi - a.amountYi);
  const limited = hits.slice(0, f.limit);
  limited.forEach((r, i) => { r.rank = i + 1; });

  job.items = limited;
  job.summary = {
    total: list.length, snapshotCandidates: candidates.length,
    success: job.success, failed: job.failed, skipped: job.skipped, hits: limited.length,
  };
  job.status = "done";
  job.finishedAt = Date.now();
  job.current = null;
  persistJob(job);

  // 落盘一份当日结果，供 /api/overnight/latest 读取
  try {
    const date = todayStr();
    const payload = {
      date, scanTs: nowStamp(), kind: "overnight",
      filters: f, marketGate, summary: job.summary, items: limited,
      disclaimer: "隔日超短为高风险短线策略，T+1、隔夜跳空与流动性风险自担；仅研究参考，不构成投资建议。",
    };
    writeJSONAtomic(path.join(OVERNIGHT_DIR, date + ".json"), payload);
    job.resultPath = path.join(OVERNIGHT_DIR, date + ".json");
    persistJob(job);
  } catch (e) { /* 落盘失败不影响返回 */ }

  return job;
}
