import type { Hold, Order, Session, State, Ticket } from "../kernel/state.js";
import { amount, blocked, forbidden, get, id, integer, MINUTE, object, text, timestamp, unique, within, list } from "../kernel/validation.js";
import { screening } from "../program/calendar.js";
import { ledger } from "../accounts/ledger.js";
import { effectiveHold, selection } from "./inventory.js";
import { verifyAccess, voucherDiscount } from "./benefits.js";

function ensureSale(show: Session, at: number) {
  if(show.status!=="published" || !within(show.saleStart,show.saleEnd,at)) {
    blocked("sales_closed","不在该场次的开放办理窗口");
  }
}

export function createHold(s: State,input: unknown,requestedBy?: string) {
  const data=object(input,["id","session","customer","at","quantity","seats","pass","voucher"]);
  const key=id(data.id,"预留");
  const show=screening(s,id(data.session,"场次"));
  const at=timestamp(data.at,"预留时间");
  ensureSale(show,at);
  if(s.holds.some(x=>x.id===key)) {
    blocked("hold_exists","预留编号已使用");
  }
  const customer=id(data.customer,"观众");
  if(requestedBy!==undefined && requestedBy!==customer) {
    forbidden("预留与当前观众不一致");
  }
  const quantity=integer(data.quantity,"票数",1,6);
  const seats=unique(list(data.seats,"座位",0,6,(x)=>id(x,"座号")),"座位");
  const pass=data.pass==null ? null : id(data.pass,"通证");
  const voucher=data.voucher==null ? null : id(data.voucher,"消费券");
  verifyAccess(s,show,customer,pass,at);
  if(pass!==null && quantity!==1) {
    blocked("pass_personal","每份通证每场只供一人");
  }
  if(s.holds.some(x=>x.session===show.id && x.customer===customer && effectiveHold(x,at)) ||
      s.orders.some(x=>x.session===show.id && x.customer===customer && x.status==="active")) {
    blocked("already_reserved","本场已有该观众的有效预留或订单");
  }
  const discount=voucherDiscount(s,show,voucher,at,show.price*quantity);
  const hold:Hold={
    id:key,at,session:show.id,customer,quantity,seats:selection(s,show,at,seats,quantity),
    expires:Math.min(at+8*MINUTE,show.saleEnd),showingRevision:show.version,unitPrice:show.price,
    pass,voucher,discount,status:"held",
  };
  s.holds.push(hold);
  return hold;
}

export function releaseHold(s: State,key: string, customer: string, at: number) {
  const hold=get(s.holds,x=>x.id===key,"预留");
  if(hold.customer!==customer) {
    forbidden("预留不属于当前观众");
  }
  if(at<hold.at || hold.status!=="held") {
    blocked("hold_not_releasable","预留不能撤回");
  }
  hold.status=at>=hold.expires ? "expired" : "released";
  return hold;
}

export function confirm(s: State,input: unknown,customer: string) {
  const data=object(input,["id","hold","paid","paymentReference","at"]);
  const key=id(data.id,"订单");
  if(s.orders.some(x=>x.id===key)) {
    blocked("order_exists","订单编号已使用");
  }
  const hold=get(s.holds,x=>x.id===id(data.hold,"预留"),"预留");
  if(hold.customer!==customer) {
    forbidden("预留不属于当前观众");
  }
  const at=timestamp(data.at,"支付时间");
  const show=screening(s,hold.session);
  ensureSale(show,at);
  if(at<hold.at || !effectiveHold(hold,at) || hold.showingRevision!==show.version) {
    blocked("hold_expired","预留已失效");
  }
  const pass=verifyAccess(s,show,customer,hold.pass,at,hold.id);
  const subtotal=hold.quantity*hold.unitPrice;
  const paid=amount(data.paid,"实收");
  if(paid!==subtotal-hold.discount) {
    blocked("price_changed","实收须与预留账单相符",{ expected:subtotal-hold.discount });
  }
  const reference=data.paymentReference==null ? null : id(data.paymentReference,"收款凭据");
  if((paid>0)!==(reference!==null) || (reference && s.orders.some(x=>x.paymentReference===reference))) {
    blocked("payment_reference","实收须有唯一凭据，免费票不登记付款");
  }
  const tickets:Ticket[]=Array.from({length:hold.quantity},(_,i)=>({
    id:key+"~"+(i+1),session:show.id,order:key,seat:hold.seats[i]??null,status:"valid",
    admittedAt:null,entrance:null,
  }));
  const order:Order={id:key,hold:hold.id,session:show.id,customer,at,subtotal,discount:hold.discount,
    paid,paymentReference:reference,pass:hold.pass,voucher:hold.voucher,
    ticketIds:tickets.map(x=>x.id),status:"active",refundedAt:null,refundReason:null};
  if(pass) {
    pass.used++;
  }
  hold.status="consumed";
  s.orders.push(order);
  s.tickets.push(...tickets);
  ledger(s,order,at,"payment");
  const queued=s.leases.find(x=>x.hold===hold.id && x.status==="offered");
  if(queued) {
    queued.status="booked";
  }
  return {order,tickets};
}

export function refundOrder(s: State, order: Order, at: number, reason: string, cancellation = false) {
  const show=screening(s,order.session);
  if(order.status!=="active" || at<order.at || (!cancellation && at>=show.start-15*MINUTE)) {
    blocked("refund_closed","订单未满足退款窗口或已退");
  }
  const tickets=s.tickets.filter(x=>x.order===order.id);
  if(tickets.some(x=>x.status==="scanned")) {
    blocked("admitted_order","整单有票已入场，不能办理整单退款");
  }
  for(const ticket of tickets) {
    ticket.status="void";
  }
  if(order.pass) {
    const pass=get(s.passes,x=>x.id===order.pass,"通证");
    pass.used--;
  }
  order.status="refunded";
  order.refundedAt=at;
  order.refundReason=reason;
  ledger(s,order,at,"refund");
  return order;
}

export function customerRefund(s: State,input: unknown,customer: string) {
  const data=object(input,["id","at","reason"]);
  const order=get(s.orders,x=>x.id===id(data.id,"订单"),"订单");
  if(order.customer!==customer) {
    forbidden("订单不属于当前观众");
  }
  return refundOrder(s,order,timestamp(data.at,"退款时间"),text(data.reason,"退款原因"));
}

export function orderView(s: State,key: string,customer?: string) {
  const order=get(s.orders,x=>x.id===key,"订单");
  if(customer && order.customer!==customer) {
    forbidden("订单不属于当前观众");
  }
  return {
    order,tickets:s.tickets.filter(x=>x.order===key),
    amounts:s.entries.filter(x=>x.order===key).map(({kind,amount,sponsor,at})=>({kind,amount,sponsor,at})),
  };
}
