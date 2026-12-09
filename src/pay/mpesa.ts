// M-Pesa Express (STK push) through Safaricom's Daraja API.
// The customer gets a PIN prompt on their phone; Safaricom then posts the result
// to our callback URL. check() asks Safaricom directly when a callback is late.
import type { PaymentProvider, PaymentResult, StartedPayment, StartPaymentRequest } from "./provider.ts";
import { PaymentStartError } from "./provider.ts";

export interface MpesaSettings {
  environment: "sandbox" | "production";
  consumerKey: string;
  consumerSecret: string;
  shortcode: string;
  passkey: string;
  transactionType: string;
  partyB: string;
  callbackUrl: string;
}

const BASE_URL = {
  sandbox: "https://sandbox.safaricom.co.ke",
  production: "https://api.safaricom.co.ke",
};

/** Safaricom wants yyyyMMddHHmmss in Kenyan time. */
function timestamp(date = new Date()): string {
  const nairobi = new Date(date.getTime() + 3 * 60 * 60 * 1000);
  return nairobi.toISOString().replace(/[-:T]/g, "").slice(0, 14);
}

export class MpesaProvider implements PaymentProvider {
  readonly name = "mpesa";
  private token: { value: string; expiresAt: number } | null = null;
  private readonly settings: MpesaSettings;

  constructor(settings: MpesaSettings) {
    const missing = (["consumerKey", "consumerSecret", "shortcode", "passkey", "partyB"] as const).filter(
      (key) => !settings[key],
    );
    if (missing.length) throw new Error(`M-Pesa is not configured: missing ${missing.join(", ")}`);
    this.settings = settings;
  }

  private get baseUrl() {
    return BASE_URL[this.settings.environment];
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) return this.token.value;
    const basic = Buffer.from(`${this.settings.consumerKey}:${this.settings.consumerSecret}`).toString("base64");
    const response = await fetch(`${this.baseUrl}/oauth/v1/generate?grant_type=client_credentials`, {
      headers: { Authorization: `Basic ${basic}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`M-Pesa login failed (${response.status})`);
    const body = (await response.json()) as { access_token: string; expires_in: string | number };
    this.token = { value: body.access_token, expiresAt: Date.now() + Number(body.expires_in) * 1000 };
    return body.access_token;
  }

  private async post(path: string, payload: object): Promise<Record<string, unknown>> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${await this.accessToken()}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20_000),
    });
    // Daraja answers errors with JSON too, so read the body either way.
    return (await response.json().catch(() => ({ errorMessage: `HTTP ${response.status}` }))) as Record<
      string,
      unknown
    >;
  }

  private password(ts: string): string {
    return Buffer.from(`${this.settings.shortcode}${this.settings.passkey}${ts}`).toString("base64");
  }

  async start(request: StartPaymentRequest): Promise<StartedPayment> {
    const ts = timestamp();
    const body = await this.post("/mpesa/stkpush/v1/processrequest", {
      BusinessShortCode: this.settings.shortcode,
      Password: this.password(ts),
      Timestamp: ts,
      TransactionType: this.settings.transactionType,
      Amount: request.amount,
      PartyA: request.phone,
      PartyB: this.settings.partyB,
      PhoneNumber: request.phone,
      CallBackURL: this.settings.callbackUrl,
      AccountReference: request.accountRef.slice(0, 12),
      TransactionDesc: request.description.slice(0, 13),
    });
    if (body.ResponseCode !== "0" || typeof body.CheckoutRequestID !== "string") {
      console.error("[mpesa] STK push refused:", JSON.stringify(body));
      throw new PaymentStartError(
        "M-Pesa could not send the payment prompt right now. Check the number and try again.",
      );
    }
    return {
      checkoutId: body.CheckoutRequestID,
      merchantRequestId: typeof body.MerchantRequestID === "string" ? body.MerchantRequestID : undefined,
    };
  }

  async check(checkoutId: string): Promise<PaymentResult | null> {
    const ts = timestamp();
    const body = await this.post("/mpesa/stkpushquery/v1/query", {
      BusinessShortCode: this.settings.shortcode,
      Password: this.password(ts),
      Timestamp: ts,
      CheckoutRequestID: checkoutId,
    });
    // While the customer still has the prompt open Daraja returns an error, not a result.
    if (body.ResultCode === undefined) return null;
    const code = String(body.ResultCode);
    return {
      checkoutId,
      success: code === "0",
      resultCode: code,
      resultDesc: String(body.ResultDesc ?? ""),
      raw: body,
    };
  }
}

interface StkCallbackItem {
  Name: string;
  Value?: string | number;
}

/** Reads the JSON Safaricom posts to the callback URL. Returns null if it isn't an STK result. */
export function parseStkCallback(payload: unknown): PaymentResult | null {
  const callback = (payload as { Body?: { stkCallback?: Record<string, unknown> } })?.Body?.stkCallback;
  if (!callback || typeof callback.CheckoutRequestID !== "string") return null;
  const items = ((callback.CallbackMetadata as { Item?: StkCallbackItem[] } | undefined)?.Item ?? []).reduce<
    Record<string, string | number | undefined>
  >((acc, item) => ({ ...acc, [item.Name]: item.Value }), {});
  const code = String(callback.ResultCode);
  return {
    checkoutId: callback.CheckoutRequestID,
    success: code === "0",
    resultCode: code,
    resultDesc: String(callback.ResultDesc ?? ""),
    receipt: items.MpesaReceiptNumber !== undefined ? String(items.MpesaReceiptNumber) : undefined,
    amount: items.Amount !== undefined ? Number(items.Amount) : undefined,
    phone: items.PhoneNumber !== undefined ? String(items.PhoneNumber) : undefined,
    raw: payload,
  };
}

/** Plain-language reason for the common Daraja result codes. */
export function describeResult(code: string, fallback: string): string {
  switch (code) {
    case "1032":
      return "The payment was cancelled on the phone.";
    case "1037":
      return "The phone could not be reached or the prompt timed out.";
    case "1":
      return "Not enough M-Pesa balance.";
    case "2001":
      return "The M-Pesa PIN was wrong.";
    case "1001":
      return "Another M-Pesa transaction was in progress on that phone. Wait a moment and try again.";
    case "1019":
      return "The payment prompt expired.";
    default:
      return fallback || "The payment did not go through.";
  }
}
