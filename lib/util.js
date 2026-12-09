// 通用工具：数值/时间/代码识别，纯函数，无 DOM 依赖。
// 口径与看板 HTML 中同名函数保持一致。

export const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

export const fmt = (x, d = 2) =>
  x === null || x === undefined || isNaN(x) ? "--" : Number(x).toFixed(d);

export const pct = (x, d = 2) =>
  x === null || x === undefined || isNaN(x)
    ? "--"
    : (x >= 0 ? "+" : "") + Number(x).toFixed(d) + "%";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function sma(arr, n) {
  const out = [];
  let s = 0;
  for (let i = 0; i < arr.length; i++) {
    s += arr[i];
    if (i >= n) s -= arr[i - n];
    out.push(i >= n - 1 ? s / n : null);
  }
  return out;
}

export function ema(arr, n) {
  const out = [];
  const k = 2 / (n + 1);
  let e = null;
  for (let i = 0; i < arr.length; i++) {
    e = e === null ? arr[i] : arr[i] * k + e * (1 - k);
    out.push(e);
  }
  return out;
}

export function std(arr, n) {
  const out = [];
  for (let i = n - 1; i < arr.length; i++) {
    const seg = arr.slice(i - n + 1, i + 1);
    const m = seg.reduce((a, b) => a + b, 0) / n;
    const v = seg.reduce((a, b) => a + (b - m) * (b - m), 0) / n;
    out.push(Math.sqrt(v));
  }
  return out;
}

export function rsi(closes, n = 14) {
  const out = new Array(closes.length).fill(null);
  let g = 0, l = 0;
  for (let i = 1; i < closes.length; i++) {
    const ch = closes[i] - closes[i - 1];
    const up = Math.max(ch, 0), dn = Math.max(-ch, 0);
    if (i <= n) {
      g += up; l += dn;
      if (i === n) {
        const rs = g / l;
        out[i] = 100 - 100 / (1 + rs);
      }
    } else {
      g = (g * (n - 1) + up) / n;
      l = (l * (n - 1) + dn) / n;
      const rs = g / l;
      out[i] = 100 - 100 / (1 + rs);
    }
  }
  return out;
}

export function hhv(arr, n, i) {
  let m = -Infinity;
  for (let j = Math.max(0, i - n + 1); j <= i; j++) m = Math.max(m, arr[j]);
  return m;
}

export function llv(arr, n, i) {
  let m = Infinity;
  for (let j = Math.max(0, i - n + 1); j <= i; j++) m = Math.min(m, arr[j]);
  return m;
}

export function crossUp(a, b, i) {
  return i > 0 && a[i - 1] <= b[i - 1] && a[i] > b[i];
}

export function crossDn(a, b, i) {
  return i > 0 && a[i - 1] >= b[i - 1] && a[i] < b[i];
}

// 6 位代码识别
export function normCode(raw) {
  raw = String(raw || "").trim().toLowerCase();
  if (!raw) return null;
  const m = raw.match(/(\d{6})/);
  return m ? m[1] : null;
}

// 市场前缀：60/68/90/11/13/50/51/56/58 为 sh，其余 sz（与看板一致）
export function marketPrefix(code) {
  return /^(60|68|90|11|13|50|51|56|58)/.test(code) ? "sh" : "sz";
}

export function secid(code) {
  return marketPrefix(code) === "sh" ? "1." + code : "0." + code;
}

export function todayStr(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function nowStamp(d = new Date()) {
  return `${todayStr(d)} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function isWeekend(d = new Date()) {
  const w = d.getDay();
  return w === 0 || w === 6;
}

// 交易时段判定（不含节假日）：9:30-11:30, 13:00-15:00
export function isTradingHours(d = new Date()) {
  if (isWeekend(d)) return false;
  const m = d.getHours() * 60 + d.getMinutes();
  return (m >= 570 && m <= 690) || (m >= 780 && m <= 900);
}

export function safeParseFloat(x, fallback = null) {
  const v = parseFloat(x);
  return isNaN(v) ? fallback : v;
}
