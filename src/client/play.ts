// Player page. Anyone can play: type a name and you're in. Write up to two short answers per
// game, vote ❤️ (+3) or 👍 (+1) on everyone else's, and zap a joke you love from any phone
// wallet (to the writer, or to the prize pool if they have no wallet). Nostr login and wallet
// connections are optional extras. Everything is read from relays and published to them.

import type { Event } from "nostr-tools/pure";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { bytesToHex, hexToBytes } from "nostr-tools/utils";
import { LightningAddress } from "@getalby/lightning-tools/lnurl";
import {
  HEART,
  KIND_JOIN,
  KIND_SPIN,
  KIND_SUGGESTION,
  KIND_VOTE,
  KIND_POLL,
  pollOf,
  MAX_ENTRIES_EACH,
  MAX_ZAP,
  SUGGESTIONS_SHOWN,
  AVATARS,
  SPARE_AVATAR,
  TAG,
  THUMB,
  aiBrief,
  blanksOf,
  entryRules,
  fillCard,
  stateAddress,
  type Scored,
  type ShowState,
} from "../shared/protocol.ts";
import { addressProblem, lnurlSigner, type AddressCheck } from "../shared/receipts.ts";
import { $, api, avatar, esc, fmtSats, isLive, PHASE_LABEL, pirateConfetti, roundLabel, secondsLeft, toast } from "./common.ts";
import { Live, loadConfig, type View } from "./live.ts";
import { bunkerFromInput, extensionSigner, forgetSigner, guestSigner, hasExtension, nlog, pendingConnect, restoreSigner, startNostrConnect, withTimeout, type Signer } from "./signer.ts";
import { renderWheel } from "./wheel.ts";

const ADDR = "whosezap.zapAddress";
const DEVICE = "whosezap.audienceKey";
const NAME = "whosezap.name";
const HOWTO = "whosezap.howtoSeen";
let live: Live;
let view: View | null = null;
let signer: Signer | null = null;
let me = ""; // this player's pubkey ("" until they type a name or log in)
let myLud16 = "";
let amount = 100;
let busy = false;
let loginOpen = false;
let renaming = false;
let pickingAvatar = false;
const addrChecks = new Map<string, AddressCheck>();
const pendingZaps = new Map<string, { entryId: string; handle?: { setPaid: (r: { preimage: string }) => void } }>();
const confirmed = new Set<string>();
const myVotes = new Map<string, number>(); // what this device tapped (shown at once, before relays echo it)
let bc: typeof import("@getalby/bitcoin-connect") | null = null;
const nowSec = () => Math.floor(Date.now() / 1000);

function read(k: string) {
  try {
    return localStorage.getItem(k) ?? "";
  } catch {
    return "";
  }
}
function write(k: string, v: string) {
  try {
    if (v) localStorage.setItem(k, v);
    else localStorage.removeItem(k);
  } catch {
    /* private mode */
  }
}

/** This phone's own key: it signs votes and zap requests, so nothing ever needs approving. */
function deviceKey() {
  let hex = read(DEVICE);
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    hex = bytesToHex(generateSecretKey());
    write(DEVICE, hex);
  }
  return hexToBytes(hex);
}
/** This player's winner password: easy to say, kept on this phone and sent privately to the show. */
function winnerPassword() {
  const k = `whosezap.winnerpw.${me}`;
  let pw = read(k);
  if (!/^[a-z]+-[a-z]+-\d{2}$/.test(pw)) {
    const words = ["anchor", "parrot", "barrel", "compass", "lantern", "cannon", "kraken", "harbor", "rum", "galleon", "plank", "treasure", "lighthouse", "mermaid", "squid", "walrus", "biscuit", "pelican", "tide", "pirate"];
    const r = crypto.getRandomValues(new Uint8Array(3));
    pw = `${words[r[0] % words.length]}-${words[r[1] % words.length]}-${10 + (r[2] % 90)}`;
    write(k, pw);
  }
  return pw;
}
const codeBox = (why: string) =>
  `<div class="winner-code"><p class="write-it">✍️ <b>WRITE THIS DOWN NOW</b> (or screenshot it)</p><p>${why}</p><p class="code">${esc(winnerPassword())}</p><p class="small">It's the only way to claim your prize, and it's lost if you close this page or clear your browser. Tell it to the host privately (DM it, don't say it on air).</p></div>`;

/** When this player wins a round or the night, pop up their password once with a reminder. */
const remindedWins = new Set<string>();
function remindWinner(s: ShowState) {
  if (!me) return;
  const r = s.rounds[s.round];
  void r; // only the night's champion gets the password, at the end
  const won = s.phase === "final" && s.champion?.pubkey === me ? `${s.showId}:final` : "";
  if (!won || remindedWins.has(won) || read(`whosezap.reminded.${won}`)) return;
  remindedWins.add(won);
  write(`whosezap.reminded.${won}`, "1");
  passwordSheet(`${pirateConfetti(24)}<h2>🏆 You won the night!</h2>`, "🔑 Your winner password, to claim the prize:", true);
}

/** A pop-up with the winner password that stays until they say they've written it down. */
function passwordSheet(head: string, why: string, askAddress = false) {
  document.getElementById("pw-sheet")?.remove();
  const sheet = document.createElement("div");
  sheet.className = "copy-sheet";
  sheet.id = "pw-sheet";
  const ask = askAddress
    ? `<div class="prize-ask"><p><b>💰 Where should we send your prize?</b><br><span class="small">Your Lightning address: this is where we'll send it. You'll get your sats within 20 minutes.</span></p>
        <div class="row"><input id="prize-addr" inputmode="email" autocomplete="off" placeholder="you@wallet.com" value="${esc(myAddress())}"><button class="btn primary" data-prize="address">Send it here</button></div>
        <p class="small prize-or">Don't want to enter a Lightning address? Tell the host how you'd like to receive your prize:</p>
        <div class="row"><textarea id="prize-note" rows="2" maxlength="300" placeholder="e.g. DM me on Nostr, I'll send an invoice"></textarea><button class="btn" data-prize="note">Send to host</button></div>
        <p class="center"><button class="btn ghost" data-prize="donate">🎁 Or donate it to HiveTalk</button></p>
        <p class="small center prize-done" id="prize-done" hidden></p></div>`
    : "";
  sheet.innerHTML = `<div class="card">${head}${ask}${codeBox(why)}<button class="btn big" id="pw-ok">I wrote it down</button></div>`;
  document.body.appendChild(sheet);
  sheet.querySelector<HTMLButtonElement>("#pw-ok")!.onclick = () => sheet.remove();
  sheet.querySelectorAll<HTMLButtonElement>("[data-prize]").forEach((b) => (b.onclick = () => void savePrize(b, b.dataset.prize as "address" | "note" | "donate")));
}

