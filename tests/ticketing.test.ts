import assert from "node:assert/strict";
import { test } from "node:test";
import { MINUTE } from "../src/kernel/validation.js";
import { catalogue, day, end, gate, lastSale, nextDay, order, reserve, sale, scheduled, show, showInput, station } from "./fixture.js";

test("一组相邻无障碍位和陪同位需一起保留，过期后才重新开放",async t=>{
  const office=await station();
  t.after(office.close);
  await scheduled(office);
  const pre=await office.read("/inventory?session=s1");
  assert.deepEqual(pre.free,[]);
  assert.equal(pre.open,false);
  await office.reject("/self/hold","alice",reserve("early","alice",["A1"]),"sales_closed");
  office.advance(sale);
  await office.reject("/self/hold","alice",reserve("orphan","alice",["B2"]),"orphan_companion");
  const held=await office.apply("/self/hold","alice",reserve("pair","alice",["B1","B2"]));
  assert.deepEqual(held.seats,["B1","B2"]);
  const inventory=await office.read("/inventory?session=s1");
  assert.deepEqual(inventory.free.map((x:{id:string})=>x.id),["A1","A2","A3"]);
  await office.reject("/self/hold","bob",reserve("occupied","bob",["B1"]),"missing",404);
  office.advance(sale+8*MINUTE);
  await office.reject("/self/order","alice",order("old","pair",7000),"hold_expired");
  const cleanup=await office.apply("/venue/expire","north",{session:"s1"});
  assert.deepEqual(cleanup.expired,["pair"]);
  const other=await office.apply("/self/hold","bob",reserve("new","bob",["B1"]));
  assert.deepEqual(other.seats,["B1"]);
  const fixed=await office.read("/inventory?session=s1");
  assert.ok(fixed.free.some((x:{id:string})=>x.id==="B2"));
  await office.reject("/self/hold","carol",reserve("pair-gone","carol",["B1","B2"]),"missing",404);
});

test("唯一城市消费券同一时刻只为一个预留承诺，退款恢复可用量",async t=>{
  const office=await station();
  t.after(office.close);
  await scheduled(office);
  await office.apply("/program/vouchers","program",{id:"haikou-voucher",city:"haikou",amount:900,
    start:sale,end:lastSale,maxClaims:1});
  office.advance(sale);
  const held=await office.apply("/self/hold","alice",reserve("a-hold","alice",["A1"],{voucher:"haikou-voucher"}));
  assert.equal(held.discount,900);
  await office.reject("/self/hold","bob",reserve("b-hold","bob",["A2"],{voucher:"haikou-voucher"}),"voucher_quota");
  await office.reject("/self/order","alice",order("wrong-price","a-hold",3500),"price_changed");
  assert.equal((await office.read("/inventory?session=s1")).free.length,4);
  const purchase=await office.apply("/self/order","alice",order("first","a-hold",2600));
  assert.equal(purchase.order.discount,900);
  assert.equal(purchase.tickets[0].id,"first~1");
  await office.reject("/self/refund","bob",{id:"first",reason:"我不是订单人"},"forbidden",403);
  office.advance(sale+MINUTE);
  const refunded=await office.apply("/self/refund","alice",{id:"first",reason:"改看另一部"});
  assert.equal(refunded.status,"refunded");
  const summary=await office.read("/self/order?id=first","alice");
  assert.equal(summary.tickets[0].status,"void");
  assert.deepEqual(summary.amounts.map((x:{amount:number;sponsor:number})=>[x.amount,x.sponsor]),[[2600,900],[-2600,-900]]);
  const next=await office.apply("/self/hold","bob",reserve("b-hold","bob",["A1"],{voucher:"haikou-voucher"}));
  assert.equal(next.discount,900);
  assert.equal((await office.read("/finance/audit","finance")).valid,true);
});

test("候补按时间发出，前一组匹配不上时旁路但保留其等待状态",async t=>{
  const office=await station();
  t.after(office.close);
  await scheduled(office);
  office.advance(sale);
  const crowd=await office.apply("/self/hold","alice",reserve("crowd","alice",["A2","B1","B2"]));
  assert.equal(crowd.quantity,3);
  await office.apply("/self/wait","bob",{id:"wait-pair",session:"s1",quantity:2,preference:"accessible"});
  office.advance(sale+MINUTE);
  await office.apply("/self/wait","carol",{id:"wait-one",session:"s1",quantity:1,preference:"regular"});
  const offered=await office.apply("/venue/offer","north",{session:"s1",limit:1});
  assert.equal(offered.offers[0].item.id,"wait-one");
  assert.equal(offered.offers[0].hold.expires,sale+6*MINUTE);
  assert.equal(offered.deferred[0].id,"wait-pair");
  const own=await office.read("/self/queue","bob");
  assert.equal(own[0].status,"waiting");
  await office.reject("/venue/offer","south",{session:"s1",limit:1},"forbidden",403);
  await office.apply("/self/order","carol",order("last","queue-1-2",3500));
  assert.equal((await office.read("/self/queue","carol"))[0].status,"booked");
  await office.apply("/self/release","alice",{id:"crowd"});
  const ordered=await office.apply("/venue/offer","north",{session:"s1",limit:1});
  assert.equal(ordered.offers[0].item.id,"wait-pair");
  assert.deepEqual(ordered.offers[0].hold.seats,["B1","B2"]);
  office.advance(sale+6*MINUTE);
  assert.equal((await office.read("/self/queue","bob"))[0].status,"expired");
  const expired=await office.apply("/venue/expire","north",{session:"s1"});
  assert.deepEqual(expired.expiredQueue,["wait-pair"]);
});

