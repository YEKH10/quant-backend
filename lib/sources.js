// 数据源：HTTP 抓取 + 归一化。全部走 Node 内置 fetch，无第三方依赖。
// 实测可达性（本环境 2026-12-09）：
//  - 腾讯日K web.ifzq/ifzq/proxy.finance 均被 WAF 拦截（501 跳转页），不可用；
//  - 东财日K push2his 偶发可通、不稳定，作为次选；
//  - 新浪日K quotes.sina.cn 可用，作为主选；
//  - 腾讯快照 qt.gtimg.cn 可用（GBK，支持批量逗号分隔）；
//  - 东财 clist 清单在本环境 502/空；新浪 Market_Center hs_a 可用（含北交所，需过滤）；
//  - 新浪资金流个股/板块可用（需 UA + Referer）；同花顺反爬，不做核心依赖。

import { marketPrefix, secid, safeParseFloat } from "./util.js";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

async function fetchText(url, { gbk = false, timeoutMs = 15000, retry = 2, headers = {} } = {}) {
  let lastErr;
  for (let i = 0; i <= retry; i++) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetch(url, {
        signal: ctrl.signal,
        headers: { "User-Agent": UA, ...headers },
        cache: "no-store",
      });
      if (!r.ok) throw new Error("HTTP " + r.status);
      if (gbk) {
        const buf = await r.arrayBuffer();
        try { return new TextDecoder("gbk").decode(buf); }
        catch (e) { return new TextDecoder("utf-8").decode(buf); }
      }
      return await r.text();
    } catch (e) {
      lastErr = e;
      if (i < retry) await new Promise((res) => setTimeout(res, 400 * (i + 1)));
    } finally { clearTimeout(t); }
  }
  throw lastErr;
}

function parseJSONSafe(txt) {
  // 新浪个别接口返回裸 JSON；兼容可能的前缀括号
  const t = String(txt || "").trim();
  try { return JSON.parse(t); } catch (e) {
    const m = t.match(/\[[\s\S]*\]/) || t.match(/\{[\s\S]*\}/);
    if (m) return JSON.parse(m[0]);
    throw e;
  }
}

/* ---------- 日K ---------- */
// 归一化为 {d,o,c,h,l,v}
function normalizeRows(rows, source) {
  if (!rows || !rows.length) return [];
  const out = [];
  for (const r of rows) {
    if (Array.isArray(r)) {
      out.push({ d: r[0], o: +r[1], c: +r[2], h: +r[3], l: +r[4], v: +(r[5] || 0) });
    } else if (typeof r === "string") {
      const p = r.split(",");
      out.push({ d: p[0], o: +p[1], c: +p[2], h: +p[3], l: +p[4], v: +(p[5] || 0) });
    } else if (r.day || r.date) {
      out.push({ d: r.day || r.date, o: +r.open, c: +r.close, h: +r.high, l: +r.low, v: +(r.volume || 0) });
    }
  }
  return out;
}

async function klineFromSina(code, datalen = 800) {
  const pre = marketPrefix(code);
  const url = `https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData?symbol=${pre}${code}&scale=240&ma=no&datalen=${datalen}`;
  const txt = await fetchText(url, { retry: 1 });
  const rows = parseJSONSafe(txt);
  return normalizeRows(rows, "sina");
}

