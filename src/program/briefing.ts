import type { Session, State } from "../kernel/state.js";
import { available, effectiveHold, entrances } from "../booking/inventory.js";
import { doorCounts } from "../doors/admission.js";
import { blocked, get, MINUTE, overlap } from "../kernel/validation.js";
import { screenById } from "./calendar.js";
import { screenReadiness } from "./readiness.js";

function admissionWindow(show: Session) {
  return {open:show.start-30*MINUTE,close:show.start+15*MINUTE};
}

function ticketForecast(s: State,show: Session,at: number) {
  const pending=s.holds.filter(x=>x.session===show.id && effectiveHold(x,at));
  const tickets=s.tickets.filter(x=>x.session===show.id && x.status==="valid");
  const stock=available(s,show,at);
  function pairCounts(seats: string[]) {
    const ids=new Set(seats);
    const accessible=stock.venue.seats.filter(seat=>seat.kind==="accessible" && ids.has(seat.id));
    return {
      accessible:accessible.length,
      pairs:accessible.filter(seat=>seat.pair!==null && ids.has(seat.pair)).length,
    };
  }
  return {
    outstanding:tickets.length,
    held:pending.reduce((n,hold)=>n+hold.quantity,0),
    standby:s.leases.filter(x=>x.session===show.id && x.status==="waiting").length,
    accessibleSold:pairCounts(tickets.flatMap(x=>x.seat===null ? [] : [x.seat])),
    accessibleHeld:pairCounts(pending.flatMap(x=>x.seats)),
    accessibleFree:pairCounts(stock.free.map(seat=>seat.id)),
  };
}

function crewTiming(s: State,shows: Session[]) {
  const rows=[];
  for(const [index,first] of shows.entries()) {
    const a=screenById(s,first.screen);
    const window=admissionWindow(first);
    for(const second of shows.slice(index+1)) {
      const other=admissionWindow(second);
      if(other.open>=window.close) {
        break;
      }
      const b=screenById(s,second.screen);
      const shared=entrances(a).filter(x=>entrances(b).includes(x));
      if(!shared.length || !overlap(window.open,window.close,other.open,other.close)) {
        continue;
      }
      rows.push({
        sessions:[first.id,second.id],
        entrances:shared,
        from:Math.max(window.open,other.open),
        until:Math.min(window.close,other.close),
      });
    }
  }
  return rows;
}

function nextMaterialTasks(s: State,shows: Session[],site: string,at: number) {
  const begin=shows[0]?.start;
  const end=shows.at(-1)?.end;
  if(begin===undefined || end===undefined) {
    return [];
  }
  const readiness=screenReadiness(s,site,at,begin,end);
  return shows.flatMap(show=>{
    const ready=readiness.find(row=>row.session===show.id);
    if(!ready || !ready.issues.length || show.end<=at) {
      return [];
    }
    const copy=ready.copy ? s.copies.find(x=>x.id===ready.copy) : undefined;
    const transfer=copy && s.deliveries.find(x=>x.copy===copy.id && x.receivedAt===null);
    return [{
      session:show.id,plannedCue:show.start,issues:ready.issues,
      copy:copy?.id??null,inboundFrom:transfer?.from??null,
    }];
  });
}

export function crewBriefing(s: State,site: string,from: number,until: number,at: number) {
  const rooms=s.screens.filter(x=>x.site===site);
  if(!rooms.length) {
    blocked("unknown_site","未找到场馆");
  }
  const keys=new Set(rooms.map(x=>x.id));
  const shows=s.sessions.filter(show=>{
    const window=admissionWindow(show);
    return show.status==="published" && keys.has(show.screen) && overlap(window.open,window.close,from,until);
  }).sort((a,b)=>a.start-b.start || a.id.localeCompare(b.id));
  return {
    site,from,until,asOf:at,
    sessions:shows.map(show=>({
      id:show.id,screen:show.screen,
      film:get(s.films,x=>x.id===show.film,"影片").title,
      gate:admissionWindow(show),entrances:entrances(screenById(s,show.screen)),
      traffic:doorCounts(s,show.id,site),forecast:ticketForecast(s,show,at),
    })),
    sharedEntrancePeriods:crewTiming(s,shows),
    materialTasks:nextMaterialTasks(s,shows,site,at),
  };
}
