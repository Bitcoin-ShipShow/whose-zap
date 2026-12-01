// The game as Nostr events. Everything a page needs is on relays:
//
//   kind 31950  show state (addressable, d="whosezap"), signed by the show's npub.
//               JSON content: phase, clock, the lineup, fills, prop image, winners.
//   kind 1      one "anchor" note per game from the show. Entries are ordinary kind 1
//               replies to it, so anyone can enter from any Nostr app.
//   kind 1951   a fill-in-the-blank suggestion from a player (tags the anchor-to-be via "a").
//   kind 1952   "spin the wheel" request from the player chosen to spin.
//   kind 1953   joining the show, signed by the page's quiet device key with a "p" tag for the
//               player's npub: {role:"cast", name, lud16} takes a seat in the cast (automatic
//               once ID, wallet and receive address are connected), {role:"leave"} gives it up,
//               {role:"audience"} counts you in the audience (you connected a zapping wallet).
//   kind 1954   a vote on an entry: {round, points} with points 3 (❤️), 1 (👍) or 0 (take it back).
//               Signed by the voter's device key, "p" names the voter. Scores come from these.
//   kind 9735   zap receipts on entries (NIP-57): tips for the writer (or the prize pool), not votes.
//   kind 10000  the show's mute list (NIP-51): hidden entries ("e") and ignored npubs ("p").
//   kind 8 / 30009  the champion's belt badge (NIP-58).

import type { Event } from "nostr-tools/pure";

export const KIND_STATE = 31950;
export const KIND_SUGGESTION = 1951;
export const KIND_SPIN = 1952;
export const KIND_JOIN = 1953;
export const KIND_VOTE = 1954;
export const KIND_POLL = 1955; // a warm-up poll answer: {round, choice}, signed by the device key, "e" = the round's note
export const HEART = 3;
export const THUMB = 1;
export const ZAP_POINTS = 5; // a zap of any size on an answer: one per zapper per answer
export const STATE_D = "whosezap";
export const TAG = "whosezap";
export const MAX_CONTESTANTS = 5; // (old: a fixed cast) kept for saved shows; everyone plays now
export const MAX_ENTRIES_EACH = 2; // answers per player per game
export const MAX_ENTRIES = 60; // per game, so a flood can't swamp the board
export const SUGGESTIONS_SHOWN = 10;
export const AVATARS = 15; // pickable drawings, one player each
export const SPARE_AVATAR = 16; // the plain ship everyone gets once all 15 are taken
/** Where people's Nostr profiles live besides the game's relays: profile directories and big relays. */
export const PROFILE_RELAYS = ["wss://purplepag.es", "wss://user.kindpag.es", "wss://relay.primal.net", "wss://relay.damus.io"];
export const MAX_ZAP = 1000; // sats: bigger zaps count as this much

export type GameType = "hat" | "prop" | "worst" | "say" | "poll";
export type Phase = "lobby" | "suggest" | "spin" | "submit" | "vote" | "counting" | "results" | "final";

export interface Round {
  game: GameType;
  title: string;
  blurb: string;
  /** Card text with blanks in braces, e.g. "Bad names for a {a business} that only takes bitcoin". */
  template: string;
  fills: string[]; // chosen words, one per blank
  image: string; // prop image URL (prop game)
  imageAlt: string; // prop description, used in the AI brief
  imageAngle?: string; // the Bitcoin joke behind the prop, used in the AI brief
  anchorId: string; // the kind 1 note entries reply to
  startedAt: number; // ms: entries open
  submitSeconds: number;
  voteSeconds: number;
  addedSeconds?: number; // writing time the host added to this game (reset each start)
  winner: { entryId: string; pubkey: string; points: number; sats?: number; text?: string } | null;
  /** Entry ids the show accepted, in the order they reached its relay (two per cast member). */
  accepted?: string[];
  /** Final points per player for this game, set when it's scored (feeds the cumulative scoreboard). */
  scores?: Record<string, number>;
  /** Warm-up poll: final count per answer, set when the poll closes. */
  pollCounts?: number[];
}

export interface CastMember {
  pubkey: string;
  device?: string; // the device key that joined (only it can rename or leave)
  avatar?: number; // 1–15: the drawing they picked (one player each); 16: the plain ship once all are taken. A Nostr profile picture wins over it
  name: string;
  lud16: string;
  joinedAt: number;
}