async function klineFromEm(code, datalen = 800) {
  const sid = secid(code);
  const url = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${sid}&fields1=f1,f2,f3&fields2=f51,f52,f53,f54,f55,f56&klt=101&fqt=1&beg=0&end=20500101&lmt=${datalen}`;
  const txt = await fetchText(url, { retry: 1 });
  const j = parseJSONSafe(txt);
  const rows = j && j.data && j.data.klines;
  return normalizeRows(rows || [], "eastmoney");
}

// 主选新浪，次选东财；返回 {rows, source}。opts.datalen 可指定拉取根数（回测用，默认 800）
export async function getKline(code, opts = {}) {
  const datalen = Math.max(30, Math.min(1500, parseInt(opts.datalen, 10) || 800));
  const errs = [];
  try { const rows = await klineFromSina(code, datalen); if (rows.length >= 30) return { rows, source: "sina" }; errs.push("sina 行数不足"); }
  catch (e) { errs.push("sina: " + e.message); }
  try { const rows = await klineFromEm(code, datalen); if (rows.length >= 30) return { rows, source: "eastmoney" }; errs.push("em 行数不足"); }
  catch (e) { errs.push("eastmoney: " + e.message); }
  throw new Error("日K获取失败：" + errs.join(" | "));
}

/* ---------- 快照（腾讯，GBK，支持批量） ---------- */
function parseQuoteLine(line) {
  const m = line.match(/="([^"]+)"/);
  if (!m) return null;
  const f = m[1].split("~");
  if (f.length < 40) return null;
  return {
    name: f[1], code: f[2],
    price: safeParseFloat(f[3]), prev: safeParseFloat(f[4]), open: safeParseFloat(f[5]),
    vol: safeParseFloat(f[6]),
    time: f[30],
    change: safeParseFloat(f[31]), chgPct: safeParseFloat(f[32]),
    high: safeParseFloat(f[33]), low: safeParseFloat(f[34]),
    amountWan: safeParseFloat(f[37]), turnover: safeParseFloat(f[38]), pe: safeParseFloat(f[39]),
    amplitude: safeParseFloat(f[43]), floatCap: safeParseFloat(f[44]), mcap: safeParseFloat(f[45]), pb: safeParseFloat(f[46]),
    limitUp: safeParseFloat(f[47]), limitDown: safeParseFloat(f[48]), volRatio: safeParseFloat(f[49]),
  };
}

export async function getQuote(code) {
  const pre = marketPrefix(code);
  const txt = await fetchText(`https://qt.gtimg.cn/q=${pre}${code}`, { gbk: true, retry: 2 });
  const q = parseQuoteLine(txt);
  if (!q) throw new Error("快照解析失败");
  return q;
}

// 批量：codes 数组，逗号分隔；返回 Map<code, quote>
export async function getQuotes(codes) {
  const out = new Map();
  const chunk = 30;
  for (let i = 0; i < codes.length; i += chunk) {
    const part = codes.slice(i, i + chunk);
    const qs = part.map((c) => marketPrefix(c) + c).join(",");
    try {
      const txt = await fetchText(`https://qt.gtimg.cn/q=${qs}`, { gbk: true, retry: 1 });
      for (const line of txt.split(/\n/)) {
        const q = parseQuoteLine(line);
        if (q && q.code) out.set(q.code, q);
      }
    } catch (e) { /* 批量失败逐只跳过，外层计数 */ }
  }
  return out;
}

/* ---------- 全 A 清单 ---------- */
async function sinaListPage(page, num = 80) {
  const url = `https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData?page=${page}&num=${num}&sort=symbol&asc=1&node=hs_a&symbol=&_s_r_a=init`;
  const txt = await fetchText(url, { retry: 1 });
  const arr = parseJSONSafe(txt) || [];
  return arr.map((x) => ({
    code: x.code, name: x.name, price: safeParseFloat(x.trade),
    chg: safeParseFloat(x.changepercent), symbol: x.symbol,
  }));
}

// 全 A 清单（新浪分页）。仅保留上交所/深交所主板：
//   沪市主板 600/601/603/605；深市主板 000/001/002/003（含原中小板）。
// 排除科创板 688/689、创业板 300/301、北交所（8/4/920）及指数/基金/债券。
// limit 限制只取前 N 只（提前翻页停止）。
function isMainBoard(symbol) {
  const m = /^(sh|sz)(\d{6})$/.exec(symbol || "");
  if (!m) return false;
  const code = m[2];
  if (m[1] === "sh") return /^60[0135]/.test(code);
  return /^00[0123]/.test(code);
}

export async function getStockList({ limit = 0 } = {}) {
  const all = [];
  let page = 1;
  const num = 80;
  for (;;) {
    const rows = await sinaListPage(page, num);
    if (!rows.length) break;
    for (const r of rows) {
      if (isMainBoard(r.symbol)) all.push(r);
    }
    if (limit > 0 && all.length >= limit) break;
    if (rows.length < num) break;
    page++;
    if (page > 120) break;
  }
  return limit > 0 ? all.slice(0, limit) : all;
}

/* ---------- 资金流 ---------- */
const FLOW_HEADERS = { Referer: "https://finance.sina.com.cn/" };

export async function getMoneyFlowStock({ limit = 20, asc = 0 } = {}) {
  const url = `https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/MoneyFlow.ssl_bkzj_ssggzj?page=1&num=${limit}&sort=netamount&asc=${asc}`;
  const txt = await fetchText(url, { headers: FLOW_HEADERS, retry: 2 });
  const arr = parseJSONSafe(txt) || [];
  return arr.map((x) => ({
    symbol: x.symbol, code: (x.symbol || "").replace(/^(sh|sz)/, ""), name: x.name,
    trade: safeParseFloat(x.trade), chgPct: safeParseFloat(x.changeratio),
    turnover: safeParseFloat(x.turnover), amount: safeParseFloat(x.amount),
    inAmount: safeParseFloat(x.inamount), outAmount: safeParseFloat(x.outamount),
    netAmount: safeParseFloat(x.netamount), ratio: safeParseFloat(x.ratioamount),
  }));
}