/** Titles this player won tonight that come with a Nostr badge. */
function myTitles(s: ShowState): ("belt" | "eyepatch")[] {
  const out: ("belt" | "eyepatch")[] = [];
  if (me && s.champion?.pubkey === me) out.push("belt");
  if (me && s.patron?.pubkey === me) out.push("eyepatch");
  return out;
}

/** Played without Nostr and won a title? Log in with Nostr to get the badge on your profile. */
function claimHtml(s: ShowState) {
  const titles = myTitles(s);
  if (!titles.length || (signer && signer.kind !== "guest")) return "";
  const names = titles.map((t) => (t === "belt" ? s.beltName : s.patchName)).join(" and the ");
  return `<div class="claim-badge"><p><b>🎖️ Claim your badge!</b> You won the ${esc(names)}. Log in with Nostr and it goes on your Nostr profile.</p><button class="btn primary" id="claim-badge">Log in with Nostr to claim it</button></div>`;
}

/** After a Nostr login: send the claims, signed by this phone (the one that won). */
async function sendClaims() {
  let pending: { showId: string; titles: string[] } | null = null;
  try {
    pending = JSON.parse(read("whosezap.badgeClaim") || "null");
  } catch {
    /* none */
  }
  if (!pending || !signer || signer.kind === "guest" || view?.state?.showId !== pending.showId) return;
  write("whosezap.badgeClaim", "");
  for (const title of pending.titles) {
    const ev = finalizeEvent({ kind: 27235, created_at: nowSec(), tags: [["p", me], ["badge", title], ["show", pending.showId]], content: "claim" }, deviceKey());
    const res = await fetch("/api/claim-badge", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ event: ev }) }).catch(() => null);
    if (res?.ok) toast(`🎖️ Badge sent to your Nostr profile!`, "ok");
    else toast(`Couldn't claim the badge: ${((await res?.json().catch(() => ({}))) as { error?: string })?.error ?? "try again"}`, "error");
  }
}

/** The champion tells the show (privately) how they want the prize: address, a note, or donate it. */
async function savePrize(btn: HTMLButtonElement, how: "address" | "note" | "donate") {
  let v = "donate";
  if (how === "address") {
    v = ($("#prize-addr") as HTMLInputElement).value.trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) return toast("Enter a Lightning address, like you@wallet.com", "error");
    btn.disabled = true;
    const c = await checkAddress(v);
    btn.disabled = false;
    if (!c.ok && c.reason === "missing") return toast(addressProblem(v, c.reason), "error");
  } else if (how === "note") {
    v = ($("#prize-note") as HTMLTextAreaElement).value.trim();
    if (!v) return toast("Write the host a quick note first", "error");
  }
  const s = view?.state;
  const ev = finalizeEvent({ kind: 27235, created_at: nowSec(), tags: [["p", me], ["show", s?.showId ?? ""], ["how", how]], content: v }, deviceKey());
  btn.disabled = true;
  const res = await fetch("/api/prize-address", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ event: ev }) }).catch(() => null);
  btn.disabled = false;
  if (!res?.ok) return toast("That didn't go through. Try again.", "error");
  const done = $("#prize-done");
  done.hidden = false;
  done.textContent = how === "donate" ? "✅ Thank you! Your prize goes to HiveTalk." : how === "note" ? "✅ The host got your note." : `✅ The prize goes to ${v}. You'll get your sats within 20 minutes.`;
  toast(done.textContent, "ok");
}

/** Sends the winner password to the show (privately, over HTTP), once it has the player listed. */
let pwSent = "";
async function sendPassword(s: ShowState) {
  const mark = `${s.showId}:${me}:${winnerPassword()}`;
  if (pwSent === mark || !s.cast.some((c) => c.pubkey === me)) return;
  pwSent = mark;
  const ev = finalizeEvent({ kind: 27235, created_at: nowSec(), tags: [["p", me], ["show", s.showId]], content: winnerPassword() }, deviceKey());
  const res = await fetch("/api/winner-password", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ event: ev }) }).catch(() => null);
  if (!res?.ok) pwSent = ""; // try again on the next update
}

/** The avatar this player picked (0 = not yet). */
const myAvatar = () => Number(read(`whosezap.avatar.${me}`)) || 0;
/** Nostr players with a profile picture use it; everyone else picks a drawing. */
const needsAvatar = () => !!me && !live.profilePicture(me) && !myAvatar();
/** Drawings other players already have. */
function takenAvatars() {
  return new Set((view?.state?.cast ?? []).filter((c) => c.pubkey !== me && c.avatar && c.avatar <= AVATARS).map((c) => c.avatar!));
}

/** Keeps the avatar honest: if someone else got ours first, pick again; if all are gone, the plain ship. */
function settleAvatar(s: ShowState) {
  if (!me || !myName() || live.profilePicture(me)) return;
  const mine = myAvatar();
  const taken = takenAvatars();
  if (mine && mine <= AVATARS && taken.has(mine)) {
    const listed = s.cast.find((c) => c.pubkey === me);
    if (listed && listed.avatar !== mine) {
      write(`whosezap.avatar.${me}`, "");
      $("#avatar-grid").dataset.key = "";
      toast("Someone just grabbed that avatar. Pick another!", "info");
    }
  }
  if (!myAvatar() && taken.size >= AVATARS) {
    write(`whosezap.avatar.${me}`, String(SPARE_AVATAR));
    joinedFor = "";
  }
}

const myName = () => read(NAME) || (me && live.profileStatus(me) === "found" ? live.profile(me).name : "");

async function main() {
  const cfg = await loadConfig();
  live = new Live(cfg, (v) => {
    view = v;
    onView();
    render();
  });
  live.device = getPublicKey(deviceKey());
  const restored = restoreSigner();
  if (restored) await useSigner(restored, false);
  else if (pendingConnect() || new URLSearchParams(location.search).has("signer")) {
    nlog("page opened with a signer login in progress: resuming it");
    loginOpen = true;
  }
  if (new URLSearchParams(location.search).has("debug")) showDebugLog();
  wire();
  if (!cfg.demo) void loadBC();
  setInterval(() => {
    const s = view?.state;
    const el = document.getElementById("clock");
    if (s && el) {
      const secs = secondsLeft(s);
      el.textContent = isLive(s) ? `${secs}s` : "";
      el.classList.toggle("urgent", isLive(s) && secs <= 10);
    }
  }, 250);
  render();
}

