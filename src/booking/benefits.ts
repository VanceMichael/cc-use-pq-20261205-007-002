import type { Pass, Session, State, Voucher } from "../kernel/state.js";
import { amount, blocked, get, id, integer, interval, object, timestamp, within } from "../kernel/validation.js";
import { effectiveHold } from "./inventory.js";
import { screenById } from "../program/calendar.js";

export function addCustomer(s: State, input: unknown) {
  const body=object(input,["id","age"]);
  const customer={id:id(body.id,"观众"),age:integer(body.age,"年龄",0,120)};
  if(s.customers.some(x=>x.id===customer.id)) {
    blocked("customer_exists","观众已登记");
  }
  s.customers.push(customer);
  return customer;
}

export function addPass(s: State, input: unknown): Pass {
  const body=object(input,["id","customer","holder","start","end","quota"]);
  const key=id(body.id,"通证");
  if(s.passes.some(row=>row.id===key)) {
    blocked("pass_exists","通证编号已登记");
  }
  const owner=get(s.customers,row=>row.id===id(body.customer,"所有人"),"所有人");
  const holder=get(s.customers,row=>row.id===id(body.holder,"使用人"),"使用人");
  const window=interval(body.start,body.end);
  const pass={id:key,customer:owner.id,holder:holder.id,...window,
    quota:integer(body.quota,"场次额度",1,100),used:0,suspendedAt:null};
  s.passes.push(pass);
  return pass;
}

export function suspendPass(s: State, key: string, at: number) {
  const pass=get(s.passes,row=>row.id===key,"通证");
  if(pass.suspendedAt!==null) {
    blocked("pass_suspended","通证已停用");
  }
  pass.suspendedAt=timestamp(at,"停用时间");
  return pass;
}

export function addVoucher(s: State, input: unknown): Voucher {
  const body=object(input,["id","city","amount","start","end","maxClaims"]);
  const key=id(body.id,"消费券");
  const city=id(body.city,"城市");
  if(!s.screens.some(row=>row.city===city)) {
    blocked("voucher_unknown_city","该城市尚无放映点");
  }
  if(s.vouchers.some(row=>row.id===key)) {
    blocked("voucher_exists","消费券编号已登记");
  }
  const window=interval(body.start,body.end);
  const offer={id:key,city,amount:amount(body.amount,"抵扣额",1),...window,
    maxClaims:integer(body.maxClaims,"可用份数",1,50000)};
  s.vouchers.push(offer);
  return offer;
}

export function verifyAccess(s: State, show: Session, customerId: string, passId: string|null, at: number, currentHold?: string) {
  const customer=get(s.customers,row=>row.id===customerId,"观众");
  if(customer.age<show.minimumAge) {
    blocked("age_limit","观众未达到该授权的年龄要求");
  }
  if(show.audience!=="industry") {
    if(passId) {
      blocked("pass_inapplicable","行业通证仅用于行业放映");
    }
    return null;
  }
  const pass=get(s.passes,row=>row.id===passId,"行业通证");
  if(pass.holder!==customerId || !within(pass.start,pass.end,show.start) ||
      (pass.suspendedAt!==null && pass.suspendedAt<=at)) {
    blocked("pass_ineligible","通证持有人、有效期或状态不符合场次要求");
  }
  const pledged=s.holds.filter(row=>row.pass===pass.id && row.id!==currentHold && effectiveHold(row,at)).length;
  if(pledged+pass.used>=pass.quota) {
    blocked("pass_quota","通证次数已用完或已由其他预留占用");
  }
  return pass;
}

export function voucherDiscount(s: State, show: Session, key: string|null, at: number, subtotal: number) {
  if(key===null) {
    return 0;
  }
  const offer=get(s.vouchers,x=>x.id===key,"消费券");
  if(subtotal<=0 || offer.city!==screenById(s,show.screen).city || !within(offer.start,offer.end,at)) {
    blocked("voucher_inapplicable","消费券仅在指定城市及生效时段抵扣有价订单");
  }
  const held=s.holds.filter(x=>x.voucher===key && effectiveHold(x,at)).length;
  const sold=s.orders.filter(x=>x.voucher===key && x.status==="active").length;
  if(held+sold>=offer.maxClaims) {
    blocked("voucher_quota","消费券份数已用完");
  }
  return Math.min(offer.amount,subtotal);
}
