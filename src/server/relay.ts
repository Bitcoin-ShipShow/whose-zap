// A small NIP-01 relay built into the show server, so the show always has one relay it
// controls (public relays are used too). Stores events in memory and appends them to a
// JSONL file so a restart keeps the night's history.

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { verifyEvent, type Event } from "nostr-tools/pure";
import { matchFilter, type Filter } from "nostr-tools/filter";

const MAX_EVENT_BYTES = 64 * 1024;
const MAX_EVENTS = 50_000;
const MAX_RESULTS = 500; // per filter, so nobody can ask for everything at once
const MAX_CONNECTIONS_PER_IP = 100; // generous: a whole VPN or office can share one address
const EVENTS_PER_MINUTE_PER_IP = 600;

/** The only kinds this relay stores; it's a game relay, not a general one. */
const PUBLIC_KINDS = new Set([0, 1, 1951, 1952, 1953, 1954, 1955, 9735, 24133]);
/**
 * Signer-app messages (NIP-46, kind 24133) are "ephemeral": relays normally forward them
 * and forget them. Phones kill a page's connection while you're approving in the signer
 * app, so the reply would be lost. We keep them in memory for a few minutes instead.
 */
const SIGNER_REPLY_TTL_MS = 5 * 60_000;
const SHOW_ONLY_KINDS = new Set([8, 10000, 30009, 31950]);