export interface ShowState {
  v: 1;
  showId: string;
  name: string;
  tagline: string;
  phase: Phase;
  round: number; // -1 before the first game
  deadline: number; // ms, end of the current timed phase
  votingClosedAt: number; // ms
  suggestSince?: number; // ms: when the host opened suggestions (older ones don't count)
  rounds: Round[];
  cast: CastMember[]; // the night's contestants, in seat order (max MAX_CONTESTANTS)
  muted: boolean; // host switched the board's sound off
  audienceCount: number; // people who joined the audience (connected a wallet to zap) this show
  minZap: number;
  zapAmounts: number[];
  beltName: string;
  spin: { by: string | null; target: number; at: number } | null; // prop wheel: who may spin, where it lands
  champion: { pubkey: string; points: number; wins: number } | null; // most points over the whole show
  poolAddress?: string; // Lightning address for zaps to writers who have no wallet: the prize pool
  poolSats?: number; // zapped into the prize pool in finished games
  belt: { pubkey: string; wonAt: number } | null;
  patchName: string; // title for the night's biggest zapper
  prize: string; // what the night's champion wins on top of the belt badge, e.g. "5,000 sats"
  zapperTotals: Record<string, number>; // sats zapped per npub in finished games tonight
  patron: { pubkey: string; sats: number } | null; // the eye patch, awarded at the end
  playUrl: string;
  relays: string[];
  demo: boolean;
  demoReceiptSigner: string; // demo mode: pretend wallet that signs fake receipts
  updatedAt: number;
}

// ───────────── cards ─────────────

export function blanksOf(template: string): string[] {
  return [...template.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
}

/** Fills the blanks; unfilled ones render as "___ (a business)". */
export function fillCard(template: string, fills: string[], blank = (label: string) => `___ (${label})`): string {
  let i = 0;
  return template.replace(/\{([^}]+)\}/g, (_m, label: string) => {
    const f = fills[i++]?.trim();
    return f ? f : blank(label);
  });
}

/** The prompt players can copy into their own AI: just the question, asked plainly. */
export function aiBrief(r: Round): string {
  const q = r.game === "prop" ? `Caption this cartoon: ${r.imageAlt || "(see the picture)"}` : fillCard(r.template, r.fills, (l) => l);
  return `Give me 2 funny, short answers (a few words each) to this comedy prompt: "${q}"`;
}

export function entryRules(r: Round) {
  return { maxChars: 80, placeholder: r.game === "prop" ? "Your caption (a few words)" : "A few words" };
}

// ───────────── parsing events ─────────────

export function parseState(ev: Event | undefined): ShowState | null {
  if (!ev || ev.kind !== KIND_STATE) return null;
  try {
    const s = JSON.parse(ev.content) as ShowState;
    return s && s.v === 1 ? s : null;
  } catch {
    return null;
  }
}

export interface Entry {
  id: string;
  pubkey: string;
  text: string;
  createdAt: number; // ms
  lud16: string; // optional zap address the player attached to this entry
}

/**
 * Valid entries for a game: replies to its anchor, inside the entry window, up to two per
 * player (their first two), from the cast when one is given, not hidden by the show.
 * Order: the order the show accepted them in (stable, so cards don't jump around).
 */
