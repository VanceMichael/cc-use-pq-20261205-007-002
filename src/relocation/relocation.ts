import { createHash } from "node:crypto";
import type {
  Order,
  Relocation,
  RelocationCheck,
  RelocationLine,
  RelocationOption,
  Screen,
  Seat,
  Session,
  State,
  Ticket,
} from "../kernel/state.js";
import { blocked, forbidden, get, id, list, MINUTE, object, overlap, text, unique } from "../kernel/validation.js";
import { screenById, screening } from "../program/calendar.js";
import { matchingGrants } from "../program/licensing.js";
import { releaseCopies } from "../program/materials.js";
import { available, effectiveHold } from "../booking/inventory.js";
import { refundOrder } from "../booking/orders.js";

const MAX_OPTIONS = 12;

interface ItemSeed {
  kind: "order" | "hold";
  ref: string;
  customer: string;
  quantity: number;
  at: number;
  oldSeats: string[];
  unitPrice: number;
  discount: number;
  ticketIds: string[];
}

export interface Evaluation {
  at: number;
  sessionId: string;
  fromScreenId: string;
  toScreenId: string;
  fingerprint: string;
  checks: RelocationCheck[];
  conflicts: { blackouts: string[]; sessions: string[] };
  lines: RelocationLine[];
  viable: boolean;
  scanned: number;
  summary: {
    orders: number;
    holds: number;
    allocatedOrders: number;
    choiceOrders: number;
    offeredHolds: number;
    droppedHolds: number;
    seatsAssigned: number;
  };
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function sortedPairs(venue: Screen): Array<[Seat, Seat]> {
  const byId = new Map(venue.seats.map(seat => [seat.id, seat]));
  const pairs: Array<[Seat, Seat]> = [];
  for (const accessible of venue.seats) {
    if (accessible.kind !== "accessible" || !accessible.pair) {
      continue;
    }
    const companion = byId.get(accessible.pair);
    if (companion && companion.kind === "companion" && companion.pair === accessible.id) {
      pairs.push([accessible, companion]);
    }
  }
  return pairs.sort((a, b) =>
    a[0].row.localeCompare(b[0].row) || a[0].column - b[0].column || a[0].id.localeCompare(b[0].id));
}

function regularRuns(venue: Screen, used: Set<string>, count: number): string[][] {
  const rows = new Map<string, Seat[]>();
  for (const seat of venue.seats) {
    if (seat.kind !== "regular" || used.has(seat.id)) {
      continue;
    }
    const row = rows.get(seat.row) ?? [];
    row.push(seat);
    rows.set(seat.row, row);
  }
  const runs: string[][] = [];
  for (const rowId of [...rows.keys()].sort()) {
    const ordered = rows.get(rowId)!.sort((a, b) => a.column - b.column || a.id.localeCompare(b.id));
    for (let i = 0; i + count <= ordered.length; i++) {
      const slice = ordered.slice(i, i + count);
      if (slice.at(-1)!.column - slice[0]!.column === count - 1) {
        runs.push(slice.map(seat => seat.id));
      }
    }
  }
  return runs;
}

interface Placement {
  seats: string[];
  used: string[];
}

/**
 * Place one migration item with role alignment to its old seats:
 * old accessible seats map to new accessible seats of a mutual pair and the
 * old companion indices map to the paired companion; regular seats map to a
 * consecutive regular run. Returns null when the whole group cannot be placed.
 */
function placeItem(
  venue: Screen,
  oldSeatObjects: Map<string, Seat>,
  oldSeats: string[],
  used: Set<string>,
): Placement | null {
  const pairs = sortedPairs(venue).filter(([a, b]) => !used.has(a.id) && !used.has(b.id));
  const seats: (string | null)[] = oldSeats.map(() => null);
  const consumed: string[] = [];
  let pairCursor = 0;

  const accessibleIndices = oldSeats
    .map((seatId, index) => ({ seat: oldSeatObjects.get(seatId), index }))
    .filter(x => x.seat?.kind === "accessible");
  for (const { seat, index } of accessibleIndices) {
    if (pairCursor >= pairs.length) {
      return null;
    }
    const [accessible, companion] = pairs[pairCursor++]!;
    seats[index] = accessible.id;
    consumed.push(accessible.id, companion.id);
    const companionIndex = oldSeats.indexOf(seat!.pair ?? "");
    if (companionIndex >= 0 && seats[companionIndex] === null) {
      seats[companionIndex] = companion.id;
    } else if (companionIndex < 0) {
      // 旧厅配对关系不在本组座位清单内（不应发生），仍占用陪同座。
    }
  }

  const regularIndices = oldSeats
    .map((seatId, index) => ({ seat: oldSeatObjects.get(seatId), index }))
    .filter(x => x.seat?.kind === "regular");
  if (regularIndices.length) {
    const runs = regularRuns(venue, used, regularIndices.length);
    if (!runs.length) {
      return null;
    }
    const run = runs[0]!;
    regularIndices.forEach(({ index }, i) => {
      seats[index] = run[i]!;
    });
    consumed.push(...run);
  }

  if (seats.some(seat => seat === null)) {
    return null;
  }
  return { seats: seats as string[], used: consumed };
}

function alternativeOptions(
  venue: Screen,
  oldSeatObjects: Map<string, Seat>,
  seed: ItemSeed,
  used: Set<string>,
): RelocationOption[] {
  const oldKinds = seed.oldSeats.map(id => oldSeatObjects.get(id)?.kind ?? "regular");
  const pairCount = oldKinds.filter(k => k === "accessible").length;
  const regularCount = oldKinds.filter(k => k === "regular").length;
  const options: RelocationOption[] = [];
  const push = (seats: string[], role: RelocationOption["role"]) => {
    if (seats.length === seed.quantity && new Set(seats).size === seats.length &&
        !options.some(o => o.seats.join("|") === seats.join("|"))) {
      options.push({ seats, role });
    }
  };

  if (pairCount === 0) {
    for (const run of regularRuns(venue, used, regularCount).slice(0, MAX_OPTIONS)) {
      push(run, "regular");
    }
    return options;
  }

  const freePairs = sortedPairs(venue).filter(([a, b]) => !used.has(a.id) && !used.has(b.id));
  const runs = regularCount > 0 ? regularRuns(venue, used, regularCount) : [[]];
  if (!runs.length) {
    return options;
  }
  for (const run of runs.slice(0, 3)) {
    for (const [accessible, companion] of freePairs.slice(0, MAX_OPTIONS)) {
      const seats: string[] = [];
      let pairSeen = 0;
      let regularSeen = 0;
      for (const kind of oldKinds) {
        if (kind === "accessible") {
          seats.push(pairSeen === 0 ? accessible.id : companion.id);
          pairSeen++;
        } else if (kind === "companion") {
          seats.push(companion.id);
        } else {
          seats.push(run[regularSeen++]!);
        }
      }
      push(seats, regularCount ? "mixed" : "pair");
      if (options.length >= MAX_OPTIONS) {
        return options;
      }
    }
  }
  // 新厅没有可承接的无障碍相邻组时，仍把整组相邻普通座列为观众可明确选择的剩余位置。
  for (const run of regularRuns(venue, used, seed.quantity).slice(0, MAX_OPTIONS)) {
    push(run, "regular");
  }
  return options;
}

function conflictReport(s: State, show: Session, target: Screen) {
  const periodStart = show.start;
  const periodEnd = show.end + target.turnover * MINUTE;
  const blackouts = target.blackouts
    .filter(item => overlap(item.start, item.end, periodStart, periodEnd))
    .map(item => item.id);
  const sessions = s.sessions
    .filter(other => other.id !== show.id && other.screen === target.id &&
      (other.status === "published" || other.status === "finished") &&
      overlap(other.start, other.end + screenById(s, other.screen).turnover * MINUTE, periodStart, periodEnd))
    .map(other => other.id)
    .sort();
  return { blackouts: blackouts.sort(), sessions };
}

function migrationItems(s: State, show: Session, at: number): ItemSeed[] {
  const orders = s.orders
    .filter(order => order.session === show.id && order.status === "active")
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
    .map<ItemSeed>(order => {
      const tickets = s.tickets.filter(ticket => ticket.order === order.id);
      return {
        kind: "order", ref: order.id, customer: order.customer, quantity: order.ticketIds.length,
        at: order.at, oldSeats: tickets.map(ticket => ticket.seat ?? "").filter(Boolean),
        unitPrice: order.subtotal / order.ticketIds.length, discount: order.discount,
        ticketIds: [...order.ticketIds],
      };
    });
  const holds = s.holds
    .filter(hold => hold.session === show.id && effectiveHold(hold, at))
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
    .map<ItemSeed>(hold => ({
      kind: "hold", ref: hold.id, customer: hold.customer, quantity: hold.quantity,
      at: hold.at, oldSeats: [...hold.seats], unitPrice: hold.unitPrice, discount: hold.discount,
      ticketIds: [],
    }));
  return [...orders, ...holds];
}

export function evaluateRelocation(s: State, sessionId: string, targetId: string, at: number): Evaluation {
  const show = screening(s, sessionId);
  const from = screenById(s, show.screen);
  const target = screenById(s, targetId);
  if (target.id === from.id) {
    blocked("relocation_same_hall", "换厅目标须与原放映厅不同");
  }
  if (target.city !== from.city) {
    blocked("relocation_cross_city", "换厅仅限同城合作影院", { fromCity: from.city, toCity: target.city });
  }
  if (target.kind !== from.kind || target.kind !== "indoor") {
    blocked("relocation_kind", "当前换厅仅支持同类型编号选座影厅");
  }

  const conflicts = conflictReport(s, show, target);
  const permit = matchingGrants(s, show, target).find(grant => grant.id === show.grant);
  const scanned = s.tickets.filter(ticket => ticket.session === show.id && ticket.status === "scanned").length;
  const items = migrationItems(s, show, at);
  const oldSeatObjects = new Map(from.seats.map(seat => [seat.id, seat]));

  const checks: RelocationCheck[] = [
    {
      code: "same_city", ok: target.city === from.city,
      message: target.city === from.city ? "新厅与原厅同在一城" : "新厅不在同一城市",
    },
    {
      code: "schedule_conflict", ok: conflicts.blackouts.length === 0 && conflicts.sessions.length === 0,
      message: conflicts.blackouts.length || conflicts.sessions.length
        ? "新厅档期或清场周转与本场相撞" : "新厅放映与清场时段无冲突",
      details: conflicts,
    },
    {
      code: "rights", ok: Boolean(permit),
      message: permit ? `授权 ${permit.id} 覆盖新厅城市、版本与观众范围` : "没有覆盖新厅的有效放映授权",
    },
    {
      code: "before_start", ok: at < show.start,
      message: at < show.start ? "换厅办理早于开映" : "场次已开映，不能再换厅",
    },
    {
      code: "admissions", ok: scanned === 0,
      message: scanned ? `已有 ${scanned} 张票在旧厅入场，须先完成现场交接` : "尚无入场记录",
      details: { scanned },
    },
  ];

  const used = new Set<string>();
  const lines: RelocationLine[] = [];
  let allocatedOrders = 0;
  let choiceOrders = 0;
  let offeredHolds = 0;
  let droppedHolds = 0;
  let seatsAssigned = 0;

  for (const seed of items) {
    const key = seed.kind + ":" + seed.ref;
    const needsAccessible = seed.oldSeats.some(seatId => oldSeatObjects.get(seatId)?.kind === "accessible");
    const payable = Math.max(0, seed.unitPrice * seed.quantity - seed.discount);
    const base: RelocationLine = {
      key, kind: seed.kind, ref: seed.ref, customer: seed.customer, quantity: seed.quantity,
      needsAccessible, oldSeats: seed.oldSeats, seats: [], status: "allocated", options: [],
      unitPrice: seed.unitPrice, discount: seed.discount, payable,
      ticketIds: seed.ticketIds, reason: null, decidedAt: null,
    };
    const placement = placeItem(target, oldSeatObjects, seed.oldSeats, used);
    if (placement) {
      for (const seatId of placement.used) {
        used.add(seatId);
      }
      base.seats = placement.seats;
      seatsAssigned += placement.seats.length;
      if (seed.kind === "order") {
        base.status = "allocated";
        allocatedOrders++;
      } else {
        base.status = "offered";
        offeredHolds++;
      }
      lines.push(base);
      continue;
    }

    const options = alternativeOptions(target, oldSeatObjects, seed, used);
    if (seed.kind === "order") {
      choiceOrders++;
      base.status = "choice";
      base.options = options;
      if (options.length) {
        base.seats = [...options[0]!.seats];
        for (const seatId of base.seats) {
          used.add(seatId);
        }
        seatsAssigned += base.seats.length;
        base.reason = "原座位在新厅没有对应安排，请确认剩余合适位置或按原支付退款";
      } else {
        base.reason = "新厅剩余座位无法组成所需的无障碍相邻组，可按原支付退款";
      }
      lines.push(base);
    } else {
      droppedHolds++;
      base.status = "dropped";
      base.reason = options.length
        ? "新厅当前剩余位置无法在预留有效期内整体安排"
        : "新厅没有可同时提供的无障碍相邻组";
      lines.push(base);
    }
  }

  const fingerprint = digest({
    show: {
      id: show.id, status: show.status, version: show.version, start: show.start, end: show.end,
      saleStart: show.saleStart, saleEnd: show.saleEnd, price: show.price, screen: show.screen,
      grant: show.grant,
    },
    target: {
      id: target.id, city: target.city, kind: target.kind, turnover: target.turnover,
      blackouts: target.blackouts.map(item => [item.id, item.start, item.end]),
      seats: target.seats.map(seat => [seat.id, seat.row, seat.column, seat.kind, seat.pair]),
    },
    conflicts,
    items: items.map(seed => ({
      kind: seed.kind, ref: seed.ref, customer: seed.customer, quantity: seed.quantity,
      oldSeats: seed.oldSeats, unitPrice: seed.unitPrice, discount: seed.discount, at: seed.at,
    })),
  });

  const viable = checks.every(check => check.ok);
  return {
    at, sessionId: show.id, fromScreenId: from.id, toScreenId: target.id, fingerprint,
    checks, conflicts, lines, viable, scanned,
    summary: {
      orders: items.filter(i => i.kind === "order").length,
      holds: items.filter(i => i.kind === "hold").length,
      allocatedOrders, choiceOrders, offeredHolds, droppedHolds, seatsAssigned,
    },
  };
}

export interface PlanChange {
  code: string;
  message: string;
  details?: unknown;
}

export function diffPlan(s: State, plan: Relocation, fresh: Evaluation): PlanChange[] {
  const changes: PlanChange[] = [];
  const oldConflicts = new Set([...plan.conflicts.blackouts, ...plan.conflicts.sessions]);
  const newConflicts = new Set([...fresh.conflicts.blackouts, ...fresh.conflicts.sessions]);
  const added = [...newConflicts].filter(id => !oldConflicts.has(id));
  const removed = [...oldConflicts].filter(id => !newConflicts.has(id));
  if (added.length || removed.length) {
    changes.push({
      code: "target_schedule_changed",
      message: "预览后新厅档期或停用时段发生变化",
      details: { added, removed, conflicts: fresh.conflicts },
    });
  }

  const freshByRef = new Map(fresh.lines.map(line => [line.key, line]));
  const storedKeys = new Set(plan.lines.map(line => line.key));
  const addedItems = fresh.lines.filter(line => !storedKeys.has(line.key)).map(line => line.key);
  const removedItems = plan.lines.filter(line => !freshByRef.has(line.key)).map(line => line.key);
  if (addedItems.length || removedItems.length) {
    changes.push({
      code: "migration_items_changed",
      message: "预览后待迁移的已付款订单或未支付预留发生变化",
      details: { added: addedItems, removed: removedItems },
    });
  }

  const moved = [];
  for (const stored of plan.lines) {
    const current = freshByRef.get(stored.key);
    if (current && (current.status !== stored.status ||
        current.seats.join("|") !== stored.seats.join("|"))) {
      moved.push({ key: stored.key, from: { status: stored.status, seats: stored.seats },
        to: { status: current.status, seats: current.seats } });
    }
  }
  if (moved.length) {
    changes.push({ code: "allocation_changed", message: "新厅剩余座位变化，原分配结果已改变", details: moved });
  }
  if (!changes.length && plan.fingerprint !== fresh.fingerprint) {
    changes.push({ code: "plan_state_changed", message: "换厅相关状态发生变化，请重新核对" });
  }
  return changes;
}

function planResponse(plan: Relocation, extra: Record<string, unknown> = {}) {
  return {
    ...plan,
    plan,
    relocation: plan,
    allocation: plan.lines,
    allocations: plan.lines,
    items: plan.lines,
    ...extra,
  };
}

function loadPlan(s: State, key: string): Relocation {
  return get(s.relocations, plan => plan.id === key, "换厅计划");
}

export function createRelocation(s: State, input: unknown, actor: OperatorLike, at: number) {
  const data = object(input);
  const key = id(data.id, "换厅计划");
  const sessionId = id(data.session, "原场次");
  const targetId = id(data.target ?? data.toScreen ?? data.targetScreen ?? data.to ?? data.destination ?? data.screen, "新厅");
  if (s.relocations.some(plan => plan.id === key)) {
    blocked("relocation_exists", "换厅计划编号已使用");
  }
  const evaluation = evaluateRelocation(s, sessionId, targetId, at);
  const plan: Relocation = {
    id: key, session: sessionId, fromScreen: evaluation.fromScreenId, toScreen: evaluation.toScreenId,
    status: "preview", revision: 1, createdAt: at, updatedAt: at, confirmedAt: null,
    actor: actor.id, fingerprint: evaluation.fingerprint, lines: evaluation.lines,
    checks: evaluation.checks, conflicts: evaluation.conflicts,
    events: [{ at, revision: 1, kind: "created", message: "换厅预览已生成，尚未正式确认" }],
  };
  s.relocations.push(plan);
  return planResponse(plan, {
    stale: false, changes: [], viable: evaluation.viable, summary: evaluation.summary,
    fresh: evaluation,
  });
}

export function readRelocation(s: State, key: string, at: number) {
  const plan = loadPlan(s, key);
  // 已确认（或已作废）的计划其场次厅图已经/不再按预览状态存在，直接回读存档，
  // 不再用“迁移前”口径复算，避免把已落定的换厅误判为同厅。
  if (plan.status !== "preview") {
    return planResponse(plan, { stale: false, changes: [], fresh: null, asOf: at });
  }
  const fresh = evaluateRelocation(s, plan.session, plan.toScreen, at);
  const changes = diffPlan(s, plan, fresh);
  return planResponse(plan, { stale: changes.length > 0, changes, fresh });
}

export function refreshRelocation(s: State, input: unknown, at: number) {
  const data = object(input);
  const key = id(data.id ?? data.plan, "换厅计划");
  const plan = loadPlan(s, key);
  if (plan.status !== "preview") {
    blocked("relocation_not_preview", "仅预览中的换厅计划可以重新核对");
  }
  const fresh = evaluateRelocation(s, plan.session, plan.toScreen, at);
  const changes = diffPlan(s, plan, fresh);
  plan.revision++;
  plan.updatedAt = at;
  plan.fingerprint = fresh.fingerprint;
  plan.lines = fresh.lines;
  plan.checks = fresh.checks;
  plan.conflicts = fresh.conflicts;
  plan.events.push({
    at, revision: plan.revision, kind: "refreshed",
    message: changes.length ? `已按最新档期与座位重新办理：${changes.map(c => c.code).join("、")}` : "已按最新状态重新核对",
  });
  return planResponse(plan, { stale: false, changes: [], viable: fresh.viable, summary: fresh.summary, fresh });
}

function applyLineSeats(tickets: Ticket[], line: RelocationLine) {
  if (tickets.length !== line.seats.length) {
    blocked("relocation_seat_count", "迁移票座数量与订单票数不符", { line: line.ref });
  }
  // 票号按 ~1..~n 的创建顺序登记，filter 保持插入顺序，与迁移线座位下标一一对应。
  tickets.forEach((ticket, index) => {
    ticket.seat = line.seats[index]!;
  });
}

export function confirmRelocation(s: State, input: unknown, actor: OperatorLike, at: number) {
  const data = object(input);
  const key = id(data.id ?? data.plan, "换厅计划");
  const plan = loadPlan(s, key);
  if (plan.status === "confirmed") {
    blocked("relocation_confirmed", "换厅计划已正式确认，请勿重复办理");
  }
  if (plan.status === "abandoned") {
    blocked("relocation_abandoned", "换厅计划已作废，请重新发起预览");
  }
  const show = screening(s, plan.session);
  if (show.screen !== plan.fromScreen) {
    blocked("relocation_chain", "原场次已经变更过厅，请基于当前厅重新办理换厅");
  }
  const fresh = evaluateRelocation(s, plan.session, plan.toScreen, at);
  const changes = diffPlan(s, plan, fresh);
  if (changes.length || fresh.fingerprint !== plan.fingerprint) {
    plan.events.push({ at, revision: plan.revision, kind: "stale",
      message: "预览结果已过期，需重新核对后再确认" });
    blocked("relocation_stale", "预览后的新厅档期或剩余座位已变化，请重新办理预览", { changes });
  }
  const hardFail = fresh.checks.filter(check => !check.ok &&
    ["schedule_conflict", "rights", "before_start", "admissions"].includes(check.code));
  if (hardFail.length) {
    blocked("relocation_blocked", "换厅计划当前不能正式确认", { checks: hardFail, conflicts: fresh.conflicts });
  }

  // 正式执行：场次改挂新厅并抬升版本，使旧预留的版本承诺失效后按迁移线重立。
  const fromScreen = screenById(s, show.screen);
  const toScreen = screenById(s, plan.toScreen);
  show.screen = toScreen.id;
  show.version++;
  show.relocationId = plan.id;
  show.relocatedAt = at;

  const appliedOrders: string[] = [];
  const choiceOrders: string[] = [];
  const offeredHolds: string[] = [];
  const droppedHolds: Array<{ id: string; reason: string | null }> = [];

  for (const line of fresh.lines) {
    const stored = plan.lines.find(item => item.key === line.key);
    if (line.kind === "order") {
      const order = get(s.orders, item => item.id === line.ref, "订单");
      if (order.status !== "active") {
        continue;
      }
      const tickets = s.tickets.filter(ticket => ticket.order === order.id);
      if (line.status === "allocated" || (line.status === "choice" && line.seats.length === line.quantity)) {
        applyLineSeats(tickets, line);
      }
      if (line.status === "choice") {
        choiceOrders.push(line.ref);
      } else {
        appliedOrders.push(line.ref);
      }
      Object.assign(stored ?? line, line);
      if (!stored) {
        plan.lines.push(line);
      }
    } else {
      const hold = get(s.holds, item => item.id === line.ref, "预留");
      if (line.status === "offered" && line.seats.length === line.quantity) {
        hold.seats = [...line.seats];
        hold.showingRevision = show.version;
        offeredHolds.push(line.ref);
        Object.assign(stored ?? line, line);
        if (!stored) {
          plan.lines.push(line);
        }
      } else {
        if (hold.status === "held") {
          hold.status = at >= hold.expires ? "expired" : "released";
        }
        droppedHolds.push({ id: hold.id, reason: line.reason });
        line.status = "dropped";
        line.reason = line.reason ?? "新厅无法整体安排";
        Object.assign(stored ?? line, line);
        if (!stored) {
          plan.lines.push(line);
        }
      }
    }
  }

  // 旧厅的拷贝分配随换厅释放，拷贝可按既有交接流程运往新馆并重新验收。
  const releasedCopies = releaseCopies(s, show, at, true).map(item => item.copy);

  // 同场次其他预览计划作废，避免一份场次存在多份并行换厅安排。
  for (const other of s.relocations) {
    if (other.id !== plan.id && other.session === plan.session && other.status === "preview") {
      other.status = "abandoned";
      other.updatedAt = at;
      other.events.push({ at, revision: other.revision, kind: "confirmed", message: "同场次已有换厅计划正式确认，本预览作废" });
    }
  }

  plan.status = "confirmed";
  plan.confirmedAt = at;
  plan.updatedAt = at;
  plan.lines = fresh.lines;
  plan.checks = fresh.checks;
  plan.conflicts = fresh.conflicts;
  plan.fingerprint = fresh.fingerprint;
  plan.events.push({
    at, revision: plan.revision, kind: "confirmed",
    message: `换厅已确认：${fromScreen.title} → ${toScreen.title}；已安排订单 ${appliedOrders.length}，待选座 ${choiceOrders.length}，待支付预留 ${offeredHolds.length}`,
  });

  return planResponse(plan, {
    stale: false, changes: [], viable: true, summary: fresh.summary,
    execution: {
      session: show.id, fromScreen: fromScreen.id, toScreen: toScreen.id,
      showVersion: show.version, appliedOrders, choiceOrders, offeredHolds,
      droppedHolds, releasedCopies,
    },
    appliedOrders, choiceOrders, offeredHolds, droppedHolds, releasedCopies,
  });
}

function customerLines(s: State, customer: string) {
  const plans = s.relocations.filter(plan => plan.status === "confirmed" &&
    plan.lines.some(line => line.customer === customer));
  const items = plans.flatMap(plan => plan.lines
    .filter(line => line.customer === customer)
    .map(line => ({ ...line, plan: plan.id, planStatus: plan.status, session: plan.session,
      toScreen: plan.toScreen, confirmedAt: plan.confirmedAt })));
  return { plans, items };
}

export function customerRelocationView(s: State, customer: string, at: number) {
  const { plans, items } = customerLines(s, customer);
  const sessionIds = [...new Set(items.map(item => item.session))];
  const sessions = sessionIds.map(sessionId => {
    const show = screening(s, sessionId);
    const venue = screenById(s, show.screen);
    return {
      id: show.id, film: show.film, start: show.start, end: show.end, status: show.status,
      screen: venue.id, screenTitle: venue.title, site: venue.site, city: venue.city,
      entrances: venue.kind === "outdoor" ? ["field"] : ["north", "south"],
      price: show.price, saleEnd: show.saleEnd,
    };
  });
  const orders = items.filter(item => item.kind === "order");
  const holds = items.filter(item => item.kind === "hold").map(item => {
    const hold = get(s.holds, row => row.id === item.ref, "预留");
    return { ...item, expires: hold.expires, holdStatus: hold.status,
      payable: item.payable, unitPrice: item.unitPrice, discount: item.discount };
  });
  return {
    asOf: at,
    plans: plans.map(plan => planResponse(plan)),
    relocations: plans.map(plan => planResponse(plan)),
    sessions,
    items,
    orders,
    holds,
  };
}

export function acceptRelocationHold(s: State, input: unknown, customer: string, at: number) {
  const data = object(input);
  const holdId = id(data.id ?? data.hold, "预留");
  const hold = get(s.holds, row => row.id === holdId, "预留");
  if (hold.customer !== customer) {
    forbidden("预留不属于当前观众");
  }
  const plan = s.relocations.find(item => item.status === "confirmed" &&
    item.lines.some(line => line.kind === "hold" && line.ref === hold.id));
  if (!plan) {
    blocked("not_relocated", "该预留没有已确认的换厅安排");
  }
  const line = plan.lines.find(item => item.kind === "hold" && item.ref === hold.id)!;
  if (line.status === "dropped") {
    blocked("hold_unavailable", "该预留已无法在新厅安排");
  }
  if (hold.status === "consumed") {
    blocked("hold_consumed", "该预留已完成购票");
  }
  line.status = "accepted";
  line.decidedAt = at;
  plan.updatedAt = at;
  plan.events.push({ at, revision: plan.revision, kind: "chosen",
    message: `购票人 ${customer} 已查看换厅后实际座位 ${hold.seats.join("、")} 并继续付款` });
  return {
    hold,
    line,
    planId: plan.id,
    session: hold.session,
    seats: [...hold.seats],
    unitPrice: hold.unitPrice,
    discount: hold.discount,
    payable: Math.max(0, hold.unitPrice * hold.quantity - hold.discount),
    expires: hold.expires,
  };
}

function validateChoiceSeats(s: State, show: Session, order: Order, seats: string[], at: number) {
  const venue = screenById(s, show.screen);
  if (venue.kind !== "indoor") {
    blocked("relocation_outdoor", "露天场不适用换厅选座");
  }
  if (seats.length !== order.ticketIds.length) {
    blocked("seat_count", "所选座位数须与订单票数一致");
  }
  const seatObjects = seats.map(seatId => get(venue.seats, seat => seat.id === seatId, "新厅座位"));
  const requested = new Set(seats);
  for (const seat of seatObjects) {
    if (seat.kind === "companion" && !requested.has(seat.pair ?? "")) {
      blocked("orphan_companion", "陪同位须和其配对无障碍位一同选择");
    }
  }
  const stock = available(s, show, at);
  const ownSeats = new Set(s.tickets.filter(ticket => ticket.order === order.id).map(ticket => ticket.seat));
  for (const seatId of seats) {
    if (!stock.free.some(seat => seat.id === seatId) && !ownSeats.has(seatId)) {
      blocked("seat_taken", "所选位置已被其他观众占用或不在新厅图中", { seat: seatId });
    }
  }
  return seatObjects;
}

export function chooseRelocationSeats(s: State, input: unknown, customer: string, at: number) {
  const data = object(input);
  const orderId = id(data.id ?? data.order, "订单");
  const seats = unique(list(data.seats, "座位", 1, 6, value => id(value, "座号")), "座位");
  const order = get(s.orders, order => order.id === orderId, "订单");
  if (order.customer !== customer) {
    forbidden("订单不属于当前观众");
  }
  if (order.status !== "active") {
    blocked("order_not_active", "订单已退款或不可选座");
  }
  const show = screening(s, order.session);
  const plan = s.relocations.find(item => item.status === "confirmed" &&
    item.lines.some(line => line.kind === "order" && line.ref === order.id));
  if (!plan) {
    blocked("not_relocated", "该订单没有已确认的换厅安排");
  }
  const line = plan.lines.find(item => item.kind === "order" && item.ref === order.id)!;
  if (line.status === "refunded") {
    blocked("line_refunded", "该换厅订单已按原支付退款");
  }
  const tickets = s.tickets.filter(ticket => ticket.order === order.id);
  if (tickets.some(ticket => ticket.status === "scanned")) {
    blocked("admitted_order", "订单已有票入场，不能再改选座位");
  }
  validateChoiceSeats(s, show, order, seats, at);
  tickets.forEach((ticket, index) => {
    ticket.seat = seats[index]!;
  });
  line.seats = [...seats];
  line.status = "chosen";
  line.decidedAt = at;
  line.reason = null;
  plan.updatedAt = at;
  plan.events.push({ at, revision: plan.revision, kind: "chosen",
    message: `观众 ${customer} 为订单 ${order.id} 明确选择新厅座位 ${seats.join("、")}` });
  return {
    order,
    tickets,
    line,
    plan: planResponse(plan),
    planId: plan.id,
    session: show.id,
    screen: show.screen,
  };
}

export function refundRelocationOrder(s: State, input: unknown, customer: string, at: number) {
  const data = object(input);
  const orderId = id(data.id ?? data.order, "订单");
  const reason = data.reason == null ? "换厅后无合适位置，按原支付退款" : text(data.reason, "退款原因");
  const order = get(s.orders, item => item.id === orderId, "订单");
  if (order.customer !== customer) {
    forbidden("订单不属于当前观众");
  }
  const plan = s.relocations.find(item => item.status === "confirmed" &&
    item.lines.some(line => line.kind === "order" && line.ref === order.id));
  if (!plan) {
    blocked("not_relocated", "该订单没有已确认的换厅安排");
  }
  const line = plan.lines.find(item => item.kind === "order" && item.ref === order.id)!;
  if (line.status === "refunded" || order.status === "refunded") {
    blocked("order_refunded", "该订单已退款");
  }
  const refunded = refundOrder(s, order, at, `换厅退款：${reason}`, true);
  line.status = "refunded";
  line.decidedAt = at;
  line.reason = reason;
  plan.updatedAt = at;
  plan.events.push({ at, revision: plan.revision, kind: "refunded",
    message: `观众 ${customer} 对订单 ${order.id} 按原支付 ${order.paid} 分退款` });
  return {
    order: refunded,
    refund: refunded,
    line,
    planId: plan.id,
    amounts: s.entries.filter(entry => entry.order === order.id).map(({ kind, amount, sponsor, at: rowAt }) =>
      ({ kind, amount, sponsor, at: rowAt })),
  };
}

/** 财务归属按 entry 记账时点还原场次当时所属场馆，保证迁出前凭据仍归旧馆。 */
export function sessionSiteAt(s: State, sessionId: string, at: number): string {
  const show = screening(s, sessionId);
  const moves = s.relocations
    .filter(plan => plan.session === sessionId && plan.status === "confirmed" && plan.confirmedAt !== null)
    .sort((a, b) => (a.confirmedAt ?? 0) - (b.confirmedAt ?? 0) || a.id.localeCompare(b.id));
  const effective = moves.filter(plan => (plan.confirmedAt ?? 0) <= at).at(-1);
  const screenId = effective ? effective.toScreen : (moves[0]?.fromScreen ?? show.screen);
  return screenById(s, screenId).site;
}

/** 该场次换厅链条上曾归属的全部场馆（含当前厅），用于账目归属对平。 */
export function sessionVenueSites(s: State, sessionId: string): string[] {
  const show = screening(s, sessionId);
  const sites = new Set<string>([screenById(s, show.screen).site]);
  for (const plan of s.relocations.filter(item => item.session === sessionId && item.status === "confirmed")) {
    sites.add(screenById(s, plan.fromScreen).site);
    sites.add(screenById(s, plan.toScreen).site);
  }
  return [...sites];
}

/** 换厅后尚未完成选座/退款的订单仍保留旧厅座号，审计时按迁移线豁免厅图校验。 */
export function legacyRelocationSeat(s: State, sessionId: string, orderId: string, seat: string | null): boolean {
  if (!seat) {
    return false;
  }
  return s.relocations.some(plan => plan.session === sessionId && plan.status === "confirmed" &&
    plan.lines.some(line => line.kind === "order" && line.ref === orderId &&
      line.status === "choice" && line.seats.length === 0 && line.oldSeats.includes(seat)));
}

type OperatorLike = { id: string; role: string };
