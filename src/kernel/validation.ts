import { createHash } from "node:crypto";

export const MINUTE = 60_000;
export const MAX_DATE = Date.UTC(2100, 0, 1);
export const DAY = 1_440 * MINUTE;
export const MAX_AMOUNT = 10_000_000;
export type Input = Record<string, unknown>;

export class Problem extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details?: unknown) {
    super(message);
  }
}

export function invalid(message: string): never {
  throw new Problem(422, "invalid", message);
}

export function blocked(code: string, message: string, details?: unknown): never {
  throw new Problem(409, code, message, details);
}

export function forbidden(message: string): never {
  throw new Problem(403, "forbidden", message);
}

export function absent(name: string): never {
  throw new Problem(404, "missing", `${name}不存在`);
}

export function object(value: unknown, names?: readonly string[]): Input {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    invalid("请求须为 JSON 对象");
  }
  const input = value as Input;
  for (const name of Object.keys(input)) {
    if (names && !names.includes(name)) {
      invalid(`未知字段 ${name}`);
    }
  }
  return input;
}

export function id(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(value)) {
    invalid(`${label}须为有效编号`);
  }
  return value;
}

export function text(value: unknown, label: string, max = 200): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) {
    invalid(`${label}须为 1 至 ${max} 个字符`);
  }
  return value.trim();
}

export function integer(value: unknown, label: string, low: number, high: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < low || value > high) {
    invalid(`${label}须为 ${low} 至 ${high} 的整数`);
  }
  return value;
}

export function timestamp(value: unknown, label: string): number {
  return integer(value, label, 0, MAX_DATE);
}

export function amount(value: unknown, label: string, low = 0): number {
  return integer(value, label, low, MAX_AMOUNT);
}

export function select<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    invalid(`${label}须为 ${allowed.join("、")} 之一`);
  }
  return value as T;
}

export function list<T>(value: unknown, label: string, low: number, high: number, convert: (x: unknown) => T) {
  if (!Array.isArray(value) || value.length < low || value.length > high) {
    invalid(`${label}须包含 ${low} 至 ${high} 个元素`);
  }
  return value.map(convert);
}

export function unique<T>(values: T[], label: string): T[] {
  if (new Set(values).size !== values.length) {
    invalid(`${label}有重复项`);
  }
  return values;
}

export function yesNo(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") {
    invalid(`${label}须为布尔值`);
  }
  return value;
}

export function isoDay(at: number): number {
  const offset = 480 * MINUTE;
  return Math.floor((at + offset) / DAY) * DAY - offset;
}

export function overlap(a: number, b: number, c: number, d: number): boolean {
  return a < d && c < b;
}

export function within(start: number, end: number, at: number): boolean {
  return start <= at && at < end;
}

export function interval(a: unknown, b: unknown) {
  const start = timestamp(a, "起始时间");
  const end = timestamp(b, "结束时间");
  if (start >= end) {
    invalid("结束时间须晚于开始");
  }
  return { start, end };
}

function ordered(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(ordered);
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value).sort(([a], [b]) => a.localeCompare(b, "en"));
    return Object.fromEntries(entries.map(([key, item]) => [key, ordered(item)]));
  }
  return value;
}

export function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(ordered(value))).digest("hex");
}

export function get<T>(rows: T[], test: (row: T) => boolean, subject: string): T {
  return rows.find(test) ?? absent(subject);
}
