import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { application } from "../src/main.js";
import { FestivalStore } from "../src/kernel/store.js";
import { DAY, MINUTE } from "../src/kernel/validation.js";

export const day = Date.parse("2026-12-09T00:00:00+08:00");
export const sale = day+8*60*MINUTE;
export const show = day+18*60*MINUTE;
export const lastSale = show-40*MINUTE;
export const end = show+60*MINUTE;
export const nextDay = day+DAY;
export const digest = "b".repeat(64);
const principals = {
  program:["office","program"],
  finance:["finance-desk","finance"],
  north:["north-site","venue"],
  south:["south-site","venue"],
  partner:["partner-site","venue"],
  alice:["alice","customer"],
  bob:["bob","customer"],
  carol:["carol","customer"],
  dai:["dai","customer"],
  erin:["erin","customer"],
} as const;

export type Principal=keyof typeof principals;
type Document=Record<string,unknown>;

function credential(name: Principal) {
  const [id,role]=principals[name];
  return {id,role,token:"fixture-credential-sample-"+name};
}

const credentials=(Object.keys(principals) as Principal[]).map(credential);
type Transport = {status:number; body:any};
type Request = {
  actor?: Principal;
  key?: string;
  data?: unknown;
  raw?: string;
  method?: string;
  headers?: Record<string,string>;
};

export async function station() {
  const directory=mkdtempSync(join(tmpdir(),"festival-office-"));
  let now=sale-MINUTE;
  let store:FestivalStore;
  let server:ReturnType<typeof application>;
  let root="";
  let serial=0;

  async function open() {
    store=new FestivalStore(join(directory,"test.db"));
    server=application({store,credentials,clock:()=>now});
    server.listen(0,"127.0.0.1");
    await once(server,"listening");
    root="http://127.0.0.1:"+(server.address() as AddressInfo).port;
  }
  async function stop() {
    if(server.listening) {
      await new Promise<void>((resolve,reject)=>server.close(err=>err ? reject(err) : resolve()));
    }
    store.close();
  }
  async function close() {
    await stop();
    rmSync(directory,{recursive:true,force:true});
  }
  async function request(path: string, opts: Request={}):Promise<Transport> {
    const headers={...opts.headers};
    if(opts.actor) {
      headers.Authorization="Bearer "+credential(opts.actor).token;
    }
    if(opts.key!==undefined) {
      headers["Idempotency-Key"]=opts.key;
    }
    const payload=opts.data===undefined ? opts.raw : JSON.stringify(opts.data);
    if(opts.data!==undefined) {
      headers["Content-Type"]="application/json";
    }
    const response=await fetch(root+path,{method:opts.method??(payload!==undefined ? "POST" : "GET"),body:payload,headers});
    return {status:response.status,body:await response.json()};
  }
  async function post(path: string,actor: Principal,data: Document,key="call-"+ ++serial) {
    return request(path,{actor,key,data});
  }
  async function apply(path:string,actor:Principal,data:Document,key?:string):Promise<any> {
    const response=await post(path,actor,data,key);
    assert.equal(response.status,201,JSON.stringify(response.body));
    assert.equal(response.body.replay,false);
    return response.body.data;
  }
  async function read(path:string,actor?:Principal):Promise<any> {
    const response=await request(path,{actor});
    assert.equal(response.status,200,JSON.stringify(response.body));
    return response.body;
  }
  async function reject(path:string,actor:Principal,data:Document,code:string,status=409) {
    const response=await post(path,actor,data);
    assert.equal(response.status,status,JSON.stringify(response.body));
    assert.equal(response.body.error,code);
    return response.body;
  }
  await open();
  return {
    close,request,post,apply,read,reject,
    advance(at:number) {assert.ok(at>=now);now=at;},
    async reopen() {await stop();await open();},
  };
}

export type Office=Awaited<ReturnType<typeof station>>;

