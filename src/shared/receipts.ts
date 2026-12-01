// Reading NIP-57 zap receipts and finding which key may sign them. Runs in the browser
// (board, play, host pages) and on the server alike.

import { verifyEvent, type Event } from "nostr-tools/pure";
import { decodeInvoice } from "@getalby/lightning-tools/bolt11";
import { LightningAddress } from "@getalby/lightning-tools/lnurl";
import type { Receipt } from "./protocol.ts";

/**
 * Validates a kind 9735 receipt and its embedded zap request. In demo mode, receipts
 * signed by the demo wallet carry "demo:<msat>" instead of a real invoice.
 */
export function parseReceipt(ev: Event, demoSigner?: string): Receipt | null {
  if (ev.kind !== 9735 || !verifyEvent(ev)) return null;
  const tag = (k: string) => ev.tags.find((t) => t[0] === k)?.[1];
  const bolt11 = tag("bolt11");
  const description = tag("description");
  const entryId = tag("e");
  const recipient = tag("p");
  if (!bolt11 || !description || !entryId || !recipient) return null;
  let decoded: { satoshi: number; millisatoshi: number; paymentHash: string } | null = null;
  if (demoSigner && ev.pubkey === demoSigner && bolt11.startsWith("demo:")) {
    const msat = parseInt(bolt11.slice(5), 10);
    decoded = { satoshi: Math.floor(msat / 1000), millisatoshi: msat, paymentHash: ev.id };
  } else {
    try {
      decoded = decodeInvoice(bolt11);
    } catch {
      return null;
    }
  }
  if (!decoded?.satoshi) return null;
  let zr: Event;
  try {
    zr = JSON.parse(description);
  } catch {
    return null;
  }
  if (zr?.kind !== 9734 || !verifyEvent(zr)) return null;
  const amount = zr.tags.find((t) => t[0] === "amount")?.[1];
  if (amount && parseInt(amount, 10) !== decoded.millisatoshi) return null;
  if (zr.tags.find((t) => t[0] === "p")?.[1] !== recipient) return null;
  return {
    id: ev.id,
    entryId,
    recipient,
    zapper: tag("P") || zr.pubkey,
    sats: decoded.satoshi,
    paymentHash: decoded.paymentHash,
    signer: ev.pubkey,
    createdAt: ev.created_at * 1000,
  };
}

export function lnurlSigner(ln: LightningAddress): string | null {
  const data = ln.lnurlpData as { nostrPubkey?: string; allowsNostr?: boolean; rawData?: { nostrPubkey?: string; allowsNostr?: boolean } } | undefined;
  // Only the LNURL-pay key. Never ln.nostrPubkey: that's the person's own NIP-05 key, and
  // trusting it would let them sign their own receipts.
  const key = data?.nostrPubkey ?? data?.rawData?.nostrPubkey;
  const allows = data?.allowsNostr ?? data?.rawData?.allowsNostr;
  return allows !== false && key && /^[0-9a-f]{64}$/.test(key) ? key : null;
}

const signerCache = new Map<string, Promise<string | null>>();

const ALBY_PROXY = "https://api.getalby.com/lnurl";

/**
 * Reads the zap-signing key straight from the address's LNURL-pay endpoint. Only that one
 * request: the Lightning library also fetches optional keysend data and fails outright when
 * a provider (Primal) answers that with an HTML page. Some providers' firewalls (Alby)
 * refuse Node's default User-Agent, so we name ourselves (browsers keep their own).
 */
