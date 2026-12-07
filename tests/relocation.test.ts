import assert from "node:assert/strict";
import { test } from "node:test";
import { MINUTE } from "../src/kernel/validation.js";
import {
  day, nextDay, order, pairlessSeats, partnerRoom, reserve, sale, scheduled,
  show, showInput, station, gate,
} from "./fixture.js";

const lineOf = (plan: any, ref: string) => plan.lines.find((line: any) => line.ref === ref);

test("换厅全流程：预览分配优先安排已确认订单与未付预留，撞档可查明重办，确认后新厅核票、旧厅拒收、旧馆账目保留", async t => {
  const office = await station();
  t.after(office.close);
  await scheduled(office);
  await partnerRoom(office);
  await office.apply("/program/vouchers", "program", {
    id: "move-voucher", city: "haikou", amount: 500, start: day, end: nextDay, maxClaims: 5,
  });
  office.advance(sale);

  // 旧厅已确认订单：无障碍一对 + 普通连座；另有一笔带消费券承诺的未支付短时预留。
  await office.apply("/self/hold", "alice", reserve("alice-hold", "alice", ["B1", "B2"]));
  await office.apply("/self/order", "alice", order("alice-paid", "alice-hold", 7000));
  await office.apply("/self/hold", "bob", reserve("bob-hold", "bob", ["A1", "A2"]));
  await office.apply("/self/order", "bob", order("bob-paid", "bob-hold", 7000));
  await office.apply("/self/hold", "carol", reserve("carol-hold", "carol", ["A3"], { voucher: "move-voucher" }));
  office.advance(sale + 5 * MINUTE);

  // 节目组在公告前生成换厅预览。
  const preview = await office.apply("/program/relocations", "program", {
    id: "plan-1", session: "s1", target: "partner-room",
  });
  assert.equal(preview.status, "preview");
  assert.equal(preview.viable, true);
  assert.equal(preview.lines.length, 3);
  assert.deepEqual(lineOf(preview, "alice-paid").seats, ["D1", "D2"]);
  assert.equal(lineOf(preview, "alice-paid").status, "allocated");
  assert.deepEqual(lineOf(preview, "bob-paid").seats, ["D3", "D4"]);
  assert.deepEqual(lineOf(preview, "carol-hold").seats, ["D5"]);
  assert.equal(lineOf(preview, "carol-hold").status, "offered");
  assert.equal(lineOf(preview, "carol-hold").discount, 500);
  assert.equal(lineOf(preview, "carol-hold").payable, 3000);
  assert.equal(preview.summary.allocatedOrders, 2);
  assert.equal(preview.summary.offeredHolds, 1);
  const readBefore = await office.read("/program/relocation?id=plan-1", "program");
  assert.equal(readBefore.stale, false);

  // 预览期间新厅插进一场与本场放映+清场相撞的场次。
  await office.apply("/program/draft", "program", showInput("partner-clash", {
    screen: "partner-room", start: show + 40 * MINUTE,
  }));
  await office.apply("/program/publish", "program", { id: "partner-clash" });
  const staleRead = await office.read("/program/relocation?id=plan-1", "program");
  assert.equal(staleRead.stale, true);
  assert.ok(staleRead.changes.some((c: any) => c.code === "target_schedule_changed"));
  await office.reject("/program/relocation/confirm", "program", { id: "plan-1" }, "relocation_stale");

  // 查明原因后重新办理：撞档仍在时预览不可确认。
  const refreshed = await office.apply("/program/relocation/refresh", "program", { id: "plan-1" });
  assert.equal(refreshed.viable, false);
  assert.deepEqual(refreshed.conflicts.sessions, ["partner-clash"]);
  await office.apply("/program/cancel", "program", { id: "partner-clash", reason: "合作厅档期调整" });
  const refreshed2 = await office.apply("/program/relocation-refresh", "program", { id: "plan-1" });
  assert.equal(refreshed2.viable, true);

  // 正式确认换厅。
  const confirmed = await office.apply("/program/relocation/confirm", "program", { id: "plan-1" });
  assert.equal(confirmed.status, "confirmed");
  assert.equal(confirmed.plan.status, "confirmed");
  assert.deepEqual(confirmed.execution.appliedOrders.sort(), ["alice-paid", "bob-paid"]);
  assert.deepEqual(confirmed.execution.offeredHolds, ["carol-hold"]);
  assert.deepEqual(confirmed.execution.choiceOrders, []);
  assert.equal(confirmed.execution.showVersion, 3);
  const confirmedRead = await office.read("/program/relocation?id=plan-1", "program");
  assert.equal(confirmedRead.status, "confirmed");
  assert.equal(confirmedRead.stale, false);
  assert.equal(confirmedRead.lines.length, 3);

  // 公开日程与库存已指向新厅新厅图。
  const schedule = await office.read("/schedule?city=haikou");
  const moved = schedule.screenings.find((x: any) => x.id === "s1");
  assert.equal(moved.venue, "海口合作影院");
  assert.equal(moved.site, "partner-site");
  const inventory = await office.read("/inventory?session=s1");
  assert.equal(inventory.version, 3);
  assert.deepEqual(inventory.free.map((x: any) => x.id), ["D6", "E1", "E2", "E3", "E4", "E5", "E6"]);

  // 购票人看到未付预留实际会买到的新座与原价款，明确接受后再继续付款，优惠/单价承诺不变。
  const carolView = await office.read("/self/relocation", "carol");
  const carolItem = carolView.holds.find((x: any) => x.ref === "carol-hold");
  assert.deepEqual(carolItem.seats, ["D5"]);
  assert.equal(carolItem.unitPrice, 3500);
  assert.equal(carolItem.discount, 500);
  assert.equal(carolItem.payable, 3000);
  const accepted = await office.apply("/self/relocation/accept", "carol", { id: "carol-hold" });
  assert.equal(accepted.line.status, "accepted");
  const carolOrder = await office.apply("/self/order", "carol", order("carol-order", "carol-hold", 3000));
  assert.deepEqual(carolOrder.tickets.map((x: any) => x.seat), ["D5"]);
  assert.equal(carolOrder.order.discount, 500);

  const aliceView = await office.read("/self/relocation", "alice");
  assert.deepEqual(aliceView.items[0].seats, ["D1", "D2"]);
  assert.equal(aliceView.sessions[0].screen, "partner-room");

  // 普通购票不能挤占已为无障碍订单留出的配对席；新普通单可买其余位置。
  await office.apply("/program/customers", "program", { id: "erin", age: 22 });
  await office.reject("/self/hold", "erin", reserve("erin-blocked", "erin", ["D1"]), "missing", 404);
  await office.apply("/self/hold", "erin", reserve("erin-hold", "erin", ["E2", "E3"]));
  await office.apply("/self/order", "erin", order("erin-order", "erin-hold", 7000));
  const finalInventory = await office.read("/inventory?session=s1");
  assert.deepEqual(finalInventory.free.map((x: any) => x.id), ["D6", "E1", "E4", "E5", "E6"]);

  // 入场窗口：旧厅入口拒收已迁票，新厅按新厅实际座位核人数。
  office.advance(show - 30 * MINUTE);
  const oldGate = await office.request("/venue/scan", {
    actor: "north", key: "old-gate-1", data: gate("old-scan", "alice-paid~1", "north", "s1"),
  });
  assert.equal(oldGate.status, 409);
  assert.equal(oldGate.body.error, "wrong_entrance");
  const first = await office.apply("/venue/scan", "partner", gate("partner-scan-1", "alice-paid~1", "north", "s1"));
  assert.equal(first.scan.result, "accepted");
  assert.equal(first.ticket.seat, "D1");
  await office.apply("/venue/scan", "partner", gate("partner-scan-2", "alice-paid~2", "south", "s1"));
  const doors = await office.read("/venue/doors?session=s1", "partner");
  assert.equal(doors.sold, 7);
  assert.equal(doors.admitted, 2);
  const oldDoors = await office.request("/venue/doors?session=s1", { actor: "north" });
  assert.equal(oldDoors.status, 403);
  assert.equal(oldDoors.body.error, "forbidden");

  // 结算日：迁出前归旧馆的收款凭据与已确认清单原样保留；新馆记迁入后的收款。
  office.advance(nextDay);
  const northDay = await office.read("/finance/day?site=north-site&day=" + day, "finance");
  assert.deepEqual(northDay.rows.map((x: any) => x.order).sort(), ["alice-paid", "bob-paid"]);
  assert.ok(northDay.rows.every((x: any) => x.site === "north-site"));
  const northStatement = await office.apply("/finance/statement", "finance", {
    id: "north-settlement", site: "north-site", day,
  });
  assert.deepEqual(northStatement.entryNumbers, [1, 2]);
  assert.equal(northStatement.amount, 14000);
  await office.apply("/venue/acknowledge", "north", { id: "north-settlement" });
  const northDetail = await office.read("/finance/statement?id=north-settlement", "finance");
  assert.equal(northDetail.correct, true);
  assert.equal(northDetail.entries[0].order, "alice-paid");

  const partnerDay = await office.read("/finance/day?site=partner-site&day=" + day, "finance");
  assert.deepEqual(partnerDay.rows.map((x: any) => x.order).sort(), ["carol-order", "erin-order"]);
  const partnerStatement = await office.apply("/finance/statement", "finance", {
    id: "partner-settlement", site: "partner-site", day,
  });
  assert.equal(partnerStatement.amount, 10000);
  assert.equal(partnerStatement.sponsor, 500);
  await office.apply("/venue/acknowledge", "partner", { id: "partner-settlement" });

  const audit = await office.read("/finance/audit", "finance");
  assert.equal(audit.valid, true, JSON.stringify(audit.issues));
});

