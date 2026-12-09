// Text messages to customers. In "console" mode nothing is sent: messages are
// printed and kept in sms_log so they can be read in the admin while testing.
import type { Db } from "./db.ts";
import { now } from "./db.ts";

export interface SmsSender {
  send(phone: string, message: string): Promise<void>;
}

export interface AfricasTalkingSettings {
  username: string;
  apiKey: string;
  senderId: string;
}

export function createSmsSender(db: Db, mode: "console" | "africastalking", at: AfricasTalkingSettings): SmsSender {
  const log = (phone: string, message: string, status: string) =>
    db.prepare("INSERT INTO sms_log (phone, message, status, created_at) VALUES (?, ?, ?, ?)").run(
      phone,
      message,
      status,
      now(),
    );

  if (mode === "console") {
    return {
      async send(phone, message) {
        console.log(`[sms to ${phone}] ${message}`);
        log(phone, message, "not sent (test mode)");
      },
    };
  }

  const url =
    at.username === "sandbox"
      ? "https://api.sandbox.africastalking.com/version1/messaging"
      : "https://api.africastalking.com/version1/messaging";

  return {
    async send(phone, message) {
      const form = new URLSearchParams({ username: at.username, to: `+${phone}`, message });
      if (at.senderId) form.set("from", at.senderId);
      try {
        const response = await fetch(url, {
          method: "POST",
          headers: { apiKey: at.apiKey, Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
          body: form,
          signal: AbortSignal.timeout(15_000),
        });
        const text = await response.text();
        // Africa's Talking answers 201 even when it refuses a recipient (no credit,
        // bad number...), so the real result is the recipient's own status.
        let recipient: { status?: string; statusCode?: number } | undefined;
        try {
          recipient = JSON.parse(text)?.SMSMessageData?.Recipients?.[0];
        } catch {
          // Not JSON: an error page, handled below.
        }
        const accepted = response.ok && recipient !== undefined && [100, 101, 102].includes(Number(recipient.statusCode));
        const status = accepted
          ? "sent"
          : `failed (${recipient?.status ?? `HTTP ${response.status}`})`;
        log(phone, message, status);
        if (!accepted) console.error(`[sms] ${status}: ${text.slice(0, 300)}`);
      } catch (error) {
        // A failed SMS must never undo a paid order; the ticket page and lookup still work.
        log(phone, message, "failed (network)");
        console.error("[sms] send failed:", error);
      }
    },
  };
}
