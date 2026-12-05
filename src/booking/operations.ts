import type { Session, State, Ticket } from "../kernel/state.js";
import { blocked, DAY, get, isoDay, MINUTE, overlap } from "../kernel/validation.js";
import { screenById, screening } from "../program/calendar.js";
import { screenReadiness } from "../program/readiness.js";
import { doorCounts } from "../doors/admission.js";
import { siteDay } from "../accounts/ledger.js";
import { effectiveHold } from "./inventory.js";

export function voidExpired(s: State,key: string,at: number) {
  const show=screening(s,key);
  if(show.status!=="published" && show.status!=="finished") {
    blocked("expiration_unavailable","场次尚未发布或已取消");
  }
  const allHolds=s.holds.filter(x=>x.session===key);
  const expired=[];
  for(const hold of allHolds.filter(x=>x.status==="held" && at>=x.expires)) {
    hold.status="expired";
    expired.push(hold.id);
  }
  const ended=[];
  for(const item of s.leases.filter(x=>x.session===key)) {
    const hold=item.hold ? allHolds.find(x=>x.id===item.hold) : null;
    if((item.status==="waiting" && at>=show.saleEnd) ||
      (item.status==="offered" && (!hold || !effectiveHold(hold,at)))) {
      item.status="expired";
      ended.push(item.id);
    }
  }
  return {session:key,expired,expiredQueue:ended};
}

function visit(s: State,show: Session,tickets: Ticket[]) {
  const venue=screenById(s,show.screen);
  return {
    id:show.id,film:get(s.films,x=>x.id===show.film,"影片").title,start:show.start,end:show.end,
    site:venue.site,city:venue.city,screen:venue.title,format:show.format,status:show.status,
    tickets:tickets.map(({id,seat,status})=>({id,seat,status})),
  };
}

function connectionIssues(s: State,shows: Session[]) {
  const issues=[];
  for(let i=0;i<shows.length;i++) {
    const earlier=shows[i];
    const from=screenById(s,earlier.screen);
    for(const later of shows.slice(i+1)) {
      const to=screenById(s,later.screen);
      if(earlier.end>later.start) {
        issues.push({shows:[earlier.id,later.id],gap:later.start-earlier.end,kind:"overlap"});
      } else if(from.city!==to.city && later.start-earlier.end<90*MINUTE) {
        issues.push({shows:[earlier.id,later.id],gap:later.start-earlier.end,kind:"cross_city"});
      }
    }
  }
  return issues;
}

export function itinerary(s: State,customer: string,from: number,until: number,at: number) {
  const orders=s.orders.filter(x=>x.customer===customer);
  const active=orders.filter(x=>x.status==="active");
  const selects=(key: string)=>{
    const show=screening(s,key);
    return overlap(show.start,show.end,from,until);
  };
  const visits=active.filter(x=>selects(x.session)).map(order=>{
    const show=screening(s,order.session);
    return {show,order,summary:visit(s,show,s.tickets.filter(x=>x.order===order.id))};
  }).sort((a,b)=>a.show.start-b.show.start || a.show.id.localeCompare(b.show.id));
  const holds=s.holds.filter(x=>x.customer===customer && selects(x.session) && effectiveHold(x,at));
  const credited=orders.filter(x=>x.status==="refunded" && selects(x.session));
  const commitments=visits.map(x=>x.show).filter(x=>x.status==="published");
  return {
    from,until,
    visits:visits.map(x=>({order:x.order.id,...x.summary})),
    holds:holds.map(({id,session,expires,seats,quantity})=>({id,session,expires,seats,quantity})),
    refunds:credited.map(({id,session,refundReason,refundedAt,paid})=>({id,session,refundReason,refundedAt,paid})),
    planningWarnings:connectionIssues(s,commitments),
  };
}

function unresolvedShows(s: State,site: string,day: number,now: number) {
  const activeRooms=new Set(s.screens.filter(x=>x.site===site).map(x=>x.id));
  const shows=s.sessions.filter(x=>activeRooms.has(x.screen) && x.status!=="draft" &&
    overlap(day,day+DAY,x.start,x.end));
  const ready=screenReadiness(s,site,now,day,day+DAY);
  return shows.sort((a,b)=>a.start-b.start || a.id.localeCompare(b.id)).map(show=>{
    const counts=doorCounts(s,show.id,site);
    const change=ready.find(x=>x.session===show.id);
    const items=[];
    if(show.status==="published" && now>=show.end) {
      items.push("待结束场次");
    }
    if(change && change.issues.length && now<show.end) {
      items.push(...change.issues.map(x=>x.message));
    }
    if(s.holds.some(x=>x.session===show.id && x.status==="held" && x.expires<=now)) {
      items.push("有过期预留待归档");
    }
    const entries=s.entries.filter(x=>x.session===show.id && isoDay(x.at)===day);
    return {
      session:show.id,status:show.status,start:show.start,end:show.end,counts,
      netCash:entries.reduce((n,x)=>n+x.amount,0),
      netSubsidy:entries.reduce((n,x)=>n+x.sponsor,0),items,
    };
  });
}

export function venueCloseout(s: State,site: string,day: number,now: number) {
  const ledger=siteDay(s,site,day);
  const sessions=unresolvedShows(s,site,day,now);
  const allEntries=ledger.rows;
  const listed=new Set(sessions.map(x=>x.session));
  const preSales=allEntries.filter(x=>!listed.has(x.session));
  return {
    site,day,sessions,
    otherScreeningOperations:preSales.map(({session,kind,amount,sponsor,statement})=>({session,kind,amount,sponsor,statement})),
    unsigned:ledger.statements.filter(x=>x.acknowledgedAt===null).map(x=>x.id),
    pendingCount:allEntries.filter(x=>x.statement===null).length,
    totals:ledger.full,
  };
}
