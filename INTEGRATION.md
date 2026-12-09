# 看板对接说明（INTEGRATION）

本文件说明前端看板 `A股量化信号看板.html` 后续如何对接本后端。**本轮不修改 HTML**；以下为接入要点与字段映射。后端已开启 CORS（`Access-Control-Allow-Origin: *`），浏览器可直接跨域访问。

## 1. BaseURL 配置位

在看板前端代码中预留一个基础地址常量，便于切换本地/正式环境：

```js
// 建议放在看板配置区（与 CONFIG 同级）
const BACKEND_BASE = "http://127.0.0.1:8787";   // 本地验证；正式环境改为服务器域名/IP
```

- 所有接口前缀拼接 `BACKEND_BASE + "/api/..."`。
- 若部署在不同端口/域名，由反向代理统一路径（如 `/api` 转发到后端 8787）。
- 后端不可用时（网络错误 / 非 200 / 超时），前端应**回退到原有本地扫描逻辑**，不阻断看板原有功能。

## 2. 每日推荐：`GET /api/picks/latest`

### 请求

```
GET {BACKEND_BASE}/api/picks/latest
GET {BACKEND_BASE}/api/picks/latest?date=2026-12-09
```

### 响应结构

```json
{
  "ok": true,
  "date": "2026-12-09",
  "scanTs": "2026-12-09 14:38",
  "stats": { "total": 26, "success": 9, "failed": 0, "skipped": 17, "hits": 9 },
  "items": [ { ...推荐条目... } ],
  "disclaimer": ["仅技术信号…", "A 股 T+1…", "资金流/技术信号为短期滞后指标…"]
}
```

无结果时 `items: []`，`ok` 仍为 `true`，前端按“今日无满足口径候选，观望为主”渲染。

### 条目字段映射（看板“每日推荐”卡片）

| 后端字段 | 看板卡片位置 | 说明 |
|---|---|---|
| `rank` | 排名角标 | 已按买入共振数 → 综合分排序 |
| `name` / `code` | 名称 / 代码 | — |
| `price` | 现价 | 快照价，无快照时为最近收盘 |
| `chg` | 涨跌幅（%） | 可为 `null`，前端按 `--` 渲染 |
| `lastDate` | 数据日期 | 日 K 最后一根日期 |
| `intraday` | 盘中/收盘定稿标记 | `true` 显示“盘中实时信号 · 收盘后定稿” |
| `buyNames` | 看多策略标签（chip） | 如 `["均线趋势","多因子打分"]`；空数组显示“无买入信号” |
| `score` | 综合分 `/100` | 因子分，缺省口径 50 |
| `buyN` / `sellN` | 买入 N / 卖出 N | 共振计数 |
| `breakPrice` | 突破买入区 | 可为 `null`（计划不足） |
| `stopPrice` | 止损位 | 可为 `null` |
| `targetPrice` | 参考目标 | 可为 `null` |
| `bull` | 规则倾向分（0-100） | 非上涨概率，文案需注明 |
| `shareText` | 风控参考文案 | 已含“按单笔最大亏损 2% 反推，非仓位建议” |
| `shares` / `riskAmt` | 参考股数 / 风险金额 | 供前端展示或二次计算 |
| `strategySignals` | 九策略明细 | `{key,name,signal,title}`，供“分析”页展开 |

### 历史快照

`GET /api/picks/history?limit=10` 返回 `{history:[{date,scanTs,stats,count}]}`，可用于切换历史版本。

### 回退要点

- `fetch` 失败、超时或 `ok:false`：隐藏后端推荐区块或提示“后端未连接”，并调用看板原有的本地候选池扫描（`scanPick` / `evaluateStock` 本地链路）。
- 后端条目字段缺失时，前端用本地计算结果兜底；不要因单个字段 `null` 抛错。

## 3. 手动触发扫描与进度轮询：`POST /api/scan`

### 触发

```
POST {BACKEND_BASE}/api/scan
Content-Type: application/json

// 候选池（内置 + 手动 + 龙头）
{ "scope": "pool", "codes": [] }

// 全市场（limit 限制只扫前 N 只，验证用）
{ "scope": "market", "limit": 50 }
```

响应：`{ "ok": true, "jobId": "48aca6164b3d", "status": "running", "total": 50 }`。

### 轮询进度

```
GET {BACKEND_BASE}/api/scan/status?jobId=48aca6164b3d
```

响应关键字段：

```json
{
  "status": "running | done | error",
  "total": 50, "done": 25, "current": "600038",
  "success": 4, "failed": 0, "skipped": 21,
  "summary": { "total": 50, "success": 5, "failed": 0, "skipped": 45, "hits": 5 },
  "resultPath": "…/data/picks/2026-12-09-xxxx.json",
  "errors": ["600037: 无买入信号", "..."]
}
```

