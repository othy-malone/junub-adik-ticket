import "./env.ts";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import { resolve } from "node:path";
import { serve } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import { serveStatic } from "@hono/node-server/serve-static";
import { createApp } from "./app.ts";
import { config, dbPath, ensureDataDirs, postersDir } from "./config.ts";
import { openDb } from "./db.ts";
import * as pages from "./pages.ts";
import { MpesaProvider } from "./pay/mpesa.ts";
import { SimulatorProvider } from "./pay/simulator.ts";
import { createSmsSender } from "./sms.ts";
import { countOwners } from "./staff.ts";
import * as tickets from "./tickets.ts";

ensureDataDirs();
const db = openDb(dbPath);

const payments =
  config.payments === "mpesa"
    ? new MpesaProvider({
        ...config.mpesa,
        callbackUrl: `${config.publicUrl}/api/pay/callback/${config.mpesa.callbackSecret}`,
      })
    : new SimulatorProvider();
if (config.payments === "mpesa" && config.mpesa.callbackSecret.length < 16) {
  throw new Error("Set MPESA_CALLBACK_SECRET in .env to a long random value (at least 16 characters).");
}

const { app, handlePaymentResult } = createApp({
  db,
  payments,
  sms: createSmsSender(db, config.sms, config.africasTalking),
  publicUrl: config.publicUrl,
  postersDir,
  callbackSecret: config.mpesa.callbackSecret,
  paymentWindowMinutes: config.paymentWindowMinutes,
  secureCookies: config.secureCookies,
  clientIp: (c) => {
    if (config.trustProxy) {
      const forwarded = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
      if (forwarded) return forwarded;
    }
    return getConnInfo(c).remote.address ?? "unknown";
  },
});

const cacheFor = (seconds: number) => (_path: string, c: { header: (k: string, v: string) => void }) =>
  c.header("Cache-Control", `public, max-age=${seconds}`);

app.use(
  "/posters/*",
  serveStatic({ root: postersDir, rewriteRequestPath: (p) => p.replace(/^\/posters/, ""), onFound: cacheFor(604800) }),
);
// The QR reader used by the gate scanner, straight from its npm package.
app.get("/vendor/jsQR.js", serveStatic({ path: resolve(config.vendorDir, "jsqr/dist/jsQR.js"), onFound: cacheFor(86400) }));
app.get("/admin", (c) => c.redirect("/admin/"));
app.get("/scan", (c) => c.redirect("/scan/"));
app.use("/*", serveStatic({ root: config.publicDir, onFound: cacheFor(300) }));
app.notFound((c) => (c.req.path.startsWith("/api/") ? c.json({ error: "Not found" }, 404) : c.html(pages.notFoundPage(), 404)));

// Every 15 s: free up tickets held by abandoned checkouts, and ask Safaricom
// about any payment whose callback never arrived.
// Each attempt is asked about at most once a minute so we stay well inside Daraja's limits.
let sweeping = false;
const lastAsked = new Map<string, number>();
setInterval(async () => {
  if (sweeping) return;
  sweeping = true;
  try {
    tickets.expireStaleOrders(db);
    for (const [id, at] of lastAsked) if (Date.now() - at > 20 * 60 * 1000) lastAsked.delete(id);
    for (const pending of tickets.paymentsAwaitingResult(db)) {
      if (pending.provider !== payments.name) continue;
      if (Date.now() - (lastAsked.get(pending.checkout_id) ?? 0) < 60_000) continue;
      lastAsked.set(pending.checkout_id, Date.now());
      const result = await payments.check(pending.checkout_id).catch((error) => {
        console.error("[payments] status check failed:", error);
        return null;
      });
      if (result) await handlePaymentResult(result);
    }
  } finally {
    sweeping = false;
  }
}, 15_000);

const tls = config.httpsKey && config.httpsCert
  ? { key: readFileSync(config.httpsKey), cert: readFileSync(config.httpsCert) }
  : null;

serve({ fetch: app.fetch, port: config.port, ...(tls ? { createServer, serverOptions: tls } : {}) }, (info) => {
  console.log(`Junub-Adik Ticket running on ${tls ? "https" : "http"}://localhost:${info.port}`);
  console.log(`Payments: ${payments.name}${payments.name === "simulator" ? " (TEST MODE - no real money)" : ` (${config.mpesa.environment})`}`);
  console.log(`SMS: ${config.sms}  |  Data: ${config.dataDir}`);
  if (countOwners(db) === 0) console.log("No owner account yet. Create one with:  npm run staff:add");
});
