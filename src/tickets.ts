// The heart of the system: what is on sale, orders, issuing tickets after a
// confirmed payment, gate scans and refunds. Routes in app.ts only call these.
import type { Db } from "./db.ts";
import { audit, now, transaction } from "./db.ts";
import type { PaymentResult, StartedPayment } from "./pay/provider.ts";
import { orderRef, secretToken } from "./util.ts";

/* ---------------- Types ---------------- */

export type EventStatus = "draft" | "published" | "postponed" | "cancelled";

export interface EventRow {
  id: number;
  organizer_id: number;
  slug: string;
  title: string;
  tagline: string;
  description: string;
  category: string;
  venue: string;
  city: string;
  starts_at: string;
  gates_open_at: string | null;
  poster: string | null;
  /** YouTube video id, played silently at the top of the home page. */
  video: string | null;
  status: EventStatus;
  status_note: string;
  capacity: number | null;
  refund_policy: string;
}

export interface TicketTypeRow {
  id: number;
  event_id: number;
  name: string;
  description: string;
  price: number;
  sales_start: string | null;
  sales_end: string | null;
  quantity: number | null;
  max_per_order: number;
  active: number;
  sort_order: number;
}

export type OrderStatus = "pending" | "paid" | "failed" | "expired" | "refunded";

export interface OrderRow {
  id: number;
  ref: string;
  access_token: string;
  event_id: number;
  phone: string;
  email: string | null;
  status: OrderStatus;
  total: number;
  commission: number;
  failure_reason: string | null;
  created_at: string;
  expires_at: string;
  paid_at: string | null;
}

export interface TicketRow {
  id: number;
  order_id: number;
  event_id: number;
  ticket_type_id: number;
  code: string;
  label: string;
  status: "valid" | "used" | "void";
  used_at: string | null;
}

/** A customer-facing problem: the message is safe to show as-is. */
export class TicketError extends Error {}

/** Prefix inside every QR code so the scanner can tell our tickets from any other QR. */
export const QR_PREFIX = "JAT1:";

/* ---------------- Events ---------------- */

export function getEventBySlug(db: Db, slug: string): EventRow | undefined {
  return db.prepare("SELECT * FROM events WHERE slug = ?").get(slug) as EventRow | undefined;
}

export function getEvent(db: Db, id: number): EventRow | undefined {
  return db.prepare("SELECT * FROM events WHERE id = ?").get(id) as EventRow | undefined;
}

/** Events the public can see: everything not in draft that hasn't long finished. */
export function listPublicEvents(db: Db): EventRow[] {
  const cutoff = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString();
  return db
    .prepare("SELECT * FROM events WHERE status != 'draft' AND starts_at > ? ORDER BY starts_at")
    .all(cutoff) as unknown as EventRow[];
}

export function listTicketTypes(db: Db, eventId: number): TicketTypeRow[] {
  return db
    .prepare("SELECT * FROM ticket_types WHERE event_id = ? ORDER BY sort_order, price")
    .all(eventId) as unknown as TicketTypeRow[];
}

/* ---------------- Availability ---------------- */

// A pending order holds its tickets until it expires, so two people can't buy the last one.
const HELD = "(o.status = 'paid' OR (o.status = 'pending' AND o.expires_at > ?))";

function heldForType(db: Db, typeId: number, at: string): number {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(l.quantity), 0) AS n FROM order_lines l JOIN orders o ON o.id = l.order_id
       WHERE l.ticket_type_id = ? AND ${HELD}`,
    )
    .get(typeId, at) as { n: number };
  return row.n;
}

function heldForEvent(db: Db, eventId: number, at: string): number {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(l.quantity), 0) AS n FROM order_lines l JOIN orders o ON o.id = l.order_id
       WHERE o.event_id = ? AND ${HELD}`,
    )
    .get(eventId, at) as { n: number };
  return row.n;
}

export type SaleState = "on_sale" | "not_started" | "ended" | "sold_out" | "off";

export interface Availability {
  state: SaleState;
  /** null = no limit */
  remaining: number | null;
}

export function availability(db: Db, event: EventRow, type: TicketTypeRow, at = now()): Availability {
  const eventOpen = event.status === "published" || event.status === "postponed";
  if (!eventOpen || !type.active || event.starts_at <= at) return { state: "off", remaining: null };
  if (type.sales_start && at < type.sales_start) return { state: "not_started", remaining: null };
  if (type.sales_end && at >= type.sales_end) return { state: "ended", remaining: null };

  let remaining: number | null = null;
  if (type.quantity !== null) remaining = type.quantity - heldForType(db, type.id, at);
  if (event.capacity !== null) {
    const left = event.capacity - heldForEvent(db, event.id, at);
    remaining = remaining === null ? left : Math.min(remaining, left);
  }
  if (remaining !== null && remaining <= 0) return { state: "sold_out", remaining: 0 };
  return { state: "on_sale", remaining };
}