async function loadBC() {
  if (bc) return bc;
  bc = await import("@getalby/bitcoin-connect");
  bc.init({ appName: "Whose Zap Is It Anyway?", showBalance: false });
  bc.onConnected(() => render());
  bc.onDisconnected(() => render());
  return bc;
}

// ───────────── who you are ─────────────

async function useSigner(s: Signer, announce = true) {
  try {
    me = await withTimeout(s.getPublicKey(), 60_000, "Your signer didn't respond");
    signer = s;
    loginOpen = false;
    myLud16 = read(ADDR) || (await live.lud16Of(me));
    if (announce) toast(s.kind === "guest" ? "You're in! ⚓" : "Logged in with Nostr ⚓", "ok");
    if (s.kind !== "guest") void sendClaims();
  } catch (e) {
    toast((e as Error).message, "error");
    signer = null;
    me = "";
  }
  render();
}

/** Type a name, you're in: a key made on this phone, with your name on it. */
async function join() {
  const input = $("#join-name") as HTMLInputElement;
  const name = input.value.replace(/\s+/g, " ").trim().slice(0, 30);
  if (!name) return toast("Type a name first", "error");
  input.blur();
  write(NAME, name);
  renaming = false;
  if (!signer) {
    const g = guestSigner();
    const profile = await g.signEvent({ kind: 0, created_at: nowSec(), tags: [], content: JSON.stringify({ name, ...(read(ADDR) ? { lud16: read(ADDR) } : {}) }) });
    await live.publish(profile).catch(() => {});
    await useSigner(g);
  }
  joinedFor = "";
  render();

}

/** Tells the show your name (so the board shows it, never an npub). Once per show, and on rename. */
let joinedFor = "";
async function announce(s: ShowState) {
  const name = myName();
  if (!me || !name) return;
  const mark = `${s.showId}:${me}:${name}:${myAddress()}:${myAvatar()}`;
  if (joinedFor === mark) return;
  const listed = s.cast.find((c) => c.pubkey === me);
  if (listed && listed.name === name && listed.lud16 === myAddress() && (listed.avatar ?? 0) === myAvatar()) {
    joinedFor = mark;
    return;
  }
  joinedFor = mark;
  const tags = [["a", stateAddress(live.cfg.showPubkey)], ["show", s.showId], ["t", TAG], ["p", me]];
  try {
    await live.publish(finalizeEvent({ kind: KIND_JOIN, created_at: nowSec(), tags, content: JSON.stringify({ role: "player", name, lud16: myAddress(), ...(myAvatar() ? { avatar: myAvatar() } : {}) }) }, deviceKey()));
  } catch {
    joinedFor = ""; // offline: try again on the next update
  }
}

function logout() {
  if (!confirm("Leave the game? You can come back with a new name any time.")) return;
  const s = view?.state;
  if (s && me) {
    const tags = [["a", stateAddress(live.cfg.showPubkey)], ["show", s.showId], ["t", TAG], ["p", me]];
    void live.publish(finalizeEvent({ kind: KIND_JOIN, created_at: nowSec(), tags, content: JSON.stringify({ role: "leave" }) }, deviceKey())).catch(() => {});
  }
  try {
    bc?.disconnect();
    localStorage.removeItem("bc:config");
  } catch {
    /* nothing connected */
  }
  for (const k of [ADDR, NAME, "whosezap.pendingConnect"]) write(k, "");
  forgetSigner();
  signer = null;
  me = "";
  myLud16 = "";
  joinedFor = "";
  render();
}

let connectAbort: AbortController | null = null;
/** Signer-app login (optional). On a phone the pending login survives switching apps. */
async function nostrConnect(resume = false) {
  connectAbort?.abort();
  const abort = new AbortController();
  connectAbort = abort;
  const { uri, sameDeviceUri, wait } = startNostrConnect({ resume });
  const box = $("#connect-box");
  box.innerHTML = `<a class="btn primary" id="open-signer" href="${esc(sameDeviceUri)}">Open my signer app</a>
    <p class="small muted">On a computer? Scan this with your phone's signer app:</p>
    <img class="qr" src="/api/qr.svg?text=${encodeURIComponent(uri)}" alt="Nostr Connect QR code">
    <p class="small muted" id="connect-status">${resume ? "Finishing your login…" : "Waiting for your signer…"}</p>`;
  $("#open-signer").onclick = () => nlog("opening the signer app on this device");
  try {
    const s = await wait(abort.signal);
    if (!abort.signal.aborted) await useSigner(s);
  } catch (e) {
    if (!abort.signal.aborted) {
      nlog(`login failed: ${(e as Error).message}`);
      box.innerHTML = `<p class="small warn">${esc((e as Error).message)}</p><button class="btn small" id="retry-connect">Try again</button>`;
      $("#retry-connect").onclick = () => void nostrConnect();
    }
  }
}

async function sign(t: { kind: number; tags: string[][]; content: string }): Promise<Event> {
  if (!signer) throw new Error("Type your name first");
  return withTimeout(signer.signEvent({ ...t, created_at: nowSec() }), 60_000, "Your signer didn't respond");
}

function needName(): boolean {
  if (me && myName()) return false;
  toast("Type your name first: it's at the top", "error");
  document.getElementById("join")?.scrollIntoView({ behavior: "smooth", block: "center" });
  (document.getElementById("join-name") as HTMLInputElement | null)?.focus();
  return true;
}

// ───────────── playing ─────────────

async function sendSuggestions() {
  const s = view?.state;
  const r = s?.rounds[s.round];
  if (!s || !r || s.phase !== "suggest") return;
  const blanks = blanksOf(r.template).map((_, i) =>
    [...document.querySelectorAll<HTMLInputElement>(`[data-blank="${i}"]`)].map((x) => x.value.trim()).filter(Boolean).slice(0, 1),
  );
  if (!blanks.some((b) => b.length)) return toast("Type a word first", "error");
  await run(async () => {
    // Anyone can suggest, one word each: sending again replaces it.
    const t = { kind: KIND_SUGGESTION, tags: [["a", stateAddress(live.cfg.showPubkey)], ["t", TAG]], content: JSON.stringify({ round: s.round, blanks }) };
    await live.publish(finalizeEvent({ ...t, created_at: nowSec() }, deviceKey()));
    toast("Sent! Watch for it on the board.", "ok");
  });
}

async function spinWheel() {
  if (!me) return;
  await run(async () => {
    await live.publish(await sign({ kind: KIND_SPIN, tags: [["a", stateAddress(live.cfg.showPubkey)], ["t", TAG]], content: "Spin!" }));
  });
}

