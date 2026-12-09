# A 股量化信号后端（quant-backend）

服务端资金流抓取、每日自动选股、全市场扫描、异动监测，以及对外 JSON / CORS API。
与前端看板（`A股量化信号看板.html`）并行交付，**本轮不修改看板**；策略口径与看板九套规则保持一致。

> ⚠️ **免责声明**：本后端仅输出技术信号与事实播报，不自动下单，**不构成投资建议**。A 股 T+1、涨跌停与流动性可能导致无法按价成交，止损需纪律执行，盈亏自负。资金流与技术信号为短期滞后指标，不代表次日上涨，需结合板块、基本面、资金流人工确认。

---

## 1. 功能清单

- **九套策略服务端移植**：达瓦斯箱体、江恩回撤/时间窗、均线趋势、多因子打分、艾略特波浪(简化)、布林带、海龟交易系统、CAN SLIM(技术近似)、震荡箱体；输入归一化日 K，输出 signal（buy/sell/watch）、看多标签、综合分、关键位与综合交易计划（突破价/止损/目标/2% 风险反推手数）。
- **资金流抓取**：新浪个股资金流净流入 TOP N、板块资金流（行业/概念），快照落盘。
- **候选池**：内置 6 只 + 手动/导入（`data/pool/pool.json`）+ 资金龙头运行时并入；代码去重。
- **每日选股**：候选池扫描 → 按“买入共振数 → 综合分”降序取 TOP N → 原子写 `data/picks/YYYY-MM-DD.json`。
- **全市场扫描**：拉全 A 清单，并发 + 限速 + 单只超时/重试，失败跳过不拖垮整体，进度落盘；支持 `limit` 只扫前 N 只用于验证。
- **异动监测**：放量、急涨急跌、振幅、关键位突破/跌破、涨跌停近似、换手突变；30 分钟同股同类型去重；按日落盘并清理过期文件。
- **JSON + CORS API**：统一错误结构 `{ok:false,error:{code,message}}`，后台任务不阻塞 HTTP，未捕获异常兜底，优雅退出。
- **定时调度**：交易时段（先做周末过滤）收盘后按 `SCHEDULE_TIME` 自动跑选股流水线。

## 2. 目录结构

```
quant-backend/
├── package.json              # type=module；scripts: start / scan:pool / scan:market / fundflow / alerts / selftest
├── config.example.json       # 配置样例（复制为 config.json 后修改）
├── server.js                 # HTTP 服务入口：CORS、路由、错误兜底、调度/异动定时器
├── lib/
│   ├── util.js               # 指标工具（sma/std/rsi/hhv/llv/cross…）、代码/时间/交易时段
│   ├── strategies.js         # 九策略 + buildPlan + evaluateStrategies（纯 Node，无 DOM）
│   ├── sources.js            # 数据源：日K/快照/清单/资金流/联想，含降级链
│   ├── pool.js               # 候选池：内置/手动/龙头合并
│   ├── scanner.js            # 并发扫描器、限速器、任务注册表、选股口径、落盘
│   ├── scheduler.js           # 每日流水线与定时调度
│   ├── alerts.js              # 异动判定、去重、落盘、查询
│   └── store.js              # 路径、原子写、配置加载
├── scripts/
│   ├── fundflow.js           # 手动抓资金流并落盘
│   ├── scan-pool.js          # 候选池端到端扫描（可 --codes=…）
│   ├── scan-market.js         # 全市场扫描（--limit N）
│   ├── alert-watch.js        # 独立异动采样器（--once 单次）
│   └── selftest.js           # 离线一致性 + 目录/配置 + 异动结构自测
├── data/
│   ├── picks/                # 每日推荐 JSON（YYYY-MM-DD.json 及任务快照）
│   ├── fundflow/              # 资金流快照（stock / sector）
│   ├── pool/                 # 手动/导入候选池 pool.json
│   ├── alerts/               # 异动事件按日 JSON
│   └── jobs/                 # 扫描任务进度落盘
└── logs/                     # 服务日志
```

## 3. 运行环境与启动

- Node.js ≥ 18（实测 v22.23.4），**无第三方 npm 依赖**，仅使用内置模块。
- 首次使用：复制配置样例（已提供默认值，可直接启动）。

```bash
cd quant-backend
cp config.example.json config.json   # 可选：按需修改
node scripts/selftest.js             # 自测：离线一致性 / 目录 / 异动结构
npm start                            # 或 node server.js
```

进程信息：监听 `HOST:PORT`（默认 `0.0.0.0:8787`），PID 与日志见 `logs/server.log`。

### 命令脚本

| 命令 | 作用 |
|---|---|
| `npm start` | 启动 HTTP 服务（内含调度器与异动采样器） |
| `npm run fundflow` | 抓资金流并落盘 |
| `npm run scan:pool` | 候选池端到端扫描并写每日推荐 |
| `npm run scan:market -- --limit 50` | 全市场（限前 50 只）验证扫描 |
| `npm run alerts` | 独立异动采样器常驻；`node scripts/alert-watch.js --once` 单次 |
| `npm run selftest` | 离线对照与结构自测 |

