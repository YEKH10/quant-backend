// 候选池端到端扫描：node scripts/scan-pool.js [--codes=003010,603466]
import { loadConfig } from "../lib/store.js";
import { dailyPipeline } from "../lib/scheduler.js";

const cfg = loadConfig();
const arg = process.argv.find((a) => a.startsWith("--codes="));
const codes = arg ? arg.slice(8).split(",").map((s) => s.trim()).filter(Boolean) : [];
const job = await dailyPipeline(cfg, { scope: "pool", codes });
console.log(`[scan-pool] 任务 ${job.jobId} 状态 ${job.status}`, JSON.stringify(job.summary));
console.log("[scan-pool] TOP 候选:");
job.items.slice(0, cfg.TOP_N_PICKS).forEach((r) => {
  console.log(`  #${r.rank} ${r.code} ${r.name} 综合分 ${r.score} 买入 ${r.buyN}/卖出 ${r.sellN} 价 ${r.price} 标签 ${r.buyNames.join("、") || "无"}`);
});
console.log("[scan-pool] 结果文件:", job.resultPath || "(无命中)");
