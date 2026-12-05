import assert from "node:assert/strict";
import { test } from "node:test";
import { MINUTE } from "../src/kernel/validation.js";
import { catalogue, day, digest, end, nextDay, sale, scheduled, show, showInput, station } from "./fixture.js";

test("排期公布对停厅、清场余量和跨城市放映授权分别校验",async t=>{
  const office=await station();
  t.after(office.close);
  await scheduled(office);
  await office.apply("/program/blackouts","program",{
    id:"maintenance",screen:"north-room",start:end+90*MINUTE,end:end+120*MINUTE,reason:"设备校准",
  });
  await office.apply("/program/draft","program",showInput("overlap",{start:end+10*MINUTE}));
  const clash=await office.reject("/program/publish","program",{id:"overlap"},"screen_occupied");
  assert.equal(clash.details.session,"s1");
  await office.apply("/program/draft","program",showInput("dark",{start:end+105*MINUTE}));
  const blocked=await office.reject("/program/publish","program",{id:"dark"},"screen_blocked");
  assert.equal(blocked.details.blackout,"maintenance");
  await office.apply("/program/draft","program",showInput("not-covered",{
    screen:"south-room",audience:"outdoor",price:0,format:"described",
  }));
  const right=await office.reject("/program/publish","program",{id:"not-covered"},"no_rights");
  assert.deepEqual(right.details.grantOptions,[]);
  const review=await office.read("/program/planning","program");
  const index=new Map(review.drafts.map((row:{id:string;current:{notes:string[]}})=>[row.id,row.current.notes]));
  assert.deepEqual(index.get("overlap"),["场次或周转重叠"]);
  assert.deepEqual(index.get("dark"),["场地停用"]);
  assert.deepEqual(index.get("not-covered"),["没有覆盖本场的授权"]);
  assert.equal(review.screens[0].commitments[0].occupiedThrough,end+15*MINUTE);
  assert.equal((await office.read("/schedule?city=haikou")).screenings.length,1);
});

test("授权到期顺序与使用次数有据可查，已公布场次阻止直接撤回",async t=>{
  const office=await station();
  t.after(office.close);
  await catalogue(office);
  await office.apply("/program/grants","program",{
    id:"limited",film:"tides",cities:["haikou"],audiences:["public"],
    start:day,end:nextDay,formats:["original"],maxShows:1,minimumAge:18,
  });
  await office.apply("/program/draft","program",showInput());
  await office.apply("/program/draft","program",showInput("s2",{start:end+15*MINUTE}));
  assert.equal((await office.apply("/program/publish","program",{id:"s1"})).grant,"limited");
  assert.equal((await office.apply("/program/publish","program",{id:"s2"})).grant,"license");
  const denied=await office.reject("/program/revoke","program",{id:"limited"},"live_grant");
  assert.deepEqual(denied.details.sessions,["s1"]);
  const read=await office.read("/schedule");
  assert.deepEqual(read.screenings.map((x:{minimumAge:number})=>x.minimumAge),[18,16]);
  await office.apply("/program/cancel","program",{id:"s1",reason:"影厅调整"});
  const report=await office.read("/program/rights?film=tides","program");
  assert.equal(report.grants.find((x:{grant:{id:string}})=>x.grant.id==="limited").remaining,1);
  await office.apply("/program/revoke","program",{id:"limited"});
  assert.equal((await office.read("/program/rights?film=tides","program")).grants[1].grant.cancelledAt,sale-MINUTE);
});

