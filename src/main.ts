import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { acknowledge, createStatement, siteDay, statementDetail } from "./accounts/ledger.js";
import { auditFestival } from "./accounts/audit.js";
import { reconciliation, importCount, countHistory } from "./accounts/reconcile.js";
import { addCustomer, addPass, addVoucher, suspendPass } from "./booking/benefits.js";
import { displayedInventory } from "./booking/inventory.js";
import { itinerary, voidExpired, venueCloseout } from "./booking/operations.js";
import { confirm, createHold, customerRefund, orderView, releaseHold } from "./booking/orders.js";
import { joinQueue, myQueue, offer, withdraw } from "./booking/waiting.js";
import { doorCounts, scanTicket } from "./doors/admission.js";
import { createAccess, requireRole, type Operator, type Role } from "./kernel/access.js";
import { parseBody, queryAfter, queryLimit, queryTime, send, sendProblem } from "./kernel/http.js";
import { FestivalStore } from "./kernel/store.js";
import type { State } from "./kernel/state.js";
import { absent, DAY, forbidden, id, integer, invalid, isoDay, object, Problem, timestamp } from "./kernel/validation.js";
import { addBlackout, addScreen, draft, publicSchedule, publish, screenById, screening } from "./program/calendar.js";
import { crewBriefing } from "./program/briefing.js";
import { cancelShowing, finishShowing } from "./program/closure.js";
import { planningDesk } from "./program/planning.js";
import { addFilm, addGrant, revokeGrant } from "./program/licensing.js";
import { assignCopy, cueCheck, inspectCopy, materialStatus, receiveCopy, registerCopy, returnCopies, sendCopy } from "./program/materials.js";
import { rightsReport, screenReadiness } from "./program/readiness.js";
import {
  acceptRelocationHold,
  chooseRelocationSeats,
  confirmRelocation,
  createRelocation,
  customerRelocationView,
  readRelocation,
  refreshRelocation,
  refundRelocationOrder,
} from "./relocation/relocation.js";

interface Command {
  roles: Role[];
  run: (s: State, body: Record<string, unknown>, actor: Operator, at: number) => unknown;
  subject: string;
}

function command(
  roles: Role[], subject: string,
  run: Command["run"],
): Command {
  return { roles, subject, run };
}

