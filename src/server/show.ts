// The show's bot account. It holds the show's key, runs the clock, and publishes the
// show-state event, the game anchor notes, the mute list, results and the belt badge.
// It never stores entries or zaps: those live on relays, and everyone (this bot, the
// board, every player) computes the same scores from them.

import { EventEmitter } from "node:events";
import { randomBytes, randomInt } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent, type Event } from "nostr-tools/pure";
import * as nip19 from "nostr-tools/nip19";
import { bytesToHex, hexToBytes } from "nostr-tools/utils";
import {
  KIND_JOIN,
  KIND_SPIN,
  KIND_STATE,
  KIND_SUGGESTION,
  MAX_CONTESTANTS,
  MAX_ENTRIES_EACH,
  STATE_D,
  TAG,
  blanksOf,
  entriesFor,
  zapperTotals,
  fillCard,
  pointsByPlayer,
  KIND_POLL,
  pollOf,
  tallyPoll,
  creditZappers,
  poolSatsOf,
  parseVote,
  KIND_VOTE,
  MAX_ENTRIES,
  THUMB,
  HEART,
  score,
  standings,
  stateAddress,
  type Entry,
  type GameType,
  type Receipt,
  type Round,
  type ShowState,
} from "../shared/protocol.ts";
import { HAT_CARDS, POLL_CARDS, PROPS, SAY_CARDS, WORST_CARDS, deckFor } from "../shared/decks.ts";
import { checkZapAddress, parseReceipt, receiptSignerFor } from "../shared/receipts.ts";
import { NostrService, now } from "./nostr.ts";
import { BOT_LINES, BOT_NAMES, BOT_WORDS } from "./bots.ts";
import { isPublicAddress } from "./netguard.ts";

export class ShowError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

interface Persisted {
  state: ShowState;
  hidden: string[]; // entry ids
  ignored: string[]; // npubs whose entries/zaps don't count
  usedProps: number[];
  usedCards: number[]; // (old saves) replaced by usedTemplates
  usedTemplates?: string[]; // hat and World's Worst cards drawn recently
  demoSk: string; // demo mode: the pretend wallet key that signs fake receipts
  bots: { pk: string; sk: string; name: string }[];
  audience?: Record<string, string>; // device key → who it is (their npub once they log in), this show
  passwords?: Record<string, string>; // player pubkey → their winner password (private: host page only)
  prizeAddresses?: Record<string, string>; // player pubkey → where the champion wants the prize (private)
  badgeClaims?: Record<string, string>; // "eyepatch" | "belt" → the Nostr pubkey it was claimed for
  joinSeen?: Record<string, number>; // player pubkey → created_at of the newest join/leave handled
}

export interface ShowOptions {
  dataDir: string;
  publicUrl: string;
  publicRelayUrl: string; // this server's relay as outsiders reach it
  nostr: NostrService;
  demo: boolean;
}

type RoundSetup = Omit<Round, "anchorId" | "startedAt" | "winner">;

const LINEUP: RoundSetup[] = [
  { game: "poll", title: "Warm-up", blurb: "Just tap an answer. No points.", template: POLL_CARDS[0].template, fills: [], image: "", imageAlt: "", submitSeconds: 20, voteSeconds: 0 },
  { game: "hat", title: "The Captain's Hat", blurb: "Finish the line. A few words.", template: HAT_CARDS[0].template, fills: [], image: "", imageAlt: "", submitSeconds: 90, voteSeconds: 20 },
  { game: "say", title: "Things You Can Say…", blurb: "A few words. Wrong place, right phrase.", template: SAY_CARDS[0].template, fills: [], image: "", imageAlt: "", submitSeconds: 90, voteSeconds: 20 },
  { game: "worst", title: "World's Worst", blurb: "A few words. The worse, the better.", template: WORST_CARDS[0].template, fills: [], image: "", imageAlt: "", submitSeconds: 90, voteSeconds: 20 },
];

/** The prop wheel: no longer in the default lineup, but the host can still add one. */
const PROP_ROUND: RoundSetup = { game: "prop", title: "Wheel of Props", blurb: "Caption the cartoon.", template: "Caption this", fills: [], image: "", imageAlt: "", submitSeconds: 90, voteSeconds: 20 };

export class Show extends EventEmitter {
  private p: Persisted;
  private timer: NodeJS.Timeout | null = null;
  private saveTimer: NodeJS.Timeout | null = null;
  private botTimer: NodeJS.Timeout | null = null;
  private stopSpinSub: (() => void) | null = null;
  private stopEntrySub: (() => void) | null = null;
  private stopJoinSub: (() => void) | null = null;
  private entryAnchor = "";
  botsActive = false;

  constructor(private o: ShowOptions) {
    super();
    this.p = this.load();
  }

  get state() {
    return this.p.state;
  }
  get pubkey() {
    return this.o.nostr.pubkey;
  }
  get demoSigner() {
    return getPublicKey(hexToBytes(this.p.demoSk));
  }

  async start() {
    const s = this.state;
    s.playUrl = `${this.o.publicUrl}/play`;
    // Relays outsiders (and zap receipt senders) can reach: this server's relay if public, plus the public ones.
    s.relays = [this.o.publicRelayUrl, ...this.o.nostr.relays].filter(
      (r, i, a) => r && a.indexOf(r) === i && !/\/\/(localhost|127\.0\.0\.1)/.test(r),
    );
    s.demo = this.o.demo;
    s.demoReceiptSigner = this.o.demo ? this.demoSigner : "";
    if (["submit", "vote", "counting"].includes(s.phase)) this.schedule();
    const cur = s.rounds[s.round];
    if (s.phase === "submit" && cur?.anchorId) this.watchEntries(cur);
    this.stopSpinSub?.();
    this.stopSpinSub = this.o.nostr.subscribe({ kinds: [KIND_SPIN], "#a": [stateAddress(this.pubkey)], since: now() - 60 }, (ev) => this.onSpinRequest(ev));
    this.stopJoinSub?.();
    this.stopJoinSub = this.o.nostr.subscribe({ kinds: [KIND_JOIN], "#a": [stateAddress(this.pubkey)], since: now() - 6 * 3600 }, (ev) => void this.onJoin(ev));
    await this.publishState();
    await this.publishMuteList();
    await this.publishBeltDefinition();
  }

