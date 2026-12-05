import type { Grant, Screen, Session, State } from "../kernel/state.js";
import { MINUTE, overlap } from "../kernel/validation.js";
import { grantUsage, matchingGrants } from "./licensing.js";

function doorsPeriod(show: Session,screen: Screen) {
  return {start:show.start,end:show.end+screen.turnover*MINUTE};
}

function roomConflicts(s: State,show: Session,screen: Screen) {
  const period=doorsPeriod(show,screen);
  const daysOff=screen.blackouts.filter(x=>overlap(x.start,x.end,period.start,period.end));
  const reserved=s.sessions.filter(other=>other.id!==show.id && other.screen===screen.id &&
    (other.status==="published" || other.status==="finished") &&
    overlap(other.start,doorsPeriod(other,screen).end,period.start,period.end));
  return {
    blackoutIds:daysOff.map(x=>x.id),
    sessionIds:reserved.map(x=>x.id),
  };
}

function quotaInfo(s: State, grants: Grant[]) {
  return [...grants].sort((a,b)=>a.end-b.end || a.id.localeCompare(b.id))
    .map(grant=>{
      const usage=grantUsage(s,grant.id);
      return {id:grant.id,minimumAge:grant.minimumAge,remaining:usage.remaining,
        ends:grant.end,film:grant.film};
    });
}

function draftView(s: State,show: Session,screen: Screen) {
  const conflicts=roomConflicts(s,show,screen);
  const grants=quotaInfo(s,matchingGrants(s,show,screen));
  const notes=[];
  if(conflicts.blackoutIds.length) {
    notes.push("场地停用");
  }
  if(conflicts.sessionIds.length) {
    notes.push("场次或周转重叠");
  }
  if(!grants.length) {
    notes.push("没有覆盖本场的授权");
  } else if(grants.every(grant=>grant.remaining<=0)) {
    notes.push("适用授权场次已用完");
  }
  return {screen:screen.id,city:screen.city,site:screen.site,
    viable:notes.length===0,notes,conflicts,grants};
}

function draftAlternatives(s: State,show: Session,chosen: Screen) {
  const similar=s.screens.filter(room=>room.id!==chosen.id && room.kind===chosen.kind && room.city===chosen.city);
  return similar.map(room=>draftView(s,show,room)).filter(variant=>variant.viable)
    .sort((a,b)=>a.site.localeCompare(b.site)||a.screen.localeCompare(b.screen));
}

function activeView(s: State,show: Session) {
  const grant=s.grants.find(x=>x.id===show.grant);
  const parts=s.tickets.filter(x=>x.session===show.id);
  const payments=s.entries.filter(x=>x.session===show.id);
  const room=s.screens.find(x=>x.id===show.screen);
  return {
    session:show.id,
    start:show.start,
    occupiedThrough:room ? doorsPeriod(show,room).end : show.end,
    rights:grant ? quotaInfo(s,[grant])[0] : null,
    active:parts.filter(x=>x.status!=="void").length,
    admitted:parts.filter(x=>x.status==="scanned").length,
    paid:payments.reduce((n,row)=>n+row.amount,0),
    subsidy:payments.reduce((n,row)=>n+row.sponsor,0),
  };
}

export function planningDesk(s: State,from: number,until: number,city?: string) {
  const rooms=s.screens.filter(room=>!city || room.city===city);
  const byRoom=new Map(rooms.map(room=>[room.id,room]));
  const sessions=s.sessions.filter(show=>byRoom.has(show.screen) && overlap(show.start,show.end,from,until))
    .sort((a,b)=>a.start-b.start || a.id.localeCompare(b.id));
  const drafts=sessions.filter(show=>show.status==="draft").map(show=>{
    const room=byRoom.get(show.screen)!;
    return {
      id:show.id,film:show.film,at:show.start,
      current:draftView(s,show,room),sameCityAlternatives:draftAlternatives(s,show,room),
    };
  });
  const committed=sessions.filter(show=>show.status==="published" || show.status==="finished");
  const orderedRooms=rooms.sort((a,b)=>a.city.localeCompare(b.city)||a.id.localeCompare(b.id));
  return {
    from,until,drafts,
    screens:orderedRooms.map(room=>({
      id:room.id,site:room.site,city:room.city,
      closures:room.blackouts.filter(x=>overlap(x.start,x.end,from,until)).sort((a,b)=>a.start-b.start),
      commitments:committed.filter(show=>show.screen===room.id).map(show=>activeView(s,show)),
    })),
  };
}
