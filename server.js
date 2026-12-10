// HTTP 服务：内置 http，CORS，统一错误 JSON，后台任务不阻塞，进程不崩，优雅退出。
import http from "node:http";
import { loadConfig, PICKS_DIR, FUND_DIR, listFiles } from "./lib/store.js";
import { buildCandidatePool, BUILTIN, loadManualPool } from "./lib/pool.js";
import { createJob, runCandidates, getJob, getLatestJob, DISCLAIMER, markInterruptedJobs } from "./lib/scanner.js";
import { createOvernightJob, runOvernightScan, getOvernightJob, getLatestOvernightJob, markInterruptedOvernightJobs } from "./lib/overnight.js";
import { createBacktestJob, runOvernightBacktest, getBacktestJob, getLatestBacktestJob, markInterruptedBacktestJobs } from "./lib/overnight_backtest.js";
import { getStockList, getKline, getQuote, searchCode, getMoneyFlowStock, getMoneyFlowSector, getIndexQuotes, getMarketGate, getBillboard, getBlockTrades, getMinuteKline } from "./lib/sources.js";
import { fetchFundFlow, startScheduler } from "./lib/scheduler.js";
import { scanAlerts, listAlerts, pruneOld, recordSamples, isTradingHours } from "./lib/alerts.js";
import { todayStr, nowStamp, normCode } from "./lib/util.js";
import path from "node:path";
import fs from "node:fs";

const cfg = loadConfig();
const VERSION = "1.0.0";
const startedAt = Date.now();
let lastLeaders = [];
let stopScheduler = null;
let alertTimer = null;

/* ---------- 响应工具 ---------- */
function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, serveo-skip-browser-warning",
    "Cache-Control": "no-store",
  });
  res.end(body);
}
function ok(res, data) { sendJSON(res, 200, Object.assign({ ok: true }, data)); }
function fail(res, status, code, message) { sendJSON(res, status, { ok: false, error: { code, message } }); }
function sendHTML(res, status, html) {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "no-store",
  });
  res.end(html);
}