test("行业通证按场次冻结额度，暂停后不再兑现尚未付款的预留",async t=>{
  const office=await station();
  t.after(office.close);
  await catalogue(office);
  await office.apply("/program/draft","program",showInput("s1",{audience:"industry"}));
  await office.apply("/program/draft","program",showInput("s2",{audience:"industry",start:end+20*MINUTE}));
  await office.apply("/program/publish","program",{id:"s1"});
  await office.apply("/program/publish","program",{id:"s2"});
  await office.apply("/program/passes","program",{
    id:"industry-pass",customer:"alice",holder:"bob",start:day,end:nextDay,quota:1,
  });
  office.advance(sale);
  await office.reject("/self/hold","alice",reserve("a","alice",["A1"],{pass:"industry-pass"}),"pass_ineligible");
  const reserved=await office.apply("/self/hold","bob",reserve("b","bob",["A1"],{pass:"industry-pass"}));
  assert.equal(reserved.pass,"industry-pass");
  await office.reject("/self/hold","bob",reserve("c","bob",["A2"],{session:"s2",pass:"industry-pass"}),"pass_quota");
  await office.apply("/program/suspend-pass","program",{id:"industry-pass"});
  await office.reject("/self/order","bob",order("still-held","b",3500),"pass_ineligible");
  const snapshot=await office.read("/inventory?session=s1");
  assert.equal(snapshot.free.length,4);
  await office.apply("/self/release","bob",{id:"b"});
  const after=await office.read("/inventory?session=s1");
  assert.equal(after.free.length,5);
});

test("露天免票与未成年限制，站席容量在收单、过期与取消之间保持一致",async t=>{
  const office=await station();
  t.after(office.close);
  await catalogue(office);
  await office.reject("/program/draft","program",showInput("priced",{
    screen:"south-room",audience:"outdoor",price:1,
  }),"invalid",422);
  await office.apply("/program/draft","program",showInput("s1",{
    screen:"south-room",audience:"outdoor",price:0,
  }));
  await office.apply("/program/publish","program",{id:"s1"});
  office.advance(sale);
  await office.reject("/self/hold","dai",reserve("too-young","dai",[],{quantity:1}),"age_limit");
  await office.apply("/self/hold","alice",reserve("two","alice",[],{quantity:2}));
  const ticketed=await office.apply("/self/order","alice",order("two-tickets","two",0));
  assert.equal(ticketed.tickets.length,2);
  assert.equal(ticketed.tickets[0].seat,null);
  await office.reject("/self/hold","bob",reserve("too-many","bob",[],{quantity:2}),"no_capacity");
  await office.apply("/self/hold","bob",reserve("one","bob",[],{quantity:1}));
  assert.equal((await office.read("/inventory?session=s1")).standing,0);
  const result=await office.apply("/program/cancel","program",{id:"s1",reason:"场地因天气停用"});
  assert.equal(result.refunds.length,1);
  const itinerary=await office.read("/self/itinerary","alice");
  assert.equal(itinerary.visits.length,0);
  assert.equal(itinerary.refunds[0].refundReason,"场地因天气停用");
  assert.equal((await office.read("/schedule?city=sanya")).screenings.length,0);
  assert.equal((await office.request("/inventory?session=s1")).status,404);
});

test("核票的时窗、入口和场次须相符，重复扫描不重复计数",async t=>{
  const office=await station();
  t.after(office.close);
  await scheduled(office);
  office.advance(sale);
  await office.apply("/self/hold","alice",reserve("group","alice",["A1","A2"]));
  await office.apply("/self/order","alice",order("group-pay","group",7000));
  await office.reject("/venue/scan","south",gate("foreign","group-pay~1"),"wrong_entrance");
  await office.reject("/venue/scan","north",gate("early","group-pay~1"),"admission_closed");
  office.advance(show-30*MINUTE);
  const first=await office.apply("/venue/scan","north",gate("first","group-pay~1"));
  assert.equal(first.ticket.entrance,"north");
  const second=await office.apply("/venue/scan","north",gate("again","group-pay~1","south"));
  assert.equal(second.scan.result,"duplicate");
  assert.equal(second.scan.firstScan,"first");
  const entries=await office.read("/venue/doors?session=s1","north");
  assert.equal(entries.sold,2);
  assert.equal(entries.admitted,1);
  assert.equal(entries.duplicate,1);
  assert.equal(entries.entrances[1].admitted,0);
  await office.reject("/self/refund","alice",{id:"group-pay",reason:"余下一人改期"},"admitted_order");
  await office.reject("/program/cancel","program",{id:"s1",reason:"设备故障"},"admissions_started");
  office.advance(show+15*MINUTE);
  await office.reject("/venue/scan","north",gate("late","group-pay~2"),"admission_closed");
  await office.reject("/venue/finish","north",{id:"s1"},"show_not_finished");
  office.advance(end);
  assert.equal((await office.apply("/venue/finish","north",{id:"s1"})).status,"finished");
});