test("新厅缺少无障碍相邻组时，订单进入待选座：观众可改选剩余相邻座并在新厅入场，占用中的位置不可再选", async t => {
  const office = await station();
  t.after(office.close);
  await scheduled(office);
  await office.apply("/program/screens", "program", {
    id: "pairless-room", city: "haikou", site: "partner-site", title: "海口普通厅",
    kind: "indoor", standing: 0, turnover: 0, seats: pairlessSeats,
  });
  office.advance(sale);
  await office.apply("/self/hold", "alice", reserve("acc-hold", "alice", ["B1", "B2"]));
  await office.apply("/self/order", "alice", order("acc-order", "acc-hold", 7000));
  office.advance(sale + MINUTE);

  const preview = await office.apply("/program/relocation", "program", {
    id: "choice-plan", session: "s1", target: "pairless-room",
  });
  const line = lineOf(preview, "acc-order");
  assert.equal(line.status, "choice");
  assert.equal(line.options.length, 5);
  assert.deepEqual(line.options[0].seats, ["C1", "C2"]);

  const confirmed = await office.apply("/program/relocation/confirm", "program", { id: "choice-plan" });
  assert.deepEqual(confirmed.choiceOrders, ["acc-order"]);
  const view = await office.read("/self/relocation", "alice");
  assert.equal(view.items[0].status, "choice");

  // 另有观众先占住 C5/C6：观众改选这些位置必须被拒绝，再选其余相邻座成功。
  await office.apply("/program/customers", "program", { id: "erin", age: 22 });
  await office.apply("/self/hold", "erin", reserve("erin-c", "erin", ["C5", "C6"]));
  await office.reject("/self/relocation/choose", "alice",
    { id: "acc-order", seats: ["C5", "C6"] }, "seat_taken");

  const chosen = await office.apply("/self/relocation/choose", "alice", {
    id: "acc-order", seats: ["C3", "C4"],
  });
  assert.equal(chosen.line.status, "chosen");
  assert.deepEqual(chosen.tickets.map((x: any) => x.seat), ["C3", "C4"]);
  const after = await office.read("/self/relocation", "alice");
  assert.equal(after.items[0].status, "chosen");
  assert.deepEqual(after.items[0].seats, ["C3", "C4"]);

  // 未明确选座的安排不能入场；选座完成后新厅核票通过。
  office.advance(show - 30 * MINUTE);
  await office.apply("/venue/scan", "partner", gate("choice-scan-1", "acc-order~1", "north", "s1"));
  await office.apply("/venue/scan", "partner", gate("choice-scan-2", "acc-order~2", "south", "s1"));
  const doors = await office.read("/venue/doors?session=s1", "partner");
  assert.equal(doors.sold, 2);
  assert.equal(doors.admitted, 2);
  const audit = await office.read("/finance/audit", "finance");
  assert.equal(audit.valid, true, JSON.stringify(audit.issues));
});