## 4. 配置项（`config.example.json`）

| 字段 | 默认 | 说明 |
|---|---|---|
| `PORT` / `HOST` | 8787 / 0.0.0.0 | 监听端口与地址；环境变量 `PORT`/`HOST` 可覆盖 |
| `CONCURRENCY` | 6 | 扫描并发数 |
| `RATE_LIMIT_QPS` | 8 | 扫描启动间隔限速（次/秒） |
| `TIMEOUT_MS` | 15000 | 单只超时（毫秒） |
| `RETRY` | 2 | 单次 HTTP 重试次数（数据源内） |
| `KLINE_LEN` | 800 | 拉取日 K 根数（数据源侧） |
| `TOP_N_PICKS` | 10 | 每日推荐保留条数 |
| `FUND_LEADER_TOP_N` | 20 | 资金龙头并入候选池数量 |
| `SCHEDULE_TIME` | 15:45 | 定时选股时刻（HH:MM），周末跳过 |
| `RISK_PERCENT` | 2 | 单笔最大风险占本金比例（%），用于反推手数 |
| `PLAN_CASH` | 100000 | 计划本金（元），替代看板本地本金 |
| `TUSHARE_TOKEN` | 空 | 预留：Tushare 令牌（当前未接入核心链路） |
| `THS_TOKEN` | 空 | 预留：同花顺/iFinD 令牌（当前未接入核心链路） |
| `ALERT.*` | 见样例 | 异动采样节奏、去重窗口、保留天数与各阈值 |

### 异动默认阈值（`ALERT.thresholds`）

| 类型 | 字段 | 默认 | 口径 |
|---|---|---|---|
| 放量 | `volRatio` | 2.5 | 快照量比 ≥ 该值 |
| 放量(近似) | `amount5x` | 2.0 | 当日量 ≥ 近 5 日均量 × 倍数（日 K 仅量无额，按量能近似） |
| 急涨急跌 | `chg5minPct` / `chg15minPct` | 1.5 / 3.0 | 采样快照回溯 5/15 分钟涨跌幅（近似，非分时 K） |
| 振幅 | `amplitudePct` | 5.0 | 当日振幅 ≥ 该值（%） |
| 涨跌停 | `limitUpPct` / `limitDownPct` | 9.8 / -9.8 | 主板近似；ST 用 `±4.8`（按名称含 ST 识别） |
| 换手突变 | `turnover5x` | 2.0 | 当日量能 ≥ 近 5 日均量 × 倍数（换手近似口径） |
| 关键位 | `keyLevel` | true | 日内最高破 20 日高 / 最低破 20 日低 |

去重：同股同类型 `dedupMin`（默认 30 分钟）内只记一次；事件保留 `keepDays`（默认 30 天）。

## 5. API 清单

统一返回 `{ok:true, ...}`；错误 `{ok:false,error:{code,message}}`。CORS 已放行 `*`。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 健康检查：`{ok,ts,uptime,version,config}` |
| GET | `/api/picks/latest?date=` | 最新（或指定日）推荐；无结果返回 `items:[]` |
| GET | `/api/picks/history?limit=` | 历史快照摘要列表 |
| GET | `/api/fundflow?type=stock\|sector&limit=` | 资金流个股/板块；返回来源与降级错误 |
| POST | `/api/scan` | body `{scope:"pool"\|"market", codes:[], force:false, limit?:N}`；异步返回 `{ok,jobId}` |
| GET | `/api/scan/status?jobId=` | 任务进度 `total/done/current/success/failed/skipped`、状态、摘要、结果路径 |
| GET | `/api/stocks?q=` | 名称/代码联想（smartbox 或清单） |
| GET | `/api/kline?code=` | 日 K 代理（含数据源标识） |
| GET | `/api/quote?code=` | 快照代理 |
| GET | `/api/alerts?date=&code=&type=&limit=&since=<ts>` | 异动列表，倒序；`since` 增量拉取 |
| POST | `/api/alerts/scan` | body `{codes:[],force?:bool}` 手动触发一次候选池/指定代码异动扫描 |

### 推荐条目字段（与看板对齐）

`rank, code, name, price, prevClose, chg, lastDate, intraday, buyNames, buyKeys, score, buyN, sellN, sum, breakPrice, stopPrice, targetPrice, bull, shareText, shares, riskAmt, strategySignals`；文件级 `disclaimer` 免责字段。

## 6. 定时调度与进程守护

