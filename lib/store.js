// 原子存储 + 路径 + 配置加载。先写临时文件再 rename，避免半截 JSON。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, "..");
export const DATA = path.join(ROOT, "data");
export const PICKS_DIR = path.join(DATA, "picks");
export const FUND_DIR = path.join(DATA, "fundflow");
export const POOL_DIR = path.join(DATA, "pool");
export const ALERTS_DIR = path.join(DATA, "alerts");
export const JOBS_DIR = path.join(DATA, "jobs");
export const OVERNIGHT_DIR = path.join(DATA, "overnight");
export const BACKTEST_DIR = path.join(DATA, "backtest");
export const LOGS_DIR = path.join(ROOT, "logs");

export function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); }
[DATA, PICKS_DIR, FUND_DIR, POOL_DIR, ALERTS_DIR, JOBS_DIR, OVERNIGHT_DIR, BACKTEST_DIR, LOGS_DIR].forEach(ensureDir);

export function readJSON(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (e) { return fallback; }
}

export function writeJSONAtomic(file, obj) {
  ensureDir(path.dirname(file));
  const tmp = file + ".tmp." + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

export function listFiles(dir, ext = ".json") {
  try { return fs.readdirSync(dir).filter((f) => f.endsWith(ext)).sort(); }
  catch (e) { return []; }
}

// 配置：优先 config.json（本地可改），否则回退 config.example.json；环境变量可覆盖 PORT/HOST。
export function loadConfig() {
  let cfg = readJSON(path.join(ROOT, "config.json"), null);
  if (!cfg) cfg = readJSON(path.join(ROOT, "config.example.json"), {});
  cfg = Object.assign({}, cfg);
  // 环境变量覆盖（Render 等 PaaS 注入 PORT；其余用于按实例规格调低并发/限流）
  if (process.env.PORT) cfg.PORT = +process.env.PORT;
  if (process.env.HOST) cfg.HOST = process.env.HOST;
  if (process.env.CONCURRENCY) cfg.CONCURRENCY = Math.max(1, +process.env.CONCURRENCY);
  if (process.env.RATE_LIMIT_QPS) cfg.RATE_LIMIT_QPS = Math.max(1, +process.env.RATE_LIMIT_QPS);
  if (process.env.TIMEOUT_MS) cfg.TIMEOUT_MS = +process.env.TIMEOUT_MS;
  if (process.env.SCHEDULE_TIME) cfg.SCHEDULE_TIME = process.env.SCHEDULE_TIME;
  return cfg;
}
