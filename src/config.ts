// All settings come from environment variables (see .env.example).
// Node loads .env itself when started with --env-file; main.ts does that for us.
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

const env = process.env;
const root = resolve(import.meta.dirname, "..");

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

export const config = {
  port: Number(env.PORT ?? 4600),
  /** Public address customers use, e.g. https://junubadik.co.ke - used in SMS links and M-Pesa callbacks. */
  publicUrl: (env.PUBLIC_URL ?? "http://localhost:4600").replace(/\/+$/, ""),
  dataDir: resolve(root, env.DATA_DIR ?? "data"),
  publicDir: resolve(root, "public"),
  vendorDir: resolve(root, "node_modules"),
  secureCookies: bool(env.SECURE_COOKIES, false),
  trustProxy: bool(env.TRUST_PROXY, false),
  /** Optional: serve https directly (e.g. so a phone on the same Wi-Fi can use the scanner camera). */
  httpsKey: env.HTTPS_KEY ? resolve(root, env.HTTPS_KEY) : "",
  httpsCert: env.HTTPS_CERT ? resolve(root, env.HTTPS_CERT) : "",

  /** "simulator" for building/testing without Safaricom, "mpesa" for Daraja (sandbox or live). */
  payments: (env.PAYMENTS ?? "simulator") as "simulator" | "mpesa",
  mpesa: {
    environment: (env.MPESA_ENV ?? "sandbox") as "sandbox" | "production",
    consumerKey: env.MPESA_CONSUMER_KEY ?? "",
    consumerSecret: env.MPESA_CONSUMER_SECRET ?? "",
    shortcode: env.MPESA_SHORTCODE ?? "",
    passkey: env.MPESA_PASSKEY ?? "",
    /** "CustomerPayBillOnline" for a Paybill, "CustomerBuyGoodsOnline" for a Till. */
    transactionType: env.MPESA_TRANSACTION_TYPE ?? "CustomerPayBillOnline",
    /** For a Till the money goes to the till number, which can differ from the store shortcode. */
    partyB: env.MPESA_PARTY_B || env.MPESA_SHORTCODE || "",
    /** Secret part of the callback URL so strangers cannot post fake confirmations. */
    callbackSecret: env.MPESA_CALLBACK_SECRET ?? "",
  },

  /** "console" prints SMS to the server log; "africastalking" sends real SMS. */
  sms: (env.SMS ?? "console") as "console" | "africastalking",
  africasTalking: {
    username: env.AT_USERNAME ?? "",
    apiKey: env.AT_API_KEY ?? "",
    senderId: env.AT_SENDER_ID ?? "",
  },

  /** How long a customer has to finish paying before the order is given up. */
  paymentWindowMinutes: Number(env.PAYMENT_WINDOW_MINUTES ?? 5),
};

export const dbPath = resolve(config.dataDir, "tickets.db");
export const postersDir = resolve(config.dataDir, "posters");

export function ensureDataDirs(): void {
  mkdirSync(postersDir, { recursive: true });
}
