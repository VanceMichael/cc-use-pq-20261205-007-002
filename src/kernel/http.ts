import type { IncomingMessage, ServerResponse } from "node:http";
import { integer, invalid, MAX_DATE, Problem, timestamp } from "./validation.js";

const BODY_MAX=256*1024;

export function send(res: ServerResponse,status: number,value: unknown) {
  const json=Buffer.from(JSON.stringify(value),"utf8");
  res.writeHead(status,{
    "Content-Type":"application/json; charset=utf-8",
    "Content-Length":json.length,
    "Cache-Control":"no-store",
  });
  res.end(json);
}

export function sendProblem(res: ServerResponse,error: unknown) {
  if(error instanceof Problem) {
    send(res,error.status,{error:error.code,message:error.message,details:error.details});
    return;
  }
  if(error instanceof Error && /database is (?:locked|busy)/i.test(error.message)) {
    res.setHeader("Retry-After","1");
    send(res,503,{error:"storage_busy",message:"请用相同办理凭据重试"});
    return;
  }
  console.error(error instanceof Error ? error.message : "未识别的服务异常");
  send(res,500,{error:"internal",message:"办理请求未成功"});
}

export async function parseBody(req: IncomingMessage): Promise<unknown> {
  if(!/^application\/json(?:;|$)/i.test(req.headers["content-type"]??"")) {
    req.resume();
    throw new Problem(415,"media_type","请求须为 JSON");
  }
  if(Number(req.headers["content-length"])>BODY_MAX) {
    req.resume();
    throw new Problem(413,"body_size","请求体超过允许大小");
  }
  const chunks:Buffer[]=[];
  let size=0;
  for await(const value of req) {
    const chunk=Buffer.from(value);
    size+=chunk.length;
    if(size<=BODY_MAX) {
      chunks.push(chunk);
    }
  }
  if(size>BODY_MAX) {
    throw new Problem(413,"body_size","请求体超过允许大小");
  }
  try {
    return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks))) as unknown;
  } catch {
    throw new Problem(400,"bad_json","请求体不是有效的 UTF-8 JSON");
  }
}

function queryNumber(query: URLSearchParams,key: string,defaultValue?: number) {
  const raw=query.get(key);
  if(raw===null && defaultValue!==undefined) {
    return defaultValue;
  }
  if(raw===null || !/^\d+$/.test(raw)) {
    invalid(`查询字段 ${key} 需要整数`);
  }
  return Number(raw);
}
export function queryTime(query: URLSearchParams,key: string,defaultValue?: number) {
  return timestamp(queryNumber(query,key,defaultValue),key);
}
export function queryLimit(query: URLSearchParams) {
  return integer(queryNumber(query,"limit",30),"页大小",1,100);
}
export function queryAfter(query: URLSearchParams) {
  return integer(queryNumber(query,"after",0),"页起点",0,MAX_DATE);
}