export function entriesFor(r: Round, events: Event[], hidden: Set<string>, ignored: Set<string>, cast?: Set<string>): Entry[] {
  if (!r.anchorId) return [];
  const closeAt = r.startedAt + (r.submitSeconds + (r.addedSeconds ?? 0)) * 1000;
  const max = entryRules(r).maxChars;
  const valid: Event[] = [];
  for (const ev of events) {
    if (ev.kind !== 1 || !ev.tags.some((t) => t[0] === "e" && t[1] === r.anchorId)) continue;
    if (hidden.has(ev.id) || ignored.has(ev.pubkey)) continue;
    if (cast?.size && !cast.has(ev.pubkey)) continue;
    const at = ev.created_at * 1000;
    // Timestamps are whole seconds and clocks drift: allow a little slack each side.
    if (at < r.startedAt - 30_000 || at > closeAt + 5_000) continue;
    const text = ev.content.trim();
    if (!text || text.length > max) continue;
    valid.push(ev);
  }
  // The show decides which entries are in, by the order they reached it (timestamps can be
  // backdated, arrival can't). Before it has decided: each player's first two, earliest first.
  let ordered: Event[];
  if (r.accepted?.length) {
    const byId = new Map(valid.map((e) => [e.id, e]));
    ordered = r.accepted.map((id) => byId.get(id)).filter((e): e is Event => !!e);
  } else {
    const count = new Map<string, number>();
    ordered = valid
      .sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1))
      .filter((e) => {
        const n = count.get(e.pubkey) ?? 0;
        count.set(e.pubkey, n + 1);
        return n < MAX_ENTRIES_EACH;
      });
  }
  ordered = ordered.slice(0, MAX_ENTRIES);
  return ordered.map((ev) => ({
    id: ev.id,
    pubkey: ev.pubkey,
    text: ev.content.trim(),
    createdAt: ev.created_at * 1000,
    lud16: ev.tags.find((t) => t[0] === "lud16")?.[1] ?? "",
  }));
}

export interface Receipt {
  id: string;
  entryId: string;
  recipient: string;
  zapper: string;
  sats: number;
  paymentHash: string;
  signer: string;
  createdAt: number; // ms
}

export interface Scored extends Entry {
  points: number; // ❤️ ×3 + 👍 ×1 + ⚡ ×5 (one per zapper per answer): decides the game
  hearts: number;
  thumbs: number;
  sats: number; // zap tips on this entry (to the writer or the pool): don't decide anything
  zappers: number;
}

export interface ScoreOptions {
  ignored: Set<string>;
  /** Keys allowed to sign zap receipts for this entry. Empty = not verified (yet): nothing counts. */
  signerOf: (entry: Entry) => string[];
  closeAt: number;
  /** Prize pool: zaps on entries whose writer has no wallet go to the show's pubkey, signed by these. */
  pool?: { pubkey: string; signers: string[] };
}

/**
 * Valid zaps on this game's entries: signed by the author's Lightning address (when
 * known), not a self-zap, not from an ignored npub, made before voting closed (plus a
 * short grace for slow receipts), each payment counted once.
 */
export function validZaps(r: Round, entries: Entry[], receipts: Receipt[], opts: ScoreOptions): Receipt[] {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const seen = new Set<string>();
  const out: Receipt[] = [];
  for (const z of receipts) {
    const e = byId.get(z.entryId);
    if (!e || z.zapper === e.pubkey || opts.ignored.has(z.zapper)) continue;
    const toPool = !!opts.pool && z.recipient === opts.pool.pubkey;
    if (!toPool && z.recipient !== e.pubkey) continue;
    if (z.createdAt > opts.closeAt + 10_000 || z.createdAt < r.startedAt - 30_000) continue;
    // Forged or unverifiable receipts never count.
    if (!(toPool ? opts.pool!.signers : opts.signerOf(e)).includes(z.signer)) continue;
    if (seen.has(z.paymentHash)) continue;
    seen.add(z.paymentHash);
    out.push(z.sats > MAX_ZAP ? { ...z, sats: MAX_ZAP } : z); // one zap can't buy the game
  }
  return out;
}

export interface Vote {
  id: string;
  device: string; // the key that signed it: one voter
  voter: string; // who they are ("p"), so nobody votes on their own answers
  entryId: string;
  points: number;
  at: number; // seconds
}

export function parseVote(ev: Event, round: number): Vote | null {
  if (ev.kind !== KIND_VOTE) return null;
  const entryId = ev.tags.find((t) => t[0] === "e")?.[1];
  if (!entryId) return null;
  try {
    const c = JSON.parse(ev.content) as { round?: unknown; points?: unknown };
    if (c.round !== round || ![0, THUMB, HEART].includes(Number(c.points))) return null;
    const voter = ev.tags.find((t) => t[0] === "p" && /^[0-9a-f]{64}$/.test(t[1]))?.[1] ?? ev.pubkey;
    return { id: ev.id, device: ev.pubkey, voter, entryId, points: Number(c.points), at: ev.created_at };
  } catch {
    return null;
  }
}

/**
 * Points per entry. Each device's latest vote per entry counts, ❤️ only on the device's most
 * recent heart (a new heart moves it), nothing on your own answers, nothing after voting closed.
 */