export async function getMoneyFlowSector({ limit = 20, fenlei = 0 } = {}) {
  const url = `https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/MoneyFlow.ssl_bkzj_bk?page=1&num=${limit}&sort=netamount&asc=0&fenlei=${fenlei}`;
  const txt = await fetchText(url, { headers: FLOW_HEADERS, retry: 2 });
  const arr = parseJSONSafe(txt) || [];
  return arr.map((x) => ({
    category: x.category, name: x.name, avgPrice: safeParseFloat(x.avg_price),
    chgPct: safeParseFloat(x.avg_changeratio), turnover: safeParseFloat(x.turnover),
    inAmount: safeParseFloat(x.inamount), outAmount: safeParseFloat(x.outamount),
    netAmount: safeParseFloat(x.netamount), ratio: safeParseFloat(x.ratioamount),
  }));
}

// 全 A 清单数量（新浪节点计数，含北交所；返回数字）
export async function getStockCount() {
  const txt = await fetchText("https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeStockCount?node=hs_a", { retry: 1 });
  const n = parseInt(String(txt).replace(/[^0-9]/g, ""), 10);
  return isNaN(n) ? null : n;
}

/* ---------- 大盘指数（腾讯快照 + 新浪指数日K） ---------- */
const INDEX_LIST = [
  { symbol: "sh000001", name: "上证指数" },
  { symbol: "sz399001", name: "深证成指" },
  { symbol: "sz399006", name: "创业板指" },
];

// 指数快照：直接传完整 symbol（sh000001 等），返回 [{symbol,name,price,prev,chgPct,high,low}]
export async function getIndexQuotes() {
  const qs = INDEX_LIST.map((x) => x.symbol).join(",");
  const txt = await fetchText(`https://qt.gtimg.cn/q=${qs}`, { gbk: true, retry: 2 });
  const out = [];
  for (const line of txt.split(/\n/)) {
    const q = parseQuoteLine(line);
    if (q && q.code) {
      const meta = INDEX_LIST.find((x) => x.symbol.slice(2) === q.code);
      out.push({ symbol: meta ? meta.symbol : q.code, name: q.name || (meta && meta.name) || q.code, price: q.price, prev: q.prev, chgPct: q.chgPct, high: q.high, low: q.low });
    }
  }
  return out;
}

// 指数日K：symbol 为完整代码如 sh000001；归一化 {d,o,c,h,l,v}
export async function getIndexKline(symbol, datalen = 120) {
  const url = `https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData?symbol=${symbol}&scale=240&ma=no&datalen=${datalen}`;
  const txt = await fetchText(url, { retry: 1 });
  const rows = parseJSONSafe(txt);
  return normalizeRows(rows, "sina");
}

/* ---------- 大盘闸门（缓存 10 分钟） ---------- */
// 判断上证指数趋势：收盘价 vs MA20、MA20 斜率（5 日）、近 5 日涨跌幅
// advice: strong=强势(价格>MA20 且 MA20 上行)、normal=正常(>MA20)、weak=弱势(跌破 MA20)
let marketGateCache = { ts: 0, data: null };
export async function getMarketGate() {
  const now = Date.now();
  if (marketGateCache.data && now - marketGateCache.ts < 10 * 60 * 1000) return marketGateCache.data;
  const k = await getIndexKline("sh000001", 60);
  if (!k.length) throw new Error("指数日K为空");
  const closes = k.map((x) => x.c);
  const n = closes.length;
  const last = k[n - 1].c;
  const ma20 = n >= 20 ? closes.slice(n - 20).reduce((a, b) => a + b, 0) / 20 : null;
  const ma20prev = n >= 25 ? closes.slice(n - 25, n - 5).reduce((a, b) => a + b, 0) / 20 : null;
  const aboveMa20 = ma20 != null ? last >= ma20 : null;
  const ma20Rising = ma20 != null && ma20prev != null ? ma20 > ma20prev : null;
  const d5 = n >= 6 ? (last / closes[n - 6] - 1) * 100 : null;
  let advice = "normal";
  if (aboveMa20 === false) advice = "weak";
  else if (aboveMa20 === true && ma20Rising === true && (d5 == null || d5 > -1)) advice = "strong";
  const data = {
    index: "上证指数", symbol: "sh000001", price: last, date: k[n - 1].d,
    ma20, aboveMa20, ma20Rising, change5d: d5, advice,
    adviceText: advice === "strong" ? "强势" : advice === "weak" ? "弱势·建议观望" : "正常",
    ts: now,
  };
  marketGateCache = { ts: now, data };
  return data;
}

