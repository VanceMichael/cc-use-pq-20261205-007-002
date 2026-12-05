import { screenById, screening } from "../program/calendar.js";
import type { Order, State, Statement } from "../kernel/state.js";
import { blocked, DAY, get, isoDay } from "../kernel/validation.js";

export function ledger(s: State, order: Order, at: number, kind: "payment"|"refund") {
  const show=screening(s,order.session);
  const site=screenById(s,show.screen).site;
  const sign=kind==="payment" ? 1 : -1;
  const entry={
    no:s.entries.length+1,site,session:show.id,order:order.id,kind,
    amount:order.paid*sign,sponsor:order.discount*sign,at,statement:null,
  };
  s.entries.push(entry);
  return entry;
}

function totals(rows: State["entries"]) {
  return rows.reduce((sum,row)=>({amount:sum.amount+row.amount,sponsor:sum.sponsor+row.sponsor}),
    {amount:0,sponsor:0});
}

export function siteDay(s: State,site: string,day: number) {
  if(day!==isoDay(day) || !s.screens.some(x=>x.site===site)) {
    blocked("bad_business_day","结算须使用已登记场馆与北京时间零点");
  }
  const rows=s.entries.filter(row=>row.site===site && day<=row.at && row.at<day+DAY);
  const pending=rows.filter(row=>row.statement===null);
  const statements=s.statements.filter(row=>row.site===site && row.day===day);
  return {site,day,rows,statements,pending:totals(pending),full:totals(rows)};
}

export function createStatement(s: State, key: string, site: string, day: number, at: number) {
  if(at<day+DAY || s.statements.some(x=>x.id===key)) {
    blocked("not_closed","只可在结算日结束后以未使用的编号出清单");
  }
  const rows=siteDay(s,site,day).rows.filter(row=>row.statement===null);
  if(!rows.length) {
    blocked("nothing_to_close","没有未出单的收退款");
  }
  const statement:Statement={id:key,site,day,entryNumbers:rows.map(x=>x.no),...totals(rows),createdAt:at,acknowledgedAt:null};
  for(const row of rows) {
    row.statement=key;
  }
  s.statements.push(statement);
  return statement;
}

export function statementDetail(s: State, id: string) {
  const statement=get(s.statements,x=>x.id===id,"清单");
  const rows=s.entries.filter(x=>x.statement===statement.id);
  const amount=totals(rows);
  const correct=rows.length===statement.entryNumbers.length && rows.every((x,i)=>x.no===statement.entryNumbers[i] &&
    x.site===statement.site && isoDay(x.at)===statement.day)
    && amount.amount===statement.amount && amount.sponsor===statement.sponsor;
  return {statement,entries:rows,correct};
}

export function acknowledge(s: State,id: string,site: string,at: number) {
  const report=statementDetail(s,id);
  if(site!==report.statement.site || at<report.statement.createdAt || !report.correct) {
    blocked("cannot_acknowledge","清单与场馆、账期或明细不符");
  }
  if(report.statement.acknowledgedAt===null) {
    report.statement.acknowledgedAt=at;
  }
  return report;
}
