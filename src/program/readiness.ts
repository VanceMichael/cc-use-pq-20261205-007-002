import type { Session, State } from "../kernel/state.js";
import { grantUsage, matchingGrants } from "./licensing.js";
import { screenById } from "./calendar.js";
import { available, effectiveHold } from "../booking/inventory.js";

export function sameSite(s: State,show: Session,site: string) {
  return screenById(s,show.screen).site===site;
}

export function screenReadiness(s: State,site: string,at: number,after: number,before: number) {
  const rows=s.sessions.filter(x=>sameSite(s,x,site) && x.start<before && x.end>after && x.status==="published")
    .sort((a,b)=>a.start-b.start || a.id.localeCompare(b.id));
  return rows.map(show=>{
    const current=available(s,show,at);
    const permit=matchingGrants(s,show,current.venue).find(x=>x.id===show.grant);
    const material=s.assignments.find(x=>x.session===show.id && x.releasedAt===null);
    const copy=material && s.copies.find(x=>x.id===material.copy);
    const inTransit=copy && s.deliveries.some(x=>x.copy===copy.id && x.receivedAt===null);
    const issues: Array<{ code: string; message: string }>=[];
    if(!permit) {
      issues.push({code:"rights",message:"未找到覆盖本场的有效授权"});
    }
    if(!copy) {
      issues.push({code:"no_copy",message:"尚未分配放映拷贝"});
    } else if(copy.location!==site || copy.state!=="ready" || inTransit) {
      issues.push({code:"copy_unavailable",message:"分配的拷贝未在本馆验收就绪"});
    } else if(material?.checkedAt===null) {
      issues.push({code:"no_cue",message:"拷贝尚未登记试放"});
    }
    const booked=s.tickets.filter(x=>x.session===show.id && x.status!=="void").length;
    const checked=s.tickets.filter(x=>x.session===show.id && x.status==="scanned").length;
    return {
      session:show.id,venue:current.venue.id,start:show.start,end:show.end,format:show.format,
      rights:permit ? {id:permit.id,left:grantUsage(s,permit.id).remaining} : null,
      copy:copy?.id??null,checkedAt:material?.checkedAt??null,
      tickets:{booked,checked,
        pending:s.holds.filter(x=>x.session===show.id && effectiveHold(x,at)).reduce((n,x)=>n+x.quantity,0)},
      issues,
    };
  });
}

export function rightsReport(s: State,film: string) {
  const rows=s.grants.filter(g=>g.film===film).map(g=>grantUsage(s,g.id));
  return { film,grantCount:rows.length,grants:rows };
}