async function postEntry(slot: number) {
  const s = view?.state;
  const r = s?.rounds[s.round];
  const box = document.getElementById(`draft-${slot}`) as HTMLInputElement | null;
  const text = box?.value.replace(/\s+/g, " ").trim() ?? "";
  if (!s || !r || s.phase !== "submit") return;
  if (needName()) return;
  if (!text) return toast("Type your answer first", "error");
  if (text.length > entryRules(r).maxChars) return toast(`Keep it under ${entryRules(r).maxChars} characters`, "error");
  if (myEntries().length >= MAX_ENTRIES_EACH) return toast(`That's your ${MAX_ENTRIES_EACH} answers for this game`, "error");
  await run(async () => {
    const tags: string[][] = [["e", r.anchorId, live.relays[0], "root"], ["p", live.cfg.showPubkey], ["t", TAG]];
    if (myAddress()) tags.push(["lud16", myAddress()]);
    const ev = await sign({ kind: 1, tags, content: text });
    await live.publish(ev);
    if (box) box.value = "";
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      await new Promise((ok) => setTimeout(ok, 400));
      const cur = view?.state?.rounds[view.state.round];
      if (cur?.accepted?.includes(ev.id)) return toast("Posted! 🎤", "ok");
      if (view?.state?.phase !== "submit") break;
    }
    if (box && !box.value) box.value = text;
    throw new Error(view?.state?.phase !== "submit" ? "Too late: writing time ended first" : "That didn't go through. Check your connection and try again");
  });
}

/** ❤️ (+3, one per game: it moves) or 👍 (+1, as many as you like). Tapping again takes it back. */
async function vote(e: Scored, points: number) {
  const s = view?.state;
  if (!s || (s.phase !== "vote" && s.phase !== "submit")) return toast("Voting is closed", "info");
  if (e.pubkey === me) return toast("You can't vote for your own answer", "error");
  const next = voteOf(e.id) === points ? 0 : points;
  if (next === HEART) for (const en of view!.entries) if (en.id !== e.id && voteOf(en.id) === HEART) myVotes.set(en.id, 0); // the heart moves
  myVotes.set(e.id, next);
  render();
  const tags = [["a", stateAddress(live.cfg.showPubkey)], ["e", e.id], ["t", TAG], ...(me ? [["p", me]] : [])];
  try {
    await live.publish(finalizeEvent({ kind: KIND_VOTE, created_at: nowSec(), tags, content: JSON.stringify({ round: s.round, points: next }) }, deviceKey()));
  } catch {
    myVotes.delete(e.id);
    render();
    toast("Your vote didn't go through. Check your connection and tap again", "error");
  }
}

/** What this phone gave an entry: its own taps first, else what the relays say. */
function voteOf(entryId: string) {
  return myVotes.has(entryId) ? myVotes.get(entryId)! : (view?.myVotes.get(entryId) ?? 0);
}

/** Zap a joke: a Lightning QR to scan with any phone wallet. To the writer, or to the prize pool. */
async function zap(e: Scored) {
  const s = view?.state;
  if (!s) return;
  if (e.pubkey === me) return toast("You can't zap your own answer", "error");
  const toWriter = s.demo || live.writerZappable(e);
  const addr = toWriter ? e.lud16 || (await live.lud16Of(e.pubkey)) : (s.poolAddress ?? "");
  if (!s.demo && !addr) return toast("This writer has no wallet and there's no prize pool tonight", "error");
  const who = toWriter ? live.profile(e.pubkey).name : "the prize pool";
  await run(async () => {
    const tags = [["p", toWriter ? e.pubkey : live.cfg.showPubkey], ["e", e.id], ["amount", String(amount * 1000)], ["relays", ...s.relays.slice(0, 5)]];
    const zr = finalizeEvent({ kind: 9734, created_at: nowSec(), tags, content: "" }, deviceKey());
    if (s.demo) {
      pendingZaps.set(zr.id, { entryId: e.id });
      if (!confirm(`Demo zap: send ${fmtSats(amount)} pretend sats to ${who}?`)) return;
      await api("/api/demo/zap", { zapRequest: zr });
      return;
    }
    const ln = new LightningAddress(addr);
    await ln.fetch();
    if (!ln.lnurlpData || !lnurlSigner(ln)) throw new Error(`Can't zap ${who}: ${addressProblem(addr, ln.lnurlpData ? "no-nostr" : "missing")}`);
    const invoice = await ln.generateInvoice({ amount: String(amount * 1000), nostr: JSON.stringify(zr) });
    if (invoice.satoshi !== amount) throw new Error("The invoice amount didn't match");
    const pending: { entryId: string; handle?: { setPaid: (r: { preimage: string }) => void } } = { entryId: e.id };
    pendingZaps.set(zr.id, pending);
    const lib = await loadBC();
    if (lib.isConnected()) {
      zapBanner = { sats: amount, who, stage: "approve", since: Date.now() };
      drawZapBanner();
      try {
        await (await lib.requestProvider()).sendPayment(invoice.paymentRequest);
        zapBanner = { sats: amount, who, stage: "paid", since: Date.now() };
        drawZapBanner();
        return;
      } catch (err) {
        zapBanner = null;
        drawZapBanner();
        toast(`Wallet: ${(err as Error).message}. Scan the QR instead:`, "error");
      }
    }
    pending.handle = lib.launchPaymentModal({ invoice: invoice.paymentRequest, onCancelled: () => pendingZaps.delete(zr.id) });
  });
}

/** A zap waiting on a connected wallet stays on screen, so it never sits in limbo. */
let zapBanner: { sats: number; who: string; stage: "approve" | "paid"; since: number } | null = null;
function drawZapBanner() {
  let el = document.getElementById("zap-banner");
  if (!zapBanner || (zapBanner.stage === "paid" && Date.now() - zapBanner.since > 60_000)) {
    zapBanner = null;
    el?.remove();
    return;
  }
  if (!el) {
    el = document.createElement("div");
    el.id = "zap-banner";
    el.className = "zap-banner";
    document.body.appendChild(el);
  }
  el.innerHTML =
    zapBanner.stage === "approve"
      ? `⚡ <b>Approve the ${fmtSats(zapBanner.sats)}-sat zap to ${esc(zapBanner.who)} in your wallet.</b>`
      : `✅ <b>Paid!</b> Waiting for your ${fmtSats(zapBanner.sats)}-sat zap to show up…`;
}
setInterval(drawZapBanner, 1000);

