import { FORMATS, TYPES } from "../kernel/state.js";
import type { Film, Grant, Screen, Session, State } from "../kernel/state.js";
import { blocked, get, id, integer, interval, list, object, select, text, timestamp, unique } from "../kernel/validation.js";

export function addFilm(s: State, input: unknown): Film {
  const data = object(input, ["id","title","minutes","rightsHolder"]);
  const film = {
    id: id(data.id,"影片"),
    title: text(data.title,"片名"),
    minutes: integer(data.minutes,"片长",1,360),
    rightsHolder: text(data.rightsHolder,"授权方"),
  };
  if (s.films.some(row => row.id === film.id)) {
    blocked("film_exists","片目已登记");
  }
  s.films.push(film);
  return film;
}

export function addGrant(s: State, input: unknown): Grant {
  const data = object(input, ["id","film","cities","audiences","formats","start","end","maxShows","minimumAge"]);
  const number = id(data.id,"合同");
  if (s.grants.some(row => row.id === number)) {
    blocked("grant_exists","授权编号已有记录");
  }
  const film = get(s.films,x => x.id === id(data.film,"影片"),"影片");
  const window = interval(data.start,data.end);
  const grant: Grant = {
    id: number,
    film: film.id,
    cities: unique(list(data.cities,"授权城市",1,40,(x) => id(x,"城市")),"城市"),
    audiences: unique(list(data.audiences,"放映类别",1,3,(x) => select(x,TYPES,"类别")),"放映类别"),
    formats: unique(list(data.formats,"支持版本",1,3,(x) => select(x,FORMATS,"版本")),"版本"),
    start: window.start,
    end: window.end,
    maxShows: integer(data.maxShows,"最多场次",1,1000),
    minimumAge: integer(data.minimumAge,"最低年龄",0,21),
    cancelledAt: null,
  };
  s.grants.push(grant);
  return grant;
}

export function grantUsage(s: State, grantId: string) {
  const g = get(s.grants,x => x.id === grantId,"授权");
  const rows = s.sessions.filter(x => x.grant === g.id && (x.status === "published" || x.status === "finished"));
  return { grant: g, rows: rows.map(row => row.id), remaining: g.maxShows - rows.length };
}

export function matchingGrants(s: State, show: Session, venue: Screen) {
  return s.grants.filter(x => x.film === show.film && x.cities.includes(venue.city)
    && x.audiences.includes(show.audience) && x.formats.includes(show.format)
    && x.start <= show.start && x.end >= show.end && (x.cancelledAt === null || x.cancelledAt >= show.end));
}

export function attachGrant(s: State, show: Session, venue: Screen): Grant {
  const options = matchingGrants(s,show,venue).sort((a,b) => a.end-b.end || a.id.localeCompare(b.id));
  for (const item of options) {
    const { remaining } = grantUsage(s,item.id);
    if (remaining > 0) {
      return item;
    }
  }
  blocked("no_rights","没有覆盖场次时段、城市、版本和观众范围的可用授权",
    { session: show.id, grantOptions: options.map(x => x.id) });
}

export function revokeGrant(s: State, input: unknown) {
  const data = object(input,["id","at"]);
  const grant = get(s.grants,row => row.id === id(data.id,"授权"),"授权");
  const at = timestamp(data.at,"撤回时间");
  if (grant.cancelledAt !== null) {
    blocked("grant_revoked","该授权已撤回");
  }
  const protectedShows = s.sessions.filter(row => row.grant === grant.id
    && row.status === "published" && row.end > at);
  if (protectedShows.length) {
    blocked("live_grant","先办理未完成的已公布场次",{ sessions: protectedShows.map(row => row.id) });
  }
  grant.cancelledAt = at;
  return grant;
}