test("完全无法组成合适位置时可按原支付（含消费券补贴）退款，旧馆清单与审计保持对平", async t => {
  const office = await station();
  t.after(office.close);
  await scheduled(office);
  await office.apply("/program/vouchers", "program", {
    id: "haikou-v", city: "haikou", amount: 1000, start: day, end: nextDay, maxClaims: 1,
  });
  await office.apply("/program/screens", "program", {
    id: "tiny-room", city: "haikou", site: "partner-site", title: "海口极小厅",
    kind: "indoor", standing: 0, turnover: 0,
    seats: [{ id: "T1", kind: "regular", row: "T", column: 1 }],
  });
  office.advance(sale);
  await office.apply("/self/hold", "bob", reserve("v-hold", "bob", ["B1", "B2"], { voucher: "haikou-v" }));
  await office.apply("/self/order", "bob", order("v-order", "v-hold", 6000));
  office.advance(sale + 2 * MINUTE);

  const preview = await office.apply("/program/relocations", "program", {
    id: "refund-plan", session: "s1", target: "tiny-room",
  });
  const line = lineOf(preview, "v-order");
  assert.equal(line.status, "choice");
  assert.deepEqual(line.options, []);
  assert.deepEqual(line.seats, []);
  await office.apply("/program/relocation/confirm", "program", { id: "refund-plan" });

  await office.reject("/self/relocation/refund", "carol", { id: "v-order", reason: "替朋友办理" }, "forbidden", 403);
  office.advance(sale + 3 * MINUTE);
  const refunded = await office.apply("/self/relocation/refund", "bob", {
    id: "v-order", reason: "新厅没有无障碍相邻位",
  });
  assert.equal(refunded.order.status, "refunded");
  const payment = refunded.amounts.find((x: any) => x.kind === "payment");
  const refund = refunded.amounts.find((x: any) => x.kind === "refund");
  assert.deepEqual([payment.amount, payment.sponsor], [6000, 1000]);
  assert.deepEqual([refund.amount, refund.sponsor], [-6000, -1000]);
  await office.reject("/self/relocation/choose", "bob", { id: "v-order", seats: ["T1"] }, "order_not_active");

  const audit = await office.read("/finance/audit", "finance");
  assert.equal(audit.valid, true, JSON.stringify(audit.issues));

  office.advance(nextDay);
  const northDay = await office.read("/finance/day?site=north-site&day=" + day, "finance");
  assert.equal(northDay.rows.length, 1);
  assert.equal(northDay.rows[0].order, "v-order");
  assert.equal(northDay.rows[0].amount, 6000);
  assert.equal(northDay.rows[0].sponsor, 1000);
  const statement = await office.apply("/finance/statement", "finance", {
    id: "north-v", site: "north-site", day,
  });
  assert.equal(statement.amount, 6000);
  assert.equal(statement.sponsor, 1000);
  await office.apply("/venue/acknowledge", "north", { id: "north-v" });
  const detail = await office.read("/finance/statement?id=north-v", "finance");
  assert.equal(detail.correct, true);
  const partnerDay = await office.read("/finance/day?site=partner-site&day=" + day, "finance");
  assert.equal(partnerDay.rows[0].kind, "refund");
  assert.equal(partnerDay.rows[0].amount, -6000);
});