/** A zap is done once its receipt shows up on the relays. */
function onView() {
  if (!view) return;
  for (const z of view.receipts) {
    if (confirmed.has(z.id) || (z.zapper !== live.device && z.zapper !== me)) continue;
    confirmed.add(z.id);
    for (const [id, p] of pendingZaps) {
      if (p.entryId !== z.entryId) continue;
      pendingZaps.delete(id);
      if (p.handle) {
        p.handle.setPaid({ preimage: "" });
        setTimeout(() => bc?.closeModal(), 1000);
      }
      toast(`⚡ ${fmtSats(z.sats)} sats zapped!`, "ok");
      zapBanner = null;
      drawZapBanner();
      break;
    }
  }
  // Once the relays agree with what was tapped, forget the local copy.
  for (const [k, p] of myVotes) if ((view.myVotes.get(k) ?? 0) === p) myVotes.delete(k);
}

async function run(fn: () => Promise<void>) {
  if (busy) return;
  busy = true;
  render();
  try {
    await fn();
  } catch (e) {
    toast((e as Error).message, "error");
  } finally {
    busy = false;
    render();
  }
}

// ───────────── rendering ─────────────

function myEntries() {
  return me ? view!.entries.filter((e) => e.pubkey === me) : [];
}

function render() {
  const s = view?.state ?? null;
  document.body.dataset.screen = s ? "main" : "loading";
  document.body.classList.toggle("offline", !!view && !view.connected);
  document.querySelectorAll<HTMLElement>("[data-show]").forEach((el) => (el.hidden = !el.dataset.show!.split(" ").includes(document.body.dataset.screen!)));
  if (!s) return;
  const brand = $("#brand");
  if (brand.dataset.name !== s.name) {
    brand.dataset.name = s.name;
    brand.innerHTML = `<img class="brand-boat" src="/brand/shipshow-boat.png" srcset="/brand/shipshow-boat.png 1x, /brand/shipshow-boat@2x.png 2x" alt="The Bitcoin Shipshow paper boat"><span>${esc(s.name)}</span>`;
  }
  const named = !!me && !!myName();
  $("#who").innerHTML = named ? `${avatar(live.profile(me), "avatar sm")}<span>${esc(myName())}</span>` : "";
  $("#rename").hidden = !named;
  // Visible (not a pop-up) whenever a wallet or a Lightning address is hooked up.
  const conn = $("#conn");
  const parts = [bc?.isConnected() ? "⚡ Wallet connected" : "", named && myAddress() ? "📥 Lightning address added" : ""].filter(Boolean);
  conn.hidden = !parts.length;
  conn.innerHTML = parts.map((p) => `<span class="conn-pill">${p}</span>`).join("");
  $("#change-avatar").hidden = !named || !!live.profilePicture(me);
  $("#leave").hidden = !me;
  renderHowto(s);
  settleAvatar(s);
  renderJoin();
  renderLogin();
  if (named) void announce(s).then(() => sendPassword(s));

  const r = s.rounds[s.round] ?? null;
  $("#game").textContent = r && s.phase !== "lobby" && s.phase !== "final" ? roundLabel(s) : s.name;
  $("#phase").textContent = r?.game === "poll" && s.phase === "submit" ? "Tap your answer!" : PHASE_LABEL[s.phase];

  const box = $("#now");
  const pollKey = r?.game === "poll" ? `${view!.poll.join("-")}/${myPollChoice}/${view!.myChoice}` : "";
  const key = [pollKey, s.showId, s.round, s.phase, me, named, signer?.kind ?? "", s.patron?.pubkey ?? "", myEntries().map((e) => e.id).join(), s.spin?.by ?? "", r?.winner?.entryId ?? "", s.cast.length, s.champion?.pubkey ?? ""].join(":");
  if (box.dataset.key !== key) {
    // Keep whatever they were typing when someone else posts.
    const kept = ["draft-0", "draft-1"].map((id) => [id, (document.getElementById(id) as HTMLInputElement | null)?.value ?? ""] as const);
    const focused = document.activeElement?.id ?? "";
    box.dataset.key = key;
    box.innerHTML = nowHtml(s);
    for (const [id, v] of kept) {
      const el = document.getElementById(id) as HTMLInputElement | null;
      if (el && v) el.value = v;
    }
    if (focused.startsWith("draft-")) document.getElementById(focused)?.focus();
  }
  if (s.phase === "spin") renderWheel($("#now-wheel"), s, (pk) => live.profile(pk).name);
  if (s.phase === "suggest") renderCloud(s);
  document.querySelectorAll<HTMLButtonElement>("#now button").forEach((b) => (b.disabled = busy));

  remindWinner(s);
  renderFeed(s);
  renderExtras(s);
  renderScoreboard(s);
}

function renderHowto(s: ShowState) {
  const box = $("#howto") as HTMLDetailsElement;
  if (!box.dataset.init) {
    box.dataset.init = "1";
    box.open = read(HOWTO) !== "closed";
    box.addEventListener("toggle", () => write(HOWTO, box.open ? "" : "closed"));
  }
  const body = $("#howto-body");
  const sig = [s.beltName, s.prize, s.poolAddress].join("|");
  if (body.dataset.for === sig) return;
  body.dataset.for = sig;
  const prize = s.prize ? `<b>${esc(s.prize)}</b> plus the ` : "the ";
  body.innerHTML = `
    <ol class="howto">
      <li><b>✍️ The host reads a prompt.</b> Type up to ${MAX_ENTRIES_EACH} answers, just a few words each. Quick and funny beats long and clever.</li>
      <li><b>🤖 Using AI is fine.</b> Each round has a <b>Copy prompt for your AI</b> button if you want help: paste it into ChatGPT, Claude, Grok… and post the best answer.</li>
      <li><b>❤️ Everyone votes</b> as answers come in: your favorite gets a ❤️ (+3), and as many 👍 (+1) as you like. Most points wins the round.</li>
      <li><b>⚡ A zap is worth +5 points</b> (any amount, once per person per answer). Tap Zap and scan the QR with any Lightning wallet.</li>
      <li><b>🏆 Points add up over 3 rounds.</b> The night's champion gets ${prize}<b>${esc(s.beltName)}</b>.</li>
      <li><b>💰 Where zaps go:</b> to the writer${s.poolAddress ? ", or to the prize pool for the night's winner if they haven't added a Lightning address" : ""}.</li>
    </ol>`;
}

function renderJoin() {
  const pick = $("#avatar-pick");
  pick.hidden = !(me && myName() && !renaming && !loginOpen && (needsAvatar() || pickingAvatar));
  const grid = $("#avatar-grid");
  const taken = takenAvatars();
  const key = [...taken].sort().join(",");
  if (!pick.hidden && grid.dataset.key !== key) {
    grid.dataset.key = key;
    grid.innerHTML = Array.from({ length: AVATARS }, (_, i) => {
      const n = i + 1;
      return taken.has(n)
        ? `<span class="av-choice taken" aria-label="Taken"><img src="/avatars/${n}.svg" alt=""><span class="av-taken">taken</span></span>`
        : `<button class="av-choice" data-avatar="${n}" aria-label="Avatar ${n}"><img src="/avatars/${n}.svg" alt=""></button>`;
    }).join("");
  }
  const box = $("#join");
  const show = !me || !myName() || renaming;
  box.hidden = !show || loginOpen;
  if (!box.hidden) {
    const input = $("#join-name") as HTMLInputElement;
    if (!input.value && me && live.profileStatus(me) === "found") input.value = live.profile(me).name;
  }
}