  stop() {
    for (const t of [this.timer, this.saveTimer, this.botTimer]) if (t) clearTimeout(t);
    this.stopSpinSub?.();
    this.stopJoinSub?.();
    this.saveNow();
  }

  // ───────────── persistence ─────────────

  private file() {
    return join(this.o.dataDir, "show.json");
  }

  private load(): Persisted {
    if (existsSync(this.file())) {
      try {
        const p = JSON.parse(readFileSync(this.file(), "utf8")) as Persisted;
        if (p.state?.v === 1) {
          p.state = { ...freshState(), ...p.state };
          // The sea shanty game was retired for World's Worst (2026-10-03).
          const worst = LINEUP.find((x) => x.game === "worst")!;
          // The prop wheel was retired for Things You Can Say… (2026-10-04): swap it if it hasn't run.
          const say = LINEUP.find((x) => x.game === "say")!;
          p.state.rounds = p.state.rounds.map((r) => (r.game === "prop" && !r.anchorId ? { ...structuredClone(say), anchorId: "", startedAt: 0, winner: null } : r));
          p.state.rounds = p.state.rounds.map((r) => ((r.game as string) === "shanty" ? { ...structuredClone(worst), anchorId: "", startedAt: 0, winner: null } : r));
          // Shows saved before the warm-up existed get one in front, if nothing has run yet.
          if (!p.state.rounds.some((r) => r.game === "poll") && p.state.rounds.every((r) => !r.anchorId)) {
            const warm = LINEUP.find((x) => x.game === "poll")!;
            p.state.rounds.unshift({ ...structuredClone(warm), anchorId: "", startedAt: 0, winner: null });
          }
          // A game that hasn't run yet and still holds a retired card gets a current one.
          for (const r of p.state.rounds) {
            const deck = r.game === "worst" ? WORST_CARDS : r.game === "say" ? SAY_CARDS : r.game === "hat" ? HAT_CARDS : r.game === "poll" ? POLL_CARDS : null;
            if (deck && !r.anchorId && !deck.some((c) => c.template === r.template)) {
              r.template = deck[0].template;
              r.fills = [];
              r.blurb = LINEUP.find((x) => x.game === r.game)!.blurb;
            }
          }
          return p;
        }
      } catch (e) {
        console.error("[show] state unreadable:", (e as Error).message);
      }
      renameSync(this.file(), `${this.file()}.old-${Date.now()}`);
    }
    return { state: freshState(), hidden: [], ignored: [], usedProps: [], usedCards: [], demoSk: bytesToHex(generateSecretKey()), bots: [] };
  }

  private changed() {
    this.state.updatedAt = Date.now();
    if (!this.saveTimer) this.saveTimer = setTimeout(() => this.saveNow(), 200);
    void this.publishState();
    this.emit("change");
  }

