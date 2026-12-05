import type { State } from "../kernel/state.js";
import { blocked, id, object, text, timestamp } from "../kernel/validation.js";
import { screening } from "./calendar.js";
import { releaseCopies } from "./materials.js";
import { refundOrder } from "../booking/orders.js";

export function cancelShowing(s: State,input: unknown) {
  const body=object(input,["id","at","reason"]);
  const show=screening(s,id(body.id,"场次"));
  const at=timestamp(body.at,"取消时间");
  const reason=text(body.reason,"取消原因");
  if((show.status!=="draft" && show.status!=="published") || at>=show.start) {
    blocked("show_not_cancellable","只能取消尚未开映的草稿或已发布场次");
  }
  if(s.tickets.some(x=>x.session===show.id && x.status==="scanned")) {
    blocked("admissions_started","已有观众入场，请完成现场交接后再处理");
  }
  const refunds=[];
  for(const item of s.orders.filter(x=>x.session===show.id && x.status==="active")) {
    refunds.push(refundOrder(s,item,at,reason,true));
  }
  for(const hold of s.holds.filter(x=>x.session===show.id && x.status==="held")) {
    hold.status="released";
  }
  for(const queued of s.leases.filter(x=>x.session===show.id && (x.status==="offered" || x.status==="waiting"))) {
    queued.status="withdrawn";
  }
  const released=releaseCopies(s,show,at,true);
  show.status="cancelled";
  show.closedReason=reason;
  show.version++;
  return {show,refunds,released};
}

export function finishShowing(s: State,key: string,at: number) {
  const show=screening(s,key);
  if(show.status!=="published" || at<show.end) {
    blocked("show_not_finished","只可结束已放映完的正式场次");
  }
  for(const hold of s.holds.filter(x=>x.session===show.id && x.status==="held")) {
    hold.status="expired";
  }
  for(const queued of s.leases.filter(x=>x.session===show.id && (x.status==="waiting" || x.status==="offered"))) {
    queued.status="expired";
  }
  releaseCopies(s,show,at,false);
  show.status="finished";
  show.version++;
  return show;
}
