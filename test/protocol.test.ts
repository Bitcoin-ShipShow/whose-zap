import { test } from "node:test";
import assert from "node:assert/strict";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { aiBrief, blanksOf, entriesFor, fillCard, pirateName, pointsByPlayer, score, standings, tallyVotes, parseVote, KIND_VOTE, tallySuggestions, zapperTotals, KIND_SUGGESTION, type Round, type Receipt, type ShowState } from "../src/shared/protocol.ts";

const now = () => Math.floor(Date.now() / 1000);
const round = (over: Partial<Round> = {}): Round => ({
  game: "hat", title: "Hat", blurb: "", template: "Bad names for a {a business} that only takes bitcoin", fills: ["dentist"], image: "", imageAlt: "",
  anchorId: "a".repeat(64), startedAt: Date.now() - 10_000, submitSeconds: 75, voteSeconds: 45, winner: null, ...over,
});
const key = () => { const sk = generateSecretKey(); return { sk, pk: getPublicKey(sk) }; };
const reply = (sk: Uint8Array, text: string, anchor = "a".repeat(64), at = now()) => finalizeEvent({ kind: 1, created_at: at, tags: [["e", anchor, "", "root"]], content: text }, sk);

test("cards: blanks, fills and the plain one-line AI prompt", () => {
  assert.deepEqual(blanksOf("Worst thing to say to {a person} while {a situation}"), ["a person", "a situation"]);
  assert.equal(fillCard("Worst thing to say to {a person} while {a situation}", ["your pilot"]), "Worst thing to say to your pilot while ___ (a situation)");
  const b = aiBrief(round());
  assert.equal(b, 'Give me 2 funny, short answers (a few words each) to this comedy prompt: "Bad names for a dentist that only takes bitcoin"');
});

test("suggestions: one word per person (their latest), counted case-insensitively", () => {
  const [a, b, c, d] = [key(), key(), key(), key()];
  const sug = (k: { sk: Uint8Array }, blanks: string[][], at = now()) => finalizeEvent({ kind: KIND_SUGGESTION, created_at: at, tags: [], content: JSON.stringify({ round: 0, blanks }) }, k.sk);
  const events = [
    sug(a, [["car wash"]], now() - 10),
    sug(a, [["Dentist", "extra ignored"]]), // replaces a's earlier word; only one counts
    sug(b, [["DENTIST"]]),
    sug(d, [["llama farm"]]),
    sug(c, [["car wash"]]), // ignored player
  ];
  const t = tallySuggestions(events, 1, new Set([c.pk]));
  assert.deepEqual(t[0], [{ word: "Dentist", count: 2 }, { word: "llama farm", count: 1 }]);
});

test("entries: two per player (their first two), inside the window, hidden/ignored dropped, cast only", () => {
  const [a, b, c, d] = [key(), key(), key(), key()];
  const r = round();
  const e1 = reply(a.sk, "first", r.anchorId, now() - 5);
  const e2 = reply(a.sk, "second", r.anchorId, now() - 4);
  const e2b = reply(a.sk, "third", r.anchorId, now());
  const e3 = reply(b.sk, "b's", r.anchorId);
  const e4 = reply(c.sk, "wrong anchor", "b".repeat(64));
  const e5 = reply(d.sk, "too early", r.anchorId, now() - 3600);
  const e6 = reply(c.sk, "c's", r.anchorId);
  const es = entriesFor(r, [e1, e2, e2b, e3, e4, e5, e6], new Set([e3.id]), new Set());
  assert.deepEqual(es.map((e) => e.text), ["first", "second", "c's"]);
});

test("scoring: receipts count once, never for self-zaps, ignored zappers or late zaps; wrong signer rejected", () => {
  const [a, b, v] = [key(), key(), key()];
  const r = round();
  const es = entriesFor(r, [reply(a.sk, "A"), reply(b.sk, "B")], new Set(), new Set());
  const [ea, eb] = [es.find((e) => e.pubkey === a.pk)!, es.find((e) => e.pubkey === b.pk)!];
  const signer = "5".repeat(64);
  const z = (id: string, entry: typeof ea, zapper: string, sats: number, at = Date.now(), sig = signer, hash = id): Receipt => ({ id, entryId: entry.id, recipient: entry.pubkey, zapper, sats, paymentHash: hash, signer: sig, createdAt: at });
  const closeAt = Date.now() + 60_000;
  const receipts = [
    z("1", ea, v.pk, 100),
    z("2", ea, v.pk, 100, Date.now(), signer, "1"), // same payment twice
    z("3", ea, a.pk, 5000), // self-zap
    z("4", eb, v.pk, 21),
    z("5", eb, b.pk === v.pk ? "x" : "f".repeat(64), 500, closeAt + 60_000), // late
    z("6", eb, v.pk, 999, Date.now(), "9".repeat(64)), // forged signer
  ];
  const s = score(r, es, receipts, { ignored: new Set(), signerOf: () => [signer], closeAt });
  assert.deepEqual(s.map((e) => [e.text, e.sats, e.zappers]), [["A", 100, 1], ["B", 21, 1]]);
  const s2 = score(r, es, receipts, { ignored: new Set([v.pk]), signerOf: () => [signer], closeAt });
  assert.deepEqual(s2.map((e) => e.sats), [0, 0]);
});

