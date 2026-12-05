import type { Entry, State } from "../kernel/state.js";
import { amount, blocked, DAY, id, isoDay, list, object, text, timestamp, unique } from "../kernel/validation.js";
import { siteDay } from "./ledger.js";

const ENTRY_TYPES=["payment","refund"] as const;

export interface DeskLine {
  order: string;
  kind: typeof ENTRY_TYPES[number];
  reference: string;
  cash: number;
  subsidy: number;
}

export interface DeskCount {
  id: string;
  source: string;
  site: string;
  day: number;
  at: number;
  supersedes: string | null;
  lines: DeskLine[];
}

function item(input: unknown): DeskLine {
  const value=object(input,["order","kind","reference","cash","subsidy"]);
  if(value.kind!=="payment" && value.kind!=="refund") {
    blocked("invalid_count_type","只能登记收款或退款");
  }
  return {
    order:id(value.order,"订单"),
    kind:value.kind,
    cash:amount(value.cash,"实收或实退"),
    subsidy:amount(value.subsidy,"补贴或补贴冲退"),
    reference:id(value.reference,"现场回执"),
  };
}

function pairKey(x: {kind: DeskLine["kind"]; order: string}) {
  return x.order+":"+x.kind;
}

export function importCount(s: State,input: unknown,site: string,at: number) {
  const data=object(input,["id","day","source","supersedes","lines"]);
  const day=timestamp(data.day,"办理日");
  const key=id(data.id,"对账批次");
  const source=text(data.source,"来源");
  siteDay(s,site,day);
  if(day+DAY>at || s.deskCounts.some(x=>x.id===key)) {
    blocked("count_not_importable","结算日结束后方可用新编号登记核对资料");
  }
  const prior=s.deskCounts.filter(x=>x.day===day && x.site===site).at(-1);
  const supersedes=data.supersedes==null ? null : id(data.supersedes,"上一版编号");
  if(supersedes!==(prior?.id??null) || (prior && at<prior.at)) {
    blocked("count_outdated","请基于本馆本日最新的对账登记补正");
  }
  const lines=list(data.lines,"现场回执",0,2000,item);
  unique(lines.map(line=>line.reference),"现场回执");
  unique(lines.map(pairKey),"订单收退款");
  const count:DeskCount={id:key,source,site,day,at,supersedes,lines};
  s.deskCounts.push(count);
  return {id:key,source,site,day,at,supersedes,count:lines.length};
}

function checkCount(entries: Entry[], count: DeskCount | undefined) {
  const expected=new Map(entries.map(row=>[pairKey(row),row]));
  const current=new Map(count?.lines.map(row=>[pairKey(row),row])??[]);
  const missing=[];
  const excessive=[];
  const differences=[];
  const matched=[];
  for(const [key,row] of expected) {
    const other=current.get(key);
    const cash=Math.abs(row.amount);
    const subsidy=Math.abs(row.sponsor);
    if(!other) {
      missing.push({ledger:row.no,order:row.order,kind:row.kind,cash,subsidy});
    } else if(cash!==other.cash || subsidy!==other.subsidy) {
      differences.push({ledger:row.no,order:row.order,kind:row.kind,reference:other.reference,
        expected:{cash,subsidy},reported:{cash:other.cash,subsidy:other.subsidy}});
    } else {
      matched.push({ledger:row.no,reference:other.reference});
    }
  }
  for(const [key,row] of current) {
    if(!expected.has(key)) {
      excessive.push(row);
    }
  }
  return {missing,excessive,differences,matched};
}

export function countHistory(s: State,site: string,day: number) {
  siteDay(s,site,day);
  return s.deskCounts.filter(x=>x.site===site && x.day===day).map(({lines,...head})=>({
    ...head,total:lines.length,
  }));
}

function aggregate(s: State,site: string,day: number) {
  const books=siteDay(s,site,day);
  const count=s.deskCounts.filter(x=>x.site===site && x.day===day).at(-1);
  const details=checkCount(books.rows,count);
  return {
    site,day,count:count?.id??null,reportedAt:count?.at??null,
    status:!count ? "pending" : details.missing.length+details.excessive.length+details.differences.length===0 ?
      "matched" : "requires_review",
    ledgers:books.rows.length,statements:books.statements.map(x=>x.id),
    ...details,
  };
}

export function reconciliation(s: State,day: number,onlySite?: string) {
  if(day!==isoDay(day)) {
    blocked("bad_business_day","对账须使用北京时间零点");
  }
  const sites=onlySite ? [onlySite] : [...new Set(s.screens.map(x=>x.site))].sort();
  return {day,reports:sites.map(x=>aggregate(s,x,day))};
}
