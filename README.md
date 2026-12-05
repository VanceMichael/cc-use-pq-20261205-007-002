# 海岛电影展放映事务台

使用 Node.js 22.16+（22.x）、TypeScript 和 SQLite 的本地 HTTP 服务。片目、场馆、售票、核验及对账数据均为业务样例。本服务登记票款凭据、文件摘要和现场操作结果，支付机构、媒体文件传输和播放设备由实际合作方提供。

## 运行

新机器准备依赖时执行 `npm ci`。已经预装依赖的运行环境直接执行 `npm run build`，再用 `npm start` 启动。默认地址为 `127.0.0.1:4173`，默认使用当前目录的 `festival.sqlite`。可设置 `HOST`、`PORT` 和 `FESTIVAL_DB`。`GET /health` 返回当前数据库版本计数，`npm test` 用独立临时目录验证 HTTP 行为，`npm run acceptance` 走完整流程。

私有接口使用 `FESTIVAL_CREDENTIALS` 指向仓库外的 JSON 文件。文件是由 `id`、`role`、`token` 对象构成的数组。角色为 `program`、`venue`、`customer` 或 `finance`，场馆人员和观众的 ID 要分别对应场馆 ID 和观众 ID，token 由运维生成，长度至少 24。测试使用独立的测试凭据。未指定凭据文件时可以从本机浏览公开日程和健康状态，所有私人操作仍须认证。

请求体采用 JSON。私有接口通过 `Authorization: Bearer <token>` 认证；每个 POST 还需要 `Idempotency-Key`。同一人员在同一接口使用相同幂等键和请求体时返回原回执及 `replay: true`；改动请求体会返回冲突。办业务的时点由服务端写入，未来的排期、授权与销售区间用 Unix 毫秒，售票和核票窗口含起点、不含终点。结算日按北京时间，金额用人民币分。

## 入口

| 协作方 | GET | POST |
| --- | --- | --- |
| 公开 | `/health`、`/schedule?from&until&city`、`/inventory?session` | |
| 排片 | `/program/planning?from&until&city`、`/program/rights?film`、`/program/history?subject&after&limit` | `/program/films`、`/program/grants`、`/program/revoke`、`/program/screens`、`/program/blackouts`、`/program/draft`、`/program/publish`、`/program/cancel` |
| 观众登记 | | `/program/customers`、`/program/passes`、`/program/suspend-pass`、`/program/vouchers` |
| 拷贝和值班场馆 | `/venue/materials`、`/venue/readiness?from&until`、`/venue/briefing?from&until` | `/program/copies`（排片）、`/venue/inspect`、`/venue/send`、`/venue/receive`、`/venue/assign`、`/venue/cue`、`/venue/return` |
| 观众 | `/self/order?id`、`/self/queue`、`/self/itinerary?from&until` | `/self/hold`、`/self/release`、`/self/order`、`/self/refund`、`/self/wait`、`/self/withdraw` |
| 现场 | `/venue/doors?session`、`/venue/closeout?day` | `/venue/scan`、`/venue/offer`、`/venue/expire`、`/venue/finish` |
| 财务 | `/finance/day?site&day`、`/finance/statement?id`、`/finance/reconciliation?site&day`、`/finance/audit` | `/finance/statement`、`/venue/acknowledge`（清单场馆）、`/venue/counts`（现场回执） |

`src/program` 处理放映权、排期、交接和准备情况，`src/booking` 处理座位、通证、购票和候补，`src/doors` 独立记录入场，`src/accounts` 写入收退款和对账明细。办理写入会在一个 SQLite 事务内同时登记状态、幂等回执和活动记录。无障碍位可以单独使用，陪同位需要与配对无障碍位一同预留。露天场按站席处理并且免费。账目保留现金和消费券补贴两项，已出清单的明细不随现场对账版本改变。

用于接入和测试的实际请求字段见 `tests/fixture.ts` 和各业务测试。对账登记保留每次现场导出物的编号、版本和回执行，票务账目仍来自服务首次确认的收退款。