export function tallyVotes(entries: Entry[], votes: Vote[], closeAt: number, ignored: Set<string>) {
  const authors = new Map(entries.map((e) => [e.id, e.pubkey]));
  const latest = new Map<string, Vote>(); // device|entry → vote
  for (const v of votes) {
    const author = authors.get(v.entryId);
    if (!author || author === v.voter || author === v.device || ignored.has(v.voter) || ignored.has(v.device)) continue;
    if (v.at * 1000 > closeAt + 3000) continue;
    const k = `${v.device}|${v.entryId}`;
    const p = latest.get(k);
    if (!p || v.at > p.at || (v.at === p.at && v.id > p.id)) latest.set(k, v);
  }
  const heartOf = new Map<string, Vote>(); // device → its latest heart
  for (const v of latest.values()) {
    if (v.points !== HEART) continue;
    const h = heartOf.get(v.device);
    if (!h || v.at > h.at || (v.at === h.at && v.id > h.id)) heartOf.set(v.device, v);
  }
  const out = new Map<string, { points: number; hearts: number; thumbs: number }>(entries.map((e) => [e.id, { points: 0, hearts: 0, thumbs: 0 }]));
  for (const v of latest.values()) {
    const row = out.get(v.entryId)!;
    if (v.points === HEART && heartOf.get(v.device) === v) {
      row.points += HEART;
      row.hearts += 1;
    } else if (v.points === THUMB) {
      row.points += THUMB;
      row.thumbs += 1;
    }
  }
  return out;
}

/** Scores a game: ❤️ +3, 👍 +1, and +5 for each person who zapped the answer. Most points wins. */
export function score(r: Round, entries: Entry[], receipts: Receipt[], opts: ScoreOptions, votes: Vote[] = []): Scored[] {
  const tally = tallyVotes(entries, votes, opts.closeAt, opts.ignored);
  const byEntry = new Map(entries.map((e) => [e.id, { ...e, ...tally.get(e.id)!, sats: 0, who: new Set<string>() }]));
  for (const z of validZaps(r, entries, receipts, opts)) {
    const e = byEntry.get(z.entryId)!;
    e.sats += z.sats;
    if (!e.who.has(z.zapper)) e.points += ZAP_POINTS; // the amount doesn't matter, and once per person
    e.who.add(z.zapper);
  }
  return [...byEntry.values()]
    .map(({ who, ...rest }) => ({ ...rest, zappers: who.size }))
    .sort((a, b) => b.points - a.points || b.hearts - a.hearts || b.sats - a.sats || a.createdAt - b.createdAt);
}

/** Sats zapped into the prize pool in a game. */
export function poolSatsOf(r: Round, entries: Entry[], receipts: Receipt[], opts: ScoreOptions): number {
  if (!opts.pool) return 0;
  return validZaps(r, entries, receipts, opts).filter((z) => z.recipient === opts.pool!.pubkey).reduce((a, z) => a + z.sats, 0);
}

/** Sats each person zapped to other people's entries in a game (for the eye patch). */
export function zapperTotals(r: Round, entries: Entry[], receipts: Receipt[], opts: ScoreOptions): Map<string, number> {
  const out = new Map<string, number>();
  for (const z of validZaps(r, entries, receipts, opts)) out.set(z.zapper, (out.get(z.zapper) ?? 0) + z.sats);
  return out;
}

/** Total points per player in a scored game (a player's two answers add up). */
export function pointsByPlayer(scored: { pubkey: string; points: number }[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const e of scored) out[e.pubkey] = (out[e.pubkey] ?? 0) + e.points;
  return out;
}

export interface Standing {
  pubkey: string;
  points: number; // all games so far, including the one being played
  wins: number;
}

/** The cumulative scoreboard: everyone who has scored, by total points over the whole show. */
export function standings(s: ShowState, live?: Record<string, number>): Standing[] {
  const rows = new Map<string, Standing>();
  const row = (pk: string) => rows.get(pk) ?? (rows.set(pk, { pubkey: pk, points: 0, wins: 0 }), rows.get(pk)!);
  s.rounds.forEach((r, i) => {
    const playing = i === s.round && ["submit", "vote", "counting"].includes(s.phase);
    for (const [pk, pts] of Object.entries((playing ? live : r.scores) ?? {})) row(pk).points += pts;
    if (r.winner) row(r.winner.pubkey).wins += 1;
  });
  return [...rows.values()].filter((x) => x.points > 0 || x.wins > 0).sort((a, b) => b.points - a.points || b.wins - a.wins);
}