test("contestants' zaps count like everyone's (never their own), and toward the eye patch", () => {
  const [a, b, fan] = [key(), key(), key()];
  const r = round();
  const es = entriesFor(r, [reply(a.sk, "A"), reply(b.sk, "B")], new Set(), new Set());
  const [ea, eb] = [es.find((e) => e.pubkey === a.pk)!, es.find((e) => e.pubkey === b.pk)!];
  const z = (id: string, entry: typeof ea, zapper: string, sats: number): Receipt => ({ id, entryId: entry.id, recipient: entry.pubkey, zapper, sats, paymentHash: id, signer: "s", createdAt: Date.now() });
  const receipts = [z("1", ea, b.pk, 1000), z("2", eb, fan.pk, 50)];
  const opts = { ignored: new Set<string>(), signerOf: () => ["s"], closeAt: Date.now() + 60_000 };
  const s = score(r, es, [...receipts, z("3", ea, a.pk, 1000)], opts);
  assert.deepEqual(s.map((e) => [e.text, e.sats]), [["A", 1000], ["B", 50]], "A wins on a rival contestant's 1000; A's zap to itself doesn't count");
  assert.deepEqual([...zapperTotals(r, es, receipts, opts)].sort(), [[b.pk, 1000], [fan.pk, 50]].sort(), "both zappers count toward the eye patch");
});

test("the show's arrival order is the display order; one zap counts for at most 1000 sats", () => {
  const players = Array.from({ length: 3 }, key);
  const events = players.map((p, i) => reply(p.sk, `joke ${i}`, "a".repeat(64), now() - 20 + i));
  const r = round({ accepted: [events[2].id, events[0].id, events[1].id] });
  const es = entriesFor(r, events, new Set(), new Set());
  assert.deepEqual(es.map((e) => e.text), ["joke 2", "joke 0", "joke 1"]);
  const fan = key();
  const rc: Receipt = { id: "w", entryId: es[0].id, recipient: es[0].pubkey, zapper: fan.pk, sats: 50_000, paymentHash: "w", signer: "s", createdAt: Date.now() };
  const s = score(r, es, [rc], { ignored: new Set(), signerOf: () => ["s"], closeAt: Date.now() + 60_000 });
  assert.equal(s[0].sats, 1000);
});

test("hardening: unverifiable zap receipts never count; the show's arrival order beats backdated timestamps", () => {
  const [a, b, c, d, e, late] = Array.from({ length: 6 }, key);
  const r = round();
  const es = entriesFor(r, [reply(a.sk, "A")], new Set(), new Set());
  const forged: Receipt = { id: "f", entryId: es[0].id, recipient: a.pk, zapper: b.pk, sats: 1000, paymentHash: "f", signer: "x".repeat(64), createdAt: Date.now() };
  const s = score(r, es, [forged], { ignored: new Set(), signerOf: () => [], closeAt: Date.now() + 60_000 });
  assert.equal(s[0].sats, 0, "no verified signer, no count");
  // Four arrived in order; a fifth backdated its timestamp to sneak in first. The show's list wins.
  const evs = [a, b, c, d].map((p, i) => reply(p.sk, `on time ${i}`, r.anchorId, now() - 5 + i));
  const sneaky = reply(late.sk, "backdated", r.anchorId, now() - 25);
  const withList = entriesFor({ ...r, accepted: evs.map((x) => x.id) }, [...evs, sneaky], new Set(), new Set());
  assert.deepEqual(withList.map((x) => x.text), ["on time 0", "on time 1", "on time 2", "on time 3"]);
  void e;
});

test("hardening: the server won't look up Lightning addresses on private networks", async () => {
  const { isPublicAddress, isPublicIp } = await import("../src/server/netguard.ts");
  for (const ip of ["127.0.0.1", "10.0.0.5", "192.168.1.1", "172.20.0.99", "169.254.169.254", "100.97.26.62", "::1", "fd00::1"]) assert.equal(isPublicIp(ip), false, ip);
  assert.equal(isPublicIp("8.8.8.8"), true);
  assert.equal(await isPublicAddress("me@localhost"), false);
  assert.equal(await isPublicAddress("me@127.0.0.1"), false);
  assert.equal(await isPublicAddress("me@printer.local"), false);
});

