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
| 排片 | `/program/planning?from&until&city`、`/program/rights?film`、`/program/history?subject&after&limit`、`/program/relocation?id` | `/program/films`、`/program/grants`、`/program/revoke`、`/program/screens`、`/program/blackouts`、`/program/draft`、`/program/publish`、`/program/cancel`、`/program/relocations`、`/program/relocation/refresh`、`/program/relocation/confirm` |
| 观众登记 | | `/program/customers`、`/program/passes`、`/program/suspend-pass`、`/program/vouchers` |
| 拷贝和值班场馆 | `/venue/materials`、`/venue/readiness?from&until`、`/venue/briefing?from&until` | `/program/copies`（排片）、`/venue/inspect`、`/venue/send`、`/venue/receive`、`/venue/assign`、`/venue/cue`、`/venue/return` |
| 观众 | `/self/order?id`、`/self/queue`、`/self/itinerary?from&until`、`/self/relocation` | `/self/hold`、`/self/release`、`/self/order`、`/self/refund`、`/self/wait`、`/self/withdraw`、`/self/relocation/accept`、`/self/relocation/choose`、`/self/relocation/refund` |
| 现场 | `/venue/doors?session`、`/venue/closeout?day` | `/venue/scan`、`/venue/offer`、`/venue/expire`、`/venue/finish` |
| 财务 | `/finance/day?site&day`、`/finance/statement?id`、`/finance/reconciliation?site&day`、`/finance/audit` | `/finance/statement`、`/venue/acknowledge`（清单场馆）、`/venue/counts`（现场回执） |

`src/program` 处理放映权、排期、交接和准备情况，`src/booking` 处理座位、通证、购票和候补，`src/doors` 独立记录入场，`src/accounts` 写入收退款和对账明细。办理写入会在一个 SQLite 事务内同时登记状态、幂等回执和活动记录。无障碍位可以单独使用，陪同位需要与配对无障碍位一同预留。露天场按站席处理并且免费。账目保留现金和消费券补贴两项，已出清单的明细不随现场对账版本改变。

用于接入和测试的实际请求字段见 `tests/fixture.ts` 和各业务测试。对账登记保留每次现场导出物的编号、版本和回执行，票务账目仍来自服务首次确认的收退款。

## 同城换厅（影厅临时停用迁移）

同一已售票场次可由节目组把放映点从旧厅迁到同城另一家合作影院，场次编号、票号、订单与付款凭据保持不变，只改挂新厅厅图并抬升场次版本。流程全部走幂等写入与活动记录：

1. `POST /program/relocations`（`{id,session,target}`）生成**预览计划**：服务端按“已确认订单优先、未付款短时预留在后”的顺序，把旧座按座位角色（无障碍位/陪同位/普通连座）重排到新厅；返回每行的 `status`（`allocated`、`choice`、`offered`、`dropped`）、新厅座位 `seats`、可选项 `options`、原单价/优惠/应付 `unitPrice/discount/payable`，以及撞档、停用、授权、开映、入场五项 `checks` 和 `conflicts`。换厅仅限同城同类型编号选座厅；与新厅已有公布/结束场次的放映加周转清场时段或停用重叠时，`schedule_conflict` 不通过。
2. `GET /program/relocation?id=` 用当前状态复算预览并返回 `stale` 与 `changes`（`target_schedule_changed`、`migration_items_changed`、`allocation_changed` 等，附增删明细）。预览期间新厅档期或剩余座位变化后，`POST /program/relocation/refresh`（`{id}`）重新办理并递增计划版本；直接 `POST /program/relocation/confirm` 遇到指纹不一致会以 `relocation_stale` 拒绝并给出原因。
3. `POST /program/relocation/confirm`（`{id}`）在同一事务内正式确认：场次改挂新厅、版本加一；已确认订单的票座改写为新厅分配（无障碍与陪同始终同排相邻成组），无法整体安排的订单进入 `choice` 并携带剩余合适位置选项；未付款预留改写为新厅实际座位但保留原 `unitPrice`、`discount` 与有效期承诺，并把 `showingRevision` 对齐到新场次版本；无法安排的预留释放。同场次其他预览计划自动作废；旧拷贝分配强制释放，拷贝可经既有 `send/receive/inspect/assign/cue` 流程转到新馆重新验收。
4. 观众用 `GET /self/relocation` 查看本人迁移订单与预留的实际新座；未付款预留可先 `POST /self/relocation/accept`（`{id:预留号}`）确认看到的座位，再用原 `/self/order` 按原账单付款，价款与消费券/通证承诺不变。待选座订单由 `POST /self/relocation/choose`（`{id:订单号,seats}`）在实时库存与配对规则校验后明确选座；也可 `POST /self/relocation/refund`（`{id:订单号,reason}`）按订单原 `paid` 与 `discount` 全额退款（含补贴冲退），不受普通退款的开映前时限限制，但已有入场票的订单不能退。
5. 确认后公开日程与 `/inventory` 立即指向新厅；`/venue/scan` 只接受新厅场馆与新厅厅图内、且已完成选座的票——旧馆人员扫描会因场馆不符得到 `wrong_entrance`，旧馆 `/venue/doors` 跨馆查询返回 403；新馆用既有 `/venue/scan`、`/venue/doors` 按新厅实际入口核人数。收退款明细仍按写入时归属场馆记账：迁出前旧馆的付款凭据留在旧馆 `/finance/day`、清单与对账中，已确认清单不会被搬走；迁移后的退款/新收款归属当前场馆。`/finance/audit` 的座位与财务归属校验已按换厅链条识别旧厅座位和历史场馆。

为兼容不同接入命名，同一组能力同时暴露 `/program/relocation(s)`、`/program/relocate`、`/program/move(s)` 与 `/self/relocation(s)`、`/self/move` 等别名路径，响应体同时在顶层和 `plan`/`relocation` 字段返回计划。