const PIRATE_A = ["Salty", "Barnacle", "Bilge", "Scurvy", "Peg-Leg", "One-Eyed", "Rusty", "Crusty", "Jolly", "Grog", "Squiffy", "Tidal"];
const PIRATE_B = ["Pete", "Molly", "Jack", "Bess", "Finn", "Nell", "Gus", "Ruby", "Hank", "Dot", "Ned", "Kit"];

/** A friendly made-up name for someone with no Nostr name, so nobody is shown as an npub. */
export function pirateName(pubkey: string): string {
  const n = parseInt(pubkey.slice(0, 8), 16) || 0;
  return `${PIRATE_A[n % PIRATE_A.length]} ${PIRATE_B[Math.floor(n / PIRATE_A.length) % PIRATE_B.length]}`;
}

/** Aggregates fill-in suggestions: one word per person per blank (their latest), counted case-insensitively. */
export function tallySuggestions(events: Event[], blankCount: number, ignored: Set<string>): { word: string; count: number }[][] {
  const latest = new Map<string, Event>();
  for (const ev of events) {
    if (ev.kind !== KIND_SUGGESTION || ignored.has(ev.pubkey)) continue;
    const p = latest.get(ev.pubkey);
    if (!p || ev.created_at > p.created_at) latest.set(ev.pubkey, ev);
  }
  const out: Map<string, { word: string; count: number }>[] = Array.from({ length: blankCount }, () => new Map());
  for (const ev of latest.values()) {
    let data: { blanks?: string[][] };
    try {
      data = JSON.parse(ev.content);
    } catch {
      continue;
    }
    (data.blanks ?? []).slice(0, blankCount).forEach((words, i) => {
      const mine = new Set<string>();
      for (const raw of (Array.isArray(words) ? words : []).slice(0, 1)) {
        const word = String(raw).trim().replace(/\s+/g, " ").slice(0, 40);
        const key = word.toLowerCase();
        if (!word || mine.has(key)) continue;
        mine.add(key);
        const cur = out[i].get(key) ?? { word, count: 0 };
        cur.count += 1;
        out[i].set(key, cur);
      }
    });
  }
  return out.map((m) => [...m.values()].sort((a, b) => b.count - a.count || a.word.localeCompare(b.word)));
}

export function stateAddress(showPubkey: string) {
  return `${KIND_STATE}:${showPubkey}:${STATE_D}`;
}


/**
 * Zaps are signed by the phone's own key (so nothing needs approving). Credit them to the
 * player who joined from that phone: their Nostr identity if they logged in.
 */
export function creditZappers(receipts: Receipt[], cast: CastMember[]): Receipt[] {
  const owner = new Map(cast.filter((c) => c.device).map((c) => [c.device!, c.pubkey]));
  return receipts.map((z) => (owner.has(z.zapper) ? { ...z, zapper: owner.get(z.zapper)! } : z));
}

/** A warm-up poll card: "Question | answer | answer". */
export function pollOf(template: string): { question: string; options: string[] } {
  const [question, ...options] = template.split("|").map((x) => x.trim());
  return { question: question ?? "", options: options.filter(Boolean).slice(0, 6) };
}

/** Counts poll answers: each device's latest choice. */
export function tallyPoll(events: Event[], round: number, options: number): number[] {
  const latest = new Map<string, { at: number; choice: number }>();
  for (const ev of events) {
    if (ev.kind !== KIND_POLL) continue;
    try {
      const c = JSON.parse(ev.content) as { round?: unknown; choice?: unknown };
      const choice = Number(c.choice);
      if (c.round !== round || !Number.isInteger(choice) || choice < 0 || choice >= options) continue;
      const p = latest.get(ev.pubkey);
      if (!p || ev.created_at >= p.at) latest.set(ev.pubkey, { at: ev.created_at, choice });
    } catch {
      /* skip */
    }
  }
  const counts = Array.from({ length: options }, () => 0);
  for (const v of latest.values()) counts[v.choice]++;
  return counts;
}
