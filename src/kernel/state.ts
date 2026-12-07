import type { DeskCount } from "../accounts/reconcile.js";
import type { Assignment, Copy, Delivery } from "../program/materials.js";
export const TYPES = ["public", "industry", "outdoor"] as const;
export type Audience = typeof TYPES[number];

export const FORMATS = ["subtitled", "original", "described"] as const;
export type Format = typeof FORMATS[number];

export const SEAT_KINDS = ["regular", "accessible", "companion"] as const;
export type SeatKind = typeof SEAT_KINDS[number];
export type Seat = { id: string; row: string; column: number; kind: SeatKind; pair: string | null };

export interface Screen {
  id: string;
  city: string;
  title: string;
  site: string;
  kind: "indoor" | "outdoor";
  seats: Seat[];
  standing: number;
  turnover: number;
  blackouts: Array<{ id: string; start: number; end: number; reason: string }>;
}

export interface Grant {
  id: string;
  film: string;
  cities: string[];
  audiences: Audience[];
  formats: Format[];
  start: number;
  end: number;
  maxShows: number;
  minimumAge: number;
  cancelledAt: number | null;
}

export interface Film {
  id: string;
  title: string;
  minutes: number;
  rightsHolder: string;
}

export interface Session {
  id: string;
  film: string;
  screen: string;
  audience: Audience;
  format: Format;
  start: number;
  end: number;
  saleStart: number;
  saleEnd: number;
  price: number;
  status: "draft" | "published" | "cancelled" | "finished";
  grant: string | null;
  minimumAge: number;
  version: number;
  closedReason: string | null;
  relocationId: string | null;
  relocatedAt: number | null;
}

export interface Pass {
  id: string;
  customer: string;
  holder: string;
  start: number;
  end: number;
  quota: number;
  used: number;
  suspendedAt: number | null;
}

export interface Customer {
  id: string;
  age: number;
}

export interface Voucher {
  id: string;
  city: string;
  amount: number;
  start: number;
  end: number;
  maxClaims: number;
}

export interface Hold {
  id: string;
  session: string;
  customer: string;
  at: number;
  expires: number;
  seats: string[];
  quantity: number;
  showingRevision: number;
  unitPrice: number;
  pass: string | null;
  voucher: string | null;
  discount: number;
  status: "held" | "consumed" | "released" | "expired";
}

export interface Ticket {
  id: string;
  session: string;
  order: string;
  seat: string | null;
  status: "valid" | "scanned" | "void";
  admittedAt: number | null;
  entrance: string | null;
}

export interface Order {
  id: string;
  hold: string;
  session: string;
  customer: string;
  at: number;
  subtotal: number;
  discount: number;
  paid: number;
  paymentReference: string | null;
  pass: string | null;
  voucher: string | null;
  ticketIds: string[];
  status: "active" | "refunded";
  refundedAt: number | null;
  refundReason: string | null;
}

export interface Entry {
  no: number;
  site: string;
  session: string;
  order: string;
  kind: "payment" | "refund";
  amount: number;
  sponsor: number;
  at: number;
  statement: string | null;
}

export interface Statement {
  id: string;
  site: string;
  day: number;
  entryNumbers: number[];
  amount: number;
  sponsor: number;
  createdAt: number;
  acknowledgedAt: number | null;
}

export interface QueueItem {
  id: string;
  session: string;
  customer: string;
  quantity: number;
  preference: "regular" | "accessible";
  createdAt: number;
  status: "waiting" | "offered" | "withdrawn" | "expired" | "booked";
  hold: string | null;
}

export interface Scan {
  id: string;
  session: string;
  ticket: string;
  entrance: string;
  time: number;
  result: "accepted" | "duplicate";
  firstScan: string | null;
}

export type RelocationStatus = "preview" | "confirmed" | "abandoned";
export type RelocationLineKind = "order" | "hold";
export type RelocationLineStatus =
  | "allocated"   // 已确认订单：已按新厅座位改写票座
  | "choice"      // 已确认订单：需观众在剩余合适位置中明确选择或退款
  | "chosen"      // 观众已完成选座
  | "offered"     // 未付款预留：已给出新厅实际座位，待购票人确认支付
  | "accepted"    // 未付款预留：购票人已查看并接受新厅实际座位
  | "dropped"     // 未付款预留：新厅无法安排，预留已释放
  | "refunded";   // 换厅后按原支付退款

export interface RelocationOption {
  seats: string[];
  role: "pair" | "regular" | "mixed";
}

export interface RelocationLine {
  key: string;
  kind: RelocationLineKind;
  ref: string;
  customer: string;
  quantity: number;
  needsAccessible: boolean;
  oldSeats: string[];
  seats: string[];
  status: RelocationLineStatus;
  options: RelocationOption[];
  unitPrice: number;
  discount: number;
  payable: number;
  ticketIds: string[];
  reason: string | null;
  decidedAt: number | null;
}

export interface RelocationCheck {
  code: string;
  ok: boolean;
  message: string;
  details?: unknown;
}

export interface RelocationEvent {
  at: number;
  revision: number;
  kind: "created" | "refreshed" | "confirmed" | "chosen" | "refunded" | "stale";
  message: string;
}

export interface Relocation {
  id: string;
  session: string;
  fromScreen: string;
  toScreen: string;
  status: RelocationStatus;
  revision: number;
  createdAt: number;
  updatedAt: number;
  confirmedAt: number | null;
  actor: string;
  fingerprint: string;
  lines: RelocationLine[];
  checks: RelocationCheck[];
  conflicts: { blackouts: string[]; sessions: string[] };
  events: RelocationEvent[];
}

export interface State {
  formatVersion: number;
  revision: number;
  screens: Screen[];
  films: Film[];
  grants: Grant[];
  sessions: Session[];
  customers: Customer[];
  passes: Pass[];
  vouchers: Voucher[];
  holds: Hold[];
  tickets: Ticket[];
  orders: Order[];
  leases: QueueItem[];
  scans: Scan[];
  entries: Entry[];
  statements: Statement[];
  deskCounts: DeskCount[];
  copies: Copy[];
  deliveries: Delivery[];
  assignments: Assignment[];
  relocations: Relocation[];
}

export function newState(): State {
  return {
    formatVersion: 1,
    revision: 0,
    screens: [],
    films: [],
    grants: [],
    sessions: [],
    customers: [],
    passes: [],
    vouchers: [],
    holds: [],
    tickets: [],
    orders: [],
    leases: [],
    scans: [],
    entries: [],
    statements: [],
    deskCounts: [],
    copies: [],
    deliveries: [],
    assignments: [],
    relocations: [],
  };
}
