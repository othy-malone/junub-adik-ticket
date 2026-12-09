// Every way of taking money (M-Pesa now, a card gateway later) implements this,
// so the rest of the app never talks to Safaricom or a gateway directly.

export interface StartPaymentRequest {
  phone: string; // 2547XXXXXXXX
  amount: number; // whole KES
  accountRef: string; // shown to the customer on their phone, e.g. the order ref
  description: string;
}

export interface StartedPayment {
  /** The provider's id for this attempt; its final result is matched back by this. */
  checkoutId: string;
  merchantRequestId?: string;
}

/** The provider's final word on one payment attempt. */
export interface PaymentResult {
  checkoutId: string;
  success: boolean;
  resultCode: string;
  resultDesc: string;
  receipt?: string;
  amount?: number;
  phone?: string;
  raw: unknown;
}

export interface PaymentProvider {
  readonly name: string;
  start(request: StartPaymentRequest): Promise<StartedPayment>;
  /** Asks the provider directly; null means it is still waiting for the customer. */
  check(checkoutId: string): Promise<PaymentResult | null>;
}

export class PaymentStartError extends Error {}
