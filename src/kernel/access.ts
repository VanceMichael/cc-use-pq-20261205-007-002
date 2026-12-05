import { createHash, timingSafeEqual } from "node:crypto";
import { forbidden, id, list, object, Problem, select, text } from "./validation.js";

export const ROLES=["program","venue","customer","finance"] as const;
export type Role=typeof ROLES[number];
export interface Operator {
  id: string;
  role: Role;
}
function secret(value: string) {
  return createHash("sha256").update(value).digest();
}

export function createAccess(data: unknown) {
  const keys=list(data,"凭据",0,2000,value=>{
    const v=object(value,["id","role","token"]);
    const token=text(v.token,"访问凭据",128);
    if(token.length<24 || !/^[a-zA-Z0-9._~\-]+$/.test(token)) {
      throw new Error("访问凭据格式无效");
    }
    return {key:secret(token),role:select(v.role,ROLES,"职责"),id:id(v.id,"编号")};
  });
  if(new Set(keys.map(x=>x.key.toString("hex"))).size!==keys.length) {
    throw new Error("访问凭据不可重复");
  }
  return (header: string | undefined): Operator => {
    const m=/^Bearer ([a-zA-Z0-9._~\-]{24,128})$/.exec(header??"");
    if(!m) {
      throw new Problem(401,"unauthenticated","缺少访问凭据");
    }
    const candidate=secret(m[1]);
    const item=keys.find(x=>timingSafeEqual(candidate,x.key));
    if(!item) {
      throw new Problem(401,"unauthenticated","访问凭据无效");
    }
    return {id:item.id,role:item.role};
  };
}

export function requireRole(actor: Operator, roles: Role[]) {
  if(!roles.includes(actor.role)) {
    forbidden("当前职责不能办理此操作");
  }
}
