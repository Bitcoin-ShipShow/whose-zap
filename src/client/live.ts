// Reads the show from relays: the show-state event, the show's mute list, the current
// game's entries, zap receipts on them, fill-in suggestions, and profiles. Every page
// (board, play, host) uses this, so everyone computes the same scores from the same events.

import { SimplePool } from "nostr-tools/pool";
import { verifyEvent, type Event } from "nostr-tools/pure";
import * as nip19 from "nostr-tools/nip19";
import {
  KIND_STATE,
  KIND_SUGGESTION,
  STATE_D,
  blanksOf,
  entriesFor,
  zapperTotals,
  parseState,
  pirateName,
  PROFILE_RELAYS,
  pointsByPlayer,
  KIND_POLL,
  pollOf,
  tallyPoll,
  creditZappers,
  poolSatsOf,
  parseVote,
  KIND_VOTE,
  score,
  standings,
  stateAddress,
  tallySuggestions,
  type Entry,
  type Receipt,
  type Scored,
  type ShowState,
  type Standing,
} from "../shared/protocol.ts";
import { parseReceipt, receiptSignerFor } from "../shared/receipts.ts";

export interface Config {
  showPubkey: string;
  showNpub: string;
  publicRelays: string[];
  demo: boolean;
  publicUrl: string;
}

export interface Profile {
  name: string;
  named?: boolean; // false when we made the name up (no Nostr name yet)
  picture: string;
  lud16: string;
}

export interface View {
  state: ShowState | null;
  entries: Scored[]; // current game, in the order they arrived (stable, so phones can tap them)
  ranked: Scored[]; // current game, most points first
  myVotes: Map<string, number>; // entry id → points this device gave (3, 1)
  poll: number[]; // warm-up: answers per choice, live
  myChoice: number; // warm-up: this device's answer (-1 = none)
  poolSats: number; // the prize pool tonight, live
  standings: Standing[]; // the cast's cumulative scoreboard, live
  suggestions: { word: string; count: number }[][];
  hidden: Set<string>;
  ignored: Set<string>;
  receipts: Receipt[];
  patrons: { pubkey: string; sats: number }[]; // biggest zappers tonight, live
  connected: boolean;
}

let clockOffset = 0;
export const serverNow = () => Date.now() + clockOffset;

export async function loadConfig(): Promise<Config> {
  const res = await fetch("/api/config");
  const date = res.headers.get("date");
  if (date) clockOffset = new Date(date).getTime() + 500 - Date.now();
  return res.json();
}

