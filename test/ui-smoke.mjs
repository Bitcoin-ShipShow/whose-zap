// Browser smoke test: a whole demo show (finish-the-line card, Things You Can Say,
// World's Worst) played through relays in headless Chromium. Screenshots in test-results/.
// Run: npm run test:ui   (CHROME=/path/to/chrome if Playwright's own browser isn't installed)
import { chromium } from "playwright";
import { mkdirSync } from "node:fs";
import jsQR from "jsqr";
import { PNG } from "pngjs";
import { startServer } from "./helpers.ts";

const out = "test-results";
mkdirSync(out, { recursive: true });
const PUBLIC = "http://10.255.255.1:9"; // unreachable on purpose: pages must work over whatever address the browser used
const srv = await startServer({ DEMO: "1", RELAYS: "", PUBLIC_URL: PUBLIC });
const U = srv.url;
const H = { "x-host-token": "hostpw", "Content-Type": "application/json" };
const hostApi = (p, b = {}) => fetch(`${U}/api/host/${p}`, { method: "POST", headers: H, body: JSON.stringify(b) }).then((r) => r.json());
const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
const errors = [];
const watch = (page, name) => {
  page.on("pageerror", (e) => errors.push(`${name}: ${e.message}`));
  page.on("console", (m) => m.type() === "error" && !/NETWORK_IO_SUSPENDED|INTERNET_DISCONNECTED|fonts\.g|WebSocket connection to .wss?:|WebSocket is already in CLOSING|Failed to load resource/.test(m.text()) && errors.push(`${name} console: ${m.text()}`));
  page.on("dialog", (d) => d.accept());
};
const step = (m) => console.log(`  ✓ ${m}`);
const phase = (page, ph, timeout = 30000) => page.waitForFunction((p) => document.body.dataset.phase === p, ph, { timeout });
const nowHas = (page, sel, timeout = 20000) => page.waitForSelector(`#now ${sel}`, { timeout });

/** Screenshots a QR code and decodes it, like a phone camera would. */
async function readQr(page, selector) {
  const el = await page.waitForSelector(selector);
  await page.waitForFunction((s) => { const i = document.querySelector(s); return i && i.complete && i.naturalWidth > 0; }, selector);
  const png = PNG.sync.read(await el.screenshot());
  return jsQR(new Uint8ClampedArray(png.data), png.width, png.height)?.data ?? null;
}

async function playGame(desk, audience, board, idx, entryText) {
  // Writing: two answer slots; each locks once posted.
  await desk.waitForSelector("#draft-0", { timeout: 15000 });
  await desk.fill("#draft-0", entryText);
  await desk.click('[data-post="0"]');
  await desk.waitForSelector(".slot.done", { timeout: 15000 });
  if (!(await desk.isVisible("#draft-1"))) throw new Error("the second answer slot should stay open");
  await desk.fill("#draft-1", `${entryText} (again)`);
  await desk.click('[data-post="1"]');
  await desk.waitForFunction(() => document.querySelectorAll(".slot.done").length === 2, null, { timeout: 15000 });
  await board.waitForTimeout(1500);
  await board.screenshot({ path: `${out}/board-game${idx + 1}-write.png` });
  // Voting is open while answers are still being written.
  await audience.waitForFunction((t) => [...document.querySelectorAll("#entries article")].some((a) => a.querySelector(".joke")?.textContent === t && a.querySelector("[data-pts='1']")), entryText, { timeout: 20000 });
  if ((await board.evaluate(() => document.body.dataset.phase)) !== "submit") throw new Error("expected to still be writing");
  await hostApi("skip"); // → voting
  await phase(board, "vote");
  // The phone (no name typed: voting needs nothing) hearts the player's answer and thumbs another.
  await audience.waitForFunction((t) => [...document.querySelectorAll("#entries article")].some((a) => a.querySelector(".joke")?.textContent === t && a.querySelector("[data-pts='3']")), entryText, { timeout: 20000 });
  await audience.evaluate((t) => [...document.querySelectorAll("#entries article")].find((a) => a.querySelector(".joke")?.textContent === t).querySelector("[data-pts='3']").click(), entryText);
  await audience.evaluate((t) => [...document.querySelectorAll("#entries article")].find((a) => a.querySelector(".joke")?.textContent === `${t} (again)`).querySelector("[data-pts='1']").click(), entryText);
  await audience.waitForSelector(".vote-btn.heart.on", { timeout: 10000 });
  if (await desk.evaluate((t) => !![...document.querySelectorAll("#entries article")].find((a) => a.querySelector(".joke")?.textContent === t)?.querySelector("[data-vote]"), entryText)) throw new Error("no vote buttons on your own answer");
  await board.waitForTimeout(2500);
  await board.screenshot({ path: `${out}/board-game${idx + 1}.png` });
  await audience.screenshot({ path: `${out}/phone-game${idx + 1}.png`, fullPage: true });
  await hostApi("skip"); // → counting
  await phase(board, "counting");
  await hostApi("skip");
  await phase(board, "results", 25000);
  const st = JSON.parse((await (await fetch(`${U}/api/snapshot`)).json()).events.find((e) => e.kind === 31950).content);
  await board.waitForTimeout(800);
  await board.screenshot({ path: `${out}/board-results${idx + 1}.png` });
  if (await desk.isVisible("#pw-sheet")) throw new Error("round winners shouldn't get the password pop-up; only the night's champion");
  return st.rounds[idx];
}