test("跨馆接收后需要重新验收，试放完成才清掉进行中的资料提示",async t=>{
  const office=await station();
  t.after(office.close);
  await catalogue(office);
  await office.apply("/program/draft","program",showInput("s1",{
    screen:"south-room",format:"subtitled",audience:"outdoor",price:0,
  }));
  await office.apply("/program/publish","program",{id:"s1"});
  await office.apply("/program/copies","program",{
    id:"soft-subtitle",film:"tides",format:"subtitled",location:"north-site",checksum:digest,
    externalReference:"master-4",
  });
  const bad=await office.apply("/venue/inspect","north",{copy:"soft-subtitle",checksum:"c".repeat(64),passed:true});
  assert.equal(bad.state,"held");
  await office.apply("/venue/inspect","north",{copy:"soft-subtitle",checksum:digest,passed:true});
  await office.apply("/venue/send","north",{id:"trip",copy:"soft-subtitle",to:"south-site",circuit:"driver-receipt"});
  const transit=await office.read("/venue/materials","south");
  assert.equal(transit.enRoute[0].id,"trip");
  await office.reject("/venue/receive","north",{id:"trip",copy:"soft-subtitle"},"cannot_receive_copy");
  await office.reject("/venue/assign","south",{session:"s1",copy:"soft-subtitle"},"cannot_assign_copy");
  const received=await office.apply("/venue/receive","south",{id:"trip",copy:"soft-subtitle"});
  assert.equal(received.copy.state,"preparing");
  assert.equal(received.copy.inspectedAt,null);
  await office.reject("/venue/assign","south",{session:"s1",copy:"soft-subtitle"},"cannot_assign_copy");
  office.advance(sale);
  await office.apply("/venue/inspect","south",{copy:"soft-subtitle",checksum:digest,passed:true});
  await office.apply("/venue/assign","south",{session:"s1",copy:"soft-subtitle"});
  const waiting=await office.read("/venue/readiness","south");
  assert.deepEqual(waiting[0].issues.map((x:{code:string})=>x.code),["no_cue"]);
  await office.reject("/venue/cue","south",{session:"s1",duration:45,notes:"报错片长"},"cannot_cue");
  await office.apply("/venue/cue","south",{session:"s1",duration:60,notes:"画音字幕匹配"});
  const done=await office.read("/venue/briefing","south");
  assert.equal(done.materialTasks.length,0);
  assert.equal(done.sessions[0].gate.open,show-30*MINUTE);
  await office.reject("/venue/return","south",{copies:["soft-subtitle"]},"cannot_return_copy");
  office.advance(end);
  await office.apply("/venue/finish","south",{id:"s1"});
  const returned=await office.apply("/venue/return","south",{copies:["soft-subtitle"]});
  assert.equal(returned.copies[0].state,"returned");
});

test("同馆影厅共用入口时只提示真实重叠，候场窗口和售票数各自保留",async t=>{
  const office=await station();
  t.after(office.close);
  await scheduled(office);
  await office.apply("/program/screens","program",{
    id:"north-annex",city:"haikou",site:"north-site",title:"海口小厅",kind:"indoor",standing:0,turnover:0,
    seats:[{id:"C1",kind:"regular",row:"C",column:1},{id:"C2",kind:"regular",row:"C",column:2}],
  });
  await office.apply("/program/draft","program",showInput("annex",{
    screen:"north-annex",start:show+20*MINUTE,
  }));
  await office.apply("/program/publish","program",{id:"annex"});
  await office.apply("/program/draft","program",showInput("south",{
    screen:"south-room",audience:"outdoor",price:0,start:show+10*MINUTE,
  }));
  await office.apply("/program/publish","program",{id:"south"});
  const before=await office.read("/venue/briefing","north");
  assert.equal(before.sessions.length,2);
  assert.deepEqual(before.sharedEntrancePeriods,[{
    sessions:["s1","annex"],entrances:["north","south"],from:show-10*MINUTE,until:show+15*MINUTE,
  }]);
  assert.equal(before.materialTasks.length,2);
  assert.equal(before.sessions[0].forecast.accessibleFree.pairs,1);
  await office.apply("/program/cancel","program",{id:"annex",reason:"档期撤下"});
  const after=await office.read("/venue/briefing","north");
  assert.deepEqual(after.sharedEntrancePeriods,[]);
  assert.equal(after.materialTasks.length,1);
  assert.equal((await office.read("/venue/briefing","south")).sessions[0].id,"south");
});

test("拷贝周转必须覆盖完整场次和清场时间，取消后保管记录仍可查",async t=>{
  const office=await station();
  t.after(office.close);
  await scheduled(office);
  await office.apply("/program/draft","program",showInput("second",{start:end+15*MINUTE}));
  await office.apply("/program/publish","program",{id:"second"});
  await office.apply("/program/copies","program",{
    id:"loaned",film:"tides",format:"original",location:"north-site",checksum:digest,
    externalReference:"festival-loan",
  });
  await office.apply("/venue/inspect","north",{copy:"loaned",checksum:digest,passed:true});
  await office.apply("/venue/assign","north",{session:"s1",copy:"loaned"});
  const busy=await office.reject("/venue/assign","north",{session:"second",copy:"loaned"},"copy_overlap");
  assert.deepEqual(busy.details,{with:"s1"});
  const removed=await office.apply("/program/cancel","program",{id:"s1",reason:"制片方撤场"});
  assert.equal(removed.released[0].session,"s1");
  assert.equal(removed.released[0].copy,"loaned");
  const next=await office.apply("/venue/assign","north",{session:"second",copy:"loaned"});
  assert.equal(next.session,"second");
  const storage=await office.read("/venue/materials","north");
  assert.equal(storage.assignments.length,1);
  assert.equal(storage.copies[0].state,"ready");
});
