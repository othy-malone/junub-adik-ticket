// Staff accounts: the owner, managers and gate scanners.
//   owner / manager - the whole admin panel
//   scanner         - only the gate scanner
import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import type { Db } from "./db.ts";
import { now } from "./db.ts";
import { sha256 } from "./util.ts";

export type Role = "owner" | "manager" | "scanner";

export interface Staff {
  id: number;
  name: string;
  username: string;
  role: Role;
  active: number;
}

export const STAFF_COOKIE = "ja_staff";
const SESSION_HOURS = 16; // one long event day, then sign in again
export const MIN_PASSWORD = 8;

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(password, salt, 32, (error, key) => (error ? reject(error) : resolve(key))),
  );
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `s1.${salt.toString("base64url")}.${(await derive(password, salt)).toString("base64url")}`;
}

async function passwordMatches(password: string, stored: string): Promise<boolean> {
  const [version, salt, key] = stored.split(".");
  if (version !== "s1" || !salt || !key) return false;
  const expected = Buffer.from(key, "base64url");
  const actual = await derive(password, Buffer.from(salt, "base64url"));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// Checked against when the username doesn't exist, so a wrong name and a wrong
// password take the same time to answer.
const DECOY = "s1.AAAAAAAAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

export async function addStaff(db: Db, name: string, username: string, password: string, role: Role): Promise<number> {
  const result = db
    .prepare("INSERT INTO staff (name, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(name, username, await hashPassword(password), role, now());
  return Number(result.lastInsertRowid);
}

export async function setPassword(db: Db, staffId: number, password: string): Promise<void> {
  db.prepare("UPDATE staff SET password_hash = ? WHERE id = ?").run(await hashPassword(password), staffId);
  db.prepare("DELETE FROM staff_sessions WHERE staff_id = ?").run(staffId);
}

export function setActive(db: Db, staffId: number, active: boolean): void {
  db.prepare("UPDATE staff SET active = ? WHERE id = ?").run(active ? 1 : 0, staffId);
  if (!active) db.prepare("DELETE FROM staff_sessions WHERE staff_id = ?").run(staffId);
}

export function listStaff(db: Db): Staff[] {
  return db
    .prepare("SELECT id, name, username, role, active FROM staff ORDER BY active DESC, role, name")
    .all() as unknown as Staff[];
}

export function countOwners(db: Db): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM staff WHERE role = 'owner' AND active = 1").get() as { n: number }).n;
}

export async function signIn(db: Db, username: string, password: string): Promise<Staff | null> {
  const row = db
    .prepare("SELECT id, name, username, role, active, password_hash FROM staff WHERE username = ?")
    .get(username.trim()) as (Staff & { password_hash: string }) | undefined;
  const ok = await passwordMatches(password, row?.password_hash ?? DECOY);
  if (!row || !ok || !row.active) return null;
  const { password_hash: _ignored, ...staff } = row;
  return staff;
}

/** Returns the token for the cookie; the database keeps only its hash. */
export function openSession(db: Db, staffId: number): string {
  const token = randomBytes(32).toString("base64url");
  db.prepare("DELETE FROM staff_sessions WHERE expires_at < ?").run(Date.now());
  db.prepare("INSERT INTO staff_sessions (token_hash, staff_id, expires_at) VALUES (?, ?, ?)").run(
    sha256(token),
    staffId,
    Date.now() + SESSION_HOURS * 60 * 60 * 1000,
  );
  return token;
}

export function staffForSession(db: Db, token: string | undefined): Staff | null {
  if (!token) return null;
  const row = db
    .prepare(
      `SELECT s.id, s.name, s.username, s.role, s.active, ss.expires_at FROM staff_sessions ss
       JOIN staff s ON s.id = ss.staff_id WHERE ss.token_hash = ?`,
    )
    .get(sha256(token)) as (Staff & { expires_at: number }) | undefined;
  if (!row || row.expires_at < Date.now() || !row.active) return null;
  const { expires_at: _ignored, ...staff } = row;
  return staff;
}

export function closeSession(db: Db, token: string | undefined): void {
  if (token) db.prepare("DELETE FROM staff_sessions WHERE token_hash = ?").run(sha256(token));
}

/** Counts attempts per key (IP, phone...) in a sliding window. Lives in memory. */
export class Throttle {
  private hits = new Map<string, number[]>();
  private readonly limit: number;
  private readonly windowMs: number;

  constructor(limit: number, windowMs: number) {
    this.limit = limit;
    this.windowMs = windowMs;
  }

  /** Records an attempt; returns false once the key has used up its attempts. */
  take(key: string): boolean {
    const cutoff = Date.now() - this.windowMs;
    const recent = (this.hits.get(key) ?? []).filter((t) => t > cutoff);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(Date.now());
    this.hits.set(key, recent);
    if (this.hits.size > 10_000) this.prune(cutoff);
    return true;
  }

  clear(key: string): void {
    this.hits.delete(key);
  }

  private prune(cutoff: number) {
    for (const [key, times] of this.hits) if (!times.some((t) => t > cutoff)) this.hits.delete(key);
  }
}
