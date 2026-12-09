// 调度器：交易日（先做周末过滤）收盘后定时执行 抓资金流 → 更新候选池 → 扫描选股 → 落盘。
import { getMoneyFlowStock, getMoneyFlowSector } from "./sources.js";
import { buildCandidatePool } from "./pool.js";
import { createJob, runCandidates } from "./scanner.js";
import { writeJSONAtomic, FUND_DIR } from "./store.js";
import { todayStr, nowStamp, isWeekend } from "./util.js";
import path from "node:path";

let lastRunDate = null;

export async function fetchFundFlow(cfg) {
  const date = todayStr();
  let stock = [], sector = [];
  const errors = [];
  try { stock = await getMoneyFlowStock({ limit: cfg.FUND_LEADER_TOP_N || 20 }); }
  catch (e) { errors.push("stock: " + e.message); }
  try { sector = await getMoneyFlowSector({ limit: cfg.FUND_LEADER_TOP_N || 20, fenlei: 0 }); }
  catch (e) { errors.push("sector: " + e.message); }
  const snap = { date, scanTs: nowStamp(), stock, sector, errors };
  writeJSONAtomic(path.join(FUND_DIR, `${date}-stock.json`), snap);
  writeJSONAtomic(path.join(FUND_DIR, `${date}-sector.json`), { date, scanTs: nowStamp(), sector, errors });
  return snap;
}

// 每日流水线：scope=pool 候选池；scope=market 全市场（可 limit）
export async function dailyPipeline(cfg, { scope = "pool", codes = [], limit = 0 } = {}) {
  const snap = await fetchFundFlow(cfg);
  const leaders = snap.stock.map((x) => ({ code: x.code, name: x.name })).filter((x) => /^\d{6}$/.test(x.code));

  let items;
  if (scope === "market") {
    const { getStockList } = await import("./sources.js");
    const list = await getStockList({ limit });
    items = list.map((x) => ({ code: x.code, name: x.name, src: "market" }));
  } else {
    items = buildCandidatePool({ leaders, codes });
  }

  const job = createJob({ scope, total: items.length, limit, codes });
  await runCandidates(items, job, cfg, { writePicks: scope === "pool", label: scope === "pool" ? "daily" : "market" });
  return job;
}

function timeMatches(hhmm, d = new Date()) {
  const [h, m] = hhmm.split(":").map(Number);
  return d.getHours() === h && d.getMinutes() === m;
}

// 启动定时器：每分钟检查；非交易日跳过。返回停止函数。
export function startScheduler(cfg, onJob) {
  const timer = setInterval(async () => {
    const now = new Date();
    if (isWeekend(now)) return;
    if (lastRunDate === todayStr(now)) return;
    if (!timeMatches(cfg.SCHEDULE_TIME || "15:45", now)) return;
    lastRunDate = todayStr(now);
    try {
      const job = await dailyPipeline(cfg, { scope: "pool" });
      if (onJob) onJob(job);
    } catch (e) {
      console.error("[scheduler] 定时任务失败:", e.message);
    }
  }, 60 * 1000);
  return () => clearInterval(timer);
}
