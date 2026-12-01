// The server is small on purpose: it serves the pages, runs a relay the show can count
// on, and hosts the show's bot (clock + show-state events). The game itself lives on
// relays: pages read rounds, entries, suggestions and zap receipts straight from them.

import express, { type Request, type Response } from "express";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import QRCode from "qrcode";
import { Show, ShowError } from "./show.ts";
import { NostrService } from "./nostr.ts";
import { MiniRelay } from "./relay.ts";
import { isPublicAddress } from "./netguard.ts";
import { checkZapAddress } from "../shared/receipts.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
loadDotEnv(join(root, ".env"));

const PORT = parseInt(process.env.PORT || "8080", 10);
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/+$/, "");
const PUBLIC_RELAY = PUBLIC_URL.replace(/^http/, "ws") + "/relay";
const DATA_DIR = resolve(root, process.env.DATA_DIR || "data");
const DEMO = process.env.DEMO === "1";
const PUBLIC_RELAYS = (process.env.RELAYS ?? "wss://relay.damus.io,wss://nos.lol,wss://relay.primal.net")
  .split(",")
  .map((r) => r.trim())
  .filter(Boolean);
mkdirSync(DATA_DIR, { recursive: true });

let HOST_TOKEN = process.env.HOST_TOKEN || "";
if (!HOST_TOKEN) {
  const f = join(DATA_DIR, "host-token.txt");
  if (existsSync(f)) HOST_TOKEN = readFileSync(f, "utf8").trim();
  else {
    HOST_TOKEN = randomBytes(12).toString("hex");
    writeFileSync(f, HOST_TOKEN, { mode: 0o600 });
  }
}

const relay = new MiniRelay(join(DATA_DIR, "relay.jsonl"));
const app = express();
app.set("trust proxy", "loopback, linklocal, uniquelocal");
app.disable("x-powered-by");
app.use(express.json({ limit: "64kb" }));

// A plain per-address limit on the API, so a script can't hammer the server.
const hits = new Map<string, { n: number; reset: number }>();
app.use("/api", (req, res, next) => {
  const key = req.ip ?? "?";
  const now = Date.now();
  const h = hits.get(key);
  if (!h || h.reset < now) hits.set(key, { n: 1, reset: now + 60_000 });
  else if (++h.n > 3000) return void res.status(429).json({ error: "Slow down a little" });
  next();
});
setInterval(() => {
  const now = Date.now();
  for (const [k, h] of hits) if (h.reset < now) hits.delete(k);
}, 60_000).unref();

type Handler = (req: Request, res: Response) => unknown;
const wrap = (fn: Handler) => async (req: Request, res: Response) => {
  try {
    const out = await fn(req, res);
    if (!res.headersSent) res.json(out ?? { ok: true });
  } catch (e) {
    const status = e instanceof ShowError ? e.status : 500;
    if (status === 500) console.error(e);
    if (!res.headersSent) res.status(status).json({ error: (e as Error).message });
  }
};
function isHost(t: unknown) {
  if (typeof t !== "string" || t.length !== HOST_TOKEN.length) return false;
  let d = 0;
  for (let i = 0; i < t.length; i++) d |= t.charCodeAt(i) ^ HOST_TOKEN.charCodeAt(i);
  return d === 0;
}
const host = (fn: Handler) =>
  wrap((req, res) => {
    if (!isHost(req.get("x-host-token"))) throw new ShowError("Wrong host password", 401);
    return fn(req, res);
  });

const pub = join(root, "public");
app.get("/", (_req, res) => res.redirect("/play"));
for (const page of ["play", "board", "host"]) app.get(`/${page}`, (_req, res) => res.sendFile(join(pub, `${page}.html`)));
app.use(express.static(pub, { index: false }));

// These start as null and are set once the server is listening (the bot publishes to our own relay over a socket).
let show: Show;
let nostr: NostrService;