/* ---------------- Orders ---------------- */

export interface NewOrder {
  eventId: number;
  lines: { ticketTypeId: number; quantity: number }[];
  phone: string; // already normalised
  email: string | null;
}

export function createOrder(db: Db, input: NewOrder, paymentWindowMinutes: number): OrderRow {
  return transaction(db, () => {
    const at = now();
    const event = getEvent(db, input.eventId);
    if (!event || event.status === "draft") throw new TicketError("This event was not found.");
    if (event.status === "cancelled") throw new TicketError("This event has been cancelled.");

    const types = new Map(listTicketTypes(db, event.id).map((t) => [t.id, t]));
    const lines = input.lines.filter((l) => l.quantity > 0);
    if (lines.length === 0) throw new TicketError("Choose at least one ticket.");

    let total = 0;
    let count = 0;
    const priced: { type: TicketTypeRow; quantity: number }[] = [];
    for (const line of lines) {
      const type = types.get(line.ticketTypeId);
      if (!type) throw new TicketError("One of the chosen tickets is no longer available. Refresh the page.");
      if (!Number.isInteger(line.quantity) || line.quantity > type.max_per_order) {
        throw new TicketError(`You can buy up to ${type.max_per_order} ${type.name} tickets at a time.`);
      }
      const avail = availability(db, event, type, at);
      if (avail.state === "ended") throw new TicketError(`${type.name} tickets are no longer on sale.`);
      if (avail.state === "not_started") throw new TicketError(`${type.name} tickets are not on sale yet.`);
      if (avail.state === "sold_out") throw new TicketError(`${type.name} tickets are sold out.`);
      if (avail.state !== "on_sale") throw new TicketError("Tickets for this event are not on sale.");
      if (avail.remaining !== null && line.quantity > avail.remaining) {
        throw new TicketError(`Only ${avail.remaining} ${type.name} tickets are left.`);
      }
      total += type.price * line.quantity;
      count += line.quantity;
      priced.push({ type, quantity: line.quantity });
    }
    // The per-type checks above can each pass while the event as a whole overflows.
    if (event.capacity !== null && count > event.capacity - heldForEvent(db, event.id, at)) {
      throw new TicketError("Not enough tickets left for this order. Try fewer tickets.");
    }

    const organizer = db.prepare("SELECT commission_percent FROM organizers WHERE id = ?").get(event.organizer_id) as {
      commission_percent: number;
    };
    const commission = Math.round((total * organizer.commission_percent) / 100);
    const expiresAt = new Date(Date.now() + paymentWindowMinutes * 60 * 1000).toISOString();

    let ref = orderRef();
    while (db.prepare("SELECT 1 FROM orders WHERE ref = ?").get(ref)) ref = orderRef();

    const { lastInsertRowid } = db
      .prepare(
        `INSERT INTO orders (ref, access_token, event_id, phone, email, status, total, commission, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
      )
      .run(ref, secretToken(), event.id, input.phone, input.email, total, commission, at, expiresAt);
    const orderId = Number(lastInsertRowid);
    const insertLine = db.prepare(
      "INSERT INTO order_lines (order_id, ticket_type_id, name, unit_price, quantity) VALUES (?, ?, ?, ?, ?)",
    );
    for (const { type, quantity } of priced) insertLine.run(orderId, type.id, type.name, type.price, quantity);
    return getOrder(db, orderId)!;
  });
}

export function getOrder(db: Db, id: number): OrderRow | undefined {
  return db.prepare("SELECT * FROM orders WHERE id = ?").get(id) as OrderRow | undefined;
}

export function getOrderByToken(db: Db, token: string): OrderRow | undefined {
  return db.prepare("SELECT * FROM orders WHERE access_token = ?").get(token) as OrderRow | undefined;
}

export function orderLines(db: Db, orderId: number) {
  return db
    .prepare("SELECT ticket_type_id, name, unit_price, quantity FROM order_lines WHERE order_id = ?")
    .all(orderId) as unknown as { ticket_type_id: number; name: string; unit_price: number; quantity: number }[];
}

export function orderTickets(db: Db, orderId: number): TicketRow[] {
  return db.prepare("SELECT * FROM tickets WHERE order_id = ? ORDER BY id").all(orderId) as unknown as TicketRow[];
}

/** Whether the customer may (re)send an M-Pesa prompt for this order. */
export function canPay(order: OrderRow, at = now()): boolean {
  return (order.status === "pending" || order.status === "failed") && order.expires_at > at;
}

/** Re-opens a failed order for another attempt (the customer pressed "try again"). */
export function reopenForRetry(db: Db, order: OrderRow): void {
  db.prepare("UPDATE orders SET status = 'pending', failure_reason = NULL WHERE id = ? AND status = 'failed'").run(
    order.id,
  );
}

/* ---------------- Payments ---------------- */

export function recordPaymentStart(
  db: Db,
  order: OrderRow,
  provider: string,
  started: StartedPayment,
  phone: string,
): void {
  const at = now();
  db.prepare(
    `INSERT INTO payments (order_id, provider, status, amount, phone, checkout_id, raw, created_at, updated_at)
     VALUES (?, ?, 'initiated', ?, ?, ?, ?, ?, ?)`,
  ).run(order.id, provider, order.total, phone, started.checkoutId, JSON.stringify(started), at, at);
}

export function recordPaymentStartFailure(db: Db, order: OrderRow, reason: string): void {
  db.prepare("UPDATE orders SET status = 'failed', failure_reason = ? WHERE id = ? AND status = 'pending'").run(
    reason,
    order.id,
  );
}

export interface PaymentOutcome {
  order: OrderRow;
  /** True only the first time this order became paid - send the SMS then. */
  newlyPaid: boolean;
}

/**
 * Applies the provider's final result for one attempt. Safe to call twice with
 * the same result (Safaricom does retry callbacks): the second call changes nothing.
 * Tickets are created here and only here, and only for a successful payment.
 */
export function applyPaymentResult(db: Db, result: PaymentResult): PaymentOutcome | null {
  return transaction(db, () => {
    const payment = db
      .prepare("SELECT id, order_id, status, amount FROM payments WHERE checkout_id = ?")
      .get(result.checkoutId) as { id: number; order_id: number; status: string; amount: number } | undefined;
    if (!payment) return null;
    const order = getOrder(db, payment.order_id)!;
    if (payment.status !== "initiated") return { order, newlyPaid: false };

    const at = now();
    db.prepare(
      `UPDATE payments SET status = ?, receipt = ?, result_code = ?, result_desc = ?, raw = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      result.success ? "success" : "failed",
      result.receipt ?? null,
      result.resultCode,
      result.resultDesc,
      JSON.stringify(result.raw),
      at,
      payment.id,
    );

    if (!result.success) {
      // Only fail the order if no other attempt is still waiting on the customer.
      const other = db
        .prepare("SELECT 1 FROM payments WHERE order_id = ? AND status = 'initiated'")
        .get(order.id);
      if (!other && order.status === "pending") {
        db.prepare("UPDATE orders SET status = 'failed', failure_reason = ? WHERE id = ?").run(
          result.resultDesc || "Payment failed",
          order.id,
        );
      }
      return { order: getOrder(db, order.id)!, newlyPaid: false };
    }

    if (result.amount !== undefined && result.amount < order.total) {
      // Money arrived but less than the price: never issue tickets, flag it for a refund.
      audit(db, null, "payment.short", `${order.ref}: paid ${result.amount}, expected ${order.total}`);
      db.prepare("UPDATE orders SET failure_reason = ? WHERE id = ?").run(
        `Paid KES ${result.amount}, expected KES ${order.total} - needs refund`,
        order.id,
      );
      return { order: getOrder(db, order.id)!, newlyPaid: false };
    }

    if (order.status === "paid" || order.status === "refunded") {
      // A second successful attempt for the same order: the customer paid twice.
      audit(db, null, "payment.duplicate", `${order.ref}: extra payment ${result.receipt ?? ""} needs refund`);
      return { order, newlyPaid: false };
    }

    // pending, failed or expired: a late success still counts - the customer has paid.
    db.prepare("UPDATE orders SET status = 'paid', paid_at = ?, failure_reason = NULL WHERE id = ?").run(at, order.id);
    issueTickets(db, order.id, order.event_id);
    return { order: getOrder(db, order.id)!, newlyPaid: true };
  });
}