try {
  const board = await (await browser.newContext({ viewport: { width: 1920, height: 1080 } })).newPage();
  watch(board, "board");
  await board.goto(`${U}/board`);
  await phase(board, "lobby");
  const lobbyQr = await readQr(board, ".qr-big");
  if (lobbyQr !== `${PUBLIC}/play`) throw new Error(`board QR decodes to ${lobbyQr}`);
  step("the board's QR code scans to the play page");
  const hostPage = await (await browser.newContext({ viewport: { width: 1400, height: 1100 } })).newPage();
  watch(hostPage, "host");
  await hostPage.goto(`${U}/host`);
  await hostPage.fill("#host-pass", "hostpw");
  await hostPage.click("#login-form button");
  await hostPage.waitForSelector("#lineup .round-card");

  const desk = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  watch(desk, "desktop");
  await desk.goto(`${U}/play`);
  await desk.waitForSelector("#howto[open] .howto");
  await desk.waitForSelector("#join:not([hidden])");
  await desk.screenshot({ path: `${out}/play-landing.png`, fullPage: true });
  await desk.fill("#join-name", "Captain Tester");
  await desk.click("#join-go");
  // Then they pick an avatar from a grid of 15.
  await desk.waitForSelector("#avatar-pick:not([hidden]) [data-avatar]", { timeout: 15000 });
  if ((await desk.$$("#avatar-grid [data-avatar]")).length !== 15) throw new Error("expected 15 avatars");
  await desk.screenshot({ path: `${out}/play-avatar-pick.png`, fullPage: true });
  await desk.click('[data-avatar="2"]');
  await desk.waitForSelector("#avatar-pick", { state: "hidden" });
  await desk.waitForFunction(() => document.querySelector("#who img")?.getAttribute("src") === "/avatars/2.svg", null, { timeout: 15000 });

  await desk.waitForSelector("#join", { state: "hidden" });
  await desk.waitForFunction(() => document.querySelector("#who")?.textContent?.includes("Captain Tester"), null, { timeout: 15000 });
  await board.waitForFunction(() => /1 playing/.test(document.querySelector("#standings")?.textContent ?? ""), null, { timeout: 15000 });
  step("a player types a name and is in: no login, no wallet (the board counts them)");

  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const audience = await phoneCtx.newPage();
  watch(audience, "audience");
  await audience.goto(`${U}/play`);
  await audience.waitForSelector("#now h3");
  step("an audience member opens the page on a phone without logging in");
  await hostApi("bots/add", { count: 6 });
  await hostApi("bots/active", { on: true });

  // ── Warm-up ── a one-tap poll, no points, to get everyone into the rhythm.
  await hostPage.waitForSelector('[data-act="start"][data-i="0"]:not([disabled])');
  await hostPage.click('[data-act="start"][data-i="0"]');
  await phase(board, "submit");
  await nowHas(audience, ".poll-opt");
  await audience.click('.poll-opt[data-choice="2"]');
  await audience.waitForSelector('.poll-opt.on[data-choice="2"]');
  await board.waitForFunction(() => /[1-9]\d* answered/.test(document.querySelector(".poll-count")?.textContent ?? ""), null, { timeout: 15000 });
  await board.screenshot({ path: `${out}/board-warmup.png` });
  await audience.screenshot({ path: `${out}/phone-warmup.png` });
  await hostApi("skip");
  await phase(board, "results");
  const warm = JSON.parse((await (await fetch(`${U}/api/snapshot`)).json()).events.find((e) => e.kind === 31950).content).rounds[0];
  if (!(warm.pollCounts?.[2] >= 1)) throw new Error(`warm-up should count the phone's answer, got ${JSON.stringify(warm.pollCounts)}`);
  await board.waitForTimeout(600);
  await board.screenshot({ path: `${out}/board-warmup-results.png` });
  step(`warm-up poll: phones tap an answer, the board fills live, results ${JSON.stringify(warm.pollCounts)}, no points`);

  // ── Game 1 ──
  // Each round opens with the card wheel: cards zip by on the board and phones, then one lands.
  await hostPage.waitForSelector('[data-act="wheel"][data-i="1"]');
  await hostPage.click('[data-act="wheel"][data-i="1"]');
  await phase(board, "spin");
  await nowHas(audience, ".now-wheel .reel-card");
  await hostPage.waitForSelector('[data-act="spin"][data-i="1"]');
  await hostPage.click('[data-act="spin"][data-i="1"]');
  await board.waitForSelector(".wheel.cards.done", { timeout: 25000 });
  await audience.waitForSelector("#now .wheel.cards.done", { timeout: 25000 });
  await board.screenshot({ path: `${out}/board-card-wheel.png` });
  await audience.screenshot({ path: `${out}/phone-card-wheel.png` });
  step("the card wheel spins on the board and phones and lands on the round's prompt");
  // The phone drops its connection (like switching to ChatGPT) while the game starts…
  await phoneCtx.setOffline(true);
  await hostPage.waitForSelector('[data-act="start"][data-i="1"]:not([disabled])');
  await hostPage.click('[data-act="start"][data-i="1"]');
  await phase(board, "submit");
  await audience.waitForTimeout(1500);
  await phoneCtx.setOffline(false);
  // …and catches up by itself, no refresh.
  await nowHas(audience, ".prompt", 15000);
  step("a phone that lost its connection catches up without a refresh");
  const g1 = await playGame(desk, audience, board, 1, "A McSatoshi Happy Meal: comes with a seed phrase");
  if (!g1.winner || g1.winner.points < 3) throw new Error(`the hearted answer should win with points, got ${JSON.stringify(g1.winner)}`);
  step(`game 1: two answers posted and locked, a phone voted ❤️ +3 / 👍 +1, winner on ${g1.winner.points} points`);

  // ── Game 2 ──
  await hostPage.waitForSelector('[data-act="start"][data-i="2"]:not([disabled])');
  await hostPage.click('[data-act="start"][data-i="2"]');
  await phase(board, "submit");
  await playGame(desk, audience, board, 2, "We're still early");
  step("game 2: Things You Can Say…");

  // ── Game 3 ──
  await hostPage.waitForSelector('[data-act="start"][data-i="3"]:not([disabled])');
  await hostPage.click('[data-act="start"][data-i="3"]');
  await phase(board, "submit");
  await playGame(desk, audience, board, 3, "A tattoo of your seed phrase. On your back.");
  step("game 3: World's Worst");

  const fin = await hostApi("finish");
  if (fin.error) throw new Error(`finish failed: ${fin.error}`);
  await phase(board, "final");
  await nowHas(audience, "h2");
  await board.waitForTimeout(900);
  await board.screenshot({ path: `${out}/board-final.png` });
  await audience.screenshot({ path: `${out}/phone-final.png`, fullPage: true });
  // Only the night's champion is shown their winner password, at the end.
  await desk.waitForTimeout(1500);
  const champ = /You're tonight's champion/.test((await desk.textContent("#now")) ?? "");
  if (champ !== (await desk.isVisible("#pw-sheet"))) throw new Error("the winner password should pop up for the champion only");
  if (champ) {
    // The champion says where to send the prize; only the host page sees it.
    await desk.fill("#prize-addr", "hello@getalby.com");
    await desk.click('[data-prize="address"]');
    await desk.waitForSelector("#prize-done:not([hidden])", { timeout: 20000 });
    await hostPage.waitForFunction(() => /prize: ⚡ hello@getalby\.com/.test(document.querySelector("#cast")?.textContent ?? ""), null, { timeout: 15000 });
    await desk.screenshot({ path: `${out}/phone-champion-popup.png` });
    // Changed their mind: donate it instead. The host sees the latest choice.
    await desk.click('[data-prize="donate"]');
    await hostPage.waitForFunction(() => /prize: 🎁 Donate it to HiveTalk/.test(document.querySelector("#cast")?.textContent ?? ""), null, { timeout: 15000 });
    if ((await (await fetch(`${U}/api/snapshot`)).text()).includes("hello@getalby.com")) throw new Error("the prize address must stay private");
  }
  step(`show ends with a champion, on the board and on phones${champ ? " (champion gets their winner password and gives a prize address, seen only by the host)" : ""}`);
} catch (e) {
  console.error(srv.log().split("\n").filter((l) => /error|\[show\]|unhandled|uncaught/i.test(l)).slice(-20).join("\n"));
  throw e;
} finally {
  await browser.close();
  await srv.stop();
}
if (errors.length) {
  console.error("Page errors:\n" + errors.join("\n"));
  process.exit(1);
}
console.log("UI smoke test passed.");
