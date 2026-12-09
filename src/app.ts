import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import type { Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import QRCode from "qrcode";
import type { Db } from "./db.ts";
import { audit, now } from "./db.ts";
import { checkOtp, issueOtp, ordersForPhone } from "./lookup.ts";
import * as pages from "./pages.ts";
import { describeResult, parseStkCallback } from "./pay/mpesa.ts";
import type { PaymentProvider, PaymentResult } from "./pay/provider.ts";
import { PaymentStartError } from "./pay/provider.ts";
import { SimulatorProvider } from "./pay/simulator.ts";
import type { SmsSender } from "./sms.ts";
import * as staffDb from "./staff.ts";
import type { Role, Staff } from "./staff.ts";
import * as t from "./tickets.ts";
import { TicketError } from "./tickets.ts";
import { displayPhone, isoToNairobiLocal, kes, nairobiLocalToIso, normalizeKenyanPhone, slugify, youtubeId } from "./util.ts";

export interface AppDeps {
  db: Db;
  payments: PaymentProvider;
  sms: SmsSender;
  publicUrl: string;
  postersDir: string;
  callbackSecret: string;
  paymentWindowMinutes: number;
  secureCookies: boolean;
  clientIp: (c: Context) => string;
}

type Env = { Variables: { staff: Staff } };

const MAX_POSTER_BYTES = 6 * 1024 * 1024;

export function createApp(deps: AppDeps) {
  const { db, payments, sms } = deps;
  const app = new Hono<Env>();
  const simulator = payments instanceof SimulatorProvider ? payments : null;

  const loginThrottle = new staffDb.Throttle(8, 15 * 60 * 1000);
  const orderThrottle = new staffDb.Throttle(12, 10 * 60 * 1000);
  const otpIpThrottle = new staffDb.Throttle(6, 60 * 60 * 1000);
  const otpCheckThrottle = new staffDb.Throttle(20, 15 * 60 * 1000);

  app.use("*", async (c, next) => {
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "same-origin");
    c.header("X-Frame-Options", "DENY");
    c.header("Permissions-Policy", "camera=(self), microphone=(), geolocation=()");
    c.header(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
        "font-src https://fonts.gstatic.com; img-src 'self' data: blob: https://i.ytimg.com; connect-src 'self'; " +
        "frame-src https://www.youtube-nocookie.com https://www.google.com/sorry/; frame-ancestors 'none'; " +
        "base-uri 'self'; form-action 'self'",
    );
  });

  app.onError((error, c) => {
    if (error instanceof TicketError) return c.json({ error: error.message }, 400);
    console.error(error);
    return c.json({ error: "Something went wrong on our side. Please try again." }, 500);
  });

  /* ---------------- Paid-order follow-up ---------------- */

  async function sendTicketSms(order: t.OrderRow) {
    const event = t.getEvent(db, order.event_id)!;
    const count = t.orderTickets(db, order.id).length;
    // Plain ASCII keeps it to one cheap SMS segment.
    await sms.send(
      order.phone,
      `Junub-Adik: Payment received for ${event.title}. ${count} ticket${count > 1 ? "s" : ""}, order ${order.ref}. ` +
        `Your tickets: ${deps.publicUrl}/t/${order.access_token} Show the QR at the gate.`,
    );
  }

  /** The single place a payment result (callback, status check or simulator) is applied. */
  async function handlePaymentResult(result: PaymentResult) {
    const outcome = t.applyPaymentResult(db, result);
    if (outcome?.newlyPaid) await sendTicketSms(outcome.order);
    return outcome;
  }

  async function startPayment(order: t.OrderRow, phone: string) {
    try {
      const event = t.getEvent(db, order.event_id)!;
      const started = await payments.start({
        phone,
        amount: order.total,
        accountRef: order.ref,
        description: event.title,
      });
      t.recordPaymentStart(db, order, payments.name, started, phone);
      return { checkoutId: started.checkoutId };
    } catch (error) {
      const message =
        error instanceof PaymentStartError ? error.message : "We couldn't reach M-Pesa. Please try again in a moment.";
      if (!(error instanceof PaymentStartError)) console.error("[payments] start failed:", error);
      t.recordPaymentStartFailure(db, order, message);
      throw new TicketError(message);
    }
  }

  /* ---------------- Public pages ---------------- */

  app.get("/", (c) => {
    const cards = t.listPublicEvents(db).map((event) => {
      const types = t.listTicketTypes(db, event.id).filter((ty) => ty.active);
      const views = types.map((type) => ({ type, avail: t.availability(db, event, type) }));
      const selling = views.filter((v) => v.avail.state === "on_sale");
      const prices = (selling.length ? selling : views).map((v) => v.type.price);
      return { event, fromPrice: prices.length ? Math.min(...prices) : null, onSale: selling.length > 0 };
    });
    return c.html(pages.homePage(cards, deps.publicUrl));
  });

  app.get("/e/:slug", (c) => {
    const event = t.getEventBySlug(db, c.req.param("slug"));
    if (!event || event.status === "draft") return c.html(pages.notFoundPage(), 404);
    const types = t
      .listTicketTypes(db, event.id)
      .filter((type) => type.active)
      .map((type) => ({ type, availability: t.availability(db, event, type) }));
    return c.html(pages.eventPage(event, types, deps.publicUrl, simulator !== null));
  });

  app.get("/t/:token", async (c) => {
    const order = t.getOrderByToken(db, c.req.param("token"));
    if (!order) return c.html(pages.notFoundPage(), 404);
    c.header("Cache-Control", "no-store");
    c.header("X-Robots-Tag", "noindex");
    const event = t.getEvent(db, order.event_id)!;
    const tickets = await Promise.all(
      t.orderTickets(db, order.id).map(async (ticket) => ({
        ticket,
        qrSvg: await QRCode.toString(t.QR_PREFIX + ticket.code, {
          type: "svg",
          errorCorrectionLevel: "M",
          margin: 1,
          color: { dark: "#120d1c", light: "#ffffff" },
        }),
      })),
    );
    return c.html(pages.ticketPage(event, order, tickets, t.orderLines(db, order.id)));
  });

  app.get("/tickets", (c) => c.html(pages.findPage()));
  app.get("/terms", (c) => c.html(pages.termsPage()));

  /* ---------------- Checkout API ---------------- */

  app.post("/api/orders", async (c) => {
    if (!orderThrottle.take(deps.clientIp(c))) {
      return c.json({ error: "Too many attempts. Please wait a few minutes and try again." }, 429);
    }
    const body = await c.req.json().catch(() => ({}));
    const phone = normalizeKenyanPhone(String(body.phone ?? ""));
    if (!phone) throw new TicketError("Enter a valid Safaricom number, like 0712 345 678.");
    const email = String(body.email ?? "").trim();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new TicketError("That email address doesn't look right.");
    if (body.agree !== true) throw new TicketError("Please accept the ticket and refund terms.");
    const lines = Array.isArray(body.lines)
      ? body.lines.map((l: { ticketTypeId?: unknown; quantity?: unknown }) => ({
          ticketTypeId: Number(l?.ticketTypeId),
          quantity: Number(l?.quantity),
        }))
      : [];

    const order = t.createOrder(
      db,
      { eventId: Number(body.eventId), lines, phone, email: email || null },
      deps.paymentWindowMinutes,
    );
    const { checkoutId } = await startPayment(order, phone);
    return c.json({
      token: order.access_token,
      ref: order.ref,
      amount: kes(order.total),
      phone: displayPhone(phone),
      checkoutId: simulator ? checkoutId : undefined,
    });
  });

  app.post("/api/orders/:token/pay", async (c) => {
    const order = t.getOrderByToken(db, c.req.param("token"));
    if (!order) return c.json({ error: "Order not found." }, 404);
    if (!t.canPay(order)) {
      return c.json({ error: "This order has timed out. Please start again.", restart: true }, 400);
    }
    if (!orderThrottle.take(deps.clientIp(c))) {
      return c.json({ error: "Too many attempts. Please wait a few minutes and try again." }, 429);
    }
    const body = await c.req.json().catch(() => ({}));
    const phone = body.phone ? normalizeKenyanPhone(String(body.phone)) : order.phone;
    if (!phone) throw new TicketError("Enter a valid Safaricom number, like 0712 345 678.");
    if (phone !== order.phone) db.prepare("UPDATE orders SET phone = ? WHERE id = ?").run(phone, order.id);
    t.reopenForRetry(db, order);
    const { checkoutId } = await startPayment(t.getOrder(db, order.id)!, phone);
    return c.json({ phone: displayPhone(phone), amount: kes(order.total), checkoutId: simulator ? checkoutId : undefined });
  });

  app.get("/api/orders/:token/status", (c) => {
    const order = t.getOrderByToken(db, c.req.param("token"));
    if (!order) return c.json({ error: "Order not found." }, 404);
    c.header("Cache-Control", "no-store");
    const lastPayment = db
      .prepare("SELECT result_code, result_desc FROM payments WHERE order_id = ? ORDER BY id DESC LIMIT 1")
      .get(order.id) as { result_code: string | null; result_desc: string | null } | undefined;
    let reason: string | null = null;
    if (order.status === "failed") {
      reason = lastPayment?.result_code
        ? describeResult(lastPayment.result_code, lastPayment.result_desc ?? "")
        : order.failure_reason;
    }
    return c.json({
      status: order.status,
      reason,
      canRetry: t.canPay(order),
      ticketUrl: order.status === "paid" ? `/t/${order.access_token}` : null,
    });
  });

  // Safaricom posts payment results here. The secret in the path keeps strangers out;
  // the checkout id must also match an attempt we started.
  // Safaricom refuses callback URLs containing words like "mpesa", so the live
  // address is /api/pay/...; the older path still works.
  app.on("POST", ["/api/pay/callback/:secret", "/api/mpesa/callback/:secret"], async (c) => {
    if (!deps.callbackSecret || c.req.param("secret") !== deps.callbackSecret) return c.json({ ok: false }, 404);
    const payload = await c.req.json().catch(() => null);
    const result = parseStkCallback(payload);
    if (result) await handlePaymentResult(result);
    else console.warn("[mpesa] callback with unexpected body:", JSON.stringify(payload));
    return c.json({ ResultCode: 0, ResultDesc: "Accepted" });
  });

  app.post("/api/simulate", async (c) => {
    if (!simulator) return c.json({ error: "Not available" }, 404);
    const body = await c.req.json().catch(() => ({}));
    const result = simulator.result(String(body.checkoutId ?? ""), body.paid === true);
    if (!result) return c.json({ error: "Unknown payment" }, 404);
    await handlePaymentResult(result);
    return c.json({ ok: true });
  });

  /* ---------------- Find my tickets ---------------- */

  app.post("/api/lookup/send", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const phone = normalizeKenyanPhone(String(body.phone ?? ""));
    if (!phone) throw new TicketError("Enter a valid Safaricom number, like 0712 345 678.");
    if (!otpIpThrottle.take(deps.clientIp(c))) {
      return c.json({ error: "Too many codes requested. Please try again later." }, 429);
    }
    const message = "If this number bought tickets, a 6-digit code is on its way by SMS.";
    // Only spend an SMS on numbers that actually have tickets, but answer the same either way.
    if (ordersForPhone(db, phone).length === 0) return c.json({ message });
    const otp = issueOtp(db, phone);
    if (!otp.ok) return c.json({ error: `Please wait ${otp.waitSeconds} seconds before asking for another code.` }, 429);
    await sms.send(phone, `Junub-Adik: your code is ${otp.code}. It expires in 10 minutes. Never share it.`);
    return c.json({ message });
  });

  app.post("/api/lookup/verify", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const phone = normalizeKenyanPhone(String(body.phone ?? ""));
    if (!phone) throw new TicketError("Enter a valid Safaricom number.");
    if (!otpCheckThrottle.take(deps.clientIp(c))) return c.json({ error: "Too many attempts. Try again later." }, 429);
    const check = checkOtp(db, phone, String(body.code ?? ""));
    if (check === "wrong") return c.json({ error: "That code is not right. Check the SMS and try again." }, 400);
    if (check === "expired") return c.json({ error: "That code has expired. Ask for a new one." }, 400);
    if (check === "locked") return c.json({ error: "Too many wrong codes. Ask for a new code." }, 400);
    return c.json({ orders: pages.foundOrdersJson(ordersForPhone(db, phone)) });
  });

  /* ---------------- Staff sign-in ---------------- */

  const requireStaff = (...roles: Role[]) =>
    async (c: Context<Env>, next: () => Promise<void>) => {
      const staff = staffDb.staffForSession(db, getCookie(c, staffDb.STAFF_COOKIE));
      if (!staff) return c.json({ error: "Please sign in." }, 401);
      if (roles.length && !roles.includes(staff.role)) return c.json({ error: "You don't have access to this." }, 403);
      c.set("staff", staff);
      await next();
    };
  const managers = requireStaff("owner", "manager");

  app.post("/api/staff/login", async (c) => {
    const ip = deps.clientIp(c);
    if (!loginThrottle.take(ip)) return c.json({ error: "Too many sign-in attempts. Wait 15 minutes." }, 429);
    const body = await c.req.json().catch(() => ({}));
    const staff = await staffDb.signIn(db, String(body.username ?? ""), String(body.password ?? ""));
    if (!staff) return c.json({ error: "Wrong username or password." }, 401);
    loginThrottle.clear(ip);
    setCookie(c, staffDb.STAFF_COOKIE, staffDb.openSession(db, staff.id), {
      httpOnly: true,
      sameSite: "Strict",
      secure: deps.secureCookies,
      path: "/",
      maxAge: 16 * 60 * 60,
    });
    audit(db, staff.id, "staff.login");
    return c.json({ staff });
  });

  app.post("/api/staff/logout", (c) => {
    staffDb.closeSession(db, getCookie(c, staffDb.STAFF_COOKIE));
    deleteCookie(c, staffDb.STAFF_COOKIE, { path: "/" });
    return c.json({ ok: true });
  });

  app.get("/api/staff/me", requireStaff(), (c) => c.json({ staff: c.get("staff") }));

  /* ---------------- Gate scanner ---------------- */

  app.get("/api/scan/events", requireStaff(), (c) => {
    const events = t
      .listPublicEvents(db)
      .filter((e) => e.status !== "cancelled")
      .map((e) => ({ id: e.id, title: e.title, startsAt: e.starts_at, venue: e.venue }));
    return c.json({ events });
  });

  app.post("/api/scan", requireStaff(), async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const eventId = Number(body.eventId);
    if (!t.getEvent(db, eventId)) return c.json({ error: "Choose an event first." }, 400);
    const outcome = t.scanTicket(db, String(body.code ?? ""), eventId, c.get("staff").id);
    return c.json({ ...outcome, ...gateCounts(eventId) });
  });

  app.get("/api/scan/counts/:eventId", requireStaff(), (c) => c.json(gateCounts(Number(c.req.param("eventId")))));

  function gateCounts(eventId: number) {
    const row = db
      .prepare(
        `SELECT SUM(status = 'used') AS inside, SUM(status IN ('valid', 'used')) AS issued FROM tickets WHERE event_id = ?`,
      )
      .get(eventId) as { inside: number | null; issued: number | null };
    return { inside: row.inside ?? 0, issued: row.issued ?? 0 };
  }

  /* ---------------- Admin: events ---------------- */

  app.get("/api/admin/events", managers, (c) => {
    const events = db
      .prepare(
        `SELECT e.id, e.slug, e.title, e.venue, e.starts_at, e.status, e.poster,
           (SELECT COUNT(*) FROM tickets tk WHERE tk.event_id = e.id AND tk.status != 'void') AS sold,
           (SELECT COALESCE(SUM(o.total), 0) FROM orders o WHERE o.event_id = e.id AND o.status = 'paid') AS revenue
         FROM events e ORDER BY e.starts_at DESC`,
      )
      .all();
    return c.json({ events });
  });

  function readEventForm(body: Record<string, unknown>) {
    const text = (key: string, max = 200) => String(body[key] ?? "").trim().slice(0, max);
    const title = text("title", 120);
    const venue = text("venue", 120);
    const startsAt = nairobiLocalToIso(text("startsAt"));
    if (!title) throw new TicketError("Give the event a title.");
    if (!venue) throw new TicketError("Enter the venue.");
    if (!startsAt) throw new TicketError("Enter the date and start time.");
    const gatesRaw = text("gatesOpenAt");
    const gatesOpenAt = gatesRaw ? nairobiLocalToIso(gatesRaw) : null;
    if (gatesRaw && !gatesOpenAt) throw new TicketError("Gates-open time is not valid.");
    const capacityRaw = text("capacity");
    const capacity = capacityRaw ? Number(capacityRaw) : null;
    if (capacity !== null && (!Number.isInteger(capacity) || capacity < 1)) {
      throw new TicketError("Capacity must be a whole number, or empty for no limit.");
    }
    const videoRaw = text("video", 300);
    const video = videoRaw ? youtubeId(videoRaw) : null;
    if (videoRaw && !video) throw new TicketError("That doesn't look like a YouTube video link.");
    const status = text("status") || "draft";
    if (!["draft", "published", "postponed", "cancelled"].includes(status)) throw new TicketError("Unknown status.");
    return {
      title,
      tagline: text("tagline", 160),
      description: text("description", 5000),
      category: text("category", 40) || "Concert",
      venue,
      city: text("city", 60) || "Nairobi",
      startsAt,
      gatesOpenAt,
      capacity,
      status: status as t.EventStatus,
      statusNote: text("statusNote", 300),
      refundPolicy: text("refundPolicy", 2000),
      video,
    };
  }

  app.post("/api/admin/events", managers, async (c) => {
    const form = readEventForm(await c.req.json().catch(() => ({})));
    let slug = slugify(`${form.title} ${form.startsAt.slice(0, 10)}`);
    while (t.getEventBySlug(db, slug)) slug = `${slug}-${randomBytes(2).toString("hex")}`;
    const at = now();
    const { lastInsertRowid } = db
      .prepare(
        `INSERT INTO events (organizer_id, slug, title, tagline, description, category, venue, city, starts_at,
           gates_open_at, status, status_note, capacity, refund_policy, video, created_at, updated_at)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        slug,
        form.title,
        form.tagline,
        form.description,
        form.category,
        form.venue,
        form.city,
        form.startsAt,
        form.gatesOpenAt,
        form.status,
        form.statusNote,
        form.capacity,
        form.refundPolicy,
        form.video,
        at,
        at,
      );
    audit(db, c.get("staff").id, "event.create", form.title);
    return c.json({ id: Number(lastInsertRowid) });
  });

  app.get("/api/admin/events/:id", managers, (c) => {
    const event = t.getEvent(db, Number(c.req.param("id")));
    if (!event) return c.json({ error: "Event not found." }, 404);
    const types = t.listTicketTypes(db, event.id).map((type) => {
      const sold = db
        .prepare("SELECT COUNT(*) AS n FROM tickets WHERE ticket_type_id = ? AND status != 'void'")
        .get(type.id) as { n: number };
      const used = db
        .prepare("SELECT COUNT(*) AS n FROM order_lines WHERE ticket_type_id = ?")
        .get(type.id) as { n: number };
      return {
        ...type,
        salesStartLocal: isoToNairobiLocal(type.sales_start),
        salesEndLocal: isoToNairobiLocal(type.sales_end),
        sold: sold.n,
        revenue: sold.n * type.price,
        availability: t.availability(db, event, type),
        hasOrders: used.n > 0,
      };
    });
    const totals = db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN status = 'paid' THEN total END), 0) AS revenue,
           COUNT(CASE WHEN status = 'paid' THEN 1 END) AS paid_orders,
           COUNT(CASE WHEN status = 'pending' THEN 1 END) AS pending_orders,
           COUNT(CASE WHEN status = 'refunded' THEN 1 END) AS refunded_orders
         FROM orders WHERE event_id = ?`,
      )
      .get(event.id);
    return c.json({
      event: {
        ...event,
        startsAtLocal: isoToNairobiLocal(event.starts_at),
        gatesOpenAtLocal: isoToNairobiLocal(event.gates_open_at),
        url: `${deps.publicUrl}/e/${event.slug}`,
      },
      types,
      totals,
      gate: gateCounts(event.id),
    });
  });

  app.put("/api/admin/events/:id", managers, async (c) => {
    const event = t.getEvent(db, Number(c.req.param("id")));
    if (!event) return c.json({ error: "Event not found." }, 404);
    const form = readEventForm(await c.req.json().catch(() => ({})));
    db.prepare(
      `UPDATE events SET title = ?, tagline = ?, description = ?, category = ?, venue = ?, city = ?, starts_at = ?,
         gates_open_at = ?, status = ?, status_note = ?, capacity = ?, refund_policy = ?, video = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      form.title,
      form.tagline,
      form.description,
      form.category,
      form.venue,
      form.city,
      form.startsAt,
      form.gatesOpenAt,
      form.status,
      form.statusNote,
      form.capacity,
      form.refundPolicy,
      form.video,
      now(),
      event.id,
    );
    const changes = event.status !== form.status ? ` (status ${event.status} -> ${form.status})` : "";
    audit(db, c.get("staff").id, "event.update", `${form.title}${changes}`);
    return c.json({ ok: true });
  });

  app.post("/api/admin/events/:id/poster", managers, async (c) => {
    const event = t.getEvent(db, Number(c.req.param("id")));
    if (!event) return c.json({ error: "Event not found." }, 404);
    const form = await c.req.parseBody();
    const file = form.poster;
    if (!(file instanceof File)) throw new TicketError("Choose an image file.");
    if (file.size > MAX_POSTER_BYTES) throw new TicketError("The poster must be smaller than 6 MB.");
    const bytes = Buffer.from(await file.arrayBuffer());
    const ext = imageExtension(bytes);
    if (!ext) throw new TicketError("The poster must be a JPG, PNG or WebP image.");
    const name = `event-${event.id}-${randomBytes(6).toString("hex")}.${ext}`;
    writeFileSync(join(deps.postersDir, name), bytes);
    db.prepare("UPDATE events SET poster = ?, updated_at = ? WHERE id = ?").run(name, now(), event.id);
    audit(db, c.get("staff").id, "event.poster", event.title);
    return c.json({ poster: name });
  });

  /* ---------------- Admin: ticket types ---------------- */

  function readTypeForm(body: Record<string, unknown>) {
    const name = String(body.name ?? "").trim().slice(0, 60);
    const price = Number(body.price);
    if (!name) throw new TicketError("Give the ticket type a name, like VIP.");
    if (!Number.isInteger(price) || price < 1) throw new TicketError("Price must be a whole number of shillings.");
    const when = (key: string, label: string) => {
      const raw = String(body[key] ?? "").trim();
      if (!raw) return null;
      const iso = nairobiLocalToIso(raw);
      if (!iso) throw new TicketError(`${label} is not a valid date and time.`);
      return iso;
    };
    const salesStart = when("salesStart", "Sales start");
    const salesEnd = when("salesEnd", "Sales end");
    if (salesStart && salesEnd && salesEnd <= salesStart) throw new TicketError("Sales must end after they start.");
    const qtyRaw = String(body.quantity ?? "").trim();
    const quantity = qtyRaw ? Number(qtyRaw) : null;
    if (quantity !== null && (!Number.isInteger(quantity) || quantity < 0)) {
      throw new TicketError("Quantity must be a whole number, or empty for no limit.");
    }
    const maxPerOrder = Number(body.maxPerOrder ?? 10);
    if (!Number.isInteger(maxPerOrder) || maxPerOrder < 1 || maxPerOrder > 50) {
      throw new TicketError("Max per order must be between 1 and 50.");
    }
    return {
      name,
      description: String(body.description ?? "").trim().slice(0, 200),
      price,
      salesStart,
      salesEnd,
      quantity,
      maxPerOrder,
      active: body.active === false ? 0 : 1,
      sortOrder: Number(body.sortOrder) || 0,
    };
  }

  app.post("/api/admin/events/:id/types", managers, async (c) => {
    const event = t.getEvent(db, Number(c.req.param("id")));
    if (!event) return c.json({ error: "Event not found." }, 404);
    const f = readTypeForm(await c.req.json().catch(() => ({})));
    db.prepare(
      `INSERT INTO ticket_types (event_id, name, description, price, sales_start, sales_end, quantity, max_per_order, active, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(event.id, f.name, f.description, f.price, f.salesStart, f.salesEnd, f.quantity, f.maxPerOrder, f.active, f.sortOrder);
    audit(db, c.get("staff").id, "ticket_type.create", `${event.title}: ${f.name} ${kes(f.price)}`);
    return c.json({ ok: true });
  });

  app.put("/api/admin/types/:id", managers, async (c) => {
    const id = Number(c.req.param("id"));
    const before = db.prepare("SELECT * FROM ticket_types WHERE id = ?").get(id) as t.TicketTypeRow | undefined;
    if (!before) return c.json({ error: "Ticket type not found." }, 404);
    const f = readTypeForm(await c.req.json().catch(() => ({})));
    db.prepare(
      `UPDATE ticket_types SET name = ?, description = ?, price = ?, sales_start = ?, sales_end = ?, quantity = ?,
         max_per_order = ?, active = ?, sort_order = ? WHERE id = ?`,
    ).run(f.name, f.description, f.price, f.salesStart, f.salesEnd, f.quantity, f.maxPerOrder, f.active, f.sortOrder, id);
    // Price changes only affect new orders: each order keeps the price it was sold at.
    const changed = [
      before.price !== f.price ? `price ${before.price} -> ${f.price}` : "",
      before.sales_end !== f.salesEnd ? `sales end ${before.sales_end ?? "none"} -> ${f.salesEnd ?? "none"}` : "",
      before.active !== f.active ? (f.active ? "turned on" : "turned off") : "",
    ].filter(Boolean);
    audit(db, c.get("staff").id, "ticket_type.update", `${f.name}${changed.length ? ": " + changed.join(", ") : ""}`);
    return c.json({ ok: true });
  });

  app.delete("/api/admin/types/:id", managers, (c) => {
    const id = Number(c.req.param("id"));
    const used = db.prepare("SELECT 1 FROM order_lines WHERE ticket_type_id = ? LIMIT 1").get(id);
    if (used) throw new TicketError("People have ordered this ticket type, so it can't be deleted. Turn it off instead.");
    db.prepare("DELETE FROM ticket_types WHERE id = ?").run(id);
    audit(db, c.get("staff").id, "ticket_type.delete", String(id));
    return c.json({ ok: true });
  });

  /* ---------------- Admin: orders & refunds ---------------- */

  app.get("/api/admin/orders", managers, (c) => {
    const eventId = Number(c.req.query("event") ?? 0);
    const status = c.req.query("status") ?? "";
    const q = (c.req.query("q") ?? "").trim();
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (eventId) {
      where.push("o.event_id = ?");
      params.push(eventId);
    }
    if (["pending", "paid", "failed", "expired", "refunded"].includes(status)) {
      where.push("o.status = ?");
      params.push(status);
    }
    if (q) {
      const phone = normalizeKenyanPhone(q);
      where.push("(o.ref = ? OR o.phone = ? OR o.id IN (SELECT order_id FROM payments WHERE receipt = ?))");
      params.push(q.toUpperCase(), phone ?? q, q.toUpperCase());
    }
    const orders = db
      .prepare(
        `SELECT o.id, o.ref, o.phone, o.status, o.total, o.created_at, o.paid_at, o.failure_reason, e.title AS event,
           (SELECT GROUP_CONCAT(quantity || ' x ' || name, ', ') FROM order_lines WHERE order_id = o.id) AS items,
           (SELECT receipt FROM payments WHERE order_id = o.id AND status = 'success' ORDER BY id DESC LIMIT 1) AS receipt
         FROM orders o JOIN events e ON e.id = o.event_id
         ${where.length ? "WHERE " + where.join(" AND ") : ""}
         ORDER BY o.id DESC LIMIT 300`,
      )
      .all(...params);
    return c.json({ orders });
  });

  app.get("/api/admin/orders/:id", managers, (c) => {
    const order = t.getOrder(db, Number(c.req.param("id")));
    if (!order) return c.json({ error: "Order not found." }, 404);
    const event = t.getEvent(db, order.event_id)!;
    return c.json({
      order: { ...order, ticketUrl: `${deps.publicUrl}/t/${order.access_token}`, event: event.title },
      lines: t.orderLines(db, order.id),
      tickets: db
        .prepare(
          `SELECT tk.id, tk.label, tk.status, tk.used_at, s.name AS used_by FROM tickets tk
           LEFT JOIN staff s ON s.id = tk.used_by WHERE tk.order_id = ? ORDER BY tk.id`,
        )
        .all(order.id),
      payments: db
        .prepare(
          "SELECT provider, status, amount, phone, receipt, result_code, result_desc, created_at FROM payments WHERE order_id = ? ORDER BY id",
        )
        .all(order.id),
      refund: db
        .prepare(
          "SELECT r.*, s.name AS staff_name FROM refunds r JOIN staff s ON s.id = r.staff_id WHERE r.order_id = ?",
        )
        .get(order.id) ?? null,
    });
  });

  app.post("/api/admin/orders/:id/refund", managers, async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const reason = String(body.reason ?? "").trim();
    const method = String(body.method ?? "").trim();
    if (reason.length < 3) throw new TicketError("Write the reason for the refund.");
    if (!method) throw new TicketError("Say how the money was returned.");
    t.recordRefund(db, {
      orderId: Number(c.req.param("id")),
      amount: Number(body.amount),
      reason: reason.slice(0, 500),
      method: method.slice(0, 60),
      reference: String(body.reference ?? "").trim().slice(0, 60),
      staffId: c.get("staff").id,
    });
    return c.json({ ok: true });
  });

  app.post("/api/admin/orders/:id/resend", managers, async (c) => {
    const order = t.getOrder(db, Number(c.req.param("id")));
    if (!order || order.status !== "paid") throw new TicketError("Only paid orders have tickets to send.");
    await sendTicketSms(order);
    audit(db, c.get("staff").id, "order.resend_sms", order.ref);
    return c.json({ ok: true });
  });

  app.get("/api/admin/events/:id/sales.csv", managers, (c) => {
    const event = t.getEvent(db, Number(c.req.param("id")));
    if (!event) return c.json({ error: "Event not found." }, 404);
    const rows = db
      .prepare(
        `SELECT o.ref, o.status, o.phone, o.total, o.paid_at,
           (SELECT GROUP_CONCAT(quantity || ' x ' || name, '; ') FROM order_lines WHERE order_id = o.id) AS items,
           (SELECT receipt FROM payments WHERE order_id = o.id AND status = 'success' ORDER BY id DESC LIMIT 1) AS receipt
         FROM orders o WHERE o.event_id = ? AND o.status IN ('paid', 'refunded') ORDER BY o.paid_at`,
      )
      .all(event.id) as Record<string, string | number | null>[];
    const cell = (v: unknown) => {
      const s = v === null || v === undefined ? "" : String(v);
      // Leading = + - @ would run as a formula when opened in Excel.
      const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
      return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
    };
    const header = ["Order", "Status", "Phone", "Items", "Total KES", "M-Pesa receipt", "Paid at (UTC)"];
    const csv = [header, ...rows.map((r) => [r.ref, r.status, r.phone, r.items, r.total, r.receipt, r.paid_at])]
      .map((r) => r.map(cell).join(","))
      .join("\r\n");
    c.header("Content-Type", "text/csv; charset=utf-8");
    c.header("Content-Disposition", `attachment; filename="${event.slug}-sales.csv"`);
    return c.body("﻿" + csv);
  });

  /* ---------------- Admin: staff, SMS log, activity ---------------- */

  app.get("/api/admin/staff", managers, (c) => c.json({ staff: staffDb.listStaff(db) }));

  app.post("/api/admin/staff", managers, async (c) => {
    const me = c.get("staff");
    const body = await c.req.json().catch(() => ({}));
    const role = String(body.role ?? "scanner") as Role;
    if (!["owner", "manager", "scanner"].includes(role)) throw new TicketError("Unknown role.");
    if (role !== "scanner" && me.role !== "owner") throw new TicketError("Only the owner can add managers.");
    const name = String(body.name ?? "").trim().slice(0, 60);
    const username = String(body.username ?? "").trim().toLowerCase();
    const password = String(body.password ?? "");
    if (!name) throw new TicketError("Enter the person's name.");
    if (!/^[a-z0-9._-]{3,30}$/.test(username)) {
      throw new TicketError("Username: 3-30 letters or numbers, no spaces.");
    }
    if (password.length < staffDb.MIN_PASSWORD) {
      throw new TicketError(`Password must be at least ${staffDb.MIN_PASSWORD} characters.`);
    }
    if (db.prepare("SELECT 1 FROM staff WHERE username = ?").get(username)) {
      throw new TicketError("That username is taken.");
    }
    await staffDb.addStaff(db, name, username, password, role);
    audit(db, me.id, "staff.add", `${username} (${role})`);
    return c.json({ ok: true });
  });

  app.put("/api/admin/staff/:id", managers, async (c) => {
    const me = c.get("staff");
    const target = staffDb.listStaff(db).find((s) => s.id === Number(c.req.param("id")));
    if (!target) return c.json({ error: "Staff member not found." }, 404);
    if (target.role !== "scanner" && me.role !== "owner") throw new TicketError("Only the owner can change managers.");
    const body = await c.req.json().catch(() => ({}));
    if (typeof body.active === "boolean") {
      if (!body.active && target.id === me.id) throw new TicketError("You can't switch off your own account.");
      if (!body.active && target.role === "owner" && staffDb.countOwners(db) <= 1) {
        throw new TicketError("There must always be at least one active owner.");
      }
      staffDb.setActive(db, target.id, body.active);
      audit(db, me.id, body.active ? "staff.enable" : "staff.disable", target.username);
    }
    if (typeof body.password === "string" && body.password) {
      if (body.password.length < staffDb.MIN_PASSWORD) {
        throw new TicketError(`Password must be at least ${staffDb.MIN_PASSWORD} characters.`);
      }
      await staffDb.setPassword(db, target.id, body.password);
      audit(db, me.id, "staff.password", target.username);
    }
    return c.json({ ok: true });
  });

  app.get("/api/admin/sms", managers, (c) =>
    c.json({ messages: db.prepare("SELECT * FROM sms_log ORDER BY id DESC LIMIT 100").all() }),
  );

  app.get("/api/admin/activity", managers, (c) =>
    c.json({
      entries: db
        .prepare(
          `SELECT a.action, a.detail, a.created_at, s.name AS staff FROM audit_log a
           LEFT JOIN staff s ON s.id = a.staff_id ORDER BY a.id DESC LIMIT 200`,
        )
        .all(),
    }),
  );

  app.get("/api/admin/settings", managers, (c) =>
    c.json({ payments: payments.name, publicUrl: deps.publicUrl, testMode: simulator !== null }),
  );

  return { app, handlePaymentResult };
}

/** Recognises JPG, PNG and WebP by their first bytes, not by the file name. */
function imageExtension(bytes: Buffer): string | null {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpg";
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "webp";
  return null;
}
