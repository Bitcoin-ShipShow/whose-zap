import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";

export interface Server {
  url: string;
  proc: ChildProcess;
  log: () => string;
  stop: () => Promise<void>;
}

export async function startServer(env: Record<string, string> = {}): Promise<Server> {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const dataDir = mkdtempSync(join(tmpdir(), "zapship-test-"));
  let out = "";
  const proc = spawn("npx", ["tsx", "src/server/index.ts"], {
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, HOST_TOKEN: "hostpw", RELAYS: "", PUBLIC_URL: `http://localhost:${port}`, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout!.on("data", (d) => (out += d));
  proc.stderr!.on("data", (d) => (out += d));
  const url = `http://localhost:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`${url}/api/config`);
      if (r.ok) break;
    } catch {
      /* not up yet */
    }
    await sleep(200);
    if (i === 99) throw new Error(`server did not start:\n${out}`);
  }
  return {
    url,
    proc,
    log: () => out,
    stop: async () => {
      proc.kill("SIGTERM");
      await new Promise((r) => proc.once("exit", r));
    },
  };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function call(url: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(url + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(`${path}: ${data.error ?? r.status}`), { status: r.status, data });
  return data;
}

export const host = (url: string, path: string, body: unknown = {}) => call(url, `/api/host/${path}`, body, { "x-host-token": "hostpw" });

export class TestPlayer {
  sk = generateSecretKey();
  pubkey = getPublicKey(this.sk);
  token = "";
  constructor(readonly url: string) {}

  async login(guest = false) {
    const { challenge } = await call(this.url, "/api/auth/challenge", {});
    const event = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), tags: [["challenge", challenge]], content: "" }, this.sk);
    const r = await call(this.url, "/api/auth/login", { event, guest });
    this.token = r.token;
    return r;
  }

  req(path: string, body?: unknown) {
    return call(this.url, path, body, { Authorization: `Bearer ${this.token}` });
  }

  zapRequest(gamePubkey: string, sats: number, content = "", extraTags: string[][] = []) {
    return finalizeEvent(
      {
        kind: 9734,
        created_at: Math.floor(Date.now() / 1000),
        tags: [["p", gamePubkey], ["amount", String(sats * 1000)], ["relays", "wss://relay.example.com"], ...extraTags],
        content,
      },
      this.sk,
    );
  }
}
