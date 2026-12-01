import { test } from "node:test";
import assert from "node:assert/strict";
import WebSocket from "ws";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { KIND_JOIN } from "../src/shared/protocol.ts";
import type { ShowState } from "../src/shared/protocol.ts";
import { host, sleep, startServer } from "./helpers.ts";

const stateOf = async (url: string): Promise<ShowState> => {
  const snap = (await (await fetch(`${url}/api/snapshot`)).json()) as { events: { kind: number; content: string }[] };
  return JSON.parse(snap.events.find((e) => e.kind === 31950)!.content);
};

test("added writing time really extends the entry window (the show bot accepts late-but-in-time entries)", { timeout: 60_000 }, async () => {
  const srv = await startServer({ DEMO: "1" });
  try {
    const cfg = (await (await fetch(`${srv.url}/api/config`)).json()) as { showPubkey: string };
    const sk = generateSecretKey();
    const ws = new WebSocket(`${srv.url.replace("http", "ws")}/relay`);
    await new Promise((ok) => ws.on("open", ok));
    const join = finalizeEvent({ kind: KIND_JOIN, created_at: Math.floor(Date.now() / 1000), tags: [["a", `31950:${cfg.showPubkey}:whosezap`], ["show", (await stateOf(srv.url)).showId]], content: JSON.stringify({ role: "player", name: "Late Larry", lud16: "" }) }, sk);
    ws.send(JSON.stringify(["EVENT", join]));
    await sleep(800);
    assert.equal((await stateOf(srv.url)).cast[0]?.name, "Late Larry", "a player's name is recorded");
    await host(srv.url, "round", { index: 1, patch: { submitSeconds: 10 } });
    await host(srv.url, "start", { index: 1 });
    await host(srv.url, "add-time", { seconds: 30 });
    await sleep(17_000); // past the original 10 s (plus slack), inside the extended window
    const s = await stateOf(srv.url);
    assert.equal(s.phase, "submit");
    const r = s.rounds[1];
    const ev = finalizeEvent({ kind: 1, created_at: Math.floor(Date.now() / 1000), tags: [["e", r.anchorId, "", "root"], ["t", "whosezap"]], content: "Pyramids reclassified as cold storage" }, sk);
    const outsider = finalizeEvent({ kind: 1, created_at: Math.floor(Date.now() / 1000), tags: [["e", r.anchorId, "", "root"]], content: "anyone can play" }, generateSecretKey());
    ws.send(JSON.stringify(["EVENT", outsider]));
    ws.send(JSON.stringify(["EVENT", ev]));
    await sleep(1500);
    ws.close();
    const after = await stateOf(srv.url);
    assert.ok(after.rounds[1].accepted?.includes(ev.id), "entry posted during added time is accepted");
    assert.ok(after.rounds[1].accepted?.includes(outsider.id), "everyone can play, no seat needed");
    assert.equal(after.rounds[1].submitSeconds, 10, "the game's set length isn't changed for next time");
  } finally {
    await srv.stop();
  }
});

test("suggestions from an earlier show never carry over to a new one", { timeout: 60_000 }, async () => {
  const srv = await startServer({ DEMO: "1" });
  try {
    await host(srv.url, "suggest", { index: 0 });
    const s1 = await stateOf(srv.url);
    assert.ok(s1.suggestSince && Math.abs(s1.suggestSince - Date.now()) < 5000, "opening suggestions stamps the time");
    await host(srv.url, "new");
    await sleep(6000); // older than the 5 s grace
    await host(srv.url, "suggest", { index: 0 });
    const s2 = await stateOf(srv.url);
    assert.ok(s2.suggestSince! > s1.suggestSince! + 5000, "a new show's card only takes words sent after it opened");
  } finally {
    await srv.stop();
  }
});

test("a player who left stays gone, even if the join and leave arrive out of order (restart replay)", { timeout: 60_000 }, async () => {
  const srv = await startServer({ DEMO: "1" });
  try {
    const cfg = (await (await fetch(`${srv.url}/api/config`)).json()) as { showPubkey: string };
    const showId = (await stateOf(srv.url)).showId;
    const device = generateSecretKey();
    const me = "f".repeat(64);
    const t = Math.floor(Date.now() / 1000);
    const mk = (role: string, at: number) => finalizeEvent({ kind: KIND_JOIN, created_at: at, tags: [["a", `31950:${cfg.showPubkey}:whosezap`], ["show", showId], ["p", me]], content: JSON.stringify({ role, name: "Feeper" }) }, device);
    const ws = new WebSocket(`${srv.url.replace("http", "ws")}/relay`);
    await new Promise((ok) => ws.on("open", ok));
    ws.send(JSON.stringify(["EVENT", mk("leave", t)])); // newest first, like a replay
    ws.send(JSON.stringify(["EVENT", mk("player", t - 15)]));
    await sleep(800);
    ws.close();
    assert.equal((await stateOf(srv.url)).cast.length, 0, "the older join doesn't bring them back");
  } finally {
    await srv.stop();
  }
});