function issueTickets(db: Db, orderId: number, eventId: number): void {
  const insert = db.prepare(
    `INSERT INTO tickets (order_id, event_id, ticket_type_id, code, label, status, created_at)
     VALUES (?, ?, ?, ?, ?, 'valid', ?)`,
  );
  const at = now();
  for (const line of orderLines(db, orderId)) {
    for (let i = 1; i <= line.quantity; i++) {
      const label = line.quantity > 1 ? `${line.name} ${i} of ${line.quantity}` : line.name;
      insert.run(orderId, eventId, line.ticket_type_id, secretToken(16), label, at);
    }
  }
}

/** Marks unpaid orders past their window as expired so their tickets go back on sale. */
export function expireStaleOrders(db: Db): number {
  return Number(
    db.prepare("UPDATE orders SET status = 'expired' WHERE status IN ('pending', 'failed') AND expires_at <= ?").run(now())
      .changes,
  );
}

/**
 * Attempts with no result after 40 s - asked about directly in case a callback was lost.
 * M-Pesa prompts die within a couple of minutes, so after 15 minutes we stop asking.
 */
export function paymentsAwaitingResult(db: Db): { checkout_id: string; provider: string }[] {
  const older = new Date(Date.now() - 40 * 1000).toISOString();
  const newer = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  return db
    .prepare(
      "SELECT checkout_id, provider FROM payments WHERE status = 'initiated' AND created_at < ? AND created_at > ?",
    )
    .all(older, newer) as unknown as { checkout_id: string; provider: string }[];
}

