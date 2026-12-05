import type { Hold, Screen, Seat, Session, State } from "../kernel/state.js";
import { blocked, get } from "../kernel/validation.js";
import { screenById } from "../program/calendar.js";

export function effectiveHold(hold: Hold, at: number): boolean {
  return hold.status === "held" && hold.at <= at && at < hold.expires;
}

export function available(s: State, show: Session, at: number) {
  const venue=screenById(s,show.screen);
  const holds=s.holds.filter(item=>item.session===show.id && effectiveHold(item,at));
  const tickets=s.tickets.filter(item=>item.session===show.id && item.status!=="void");
  const used=new Set<string>();
  for(const hold of holds) {
    for(const seat of hold.seats) {
      used.add(seat);
    }
  }
  for(const ticket of tickets) {
    if(ticket.seat) {
      used.add(ticket.seat);
    }
  }
  return {
    venue,
    free: venue.seats.filter(seat=>!used.has(seat.id)),
    standing: venue.standing-holds.reduce((n,row)=>n+row.quantity,0)-tickets.length,
  };
}

export function selection(s: State, show: Session, at: number, requested: string[], quantity: number): string[] {
  const stock=available(s,show,at);
  if(stock.venue.kind==="outdoor") {
    if(requested.length || stock.standing<quantity) {
      blocked("no_capacity","站席不足或所报座位不适用于露天场");
    }
    return [];
  }
  if(requested.length!==quantity) {
    blocked("seat_count","该场需为每位入场观众选座");
  }
  const selected=requested.map(key=>get(stock.free,x=>x.id===key,"可用座位"));
  for(const seat of selected) {
    if(seat.kind==="companion" && !selected.some(x=>x.id===seat.pair)) {
      blocked("orphan_companion","陪同位须和其配对无障碍位一同预留");
    }
  }
  return requested;
}

function consecutive(row: Seat[], count: number): string[] | undefined {
  const ordered=[...row].sort((a,b)=>a.column-b.column);
  for(let i=0;i<=ordered.length-count;i++) {
    const slice=ordered.slice(i,i+count);
    if(slice.at(-1)!.column-slice[0].column===count-1) {
      return slice.map(x=>x.id);
    }
  }
  return undefined;
}

export function propose(s: State, show: Session, at: number, count: number, preference: "regular"|"accessible") {
  const inv=available(s,show,at);
  if(inv.venue.kind==="outdoor") {
    return preference==="regular" && inv.standing>=count ? [] : null;
  }
  if(preference==="accessible") {
    const adapted=inv.free.find(x=>x.kind==="accessible" &&
      (count===1 || inv.free.some(y=>y.id===x.pair)));
    return !adapted ? null : count===1 ? [adapted.id] : [adapted.id,adapted.pair!];
  }
  const rows=new Map<string,Seat[]>();
  for(const item of inv.free.filter(x=>x.kind==="regular")) {
    const row=rows.get(item.row) ?? [];
    row.push(item);
    rows.set(item.row,row);
  }
  for(const key of [...rows.keys()].sort()) {
    const result=consecutive(rows.get(key)!,count);
    if(result) {
      return result;
    }
  }
  return null;
}

export function displayedInventory(s: State, show: Session, at: number) {
  const stock=available(s,show,at);
  return {
    session:show.id,
    version:show.version,
    open:show.status==="published" && at>=show.saleStart && at<show.saleEnd,
    free:stock.free,
    standing:stock.venue.kind==="outdoor" ? stock.standing : null,
  };
}

export function entrances(venue: Screen) {
  return venue.kind==="outdoor" ? ["field"] : ["north","south"];
}
