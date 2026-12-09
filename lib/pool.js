// 候选池：内置 6 只 + 手动/导入（data/pool/pool.json）+ 资金龙头（运行时并入）。
import { readJSON, writeJSONAtomic, POOL_DIR } from "./store.js";
import path from "node:path";

export const BUILTIN = [
  { code: "003010", name: "若羽臣", src: "builtin" },
  { code: "603466", name: "风语筑", src: "builtin" },
  { code: "600838", name: "上海九百", src: "builtin" },
  { code: "601169", name: "北京银行", src: "builtin" },
  { code: "601579", name: "会稽山", src: "builtin" },
  { code: "000716", name: "黑芝麻", src: "builtin" },
];

const POOL_FILE = path.join(POOL_DIR, "pool.json");

export function loadManualPool() {
  const v = readJSON(POOL_FILE, []);
  return Array.isArray(v) ? v : [];
}

export function saveManualPool(list) {
  writeJSONAtomic(POOL_FILE, list);
}

// 追加导入/自选代码（去重）
export function addManual(codes) {
  const manual = loadManualPool();
  const seen = new Set(manual.map((x) => x.code));
  for (const c of codes) {
    const code = String(c.code || c).replace(/\D/g, "").slice(0, 6);
    if (/^\d{6}$/.test(code) && !seen.has(code)) {
      manual.push({ code, name: c.name || code, src: c.src || "import" });
      seen.add(code);
    }
  }
  saveManualPool(manual);
  return manual;
}

// leaders: [{code,name}] 资金龙头，运行时并入
export function buildCandidatePool({ leaders = [], codes = [] } = {}) {
  const map = new Map();
  const push = (code, name, src) => { if (code && !map.has(code)) map.set(code, { code, name: name || code, src }); };
  BUILTIN.forEach((b) => push(b.code, b.name, b.src));
  loadManualPool().forEach((p) => push(p.code, p.name, p.src || "import"));
  leaders.forEach((l) => push(l.code, l.name, "leader"));
  codes.forEach((c) => push(c.code || c, c.name, "request"));
  return Array.from(map.values());
}