function renderLogin() {
  const box = $("#login");
  box.hidden = !loginOpen || (!!signer && signer.kind !== "guest");
  if (box.hidden) {
    if (connectAbort) {
      connectAbort.abort();
      connectAbort = null;
    }
    return;
  }
  if (!connectAbort) void nostrConnect(!!pendingConnect());
  ($("#btn-ext") as HTMLButtonElement).disabled = !hasExtension();
  $("#no-ext").hidden = hasExtension();
}

function promptHtml(s: ShowState) {
  const r = s.rounds[s.round];
  if (r.game === "prop") return `<img class="prop-img" src="${esc(localUrl(r.image))}" alt="${esc(r.imageAlt)}"><p class="prompt">Caption this!</p>`;
  return `<p class="prompt">“${esc(fillCard(r.template, r.fills))}”</p>`;
}

function nowHtml(s: ShowState): string {
  const r = s.rounds[s.round];
  if (s.phase === "lobby") {
    return `<h3>The show starts soon</h3><div class="headcount"><div class="hc"><span class="n">${s.cast.length}</span><span class="l">player${s.cast.length === 1 ? "" : "s"} in</span></div></div><p class="muted">Keep this page open: each round appears here as it starts.</p>`;
  }
  if (s.phase === "final") {
    const c = s.champion;
    const champ = c
      ? `<div class="winner-burst">${pirateConfetti()}<img class="belt" src="/badges/belt.svg" alt=""><h2>${c.pubkey === me ? "You're tonight's champion! 🏆" : `${esc(live.profile(c.pubkey).name)} is tonight's champion`}</h2><p class="center">${c.points} points${s.prize ? ` · wins ${esc(s.prize)}` : ""} and the ${esc(s.beltName)}</p></div>${c.pubkey === me ? codeBox("🔑 Your winner password, to claim the prize:") : ""}`
      : `<h2>Thanks for playing!</h2>`;
    const pool = s.poolSats ? `<p class="center">💰 Prize pool: ⚡ ${fmtSats(s.poolSats)} sats</p>` : "";
    const patron = s.patron ? `<p class="center">🏴‍☠️ ${s.patron.pubkey === me ? "<b>You</b> win" : `<b>${esc(live.profile(s.patron.pubkey).name)}</b> wins`} the ${esc(s.patchName)} for zapping ⚡${fmtSats(s.patron.sats)}</p>` : "";
    return champ + pool + patron + claimHtml(s);
  }
  if (s.phase === "suggest") {
    const labels = blanksOf(r.template);
    const card = esc(r.template).replace(/\{([^}]+)\}/g, (_m, l) => `<span class="blank">${esc(l)}</span>`);
    const form = `${labels
      .map((l, i) => `<label class="blank-row"><span>${esc(l)}</span><div class="row"><input data-blank="${i}" maxlength="40" placeholder="your idea"></div></label>`)
      .join("")}<button class="btn primary big" id="send-suggest">Send my word</button><p class="small muted">One word each (send again to change it). The host picks one.</p>`;
    return `<h3>Fill in the blank${labels.length > 1 ? "s" : ""}!</h3><div class="hat-card small">${card}</div>${form}<div id="now-cloud" class="now-cloud"></div>`;
  }
  if (s.phase === "spin") {
    const myTurn = me && s.spin?.by === me && (s.spin?.target ?? -1) < 0;
    return `${myTurn ? `<h2 class="center">🎡 It's your spin!</h2><button class="btn primary big spin-btn" id="spin">SPIN THE WHEEL</button>` : `<h3 class="center">🎡 ${esc(r.title)}</h3>`}<div id="now-wheel" class="now-wheel"></div>`;
  }
  if (r.game === "poll" && ["submit", "vote", "counting", "results"].includes(s.phase)) return pollHtml(s);
  if (s.phase === "results") {
    const w = r.winner;
    const e = w ? view!.ranked.find((x) => x.id === w.entryId) : null;
    return w && e
      ? `<div class="winner-burst">${pirateConfetti()}<h2 class="center">🏆 ${w.pubkey === me ? "You won this round!" : `${esc(live.profile(w.pubkey).name)} wins!`}</h2>${r.game === "prop" ? `<img class="prop-img small" src="${esc(localUrl(r.image))}" alt="">` : ""}<p class="joke big-joke">${esc(e.text)}</p><p class="center">${w.points} points</p></div>`
      : `<h2 class="center">No votes this round</h2>`;
  }
  // submit / vote / counting
  const prompt = promptHtml(s);
  if (s.phase === "vote") return `${prompt}<p class="center vote-hint">Vote now! ❤️ <b>+3</b> for your favorite, 👍 <b>+1</b> for any others you like, ⚡ <b>+5</b> for a zap.</p>`;
  if (s.phase === "counting") return `${prompt}<p class="center muted">Counting the votes…</p>`;
  if (!me || !myName()) return `${prompt}<p class="center"><b>Type your name above to play.</b></p>`;
  const mine = myEntries();
  const slots = Array.from({ length: MAX_ENTRIES_EACH }, (_, i) =>
    mine[i]
      ? `<div class="slot done"><span class="slot-n">${i + 1}</span><p class="joke">${esc(mine[i].text)}</p><span class="small muted">🔒</span></div>`
      : `<div class="slot"><span class="slot-n">${i + 1}</span><input id="draft-${i}" maxlength="${entryRules(r).maxChars}" placeholder="${esc(entryRules(r).placeholder)}" enterkeyhint="send"><button class="btn primary" data-post="${i}">Post</button></div>`,
  ).join("");
  return `${prompt}<div class="slots">${slots}</div><p class="small muted center">A few words is plenty. Once posted, an answer can't be changed. Vote on the others below as they come in.</p>
    <p class="center"><button class="btn small" id="copy-ai">🤖 Copy prompt for your AI (optional)</button></p>`;
}