  private saveNow() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    writeFileSync(`${this.file()}.tmp`, JSON.stringify(this.p));
    renameSync(`${this.file()}.tmp`, this.file());
  }

  private lastStateSecond = 0;
  private publishState() {
    // Replaceable events are ordered by created_at (seconds), so never reuse a second.
    const t = Math.max(now(), this.lastStateSecond + 1);
    this.lastStateSecond = t;
    return this.o.nostr.publish(
      this.o.nostr.sign({
        kind: KIND_STATE,
        created_at: t,
        tags: [["d", STATE_D], ["t", TAG], ["alt", `${this.state.name}: live game state`]],
        content: JSON.stringify(this.state),
      }),
    );
  }

  // ───────────── host: lineup and settings ─────────────

  setShow(patch: { name?: string; tagline?: string; minZap?: number; zapAmounts?: number[]; beltName?: string; prize?: string; poolAddress?: string }) {
    const s = this.state;
    if (patch.name !== undefined) s.name = String(patch.name).trim().slice(0, 60) || s.name;
    if (patch.tagline !== undefined) s.tagline = String(patch.tagline).trim().slice(0, 80);
    if (patch.beltName !== undefined) s.beltName = String(patch.beltName).trim().slice(0, 80) || s.beltName;
    if (patch.prize !== undefined) s.prize = String(patch.prize).trim().slice(0, 80);
    if (patch.poolAddress !== undefined) {
      const a = String(patch.poolAddress).trim().slice(0, 200);
      if (a && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a)) throw new ShowError("That doesn't look like a Lightning address");
      s.poolAddress = a;
    }
    if (patch.minZap !== undefined) s.minZap = int(patch.minZap, 1, 100_000);
    if (patch.zapAmounts !== undefined) {
      const a = (Array.isArray(patch.zapAmounts) ? patch.zapAmounts : []).slice(0, 6).map((x) => int(x, 1, 1000));
      if (a.length) s.zapAmounts = a;
    }
    this.changed();
  }

  setRound(i: number, patch: Partial<Pick<Round, "title" | "blurb" | "template" | "submitSeconds" | "voteSeconds" | "game">>) {
    const r = this.round(i);
    if (this.live(i)) throw new ShowError("That game is running");
    if (patch.game !== undefined) {
      if (!["hat", "prop", "worst", "say", "poll"].includes(patch.game)) throw new ShowError("Unknown game");
      Object.assign(r, structuredClone(LINEUP.find((x) => x.game === patch.game)!), { title: r.title });
    }
    if (patch.title !== undefined) r.title = String(patch.title).trim().slice(0, 40) || r.title;
    if (patch.blurb !== undefined) r.blurb = String(patch.blurb).trim().slice(0, 140);
    if (patch.template !== undefined) {
      const t = String(patch.template).trim().slice(0, 160);
      if (r.game !== "prop" && blanksOf(t).length === 0) throw new ShowError('Cards need at least one blank in braces, like "{a business}"');
      if (blanksOf(t).length > 3) throw new ShowError("Three blanks at most");
      r.template = t;
      r.fills = [];
    }
    if (patch.submitSeconds !== undefined) r.submitSeconds = int(patch.submitSeconds, 10, 600);
    if (patch.voteSeconds !== undefined) r.voteSeconds = int(patch.voteSeconds, 5, 600);
    this.changed();
  }

  /** Draws a random hat card the show hasn't used recently. */
  drawCard(i: number) {
    const r = this.round(i);
    if (r.game === "prop") throw new ShowError("Prop games use the wheel, not cards");
    if (this.live(i)) throw new ShowError("That game is running");
    const deck = deckFor(r.game);
    const used = (this.p.usedTemplates ??= []);
    let pool = deck.filter((t) => !used.includes(t) && t !== r.template);
    if (!pool.length) {
      this.p.usedTemplates = used.filter((t) => !deck.includes(t)); // this deck starts over
      pool = deck.filter((t) => t !== r.template);
    }
    const t = pool[randomInt(pool.length)];
    this.p.usedTemplates!.push(t);
    r.template = t;
    r.fills = [];
    this.changed();
  }

  addRound(game: GameType) {
    if (this.state.rounds.length >= 8) throw new ShowError("That's plenty of games");
    const base = LINEUP.find((x) => x.game === game) ?? (game === "prop" ? PROP_ROUND : undefined);
    if (!base) throw new ShowError("Unknown game");
    this.state.rounds.push({ ...structuredClone(base), anchorId: "", startedAt: 0, winner: null });
    this.changed();
  }

  removeRound(i: number) {
    const s = this.state;
    this.round(i);
    if (s.rounds.length <= 1) throw new ShowError("Keep at least one game");
    if (i <= s.round) throw new ShowError("That game already started");
    s.rounds.splice(i, 1);
    this.changed();
  }

  // ───────────── host: suggestions, spin, start ─────────────

  /** Puts the card on screen: players suggest up to three words for each blank. */
  openSuggestions(i: number) {
    const s = this.state;
    const r = this.round(i);
    this.requireIdle();
    if (r.game === "prop") throw new ShowError("Prop games use the wheel, not suggestions");
    s.round = i;
    s.phase = "suggest";
    s.suggestSince = Date.now();
    r.fills = [];
    s.deadline = 0;
    s.spin = null;
    this.changed();
  }

  pickFill(i: number, blank: number, word: string) {
    const r = this.round(i);
    if (this.live(i)) throw new ShowError("That game is running");
    const n = blanksOf(r.template).length;
    if (!(blank >= 0 && blank < n)) throw new ShowError("No such blank");
    r.fills = Array.from({ length: n }, (_, k) => (k === blank ? String(word).trim().slice(0, 40) : (r.fills[k] ?? "")));
    this.changed();
  }

  /** Puts the prop wheel on screen. If `by` is set, that player spins from their own screen. */
  openSpin(i: number, by: string | null) {
    const s = this.state;
    const r = this.round(i);
    this.requireIdle();
    s.round = i;
    s.phase = "spin";
    r.image = "";
    r.imageAlt = "";
    r.imageAngle = "";
    s.deadline = 0;
    s.spin = { by: by && /^[0-9a-f]{64}$/.test(by) ? by : null, target: -1, at: 0 };
    this.changed();
  }

  /** Spins: lands on a prop the show hasn't used yet. The board animates to it. */
  spin() {
    const s = this.state;
    if (s.phase !== "spin" || !s.spin) throw new ShowError("Put the wheel on screen first");
    if (s.spin.target >= 0) throw new ShowError("Already spun");
    const cur = this.round(s.round);
    if (cur.game !== "prop") {
      // Card games: the reel lands on a card this show hasn't used yet.
      const deck = deckFor(cur.game);
      const used = (this.p.usedTemplates ??= []);
      let choices = deck.map((_, k) => k).filter((k) => !used.includes(deck[k]));
      if (!choices.length) {
        this.p.usedTemplates = used.filter((t) => !deck.includes(t));
        choices = deck.map((_, k) => k);
      }
      const k = choices[randomInt(choices.length)];
      this.p.usedTemplates!.push(deck[k]);
      cur.template = deck[k];
      cur.fills = [];
      s.spin = { ...s.spin, target: k, at: Date.now() };
      this.changed();
      return;
    }
    let pool = PROPS.map((_, k) => k).filter((k) => !this.p.usedProps.includes(k));
    if (!pool.length) {
      this.p.usedProps = [];
      pool = PROPS.map((_, k) => k);
    }
    const k = pool[randomInt(pool.length)];
    this.p.usedProps.push(k);
    const r = this.round(s.round);
    r.image = `${this.o.publicUrl}/props/${PROPS[k].file}`;
    r.imageAlt = PROPS[k].alt;
    r.imageAngle = PROPS[k].angle;
    s.spin = { ...s.spin, target: k, at: Date.now() };
    this.changed();
  }

  private onSpinRequest(ev: Event) {
    const s = this.state;
    if (!verifyEvent(ev) || s.phase !== "spin" || !s.spin?.by || s.spin.target >= 0 || ev.pubkey !== s.spin.by) return;
    try {
      this.spin();
    } catch {
      /* raced with the host button */
    }
  }

  startRound(i: number) {
    const s = this.state;
    const r = this.round(i);
    if (!["lobby", "results", "suggest", "spin"].includes(s.phase)) throw new ShowError("Finish the current game first");
    if ((s.phase === "suggest" || s.phase === "spin") && s.round !== i) throw new ShowError("Another game is being set up");
    if (r.game === "prop" && !r.image) throw new ShowError("Spin the wheel first");
    if (r.game !== "prop" && blanksOf(r.template).some((_, k) => !r.fills[k])) throw new ShowError("Pick a word for every blank first");
    s.round = i;
    s.phase = "submit";
    r.startedAt = Date.now();
    r.winner = null;
    r.addedSeconds = 0;
    s.deadline = r.startedAt + r.submitSeconds * 1000;
    const anchor = this.o.nostr.sign({ kind: 1, created_at: now(), tags: [["t", TAG], ["a", stateAddress(this.pubkey)]], content: this.anchorText(r, i) });
    r.anchorId = anchor.id;
    r.accepted = [];
    this.watchEntries(r);
    void this.o.nostr.publish(anchor);
    this.schedule();
    this.changed();
  }

  private anchorText(r: Round, i: number) {
    const s = this.state;
    const what = r.game === "prop" ? `Caption this cartoon:\n${r.image}` : fillCard(r.template, r.fills);
    return `🎤 ${s.name}, game ${i + 1}: ${r.title}\n\n${what}\n\nPlay along at ${s.playUrl}: write a short answer, then vote ❤️ or 👍 for your favorites. Most points wins. #${TAG}`;
  }

  /** Takes the first four valid entries in the order they arrive, and publishes the list. */
  private watchEntries(r: Round) {
    if (this.entryAnchor === r.anchorId) return;
    this.stopEntrySub?.();
    this.entryAnchor = r.anchorId;
    this.stopEntrySub = this.o.nostr.subscribe({ kinds: [1], "#e": [r.anchorId] }, (ev) => {
      const s = this.state;
      const cur = s.rounds[s.round];
      if (cur !== r || s.phase !== "submit" || !r.accepted || r.accepted.includes(ev.id)) return;
      if (r.accepted.length >= MAX_ENTRIES) return; // everyone plays, but a flood can't swamp the board
      // Same rules every page applies, checked on this one event.
      const ok = entriesFor({ ...r, accepted: undefined }, [ev], new Set(this.p.hidden), new Set(this.p.ignored)).length === 1;
      if (!ok || r.accepted.filter((id) => this.acceptedAuthors.get(id) === ev.pubkey).length >= MAX_ENTRIES_EACH) return;
      r.accepted.push(ev.id);
      this.acceptedAuthors.set(ev.id, ev.pubkey);
      this.changed();
    });
  }
  private acceptedAuthors = new Map<string, string>();

  skip() {
    const s = this.state;
    if (!["submit", "vote", "counting"].includes(s.phase)) throw new ShowError("No clock running");
    s.deadline = Date.now();
    this.schedule();
  }

  addTime(seconds: number) {
    const s = this.state;
    if (s.phase !== "submit" && s.phase !== "vote") throw new ShowError("No clock running");
    const add = Math.max(5, Math.min(120, seconds));
    s.deadline += add * 1000;
    // Entries are judged against the round's own window, so it must grow too. (Added voting
    // time needs nothing more: the real close time is recorded when voting ends.)
    const r = s.rounds[s.round];
    if (s.phase === "submit") r.addedSeconds = (r.addedSeconds ?? 0) + add;
    this.schedule();
    this.changed();
  }

  private requireIdle() {
    if (!["lobby", "results", "suggest", "spin"].includes(this.state.phase)) throw new ShowError("Finish the current game first");
  }

  private live(i: number) {
    const s = this.state;
    return s.round === i && ["submit", "vote", "counting"].includes(s.phase);
  }

  private round(i: number): Round {
    const r = this.state.rounds[i];
    if (!r) throw new ShowError("No such game", 404);
    return r;
  }

  // ───────────── the clock ─────────────

  private schedule() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.advance(), Math.max(0, this.state.deadline - Date.now()));
  }

  private async advance() {
    const s = this.state;
    const r = s.rounds[s.round];
    if (r?.game === "poll" && s.phase === "submit") {
      // The warm-up: no voting stage, no points. Count the answers and show them.
      try {
        const answers = await this.o.nostr.query({ kinds: [KIND_POLL], "#e": [r.anchorId] });
        r.pollCounts = tallyPoll(answers.filter((ev) => verifyEvent(ev)), s.round, pollOf(r.template).options.length);
      } catch (e) {
        console.error("[show] couldn't count the poll:", (e as Error).message);
      }
      if (s.phase !== "submit") return;
      s.phase = "results";
      s.deadline = 0;
      this.changed();
      return;
    }
    if (s.phase === "submit") {
      s.phase = "vote";
      s.deadline = Date.now() + r.voteSeconds * 1000;
      this.schedule();
    } else if (s.phase === "vote") {
      s.phase = "counting";
      s.votingClosedAt = Date.now();
      s.deadline = Date.now() + 6000; // give the last zap receipts time to reach the relays
      this.schedule();
    } else if (s.phase === "counting") {
      // Never let a slow relay or a bad event stall the show: give scoring 15 seconds.
      let result: Awaited<ReturnType<Show["scoreRound"]>> = { scored: [], zappers: new Map(), pool: 0 };
      try {
        result = await Promise.race([
          this.scoreRound(s.round),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error("scoring timed out")), 15_000)),
        ]);
      } catch (e) {
        console.error("[show] couldn't score the game:", (e as Error).message);
      }
      if (s.phase !== "counting") return; // the host moved on meanwhile
      const top = result.scored[0];
      for (const [pk, sats] of result.zappers) s.zapperTotals[pk] = (s.zapperTotals[pk] ?? 0) + sats;
      r.winner = top && top.points > 0 ? { entryId: top.id, pubkey: top.pubkey, points: top.points, sats: top.sats, text: top.text } : null;
      r.scores = pointsByPlayer(result.scored);
      s.poolSats = (s.poolSats ?? 0) + (result.pool ?? 0);
      s.phase = "results";
      s.deadline = 0;
      void this.publishResult(s.round);
    }
    this.changed();
  }

  /** Reads a game's entries and zap receipts from the relays and scores them. */
  async scoreRound(i: number) {
    const s = this.state;
    const r = this.round(i);
    const none = { scored: [], zappers: new Map<string, number>(), pool: 0 };
    if (!r.anchorId) return none;
    const hidden = new Set(this.p.hidden);
    const ignored = new Set(this.p.ignored);
    const replies = await this.o.nostr.query({ kinds: [1], "#e": [r.anchorId] });
    const entries = entriesFor(r, replies, hidden, ignored);
    if (!entries.length) return none;
    const receiptEvents = await this.o.nostr.query({ kinds: [9735], "#e": entries.map((e) => e.id) });
    const receipts = creditZappers(receiptEvents.map((ev) => parseReceipt(ev, this.o.demo ? this.demoSigner : undefined)).filter((x): x is Receipt => !!x), s.cast);
    const signers = await this.signersFor(entries);
    const closeAt = s.round === i && s.votingClosedAt ? s.votingClosedAt : r.startedAt + (r.submitSeconds + (r.addedSeconds ?? 0) + r.voteSeconds) * 1000;
    const pool = await this.poolKeys();
    const opts = { ignored, signerOf: (e: Entry) => signers.get(e.id) ?? [], closeAt, pool };
    const votes = (await this.o.nostr.query({ kinds: [KIND_VOTE], "#e": entries.map((e) => e.id) })).map((ev) => (verifyEvent(ev) ? parseVote(ev, i) : null)).filter((v) => !!v);
    return { scored: score(r, entries, receipts, opts, votes), zappers: zapperTotals(r, entries, receipts, opts), pool: poolSatsOf(r, entries, receipts, opts) };
  }

  /** The prize pool: zaps go to the show's pubkey through the host's Lightning address. */
  private async poolKeys() {
    const addr = this.state.poolAddress;
    if (this.o.demo) return { pubkey: this.pubkey, signers: [this.demoSigner] };
    if (!addr || !(await isPublicAddress(addr))) return undefined;
    const signer = await receiptSignerFor(addr);
    return signer ? { pubkey: this.pubkey, signers: [signer] } : undefined;
  }

  private async signersFor(entries: Entry[]) {
    const out = new Map<string, string[]>();
    await Promise.all(
      entries.map(async (e) => {
        if (this.o.demo) return void out.set(e.id, [this.demoSigner]);
        const addrs = [...new Set([e.lud16, (await this.o.nostr.fetchProfile(e.pubkey))?.lud16].filter(Boolean))] as string[];
        const safe = (await Promise.all(addrs.map(async (a) => ((await isPublicAddress(a)) ? a : null)))).filter(Boolean) as string[];
        const keys = (await Promise.all(safe.map((a) => receiptSignerFor(a)))).filter(Boolean) as string[];
        out.set(e.id, keys);
      }),
    );
    return out;
  }

  // ───────────── the cast ─────────────

  /** A player takes a seat: first come, first in, while seats are open. Their address must take zaps. */
  private async onJoin(ev: Event) {
    const s = this.state;
    if (!verifyEvent(ev) || s.phase === "final" || this.p.ignored.includes(ev.pubkey)) return;
    if (ev.tags.find((t) => t[0] === "show")?.[1] !== s.showId) return; // a join from an earlier show
    let data: { name?: unknown; lud16?: unknown; role?: unknown };
    try {
      data = JSON.parse(ev.content);
    } catch {
      return;
    }
    // Signed by the player's device key, "p" names who they are. Everyone plays: this just
    // records their name (so nobody shows as an npub) and optional Lightning address.
    const who = ev.tags.find((t) => t[0] === "p" && /^[0-9a-f]{64}$/.test(t[1]))?.[1] ?? ev.pubkey;
    if (this.p.ignored.includes(who)) return;
    // Relays (and a restart's replay) don't deliver in order: only the newest join/leave counts.
    const seen = (this.p.joinSeen ??= {});
    if ((seen[who] ?? 0) > ev.created_at) return;
    seen[who] = ev.created_at;
    const listed = s.cast.find((c) => c.pubkey === who);
    if (listed && (listed.device ?? listed.pubkey) !== ev.pubkey) return; // only the device that joined can rename
    if (data.role === "leave") {
      if (listed) s.cast = s.cast.filter((c) => c !== listed);
      this.countAudience();
      return;
    }
    if (data.role !== "player") return;
    const name = String(data.name ?? "").replace(/\s+/g, " ").trim().slice(0, 30);
    const lud16 = String(data.lud16 ?? "").trim().slice(0, 200);
    const av = Number((data as { avatar?: unknown }).avatar);
    // Each drawing belongs to one player (first come); the plain ship is for everyone.
    const takenByOther = s.cast.some((c) => c.pubkey !== who && c.avatar === av);
    const avatar = Number.isInteger(av) && ((av >= 1 && av <= 15 && !takenByOther) || av === 16) ? av : undefined;
    if (!name) return;
    if (listed) {
      if (listed.name === name && listed.lud16 === lud16 && listed.avatar === avatar) return;
      listed.name = name;
      listed.lud16 = lud16;
      listed.avatar = avatar;
    } else {
      if (s.cast.length >= 500) return;
      s.cast.push({ pubkey: who, device: ev.pubkey, name, lud16, joinedAt: Date.now(), ...(avatar ? { avatar } : {}) });
    }
    this.countAudience();
  }
  private joining = new Set<string>();

  /** Players tonight: everyone who typed a name. */
  private countAudience() {
    this.state.audienceCount = this.state.cast.length;
    this.changed();
  }

  /** Host: all sound on the board off (or back on). */
  setMuted(muted: boolean) {
    this.state.muted = muted;
    this.changed();
  }

  /** Host: frees a seat (someone left, or shouldn't be there). */
  removeFromCast(pubkey: string) {
    const s = this.state;
    const before = s.cast.length;
    s.cast = s.cast.filter((c) => c.pubkey !== pubkey);
    if (s.cast.length === before) throw new ShowError("Not in the cast");
    this.countAudience();
  }

  // ───────────── moderation ─────────────

  async hide(entryId: string, hidden: boolean) {
    this.p.hidden = toggle(this.p.hidden, entryId, hidden);
    // A hidden entry gives up its spot, so the next player in line can take it.
    const r = this.state.rounds[this.state.round];
    if (hidden && r?.accepted?.includes(entryId)) {
      r.accepted = r.accepted.filter((id) => id !== entryId);
      this.changed();
    }
    await this.publishMuteList();
    this.saveNow();
    this.emit("change");
  }

  async ignore(pubkey: string, ignored: boolean) {
    this.p.ignored = toggle(this.p.ignored, pubkey, ignored);
    const r = this.state.rounds[this.state.round];
    if (ignored && r?.accepted) {
      const before = r.accepted.length;
      r.accepted = r.accepted.filter((id) => this.acceptedAuthors.get(id) !== pubkey);
      if (r.accepted.length !== before) this.changed();
    }
    await this.publishMuteList();
    this.saveNow();
    this.emit("change");
  }

  /**
   * A player's winner password arrives privately (never in the public show state), signed by
   * the device that joined, so nobody can set someone else's. Only the host page sees them.
   */
  setPassword(ev: Event, field: "passwords" | "prizeAddresses" = "passwords") {
    if (!ev || ev.kind !== 27235 || !verifyEvent(ev)) throw new ShowError("Bad request");
    const who = ev.tags.find((t) => t[0] === "p" && /^[0-9a-f]{64}$/.test(t[1]))?.[1] ?? ev.pubkey;
    const listed = this.state.cast.find((c) => c.pubkey === who);
    if (!listed) throw new ShowError("Join first", 409);
    if ((listed.device ?? listed.pubkey) !== ev.pubkey) throw new ShowError("Not your player", 403);
    let pw = String(ev.content).trim().slice(0, field === "passwords" ? 40 : 300);
    if (!pw) throw new ShowError("Empty");
    if (field === "prizeAddresses") {
      // How the champion wants the prize: a Lightning address, a note for the host, or a donation.
      const choice = ev.tags.find((t) => t[0] === "how")?.[1] ?? "address";
      if (choice === "donate") pw = "🎁 Donate it to HiveTalk";
      else if (choice === "note") pw = `📝 ${pw}`;
      else if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(pw)) pw = `⚡ ${pw}`;
      else throw new ShowError("That doesn't look like a Lightning address");
    }
    (this.p[field] ??= {})[who] = pw;
    this.saveNow();
    this.emit("change");
  }

  /**
   * A title winner who played without Nostr logs in afterwards and claims the badge for their
   * Nostr profile. The claim is signed by the phone that won ("p" = where the badge goes).
   */
  claimBadge(ev: Event) {
    const s = this.state;
    if (!ev || ev.kind !== 27235 || !verifyEvent(ev)) throw new ShowError("Bad request");
    if (s.phase !== "final") throw new ShowError("The show isn't over yet");
    const to = ev.tags.find((t) => t[0] === "p" && /^[0-9a-f]{64}$/.test(t[1]))?.[1];
    const title = ev.tags.find((t) => t[0] === "badge")?.[1];
    if (!to || (title !== "eyepatch" && title !== "belt")) throw new ShowError("Bad request");
    const holder = title === "eyepatch" ? s.patron?.pubkey : s.champion?.pubkey;
    const winner = s.cast.find((c) => c.pubkey === holder);
    if (!holder || !winner || (winner.device ?? winner.pubkey) !== ev.pubkey) throw new ShowError("That title isn't yours", 403);
    const done = (this.p.badgeClaims ??= {});
    if (done[title]) throw new ShowError("Already claimed", 409);
    done[title] = to;
    this.saveNow();
    return title === "eyepatch"
      ? this.awardBadge("whosezap-eyepatch", to, `${s.patchName}: biggest zapper of ${s.name}`)
      : this.awardBadge("whosezap-belt", to, `${s.beltName}: champion of ${s.name}`);
  }

  get passwords() {
    return this.p.passwords ?? {};
  }

  get prizeAddresses() {
    return this.p.prizeAddresses ?? {};
  }

  get moderation() {
    return { hidden: this.p.hidden, ignored: this.p.ignored };
  }

  /** NIP-51 mute list: every page hides these entries and ignores these npubs. */
  private publishMuteList() {
    return this.o.nostr.publish(
      this.o.nostr.sign({ kind: 10000, created_at: now(), tags: [...this.p.hidden.map((id) => ["e", id]), ...this.p.ignored.map((pk) => ["p", pk])], content: "" }),
    );
  }

  // ───────────── end of show ─────────────

  finishShow() {
    const s = this.state;
    if (s.phase !== "results" && s.phase !== "lobby") throw new ShowError("Finish the current game first");
    // The scoreboard is cumulative: most points over all the games takes the belt (ties: most game wins).
    const best = standings(s)[0];
    s.phase = "final";
    s.deadline = 0;
    if (best && best.points > 0) {
      s.champion = { pubkey: best.pubkey, points: best.points, wins: best.wins };
      s.belt = { pubkey: best.pubkey, wonAt: Date.now() };
      if (!this.p.bots.some((b) => b.pk === best.pubkey)) void this.awardBadge("whosezap-belt", best.pubkey, `${s.beltName}: champion of ${s.name}`);
    }
    const patron = Object.entries(s.zapperTotals).sort((a, b) => b[1] - a[1])[0];
    if (patron) {
      s.patron = { pubkey: patron[0], sats: patron[1] };
      if (!this.p.bots.some((b) => b.pk === patron[0])) void this.awardBadge("whosezap-eyepatch", patron[0], `${s.patchName}: biggest zapper of ${s.name}`);
    }
    this.setBots(false);
    this.changed();
  }

  newShow() {
    const s = this.state;
    if (["submit", "vote", "counting"].includes(s.phase)) throw new ShowError("A game is running");
    appendFileSync(join(this.o.dataDir, "history.jsonl"), JSON.stringify({ endedAt: Date.now(), state: s }) + "\n");
    const next = freshState();
    Object.assign(next, { name: s.name, tagline: s.tagline, minZap: s.minZap, zapAmounts: s.zapAmounts, beltName: s.beltName, prize: s.prize, muted: s.muted, poolAddress: s.poolAddress, belt: s.belt, playUrl: s.playUrl, relays: s.relays, demo: s.demo, demoReceiptSigner: s.demoReceiptSigner });
    next.rounds = s.rounds.map((r) => ({ ...r, fills: [], image: "", imageAlt: "", imageAngle: "", anchorId: "", startedAt: 0, winner: null, accepted: undefined, scores: undefined, addedSeconds: 0, pollCounts: undefined }));
    if (!next.rounds.some((r) => r.game === "poll")) {
      const warm = LINEUP.find((x) => x.game === "poll")!;
      next.rounds.unshift({ ...structuredClone(warm), anchorId: "", startedAt: 0, winner: null });
    }
    this.p.state = next;
    this.p.hidden = [];
    this.p.audience = {};
    this.p.passwords = {};
    this.p.prizeAddresses = {};
    this.p.badgeClaims = {};
    this.p.joinSeen = {};
    this.setBots(false);
    void this.publishMuteList();
    this.changed();
  }

  private async publishResult(i: number) {
    const r = this.round(i);
    const w = r.winner;
    const content = w
      ? `🏆 Game ${i + 1} (${r.title}) goes to nostr:${nip19.npubEncode(w.pubkey)} with ${w.points} points!\nnostr:${nip19.noteEncode(w.entryId)}`
      : `Game ${i + 1} (${r.title}) is over. No votes this time!`;
    await this.o.nostr.publish(
      this.o.nostr.sign({ kind: 1, created_at: now(), tags: [["e", r.anchorId, "", "root"], ["t", TAG], ...(w ? [["p", w.pubkey], ["q", w.entryId]] : [])], content }),
    );
  }

  /** NIP-58 badge definitions for the two titles. */
  private async publishBeltDefinition() {
    const defs: [string, string, string, string][] = [
      ["whosezap-belt", this.state.beltName, `Champion of ${this.state.name}: most sats over the whole show.`, "belt.png"],
      ["whosezap-eyepatch", this.state.patchName, `Biggest zapper of the night at ${this.state.name}.`, "eyepatch.png"],
    ];
    for (const [d, name, description, img] of defs) {
      const tags = [["d", d], ["name", name], ["description", description]];
      if (this.o.publicUrl.startsWith("https://")) tags.push(["image", `${this.o.publicUrl}/badges/${img}`, "512x512"], ["thumb", `${this.o.publicUrl}/badges/${img}`, "512x512"]);
      await this.o.nostr.publish(this.o.nostr.sign({ kind: 30009, created_at: now(), tags, content: "" }));
    }
  }

  private async awardBadge(d: string, pubkey: string, content: string) {
    await this.o.nostr.publish(this.o.nostr.sign({ kind: 8, created_at: now(), tags: [["a", `30009:${this.pubkey}:${d}`], ["p", pubkey]], content }));
  }

  // ───────────── demo: pretend zaps and bots ─────────────

  /** Demo mode: turns a signed zap request into a pretend receipt, the way a wallet would. */
  demoZap(zapRequest: Event) {
    if (!this.o.demo) throw new ShowError("Demo zaps only work in demo mode", 403);
    if (!zapRequest || zapRequest.kind !== 9734 || !verifyEvent(zapRequest)) throw new ShowError("Bad zap request");
    const tag = (k: string) => zapRequest.tags.find((t) => t[0] === k)?.[1];
    const recipient = tag("p");
    const entryId = tag("e");
    const msat = parseInt(tag("amount") ?? "0", 10);
    if (!recipient || !entryId || !(msat >= 1000)) throw new ShowError("Zap request needs p, e and amount");
    if (recipient === zapRequest.pubkey) throw new ShowError("You can't zap your own entry");
    const receipt = finalizeEvent(
      {
        kind: 9735,
        created_at: now(),
        tags: [["p", recipient], ["e", entryId], ["P", zapRequest.pubkey], ["bolt11", `demo:${msat}`], ["description", JSON.stringify(zapRequest)]],
        content: "",
      },
      hexToBytes(this.p.demoSk),
    );
    void this.o.nostr.publish(receipt);
    return receipt;
  }

  addBots(n: number) {
    if (!this.o.demo) throw new ShowError("Bots are for demo mode", 403);
    for (let i = 0; i < Math.min(n, 12); i++) {
      const sk = generateSecretKey();
      const pk = getPublicKey(sk);
      const name = BOT_NAMES[this.p.bots.length % BOT_NAMES.length];
      this.p.bots.push({ pk, sk: bytesToHex(sk), name });
      void this.o.nostr.publish(finalizeEvent({ kind: 0, created_at: now(), tags: [], content: JSON.stringify({ name: `🤖 ${name}` }) }, sk));
    }
    this.saveNow();
    this.emit("change");
  }

  setBots(on: boolean) {
    if (on && !this.o.demo) throw new ShowError("Bots are for demo mode", 403);
    this.botsActive = on;
    if (this.botTimer) clearInterval(this.botTimer);
    this.botTimer = on ? setInterval(() => void this.botTick(), 1300) : null;
    this.emit("change");
  }

  get botCount() {
    return this.p.bots.length;
  }

  private async botTick() {
    const s = this.state;
    const r = s.rounds[s.round];
    if (!r) return;
    let entries: Entry[] | null = null;
    for (const [k, b] of this.p.bots.entries()) {
      if (Math.random() > 0.15) continue;
      const sk = hexToBytes(b.sk);
      const writer = k % 2 === 0; // half the bots write, all of them vote
      if (!s.cast.some((c) => c.pubkey === b.pk)) {
        void this.o.nostr.publish(
          finalizeEvent({ kind: KIND_JOIN, created_at: now(), tags: [["a", stateAddress(this.pubkey)], ["show", s.showId], ["t", TAG]], content: JSON.stringify({ role: "player", name: `🤖 ${b.name}`, avatar: 1 + (parseInt(b.pk.slice(0, 4), 16) % 15) }) }, sk),
        );
      }
      if (r.game === "poll" && s.phase === "submit") {
        const n = pollOf(r.template).options.length;
        void this.o.nostr.publish(finalizeEvent({ kind: KIND_POLL, created_at: now(), tags: [["e", r.anchorId], ["t", TAG]], content: JSON.stringify({ round: s.round, choice: randomInt(Math.max(1, n)) }) }, sk));
        continue;
      }
      if (s.phase === "suggest") {
        const blanks = blanksOf(r.template).map(() => [BOT_WORDS[randomInt(BOT_WORDS.length)]]);
        void this.o.nostr.publish(
          finalizeEvent({ kind: KIND_SUGGESTION, created_at: now(), tags: [["a", stateAddress(this.pubkey)], ["t", TAG]], content: JSON.stringify({ round: s.round, blanks }) }, sk),
        );
      } else if (s.phase === "submit" && writer) {
        const lines = BOT_LINES[r.game];
        void this.o.nostr.publish(
          finalizeEvent({ kind: 1, created_at: now(), tags: [["e", r.anchorId, "", "root"], ["p", this.pubkey], ["t", TAG]], content: lines[randomInt(lines.length)] }, sk),
        );
      }
      if (s.phase === "submit" || s.phase === "vote") {
        entries ??= entriesFor(r, await this.o.nostr.query({ kinds: [1], "#e": [r.anchorId] }), new Set(this.p.hidden), new Set());
        const options = entries.filter((e) => e.pubkey !== b.pk);
        if (!options.length) continue;
        const pick = options[randomInt(options.length)];
        if (s.phase === "vote") {
          const points = Math.random() < 0.3 ? HEART : THUMB;
          void this.o.nostr.publish(
            finalizeEvent({ kind: KIND_VOTE, created_at: now(), tags: [["a", stateAddress(this.pubkey)], ["e", pick.id], ["p", b.pk], ["t", TAG]], content: JSON.stringify({ round: s.round, points }) }, sk),
          );
        } else if (Math.random() < 0.3) {
          const zr = finalizeEvent(
            { kind: 9734, created_at: now(), tags: [["p", pick.pubkey], ["e", pick.id], ["amount", String([21, 50, 100][randomInt(3)] * 1000)], ["relays", ...s.relays]], content: "" },
            sk,
          );
          this.demoZap(zr);
        }
      }

    }
  }
}