test("hardening: a player's own NIP-05 key is never trusted as a zap-receipt signer", async () => {
  const { lnurlSigner } = await import("../src/shared/receipts.ts");
  const nip05Only = { lnurlpData: undefined, nostrPubkey: "a".repeat(64) } as unknown as Parameters<typeof lnurlSigner>[0];
  assert.equal(lnurlSigner(nip05Only), null);
  const real = { lnurlpData: { allowsNostr: true, rawData: { nostrPubkey: "b".repeat(64) } } } as unknown as Parameters<typeof lnurlSigner>[0];
  assert.equal(lnurlSigner(real), "b".repeat(64));
});

test("scoreboard: everyone's points add up across rounds (two answers each), live round included", () => {
  const [a, b] = [key(), key()];
  const st = {
    phase: "vote", round: 1,
    cast: [],
    rounds: [round({ scores: { [a.pk]: 9, [b.pk]: 4 }, winner: { entryId: "x", pubkey: a.pk, points: 6 } }), round(), round()],
  } as unknown as ShowState;
  const live = pointsByPlayer([{ pubkey: b.pk, points: 6 }, { pubkey: b.pk, points: 3 }, { pubkey: a.pk, points: 1 }]);
  assert.deepEqual(standings(st, live).map((x) => [x.pubkey, x.points, x.wins]), [[b.pk, 13, 0], [a.pk, 10, 1]]);
  assert.match(pirateName(a.pk), /^\S+ \S+$/, "people without a name get a pirate name, never an npub");
});

test("votes: ❤️ +3 (one per voter: it moves), 👍 +1 on any, latest vote counts, never your own, not after voting closes", () => {
  const [a, b, c, v1, v2] = [key(), key(), key(), key(), key()];
  const r = round();
  const es = entriesFor(r, [reply(a.sk, "A", r.anchorId, now() - 3), reply(b.sk, "B", r.anchorId, now() - 2), reply(c.sk, "C", r.anchorId, now() - 1)], new Set(), new Set());
  const [ea, eb, ec] = es;
  const vote = (k: { sk: Uint8Array; pk: string }, e: { id: string }, points: number, at: number, p = k.pk) =>
    parseVote(finalizeEvent({ kind: KIND_VOTE, created_at: at, tags: [["e", e.id], ["p", p]], content: JSON.stringify({ round: 0, points }) }, k.sk), 0)!;
  const t = now();
  const closeAt = (t + 100) * 1000;
  const votes = [
    vote(v1, ea, 3, t), vote(v1, eb, 3, t + 1), // v1's heart moves from A to B
    vote(v1, ec, 1, t), // and a thumb for C
    vote(v2, ea, 1, t), vote(v2, ea, 0, t + 1), // v2 takes their thumb back
    vote(v2, ec, 3, t),
    vote(a, ea, 3, t), // A can't vote for themselves
    vote(v2, eb, 3, t + 500), // too late
  ];
  const tally = tallyVotes(es, votes, closeAt, new Set());
  assert.deepEqual([ea, eb, ec].map((e) => tally.get(e.id)!.points), [0, 3, 4]);
  assert.deepEqual([tally.get(ec.id)!.hearts, tally.get(ec.id)!.thumbs], [1, 1]);
  const s = score(r, es, [], { ignored: new Set(), signerOf: () => [], closeAt }, votes);
  assert.equal(s[0].text, "C", "most points wins; zaps don't decide anything");
});

test("zaps: +5 points per person who zapped an answer, any amount, once per person", () => {
  const [a, b, fan1, fan2] = [key(), key(), key(), key()];
  const r = round();
  const es = entriesFor(r, [reply(a.sk, "A", r.anchorId, now() - 2), reply(b.sk, "B", r.anchorId, now() - 1)], new Set(), new Set());
  const [ea, eb] = es;
  const z = (id: string, e: { id: string; pubkey: string }, zapper: string, sats: number): Receipt => ({ id, entryId: e.id, recipient: e.pubkey, zapper, sats, paymentHash: id, signer: "s", createdAt: Date.now() });
  const receipts = [z("1", ea, fan1.pk, 21), z("2", ea, fan1.pk, 1000), z("3", eb, fan1.pk, 21), z("4", eb, fan2.pk, 21), z("5", ea, a.pk, 500)];
  const s = score(r, es, receipts, { ignored: new Set(), signerOf: () => ["s"], closeAt: Date.now() + 60_000 });
  assert.deepEqual(s.map((e) => [e.text, e.points]), [["B", 10], ["A", 5]], "two zappers beat one big zapper; zapping yourself counts nothing");
});