app.get(
  "/api/config",
  wrap(() => ({ showPubkey: nostr.pubkey, showNpub: nostr.npub, publicRelays: PUBLIC_RELAYS, demo: DEMO, publicUrl: PUBLIC_URL })),
);
app.get(
  "/api/qr.svg",
  wrap(async (req, res) => {
    const text = String(req.query.text ?? "").slice(0, 2000) || `${PUBLIC_URL}/play`;
    res.type("image/svg+xml").set("Cache-Control", "public, max-age=3600").send(await QRCode.toString(text, { type: "svg", margin: 2, errorCorrectionLevel: "M" }));
  }),
);
// Can this Lightning address receive zaps the game counts? Checked here because the
// server can ask the provider directly (pages are limited by CORS) and fall back to Alby.
app.get(
  "/api/address",
  wrap(async (req) => {
    const ln = String(req.query.ln ?? "").trim().slice(0, 200);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(ln)) return { ok: false, reason: "missing" };
    if (!(await isPublicAddress(ln))) return { ok: false, reason: "missing" };
    return checkZapAddress(ln);
  }),
);
// Backup for pages whose relay connection died (phones do this when you switch apps):
// the current game's events straight from the show's relay, in one request.
app.get(
  "/api/snapshot",
  wrap(() => {
    const show = nostr.pubkey;
    const [stateEv] = relay.query([{ kinds: [31950], authors: [show], "#d": ["whosezap"] }]);
    const [mute] = relay.query([{ kinds: [10000], authors: [show] }]);
    const out = [stateEv, mute].filter(Boolean);
    try {
      const st = JSON.parse(stateEv?.content ?? "{}");
      const anchor = st.rounds?.[st.round]?.anchorId;
      if (anchor) {
        const replies = relay.query([{ kinds: [1], "#e": [anchor] }]);
        out.push(...replies);
        out.push(...relay.query([{ kinds: [1955], "#e": [anchor], limit: 5000 } as never])); // warm-up answers
        if (replies.length) out.push(...relay.query([{ kinds: [9735, 1954], "#e": replies.map((e) => e.id), limit: 5000 } as never]));
        out.push(...relay.query([{ kinds: [0], authors: [...new Set(replies.map((e) => e.pubkey))] }]));
      }
      if (st.phase === "suggest") out.push(...relay.query([{ kinds: [1951], "#a": [`31950:${show}:whosezap`], since: Math.floor(Date.now() / 1000) - 3600 }]));
    } catch {
      /* state not published yet */
    }
    return { events: out };
  }),
);
// Publishing for pages whose websockets are blocked (some VPNs, office networks, extensions).
app.post(
  "/api/publish",
  wrap((req, res) => {
    const r = relay.submit(req.body?.event);
    if (!r.ok) res.status(400);
    // Names and answers also go out to the public Nostr relays, so they show up in any Nostr
    // app even when the player's own websockets are blocked (VPNs).
    else if ([0, 1].includes(req.body.event.kind)) void nostr.publishTo([], req.body.event);
    return r.ok ? { ok: true } : { error: r.message };
  }),
);
app.post("/api/winner-password", wrap((req) => show.setPassword(req.body?.event)));
app.post("/api/claim-badge", wrap(async (req) => (await show.claimBadge(req.body?.event), { ok: true })));
app.post("/api/prize-address", wrap((req) => show.setPassword(req.body?.event, "prizeAddresses")));
app.post("/api/demo/zap", wrap((req) => ({ receipt: show.demoZap(req.body?.zapRequest) })));

