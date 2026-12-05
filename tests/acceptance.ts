import assert from "node:assert/strict";
import { MINUTE } from "../src/kernel/validation.js";
import { day, digest, end, gate, nextDay, order, reserve, sale, scheduled, show, station } from "./fixture.js";

const office=await station();
try {
  await scheduled(office);
  await office.apply("/program/copies","program",{
    id:"original",film:"tides",format:"original",location:"north-site",checksum:digest,
    externalReference:"screening-master",
  });
  await office.apply("/venue/inspect","north",{copy:"original",checksum:digest,passed:true});
  await office.apply("/venue/assign","north",{session:"s1",copy:"original"});
  await office.apply("/venue/cue","north",{session:"s1",duration:60,notes:"片头、字幕及声音检查完毕"});
  assert.equal((await office.read("/venue/readiness","north"))[0].issues.length,0);
  await office.apply("/program/vouchers","program",{id:"sponsor",city:"haikou",amount:600,
    start:day,end:nextDay,maxClaims:2});
  office.advance(sale);
  await office.apply("/self/hold","alice",reserve("paired","alice",["B1","B2"],{voucher:"sponsor"}));
  const purchased=await office.apply("/self/order","alice",order("admission","paired",6400),"receipt-confirmed");
  assert.deepEqual(purchased.tickets.map((ticket:{seat:string})=>ticket.seat),["B1","B2"]);
  const ready=await office.read("/venue/briefing","north");
  assert.equal(ready.sessions[0].forecast.accessibleSold.pairs,1);
  await office.reopen();
  const replay=await office.post("/self/order","alice",order("admission","paired",6400),"receipt-confirmed");
  assert.equal(replay.status,200);
  assert.deepEqual(replay.body.data,purchased);
  office.advance(show-30*MINUTE);
  await office.apply("/venue/scan","north",gate("nominal","admission~1"));
  await office.apply("/venue/scan","north",gate("repeat","admission~1"));
  await office.apply("/venue/scan","north",gate("companion","admission~2","south"));
  const doors=await office.read("/venue/doors?session=s1","north");
  assert.equal(doors.admitted,2);
  assert.equal(doors.duplicate,1);
  office.advance(end);
  await office.apply("/venue/finish","north",{id:"s1"});
  await office.apply("/venue/return","north",{copies:["original"]});
  office.advance(nextDay);
  const list=await office.apply("/finance/statement","finance",{id:"settlement",site:"north-site",day});
  assert.equal(list.amount,6400);
  assert.equal(list.sponsor,600);
  await office.apply("/venue/acknowledge","north",{id:"settlement"});
  const detail=await office.read("/finance/statement?id=settlement","finance");
  assert.equal(detail.entries[0].order,"admission");
  assert.equal(detail.correct,true);
  assert.equal((await office.read("/finance/audit","finance")).valid,true);
  console.log("Acceptance passed: screening rights and materials, adjacent seats, durable charge, admission, settled cash and subsidy.");
} finally {
  await office.close();
}
