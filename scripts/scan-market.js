// 全市场扫描（可 --limit N 限制只扫前 N 只，便于验证）：node scripts/scan-market.js --limit 50
import { loadConfig } from "../lib/store.js";
import { dailyPipeline } from "../lib/scheduler.js";

const cfg = loadConfig();
const arg = process.argv.find((a) => a.startsWith("--limit="));
const limit = arg ? parseInt(arg.slice(8), 10) : 0;
const t0 = Date.now();
const job = await dailyPipeline(cfg, { scope: "market", limit });
const cost = ((Date.now() - t0) / 1000).toFixed(1);
console.log(`[scan-market] 任务 ${job.jobId} 状态 ${job.status} 耗时 ${cost}s`, JSON.stringify(job.summary));
job.items.slice(0, cfg.TOP_N_PICKS).forEach((r) => {
  console.log(`  #${r.rank} ${r.code} ${r.name} 综合分 ${r.score} 买入 ${r.buyN}/卖出 ${r.sellN}`);
});
console.log("[scan-market] 结果文件:", job.resultPath || "(无命中)");
