// Everything the server does on Nostr: the game's own key, publishing, profiles,
// checking signed logins and zap requests, and watching Honey room presence.

import { PROFILE_RELAYS } from "../shared/protocol.ts";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent, type Event, type EventTemplate } from "nostr-tools/pure";
import { SimplePool, useWebSocketImplementation } from "nostr-tools/pool";
import WebSocket from "ws";
import * as nip19 from "nostr-tools/nip19";
import { bytesToHex, hexToBytes } from "nostr-tools/utils";

// Node's built-in WebSocket re-fires "error" when nostr-tools closes a socket that failed
// to connect, which recurses until the stack overflows. The ws package doesn't, but it
// emits an "error" event when a connect timeout closes the socket; with no listener that
// would crash the process. A slow relay must never take the game down.
class QuietWebSocket extends WebSocket {
  constructor(...args: ConstructorParameters<typeof WebSocket>) {
    super(...args);
    this.on("error", () => {});
  }
}
useWebSocketImplementation(QuietWebSocket);

export const LOGIN_KIND = 27235; // NIP-98 HTTP auth kind, reused for login challenges
export const GAME_STATE_KIND = 30950; // addressable event holding the public game record
export const PRESENCE_KIND = 10312; // NIP-53 room presence

export interface Profile {
  name: string;
  picture: string;
  lud16: string;
  fetchedAt: number;
}

export class NostrService {
  readonly sk: Uint8Array;
  readonly pubkey: string;
  readonly npub: string;
  private pool = new SimplePool();
  private profiles = new Map<string, Profile>();
  private profileWaiters = new Map<string, Promise<Profile | null>>();
  private presenceSub: { close: () => void } | null = null;
  private presence = new Map<string, number>(); // pubkey -> last seen (ms)
  private presenceRoom = "";

  /** The show's own relay, reached in-process (it's also listed in `relays` for outsiders). */
  local: { add(ev: Event): boolean; query(filters: never[]): Event[]; subscribe(filters: never[], cb: (ev: Event) => void): () => void } | null = null;

  constructor(
    dataDir: string,
    readonly relays: string[],
    envNsec?: string,
  ) {
    this.sk = loadOrCreateKey(dataDir, envNsec);
    this.pubkey = getPublicKey(this.sk);
    this.npub = nip19.npubEncode(this.pubkey);
  }

  sign(t: EventTemplate): Event {
    return finalizeEvent(t, this.sk);
  }

  /** Fire and forget: relay problems must never stall the game. */
  async publish(ev: Event): Promise<number> {
    const localOk = this.local ? (this.local.add(ev) ? 1 : 0) : 0;
    if (this.relays.length === 0) return localOk;
    const results = await Promise.allSettled(this.pool.publish(this.relays, ev, { maxWait: 5000 } as never));
    const ok = results.filter((r) => r.status === "fulfilled").length + localOk;
    if (ok === 0) console.warn(`[nostr] kind ${ev.kind} not accepted by any relay`);
    return ok;
  }

  async publishTo(relays: string[], ev: Event) {
    const targets = [...new Set([...relays.filter(isSafeRelayUrl).slice(0, 5), ...this.relays])];
    if (targets.length === 0) return;
    await Promise.allSettled(this.pool.publish(targets, ev, { maxWait: 5000 } as never));
  }

  /** One-off query across all relays (waits for them to finish sending, up to 5s). */
  async query(filter: Record<string, unknown>): Promise<Event[]> {
    const local = this.local ? this.local.query([filter as never]) : [];
    const remote = this.relays.length ? await this.pool.querySync(this.relays, filter as never, { maxWait: 4000 }) : [];
    return [...new Map([...local, ...remote].map((e) => [e.id, e])).values()];
  }

  /** Live subscription; returns a function that closes it. */
  subscribe(filter: Record<string, unknown>, onevent: (ev: Event) => void): () => void {
    const seen = new Set<string>();
    const once = (ev: Event) => {
      if (seen.has(ev.id)) return;
      seen.add(ev.id);
      onevent(ev);
    };
    const closeLocal = this.local ? this.local.subscribe([filter as never], once) : () => {};
    const sub = this.relays.length ? this.pool.subscribeMany(this.relays, filter as never, { onevent: once }) : null;
    return () => {
      closeLocal();
      sub?.close();
    };
  }

