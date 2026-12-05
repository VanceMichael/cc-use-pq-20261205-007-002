import assert from "node:assert/strict";
import { test } from "node:test";
import { MINUTE } from "../src/kernel/validation.js";
import { day, end, gate, nextDay, order, reserve, sale, scheduled, show, showInput, station } from "./fixture.js";

test("写入办理凭证、业务数据及审计版本原子提交，重启仍能回放",async t=>{
  const office=await station();
  t.after(office.close);
  await scheduled(office);
  office.advance(sale);
  const before=await office.read("/health");
  const attempts=await Promise.all([
    office.post("/self/hold","alice",reserve("one","alice",["A1"]),"repeatable"),
    office.post("/self/hold","alice",reserve("one","alice",["A1"]),"repeatable"),
  ]);
  assert.deepEqual(attempts.map(x=>x.status).sort(),[200,201]);
  const first=attempts.find(x=>x.status===201);
  const replay=attempts.find(x=>x.status===200);
  assert.deepEqual(first?.body.data,replay?.body.data);
  assert.equal(replay?.body.replay,true);
  const after=await office.read("/health");
  assert.equal(after.revision,before.revision+1);
  await office.reopen();
  const persisted=await office.post("/self/hold","alice",{
    seats:["A1"],quantity:1,id:"one",customer:"alice",session:"s1",
  },"repeatable");
  assert.equal(persisted.status,200);
  assert.deepEqual(persisted.body.data,first?.body.data);
  const different=await office.post("/self/hold","alice",reserve("one","alice",["A2"]),"repeatable");
  assert.equal(different.body.error,"key_reused");
  assert.deepEqual(await office.read("/health"),after);
  const history=await office.read("/program/history?subject=s1&limit=1","program");
  assert.equal(history.records[0].operation,"/program/draft");
  const second=await office.read("/program/history?subject=s1&limit=1&after="+history.next,"program");
  assert.equal(second.records[0].operation,"/program/publish");
  const third=await office.read("/program/history?subject=s1&limit=1&after="+second.next,"program");
  assert.equal(third.records[0].operation,"/self/hold");
  assert.equal(third.next,null);
});

test("并发抢同一位置时，一个请求失败且不会额外扣占；失败凭证可以重新办理",async t=>{
  const office=await station();
  t.after(office.close);
  await scheduled(office);
  office.advance(sale);
  const winner=await Promise.all([
    office.post("/self/hold","alice",reserve("a","alice",["A1"]),"retry"),
    office.post("/self/hold","bob",reserve("b","bob",["A1"]),"retry"),
  ]);
  assert.deepEqual(winner.map(x=>x.status).sort(),[201,404]);
  const loserAccount=winner[0].status===201 ? "bob" : "alice";
  const loserId=loserAccount==="bob" ? "b" : "a";
  const accepted=await office.apply("/self/hold",loserAccount,reserve(loserId,loserAccount,["A2"]),"retry");
  assert.equal(accepted.status,"held");
  assert.equal((await office.read("/inventory?session=s1")).free.length,3);
  assert.equal((await office.read("/finance/audit","finance")).valid,true);
});

test("结算按真实记账日，确认后补录现场来件不会改写已确认的清单",async t=>{
  const office=await station();
  t.after(office.close);
  await scheduled(office);
  await office.apply("/program/vouchers","program",{id:"credit",city:"haikou",amount:500,
    start:day,end:nextDay,maxClaims:1});
  office.advance(sale);
  await office.apply("/self/hold","alice",reserve("a","alice",["A1"],{voucher:"credit"}));
  await office.apply("/self/order","alice",order("paid","a",3000));
  office.advance(sale+MINUTE);
  await office.apply("/self/refund","alice",{id:"paid",reason:"档期撞场取消"});
  await office.apply("/self/hold","bob",reserve("b","bob",["A1"]));
  await office.apply("/self/order","bob",order("kept","b",3500));
  await office.reject("/finance/statement","finance",{id:"first",site:"north-site",day},"not_closed");
  office.advance(nextDay);
  const closed=await office.apply("/finance/statement","finance",{id:"first",site:"north-site",day});
  assert.deepEqual(closed.entryNumbers,[1,2,3]);
  assert.equal(closed.amount,3500);
  assert.equal(closed.sponsor,0);
  await office.reject("/venue/acknowledge","south",{id:"first"},"cannot_acknowledge");
  const signed=await office.apply("/venue/acknowledge","north",{id:"first"});
  assert.equal(signed.statement.acknowledgedAt,nextDay);
  const pending=await office.read("/finance/reconciliation?day="+day+"&site=north-site","finance");
  assert.equal(pending.reports[0].status,"pending");
  assert.equal(pending.reports[0].missing.length,3);
  const badLine={order:"paid",kind:"payment",reference:"local-1",cash:3500,subsidy:500};
  const cashRefund={order:"paid",kind:"refund",reference:"local-2",cash:3000,subsidy:500};
  await office.apply("/venue/counts","north",{id:"physical",day,source:"票台回执",lines:[badLine,cashRefund]});
  const review=await office.read("/finance/reconciliation?day="+day+"&site=north-site","finance");
  assert.equal(review.reports[0].status,"requires_review");
  assert.equal(review.reports[0].differences[0].expected.cash,3000);
  assert.equal(review.reports[0].missing[0].order,"kept");
  assert.equal(review.reports[0].matched.length,1);
  await office.reject("/venue/counts","north",{id:"fork",day,source:"过期来源",lines:[]},"count_outdated");
  await office.apply("/venue/counts","north",{id:"revision",day,source:"补录原回执",supersedes:"physical",
    lines:[{...badLine,cash:3000},cashRefund,{order:"kept",kind:"payment",reference:"local-3",cash:3500,subsidy:0}]});
  const matched=await office.read("/finance/reconciliation?day="+day+"&site=north-site","finance");
  assert.equal(matched.reports[0].status,"matched");
  assert.equal(matched.reports[0].matched.length,3);
  assert.deepEqual(await office.read("/finance/statement?id=first","finance"),signed);
  assert.equal((await office.read("/venue/counts?day="+day,"north")).length,2);
  const closeout=await office.read("/venue/closeout?day="+day,"north");
  assert.deepEqual(closeout.unsigned,[]);
  assert.equal(closeout.pendingCount,0);
  assert.equal(closeout.sessions[0].netCash,3500);
  assert.ok(closeout.sessions[0].items.includes("待结束场次"));
});