test("换厅计划状态机、职责边界、别名路由与幂等回放", async t => {
  const office = await station();
  t.after(office.close);
  await scheduled(office);
  await partnerRoom(office);
  await office.apply("/program/screens", "program", {
    id: "partner-b", city: "haikou", site: "partner-site", title: "海口第二合作厅",
    kind: "indoor", standing: 0, turnover: 0,
    seats: [
      { id: "Q1", kind: "regular", row: "Q", column: 1 },
      { id: "Q2", kind: "regular", row: "Q", column: 2 },
    ],
  });

  assert.equal((await office.request("/program/relocation?id=p1")).status, 401);
  await office.reject("/program/relocations", "alice",
    { id: "x", session: "s1", target: "partner-room" }, "forbidden", 403);
  await office.reject("/program/relocations", "north",
    { id: "x", session: "s1", target: "partner-room" }, "forbidden", 403);
  await office.reject("/program/relocations", "program",
    { id: "cross", session: "s1", target: "south-room" }, "relocation_cross_city");
  await office.reject("/program/relocations", "program",
    { id: "miss", session: "nope", target: "partner-room" }, "missing", 404);

  const body = { id: "idem-plan", session: "s1", target: "partner-room" };
  const first = await office.post("/program/relocations", "program", body, "relocation-idem-key");
  assert.equal(first.status, 201);
  const replay = await office.post("/program/relocations", "program", body, "relocation-idem-key");
  assert.equal(replay.status, 200);
  assert.equal(replay.body.replay, true);
  assert.deepEqual(replay.body.data, first.body.data);
  const clashKey = await office.post("/program/relocations", "program",
    { ...body, target: "partner-b" }, "relocation-idem-key");
  assert.equal(clashKey.status, 409);
  assert.equal(clashKey.body.error, "key_reused");

  const p1 = await office.apply("/program/relocation", "program",
    { id: "p1", session: "s1", target: "partner-room" });
  assert.equal(p1.status, "preview");
  const p2 = await office.apply("/program/relocations", "program",
    { id: "p2", session: "s1", target: "partner-b" });
  assert.equal(p2.status, "preview");

  const confirmed = await office.apply("/program/relocation-confirm", "program", { id: "p1" });
  assert.equal(confirmed.status, "confirmed");
  const p2Read = await office.read("/program/relocation?id=p2", "program");
  assert.equal(p2Read.status, "abandoned");
  await office.reject("/program/relocations/confirm", "program", { id: "p2" }, "relocation_abandoned");
  await office.reject("/program/relocation/confirm", "program", { id: "p1" }, "relocation_confirmed");

  const aliceView = await office.read("/self/relocation", "alice");
  assert.deepEqual(aliceView.items, []);
  assert.equal(aliceView.plans.length, 0);
  const bobView = await office.read("/self/relocations", "bob");
  assert.equal(bobView.asOf > 0, true);
});

