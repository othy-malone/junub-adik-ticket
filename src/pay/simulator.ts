// Stands in for M-Pesa while building and testing. No money moves: the
// checkout page shows "simulate paid / cancelled" buttons that post the result
// back through the same code path a real Safaricom callback uses.
import { randomBytes } from "node:crypto";
import type { PaymentProvider, PaymentResult, StartedPayment, StartPaymentRequest } from "./provider.ts";

export class SimulatorProvider implements PaymentProvider {
  readonly name = "simulator";
  readonly started = new Map<string, StartPaymentRequest>();

  async start(request: StartPaymentRequest): Promise<StartedPayment> {
    const checkoutId = `SIM_${randomBytes(9).toString("hex")}`;
    this.started.set(checkoutId, request);
    console.log(`[simulator] payment prompt for ${request.phone}: KES ${request.amount} (${request.accountRef})`);
    return { checkoutId };
  }

  async check(): Promise<PaymentResult | null> {
    return null; // results only arrive when someone presses a simulate button
  }

  /** Builds the result a real provider would send for this attempt. */
  result(checkoutId: string, paid: boolean): PaymentResult | null {
    const request = this.started.get(checkoutId);
    if (!request) return null;
    return {
      checkoutId,
      success: paid,
      resultCode: paid ? "0" : "1032",
      resultDesc: paid ? "Simulated payment" : "Simulated cancel",
      receipt: paid ? `SIM${randomBytes(4).toString("hex").toUpperCase()}` : undefined,
      amount: request.amount,
      phone: request.phone,
      raw: { simulated: true },
    };
  }
}
