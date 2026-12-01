// A real test match against a running server: real Lightning (Alby sandbox wallets from
// faucet.nwc.dev), real relays, real browsers, every way of joining and paying.
//   TARGET=https://95-216-195-199.sslip.io HOST_TOKEN=... CHROME=... tsx test/live-match.mjs
// It resets the show before and after (host "new show"), so don't run it during a real show.
//
// Contestants: P1 extension login (NIP-07) · P2 Quick play, pays with a WebLN extension ·
//              P3 Quick play, pays by QR (external wallet) · P4 extension, NWC wallet.
// Audience:    A1 no login, NWC wallet · A2 no login, pays by QR.
import { chromium } from "playwright";
import { mkdirSync } from "node:fs";
import WebSocket from "ws";
import { NWCClient } from "@getalby/sdk/nwc";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { SimplePool, useWebSocketImplementation } from "nostr-tools/pool";

class Q extends WebSocket { constructor(...a) { super(...a); this.on("error", () => {}); } }
useWebSocketImplementation(Q);
const T = process.env.TARGET ?? "https://95-216-195-199.sslip.io";
const H = { "x-host-token": process.env.HOST_TOKEN ?? "", "Content-Type": "application/json" };
const out = "test-results/live";
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (m) => console.log(`  ✓ ${m}`);
const hostApi = async (p, b = {}) => {
  const r = await (await fetch(`${T}/api/host/${p}`, { method: "POST", headers: H, body: JSON.stringify(b) })).json();
  if (r.error) throw new Error(`host ${p}: ${r.error}`);
  return r;
};
const faucet = async (sats) => {
  for (let i = 0; i < 5; i++) {
    const r = await fetch(`https://faucet.nwc.dev?balance=${sats}`, { method: "POST" });
    if (r.ok) return (await r.text()).trim();
    await sleep(2000);
  }
  throw new Error("faucet unavailable");
};
const state = async () => {
  const snap = await (await fetch(`${T}/api/snapshot`)).json();
  return JSON.parse(snap.events.find((e) => e.kind === 31950).content);
};
const until = async (what, fn, ms = 30000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await sleep(800);
  }
  throw new Error(`timed out: ${what}`);
};

const cfg = await (await fetch(`${T}/api/config`)).json();
const relays = [`${T.replace("http", "ws")}/relay`, ...cfg.publicRelays];
const pool = new SimplePool();
const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
const errors = [];
const wallets = [];