  cachedProfile(pubkey: string): Profile | undefined {
    return this.profiles.get(pubkey);
  }

  /** Looks up name/picture/lightning address. Never throws; resolves null if nothing found. */
  fetchProfile(pubkey: string): Promise<Profile | null> {
    const cached = this.profiles.get(pubkey);
    if (cached && Date.now() - cached.fetchedAt < 10 * 60_000) return Promise.resolve(cached);
    const pending = this.profileWaiters.get(pubkey);
    if (pending) return pending;
    const p = (async () => {
      try {
        const local = this.local ? this.local.query([{ kinds: [0], authors: [pubkey] } as never]) : [];
        const remote = await this.pool.querySync([...new Set([...this.relays, ...PROFILE_RELAYS])], { kinds: [0], authors: [pubkey] } as never, { maxWait: 4000 });
        const events = [...local, ...remote];
        const latest = events.sort((a, b) => b.created_at - a.created_at)[0];
        if (!latest) return null;
        const meta = JSON.parse(latest.content);
        const profile: Profile = {
          name: String(meta.display_name || meta.displayName || meta.name || "").slice(0, 40),
          picture: typeof meta.picture === "string" && /^https:\/\//.test(meta.picture) ? meta.picture : "",
          lud16: typeof meta.lud16 === "string" && meta.lud16.includes("@") ? meta.lud16.trim() : "",
          fetchedAt: Date.now(),
        };
        this.profiles.set(pubkey, profile);
        return profile;
      } catch {
        return null;
      } finally {
        this.profileWaiters.delete(pubkey);
      }
    })();
    this.profileWaiters.set(pubkey, p);
    return p;
  }

  /** Publishes the game's own profile so Nostr clients show a zap button for it. */
  async publishGameProfile(lud16: string, about: string) {
    const meta: Record<string, string> = { name: "whosezap", display_name: "Whose Zap Is It Anyway?", about };
    if (lud16) meta.lud16 = lud16;
    await this.publish(this.sign({ kind: 0, created_at: now(), tags: [], content: JSON.stringify(meta) }));
  }

  /**
   * Watches NIP-53 presence events (kind 10312) for an audio room. Honey/HiveTalk and
   * Nostr Nests publish these every couple of minutes while someone is in a room.
   */
  watchPresence(room: string) {
    const coordinate = parseRoomCoordinate(room);
    if (coordinate === this.presenceRoom) return;
    this.presenceSub?.close();
    this.presenceSub = null;
    this.presence.clear();
    this.presenceRoom = coordinate ?? "";
    if (!coordinate || this.relays.length === 0) return;
    const relays = [...new Set([...this.relays, ...(roomRelayHints(room) ?? [])])];
    this.presenceSub = this.pool.subscribeMany(
      relays,
      { kinds: [PRESENCE_KIND], "#a": [coordinate], since: now() - 15 * 60 },
      {
        onevent: (ev) => {
          const seen = ev.created_at * 1000;
          if (seen > (this.presence.get(ev.pubkey) ?? 0)) this.presence.set(ev.pubkey, seen);
        },
      },
    );
    console.log(`[nostr] watching presence for room ${coordinate}`);
  }

  /** True if the pubkey announced itself in the room within the last 6 minutes. */
  isOnCall(pubkey: string): boolean | null {
    if (!this.presenceRoom) return null;
    const seen = this.presence.get(pubkey);
    return !!seen && Date.now() - seen < 6 * 60_000;
  }

  close() {
    this.presenceSub?.close();
    this.pool.close(this.relays);
  }
}

export function now() {
  return Math.floor(Date.now() / 1000);
}

function loadOrCreateKey(dataDir: string, envNsec?: string): Uint8Array {
  if (envNsec) {
    const trimmed = envNsec.trim();
    if (trimmed.startsWith("nsec")) return nip19.decode(trimmed).data as Uint8Array;
    return hexToBytes(trimmed);
  }
  const file = join(dataDir, "game.key");
  if (existsSync(file)) return hexToBytes(readFileSync(file, "utf8").trim());
  const sk = generateSecretKey();
  writeFileSync(file, bytesToHex(sk), { mode: 0o600 });
  console.log(`[nostr] created a new game key in ${file}`);
  return sk;
}