test("预览后新增已付款订单改变迁移清单与剩余座位，计划被标记过期，重新办理后才能确认", async t => {
  const office = await station();
  t.after(office.close);
  await scheduled(office);
  await partnerRoom(office);
  office.advance(sale);

  await office.apply("/self/hold", "alice", reserve("a-hold", "alice", ["A1"]));
  await office.apply("/self/order", "alice", order("ord-alice", "a-hold", 3500));
  const plan = await office.apply("/program/relocations", "program", {
    id: "replan-1", session: "s1", target: "partner-room",
  });
  assert.deepEqual(lineOf(plan, "ord-alice").seats, ["D3"]);

  // 预览期间又卖出一张旧厅票，迁移清单与新厅分配都发生变化。
  await office.apply("/self/hold", "bob", reserve("b-hold", "bob", ["A2"]));
  await office.apply("/self/order", "bob", order("ord-bob", "b-hold", 3500));
  const staleRead = await office.read("/program/relocation?id=replan-1", "program");
  assert.equal(staleRead.stale, true);
  assert.ok(staleRead.changes.some((c: any) => c.code === "migration_items_changed"));
  await office.reject("/program/relocation/confirm", "program", { id: "replan-1" }, "relocation_stale");

  const refreshed = await office.apply("/program/relocation/refresh", "program", { id: "replan-1" });
  assert.deepEqual(refreshed.lines.map((l: any) => [l.ref, l.seats]), [
    ["ord-alice", ["D3"]],
    ["ord-bob", ["D4"]],
  ]);
  const confirmed = await office.apply("/program/relocation/confirm", "program", { id: "replan-1" });
  assert.deepEqual(confirmed.execution.appliedOrders.sort(), ["ord-alice", "ord-bob"]);
  const inventory = await office.read("/inventory?session=s1");
  assert.deepEqual(inventory.free.map((x: any) => x.id),
    ["D1", "D2", "D5", "D6", "E1", "E2", "E3", "E4", "E5", "E6"]);
  const audit = await office.read("/finance/audit", "finance");
  assert.equal(audit.valid, true, JSON.stringify(audit.issues));
});