/** A browser player. `key` → NIP-07 extension; `webln`/`nwc` → wallet; else pays by QR. */
async function player(name, { key, nwc, webln, mobile } = {}) {
  const ctx = await browser.newContext(mobile ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : { viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(`${name}: ${e.message}`));
  page.on("dialog", (d) => d.accept());
  const p = { name, page, toasts: [], paid: 0 };
  page.on("console", (m) => m.type() === "error" && !/WebSocket|Failed to load resource|fonts\.g/.test(m.text()) && errors.push(`${name} console: ${m.text()}`));
  if (key) {
    await page.exposeFunction("__sign", (t) => finalizeEvent(t, key));
    await page.addInitScript((pk) => {
      window.nostr = { getPublicKey: async () => pk, signEvent: (t) => window.__sign(t) };
    }, getPublicKey(key));
  }
  if (webln) {
    await page.exposeFunction("__pay", async (pr) => ({ preimage: (await webln.payInvoice({ invoice: pr })).preimage }));
    await page.addInitScript(() => {
      window.webln = { enabled: true, enable: async () => {}, getInfo: async () => ({ node: { alias: "test-extension" }, methods: ["sendPayment"] }), sendPayment: (pr) => window.__pay(pr) };
      localStorage.setItem("bc:config", JSON.stringify({ connectorName: "Extension", connectorType: "extension.generic" }));
    });
  }
  if (nwc) await page.addInitScript((url) => localStorage.setItem("bc:config", JSON.stringify({ connectorName: "NWC", connectorType: "nwc.generic", nwcUrl: url })), nwc);
  // QR path: an "external wallet" pays whatever invoice the page shows.
  p.qrWallet = !nwc && !webln ? null : undefined;
  page.on("response", async (res) => {
    if (p.qrWallet === undefined || !/generate-invoice|callback/.test(res.url())) return;
    const body = await res.text().catch(() => "");
    const pr = body.match(/ln(bc|tb|bcrt)[0-9a-z]+/i)?.[0];
    if (pr && p.qrWallet) {
      await sleep(1500); // a person scanning the QR
      await p.qrWallet.payInvoice({ invoice: pr }).catch((e) => errors.push(`${name} QR pay: ${e.message}`));
    }
  });
  await page.goto(`${T}/play`);
  await page.waitForSelector("#now h3", { timeout: 30000 });
  return p;
}

async function quickPlay(p, name, lud16) {
  await p.page.click("#login-btn");
  await p.page.fill("#qp-name", name);
  await p.page.fill("#qp-addr", lud16);
  await p.page.click("#qp-go");
  await p.page.waitForSelector("#login", { state: "hidden", timeout: 30000 });
}
async function extensionLogin(p) {
  await p.page.click("#login-btn");
  await p.page.click("#btn-ext");
  await p.page.waitForSelector("#login", { state: "hidden", timeout: 30000 });
}
async function post(p, text) {
  await p.page.waitForSelector("#post", { timeout: 30000 });
  await p.page.fill("#draft", text);
  await p.page.click("#post");
  await p.page.waitForFunction(() => [...document.querySelectorAll(".toast")].some((t) => /You're in|Too late|spots|hasn't taken/.test(t.textContent)), null, { timeout: 30000 });
  return p.page.evaluate(() => [...document.querySelectorAll(".toast")].map((t) => t.textContent).join(" | "));
}
async function zap(p, text, sats) {
  await p.page.click(`[data-amt="${sats}"]`);
  await p.page.waitForFunction((t) => [...document.querySelectorAll("#entries article")].some((a) => a.querySelector(".joke")?.textContent === t && a.querySelector("[data-zap]")), text, { timeout: 30000 });
  await p.page.evaluate((t) => [...document.querySelectorAll("#entries article")].find((a) => a.querySelector(".joke")?.textContent === t).querySelector("[data-zap]").click(), text);
  await p.page.waitForFunction(() => [...document.querySelectorAll(".toast")].some((t) => /sats zapped|Can't zap|Wallet:/.test(t.textContent)), null, { timeout: 60000 });
  return p.page.evaluate(() => [...document.querySelectorAll(".toast")].map((t) => t.textContent).join(" | "));
}

let original;
try {
  console.log(`Live match against ${T}`);
  const [w1, w2, w3, w4, wA1, wA2, wP2pay, wP3pay] = await Promise.all([faucet(10), faucet(10), faucet(10), faucet(2000), faucet(2000), faucet(2000), faucet(2000), faucet(2000)]);
  const nwcs = [w1, w2, w3, w4, wA1, wA2, wP2pay, wP3pay].map((u) => new NWCClient({ nostrWalletConnectUrl: u }));
  wallets.push(...nwcs);
  const lud = nwcs.map((n) => n.lud16);
  step(`8 sandbox wallets (${lud.slice(0, 4).join(", ")})`);

  const before = await state();
  original = before.rounds[0];
  await hostApi("new");
  await hostApi("round", { index: 0, patch: { submitSeconds: 25, voteSeconds: 90 } });

  // Extension players have a real Nostr profile with their own Lightning address.
  const [k1, k4] = [generateSecretKey(), generateSecretKey()];
  // P4 has a Nostr account with no profile at all: just an npub.
  for (const [k, name, l] of [[k1, "P1 Extension", lud[0]]]) {
    await Promise.any(pool.publish(relays, finalizeEvent({ kind: 0, created_at: Math.floor(Date.now() / 1000), tags: [], content: JSON.stringify({ name, lud16: l }) }, k)));
  }
  const P1 = await player("P1", { key: k1 });
  const P2 = await player("P2", { webln: nwcs[6], mobile: true });
  const P3 = await player("P3", {});
  P3.qrWallet = nwcs[7];
  const P4 = await player("P4", { key: k4, nwc: w4 });
  const A1 = await player("A1", { nwc: wA1, mobile: true });
  const A2 = await player("A2", {});
  const A3 = await player("A3", { mobile: true }); // phone, no wallet connected
  A2.qrWallet = nwcs[5];
  await extensionLogin(P1);
  await quickPlay(P2, "P2 QuickPlay", lud[1]);
  await quickPlay(P3, "P3 QuickPlay", lud[2]);
  await extensionLogin(P4);
  step("logged in: 2 by extension, 2 by Quick play; 3 audience members with no login");
  // Laptop players without a connected wallet choose to pay by scanning QR codes.
  for (const p of [P1, P3, A2]) await p.page.click('[data-act="pay-by-qr"]');
  // With all three connected (addresses verified by the server), each player takes a seat.
  // P4 only has an npub, so they're asked for a handle; everyone else is seated automatically.
  await P4.page.waitForSelector("#seat-name", { timeout: 30000 });
  await P4.page.fill("#seat-name", "P4 Extension");
  await P4.page.click("#take-seat");
  for (const p of [P1, P2, P3, P4]) {
    await p.page.waitForSelector("#aboard.complete", { timeout: 40000 }).catch(async () => { throw new Error(`${p.name} not seated: ${await p.page.textContent("#aboard")}`); });
  }
  const seated = await state();
  if (seated.cast.length !== 4) throw new Error(`expected 4 in the cast, got ${seated.cast.length}`);
  if (await A3.page.isVisible("#take-seat")) throw new Error("a phone with nothing connected shouldn't be offered a seat");
  const names = seated.cast.map((c) => c.name).sort().join(", ");
  if (names !== "P1 Extension, P2 QuickPlay, P3 QuickPlay, P4 Extension") throw new Error(`seat names: ${names}`);
  step(`4 contestants seated automatically under their Nostr names (handle only for the npub-only account)`);
  await P2.page.screenshot({ path: `${out}/phone-aboard.png`, fullPage: true });
  await A3.page.screenshot({ path: `${out}/phone-audience-steps.png`, fullPage: true });
  if (await A3.page.isVisible('[data-act="pay-by-qr"]')) throw new Error("phones shouldn't be offered QR (they can't scan their own screen)");
  step("phones aren't offered the QR option");

  await hostApi("suggest", { index: 0 });
  await hostApi("fill", { index: 0, blank: 0, word: "Narnia" });
  await hostApi("start", { index: 0 });
  await hostApi("add-time", { seconds: 30 });
  const jokes = ["P1: Narnia adopts bitcoin, wardrobe now cold storage", "P2: Aslan demands lightning, accepts no IOUs", "P3: White Witch caught printing Turkish Delight", "P4: Faun opens first node behind the lamppost"];
  const r1 = await post(P1, jokes[0]);
  const r2 = await post(P2, jokes[1]);
  const r3 = await post(P3, jokes[2]);
  await sleep(Math.max(0, (await state()).rounds[0].startedAt + 32_000 - Date.now())); // after the original 25 s
  const r4 = await post(P4, jokes[3]);
  for (const [n, r] of [["P1", r1], ["P2", r2], ["P3", r3], ["P4 (in added time)", r4]]) if (!/You're in/.test(r)) throw new Error(`${n} entry not accepted: ${r}`);
  step("all 4 entries accepted, including one posted during added time");
  await A1.page.screenshot({ path: `${out}/audience-submit.png`, fullPage: true });

  await hostApi("skip"); // → vote
  await until("vote phase", async () => (await state()).phase === "vote");
  const self = await P4.page.evaluate((t) => {
    const a = [...document.querySelectorAll("#entries article")].find((x) => x.querySelector(".joke")?.textContent === t);
    return a && !a.querySelector("[data-zap]");
  }, jokes[3]);
  if (!self) throw new Error("P4 should not get a zap button on their own entry");
  step("no zap button on your own entry");

  const zaps = [
    [A1, jokes[0], 100, "audience, NWC wallet"],
    [A2, jokes[1], 21, "audience, QR"],
    [P2, jokes[0], 500, "contestant, WebLN extension"],
    [P3, jokes[3], 100, "contestant, QR"],
    [P4, jokes[1], 21, "contestant, NWC wallet"],
  ];
  await A3.page.evaluate((t) => [...document.querySelectorAll("#entries article")].find((a) => a.querySelector(".joke")?.textContent === t)?.querySelector("[data-zap]")?.click(), jokes[0]);
  await A3.page.waitForFunction(() => [...document.querySelectorAll(".toast")].some((t) => /Step 3/.test(t.textContent)), null, { timeout: 10000 });
  step("a phone with no wallet is pointed to step 3 instead of a dead-end QR");
  for (const [p, text, sats, how] of zaps) {
    const t = await zap(p, text, sats);
    if (!/sats zapped/.test(t)) throw new Error(`${p.name} (${how}) zap failed: ${t}`);
    step(`${p.name} zapped ${sats} (${how})`);
  }
  await A1.page.screenshot({ path: `${out}/audience-vote.png`, fullPage: true });

  await hostApi("skip"); // → counting → results
  const done = await until("results", async () => { const s = await state(); return s.phase === "results" && s; }, 40000);
  const w = done.rounds[0].winner;
  if (w?.pubkey !== getPublicKey(k1) || w.sats !== 600) throw new Error(`expected P1 to win with 600 sats, got ${JSON.stringify(w)}`);
  step(`winner P1 with ${w.sats} sats (audience 100 + contestant 500)`);
  // 2 test audience members with wallets; real visitors on the live server may add to it, but the
  // 4 contestants (who also connected wallets) must never be counted.
  if (done.audienceCount < 2 || done.audienceCount >= 6) throw new Error(`audience should be the people with wallets minus the cast, got ${done.audienceCount}`);
  const sb = done.cast.map((c) => c.name).join(", ");
  step(`audience count ${done.audienceCount} (contestants not counted); cast: ${sb}`);
  const totals = done.zapperTotals ?? {};
  step(`eye-patch race: ${Object.values(totals).sort((a, b) => b - a).join(", ")} sats`);
  await A2.page.screenshot({ path: `${out}/audience-results.png`, fullPage: true });
  console.log("Live match passed.");
} catch (e) {
  console.error("Live match FAILED:", e.message);
  process.exitCode = 1;
} finally {
  if (errors.length) console.error("Page errors:\n  " + errors.join("\n  "));
  await browser.close();
  for (const w of wallets) w.close();
  pool.close(relays);
  try {
    await hostApi("new");
    if (original) await hostApi("round", { index: 0, patch: { submitSeconds: original.submitSeconds, voteSeconds: original.voteSeconds } });
  } catch (e) {
    console.error("reset failed:", e.message);
  }
  process.exit();
}