接入建议：
- 前端按 1.5–3 秒轮询一次；`status` 为 `done` 后重新拉 `/api/picks/latest` 渲染。
- 进度条用 `done/total`；失败/跳过计入 `failed/skipped`，不阻断展示。
- 全市场扫描耗时长，前端需可中断提示；后端任务在服务端后台运行，不阻塞 HTTP。

## 4. 资金流与候选池同步

### 资金流

```
GET {BACKEND_BASE}/api/fundflow?type=stock&limit=20
GET {BACKEND_BASE}/api/fundflow?type=sector&limit=20
```

响应 `items`：
- 个股：`code,name,trade,chgPct,turnover,amount,inAmount,outAmount,netAmount,ratio`（`netAmount` 单位元）。
- 板块：`name,avgPrice,chgPct,turnover,inAmount,outAmount,netAmount,ratio`。
- 带 `source:"sina"` 与 `errors`（降级说明）。

### 候选池同步说明（重要）

- 看板浏览器 `localStorage` 里的自选股（`aq_watch_v1`）、导入池（`aq_pick_pool_v1`）**本轮无法自动读取**（服务端无法访问浏览器存储）。
- 后端候选池 = 内置 6 只 + `data/pool/pool.json`（手动/导入）+ 资金龙头。
- 后续可选接入方式：
  1. 前端把自选/导入代码通过 `POST /api/scan` 的 `codes` 字段带入扫描；或
  2. 后端补充 `/api/pool` 读写接口（GET 读取、POST 追加/删除），前端启动时把 `localStorage` 自选同步到服务端；当前版本未提供该接口。
- 资金龙头由后端每个交易日自动并入候选池；前端展示“资金流入榜”可直接用 `/api/fundflow`。

## 5. 异动监测接入（后续“异动”视图或并入“自选/预警”页）

### 拉取事件

```
// 当日全部（倒序，最多 50）
GET {BACKEND_BASE}/api/alerts?limit=50

// 增量轮询（前端记录上次最大 ts，传入 since）
GET {BACKEND_BASE}/api/alerts?since=1796798425000

// 过滤
GET {BACKEND_BASE}/api/alerts?code=003010&type=振幅异动
```

事件字段：

| 字段 | 含义 |
|---|---|
| `ts` | 事件时间戳（毫秒） |
| `code` / `name` | 代码 / 名称 |
| `type` | 中文类型：放量异动 / 急涨 / 急跌 / 振幅异动 / 关键位突破 / 关键位跌破 / 触及涨停 / 触及跌停 / 换手突变 |
| `level` | 高 / 中 / 低 |
| `value` | 触发值（如“振幅 8.50%”） |
| `price` | 当时价 |
| `note` | 一句话事实说明（不含买卖建议） |

### 着色与展示建议

- 急涨 → 红；急跌 → 绿；放量异动 → 橙；关键位跌破 / 跌停 → 灰；关键位突破 / 涨停 → 红。
- 每条展示：`时间 代码 名称 类型 触发值 当时价`。
- 仅保留当日事件，前端最多渲染 50 条；按 `ts` 倒序。

### 手动触发（验证用）

```
POST {BACKEND_BASE}/api/alerts/scan
{ "codes": ["003010","603466"], "force": false }
```

`force:true` 跳过 30 分钟去重（手动验证用）；正常轮询不要带 `force`。

### 后端不可用回退

- 接口失败时：隐藏“异动”区块并提示“后端未连接”，**不影响看板原有本地预警/自选功能**。
- 异动为事实播报与技术条件提示，前端文案不得改写为“建议买入 / 庄家进场 / 必涨”。

## 6. 对齐的免责口径（前后端一致）

- 仅技术信号，不自动下单，不构成投资建议。
- A 股 T+1、涨跌停与流动性可能无法按价成交，止损需纪律执行，盈亏自负。
- 资金流 / 技术信号为短期滞后指标，不代表次日上涨，需结合板块、基本面、资金流人工确认。
- “规则偏多/偏空百分比”是九策略与因子分合成的规则倾向分，**不是真实上涨概率**，不预测涨跌。

## 7. 接口速查

| 用途 | 方法 | 路径 |
|---|---|---|
| 健康检查 | GET | `/api/health` |
| 最新推荐 | GET | `/api/picks/latest` |
| 历史推荐 | GET | `/api/picks/history` |
| 资金流 | GET | `/api/fundflow?type=stock\|sector` |
| 触发扫描 | POST | `/api/scan` |
| 扫描进度 | GET | `/api/scan/status?jobId=` |
| 代码联想 | GET | `/api/stocks?q=` |
| 日 K / 快照 | GET | `/api/kline?code=` · `/api/quote?code=` |
| 异动列表 | GET | `/api/alerts?since=&code=&type=&limit=` |
| 触发异动扫描 | POST | `/api/alerts/scan` |
