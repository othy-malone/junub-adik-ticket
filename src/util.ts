import { createHash, randomBytes, randomInt } from "node:crypto";

/**
 * Turns the ways Kenyans write a mobile number (0712..., 712..., +254712..., 254712...)
 * into 2547XXXXXXXX / 2541XXXXXXXX, the form M-Pesa needs. Returns null if it isn't one.
 */
export function normalizeKenyanPhone(input: string): string | null {
  const digits = input.replace(/[\s\-()+]/g, "");
  if (!/^\d+$/.test(digits)) return null;
  let local: string;
  if (digits.startsWith("254")) local = digits.slice(3);
  else if (digits.startsWith("0")) local = digits.slice(1);
  else local = digits;
  return /^[71]\d{8}$/.test(local) ? `254${local}` : null;
}

/** 254712345678 -> 0712 345 678 */
export function displayPhone(phone: string): string {
  const local = "0" + phone.slice(3);
  return `${local.slice(0, 4)} ${local.slice(4, 7)} ${local.slice(7)}`;
}

/** 254712345678 -> 0712 *** 678, for places strangers might see. */
export function maskPhone(phone: string): string {
  const local = "0" + phone.slice(3);
  return `${local.slice(0, 4)} *** ${local.slice(7)}`;
}

export const kes = (amount: number) => `KES ${amount.toLocaleString("en-KE")}`;

// Kenya is UTC+3 all year (no daylight saving), so local <-> UTC is a fixed shift.
const NAIROBI_OFFSET = "+03:00";
export const TIME_ZONE = "Africa/Nairobi";

/** "2026-12-11T18:00" typed in Nairobi time -> ISO UTC string. */
export function nairobiLocalToIso(local: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(local)) return null;
  const date = new Date(`${local}:00${NAIROBI_OFFSET}`);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** ISO UTC string -> "2026-12-11T18:00" in Nairobi time, for <input type="datetime-local">. */
export function isoToNairobiLocal(iso: string | null): string {
  if (!iso) return "";
  const shifted = new Date(new Date(iso).getTime() + 3 * 60 * 60 * 1000);
  return shifted.toISOString().slice(0, 16);
}

export function formatDate(iso: string): string {
  return new Intl.DateTimeFormat("en-KE", {
    timeZone: TIME_ZONE,
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(new Date(iso));
}

export function formatTime(iso: string): string {
  return new Intl.DateTimeFormat("en-KE", { timeZone: TIME_ZONE, hour: "numeric", minute: "2-digit" }).format(
    new Date(iso),
  );
}

export function formatDateTime(iso: string): string {
  return `${formatDate(iso)}, ${formatTime(iso)}`;
}

// No 0/O/1/I/L so a ref can be read out over the phone without confusion.
const REF_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

export function orderRef(): string {
  let ref = "JA-";
  for (let i = 0; i < 6; i++) ref += REF_ALPHABET[randomInt(REF_ALPHABET.length)];
  return ref;
}

/** Unguessable token for links (ticket page) and QR codes. */
export const secretToken = (bytes = 18) => randomBytes(bytes).toString("base64url");

export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^\w\s-]/g, "")
      .trim()
      .replace(/[\s_-]+/g, "-")
      .slice(0, 60) || "event"
  );
}

/** The 11-character video id from any usual YouTube link (watch, youtu.be, shorts, embed, live), or null. */
export function youtubeId(link: string): string | null {
  let url: URL;
  try {
    url = new URL(link.trim());
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^(www\.|m\.|music\.)/, "");
  let id: string | null = null;
  if (host === "youtu.be") id = url.pathname.slice(1).split("/")[0];
  else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    id = url.searchParams.get("v") ?? url.pathname.match(/^\/(?:shorts|embed|live)\/([^/]+)/)?.[1] ?? null;
  }
  return id && /^[\w-]{11}$/.test(id) ? id : null;
}
