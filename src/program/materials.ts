import type { Session, State } from "../kernel/state.js";
import { blocked, get, id, integer, list, MINUTE, object, select, text, timestamp, unique, yesNo } from "../kernel/validation.js";
import { screenById, screening } from "./calendar.js";

export interface Copy {
  id: string;
  film: string;
  format: Session["format"];
  location: string;
  state: "preparing" | "ready" | "held" | "returned";
  externalReference: string;
  inspectedAt: number | null;
  checksum: string;
}
export interface Delivery {
  id: string;
  copy: string;
  from: string;
  to: string;
  sentAt: number;
  receivedAt: number | null;
  circuit: string;
}
export interface Assignment {
  session: string;
  copy: string;
  assignedAt: number;
  checkedAt: number | null;
  feedback: string | null;
  releasedAt: number | null;
}

function checksum(input: unknown): string {
  const value=text(input,"摘要",64);
  if(!/^[0-9a-f]{64}$/.test(value)) {
    blocked("bad_checksum","摘要须使用小写十六进制 SHA-256");
  }
  return value;
}

export function registerCopy(s: State,input: unknown): Copy {
  const d=object(input,["id","film","format","location","externalReference","checksum"]);
  const key=id(d.id,"拷贝");
  const film=get(s.films,x=>x.id===id(d.film,"影片"),"影片");
  const place=id(d.location,"所在场馆");
  if(!s.screens.some(x=>x.site===place) || s.copies.some(x=>x.id===key)) {
    blocked("copy_registration","场馆未登记或拷贝编号已使用");
  }
  const row:Copy={id:key,film:film.id,format:select(d.format,["subtitled","original","described"],"版本"),
    location:place,state:"preparing",externalReference:text(d.externalReference,"交付编号"),
    checksum:checksum(d.checksum),inspectedAt:null};
  s.copies.push(row);
  return row;
}

export function inspectCopy(s: State,input: unknown,site: string): Copy {
  const d=object(input,["copy","at","checksum","passed"]);
  const copy=get(s.copies,x=>x.id===id(d.copy,"拷贝"),"拷贝");
  const at=timestamp(d.at,"检查时点");
  if(copy.location!==site || copy.state==="returned" ||
    s.deliveries.some(x=>x.copy===copy.id && x.receivedAt===null) ||
    s.assignments.some(x=>x.copy===copy.id && x.checkedAt!==null && x.releasedAt===null)) {
    blocked("copy_uninspectable","在途、退还或正在放映使用的拷贝无法在此验收");
  }
  if(copy.inspectedAt!==null && at<copy.inspectedAt) {
    blocked("old_copy_check","检查时点早于已核查资料");
  }
  const passed=yesNo(d.passed,"检查结果");
  const matching=checksum(d.checksum)===copy.checksum;
  copy.state=passed && matching ? "ready" : "held";
  copy.inspectedAt=at;
  return copy;
}

export function sendCopy(s: State,input: unknown,site: string): Delivery {
  const d=object(input,["id","copy","to","at","circuit"]);
  const copy=get(s.copies,x=>x.id===id(d.copy,"拷贝"),"拷贝");
  const key=id(d.id,"交接");
  const target=id(d.to,"目标场馆");
  const at=timestamp(d.at,"交出");
  if(copy.location!==site || site===target || !s.screens.some(x=>x.site===target) ||
      copy.state==="returned" || s.deliveries.some(x=>x.id===key || x.copy===copy.id && x.receivedAt===null)) {
    blocked("cannot_send_copy","拷贝不在本馆、存在未完成交接或目的场馆无效");
  }
  if(copy.inspectedAt!==null && at<copy.inspectedAt) {
    blocked("bad_handover_time","交接时间早于既有验收");
  }
  if(s.assignments.some(x=>x.copy===copy.id && x.releasedAt===null)) {
    blocked("copy_assigned","先释放占用此拷贝的场次");
  }
  const transfer={id:key,copy:copy.id,from:site,to:target,sentAt:at,receivedAt:null,
    circuit:text(d.circuit,"运送凭证")};
  s.deliveries.push(transfer);
  return transfer;
}