/* ---------------- Gate scanning ---------------- */

export type ScanResult = "valid" | "used" | "invalid" | "void" | "wrong_event";

export interface ScanOutcome {
  result: ScanResult;
  label?: string;
  ticketType?: string;
  ref?: string;
  usedAt?: string;
  usedBy?: string;
}

/**
 * Checks a ticket in. The final UPDATE only succeeds while the ticket is still
 * valid, so when two gate phones scan the same QR at the same moment exactly
 * one gets "valid" and the other gets "already used".
 */
export function scanTicket(db: Db, rawCode: string, eventId: number, staffId: number): ScanOutcome {
  const code = rawCode.trim().startsWith(QR_PREFIX) ? rawCode.trim().slice(QR_PREFIX.length) : rawCode.trim();
  return transaction(db, () => {
    const ticket = db
      .prepare(
        `SELECT t.*, tt.name AS type_name, o.ref, s.name AS used_by_name
         FROM tickets t JOIN ticket_types tt ON tt.id = t.ticket_type_id JOIN orders o ON o.id = t.order_id
         LEFT JOIN staff s ON s.id = t.used_by WHERE t.code = ?`,
      )
      .get(code) as (TicketRow & { type_name: string; ref: string; used_by_name: string | null }) | undefined;

    const log = (result: ScanResult) =>
      db.prepare("INSERT INTO scans (event_id, ticket_id, result, staff_id, created_at) VALUES (?, ?, ?, ?, ?)").run(
        eventId,
        ticket?.id ?? null,
        result,
        staffId,
        now(),
      );

    if (!ticket) {
      log("invalid");
      return { result: "invalid" };
    }
    const info = { label: ticket.label, ticketType: ticket.type_name, ref: ticket.ref };
    if (ticket.event_id !== eventId) {
      log("wrong_event");
      return { result: "wrong_event", ...info };
    }
    if (ticket.status === "void") {
      log("void");
      return { result: "void", ...info };
    }
    const at = now();
    const changed = db
      .prepare("UPDATE tickets SET status = 'used', used_at = ?, used_by = ? WHERE id = ? AND status = 'valid'")
      .run(at, staffId, ticket.id).changes;
    if (Number(changed) === 1) {
      log("valid");
      return { result: "valid", ...info };
    }
    log("used");
    return { result: "used", ...info, usedAt: ticket.used_at ?? undefined, usedBy: ticket.used_by_name ?? undefined };
  });
}

/* ---------------- Refunds ---------------- */

export interface RefundInput {
  orderId: number;
  amount: number;
  reason: string;
  method: string;
  reference: string;
  staffId: number;
}

/** Records a refund paid outside the system (e.g. M-Pesa reversal) and cancels the tickets. */
export function recordRefund(db: Db, input: RefundInput): void {
  transaction(db, () => {
    const order = getOrder(db, input.orderId);
    if (!order) throw new TicketError("Order not found.");
    if (order.status !== "paid") throw new TicketError("Only paid orders can be refunded.");
    if (!Number.isInteger(input.amount) || input.amount <= 0 || input.amount > order.total) {
      throw new TicketError(`Refund amount must be between 1 and ${order.total}.`);
    }
    db.prepare(
      `INSERT INTO refunds (order_id, amount, reason, method, reference, staff_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(order.id, input.amount, input.reason, input.method, input.reference, input.staffId, now());
    db.prepare("UPDATE orders SET status = 'refunded' WHERE id = ?").run(order.id);
    db.prepare("UPDATE tickets SET status = 'void' WHERE order_id = ?").run(order.id);
    audit(db, input.staffId, "order.refund", `${order.ref}: KES ${input.amount} via ${input.method} - ${input.reason}`);
  });
}