test("avatars: one player per drawing (first come), the plain ship for anyone", { timeout: 60_000 }, async () => {
  const srv = await startServer({ DEMO: "1" });
  try {
    const cfg = (await (await fetch(`${srv.url}/api/config`)).json()) as { showPubkey: string };
    const showId = (await stateOf(srv.url)).showId;
    const join = (avatar: number, name: string) => {
      const sk = generateSecretKey();
      return finalizeEvent({ kind: KIND_JOIN, created_at: Math.floor(Date.now() / 1000), tags: [["a", `31950:${cfg.showPubkey}:whosezap`], ["show", showId]], content: JSON.stringify({ role: "player", name, avatar }) }, sk);
    };
    const ws = new WebSocket(`${srv.url.replace("http", "ws")}/relay`);
    await new Promise((ok) => ws.on("open", ok));
    for (const ev of [join(3, "First"), join(3, "Second"), join(16, "Ship A"), join(16, "Ship B")]) {
      ws.send(JSON.stringify(["EVENT", ev]));
      await sleep(150);
    }
    await sleep(600);
    ws.close();
    const cast = (await stateOf(srv.url)).cast;
    assert.deepEqual(cast.map((c) => [c.name, c.avatar ?? 0]), [["First", 3], ["Second", 0], ["Ship A", 16], ["Ship B", 16]]);
  } finally {
    await srv.stop();
  }
});

test("eye patch: QR zaps (signed by the phone) count for that phone's player, who can then claim the badge for their Nostr profile", { timeout: 90_000 }, async () => {
  const srv = await startServer({ DEMO: "1" });
  try {
    const cfg = (await (await fetch(`${srv.url}/api/config`)).json()) as { showPubkey: string };
    const showId = (await stateOf(srv.url)).showId;
    const device = generateSecretKey();
    const guest = generateSecretKey();
    const guestPk = getPublicKey(guest);
    const ws = new WebSocket(`${srv.url.replace("http", "ws")}/relay`);
    await new Promise((ok) => ws.on("open", ok));
    const send = (ev: unknown) => ws.send(JSON.stringify(["EVENT", ev]));
    const t = () => Math.floor(Date.now() / 1000);
    send(finalizeEvent({ kind: KIND_JOIN, created_at: t(), tags: [["a", `31950:${cfg.showPubkey}:whosezap`], ["show", showId], ["p", guestPk]], content: JSON.stringify({ role: "player", name: "Zappy" }) }, device));
    await sleep(500);
    await host(srv.url, "start", { index: 1 });
    await sleep(300);
    const r = (await stateOf(srv.url)).rounds[1];
    const writer = generateSecretKey();
    const entry = finalizeEvent({ kind: 1, created_at: t(), tags: [["e", r.anchorId, "", "root"]], content: "a joke" }, writer);
    send(entry);
    await sleep(500);
    const zr = finalizeEvent({ kind: 9734, created_at: t(), tags: [["p", entry.pubkey], ["e", entry.id], ["amount", "500000"], ["relays"]], content: "" }, device);
    await fetch(`${srv.url}/api/demo/zap`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ zapRequest: zr }) });
    await sleep(500);
    for (let i = 0; i < 3; i++) {
      await host(srv.url, "skip");
      await sleep(400);
    }
    for (let i = 0; i < 30 && (await stateOf(srv.url)).phase !== "results"; i++) await sleep(300);
    await host(srv.url, "finish");
    const fin = await stateOf(srv.url);
    assert.equal(fin.patron?.pubkey, guestPk, "the phone's zap counts for the player who joined from it");
    const nostrPk = getPublicKey(generateSecretKey());
    const claim = (badge: string, signer: Uint8Array) => finalizeEvent({ kind: 27235, created_at: t(), tags: [["p", nostrPk], ["badge", badge], ["show", showId]], content: "claim" }, signer);
    const post = (ev: unknown) => fetch(`${srv.url}/api/claim-badge`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ event: ev }) });
    assert.equal((await post(claim("eyepatch", generateSecretKey()))).status, 403, "only the winning phone can claim");
    assert.equal((await post(claim("eyepatch", device))).status, 200);
    await sleep(500);
    const got: Array<{ tags: string[][] }> = [];
    ws.on("message", (d) => { const m = JSON.parse(String(d)); if (m[0] === "EVENT") got.push(m[2]); });
    ws.send(JSON.stringify(["REQ", "b", { kinds: [8], "#p": [nostrPk] }]));
    await sleep(600);
    ws.close();
    assert.ok(got.some((e) => e.tags.some((t) => t[0] === "a" && t[1].endsWith(":whosezap-eyepatch"))), "the eye patch badge went to their Nostr profile");
  } finally {
    await srv.stop();
  }
});