export function receiveCopy(s: State,input: unknown,site: string) {
  const d=object(input,["id","copy","at"]);
  const transfer=get(s.deliveries,x=>x.id===id(d.id,"交接"),"交接");
  const copy=get(s.copies,x=>x.id===id(d.copy,"拷贝"),"拷贝");
  const at=timestamp(d.at,"接收");
  if(transfer.to!==site || transfer.copy!==copy.id || transfer.receivedAt!==null || at<transfer.sentAt) {
    blocked("cannot_receive_copy","拷贝、收件场馆或交接时点不相符");
  }
  transfer.receivedAt=at;
  copy.location=site;
  copy.state="preparing";
  copy.inspectedAt=null;
  return {transfer,copy};
}

export function assignCopy(s: State,input: unknown,site: string) {
  const d=object(input,["session","copy","at"]);
  const show=screening(s,id(d.session,"场次"));
  const copy=get(s.copies,x=>x.id===id(d.copy,"拷贝"),"拷贝");
  const at=timestamp(d.at,"分配");
  if(screenById(s,show.screen).site!==site || copy.location!==site ||
      copy.film!==show.film || copy.format!==show.format || show.status!=="published" ||
      copy.inspectedAt===null || at<copy.inspectedAt || at>=show.start || copy.state!=="ready" ||
      s.deliveries.some(x=>x.copy===copy.id && x.receivedAt===null)) {
    blocked("cannot_assign_copy","拷贝当前无法用于此场次");
  }
  const nearby=s.assignments.filter(x=>x.releasedAt===null);
  if(nearby.some(x=>x.session===show.id)) {
    blocked("show_has_copy","该场次已有分配");
  }
  for(const entry of nearby.filter(x=>x.copy===copy.id)) {
    const other=screening(s,entry.session);
    if(show.start<other.end+20*MINUTE && other.start<show.end+20*MINUTE) {
      blocked("copy_overlap","同一拷贝的使用与回收时间重叠",{with:other.id});
    }
  }
  const result:Assignment={session:show.id,copy:copy.id,assignedAt:at,checkedAt:null,feedback:null,releasedAt:null};
  s.assignments.push(result);
  return result;
}

export function cueCheck(s: State,input: unknown,site: string) {
  const d=object(input,["session","at","duration","notes"]);
  const show=screening(s,id(d.session,"场次"));
  const at=timestamp(d.at,"试放时点");
  const assign=get(s.assignments,x=>x.session===show.id && x.releasedAt===null,"拷贝分配");
  const copy=get(s.copies,x=>x.id===assign.copy,"拷贝");
  const duration=integer(d.duration,"试放分钟",1,360);
  if(site!==screenById(s,show.screen).site || copy.state!=="ready" || copy.location!==site ||
      at<assign.assignedAt || at>show.start || duration*MINUTE!==show.end-show.start) {
    blocked("cannot_cue","试放资料、时点或时长不合约");
  }
  assign.checkedAt=at;
  assign.feedback=text(d.notes,"试放登记");
  return assign;
}

export function releaseCopies(s: State,show: Session,at: number,force: boolean) {
  const released=[];
  for(const assignment of s.assignments.filter(x=>x.session===show.id && x.releasedAt===null)) {
    if(!force && at<show.end) {
      blocked("copy_in_use","放映结束前不能正常归还已用拷贝");
    }
    assignment.releasedAt=at;
    released.push(assignment);
  }
  return released;
}

export function materialStatus(s: State,site: string) {
  function related(copy: Copy) {
    return copy.location===site || s.deliveries.some(x=>x.copy===copy.id && x.to===site && x.receivedAt===null);
  }
  const copies=s.copies.filter(related);
  const IDs=new Set(copies.map(x=>x.id));
  return {
    site,copies,
    enRoute:s.deliveries.filter(x=>IDs.has(x.copy) && x.receivedAt===null),
    assignments:s.assignments.filter(x=>IDs.has(x.copy) && x.releasedAt===null),
  };
}

export function returnCopies(s: State,input: unknown,site: string) {
  const d=object(input,["copies","at"]);
  const keys=unique(list(d.copies,"拷贝",1,30,x=>id(x,"拷贝")),"拷贝");
  const at=timestamp(d.at,"归还时点");
  const copies=keys.map(key=>get(s.copies,x=>x.id===key,"拷贝"));
  for(const copy of copies) {
    if(copy.location!==site || copy.state==="returned" ||
        s.assignments.some(x=>x.copy===copy.id && x.releasedAt===null) ||
        s.deliveries.some(x=>x.copy===copy.id && x.receivedAt===null) ||
        (copy.inspectedAt!==null && at<copy.inspectedAt)) {
      blocked("cannot_return_copy","拷贝不再归本馆保管或尚有未完成交接");
    }
    copy.state="returned";
  }
  return {site,at,copies};
}
