// Real wallet via Nostr Wallet Connect (NIP-47). Works with Alby Hub, LNbits (NWC
// extension), Coinos, and other NWC wallets. The connection string needs these
// permissions: make_invoice, lookup_invoice, pay_invoice, get_balance (notifications optional).

import { NWCClient } from "@getalby/sdk/nwc";
import type { CreatedInvoice, PaymentBackend, Settlement } from "./types.ts";

export class NwcBackend implements PaymentBackend {
  readonly kind = "nwc" as const;
  private client: NWCClient;
  private unsubscribe: (() => void) | null = null;
  private descriptionHashSupported = true;
  private info = "";

  constructor(url: string) {
    this.client = new NWCClient({ nostrWalletConnectUrl: url });
  }

  async start(onSettled: (s: Settlement) => void) {
    try {
      const info = await this.client.getInfo();
      this.info = [info.alias, info.network].filter(Boolean).join(" · ");
      const missing = ["make_invoice", "lookup_invoice", "pay_invoice"].filter((m) => !info.methods.includes(m as never));
      if (missing.length) console.warn(`[nwc] wallet connection is missing permissions: ${missing.join(", ")}`);
    } catch (e) {
      console.warn("[nwc] get_info failed:", (e as Error).message);
    }
    try {
      this.unsubscribe = await this.client.subscribeNotifications(
        (n) => {
          if (n.notification_type !== "payment_received") return;
          const tx = n.notification;
          onSettled({
            paymentHash: tx.payment_hash,
            settledAt: tx.settled_at ? tx.settled_at * 1000 : Date.now(),
            preimage: tx.preimage,
          });
        },
        ["payment_received"],
      );
    } catch (e) {
      // Not fatal: the game also polls lookup_invoice for pending votes.
      console.warn("[nwc] notifications unavailable, relying on polling:", (e as Error).message);
    }
  }

  async createInvoice(opts: { amountSats: number; memo?: string; descriptionHash?: string; expirySeconds: number }): Promise<CreatedInvoice> {
    const base = { amount: opts.amountSats * 1000, expiry: opts.expirySeconds };
    let tx;
    if (opts.descriptionHash && this.descriptionHashSupported) {
      try {
        tx = await this.client.makeInvoice({ ...base, description_hash: opts.descriptionHash });
      } catch (e) {
        // Some wallets reject description_hash. Fall back to a plain memo so the vote still works;
        // the zap receipt will then not be strictly NIP-57 valid, which only affects zap counters.
        console.warn("[nwc] description_hash rejected, falling back to memo:", (e as Error).message);
        this.descriptionHashSupported = false;
      }
    }
    if (!tx) tx = await this.client.makeInvoice({ ...base, description: opts.memo ?? "Zapship vote" });
    return {
      bolt11: tx.invoice,
      paymentHash: tx.payment_hash,
      expiresAt: tx.expires_at ? tx.expires_at * 1000 : Date.now() + opts.expirySeconds * 1000,
    };
  }

  async checkInvoice(paymentHash: string): Promise<Settlement | null> {
    const tx = await this.client.lookupInvoice({ payment_hash: paymentHash });
    if (tx.state !== "settled" && !tx.settled_at) return null;
    return { paymentHash, settledAt: tx.settled_at ? tx.settled_at * 1000 : Date.now(), preimage: tx.preimage };
  }

  async payInvoice(bolt11: string) {
    const r = await this.client.payInvoice({ invoice: bolt11 });
    return { preimage: r.preimage, feesSats: Math.ceil((r.fees_paid ?? 0) / 1000) };
  }

  async lookupPayment(paymentHash: string) {
    try {
      const tx = await this.client.lookupInvoice({ payment_hash: paymentHash });
      if (tx.state === "settled" || tx.preimage) return "settled" as const;
      if (tx.state === "failed") return "failed" as const;
      return "pending" as const;
    } catch (e) {
      // Most wallets answer NOT_FOUND for a payment that never left.
      const code = (e as { code?: string }).code;
      return code === "NOT_FOUND" || /not.?found/i.test((e as Error).message) ? ("failed" as const) : ("unknown" as const);
    }
  }

  async balanceSats() {
    try {
      return Math.floor((await this.client.getBalance()).balance / 1000);
    } catch {
      return null;
    }
  }

  describe() {
    return `NWC wallet${this.info ? ` (${this.info})` : ""}`;
  }

  close() {
    this.unsubscribe?.();
    this.client.close();
  }
}