### 调度逻辑
- 仅周一至周五运行（**节假日未接交易日历**，需维护或后续接入公开交易日历）。
- 到 `SCHEDULE_TIME`：抓资金流 → 并入候选池 → 拉日 K 跑九策略 → 过滤排序 → 写 `data/picks/YYYY-MM-DD.json`。
- 服务内定时器每分钟检查一次；也可用 `scripts/scan-pool.js` 手动触发。

### systemd 示例（正式服务器）

```ini
# /etc/systemd/system/quant-backend.service
[Unit]
Description=Quant Backend
After=network.target

[Service]
WorkingDirectory=/opt/quant-backend
ExecStart=/usr/bin/node server.js
Restart=on-failure
RestartSec=5
Environment=PORT=8787 HOST=0.0.0.0
User=app

[Install]
WantedBy=multi-user.target
```

```bash
systemctl daemon-reload && systemctl enable --now quant-backend
journalctl -u quant-backend -f
```

### pm2 示例

```bash
npm i -g pm2
pm2 start server.js --name quant-backend
pm2 save && pm2 startup
```

## 7. 数据源、降级与合规说明

### 实测可达性（本环境 2026-12-09）

| 数据 | 源 | 状态 | 降级链 / 备注 |
|---|---|---|---|
| 日 K | 新浪 `quotes.sina.cn` | ✅ 可用（主选） | 次选东财 `push2his.eastmoney.com`（偶发可通、不稳定） |
| 日 K | 腾讯 `web.ifzq/ifzq/proxy.finance` | ❌ WAF 拦截（501 跳转页） | 已不依赖 |
| 快照 | 腾讯 `qt.gtimg.cn`（GBK，批量逗号分隔） | ✅ 可用 | 解析量比/振幅/换手/涨跌停近似位 |
| 全 A 清单 | 新浪 `Market_Center.getHQNodeData` | ✅ 可用 | 节点含北交所，代码内过滤仅留沪深；东财 `push2/clist` 在本环境 502/空，已降级到新浪 |
| 资金流 | 新浪个股/板块 `MoneyFlow.*` | ✅ 可用 | 需 `UA` + `Referer: https://finance.sina.com.cn/`；字段多为字符串，已 `parseFloat` |
| 同花顺资金流 | `data.10jqka.com.cn` / iFinD | ❌ 动态令牌反爬、付费且主力接口未开放 | 仅作可选尝试，**不做核心依赖**；`THS_TOKEN` 为预留位 |
| 名称联想 | 腾讯 `smartbox.gtimg.cn` | ✅ 可用 | — |

### 降级原则
- 任一数据源失败：单只跳过并计入 `failed/skipped`，日志/响应 `errors` 标明来源，**整体不崩**。
- 清单源失败时，候选池仍可使用内置 + 手动 + 已缓存龙头。
- 资金流快照按日落盘；接口响应带 `source` 与 `errors` 字段。

### 合规与限流
- 公开聚合源，仅做技术面与事实播报；高频只对“自选 + 内置 + 龙头 + 当前查看”，全市场降频批量快照。
- 内置限速（并发 + QPS 最小间隔）、单只超时与重试；请勿把并发/QPS 调到对数据源造成压力的水平。
- **默认无访问鉴权**：正式部署需自行加访问控制（反向代理鉴权 / Token / 内网隔离）。
- 文案不得解读为“建议买入 / 庄家进场 / 必涨”；异动 `note` 仅陈述事实与技术条件。

## 8. 迁移到正式服务器步骤

1. 复制 `quant-backend/` 目录到服务器，安装 Node ≥ 18（无需 `npm install`）。
2. `cp config.example.json config.json`，按需要改端口、并发、调度时刻、本金与风险比例。
3. 配置防火墙/安全组放行 `PORT`；前置反向代理（Caddy/Nginx）并加鉴权。
4. 用 `systemd` 或 `pm2` 守护；确认 `/api/health` 可访问。
5. 首次全市场扫描耗时较长，建议先用 `--limit 50` 验证，再放开；进度落盘 `data/jobs/`。
6. 如需 Tushare / 同花顺数据，在 `config.json` 填令牌并在 `lib/sources.js` 扩展对应适配器（当前链路未接入）。

## 9. 已知限制

- **临时沙箱重启后数据丢失**：`data/` 为本地磁盘，未接数据库；正式部署需持久化目录或迁移到数据库。
- **全市场首次扫描耗时**：约 5000 只，受并发/限速/数据源响应限制；当前只验证前 50 只。
- **资金流反爬与跨域**：浏览器端无 CORS，故资金流只在服务端；同花顺反爬不可用。
- **节假日未识别**：调度只过滤周末，法定节假日需维护交易日历或接入公开交易日历。
- **分钟级涨跌**：依赖服务端采样快照回溯，非交易所分时 K 线；样本不足时不触发。
- **成交额同期均值**：日 K 无成交额字段，放量/换手按量能近似，已在 note 注明。
- **默认无鉴权**：上线前必须自行加访问控制。
- **非投资建议**：所有信号仅技术参考，盈亏自负。