/** The warm-up: one tap on an answer, change it any time until the clock runs out; then the results. */
function pollHtml(s: ShowState) {
  const r = s.rounds[s.round];
  const { question, options } = pollOf(r.template);
  const counts = view!.poll;
  const total = counts.reduce((a, b) => a + b, 0);
  const mine = myPollChoice >= 0 ? myPollChoice : view!.myChoice;
  const head = `<p class="warmup-tag">🔥 Warm-up · just tap an answer · no points</p><p class="prompt">${esc(question)}</p>`;
  if (s.phase === "results") {
    const top = Math.max(1, ...counts);
    return `${head}<div class="poll-results">${options
      .map((o, i) => {
        const pct = total ? Math.round(((counts[i] ?? 0) / total) * 100) : 0;
        return `<div class="poll-bar ${counts[i] === top && total ? "top" : ""} ${i === mine ? "mine" : ""}"><span class="fill" style="width:${pct}%"></span><span class="lbl">${esc(o)}${i === mine ? " (you)" : ""}</span><span class="pct">${pct}%</span></div>`;
      })
      .join("")}</div><p class="small muted center">${total} answered. Next up: the real games!</p>`;
  }
  return `${head}<div class="poll-options">${options
    .map((o, i) => `<button class="poll-opt ${i === mine ? "on" : ""}" data-choice="${i}">${esc(o)}</button>`)
    .join("")}</div><p class="small muted center">${total} answered so far. You can change your answer until time's up.</p>`;
}

let myPollChoice = -1;
let pollFor = "";
async function answerPoll(choice: number) {
  const s = view?.state;
  const r = s?.rounds[s.round];
  if (!s || !r || r.game !== "poll" || s.phase !== "submit") return;
  const key = `${s.showId}:${s.round}`;
  if (pollFor !== key) {
    pollFor = key;
    myPollChoice = -1;
  }
  myPollChoice = choice;
  render();
  try {
    await live.publish(finalizeEvent({ kind: KIND_POLL, created_at: nowSec(), tags: [["e", r.anchorId], ["t", TAG]], content: JSON.stringify({ round: s.round, choice }) }, deviceKey()));
  } catch {
    toast("That didn't go through. Tap again.", "error");
  }
}

function renderCloud(s: ShowState) {
  const el = document.getElementById("now-cloud");
  if (!el) return;
  const labels = blanksOf(s.rounds[s.round].template);
  el.innerHTML = labels
    .map((l, i) => {
      const words = view!.suggestions[i] ?? [];
      return words.length ? `<div class="cloud-mini"><b>${esc(l)}:</b> ${words.slice(0, SUGGESTIONS_SHOWN).map((w) => `<span class="word">${esc(w.word)}${w.count > 1 ? ` ×${w.count}` : ""}</span>`).join("")}</div>` : "";
    })
    .join("");
}

function renderFeed(s: ShowState) {
  const box = $("#feed");
  box.hidden = !(isLive(s) && view!.entries.length);
  if (box.hidden) return;
  const voting = s.phase === "submit" || s.phase === "vote"; // vote as answers come in
  const zapping = voting;
  const r = s.rounds[s.round];
  $("#feed-title").textContent = voting ? `Vote as they come in! ❤️ +3 · 👍 +1 · ⚡ +5 (${view!.entries.length})` : `Answers (${view!.entries.length})`;
  const amounts = s.zapAmounts.filter((a) => a <= MAX_ZAP);
  if (!amounts.includes(amount)) amount = amounts[Math.min(1, amounts.length - 1)] ?? MAX_ZAP;
  const cartoon = r?.game === "prop" && r.image ? `<img class="prop-img feed-prop" src="${esc(localUrl(r.image))}" alt="${esc(r.imageAlt)}">` : "";
  $("#entries").innerHTML =
    cartoon +
    view!.entries
      .map((e) => {
        const own = e.pubkey === me;
        const v = voteOf(e.id);
        const canZap = zapping && !own && (s.demo || live.writerZappable(e) || !!s.poolAddress);
        const votes = own
          ? `<span class="muted small">your answer</span>`
          : voting
            ? `<button class="vote-btn heart ${v === HEART ? "on" : ""}" data-vote="${e.id}" data-pts="${HEART}">❤️ <b>+3</b></button><button class="vote-btn thumb ${v === THUMB ? "on" : ""}" data-vote="${e.id}" data-pts="${THUMB}">👍 <b>+1</b></button>`
            : "";
        const zapBtn = canZap ? `<button class="btn zap small" data-zap="${e.id}" ${busy ? "disabled" : ""}>⚡ Zap <b>+5</b></button>` : "";
        const tips = e.sats ? `<span class="sats">⚡ ${fmtSats(e.sats)}</span>` : "";
        return `<article class="entry ${v ? "voted" : ""}"><p class="joke">${esc(e.text)}</p>
          <footer><span class="who">${avatar(live.profile(e.pubkey), "avatar sm")} ${esc(live.profile(e.pubkey).name)}</span>${tips}${votes}${zapBtn}</footer></article>`;
      })
      .join("") +
    (zapping ? `<p class="small muted zap-note">⚡ Zap = +5 points and sats from any phone wallet: ${amounts.map((a) => `<button class="chip-btn ${a === amount ? "on" : ""}" data-amt="${a}">${fmtSats(a)}</button>`).join("")} sats</p>` : "");
}

function renderScoreboard(s: ShowState) {
  const box = $("#scoreboard");
  const rows = view!.standings.slice(0, 8);
  box.hidden = !rows.length || s.phase === "lobby";
  if (box.hidden) return;
  box.innerHTML = `<span class="sb-title">🏆 Scoreboard</span>${rows
    .map((row, i) => `<span class="sb-row ${row.pubkey === me ? "me" : ""} ${i === 0 ? "lead" : ""}"><b>${i + 1}</b> ${esc(live.profile(row.pubkey).name)} <span class="sats">${row.points} pts</span></span>`)
    .join("")}${view!.poolSats ? `<span class="sb-row pool">💰 Prize pool ⚡${fmtSats(view!.poolSats)}</span>` : ""}`;
}

/** The optional extras: a Lightning address to get zapped, a wallet for one-tap zaps, Nostr login. */
function renderExtras(s: ShowState) {
  const body = $("#extras-body");
  const addr = myAddress();
  const check = addrChecks.get(addr);
  const connected = bc?.isConnected() ?? false;
  const nostr = !!signer && signer.kind !== "guest";
  const key = [me, addr, JSON.stringify(check ?? null), connected, nostr, s.demo].join("|");
  if (body.dataset.key === key || document.activeElement?.id === "address-input") return;
  body.dataset.key = key;
  const addrNote = !addr
    ? `Add one and zaps on your jokes go straight to you.${s.poolAddress ? " Without one, they go to the prize pool." : ""}`
    : check && !check.ok && check.reason !== "unreachable"
      ? `⚠️ ${esc(addressProblem(addr, check.reason))}`
      : `Zaps on your jokes go to ${esc(addr)}.`;
  body.innerHTML = `
    <div class="extra"><b>Get zapped:</b> your Lightning address
      <div class="row"><input id="address-input" inputmode="email" autocomplete="off" placeholder="you@wallet.com" value="${esc(addr)}"><button class="btn" id="address-save">Save</button></div>
      <p class="small muted">${addrNote}</p></div>
    ${s.demo ? "" : `<div class="extra"><b>Zap with one tap:</b> ${connected ? `wallet connected ✅ <button class="link" id="wallet-off">disconnect</button>` : `<button class="btn small" id="wallet-on">Connect a wallet</button><p class="small muted">Or skip it: every zap shows a QR you can scan with any phone wallet.</p>`}</div>`}
    <div class="extra"><b>Nostr:</b> ${nostr ? `logged in ✅ <button class="link" id="logout">log out</button>` : `<button class="link" id="open-nostr-2">log in with Nostr</button> to post under your Nostr name`}</div>`;
}

