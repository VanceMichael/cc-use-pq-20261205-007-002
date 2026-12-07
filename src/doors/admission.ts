import type { Scan, State } from "../kernel/state.js";
import { blocked, get, id, MINUTE, object, text, timestamp, within } from "../kernel/validation.js";
import { screenById, screening } from "../program/calendar.js";
import { entrances } from "../booking/inventory.js";

export function scanTicket(s: State,input: unknown,site: string) {
  const body=object(input,["id","session","ticket","entrance","at"]);
  const show=screening(s,id(body.session,"场次"));
  const venue=screenById(s,show.screen);
  const at=timestamp(body.at,"核票时点");
  const gate=id(body.entrance,"入口");
  if(site!==venue.site || !entrances(venue).includes(gate)) {
    blocked("wrong_entrance","入口与本场放映点不符");
  }
  if(show.status!=="published" || !within(show.start-30*MINUTE,show.start+15*MINUTE,at)) {
    blocked("admission_closed","本场尚未开放入场、已停止入场或已撤销");
  }
  const ticket=get(s.tickets,x=>x.id===text(body.ticket,"票号",80),"票");
  if(ticket.session!==show.id || ticket.status==="void") {
    blocked("wrong_ticket","票不适用于该场或已经作废");
  }
  if(venue.kind==="indoor" && ticket.seat && !venue.seats.some(seat=>seat.id===ticket.seat)) {
    blocked("ticket_seat_not_in_hall","票座不属于当前厅图，请先在新厅完成选座");
  }
  const pendingChoice=s.relocations.some(plan=>plan.status==="confirmed" &&
    plan.lines.some(line=>line.kind==="order" && line.ref===ticket.order && line.status==="choice"));
  if(pendingChoice) {
    blocked("relocation_choice_pending","换厅座位尚待观众明确选择，完成选座后才能入场");
  }
  const key=id(body.id,"核票凭据");
  if(s.scans.some(x=>x.id===key)) {
    blocked("scan_key","核票凭据编号重复");
  }
  const first=s.scans.find(x=>x.ticket===ticket.id && x.result==="accepted");
  if(first && at<first.time) {
    blocked("out_of_order_scan","在线核票时间早于已确认的入场记录");
  }
  const scan:Scan={ id:key,session:show.id,ticket:ticket.id,entrance:gate,time:at,
    result:first ? "duplicate" : "accepted",firstScan:first?.id??null };
  if(!first) {
    ticket.status="scanned";
    ticket.admittedAt=at;
    ticket.entrance=gate;
  }
  s.scans.push(scan);
  return {scan,ticket};
}

export function doorCounts(s: State,key: string,site: string) {
  const show=screening(s,key);
  if(screenById(s,show.screen).site!==site) {
    blocked("wrong_site","场次属于另一场馆");
  }
  const tickets=s.tickets.filter(x=>x.session===key);
  const scans=s.scans.filter(x=>x.session===key);
  return {
    session:key,site,
    sold:tickets.filter(x=>x.status!=="void").length,
    admitted:tickets.filter(x=>x.status==="scanned").length,
    duplicate:scans.filter(x=>x.result==="duplicate").length,
    entrances:entrances(screenById(s,show.screen)).map(name=>({
      entrance:name,
      admitted:scans.filter(x=>x.entrance===name && x.result==="accepted").length,
    })),
  };
}
