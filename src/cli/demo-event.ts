// Creates the 11 December event with its three ticket types so there is
// something to test with. Everything can be edited afterwards in the admin.
//   npm run demo:event
import "../env.ts";
import { dbPath, ensureDataDirs } from "../config.ts";
import { now, openDb, transaction } from "../db.ts";
import { nairobiLocalToIso } from "../util.ts";

ensureDataDirs();
const db = openDb(dbPath);
const slug = "junub-adik-live-2026-12-11";

if (db.prepare("SELECT 1 FROM events WHERE slug = ?").get(slug)) {
  console.log("The demo event already exists. Edit it in the admin panel.");
  process.exit(0);
}

transaction(db, () => {
  const at = now();
  const { lastInsertRowid } = db
    .prepare(
      `INSERT INTO events (organizer_id, slug, title, tagline, description, category, venue, city, starts_at,
         gates_open_at, status, refund_policy, created_at, updated_at)
       VALUES (1, ?, ?, ?, ?, 'Concert', ?, 'Nairobi', ?, ?, 'published', ?, ?, ?)`,
    )
    .run(
      slug,
      "Junub-Adik Live",
      "One night. One city. Nairobi's biggest celebration of the year.",
      "Join us at City Hall grounds for a night of live music, DJs and good company.\n\nThe event name, line-up and poster are placeholders - change them in the admin panel.",
      "City Hall Grounds",
      nairobiLocalToIso("2026-12-11T18:00"),
      nairobiLocalToIso("2026-12-11T16:00"),
      "Tickets are valid for one entry. If the event is cancelled you will be refunded to the M-Pesa number you paid with. If it is postponed your ticket stays valid for the new date.",
      at,
      at,
    );
  const eventId = Number(lastInsertRowid);
  const addType = db.prepare(
    `INSERT INTO ticket_types (event_id, name, description, price, sales_end, sort_order) VALUES (?, ?, ?, ?, ?, ?)`,
  );
  addType.run(eventId, "Early Bird", "Best price - limited time", 1500, nairobiLocalToIso("2026-12-08T23:59"), 1);
  addType.run(eventId, "Regular", "General entry", 2000, null, 2);
  addType.run(eventId, "VIP", "VIP area and fast-lane entry", 3500, null, 3);
});

console.log("Created 'Junub-Adik Live' - 11 Dec 2026, City Hall Grounds, Nairobi.");
console.log("Early Bird KES 1,500 (until 8 Dec), Regular KES 2,000, VIP KES 3,500.");