test("顾客行程把跨城临近的两场并列，已退款票不再参与行程预警",async t=>{
  const office=await station();
  t.after(office.close);
  await scheduled(office);
  await office.apply("/program/draft","program",showInput("outdoor",{
    screen:"south-room",audience:"outdoor",price:0,start:end+40*MINUTE,
  }));
  await office.apply("/program/publish","program",{id:"outdoor"});
  office.advance(sale);
  await office.apply("/self/hold","alice",reserve("a","alice",["A1"]));
  await office.apply("/self/order","alice",order("a-paid","a",3500));
  await office.apply("/self/hold","alice",reserve("b","alice",[],{session:"outdoor",quantity:1}));
  await office.apply("/self/order","alice",order("b-free","b",0));
  const travel=await office.read("/self/itinerary","alice");
  assert.equal(travel.planningWarnings[0].kind,"cross_city");
  assert.deepEqual(travel.planningWarnings[0].shows,["s1","outdoor"]);
  assert.equal(travel.visits[1].city,"sanya");
  assert.deepEqual((await office.read("/self/itinerary","bob")).visits,[]);
  await office.apply("/self/refund","alice",{id:"b-free",reason:"路上来不及"});
  const updated=await office.read("/self/itinerary","alice");
  assert.deepEqual(updated.planningWarnings,[]);
  assert.equal(updated.refunds[0].paid,0);
  assert.equal(updated.visits.length,1);
  office.advance(show-30*MINUTE);
  const scan=await office.apply("/venue/scan","north",gate("arrived","a-paid~1"));
  assert.equal(scan.scan.result,"accepted");
  assert.equal((await office.read("/self/itinerary","alice")).visits[0].tickets[0].status,"scanned");
});

test("拒绝未认证、错误职责、业务时间覆盖和损坏请求",async t=>{
  const office=await station();
  t.after(office.close);
  const before=await office.read("/health");
  assert.equal((await office.request("/finance/audit")).status,401);
  assert.equal((await office.request("/finance/audit",{actor:"alice"})).status,403);
  assert.equal((await office.request("/schedule",{method:"DELETE"})).status,405);
  assert.equal((await office.request("/program/films",{actor:"program",data:{id:"file"}})).status,422);
  const raw=await office.request("/program/films",{
    actor:"program",raw:"{",key:"json",headers:{"Content-Type":"application/json"},
  });
  assert.equal(raw.status,400);
  assert.equal(raw.body.error,"bad_json");
  const future=await office.post("/self/hold","alice",{id:"spoof",at:sale+1});
  assert.equal(future.status,422);
  assert.deepEqual(await office.read("/health"),before);
});

test("隔日退款形成次日反向金额，前一账期不出现退款或无关场馆",async t=>{
  const office=await station();
  t.after(office.close);
  await scheduled(office);
  await office.apply("/program/draft","program",showInput("tomorrow",{
    start:show+86400000,saleEnd:show+86400000-40*MINUTE,
  }));
  await office.apply("/program/publish","program",{id:"tomorrow"});
  office.advance(sale);
  await office.apply("/self/hold","alice",reserve("early","alice",["A1"],{session:"tomorrow"}));
  await office.apply("/self/order","alice",order("advance-pay","early",3500));
  office.advance(nextDay);
  const payment=await office.apply("/finance/statement","finance",{id:"advance-day",site:"north-site",day});
  assert.equal(payment.amount,3500);
  await office.apply("/self/refund","alice",{id:"advance-pay",reason:"次日出行临时取消"});
  const refunds=await office.read("/finance/day?site=north-site&day="+nextDay,"finance");
  assert.equal(refunds.rows.length,1);
  assert.equal(refunds.rows[0].kind,"refund");
  assert.equal(refunds.pending.amount,-3500);
  assert.equal((await office.read("/finance/day?site=south-site&day="+nextDay,"finance")).rows.length,0);
  assert.equal((await office.read("/finance/statement?id=advance-day","finance")).entries[0].kind,"payment");
  assert.equal((await office.read("/finance/audit","finance")).valid,true);
});
