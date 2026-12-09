// "Find my tickets": a customer proves they own a phone number with a one-time
// SMS code, then sees every ticket bought with that number.
import { randomInt } from "node:crypto";
import type { Db } from "./db.ts";
import { sha256 } from "./util.ts";

const CODE_MINUTES = 10;
const RESEND_SECONDS = 60;
const MAX_TRIES = 5;

const codeHash = (phone: string, code: string) => sha256(`${phone}:${code}`);

export type OtpRequest = { ok: true; code: string } | { ok: false; waitSeconds: number };

/** Makes a new code for this phone (replacing any old one). The caller sends it by SMS. */
export function issueOtp(db: Db, phone: string): OtpRequest {
  const existing = db.prepare("SELECT sent_at FROM otp_codes WHERE phone = ?").get(phone) as
    | { sent_at: number }
    | undefined;
  const since = existing ? (Date.now() - existing.sent_at) / 1000 : Infinity;
  if (since < RESEND_SECONDS) return { ok: false, waitSeconds: Math.ceil(RESEND_SECONDS - since) };

  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  db.prepare(
    `INSERT INTO otp_codes (phone, code_hash, expires_at, attempts, sent_at) VALUES (?, ?, ?, 0, ?)
     ON CONFLICT(phone) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at,
       attempts = 0, sent_at = excluded.sent_at`,
  ).run(phone, codeHash(phone, code), Date.now() + CODE_MINUTES * 60 * 1000, Date.now());
  return { ok: true, code };
}

export type OtpCheck = "ok" | "wrong" | "expired" | "locked";

export function checkOtp(db: Db, phone: string, code: string): OtpCheck {
  const row = db.prepare("SELECT code_hash, expires_at, attempts FROM otp_codes WHERE phone = ?").get(phone) as
    | { code_hash: string; expires_at: number; attempts: number }
    | undefined;
  if (!row || row.expires_at < Date.now()) return "expired";
  if (row.attempts >= MAX_TRIES) return "locked";
  if (row.code_hash !== codeHash(phone, code.replace(/[^0-9]/g, ""))) {
    db.prepare("UPDATE otp_codes SET attempts = attempts + 1 WHERE phone = ?").run(phone);
    return row.attempts + 1 >= MAX_TRIES ? "locked" : "wrong";
  }
  // A code works once.
  db.prepare("DELETE FROM otp_codes WHERE phone = ?").run(phone);
  return "ok";
}

export interface FoundOrder {
  ref: string;
  access_token: string;
  status: string;
  total: number;
  paid_at: string;
  title: string;
  starts_at: string;
  venue: string;
}

export function ordersForPhone(db: Db, phone: string): FoundOrder[] {
  return db
    .prepare(
      `SELECT o.ref, o.access_token, o.status, o.total, o.paid_at, e.title, e.starts_at, e.venue
       FROM orders o JOIN events e ON e.id = o.event_id
       WHERE o.phone = ? AND o.status IN ('paid', 'refunded') ORDER BY e.starts_at DESC`,
    )
    .all(phone) as unknown as FoundOrder[];
}