function freshState(): ShowState {
  return {
    v: 1,
    showId: randomBytes(5).toString("hex"),
    name: "Whose Zap Is It Anyway?",
    tagline: "Live from the Bitcoin Ship Show comedy deck",
    phase: "lobby",
    round: -1,
    deadline: 0,
    votingClosedAt: 0,
    rounds: LINEUP.map((r) => ({ ...structuredClone(r), anchorId: "", startedAt: 0, winner: null })),
    cast: [],
    audienceCount: 0,
    poolAddress: "1b6806ff03f5ecf7@coinos.io",
    poolSats: 0,
    muted: false,
    minZap: 21,
    zapAmounts: [21, 100, 500, 1000], // capped at MAX_ZAP
    beltName: "Bitcoin Ship Show Hardcore Championship Belt",
    prize: "5,000 sats",
    patchName: "Dread Pirate Roberts Eye Patch",
    zapperTotals: {},
    patron: null,
    spin: null,
    champion: null,
    belt: null,
    playUrl: "",
    relays: [],
    demo: false,
    demoReceiptSigner: "",
    updatedAt: Date.now(),
  };
}

function toggle(list: string[], item: string, on: boolean) {
  const s = new Set(list);
  if (on) s.add(item);
  else s.delete(item);
  return [...s];
}

function int(v: unknown, lo: number, hi: number) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n < lo || n > hi) throw new ShowError(`${v} must be between ${lo} and ${hi}`);
  return n;
}
