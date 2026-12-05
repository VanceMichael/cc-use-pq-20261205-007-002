import type { QueueItem, State } from "../kernel/state.js";
import { blocked, forbidden, get, id, integer, MINUTE, object, select, timestamp, within } from "../kernel/validation.js";
import { screening } from "../program/calendar.js";
import { effectiveHold, propose } from "./inventory.js";
import { createHold } from "./orders.js";

export function joinQueue(s: State, input: unknown, customer: string) {
  const data=object(input,["id","session","quantity","preference","at"]);
  const show=screening(s,id(data.session,"场次"));
  const key=id(data.id,"候补");
  const at=timestamp(data.at,"候补时间");
  const preference=select(data.preference,["regular","accessible"] as const,"座位偏好");
  const qty=integer(data.quantity,"候补票数",1,preference==="accessible" ? 2 : 6);
  const account=get(s.customers,row=>row.id===customer,"观众");
  if(show.status!=="published" || show.audience==="industry" || !within(show.saleStart,show.saleEnd,at)
      || account.age<show.minimumAge) {
    blocked("cannot_queue","此观众或场次当前不能候补");
  }
  if(s.leases.some(x=>x.id===key || (x.session===show.id && x.customer===customer &&
    (x.status==="waiting" || x.status==="offered" || x.status==="booked")))) {
    blocked("already_queued","候补编号重复或观众已在候补");
  }
  const row:QueueItem={id:key,session:show.id,customer,quantity:qty,preference,createdAt:at,status:"waiting",hold:null};
  s.leases.push(row);
  return row;
}

export function withdraw(s: State,key: string,customer: string,at: number) {
  const item=get(s.leases,x=>x.id===key,"候补");
  if(item.customer!==customer) {
    forbidden("候补不属于当前观众");
  }
  if(at<item.createdAt || (item.status!=="waiting" && item.status!=="offered")) {
    blocked("cannot_withdraw","该候补不可撤回");
  }
  const hold=s.holds.find(x=>x.id===item.hold);
  if(hold?.status==="held") {
    hold.status=effectiveHold(hold,at) ? "released" : "expired";
  }
  item.status="withdrawn";
  return item;
}

export function offer(s: State,showId: string,at: number,limit: number) {
  const show=screening(s,showId);
  if(show.status!=="published" || !within(show.saleStart,show.saleEnd,at)) {
    blocked("offer_closed","场次候补已停止办理");
  }
  const items=s.leases.filter(item=>item.session===showId).sort((a,b)=>a.createdAt-b.createdAt || a.id.localeCompare(b.id));
  for(const item of items.filter(row=>row.status==="offered")) {
    const held=get(s.holds,x=>x.id===item.hold,"候补预留");
    if(!effectiveHold(held,at)) {
      if(held.status==="held") {
        held.status="expired";
      }
      item.status="expired";
    }
  }
  const offers=[];
  const deferred=[];
  for(const item of items) {
    if(item.status!=="waiting" || item.createdAt>at) {
      continue;
    }
    if(offers.length>=limit) {
      break;
    }
    if(s.orders.some(x=>x.session===show.id && x.customer===item.customer && x.status==="active")) {
      item.status="booked";
      continue;
    }
    if(s.holds.some(x=>x.session===show.id && x.customer===item.customer && effectiveHold(x,at))) {
      deferred.push({id:item.id,reason:"有其他预留"});
      continue;
    }
    const seats=propose(s,show,at,item.quantity,item.preference);
    if(seats===null) {
      deferred.push({id:item.id,reason:"暂缺匹配位置"});
      continue;
    }
    let serial=s.holds.length;
    while(s.holds.some(row=>row.id==="queue-"+serial+"-"+show.version)) {
      serial++;
    }
    const key="queue-"+serial+"-"+show.version;
    const hold=createHold(s,{id:key,session:show.id,customer:item.customer,at,quantity:item.quantity,seats});
    hold.expires=Math.min(at+5*MINUTE,show.saleEnd);
    item.hold=hold.id;
    item.status="offered";
    offers.push({item,hold});
  }
  return {session:show.id,offers,deferred};
}

export function myQueue(s: State,customer: string,at: number) {
  return s.leases.filter(x=>x.customer===customer).map(item=>{
    const hold=s.holds.find(x=>x.id===item.hold);
    const elapsed=item.status==="offered" && (!hold || !effectiveHold(hold,at));
    return {...item,status:elapsed ? "expired" : item.status,expires:hold?.expires??null,seats:hold?.seats??[]};
  });
}
