// 独立异动采样器：node scripts/alert-watch.js [--once]
// 与 server 内挂载的定时器二选一；交易时段按 ALERT.pollIntervalSec 轮询候选池。
import { loadConfig } from "../lib/store.js";
import { buildCandidatePool } from "../lib/pool.js";
import { scanAlerts, isTradingHours, pruneOld } from "../lib/alerts.js";
import { sleep } from "../lib/util.js";

const cfg = loadConfig();
const once = process.argv.includes("--once");
const codes = buildCandidatePool({}).map((x) => x.code);

async function tick() {
  if (!once && !isTradingHours()) { console.log("[alert-watch] 非交易时段，跳过"); return; }
  const events = await scanAlerts(codes, cfg, { persist: true, withKline: true });
  console.log(`[alert-watch] ${new Date().toLocaleString()} 事件 ${events.length} 条`);
  events.forEach((e) => console.log(`  - ${e.time || ""} ${e.code} ${e.name} ${e.type} ${e.value} @ ${e.price}`));
  pruneOld(cfg.ALERT.keepDays || 30);
}

await tick();
if (once) process.exit(0);

const timer = setInterval(tick, (cfg.ALERT.pollIntervalSec || 20) * 1000);
process.on("SIGINT", () => { clearInterval(timer); process.exit(0); });