const seats=[
  {id:"A1",kind:"regular",row:"A",column:1},
  {id:"A2",kind:"regular",row:"A",column:2},
  {id:"A3",kind:"regular",row:"A",column:3},
  {id:"B1",kind:"accessible",row:"B",column:1,pair:"B2"},
  {id:"B2",kind:"companion",row:"B",column:2,pair:"B1"},
];

export async function northRoom(office: Office) {
  await office.apply("/program/screens","program",{
    id:"north-room",city:"haikou",site:"north-site",title:"海口一厅",kind:"indoor",standing:0,turnover:15,seats,
  });
}
export async function southRoom(office: Office) {
  await office.apply("/program/screens","program",{
    id:"south-room",city:"sanya",site:"south-site",title:"三亚室外点",kind:"outdoor",standing:3,turnover:20,seats:[],
  });
}

// 海口同城合作影院：厅图与旧厅完全不同，含一组相邻无障碍/陪同位和若干普通连座。
export const partnerSeats = [
  {id:"D1",kind:"accessible",row:"D",column:1,pair:"D2"},
  {id:"D2",kind:"companion",row:"D",column:2,pair:"D1"},
  {id:"D3",kind:"regular",row:"D",column:3},
  {id:"D4",kind:"regular",row:"D",column:4},
  {id:"D5",kind:"regular",row:"D",column:5},
  {id:"D6",kind:"regular",row:"D",column:6},
  {id:"E1",kind:"regular",row:"E",column:1},
  {id:"E2",kind:"regular",row:"E",column:2},
  {id:"E3",kind:"regular",row:"E",column:3},
  {id:"E4",kind:"regular",row:"E",column:4},
  {id:"E5",kind:"regular",row:"E",column:5},
  {id:"E6",kind:"regular",row:"E",column:6},
];

export async function partnerRoom(office: Office, overrides: Document = {}) {
  await office.apply("/program/screens","program",{
    id:"partner-room",city:"haikou",site:"partner-site",title:"海口合作影院",
    kind:"indoor",standing:0,turnover:10,seats:partnerSeats,
    ...overrides,
  });
}

export const pairlessSeats = [
  {id:"C1",kind:"regular",row:"C",column:1},
  {id:"C2",kind:"regular",row:"C",column:2},
  {id:"C3",kind:"regular",row:"C",column:3},
  {id:"C4",kind:"regular",row:"C",column:4},
  {id:"C5",kind:"regular",row:"C",column:5},
  {id:"C6",kind:"regular",row:"C",column:6},
];

export async function catalogue(office: Office) {
  await northRoom(office);
  await southRoom(office);
  await office.apply("/program/films","program",{
    id:"tides",title:"候潮的人",minutes:60,rightsHolder:"海湾纪录片工作室",
  });
  await office.apply("/program/grants","program",{
    id:"license",film:"tides",cities:["haikou","sanya"],audiences:["public","industry","outdoor"],
    start:day,end:nextDay+DAY,formats:["original","subtitled"],maxShows:8,minimumAge:16,
  });
  for(const [id,age] of [["alice",28],["bob",31],["carol",17],["dai",15]]) {
    await office.apply("/program/customers","program",{id,age});
  }
}

export function showInput(id="s1",overrides: Document={}) {
  return {
    id,film:"tides",screen:"north-room",format:"original",audience:"public",
    start:show,saleStart:sale,saleEnd:lastSale,price:3500,...overrides,
  };
}

export async function scheduled(office: Office) {
  await catalogue(office);
  await office.apply("/program/draft","program",showInput());
  await office.apply("/program/publish","program",{id:"s1"});
}

export function reserve(id:string,customer:Principal,seat:string[],overrides: Document={}) {
  return {id,session:"s1",customer,quantity:seat.length,seats:seat,...overrides};
}

export function order(id:string,hold:string,paid:number) {
  return {id,hold,paid,paymentReference:paid ? "bank-"+id : null};
}

export function gate(id:string,ticket:string,entrance="north",session="s1") {
  return {id,ticket,session,entrance};
}