export class MiniRelay {
  private events: Event[] = [];
  private ids = new Set<string>();
  private subs = new Map<WebSocket, Map<string, Filter[]>>();
  private local = new Set<{ filters: Filter[]; cb: (ev: Event) => void }>();
  private signerReplies: { ev: Event; until: number }[] = [];
  readonly wss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 });

  private perIp = new Map<string, { conns: number; tokens: number; at: number }>();
  /** The show's key: its events may use show-only kinds and are never evicted. */
  showPubkey = "";

  constructor(private file: string | null) {
    if (file && existsSync(file)) {
      for (const line of readFileSync(file, "utf8").split("\n")) {
        try {
          if (line) this.store(JSON.parse(line), false);
        } catch {
          /* skip a damaged line */
        }
      }
    }
    this.wss.on("connection", (ws, req) => this.onConnection(ws, req));
  }

  /** Publish from inside the server without a socket. */
  add(ev: Event): boolean {
    if (!verifyEvent(ev)) return false;
    const fresh = this.store(ev, true);
    if (fresh) this.broadcast(ev);
    return true;
  }

  query(filters: Filter[]): Event[] {
    return this.select(filters);
  }

  /** In-process subscription (the show bot uses this instead of a socket). */
  subscribe(filters: Filter[], cb: (ev: Event) => void): () => void {
    const s = { filters, cb };
    this.local.add(s);
    return () => this.local.delete(s);
  }

  private onConnection(ws: WebSocket, req: IncomingMessage) {
    // Behind Caddy every socket comes from localhost; the real address is in X-Forwarded-For.
    const direct = req.socket.remoteAddress ?? "";
    const fwd = String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim();
    const ip = (/^(::ffff:)?127\.|^::1$/.test(direct) && fwd) || direct;
    const quota = this.perIp.get(ip) ?? { conns: 0, tokens: EVENTS_PER_MINUTE_PER_IP, at: Date.now() };
    if (quota.conns >= MAX_CONNECTIONS_PER_IP) {
      ws.close(1008, "too many connections");
      return;
    }
    quota.conns++;
    this.perIp.set(ip, quota);
    this.subs.set(ws, new Map());
    ws.on("close", () => {
      quota.conns--;
      this.subs.delete(ws);
      if (quota.conns <= 0) setTimeout(() => quota.conns <= 0 && this.perIp.delete(ip), 120_000).unref();
    });
    ws.on("error", () => {});
    ws.on("message", (data) => {
      let msg: unknown[];
      try {
        msg = JSON.parse(String(data));
      } catch {
        return this.send(ws, ["NOTICE", "invalid: not JSON"]);
      }
      if (!Array.isArray(msg)) return;
      const [type] = msg;
      if (type === "EVENT") {
        // Publishing is rate-limited per address, across all of that address's connections.
        quota.tokens = Math.min(EVENTS_PER_MINUTE_PER_IP, quota.tokens + ((Date.now() - quota.at) / 60_000) * EVENTS_PER_MINUTE_PER_IP);
        quota.at = Date.now();
        if (quota.tokens < 1) return this.send(ws, ["OK", (msg[1] as Event)?.id ?? "", false, "rate-limited: slow down"]);
        quota.tokens -= 1;
        return this.onEvent(ws, msg[1] as Event);
      }
      if (type === "REQ") {
        const [, subId, ...rawFilters] = msg as [string, string, ...Filter[]];
        if (typeof subId !== "string" || subId.length > 64) return;
        const filters = rawFilters.slice(0, 10).filter((f) => f && typeof f === "object");
        const mine = this.subs.get(ws);
        if (mine && !mine.has(subId) && mine.size >= 60) return this.send(ws, ["CLOSED", subId, "error: too many subscriptions"]);
        mine?.set(subId, filters);
        for (const ev of this.select(filters)) this.send(ws, ["EVENT", subId, ev]);
        return this.send(ws, ["EOSE", subId]);
      }
      if (type === "CLOSE") {
        this.subs.get(ws)?.delete(String(msg[1]));
        return;
      }
    });
  }

  /** Same checks as a websocket EVENT, for pages that can only reach us over plain HTTP. */
  submit(ev: Event): { ok: boolean; message: string } {
    if (!ev || typeof ev !== "object" || typeof ev.id !== "string") return { ok: false, message: "invalid: bad event" };
    if (JSON.stringify(ev).length > MAX_EVENT_BYTES) return { ok: false, message: "invalid: too large" };
    if (!this.allowed(ev)) return { ok: false, message: "blocked: this relay only stores the game's events" };
    if (!verifyEvent(ev)) return { ok: false, message: "invalid: bad signature" };
    if (ev.created_at > Math.floor(Date.now() / 1000) + 600) return { ok: false, message: "invalid: created in the future" };
    if (this.store(ev, true)) this.broadcast(ev);
    return { ok: true, message: "" };
  }

  private onEvent(ws: WebSocket, ev: Event) {
    if (!ev || typeof ev !== "object" || typeof ev.id !== "string") return this.send(ws, ["NOTICE", "invalid: bad event"]);
    if (JSON.stringify(ev).length > MAX_EVENT_BYTES) return this.send(ws, ["OK", ev.id, false, "invalid: too large"]);
    if (!this.allowed(ev)) return this.send(ws, ["OK", ev.id, false, "blocked: this relay only stores the game's events"]);
    if (!verifyEvent(ev)) return this.send(ws, ["OK", ev.id, false, "invalid: bad signature"]);
    if (ev.created_at > Math.floor(Date.now() / 1000) + 600) return this.send(ws, ["OK", ev.id, false, "invalid: created in the future"]);
    const fresh = this.store(ev, true);
    this.send(ws, ["OK", ev.id, true, fresh ? "" : "duplicate:"]);
    if (fresh) this.broadcast(ev);
  }

  /** Game events only: profiles, entries (replies), suggestions, spins, zap receipts, and the show's own. */
  private allowed(ev: Event): boolean {
    if (SHOW_ONLY_KINDS.has(ev.kind)) return !!this.showPubkey && ev.pubkey === this.showPubkey;
    if (!PUBLIC_KINDS.has(ev.kind)) return false;
    if (ev.kind === 1 || ev.kind === 9735) return ev.pubkey === this.showPubkey || ev.tags.some((t) => t[0] === "e");
    if (ev.kind === 0) return ev.content.length <= 4000;
    if (ev.kind === 24133) return ev.tags.some((t) => t[0] === "p") && ev.content.length <= 16000;
    return ev.content.length <= 2000;
  }

  private store(ev: Event, persist: boolean): boolean {
    if (this.ids.has(ev.id)) return false;
    const k = ev.kind;
    const replaceable = k === 0 || k === 3 || (k >= 10000 && k < 20000);
    const addressable = k >= 30000 && k < 40000;
    if (k === 24133) {
      const now = Date.now();
      this.signerReplies = this.signerReplies.filter((r) => r.until > now).slice(-2000);
      this.signerReplies.push({ ev, until: now + SIGNER_REPLY_TTL_MS });
      this.ids.add(ev.id);
      setTimeout(() => this.ids.delete(ev.id), SIGNER_REPLY_TTL_MS).unref();
      return true; // kept briefly in memory, never written to disk
    }
    if (k >= 20000 && k < 30000) return true; // other ephemeral kinds: broadcast only
    if (replaceable || addressable) {
      const d = addressable ? (ev.tags.find((t) => t[0] === "d")?.[1] ?? "") : null;
      const old = this.events.find((e) => e.kind === k && e.pubkey === ev.pubkey && (d === null || (e.tags.find((t) => t[0] === "d")?.[1] ?? "") === d));
      if (old) {
        if (old.created_at > ev.created_at || (old.created_at === ev.created_at && old.id < ev.id)) return false;
        this.events.splice(this.events.indexOf(old), 1);
        this.ids.delete(old.id);
      }
    }
    this.events.push(ev);
    this.ids.add(ev.id);
    if (this.events.length > MAX_EVENTS) {
      // Evict the oldest event that isn't the show's own: floods can't push the game off the relay.
      const i = this.events.findIndex((e) => e.pubkey !== this.showPubkey);
      if (i >= 0) this.ids.delete(this.events.splice(i, 1)[0].id);
    }
    if (persist && this.file) appendFileSync(this.file, JSON.stringify(ev) + "\n");
    return true;
  }

  private select(filters: Filter[]): Event[] {
    const out: Event[] = [];
    const now = Date.now();
    const recent = this.signerReplies.filter((r) => r.until > now).map((r) => r.ev);
    for (const f of filters) {
      const matched = [...this.events, ...recent].filter((e) => matchFilter(f, e)).sort((a, b) => b.created_at - a.created_at);
      out.push(...matched.slice(0, Math.min(f.limit || MAX_RESULTS, MAX_RESULTS)));
    }
    return [...new Map(out.map((e) => [e.id, e])).values()];
  }

  private broadcast(ev: Event) {
    for (const s of this.local) if (s.filters.some((f) => matchFilter(f, ev))) s.cb(ev);
    for (const [ws, subs] of this.subs) {
      for (const [id, filters] of subs) if (filters.some((f) => matchFilter(f, ev))) this.send(ws, ["EVENT", id, ev]);
    }
  }

  private send(ws: WebSocket, msg: unknown[]) {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  }
}
