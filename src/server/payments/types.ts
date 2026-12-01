export interface CreatedInvoice {
  bolt11: string;
  paymentHash: string;
  expiresAt: number; // ms epoch
}

export interface Settlement {
  paymentHash: string;
  settledAt: number; // ms epoch, as reported by the wallet
  preimage?: string;
}

/** Everything the game needs from a Lightning wallet. */
export interface PaymentBackend {
  readonly kind: "mock" | "nwc";
  start(onSettled: (s: Settlement) => void): Promise<void>;
  createInvoice(opts: { amountSats: number; memo?: string; descriptionHash?: string; expirySeconds: number }): Promise<CreatedInvoice>;
  /** Ask the wallet directly whether an invoice is paid (backup for missed notifications). */
  checkInvoice(paymentHash: string): Promise<Settlement | null>;
  payInvoice(bolt11: string): Promise<{ preimage: string; feesSats: number }>;
  /** Status of a payment we sent, so a timed-out payout is never paid twice. */
  lookupPayment(paymentHash: string): Promise<"settled" | "pending" | "failed" | "unknown">;
  balanceSats(): Promise<number | null>;
  describe(): string;
  close(): void;
}
