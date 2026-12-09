// 自测：离线数据一致性 + 配置/目录检查 + 异动事件结构样例（自测样例非真实行情）。
// 运行：node scripts/selftest.js
import path from "node:path";
import fs from "node:fs";
import { ROOT, loadConfig, DATA, PICKS_DIR, FUND_DIR, POOL_DIR, ALERTS_DIR, JOBS_DIR, LOGS_DIR } from "../lib/store.js";
import { evaluateStrategies } from "../lib/strategies.js";
import { detect } from "../lib/alerts.js";

const cfg = loadConfig();
const parent = path.resolve(ROOT, "..");
const offlineFiles = [
  "yd_800.json", "yd_qq2.json", "sh600838_kline.json", "sh603466_kline.json",
  "sz003010_kline.json", "fyz_kline.json", "ryc_kline.json", "yd_sina.json",
];

function loadKline(file) {
  const raw = JSON.parse(fs.readFileSync(path.join(parent, file), "utf8"));
  let rows;
  if (Array.isArray(raw)) {
    rows = raw.map((r) => ({ d: r.day, o: +r.open, c: +r.close, h: +r.high, l: +r.low, v: +(r.volume || 0) }));
  } else {
    const key = Object.keys(raw.data)[0];
    const node = raw.data[key];
    const arr = node.qfqday || node.day || [];
    rows = arr.map((r) => ({ d: r[0], o: +r[1], c: +r[2], h: +r[3], l: +r[4], v: +(r[5] || 0) }));
  }
  return rows;
}

let pass = 0, fail = 0;
console.log("== 1. 离线 K 线一致性（同一 K 线两次计算结果必须一致） ==");
for (const f of offlineFiles) {
  const p = path.join(parent, f);
  if (!fs.existsSync(p)) { console.log(`  跳过(缺失): ${f}`); continue; }
  const k = loadKline(f);
  if (k.length < 60) { console.log(`  [样本不足] ${f} 行数 ${k.length}（<60，策略需 60 根以上）`); continue; }
  const a = evaluateStrategies(k, null, { stripToday: false });
  const b = evaluateStrategies(k, null, { stripToday: false });
  const same = a.score === b.score && a.buyN === b.buyN && a.sellN === b.sellN &&
    JSON.stringify(a.strategies.map((s) => s.signal)) === JSON.stringify(b.strategies.map((s) => s.signal));
  const sig = a.strategies.map((s) => s.key + ":" + s.signal).join(" ");
  console.log(`  ${same ? "✔" : "✘"} ${f} 行 ${k.length} 综合分 ${a.score} 买${a.buyN}/卖${a.sellN} | ${sig}`);
  same ? pass++ : fail++;
}

console.log("\n== 2. 配置与目录 ==");
for (const [name, dir] of [["data", DATA], ["picks", PICKS_DIR], ["fundflow", FUND_DIR], ["pool", POOL_DIR], ["alerts", ALERTS_DIR], ["jobs", JOBS_DIR], ["logs", LOGS_DIR]]) {
  const ok = fs.existsSync(dir);
  console.log(`  ${ok ? "✔" : "✘"} 目录 ${name}: ${dir}`);
  ok ? pass++ : fail++;
}
console.log(`  配置: PORT=${cfg.PORT} CONCURRENCY=${cfg.CONCURRENCY} QPS=${cfg.RATE_LIMIT_QPS} TIMEOUT=${cfg.TIMEOUT_MS}ms TOP_N=${cfg.TOP_N_PICKS} 调度=${cfg.SCHEDULE_TIME}`);

console.log("\n== 3. 异动事件结构样例（⚠ 自测合成数据，非真实行情事件） ==");
const fakeKline = Array.from({ length: 30 }, (_, i) => ({ d: "2026-12-" + String(i + 1).padStart(2, "0"), o: 10, c: 10, h: 10.2, l: 9.8, v: 1e6 }));
const fakeQuote = { code: "000000", name: "自测样本", price: 10.6, chgPct: 6.2, high: 10.8, low: 9.9, amplitude: 8.5, volRatio: 3.1, turnover: 5.2, amountWan: 50000 };
const demo = detect("000000", fakeQuote, fakeKline, cfg);
console.log(JSON.stringify(demo, null, 2));
console.log("  字段口径: ts/code/name/type/level/value/price/note");

console.log(`\n== 自测结果: 通过 ${pass} 失败 ${fail} ==`);
process.exit(fail ? 1 : 0);