/* ---------- 手机端临时首页 ---------- */
function renderHome() {
  const lp = latestPicks();
  const picks = (lp && lp.items) || [];
  const pickRows = picks.slice(0, 12).map((it, i) => {
    const chg = it.chg != null ? (it.chg >= 0 ? "+" : "") + Number(it.chg).toFixed(2) + "%" : "--";
    const chgColor = it.chg >= 0 ? "#e5484d" : "#12a150";
    return `<tr><td>${i + 1}</td><td class="nm">${it.name || ""}<span class="cd">${it.code}</span></td><td>${it.price ?? "--"}</td><td style="color:${chgColor}">${chg}</td><td class="sc">${it.score ?? "--"}</td></tr>`;
  }).join("");
  const stats = lp && lp.stats ? `扫描 ${lp.stats.total ?? 0} · 命中 ${lp.stats.hits ?? 0} · 跳过 ${lp.stats.skipped ?? 0} · 失败 ${lp.stats.failed ?? 0}` : "暂无推荐快照";
  const date = lp ? lp.date : "—";
  const links = [
    ["/api/health", "服务健康"],
    ["/api/picks/latest", "每日推荐 JSON"],
    ["/api/picks/history?limit=10", "推荐历史"],
    ["/api/fundflow?type=stock&limit=20", "资金龙头（个股）"],
    ["/api/fundflow?type=sector&limit=20", "资金龙头（板块）"],
    ["/api/alerts?limit=20", "异动事件"],
  ].map(([u, t]) => `<a href="${u}">${t}</a>`).join("");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1"><title>A股量化信号后端</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;background:#0f1420;color:#e8ecf3;padding:16px 14px 40px;line-height:1.5}
h1{font-size:19px;margin-bottom:4px}.sub{color:#8b94a7;font-size:12px;margin-bottom:14px}
.card{background:#181f2e;border:1px solid #263044;border-radius:12px;padding:14px;margin-bottom:14px}
.card h2{font-size:14px;margin-bottom:10px;color:#9fb0cc}
.badge{display:inline-block;background:#123a2a;color:#3ddc97;font-size:12px;padding:2px 9px;border-radius:20px;margin-left:6px}
table{width:100%;border-collapse:collapse;font-size:13px}
th,td{padding:7px 4px;text-align:right;border-bottom:1px solid #232c3e}
th:first-child,td:first-child{text-align:left;width:26px;color:#8b94a7}
td.nm{text-align:left}.cd{display:block;color:#7c869c;font-size:11px}
td.sc{color:#f5c451;font-weight:700}
.links{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.links a{display:block;background:#1f293b;border:1px solid #2c3850;color:#cdd8ee;text-decoration:none;font-size:13px;padding:10px 12px;border-radius:9px;text-align:center}
.links a:active{background:#2a3650}
.note{color:#7c869c;font-size:11px;margin-top:10px}
</style></head><body>
<h1>A股量化信号后端 <span class="badge">运行中</span></h1>
<div class="sub">临时内网穿透 · 数据日期 ${date} · ${stats}</div>
<div class="card"><h2>今日推荐（前 12）</h2>
${pickRows ? `<table><thead><tr><th>#</th><th>名称</th><th>现价</th><th>涨跌</th><th>评分</th></tr></thead><tbody>${pickRows}</tbody></table>` : '<div class="sub">暂无快照，可点下方「每日推荐 JSON」或在看板触发扫描。</div>'}
<div class="note">仅技术信号与公开聚合数据，不构成投资建议，盈亏自负。</div></div>
<div class="card"><h2>接口入口</h2><div class="links">${links}</div></div>
</body></html>`;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (c) => { raw += c; if (raw.length > 1e6) reject(new Error("body 过大")); });
    req.on("end", () => {
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error("请求体不是合法 JSON")); }
    });
    req.on("error", reject);
  });
}

/* ---------- picks 读取 ---------- */
function dateFiles() {
  return listFiles(PICKS_DIR, ".json").filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f));
}
function readPicks(date) {
  const file = path.join(PICKS_DIR, `${date}.json`);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
}

function latestPicks() {
  const files = dateFiles();
  if (!files.length) return null;
  return JSON.parse(fs.readFileSync(path.join(PICKS_DIR, files[files.length - 1]), "utf8"));
}

/* ---------- 推荐效果跟踪 ---------- */
// 口径：信号次日开盘价买入，统计第 1/3/5 个交易日收盘收益；K 线不足则记 pending。
// 结果缓存 10 分钟（K 线拉取量大）。
let trackCache = { ts: 0, data: null };
async function trackPicks({ days = 20 } = {}) {
  if (trackCache.data && Date.now() - trackCache.ts < 10 * 60 * 1000) return trackCache.data;
  const files = dateFiles().slice(-days);
  const jobs = [];
  for (const f of files) {
    const date = f.slice(0, 10);
    const d = readPicks(date);
    if (!d || !Array.isArray(d.items)) continue;
    for (const it of d.items) {
      jobs.push({ date, code: it.code, name: it.name, lastDate: it.lastDate || date, score: it.score, price: it.price });
    }
  }
  const out = [];
  const batch = 6;
  for (let i = 0; i < jobs.length; i += batch) {
    const part = jobs.slice(i, i + batch);
    await Promise.all(part.map(async (j) => {
      try {
        const k = await getKline(j.code);
        const rows = k.rows || [];
        const bi = rows.findIndex((r) => r.d > j.lastDate);
        if (bi === -1) { out.push({ ...j, pending: true }); return; }
        const buy = rows[bi].o;
        const ret = (n) => (rows[bi + n - 1] ? +((rows[bi + n - 1].c / buy - 1) * 100).toFixed(2) : null);
        out.push({ ...j, buyDate: rows[bi].d, buyPrice: buy, r1: ret(1), r3: ret(3), r5: ret(5), pending: false });
      } catch (e) { out.push({ ...j, pending: true, error: e.message }); }
    }));
  }
  const done = out.filter((x) => !x.pending);
  const stat = (key) => {
    const arr = done.map((x) => x[key]).filter((v) => v != null);
    if (!arr.length) return { n: 0, win: null, avg: null };
    return { n: arr.length, win: +(arr.filter((v) => v > 0).length / arr.length * 100).toFixed(1), avg: +(arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(2) };
  };
  const byDate = {};
  for (const x of done) {
    const g = byDate[x.date] || (byDate[x.date] = { date: x.date, samples: 0, r1: [] });
    g.samples++;
    if (x.r1 != null) g.r1.push(x.r1);
  }
  const dayList = Object.values(byDate).map((g) => ({
    date: g.date, samples: g.samples,
    win1: g.r1.length ? +(g.r1.filter((v) => v > 0).length / g.r1.length * 100).toFixed(1) : null,
    avg1: g.r1.length ? +(g.r1.reduce((a, b) => a + b, 0) / g.r1.length).toFixed(2) : null,
  })).sort((a, b) => a.date.localeCompare(b.date));
  const data = {
    summary: {
      total: out.length, evaluated: done.length, pending: out.length - done.length,
      d1: stat("r1"), d3: stat("r3"), d5: stat("r5"),
    },
    days: dayList,
    items: out.slice(-30).reverse(),
    note: "口径：信号次日开盘价买入，第 1/3/5 个交易日收盘收益；胜率为收益>0 的比例。仅技术信号跟踪，不构成投资建议。",
  };
  trackCache = { ts: Date.now(), data };
  return data;
}

/* ---------- 扫描任务 ---------- */
// 立即建任务并返回 jobId；market 的全 A 清单拉取（串行分页，耗时较长）放到后台，
// 避免 POST /api/scan 长时间不响应而被隧道/移动链路在数秒后掐断。
function startScanJob(body) {
  const scope = body.scope === "market" ? "market" : "pool";
  const codes = Array.isArray(body.codes) ? body.codes : [];
  const limit = body.limit || 0;

  if (scope === "market") {
    // 先建一个 preparing 任务，total 暂为 0，清单拉取完成后再回填
    const job = createJob({ scope, total: 0, limit, codes });
    job.status = "preparing";
    job.current = "正在拉取全 A 清单";
    setImmediate(async () => {
      try {
        const list = await getStockList({ limit });
        const items = list.map((x) => ({ code: x.code, name: x.name, src: "market" }));
        job.total = items.length;
        job.status = "running";
        job.current = null;
        await runCandidates(items, job, cfg, { writePicks: false, label: "market" });
      } catch (e) {
        job.status = "error";
        job.finishedAt = Date.now();
        job.errors.push(e.message);
      }
    });
    return job;
  }

  // pool：候选池同步构建（内置 + 手动 + 当日龙头 + 提交 codes），毫秒级
  const items = buildCandidatePool({ leaders: lastLeaders, codes });
  const job = createJob({ scope, total: items.length, limit, codes });
  // 后台执行，不阻塞 HTTP
  setImmediate(async () => {
    try { await runCandidates(items, job, cfg, { writePicks: true, label: "daily" }); }
    catch (e) { job.status = "error"; job.finishedAt = Date.now(); job.errors.push(e.message); }
  });
  return job;
}

/* ---------- 隔日超短（尾盘买、次日卖）扫描任务 ---------- */
function startOvernightJob(body) {
  const job = createOvernightJob({ total: 0, filters: body.filters || {} });
  job.status = "preparing";
  job.current = "正在准备隔日超短扫描";
  setImmediate(async () => {
    try { await runOvernightScan(body, job, cfg); }
    catch (e) { job.status = "error"; job.finishedAt = Date.now(); job.errors.push(e.message); }
  });
  return job;
}

/* ---------- 隔日回测（尾盘买·次日开盘卖，历史日K回放） ---------- */
function startBacktestJob(body) {
  // pool 范围：server 端用候选池（内置+手动+当日龙头）解析 codes 注入，lib 只处理 codes/market
  const payload = Object.assign({}, body || {});
  if (payload.scope === "pool") {
    const pool = buildCandidatePool({ leaders: lastLeaders, codes: Array.isArray(payload.codes) ? payload.codes : [] });
    payload.codes = pool.map((x) => x.code);
  }
  const job = createBacktestJob({ total: 0, filters: payload });
  job.status = "preparing";
  job.current = "正在准备隔日回测";
  setImmediate(async () => {
    try { await runOvernightBacktest(payload, job, cfg); }
    catch (e) { job.status = "error"; job.finishedAt = Date.now(); job.errors.push(e.message); }
  });
  return job;
}

/* ---------- 路由 ---------- */
async function handle(req, res) {
  const url = new URL(req.url, "http://localhost");
  const p = url.pathname;
  const t0 = Date.now();
  try {
    console.log(`[http] ${req.method} ${p} origin=${req.headers.origin || "-"} xff=${req.headers["x-forwarded-for"] || "-"} ua=${(req.headers["user-agent"] || "-").slice(0, 220)}`);
    res.on("finish", () => { try { const h = res.getHeaders(); console.log(`[resp] ${req.method} ${p} status=${res.statusCode} ACAO=${h["access-control-allow-origin"] || "-"} ct=${h["content-type"] || "-"} ms=${Date.now() - t0}`); } catch (e) {} });
    res.on("close", () => { if (!res.writableEnded) console.log(`[abort] ${req.method} ${p} 连接在响应完成前关闭 ms=${Date.now() - t0}`); });
  } catch (e) { /* 忽略日志错误 */ }

  if (req.method === "OPTIONS") { sendJSON(res, 204, {}); return; }

  try {
    if ((p === "/" || p === "/index.html") && req.method === "GET") {
      return sendHTML(res, 200, renderHome());
    }

    if (p === "/api/health" && req.method === "GET") {
      return ok(res, { ts: Date.now(), uptime: Math.round((Date.now() - startedAt) / 1000), version: VERSION, config: { PORT: cfg.PORT, CONCURRENCY: cfg.CONCURRENCY, RATE_LIMIT_QPS: cfg.RATE_LIMIT_QPS } });
    }

    if (p === "/api/picks/latest" && req.method === "GET") {
      const date = url.searchParams.get("date") || "";
      const data = date ? readPicks(date) : latestPicks();
      if (!data) return ok(res, { date: date || null, items: [], disclaimer: DISCLAIMER });
      return ok(res, { date: data.date, scanTs: data.scanTs, stats: data.stats, items: data.items || [], disclaimer: DISCLAIMER });
    }

    if (p === "/api/picks/track" && req.method === "GET") {
      const days = Math.min(+url.searchParams.get("days") || 20, 60);
      const data = await trackPicks({ days });
      return ok(res, data);
    }

    if (p === "/api/picks/history" && req.method === "GET") {
      const limit = Math.min(+url.searchParams.get("limit") || 10, 50);
      const files = dateFiles().slice(-limit).reverse();
      const history = files.map((f) => {
        const d = JSON.parse(fs.readFileSync(path.join(PICKS_DIR, f), "utf8"));
        return { date: d.date, scanTs: d.scanTs, stats: d.stats, count: (d.items || []).length };
      });
      return ok(res, { history });
    }

    if (p === "/api/fundflow" && req.method === "GET") {
      const type = url.searchParams.get("type") === "sector" ? "sector" : "stock";
      const limit = Math.min(+url.searchParams.get("limit") || cfg.FUND_LEADER_TOP_N, 100);
      let snap;
      try { snap = await fetchFundFlow(cfg); } catch (e) { snap = { errors: [e.message], stock: [], sector: [] }; }
      const arr = (type === "sector" ? snap.sector : snap.stock) || [];
      lastLeaders = snap.stock.map((x) => ({ code: x.code, name: x.name })).filter((x) => /^\d{6}$/.test(x.code));
      return ok(res, { type, date: snap.date, scanTs: snap.scanTs, source: "sina", errors: snap.errors || [], items: arr.slice(0, limit) });
    }

    if (p === "/api/market" && req.method === "GET") {
      let gate = null, gateErr = null;
      try { gate = await getMarketGate(); } catch (e) { gateErr = e.message; }
      let indexes = [];
      try { indexes = await getIndexQuotes(); } catch (e) {}
      return ok(res, { gate, indexes, error: gateErr, disclaimer: "大盘趋势为技术面参考，不构成投资建议。" });
    }

    if (p === "/api/capital" && req.method === "GET") {
      const type = url.searchParams.get("type") || "billboard";
      const limit = Math.min(+url.searchParams.get("limit") || 10, 50);
      try {
        if (type === "blocktrade") {
          const items = await getBlockTrades({ days: +url.searchParams.get("days") || 5, limit });
          return ok(res, { type, items, disclaimer: "大宗交易为公开数据，折价/溢价不代表买卖方向，不构成投资建议。" });
        }
        const items = await getBillboard({ date: url.searchParams.get("date") || "", limit });
        return ok(res, { type, items, disclaimer: "龙虎榜为公开数据，席位净额不代表后续走势，不构成投资建议。" });
      } catch (e) { return ok(res, { type, items: [], error: e.message }); }
    }

    if (p === "/api/scan" && req.method === "POST") {
      const body = await readBody(req);
      const job = await startScanJob(body);
      return ok(res, { jobId: job.jobId, status: job.status, total: job.total });
    }

    if (p === "/api/scan/status" && req.method === "GET") {
      const jobId = url.searchParams.get("jobId");
      if (!jobId) return fail(res, 400, "BAD_REQUEST", "缺少 jobId");
      const job = getJob(jobId);
      if (!job) return fail(res, 404, "NOT_FOUND", "任务不存在");
      return ok(res, { jobId: job.jobId, status: job.status, scope: job.scope, total: job.total, done: job.done, current: job.current, success: job.success, failed: job.failed, skipped: job.skipped, summary: job.summary, resultPath: job.resultPath, items: job.items || [], errors: job.errors.slice(-20), finishedAt: job.finishedAt });    }

    // 最近一个扫描任务（含运行中）：前端刷新/锁屏回来后据此自动续查，无需保存 jobId
    if (p === "/api/scan/latest" && req.method === "GET") {
      const job = getLatestJob();
      if (!job) return ok(res, { job: null });
      return ok(res, { job: { jobId: job.jobId, status: job.status, scope: job.scope, total: job.total, done: job.done, current: job.current, success: job.success, failed: job.failed, skipped: job.skipped, summary: job.summary, resultPath: job.resultPath, items: job.items || [], errors: (job.errors || []).slice(-20), finishedAt: job.finishedAt, startedAt: job.startedAt, createdAt: job.createdAt } });
    }

    // 隔日超短：提交尾盘选股扫描（后台任务，返回 jobId）
    if (p === "/api/overnight/scan" && req.method === "POST") {
      const body = await readBody(req);
      const job = startOvernightJob(body);
      return ok(res, { jobId: job.jobId, status: job.status, total: job.total });
    }

    // 隔日超短：任务状态/结果（含 items）
    if (p === "/api/overnight/status" && req.method === "GET") {
      const jobId = url.searchParams.get("jobId");
      if (!jobId) return fail(res, 400, "BAD_REQUEST", "缺少 jobId");
      const job = getOvernightJob(jobId);
      if (!job) return fail(res, 404, "NOT_FOUND", "任务不存在");
      return ok(res, { jobId: job.jobId, kind: job.kind, status: job.status, total: job.total, done: job.done, current: job.current, success: job.success, failed: job.failed, skipped: job.skipped, summary: job.summary, marketGate: job.marketGate || null, filters: job.filters || null, resultPath: job.resultPath, items: job.items || [], errors: (job.errors || []).slice(-20), finishedAt: job.finishedAt });
    }

    // 隔日超短：最近一次任务（运行中/完成），前端刷新续查
    if (p === "/api/overnight/latest" && req.method === "GET") {
      const job = getLatestOvernightJob();
      if (!job) return ok(res, { job: null });
      return ok(res, { job: { jobId: job.jobId, kind: job.kind, status: job.status, total: job.total, done: job.done, current: job.current, success: job.success, failed: job.failed, skipped: job.skipped, summary: job.summary, marketGate: job.marketGate || null, filters: job.filters || null, resultPath: job.resultPath, items: job.items || [], errors: (job.errors || []).slice(-20), finishedAt: job.finishedAt, startedAt: job.startedAt, createdAt: job.createdAt } });
    }

    // 隔日回测：提交历史回放任务（后台，返回 jobId）
    if (p === "/api/overnight/backtest" && req.method === "POST") {
      const body = await readBody(req);
      const job = startBacktestJob(body);
      return ok(res, { jobId: job.jobId, status: job.status, total: job.total });
    }

    // 隔日回测：任务状态/结果（含 summary、stockStats、items）
    if (p === "/api/overnight/backtest/status" && req.method === "GET") {
      const jobId = url.searchParams.get("jobId");
      if (!jobId) return fail(res, 400, "BAD_REQUEST", "缺少 jobId");
      const job = getBacktestJob(jobId);
      if (!job) return fail(res, 404, "NOT_FOUND", "任务不存在");
      return ok(res, { jobId: job.jobId, kind: job.kind, status: job.status, total: job.total, done: job.done, current: job.current, success: job.success, failed: job.failed, skipped: job.skipped, summary: job.summary || null, stockStats: job.stockStats || [], filters: job.filters || null, resultPath: job.resultPath, items: job.items || [], errors: (job.errors || []).slice(-20), finishedAt: job.finishedAt });
    }

    // 隔日回测：最近一次任务（运行中/完成），前端刷新续查
    if (p === "/api/overnight/backtest/latest" && req.method === "GET") {
      const job = getLatestBacktestJob();
      if (!job) return ok(res, { job: null });
      return ok(res, { job: { jobId: job.jobId, kind: job.kind, status: job.status, total: job.total, done: job.done, current: job.current, success: job.success, failed: job.failed, skipped: job.skipped, summary: job.summary || null, stockStats: job.stockStats || [], filters: job.filters || null, resultPath: job.resultPath, items: job.items || [], errors: (job.errors || []).slice(-20), finishedAt: job.finishedAt, startedAt: job.startedAt, createdAt: job.createdAt } });
    }

    if (p === "/api/stocks" && req.method === "GET") {
      const q = (url.searchParams.get("q") || "").trim();
      if (!q) return ok(res, { items: [] });
      let items = [];
      if (/^\d{6}$/.test(q)) items = [{ code: q, name: "" }];
      else { try { items = await searchCode(q); } catch (e) { items = []; } }
      return ok(res, { items });
    }

    if (p === "/api/kline" && req.method === "GET") {
      const code = normCode(url.searchParams.get("code"));
      if (!code) return fail(res, 400, "BAD_REQUEST", "缺少或非法 code");
      const k = await getKline(code);
      return ok(res, { code, source: k.source, rows: k.rows });
    }

    if (p === "/api/quote" && req.method === "GET") {
      const code = normCode(url.searchParams.get("code"));
      if (!code) return fail(res, 400, "BAD_REQUEST", "缺少或非法 code");
      const q = await getQuote(code);
      return ok(res, { quote: q });
    }

    if (p === "/api/minute" && req.method === "GET") {
      const code = normCode(url.searchParams.get("code"));
      if (!code) return fail(res, 400, "BAD_REQUEST", "缺少或非法 code");
      const scale = +url.searchParams.get("scale") || 5;
      const len = Math.min(+url.searchParams.get("len") || 96, 640);
      const k = await getMinuteKline(code, scale, len);
      return ok(res, { code, scale: k.scale, rows: k.rows });
    }

    if (p === "/api/alerts" && req.method === "GET") {
      const events = listAlerts({
        date: url.searchParams.get("date") || "",
        code: url.searchParams.get("code") || "",
        type: url.searchParams.get("type") || "",
        limit: +url.searchParams.get("limit") || 50,
        since: +url.searchParams.get("since") || 0,
      });
      return ok(res, { items: events, disclaimer: "仅技术信号与事实播报，不构成投资建议，盈亏自负。" });
    }

    if (p === "/api/alerts/scan" && req.method === "POST") {
      const body = await readBody(req).catch(() => ({}));
      let codes = Array.isArray(body.codes) ? body.codes.map((c) => normCode(c)).filter(Boolean) : [];
      if (!codes.length) {
        const pool = buildCandidatePool({ leaders: lastLeaders });
        codes = pool.map((x) => x.code);
      }
      const events = await scanAlerts(codes, cfg, { persist: true, withKline: true, force: !!body.force });
      return ok(res, { count: events.length, items: events, disclaimer: "仅技术信号与事实播报，不构成投资建议，盈亏自负。" });
    }

    return fail(res, 404, "NOT_FOUND", "接口不存在: " + p);
  } catch (e) {
    return fail(res, 500, "INTERNAL", e.message || String(e));
  }
}

const server = http.createServer((req, res) => handle(req, res));

function alertTargets() {
  const pool = buildCandidatePool({ leaders: lastLeaders });
  return [...new Set(pool.map((x) => x.code))];
}

function startAlertWatcher() {
  if (!cfg.ALERT || !cfg.ALERT.enabled) return null;
  const fast = (cfg.ALERT.pollIntervalSec || 20) * 1000;
  let marketCounter = 0;
  alertTimer = setInterval(async () => {
    try {
      if (!isTradingHours()) return;
      await scanAlerts(alertTargets(), cfg, { persist: true, withKline: true });
      marketCounter++;
      // 全市场降频：每 marketPollMin 轮一次批量快照（不带日K，仅快照口径）
      if (marketCounter >= (cfg.ALERT.marketPollMin || 5)) {
        marketCounter = 0;
        const list = await getStockList({ limit: 300 });
        const q = await getQuotes(list.map((x) => x.code));
        recordSamples(q);
      }
      pruneOld(cfg.ALERT.keepDays || 30);
    } catch (e) { console.error("[alert] 采样失败:", e.message); }
  }, fast);
  return alertTimer;
}

/* ---------- 启动 / 退出 ---------- */
function shutdown(sig) {
  console.log(`[server] 收到 ${sig}，优雅退出…`);
  if (stopScheduler) stopScheduler();
  if (alertTimer) clearInterval(alertTimer);
  server.close(() => { console.log("[server] 已停止"); process.exit(0); });
  setTimeout(() => process.exit(0), 3000);
}

server.listen(cfg.PORT, cfg.HOST, () => {
  console.log(`[server] 监听 http://${cfg.HOST}:${cfg.PORT}  进程 PID=${process.pid}`);
  // 重启后清理磁盘残留：把仍标 running/preparing 的旧任务标记为 interrupted，前端据此提示重试
  try { const n = markInterruptedJobs(); if (n) console.log(`[server] 清理中断任务 ${n} 个`); } catch (e) {}
  try { const n2 = markInterruptedOvernightJobs(); if (n2) console.log(`[server] 清理隔日超短中断任务 ${n2} 个`); } catch (e) {}
  try { const n3 = markInterruptedBacktestJobs(); if (n3) console.log(`[server] 清理隔日回测中断任务 ${n3} 个`); } catch (e) {}
  // 预热资金龙头缓存
  fetchFundFlow(cfg).then((s) => {
    lastLeaders = s.stock.map((x) => ({ code: x.code, name: x.name })).filter((x) => /^\d{6}$/.test(x.code));
  }).catch(() => {});
  startAlertWatcher();
  stopScheduler = startScheduler(cfg, (job) => console.log("[scheduler] 定时任务完成", job.jobId, JSON.stringify(job.summary)));
});

process.on("uncaughtException", (e) => console.error("[uncaughtException]", e.message));
process.on("unhandledRejection", (e) => console.error("[unhandledRejection]", e && e.message));
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

export { cfg, server };