app.get("/api/host/info", host(() => ({ passwords: show.passwords, prizeAddresses: show.prizeAddresses, moderation: show.moderation, botsActive: show.botsActive, bots: show.botCount, relays: nostr.relays })));
app.post("/api/host/check", host(() => ({ ok: true })));
app.post("/api/host/show", host((req) => show.setShow(req.body ?? {})));
app.post("/api/host/round", host((req) => show.setRound(Number(req.body?.index), req.body?.patch ?? {})));
app.post("/api/host/round/add", host((req) => show.addRound(req.body?.game)));
app.post("/api/host/round/remove", host((req) => show.removeRound(Number(req.body?.index))));
app.post("/api/host/draw", host((req) => show.drawCard(Number(req.body?.index))));
app.post("/api/host/suggest", host((req) => show.openSuggestions(Number(req.body?.index))));
app.post("/api/host/fill", host((req) => show.pickFill(Number(req.body?.index), Number(req.body?.blank), String(req.body?.word ?? ""))));
app.post("/api/host/wheel", host((req) => show.openSpin(Number(req.body?.index), req.body?.by ?? null)));
app.post("/api/host/spin", host(() => show.spin()));
app.post("/api/host/start", host((req) => show.startRound(Number(req.body?.index))));
app.post("/api/host/skip", host(() => show.skip()));
app.post("/api/host/add-time", host((req) => show.addTime(Number(req.body?.seconds) || 15)));
app.post("/api/host/finish", host(() => show.finishShow()));
app.post("/api/host/new", host(() => show.newShow()));
app.post("/api/host/sound", host((req) => show.setMuted(!!req.body?.muted)));
app.post("/api/host/cast/remove", host((req) => show.removeFromCast(String(req.body?.pubkey ?? ""))));
app.post("/api/host/hide", host((req) => show.hide(String(req.body?.entryId), !!req.body?.hidden)));
app.post("/api/host/ignore", host((req) => show.ignore(String(req.body?.pubkey), !!req.body?.ignored)));
app.post("/api/host/bots/add", host((req) => show.addBots(Number(req.body?.count) || 6)));
app.post("/api/host/bots/active", host((req) => show.setBots(!!req.body?.on)));

// HOST=127.0.0.1 behind a reverse proxy, so the only way in is through it (https).
const server = app.listen(PORT, process.env.HOST || "0.0.0.0", async () => {
  nostr = new NostrService(DATA_DIR, PUBLIC_RELAYS, process.env.SHOW_NSEC);
  nostr.local = relay;
  relay.showPubkey = nostr.pubkey;
  show = new Show({ dataDir: DATA_DIR, publicUrl: PUBLIC_URL, publicRelayUrl: PUBLIC_RELAY, nostr, demo: DEMO });
  await show.start();
  console.log(`\n🎤⚡ ${show.state.name}${DEMO ? "  (DEMO MODE: pretend zaps + bots)" : ""}`);
  console.log(`   Players:  ${PUBLIC_URL}/play`);
  console.log(`   Board:    ${PUBLIC_URL}/board   (OBS browser source)`);
  console.log(`   Host:     ${PUBLIC_URL}/host    password: ${HOST_TOKEN}`);
  console.log(`   Relay:    ${PUBLIC_RELAY}  (+ ${PUBLIC_RELAYS.length} public relays)`);
  console.log(`   Show npub: ${nostr.npub}\n`);
});
server.on("upgrade", (req, socket, head) => {
  if (req.url?.startsWith("/relay")) relay.wss.handleUpgrade(req, socket, head, (ws) => relay.wss.emit("connection", ws, req));
  else socket.destroy();
});
// A relay speaks HTTP too: NIP-11 info for clients that ask.
app.get("/relay", (req, res) => {
  if (req.get("accept")?.includes("application/nostr+json")) {
    return void res.set("Access-Control-Allow-Origin", "*").json({ name: "Whose Zap show relay", description: "Game relay for the show", supported_nips: [1, 11] });
  }
  res.type("text").send("This is a Nostr relay. Connect with a websocket.");
});

process.on("unhandledRejection", (e) => console.error("[unhandled rejection]", e));
process.on("uncaughtException", (e) => console.error("[uncaught exception]", e));
const shutdown = () => {
  show?.stop();
  nostr?.close();
  server.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

function loadDotEnv(file: string) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
  }
}