// 分钟级 K 线（新浪，scale=5/15/30/60）。返回 {rows:[{d,o,c,h,l,v,amount}], scale}
export async function getMinuteKline(code, scale = 5, datalen = 96) {
  const pre = marketPrefix(code);
  const sc = [5, 15, 30, 60].includes(+scale) ? +scale : 5;
  const url = `https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData?symbol=${pre}${code}&scale=${sc}&ma=no&datalen=${Math.min(datalen, 640)}`;
  const txt = await fetchText(url, { retry: 1 });
  const rows = parseJSONSafe(txt) || [];
  const out = rows.map((r) => ({ d: r.day, o: +r.open, c: +r.close, h: +r.high, l: +r.low, v: +(r.volume || 0), amount: +(r.amount || 0) }));
  return { rows: out, scale: sc };
}

/* ---------- 资金面：东财龙虎榜 / 大宗交易 ---------- */
const DC_HEADERS = { Referer: "https://data.eastmoney.com/" };

function dcGet(reportName, columns, filter, sortCol, limit) {
  const url = "https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=" + reportName +
    "&columns=" + encodeURIComponent(columns) +
    (filter ? "&filter=" + encodeURIComponent(filter) : "") +
    "&pageNumber=1&pageSize=" + limit +
    "&sortColumns=" + sortCol + "&sortTypes=-1&source=WEB&client=WEB";
  return fetchText(url, { headers: DC_HEADERS, retry: 1 }).then((txt) => {
    const j = parseJSONSafe(txt);
    return (j && j.result && j.result.data) || [];
  });
}

// 龙虎榜（按上榜原因上榜个股，按龙虎榜净买额降序）。date 为 YYYY-MM-DD；无则当日。
export async function getBillboard({ date, limit = 10 } = {}) {
  const d = date || new Date().toISOString().slice(0, 10);
  const arr = await dcGet("RPT_DAILYBILLBOARD_DETAILSNEW",
    "SECURITY_CODE,SECURITY_NAME_ABBR,TRADE_DATE,EXPLANATION,BILLBOARD_NET_AMT",
    `(TRADE_DATE='${d}')`, "BILLBOARD_NET_AMT", limit);
  return arr.map((x) => ({
    code: x.SECURITY_CODE, name: x.SECURITY_NAME_ABBR,
    date: String(x.TRADE_DATE || "").slice(0, 10),
    reason: x.EXPLANATION, netAmt: safeParseFloat(x.BILLBOARD_NET_AMT),
  }));
}

// 大宗交易（近 days 天，按成交金额降序）
export async function getBlockTrades({ days = 5, limit = 10 } = {}) {
  const from = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
  const arr = await dcGet("RPT_BLOCKTRADE_STA", "ALL",
    `(TRADE_DATE>='${from}')`, "DEAL_AMT", limit);
  return arr.map((x) => ({
    code: x.SECURITY_CODE, name: x.SECURITY_NAME_ABBR,
    date: String(x.TRADE_DATE || "").slice(0, 10),
    dealAmt: safeParseFloat(x.DEAL_AMT), avgPrice: safeParseFloat(x.AVERAGE_PRICE),
    closePrice: safeParseFloat(x.CLOSE_PRICE), premiumRatio: safeParseFloat(x.PREMIUM_RATIO),
    turnover: safeParseFloat(x.TURNOVERRATE),
  }));
}

// 名称联想
export async function searchCode(name) {
  const url = "https://smartbox.gtimg.cn/s3/?t=all&q=" + encodeURIComponent(name);
  const txt = await fetchText(url, { gbk: true, retry: 1 });
  const mm = txt.match(/v_hint="([^"]+)"/);
  if (!mm) return [];
  const parts = mm[1].split("^").filter(Boolean);
  const out = [];
  for (const p of parts) {
    const f = p.split("~");
    if (f.length >= 3 && /^\d{6}$/.test(f[1])) out.push({ code: f[1], name: f[2], prefix: f[0] });
  }
  return out;
}
