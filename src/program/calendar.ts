import { FORMATS, SEAT_KINDS, TYPES } from "../kernel/state.js";
import type { Screen, Seat, Session, State } from "../kernel/state.js";
import { amount, blocked, get, id, integer, interval, invalid, list, MINUTE, object, overlap, select, text } from "../kernel/validation.js";
import { attachGrant } from "./licensing.js";

function seat(input: unknown): Seat {
  const data = object(input,["id","row","column","kind","pair"]);
  return {
    id: id(data.id,"座位"),
    row: id(data.row,"排号"),
    column: integer(data.column,"座位列",1,300),
    kind: select(data.kind,SEAT_KINDS,"座位类型"),
    pair: data.pair === null || data.pair === undefined ? null : id(data.pair,"配对座"),
  };
}

function checkSeats(seats: Seat[]) {
  const ids = new Map(seats.map(item => [item.id,item]));
  if (ids.size !== seats.length || new Set(seats.map(item => item.row+":"+item.column)).size !== seats.length) {
    invalid("座号及位置均须唯一");
  }
  for (const item of seats) {
    if (item.pair === null && item.kind === "regular") {
      continue;
    }
    const partner = ids.get(item.pair ?? "");
    if (!partner || partner.pair !== item.id || item.kind === "regular" || partner.kind === "regular"
        || item.kind === partner.kind || item.row !== partner.row || Math.abs(item.column-partner.column)!==1) {
      invalid("无障碍位及陪同位须同排相邻并互相登记");
    }
  }
}

export function addScreen(s: State, input: unknown): Screen {
  const data = object(input,["id","city","title","site","kind","seats","standing","turnover"]);
  const kind = select(data.kind,["indoor","outdoor"] as const,"场地类型");
  const seats = list(data.seats,"座位",0,600,seat);
  const standing = integer(data.standing,"站席",0,1500);
  if (kind === "indoor" ? seats.length === 0 || standing !== 0 : seats.length !== 0 || standing === 0) {
    invalid("影厅须编号选座，露天点位只开放站席");
  }
  checkSeats(seats);
  const screen: Screen = {
    id: id(data.id,"厅"),
    city: id(data.city,"城市"),
    site: id(data.site,"场馆"),
    title: text(data.title,"厅名"),
    kind,
    seats,
    standing,
    turnover: integer(data.turnover,"周转分钟",0,240),
    blackouts: [],
  };
  if (s.screens.some(x => x.id === screen.id)) {
    blocked("screen_exists","放映点已存在");
  }
  s.screens.push(screen);
  return screen;
}

export function screening(s: State,id: string): Session {
  return get(s.sessions,row => row.id === id,"场次");
}

export function screenById(s: State,id: string): Screen {
  return get(s.screens,row => row.id === id,"放映点");
}

export function addBlackout(s: State, input: unknown) {
  const data=object(input,["id","screen","start","end","reason"]);
  const venue=screenById(s,id(data.screen,"厅"));
  const period=interval(data.start,data.end);
  const key=id(data.id,"停用记录");
  if (venue.blackouts.some(row => row.id === key || overlap(row.start,row.end,period.start,period.end))) {
    blocked("overlapping_blackout","停用时段或编号与已有停用重叠");
  }
  const hit=s.sessions.filter(row => row.screen===venue.id && row.status==="published"
    && overlap(row.start,row.end+venue.turnover*MINUTE,period.start,period.end));
  if (hit.length) {
    blocked("scheduled_blackout","现有公布场次受影响",{ sessions: hit.map(row => row.id) });
  }
  const blackout={id:key,...period,reason:text(data.reason,"停用原因")};
  venue.blackouts.push(blackout);
  return blackout;
}

export function draft(s: State, input: unknown): Session {
  const data=object(input,["id","film","screen","audience","format","start","saleStart","saleEnd","price"]);
  const number=id(data.id,"场次");
  const film=get(s.films,x=>x.id===id(data.film,"影片"),"影片");
  const venue=screenById(s,id(data.screen,"厅"));
  const start=integer(data.start,"开映",1,Date.UTC(2099,0,1));
  const sale=interval(data.saleStart,data.saleEnd);
  const price=amount(data.price,"票价");
  const audience=select(data.audience,TYPES,"受众");
  if (sale.end>start || (venue.kind==="outdoor" && (audience!=="outdoor" || price!==0))
      || (venue.kind==="indoor" && audience==="outdoor")) {
    invalid("售票须在开映前结束，露天点位仅能开放免费活动");
  }
  if (s.sessions.some(x=>x.id===number)) {
    blocked("session_exists","场次编号已使用");
  }
  const show:Session={
    id:number,film:film.id,screen:venue.id,audience,format:select(data.format,FORMATS,"版本"),
    start,end:start+film.minutes*MINUTE,saleStart:sale.start,saleEnd:sale.end,price,
    status:"draft",grant:null,minimumAge:0,version:1,closedReason:null,
    relocationId:null,relocatedAt:null,
  };
  s.sessions.push(show);
  return show;
}

export function publish(s: State, key: string, at: number): Session {
  const row=screening(s,key);
  if (row.status!=="draft" || at>=row.saleEnd) {
    blocked("session_not_publishable","只可发布售票窗口未结束的草稿");
  }
  const venue=screenById(s,row.screen);
  const end=row.end+venue.turnover*MINUTE;
  const closed=venue.blackouts.find(x=>overlap(row.start,end,x.start,x.end));
  if (closed) {
    blocked("screen_blocked","场次与场地停用重叠",{ blackout:closed.id });
  }
  const conflict=s.sessions.find(x=>x.id!==row.id && x.screen===venue.id
    && (x.status==="published" || x.status==="finished")
    && overlap(x.start,x.end+venue.turnover*MINUTE,row.start,end));
  if (conflict) {
    blocked("screen_occupied","场次或周转时间重叠",{ session:conflict.id });
  }
  const permission=attachGrant(s,row,venue);
  row.grant=permission.id;
  row.minimumAge=permission.minimumAge;
  row.status="published";
  row.version++;
  return row;
}

export function publicSchedule(s: State, from: number, until: number, city?: string) {
  if (from>=until) {
    invalid("查询结束须晚于起始");
  }
  return s.sessions.filter(x=>x.status==="published" && overlap(from,until,x.start,x.end))
    .map(show=>({show,venue:screenById(s,show.screen),film:get(s.films,x=>x.id===show.film,"影片")}))
    .filter(row=>city===undefined || row.venue.city===city)
    .sort((a,b)=>a.show.start-b.show.start || a.show.id.localeCompare(b.show.id))
    .map(({show,venue,film})=>({
      id:show.id,film:film.title,venue:venue.title,city:venue.city,site:venue.site,format:show.format,
      start:show.start,end:show.end,price:show.price,minimumAge:show.minimumAge,audience:show.audience,
    }));
}