const program: Role[] = ["program"];
const venue: Role[] = ["venue"];
const customer: Role[] = ["customer"];
const finance: Role[] = ["finance"];
const commandMap = new Map<string, Command>(Object.entries({
  "/program/films": command(program,"id",addFilm),
  "/program/grants": command(program,"id",addGrant),
  "/program/revoke": command(program,"id",(s,b)=>revokeGrant(s,b)),
  "/program/screens": command(program,"id",addScreen),
  "/program/blackouts": command(program,"screen",addBlackout),
  "/program/draft": command(program,"id",draft),
  "/program/publish": command(program,"id",(s,b,_,at)=>publish(s,onlyId(b),at)),
  "/program/cancel": command(program,"id",(s,b)=>cancelShowing(s,b)),
  "/program/relocations": command(program,"id",(s,b,a,at)=>createRelocation(s,b,a,at)),
  "/program/relocation": command(program,"id",(s,b,a,at)=>createRelocation(s,b,a,at)),
  "/program/relocate": command(program,"id",(s,b,a,at)=>createRelocation(s,b,a,at)),
  "/program/moves": command(program,"id",(s,b,a,at)=>createRelocation(s,b,a,at)),
  "/program/move": command(program,"id",(s,b,a,at)=>createRelocation(s,b,a,at)),
  "/program/relocation/preview": command(program,"id",(s,b,a,at)=>createRelocation(s,b,a,at)),
  "/program/relocations/preview": command(program,"id",(s,b,a,at)=>createRelocation(s,b,a,at)),
  "/program/relocation-preview": command(program,"id",(s,b,a,at)=>createRelocation(s,b,a,at)),
  "/program/hall-change": command(program,"id",(s,b,a,at)=>createRelocation(s,b,a,at)),
  "/program/relocation/confirm": command(program,"id",(s,b,a,at)=>confirmRelocation(s,b,a,at)),
  "/program/relocations/confirm": command(program,"id",(s,b,a,at)=>confirmRelocation(s,b,a,at)),
  "/program/relocation-confirm": command(program,"id",(s,b,a,at)=>confirmRelocation(s,b,a,at)),
  "/program/move/confirm": command(program,"id",(s,b,a,at)=>confirmRelocation(s,b,a,at)),
  "/program/hall-change/confirm": command(program,"id",(s,b,a,at)=>confirmRelocation(s,b,a,at)),
  "/program/relocation/refresh": command(program,"id",(s,b,_,at)=>refreshRelocation(s,b,at)),
  "/program/relocations/refresh": command(program,"id",(s,b,_,at)=>refreshRelocation(s,b,at)),
  "/program/relocation-refresh": command(program,"id",(s,b,_,at)=>refreshRelocation(s,b,at)),
  "/program/move/refresh": command(program,"id",(s,b,_,at)=>refreshRelocation(s,b,at)),
  "/program/customers": command(program,"id",addCustomer),
  "/program/passes": command(program,"id",addPass),
  "/program/suspend-pass": command(program,"id",(s,b,_,at)=>suspendPass(s,onlyId(b),at)),
  "/program/vouchers": command(program,"id",addVoucher),
  "/program/copies": command(program,"id",registerCopy),
  "/venue/inspect": command(venue,"copy",(s,b,a)=>inspectCopy(s,b,a.id)),
  "/venue/send": command(venue,"copy",(s,b,a)=>sendCopy(s,b,a.id)),
  "/venue/receive": command(venue,"copy",(s,b,a)=>receiveCopy(s,b,a.id)),
  "/venue/assign": command(venue,"session",(s,b,a)=>assignCopy(s,b,a.id)),
  "/venue/cue": command(venue,"session",(s,b,a)=>cueCheck(s,b,a.id)),
  "/venue/return": command(venue,"@actor",(s,b,a)=>returnCopies(s,b,a.id)),
  "/venue/finish": command(venue,"id",(s,b,a,at)=>finishShowing(s,siteShow(s,a,onlyId(b)).id,at)),
  "/venue/offer": command(venue,"session",(s,b,a,at)=>{
    const data=object(b,["session","limit"]);
    return offer(s,siteShow(s,a,id(data.session,"场次")).id,at,integer(data.limit,"最多发出",1,50));
  }),
  "/venue/expire": command(venue,"session",(s,b,a,at)=>{
    const data=object(b,["session"]);
    return voidExpired(s,siteShow(s,a,id(data.session,"场次")).id,at);
  }),
  "/venue/scan": command(venue,"session",(s,b,a)=>scanTicket(s,b,a.id)),
  "/venue/counts": command(venue,"@actor",(s,b,a,at)=>importCount(s,b,a.id,at)),
  "/venue/acknowledge": command(venue,"id",(s,b,a,at)=>acknowledge(s,onlyId(b),a.id,at)),
  "/self/hold": command(customer,"session",(s,b,a)=>createHold(s,b,a.id)),
  "/self/release": command(customer,"id",(s,b,a,at)=>releaseHold(s,onlyId(b),a.id,at)),
  "/self/order": command(customer,"id",(s,b,a)=>confirm(s,b,a.id)),
  "/self/refund": command(customer,"id",(s,b,a)=>customerRefund(s,b,a.id)),
  "/self/relocation/choose": command(customer,"id",(s,b,a,at)=>chooseRelocationSeats(s,b,a.id,at)),
  "/self/relocations/choose": command(customer,"id",(s,b,a,at)=>chooseRelocationSeats(s,b,a.id,at)),
  "/self/relocation-choose": command(customer,"id",(s,b,a,at)=>chooseRelocationSeats(s,b,a.id,at)),
  "/self/relocation/select": command(customer,"id",(s,b,a,at)=>chooseRelocationSeats(s,b,a.id,at)),
  "/self/relocations/select": command(customer,"id",(s,b,a,at)=>chooseRelocationSeats(s,b,a.id,at)),
  "/self/relocation-select": command(customer,"id",(s,b,a,at)=>chooseRelocationSeats(s,b,a.id,at)),
  "/self/move/choose": command(customer,"id",(s,b,a,at)=>chooseRelocationSeats(s,b,a.id,at)),
  "/self/relocation/refund": command(customer,"id",(s,b,a,at)=>refundRelocationOrder(s,b,a.id,at)),
  "/self/relocations/refund": command(customer,"id",(s,b,a,at)=>refundRelocationOrder(s,b,a.id,at)),
  "/self/relocation-refund": command(customer,"id",(s,b,a,at)=>refundRelocationOrder(s,b,a.id,at)),
  "/self/relocation/cancel": command(customer,"id",(s,b,a,at)=>refundRelocationOrder(s,b,a.id,at)),
  "/self/relocations/cancel": command(customer,"id",(s,b,a,at)=>refundRelocationOrder(s,b,a.id,at)),
  "/self/move/refund": command(customer,"id",(s,b,a,at)=>refundRelocationOrder(s,b,a.id,at)),
  "/self/relocation/accept": command(customer,"id",(s,b,a,at)=>acceptRelocationHold(s,b,a.id,at)),
  "/self/relocations/accept": command(customer,"id",(s,b,a,at)=>acceptRelocationHold(s,b,a.id,at)),
  "/self/relocation-accept": command(customer,"id",(s,b,a,at)=>acceptRelocationHold(s,b,a.id,at)),
  "/self/move/accept": command(customer,"id",(s,b,a,at)=>acceptRelocationHold(s,b,a.id,at)),
  "/self/wait": command(customer,"session",(s,b,a)=>joinQueue(s,b,a.id)),
  "/self/withdraw": command(customer,"id",(s,b,a,at)=>withdraw(s,onlyId(b),a.id,at)),
  "/finance/statement": command(finance,"id",(s,b,_,at)=>{
    const data=object(b,["id","site","day"]);
    return createStatement(s,id(data.id,"清单"),id(data.site,"场馆"),timestamp(data.day,"结算日"),at);
  }),
}));

