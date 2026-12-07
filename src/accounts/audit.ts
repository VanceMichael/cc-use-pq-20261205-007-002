import type { State } from "../kernel/state.js";
import { screenById, screening } from "../program/calendar.js";
import { effectiveHold } from "../booking/inventory.js";
import { get } from "../kernel/validation.js";
import { grantUsage } from "../program/licensing.js";
import { statementDetail } from "./ledger.js";
import { legacyRelocationSeat, sessionVenueSites } from "../relocation/relocation.js";

interface Anomaly {
  subject: string;
  kind: string;
  expected: unknown;
  fromRecords: unknown;
}

function put(list: Anomaly[],subject: string,kind: string,expected: unknown,fromRecords: unknown) {
  if(expected!==fromRecords) {
    list.push({subject,kind,expected,fromRecords});
  }
}

function hasRepeated(incoming: Iterable<string>) {
  const seen=new Set<string>();
  const repeated=new Set<string>();
  for(const item of incoming) {
    if(seen.has(item)) {
      repeated.add(item);
    }
    seen.add(item);
  }
  return repeated;
}

function seatingAudit(s: State,when: number,issues: Anomaly[]) {
  for(const show of s.sessions) {
    const screen=screenById(s,show.screen);
    const holds=s.holds.filter(x=>x.session===show.id && effectiveHold(x,when));
    const tickets=s.tickets.filter(x=>x.session===show.id && x.status!=="void");
    if(screen.kind==="indoor") {
      const selected=[...holds.flatMap(x=>x.seats),...tickets.map(x=>x.seat??"未分配")];
      for(const seat of hasRepeated(selected)) {
        put(issues,show.id,"座位重复",1,selected.filter(x=>x===seat).length);
      }
      for(const seat of new Set(selected)) {
        if(screen.seats.some(x=>x.id===seat)) {
          continue;
        }
        const retainedByChoice = tickets.some(ticket =>
          (ticket.seat??"未分配")===seat && legacyRelocationSeat(s,show.id,ticket.order,ticket.seat));
        if(!retainedByChoice) {
          put(issues,show.id,"座位不在厅图",true,seat);
        }
      }
    } else {
      const used=holds.reduce((count,row)=>count+row.quantity,0)+tickets.length;
      put(issues,show.id,"站席超用",true,used<=screen.standing);
    }
  }
}

function ordersAudit(s: State,issues: Anomaly[]) {
  for(const order of s.orders) {
    const tickets=s.tickets.filter(x=>x.order===order.id);
    const nominal=order.status==="active" ? order.paid : 0;
    const sponsor=order.status==="active" ? order.discount : 0;
    const rows=s.entries.filter(x=>x.order===order.id);
    const hold=get(s.holds,x=>x.id===order.hold,"预留");
    put(issues,order.id,"票数",hold.quantity,tickets.length);
    put(issues,order.id,"支付数",1,rows.filter(x=>x.kind==="payment").length);
    put(issues,order.id,"退款数",order.status==="active"?0:1,rows.filter(x=>x.kind==="refund").length);
    put(issues,order.id,"顾客实收净额",nominal,rows.reduce((n,row)=>n+row.amount,0));
    put(issues,order.id,"补贴净额",sponsor,rows.reduce((n,row)=>n+row.sponsor,0));
    for(const ticket of tickets) {
      const accepted=s.scans.filter(x=>x.ticket===ticket.id && x.result==="accepted").length;
      put(issues,ticket.id,"已确认的入场次数",ticket.status==="scanned"?1:0,accepted);
      put(issues,ticket.id,"票归属",order.session,ticket.session);
      if(order.status==="refunded") {
        put(issues,ticket.id,"退款票状态","void",ticket.status);
      }
    }
    const venueSites=sessionVenueSites(s,order.session);
    for(const row of rows) {
      if(!venueSites.includes(row.site)) {
        put(issues,order.id,"财务归属",venueSites,row.site);
      }
    }
  }
}

export function auditFestival(s: State,at: number) {
  const issues:Anomaly[]=[];
  seatingAudit(s,at,issues);
  ordersAudit(s,issues);
  for(const pass of s.passes) {
    const active=s.orders.filter(x=>x.pass===pass.id && x.status==="active").length;
    const promised=s.holds.filter(x=>x.pass===pass.id && effectiveHold(x,at)).length;
    put(issues,pass.id,"已使用通证",active,pass.used);
    put(issues,pass.id,"通证额度",true,active+promised<=pass.quota);
  }
  for(const voucher of s.vouchers) {
    const sold=s.orders.filter(x=>x.voucher===voucher.id && x.status==="active").length;
    const promised=s.holds.filter(x=>x.voucher===voucher.id && effectiveHold(x,at)).length;
    put(issues,voucher.id,"消费券额度",true,sold+promised<=voucher.maxClaims);
  }
  for(const grant of s.grants) {
    put(issues,grant.id,"放映授权余额非负",true,grantUsage(s,grant.id).remaining>=0);
  }
  for(const statement of s.statements) {
    put(issues,statement.id,"清单成员与金额对平",true,statementDetail(s,statement.id).correct);
  }
  return {
    revision:s.revision,valid:issues.length===0,issues,
    published:s.sessions.filter(x=>x.status==="published").length,
    activeOrders:s.orders.filter(x=>x.status==="active").length,
    gateAdmissions:s.scans.filter(x=>x.result==="accepted").length,
    openStatements:s.statements.filter(x=>x.acknowledgedAt===null).length,
  };
}
