// Keeps the server from being tricked into fetching addresses on its own network.
// Players name their own Lightning address, so it's untrusted input.

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

const cache = new Map<string, Promise<boolean>>();

export function isPublicAddress(address: string): Promise<boolean> {
  const m = /^[a-z0-9._+-]{1,64}@([a-z0-9.-]{1,253})$/i.exec(address.trim());
  if (!m) return Promise.resolve(false);
  const host = m[1].toLowerCase();
  if (isIP(host) || host === "localhost" || /\.(local|internal|lan|home|localhost|onion)$/.test(host) || !host.includes(".")) return Promise.resolve(false);
  let p = cache.get(host);
  if (!p) {
    p = lookup(host, { all: true })
      .then((addrs) => addrs.length > 0 && addrs.every((a) => isPublicIp(a.address)))
      .catch(() => false);
    cache.set(host, p);
  }
  return p;
}

export function isPublicIp(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number);
    return !(a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224);
  }
  const v6 = ip.toLowerCase();
  if (v6 === "::1" || v6 === "::" || v6.startsWith("fe80") || v6.startsWith("fc") || v6.startsWith("fd")) return false;
  if (v6.startsWith("::ffff:")) return isPublicIp(v6.slice(7));
  return true;
}