const liveTime = new Set([
  "/program/revoke","/program/cancel","/venue/inspect","/venue/send","/venue/receive",
  "/venue/assign","/venue/cue","/venue/return","/venue/scan","/self/hold",
  "/self/order","/self/refund","/self/wait",
]);

function onlyId(b: unknown) {
  return id(object(b,["id"]).id,"编号");
}

function siteShow(s: State,a: Operator,key: string) {
  const show=screening(s,key);
  if(screenById(s,show.screen).site!==a.id) {
    forbidden("只能办理本馆场次");
  }
  return show;
}

function dateRange(query: URLSearchParams, now: number) {
  const from=queryTime(query,"from",isoDay(now));
  const until=queryTime(query,"until",from+DAY);
  if(until<=from || until-from>31*DAY) {
    invalid("日期区间须大于零且最多 31 天");
  }
  return {from,until};
}

function queryId(query: URLSearchParams,key: string) {
  return id(query.get(key),key);
}

function optId(query: URLSearchParams,key: string) {
  return query.has(key) ? queryId(query,key) : undefined;
}

function publicRead(path: string,s: State,query: URLSearchParams,now: number) {
  if(path==="/schedule") {
    const {from,until}=dateRange(query,now);
    return {screenings:publicSchedule(s,from,until,optId(query,"city"))};
  }
  if(path==="/inventory") {
    const show=screening(s,queryId(query,"session"));
    if(show.status!=="published") {
      absent("已公开场次");
    }
    const stock=displayedInventory(s,show,now);
    return stock.open ? stock : {...stock,free: [],standing: null};
  }
  return undefined;
}