/** The address zaps to this player's answers go to. */
function myAddress() {
  return read(ADDR) || myLud16;
}

async function checkAddress(addr: string): Promise<AddressCheck> {
  const known = addrChecks.get(addr);
  if (known?.ok || (known && known.reason !== "unreachable")) return known;
  const c: AddressCheck = await fetch(`/api/address?ln=${encodeURIComponent(addr)}`, { signal: AbortSignal.timeout(20_000) })
    .then((r) => (r.ok ? r.json() : { ok: false, reason: "unreachable" }))
    .catch(() => ({ ok: false, reason: "unreachable" }));
  addrChecks.set(addr, c);
  return c;
}

async function saveAddress() {
  const input = $("#address-input") as HTMLInputElement;
  const v = input.value.trim();
  input.blur();
  if (v && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) return toast("That doesn't look like a Lightning address (name@domain)", "error");
  if (v) {
    const c = await checkAddress(v);
    if (!c.ok && c.reason !== "unreachable") return toast(addressProblem(v, c.reason), "error");
  }
  write(ADDR, v);
  myLud16 = v;
  joinedFor = "";
  toast(v ? "Saved. Zaps on your jokes go there." : "Cleared", "ok");
  render();
}

/** Copies text on every phone browser we can (some in-app browsers have no clipboard API). */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* try the old way */
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;font-size:16px";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

function localUrl(url: string) {
  try {
    const u = new URL(url);
    return u.pathname.startsWith("/props/") ? u.pathname : url;
  } catch {
    return url;
  }
}

function wire() {
  $("#join-go").onclick = () => void join();
  ($("#join-name") as HTMLInputElement).addEventListener("keydown", (ev) => ev.key === "Enter" && void join());
  $("#rename").onclick = () => {
    renaming = true;
    ($("#join-name") as HTMLInputElement).value = myName();
    render();
    ($("#join-name") as HTMLInputElement).focus();
  };
  $("#btn-ext").onclick = () => void useSigner(extensionSigner());
  $("#btn-bunker").onclick = async () => {
    try {
      await useSigner(await bunkerFromInput(($("#bunker-input") as HTMLInputElement).value));
    } catch (e) {
      toast((e as Error).message, "error");
    }
  };
  $("#login-close").onclick = () => {
    loginOpen = false;
    render();
  };
  document.addEventListener("keydown", (ev) => {
    const id = (ev.target as HTMLElement).id ?? "";
    if (ev.key === "Enter" && id.startsWith("draft-")) void postEntry(Number(id.slice(6)));
  });
  document.addEventListener("click", (ev) => {
    const t = ev.target as HTMLElement;
    if (t.closest("#open-nostr, #open-nostr-2")) {
      loginOpen = true;
      render();
      $("#login").scrollIntoView({ behavior: "smooth", block: "start" });
    }
    if (t.closest("#logout, #leave")) logout();
    if (t.closest("#send-suggest")) void sendSuggestions();
    if (t.closest("#spin")) void spinWheel();
    const choice = t.closest("[data-choice]") as HTMLElement | null;
    if (choice) void answerPoll(Number(choice.dataset.choice));
    const post = t.closest("[data-post]") as HTMLElement | null;
    if (post) void postEntry(Number(post.dataset.post));
    const amt = t.closest("[data-amt]") as HTMLElement | null;
    if (amt) {
      amount = Number(amt.dataset.amt);
      render();
    }
    const vb = t.closest("[data-vote]") as HTMLElement | null;
    const ve = vb && view?.entries.find((e) => e.id === vb.dataset.vote);
    if (vb && ve) void vote(ve, Number(vb.dataset.pts));
    const z = t.closest("[data-zap]") as HTMLElement | null;
    const entry = z && view?.entries.find((e) => e.id === z.dataset.zap);
    if (entry) void zap(entry);
    if (t.closest("#wallet-on")) void loadBC().then((lib) => lib.launchModal());
    if (t.closest("#wallet-off")) bc?.disconnect();
    if (t.closest("#address-save")) void saveAddress();
    if (t.closest("#claim-badge") && view?.state) {
      write("whosezap.badgeClaim", JSON.stringify({ showId: view.state.showId, titles: myTitles(view.state) }));
      loginOpen = true;
      render();
      $("#login").scrollIntoView({ behavior: "smooth", block: "start" });
    }
    const av = t.closest("[data-avatar]") as HTMLElement | null;
    if (av && !takenAvatars().has(Number(av.dataset.avatar))) {
      write(`whosezap.avatar.${me}`, av.dataset.avatar!);
      pickingAvatar = false;
      joinedFor = "";
      render();
    }
    if (t.closest("#change-avatar")) {
      if (takenAvatars().size >= AVATARS) return void toast("All the avatars are taken: you've got the ship", "info");
      pickingAvatar = true;
      render();
    }
    if (t.closest("#copy-ai")) {
      const s = view?.state;
      const r = s?.rounds[s.round];
      if (r) void copyText(aiBrief(r)).then((ok) => (ok ? toast("Copied. Paste it into your AI, then post the best answer.", "ok") : window.prompt("Copy this prompt:", aiBrief(r))));
    }
  });
}

function showDebugLog() {
  const box = document.createElement("pre");
  box.className = "debug-log";
  document.body.appendChild(box);
  const draw = () => {
    try {
      box.textContent = "Login log (from ?debug=1)\n" + (JSON.parse(localStorage.getItem("whosezap.loginLog") || "[]") as string[]).join("\n");
    } catch {
      /* ignore */
    }
  };
  draw();
  setInterval(draw, 1000);
}

main().catch((e) => {
  document.body.innerHTML = `<p style="padding:24px">Couldn't reach the show: ${esc((e as Error).message)}. Reload to try again.</p>`;
});