/** This server's own relay, as this browser reaches it, plus the public relays. */
export function relaysFor(cfg: Config) {
  const own = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/relay`;
  return [own, ...cfg.publicRelays];
}

export class Live {
  readonly pool = new SimplePool({ enableReconnect: true, enablePing: true });
  readonly relays: string[];
  private stateEvent: Event | null = null;
  private muteEvent: Event | null = null;
  private replies = new Map<string, Event>();
  private receiptEvents = new Map<string, Event>();
  private voteEvents = new Map<string, Event>();
  private pollEvents = new Map<string, Event>();
  private poolSigner: { addr: string; keys: string[] } = { addr: "", keys: [] };
  /** The device key that signs this page's votes (set by the play page). */
  device = "";
  private suggestionEvents = new Map<string, Event>();
  private profiles = new Map<string, Profile>();
  private profileAsked = new Set<string>();
  private signers = new Map<string, string[]>(); // entry id -> verified receipt signers
  private subs: { close: () => void }[] = [];
  private anchorSub: { close: () => void } | null = null;
  private receiptSub: { close: () => void } | null = null;
  private suggestSub: { close: () => void } | null = null;
  private anchorId = "";
  private receiptKey = "";
  private suggestKey = "";
  private emitTimer: number | undefined;
  view: View = { state: null, entries: [], ranked: [], myVotes: new Map(), poll: [], myChoice: -1, poolSats: 0, standings: [], suggestions: [], hidden: new Set(), ignored: new Set(), receipts: [], patrons: [], connected: false };

  constructor(
    readonly cfg: Config,
    private onView: (v: View) => void,
  ) {
    this.relays = relaysFor(cfg);
    this.subscribeBase();
    // Phones drop websockets when you switch apps (say, to ask your AI for a joke).
    // Catch up the moment the page is visible again, and poll as a backup meanwhile.
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") this.resync();
    });
    window.addEventListener("online", () => this.resync());
    window.setInterval(() => {
      if (document.visibilityState === "visible") void this.snapshot();
    }, 2000); // the always-works route: keeps blocked-websocket pages (VPNs) within 2 s
    void this.snapshot();
  }

  /** Pulls the current game's events from the show server in one request. */
  async snapshot() {
    try {
      const res = await fetch("/api/snapshot", { cache: "no-store" });
      const { events } = (await res.json()) as { events: Event[] };
      let changed = false;
      for (const ev of events) if (this.ingest(ev)) changed = true;
      if (!this.view.connected) {
        this.view.connected = true;
        changed = true;
      }
      if (changed) this.refresh();
    } catch {
      /* offline: the relays or the next poll will catch up */
    }
  }

  /** Adds an event from any source. Returns true if it was new. */
  private ingest(ev: Event): boolean {
    const show = this.cfg.showPubkey;
    if (ev.kind === KIND_STATE && ev.pubkey === show) {
      if (this.stateEvent && (ev.created_at < this.stateEvent.created_at || ev.id === this.stateEvent.id)) return false;
      if (!verifyEvent(ev)) return false;
      this.stateEvent = ev;
      return true;
    }
    if (ev.kind === 10000 && ev.pubkey === show) {
      if (this.muteEvent && ev.created_at <= this.muteEvent.created_at) return false;
      if (!verifyEvent(ev)) return false;
      this.muteEvent = ev;
      return true;
    }
    const map = ev.kind === 1 ? this.replies : ev.kind === 9735 ? this.receiptEvents : ev.kind === KIND_VOTE ? this.voteEvents : ev.kind === KIND_POLL ? this.pollEvents : ev.kind === KIND_SUGGESTION ? this.suggestionEvents : null;
    if (map) {
      if (map.has(ev.id) || !verifyEvent(ev)) return false;
      if (ev.kind === 1 && !ev.tags.some((t) => t[0] === "e" && t[1] === this.currentAnchor())) return false;
      map.set(ev.id, ev);
      return true;
    }
    if (ev.kind === 0 && !this.profiles.has(ev.pubkey)) return this.storeProfile(ev);
    return false;
  }

  private currentAnchor() {
    const st = parseState(this.stateEvent ?? undefined);
    return st && st.round >= 0 ? (st.rounds[st.round]?.anchorId ?? "") : "";
  }

  /** Reopens every subscription (after the phone woke up or came back online). */
  resync() {
    for (const s of [...this.subs, this.anchorSub, this.receiptSub, this.suggestSub]) s?.close();
    this.subs = [];
    this.anchorSub = this.receiptSub = this.suggestSub = null;
    this.anchorId = this.receiptKey = this.suggestKey = "";
    this.subscribeBase();
    void this.snapshot();
    this.refresh();
  }

  private subscribeBase() {
    const show = this.cfg.showPubkey;
    this.subs.push(
      this.pool.subscribeMany(this.relays, { kinds: [KIND_STATE], authors: [show], "#d": [STATE_D] } as never, {
        onevent: (ev) => {
          if (this.ingest(ev)) this.refresh();
        },
        oneose: () => {
          this.view.connected = true;
          this.emit();
        },
      }),
      this.pool.subscribeMany(this.relays, { kinds: [10000], authors: [show] } as never, {
        onevent: (ev) => {
          if (this.ingest(ev)) this.refresh();
        },
      }),
    );
  }

  /** Who someone is, by name, never by npub: their seat name, else their Nostr name, else a made-up pirate name. */
  profile(pubkey: string): Profile {
    this.askProfiles([pubkey]);
    const p = this.profiles.get(pubkey) ?? { name: pirateName(pubkey), named: false, picture: "", lud16: "" };
    const seat = this.view.state?.cast?.find((c) => c.pubkey === pubkey);
    // Their Nostr profile picture if they have one, else the avatar they picked.
    return seat ? { ...p, name: seat.name, named: true, picture: p.picture || (seat.avatar ? `/avatars/${seat.avatar}.svg` : "") } : p;
  }

  /** Their own Nostr profile picture, if their profile has one ("" otherwise). */
  profilePicture(pubkey: string) {
    return this.profiles.get(pubkey)?.picture ?? "";
  }

  /** Whether we've heard from the relays about this person's profile yet. */
  profileLoaded(pubkey: string) {
    return this.profiles.has(pubkey);
  }

  /** Re-reads the derived view after anything changes. */
  private refresh() {
    const state = parseState(this.stateEvent ?? undefined);
    const hidden = new Set(this.muteEvent?.tags.filter((t) => t[0] === "e").map((t) => t[1]) ?? []);
    const ignored = new Set(this.muteEvent?.tags.filter((t) => t[0] === "p").map((t) => t[1]) ?? []);
    const r = state && state.round >= 0 ? state.rounds[state.round] : null;

    // Entries: replies to the current game's anchor note.
    const anchor = r?.anchorId ?? "";
    if (anchor !== this.anchorId) {
      this.anchorId = anchor;
      this.anchorSub?.close();
      // Keep replies to the new anchor that already arrived (e.g. from a snapshot).
      for (const [id, ev] of this.replies) if (!ev.tags.some((t) => t[0] === "e" && t[1] === anchor)) this.replies.delete(id);
      this.anchorSub = anchor
        ? this.pool.subscribeMany(this.relays, { kinds: [1, KIND_POLL], "#e": [anchor] } as never, {
            onevent: (ev) => {
              (ev.kind === KIND_POLL ? this.pollEvents : this.replies).set(ev.id, ev);
              this.refresh();
            },
          })
        : null;
    }
    const entries: Entry[] = r ? entriesFor(r, [...this.replies.values()], hidden, ignored) : [];

    // Zap receipts on those entries.
    const key = entries.map((e) => e.id).sort().join(",");
    if (key !== this.receiptKey) {
      this.receiptKey = key;
      this.receiptSub?.close();
      this.receiptSub = key
        ? this.pool.subscribeMany(this.relays, { kinds: [9735, KIND_VOTE], "#e": key.split(",") } as never, {
            onevent: (ev) => {
              (ev.kind === KIND_VOTE ? this.voteEvents : this.receiptEvents).set(ev.id, ev);
              this.refresh();
            },
          })
        : null;
    }
    const demoSigner = state?.demo ? state.demoReceiptSigner : undefined;
    const receipts = creditZappers([...this.receiptEvents.values()].map((ev) => parseReceipt(ev, demoSigner)).filter((x): x is Receipt => !!x), state?.cast ?? []);
    for (const e of entries) this.checkSigner(e, state?.demo ? state.demoReceiptSigner : "");
    this.askProfiles([...entries.map((e) => e.pubkey), ...receipts.map((z) => z.zapper)]);
    const closeAt = state && r ? (state.votingClosedAt && state.phase !== "submit" && state.phase !== "vote" ? state.votingClosedAt : Math.max(state.deadline, r.startedAt + (r.submitSeconds + (r.addedSeconds ?? 0) + r.voteSeconds) * 1000)) : 0;
    const pool = this.poolFor(state);
    const opts = { ignored, signerOf: (e: Entry) => this.signers.get(e.id) ?? [], closeAt: closeAt || Date.now() + 3600_000, pool };
    const votes = r && state ? [...this.voteEvents.values()].map((ev) => parseVote(ev, state.round)).filter((v) => !!v) : [];
    const ranked = r ? score(r, entries, receipts, opts, votes) : [];
    // Phones keep cards where they landed (so you can tap them); the board ranks by points.
    const byId = new Map(ranked.map((e) => [e.id, e]));
    const scored = entries.map((e) => byId.get(e.id)!).filter(Boolean);
    const board = state ? standings(state, pointsByPlayer(ranked)) : [];
    const myVotes = new Map<string, number>();
    if (this.device) {
      const mine = votes.filter((v) => v.device === this.device).sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
      for (const v of mine) {
        if (v.points === 3) for (const [k, p] of myVotes) if (p === 3) myVotes.delete(k); // one heart: it moves
        if (v.points) myVotes.set(v.entryId, v.points);
        else myVotes.delete(v.entryId);
      }
    }
    const live = r && state && ["submit", "vote", "counting"].includes(state.phase) ? poolSatsOf(r, entries, receipts, opts) : 0;
    const poolSats = (state?.poolSats ?? 0) + live;
    // Eye patch race: totals from finished games, plus this game while it's still open.
    const totals = new Map(Object.entries(state?.zapperTotals ?? {}));
    if (r && state && ["submit", "vote", "counting"].includes(state.phase)) {
      for (const [pk, sats] of zapperTotals(r, entries, receipts, opts)) totals.set(pk, (totals.get(pk) ?? 0) + sats);
    }
    const patrons = [...totals.entries()].map(([pubkey, sats]) => ({ pubkey, sats })).sort((a, b) => b.sats - a.sats);
    this.askProfiles(patrons.slice(0, 5).map((p) => p.pubkey));

    // Fill-in suggestions while a card is open.
    const sKey = state && state.phase === "suggest" ? `${state.showId}:${state.round}` : "";
    if (sKey !== this.suggestKey) {
      this.suggestKey = sKey;
      this.suggestSub?.close();
      this.suggestSub = sKey
        ? this.pool.subscribeMany(this.relays, { kinds: [KIND_SUGGESTION], "#a": [stateAddress(this.cfg.showPubkey)], since: Math.floor(Date.now() / 1000) - 3600 } as never, {
            onevent: (ev) => {
              this.suggestionEvents.set(ev.id, ev);
              this.refresh();
            },
          })
        : null;
    }
    const roundSuggestions = [...this.suggestionEvents.values()].filter((ev) => {
      try {
        // Only words sent since the host opened this card: not last show's, not an earlier try.
        return JSON.parse(ev.content).round === state?.round && ev.created_at * 1000 >= (state?.suggestSince ?? 0) - 5000;
      } catch {
        return false;
      }
    });
    const suggestions = r && state?.phase === "suggest" ? tallySuggestions(roundSuggestions, blanksOf(r.template).length, ignored) : [];
    this.askProfiles(roundSuggestions.map((e) => e.pubkey));

    // Warm-up poll: live counts, and what this device picked.
    let poll: number[] = [];
    let myChoice = -1;
    if (r?.game === "poll" && state) {
      const evs = [...this.pollEvents.values()].filter((ev) => ev.tags.some((t) => t[0] === "e" && t[1] === r.anchorId));
      const n = pollOf(r.template).options.length;
      poll = state.phase === "results" && r.pollCounts ? r.pollCounts : tallyPoll(evs, state.round, n);
      const mine = evs.filter((ev) => ev.pubkey === this.device).sort((a, b) => b.created_at - a.created_at)[0];
      if (mine) myChoice = Number(JSON.parse(mine.content).choice);
    }
    this.view = { state, entries: scored, ranked, myVotes, poll, myChoice, poolSats, standings: board, suggestions, hidden, ignored, receipts, patrons, connected: this.view.connected };
    this.emit();
  }

  private emit() {
    clearTimeout(this.emitTimer);
    this.emitTimer = window.setTimeout(() => this.onView(this.view), 30);
  }

  /** The prize pool's receipt signer, looked up once per address. */
  private poolFor(state: ShowState | null) {
    if (!state) return undefined;
    if (state.demo) return { pubkey: this.cfg.showPubkey, signers: [state.demoReceiptSigner] };
    const addr = state.poolAddress ?? "";
    if (!addr) return undefined;
    if (this.poolSigner.addr !== addr) {
      this.poolSigner = { addr, keys: [] };
      void receiptSignerFor(addr, "proxy").then((k) => {
        if (k && this.poolSigner.addr === addr) {
          this.poolSigner.keys = [k];
          this.refresh();
        }
      });
    }
    return { pubkey: this.cfg.showPubkey, signers: this.poolSigner.keys };
  }

  /** Whether this writer can be zapped directly (else zaps go to the prize pool). */
  writerZappable(e: Entry) {
    return (this.signers.get(e.id) ?? []).length > 0;
  }

  /** Finds the key that may sign zap receipts for an entry's author. */
  private checkSigner(e: Entry, demoSigner: string) {
    if (this.signers.has(e.id)) return;
    if (demoSigner) {
      this.signers.set(e.id, [demoSigner]);
      return;
    }
    this.signers.set(e.id, []); // not verified yet: nothing counts until we know who signs this writer's receipts
    void (async () => {
      const addrs = [...new Set([e.lud16, await this.lud16Of(e.pubkey)].filter(Boolean))] as string[];
      // The Alby proxy lets browsers read Lightning addresses that don't allow cross-site requests.
      const keys = (await Promise.all(addrs.map((a) => receiptSignerFor(a, "proxy")))).filter(Boolean) as string[];
      if (keys.length) {
        this.signers.set(e.id, keys);
        this.refresh();
      }
    })();
  }

  /** The game's relays plus the profile directories, where most people's profiles are. */
  private get profileRelays() {
    return [...new Set([...this.relays, ...PROFILE_RELAYS])];
  }

  /** "found", "none" (looked everywhere, nothing), or "pending". */
  profileStatus(pubkey: string): "found" | "none" | "pending" {
    this.askProfiles([pubkey]);
    if (this.profiles.get(pubkey)?.named) return "found";
    return this.profileChecked.has(pubkey) ? "none" : "pending";
  }

  async lud16Of(pubkey: string): Promise<string> {
    if (this.profiles.has(pubkey)) return this.profiles.get(pubkey)!.lud16;
    const ev = await this.pool.get(this.profileRelays, { kinds: [0], authors: [pubkey] } as never, { maxWait: 3000 });
    if (ev) this.storeProfile(ev);
    return this.profiles.get(pubkey)?.lud16 ?? "";
  }

  private askProfiles(pubkeys: string[]) {
    const fresh = [...new Set(pubkeys)].filter((pk) => pk && !this.profileAsked.has(pk));
    if (!fresh.length) return;
    fresh.forEach((pk) => this.profileAsked.add(pk));
    let checked = false;
    const done = () => {
      if (checked) return;
      checked = true;
      fresh.forEach((pk) => this.profileChecked.add(pk));
      this.emit();
    };
    setTimeout(done, 6000); // a slow relay doesn't keep anyone waiting forever
    const sub = this.pool.subscribeMany(this.profileRelays, { kinds: [0], authors: fresh } as never, {
      onevent: (ev) => {
        if (this.storeProfile(ev)) this.emit();
      },
      oneose: () => {
        done();
        setTimeout(() => sub.close(), 8000);
      },
    });
  }

  private profileAt = new Map<string, number>();
  private profileChecked = new Set<string>();

  private storeProfile(ev: Event): boolean {
    if ((this.profileAt.get(ev.pubkey) ?? -1) >= ev.created_at) return false; // keep the newest
    try {
      const m = JSON.parse(ev.content);
      const p: Profile = {
        name: String(m.display_name || m.displayName || m.name || "").trim().slice(0, 40) || pirateName(ev.pubkey),
        named: !!String(m.display_name || m.displayName || m.name || "").trim(),
        picture: typeof m.picture === "string" && /^https:\/\//.test(m.picture) ? m.picture : "",
        lud16: typeof m.lud16 === "string" && m.lud16.includes("@") ? m.lud16.trim() : "",
      };
      this.profiles.set(ev.pubkey, p);
      this.profileAt.set(ev.pubkey, ev.created_at);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Sends straight to the show over a plain web request: it works on any network the page
   * loaded on (VPNs and office firewalls often block websockets). Copies also go to the Nostr
   * relays in the background, so the game stays on Nostr, but nothing waits for them.
   */
  async publish(ev: Event) {
    void Promise.allSettled(this.pool.publish(this.relays, ev));
    let res: Response | null = null;
    for (let attempt = 0; attempt < 3 && !res; attempt++) {
      res = await fetch("/api/publish", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ event: ev }) }).catch(() => null);
      if (!res) await new Promise((ok) => setTimeout(ok, 500));
    }
    if (!res) throw new Error("Couldn't reach the show. Check your connection and try again.");
    if (!res.ok) throw new Error(`The show refused it: ${((await res.json().catch(() => ({}))) as { error?: string }).error ?? res.status}`);
    void this.snapshot(); // see it straight away, even without a live connection
  }

}

export function shortNpub(pubkey: string) {
  try {
    const n = nip19.npubEncode(pubkey);
    return `${n.slice(0, 10)}…${n.slice(-4)}`;
  } catch {
    return pubkey.slice(0, 8);
  }
}
