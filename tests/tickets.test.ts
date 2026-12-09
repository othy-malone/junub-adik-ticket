import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../src/app.ts";
import { openDb, type Db } from "../src/db.ts";
import { parseStkCallback } from "../src/pay/mpesa.ts";
import { SimulatorProvider } from "../src/pay/simulator.ts";
import { createSmsSender, type SmsSender } from "../src/sms.ts";
import { addStaff } from "../src/staff.ts";
import * as t from "../src/tickets.ts";
import { nairobiLocalToIso, normalizeKenyanPhone, youtubeId } from "../src/util.ts";

const SECRET = "test-callback-secret-123";

function setup() {
  const db = openDb(":memory:");
  const payments = new SimulatorProvider();
  const sent: { phone: string; message: string }[] = [];
  const sms: SmsSender = { send: async (phone, message) => void sent.push({ phone, message }) };
  const { app } = createApp({
    db,
    payments,
    sms,
    publicUrl: "https://example.test",
    postersDir: mkdtempSync(join(tmpdir(), "ja-posters-")),
    callbackSecret: SECRET,
    paymentWindowMinutes: 5,
    secureCookies: false,
    clientIp: () => `ip-${Math.random()}`, // no throttling between test requests
  });
  return { db, app, payments, sent };
}

function addEvent(db: Db, opts: { capacity?: number | null; earlyBirdEnds?: string | null; startsAt?: string } = {}) {
  const at = new Date().toISOString();
  const startsAt = opts.startsAt ?? new Date(Date.now() + 30 * 86400_000).toISOString();
  const { lastInsertRowid } = db
    .prepare(
      `INSERT INTO events (organizer_id, slug, title, venue, starts_at, status, capacity, created_at, updated_at)
       VALUES (1, ?, 'Test Night', 'City Hall Grounds', ?, 'published', ?, ?, ?)`,
    )
    .run(`test-${Math.random()}`, startsAt, opts.capacity ?? null, at, at);
  const eventId = Number(lastInsertRowid);
  const add = db.prepare("INSERT INTO ticket_types (event_id, name, price, sales_end, quantity) VALUES (?, ?, ?, ?, ?)");
  const early = Number(add.run(eventId, "Early Bird", 1500, opts.earlyBirdEnds ?? null, null).lastInsertRowid);
  const regular = Number(add.run(eventId, "Regular", 2000, null, null).lastInsertRowid);
  const vip = Number(add.run(eventId, "VIP", 3500, null, 2).lastInsertRowid);
  return { eventId, early, regular, vip };
}

const post = (app: ReturnType<typeof setup>["app"], path: string, body: unknown, cookie?: string) =>
  app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body),
  });

async function buy(ctx: ReturnType<typeof setup>, eventId: number, lines: { ticketTypeId: number; quantity: number }[]) {
  const res = await post(ctx.app, "/api/orders", { eventId, lines, phone: "0712 345 678", agree: true });
  return { res, body: (await res.json()) as { token: string; checkoutId: string; error?: string } };
}

async function staffCookie(ctx: ReturnType<typeof setup>, role: "owner" | "scanner", username: string) {
  await addStaff(ctx.db, username, username, "password123", role);
  const res = await post(ctx.app, "/api/staff/login", { username, password: "password123" });
  assert.equal(res.status, 200);
  return res.headers.get("set-cookie")!.split(";")[0];
}

/* ---------------- Phones & times ---------------- */

test("Kenyan phone numbers are normalised for M-Pesa", () => {
  assert.equal(normalizeKenyanPhone("0712 345 678"), "254712345678");
  assert.equal(normalizeKenyanPhone("+254 712-345-678"), "254712345678");
  assert.equal(normalizeKenyanPhone("712345678"), "254712345678");
  assert.equal(normalizeKenyanPhone("0110123456"), "254110123456");
  assert.equal(normalizeKenyanPhone("0812345678"), null);
  assert.equal(normalizeKenyanPhone("07123"), null);
  assert.equal(normalizeKenyanPhone("hello"), null);
});

test("Nairobi local time converts to UTC (UTC+3)", () => {
  assert.equal(nairobiLocalToIso("2026-12-08T23:59"), "2026-12-08T20:59:00.000Z");
  assert.equal(nairobiLocalToIso("not a date"), null);
});

/* ---------------- Buying ---------------- */

