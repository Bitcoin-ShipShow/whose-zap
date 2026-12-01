// Minimal NIP-46 remote signer, standing in for Amber / nsec.app in tests.
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { SimplePool, useWebSocketImplementation } from "nostr-tools/pool";
import { getConversationKey, encrypt, decrypt } from "nostr-tools/nip44";
import WebSocket from "ws";
class Q extends WebSocket { constructor(...a) { super(...a); this.on("error", () => {}); } }
useWebSocketImplementation(Q);
/** A stand-in NIP-46 signer app (like Primal or Amber) for tests. Only talks to local relays. */
export async function runSigner(uri, log = () => {}) {
  const u = new URL(uri);
  const client = u.host || u.pathname.replace(/^\/\//, "");
  const relays = u.searchParams.getAll("relay").filter((r) => /\/\/(127\.0\.0\.1|localhost)/.test(r));
  const secret = u.searchParams.get("secret");
  const signerSk = generateSecretKey(), userSk = generateSecretKey();
  const signerPk = getPublicKey(signerSk);
  const pool = new SimplePool();
  const ck = getConversationKey(signerSk, client);
  const send = (payload) => pool.publish(relays, finalizeEvent({ kind: 24133, created_at: Math.floor(Date.now() / 1000), tags: [["p", client]], content: encrypt(JSON.stringify(payload), ck) }, signerSk));
  const signed = [];
  pool.subscribe(relays, { kinds: [24133], "#p": [signerPk], since: Math.floor(Date.now() / 1000) - 5 }, {
    onevent: async (ev) => {
      const req = JSON.parse(decrypt(ev.content, getConversationKey(signerSk, ev.pubkey)));
      let result = "";
      if (req.method === "get_public_key") result = getPublicKey(userSk);
      else if (req.method === "sign_event") { const e = finalizeEvent(JSON.parse(req.params[0]), userSk); signed.push(e.kind); result = JSON.stringify(e); }
      else if (req.method === "switch_relays") result = "null";
      else if (req.method === "ping") result = "pong";
      else if (req.method === "connect") result = "ack";
      log(`signer: ${req.method}`);
      await Promise.any(send({ id: req.id, result }));
    },
  });
  await new Promise((r) => setTimeout(r, 1500));
  await Promise.any(send({ id: Math.random().toString(36).slice(2), result: secret }));
  log("signer: sent connect ack");
  return { userPubkey: getPublicKey(userSk), signed, close: () => pool.close(relays) };
}