async function directSigner(address: string): Promise<string | null> {
  const [user, domain] = address.trim().toLowerCase().split("@");
  if (!user || !domain || !/^[a-z0-9.-]+$/.test(domain)) return null;
  const headers: Record<string, string> = { Accept: "application/json" };
  if (typeof window === "undefined") headers["User-Agent"] = "WhoseZap/1.0 (Nostr zap game)";
  const res = await fetch(`https://${domain}/.well-known/lnurlp/${encodeURIComponent(user)}`, { headers, redirect: "error", signal: AbortSignal.timeout(8000) });
  if (!res.ok) return null;
  const data = (await res.json()) as { tag?: string; nostrPubkey?: string; allowsNostr?: boolean };
  if (data.tag !== "payRequest" || data.allowsNostr === false) return null;
  return typeof data.nostrPubkey === "string" && /^[0-9a-f]{64}$/.test(data.nostrPubkey) ? data.nostrPubkey : null;
}

/** The same lookup through Alby's public LNURL service (a second, independent path). */
async function proxiedSigner(address: string): Promise<string | null> {
  const ln = new LightningAddress(address, { proxy: ALBY_PROXY });
  await ln.fetch();
  return lnurlSigner(ln);
}

const attempt = (f: () => Promise<string | null>) => f().catch(() => null);

/**
 * The key a Lightning address signs zap receipts with (null if unknown/unreachable).
 * Tries the preferred path first and the other one if that fails, so one provider's quirk
 * or one service being down doesn't stop zaps counting. Pages prefer the proxy (no CORS
 * trouble); the server prefers going direct.
 */
export function receiptSignerFor(address: string, prefer: "direct" | "proxy" = "direct"): Promise<string | null> {
  const key = `${address.trim().toLowerCase()}|${prefer}`;
  let p = signerCache.get(key);
  if (!p) {
    const [first, second] = prefer === "direct" ? [directSigner, proxiedSigner] : [proxiedSigner, directSigner];
    p = attempt(() => first(address)).then((v) => v ?? attempt(() => second(address)));
    signerCache.set(key, p);
    // Don't remember failures: a hiccup mid-show mustn't stop a player's zaps counting.
    void p.then((v) => v || signerCache.delete(key));
  }
  return p;
}

export type AddressCheck = { ok: true; signer: string } | { ok: false; reason: "missing" | "no-nostr" | "unreachable" };

/** Whether a Lightning address can actually receive zaps that the game counts. */
export async function checkZapAddress(address: string): Promise<AddressCheck> {
  // Any path that finds a signing key settles it.
  const signer = await receiptSignerFor(address, "direct");
  if (signer) return { ok: true, signer };
  // Otherwise, only call the address bad when its provider clearly says so.
  const [user, domain] = address.trim().toLowerCase().split("@");
  try {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (typeof window === "undefined") headers["User-Agent"] = "WhoseZap/1.0 (Nostr zap game)";
    const res = await fetch(`https://${domain}/.well-known/lnurlp/${encodeURIComponent(user)}`, { headers, redirect: "error", signal: AbortSignal.timeout(8000) });
    if (res.status === 404 || res.status === 410) return { ok: false, reason: "missing" };
    if (res.ok) {
      const data = (await res.json().catch(() => null)) as { tag?: string } | null;
      return data?.tag === "payRequest" ? { ok: false, reason: "no-nostr" } : { ok: false, reason: "missing" };
    }
  } catch (e) {
    // A domain that doesn't exist at all is clearly not a Lightning address.
    if (/ENOTFOUND/.test(String((e as { cause?: unknown }).cause ?? ""))) return { ok: false, reason: "missing" };
  }
  return { ok: false, reason: "unreachable" };
}

/** Plain-language explanation of a failed address check. */
export function addressProblem(address: string, reason: "missing" | "no-nostr" | "unreachable"): string {
  if (reason === "missing") return `${address} isn't a working Lightning address, so it can't receive zaps. (A Nostr ID like name@nostrverified.com looks the same but can't hold money.)`;
  if (reason === "no-nostr") return `${address} can receive sats but doesn't support Nostr zaps, so zaps to it can't be counted. Try a Primal, Alby or Coinos address.`;
  return `Couldn't reach ${address} to check it. Try again in a moment.`;
}
