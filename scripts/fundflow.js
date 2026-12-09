// 手动抓取资金流并落盘：node scripts/fundflow.js
import { loadConfig } from "../lib/store.js";
import { fetchFundFlow } from "../lib/scheduler.js";

const cfg = loadConfig();
const snap = await fetchFundFlow(cfg);
console.log(`[fundflow] 日期 ${snap.date}  个股 ${snap.stock.length} 只 / 板块 ${snap.sector.length} 个`);
console.log("[fundflow] 个股净流入 TOP:");
snap.stock.slice(0, 10).forEach((x, i) => {
  console.log(`  ${i + 1}. ${x.code} ${x.name} 净流入 ${(x.netAmount / 1e8).toFixed(2)} 亿 涨跌 ${(x.chgPct * 100).toFixed(2)}%`);
});
if (snap.errors.length) console.log("[fundflow] 降级/错误:", snap.errors.join("；"));
