// Real Lightning zaps with Alby's sandbox wallets, counted from receipts on public relays.
// Run: LIVE_NWC=1 npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { NWCClient } from "@getalby/sdk/nwc";
import { LightningAddress } from "@getalby/lightning-tools/lnurl";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { SimplePool, useWebSocketImplementation } from "nostr-tools/pool";
import WebSocket from "ws";
import { sleep, startServer } from "./helpers.ts";

class Q extends WebSocket { constructor(...a: any[]) { super(...(a as [any])); this.on("error", () => {}); } }
useWebSocketImplementation(Q as any);
const faucet = async (sats: number) => (await (await fetch(`https://faucet.nwc.dev?balance=${sats}`, { method: "POST" })).text()).trim();

test("real zap to an entry's author counts from the relay receipt", { skip: !process.env.LIVE_NWC, timeout: 240_000 }, async () => {
  const author = new NWCClient({ nostrWalletConnectUrl: await faucet(100) });
  const voter = new NWCClient({ nostrWalletConnectUrl: await faucet(5000) });
  const srv = await startServer({ RELAYS: "wss://relay.damus.io,wss://nos.lol,wss://relay.getalby.com/v1" });
  const H = { "x-host-token": "hostpw", "Content-Type": "application/json" };
  const hostApi = (p: string, b = {}) => fetch(`${srv.url}/api/host/${p}`, { method: "POST", headers: H, body: JSON.stringify(b) }).then((r) => r.json());
  const pool = new SimplePool();
  const cfg = await (await fetch(`${srv.url}/api/config`)).json();
  const relays = [`ws://127.0.0.1:${new URL(srv.url).port}/relay`, ...cfg.publicRelays];
  try {
    await hostApi("suggest", { index: 0 });
    await hostApi("fill", { index: 0, blank: 0, word: "a sandbox" });
    const started = await hostApi("start", { index: 0 });
    assert.ok(!started.error, started.error);
    await sleep(500);
    const stateEv = await pool.get(relays, { kinds: [31950], authors: [cfg.showPubkey] });
    const state = JSON.parse(stateEv!.content);
    const anchor = state.rounds[0].anchorId;
    const aSk = generateSecretKey();
    const entry = finalizeEvent({ kind: 1, created_at: Math.floor(Date.now() / 1000), tags: [["e", anchor, "", "root"], ["lud16", author.lud16!]], content: "a sandbox joke" }, aSk);
    await Promise.any(pool.publish(relays, entry));
    const vSk = generateSecretKey();
    const zr = finalizeEvent(
      { kind: 9734, created_at: Math.floor(Date.now() / 1000), tags: [["p", getPublicKey(aSk)], ["e", entry.id], ["amount", "21000"], ["relays", ...state.relays]], content: "" },
      vSk,
    );
    const ln = new LightningAddress(author.lud16!, { proxy: false });
    await ln.fetch();
    const inv = await ln.generateInvoice({ amount: "21000", nostr: JSON.stringify(zr) });
    await voter.payInvoice({ invoice: inv.paymentRequest });
    let receipt = null;
    for (let i = 0; i < 30 && !receipt; i++) {
      await sleep(1000);
      receipt = await pool.get(cfg.publicRelays, { kinds: [9735], "#e": [entry.id] });
    }
    assert.ok(receipt, "Alby published a zap receipt to a public relay");
    await hostApi("skip");
    await sleep(300);
    await hostApi("skip");
    let winner = null;
    for (let i = 0; i < 30 && !winner; i++) {
      await sleep(1000);
      const ev = await pool.get(relays, { kinds: [31950], authors: [cfg.showPubkey] });
      winner = JSON.parse(ev!.content).rounds[0].winner;
    }
    assert.deepEqual(winner, { entryId: entry.id, pubkey: getPublicKey(aSk), sats: 21 });
    console.log("  real 21-sat zap counted: game won from the relay receipt");
  } finally {
    pool.close(relays);
    author.close();
    voter.close();
    await srv.stop();
  }
});
