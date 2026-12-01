// Reproduces the iPhone signer-app login: the page loses its connection while the user
// approves in the signer app, then must finish logging in when it comes back.
// Run: tsx test/ui-signer.mjs   (CHROME=/path/to/chrome if needed)
import { chromium } from "playwright";
import { startServer } from "./helpers.ts";
import { runSigner } from "./fake-signer.mjs";

const srv = await startServer({ RELAYS: "" });
const U = srv.url;
const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
const step = (m) => console.log(`  ✓ ${m}`);
const errors = [];
let signer;

async function scenario(name, reload) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(`${name}: ${e.message}`));
  await page.goto(`${U}/play?debug=1`);
  await page.click("#open-nostr");
  await page.waitForSelector("#open-signer");
  const href = await page.getAttribute("#open-signer", "href");
  const uri = new URL(href);
  if (!uri.searchParams.get("callback")?.includes("/play?signer=back")) throw new Error("same-device link is missing Primal's callback");
  if (uri.searchParams.get("name") !== "Whose Zap Is It Anyway?") throw new Error(`signer sees the wrong app name: ${uri.searchParams.get("name")}`);
  if (!uri.searchParams.get("perms")?.includes("sign_event:1")) throw new Error("perms don't cover posting entries");
  // The user taps "Open signer": iOS backgrounds the browser and kills its sockets.
  await ctx.setOffline(true);
  await page.waitForTimeout(1500);
  // They approve in the signer app while the browser is offline.
  signer = await runSigner(href, () => {});
  await page.waitForTimeout(1500);
  if (reload) {
    // Some browsers reload the page when you come back (or Primal's callback opens it fresh).
    await ctx.setOffline(false);
    await page.goto(`${U}/play?signer=back&debug=1`);
  } else {
    await ctx.setOffline(false);
  }
  // Logged in: the Nostr login panel closes and the page holds the signer.
  await page.waitForFunction(() => document.querySelector("#login")?.hidden && /"kind":"bunker"/.test(localStorage.getItem("zapship.signer") ?? ""), null, { timeout: 20000 });
  const who = await page.evaluate(() => JSON.parse(localStorage.getItem("zapship.signer")).kind);
  const log = await page.textContent(".debug-log");
  await page.screenshot({ path: `test-results/signer-${name}.png` });
  await ctx.close();
  signer.close();
  return { who, log };
}

try {
  const a = await scenario("comes-back", false);
  step(`page lost its connection during approval, then logged in when it came back (${a.who.trim()})`);
  const b = await scenario("reloaded", true);
  step(`page was reloaded after approval (Primal's callback), and still logged in (${b.who.trim()})`);
  if (!/signer replied/.test(b.log)) throw new Error("debug log should show the handshake");
  step("the on-device debug log shows the handshake steps");
} finally {
  await browser.close();
  await srv.stop();
}
if (errors.length) {
  console.error(errors.join("\n"));
  process.exit(1);
}
console.log("Signer login test passed.");