test("an order is priced on the server and issues no tickets until paid", async () => {
  const ctx = setup();
  const ev = addEvent(ctx.db);
  const { res, body } = await buy(ctx, ev.eventId, [
    { ticketTypeId: ev.regular, quantity: 2 },
    { ticketTypeId: ev.vip, quantity: 1 },
  ]);
  assert.equal(res.status, 200);
  const order = t.getOrderByToken(ctx.db, body.token)!;
  assert.equal(order.total, 2 * 2000 + 3500);
  assert.equal(order.status, "pending");
  assert.equal(t.orderTickets(ctx.db, order.id).length, 0, "pending order must have no tickets");

  // The ticket page for a pending order shows no QR code.
  const page = await (await ctx.app.request(`/t/${body.token}`)).text();
  assert.match(page, /Waiting for your payment/);
  assert.doesNotMatch(page, /<svg[^>]*class="?qr/i);
});

test("a cancelled payment issues no tickets and the order can be retried", async () => {
  const ctx = setup();
  const ev = addEvent(ctx.db);
  const { body } = await buy(ctx, ev.eventId, [{ ticketTypeId: ev.regular, quantity: 1 }]);
  await post(ctx.app, "/api/simulate", { checkoutId: body.checkoutId, paid: false });

  const status = await (await ctx.app.request(`/api/orders/${body.token}/status`)).json();
  assert.equal(status.status, "failed");
  assert.equal(status.canRetry, true);
  assert.match(status.reason, /cancelled/i);
  assert.equal(t.orderTickets(ctx.db, t.getOrderByToken(ctx.db, body.token)!.id).length, 0);

  const retry = await post(ctx.app, `/api/orders/${body.token}/pay`, {});
  assert.equal(retry.status, 200);
  const { checkoutId } = await retry.json();
  await post(ctx.app, "/api/simulate", { checkoutId, paid: true });
  assert.equal(t.getOrderByToken(ctx.db, body.token)!.status, "paid");
});

test("a confirmed payment issues one ticket per seat and sends one SMS", async () => {
  const ctx = setup();
  const ev = addEvent(ctx.db);
  const { body } = await buy(ctx, ev.eventId, [{ ticketTypeId: ev.regular, quantity: 3 }]);
  await post(ctx.app, "/api/simulate", { checkoutId: body.checkoutId, paid: true });

  const order = t.getOrderByToken(ctx.db, body.token)!;
  assert.equal(order.status, "paid");
  const tickets = t.orderTickets(ctx.db, order.id);
  assert.equal(tickets.length, 3);
  assert.equal(new Set(tickets.map((x) => x.code)).size, 3, "codes are unique");
  assert.deepEqual(tickets.map((x) => x.label), ["Regular 1 of 3", "Regular 2 of 3", "Regular 3 of 3"]);
  assert.equal(ctx.sent.length, 1);
  assert.match(ctx.sent[0].message, new RegExp(`/t/${body.token}`));

  const page = await (await ctx.app.request(`/t/${body.token}`)).text();
  assert.equal((page.match(/<svg/g) ?? []).length >= 3, true, "three QR codes on the ticket page");
});

test("Early Bird can't be bought after its end date", async () => {
  const ctx = setup();
  const ev = addEvent(ctx.db, { earlyBirdEnds: new Date(Date.now() - 60_000).toISOString() });
  const { res, body } = await buy(ctx, ev.eventId, [{ ticketTypeId: ev.early, quantity: 1 }]);
  assert.equal(res.status, 400);
  assert.match(body.error!, /no longer on sale/);
  // Regular still sells.
  assert.equal((await buy(ctx, ev.eventId, [{ ticketTypeId: ev.regular, quantity: 1 }])).res.status, 200);
});

test("a price change only affects new orders", async () => {
  const ctx = setup();
  const ev = addEvent(ctx.db);
  const first = await buy(ctx, ev.eventId, [{ ticketTypeId: ev.regular, quantity: 1 }]);
  ctx.db.prepare("UPDATE ticket_types SET price = 2500 WHERE id = ?").run(ev.regular);
  const second = await buy(ctx, ev.eventId, [{ ticketTypeId: ev.regular, quantity: 1 }]);
  assert.equal(t.getOrderByToken(ctx.db, first.body.token)!.total, 2000);
  assert.equal(t.getOrderByToken(ctx.db, second.body.token)!.total, 2500);
});

test("limited tickets are held by pending orders and released when they expire", async () => {
  const ctx = setup();
  const ev = addEvent(ctx.db); // VIP quantity 2
  const a = await buy(ctx, ev.eventId, [{ ticketTypeId: ev.vip, quantity: 2 }]);
  assert.equal(a.res.status, 200);
  const b = await buy(ctx, ev.eventId, [{ ticketTypeId: ev.vip, quantity: 1 }]);
  assert.equal(b.res.status, 400);
  assert.match(b.body.error!, /sold out/);

  ctx.db.prepare("UPDATE orders SET expires_at = ? WHERE access_token = ?").run(new Date(Date.now() - 1000).toISOString(), a.body.token);
  t.expireStaleOrders(ctx.db);
  assert.equal((await buy(ctx, ev.eventId, [{ ticketTypeId: ev.vip, quantity: 1 }])).res.status, 200);
});

test("event capacity limits the total across ticket types", async () => {
  const ctx = setup();
  const ev = addEvent(ctx.db, { capacity: 3 });
  assert.equal((await buy(ctx, ev.eventId, [{ ticketTypeId: ev.regular, quantity: 2 }])).res.status, 200);
  const over = await buy(ctx, ev.eventId, [
    { ticketTypeId: ev.regular, quantity: 1 },
    { ticketTypeId: ev.early, quantity: 1 },
  ]);
  assert.equal(over.res.status, 400);
});

test("orders are refused for cancelled events and bad input", async () => {
  const ctx = setup();
  const ev = addEvent(ctx.db);
  const badPhone = await post(ctx.app, "/api/orders", {
    eventId: ev.eventId,
    lines: [{ ticketTypeId: ev.regular, quantity: 1 }],
    phone: "12345",
    agree: true,
  });
  assert.equal(badPhone.status, 400);
  const noTerms = await post(ctx.app, "/api/orders", {
    eventId: ev.eventId,
    lines: [{ ticketTypeId: ev.regular, quantity: 1 }],
    phone: "0712345678",
  });
  assert.equal(noTerms.status, 400);
  const tooMany = await buy(ctx, ev.eventId, [{ ticketTypeId: ev.regular, quantity: 11 }]);
  assert.equal(tooMany.res.status, 400);
  ctx.db.prepare("UPDATE events SET status = 'cancelled' WHERE id = ?").run(ev.eventId);
  const cancelled = await buy(ctx, ev.eventId, [{ ticketTypeId: ev.regular, quantity: 1 }]);
  assert.match(cancelled.body.error!, /cancelled/);
});

/* ---------------- M-Pesa callbacks ---------------- */

function stkCallback(checkoutId: string, amount: number, success = true) {
  return {
    Body: {
      stkCallback: {
        MerchantRequestID: "m-1",
        CheckoutRequestID: checkoutId,
        ResultCode: success ? 0 : 1032,
        ResultDesc: success ? "The service request is processed successfully." : "Request cancelled by user",
        ...(success
          ? {
              CallbackMetadata: {
                Item: [
                  { Name: "Amount", Value: amount },
                  { Name: "MpesaReceiptNumber", Value: "TKL1ABC2DE" },
                  { Name: "TransactionDate", Value: 20261201120000 },
                  { Name: "PhoneNumber", Value: 254712345678 },
                ],
              },
            }
          : {}),
      },
    },
  };
}

test("Safaricom's callback body is read correctly", () => {
  const result = parseStkCallback(stkCallback("ws_CO_1", 2000))!;
  assert.equal(result.success, true);
  assert.equal(result.receipt, "TKL1ABC2DE");
  assert.equal(result.amount, 2000);
  assert.equal(parseStkCallback({ nonsense: true }), null);
});

test("callbacks need the secret, are idempotent, and record the receipt", async () => {
  const ctx = setup();
  const ev = addEvent(ctx.db);
  const { body } = await buy(ctx, ev.eventId, [{ ticketTypeId: ev.regular, quantity: 2 }]);

  const forged = await post(ctx.app, "/api/mpesa/callback/wrong-secret", stkCallback(body.checkoutId, 4000));
  assert.equal(forged.status, 404);
  assert.equal(t.getOrderByToken(ctx.db, body.token)!.status, "pending");

  for (let i = 0; i < 3; i++) {
    const res = await post(ctx.app, `/api/mpesa/callback/${SECRET}`, stkCallback(body.checkoutId, 4000));
    assert.equal(res.status, 200);
  }
  const order = t.getOrderByToken(ctx.db, body.token)!;
  assert.equal(order.status, "paid");
  assert.equal(t.orderTickets(ctx.db, order.id).length, 2, "repeated callbacks must not add tickets");
  assert.equal(ctx.sent.length, 1, "only one SMS");
  const payment = ctx.db.prepare("SELECT receipt FROM payments WHERE order_id = ?").get(order.id) as { receipt: string };
  assert.equal(payment.receipt, "TKL1ABC2DE");
});

test("a callback for an unknown checkout id does nothing", async () => {
  const ctx = setup();
  const res = await post(ctx.app, `/api/pay/callback/${SECRET}`, stkCallback("ws_CO_made_up", 2000));
  assert.equal(res.status, 200);
  assert.equal((ctx.db.prepare("SELECT COUNT(*) AS n FROM tickets").get() as { n: number }).n, 0);
});

test("paying less than the price issues no tickets", async () => {
  const ctx = setup();
  const ev = addEvent(ctx.db);
  const { body } = await buy(ctx, ev.eventId, [{ ticketTypeId: ev.vip, quantity: 1 }]);
  await post(ctx.app, `/api/mpesa/callback/${SECRET}`, stkCallback(body.checkoutId, 1));
  const order = t.getOrderByToken(ctx.db, body.token)!;
  assert.notEqual(order.status, "paid");
  assert.equal(t.orderTickets(ctx.db, order.id).length, 0);
  assert.match(order.failure_reason!, /needs refund/);
});

test("a payment that lands after the order expired still gets its tickets", async () => {
  const ctx = setup();
  const ev = addEvent(ctx.db);
  const { body } = await buy(ctx, ev.eventId, [{ ticketTypeId: ev.regular, quantity: 1 }]);
  ctx.db.prepare("UPDATE orders SET expires_at = ? WHERE access_token = ?").run(new Date(Date.now() - 1000).toISOString(), body.token);
  t.expireStaleOrders(ctx.db);
  assert.equal(t.getOrderByToken(ctx.db, body.token)!.status, "expired");
  await post(ctx.app, `/api/mpesa/callback/${SECRET}`, stkCallback(body.checkoutId, 2000));
  const order = t.getOrderByToken(ctx.db, body.token)!;
  assert.equal(order.status, "paid");
  assert.equal(t.orderTickets(ctx.db, order.id).length, 1);
});

/* ---------------- Gate ---------------- */

async function paidTickets(ctx: ReturnType<typeof setup>, eventId: number, typeId: number, quantity: number) {
  const { body } = await buy(ctx, eventId, [{ ticketTypeId: typeId, quantity }]);
  await post(ctx.app, "/api/simulate", { checkoutId: body.checkoutId, paid: true });
  return t.orderTickets(ctx.db, t.getOrderByToken(ctx.db, body.token)!.id);
}

test("a ticket gets in once; the second scan says already used", async () => {
  const ctx = setup();
  const ev = addEvent(ctx.db);
  const [ticket] = await paidTickets(ctx, ev.eventId, ev.vip, 1);
  const gate = await staffCookie(ctx, "scanner", "gate1");

  const first = await (await post(ctx.app, "/api/scan", { eventId: ev.eventId, code: t.QR_PREFIX + ticket.code }, gate)).json();
  assert.equal(first.result, "valid");
  assert.equal(first.label, "VIP");
  assert.equal(first.inside, 1);

  const second = await (await post(ctx.app, "/api/scan", { eventId: ev.eventId, code: t.QR_PREFIX + ticket.code }, gate)).json();
  assert.equal(second.result, "used");
  assert.equal(second.usedBy, "gate1");
});

test("two gate phones scanning the same ticket: exactly one is let in", async () => {
  const ctx = setup();
  const ev = addEvent(ctx.db);
  const [ticket] = await paidTickets(ctx, ev.eventId, ev.regular, 1);
  const gateA = await staffCookie(ctx, "scanner", "gatea");
  const gateB = await staffCookie(ctx, "scanner", "gateb");
  const results = await Promise.all(
    [gateA, gateB, gateA, gateB].map(async (cookie) =>
      (await (await post(ctx.app, "/api/scan", { eventId: ev.eventId, code: ticket.code }, cookie)).json()).result,
    ),
  );
  assert.equal(results.filter((r) => r === "valid").length, 1);
  assert.equal(results.filter((r) => r === "used").length, 3);
});

test("fake, wrong-event and refunded tickets are refused", async () => {
  const ctx = setup();
  const ev = addEvent(ctx.db);
  const other = addEvent(ctx.db);
  const [ticket] = await paidTickets(ctx, ev.eventId, ev.regular, 1);
  const owner = await staffCookie(ctx, "owner", "boss");
  const scan = async (eventId: number, code: string) =>
    (await (await post(ctx.app, "/api/scan", { eventId, code }, owner)).json()).result;

  assert.equal(await scan(ev.eventId, "JAT1:not-a-real-code"), "invalid");
  assert.equal(await scan(other.eventId, ticket.code), "wrong_event");

  const refund = await post(
    ctx.app,
    `/api/admin/orders/${ticket.order_id}/refund`,
    { amount: 2000, method: "M-Pesa reversal", reason: "Customer request" },
    owner,
  );
  assert.equal(refund.status, 200);
  assert.equal(await scan(ev.eventId, ticket.code), "void");
  assert.equal(t.getOrder(ctx.db, ticket.order_id)!.status, "refunded");
  assert.equal((ctx.db.prepare("SELECT COUNT(*) AS n FROM refunds").get() as { n: number }).n, 1);
});

/* ---------------- Staff permissions ---------------- */

test("scanners can't use the admin; signed-out users can't scan", async () => {
  const ctx = setup();
  const ev = addEvent(ctx.db);
  const gate = await staffCookie(ctx, "scanner", "gate9");
  assert.equal((await ctx.app.request("/api/admin/events", { headers: { Cookie: gate } })).status, 403);
  assert.equal((await post(ctx.app, "/api/scan", { eventId: ev.eventId, code: "x" })).status, 401);
  assert.equal((await post(ctx.app, "/api/staff/login", { username: "gate9", password: "wrong-pass" })).status, 401);
});

test("admin can change the Early Bird end date and price", async () => {
  const ctx = setup();
  const ev = addEvent(ctx.db);
  const owner = await staffCookie(ctx, "owner", "owner1");
  const res = await ctx.app.request(`/api/admin/types/${ev.early}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", Cookie: owner },
    body: JSON.stringify({ name: "Early Bird", price: 1200, salesEnd: "2026-12-08T23:59", maxPerOrder: 10 }),
  });
  assert.equal(res.status, 200);
  const type = ctx.db.prepare("SELECT price, sales_end FROM ticket_types WHERE id = ?").get(ev.early) as {
    price: number;
    sales_end: string;
  };
  assert.equal(type.price, 1200);
  assert.equal(type.sales_end, "2026-12-08T20:59:00.000Z");
  const log = ctx.db.prepare("SELECT detail FROM audit_log WHERE action = 'ticket_type.update'").get() as { detail: string };
  assert.match(log.detail, /price 1500 -> 1200/);
});

/* ---------------- Find my tickets ---------------- */

test("ticket lookup needs the SMS code, and the code works once", async () => {
  const ctx = setup();
  const ev = addEvent(ctx.db);
  await paidTickets(ctx, ev.eventId, ev.regular, 1);
  ctx.sent.length = 0;

  await post(ctx.app, "/api/lookup/send", { phone: "0712345678" });
  const code = ctx.sent.at(-1)!.message.match(/(\d{6})/)![1];

  const wrong = await post(ctx.app, "/api/lookup/verify", { phone: "0712345678", code: code === "000000" ? "111111" : "000000" });
  assert.equal(wrong.status, 400);
  const right = await post(ctx.app, "/api/lookup/verify", { phone: "0712345678", code });
  assert.equal(right.status, 200);
  const { orders } = await right.json();
  assert.equal(orders.length, 1);
  assert.match(orders[0].url, /^\/t\//);
  assert.equal((await post(ctx.app, "/api/lookup/verify", { phone: "0712345678", code })).status, 400);

  // A number with no tickets gets the same answer but no SMS is spent.
  const before = ctx.sent.length;
  const none = await post(ctx.app, "/api/lookup/send", { phone: "0799000111" });
  assert.equal(none.status, 200);
  assert.equal(ctx.sent.length, before);
});

/* ---------------- Pages ---------------- */

test("home and event pages render with prices in KES", async () => {
  const ctx = setup();
  const ev = addEvent(ctx.db);
  const home = await (await ctx.app.request("/")).text();
  assert.match(home, /Test Night/);
  assert.match(home, /From KES 1,500/);
  const slug = (ctx.db.prepare("SELECT slug FROM events WHERE id = ?").get(ev.eventId) as { slug: string }).slug;
  const page = await (await ctx.app.request(`/e/${slug}`)).text();
  assert.match(page, /KES 3,500/);
  assert.match(page, /Pay with M-Pesa/);
  assert.equal((await ctx.app.request("/e/nope")).status, 404);
});

/* ---------------- Artist video ---------------- */

test("YouTube links of every usual shape give the video id; other links don't", () => {
  for (const link of [
    "https://www.youtube.com/watch?v=abcDEF12_-3",
    "https://youtube.com/watch?feature=share&v=abcDEF12_-3",
    "https://m.youtube.com/watch?v=abcDEF12_-3",
    "https://youtu.be/abcDEF12_-3?si=xyz",
    "https://www.youtube.com/shorts/abcDEF12_-3",
    "https://www.youtube.com/embed/abcDEF12_-3",
    "https://www.youtube.com/live/abcDEF12_-3",
  ]) {
    assert.equal(youtubeId(link), "abcDEF12_-3", link);
  }
  for (const link of ["", "not a link", "https://vimeo.com/123456", "https://www.youtube.com/watch?v=short", "https://evil.com/watch?v=abcDEF12_-3"]) {
    assert.equal(youtubeId(link), null, link);
  }
});

test("admin saves an event's YouTube video and the home page plays it at the top", async () => {
  const ctx = setup();
  const cookie = await staffCookie(ctx, "owner", "boss");
  const { eventId } = addEvent(ctx.db);
  const base = {
    title: "Test Night",
    venue: "City Hall Grounds",
    startsAt: "2030-12-11T18:00",
    status: "published",
  };
  const put = (body: unknown) =>
    ctx.app.request(`/api/admin/events/${eventId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify(body),
    });

  assert.equal((await put({ ...base, video: "https://vimeo.com/1" })).status, 400);
  assert.equal((await put({ ...base, video: "https://youtu.be/abcDEF12_-3" })).status, 200);
  const res = await ctx.app.request("/");
  const home = await res.text();
  assert.match(home, /youtube-nocookie\.com\/embed\/abcDEF12_-3\?autoplay=1&amp;mute=1/);
  assert.match(home, /href="https:\/\/www\.youtube\.com\/watch\?v=abcDEF12_-3" target="_blank"/);
  assert.match(home, /enablejsapi=1/);
  assert.match(home, /id="sound-toggle"/);
  assert.match(home, /src="\/js\/video-banner\.js"/);
  assert.match(res.headers.get("content-security-policy")!, /frame-src https:\/\/www\.youtube-nocookie\.com/);

  // Clearing the link removes the banner.
  assert.equal((await put({ ...base, video: "" })).status, 200);
  assert.doesNotMatch(await (await ctx.app.request("/")).text(), /video-banner/);
});

/* ---------------- Real SMS (Africa's Talking) ---------------- */

test("an SMS counts as sent only when Africa's Talking accepts the recipient", async () => {
  const db = openDb(":memory:");
  const sender = createSmsSender(db, "africastalking", { username: "junubadik", apiKey: "test-key", senderId: "" });
  const realFetch = globalThis.fetch;
  const reply = (statusCode: number, status: string) =>
    new Response(JSON.stringify({ SMSMessageData: { Recipients: [{ statusCode, status, number: "+254700000000" }] } }), {
      status: 201,
    });
  const replies = [reply(101, "Success"), reply(405, "InsufficientBalance"), new Response("Bad key", { status: 401 })];
  const sent: { url: string; body: string; key: string | null }[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url: String(url), body: String(init.body), key: new Headers(init.headers).get("apiKey") });
    return replies.shift()!;
  }) as typeof fetch;
  try {
    for (let i = 0; i < 3; i++) await sender.send("254700000000", `message ${i}`);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(sent[0].url, "https://api.africastalking.com/version1/messaging");
  assert.match(sent[0].body, /to=%2B254700000000/);
  assert.equal(sent[0].key, "test-key");
  const statuses = (db.prepare("SELECT status FROM sms_log ORDER BY id").all() as { status: string }[]).map((r) => r.status);
  assert.deepEqual(statuses, ["sent", "failed (InsufficientBalance)", "failed (HTTP 401)"]);
});