/** Accepts an naddr1…, a raw "30312:<hex>:<d>" coordinate, or a URL containing an naddr. */
export function parseRoomCoordinate(input: string): string | null {
  const s = input.trim();
  if (!s) return null;
  const naddr = /naddr1[02-9ac-hj-np-z]+/.exec(s)?.[0];
  if (naddr) {
    try {
      const d = nip19.decode(naddr);
      if (d.type === "naddr") return `${d.data.kind}:${d.data.pubkey}:${d.data.identifier}`;
    } catch {
      return null;
    }
  }
  if (/^\d+:[0-9a-f]{64}:.*$/.test(s)) return s;
  return null;
}

function roomRelayHints(input: string): string[] | null {
  const naddr = /naddr1[02-9ac-hj-np-z]+/.exec(input)?.[0];
  if (!naddr) return null;
  try {
    const d = nip19.decode(naddr);
    return d.type === "naddr" ? (d.data.relays ?? []).filter(isSafeRelayUrl) : null;
  } catch {
    return null;
  }
}

export function isSafeRelayUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== "wss:" && u.protocol !== "ws:") return false;
    const h = u.hostname;
    // Don't let strangers make the server connect to things on its own network.
    if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal")) return false;
    if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h) || h.includes(":")) return false;
    return true;
  } catch {
    return false;
  }
}

/** Checks a signed login event against an issued challenge. Returns the pubkey or an error. */
export function verifyLogin(ev: Event, challenge: string): { pubkey: string } | { error: string } {
  if (!ev || typeof ev !== "object") return { error: "Missing login event" };
  if (ev.kind !== LOGIN_KIND) return { error: "Wrong event kind" };
  if (!verifyEvent(ev)) return { error: "Bad signature" };
  if (Math.abs(now() - ev.created_at) > 300) return { error: "Login event too old; check your device clock" };
  const tag = ev.tags.find((t) => t[0] === "challenge");
  if (!tag || tag[1] !== challenge) return { error: "Challenge mismatch" };
  return { pubkey: ev.pubkey };
}

export interface ZapRequestCheck {
  ok: boolean;
  error?: string;
  relays: string[];
  json: string;
  descriptionHash: string;
}

/** NIP-57 zap request validation (kind 9734), modelled on LNbits/zapgoals' checks. */
export function checkZapRequest(raw: unknown, recipient: string, amountMsat: number, expectedAuthor?: string): ZapRequestCheck {
  const fail = (error: string): ZapRequestCheck => ({ ok: false, error, relays: [], json: "", descriptionHash: "" });
  let ev: Event;
  try {
    ev = typeof raw === "string" ? JSON.parse(raw) : (raw as Event);
  } catch {
    return fail("Zap request is not JSON");
  }
  if (!ev || ev.kind !== 9734) return fail("Not a zap request");
  if (!verifyEvent(ev)) return fail("Bad zap request signature");
  if (expectedAuthor && ev.pubkey !== expectedAuthor) return fail("Zap request signed by a different key");
  const p = ev.tags.filter((t) => t[0] === "p");
  if (p.length !== 1 || p[0][1] !== recipient) return fail("Zap request is for a different recipient");
  const amount = ev.tags.find((t) => t[0] === "amount");
  if (amount && parseInt(amount[1], 10) !== amountMsat) return fail("Zap request amount mismatch");
  const relayTag = ev.tags.find((t) => t[0] === "relays");
  const relays = (relayTag?.slice(1) ?? []).filter(isSafeRelayUrl);
  if (Math.abs(now() - ev.created_at) > 3600) return fail("Zap request too old");
  // NIP-57: the invoice commits to the exact JSON the wallet sent us.
  const json = typeof raw === "string" ? raw : JSON.stringify(raw);
  return { ok: true, relays, json, descriptionHash: createHash("sha256").update(json).digest("hex") };
}

export function shortNpub(pubkey: string): string {
  const n = nip19.npubEncode(pubkey);
  return `${n.slice(0, 10)}…${n.slice(-4)}`;
}