function staffRead(path: string,a: Operator,s: State,query: URLSearchParams,now: number,store: FestivalStore): unknown {
  switch(path) {
    case "/program/rights":
      requireRole(a,program);
      return rightsReport(s,queryId(query,"film"));
    case "/program/planning": {
      requireRole(a,program);
      const {from,until}=dateRange(query,now);
      return planningDesk(s,from,until,optId(query,"city"));
    }
    case "/venue/materials":
      requireRole(a,venue);
      return materialStatus(s,a.id);
    case "/venue/readiness": {
      requireRole(a,venue);
      const {from,until}=dateRange(query,now);
      return screenReadiness(s,a.id,now,from,until);
    }
    case "/venue/briefing": {
      requireRole(a,venue);
      const {from,until}=dateRange(query,now);
      return crewBriefing(s,a.id,from,until,now);
    }
    case "/venue/doors":
      requireRole(a,venue);
      return doorCounts(s,siteShow(s,a,queryId(query,"session")).id,a.id);
    case "/venue/closeout":
      requireRole(a,venue);
      return venueCloseout(s,a.id,queryTime(query,"day",isoDay(now)),now);
    case "/venue/counts":
      requireRole(a,venue);
      return countHistory(s,a.id,queryTime(query,"day",isoDay(now)));
    case "/self/order":
      requireRole(a,customer);
      return orderView(s,queryId(query,"id"),a.id);
    case "/self/queue":
      requireRole(a,customer);
      return myQueue(s,a.id,now);
    case "/self/itinerary": {
      requireRole(a,customer);
      const {from,until}=dateRange(query,now);
      return itinerary(s,a.id,from,until,now);
    }
    case "/finance/day":
      requireRole(a,finance);
      return siteDay(s,queryId(query,"site"),queryTime(query,"day",isoDay(now)));
    case "/finance/reconciliation":
      requireRole(a,finance);
      return reconciliation(s,queryTime(query,"day",isoDay(now)),optId(query,"site"));
    case "/finance/audit":
      requireRole(a,finance);
      return auditFestival(s,now);
    case "/finance/statement": {
      requireRole(a,["venue","finance"]);
      const detail=statementDetail(s,queryId(query,"id"));
      if(a.role==="venue" && detail.statement.site!==a.id) {
        forbidden("清单属于另一场馆");
      }
      return detail;
    }
    case "/program/history":
      requireRole(a,["program","finance"]);
      return store.activity(queryId(query,"subject"),queryAfter(query),queryLimit(query));
    case "/program/relocation":
    case "/program/relocations":
    case "/program/relocation-plan":
    case "/program/relocation-plans":
    case "/program/move":
    case "/program/moves":
    case "/program/hall-change":
      requireRole(a,program);
      return readRelocation(s,queryId(query,"id"),now);
    case "/self/relocation":
    case "/self/relocations":
    case "/self/relocation-plan":
    case "/self/move":
    case "/self/moves":
    case "/self/hall-change":
      requireRole(a,customer);
      return customerRelocationView(s,a.id,now);
    default:
      absent("接口");
  }
}

export function application(options: {store: FestivalStore; credentials: unknown; clock?: () => number}) {
  const authenticate=createAccess(options.credentials);
  const now=options.clock??Date.now;
  const {store}=options;
  return createServer({requestTimeout:15000,headersTimeout:10000},async(req,res)=>{
    try {
      const url=new URL(req.url??"/","http://localhost");
      const path=url.pathname.length>1 ? url.pathname.replace(/\/$/,"") : url.pathname;
      const at=timestamp(now(),"服务器时钟");
      if(req.method==="GET") {
        if(path==="/health") {
          send(res,200,{ok:true,revision:store.read().revision});
          return;
        }
        const state=store.read();
        const value=publicRead(path,state,url.searchParams,at);
        send(res,200,value??staffRead(path,authenticate(req.headers.authorization),state,url.searchParams,at,store));
        return;
      }
      if(req.method!=="POST") {
        res.setHeader("Allow","GET, POST");
        throw new Problem(405,"method","此服务仅使用 GET 或 POST");
      }
      const route=commandMap.get(path);
      if(!route) {
        absent("接口");
      }
      const actor=authenticate(req.headers.authorization);
      requireRole(actor,route.roles);
      const key=id(req.headers["idempotency-key"],"Idempotency-Key");
      const body=object(await parseBody(req));
      if(Object.hasOwn(body,"at")) {
        invalid("在线办理时间由服务端记录");
      }
      const value=store.write({actor:actor.role+":"+actor.id,operation:path,key,body,at},state=>{
        const subject=route.subject==="@actor" ? actor.id : id(body[route.subject],route.subject);
        const fields=liveTime.has(path) ? {...body,at} : body;
        return {subject,value:route.run(state,fields,actor,at)};
      });
      send(res,value.replay ? 200 : 201,value);
    } catch(err) {
      sendProblem(res,err);
    }
  });
}

function main() {
  const file=process.env.FESTIVAL_CREDENTIALS;
  const address=process.env.HOST??"127.0.0.1";
  if(!file && !["127.0.0.1","::1","localhost"].includes(address)) {
    throw new Error("对外提供服务前须配置凭据文件");
  }
  const credentials=file ? JSON.parse(readFileSync(file,"utf8")) : [];
  const port=integer(Number(process.env.PORT??4173),"PORT",0,65535);
  const store=new FestivalStore(process.env.FESTIVAL_DB??"festival.sqlite");
  try {
    const server=application({store,credentials});
    server.on("error",error=>{
      console.error(error.message);
      store.close();
      process.exitCode=1;
    });
    server.listen(port,address,()=>console.log("Festival program office is listening"));
    for(const signal of ["SIGINT","SIGTERM"] as const) {
      process.once(signal,()=>server.close(()=>store.close()));
    }
  } catch(error) {
    store.close();
    throw error;
  }
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  main();
}
